/** The real `PimppStore` in real workerd, from the bundle wrangler would deploy. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { USDC_BASE_ADDRESS } from '@pimpp/usdc-base'
import { Miniflare, Response as WorkerResponse } from 'miniflare'
import { Challenge, Credential } from 'mppx'
import { getAddress, keccak256, pad, toBytes, toHex } from 'viem'

import { FakeOAuth, OAUTH_SETTINGS } from './helpers/fake-oauth.js'
import { managedRecord } from './helpers/managed-fixtures.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const RECIPIENT = getAddress('0x742d35cc6634c0532925a3b844bc9e7595f8fe00')
const PAYER = getAddress('0x1111111111111111111111111111111111111111')
const RPC = 'https://rpc.test'
const ORIGIN = 'https://api.example.com'

type Exec = { exec(commands: unknown[][], unpaid?: boolean): Promise<unknown[]> }

let folder: string
let bundle: string
let mf: Miniflare
let upstreamCalls = 0
let upstreamStatus = 200
const unexpected: string[] = []

const oauth = new FakeOAuth()
const UI = 'https://pimpp.test.ui'

/** Answers every outbound request: the upstream, the Base RPC and the sign-in providers. */
async function outbound(request: {
  url: string
  method: string
  headers: { get(name: string): string | null }
  json(): Promise<unknown>
  text(): Promise<string>
}) {
  if (oauth.handles(request as unknown as Request)) {
    const answer = await oauth.handle(request as unknown as Request)
    return new WorkerResponse(await answer.text(), {
      status: answer.status,
      headers: { 'content-type': 'application/json' },
    })
  }
  const url = new URL(request.url)
  if (url.origin === ORIGIN) {
    upstreamCalls += 1
    return new WorkerResponse('ok', { status: upstreamStatus })
  }
  if (url.origin === RPC) {
    const { id, method, params } = (await request.json()) as { id: number; method: string; params: string[] }
    const reply = (result: unknown) => WorkerResponse.json({ jsonrpc: '2.0', id, result })
    if (method === 'eth_blockNumber') return reply(toHex(100))
    if (method === 'eth_getCode') return reply('0x')
    if (method === 'eth_getBlockByNumber') {
      return reply({ number: toHex(90), timestamp: toHex(Math.floor(Date.now() / 1000)), transactions: [] })
    }
    if (method === 'eth_getTransactionReceipt') {
      return reply({
        transactionHash: params[0],
        status: '0x1',
        blockNumber: toHex(90),
        logs: [
          {
            address: USDC_BASE_ADDRESS,
            topics: [keccak256(toBytes('Transfer(address,address,uint256)')), pad(PAYER), pad(RECIPIENT)],
            data: pad(toHex(10000n)),
          },
        ],
      })
    }
  }
  unexpected.push(request.url)
  return new WorkerResponse('unexpected', { status: 599 })
}

function start({ store = true } = {}) {
  return new Miniflare({
    modules: [{ type: 'ESModule', path: 'worker.js', contents: bundle }],
    compatibilityDate: '2026-04-02',
    compatibilityFlags: ['nodejs_compat'],
    ...(store ? { durableObjects: { STORE: { className: 'PimppStore', useSQLite: true } } } : {}),
    durableObjectsPersist: join(folder, 'objects'),
    kvPersist: join(folder, 'kv'),
    kvNamespaces: ['ENDPOINTS', 'GATEWAY_CACHE'],
    bindings: {
      BASE_RPC_URL: RPC,
      PIMP_DATA_KEY: btoa('12345678901234567890123456789012'),
      PIMP_SECRET: 'a-test-secret-of-at-least-32-bytes!!',
      PIMP_CONSOLE_ORIGIN: UI,
      PIMP_PUBLIC_ORIGIN: 'https://pimpp.test',
      ...OAUTH_SETTINGS,
    },
    outboundService: outbound as never,
  })
}

const request = (path: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}) =>
  mf.dispatchFetch(`https://pimpp.test${path}`, {
    ...init,
    headers: { 'cf-connecting-ip': '203.0.113.1', ...init.headers },
  })

async function register() {
  const response = await request('/register', {
    method: 'POST',
    body: JSON.stringify({ originUrl: ORIGIN, priceUsdc: '0.01', destinationWallet: RECIPIENT }),
  })
  assert.equal(response.status, 200)
  return ((await response.json()) as { id: string }).id
}

async function credential(id: string, byte: string) {
  const unpaid = await request(`/p/${id}/x`)
  assert.equal(unpaid.status, 402)
  const challenge = Challenge.fromResponse(
    new Response(null, { status: 402, headers: { 'www-authenticate': unpaid.headers.get('www-authenticate')! } }),
  )
  return Credential.serialize({ challenge, payload: { txid: `0x${byte.repeat(32)}` } })
}

const pay = async (id: string, authorization: string) => {
  const response = await request(`/p/${id}/x`, { headers: { authorization } })
  await response.arrayBuffer()
  return response.status
}

async function storeStub() {
  const namespace = await mf.getDurableObjectNamespace('STORE')
  return namespace.get(namespace.idFromName('main')) as unknown as Exec
}

before(async () => {
  folder = mkdtempSync(join(tmpdir(), 'pimpp-worker-'))
  writeFileSync(join(folder, 'empty.env'), '')
  execFileSync(
    join(ROOT, 'node_modules/.bin/wrangler'),
    ['deploy', '--dry-run', '--outdir', join(folder, 'out'), '--env-file', join(folder, 'empty.env')],
    { cwd: ROOT, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' }, stdio: 'pipe' },
  )
  bundle = readFileSync(join(folder, 'out/worker.js'), 'utf8')
  mf = start()
  await mf.ready
})

after(async () => {
  await mf?.dispose()
  rmSync(folder, { recursive: true, force: true })
})

describe('PimppStore in workerd', () => {
  let id: string
  let spent: string

  it('registers, quotes, delivers once and refuses a second use', async () => {
    id = await register()
    spent = await credential(id, '01')
    assert.equal(await pay(id, spent), 200)
    assert.notEqual(await pay(id, spent), 200)
    assert.deepEqual(unexpected, [])
  })

  it('lets one of 20 concurrent retries through', async () => {
    const authorization = await credential(id, '02')
    const before = upstreamCalls
    const statuses = await Promise.all(Array.from({ length: 20 }, () => pay(id, authorization)))
    assert.equal(statuses.filter((status) => status === 200).length, 1)
    assert.equal(upstreamCalls - before, 1)
  })

  it('spends one txid once across two challenges', async () => {
    const authorizations = [await credential(id, '03'), await credential(id, '03')]
    const statuses = await Promise.all(authorizations.map((authorization) => pay(id, authorization)))
    assert.equal(statuses.filter((status) => status === 200).length, 1)
  })

  it('releases on an upstream 503, then accepts the credential once', async () => {
    const authorization = await credential(id, '04')
    upstreamStatus = 503
    assert.equal(await pay(id, authorization), 503)
    upstreamStatus = 200
    assert.equal(await pay(id, authorization), 200)
    assert.notEqual(await pay(id, authorization), 200)
  })

  it('claims and saves atomically under concurrency', async () => {
    const stubs = await Promise.all(Array.from({ length: 50 }, storeStub))
    const claims = await Promise.all(stubs.map((stub) => stub.exec([['set', 'claim', 'x', { nx: true, ex: 60 }]])))
    assert.equal(claims.filter(([claimed]) => claimed === true).length, 1)
    const saves = await Promise.all(
      stubs.slice(0, 2).map((stub, index) => stub.exec([['save', 'doc', 'index', '', `v${index}`, 1, 'id', 0]])),
    )
    assert.equal(saves.filter(([saved]) => saved === 1).length, 1)
  })

  it('serves an endpoint that exists only in KV', async () => {
    const { name, status, rev, managedAt, ...record } = managedRecord({ id: 'kvonly0001' })
    const namespace = await mf.getKVNamespace('ENDPOINTS')
    await namespace.put(record.id, JSON.stringify(record))
    assert.equal((await request('/p/kvonly0001/search')).status, 402)
  })

  it('signs in with Google, creates an endpoint and quotes the pasted payout', async () => {
    const post = (path: string, body: object, cookie?: string) =>
      request(`/console/api${path}`, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { origin: UI, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      })
    const start = await post('/auth/oauth/start', { provider: 'google' })
    assert.equal(start.status, 200)
    const { url } = (await start.json()) as { url: string }
    const state = start.headers.get('set-cookie')!.split(';')[0]!
    const back = await mf.dispatchFetch(
      `https://pimpp.test/console/api/auth/callback/google?${oauth.authorize(url, '12345')}`,
      { headers: { cookie: state }, redirect: 'manual' },
    )
    assert.equal(back.status, 303)
    assert.equal(back.headers.get('location'), `${UI}/console#/auth/ok`)
    const session = back.headers.getSetCookie().find((value) => value.startsWith('__Host-pimpp_session='))!
    const created = await post(
      '/endpoints',
      {
        name: 'Account API',
        baseUrl: ORIGIN,
        pricing: { mode: 'all', price: '0.01' },
        methods: ['usdcbase'],
        payout: PAYER,
      },
      session.split(';')[0],
    )
    assert.equal(created.status, 201)
    const endpoint = (await created.json()) as { id: string }
    const unpaid = await request(`/p/${endpoint.id}/x`)
    assert.equal(unpaid.status, 402)
    const quote = Challenge.fromResponse(
      new Response(null, { status: 402, headers: { 'www-authenticate': unpaid.headers.get('www-authenticate')! } }),
    ).request as { recipient: string }
    assert.equal(quote.recipient, PAYER)
    assert.deepEqual(unexpected, [])
  })

  it('still refuses the spent credential after a restart', async () => {
    await mf.dispose()
    mf = start()
    await mf.ready
    const before = upstreamCalls
    assert.notEqual(await pay(id, spent), 200)
    assert.equal(upstreamCalls, before)
  })

  it('removes an expired drain copy when the alarm fires', async () => {
    const stub = await storeStub()
    const drain = 'pimpp:endpoint-drain:alarm'
    await stub.exec([['save', 'alarm-doc', 'alarm-index', '', 'v', 1, 'alarm', 0]])
    assert.deepEqual(await stub.exec([['delete', 'alarm-doc', drain, 'v', 'gone', 1]]), [1])
    assert.equal(storedRows(drain), 1)
    const deadline = Date.now() + 10_000
    while (storedRows(drain) > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert.equal(storedRows(drain), 0)
  })

  it('answers other paths from the app', async () => {
    assert.equal((await request('/')).status, 200)
    assert.equal((await request('/nope')).status, 404)
  })

  it('answers 503 without the store binding', async () => {
    await mf.dispose()
    mf = start({ store: false })
    await mf.ready
    const register = await request('/register', { method: 'POST', body: '{}' })
    assert.equal(register.status, 503)
    assert.equal((await request(`/p/${id}/x`)).status, 503)
  })
})

/** Rows physically present: reads through the store cannot tell expired from removed. */
function storedRows(key: string) {
  const objects = join(folder, 'objects')
  let count = 0
  for (const name of readdirSync(objects, { recursive: true, encoding: 'utf8' })) {
    if (!name.endsWith('.sqlite')) continue
    const db = new DatabaseSync(join(objects, name), { readOnly: true })
    try {
      const table = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'kv'").get()
      if (table) count += Number(db.prepare('SELECT COUNT(*) AS n FROM kv WHERE key = ?').get(key)!.n)
    } finally {
      db.close()
    }
  }
  return count
}
