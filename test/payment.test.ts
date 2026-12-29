import assert from 'node:assert/strict'
import { afterEach, describe, it, mock } from 'node:test'
import { USDC_BASE_ADDRESS, USDC_BASE_CHAIN_ID } from '@pimpp/usdc-base'
import { getAddress } from 'viem'

import { resolvePaymentVerification, validateAndConsumePayment } from '../src/payment.js'
import { createDefaultUsdcBasePayment } from '../src/payments/usdc-base.js'
import { getPaymentEntry, usdcBaseAdapter } from '../src/payments/index.js'
import { createWalletOwner } from '../src/registry.js'
import { CHALLENGE_STORE_MARGIN_SECONDS, claimTxid, DEFAULT_SPENT_TTL_SECONDS, storeChallenge } from '../src/replay.js'
import type { Bindings, ChallengeState, LegacyChallengeState, PimpEndpoint } from '../src/types.js'

const originalFetch = globalThis.fetch
const TX1 = `0x${'1'.repeat(64)}`
const TX2 = `0x${'2'.repeat(64)}`

afterEach(() => {
  mock.restoreAll()
  globalThis.fetch = originalFetch
})

describe('resolvePaymentVerification', () => {
  it('accepts the current usdcbase challenge snapshot', () => {
    const endpoint = createEndpoint()
    const result = resolvePaymentVerification({
      challenge: createChallenge(endpoint),
      endpoint,
      now: 1_000,
    })

    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.matchedRoute.path, '/search')
    assert.equal(result.chargeRequest.recipient, getPaymentEntry(endpoint, 'usdcbase')!.recipient)
  })

  it('treats a challenge state stored with the pre-rename usdc-base id as usdcbase', () => {
    const endpoint = createEndpoint()
    const challenge = {
      ...createChallenge(endpoint),
      paymentMethod: 'usdc-base',
    } as unknown as ChallengeState
    const result = resolvePaymentVerification({ challenge, endpoint, now: 1_000 })
    assert.equal(result.ok, true)
  })

  it('rejects a mismatched challenge payment method', () => {
    const endpoint = createEndpoint()
    const challenge = {
      ...createChallenge(endpoint),
      paymentMethod: 'tempo-usd',
    } as unknown as ChallengeState

    const result = resolvePaymentVerification({
      challenge,
      endpoint,
      now: 1_000,
    })

    assert.deepEqual(result, {
      ok: false,
      error: 'challenge payment method mismatch',
    })
  })

  it('rejects challenges whose stored amount no longer matches the route price', () => {
    const endpoint = createEndpoint({
      routePricesAtomic: {
        '/search': '20000',
      },
    })

    const result = resolvePaymentVerification({
      challenge: createChallenge(createEndpoint()),
      endpoint,
      now: 1_000,
    })

    assert.deepEqual(result, {
      ok: false,
      error: 'challenge payment details mismatch',
    })
  })

  it('rejects challenges whose stored token details do not match the endpoint method config', () => {
    const endpoint = createEndpoint()
    const challenge = createChallenge(endpoint, {
      chargeRequest: {
        amount: '10000',
        currency: 'usdc',
        recipient: getPaymentEntry(endpoint, 'usdcbase')!.recipient,
        description: 'Proxy access for endpoint-1/search',
        methodDetails: {
          chainId: USDC_BASE_CHAIN_ID,
          network: 'base',
          token: getAddress('0x0000000000000000000000000000000000000001'),
        },
      },
    })

    const result = resolvePaymentVerification({
      challenge,
      endpoint,
      now: 1_000,
    })

    assert.deepEqual(result, {
      ok: false,
      error: 'challenge payment details mismatch',
    })
  })

  it('accepts legacy challenge state for the existing usdcbase flow', () => {
    const endpoint = createEndpoint()
    const legacyChallenge: LegacyChallengeState = {
      endpointId: endpoint.id,
      expectedAmount: '10000',
      expectedRecipient: getPaymentEntry(endpoint, 'usdcbase')!.recipient,
      expiresAt: 5_000,
      routePath: '/search',
    }

    const result = resolvePaymentVerification({
      challenge: legacyChallenge,
      endpoint,
      now: 1_000,
    })

    assert.equal(result.ok, true)
  })
})

describe('validateAndConsumePayment', () => {
  it('returns already spent before verifier dispatch on fast-fail replay', async () => {
    const verifyTransfer = mock.method(usdcBaseAdapter, 'verifyTransfer', async () => ({
      valid: true,
    }))
    const redis = mockRedis([{ result: '1' }])

    const result = await validateAndConsumePayment({
      challengeId: 'challenge-1',
      endpoint: createEndpoint(),
      env: createEnv(),
      txid: TX1,
    })

    assert.deepEqual(result, { valid: false, error: 'transaction already spent' })
    assert.equal(verifyTransfer.mock.callCount(), 0)
    assert.deepEqual(redis.commands, [[['get', `spent:${TX1}`]]])
  })

  it('returns valid after transfer verification and successful atomic claim', async () => {
    const endpoint = createEndpoint()
    const verifyTransfer = mock.method(usdcBaseAdapter, 'verifyTransfer', async () => ({
      valid: true,
    }))
    const redis = mockRedis([
      { result: null },
      { result: JSON.stringify(createFreshChallenge(endpoint)) },
      { result: true },
    ])

    const result = await validateAndConsumePayment({
      challengeId: 'challenge-1',
      endpoint,
      env: createEnv(),
      txid: TX1,
    })

    assert.deepEqual(result, { valid: true, txid: TX1 })
    assert.equal(verifyTransfer.mock.callCount(), 1)
    assert.deepEqual(redis.commands.at(-1), [
      ['set', `spent:${TX1}`, 'pending:challenge-1', { nx: true, ex: DEFAULT_SPENT_TTL_SECONDS }],
    ])
  })

  it('returns already spent when the atomic claim loses after valid verification', async () => {
    const endpoint = createEndpoint()
    const verifyTransfer = mock.method(usdcBaseAdapter, 'verifyTransfer', async () => ({
      valid: true,
    }))
    const redis = mockRedis([
      { result: null },
      { result: JSON.stringify(createFreshChallenge(endpoint)) },
      { result: false },
    ])

    const result = await validateAndConsumePayment({
      challengeId: 'challenge-1',
      endpoint,
      env: createEnv(),
      txid: TX1,
    })

    assert.deepEqual(result, { valid: false, error: 'transaction already spent' })
    assert.equal(verifyTransfer.mock.callCount(), 1)
    assert.deepEqual(redis.commands.at(-1), [
      ['set', `spent:${TX1}`, 'pending:challenge-1', { nx: true, ex: DEFAULT_SPENT_TTL_SECONDS }],
    ])
  })

  it('does not claim the txid when transfer verification fails', async () => {
    const endpoint = createEndpoint()
    mock.method(usdcBaseAdapter, 'verifyTransfer', async () => ({
      valid: false,
    }))
    const redis = mockRedis([
      { result: null },
      { result: JSON.stringify(createFreshChallenge(endpoint)) },
    ])

    const result = await validateAndConsumePayment({
      challengeId: 'challenge-1',
      endpoint,
      env: createEnv(),
      txid: TX1,
    })

    assert.deepEqual(result, {
      valid: false,
      error: 'payment transfer did not match challenge',
    })
    assert.deepEqual(redis.commands, [
      [['get', `spent:${TX1}`]],
      [['get', 'challenge:challenge-1']],
    ])
  })
})

describe('claimTxid', () => {
  it('uses set-if-absent with the spent TTL and returns whether it claimed', async () => {
    const redis = mockRedis([{ result: true }, { result: false }])

    assert.equal(await claimTxid(createEnv(), TX1, 'challenge-1'), true)
    assert.equal(await claimTxid(createEnv(), TX2), false)
    assert.deepEqual(redis.commands, [
      [['set', `spent:${TX1}`, 'pending:challenge-1', { nx: true, ex: DEFAULT_SPENT_TTL_SECONDS }]],
      [['set', `spent:${TX2}`, 'pending:unknown', { nx: true, ex: DEFAULT_SPENT_TTL_SECONDS }]],
    ])
  })

  it('uses the configured spent TTL for claims', async () => {
    const redis = mockRedis([{ result: true }])

    assert.equal(
      await claimTxid(createEnv({ PIMP_SPENT_TTL_SECONDS: '9999999' }), TX1, 'challenge-1'),
      true,
    )
    assert.deepEqual(redis.commands, [
      [['set', `spent:${TX1}`, 'pending:challenge-1', { nx: true, ex: 9999999 }]],
    ])
  })

  it('never uses a spent TTL below the challenge TTL plus one hour', async () => {
    const redis = mockRedis([{ result: true }])

    await claimTxid(createEnv({ PIMP_SPENT_TTL_SECONDS: '42' }), TX1, 'challenge-1')
    assert.deepEqual(redis.commands, [
      [['set', `spent:${TX1}`, 'pending:challenge-1', { nx: true, ex: 300 + 3600 }]],
    ])
  })

  it('defaults the spent TTL to 30 days', () => {
    assert.equal(DEFAULT_SPENT_TTL_SECONDS, 2_592_000)
  })
})

describe('storeChallenge', () => {
  it('uses the configured challenge TTL for challenge writes', async () => {
    const endpoint = createEndpoint()
    const redis = mockRedis([{ result: true }])

    await storeChallenge(
      createEnv({ PIMP_CHALLENGE_TTL_SECONDS: '123' }),
      'challenge-1',
      createChallenge(endpoint),
    )

    assert.equal(redis.commands.length, 1)
    assert.equal(redis.commands[0][0][0], 'set')
    assert.equal(redis.commands[0][0][1], 'challenge:challenge-1')
    assert.deepEqual(redis.commands[0][0].at(-1), { ex: 123 + CHALLENGE_STORE_MARGIN_SECONDS })
  })
})

function createEndpoint(overrides: Partial<PimpEndpoint> = {}): PimpEndpoint {
  const recipient = getAddress('0x742d35cc6634c0532925a3b844bc9e7595f8fe00')
  const payment = createDefaultUsdcBasePayment(recipient)
  return {
    callCount: 0,
    createdAt: 1,
    id: 'endpoint-1',
    originUrl: 'https://api.example.com',
    owner: createWalletOwner(payment),
    payments: [payment],
    routePricesAtomic: {
      '/search': '10000',
    },
    upstreamHeaders: {},
    upstreamQuery: {},
    ...overrides,
  }
}

function createChallenge(
  endpoint: PimpEndpoint,
  overrides: Partial<ChallengeState> = {},
): ChallengeState {
  const adapter = usdcBaseAdapter

  return {
    endpointId: endpoint.id,
    expiresAt: 5_000,
    routePath: '/search',
    paymentMethod: 'usdcbase',
    chargeRequest: adapter.serializeChargeRequest(
      adapter.buildChargeRequest(endpoint, { path: '/search', priceAtomic: '10000' }),
    ),
    ...overrides,
  }
}

function createFreshChallenge(endpoint: PimpEndpoint) {
  return createChallenge(endpoint, {
    expiresAt: Date.now() + 60_000,
  })
}

function createEnv(overrides: Partial<Bindings> = {}): Bindings {
  return {
    BASE_RPC_URL: 'https://base.example.com',
    ENDPOINTS: {} as KVNamespace,
    GATEWAY_CACHE: {} as KVNamespace,
    PIMP_DATA_KEY: 'data-key',
    PIMP_DESTINATION_WALLET: getAddress('0x742d35cc6634c0532925a3b844bc9e7595f8fe00'),
    PIMP_SECRET: 'secret',
    STORE: mockStore,
    ...overrides,
  }
}

let answerStoreCall: (commands: unknown[][]) => unknown[] = () => {
  throw new Error('unexpected store call')
}

const mockStore = {
  idFromName: (name: string) => name,
  get: () => ({ exec: async (commands: unknown[][]) => answerStoreCall(commands) }),
} as unknown as DurableObjectNamespace

/** Answers each store call with the next queued result and records its batch. */
function mockRedis(results: Array<{ result: unknown }>) {
  const commands: unknown[][][] = []

  answerStoreCall = (batch) => {
    commands.push(structuredClone(batch))
    const result = results.shift()
    assert.ok(result, `unexpected store call: ${JSON.stringify(batch)}`)
    return [result.result]
  }

  return { commands }
}
