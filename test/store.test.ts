import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { Challenge, Credential } from 'mppx'
import { Mppx, evm } from 'mppx/client'
import { getAddress, toHex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

import app from '../src/index.js'
import { createManaged, deleteManaged, readDocument, resolveEndpoint } from '../src/managed.js'
import { usdcBaseAdapter } from '../src/payments/index.js'
import { createDefaultUsdcBasePayment } from '../src/payments/usdc-base.js'
import type { X402SettleClient } from '../src/payments/x402-facilitator.js'
import { handleProxyRequest } from '../src/proxy.js'
import { createWalletOwner } from '../src/registry.js'
import { checkRateLimit, getChallenge, storeChallenge } from '../src/replay.js'
import { type Command, UNPAID_ROWS_PER_DAY, execute } from '../src/store.js'
import type { Bindings, ChallengeState, PimpEndpoint } from '../src/types.js'
import { consoleContext } from './helpers/console.js'
import { managedContext, managedRecord, seedManaged } from './helpers/managed-fixtures.js'
import { TestStore, createStoreEnv, installFetch } from './helpers/test-store.js'

const originalFetch = globalThis.fetch
const originalLog = console.log
const RECIPIENT = getAddress('0x742d35cc6634c0532925a3b844bc9e7595f8fe00')
const TXID = `0x${'ab'.repeat(32)}`
const TX = `0x${'cd'.repeat(32)}`
/** Fixed local test key; it holds nothing. */
const account = privateKeyToAccount(`0x${'11'.repeat(32)}`)
const START = Date.UTC(2026, 5, 15, 12, 0, 0)
const HOUR = 60 * 60 * 1000

beforeEach(() => {
  console.log = () => {}
  mock.method(console, 'error', () => {})
  mock.method(console, 'warn', () => {})
})

afterEach(() => {
  mock.timers.reset()
  mock.restoreAll()
  globalThis.fetch = originalFetch
  console.log = originalLog
})

const freezeTime = () => mock.timers.enable({ apis: ['Date'], now: START })

function fresh(unpaidRows?: number) {
  const store = new TestStore(unpaidRows)
  const run = async (...commands: Command[]) => store.exec(commands)
  const one = async (command: Command) => (await store.exec([command]))[0]
  return { store, run, one }
}

describe('store commands', () => {
  it('get and set, with nx and xx', async () => {
    const { one } = fresh()
    assert.equal(await one(['get', 'k']), null)
    assert.equal(await one(['set', 'k', 'a', { xx: true }]), false)
    assert.equal(await one(['set', 'k', 'a', { nx: true }]), true)
    assert.equal(await one(['set', 'k', 'b', { nx: true }]), false)
    assert.equal(await one(['get', 'k']), 'a')
    assert.equal(await one(['set', 'k', 'b', { xx: true }]), true)
    assert.equal(await one(['get', 'k']), 'b')
  })

  it('set replaces the expiry, and overwrites an expired row under nx', async () => {
    freezeTime()
    const { store, one } = fresh()
    await one(['set', 'k', 'a', { ex: 10 }])
    assert.equal(store.expiresAt('k'), START + 10_000)
    await one(['set', 'k', 'a', { px: 5_000 }])
    assert.equal(store.expiresAt('k'), START + 5_000)
    await one(['set', 'k', 'a', { pxat: START + 7_000 }])
    assert.equal(store.expiresAt('k'), START + 7_000)
    await one(['set', 'k', 'a'])
    assert.equal(store.expiresAt('k'), undefined)

    await one(['set', 'old', 'a', { ex: 1 }])
    mock.timers.setTime(START + 1_000)
    assert.equal(await one(['set', 'old', 'b', { xx: true }]), false)
    assert.equal(await one(['set', 'old', 'b', { nx: true }]), true)
    assert.equal(await one(['get', 'old']), 'b')
    assert.equal(store.expiresAt('old'), undefined)
  })

  it('del and getdel', async () => {
    const { one } = fresh()
    assert.equal(await one(['del', 'k']), 0)
    await one(['set', 'k', 'a'])
    assert.equal(await one(['del', 'k']), 1)
    assert.equal(await one(['getdel', 'k']), null)
    await one(['set', 'k', 'a'])
    assert.equal(await one(['getdel', 'k']), 'a')
    assert.equal(await one(['get', 'k']), null)
  })

  it('incr starts at 1 without an expiry and keeps an existing one', async () => {
    freezeTime()
    const { store, one } = fresh()
    assert.equal(await one(['incr', 'n']), 1)
    assert.equal(await one(['incr', 'n']), 2)
    assert.equal(store.expiresAt('n'), undefined)
    await one(['set', 'm', '5', { ex: 10 }])
    assert.equal(await one(['incr', 'm']), 6)
    assert.equal(store.expiresAt('m'), START + 10_000)
  })

  it('limit counts, refuses at the maximum without writing, and ends the batch', async () => {
    freezeTime()
    const { store, run } = fresh()
    assert.deepEqual(await run(['limit', 'l', 2, 120], ['set', 'after1', 'x']), [true, true])
    mock.timers.setTime(START + 30_000)
    assert.deepEqual(await run(['limit', 'l', 2, 120]), [true])
    assert.equal(store.expiresAt('l'), START + 120_000)
    assert.deepEqual(await run(['limit', 'l', 2, 120], ['set', 'after2', 'x']), [false])
    assert.equal(store.batches.at(-1)!.rowsWritten, 0)
    assert.equal(store.get('after2'), null)
    assert.equal(store.get('l'), '2')
  })

  it('cas writes only on a match and keeps the expiry', async () => {
    freezeTime()
    const { store, one } = fresh()
    assert.equal(await one(['cas', 'k', 'a', 'b']), false)
    assert.equal(await one(['cas', 'k', null, 'a']), true)
    assert.equal(await one(['cas', 'k', null, 'z']), false)
    assert.equal(await one(['cas', 'k', 'a', 'b']), true)
    assert.equal(store.get('k'), 'b')
    assert.equal(await one(['cas', 'k', 'b', null]), true)
    assert.equal(store.get('k'), null)
    assert.equal(await one(['cas', 'k', null, null]), true)

    await one(['set', 'e', 'a', { ex: 10 }])
    assert.equal(await one(['cas', 'e', 'a', 'b']), true)
    assert.equal(store.expiresAt('e'), START + 10_000)
  })

  it('releaseOwned deletes only the owner claim', async () => {
    const { store, one } = fresh()
    assert.equal(await one(['releaseOwned', 'k', 'me']), false)
    await one(['set', 'k', 'm:{"owner":"me"}'])
    assert.equal(await one(['releaseOwned', 'k', 'you']), false)
    assert.equal(await one(['releaseOwned', 'k', 'me']), true)
    assert.equal(store.get('k'), null)
    await one(['set', 'bad', 'm:not json'])
    assert.equal(await one(['releaseOwned', 'bad', 'me']), false)
  })

  it('push, range and len, trimming a list without gaps', async () => {
    const { one } = fresh()
    assert.equal(await one(['len', 'l']), 0)
    for (const value of ['1', '2', '3', '4', '5']) await one(['push', 'l', value, 3, true])
    assert.deepEqual(await one(['range', 'l', -1]), ['5', '4', '3'])
    assert.deepEqual(await one(['range', 'l', 2]), ['5', '4'])
    assert.equal(await one(['len', 'l']), 3)
  })

  it('trims a list with gaps by count, not by sequence number', async () => {
    const { run, one } = fresh()
    for (const value of ['1', '2', '3']) await one(['push', 'l', value, 3])
    assert.equal((await run(['move', 'l', 'done', '2', 'two', 10, false]))[0], 1)
    await one(['push', 'l', '4', 3])
    assert.deepEqual(await one(['range', 'l', -1]), ['4', '3', '1'])
    await one(['push', 'l', '5', 3])
    assert.deepEqual(await one(['range', 'l', -1]), ['5', '4', '3'])
  })

  it('move takes the newest duplicate, reports a miss and can refuse a full destination', async () => {
    const { one } = fresh()
    for (const value of ['dup', 'x', 'dup']) await one(['push', 'from', value, 10])
    assert.equal(await one(['move', 'from', 'to', 'dup', 'n1', 2, true]), 1)
    assert.deepEqual(await one(['range', 'from', -1]), ['x', 'dup'])
    assert.equal(await one(['move', 'from', 'to', 'missing', 'n2', 2, true]), 0)
    assert.equal(await one(['move', 'from', 'to', 'x', 'n2', 2, true]), 1)
    assert.equal(await one(['move', 'from', 'to', 'dup', 'n3', 2, true]), -1)
    assert.deepEqual(await one(['range', 'from', -1]), ['dup'])
    assert.equal(await one(['move', 'from', 'to', 'dup', 'n3', 2, false]), 1)
    assert.deepEqual(await one(['range', 'to', -1]), ['n3', 'n2'])
  })

  it('earn adds exactly above 2^53 and records since once', async () => {
    const { one } = fresh()
    assert.deepEqual(await one(['earnings', 'e']), [])
    await one(['earn', 'e', '8453:usdc', '9007199254740993', 111])
    await one(['earn', 'e', '8453:usdc', '9007199254740993', 222])
    assert.deepEqual(await one(['earnings', 'e']), ['since', '111', '8453:usdc', '18014398509481986'])
  })

  it('save, members and delete', async () => {
    freezeTime()
    const { store, one } = fresh()
    assert.equal(await one(['save', 'd1', 'idx', 'wrong', 'v1', 2, 'b', 0]), 0)
    assert.equal(await one(['save', 'd1', 'idx', '', 'v1', 2, 'b', 2]), 1)
    assert.equal(await one(['save', 'd2', 'idx', '', 'v1', 1, 'a', 2]), 1)
    assert.equal(await one(['save', 'd3', 'idx', '', 'v1', 3, 'c', 2]), -1)
    assert.equal(await one(['get', 'd3']), null)
    assert.equal(await one(['save', 'd1', 'idx', 'v1', 'v2', 9, 'b', 0]), 1)
    assert.deepEqual(await one(['members', 'idx']), ['a', 'b'])

    assert.equal(await one(['delete', 'd1', 'drain', 'v1', 'gone', 60]), 0)
    assert.equal(await one(['delete', 'd1', 'drain', 'v2', 'gone', 60]), 1)
    assert.equal(store.get('d1'), 'gone')
    assert.equal(store.get('drain'), 'v2')
    assert.equal(store.expiresAt('drain'), START + 60_000)
    assert.equal(store.expiresAt('d1'), undefined)
  })

  it('save takes an id off another list, only when it saves', async () => {
    const { one } = fresh()
    await one(['save', 'd', 'from', '', 'v1', 1, 'a', 0])
    await one(['save', 'e', 'to', '', 'v1', 1, 'b', 0])
    assert.equal(await one(['save', 'd', 'to', 'wrong', 'v2', 2, 'a', 0, 'from']), 0)
    assert.equal(await one(['save', 'd', 'to', 'v1', 'v2', 2, 'a', 1, 'from']), -1)
    assert.deepEqual(await one(['members', 'from']), ['a'])
    assert.equal(await one(['save', 'd', 'to', 'v1', 'v2', 2, 'a', 2, 'from']), 1)
    assert.deepEqual(await one(['members', 'from']), [])
    assert.deepEqual(await one(['members', 'to']), ['b', 'a'])
  })

  it('a batch that throws leaves nothing behind', async () => {
    const { store, run } = fresh()
    await assert.rejects(
      run(['set', 'k', 'a'], ['push', 'l', 'v', 3], ['earn', 'e', 'f', 'not a number', 1]),
      /^Error: invalid amount$/,
    )
    assert.equal(store.get('k'), null)
    assert.equal(store.lists.get('l'), undefined)
    assert.equal(store.hashes.get('e'), undefined)
  })
})

describe('expiry without any cleanup', () => {
  it('is live 1 ms before and dead at the exact expiry, for every reading command', async () => {
    freezeTime()
    const { store, one } = fresh()
    for (const key of ['get', 'getdel', 'del', 'incr', 'limit', 'cas', 'owned', 'save', 'delete']) {
      await one(['set', key, key === 'owned' ? 'm:{"owner":"me"}' : '1', { ex: 10 }])
    }

    mock.timers.setTime(START + 9_999)
    assert.equal(await one(['get', 'get']), '1')
    assert.equal(await one(['set', 'get', '2', { nx: true }]), false)
    assert.equal(await one(['limit', 'limit', 1, 10]), false)

    mock.timers.setTime(START + 10_000)
    assert.equal(await one(['get', 'get']), null)
    assert.equal(await one(['getdel', 'getdel']), null)
    assert.equal(await one(['del', 'del']), 0)
    assert.equal(await one(['incr', 'incr']), 1)
    assert.equal(await one(['limit', 'limit', 1, 10]), true)
    assert.equal(await one(['cas', 'cas', '1', '2']), false)
    assert.equal(await one(['releaseOwned', 'owned', 'me']), false)
    assert.equal(await one(['save', 'save', 'idx', '1', '2', 1, 'a', 0]), 0)
    assert.equal(await one(['delete', 'delete', 'drain', '1', 'gone', 10]), 0)
    assert.equal(store.store.has('get'), true)
  })

  it('applies to a challenge', async () => {
    freezeTime()
    const { store } = fresh()
    installFetch(store)
    const env = createStoreEnv({ PIMP_CHALLENGE_TTL_SECONDS: '60' })
    await storeChallenge(env, 'c', { endpointId: 'ep1' } as ChallengeState)
    mock.timers.setTime(START + 90_000 - 1)
    assert.deepEqual(await getChallenge(env, 'c'), { endpointId: 'ep1' })
    mock.timers.setTime(START + 90_000)
    assert.equal(await getChallenge(env, 'c'), null)
  })

  it('applies to a sign-in nonce and a session', async () => {
    freezeTime()
    const t = consoleContext()
    const { cookie } = await t.signIn()
    const challenge = (await (
      await t.call('POST', '/auth/challenge', { body: { address: account.address } })
    ).json()) as { nonce: string; message: string }
    const signature = await account.signMessage({ message: challenge.message })
    const session = async () => ((await (await t.call('GET', '/session', { cookie })).json()) as { address: unknown }).address

    mock.timers.setTime(START + 5 * 60_000)
    const late = await t.call('POST', '/auth/verify', { body: { nonce: challenge.nonce, signature } })
    assert.equal(late.status, 401)
    assert.equal(((await late.json()) as { code: string }).code, 'nonce_invalid')

    mock.timers.setTime(START + 12 * HOUR - 1)
    assert.ok(await session())
    mock.timers.setTime(START + 12 * HOUR)
    assert.equal(await session(), null)
  })

  it('applies to a drain copy', async () => {
    freezeTime()
    const { env } = managedContext()
    const record = await seedManaged(env)
    assert.equal(await deleteManaged(env, (await readDocument(env, record.id))!, record), 'ok')
    const drain = async () => {
      const resolved = await resolveEndpoint(env, record.id)
      assert.equal(resolved?.status, 'deleted')
      return (resolved as { drain: unknown }).drain
    }
    mock.timers.setTime(START + 360_000 - 1)
    assert.ok(await drain())
    mock.timers.setTime(START + 360_000)
    assert.equal(await drain(), null)
  })

  it('applies to a rate limit window', async () => {
    freezeTime()
    const { store } = fresh()
    installFetch(store)
    const env = createStoreEnv()
    assert.equal((await checkRateLimit(env, 's', 1, START)).allowed, true)
    mock.timers.setTime(START + 120_000 - 1)
    assert.equal((await checkRateLimit(env, 's', 1, START)).allowed, false)
    mock.timers.setTime(START + 120_000)
    assert.equal((await checkRateLimit(env, 's', 1, START)).allowed, true)
  })
})

describe('sweep', () => {
  it('removes only expired rows', async () => {
    freezeTime()
    const { store, run } = fresh()
    await run(
      ['set', 'expired', 'a', { ex: 1 }],
      ['set', 'live', 'a', { ex: 100_000 }],
      ['set', 'document', 'a'],
      ['push', 'list', 'v', 3],
    )
    mock.timers.setTime(START + 1_000)
    assert.equal(store.sweep(), START + 1_000 + 6 * HOUR)
    assert.deepEqual([...store.store.keys()], ['document', 'live'])
    assert.deepEqual(store.lists.get('list'), ['v'])
  })

  it('asks to be woken for the right time', async () => {
    freezeTime()
    const { store, run } = fresh()
    assert.equal(store.core.takeWakeAt(), null)
    await run(['set', 'document', 'a'])
    assert.equal(store.core.takeWakeAt(), null)
    assert.equal(store.sweep(), null)

    await run(['set', 'marker', 'a', { ex: 100_000 }])
    assert.equal(store.core.takeWakeAt(), START + 6 * HOUR)
    assert.equal(store.core.takeWakeAt(), null)

    await run(['limit', 'l', 5, 120])
    assert.equal(store.core.takeWakeAt(), START + 6 * HOUR)
    await run(['limit', 'l', 5, 120])
    assert.equal(store.core.takeWakeAt(), null)

    await run(['delete', 'document', 'pimpp:endpoint-drain:x', 'a', 'gone', 360])
    assert.equal(store.core.takeWakeAt(), START + 361_000)
    assert.equal(store.sweep(), START + 361_000)
  })

  it('removes at most one batch at a time', async () => {
    freezeTime()
    const { store } = fresh()
    const insert = store.db.prepare('INSERT INTO kv (key, value, expires_at) VALUES (?, ?, ?)')
    for (let index = 0; index < 20_001; index++) insert.run(`k${index}`, 'v', START)
    assert.equal(store.sweep(), START + 60_000)
    assert.equal(store.store.size, 1)
    assert.equal(store.sweep(), null)
    assert.equal(store.store.size, 0)
  })

  it('waits until the next day once the reserve is reached', async () => {
    freezeTime()
    const { store, one } = fresh(1)
    await one(['set', 'expired', 'a', { ex: 1 }])
    mock.timers.setTime(START + 1_000)
    assert.equal(store.sweep(), Date.UTC(2026, 5, 16, 0, 5))
    assert.equal(store.store.has('expired'), true)
  })
})

describe('daily write reserve', () => {
  it('uses the documented default', () => {
    assert.equal(UNPAID_ROWS_PER_DAY, 70_000)
  })

  it('stops unpaid work only, survives a restart and resets the next day', async () => {
    freezeTime()
    const t = consoleContext()
    const store = new TestStore(40)
    installFetch(store, () => new Response('ok'))
    mock.method(usdcBaseAdapter, 'verifyTransfer', async () => ({ valid: true }))
    const { cookie, address } = await t.signIn()
    const created = await t.call('POST', '/endpoints', {
      cookie,
      body: {
        name: 'My API',
        baseUrl: 'https://api.example.com/v1',
        pricing: { mode: 'routes', routes: [{ path: '/search', price: '0.01' }] },
        methods: ['usdcbase'],
      },
    })
    const view = (await created.json()) as { id: string }
    const request = (headers: Record<string, string> = {}) =>
      app.request(`https://api.pimpp.dev/p/${view.id}/search`, { headers }, t.env)
    const challenge = await request()
    assert.equal(challenge.status, 402)
    const credential = Credential.serialize({
      challenge: Challenge.fromResponse(challenge),
      payload: { txid: TXID },
    })

    for (let index = 0; index < 100; index++) await store.exec([['set', `fill:${index}`, 'x']])

    const unpaid = await request()
    assert.equal(unpaid.status, 503)
    const register = await app.request(
      'https://api.pimpp.dev/register',
      { method: 'POST', body: JSON.stringify({ originUrl: 'https://api.example.com', priceUsdc: '0.01', destinationWallet: address }) },
      t.env,
    )
    assert.equal(register.status, 503)
    assert.equal((await t.call('POST', '/auth/challenge', { body: { address } })).status, 503)

    const paid = await request({ authorization: credential })
    assert.equal(paid.status, 200)
    const paused = await t.call('POST', `/endpoints/${view.id}/pause`, { cookie })
    assert.equal(paused.status, 200)

    store.restart()
    await assert.rejects(store.exec([['get', 'k']], true), /daily write reserve reached/)
    mock.timers.setTime(START + 24 * HOUR)
    assert.deepEqual(await store.exec([['get', 'k']], true), [null])
  })
})

describe('row budget', () => {
  it('writes what the README says for an unpaid 402, a delivery and a release', async () => {
    const { redis, env } = managedContext({}, () => new Response('ok', { status: upstreamStatus }))
    let upstreamStatus = 200
    mock.method(usdcBaseAdapter, 'verifyTransfer', async () => ({ valid: true }))
    const record = await seedManaged(env)
    const request = (headers: Record<string, string> = {}) =>
      app.request(`https://pimpp.test/p/${record.id}/search`, { headers }, env)
    const measure = async (headers?: Record<string, string>) => {
      redis.batches.length = 0
      const response = await request(headers)
      return {
        response,
        calls: redis.batches.length,
        rows: redis.batches.reduce((sum, batch) => sum + batch.rowsWritten, 0),
      }
    }
    const sale = async (byte: string) => {
      const unpaid = await measure()
      assert.deepEqual([unpaid.response.status, unpaid.calls, unpaid.rows], [402, 2, 2])
      const challenge = Challenge.fromResponse(unpaid.response)
      return measure({
        authorization: Credential.serialize({ challenge, payload: { txid: `0x${byte.repeat(32)}` } }),
      })
    }

    const first = await sale('a1')
    assert.deepEqual([first.response.status, first.calls, first.rows], [200, 7, 6])
    const second = await sale('a2')
    assert.deepEqual([second.response.status, second.calls, second.rows], [200, 7, 5])
    upstreamStatus = 503
    const released = await sale('a3')
    assert.deepEqual([released.response.status, released.calls, released.rows], [503, 6, 3])
  })
})

/** The command that takes a replay claim, and the one that finalizes it. */
const claim = (command: unknown[]) =>
  command[0] === 'set' && String(command[1]).startsWith('spent:') && (command[3] as { nx?: boolean }).nx === true
const finalize = (command: unknown[]) =>
  command[0] === 'set' && String(command[1]).startsWith('spent:') && (command[3] as { xx?: boolean }).xx === true

function paidSetup(env: Partial<Bindings> = {}) {
  const store = new TestStore()
  let settles = 0
  const x402Client: X402SettleClient = {
    async settle(_payload, requirements) {
      settles += 1
      return { kind: 'settled', response: { success: true, network: requirements.network, transaction: TX } }
    },
  }
  const { upstreamCalls } = installFetch(store, () => new Response('ok'))
  const usdc = createDefaultUsdcBasePayment(RECIPIENT)
  const endpoint: PimpEndpoint = {
    callCount: 0,
    createdAt: 1,
    id: 'ep1',
    originUrl: 'https://api.example.com',
    owner: createWalletOwner(usdc),
    payments: env.X402_ENABLED ? [usdc, { method: 'evm', recipient: RECIPIENT }] : [usdc],
    routePricesAtomic: { '/search': '10000' },
    upstreamHeaders: {},
    upstreamQuery: {},
  }
  const bindings = createStoreEnv(env)
  const call = (headers: Record<string, string> = {}) =>
    handleProxyRequest(
      new Request('https://pimpp.test/p/ep1/search', { headers }),
      bindings,
      endpoint,
      '/search',
      undefined,
      { x402Client },
    )
  return { store, call, upstreamCalls, settles: () => settles }
}

type Setup = ReturnType<typeof paidSetup>

const X402 = { X402_ENABLED: 'true', X402_NETWORK: 'testnet' }

const methods: Array<[string, Partial<Bindings>, (t: Setup) => Promise<Record<string, string>>]> = [
  [
    'usdcbase',
    {},
    async (t) => {
      mock.method(usdcBaseAdapter, 'verifyTransfer', async () => ({ valid: true }))
      const challenge = Challenge.fromResponse(await t.call())
      return { authorization: Credential.serialize({ challenge, payload: { txid: TXID } }) }
    },
  ],
  [
    'native evm',
    X402,
    async (t) => {
      const client = Mppx.create({
        methods: [evm({ account, currencies: [evm.assets.baseSepolia.USDC], maxAmount: '0.05' })],
        polyfill: false,
      })
      return { authorization: await client.createCredential(await t.call()) }
    },
  ],
  ['x402', X402, async (t) => ({ 'payment-signature': await x402Header(await t.call()) })],
]

describe('row budget for x402', () => {
  for (const [name, env, credentialFor] of methods.slice(1)) {
    it(`${name}: 3 rows quoted, then one claim, one counter and one payment record`, async () => {
      const t = paidSetup(env)
      const headers = await credentialFor(t)
      assert.deepEqual(measured(t.store), { calls: 1, rows: 3 })
      t.store.batches.length = 0
      assert.equal((await t.call(headers)).status, 200)
      // One more call and no more rows natively: the stored challenge is read back. The first
      // delivery also writes `since`.
      assert.deepEqual(measured(t.store), { calls: name === 'x402' ? 3 : 4, rows: 5 })
    })
  }
})

function measured(store: TestStore) {
  return {
    calls: store.batches.length,
    rows: store.batches.reduce((sum, batch) => sum + batch.rowsWritten, 0),
  }
}

describe('store failures around the claim', () => {
  for (const [name, env, credentialFor] of methods) {
    it(`${name}: a claim that fails before commit settles and forwards nothing`, async () => {
      const t = paidSetup(env)
      const headers = await credentialFor(t)
      t.store.fail = claim
      const response = await t.call(headers)
      assert.notEqual(response.status, 200)
      assert.equal(t.settles(), 0)
      assert.equal(t.upstreamCalls.length, 0)
    })

    it(`${name}: a claim whose reply is lost blocks the credential`, async () => {
      const t = paidSetup(env)
      const headers = await credentialFor(t)
      t.store.failAfter = claim
      assert.notEqual((await t.call(headers)).status, 200)
      t.store.failAfter = undefined
      assert.notEqual((await t.call(headers)).status, 200)
      assert.equal(t.settles(), 0)
      assert.equal(t.upstreamCalls.length, 0)
    })
  }

  for (const when of ['fail', 'failAfter'] as const) {
    it(`usdcbase: a finalize with ${when} leaves the delivery unchanged and refuses a resend`, async () => {
      const t = paidSetup()
      const headers = await methods[0]![2](t)
      t.store[when] = finalize
      const response = await t.call(headers)
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('x-pimpp-payment-status'), 'consumed')
      assert.equal(await response.text(), 'ok')
      t.store[when] = undefined
      assert.notEqual((await t.call(headers)).status, 200)
      assert.equal(t.upstreamCalls.length, 1)
    })
  }

  it('reports the failure to a caller of execute without retrying', async () => {
    const { store } = fresh()
    installFetch(store)
    store.failAfter = () => true
    await assert.rejects(execute(createStoreEnv(), [['incr', 'n']]), /store reply lost/)
    assert.equal(store.get('n'), '1')
  })

  it('rejects, rather than throws, without a binding', async () => {
    const result = execute({} as Bindings, [['get', 'k']])
    assert.ok(result instanceof Promise)
    await assert.rejects(result)
  })

  it('refuses a managed create past a failed save', async () => {
    const { redis, env, kv } = managedContext()
    redis.fail = (command) => command[0] === 'save'
    await assert.rejects(createManaged(env, managedRecord()))
    assert.equal(kv.store.size, 0)
  })
})

/** A PAYMENT-SIGNATURE the way a stock x402 v2 client builds it, from the 402. */
async function x402Header(challenge: Response) {
  const required = JSON.parse(Buffer.from(challenge.headers.get('payment-required')!, 'base64').toString())
  const accepted = required.accepts[0]
  const authorization = {
    from: account.address,
    nonce: toHex(crypto.getRandomValues(new Uint8Array(32))),
    to: accepted.payTo as `0x${string}`,
    validAfter: '0',
    validBefore: String(Math.floor(Date.now() / 1000) + accepted.maxTimeoutSeconds),
    value: accepted.amount as string,
  }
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
      validAfter: 0n,
      validBefore: BigInt(authorization.validBefore),
      value: BigInt(authorization.value),
    },
  })
  return Buffer.from(
    JSON.stringify({ x402Version: 2, accepted, resource: required.resource, payload: { authorization, signature } }),
  ).toString('base64')
}
