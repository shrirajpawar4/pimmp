import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { USDC_BASE_ADDRESS } from '@pimpp/usdc-base'
import { getAddress } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

import app from '../src/index.js'
import type { Bindings } from '../src/types.js'
import { API, UI, consoleContext } from './helpers/console.js'
import { APP_ID, JWKS_URL, PRIVY_SETTINGS, type Tamper, type TokenOptions, createdWallet, didOf } from './helpers/fake-privy.js'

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
type Context = ReturnType<typeof consoleContext>

const PERSON = 'cm7personabc123'
const WALLET = getAddress('0xabcdefabcdefabcdefabcdefabcdefabcdefabcd')
const SECOND = getAddress('0x2222222222222222222222222222222222222222')
const OTHER = getAddress('0x3333333333333333333333333333333333333333')
const CONTRACT = getAddress('0x4444444444444444444444444444444444444444')
const CREATE = {
  name: 'My API',
  baseUrl: 'https://api.example.com/v1',
  pricing: { mode: 'all', price: '1' },
  methods: ['usdcbase'],
}
const TEMPO_MESSAGE =
  'The wallet we made for you takes USDC on Base only. Turn off OUSD on Tempo, or use your own address.'

const setup = (overrides: Partial<Bindings> = {}, upstream?: (request: Request) => Promise<Response> | Response) =>
  consoleContext({ ...PRIVY_SETTINGS, ...overrides }, upstream)

async function session(t: Context, cookie?: string) {
  return (await (await t.call('GET', '/session', { cookie })).json()) as Json
}

const keysLike = (t: Context, prefix: string) => [...t.redis.store.keys()].filter((key) => key.startsWith(prefix))
const sessions = (t: Context) => keysLike(t, 'pimpp:console:session:')
const identities = (t: Context) => keysLike(t, 'pimpp:identity:')

let visitor = 0

async function exchange(t: Context, body: object, options: { cookie?: string; ip?: string } = {}) {
  const response = await t.call('POST', '/auth/privy', {
    body,
    cookie: options.cookie,
    headers: { 'cf-connecting-ip': options.ip ?? `192.0.2.${++visitor % 250}` },
  })
  return {
    response,
    status: response.status,
    body: (await response.json()) as Json,
    cookie: response.headers.get('set-cookie')?.split(';')[0],
  }
}

const api = (t: Context, cookie: string) => async (method: string, path: string, body?: unknown) => {
  const response = await t.call(method, path, { cookie, body })
  return { status: response.status, body: (await response.json()) as Json }
}

/** No token, user id, session id or email in logs or KV, and no account id in logs. */
function assertNothingLeaks(t: Context, extra: string[] = []) {
  const accounts = identities(t).map((key) => t.redis.get(key)!)
  const visible = [...logs, ...t.kv.store.values(), ...extra].join('\n')
  for (const secret of [...t.privy().secrets, ...accounts, '@example.com']) {
    assert.ok(!visible.includes(secret), `leaked ${secret.slice(0, 12)}`)
  }
}

async function assertRefused(t: Context, body: object, status = 401, code = 'signin_invalid') {
  const done = await exchange(t, body)
  assert.equal(done.status, status, JSON.stringify(done.body))
  assert.equal(done.body.code, code)
  assert.equal(done.cookie, undefined)
  assert.equal(sessions(t).length, 0)
  assert.equal(identities(t).length, 0)
  assertNothingLeaks(t, [JSON.stringify(done.body)])
}

describe('privy off', () => {
  for (const [name, overrides] of [
    ['unset', {}],
    ['malformed', { PIMP_PRIVY_APP_ID: 'Not-An-App-Id' }],
  ] as const) {
    it(`is off with the app id ${name}`, async () => {
      const t = consoleContext(overrides)
      const config = (await (await t.call('GET', '/config')).json()) as Json
      assert.equal('privy' in config, false)
      assert.equal('providers' in config, false)
      const done = await exchange(t, t.privy().tokens(PERSON))
      assert.equal(done.status, 400)
      assert.equal(done.body.code, 'provider_unavailable')
      assert.equal(done.body.error, 'That sign-in method is not available here.')
      assert.equal((await t.call('GET', '/wallet')).status, 404)
      assert.equal(t.upstreamCalls.length, 0)
      if (name === 'malformed') {
        assert.ok(logs.some((line) => line.includes('CONFIG') && line.includes('PIMP_PRIVY_APP_ID')))
        assert.ok(!logs.some((line) => line.includes('Not-An-App-Id')))
      }
    })
  }

  it('reports the app id and whether sign-up is open', async () => {
    const config = async (t: Context) => ((await (await t.call('GET', '/config')).json()) as Json).privy
    assert.deepEqual(await config(setup()), { appId: APP_ID, signup: true })
    assert.deepEqual(await config(setup({ PIMP_PRIVY_SIGNUP: 'off' })), { appId: APP_ID, signup: false })
  })
})

describe('signing in with privy', () => {
  it('creates one account per user and a strict session', async () => {
    const t = setup()
    const first = await t.signInPrivy(PERSON, { wallet: WALLET })
    assert.equal(first.status, 200)
    assert.match(first.header!, /^__Host-pimpp_session=u[a-f0-9]{32}\.[A-Za-z0-9_-]{43};/)
    for (const attribute of ['Max-Age=43200', 'Path=/', 'HttpOnly', 'Secure', 'SameSite=Strict']) {
      assert.ok(first.header!.includes(attribute), attribute)
    }
    assert.equal(first.response.headers.get('access-control-allow-origin'), UI)

    const account = t.redis.get(`pimpp:identity:privy:${didOf(PERSON)}`)!
    assert.match(account, /^acct_[a-f0-9]{32}$/)
    assert.equal(t.redis.expiresAt(`pimpp:identity:privy:${didOf(PERSON)}`), undefined)
    assert.deepEqual(first.body, {
      address: null,
      expiresAt: first.body.expiresAt,
      account: { id: account, method: 'privy' },
      freshUntil: first.body.freshUntil,
      wallet: WALLET,
    })
    assert.equal(first.body.expiresAt - first.body.freshUntil, 43_200_000 - 600_000)
    assert.deepEqual(await session(t, first.cookie), first.body)

    const again = await t.signInPrivy(PERSON, { wallet: WALLET, cookie: first.cookie })
    assert.equal(again.body.account.id, account)
    assert.equal(identities(t).length, 1)
    assert.notEqual(again.cookie, first.cookie)
    assert.deepEqual(await session(t, first.cookie), { address: null })
    assert.equal(sessions(t).length, 1)

    const other = await t.signInPrivy('someoneelse')
    assert.notEqual(other.body.account.id, account)
    assert.equal(other.body.wallet, null)
    assert.ok(t.upstreamCalls.every((request) => request.url === JWKS_URL))
    assert.equal(t.upstreamCalls.length, 3)
    assertNothingLeaks(t)
  })

  it('costs 6 store calls and 5 rows, then fewer', async () => {
    const t = setup()
    const first = await t.signInPrivy(PERSON, { wallet: WALLET })
    const rows = () => t.redis.batches.reduce((sum, batch) => sum + batch.rowsWritten, 0)
    assert.equal(t.redis.batches.length, 6)
    assert.equal(rows(), 5)
    assert.equal(t.redis.batches[1]!.unpaid, true)

    t.redis.batches.length = 0
    await t.signInPrivy(PERSON, { wallet: WALLET, cookie: first.cookie })
    assert.equal(t.redis.batches.length, 6)
    assert.ok(rows() >= 3 && rows() <= 5, String(rows()))
  })

  it('is limited to 20 a minute per IP', async () => {
    const t = setup()
    mock.method(Date, 'now', () => Date.UTC(2026, 11, 29, 12, 0, 1))
    for (let count = 0; count < 20; count++) {
      assert.equal((await exchange(t, t.privy().tokens(PERSON), { ip: '203.0.113.9' })).status, 200)
    }
    const fetches = t.upstreamCalls.length
    const refused = await exchange(t, t.privy().tokens(PERSON), { ip: '203.0.113.9' })
    assert.equal(refused.status, 429)
    assert.equal(t.upstreamCalls.length, fetches)
  })

  it('refuses another origin, another content type and another body shape', async () => {
    const t = setup()
    const tokens = t.privy().tokens(PERSON)
    for (const origin of [null, 'null', 'https://evil.example']) {
      const response = await t.call('POST', '/auth/privy', { body: tokens, origin })
      assert.equal(response.status, 403)
      assert.equal(response.headers.get('set-cookie'), null)
    }
    const text = await t.call('POST', '/auth/privy', { body: tokens, headers: { 'content-type': 'text/plain' } })
    assert.equal(text.status, 415)
    for (const body of [
      {},
      { accessToken: tokens.accessToken },
      { ...tokens, purpose: 'other' },
      { ...tokens, wallet: WALLET },
      { ...tokens, address: WALLET },
      { ...tokens, accessToken: 'x'.repeat(16_385) },
    ]) {
      assert.equal((await exchange(t, body)).status, 400)
    }
    assert.equal(t.upstreamCalls.length, 0)
    assert.equal(identities(t).length, 0)
  })

  it('describes a wallet session with an account too', async () => {
    const t = setup()
    const user = await t.signIn()
    const body = await session(t, user.cookie)
    assert.deepEqual(body.account, { id: user.address.toLowerCase(), method: 'wallet' })
    assert.equal(body.address, user.address)
    assert.equal(body.expiresAt - body.freshUntil, 43_200_000 - 600_000)
    assert.equal('wallet' in body, false)
  })

  it('never adopts a planted cookie and ends the previous session', async () => {
    const t = setup()
    const planted = `__Host-pimpp_session=u${'a'.repeat(32)}.${'b'.repeat(43)}`
    const first = await t.signInPrivy(PERSON, { cookie: planted })
    assert.notEqual(first.cookie, planted)
    assert.deepEqual(await session(t, planted), { address: null })
    const second = await t.signInPrivy(PERSON, { cookie: first.cookie })
    assert.notEqual(second.cookie, first.cookie)
    assert.deepEqual(await session(t, first.cookie), { address: null })
    assert.equal(sessions(t).length, 1)
  })

  it('signs out everywhere by account', async () => {
    const t = setup()
    const first = await t.signInPrivy('seven')
    const second = await t.signInPrivy('seven')
    const other = await t.signInPrivy('eight')
    await t.call('POST', '/auth/logout', { cookie: first.cookie, body: { everywhere: true } })
    assert.deepEqual(await session(t, second.cookie), { address: null })
    assert.equal((await session(t, other.cookie)).account.method, 'privy')
  })

  it('does not read an account record through a wallet cookie, or another account', async () => {
    const t = setup()
    const { cookie } = await t.signInPrivy(PERSON)
    const [name, value] = cookie.split('=')
    const token = value!.split('.')[1]
    for (const prefix of ['a'.repeat(40), `u${'a'.repeat(32)}`]) {
      assert.deepEqual(await session(t, `${name}=${prefix}.${token}`), { address: null })
    }
  })

  const stored = (t: Context, value: string, record: object) =>
    t.redis.store.set(`pimpp:console:session:${createHash('sha256').update(value).digest('hex')}`, {
      value: JSON.stringify(record),
    })

  it('still reads a wallet session record as it is stored today', async () => {
    const t = setup()
    const account = privateKeyToAccount(generatePrivateKey())
    const value = `${account.address.slice(2).toLowerCase()}.${'c'.repeat(43)}`
    const expiresAt = Date.now() + 1000_000
    stored(t, value, { address: account.address, createdAt: expiresAt - 43_200_000, expiresAt, epoch: 0 })
    const body = await session(t, `__Host-pimpp_session=${value}`)
    assert.equal(body.address, account.address)
    assert.equal(body.expiresAt, expiresAt)
    assert.ok(body.freshUntil < Date.now())
  })

  it('treats a session of a removed sign-in method as signed out', async () => {
    const t = setup()
    const account = `acct_${'d'.repeat(32)}`
    const value = `u${'d'.repeat(32)}.${'c'.repeat(43)}`
    const expiresAt = Date.now() + 1000_000
    stored(t, value, { account, method: 'google', createdAt: Date.now(), expiresAt, epoch: 0 })
    assert.deepEqual(await session(t, `__Host-pimpp_session=${value}`), { address: null })
  })
})

describe('a sign-in that is not valid', () => {
  const now = () => Math.floor(Date.now() / 1000)
  const bad: Array<[string, Tamper]> = [
    ['another key', { signature: 'other-key' }],
    ['alg none', { signature: 'none' }],
    ['HS256 with the public key', { signature: 'hs256' }],
    ['an unknown kid', { kid: 'other' }],
    ['the aud of another app', { claims: (c) => ({ ...c, aud: 'otherapp000000000000' }) }],
    ['an array aud', { claims: (c) => ({ ...c, aud: [APP_ID] }) }],
    ['an expired token', { claims: (c) => ({ ...c, exp: now() - 1 }) }],
    ['no exp', { claims: ({ exp, ...c }) => c }],
    ['a token from the future', { claims: (c) => ({ ...c, iat: now() + 120 }) }],
    ['a token older than 5 minutes', { claims: (c) => ({ ...c, iat: now() - 301 }) }],
    ['no iat', { claims: ({ iat, ...c }) => c }],
    ['a wrong iss', { claims: (c) => ({ ...c, iss: 'https://evil.example' }) }],
    ['a bad sub', { claims: (c) => ({ ...c, sub: 'did:other:abc' }) }],
    ['a long sub', { claims: (c) => ({ ...c, sub: `did:privy:${'a'.repeat(101)}` }) }],
  ]
  for (const [name, tamper] of bad) {
    it(`refuses ${name}, in both tokens or the identity token alone`, async () => {
      const t = setup()
      await assertRefused(t, t.privy().tokens(PERSON, { access: tamper, identity: tamper }))
      await assertRefused(t, t.privy().tokens(PERSON, { identity: tamper }))
    })
  }

  const specific: Array<[string, TokenOptions]> = [
    ['no sid', { access: { claims: ({ sid, ...c }) => c } }],
    ['a sid with a space', { access: { claims: (c) => ({ ...c, sid: 'a b' }) } }],
    ['another sid in the identity token', { identity: { claims: (c) => ({ ...c, sid: 'other' }) } }],
    ['linked accounts in the access token', { access: { claims: (c) => ({ ...c, linked_accounts: '[]' }) } }],
    ['no linked accounts', { identity: { claims: ({ linked_accounts, ...c }) => c } }],
    ['broken linked accounts', { identity: { claims: (c) => ({ ...c, linked_accounts: '[{' }) } }],
    ['linked accounts that are not a list', { identity: { claims: (c) => ({ ...c, linked_accounts: '{}' }) } }],
    ['two different people', { identity: { claims: (c) => ({ ...c, sub: didOf('someoneelse') }) } }],
  ]
  for (const [name, options] of specific) {
    it(`refuses ${name}`, async () => {
      const t = setup()
      await assertRefused(t, t.privy().tokens(PERSON, options))
    })
  }

  it('refuses tampered, swapped and doubled tokens', async () => {
    const t = setup()
    const { accessToken, identityToken } = t.privy().tokens(PERSON)
    const [header, payload, signature] = identityToken.split('.')
    const claims = JSON.parse(Buffer.from(payload!, 'base64url').toString()) as Json
    const altered = Buffer.from(JSON.stringify({ ...claims, sub: didOf('someoneelse') })).toString('base64url')
    for (const body of [
      { accessToken, identityToken: `${header}.${altered}.${signature}` },
      { accessToken: identityToken, identityToken: accessToken },
      { accessToken, identityToken: accessToken },
      { accessToken: identityToken, identityToken },
      { accessToken: 'not-a-token', identityToken },
    ]) {
      await assertRefused(t, body)
    }
    assert.ok(logs.some((line) => line.includes('sign-in invalid method=privy reason=bad_signature')))
  })

  it('accepts a little clock difference and a token signed by the second key', async () => {
    const t = setup()
    const early: Tamper = { claims: (c) => ({ ...c, iat: now() + 30 }) }
    assert.equal((await exchange(t, t.privy().tokens(PERSON, { access: early, identity: early }))).status, 200)
    assert.equal((await exchange(t, t.privy().tokens(PERSON, { rotated: true }))).status, 200)
  })
})

describe('replay', () => {
  it('uses a Privy session once: same tokens, a refreshed token, and two at once', async () => {
    const t = setup()
    const tokens = t.privy().tokens(PERSON, { sid: 'sid-replayed-once' })
    const first = await exchange(t, tokens)
    assert.equal(first.status, 200)
    for (const body of [tokens, t.privy().tokens(PERSON, { sid: 'sid-replayed-once' })]) {
      for (const purpose of ['signin', 'reauth']) {
        const again = await exchange(t, { ...body, purpose }, { cookie: first.cookie })
        assert.equal(again.status, 401)
        assert.equal(again.body.code, 'signin_used')
        assert.equal(again.body.error, 'That sign-in was already used. Start again.')
        assert.equal(again.cookie, undefined)
      }
    }
    assert.equal(sessions(t).length, 1)
    const [marker] = keysLike(t, 'pimpp:console:privy-used:')
    assert.ok(Math.abs(t.redis.expiresAt(marker!)! - Date.now() - 2_678_400_000) < 10_000)

    const raced = t.privy().tokens('racer')
    const results = await Promise.all([1, 2].map(() => exchange(t, raced)))
    assert.deepEqual(results.map((done) => done.status).sort(), [200, 401])
    assert.equal(sessions(t).length, 2)
    assertNothingLeaks(t)
  })
})

describe('the created wallet', () => {
  it('is only a Privy Ethereum wallet listed in the identity token', async () => {
    const t = setup()
    const entries = [
      createdWallet(OTHER, { wallet_client_type: 'metamask' }),
      createdWallet(OTHER, { chain_type: 'solana' }),
      createdWallet(OTHER, { id: '' }),
      createdWallet(OTHER, { id: undefined }),
      createdWallet(OTHER, { type: 'email' }),
      createdWallet('0x1234'),
      createdWallet('0x742D35cc6634c0532925a3b844bc9e7595f8fe00'),
      null,
      'text',
    ]
    const done = await exchange(t, t.privy().tokens(PERSON, { wallets: entries }))
    assert.equal(done.status, 200)
    assert.equal(done.body.wallet, null)
    assert.equal(keysLike(t, 'pimpp:account-wallet:').length, 0)
  })

  it('stays the first one, and is not used when the token stops listing it', async () => {
    const t = setup()
    const first = await t.signInPrivy(PERSON, { wallet: WALLET })
    const account = first.body.account.id as string
    const two = await exchange(
      t,
      t.privy().tokens(PERSON, { wallets: [createdWallet(SECOND), createdWallet(WALLET.toLowerCase())] }),
    )
    assert.equal(two.body.wallet, WALLET)
    assert.equal(t.redis.get(`pimpp:account-wallet:${account}`), WALLET)
    assert.equal(logs.some((line) => line.includes('created wallet missing')), false)

    for (const wallets of [[createdWallet(SECOND)], []]) {
      logs = []
      const gone = await exchange(t, t.privy().tokens(PERSON, { wallets }))
      assert.equal(gone.body.wallet, null)
      assert.ok(logs.some((line) => line.includes('CONSOLE') && line.includes('created wallet missing')))
      assert.equal(t.redis.get(`pimpp:account-wallet:${account}`), WALLET)
    }
  })
})

describe('reauth', () => {
  it('renews the session for the same account', async () => {
    const t = setup()
    const first = await t.signInPrivy(PERSON)
    const later = Date.now() + 700_000
    mock.method(Date, 'now', () => later)
    const again = await t.signInPrivy(PERSON, { purpose: 'reauth', cookie: first.cookie })
    assert.equal(again.status, 200)
    assert.equal(again.body.account.id, first.body.account.id)
    assert.equal(again.body.freshUntil, later + 600_000)
    assert.deepEqual(await session(t, first.cookie), { address: null })
  })

  it('refuses another account, leaving the session and making no row', async () => {
    const t = setup()
    const first = await t.signInPrivy(PERSON)
    await t.signInPrivy('known')
    for (const person of ['stranger', 'known']) {
      const done = await t.signInPrivy(person, { purpose: 'reauth', cookie: first.cookie })
      assert.equal(done.status, 403)
      assert.equal(done.body.code, 'account_mismatch')
      assert.equal(done.header, null)
    }
    assert.equal(identities(t).length, 2)
    assert.equal((await session(t, first.cookie)).account.id, first.body.account.id)
    assertNothingLeaks(t)
  })

  it('needs a privy session', async () => {
    const t = setup()
    const none = await t.signInPrivy(PERSON, { purpose: 'reauth' })
    assert.equal(none.status, 401)
    assert.equal(none.body.code, 'not_signed_in')
    const wallet = await t.signInPrivy(PERSON, { purpose: 'reauth', cookie: (await t.signIn()).cookie })
    assert.equal(wallet.status, 400)
    assert.equal(wallet.body.code, 'invalid_request')
    assert.equal(t.upstreamCalls.length, 0)
  })
})

describe('sign-up paused', () => {
  it('lets an existing person in and writes nothing for a new one', async () => {
    const t = setup()
    const first = await t.signInPrivy(PERSON)
    t.env.PIMP_PRIVY_SIGNUP = 'off'
    const again = await t.signInPrivy(PERSON)
    assert.equal(again.status, 200)
    assert.equal(again.body.account.id, first.body.account.id)
    const reauth = await t.signInPrivy(PERSON, { purpose: 'reauth', cookie: again.cookie })
    assert.equal(reauth.status, 200)

    const refused = await t.signInPrivy('newcomer', { wallet: WALLET })
    assert.equal(refused.status, 403)
    assert.equal(refused.body.code, 'signup_closed')
    assert.equal(refused.body.error, 'New sign-ups are paused. Existing accounts can still sign in.')
    assert.equal(refused.header, null)
    assert.equal(identities(t).length, 1)
    assert.equal(keysLike(t, 'pimpp:account-wallet:').length, 0)
  })
})

describe('outages', () => {
  const answers: Array<[string, () => Response | Promise<Response>]> = [
    ['a 500', () => new Response('down', { status: 500 })],
    ['a 429', () => new Response('slow', { status: 429 })],
    ['a timeout', () => Promise.reject(new DOMException('timed out', 'TimeoutError'))],
    ['a redirect', () => new Response(null, { status: 302, headers: { location: 'https://evil.example' } })],
    ['an oversize body', () => new Response(`{"a":"${'x'.repeat(70_000)}"}`)],
    ['not JSON', () => new Response('<html>')],
    ['no usable key', () => Response.json({ keys: [{ kty: 'RSA', kid: 'first' }] })],
  ]
  for (const [name, answer] of answers) {
    it(`answers 503 to ${name} for the keys`, async () => {
      const t = setup()
      t.privy().override = answer
      await assertRefused(t, t.privy().tokens(PERSON), 503, 'verification_unavailable')
      assert.equal(t.upstreamCalls.length, 1)
    })
  }

  it('answers 503 when the store fails', async () => {
    for (const [command, key] of [
      ['limit', ''],
      ['set', 'privy-used'],
      ['set', 'identity'],
      ['get', 'account-wallet'],
      ['set', 'console:session'],
    ] as const) {
      const t = setup()
      t.redis.fail = (sent) => sent[0] === command && String(sent[1]).includes(key)
      const done = await exchange(t, t.privy().tokens(PERSON))
      assert.equal(done.status, 503, `${command} ${key}`)
      assert.equal(done.cookie, undefined)
      assertNothingLeaks(t, [JSON.stringify(done.body)])
    }
  })
})

/** The Base RPC: `eth_getCode` for payout checks, `eth_call` for balances. */
function rpc(balance: () => Response | string = () => `0x${(1_500_000n).toString(16).padStart(64, '0')}`) {
  const calls: Array<{ method: string; params: any[] }> = []
  const upstream = async (request: Request) => {
    const { id, method, params } = (await request.json()) as { id: number; method: string; params: any[] }
    calls.push({ method, params })
    const result = method === 'eth_call' ? balance() : params[0] === CONTRACT ? '0x6001' : '0x'
    return result instanceof Response ? result : Response.json({ jsonrpc: '2.0', id, result })
  }
  return { calls, upstream }
}

describe('payout to the created wallet', () => {
  async function seller(overrides: Partial<Bindings> = {}, wallet: string | undefined = WALLET) {
    const chain = rpc()
    const t = setup(overrides, chain.upstream)
    const user = await t.signInPrivy(PERSON, { wallet })
    const call = api(t, user.cookie)
    const create = async (body: object = {}) => {
      const done = await call('POST', '/endpoints', { ...CREATE, ...body })
      assert.equal(done.status, 201, JSON.stringify(done.body))
      return done.body
    }
    return { ...t, user, api: call, create, chain }
  }
  const recipients = (body: Json) => body.methods.map((entry: Json) => entry.recipient)

  it('is the default, and needs no confirmation or RPC call', async () => {
    const t = await seller()
    assert.deepEqual(recipients(await t.create()), [WALLET])
    assert.deepEqual(recipients(await t.create({ payout: WALLET.toLowerCase() })), [WALLET])
    assert.equal(t.chain.calls.length, 0)
  })

  it('needs a fresh sign-in to change from and to it', async () => {
    const t = await seller()
    const { id } = await t.create()
    const theirs = await t.create({ payout: OTHER })
    const before = t.redis.get(`pimpp:endpoint:${id}`)
    const calls = t.chain.calls.length
    const later = Date.now() + 600_001
    mock.method(Date, 'now', () => later)
    for (const [target, rev, payout] of [
      [id, 1, CONTRACT],
      [theirs.id, 1, WALLET],
    ] as const) {
      const done = await t.api('PATCH', `/endpoints/${target}`, { rev, payout })
      assert.equal(done.status, 403)
      assert.equal(done.body.code, 'reauth_required')
    }
    assert.equal(t.redis.get(`pimpp:endpoint:${id}`), before)
    assert.equal(t.chain.calls.length, calls)

    const fresh = await t.signInPrivy(PERSON, { wallet: WALLET, purpose: 'reauth', cookie: t.user.cookie })
    const call = api(t, fresh.cookie)
    const back = await call('PATCH', `/endpoints/${theirs.id}`, { rev: 1, payout: WALLET })
    assert.equal(back.status, 200, JSON.stringify(back.body))
    assert.deepEqual(recipients(back.body), [WALLET])
    assert.equal(t.chain.calls.length, calls)
  })

  it('of another person gets the normal check', async () => {
    const t = await seller()
    const other = await t.signInPrivy('someoneelse', { wallet: CONTRACT })
    assert.equal(other.body.wallet, CONTRACT)
    const done = await t.api('POST', '/endpoints', { ...CREATE, payout: CONTRACT })
    assert.equal(done.status, 422)
    assert.equal(done.body.code, 'confirm_payout')
  })

  it('cannot offer tempo, on create, a methods edit or a payout edit', async () => {
    const t = await seller({ TEMPO_ENABLED: 'true' })
    const refused = (done: { status: number; body: Json }) => {
      assert.equal(done.status, 400, JSON.stringify(done.body))
      assert.equal(done.body.code, 'invalid_request')
      assert.equal(done.body.field, 'methods')
      assert.equal(done.body.error, TEMPO_MESSAGE)
    }
    const methods = ['usdcbase', 'tempo']
    refused(await t.api('POST', '/endpoints', { ...CREATE, methods }))
    refused(await t.api('POST', '/endpoints', { ...CREATE, methods, payout: WALLET }))
    assert.equal(t.kv.store.size, 0)

    const plain = await t.create()
    refused(await t.api('PATCH', `/endpoints/${plain.id}`, { rev: 1, methods }))

    const elsewhere = await t.create({ methods, payout: OTHER })
    refused(await t.api('PATCH', `/endpoints/${elsewhere.id}`, { rev: 1, payout: WALLET }))
    const both = await t.api('PATCH', `/endpoints/${elsewhere.id}`, { rev: 1, payout: WALLET, methods: ['usdcbase'] })
    assert.equal(both.status, 200, JSON.stringify(both.body))
  })
})

describe('wallet routes', () => {
  async function holder(balance?: () => Response | string, overrides: Partial<Bindings> = {}) {
    const chain = rpc(balance)
    const t = setup(overrides, chain.upstream)
    const user = await t.signInPrivy(PERSON, { wallet: WALLET })
    return { ...t, user, api: api(t, user.cookie), chain }
  }

  it('shows the balance of the created wallet', async () => {
    const t = await holder()
    assert.deepEqual(await t.api('GET', '/wallet'), { status: 200, body: { address: WALLET, usdc: '1.5' } })
    const [call] = t.chain.calls
    assert.equal(call!.method, 'eth_call')
    assert.equal(call!.params[0].to, USDC_BASE_ADDRESS)
    assert.ok(call!.params[0].data.endsWith(WALLET.slice(2).toLowerCase()))
  })

  for (const [name, balance] of [
    ['a failing RPC', () => new Response('down', { status: 502 })],
    ['an empty reply', () => '0x'],
  ] as const) {
    it(`answers null with ${name}`, async () => {
      const t = await holder(balance, { BASE_RPC_URL: 'https://base.example.com/v2/RPCKEY' })
      assert.deepEqual(await t.api('GET', '/wallet'), { status: 200, body: { address: WALLET, usdc: null } })
      assert.ok(!logs.some((line) => line.includes('RPCKEY')))
    })
  }

  it('is 404 without a created wallet', async () => {
    const t = await holder()
    const none = await t.signInPrivy('nowallet')
    const wallet = await t.signIn()
    for (const cookie of [undefined, none.cookie, wallet.cookie]) {
      assert.equal((await t.call('GET', '/wallet', { cookie })).status, 404)
      assert.equal((await t.call('POST', '/wallet/check', { cookie, body: { address: OTHER } })).status, 404)
    }
    assert.equal(t.chain.calls.length, 0)
  })

  it('checks where money is to be sent', async () => {
    const t = await holder()
    const check = (address: string, extra: object = {}) => t.api('POST', '/wallet/check', { address, ...extra })
    assert.deepEqual(await check(` ${OTHER.toLowerCase()} `), { status: 200, body: { address: OTHER } })
    for (const [address, message] of [
      [WALLET, /wallet you are sending from/],
      ['0x000000000000000000000000000000000000dEaD', /^Money sent to that address is lost\. Check where you want to send it\.$/],
      [USDC_BASE_ADDRESS, /^Money sent to that address is lost\. Check where you want to send it\.$/],
      ['0x742D35cc6634c0532925a3b844bc9e7595f8fe00', /checksum/],
    ] as const) {
      const done = await check(address, { confirm: true })
      assert.equal(done.status, 400, address)
      assert.equal(done.body.field, 'payout')
      assert.match(done.body.error, message)
    }
    const contract = await check(CONTRACT)
    assert.equal(contract.status, 422)
    assert.equal(contract.body.code, 'confirm_payout')
    assert.equal(contract.body.field, 'payout')
    assert.equal(
      contract.body.error,
      'That address is a contract on Base. Continue only if you know it accepts USDC, such as a Safe. Token and other contracts can lose the money.',
    )
    assert.deepEqual(await check(CONTRACT, { confirm: true }), { status: 200, body: { address: CONTRACT } })
  })

  it('limits the balance to 30 a minute and checks to 10', async () => {
    const t = await holder()
    mock.method(Date, 'now', () => Date.UTC(2026, 11, 29, 12, 0, 1))
    const fresh = await t.signInPrivy(PERSON, { wallet: WALLET })
    const call = api(t, fresh.cookie)
    for (let count = 0; count < 30; count++) assert.equal((await call('GET', '/wallet')).status, 200)
    assert.equal((await call('GET', '/wallet')).status, 429)
    for (let count = 0; count < 10; count++) {
      assert.equal((await call('POST', '/wallet/check', { address: OTHER })).status, 200)
    }
    assert.equal((await call('POST', '/wallet/check', { address: OTHER })).status, 429)
  })

  it('never shows one account the wallet of another', async () => {
    const t = await holder()
    const other = await t.signInPrivy('someoneelse', { wallet: SECOND })
    assert.equal((await api(t, other.cookie)('GET', '/wallet')).body.address, SECOND)
    assert.equal((await t.api('GET', '/wallet')).body.address, WALLET)
  })
})

describe('accounts are separate', () => {
  it('hides every endpoint from every other account, the paid wallet included', async () => {
    const t = setup()
    const wallet = privateKeyToAccount(generatePrivateKey())
    const cookies = {
      privyA: (await t.signInPrivy('111')).cookie,
      privyB: (await t.signInPrivy('222')).cookie,
      privyC: (await t.signInPrivy('333', { wallet: WALLET })).cookie,
      wallet: (await t.signIn(wallet)).cookie,
    }
    // Every endpoint pays the wallet, which gives it no control.
    const ids: Record<string, string> = {}
    for (const [name, cookie] of Object.entries(cookies)) {
      // The RPC is not reachable here, so the unknown address needs confirming.
      const created = await api(t, cookie)('POST', '/endpoints', {
        ...CREATE,
        payout: wallet.address,
        confirmPayout: true,
      })
      assert.equal(created.status, 201, name)
      ids[name] = created.body.id
    }
    for (const [name, cookie] of Object.entries(cookies)) {
      const call = api(t, cookie)
      const list = (await call('GET', '/endpoints')).body.endpoints as Json[]
      assert.deepEqual(list.map((entry) => entry.id), [ids[name]], name)
      for (const [owner, id] of Object.entries(ids)) {
        if (owner === name) continue
        const hex = 'a'.repeat(64)
        for (const [method, path, body] of [
          ['GET', `/endpoints/${id}`],
          ['PATCH', `/endpoints/${id}`, { rev: 1, name: 'stolen' }],
          ['POST', `/endpoints/${id}/pause`],
          ['POST', `/endpoints/${id}/resume`],
          ['DELETE', `/endpoints/${id}`],
          ['POST', `/endpoints/${id}/test`],
          ['GET', `/endpoints/${id}/issues`],
          ['POST', `/endpoints/${id}/refunds/${hex}/resolve`],
          ['POST', `/endpoints/${id}/unclear/${hex}/check`],
        ] as const) {
          assert.equal((await call(method, path, body)).status, 404, `${name} ${method} ${owner}`)
        }
      }
    }
    const claim = await api(t, cookies.wallet)('POST', '/endpoints/claim', { endpoint: ids.privyA })
    assert.equal(claim.status, 403)
    assert.equal(claim.body.error, 'That endpoint is managed by another account.')

    // With the document gone, only the KV copy is left.
    t.redis.store.delete(`pimpp:endpoint:${ids.privyA}`)
    for (const cookie of [cookies.wallet, cookies.privyA, cookies.privyB]) {
      const lost = await api(t, cookie)('POST', '/endpoints/claim', { endpoint: ids.privyA })
      assert.equal(lost.status, 404)
    }
    assert.equal(t.redis.get(`pimpp:endpoint:${ids.privyA}`), null)
    assertNothingLeaks(t)
  })
})

describe('the removed OAuth routes', () => {
  it('are unknown with the UI origin and refused without it', async () => {
    const t = setup()
    for (const [method, path] of [
      ['POST', '/auth/oauth/start'],
      ['GET', '/auth/callback/google'],
    ] as const) {
      assert.equal((await t.call(method, path)).status, 404, path)
      const bare = await app.request(
        `${API}/console/api${path}?code=a&state=b`,
        { method, headers: { 'content-type': 'application/json' } },
        t.env,
      )
      assert.equal(bare.status, 403, path)
      assert.equal(((await bare.json()) as Json).code, 'bad_origin')
    }
    assert.equal(t.redis.commands.length, 0)
  })
})
