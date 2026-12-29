import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { getAddress } from 'viem'

import app from '../src/index.js'
import { usdcBaseAdapter } from '../src/payments/index.js'
import { createDefaultUsdcBasePayment } from '../src/payments/usdc-base.js'
import { createWalletOwner, validateOriginUrl } from '../src/registry.js'
import type { Bindings } from '../src/types.js'
import { TestStore, createStoreEnv, installFetch } from './helpers/test-store.js'

const originalFetch = globalThis.fetch
const WALLET = getAddress('0x742d35cc6634c0532925a3b844bc9e7595f8fe00')

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('POST /register validation', () => {
  it('returns 400 for malformed JSON', async () => {
    const response = await register('{not json')
    assert.equal(response.status, 400)
    assert.deepEqual(await response.json(), { error: 'invalid JSON body' })
  })

  it('returns 400 for wrong field types', async () => {
    for (const body of [
      { ...valid(), baseUrl: 42 },
      { ...valid(), routePricesUsdc: ['0.01'] },
      { ...valid(), routePricesUsdc: { '/a': 5 } },
      { ...valid(), upstreamHeaders: { a: 1 } },
      { ...valid(), upstreamQuery: { a: {} } },
      { ...valid(), authHeader: 'secret' },
      { ...valid(), payment: { method: 'bitcoin', recipient: WALLET } },
    ]) {
      const response = await register(JSON.stringify(body))
      assert.equal(response.status, 400, JSON.stringify(body))
      const payload = (await response.json()) as { error: string }
      assert.match(payload.error, /invalid request body/)
    }
  })

  it('rejects CRLF header injection in names and values', async () => {
    for (const upstreamHeaders of [
      { 'x-a': 'ok\r\nx-evil: 1' },
      { 'x-a': 'ok\nx-evil: 1' },
      { 'x-a\r\nx-evil': 'v' },
      { 'x a': 'v' },
    ]) {
      const response = await register(JSON.stringify({ ...valid(), upstreamHeaders }))
      assert.equal(response.status, 400)
    }
    const auth = await register(
      JSON.stringify({ ...valid(), authHeader: { name: 'authorization', value: 'a\r\nb: c' } }),
    )
    assert.equal(auth.status, 400)
  })

  it('rejects hop-by-hop, host and content-length upstream header names', async () => {
    for (const name of ['connection', 'Transfer-Encoding', 'upgrade', 'host', 'content-length', 'te']) {
      const response = await register(JSON.stringify({ ...valid(), upstreamHeaders: { [name]: 'x' } }))
      assert.equal(response.status, 400, name)
    }
  })

  it('rejects more than 20 upstream headers and oversized values', async () => {
    const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`x-h-${i}`, 'v']))
    assert.equal((await register(JSON.stringify({ ...valid(), upstreamHeaders: many }))).status, 400)
    const big = { 'x-big': 'a'.repeat(8 * 1024 + 1) }
    assert.equal((await register(JSON.stringify({ ...valid(), upstreamHeaders: big }))).status, 400)
  })

  it('rejects too many route prices and over-long route paths', async () => {
    const routes = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`/r${i}`, '0.01']))
    assert.equal((await register(JSON.stringify({ ...valid(), routePricesUsdc: routes }))).status, 400)
    const long = { [`/${'a'.repeat(600)}`]: '0.01' }
    assert.equal((await register(JSON.stringify({ ...valid(), routePricesUsdc: long }))).status, 400)
  })

  it('rejects oversized bodies with 413', async () => {
    const response = await register(JSON.stringify({ ...valid(), pad: 'a'.repeat(70 * 1024) }))
    assert.equal(response.status, 413)
  })

  it('returns a generic error when storage fails', async () => {
    const env = createEnv({
      ENDPOINTS: {
        async get() {
          return null
        },
        async put() {
          throw new Error('KV secret internal detail')
        },
      } as unknown as KVNamespace,
    })
    const response = await register(JSON.stringify(valid()), env)
    assert.equal(response.status, 500)
    assert.deepEqual(await response.json(), { error: 'registration failed' })
  })

  it('accepts a valid registration', async () => {
    const response = await register(JSON.stringify(valid()))
    assert.equal(response.status, 200)
  })

  it('rate limits registration per IP', async () => {
    const env = createEnv({ PIMP_REGISTER_RATE_LIMIT_PER_MIN: '2' })
    const redis = new TestStore()
    const call = () => register(JSON.stringify(valid()), env, redis)
    assert.equal((await call()).status, 200)
    assert.equal((await call()).status, 200)
    const limited = await call()
    assert.equal(limited.status, 429)
    assert.ok(limited.headers.get('retry-after'))
  })

  it('fails closed when the rate limiter backend is unavailable', async () => {
    const redis = new TestStore()
    redis.fail = () => true
    installFetch(redis)
    const response = await app.request(
      'https://pimpp.dev/register',
      { body: JSON.stringify(valid()), method: 'POST' },
      createEnv(),
    )
    assert.equal(response.status, 503)
  })
})

describe('validateOriginUrl SSRF protection', () => {
  const rejected = [
    'http://[::1]/',
    'http://[::]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:7f00:1]/',
    'http://[fc00::1]/',
    'http://[fe80::1]/',
    'http://[64:ff9b::7f00:1]/',
    'http://0.0.0.0/',
    'http://127.0.0.1/',
    'http://2130706433/',
    'http://0x7f000001/',
    'http://017700000001/',
    'http://100.64.0.1/',
    'http://192.0.0.1/',
    'http://198.18.0.1/',
    'http://224.0.0.1/',
    'http://240.0.0.1/',
    'http://255.255.255.255/',
    'http://169.254.169.254/latest/meta-data',
    'http://172.16.0.1/',
    'http://foo.localhost/',
    'http://printer.local/',
    'http://db.internal/',
    'http://router.home.arpa/',
    'http://127.0.0.1.nip.io/',
    'http://10.0.0.1.sslip.io/',
    'http://anything.localtest.me/',
    'http://x.lvh.me/',
    'http://user:pass@example.com/',
    'http://intranet/',
    'http://metadata.google.internal/',
    'ftp://example.com/',
  ]
  for (const origin of rejected) {
    it(`rejects ${origin}`, () => {
      assert.throws(() => validateOriginUrl(origin))
    })
  }

  it('accepts a public https API origin', () => {
    assert.equal(validateOriginUrl('https://api.example.com/v1').hostname, 'api.example.com')
    assert.equal(validateOriginUrl('https://api.example.com:8443/v1').port, '8443')
  })

  it('rejects origins pointing back at the gateway', () => {
    assert.throws(() => validateOriginUrl('https://pimpp.dev/p/abc'))
    assert.throws(() => validateOriginUrl('https://www.pimpp.dev/p/abc'))
    assert.throws(() => validateOriginUrl('https://gw.example.net/p/abc', { selfHosts: ['gw.example.net'] }))
  })
})

describe('GET /.well-known/payment', () => {
  it('advertises only usdcbase while keeping legacy fields', async () => {
    const response = await app.request('https://pimpp.dev/.well-known/payment', {}, createEnv())
    const body = (await response.json()) as Record<string, unknown> & {
      methods: Array<Record<string, unknown>>
    }
    assert.equal(body.method, 'usdcbase')
    assert.equal(body.intent, 'charge')
    assert.equal(body.network, 'base')
    assert.ok(body.token)
    assert.deepEqual(body.methods.map((m) => m.method), ['usdcbase'])
    assert.equal(body.methods[0].chainId, 8453)
  })
})

describe('x402 registration', () => {
  const body = (payments: unknown[]) =>
    JSON.stringify({
      baseUrl: 'https://api.example.com/v1',
      payments,
      routePricesUsdc: { '/search': '0.01' },
    })

  for (const method of ['x402', 'evm']) {
    it(`stores ${method} as evm with the default recipient`, async () => {
      const env = createEnv()
      const response = await register(body([{ method: 'usdcbase', recipient: WALLET }, { method }]), env)
      assert.equal(response.status, 200)
      const { id } = (await response.json()) as { id: string }
      const stored = JSON.parse((await env.ENDPOINTS.get(id))!)
      assert.deepEqual(stored.payments[1], { method: 'evm', recipient: getAddress(WALLET) })
      assert.deepEqual(Object.keys(stored.payment).includes('evm'), false)
    })
  }

  it('rejects evm together with x402, and an invalid recipient', async () => {
    const usdc = { method: 'usdcbase', recipient: WALLET }
    const duplicate = await register(body([usdc, { method: 'evm' }, { method: 'x402' }]))
    assert.equal(duplicate.status, 400)
    assert.deepEqual(await duplicate.json(), { error: 'payments must not repeat a method' })
    const invalid = await register(body([usdc, { method: 'x402', recipient: '0xnope' }]))
    assert.equal(invalid.status, 400)
    assert.deepEqual(await invalid.json(), { error: 'x402.recipient must be a valid EVM address' })
  })

  it('still requires a usdcbase entry', async () => {
    const response = await register(body([{ method: 'x402', recipient: WALLET }]))
    assert.equal(response.status, 400)
  })
})

describe('usdcbase reference mode', () => {
  const payment = createDefaultUsdcBasePayment(WALLET)
  const endpoint = {
    callCount: 0,
    createdAt: 1,
    id: 'e1',
    originUrl: 'https://api.example.com',
    owner: createWalletOwner(payment),
    payments: [payment],
    upstreamHeaders: {},
    upstreamQuery: {},
  }

  it('omits referenceStrategy by default and includes it when required', () => {
    const route = { path: '/', priceAtomic: '10000' }
    const off = usdcBaseAdapter.buildChargeRequest(endpoint, route, {})
    const on = usdcBaseAdapter.buildChargeRequest(endpoint, route, { USDC_BASE_REFERENCE_MODE: 'required' })
    assert.equal('referenceStrategy' in off.methodDetails, false)
    assert.equal(on.methodDetails.referenceStrategy, 'calldata-suffix-keccak256')
    assert.equal(
      usdcBaseAdapter.matchesStoredChargeRequest(usdcBaseAdapter.serializeChargeRequest(on), on),
      true,
    )
    assert.equal(
      usdcBaseAdapter.matchesStoredChargeRequest(usdcBaseAdapter.serializeChargeRequest(off), on),
      false,
    )
  })

  it('rejects unknown reference modes', () => {
    assert.throws(() =>
      usdcBaseAdapter.buildChargeRequest(endpoint, { path: '/', priceAtomic: '1' }, {
        USDC_BASE_REFERENCE_MODE: 'strict',
      }),
    )
  })
})

function valid() {
  return {
    baseUrl: 'https://api.example.com/v1',
    destinationWallet: WALLET,
    routePricesUsdc: { '/search': '0.01' },
  }
}

function createEnv(overrides: Partial<Bindings> = {}) {
  return createStoreEnv({
    ENDPOINTS: createKv(),
    ...overrides,
  })
}

function createKv() {
  const store = new Map<string, string>()
  return {
    async get(key: string) {
      return store.get(key) ?? null
    },
    async put(key: string, value: string) {
      store.set(key, value)
    },
  } as unknown as KVNamespace
}

async function register(body: string, env: Bindings = createEnv(), redis = new TestStore()) {
  installFetch(redis)
  return app.request('https://pimpp.dev/register', { body, method: 'POST' }, env)
}
