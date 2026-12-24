import assert from 'node:assert/strict'
import { afterEach, describe, it, mock } from 'node:test'
import { Challenge, Credential, Method, Receipt } from 'mppx'
import { Methods as TempoMethods } from 'mppx/tempo'
import { getAddress } from 'viem'

import app from '../src/index.js'
import { createPaymentHandler, resolveVerifiedOffer } from '../src/mpp.js'
import {
  getPaymentAdapter,
  listPaymentAdapters,
  tempoAdapter,
  usdcBaseAdapter,
} from '../src/payments/index.js'
import type { TempoMethodFactory } from '../src/payments/tempo.js'
import { createDefaultUsdcBasePayment } from '../src/payments/usdc-base.js'
import { handleProxyRequest } from '../src/proxy.js'
import { createWalletOwner, getEndpoint, updateEndpointTempoOffer } from '../src/registry.js'
import type { Bindings, PimpEndpoint, StoredEndpoint } from '../src/types.js'
import { FakeRedis, createRedisEnv, installFetch } from './helpers/fake-redis.js'

const originalFetch = globalThis.fetch
const originalLog = console.log
const URL_BASE = 'https://pimpp.test/p/ep1'
const TXID = `0x${'ab'.repeat(32)}`
const TEMPO_HASH = `0x${'cd'.repeat(32)}`
const RECIPIENT = getAddress('0x742d35cc6634c0532925a3b844bc9e7595f8fe00')
const TEMPO_RECIPIENT = getAddress('0x2222222222222222222222222222222222222222')
const PAYER = getAddress('0x1111111111111111111111111111111111111111')

afterEach(() => {
  mock.restoreAll()
  globalThis.fetch = originalFetch
  console.log = originalLog
})

const BASE_BODY = { baseUrl: 'https://api.example.com/v1', routePricesUsdc: { '/search': '0.01' } }

async function register(env: Bindings, body: Record<string, unknown>) {
  installFetch(new FakeRedis())
  return app.request(
    'https://pimpp.dev/register',
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...BASE_BODY, ...body }) },
    env,
  )
}

describe('multi-entry registration', () => {
  it('accepts payments [usdcbase, tempo] and stores payments plus the legacy mirror', async () => {
    const env = createKvEnv()
    const response = await register(env, {
      payments: [
        { method: 'usdcbase', recipient: RECIPIENT },
        { method: 'tempo', recipient: TEMPO_RECIPIENT },
      ],
    })
    assert.equal(response.status, 200)
    const { id } = (await response.json()) as { id: string }
    const stored = JSON.parse(env.stored.get(id)!) as StoredEndpoint
    assert.deepEqual(stored.payments, [
      createDefaultUsdcBasePayment(RECIPIENT),
      { method: 'tempo', recipient: TEMPO_RECIPIENT },
    ])
    assert.deepEqual(stored.payment, {
      ...createDefaultUsdcBasePayment(RECIPIENT),
      tempo: { recipient: TEMPO_RECIPIENT },
    })
  })

  it('tempo entry without recipient defaults to the usdcbase recipient', async () => {
    const env = createKvEnv()
    const response = await register(env, {
      payments: [{ method: 'usdc-base', recipient: RECIPIENT }, { method: 'tempo' }],
    })
    const { id } = (await response.json()) as { id: string }
    const stored = JSON.parse(env.stored.get(id)!) as StoredEndpoint
    assert.deepEqual(stored.payments![1], { method: 'tempo', recipient: RECIPIENT })
    assert.equal(stored.payments![0]!.method, 'usdcbase')
  })

  it('preserves order: [tempo, usdcbase] issues tempo first when TEMPO_ENABLED', async () => {
    const env = createKvEnv({ TEMPO_ENABLED: 'true' })
    const response = await register(env, {
      payments: [
        { method: 'tempo', recipient: TEMPO_RECIPIENT },
        { method: 'usdcbase', recipient: RECIPIENT },
      ],
    })
    const { id } = (await response.json()) as { id: string }
    const redis = new FakeRedis()
    installFetch(redis)
    const unpaid = await app.request(`https://pimpp.test/p/${id}/search`, {}, env)
    assert.equal(unpaid.status, 402)
    assert.deepEqual(Challenge.fromResponseList(unpaid).map((c) => c.method), ['tempo', 'usdcbase'])
  })

  it('legacy payment input with tempo:true stores identical payment and payments [usdcbase, tempo]', async () => {
    const env = createKvEnv()
    const response = await register(env, { payment: { method: 'usdcbase', recipient: RECIPIENT, tempo: true } })
    const { id } = (await response.json()) as { id: string }
    const stored = JSON.parse(env.stored.get(id)!) as StoredEndpoint
    assert.deepEqual(stored.payments, [
      createDefaultUsdcBasePayment(RECIPIENT),
      { method: 'tempo', recipient: RECIPIENT },
    ])
    assert.deepEqual(stored.payment, { ...createDefaultUsdcBasePayment(RECIPIENT), tempo: { recipient: RECIPIENT } })
  })

  it('derives the owner from the usdcbase entry', async () => {
    const env = createKvEnv()
    const response = await register(env, {
      payments: [
        { method: 'tempo', recipient: TEMPO_RECIPIENT },
        { method: 'usdcbase', recipient: RECIPIENT },
      ],
    })
    const body = (await response.json()) as { id: string; owner: { address: string; chainId: number } }
    assert.deepEqual(body.owner, { type: 'wallet', chainId: 8453, address: RECIPIENT })
  })

  const rejections: Array<[string, Record<string, unknown>, RegExp | string]> = [
    ['empty payments', { payments: [] }, /invalid request body/],
    ['unknown method', { payments: [{ method: 'bitcoin', recipient: RECIPIENT }] }, /invalid request body/],
    [
      'tempo-usd',
      { payments: [{ method: 'tempo-usd', recipient: RECIPIENT }] },
      'payment method tempo-usd is no longer supported; use usdcbase',
    ],
    [
      'duplicate usdcbase aliases',
      {
        payments: [
          { method: 'usdcbase', recipient: RECIPIENT },
          { method: 'usdc-base', recipient: RECIPIENT },
        ],
      },
      'payments must not repeat a method',
    ],
    [
      'payment together with payments',
      {
        payment: { method: 'usdcbase', recipient: RECIPIENT },
        payments: [{ method: 'usdcbase', recipient: RECIPIENT }],
      },
      'use either payment or payments, not both',
    ],
    [
      'tempo only',
      { payments: [{ method: 'tempo', recipient: TEMPO_RECIPIENT }] },
      'payments must include a usdcbase entry',
    ],
    [
      'invalid tempo recipient',
      {
        payments: [
          { method: 'usdcbase', recipient: RECIPIENT },
          { method: 'tempo', recipient: '0xnope' },
        ],
      },
      /tempo\.recipient/,
    ],
  ]
  for (const [name, body, expected] of rejections) {
    it(`rejects ${name} with a 400`, async () => {
      const env = createKvEnv()
      const response = await register(env, body)
      assert.equal(response.status, 400)
      const { error } = (await response.json()) as { error: string }
      if (typeof expected === 'string') assert.equal(error, expected)
      else assert.match(error, expected)
      assert.equal(env.stored.size, 0)
    })
  }
})

describe('stored record normalization', () => {
  const usdc = createDefaultUsdcBasePayment(RECIPIENT)

  async function load(record: Record<string, unknown>) {
    const env = createKvEnv()
    const raw = JSON.stringify({ callCount: 0, createdAt: 1, id: 'ep1', originUrl: 'https://api.example.com', ...record })
    env.stored.set('ep1', raw)
    const endpoint = (await getEndpoint(env, 'ep1'))!
    assert.equal(env.stored.get('ep1'), raw, 'KV must not be rewritten on read')
    return endpoint
  }

  it('destinationWallet record', async () => {
    const endpoint = await load({ destinationWallet: RECIPIENT.toLowerCase() })
    assert.deepEqual(endpoint.payments, [usdc])
    assert.deepEqual(endpoint.owner, { type: 'wallet', chainId: 8453, address: RECIPIENT })
  })

  it('usdc-base payment with tempo', async () => {
    const endpoint = await load({
      payment: { ...usdc, method: 'usdc-base', tempo: { recipient: TEMPO_RECIPIENT } },
    })
    assert.deepEqual(endpoint.payments, [usdc, { method: 'tempo', recipient: TEMPO_RECIPIENT }])
    assert.deepEqual(endpoint.owner, { type: 'wallet', chainId: 8453, address: RECIPIENT })
  })

  it('tempo-usd payment hydrates to empty payments', async () => {
    const endpoint = await load({ payment: { ...usdc, method: 'tempo-usd' } })
    assert.deepEqual(endpoint.payments, [])
    assert.equal(endpoint.owner.address, RECIPIENT)
  })

  it('payments wins over a conflicting payment mirror, in stored order', async () => {
    const endpoint = await load({
      owner: createWalletOwner(usdc),
      payment: { ...usdc, recipient: TEMPO_RECIPIENT },
      payments: [{ method: 'tempo', recipient: TEMPO_RECIPIENT }, usdc],
    })
    assert.deepEqual(endpoint.payments, [{ method: 'tempo', recipient: TEMPO_RECIPIENT }, usdc])
  })

  it('drops unknown entries in payments and keeps known ones', async () => {
    console.log = () => {}
    const endpoint = await load({
      owner: createWalletOwner(usdc),
      payments: [usdc, { method: 'stripe', recipient: 'acct_1' }],
    })
    assert.deepEqual(endpoint.payments, [usdc])
  })

  it('normalizes usdc-base inside payments', async () => {
    const endpoint = await load({
      owner: createWalletOwner(usdc),
      payments: [{ ...usdc, method: 'usdc-base' }],
    })
    assert.deepEqual(endpoint.payments, [usdc])
  })

  it('derives the owner from the first usdcbase entry when there is no owner or payment', async () => {
    const endpoint = await load({ payments: [{ method: 'tempo', recipient: TEMPO_RECIPIENT }, usdc] })
    assert.deepEqual(endpoint.owner, { type: 'wallet', chainId: 8453, address: RECIPIENT })
  })
})

describe('enable-tempo on a payments record', () => {
  it('replaces a tempo entry in place, updates the mirror and can remove it', async () => {
    const env = createKvEnv()
    const usdc = createDefaultUsdcBasePayment(RECIPIENT)
    env.stored.set(
      'ep1',
      JSON.stringify({
        callCount: 0,
        createdAt: 1,
        id: 'ep1',
        originUrl: 'https://api.example.com',
        owner: createWalletOwner(usdc),
        payment: usdc,
        payments: [{ method: 'tempo', recipient: RECIPIENT }, usdc],
      }),
    )
    const result = await updateEndpointTempoOffer(env.ENDPOINTS, 'ep1', { apply: true, recipient: TEMPO_RECIPIENT })
    assert.deepEqual(result.before, { recipient: RECIPIENT })
    assert.deepEqual(result.after, { recipient: TEMPO_RECIPIENT })
    const enabled = JSON.parse(env.stored.get('ep1')!)
    assert.deepEqual(enabled.payments, [{ method: 'tempo', recipient: TEMPO_RECIPIENT }, usdc])
    assert.deepEqual(enabled.payment.tempo, { recipient: TEMPO_RECIPIENT })

    await updateEndpointTempoOffer(env.ENDPOINTS, 'ep1', { apply: true, recipient: null })
    const disabled = JSON.parse(env.stored.get('ep1')!)
    assert.deepEqual(disabled.payments, [usdc])
    assert.equal('tempo' in disabled.payment, false)
  })
})

describe('verifiedMethod dispatch', () => {
  it('usdcbase verification sets state.verifiedMethod=usdcbase and txid', async () => {
    const redis = new FakeRedis()
    const env = createRedisEnv()
    const endpoint = createEndpoint()
    installFetch(redis)
    mock.method(usdcBaseAdapter, 'verifyTransfer', async () => ({ valid: true }))
    const challenge = Challenge.fromResponse(await unpaid(env, endpoint))
    const credential = Credential.serialize({ challenge, payload: { txid: TXID } })

    const { charge, state } = createPaymentHandler(env, endpoint, 'pimpp.test')
    const { handler } = charge({ matchedRoute: { path: '/search', priceAtomic: '10000' } })
    const result = await handler(new Request(`${URL_BASE}/search`, { headers: { authorization: credential } }))

    assert.equal(result.status, 200)
    assert.equal(state.verifiedMethod, 'usdcbase')
    assert.equal(state.txid, TXID)
    assert.equal(state.challengeId, challenge.id)
  })

  it('tempo assertChallenge sets verifiedMethod=tempo and challengeId', async () => {
    const redis = new FakeRedis()
    const env = createRedisEnv({ TEMPO_ENABLED: 'true' })
    const endpoint = createEndpoint({ tempo: true })
    installFetch(redis)
    const stub = deps()
    const credential = await tempoCredential(env, endpoint, stub)
    const tempoChallenge = Credential.deserialize(credential).challenge

    const { charge, state } = createPaymentHandler(env, endpoint, 'pimpp.test', stub)
    const { handler } = charge({ matchedRoute: { path: '/search', priceAtomic: '10000' } })
    const result = await handler(new Request(`${URL_BASE}/search`, { headers: { authorization: credential } }))

    assert.equal(result.status, 200)
    assert.equal(state.verifiedMethod, 'tempo')
    assert.equal(state.challengeId, tempoChallenge.id)
    assert.equal(state.settledNow, true)
    assert.equal(state.reference, TEMPO_HASH)
  })

  it('a tempo 200 that never reached our hooks answers 409 consumed and never forwards', async () => {
    const redis = new FakeRedis()
    const env = createRedisEnv({ TEMPO_ENABLED: 'true' })
    const { upstreamCalls } = installFetch(redis, () => new Response('ok'))
    const endpoint = createEndpoint({ tempo: true })
    const hookless = deps({ callHooks: false })
    const credential = await tempoCredential(env, endpoint, hookless)

    const response = await paid(env, endpoint, credential, hookless)

    assert.equal(response.status, 409)
    assert.equal(response.headers.get('x-pimpp-payment-status'), 'consumed')
    assert.equal(upstreamCalls.length, 0)
  })

  it('resolveVerifiedOffer returns null for a usdcbase credential without verifiedMethod', async () => {
    const env = createRedisEnv()
    const endpoint = createEndpoint()
    installFetch(new FakeRedis())
    const challenge = Challenge.fromResponse(await unpaid(env, endpoint))
    const credential = Credential.serialize({ challenge, payload: { txid: TXID } })
    const request = new Request(`${URL_BASE}/search`, { headers: { authorization: credential } })
    const { charge } = createPaymentHandler(env, endpoint, 'pimpp.test')
    const { offers } = charge({ matchedRoute: { path: '/search', priceAtomic: '10000' } })

    assert.equal(resolveVerifiedOffer(request, {}, offers), null)
    assert.equal(resolveVerifiedOffer(request, { verifiedMethod: 'usdcbase' }, offers)?.method, 'usdcbase')
    assert.equal(resolveVerifiedOffer(request, { verifiedMethod: 'tempo' }, offers), null)
  })

  it('answers 500 and never forwards a paid response without a verified method', async () => {
    const redis = new FakeRedis()
    const env = createRedisEnv()
    const { upstreamCalls } = installFetch(redis, () => new Response('ok'))
    const endpoint = createEndpoint()
    mock.method(usdcBaseAdapter, 'verifyTransfer', async () => ({ valid: true }))
    const original = usdcBaseAdapter.createServerMethod
    // Verification succeeds but its facts land in a throwaway state, as if a hook never ran.
    mock.method(usdcBaseAdapter, 'createServerMethod', (ctx: Parameters<typeof original>[0]) =>
      original.call(usdcBaseAdapter, { ...ctx, state: {} }),
    )
    const challenge = Challenge.fromResponse(await unpaid(env, endpoint))
    const credential = Credential.serialize({ challenge, payload: { txid: TXID } })

    const response = await handleProxyRequest(
      new Request(`${URL_BASE}/search`, { headers: { authorization: credential } }),
      env,
      endpoint,
      '/search',
    )

    assert.equal(response.status, 500)
    assert.deepEqual(await response.json(), { error: 'payment verification failed' })
    assert.equal(upstreamCalls.length, 0)
  })

  it('adapters declare undelivered policies', () => {
    assert.equal(usdcBaseAdapter.undelivered, 'release')
    assert.equal(tempoAdapter.undelivered, 'refund')
  })
})

describe('tempo disabled by env', () => {
  it('yields a usdcbase-only 402 and stores exactly one challenge state', async () => {
    const redis = new FakeRedis()
    installFetch(redis)
    const response = await unpaid(createRedisEnv(), createEndpoint({ tempo: true }))
    assert.equal(response.status, 402)
    assert.deepEqual(Challenge.fromResponseList(response).map((c) => c.method), ['usdcbase'])
    const keys = [...redis.store.keys()].filter((key) => key.startsWith('challenge:'))
    assert.equal(keys.length, 1)
  })

  it('does not deliver a tempo credential against a tempo-disabled endpoint', async () => {
    const redis = new FakeRedis()
    const { upstreamCalls } = installFetch(redis, () => new Response('ok'))
    const endpoint = createEndpoint({ tempo: true })
    const stub = deps()
    const credential = await tempoCredential(createRedisEnv({ TEMPO_ENABLED: 'true' }), endpoint, stub)

    const response = await paid(createRedisEnv(), endpoint, credential, stub)

    assert.notEqual(response.status, 200)
    assert.equal(upstreamCalls.length, 0)
  })
})

describe('proxy payment guards', () => {
  it('answers 410 when no known payment method is stored', async () => {
    const response = await handleProxyRequest(
      new Request(`${URL_BASE}/search`),
      createRedisEnv(),
      { ...createEndpoint(), payments: [] },
      '/search',
    )
    assert.equal(response.status, 410)
    assert.deepEqual(await response.json(), { error: 'payment method no longer supported' })
  })

  it('answers 503 with retry-after when no entry is enabled', async () => {
    const response = await handleProxyRequest(
      new Request(`${URL_BASE}/search`),
      createRedisEnv(),
      { ...createEndpoint(), payments: [{ method: 'tempo', recipient: TEMPO_RECIPIENT }] },
      '/search',
    )
    assert.equal(response.status, 503)
    assert.equal(response.headers.get('retry-after'), '60')
    assert.deepEqual(await response.json(), { error: 'no payment method currently available' })
  })
})

describe('discovery from adapters', () => {
  for (const env of [createRedisEnv(), createRedisEnv({ TEMPO_ENABLED: 'true', TEMPO_NETWORK: 'testnet' })]) {
    it(`methods[] equals the enabled adapters' discovery (TEMPO_ENABLED=${env.TEMPO_ENABLED ?? 'unset'})`, async () => {
      const response = await app.request('https://pimpp.dev/.well-known/payment', {}, env)
      const body = (await response.json()) as { methods: unknown[] }
      const expected = listPaymentAdapters()
        .filter((adapter) => adapter.isEnabled(env))
        .map((adapter) => adapter.discovery(env))
      assert.deepEqual(body.methods, expected)
      assert.equal(getPaymentAdapter('usdcbase'), usdcBaseAdapter)
    })
  }
})

function createKvEnv(overrides: Partial<Bindings> = {}) {
  const stored = new Map<string, string>()
  const env = {
    ...createRedisEnv(overrides),
    ENDPOINTS: {
      async get(key: string) {
        return stored.get(key) ?? null
      },
      async put(key: string, value: string) {
        stored.set(key, value)
      },
    } as unknown as KVNamespace,
    GATEWAY_CACHE: {} as KVNamespace,
  }
  return Object.assign(env, { stored }) as Bindings & { stored: Map<string, string> }
}

function createEndpoint(options: { tempo?: boolean } = {}): PimpEndpoint {
  const payment = createDefaultUsdcBasePayment(RECIPIENT)
  return {
    callCount: 0,
    createdAt: 1,
    id: 'ep1',
    originUrl: 'https://api.example.com',
    owner: createWalletOwner(payment),
    payments: [payment, ...(options.tempo ? [{ method: 'tempo' as const, recipient: TEMPO_RECIPIENT }] : [])],
    routePricesAtomic: { '/search': '10000' },
    upstreamHeaders: {},
    upstreamQuery: {},
  }
}

/** Stub for the real mppx tempo method so no test touches Tempo RPC. `callHooks:false` skips our hooks. */
function deps(options: { callHooks?: boolean } = {}) {
  const callHooks = options.callHooks ?? true
  const createTempoMethod: TempoMethodFactory = ({ config, hooks, recipient }) =>
    Method.toServer(TempoMethods.charge, {
      defaults: { currency: config.currency, decimals: config.decimals, recipient },
      async broadcast({ credential }) {
        if (callHooks) {
          await hooks.assertChallenge(credential.challenge.id)
          hooks.onPaymentSuccess({ payer: PAYER, reference: TEMPO_HASH })
        }
        const receipt = Receipt.from({
          method: 'tempo',
          reference: TEMPO_HASH,
          status: 'success',
          timestamp: new Date().toISOString(),
        })
        if (callHooks) hooks.onSettled()
        return receipt
      },
    })
  return { createTempoMethod }
}

function unpaid(env: Bindings, endpoint: PimpEndpoint, options = deps()) {
  return handleProxyRequest(new Request(`${URL_BASE}/search`), env, endpoint, '/search', undefined, options)
}

function paid(env: Bindings, endpoint: PimpEndpoint, credential: string, options = deps()) {
  return handleProxyRequest(
    new Request(`${URL_BASE}/search`, { headers: { authorization: credential } }),
    env,
    endpoint,
    '/search',
    undefined,
    options,
  )
}

async function tempoCredential(env: Bindings, endpoint: PimpEndpoint, options = deps()) {
  const response = await unpaid(env, endpoint, options)
  assert.equal(response.status, 402)
  const challenge = Challenge.fromResponseList(response).find((entry) => entry.method === 'tempo')!
  return Credential.serialize({ challenge, payload: { hash: TEMPO_HASH, type: 'hash' } })
}
