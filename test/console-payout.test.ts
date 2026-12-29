import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { USDC_BASE_ADDRESS } from '@pimpp/usdc-base'
import { Challenge } from 'mppx'
import { evm } from 'mppx/server'
import { getAddress } from 'viem'

import app from '../src/index.js'
import type { Bindings } from '../src/types.js'
import { API, consoleContext } from './helpers/console.js'
import { PRIVY_SETTINGS } from './helpers/fake-privy.js'

const originalFetch = globalThis.fetch
const originalLog = console.log
let logs: string[] = []

beforeEach(() => {
  logs = []
  console.log = (line: string) => {
    logs.push(String(line))
  }
})

afterEach(() => {
  mock.restoreAll()
  globalThis.fetch = originalFetch
  console.log = originalLog
})

type Json = Record<string, any>
type Method = 'wallet' | 'privy'

const NEW = getAddress('0x3333333333333333333333333333333333333333')
const CONTRACT = getAddress('0x4444444444444444444444444444444444444444')
const DELEGATED = getAddress('0x5555555555555555555555555555555555555555')
const BROKEN = getAddress('0x6666666666666666666666666666666666666666')
const CREATE = {
  name: 'My API',
  baseUrl: 'https://api.example.com/v1',
  pricing: { mode: 'routes', routes: [{ path: '/search', price: '0.01' }] },
  methods: ['usdcbase'],
}

async function setup(method: Method = 'wallet', overrides: Partial<Bindings> = {}) {
  const lookups: string[] = []
  const t = consoleContext({ ...PRIVY_SETTINGS, ...overrides }, async (request) => {
    const { id, params } = (await request.json()) as { id: number; params: string[] }
    const address = getAddress(params[0]!)
    lookups.push(address)
    if (address === BROKEN) return new Response('down', { status: 502 })
    const code =
      address === CONTRACT ? '0x6001' : address === DELEGATED ? `0xef0100${'12'.repeat(20)}` : '0x'
    return Response.json({ jsonrpc: '2.0', id, result: code })
  })
  const signIn = async () =>
    method === 'wallet' ? await t.signIn() : await t.signInPrivy('555')
  const user = await signIn()
  const api = async (verb: string, path: string, body?: unknown, cookie = user.cookie) => {
    const response = await t.call(verb, path, { body, cookie })
    return { status: response.status, body: (await response.json()) as Json }
  }
  const create = async (body: object = {}) => {
    const response = await api('POST', '/endpoints', {
      ...CREATE,
      ...(method === 'wallet' ? {} : { payout: NEW }),
      ...body,
    })
    assert.equal(response.status, 201, JSON.stringify(response.body))
    return response.body
  }
  const doc = (id: string) => JSON.parse(t.redis.get(`pimpp:endpoint:${id}`)!) as Json
  return { ...t, user, api, create, doc, lookups }
}

const recipientAt = async (env: Bindings, id: string) =>
  (Challenge.fromResponse(await app.request(`${API}/p/${id}/search`, {}, env)).request as { recipient: string })
    .recipient

/** Moves the clock past the fresh window. */
function stale(extra = 1) {
  const later = Date.now() + 600_000 + extra
  mock.method(Date, 'now', () => later)
}

describe('payout address checks', () => {
  const refused: Array<[string, string, RegExp]> = [
    ['a name', 'alice.eth', /not a name/],
    ['a short address', '0x1234', /40 hex digits/],
    ['a bad checksum', '0x742D35cc6634c0532925a3b844bc9e7595f8fe00', /checksum/],
    ['zero', `0x${'0'.repeat(40)}`, /lost/],
    ['a precompile', `0x${'0'.repeat(36)}ffff`, /lost/],
    ['the burn address', '0x000000000000000000000000000000000000dEaD', /lost/],
    ['a Base system contract', '0x4200000000000000000000000000000000000006', /lost/],
    ['USDC on Base', USDC_BASE_ADDRESS, /lost/],
    ['USDC on Base Sepolia', evm.assets.baseSepolia.USDC.address, /lost/],
    ['OUSD on Tempo', '0x20c0000000000000000000006a37DA5C996874BE', /lost/],
  ]
  for (const [name, payout, message] of refused) {
    it(`always refuses ${name}`, async () => {
      const t = await setup()
      const response = await t.api('POST', '/endpoints', { ...CREATE, payout, confirmPayout: true })
      assert.equal(response.status, 400)
      assert.equal(response.body.field, 'payout')
      assert.match(response.body.error, message)
      assert.equal(t.kv.store.size, 0)
      assert.deepEqual(t.lookups, [])
    })
  }

  it('accepts an ordinary address, lower case included, and returns it checksummed', async () => {
    const t = await setup()
    const mixed = getAddress('0xabcdefabcdefabcdefabcdefabcdefabcdefabcd')
    const view = await t.create({ payout: ` ${mixed.toLowerCase()} ` })
    assert.equal(view.methods[0].recipient, mixed)
    assert.equal('payoutChangedAt' in view, false)
    assert.equal(await recipientAt(t.env, view.id), mixed)
    const own = (t.user as { address: string }).address
    assert.deepEqual(t.doc(view.id).owner, { type: 'wallet', chainId: 8453, address: own })
    assert.equal((await t.create({ payout: DELEGATED })).methods[0].recipient, DELEGATED)
  })

  for (const [name, payout, message] of [
    ['a contract', CONTRACT, /is a contract on Base/],
    ['an address it cannot check', BROKEN, /could not check/],
  ] as const) {
    it(`asks to confirm ${name}`, async () => {
      const t = await setup()
      const response = await t.api('POST', '/endpoints', { ...CREATE, payout })
      assert.equal(response.status, 422)
      assert.equal(response.body.code, 'confirm_payout')
      assert.equal(response.body.field, 'payout')
      assert.match(response.body.error, message)
      assert.equal(t.kv.store.size, 0)
      assert.equal((await t.create({ payout, confirmPayout: true })).methods[0].recipient, payout)
    })
  }

  it('words the refusals about a payout address for payouts', async () => {
    const t = await setup()
    const sink = await t.api('POST', '/endpoints', { ...CREATE, payout: '0x000000000000000000000000000000000000dEaD' })
    assert.equal(sink.body.error, 'Money sent to that address is lost. Enter your own wallet address.')
    const contract = await t.api('POST', '/endpoints', { ...CREATE, payout: CONTRACT })
    assert.equal(
      contract.body.error,
      'That address is a contract on Base. Continue only if it is a smart wallet you control, such as a Safe. Token and exchange contracts lose the money.',
    )
  })

  it('asks to confirm when no RPC is configured, and keeps the RPC address out of the log', async () => {
    const none = await setup('wallet', { BASE_RPC_URL: '' })
    assert.equal((await none.api('POST', '/endpoints', { ...CREATE, payout: NEW })).body.code, 'confirm_payout')
    const keyed = await setup('wallet', { BASE_RPC_URL: 'https://base.example.com/v2/RPCKEY' })
    await keyed.api('POST', '/endpoints', { ...CREATE, payout: BROKEN })
    assert.ok(logs.some((line) => line.includes('payout check failed')))
    assert.ok(!logs.some((line) => line.includes('RPCKEY')))
  })

  it('makes no RPC call without a payout, for the own wallet, or before other faults are fixed', async () => {
    const t = await setup()
    await t.create()
    await t.create({ payout: (t.user as { address: string }).address })
    const invalid = await t.api('POST', '/endpoints', { ...CREATE, name: '', payout: CONTRACT })
    assert.equal(invalid.body.field, 'name')
    assert.deepEqual(t.lookups, [])
  })

  for (const method of ['privy'] as const) {
    it(`requires a payout from a ${method} account, which owns the endpoint`, async () => {
      const t = await setup(method)
      const missing = await t.api('POST', '/endpoints', CREATE)
      assert.equal(missing.status, 400)
      assert.equal(missing.body.field, 'payout')
      assert.equal(missing.body.error, 'Enter the address that should be paid.')

      const view = await t.create()
      const account = t.redis.get(`pimpp:identity:${method}:did:privy:555`)!
      assert.deepEqual(t.doc(view.id).owner, { type: 'account', chainId: 8453, address: account })
      assert.deepEqual(JSON.parse(t.kv.store.get(view.id)!).owner, {
        type: 'account',
        chainId: 8453,
        address: 'account',
      })
      const status = await app.request(`${API}/p/${view.id}/status`, {}, t.env)
      const text = await status.text()
      assert.deepEqual(JSON.parse(text).owner, { type: 'wallet', chainId: 8453, address: NEW })
      assert.ok(!text.includes(account))
      assert.ok(!logs.some((line) => line.includes(account)))
    })
  }
})

describe('changing the payout address', () => {
  for (const method of ['wallet', 'privy'] as const) {
    it(`needs a ${method} sign-in under 10 minutes old, and nothing else does`, async () => {
      const t = await setup(method)
      const { id } = await t.create()
      const before = t.redis.get(`pimpp:endpoint:${id}`)
      const current = t.doc(id).payments[0].recipient as string
      stale()
      const lookups = t.lookups.length
      t.redis.batches.length = 0
      const refused = await t.api('PATCH', `/endpoints/${id}`, { rev: 1, payout: CONTRACT })
      assert.equal(refused.status, 403)
      assert.equal(refused.body.code, 'reauth_required')
      assert.equal(refused.body.field, 'payout')
      assert.equal(t.lookups.length, lookups)
      assert.equal(t.redis.get(`pimpp:endpoint:${id}`), before)

      // The same address is not a change.
      const same = await t.api('PATCH', `/endpoints/${id}`, { rev: 1, payout: current.toLowerCase(), name: 'x' })
      assert.equal(same.status, 200)
      assert.equal('payoutChangedAt' in same.body, false)
      assert.equal(t.lookups.length, lookups)

      const cookie =
        method === 'wallet'
          ? (await t.signIn((t.user as unknown as { account: Parameters<typeof t.signIn>[0] }).account)).cookie
          : (await t.signInPrivy('555', { purpose: 'reauth', cookie: t.user.cookie })).cookie
      const changed = await t.api('PATCH', `/endpoints/${id}`, { rev: 2, payout: getAddress(`0x${'7'.repeat(40)}`) }, cookie)
      assert.equal(changed.status, 200, JSON.stringify(changed.body))
      assert.equal(changed.body.methods[0].recipient, getAddress(`0x${'7'.repeat(40)}`))
      assert.ok(Math.abs(changed.body.payoutChangedAt - Date.now()) < 5_000)
      assert.equal(await recipientAt(t.env, id), getAddress(`0x${'7'.repeat(40)}`))
      assert.equal('payoutChangedAt' in JSON.parse(t.kv.store.get(id)!), false)
      assert.equal(t.doc(id).payment.recipient, getAddress(`0x${'7'.repeat(40)}`))
    })
  }

  it('sets every known entry, disabled ones included, and leaves unknown ones', async () => {
    const t = await setup()
    const { id } = await t.create()
    const record = t.doc(id)
    record.payments.push({ method: 'tempo', recipient: NEW }, { method: 'future', recipient: 'x' })
    t.redis.store.set(`pimpp:endpoint:${id}`, { value: JSON.stringify(record) })
    const other = getAddress(`0x${'8'.repeat(40)}`)

    const response = await t.api('PATCH', `/endpoints/${id}`, { rev: 1, payout: other })
    assert.equal(response.status, 200)
    assert.deepEqual(
      response.body.methods.map((entry: Json) => entry.recipient),
      [other, other],
    )
    assert.deepEqual(t.doc(id).payments.at(-1), { method: 'future', recipient: 'x' })
    assert.deepEqual(t.doc(id).payment.tempo, { recipient: other })
  })

  it('counts an entry that differs as a change even when usdcbase does not', async () => {
    const t = await setup()
    const { id } = await t.create()
    const record = t.doc(id)
    const own = record.payments[0].recipient
    record.payments.push({ method: 'tempo', recipient: NEW })
    t.redis.store.set(`pimpp:endpoint:${id}`, { value: JSON.stringify(record) })
    stale()
    assert.equal((await t.api('PATCH', `/endpoints/${id}`, { rev: 1, payout: own })).body.code, 'reauth_required')
  })

  it('pays a newly added method to the current payout', async () => {
    const t = await setup('wallet', { X402_ENABLED: 'true', X402_NETWORK: 'testnet' })
    const { id } = await t.create({ payout: NEW })
    const added = await t.api('PATCH', `/endpoints/${id}`, { rev: 1, methods: ['usdcbase', 'x402'] })
    assert.deepEqual(
      added.body.methods.map((entry: Json) => entry.recipient),
      [NEW, NEW],
    )
  })

  it('asks to confirm a contract on edit, and refuses a sixth change inside the window', async () => {
    const t = await setup()
    const { id } = await t.create()
    const change = (rev: number, payout: string, extra: object = {}) =>
      t.api('PATCH', `/endpoints/${id}`, { rev, payout, ...extra })
    assert.equal((await change(1, CONTRACT)).body.code, 'confirm_payout')
    assert.equal(t.doc(id).rev, 1)
    for (let rev = 1; rev <= 5; rev++) {
      const next = await change(rev, getAddress(`0x${String(70 + rev).repeat(20)}`))
      assert.equal(next.status, 200, JSON.stringify(next.body))
    }
    const lookups = t.lookups.length
    const sixth = await change(6, NEW)
    assert.equal(sixth.status, 429)
    assert.equal(sixth.body.code, 'too_many_price_changes')
    assert.equal(t.lookups.length, lookups)
  })
})
