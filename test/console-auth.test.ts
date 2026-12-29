import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

import app from '../src/index.js'
import { getConsoleConfig } from '../src/console/config.js'
import { API, UI, consoleContext } from './helpers/console.js'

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

const newAccount = () => privateKeyToAccount(generatePrivateKey())

type Context = ReturnType<typeof consoleContext>

async function challenge(t: Context, address: string) {
  const response = await t.call('POST', '/auth/challenge', { body: { address } })
  assert.equal(response.status, 200)
  return (await response.json()) as { nonce: string; message: string; expiresAt: number }
}

const code = async (response: Response) => ((await response.json()) as { code: string }).code

describe('console configuration', () => {
  for (const [name, overrides, logged] of [
    ['both unset', { PIMP_CONSOLE_ORIGIN: undefined, PIMP_PUBLIC_ORIGIN: undefined }, false],
    ['the UI origin missing', { PIMP_CONSOLE_ORIGIN: undefined }, true],
    ['the API origin missing', { PIMP_PUBLIC_ORIGIN: undefined }, true],
    ['a wildcard', { PIMP_CONSOLE_ORIGIN: '*' }, true],
    ['null', { PIMP_CONSOLE_ORIGIN: 'null' }, true],
    ['a trailing slash', { PIMP_CONSOLE_ORIGIN: `${UI}/` }, true],
    ['plain http', { PIMP_PUBLIC_ORIGIN: 'http://api.pimpp.dev' }, true],
    ['mixed local names', { PIMP_CONSOLE_ORIGIN: 'http://localhost:5173', PIMP_PUBLIC_ORIGIN: 'http://127.0.0.1:8787' }, true],
  ] as const) {
    it(`is off with ${name}, and /p is unaffected`, async () => {
      const t = consoleContext(overrides)
      const response = await t.call('GET', '/config')
      const unknown = await app.request(`${API}/nothing-here`, {}, t.env)
      assert.equal(response.status, 404)
      assert.equal(await response.text(), await unknown.text())
      assert.equal(response.headers.get('access-control-allow-origin'), null)
      assert.equal((await app.request(`${API}/p/nothing000/x`, {}, t.env)).status, 404)
      assert.equal(logs.some((line) => line.includes('CONFIG')), logged)
    })
  }

  it('accepts local origins with ports', () => {
    const config = getConsoleConfig({
      PIMP_CONSOLE_ORIGIN: 'http://localhost:5173',
      PIMP_PUBLIC_ORIGIN: 'http://localhost:8787',
    })
    assert.equal(config?.consoleHost, 'localhost:5173')
    assert.equal(config?.publicHost, 'localhost:8787')
  })

  it('reports only enabled methods and the templates', async () => {
    const t = consoleContext()
    const response = await t.call('GET', '/config')
    assert.deepEqual(await response.json(), {
      apiVersion: 1,
      publicOrigin: API,
      minPrice: '0.001',
      maxPrice: '100',
      quoteSeconds: 300,
      methods: [{ id: 'usdcbase', testnet: false }],
      templates: [
        { id: 'openai', baseUrl: 'https://api.openai.com/v1', routes: ['/chat/completions', '/embeddings', '/responses'] },
        { id: 'github-rest', baseUrl: 'https://api.github.com', routes: ['/user', '/search/issues', '/search/repositories'] },
      ],
    })
    const all = consoleContext({ X402_ENABLED: 'true', X402_NETWORK: 'testnet', TEMPO_ENABLED: 'true' })
    assert.deepEqual(((await (await all.call('GET', '/config')).json()) as { methods: unknown }).methods, [
      { id: 'usdcbase', testnet: false },
      { id: 'x402', testnet: true },
      { id: 'tempo', testnet: false },
    ])
  })
})

function assertHeaders(response: Response, allowed: boolean) {
  const label = `status ${response.status}`
  assert.equal(response.headers.get('vary'), 'Origin', label)
  assert.equal(response.headers.get('access-control-allow-origin'), allowed ? UI : null, label)
  assert.equal(response.headers.get('access-control-allow-credentials'), allowed ? 'true' : null, label)
  assert.equal(response.headers.get('access-control-expose-headers'), allowed ? 'Retry-After' : null, label)
  assert.equal(response.headers.get('cache-control'), 'no-store', label)
  assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'none'", label)
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff', label)
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer', label)
  assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin', label)
  assert.equal(response.headers.get('strict-transport-security'), 'max-age=31536000', label)
}

describe('CORS', () => {
  it('sets the headers on every status for the UI origin', async () => {
    const t = consoleContext()
    const seen: number[] = []
    const check = (response: Response) => {
      seen.push(response.status)
      assertHeaders(response, true)
    }
    check(await t.call('GET', '/config'))
    check(await t.call('POST', '/auth/challenge', { body: { address: 'nope' } }))
    check(await t.call('POST', '/auth/logout'))
    check(await t.call('GET', '/nothing'))
    check(await t.call('GET', ''))
    check(await t.call('POST', '/auth/challenge', { headers: { 'content-type': 'text/plain' } }))
    check(await t.call('POST', '/auth/challenge', { body: 'x'.repeat(65 * 1024) }))
    for (let attempt = 0; attempt < 19; attempt++) await t.call('POST', '/auth/challenge', { body: {} })
    check(await t.call('POST', '/auth/challenge', { body: {} }))
    t.redis.fail = () => true
    check(await t.call('POST', '/auth/challenge', { body: {} }))
    t.redis.fail = undefined
    check(await t.call('GET', '/config', { headers: {} }))
    const broken = consoleContext({ PIMP_MIN_PRICE_USDC: 'abc' })
    const internal = await broken.call('GET', '/config')
    check(internal)
    assert.deepEqual(await internal.json(), { error: 'Something went wrong on our side.', code: 'internal' })
    assert.deepEqual(seen, [200, 400, 401, 404, 404, 415, 413, 429, 503, 200, 500])
  })

  it('refuses every other origin, GET included', async () => {
    const t = consoleContext()
    for (const origin of [null, 'null', `${UI}.evil.example`, 'http://pimpp.dev', 'https://www.pimpp.dev', API]) {
      for (const method of ['GET', 'OPTIONS', 'POST']) {
        const response = await t.call(method, '/session', { origin })
        assert.equal(response.status, 403, `${method} ${origin}`)
        assertHeaders(response, false)
        assert.equal(response.headers.get('access-control-allow-methods'), null)
      }
    }
    assert.equal(t.redis.commands.length, 0)
  })

  it('answers the preflight without touching Redis', async () => {
    const t = consoleContext()
    const response = await t.call('OPTIONS', '/endpoints')
    assert.equal(response.status, 204)
    assertHeaders(response, true)
    assert.equal(response.headers.get('access-control-allow-methods'), 'GET, POST, PATCH, DELETE')
    assert.equal(response.headers.get('access-control-allow-headers'), 'content-type')
    assert.equal(response.headers.get('access-control-max-age'), '600')
    assert.equal(t.redis.commands.length, 0)
  })

  it('adds no CORS headers anywhere else', async () => {
    const t = consoleContext()
    for (const path of ['/', '/templates', '/.well-known/payment', '/p/nothing000/x', '/console', '/console/x']) {
      const response = await app.request(`${API}${path}`, { headers: { origin: UI } }, t.env)
      assert.equal(response.headers.get('access-control-allow-origin'), null, path)
    }
  })
})

describe('sign-in', () => {
  it('names the UI domain and URI, never the API or the Host header', async () => {
    const t = consoleContext()
    const account = newAccount()
    const response = await t.call('POST', '/auth/challenge', {
      body: { address: account.address.toLowerCase() },
      headers: { host: 'evil.example' },
    })
    const { message, nonce, expiresAt } = (await response.json()) as {
      message: string
      nonce: string
      expiresAt: number
    }
    assert.ok(message.startsWith('pimpp.dev wants you to sign in with your Ethereum account:\n' + account.address))
    assert.match(message, /^URI: https:\/\/pimpp\.dev$/m)
    assert.match(message, /^Chain ID: 8453$/m)
    assert.doesNotMatch(message, /api\.pimpp|evil/)
    assert.match(message, /This costs nothing and moves no money\./)
    assert.match(nonce, /^[a-f0-9]{96}$/)
    assert.ok(Math.abs(expiresAt - Date.now() - 300_000) < 5_000)
  })

  it('rejects a bad or zero address', async () => {
    const t = consoleContext()
    for (const address of ['nope', `0x${'0'.repeat(40)}`]) {
      assert.equal((await t.call('POST', '/auth/challenge', { body: { address } })).status, 400)
    }
  })

  it('signs in with one RPC-free check and sets a strict host cookie', async () => {
    const t = consoleContext()
    const account = newAccount()
    const { nonce, message } = await challenge(t, account.address)
    const signature = await account.signMessage({ message })
    const response = await t.call('POST', '/auth/verify', { body: { nonce, signature } })

    assert.equal(response.status, 200)
    const body = (await response.json()) as { address: string; expiresAt: number }
    assert.equal(body.address, account.address)
    assert.ok(Math.abs(body.expiresAt - Date.now() - 43_200_000) < 5_000)
    const header = response.headers.get('set-cookie')!
    assert.match(header, /^__Host-pimpp_session=[a-f0-9]{40}\.[A-Za-z0-9_-]{43};/)
    for (const attribute of ['Max-Age=43200', 'Path=/', 'HttpOnly', 'Secure', 'SameSite=Strict']) {
      assert.ok(header.includes(attribute), attribute)
    }
    assert.doesNotMatch(header, /Domain=/)
    assert.equal(t.upstreamCalls.length, 0)

    const value = header.split(';')[0]!.split('=')[1]!
    const hash = createHash('sha256').update(value).digest('hex')
    assert.ok(t.redis.get(`pimpp:console:session:${hash}`))
    assert.ok(![...t.redis.store].some(([key, entry]) => `${key}${entry.value}`.includes(value.split('.')[1]!)))
    assert.ok(!logs.some((line) => line.includes(signature) || line.includes(value.split('.')[1]!)))
  })

  it('gives each nonce exactly one attempt', async () => {
    // No RPC: a wrong signer is simply invalid.
    const t = consoleContext({ BASE_RPC_URL: '' })
    const account = newAccount()
    const first = await challenge(t, account.address)
    const good = await account.signMessage({ message: first.message })
    const wrong = await newAccount().signMessage({ message: first.message })

    const failed = await t.call('POST', '/auth/verify', { body: { nonce: first.nonce, signature: wrong } })
    assert.equal(failed.status, 401)
    assert.equal(await code(failed), 'signature_invalid')
    const retry = await t.call('POST', '/auth/verify', { body: { nonce: first.nonce, signature: good } })
    assert.equal(await code(retry), 'nonce_invalid')

    const second = await challenge(t, account.address)
    const signature = await account.signMessage({ message: second.message })
    assert.equal((await t.call('POST', '/auth/verify', { body: { nonce: second.nonce, signature } })).status, 200)
    const reused = await t.call('POST', '/auth/verify', { body: { nonce: second.nonce, signature } })
    assert.equal(await code(reused), 'nonce_invalid')
  })

  it('rejects an expired nonce, a malformed signature and another domain', async () => {
    const t = consoleContext({ BASE_RPC_URL: '' })
    const account = newAccount()
    const expired = await challenge(t, account.address)
    t.redis.store.get(`pimpp:console:nonce:${expired.nonce}`)!.expiresAt = Date.now() - 1
    const late = await t.call('POST', '/auth/verify', {
      body: { nonce: expired.nonce, signature: await account.signMessage({ message: expired.message }) },
    })
    assert.equal(await code(late), 'nonce_invalid')

    for (const sign of [
      async () => '0x1234',
      async (message: string) => account.signMessage({ message: message.replaceAll('pimpp.dev', 'evil.example') }),
    ]) {
      const { nonce, message } = await challenge(t, account.address)
      const response = await t.call('POST', '/auth/verify', { body: { nonce, signature: await sign(message) } })
      assert.equal(response.status, 401)
      assert.equal(await code(response), 'signature_invalid')
    }
  })
})

describe('contract wallet sign-in', () => {
  const contract = '0x1111111111111111111111111111111111111111'
  const rpc = (options: { code: string; call?: 'valid' | 'invalid' | 'down' }) => async (request: Request) => {
    const { id, method } = (await request.json()) as { id: number; method: string }
    const reply = (body: object) => Response.json({ jsonrpc: '2.0', id, ...body })
    if (method === 'eth_getCode') return reply({ result: options.code })
    if (options.call === 'down') return new Response('down', { status: 502 })
    if (options.call === 'valid') return reply({ result: '0x01' })
    return reply({ error: { code: 3, message: 'execution reverted', data: '0x' } })
  }

  async function attempt(upstream: (request: Request) => Promise<Response> | Response) {
    const t = consoleContext({}, upstream)
    const { nonce } = await challenge(t, contract)
    return t.call('POST', '/auth/verify', { body: { nonce, signature: `0x${'ab'.repeat(100)}` } })
  }

  it('accepts a deployed contract that validates the signature', async () => {
    const response = await attempt(rpc({ code: '0x6001', call: 'valid' }))
    assert.equal(response.status, 200)
  })

  it('refuses a deployed contract that rejects it', async () => {
    assert.equal(await code(await attempt(rpc({ code: '0x6001', call: 'invalid' }))), 'signature_invalid')
  })

  it('refuses an address with no code on Base', async () => {
    assert.equal(await code(await attempt(rpc({ code: '0x' }))), 'signature_invalid')
  })

  for (const [name, upstream] of [
    ['code lookup', () => new Response('down', { status: 502 })],
    ['signature call', rpc({ code: '0x6001', call: 'down' })],
  ] as const) {
    it(`answers 503 when the ${name} fails`, async () => {
      const response = await attempt(upstream)
      assert.equal(response.status, 503)
      assert.equal(await code(response), 'verification_unavailable')
    })
  }
})

describe('logging', () => {
  it('keeps the RPC key and the signature out of the log when the RPC fails', async () => {
    const t = consoleContext(
      { BASE_RPC_URL: 'https://base.example.com/v2/RPCKEY' },
      () => new Response('down', { status: 502 }),
    )
    const { nonce } = await challenge(t, '0x1111111111111111111111111111111111111111')
    const signature = `0x${'ab'.repeat(100)}`
    assert.equal((await t.call('POST', '/auth/verify', { body: { nonce, signature } })).status, 503)
    assert.ok(logs.some((line) => line.includes('signature check failed')))
    assert.ok(!logs.some((line) => line.includes('RPCKEY') || line.includes('abababab')))
  })
})

describe('sessions', () => {
  const session = async (t: Context, cookie?: string) =>
    (await (await t.call('GET', '/session', { cookie })).json()) as { address: string | null }

  it('expires, logs out, and logs out everywhere', async () => {
    const t = consoleContext()
    const account = newAccount()
    const first = await t.signIn(account)
    const second = await t.signIn(account)
    assert.equal((await session(t, first.cookie)).address, account.address)
    assert.equal((await session(t)).address, null)

    const out = await t.call('POST', '/auth/logout', { cookie: first.cookie })
    assert.deepEqual(await out.json(), { address: null })
    assert.match(out.headers.get('set-cookie')!, /^__Host-pimpp_session=;.*Max-Age=0/)
    assert.equal((await session(t, first.cookie)).address, null)
    assert.equal((await session(t, second.cookie)).address, account.address)

    const third = await t.signIn(account)
    await t.call('POST', '/auth/logout', { cookie: third.cookie, body: { everywhere: true } })
    assert.equal((await session(t, second.cookie)).address, null)
    assert.equal((await session(t, (await t.signIn(account)).cookie)).address, account.address)

    const late = await t.signIn(account)
    mock.method(Date, 'now', () => new Date().getTime() + 43_201_000)
    assert.equal((await session(t, late.cookie)).address, null)
  })

  it('replaces the session a cookie already names', async () => {
    const t = consoleContext()
    const account = newAccount()
    const first = await t.signIn(account)
    const { nonce, message } = await challenge(t, account.address)
    const signature = await account.signMessage({ message })
    await t.call('POST', '/auth/verify', { body: { nonce, signature }, cookie: first.cookie })
    assert.equal((await session(t, first.cookie)).address, null)
  })

  it('refuses a tampered address prefix', async () => {
    const t = consoleContext()
    const { cookie } = await t.signIn()
    const [name, value] = cookie.split('=')
    const other = newAccount().address.slice(2).toLowerCase()
    assert.equal((await session(t, `${name}=${other}.${value!.split('.')[1]}`)).address, null)
  })

  it('answers 503, never signed in, when the store fails', async () => {
    const t = consoleContext()
    const { cookie } = await t.signIn()
    t.redis.fail = () => true
    const response = await t.call('GET', '/session', { cookie })
    assert.equal(response.status, 503)
    assert.equal(await code(response), 'unavailable')
  })

  it('limits auth calls per IP and fails closed', async () => {
    const t = consoleContext()
    const address = newAccount().address
    for (let attempt = 0; attempt < 20; attempt++) await challenge(t, address)
    const limited = await t.call('POST', '/auth/challenge', { body: { address } })
    assert.equal(limited.status, 429)
    assert.ok(Number(limited.headers.get('retry-after')) > 0)

    t.redis.fail = (command) => String(command[1]).startsWith('rl:')
    assert.equal((await t.call('POST', '/auth/challenge', { body: { address } })).status, 503)
  })
})
