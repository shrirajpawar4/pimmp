import assert from 'node:assert/strict'
import { afterEach, describe, it, mock } from 'node:test'
import { getAddress } from 'viem'

import { resolvePaymentVerification, validateAndConsumePayment } from '../src/payment.js'
import { getPaymentAdapter, usdcBaseAdapter } from '../src/payments/index.js'
import { createDefaultUsdcBasePayment } from '../src/payments/usdc-base.js'
import { createWalletOwner } from '../src/registry.js'
import { finalizeTxid, releaseTxid } from '../src/replay.js'
import type { ChallengeState, PimpEndpoint } from '../src/types.js'
import { FakeRedis, createRedisEnv, installFetch } from './helpers/fake-redis.js'

const originalFetch = globalThis.fetch
const LOWER = `0x${'ab'.repeat(32)}`
const UPPER = `0x${'AB'.repeat(32)}`

afterEach(() => {
  mock.restoreAll()
  globalThis.fetch = originalFetch
})

describe('txid canonicalization', () => {
  it('rejects the same transaction replayed with different hex casing', async () => {
    const { redis, env, endpoint } = setup()
    installFetch(redis)
    mockVerify()
    seedChallenge(redis, endpoint, 'c1')
    seedChallenge(redis, endpoint, 'c2')

    const first = await validateAndConsumePayment({ challengeId: 'c1', endpoint, env, txid: LOWER })
    const second = await validateAndConsumePayment({ challengeId: 'c2', endpoint, env, txid: UPPER })

    assert.deepEqual(first, { valid: true, txid: LOWER })
    assert.deepEqual(second, { valid: false, error: 'transaction already spent' })
  })

  it('normalizes a mixed-case txid to lowercase before verification and claim', async () => {
    const { redis, env, endpoint } = setup()
    installFetch(redis)
    const verify = mockVerify()
    seedChallenge(redis, endpoint, 'c1')

    const result = await validateAndConsumePayment({ challengeId: 'c1', endpoint, env, txid: UPPER })

    assert.deepEqual(result, { valid: true, txid: LOWER })
    assert.equal((verify.mock.calls[0].arguments[0] as { txid: string }).txid, LOWER)
    assert.ok(redis.get(`spent:${LOWER}`))
    assert.equal(redis.get(`spent:${UPPER}`), null)
  })

  it('honours legacy spent markers keyed by the raw mixed-case string', async () => {
    const { redis, env, endpoint } = setup()
    installFetch(redis)
    mockVerify()
    seedChallenge(redis, endpoint, 'c1')
    redis.store.set(`spent:${UPPER}`, { value: '1' })

    const result = await validateAndConsumePayment({ challengeId: 'c1', endpoint, env, txid: UPPER })
    assert.deepEqual(result, { valid: false, error: 'transaction already spent' })
  })

  for (const bad of ['tx-1', '0x', `0x${'a'.repeat(63)}`, `0x${'g'.repeat(64)}`, `${'a'.repeat(64)}`, `0x${'a'.repeat(65)}`]) {
    it(`rejects malformed txid ${bad.slice(0, 12)}`, async () => {
      const { redis, env, endpoint } = setup()
      installFetch(redis)
      const verify = mockVerify()

      const result = await validateAndConsumePayment({ challengeId: 'c1', endpoint, env, txid: bad })

      assert.deepEqual(result, { valid: false, error: 'invalid transaction id' })
      assert.equal(verify.mock.callCount(), 0)
      assert.equal(redis.commands.length, 0)
    })
  }
})

describe('concurrent payment consumption', () => {
  it('lets exactly one of many parallel attempts with the same txid succeed', async () => {
    const { redis, env, endpoint } = setup()
    installFetch(redis)
    mockVerify()
    seedChallenge(redis, endpoint, 'c1')

    const results = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        validateAndConsumePayment({
          challengeId: 'c1',
          endpoint,
          env,
          txid: index % 2 === 0 ? LOWER : UPPER,
        }),
      ),
    )

    assert.equal(results.filter((result) => result.valid).length, 1)
  })
})

describe('spent marker lifecycle', () => {
  it('finalizes only an existing marker and releases only a matching pending marker', async () => {
    const { redis, env } = setup()
    installFetch(redis)

    assert.equal(await finalizeTxid(env, LOWER), false)
    redis.store.set(`spent:${LOWER}`, { value: 'pending:c1' })
    assert.equal(await releaseTxid(env, LOWER, 'other'), false)
    assert.ok(redis.get(`spent:${LOWER}`))
    assert.equal(await releaseTxid(env, LOWER, 'c1'), true)
    assert.equal(redis.get(`spent:${LOWER}`), null)

    redis.store.set(`spent:${LOWER}`, { value: 'pending:c1' })
    assert.equal(await finalizeTxid(env, LOWER), true)
    assert.equal(redis.get(`spent:${LOWER}`), 'consumed')
    assert.equal(await releaseTxid(env, LOWER, 'c1'), false)
  })
})

describe('challenge binding', () => {
  it('rejects an expired challenge', () => {
    const endpoint = createEndpoint()
    const result = resolvePaymentVerification({
      challenge: createChallenge(endpoint, { expiresAt: 500 }),
      endpoint,
      now: 1_000,
    })
    assert.deepEqual(result, { ok: false, error: 'challenge expired' })
  })

  it('rejects a challenge issued for endpoint A when used at endpoint B', () => {
    const endpointA = createEndpoint({ id: 'endpoint-a' })
    const endpointB = createEndpoint({ id: 'endpoint-b' })
    const result = resolvePaymentVerification({
      challenge: createChallenge(endpointA),
      endpoint: endpointB,
      now: 1_000,
    })
    assert.deepEqual(result, { ok: false, error: 'challenge endpoint mismatch' })
  })

  it('rejects a route mismatch', () => {
    const endpoint = createEndpoint({ routePricesAtomic: { '/search': '10000' } })
    const result = resolvePaymentVerification({
      challenge: createChallenge(endpoint, { routePath: '/other' }),
      endpoint,
      now: 1_000,
    })
    assert.deepEqual(result, { ok: false, error: 'challenge route mismatch' })
  })

  it('rejects a challenge whose stored price no longer matches after re-pricing', () => {
    const original = createEndpoint()
    const repriced = createEndpoint({ routePricesAtomic: { '/search': '99999' } })
    const result = resolvePaymentVerification({
      challenge: createChallenge(original),
      endpoint: repriced,
      now: 1_000,
    })
    assert.deepEqual(result, { ok: false, error: 'challenge payment details mismatch' })
  })

  it('derives issuedAt for legacy challenge states from expiry minus the challenge TTL', () => {
    const endpoint = createEndpoint()
    const result = resolvePaymentVerification({
      challenge: {
        endpointId: endpoint.id,
        expectedAmount: '10000',
        expectedRecipient: endpoint.payment.recipient,
        expiresAt: 400_000,
        routePath: '/search',
      },
      endpoint,
      now: 1_000,
    })
    assert.equal(result.ok, true)
    if (result.ok) assert.equal(result.issuedAt, 100_000)
  })

  it('passes notBefore derived from issuedAt minus 30 seconds to the verifier', async () => {
    const { redis, env, endpoint } = setup()
    installFetch(redis)
    const verify = mockVerify()
    const state = createChallenge(endpoint, { expiresAt: Date.now() + 60_000, issuedAt: 1_700_000_000_000 })
    redis.store.set('challenge:c1', { value: JSON.stringify(state) })

    await validateAndConsumePayment({ challengeId: 'c1', endpoint, env, txid: LOWER })

    assert.equal(
      (verify.mock.calls[0].arguments[0] as { notBefore: number }).notBefore,
      1_700_000_000 - 30,
    )
  })

  it('fails closed (invalid) when the verifier throws', async () => {
    const { redis, env, endpoint } = setup()
    installFetch(redis)
    mock.method(usdcBaseAdapter, 'verifyTransfer', async () => {
      throw new Error('rpc down')
    })
    seedChallenge(redis, endpoint, 'c1')

    const result = await validateAndConsumePayment({ challengeId: 'c1', endpoint, env, txid: LOWER })
    assert.equal(result.valid, false)
    assert.equal(redis.get(`spent:${LOWER}`), null)
  })
})

function setup() {
  return { endpoint: createEndpoint(), env: createRedisEnv(), redis: new FakeRedis() }
}

function mockVerify() {
  return mock.method(usdcBaseAdapter, 'verifyTransfer', async () => ({ valid: true }))
}

function seedChallenge(redis: FakeRedis, endpoint: PimpEndpoint, id: string) {
  const state = createChallenge(endpoint, { expiresAt: Date.now() + 60_000, issuedAt: Date.now() })
  redis.store.set(`challenge:${id}`, { value: JSON.stringify(state) })
}

function createEndpoint(overrides: Partial<PimpEndpoint> = {}): PimpEndpoint {
  const payment = createDefaultUsdcBasePayment(
    getAddress('0x742d35cc6634c0532925a3b844bc9e7595f8fe00'),
  )
  return {
    callCount: 0,
    createdAt: 1,
    id: 'endpoint-1',
    originUrl: 'https://api.example.com',
    owner: createWalletOwner(payment),
    payment,
    routePricesAtomic: { '/search': '10000' },
    upstreamHeaders: {},
    upstreamQuery: {},
    ...overrides,
  }
}

function createChallenge(
  endpoint: PimpEndpoint,
  overrides: Partial<ChallengeState> = {},
): ChallengeState {
  const adapter = getPaymentAdapter(endpoint.payment.method)
  const route = endpoint.routePricesAtomic?.['/search'] ?? '10000'
  return {
    endpointId: endpoint.id,
    expiresAt: 5_000,
    issuedAt: 1_000,
    routePath: '/search',
    paymentMethod: endpoint.payment.method,
    chargeRequest: adapter.serializeChargeRequest(
      adapter.buildChargeRequest(endpoint, { path: '/search', priceAtomic: route }),
    ),
    ...overrides,
  }
}
