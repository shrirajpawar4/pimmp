import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { Challenge, Credential, Method, Receipt } from 'mppx'
import { Mppx, evm } from 'mppx/client'
import { Methods as TempoMethods } from 'mppx/tempo'
import { privateKeyToAccount } from 'viem/accounts'
import { USDC_BASE_ADDRESS } from '@pimpp/usdc-base'

import { usdcBaseAdapter } from '../src/payments/index.js'
import { TEMPO_OUSD_ADDRESS, type TempoMethodFactory } from '../src/payments/tempo.js'
import { createDefaultUsdcBasePayment } from '../src/payments/usdc-base.js'
import type { PaymentHandlerDeps } from '../src/payments/types.js'
import { handleProxyRequest } from '../src/proxy.js'
import { createWalletOwner } from '../src/registry.js'
import type { Bindings, PaymentRecord, PimpEndpoint } from '../src/types.js'
import { OWNER } from './helpers/managed-fixtures.js'
import { FakeRedis, createRedisEnv, installFetch } from './helpers/fake-redis.js'

const originalFetch = globalThis.fetch
const originalLog = console.log
const originalError = console.error
const URL_SEARCH = 'https://pimpp.test/p/ep1/search'
const TXID = `0x${'ab'.repeat(32)}`
const HASH = `0x${'cd'.repeat(32)}`
const SEPOLIA_USDC = evm.assets.baseSepolia.USDC.address
const account = privateKeyToAccount(`0x${'11'.repeat(32)}`)

beforeEach(() => {
  console.log = () => {}
  console.error = () => {}
  mock.method(usdcBaseAdapter, 'verifyTransfer', async () => ({ valid: true }))
})

afterEach(() => {
  mock.restoreAll()
  globalThis.fetch = originalFetch
  console.log = originalLog
  console.error = originalError
})

describe('payment records', () => {
  it('writes one usdcbase record and its earnings, without a payer', async () => {
    const t = setup()
    assert.equal((await payUsdc(t)).status, 200)

    const [record, ...rest] = records(t)
    assert.equal(rest.length, 0)
    assert.deepEqual({ ...record, at: '' }, {
      at: '',
      method: 'usdcbase',
      route: '/search',
      amountAtomic: '10000',
      currency: USDC_BASE_ADDRESS,
      chainId: 8453,
      outcome: 'delivered',
      reference: TXID,
    })
    assert.equal(earnings(t).get(`8453:${USDC_BASE_ADDRESS.toLowerCase()}`), '10000')
    assert.ok(Number(earnings(t).get('since')) > 0)
  })

  it('writes one tempo record', async () => {
    const t = setup({ TEMPO_ENABLED: 'true' })
    assert.equal((await payTempo(t)).status, 200)
    const [record, ...rest] = records(t)
    assert.equal(rest.length, 0)
    assert.equal(record!.method, 'tempo')
    assert.equal(record!.chainId, 4217)
    assert.equal(record!.currency, TEMPO_OUSD_ADDRESS)
    assert.equal(record!.reference, HASH)
    assert.equal(earnings(t).get(`4217:${TEMPO_OUSD_ADDRESS.toLowerCase()}`), '10000')
  })

  for (const [network, chainId, token] of [
    ['testnet', 84532, SEPOLIA_USDC],
    ['mainnet', 8453, USDC_BASE_ADDRESS],
  ] as const) {
    it(`writes one x402 record on ${network} in the right bucket`, async () => {
      const t = setup({ X402_ENABLED: 'true', X402_NETWORK: network, ...cdpKeys(network) })
      assert.equal((await payUsdc(t)).status, 200)
      assert.equal((await payX402(t)).status, 200)

      assert.equal(records(t).length, 2)
      const evmRecord = records(t)[0]!
      assert.equal(evmRecord.method, 'evm')
      assert.equal(evmRecord.chainId, chainId)
      assert.equal(evmRecord.payer, account.address)
      assert.equal(evmRecord.reference, HASH)
      // Mainnet x402 shares the usdcbase bucket; testnet money stays apart.
      const buckets = [...earnings(t).keys()].filter((key) => key !== 'since')
      assert.equal(buckets.length, network === 'mainnet' ? 1 : 2)
      assert.equal(earnings(t).get(`${chainId}:${token.toLowerCase()}`), network === 'mainnet' ? '20000' : '10000')
    })
  }

  it('writes nothing for a released payment', async () => {
    const t = setup({}, () => new Response('busy', { status: 503 }))
    assert.equal((await payUsdc(t)).headers.get('x-pimpp-payment-status'), 'released')
    assert.equal(records(t).length, 0)
    assert.equal(earnings(t).size, 0)
  })

  it('writes a refund-owed record and counter, but no earnings', async () => {
    const t = setup({ TEMPO_ENABLED: 'true' }, () => new Response('busy', { status: 503 }))
    assert.equal((await payTempo(t)).headers.get('x-pimpp-payment-status'), 'refund-owed')

    assert.deepEqual(records(t).map((record) => record.outcome), ['refund-owed'])
    assert.equal(t.redis.get('calls_refund_owed:ep1'), '1')
    assert.equal(earnings(t).size, 0)
    const refund = JSON.parse(t.redis.lists.get('pimpp:refunds:ep1')![0]!)
    assert.equal(refund.chainId, 4217)
    assert.equal(refund.method, 'tempo')
  })

  for (const outcome of [200, 503] as const) {
    it(`does not change a ${outcome} response when recording fails`, async () => {
      const t = setup({ TEMPO_ENABLED: 'true' }, () => new Response('body', { status: outcome }))
      t.redis.fail = (command) =>
        String(command[1]).startsWith('pimpp:payments:') || String(command[1]).startsWith('calls_refund_owed:')
      const response = await payTempo(t)
      assert.equal(response.status, outcome)
      assert.equal(await response.text(), 'body')
      assert.ok(response.headers.get('payment-receipt'))
    })
  }
})

function cdpKeys(network: string) {
  return network === 'mainnet' ? { X402_FACILITATOR_URL: 'https://facilitator.example.com' } : {}
}

function setup(
  overrides: Partial<Bindings> = {},
  upstream: () => Response = () => new Response('ok'),
) {
  const redis = new FakeRedis()
  const env = createRedisEnv(overrides)
  installFetch(redis, upstream)
  const usdc = createDefaultUsdcBasePayment(OWNER)
  const endpoint: PimpEndpoint = {
    callCount: 0,
    createdAt: 1,
    id: 'ep1',
    originUrl: 'https://api.example.com',
    owner: createWalletOwner(usdc),
    payments: [
      usdc,
      ...(overrides.TEMPO_ENABLED ? [{ method: 'tempo' as const, recipient: OWNER }] : []),
      ...(overrides.X402_ENABLED ? [{ method: 'evm' as const, recipient: OWNER }] : []),
    ],
    routePricesAtomic: { '/search': '10000' },
    upstreamHeaders: {},
    upstreamQuery: {},
  }
  const deps: PaymentHandlerDeps = {
    createTempoMethod: tempoStub,
    x402Client: {
      async settle(_payload, requirements) {
        return {
          kind: 'settled',
          response: { success: true, transaction: HASH, network: requirements.network, payer: account.address },
        }
      },
    },
  }
  const call = (headers: Record<string, string> = {}) =>
    handleProxyRequest(new Request(URL_SEARCH, { headers }), env, endpoint, '/search', undefined, deps)
  return { redis, env, call }
}

type Setup = ReturnType<typeof setup>

const tempoStub: TempoMethodFactory = ({ hooks, recipient }) =>
  Method.toServer(TempoMethods.charge, {
    defaults: { currency: TEMPO_OUSD_ADDRESS, decimals: 6, recipient },
    request: ({ request }) => ({ ...request, chainId: 4217 }),
    async verify({ credential }) {
      await hooks.assertChallenge(credential.challenge.id)
      hooks.onPaymentSuccess({ payer: account.address, reference: HASH })
      hooks.onSettled()
      return Receipt.from({ method: 'tempo', reference: HASH, status: 'success', timestamp: new Date().toISOString() })
    },
  }) as Method.AnyServer

async function challengeFor(t: Setup, method: string) {
  const response = await t.call()
  return Challenge.fromResponseList(response).find((challenge) => challenge.method === method)!
}

async function payUsdc(t: Setup) {
  const challenge = await challengeFor(t, 'usdcbase')
  return t.call({ authorization: Credential.serialize({ challenge, payload: { txid: TXID } }) })
}

async function payTempo(t: Setup) {
  const challenge = await challengeFor(t, 'tempo')
  return t.call({
    authorization: Credential.serialize({ challenge, payload: { type: 'transaction', signature: '0x12' } }),
  })
}

async function payX402(t: Setup) {
  const fetchThrough = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    return t.call(Object.fromEntries(request.headers))
  }
  const client = Mppx.create({
    methods: [evm.charge({ account })],
    polyfill: false,
    fetch: fetchThrough as typeof fetch,
  })
  return client.fetch(URL_SEARCH)
}

function records(t: Setup) {
  return (t.redis.lists.get('pimpp:payments:ep1') ?? []).map((raw) => JSON.parse(raw) as PaymentRecord)
}

function earnings(t: Setup) {
  return t.redis.hashes.get('pimpp:earnings:ep1') ?? new Map<string, string>()
}
