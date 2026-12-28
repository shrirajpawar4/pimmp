import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { verifyTransferWithRpc } from '@pimpp/usdc-base'
import { Challenge, Receipt } from 'mppx'
import { Mppx, evm } from 'mppx/client'
import { encodeAbiParameters, getAddress, keccak256, pad, toBytes, toHex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

import type { SettlementOutcome, X402SettleClient } from '../src/payments/x402-facilitator.js'
import { createDefaultUsdcBasePayment } from '../src/payments/usdc-base.js'
import { handleProxyRequest } from '../src/proxy.js'
import { createWalletOwner } from '../src/registry.js'
import type { PimpEndpoint } from '../src/types.js'
import { FakeRedis, createRedisEnv, installFetch } from './helpers/fake-redis.js'

const originalFetch = globalThis.fetch
const originalLog = console.log
const URL_BASE = 'https://pimpp.test/p/ep1'
const RECIPIENT = getAddress('0x742d35cc6634c0532925a3b844bc9e7595f8fe00')
const TOKEN = '0x036CbD53842c5426634e7929541eC2318f3dCF7e'
const TX = `0x${'cd'.repeat(32)}`
/** Fixed local test key; it holds nothing. */
const account = privateKeyToAccount(`0x${'11'.repeat(32)}`)

beforeEach(() => {
  console.log = () => {}
  mock.method(console, 'error', () => {})
})

afterEach(() => {
  mock.restoreAll()
  globalThis.fetch = originalFetch
  console.log = originalLog
})

describe('x402 paid calls', () => {
  it('delivers a GET after one settlement with both receipt headers', async () => {
    const t = setup()
    const signature = await x402Header(t)
    const response = await call(t, { headers: { 'payment-signature': signature } })

    assert.equal(response.status, 200)
    assert.equal(response.headers.get('x-pimpp-payment-status'), 'consumed')
    const paid = decode(response.headers.get('payment-response')!)
    assert.equal(paid.success, true)
    assert.equal(paid.transaction, TX)
    const receipt = Receipt.deserialize(response.headers.get('payment-receipt')!)
    assert.equal(receipt.method, 'evm')
    assert.equal(receipt.reference, TX)
    assert.equal(t.settleCalls.length, 1)
    assert.equal(t.settleCalls[0]!.requirements.amount, '10000')
    assert.equal(t.settleCalls[0]!.requirements.payTo, RECIPIENT)
    assert.equal(t.settleCalls[0]!.requirements.extra!.paymentFlow, 'upfront')
    assert.equal(t.upstream.length, 1)
    assert.equal(t.upstream[0]!.headers.get('payment-signature'), null)
    assert.match(t.redis.get(claimKey(t))!, /^pending:/)
    assert.equal(t.redis.get('calls:ep1'), '1')
  })

  it('forwards a POST body intact', async () => {
    const t = setup()
    const signature = await x402Header(t, { init: { method: 'POST', body: '{"q":"hello"}' } })
    const response = await call(t, {
      method: 'POST',
      body: '{"q":"hello"}',
      headers: { 'content-type': 'application/json', 'payment-signature': signature },
    })
    assert.equal(response.status, 200)
    assert.equal(t.upstreamBodies[0], '{"q":"hello"}')
    assert.equal(t.settleCalls.length, 1)
  })

  it('accepts a payload without resource or the mppx extension', async () => {
    const t = setup()
    const signature = await x402Header(t, {
      mutate: (payload) => {
        delete payload.resource
        delete payload.extensions
      },
    })
    const response = await call(t, { headers: { 'payment-signature': signature } })
    assert.equal(response.status, 200)
  })

  const tampered: Array<[string, (payload: Payload) => void, Partial<Authorization>]> = [
    ['amount', (p) => { p.accepted.amount = '1' }, { value: '1' }],
    ['payTo', (p) => { p.accepted.payTo = account.address }, { to: account.address }],
    ['network', (p) => { p.accepted.network = 'eip155:8453' }, {}],
    ['resource', (p) => { p.resource = { url: 'https://pimpp.test/p/other/search' } }, {}],
    ['signed value only', () => {}, { value: '1' }],
    ['signed recipient only', () => {}, { to: account.address }],
  ]
  for (const [name, mutate, authorization] of tampered) {
    it(`rejects a wrong ${name} with 402 and no settlement`, async () => {
      const t = setup()
      const signature = await x402Header(t, { mutate, authorization })
      const response = await call(t, { headers: { 'payment-signature': signature } })
      assert.equal(response.status, 402)
      assert.equal(t.settleCalls.length, 0)
      assert.equal(t.upstream.length, 0)
    })
  }

  it('refuses a validBefore that outlives the replay claim', async () => {
    const t = setup()
    const signature = await x402Header(t, {
      authorization: { validBefore: String(now() + 60 * 60 * 24 * 31) },
    })
    const response = await call(t, { headers: { 'payment-signature': signature } })
    assert.equal(response.status, 402)
    assert.equal(t.settleCalls.length, 0)
    assert.equal(claims(t).length, 0)
  })

  it('ignores and strips a payment header on an endpoint without evm', async () => {
    const t = setup()
    const signature = await x402Header(t)
    const plain = { ...t, endpoint: createEndpoint({ payments: [t.endpoint.payments[0]!] }) }
    const response = await call(plain, { headers: { 'payment-signature': signature } })
    assert.equal(response.status, 402)
    assert.equal(response.headers.get('payment-required'), null)
    assert.equal(t.settleCalls.length, 0)
  })
})

describe('x402 settlement outcomes', () => {
  it('rejected: 402, claim released, exactly one settlement attempt', async () => {
    const t = setup({ outcome: { kind: 'rejected', reason: 'insufficient_funds' } })
    const response = await pay(t)
    assert.equal(response.status, 402)
    assert.ok(response.headers.get('payment-required'))
    assert.equal(t.settleCalls.length, 1)
    assert.equal(claims(t).length, 0)
    assert.equal(t.upstream.length, 0)
  })

  it('unknown: 503 with no challenge, claim kept, recorded apart from refunds', async () => {
    const t = setup({ outcome: { kind: 'unknown', reason: 'settlement_pending', transaction: TX } })
    const response = await pay(t)

    assert.equal(response.status, 503)
    assert.equal(response.headers.get('www-authenticate'), null)
    assert.equal(response.headers.get('payment-required'), null)
    assert.equal(response.headers.get('retry-after'), null)
    assert.equal(response.headers.get('x-pimpp-payment-status'), 'settlement-unknown')
    assert.deepEqual(await response.json(), {
      error: 'payment settlement unconfirmed',
      payment: 'unknown',
      message: 'do not pay again; check the authorization on chain',
      transaction: TX,
    })
    assert.equal(t.settleCalls.length, 1)
    assert.equal(t.upstream.length, 0)
    assert.equal(claims(t).length, 1)
    assert.equal(t.redis.lists.get('pimpp:refunds:ep1'), undefined)
    const [record] = t.redis.lists.get('pimpp:settlements-unknown:ep1')!.map((v) => JSON.parse(v))
    assert.equal(record.amountAtomic, '10000')
    assert.equal(record.currency, TOKEN)
    assert.equal(record.recipient, RECIPIENT)
    assert.equal(record.route, '/search')
    assert.equal(record.payer, account.address)
    assert.equal(record.nonce, t.nonce)
    assert.equal(record.transaction, TX)
    assert.ok(record.validBefore && record.at)
  })

  it('a throwing settle client is treated as unknown', async () => {
    const t = setup()
    t.client.settle = async () => {
      throw new Error('boom')
    }
    const response = await pay(t)
    assert.equal(response.status, 503)
    assert.equal(response.headers.get('x-pimpp-payment-status'), 'settlement-unknown')
    assert.equal(claims(t).length, 1)
  })

  it('unavailable: 503 with retry-after and the claim released', async () => {
    const t = setup({ outcome: { kind: 'unavailable', reason: 'HTTP 401' } })
    const response = await pay(t)
    assert.equal(response.status, 503)
    assert.equal(response.headers.get('retry-after'), '5')
    assert.equal(response.headers.get('payment-required'), null)
    assert.equal(claims(t).length, 0)
    assert.equal(t.settleCalls.length, 1)
    assert.equal(t.upstream.length, 0)
  })

  it('used: 409 and the claim kept', async () => {
    const t = setup({ outcome: { kind: 'used' } })
    const response = await pay(t)
    assert.equal(response.status, 409)
    assert.equal(response.headers.get('payment-required'), null)
    assert.equal(claims(t).length, 1)
    assert.equal(t.upstream.length, 0)
  })

  it('refuses a sequential replay with 409', async () => {
    const t = setup()
    const signature = await x402Header(t)
    const headers = { 'payment-signature': signature }
    assert.equal((await call(t, { headers })).status, 200)
    const replay = await call(t, { headers })
    assert.equal(replay.status, 409)
    assert.equal(replay.headers.get('x-pimpp-payment-status'), 'consumed')
    assert.equal(replay.headers.get('payment-required'), null)
    assert.deepEqual(await replay.json(), { error: 'payment already used', payment: 'consumed' })
    assert.equal(t.settleCalls.length, 1)
    assert.equal(t.upstream.length, 1)
  })

  it('lets one of two concurrent requests win', async () => {
    const t = setup()
    const signature = await x402Header(t)
    const headers = { 'payment-signature': signature }
    const responses = await Promise.all([call(t, { headers }), call(t, { headers })])
    assert.deepEqual(responses.map((r) => r.status).sort(), [200, 409])
    assert.equal(t.settleCalls.length, 1)
    assert.equal(t.upstream.length, 1)
  })

  it('never settles when the replay claim cannot be written', async () => {
    const t = setup()
    const signature = await x402Header(t)
    t.redis.fail = (command) => String(command[1]).startsWith('spent:evm:')
    const response = await call(t, { headers: { 'payment-signature': signature } })
    assert.equal(response.status, 503)
    assert.equal(response.headers.get('retry-after'), '5')
    assert.equal(response.headers.get('payment-required'), null)
    assert.equal(t.settleCalls.length, 0)
    assert.equal(t.upstream.length, 0)
  })

  for (const failure of [503, 'network'] as const) {
    it(`records a refund when the upstream fails with ${failure} after settlement`, async () => {
      const t = setup({
        upstream: () => {
          if (failure === 'network') throw new TypeError('reset')
          return new Response('busy', { status: failure })
        },
      })
      const response = await pay(t)
      assert.equal(response.status, failure === 'network' ? 502 : 503)
      assert.equal(response.headers.get('x-pimpp-payment-status'), 'refund-owed')
      assert.ok(response.headers.get('payment-receipt'))
      const [record] = t.redis.lists.get('pimpp:refunds:ep1')!.map((v) => JSON.parse(v))
      assert.equal(record.payer, account.address)
      assert.equal(record.reference, TX)
      assert.equal(record.amountAtomic, '10000')
      assert.equal(claims(t).length, 1)
    })
  }
})

describe('native MPP evm credentials', () => {
  it('succeeds against the stored challenge, then refuses the replay', async () => {
    const t = setup()
    const authorization = await nativeCredential(t)
    const response = await call(t, { headers: { authorization } })
    assert.equal(response.status, 200)
    assert.ok(response.headers.get('payment-receipt'))
    assert.equal(response.headers.get('payment-response'), null)
    assert.equal(t.settleCalls.length, 1)
    assert.equal(t.upstream[0]!.headers.get('authorization'), null)
    assert.equal((await call(t, { headers: { authorization } })).status, 409)
    assert.equal(t.settleCalls.length, 1)
  })

  it('returns 402 without settling when the stored challenge is missing', async () => {
    const t = setup()
    const authorization = await nativeCredential(t)
    for (const key of [...t.redis.store.keys()]) {
      if (key.startsWith('challenge:')) t.redis.store.delete(key)
    }
    const response = await call(t, { headers: { authorization } })
    assert.equal(response.status, 402)
    assert.equal(t.settleCalls.length, 0)
    assert.equal(claims(t).length, 0)
  })

  it('returns 402 without settling when the challenge belongs to another endpoint', async () => {
    const t = setup()
    const authorization = await nativeCredential(t)
    for (const [key, entry] of t.redis.store) {
      if (key.startsWith('challenge:')) {
        entry.value = JSON.stringify({ ...JSON.parse(entry.value), endpointId: 'other' })
      }
    }
    const response = await call(t, { headers: { authorization } })
    assert.equal(response.status, 402)
    assert.equal(t.settleCalls.length, 0)
  })
})

/**
 * x402 settles on the same chain and token that `usdcbase` verifies by txid. A settlement
 * transaction must never be redeemable a second time as a `usdcbase` payment.
 */
describe('usdcbase and EIP-3009 settlement transactions', () => {
  const usdc = createDefaultUsdcBasePayment(RECIPIENT)
  const token = usdc.token as `0x${string}`
  const transferLog = {
    address: token,
    data: encodeAbiParameters([{ type: 'uint256' }], [10000n]),
    topics: [
      keccak256(toBytes('Transfer(address,address,uint256)')),
      pad(account.address),
      pad(RECIPIENT),
    ],
  }
  const authorizationUsed = (address: string) => ({
    address,
    data: '0x',
    topics: [
      keccak256(toBytes('AuthorizationUsed(address,bytes32)')),
      pad(account.address),
      pad('0x01'),
    ],
  })
  const verify = (logs: unknown[]) =>
    verifyTransferWithRpc({
      challengeId: 'c',
      txid: TX,
      request: {
        amount: '10000',
        currency: 'usdc',
        recipient: RECIPIENT,
        methodDetails: { chainId: 8453, network: 'base', token: usdc.token },
      },
      client: {
        async getTransactionReceipt() {
          return { blockNumber: 1n, logs, status: 'success' }
        },
        async getBlockNumber() {
          return 10n
        },
      },
    } as never)

  it('accepts a plain transfer', async () => {
    assert.equal((await verify([transferLog])).valid, true)
  })

  it('returns invalid when AuthorizationUsed precedes the transfer', async () => {
    assert.equal((await verify([authorizationUsed(token), transferLog])).valid, false)
  })

  it('returns invalid when AuthorizationUsed follows the transfer', async () => {
    assert.equal((await verify([transferLog, authorizationUsed(token)])).valid, false)
  })

  it('ignores AuthorizationUsed from another contract', async () => {
    const other = authorizationUsed('0x2222222222222222222222222222222222222222')
    assert.equal((await verify([other, transferLog])).valid, true)
    assert.equal((await verify([transferLog, other])).valid, true)
  })
})

type Authorization = {
  from: `0x${string}`
  nonce: `0x${string}`
  to: `0x${string}`
  validAfter: string
  validBefore: string
  value: string
}

type Payload = {
  accepted: Record<string, any>
  extensions?: unknown
  payload: { authorization: Authorization; signature: string }
  resource?: { url: string }
  x402Version: 2
}

type Setup = ReturnType<typeof setup>

function setup(
  options: { outcome?: SettlementOutcome; upstream?: () => Response } = {},
) {
  const redis = new FakeRedis()
  const env = createRedisEnv({ X402_ENABLED: 'true', X402_NETWORK: 'testnet' })
  const settleCalls: Array<{ requirements: Record<string, any> }> = []
  const client: X402SettleClient = {
    async settle(_payload, requirements) {
      settleCalls.push({ requirements })
      return (
        options.outcome ?? {
          kind: 'settled',
          response: { success: true, network: requirements.network, transaction: TX },
        }
      )
    },
  }
  const upstreamBodies: string[] = []
  const { upstreamCalls } = installFetch(redis, async (request) => {
    upstreamBodies.push(await request.text())
    return options.upstream ? options.upstream() : new Response('ok')
  })
  return {
    client,
    endpoint: createEndpoint(),
    env,
    nonce: '',
    redis,
    settleCalls,
    upstream: upstreamCalls,
    upstreamBodies,
  }
}

function createEndpoint(overrides: Partial<PimpEndpoint> = {}): PimpEndpoint {
  const usdc = createDefaultUsdcBasePayment(RECIPIENT)
  return {
    callCount: 0,
    createdAt: 1,
    id: 'ep1',
    originUrl: 'https://api.example.com',
    owner: createWalletOwner(usdc),
    payments: [usdc, { method: 'evm', recipient: RECIPIENT }],
    routePricesAtomic: { '/search': '10000' },
    upstreamHeaders: {},
    upstreamQuery: {},
    ...overrides,
  }
}

function call(t: Setup, init: RequestInit = {}) {
  return handleProxyRequest(
    new Request(`${URL_BASE}/search?q=1`, init),
    t.env,
    t.endpoint,
    '/search',
    undefined,
    { x402Client: t.client },
  )
}

async function pay(t: Setup) {
  return call(t, { headers: { 'payment-signature': await x402Header(t) } })
}

function now() {
  return Math.floor(Date.now() / 1000)
}

function decode(header: string) {
  return JSON.parse(Buffer.from(header, 'base64').toString())
}

/** Builds a PAYMENT-SIGNATURE the way a stock x402 v2 client does, from the 402. */
async function x402Header(
  t: Setup,
  options: {
    authorization?: Partial<Authorization>
    init?: RequestInit
    mutate?: (payload: Payload) => void
  } = {},
) {
  const challenge = await call(t, options.init)
  assert.equal(challenge.status, 402)
  const required = decode(challenge.headers.get('payment-required')!)
  const accepted = required.accepts[0]
  const authorization: Authorization = {
    from: account.address,
    nonce: toHex(crypto.getRandomValues(new Uint8Array(32))),
    to: accepted.payTo,
    validAfter: '0',
    validBefore: String(now() + accepted.maxTimeoutSeconds),
    value: accepted.amount,
    ...options.authorization,
  }
  t.nonce = authorization.nonce
  const signature = await account.signTypedData({
    domain: {
      name: accepted.extra.name,
      version: accepted.extra.version,
      chainId: 84532,
      verifyingContract: accepted.asset,
    },
    types: {
      TransferWithAuthorization: [
        { name: 'from', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' },
      ],
    },
    primaryType: 'TransferWithAuthorization',
    message: {
      ...authorization,
      validAfter: BigInt(authorization.validAfter),
      validBefore: BigInt(authorization.validBefore),
      value: BigInt(authorization.value),
    },
  })
  const payload: Payload = {
    x402Version: 2,
    accepted,
    resource: required.resource,
    payload: { authorization, signature },
  }
  options.mutate?.(payload)
  return Buffer.from(JSON.stringify(payload)).toString('base64')
}

async function nativeCredential(t: Setup) {
  const response = await call(t)
  assert.deepEqual(Challenge.fromResponseList(response).map((c) => c.method), ['usdcbase', 'evm'])
  const client = Mppx.create({
    methods: [evm({ account, currencies: [evm.assets.baseSepolia.USDC], maxAmount: '0.05' })],
    polyfill: false,
  })
  return client.createCredential(response)
}

function claims(t: Setup) {
  return [...t.redis.store.keys()].filter((key) => key.startsWith('spent:evm:'))
}

function claimKey(t: Setup) {
  return `spent:${`evm:84532:${TOKEN}:${account.address}:${t.nonce}`.toLowerCase()}`
}
