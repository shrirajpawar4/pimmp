import assert from 'node:assert/strict'
import { afterEach, describe, it, mock } from 'node:test'
import { Challenge, Credential } from 'mppx'
import { getAddress } from 'viem'

import { usdcBaseAdapter } from '../src/payments/index.js'
import { createDefaultUsdcBasePayment } from '../src/payments/usdc-base.js'
import {
  buildProxyHeaders,
  classifyDelivery,
  handleProxyRequest,
  sanitizeUpstreamResponse,
} from '../src/proxy.js'
import { createWalletOwner } from '../src/registry.js'
import type { Bindings, PimpEndpoint } from '../src/types.js'
import { TestStore, createStoreEnv, installFetch } from './helpers/test-store.js'

const originalFetch = globalThis.fetch
const originalLog = console.log
const TXID = `0x${'ab'.repeat(32)}`
const URL_BASE = 'https://pimpp.test/p/ep1'

afterEach(() => {
  mock.restoreAll()
  globalThis.fetch = originalFetch
  console.log = originalLog
})

describe('classifyDelivery', () => {
  const table: Array<[number | 'network_error', 'consume' | 'release']> = [
    ['network_error', 'release'],
    [200, 'consume'],
    [201, 'consume'],
    [204, 'consume'],
    [301, 'consume'],
    [304, 'consume'],
    [400, 'consume'],
    [401, 'consume'],
    [403, 'consume'],
    [404, 'consume'],
    [422, 'consume'],
    [429, 'release'],
    [500, 'release'],
    [502, 'release'],
    [503, 'release'],
    [504, 'release'],
  ]
  for (const [input, expected] of table) {
    it(`${String(input)} -> ${expected}`, () => {
      assert.equal(classifyDelivery(input), expected)
    })
  }
})

describe('paid proxy delivery semantics', () => {
  it('consumes the payment, attaches a receipt and counts a paid call on 200', async () => {
    const { redis, env, endpoint } = setup()
    installFetch(redis, () => new Response('ok', { status: 200 }))
    mockVerify()

    const credential = await obtainCredential(env, endpoint)
    const response = await paidRequest(env, endpoint, credential)

    assert.equal(response.status, 200)
    assert.equal(response.headers.get('x-pimpp-payment-status'), 'consumed')
    assert.ok(response.headers.get('payment-receipt'))
    assert.equal(redis.get(`spent:${TXID}`), 'consumed')
    assert.equal(redis.get('calls:ep1'), '1')
  })

  for (const status of [400, 401, 403, 404]) {
    it(`consumes and issues a receipt for upstream ${status}`, async () => {
      const { redis, env, endpoint } = setup()
      installFetch(redis, () => new Response('nope', { status }))
      mockVerify()

      const credential = await obtainCredential(env, endpoint)
      const response = await paidRequest(env, endpoint, credential)

      assert.equal(response.status, status)
      assert.equal(response.headers.get('x-pimpp-payment-status'), 'consumed')
      assert.ok(response.headers.get('payment-receipt'))
      assert.equal(redis.get(`spent:${TXID}`), 'consumed')
      assert.equal(redis.get('calls:ep1'), '1')
    })
  }

  for (const status of [429, 500, 503]) {
    it(`releases the payment without a receipt for upstream ${status} and allows a retry`, async () => {
      const { redis, env, endpoint } = setup()
      let upstreamStatus = status
      installFetch(redis, () => new Response('busy', { status: upstreamStatus }))
      mockVerify()

      const credential = await obtainCredential(env, endpoint)
      const first = await paidRequest(env, endpoint, credential)

      assert.equal(first.status, status)
      assert.equal(first.headers.get('x-pimpp-payment-status'), 'released')
      assert.equal(first.headers.get('payment-receipt'), null)
      assert.equal(redis.get(`spent:${TXID}`), null)
      assert.equal(redis.get('calls:ep1'), null)
      assert.equal(redis.get('calls_released:ep1'), '1')

      upstreamStatus = 200
      const retry = await paidRequest(env, endpoint, credential)
      assert.equal(retry.status, 200)
      assert.equal(retry.headers.get('x-pimpp-payment-status'), 'consumed')
      assert.ok(retry.headers.get('payment-receipt'))
      assert.equal(redis.get(`spent:${TXID}`), 'consumed')
      assert.equal(redis.get('calls:ep1'), '1')
    })
  }

  it('returns 502 released with no receipt when the upstream fetch throws', async () => {
    const { redis, env, endpoint } = setup()
    installFetch(redis, () => {
      throw new TypeError('connection reset')
    })
    mockVerify()

    const credential = await obtainCredential(env, endpoint)
    const response = await paidRequest(env, endpoint, credential)

    assert.equal(response.status, 502)
    assert.equal(response.headers.get('x-pimpp-payment-status'), 'released')
    assert.equal(response.headers.get('payment-receipt'), null)
    const body = (await response.json()) as { error: string; payment: string }
    assert.equal(body.error, 'upstream unavailable')
    assert.equal(body.payment, 'released')
    assert.equal(redis.get(`spent:${TXID}`), null)
  })

  it('treats an upstream timeout as a released delivery', async () => {
    const { redis, env, endpoint } = setup({ PIMP_UPSTREAM_TIMEOUT_MS: '20' })
    installFetch(
      redis,
      (request) =>
        new Promise<Response>((_resolve, reject) => {
          // AbortSignal.timeout timers are unref'd in Node; keep the loop alive until it fires.
          if (request.signal.aborted) {
            reject(new Error('timed out'))
            return
          }
          const keepAlive = setTimeout(() => {}, 5_000)
          request.signal.addEventListener('abort', () => {
            clearTimeout(keepAlive)
            reject(new Error('timed out'))
          })
        }),
    )
    mockVerify()

    const credential = await obtainCredential(env, endpoint)
    const response = await paidRequest(env, endpoint, credential)

    assert.equal(response.status, 502)
    assert.equal(response.headers.get('x-pimpp-payment-status'), 'released')
    assert.equal(response.headers.get('payment-receipt'), null)
    assert.equal(redis.get(`spent:${TXID}`), null)
  })

  it('returns 503 and no challenge when Redis cannot store the challenge', async () => {
    const { redis, env, endpoint } = setup()
    installFetch(redis)
    redis.fail = (command) => String(command[0]).toLowerCase() === 'set'

    const response = await unpaid(env, endpoint)

    assert.equal(response.status, 503)
    assert.equal(response.headers.get('retry-after'), '5')
    assert.deepEqual(await response.json(), { error: 'payment service temporarily unavailable' })
  })

  it('fails closed without contacting the upstream when the store fails during verification', async () => {
    const { redis, env, endpoint } = setup()
    const { upstreamCalls } = installFetch(redis, () => new Response('ok'))
    mockVerify()

    const credential = await obtainCredential(env, endpoint)
    redis.fail = (command) => String(command[0]).toLowerCase() === 'get'
    const response = await paidRequest(env, endpoint, credential)

    assert.notEqual(response.status, 200)
    assert.equal(upstreamCalls.length, 0)
  })

  it('returns 404 without issuing a challenge for an unregistered route', async () => {
    const { redis, env, endpoint } = setup()
    installFetch(redis)

    const response = await handleProxyRequest(
      new Request(`${URL_BASE}/unknown`),
      env,
      endpoint,
      '/unknown',
    )

    assert.equal(response.status, 404)
    assert.equal(redis.commands.length, 0)
  })

  it('blocks a stored legacy private origin at proxy time', async () => {
    const { redis, env } = setup()
    const { upstreamCalls } = installFetch(redis)
    const endpoint = createEndpoint({ originUrl: 'http://10.0.0.5/internal' })

    const response = await handleProxyRequest(new Request(`${URL_BASE}/search`), env, endpoint, '/search')

    assert.equal(response.status, 502)
    assert.deepEqual(await response.json(), { error: 'origin not allowed' })
    assert.equal(upstreamCalls.length, 0)
  })

  it('rate limits challenge issuance per IP and endpoint', async () => {
    const { redis, env, endpoint } = setup({ PIMP_CHALLENGE_RATE_LIMIT_PER_MIN: '2' })
    installFetch(redis)
    const request = () =>
      handleProxyRequest(
        new Request(`${URL_BASE}/search`, { headers: { 'cf-connecting-ip': '1.2.3.4' } }),
        env,
        endpoint,
        '/search',
      )

    assert.equal((await request()).status, 402)
    assert.equal((await request()).status, 402)
    const limited = await request()
    assert.equal(limited.status, 429)
    assert.ok(limited.headers.get('retry-after'))
  })

  it('forwards sanitized headers and never logs upstream query secrets', async () => {
    const { redis, env } = setup()
    const endpoint = createEndpoint({
      upstreamHeaders: { 'x-api-key': 'provider-key' },
      upstreamQuery: { api_key: 'UPSTREAM_QUERY_SECRET' },
    })
    const { upstreamCalls } = installFetch(redis, () => new Response('ok'))
    mockVerify()
    const logs: string[] = []
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(' '))
    }

    const credential = await obtainCredential(env, endpoint)
    const response = await handleProxyRequest(
      new Request(`${URL_BASE}/search?q=CLIENT_QUERY_SECRET`, {
        headers: {
          authorization: credential,
          'cf-connecting-ip': '9.9.9.9',
          cookie: 'session=abc',
          'x-forwarded-for': '6.6.6.6',
        },
      }),
      env,
      endpoint,
      '/search',
    )

    assert.equal(response.status, 200)
    const forwarded = upstreamCalls[0]
    assert.equal(forwarded.headers.get('cookie'), null)
    assert.equal(forwarded.headers.get('authorization'), null)
    assert.equal(forwarded.headers.get('x-forwarded-for'), '9.9.9.9')
    assert.equal(forwarded.headers.get('x-api-key'), 'provider-key')
    assert.equal(forwarded.url.includes('UPSTREAM_QUERY_SECRET'), true)

    const output = logs.join('\n')
    assert.equal(output.includes('UPSTREAM_QUERY_SECRET'), false)
    assert.equal(output.includes('CLIENT_QUERY_SECRET'), false)
    assert.equal(output.includes('provider-key'), false)
  })
})

describe('header filtering', () => {
  it('strips spoofable, hop-by-hop and credential headers from the upstream request', () => {
    const request = new Request('https://pimpp.test/p/ep1/x', {
      headers: {
        authorization: 'Payment abc',
        'cf-connecting-ip': '9.9.9.9',
        'cf-ray': 'abc',
        connection: 'keep-alive, x-custom-hop',
        cookie: 'a=b',
        forwarded: 'for=1.1.1.1',
        'proxy-authorization': 'Basic zzz',
        'true-client-ip': '1.1.1.1',
        'x-custom-hop': 'hop',
        'x-forwarded-for': '6.6.6.6',
        'x-forwarded-proto': 'http',
        'x-keep': 'yes',
        'x-real-ip': '2.2.2.2',
      },
    })
    const headers = buildProxyHeaders(request, 'pimpp.test', { 'x-api-key': 'k' })

    for (const name of [
      'authorization',
      'cf-connecting-ip',
      'cf-ray',
      'connection',
      'cookie',
      'forwarded',
      'proxy-authorization',
      'true-client-ip',
      'x-custom-hop',
      'x-real-ip',
    ]) {
      assert.equal(headers.get(name), null, name)
    }
    assert.equal(headers.get('x-forwarded-for'), '9.9.9.9')
    assert.equal(headers.get('x-forwarded-proto'), 'https')
    assert.equal(headers.get('x-forwarded-host'), 'pimpp.test')
    assert.equal(headers.get('x-keep'), 'yes')
    assert.equal(headers.get('x-api-key'), 'k')
  })

  it('strips payment credential headers but keeps configured upstream headers', () => {
    const request = new Request(`${URL_BASE}/search`, {
      headers: {
        'payment-authorization': 'a',
        'payment-signature': 'b',
        'sign-in-with-x': 'c',
        'x-payment': 'd',
      },
    })
    const stripped = buildProxyHeaders(request, 'pimpp.test', {})
    for (const name of ['payment-authorization', 'payment-signature', 'sign-in-with-x', 'x-payment']) {
      assert.equal(stripped.get(name), null)
    }
    const configured = buildProxyHeaders(request, 'pimpp.test', { 'x-payment': 'owner' })
    assert.equal(configured.get('x-payment'), 'owner')
  })

  it('removes payment response headers forged by the upstream', () => {
    const response = sanitizeUpstreamResponse(
      new Response('ok', {
        headers: { 'payment-receipt': 'r', 'payment-required': 'q', 'payment-response': 's' },
      }),
    )
    for (const name of ['payment-receipt', 'payment-required', 'payment-response']) {
      assert.equal(response.headers.get(name), null)
    }
  })

  it('removes set-cookie from responses and adds nosniff and CSP sandbox', async () => {
    const upstream = new Response('<script>alert(1)</script>', {
      headers: {
        connection: 'close',
        'content-type': 'text/html',
        'set-cookie': 'sid=1; Path=/',
        'x-custom': 'kept',
      },
      status: 201,
      statusText: 'Created',
    })
    const response = sanitizeUpstreamResponse(upstream)

    assert.equal(response.headers.get('set-cookie'), null)
    assert.equal(response.headers.get('connection'), null)
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(response.headers.get('content-security-policy'), 'sandbox')
    assert.equal(response.headers.get('x-custom'), 'kept')
    assert.equal(response.status, 201)
    assert.equal(response.statusText, 'Created')
    assert.equal(await response.text(), '<script>alert(1)</script>')
  })
})

function setup(envOverrides: Partial<Bindings> = {}) {
  const redis = new TestStore()
  const env = createStoreEnv(envOverrides)
  const endpoint = createEndpoint()
  return { endpoint, env, redis }
}

function createEndpoint(overrides: Partial<PimpEndpoint> = {}): PimpEndpoint {
  const payment = createDefaultUsdcBasePayment(
    getAddress('0x742d35cc6634c0532925a3b844bc9e7595f8fe00'),
  )
  return {
    callCount: 0,
    createdAt: 1,
    id: 'ep1',
    originUrl: 'https://api.example.com',
    owner: createWalletOwner(payment),
    payments: [payment],
    routePricesAtomic: { '/search': '10000' },
    upstreamHeaders: {},
    upstreamQuery: {},
    ...overrides,
  }
}

function mockVerify() {
  return mock.method(usdcBaseAdapter, 'verifyTransfer', async () => ({ valid: true }))
}

function unpaid(env: Bindings, endpoint: PimpEndpoint) {
  return handleProxyRequest(new Request(`${URL_BASE}/search`), env, endpoint, '/search')
}

async function obtainCredential(env: Bindings, endpoint: PimpEndpoint) {
  const challengeResponse = await unpaid(env, endpoint)
  assert.equal(challengeResponse.status, 402)
  const challenge = Challenge.fromResponse(challengeResponse)
  return Credential.serialize({ challenge, payload: { txid: TXID } })
}

function paidRequest(env: Bindings, endpoint: PimpEndpoint, credential: string) {
  return handleProxyRequest(
    new Request(`${URL_BASE}/search`, { headers: { authorization: credential } }),
    env,
    endpoint,
    '/search',
  )
}
