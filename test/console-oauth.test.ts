import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

import app from '../src/index.js'
import type { Bindings } from '../src/types.js'
import { API, UI, consoleContext } from './helpers/console.js'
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

type Json = Record<string, any>
type Context = ReturnType<typeof consoleContext>
type Provider = 'google' | 'github'

const setup = (overrides: Partial<Bindings> = {}) => consoleContext({ ...OAUTH_SETTINGS, ...overrides })
const SUBJECT = '10987654321'

async function session(t: Context, cookie?: string) {
  return (await (await t.call('GET', '/session', { cookie })).json()) as Json
}

const sessions = (t: Context) => [...t.redis.store.keys()].filter((key) => key.startsWith('pimpp:console:session:'))
const identities = (t: Context) => [...t.redis.store.keys()].filter((key) => key.startsWith('pimpp:identity:'))
const effects = (t: Context) => ({ commands: t.redis.commands.length, fetches: t.upstreamCalls.length })

/** No secret, code, token, subject or account id in logs, KV or the redirect. */
function assertNothingLeaks(t: Context, extra: string[] = []) {
  const accounts = identities(t).map((key) => t.redis.get(key)!)
  const visible = [...logs, ...t.kv.store.values(), ...extra].join('\n')
  for (const secret of [...t.oauth().secrets, ...accounts]) {
    if (secret) assert.ok(!visible.includes(secret), `leaked ${secret.slice(0, 12)}`)
  }
}

async function assertRefused(t: Context, done: Awaited<ReturnType<Context['callback']>>, result: string) {
  assert.equal(done.status, 303)
  assert.match(done.location!, new RegExp(`^${UI}/console#/auth(-window)?/${result}$`))
  assert.equal(done.cookie, undefined)
  assert.equal(sessions(t).length, 0)
  assertNothingLeaks(t, [done.location!])
}

describe('provider settings', () => {
  const config = async (overrides: Partial<Bindings>) =>
    (await (await consoleContext(overrides).call('GET', '/config')).json()) as Json
  const { PIMP_GOOGLE_CLIENT_ID, PIMP_GOOGLE_CLIENT_SECRET, PIMP_GITHUB_CLIENT_ID, PIMP_GITHUB_CLIENT_SECRET } =
    OAUTH_SETTINGS

  it('offers only providers with both settings, Google first', async () => {
    const google = { PIMP_GOOGLE_CLIENT_ID, PIMP_GOOGLE_CLIENT_SECRET }
    const github = { PIMP_GITHUB_CLIENT_ID, PIMP_GITHUB_CLIENT_SECRET }
    const none = await config({})
    assert.equal('providers' in none, false)
    assert.deepEqual((await config(google)).providers, ['google'])
    assert.deepEqual((await config(github)).providers, ['github'])
    assert.deepEqual((await config({ ...github, ...google })).providers, ['google', 'github'])
    const { providers, ...rest } = await config({ ...google, ...github })
    assert.deepEqual(rest, none)
  })

  it('leaves a half-set provider off and logs the missing name only', async () => {
    const half = { PIMP_GOOGLE_CLIENT_ID, PIMP_GITHUB_CLIENT_SECRET }
    assert.equal('providers' in (await config(half)), false)
    assert.ok(logs.some((line) => line.includes('PIMP_GOOGLE_CLIENT_SECRET is not set')))
    assert.ok(logs.some((line) => line.includes('PIMP_GITHUB_CLIENT_ID is not set')))
    assert.ok(!logs.some((line) => line.includes(PIMP_GOOGLE_CLIENT_ID) || line.includes(PIMP_GITHUB_CLIENT_SECRET)))
  })

  it('answers as before with none set', async () => {
    const t = consoleContext()
    for (const provider of ['google', 'github']) {
      const response = await app.request(`${API}/console/api/auth/callback/${provider}?code=a&state=b`, {}, t.env)
      assert.equal(response.status, 403)
      assert.equal(((await response.json()) as Json).code, 'bad_origin')
    }
    assert.deepEqual(await session(t), { address: null })
    const start = await t.call('POST', '/auth/oauth/start', { body: { provider: 'google' } })
    assert.equal(start.status, 400)
    assert.equal(((await start.json()) as Json).code, 'provider_unavailable')
    assert.equal(t.redis.commands.length, 0)
  })
})

describe('starting a sign-in', () => {
  it('stores nothing and builds the provider URL from settings', async () => {
    const t = setup()
    const response = await t.call('POST', '/auth/oauth/start', {
      body: { provider: 'google' },
      headers: { host: 'evil.example' },
    })
    const url = new URL(((await response.json()) as { url: string }).url)
    assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth')
    const { state, nonce, code_challenge, ...fixed } = Object.fromEntries(url.searchParams)
    assert.deepEqual(fixed, {
      client_id: 'google-client-id',
      redirect_uri: `${API}/console/api/auth/callback/google`,
      response_type: 'code',
      scope: 'openid',
      code_challenge_method: 'S256',
      prompt: 'select_account',
    })
    for (const value of [state, nonce, code_challenge]) assert.match(value!, /^[A-Za-z0-9_-]{43}$/)
    const cookie = response.headers.get('set-cookie')!
    assert.match(cookie, /^__Host-pimpp_oauth=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43};/)
    for (const attribute of ['Max-Age=600', 'Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax']) {
      assert.ok(cookie.includes(attribute), attribute)
    }

    const github = new URL((await t.startSignIn('github')).url)
    assert.equal(github.origin + github.pathname, 'https://github.com/login/oauth/authorize')
    assert.equal(github.searchParams.has('scope'), false)
    assert.equal(github.searchParams.get('redirect_uri'), `${API}/console/api/auth/callback/github`)
    assert.deepEqual(effects(t), { commands: 0, fetches: 0 })
  })

  it('refuses another origin and another content type', async () => {
    const t = setup()
    for (const origin of [null, 'null', 'https://evil.example']) {
      const response = await t.call('POST', '/auth/oauth/start', { body: { provider: 'google' }, origin })
      assert.equal(response.status, 403)
      assert.equal(response.headers.get('set-cookie'), null)
    }
    const text = await t.call('POST', '/auth/oauth/start', {
      body: { provider: 'google' },
      headers: { 'content-type': 'text/plain' },
    })
    assert.equal(text.status, 415)
    for (const body of [{ provider: 'other' }, { provider: 'google', redirect: 'x' }, {}]) {
      assert.equal((await t.call('POST', '/auth/oauth/start', { body })).status, 400)
    }
    assert.equal(t.redis.commands.length, 0)
  })

  it('allows reauth only with a Google or GitHub session', async () => {
    const t = setup()
    const start = (cookie?: string) =>
      t.call('POST', '/auth/oauth/start', { body: { provider: 'google', purpose: 'reauth' }, cookie })
    assert.equal((await start()).status, 401)
    const wallet = await start((await t.signIn()).cookie)
    assert.equal(wallet.status, 400)
    assert.equal(((await wallet.json()) as Json).code, 'invalid_request')
  })
})

describe('signing in', () => {
  for (const provider of ['google', 'github'] as const) {
    it(`with ${provider} creates one account and a strict session`, async () => {
      const t = setup()
      const first = await t.signInWith(provider, SUBJECT)
      assert.equal(first.status, 303)
      assert.equal(first.location, `${UI}/console#/auth/ok`)
      const header = first.cookies.find((value) => value.startsWith('__Host-pimpp_session='))!
      assert.match(header, /^__Host-pimpp_session=u[a-f0-9]{32}\.[A-Za-z0-9_-]{43};/)
      for (const attribute of ['Max-Age=43200', 'Path=/', 'HttpOnly', 'Secure', 'SameSite=Strict']) {
        assert.ok(header.includes(attribute), attribute)
      }
      assert.ok(first.cookies.some((value) => /^__Host-pimpp_oauth=;.*Max-Age=0/.test(value)))
      assert.equal(first.response.headers.get('access-control-allow-origin'), null)
      assert.equal(first.response.headers.get('cache-control'), 'no-store')
      assert.equal(first.response.headers.get('strict-transport-security'), 'max-age=31536000')

      const account = t.redis.get(`pimpp:identity:${provider}:${SUBJECT}`)!
      assert.match(account, /^acct_[a-f0-9]{32}$/)
      const body = await session(t, first.cookie)
      assert.deepEqual(body, {
        address: null,
        expiresAt: body.expiresAt,
        account: { id: account, method: provider },
        freshUntil: body.freshUntil,
      })
      assert.equal(body.expiresAt - body.freshUntil, 43_200_000 - 600_000)

      const again = await t.signInWith(provider, SUBJECT, { window: true })
      assert.equal(again.location, `${UI}/console#/auth-window/ok`)
      assert.equal((await session(t, again.cookie)).account.id, account)
      assert.equal(identities(t).length, 1)
      assertNothingLeaks(t)
    })
  }

  it('describes a wallet session with an account too', async () => {
    const t = setup()
    const user = await t.signIn()
    const body = await session(t, user.cookie)
    assert.deepEqual(body.account, { id: user.address.toLowerCase(), method: 'wallet' })
    assert.equal(body.address, user.address)
    assert.equal(body.expiresAt - body.freshUntil, 43_200_000 - 600_000)
  })

  it('costs 4 store calls and at most 5 rows', async () => {
    const t = setup()
    const flow = await t.startSignIn('google')
    assert.equal(t.redis.batches.length, 0)
    const done = await t.callback('google', t.oauth().authorize(flow.url, SUBJECT), flow.state)
    assert.equal(done.result, 'ok')
    assert.equal(t.redis.batches.length, 4)
    assert.equal(t.redis.batches.reduce((sum, batch) => sum + batch.rowsWritten, 0), 4)
    assert.equal(t.redis.batches[0]!.unpaid, true)

    t.redis.batches.length = 0
    const again = await t.signInWith('google', SUBJECT, { cookie: done.cookie })
    assert.equal(again.result, 'ok')
    assert.equal(t.redis.batches.length, 4)
    const rows = t.redis.batches.reduce((sum, batch) => sum + batch.rowsWritten, 0)
    assert.ok(rows >= 3 && rows <= 5, String(rows))
  })

  it('never adopts a planted cookie and ends the previous session', async () => {
    const t = setup()
    const planted = `__Host-pimpp_session=u${'a'.repeat(32)}.${'b'.repeat(43)}`
    const first = await t.signInWith('google', SUBJECT, { cookie: planted })
    assert.notEqual(first.cookie, planted)
    assert.deepEqual(await session(t, planted), { address: null })
    const second = await t.signInWith('google', SUBJECT, { cookie: first.cookie })
    assert.notEqual(second.cookie, first.cookie)
    assert.deepEqual(await session(t, first.cookie), { address: null })
    assert.equal(sessions(t).length, 1)
  })

  it('signs out everywhere by account', async () => {
    const t = setup()
    const first = await t.signInWith('github', '7')
    const second = await t.signInWith('github', '7')
    const other = await t.signInWith('google', '7')
    await t.call('POST', '/auth/logout', { cookie: first.cookie, body: { everywhere: true } })
    assert.deepEqual(await session(t, second.cookie), { address: null })
    assert.equal((await session(t, other.cookie)).account.method, 'google')
  })

  it('does not read an account record through a wallet cookie, or another account', async () => {
    const t = setup()
    const { cookie } = await t.signInWith('google', SUBJECT)
    const [name, value] = cookie.split('=')
    const token = value!.split('.')[1]
    for (const prefix of ['a'.repeat(40), `u${'a'.repeat(32)}`]) {
      assert.deepEqual(await session(t, `${name}=${prefix}.${token}`), { address: null })
    }
  })

  it('still reads a wallet session record as it is stored today', async () => {
    const t = setup()
    const account = privateKeyToAccount(generatePrivateKey())
    const value = `${account.address.slice(2).toLowerCase()}.${'c'.repeat(43)}`
    const expiresAt = Date.now() + 1000_000
    t.redis.store.set(`pimpp:console:session:${createHash('sha256').update(value).digest('hex')}`, {
      value: JSON.stringify({ address: account.address, createdAt: expiresAt - 43_200_000, expiresAt, epoch: 0 }),
    })
    const body = await session(t, `__Host-pimpp_session=${value}`)
    assert.equal(body.address, account.address)
    assert.equal(body.expiresAt, expiresAt)
    assert.ok(body.freshUntil < Date.now())
  })

  it('ignores extra query parameters and a hostile Host header', async () => {
    const t = setup()
    const flow = await t.startSignIn('google')
    const query = t.oauth().authorize(flow.url, SUBJECT)
    for (const [name, value] of [
      ['redirect', 'https://evil.example'],
      ['return_to', 'https://evil.example'],
      ['next', '//evil.example'],
      ['iss', 'https://accounts.google.com'],
    ]) {
      query.set(name!, value!)
    }
    const response = await app.request(
      `${API}/console/api/auth/callback/google?${query}`,
      { headers: { cookie: flow.state, host: 'evil.example' } },
      t.env,
    )
    assert.equal(response.headers.get('location'), `${UI}/console#/auth/ok`)
  })

  it('refuses HEAD and POST on the callback', async () => {
    const t = setup()
    const flow = await t.startSignIn('google')
    const query = t.oauth().authorize(flow.url, SUBJECT)
    const url = `${API}/console/api/auth/callback/google?${query}`
    for (const [method, origin, status] of [
      ['HEAD', undefined, 403],
      ['HEAD', UI, 404],
      ['POST', undefined, 403],
      ['POST', UI, 404],
    ] as const) {
      const headers: Record<string, string> = { cookie: flow.state, 'content-type': 'application/json' }
      if (origin) headers.origin = origin
      assert.equal((await app.request(url, { method, headers }, t.env)).status, status, `${method} ${origin}`)
    }
    assert.deepEqual(effects(t), { commands: 0, fetches: 0 })
  })
})

describe('a callback that is not this browser finishing its own sign-in', () => {
  /** Asserts `expired` with no store call and no outbound request. */
  async function assertExpired(t: Context, send: () => ReturnType<Context['callback']>) {
    const before = effects(t)
    const done = await send()
    assert.equal(done.result, 'expired')
    assert.equal(done.cookie, undefined)
    assert.ok(done.cookies.some((value) => value.startsWith('__Host-pimpp_oauth=;')))
    assert.deepEqual(effects(t), before)
  }

  it('is expired without a cookie, or with another browser’s', async () => {
    const t = setup()
    const mine = await t.startSignIn('google')
    const theirs = await t.startSignIn('google')
    const query = t.oauth().authorize(theirs.url, SUBJECT)
    await assertExpired(t, () => t.callback('google', query))
    await assertExpired(t, () => t.callback('google', query, mine.state))
  })

  it('is expired when the cookie was changed', async () => {
    const t = setup()
    const flow = await t.startSignIn('google')
    const query = t.oauth().authorize(flow.url, SUBJECT)
    const [name, value] = flow.state.split('=')
    const [payload, signature] = value!.split('.')
    const flip = (text: string) => (text.startsWith('A') ? 'B' : 'A') + text.slice(1)
    const altered = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(payload!, 'base64url').toString()), expect: undefined, window: true }),
    ).toString('base64url')
    for (const cookie of [
      `${name}=${flip(payload!)}.${signature}`,
      `${name}=${altered}.${signature}`,
      `${name}=${payload}.${flip(signature!)}`,
      `${name}=${payload}.!!`,
      `${name}=${payload}`,
      `${name}=${payload}.${signature}.x`,
    ]) {
      await assertExpired(t, () => t.callback('google', query, cookie))
    }
  })

  it('is expired after 10 minutes, on the other provider, or with a repeated parameter', async () => {
    const t = setup()
    const flow = await t.startSignIn('google')
    const query = t.oauth().authorize(flow.url, SUBJECT)
    await assertExpired(t, () => t.callback('github', query, flow.state))
    for (const name of ['state', 'code']) {
      const twice = new URLSearchParams(query)
      twice.append(name, twice.get(name)!)
      await assertExpired(t, () => t.callback('google', twice, flow.state))
    }
    const later = Date.now() + 600_001
    mock.method(Date, 'now', () => later)
    await assertExpired(t, () => t.callback('google', query, flow.state))
  })

  it('works once, and only once when two arrive together', async () => {
    const t = setup()
    const flow = await t.startSignIn('google')
    const query = t.oauth().authorize(flow.url, SUBJECT)
    assert.equal((await t.callback('google', query, flow.state)).result, 'ok')
    assert.equal((await t.callback('google', query, flow.state)).result, 'expired')
    assert.equal(sessions(t).length, 1)

    const raced = await t.startSignIn('github')
    const answer = t.oauth().authorize(raced.url, '42')
    const results = await Promise.all([1, 2].map(() => t.callback('github', answer, raced.state)))
    assert.deepEqual(results.map((done) => done.result).sort(), ['expired', 'ok'])
    assert.equal(sessions(t).length, 2)
    assertNothingLeaks(t)
  })

  it('is limited to 10 a minute per IP, and answers unavailable when the store fails', async () => {
    const t = setup()
    const attempt = async () => {
      const flow = await t.startSignIn('github')
      const query = t.oauth().authorize(flow.url, '42')
      return app.request(
        `${API}/console/api/auth/callback/github?${query}`,
        { headers: { cookie: flow.state, 'cf-connecting-ip': '203.0.113.9' } },
        t.env,
      )
    }
    mock.method(Date, 'now', () => Date.UTC(2026, 11, 29, 12, 0, 1))
    for (let count = 0; count < 10; count++) {
      assert.equal((await attempt()).headers.get('location'), `${UI}/console#/auth/ok`)
    }
    const fetches = t.upstreamCalls.length
    assert.equal((await attempt()).headers.get('location'), `${UI}/console#/auth/unavailable`)
    assert.equal(t.upstreamCalls.length, fetches)

    for (const command of ['limit', 'get', 'set']) {
      t.redis.fail = undefined
      const flow = await t.startSignIn('google')
      const query = t.oauth().authorize(flow.url, '43')
      t.redis.fail = (sent) => sent[0] === command
      const done = await t.callback('google', query, flow.state)
      assert.equal(done.result, 'unavailable', command)
      assert.equal(done.cookie, undefined)
    }
    assertNothingLeaks(t)
  })
})

describe('a provider answer that is not valid', () => {
  async function attempt(provider: Provider, arrange: (t: Context) => void, subject = SUBJECT) {
    const t = setup()
    const flow = await t.startSignIn(provider)
    const query = t.oauth().authorize(flow.url, subject)
    arrange(t)
    return { t, done: await t.callback(provider, query, flow.state) }
  }

  const now = () => Math.floor(Date.now() / 1000)
  const claims: Array<[string, (claims: Json) => Json]> = [
    ['a wrong aud', (c) => ({ ...c, aud: 'other' })],
    ['an array aud', (c) => ({ ...c, aud: ['google-client-id'] })],
    ['a wrong azp', (c) => ({ ...c, azp: 'other' })],
    ['a wrong iss', (c) => ({ ...c, iss: 'https://evil.example' })],
    ['a wrong nonce', (c) => ({ ...c, nonce: 'other' })],
    ['no nonce', ({ nonce, ...c }) => c],
    ['an expired token', (c) => ({ ...c, exp: now() - 1 })],
    ['no exp', ({ exp, ...c }) => c],
    ['a token from the future', (c) => ({ ...c, iat: now() + 120 })],
    ['an old token', (c) => ({ ...c, iat: now() - 700 })],
    ['no iat', ({ iat, ...c }) => c],
    ['no sub', ({ sub, ...c }) => c],
    ['a sub with a space', (c) => ({ ...c, sub: 'a b' })],
    ['a long sub', (c) => ({ ...c, sub: 'a'.repeat(256) })],
  ]
  for (const [name, change] of claims) {
    it(`refuses ${name}`, async () => {
      const { t, done } = await attempt('google', (t) => (t.oauth().claims = change))
      await assertRefused(t, done, 'failed')
      assert.equal(identities(t).length, 0)
    })
  }

  it('accepts the short issuer and a little clock difference', async () => {
    const { done } = await attempt('google', (t) => {
      t.oauth().claims = ({ azp, ...c }) => ({ ...c, iss: 'accounts.google.com', iat: now() + 30 })
    })
    assert.equal(done.result, 'ok')
  })

  for (const [name, arrange] of [
    ['a bad signature', (t: Context) => (t.oauth().signature = 'other-key')],
    ['alg none', (t: Context) => (t.oauth().signature = 'none')],
    ['HS256 with the client secret', (t: Context) => (t.oauth().signature = 'hs256')],
    ['an unknown kid', (t: Context) => (t.oauth().kid = 'other')],
  ] as const) {
    it(`refuses ${name}`, async () => {
      const { t, done } = await attempt('google', arrange)
      await assertRefused(t, done, 'failed')
    })
  }

  for (const provider of ['google', 'github'] as const) {
    it(`refuses a wrong PKCE verifier at ${provider}`, async () => {
      const t = setup()
      const flow = await t.startSignIn(provider)
      const url = new URL(flow.url)
      url.searchParams.set('code_challenge', 'x'.repeat(43))
      const done = await t.callback(provider, t.oauth().authorize(url.toString(), SUBJECT), flow.state)
      await assertRefused(t, done, 'failed')
    })

    for (const [name, answer, result] of [
      ['a redirect', () => new Response(null, { status: 302, headers: { location: 'https://evil.example' } }), 'failed'],
      ['a 500', () => new Response('down', { status: 500 }), 'unavailable'],
      ['a 429', () => new Response('slow', { status: 429 }), 'unavailable'],
      ['a timeout', () => Promise.reject(new DOMException('timed out', 'TimeoutError')), 'unavailable'],
      ['an oversize body', () => new Response(`{"a":"${'x'.repeat(70_000)}"}`), 'failed'],
      ['not JSON', () => new Response('<html>'), 'failed'],
    ] as const) {
      it(`answers ${result} to ${name} from ${provider}`, async () => {
        const { t, done } = await attempt(provider, (t) => (t.oauth().override = answer))
        await assertRefused(t, done, result)
        assert.equal(t.upstreamCalls.length, 1)
      })
    }
  }

  for (const id of ['"5"', '0', '-3', '1.5', 'null']) {
    it(`refuses a GitHub id of ${id}`, async () => {
      const { t, done } = await attempt('github', (t) => {
        t.oauth().override = (url) => (url.endsWith('/user') ? new Response(`{"id":${id}}`) : undefined)
      })
      await assertRefused(t, done, 'failed')
    })
  }

  it('refuses a GitHub error in a 200 answer', async () => {
    const { t, done } = await attempt('github', (t) => {
      t.oauth().override = () => Response.json({ error: 'bad_verification_code', access_token: 'x' })
    })
    await assertRefused(t, done, 'failed')
    assert.equal(t.upstreamCalls.length, 1)
  })

  for (const [name, patch, result] of [
    ['a decline', { error: 'access_denied' }, 'cancelled'],
    ['another error', { error: 'server_error' }, 'failed'],
    ['a long code', { code: 'x'.repeat(2049) }, 'failed'],
    ['no code', { code: '' }, 'failed'],
    ['another issuer in the query', { iss: 'https://evil.example' }, 'failed'],
  ] as const) {
    it(`answers ${result} to ${name} without asking anyone`, async () => {
      const t = setup()
      const flow = await t.startSignIn('google', { window: true })
      const query = t.oauth().authorize(flow.url, SUBJECT)
      for (const [key, value] of Object.entries(patch)) query.set(key, value)
      const done = await t.callback('google', query, flow.state)
      assert.equal(done.location, `${UI}/console#/auth-window/${result}`)
      assert.equal(done.cookie, undefined)
      assert.deepEqual(effects(t), { commands: 0, fetches: 0 })
    })
  }
})

describe('reauth', () => {
  it('renews the session for the same account', async () => {
    const t = setup()
    const first = await t.signInWith('google', SUBJECT)
    const account = (await session(t, first.cookie)).account.id
    t.redis.batches.length = 0
    const again = await t.signInWith('google', SUBJECT, { purpose: 'reauth', cookie: first.cookie })
    assert.equal(again.result, 'ok')
    // One call to start it, four to finish.
    assert.equal(t.redis.batches.length, 5)
    assert.equal((await session(t, again.cookie)).account.id, account)
    assert.deepEqual(await session(t, first.cookie), { address: null })
  })

  for (const [name, provider, subject] of [
    ['another account', 'google', '222'],
    ['the same number at the other provider', 'github', SUBJECT],
  ] as const) {
    it(`answers mismatch for ${name}, leaving the session and making no account`, async () => {
      const t = setup()
      const first = await t.signInWith('google', SUBJECT)
      const done = await t.signInWith(provider, subject, { purpose: 'reauth', cookie: first.cookie })
      assert.equal(done.result, 'mismatch')
      assert.equal(done.cookie, undefined)
      assert.equal(identities(t).length, 1)
      assert.equal(sessions(t).length, 1)
      assert.equal((await session(t, first.cookie)).account.method, 'google')
      assertNothingLeaks(t)
    })
  }
})

describe('accounts are separate', () => {
  const CREATE = {
    name: 'My API',
    baseUrl: 'https://api.example.com/v1',
    pricing: { mode: 'all', price: '1' },
    methods: ['usdcbase'],
  }

  it('hides every endpoint from every other account, the paid wallet included', async () => {
    const t = setup()
    const wallet = privateKeyToAccount(generatePrivateKey())
    const cookies = {
      googleA: (await t.signInWith('google', '111')).cookie,
      googleB: (await t.signInWith('google', '222')).cookie,
      github: (await t.signInWith('github', '111')).cookie,
      wallet: (await t.signIn(wallet)).cookie,
    }
    const api = async (cookie: string, method: string, path: string, body?: unknown) => {
      const response = await t.call(method, path, { cookie, body })
      return { status: response.status, body: (await response.json()) as Json }
    }
    // Every endpoint pays the wallet, which gives it no control.
    const ids: Record<string, string> = {}
    for (const [name, cookie] of Object.entries(cookies)) {
      // The RPC is not reachable here, so the unknown address needs confirming.
      const created = await api(cookie, 'POST', '/endpoints', {
        ...CREATE,
        payout: wallet.address,
        confirmPayout: true,
      })
      assert.equal(created.status, 201, name)
      ids[name] = created.body.id
    }
    for (const [name, cookie] of Object.entries(cookies)) {
      const list = (await api(cookie, 'GET', '/endpoints')).body.endpoints as Json[]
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
          assert.equal((await api(cookie, method, path, body)).status, 404, `${name} ${method} ${owner}`)
        }
      }
    }
    const claim = await api(cookies.wallet, 'POST', '/endpoints/claim', { endpoint: ids.googleA })
    assert.equal(claim.status, 403)
    assert.equal(claim.body.error, 'That endpoint is managed by another account.')

    // With the document gone, only the KV copy is left.
    t.redis.store.delete(`pimpp:endpoint:${ids.googleA}`)
    for (const cookie of [cookies.wallet, cookies.googleA, cookies.googleB]) {
      const lost = await api(cookie, 'POST', '/endpoints/claim', { endpoint: ids.googleA })
      assert.equal(lost.status, 404)
    }
    assert.equal(t.redis.get(`pimpp:endpoint:${ids.googleA}`), null)
    assertNothingLeaks(t)
  })
})
