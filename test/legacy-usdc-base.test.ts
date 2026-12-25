import assert from 'node:assert/strict'
import { afterEach, describe, it, mock } from 'node:test'
import { Challenge, Receipt } from 'mppx'
import { getAddress } from 'viem'

import { usdcBaseAdapter } from '../src/payments/index.js'
import { createDefaultUsdcBasePayment } from '../src/payments/usdc-base.js'
import { handleProxyRequest } from '../src/proxy.js'
import { createWalletOwner } from '../src/registry.js'
import type { ChallengeState, PimpEndpoint } from '../src/types.js'
import { FakeRedis, createRedisEnv, installFetch } from './helpers/fake-redis.js'

const originalFetch = globalThis.fetch
const originalLog = console.log
const TXID = `0x${'ab'.repeat(32)}`
const URL_BASE = 'https://pimpp.test/p/ep1'
const RECIPIENT = getAddress('0x742d35cc6634c0532925a3b844bc9e7595f8fe00')

afterEach(() => {
  mock.restoreAll()
  globalThis.fetch = originalFetch
  console.log = originalLog
})

function createEndpoint(): PimpEndpoint {
  const payment = createDefaultUsdcBasePayment(RECIPIENT)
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
  }
}

/** A credential header exactly as a pre-rename client builds it: challenge.method is `usdc-base`. */
function legacyHeader(challenge: Challenge.Challenge, txid = TXID, method = 'usdc-base') {
  const json = JSON.stringify({
    challenge: { ...challenge, method, request: Buffer.from(JSON.stringify(challenge.request)).toString('base64url') },
    payload: { txid },
  })
  return `Payment ${Buffer.from(json).toString('base64url')}`
}

async function issue(env: ReturnType<typeof createRedisEnv>, endpoint: PimpEndpoint) {
  const response = await handleProxyRequest(new Request(`${URL_BASE}/search`), env, endpoint, '/search')
  assert.equal(response.status, 402)
  return Challenge.fromResponseList(response)[0]!
}

function paid(env: ReturnType<typeof createRedisEnv>, endpoint: PimpEndpoint, authorization: string) {
  return handleProxyRequest(
    new Request(`${URL_BASE}/search`, { headers: { authorization } }),
    env,
    endpoint,
    '/search',
  )
}

describe('legacy usdc-base credential transition', () => {
  it('accepts a legacy credential for a stored challenge, delivers and consumes', async () => {
    const redis = new FakeRedis()
    const env = createRedisEnv()
    const { upstreamCalls } = installFetch(redis, () => new Response('ok'))
    mock.method(usdcBaseAdapter, 'verifyTransfer', async () => ({ valid: true }))
    const endpoint = createEndpoint()
    const challenge = await issue(env, endpoint)

    const response = await paid(env, endpoint, legacyHeader(challenge))

    assert.equal(response.status, 200)
    assert.equal(response.headers.get('x-pimpp-payment-status'), 'consumed')
    assert.equal(Receipt.deserialize(response.headers.get('payment-receipt')!).reference, TXID)
    assert.equal(redis.get(`spent:${TXID}`), 'consumed')
    assert.equal(redis.get('calls:ep1'), '1')
    assert.equal(upstreamCalls.length, 1)
  })

  it('accepts a challenge stored before the rename (state says usdc-base)', async () => {
    const redis = new FakeRedis()
    const env = createRedisEnv()
    installFetch(redis, () => new Response('ok'))
    mock.method(usdcBaseAdapter, 'verifyTransfer', async () => ({ valid: true }))
    const endpoint = createEndpoint()
    const challenge = await issue(env, endpoint)
    const key = `challenge:${challenge.id}`
    const state = JSON.parse(redis.get(key)!) as ChallengeState
    redis.store.set(key, { value: JSON.stringify({ ...state, paymentMethod: 'usdc-base' }) })

    const response = await paid(env, endpoint, legacyHeader(challenge))
    assert.equal(response.status, 200)
  })

  it('releases the payment when the upstream fails, like the normal path', async () => {
    const redis = new FakeRedis()
    const env = createRedisEnv()
    installFetch(redis, () => new Response('down', { status: 503 }))
    mock.method(usdcBaseAdapter, 'verifyTransfer', async () => ({ valid: true }))
    const endpoint = createEndpoint()
    const challenge = await issue(env, endpoint)

    const response = await paid(env, endpoint, legacyHeader(challenge))

    assert.equal(response.status, 503)
    assert.equal(response.headers.get('x-pimpp-payment-status'), 'released')
    assert.equal(redis.get(`spent:${TXID}`), null)
  })

  it('rejects a legacy credential whose challenge id is unknown', async () => {
    const redis = new FakeRedis()
    const env = createRedisEnv()
    const { upstreamCalls } = installFetch(redis, () => new Response('ok'))
    const verify = mock.method(usdcBaseAdapter, 'verifyTransfer', async () => ({ valid: true }))
    const endpoint = createEndpoint()
    const challenge = await issue(env, endpoint)

    const response = await paid(env, endpoint, legacyHeader({ ...challenge, id: 'x'.repeat(43) }))

    assert.equal(response.status, 402)
    assert.equal(upstreamCalls.length, 0)
    assert.equal(verify.mock.callCount(), 0)
  })

  it('rejects a legacy credential replaying a spent txid', async () => {
    const redis = new FakeRedis()
    const env = createRedisEnv()
    const { upstreamCalls } = installFetch(redis, () => new Response('ok'))
    mock.method(usdcBaseAdapter, 'verifyTransfer', async () => ({ valid: true }))
    const endpoint = createEndpoint()
    const challenge = await issue(env, endpoint)
    redis.store.set(`spent:${TXID}`, { value: 'consumed' })

    const response = await paid(env, endpoint, legacyHeader(challenge))

    assert.notEqual(response.status, 200)
    assert.equal(upstreamCalls.length, 0)
  })
})
