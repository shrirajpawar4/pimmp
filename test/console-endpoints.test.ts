import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { Challenge } from 'mppx'

import app from '../src/index.js'
import { ownerIndexKey } from '../src/managed.js'
import { createDefaultUsdcBasePayment } from '../src/payments/usdc-base.js'
import type { Bindings } from '../src/types.js'
import { API, consoleContext } from './helpers/console.js'
import { OAUTH_SETTINGS } from './helpers/fake-oauth.js'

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

const MARKER = 'sk-MARKER-SECRET-123'
const CREATE = {
  name: 'My API',
  baseUrl: 'https://api.example.com/v1',
  credential: { headerName: 'authorization', value: MARKER },
  pricing: { mode: 'routes', routes: [{ path: '/search', price: '0.01' }] },
  methods: ['usdcbase'],
}

type Json = Record<string, any>
type Context = Awaited<ReturnType<typeof setup>>

async function setup(overrides: Partial<Bindings> = {}) {
  const t = consoleContext(overrides)
  const user = await t.signIn()
  const api = async (method: string, path: string, body?: unknown, cookie = user.cookie) => {
    const response = await t.call(method, path, { body, cookie })
    const text = await response.text()
    return { status: response.status, headers: response.headers, text, body: JSON.parse(text) as Json }
  }
  const create = async (body: object = {}) => {
    const response = await api('POST', '/endpoints', { ...CREATE, ...body })
    assert.equal(response.status, 201, response.text)
    return response.body
  }
  return { ...t, ...user, api, create }
}

const emptyHistory = {
  counts: { paid: 0, failed: 0, refundsOwed: 0, unclear: 0, listFull: false },
  earnings: { since: null, totals: [] },
  recentPayments: [],
}

describe('create', () => {
  it('returns the whole view and serves the right 402 to the session wallet', async () => {
    const t = await setup()
    const view = await t.create()
    assert.match(view.id, /^[A-Za-z0-9_-]{10}$/)
    assert.ok(Math.abs(view.createdAt - Date.now()) < 5_000)
    assert.deepEqual(view, {
      id: view.id,
      name: 'My API',
      status: 'active',
      rev: 1,
      createdAt: view.createdAt,
      paidUrl: `${API}/p/${view.id}`,
      baseUrl: 'https://api.example.com/v1',
      baseUrlHasQuery: false,
      secrets: { headerNames: ['authorization'], queryNames: [] },
      pricing: { mode: 'routes', routes: [{ path: '/search', price: '0.01' }] },
      methods: [{ id: 'usdcbase', recipient: t.address, enabled: true }],
      ...emptyHistory,
    })

    const unpaid = await app.request(`${API}/p/${view.id}/search`, {}, t.env)
    assert.equal(unpaid.status, 402)
    const quote = Challenge.fromResponse(unpaid).request as { amount: string; recipient: string }
    assert.equal(quote.amount, '10000')
    assert.equal(quote.recipient, t.address)
    assert.ok(!t.kv.store.get(view.id)!.includes(MARKER))
    assert.ok(!logs.some((line) => line.includes(MARKER)))
  })

  it('refuses unknown fields, an owner or recipient included', async () => {
    const t = await setup()
    for (const extra of [{ owner: 'x' }, { recipient: t.address }]) {
      assert.equal((await t.api('POST', '/endpoints', { ...CREATE, ...extra })).status, 400)
    }
  })

  const rejected: Array<[string, object, string, string?]> = [
    ['a 61-character name', { name: 'x'.repeat(61) }, 'invalid_request', 'name'],
    ['a control character', { name: 'a\u0007b' }, 'invalid_request', 'name'],
    ['an empty key', { credential: { headerName: 'authorization', value: ' ' } }, 'invalid_request', 'credential'],
    ['a forbidden header', { credential: { headerName: 'host', value: MARKER } }, 'invalid_request', 'credential'],
    ['7 decimals', { pricing: { mode: 'routes', routes: [{ path: '/a', price: '0.0100001' }] } }, 'invalid_request', 'price'],
    ['a price too low', { pricing: { mode: 'routes', routes: [{ path: '/a', price: '0.0001' }] } }, 'invalid_request', 'price'],
    ['no routes', { pricing: { mode: 'routes', routes: [] } }, 'invalid_request', 'routes'],
    ['a relative route', { pricing: { mode: 'routes', routes: [{ path: 'a', price: '1' }] } }, 'invalid_request', 'routes'],
    ['a query in a route', { pricing: { mode: 'routes', routes: [{ path: '/a?b', price: '1' }] } }, 'invalid_request', 'routes'],
    ['duplicates after normalization', { pricing: { mode: 'routes', routes: [{ path: '/a', price: '1' }, { path: '/a/', price: '2' }] } }, 'invalid_request', 'routes'],
    ['/status', { pricing: { mode: 'routes', routes: [{ path: '/status/', price: '1' }] } }, 'invalid_request', 'routes'],
    ['unconfirmed any-path pricing with a key', { pricing: { mode: 'all', price: '1' } }, 'confirm_all_paths'],
    ['no usdcbase', { methods: ['tempo'] }, 'invalid_request', 'methods'],
    ['a repeated method', { methods: ['usdcbase', 'usdcbase'] }, 'invalid_request', 'methods'],
    ['a disabled method', { methods: ['usdcbase', 'x402'] }, 'method_unavailable', 'methods'],
  ]
  for (const [name, patch, code, field] of rejected) {
    it(`rejects ${name}`, async () => {
      const t = await setup()
      const response = await t.api('POST', '/endpoints', { ...CREATE, ...patch })
      assert.equal(response.status, 400, response.text)
      assert.equal(response.body.code, code)
      assert.equal(response.body.field, field)
      assert.ok(!response.text.includes(MARKER))
      assert.equal(t.kv.store.size, 0)
    })
  }

  it('allows any-path pricing when confirmed, or without a key', async () => {
    const t = await setup()
    const confirmed = await t.create({ pricing: { mode: 'all', price: '1', confirmAllPaths: true } })
    assert.deepEqual(confirmed.pricing, { mode: 'all', price: '1' })
    await t.create({ credential: null, pricing: { mode: 'all', price: '1' } })
  })

  it('stops at 100 endpoints', async () => {
    const t = await setup()
    t.redis.zsets.set(ownerIndexKey(t.address), new Map(Array.from({ length: 100 }, (_, i) => [`id${i}`, i])))
    const response = await t.api('POST', '/endpoints', CREATE)
    assert.equal(response.status, 409)
    assert.equal(response.body.code, 'too_many_endpoints')
  })

  it('limits creation per wallet', async () => {
    const t = await setup()
    for (let i = 0; i < 10; i++) await t.create()
    assert.equal((await t.api('POST', '/endpoints', CREATE)).status, 429)
  })
})

const BAD_URLS = [
  'http://api.example.com',
  'https://localhost/v1',
  'https://10.0.0.1',
  'https://192.168.1.1',
  'https://[::1]/',
  'https://127.0.0.1.nip.io',
  'https://console.example.com',
  'https://api-public.example.com',
  'https://user:pw@api.example.com',
  'https://api.example.com/v1?key=1',
  'https://api.example.com/v1?',
  'https://api.example.com/v1#a',
  'not a url',
]
const HOSTS = {
  PIMP_CONSOLE_ORIGIN: 'https://console.example.com',
  PIMP_PUBLIC_ORIGIN: 'https://api-public.example.com',
}

describe('SSRF', () => {
  it('rejects unsafe base URLs on create and edit', async () => {
    const t = consoleContext(HOSTS)
    const { generatePrivateKey, privateKeyToAccount } = await import('viem/accounts')
    const account = privateKeyToAccount(generatePrivateKey())
    const origin = HOSTS.PIMP_CONSOLE_ORIGIN
    const post = (path: string, body: unknown, cookie?: string) => t.call('POST', path, { body, cookie, origin })
    const challenge = (await (await post('/auth/challenge', { address: account.address })).json()) as Json
    const signature = await account.signMessage({ message: challenge.message })
    const cookie = (await post('/auth/verify', { nonce: challenge.nonce, signature })).headers
      .get('set-cookie')!
      .split(';')[0]!
    const created = (await (await post('/endpoints', CREATE, cookie)).json()) as Json
    t.redis.store.forEach((_, key) => key.startsWith('rl:') && t.redis.store.delete(key))

    for (const baseUrl of BAD_URLS) {
      t.redis.store.forEach((_, key) => key.startsWith('rl:') && t.redis.store.delete(key))
      const onCreate = await post('/endpoints', { ...CREATE, baseUrl }, cookie)
      assert.equal(onCreate.status, 400, `create ${baseUrl}`)
      assert.equal(((await onCreate.json()) as Json).field, 'baseUrl', baseUrl)
      const onEdit = await t.call('PATCH', `/endpoints/${created.id}`, {
        body: { rev: 1, baseUrl, credential: CREATE.credential },
        cookie,
        origin,
      })
      assert.equal(onEdit.status, 400, `edit ${baseUrl}`)
    }
  })

  it('treats the console hosts as self hosts in /register and in the proxy', async () => {
    const t = consoleContext(HOSTS)
    const register = await app.request(
      'https://pimpp.test/register',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseUrl: 'https://console.example.com/x',
          destinationWallet: '0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00',
          priceUsdc: '1',
        }),
      },
      t.env,
    )
    assert.equal(register.status, 400)

    t.kv.store.set(
      'blocked01',
      JSON.stringify({
        callCount: 0,
        createdAt: 1,
        id: 'blocked01',
        originUrl: 'https://console.example.com/x',
        destinationWallet: '0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00',
        priceAtomic: '1000',
      }),
    )
    assert.equal((await app.request('https://pimpp.test/p/blocked01/a', {}, t.env)).status, 502)
  })
})

describe('ownership', () => {
  it('gives another wallet the same 404 on every route', async () => {
    const t = await setup()
    const { id } = await t.create()
    const other = await t.signIn()
    const calls: Array<[string, string, unknown?]> = [
      ['GET', `/endpoints/${id}`],
      ['PATCH', `/endpoints/${id}`, { rev: 1, name: 'stolen' }],
      ['POST', `/endpoints/${id}/pause`],
      ['POST', `/endpoints/${id}/resume`],
      ['DELETE', `/endpoints/${id}`],
      ['POST', `/endpoints/${id}/test`],
    ]
    const missing = await t.api('GET', '/endpoints/doesnotexist', undefined, other.cookie)
    for (const [method, path, body] of calls) {
      const response = await t.api(method, path, body, other.cookie)
      assert.equal(response.status, 404, `${method} ${path}`)
      assert.deepEqual(response.body, missing.body)
    }
    assert.deepEqual((await t.api('GET', '/endpoints', undefined, other.cookie)).body, { endpoints: [] })
    assert.equal((await t.api('GET', `/endpoints/${id}`)).body.name, 'My API')
  })

  it('needs a session', async () => {
    const t = consoleContext()
    for (const [method, path] of [
      ['GET', '/endpoints'],
      ['POST', '/endpoints'],
      ['POST', '/endpoints/claim'],
      ['GET', '/endpoints/abcdefgh'],
      ['DELETE', '/endpoints/abcdefgh'],
    ]) {
      const response = await t.call(method!, path!)
      assert.equal(response.status, 401, `${method} ${path}`)
      assert.equal(((await response.json()) as Json).code, 'not_signed_in')
    }
  })
})

describe('edit', () => {
  const patch = (t: Context, id: string, body: object) => t.api('PATCH', `/endpoints/${id}`, body)
  const doc = (t: Context, id: string) => JSON.parse(t.redis.get(`pimpp:endpoint:${id}`)!) as Json

  it('keeps, replaces or removes the key as asked', async () => {
    const t = await setup()
    const { id } = await t.create()
    const original = doc(t, id).upstreamHeaders

    assert.equal((await patch(t, id, { rev: 1, name: 'Renamed' })).status, 200)
    assert.deepEqual(doc(t, id).upstreamHeaders, original)

    const replaced = await patch(t, id, { rev: 2, credential: { headerName: 'x-api-key', value: MARKER } })
    assert.deepEqual(replaced.body.secrets, { headerNames: ['x-api-key'], queryNames: [] })
    assert.notDeepEqual(doc(t, id).upstreamHeaders, original)

    const removed = await patch(t, id, { rev: 3, credential: null })
    assert.deepEqual(removed.body.secrets, { headerNames: [], queryNames: [] })
    assert.equal(removed.body.rev, 4)
  })

  it('needs the key again to change the base URL', async () => {
    const t = await setup()
    const { id } = await t.create()
    const baseUrl = 'https://other.example.com/v2'

    const refused = await patch(t, id, { rev: 1, baseUrl })
    assert.equal(refused.status, 422)
    assert.equal(refused.body.code, 'credential_required')
    assert.equal(doc(t, id).originUrl, 'https://api.example.com/v1')

    assert.equal((await patch(t, id, { rev: 1, baseUrl: 'https://api.example.com/v1' })).status, 200)
    assert.equal((await patch(t, id, { rev: 2, baseUrl, credential: null })).body.baseUrl, baseUrl)
  })

  it('refuses a stale rev', async () => {
    const t = await setup()
    const { id } = await t.create()
    await patch(t, id, { rev: 1, name: 'a' })
    const stale = await patch(t, id, { rev: 1, name: 'b' })
    assert.equal(stale.status, 409)
    assert.equal(stale.body.code, 'conflict')
  })

  it('asks for confirmation when a key is added to any-path pricing', async () => {
    const t = await setup()
    const { id } = await t.create({ credential: null, pricing: { mode: 'all', price: '1' } })
    const credential = CREATE.credential
    assert.equal((await patch(t, id, { rev: 1, credential })).body.code, 'confirm_all_paths')
    assert.equal((await patch(t, id, { rev: 1, name: 'fine' })).status, 200)
    const confirmed = await patch(t, id, {
      rev: 2,
      credential,
      pricing: { mode: 'all', price: '1', confirmAllPaths: true },
    })
    assert.equal(confirmed.status, 200)
    const repriced = await patch(t, id, { rev: 3, pricing: { mode: 'all', price: '2' } })
    assert.equal(repriced.body.code, 'confirm_all_paths')
  })

  it('refuses a sixth price change with Retry-After', async () => {
    const t = await setup()
    const { id } = await t.create()
    const price = (rev: number, value: string) =>
      patch(t, id, { rev, pricing: { mode: 'routes', routes: [{ path: '/search', price: value }] } })
    for (let rev = 1; rev <= 5; rev++) assert.equal((await price(rev, `${rev + 1}`)).status, 200)
    const sixth = await price(6, '9')
    assert.equal(sixth.status, 429)
    assert.equal(sixth.body.code, 'too_many_price_changes')
    assert.ok(Number(sixth.headers.get('retry-after')) > 300)
  })

  it('preserves disabled and unknown entries and keeps recipients', async () => {
    const t = await setup()
    const { id } = await t.create()
    const record = doc(t, id)
    const elsewhere = '0x2222222222222222222222222222222222222222'
    record.payments.push({ method: 'tempo', recipient: elsewhere }, { method: 'future', recipient: 'x' })
    t.redis.store.set(`pimpp:endpoint:${id}`, { value: JSON.stringify(record) })

    assert.equal((await patch(t, id, { rev: 1, methods: ['usdcbase', 'tempo'] })).body.code, 'method_unavailable')
    const response = await patch(t, id, { rev: 1, methods: ['usdcbase'] })
    assert.deepEqual(response.body.methods, [
      { id: 'usdcbase', recipient: t.address, enabled: true },
      { id: 'tempo', recipient: elsewhere, enabled: false },
    ])
    assert.deepEqual(doc(t, id).payments.at(-1), { method: 'future', recipient: 'x' })
    assert.deepEqual(doc(t, id).payment.tempo, { recipient: elsewhere })
  })

  it('adds and removes an enabled method', async () => {
    const t = await setup({ X402_ENABLED: 'true', X402_NETWORK: 'testnet' })
    const { id } = await t.create()
    const added = await patch(t, id, { rev: 1, methods: ['usdcbase', 'x402'] })
    assert.deepEqual(added.body.methods.map((entry: Json) => entry.id), ['usdcbase', 'x402'])
    assert.equal(doc(t, id).payments[1].method, 'evm')
    const removed = await patch(t, id, { rev: 2, methods: ['usdcbase'] })
    assert.deepEqual(removed.body.methods.map((entry: Json) => entry.id), ['usdcbase'])
  })
})

describe('pause, resume and delete', () => {
  it('applies at once, is idempotent and leaves a deleted view', async () => {
    const t = await setup()
    const { id } = await t.create()
    const paid = `${API}/p/${id}/search`

    for (let i = 0; i < 2; i++) {
      const paused = await t.api('POST', `/endpoints/${id}/pause`)
      assert.equal(paused.body.status, 'paused')
      assert.equal(paused.body.rev, 2)
    }
    assert.equal((await app.request(paid, {}, t.env)).status, 503)
    assert.equal((await t.api('POST', `/endpoints/${id}/test`)).body.code, 'not_active')
    assert.equal((await t.api('POST', `/endpoints/${id}/resume`)).body.status, 'active')
    assert.equal((await app.request(paid, {}, t.env)).status, 402)

    for (let i = 0; i < 2; i++) {
      assert.deepEqual((await t.api('DELETE', `/endpoints/${id}`)).body, { deleted: true })
    }
    assert.equal((await app.request(paid, {}, t.env)).status, 410)
    const view = (await t.api('GET', `/endpoints/${id}`)).body
    assert.deepEqual(view, {
      id,
      name: 'My API',
      status: 'deleted',
      rev: 4,
      deletedAt: view.deletedAt,
      paidUrl: `${API}/p/${id}`,
      ...emptyHistory,
    })
    for (const [method, path, body] of [
      ['PATCH', `/endpoints/${id}`, { rev: 4, name: 'x' }],
      ['POST', `/endpoints/${id}/pause`],
      ['POST', `/endpoints/${id}/resume`],
    ] as const) {
      assert.equal((await t.api(method, path, body)).status, 410)
    }
    assert.deepEqual((await t.api('GET', '/endpoints')).body, { endpoints: [] })
  })

  it('answers cleanup_pending until the copy is gone', async () => {
    const t = await setup()
    const { id } = await t.create()
    t.kv.fail = (operation) => operation === 'delete'
    const first = await t.api('DELETE', `/endpoints/${id}`)
    assert.equal(first.status, 503)
    assert.equal(first.body.code, 'cleanup_pending')
    t.kv.fail = undefined
    assert.equal((await t.api('DELETE', `/endpoints/${id}`)).status, 200)
    assert.equal(t.kv.store.has(id), false)
  })
})

describe('list, counts and earnings', () => {
  it('matches the contract', async () => {
    const t = await setup()
    const { id } = await t.create()
    t.redis.store.set(`calls:${id}`, { value: '3' })
    t.redis.store.set(`calls_released:${id}`, { value: '1' })
    t.redis.store.set(`calls_refund_owed:${id}`, { value: '1' })
    const refund = JSON.stringify({ source: 'refund' })
    t.redis.lists.set(`pimpp:refunds:${id}`, ['{}', '{}'])
    t.redis.lists.set(`pimpp:resolved:${id}`, [refund, JSON.stringify({ source: 'unclear' }), 'not json'])
    t.redis.hashes.set(
      `pimpp:earnings:${id}`,
      new Map([
        ['8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', '1230000'],
        ['84532:0x036cbd53842c5426634e7929541ec2318f3dcf7e', '10000'],
        ['since', '1700000000000'],
      ]),
    )
    const reference = `0x${'ab'.repeat(32)}`
    t.redis.lists.set(`pimpp:payments:${id}`, [
      JSON.stringify({
        at: '2026-12-01T00:00:00.000Z',
        method: 'evm',
        route: '/search',
        amountAtomic: '10000',
        currency: '0x20c0000000000000000000006a37DA5C996874BE',
        chainId: 4217,
        outcome: 'delivered',
        reference,
      }),
      JSON.stringify({
        at: '2026-12-01T00:00:00.000Z',
        method: 'usdcbase',
        route: '/search',
        amountAtomic: '10000',
        currency: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        chainId: 8453,
        outcome: 'delivered',
        reference,
      }),
      'garbage',
    ])

    const counts = { paid: 3, failed: 4, refundsOwed: 2, unclear: 0, listFull: false }
    assert.deepEqual((await t.api('GET', '/endpoints')).body, {
      endpoints: [
        { id, name: 'My API', status: 'active', paidUrl: `${API}/p/${id}`, baseUrl: 'https://api.example.com/v1', counts },
      ],
    })
    const view = (await t.api('GET', `/endpoints/${id}`)).body
    assert.deepEqual(view.counts, counts)
    assert.deepEqual(view.earnings, {
      since: 1700000000000,
      totals: [
        { amount: '1.23', symbol: 'USDC', network: 'Base', testnet: false },
        { amount: '0.01', symbol: 'USDC', network: 'Base Sepolia', testnet: true },
      ],
    })
    const common = { at: '2026-12-01T00:00:00.000Z', route: '/search', outcome: 'delivered', reference }
    assert.deepEqual(view.recentPayments, [
      { amount: '0.01', symbol: 'OUSD', network: 'Tempo', testnet: false, method: 'x402', ...common },
      {
        amount: '0.01',
        symbol: 'USDC',
        network: 'Base',
        testnet: false,
        method: 'usdcbase',
        referenceUrl: `https://basescan.org/tx/${reference}`,
        ...common,
      },
    ])

    // A deleted endpoint stays listed while something is open.
    await t.api('DELETE', `/endpoints/${id}`)
    assert.deepEqual((await t.api('GET', '/endpoints')).body, {
      endpoints: [{ id, name: 'My API', status: 'deleted', paidUrl: `${API}/p/${id}`, baseUrl: null, counts }],
    })
  })
})

describe('claim', () => {
  function seed(t: Context, id: string, record: object) {
    t.kv.store.set(
      id,
      JSON.stringify({
        callCount: 2,
        createdAt: 1,
        id,
        originUrl: `https://api.example.com/v1?key=${MARKER}`,
        priceAtomic: '1000',
        ...record,
      }),
    )
  }
  const claim = (t: Context, endpoint: string, cookie?: string) =>
    t.api('POST', '/endpoints/claim', { endpoint }, cookie)

  it('claims by id and by paid URL, for every old record shape, without leaking the query', async () => {
    const t = await setup()
    const usdc = createDefaultUsdcBasePayment(t.address)
    seed(t, 'wallet0001', { destinationWallet: t.address.toLowerCase() })
    seed(t, 'legacy0001', { payment: { ...usdc, method: 'usdc-base' } })
    seed(t, 'current001', { owner: { type: 'wallet', chainId: 8453, address: t.address }, payments: [usdc] })

    for (const [target, id] of [
      ['wallet0001', 'wallet0001'],
      [`${API}/p/legacy0001/search?q=1`, 'legacy0001'],
      [`${API}/p/current001`, 'current001'],
      ['current001', 'current001'],
    ]) {
      const response = await claim(t, target!)
      assert.equal(response.status, 200, response.text)
      assert.ok(!response.text.includes(MARKER))
      assert.deepEqual(response.body, {
        id,
        name: 'api.example.com',
        status: 'active',
        rev: 1,
        createdAt: 1,
        paidUrl: `${API}/p/${id}`,
        baseUrl: 'https://api.example.com/v1',
        baseUrlHasQuery: true,
        secrets: { headerNames: [], queryNames: [] },
        pricing: { mode: 'all', price: '0.001' },
        methods: [{ id: 'usdcbase', recipient: response.body.methods[0].recipient, enabled: true }],
        ...emptyHistory,
        counts: { ...emptyHistory.counts, paid: 2 },
      })
    }
    for (const path of ['/endpoints', '/endpoints/wallet0001', '/endpoints/wallet0001/issues']) {
      assert.ok(!(await t.api('GET', path)).text.includes(MARKER), path)
    }
    // A key in the old query counts as a secret.
    const moved = await t.api('PATCH', '/endpoints/wallet0001', { rev: 1, baseUrl: 'https://other.example.com' })
    assert.equal(moved.status, 422)
  })

  it('leaves a claimed http URL until it is edited', async () => {
    const t = await setup()
    seed(t, 'plainhttp1', { destinationWallet: t.address, originUrl: 'http://api.example.com/v1' })
    await claim(t, 'plainhttp1')
    const same = await t.api('PATCH', '/endpoints/plainhttp1', { rev: 1, baseUrl: 'http://api.example.com/v1', name: 'x' })
    assert.equal(same.status, 200)
    const changed = await t.api('PATCH', '/endpoints/plainhttp1', { rev: 2, baseUrl: 'http://api.example.com/v2' })
    assert.equal(changed.status, 400)
  })

  it('refuses a foreign host, a wrong owner, an unknown id and a deleted endpoint', async () => {
    const t = await setup()
    seed(t, 'mine000001', { destinationWallet: t.address })
    for (const target of ['https://evil.example/p/mine000001', `${API}/x/mine000001`, 'no spaces allowed']) {
      const response = await claim(t, target)
      assert.equal(response.status, 400, target)
      assert.equal(response.body.field, 'endpoint')
    }
    const unknown = await claim(t, 'unknown001')
    assert.equal(unknown.status, 404)
    assert.equal(
      unknown.body.error,
      'We could not find that endpoint. If you just created it, wait a minute and try again.',
    )

    const other = await t.signIn()
    const wrong = await claim(t, 'mine000001', other.cookie)
    assert.equal(wrong.status, 403)
    assert.equal(wrong.body.code, 'not_owner')
    assert.ok(wrong.body.error.includes(t.address))

    await claim(t, 'mine000001')
    assert.equal((await claim(t, 'mine000001', other.cookie)).status, 403)
    await t.api('DELETE', '/endpoints/mine000001')
    assert.equal((await claim(t, 'mine000001')).status, 410)
    assert.equal((await claim(t, 'mine000001', other.cookie)).status, 404)
  })
})

describe('test call', () => {
  it('returns the offers without calling the upstream', async () => {
    const t = await setup({ X402_ENABLED: 'true', X402_NETWORK: 'testnet', TEMPO_ENABLED: 'true' })
    const { id } = await t.create({ methods: ['usdcbase', 'x402', 'tempo'] })
    const response = await t.api('POST', `/endpoints/${id}/test`)
    assert.deepEqual(response.body, {
      ok: true,
      status: 402,
      url: `${API}/p/${id}/search`,
      offers: [
        { amount: '0.01', symbol: 'USDC', network: 'Base', testnet: false, method: 'usdcbase' },
        { amount: '0.01', symbol: 'USDC', network: 'Base Sepolia', testnet: true, method: 'x402' },
        { amount: '0.01', symbol: 'OUSD', network: 'Tempo', testnet: false, method: 'tempo' },
      ],
    })
    assert.equal(t.upstreamCalls.length, 0)

    const any = await t.create({ credential: null, pricing: { mode: 'all', price: '2' } })
    const result = await t.api('POST', `/endpoints/${any.id}/test`)
    assert.equal(result.body.url, `${API}/p/${any.id}`)
    assert.equal(result.body.ok, true)
  })
})

describe('moving an endpoint to a Google or GitHub account', () => {
  const PAYOUT = '0x3333333333333333333333333333333333333333'

  async function moving() {
    // No RPC: a wrong signer is simply invalid.
    const t = await setup({ ...OAUTH_SETTINGS, BASE_RPC_URL: '' })
    const google = (await t.signInWith('google', '111')).cookie
    const github = (await t.signInWith('github', '222')).cookie
    const { id } = await t.create()
    const challenge = async (cookie = google, endpoint = id, address: string = t.address) =>
      t.api('POST', '/endpoints/move/challenge', { endpoint, address }, cookie)
    const sign = (message: string) => t.account.signMessage({ message })
    const move = async (cookie = google, endpoint = id) => {
      const { nonce, message } = (await challenge(cookie, endpoint)).body
      return t.api('POST', '/endpoints/move', { nonce, signature: await sign(message) }, cookie)
    }
    const accountOf = (provider: string, subject: string) => t.redis.get(`pimpp:identity:${provider}:${subject}`)!
    return { ...t, google, github, id, challenge, sign, move, accountOf }
  }

  it('asks a wallet proof instead of claiming, naming only a wallet that is also paid', async () => {
    const t = await moving()
    const claim = (cookie: string) => t.api('POST', '/endpoints/claim', { endpoint: t.id }, cookie)
    const own = await claim(t.google)
    assert.equal(own.status, 403)
    assert.equal(own.body.code, 'wallet_proof_required')
    assert.equal(own.body.field, 'endpoint')
    assert.equal(own.body.error, `That endpoint pays ${t.address}. Sign with that wallet to move it here.`)

    await t.api('PATCH', `/endpoints/${t.id}`, { rev: 1, payout: PAYOUT, confirmPayout: true })
    const elsewhere = await claim(t.google)
    assert.equal(elsewhere.body.error, 'Sign with the wallet that manages that endpoint to move it here.')
    const other = await t.signIn()
    const wallet = await claim(other.cookie)
    assert.equal(wallet.body.code, 'not_owner')
    assert.equal(wallet.body.error, 'That endpoint is managed by another account.')
    assert.ok(!wallet.text.includes(t.address))

    assert.equal((await t.move()).status, 200)
    assert.equal((await claim(t.google)).status, 200)
    for (const cookie of [t.github, t.cookie]) {
      const refused = await claim(cookie)
      assert.equal(refused.body.code, 'not_owner')
      assert.equal(refused.body.error, 'That endpoint is managed by another account.')
    }
  })

  it('moves management, keeping name, price, key and payout', async () => {
    const t = await moving()
    const before = (await t.api('GET', `/endpoints/${t.id}`)).body
    const moved = await t.move()
    assert.equal(moved.status, 200, moved.text)
    assert.deepEqual(moved.body, { ...before, rev: 2 })
    assert.deepEqual((await t.api('GET', '/endpoints')).body, { endpoints: [] })
    assert.equal((await t.api('GET', `/endpoints/${t.id}`)).status, 404)
    const list = (await t.api('GET', '/endpoints', undefined, t.google)).body.endpoints
    assert.deepEqual(list.map((entry: Json) => entry.id), [t.id])
    const status = await app.request(`${API}/p/${t.id}/status`, {}, t.env)
    const text = await status.text()
    assert.equal(JSON.parse(text).owner.address, t.address)
    assert.ok(!text.includes(t.accountOf('google', '111')))
    assert.ok(!t.kv.store.get(t.id)!.includes(t.accountOf('google', '111')))
    assert.ok(!logs.some((line) => line.includes(t.accountOf('google', '111'))))
  })

  it('moves an endpoint that exists only in KV', async () => {
    const t = await moving()
    t.kv.store.set(
      'kvonly0001',
      JSON.stringify({ callCount: 0, createdAt: 1, id: 'kvonly0001', originUrl: 'https://api.example.com', priceAtomic: '1000', destinationWallet: t.address }),
    )
    const moved = await t.move(t.google, `${API}/p/kvonly0001`)
    assert.equal(moved.status, 200, moved.text)
    assert.equal((await t.api('GET', '/endpoints/kvonly0001', undefined, t.google)).status, 200)
  })

  it('uses a nonce once, and only for the account that asked for it', async () => {
    const t = await moving()
    const first = (await t.challenge()).body
    assert.match(first.message, new RegExp(`Move pimpp endpoint ${t.id} to the pimpp account signed in here\\.`))
    const signature = await t.sign(first.message)
    const stolen = await t.api('POST', '/endpoints/move', { nonce: first.nonce, signature }, t.github)
    assert.equal(stolen.status, 401)
    assert.equal(stolen.body.code, 'nonce_invalid')
    const after = await t.api('POST', '/endpoints/move', { nonce: first.nonce, signature }, t.google)
    assert.equal(after.body.code, 'nonce_invalid')

    const second = (await t.challenge()).body
    const good = await t.sign(second.message)
    const body = { nonce: second.nonce, signature: good }
    assert.equal((await t.api('POST', '/endpoints/move', body, t.google)).status, 200)
    assert.equal((await t.api('POST', '/endpoints/move', body, t.google)).body.code, 'nonce_invalid')
  })

  it('never takes a sign-in signature for a move, or a move signature for a sign-in', async () => {
    const t = await moving()
    const login = (await (await t.call('POST', '/auth/challenge', { body: { address: t.address } })).json()) as Json
    const loginSignature = await t.sign(login.message)
    const asMove = await t.api('POST', '/endpoints/move', { nonce: login.nonce, signature: loginSignature }, t.google)
    assert.equal(asMove.body.code, 'nonce_invalid')

    const move = (await t.challenge()).body
    const moveSignature = await t.sign(move.message)
    const asLogin = await t.call('POST', '/auth/verify', { body: { nonce: move.nonce, signature: moveSignature } })
    assert.equal(((await asLogin.json()) as Json).code, 'nonce_invalid')
    const wrong = await t.api('POST', '/endpoints/move', { nonce: move.nonce, signature: loginSignature }, t.google)
    assert.equal(wrong.body.code, 'signature_invalid')
    assert.equal((await t.api('GET', `/endpoints/${t.id}`)).status, 200)
  })

  it('refuses another wallet, a wallet session, a deleted endpoint and a full account', async () => {
    const t = await moving()
    const other = await t.signIn()
    const { nonce, message } = (await t.challenge(t.google, t.id, other.address)).body
    const signature = await other.account.signMessage({ message })
    const refused = await t.api('POST', '/endpoints/move', { nonce, signature }, t.google)
    assert.equal(refused.status, 403)
    assert.equal(refused.body.code, 'not_owner')

    const asWallet = await t.challenge(t.cookie)
    assert.equal(asWallet.status, 403)
    assert.equal(asWallet.body.code, 'account_required')
    assert.equal((await t.challenge(t.google, t.id, 'nope')).body.code, 'invalid_request')
    assert.equal((await t.challenge(t.google, 'no spaces', t.address)).body.field, 'endpoint')
    assert.equal((await t.move(t.google, 'unknown001')).status, 404)

    const account = t.accountOf('google', '111')
    t.redis.zsets.set(ownerIndexKey(account), new Map(Array.from({ length: 100 }, (_, i) => [`id${i}`, i])))
    assert.equal((await t.move()).body.code, 'too_many_endpoints')

    await t.api('DELETE', `/endpoints/${t.id}`)
    assert.equal((await t.move(t.github)).status, 410)
  })

  it('lets one of two accounts racing for an endpoint win', async () => {
    const t = await moving()
    const requests = await Promise.all(
      [t.google, t.github].map(async (cookie) => {
        const { nonce, message } = (await t.challenge(cookie)).body
        return { cookie, body: { nonce, signature: await t.sign(message) } }
      }),
    )
    const results = await Promise.all(
      requests.map(({ cookie, body }) => t.api('POST', '/endpoints/move', body, cookie)),
    )
    assert.deepEqual(results.map((response) => response.status).sort(), [200, 403])
    const lists = await Promise.all(
      [t.google, t.github].map(async (cookie) => (await t.api('GET', '/endpoints', undefined, cookie)).body.endpoints.length),
    )
    assert.deepEqual(lists.sort(), [0, 1])
  })
})
