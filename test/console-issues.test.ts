import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { USDC_BASE_ADDRESS } from '@pimpp/usdc-base'
import { evm } from 'mppx/server'
import { getAddress, pad, toHex } from 'viem'

import { CANCELED_TOPIC, TRANSFER_TOPIC, USED_TOPIC } from '../src/console/settlement-check.js'
import type { Bindings } from '../src/types.js'
import { API, consoleContext } from './helpers/console.js'

const originalFetch = globalThis.fetch
const originalLog = console.log

beforeEach(() => {
  console.log = () => {}
})

afterEach(() => {
  mock.restoreAll()
  globalThis.fetch = originalFetch
  console.log = originalLog
})

const PAYER = getAddress('0x1111111111111111111111111111111111111111')
const RECIPIENT = getAddress('0x2222222222222222222222222222222222222222')
const NONCE = `0x${'7a'.repeat(32)}`
const TX = `0x${'cd'.repeat(32)}`
const SEPOLIA_USDC = evm.assets.baseSepolia.USDC.address
const OUSD = '0x20c0000000000000000000006a37DA5C996874BE'

type Json = Record<string, any>
type Log = { address: string; topics: string[]; data: string }

/** A chain whose recent blocks take 0.2 s and older ones 2 s. */
function fakeChain() {
  const head = 40_000_000
  const headTime = Math.floor(Date.now() / 1000) - 22
  const recent = 500_000
  const timeOf = (n: number) =>
    head - n <= recent
      ? headTime - Math.floor((head - n) / 5)
      : headTime - recent / 5 - (head - n - recent) * 2
  const chain = {
    head,
    headTime,
    used: true,
    receipts: new Map<string, { status?: string; block: number; logs: Log[] }>(),
    logs: [] as Array<{ block: number; transaction: string }>,
    refuseLogs: false,
    down: false,
    requests: [] as Array<{ method: string; params: any[] }>,
    blockAtTime(time: number) {
      let low = 0
      let high = head
      while (low < high) {
        const mid = Math.ceil((low + high) / 2)
        if (timeOf(mid) <= time) low = mid
        else high = mid - 1
      }
      return low
    },
    async handle(request: Request): Promise<Response> {
      const { id, method, params } = (await request.json()) as { id: number; method: string; params: any[] }
      chain.requests.push({ method, params })
      if (chain.down) return new Response('down', { status: 502 })
      const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result })
      if (method === 'eth_getBlockByNumber') {
        const n = params[0] === 'safe' ? head : Number(params[0])
        return reply({ number: toHex(n), timestamp: toHex(timeOf(n)), transactions: [] })
      }
      if (method === 'eth_call') return reply(pad(chain.used ? '0x01' : '0x00'))
      if (method === 'eth_getTransactionReceipt') {
        const receipt = chain.receipts.get(params[0])
        return reply(
          receipt
            ? {
                transactionHash: params[0],
                status: receipt.status ?? '0x1',
                blockNumber: toHex(receipt.block),
                logs: receipt.logs,
              }
            : null,
        )
      }
      if (method === 'eth_getLogs') {
        if (chain.refuseLogs) {
          return Response.json({ jsonrpc: '2.0', id, error: { code: -32005, message: 'request limit reached' } })
        }
        const { fromBlock, toBlock } = params[0]
        return reply(
          chain.logs
            .filter((log) => log.block >= Number(fromBlock) && log.block <= Number(toBlock))
            .map((log) => ({ transactionHash: log.transaction })),
        )
      }
      return new Response('unexpected', { status: 599 })
    },
  }
  return chain
}

const usedLog = (nonce = NONCE, token: string = USDC_BASE_ADDRESS, payer: string = PAYER): Log => ({
  address: token,
  topics: [USED_TOPIC, pad(payer as `0x${string}`), nonce],
  data: '0x',
})
const canceledLog = (): Log => ({ ...usedLog(), topics: [CANCELED_TOPIC, pad(PAYER), NONCE] })
const transferLog = (value = 10000n, to: string = RECIPIENT): Log => ({
  address: USDC_BASE_ADDRESS,
  topics: [TRANSFER_TOPIC, pad(PAYER), pad(to as `0x${string}`)],
  data: pad(toHex(value)),
})

function refundEntry(extra: Json = {}) {
  return JSON.stringify({
    amountAtomic: '10000',
    at: '2026-12-01T00:00:00.000Z',
    currency: OUSD,
    payer: PAYER,
    recipient: RECIPIENT,
    reference: TX,
    route: '/search',
    upstreamStatus: 503,
    ...extra,
  })
}

/** An authorization signed a few minutes before "now". */
function unclearEntry(chain: ReturnType<typeof fakeChain>, extra: Json = {}, ageSeconds = 600) {
  const at = chain.headTime - ageSeconds
  return JSON.stringify({
    amountAtomic: '10000',
    at: new Date(at * 1000).toISOString(),
    currency: USDC_BASE_ADDRESS,
    nonce: NONCE,
    payer: PAYER,
    recipient: RECIPIENT,
    route: '/search',
    validBefore: String(at + 300),
    chainId: 8453,
    ...extra,
  })
}

const hash = (raw: string) => createHash('sha256').update(raw).digest('hex')

async function setup(overrides: Partial<Bindings> = {}) {
  const chain = fakeChain()
  const t = consoleContext(overrides, (request) => chain.handle(request))
  const user = await t.signIn()
  const api = async (method: string, path: string, body?: unknown, cookie = user.cookie) => {
    const response = await t.call(method, path, { body, cookie })
    return { status: response.status, body: (await response.json()) as Json }
  }
  const created = await api('POST', '/endpoints', {
    name: 'My API',
    baseUrl: 'https://api.example.com',
    pricing: { mode: 'routes', routes: [{ path: '/search', price: '0.01' }] },
    methods: ['usdcbase'],
  })
  const id = created.body.id as string
  const refunds = `pimpp:refunds:${id}`
  const unclear = `pimpp:settlements-unknown:${id}`
  const list = (key: string) => t.redis.lists.get(key) ?? []
  const issues = async () => (await api('GET', `/endpoints/${id}/issues`)).body
  const check = (raw: string, body: object = {}) => api('POST', `/endpoints/${id}/unclear/${hash(raw)}/check`, body)
  const resolve = (raw: string, body: object = {}) =>
    api('POST', `/endpoints/${id}/refunds/${hash(raw)}/resolve`, body)
  return { ...t, ...user, api, chain, id, refunds, unclear, list, issues, check, resolve }
}

describe('issues list', () => {
  it('returns the contract shapes and skips malformed entries', async () => {
    const t = await setup()
    const refund = refundEntry({ chainId: 4217, method: 'tempo' })
    const old = refundEntry()
    const x402 = refundEntry({ currency: SEPOLIA_USDC, chainId: 84532, method: 'evm' })
    const unclear = unclearEntry(t.chain, { transaction: TX })
    t.redis.lists.set(t.refunds, [refund, old, x402, 'not json', '{"a":1}'])
    t.redis.lists.set(t.unclear, [unclear, unclearEntry(t.chain, { validBefore: '9'.repeat(30) })])

    const common = { at: '2026-12-01T00:00:00.000Z', route: '/search', upstreamStatus: 503, payer: PAYER, reference: TX }
    const record = JSON.parse(unclear)
    assert.deepEqual(await t.issues(), {
      refunds: [
        { amount: '0.01', symbol: 'OUSD', network: 'Tempo', testnet: false, id: hash(refund), method: 'tempo', ...common },
        { amount: '0.01', symbol: 'OUSD', network: 'Tempo', testnet: null, id: hash(old), ...common },
        {
          amount: '0.01',
          symbol: 'USDC',
          network: 'Base Sepolia',
          testnet: true,
          id: hash(x402),
          method: 'x402',
          referenceUrl: `https://sepolia.basescan.org/tx/${TX}`,
          ...common,
        },
      ],
      unclear: [
        {
          amount: '0.01',
          symbol: 'USDC',
          network: 'Base',
          testnet: false,
          id: hash(unclear),
          at: record.at,
          route: '/search',
          payer: PAYER,
          validBefore: new Date(Number(record.validBefore) * 1000).toISOString(),
          transaction: TX,
          payerUrl: `https://basescan.org/address/${PAYER}`,
        },
      ],
      resolved: [],
    })
  })
})

describe('resolving refunds', () => {
  it('moves one record, once, even when asked twice in parallel', async () => {
    const t = await setup()
    const raw = refundEntry({ chainId: 4217 })
    t.redis.lists.set(t.refunds, [raw])
    const results = await Promise.all([t.resolve(raw, { transaction: TX }), t.resolve(raw)])
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 404])
    assert.equal(results.find((result) => result.status === 404)!.body.code, 'issue_not_found')
    assert.equal(t.list(t.refunds).length, 0)

    const [view] = (await t.issues()).resolved
    assert.equal(view.resolution, 'refunded')
    assert.equal(view.source, 'refund')
    assert.equal(view.payer, PAYER)
    assert.equal((await t.api('GET', `/endpoints/${t.id}`)).body.counts.failed, 1)
  })

  it('resolves identical records one at a time, also after delete', async () => {
    const t = await setup()
    const raw = refundEntry({ currency: USDC_BASE_ADDRESS, chainId: 8453 })
    t.redis.lists.set(t.refunds, [raw, raw])
    await t.api('DELETE', `/endpoints/${t.id}`)

    assert.deepEqual((await t.resolve(raw, { transaction: TX })).body, { resolved: true })
    assert.equal(t.list(t.refunds).length, 1)
    assert.equal((await t.resolve(raw)).status, 200)
    assert.equal((await t.resolve(raw)).status, 404)
    const { resolved } = await t.issues()
    assert.equal(resolved.length, 2)
    assert.equal(resolved[1].transaction, TX)
    assert.equal(resolved[1].transactionUrl, `https://basescan.org/tx/${TX}`)
  })

  it('validates the transaction and hides other owners', async () => {
    const t = await setup()
    const raw = refundEntry()
    t.redis.lists.set(t.refunds, [raw])
    const bad = await t.resolve(raw, { transaction: '0x12' })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.field, 'transaction')

    const other = await t.signIn()
    for (const [method, path] of [
      ['GET', `/endpoints/${t.id}/issues`],
      ['POST', `/endpoints/${t.id}/refunds/${hash(raw)}/resolve`],
      ['POST', `/endpoints/${t.id}/unclear/${hash(raw)}/check`],
    ] as const) {
      const response = await t.api(method, path, undefined, other.cookie)
      assert.equal(response.status, 404)
      assert.equal(response.body.code, 'not_found')
    }
    assert.equal(t.list(t.refunds).length, 1)
  })
})

describe('a payout change and earlier payments', () => {
  it('checks an unclear payment against the recipient it recorded', async () => {
    const t = await setup()
    const raw = unclearEntry(t.chain, {}, 600)
    t.redis.lists.set(t.unclear, [raw])
    const changed = await t.api('PATCH', `/endpoints/${t.id}`, {
      rev: 1,
      payout: getAddress(`0x${'3'.repeat(40)}`),
      confirmPayout: true,
    })
    assert.equal(changed.status, 200)
    const at = Math.floor(Date.parse(JSON.parse(raw).at) / 1000)
    t.chain.receipts.set(TX, { block: t.chain.blockAtTime(at + 30), logs: [usedLog(), transferLog()] })
    assert.deepEqual((await t.check(raw, { transaction: TX })).body, { outcome: 'charged', transaction: TX })
    const stored = JSON.parse(t.list(t.refunds)[0]!)
    assert.equal(stored.recipient, JSON.parse(raw).recipient)
  })
})

describe('checking an unclear payment', () => {
  async function seeded(extra: Json = {}, ageSeconds = 600) {
    const t = await setup()
    const raw = unclearEntry(t.chain, extra, ageSeconds)
    t.redis.lists.set(t.unclear, [raw])
    const at = Math.floor(Date.parse(JSON.parse(raw).at) / 1000)
    return { ...t, raw, at, block: t.chain.blockAtTime(at + 30) }
  }
  const stillOpen = (t: Awaited<ReturnType<typeof seeded>>) => {
    assert.equal(t.list(t.unclear).length, 1)
    assert.equal(t.list(t.refunds).length, 0)
    assert.equal(t.list(`pimpp:resolved:${t.id}`).length, 0)
  }

  it('is not_charged once an unused authorization has expired', async () => {
    const t = await seeded()
    t.chain.used = false
    assert.deepEqual((await t.check(t.raw)).body, { outcome: 'not_charged' })
    const [view] = (await t.issues()).resolved
    assert.equal(view.resolution, 'not_charged')
    assert.equal(view.source, 'unclear')
    assert.equal(t.list(t.unclear).length, 0)
    const call = t.chain.requests.find((request) => request.method === 'eth_call')!
    assert.equal(call.params[1], toHex(t.chain.head))
  })

  it('is pending while it can still be used', async () => {
    const t = await seeded({}, 100)
    t.chain.used = false
    const validBefore = Number(JSON.parse(t.raw).validBefore)
    assert.deepEqual((await t.check(t.raw)).body, {
      outcome: 'pending',
      checkAgainAt: new Date((validBefore + 60) * 1000).toISOString(),
    })
    stillOpen(t)
  })

  for (const [name, source] of [
    ['the recorded transaction', 'record'],
    ['the seller’s transaction', 'request'],
    ['a log search', 'logs'],
  ] as const) {
    it(`is charged from ${name} and becomes a refund`, async () => {
      const t = await seeded(source === 'record' ? { transaction: TX } : {})
      t.chain.receipts.set(TX, { block: t.block, logs: [usedLog(), transferLog()] })
      t.chain.logs.push({ block: t.block, transaction: TX })
      const response = await t.check(t.raw, source === 'request' ? { transaction: TX } : {})
      assert.deepEqual(response.body, { outcome: 'charged', transaction: TX })

      const { refunds, unclear } = await t.issues()
      assert.equal(unclear.length, 0)
      assert.equal(refunds.length, 1)
      assert.equal(refunds[0].upstreamStatus, 'settlement-unknown')
      assert.equal(refunds[0].reference, TX)
      assert.equal(refunds[0].method, 'x402')
      assert.equal(t.redis.get(`calls_refund_owed:${t.id}`), '1')
      assert.equal(JSON.parse(t.list(`pimpp:payments:${t.id}`)[0]!).outcome, 'refund-owed')
      const searches = t.chain.requests.filter((request) => request.method === 'eth_getLogs')
      assert.equal(searches.length > 0, source === 'logs')
      for (const search of searches) {
        const { fromBlock, toBlock } = search.params[0]
        assert.ok(Number(toBlock) - Number(fromBlock) < 200)
      }
      assert.ok(searches.length <= 12)
    })
  }

  for (const age of [600, 3 * 86_400, 40 * 86_400]) {
    it(`finds the block range for a payment ${age} s old with few probes`, async () => {
      const t = await seeded({}, age)
      t.chain.logs.push({ block: t.chain.blockAtTime(t.at + 30), transaction: TX })
      t.chain.receipts.set(TX, { block: t.chain.blockAtTime(t.at + 30), logs: [usedLog(), transferLog()] })
      assert.equal((await t.check(t.raw)).body.outcome, 'charged')
      const probes = t.chain.requests.filter(
        (request) => request.method === 'eth_getBlockByNumber' && request.params[0] !== 'safe',
      )
      assert.ok(probes.length <= 24, `${probes.length} probes`)
    })
  }

  it('reports a cancelled authorization as canceled, never charged', async () => {
    const t = await seeded()
    t.chain.receipts.set(TX, { block: t.block, logs: [canceledLog(), transferLog()] })
    t.chain.logs.push({ block: t.block, transaction: TX })
    assert.deepEqual((await t.check(t.raw)).body, { outcome: 'canceled' })
    assert.equal((await t.issues()).resolved[0].resolution, 'canceled')
    assert.equal(t.list(t.refunds).length, 0)
  })

  const unproven: Array<[string, (block: number, head: number) => { status?: string; block: number; logs: Log[] }]> = [
    ['a wrong amount', (block) => ({ block, logs: [usedLog(), transferLog(9999n)] })],
    ['a wrong recipient', (block) => ({ block, logs: [usedLog(), transferLog(10000n, PAYER)] })],
    ['another nonce', (block) => ({ block, logs: [usedLog(`0x${'99'.repeat(32)}`), transferLog()] })],
    ['another payer', (block) => ({ block, logs: [usedLog(NONCE, USDC_BASE_ADDRESS, RECIPIENT), transferLog()] })],
    ['another token', (block) => ({ block, logs: [usedLog(NONCE, SEPOLIA_USDC), transferLog()] })],
    ['a reverted transaction', (block) => ({ status: '0x0', block, logs: [usedLog(), transferLog()] })],
    ['a block that is not safe yet', (_block, head) => ({ block: head + 1, logs: [usedLog(), transferLog()] })],
  ]
  for (const [name, receipt] of unproven) {
    it(`stays open for a receipt with ${name}`, async () => {
      const t = await seeded()
      t.chain.receipts.set(TX, receipt(t.block, t.chain.head))
      assert.deepEqual((await t.check(t.raw, { transaction: TX })).body, { outcome: 'used_unverified' })
      stillOpen(t)
    })
  }

  it('stays open when the RPC refuses logs or nothing matches', async () => {
    const t = await seeded()
    assert.deepEqual((await t.check(t.raw)).body, { outcome: 'used_unverified' })
    t.chain.refuseLogs = true
    assert.deepEqual((await t.check(t.raw)).body, { outcome: 'used_unverified' })
    stillOpen(t)
  })

  it('keeps the record when the refunds list is full', async () => {
    const t = await seeded({ transaction: TX })
    t.chain.receipts.set(TX, { block: t.block, logs: [usedLog(), transferLog()] })
    t.redis.lists.set(t.refunds, Array.from({ length: 1000 }, () => refundEntry()))
    const response = await t.check(t.raw)
    assert.equal(response.status, 409)
    assert.equal(response.body.code, 'refund_list_full')
    assert.equal(t.list(t.unclear).length, 1)
    assert.equal(t.list(t.refunds).length, 1000)
    assert.equal((await t.api('GET', `/endpoints/${t.id}`)).body.counts.listFull, true)
  })

  it('answers check_unavailable for an unknown chain or a dead RPC', async () => {
    const t = await seeded({ chainId: 1 })
    const unknown = await t.check(t.raw)
    assert.equal(unknown.status, 503)
    assert.equal(unknown.body.code, 'check_unavailable')

    const down = await seeded()
    down.chain.down = true
    assert.equal((await down.check(down.raw)).body.code, 'check_unavailable')
    stillOpen(down)
  })

  it('answers 404 for an unknown issue', async () => {
    const t = await seeded()
    assert.equal((await t.check('nothing')).status, 404)
  })
})
