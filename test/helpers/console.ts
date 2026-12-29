import app from '../../src/index.js'
import type { Bindings } from '../../src/types.js'
import { FakeKv } from './fake-kv.js'
import { FakeOAuth } from './fake-oauth.js'
import { TestStore, createStoreEnv, installFetch } from './test-store.js'
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts'

export const UI = 'https://pimpp.dev'
export const API = 'https://api.pimpp.dev'

export function consoleContext(
  overrides: Partial<Bindings> = {},
  upstream: (request: Request) => Promise<Response> | Response = () =>
    new Response('unexpected fetch', { status: 599 }),
) {
  const redis = new TestStore()
  const kv = new FakeKv()
  const env = createStoreEnv({
    ENDPOINTS: kv.namespace,
    PIMP_CONSOLE_ORIGIN: UI,
    PIMP_PUBLIC_ORIGIN: API,
    ...overrides,
  })
  let provider: FakeOAuth | undefined
  // Created on first use: it generates RSA keys.
  const oauth = () => (provider ??= new FakeOAuth())
  const { upstreamCalls } = installFetch(redis, (request) =>
    provider?.handles(request) ? provider.handle(request) : upstream(request),
  )

  /** A console API call as the UI makes it. `origin: null` omits the header. */
  async function call(
    method: string,
    path: string,
    options: {
      body?: unknown
      cookie?: string
      origin?: string | null
      headers?: Record<string, string>
    } = {},
  ) {
    const headers: Record<string, string> = {}
    if (options.origin !== null) headers.origin = options.origin ?? UI
    if (method !== 'GET' && method !== 'OPTIONS') headers['content-type'] = 'application/json'
    if (options.cookie) headers.cookie = options.cookie
    return app.request(
      `${API}/console/api${path}`,
      {
        method,
        headers: { ...headers, ...options.headers },
        ...(method === 'GET' || method === 'OPTIONS'
          ? {}
          : { body: typeof options.body === 'string' ? options.body : JSON.stringify(options.body ?? {}) }),
      },
      env,
    )
  }

  /** Signs in with a fresh or given wallet and returns its cookie. */
  async function signIn(account = privateKeyToAccount(generatePrivateKey())) {
    const challenge = (await (await call('POST', '/auth/challenge', { body: { address: account.address } })).json()) as {
      nonce: string
      message: string
    }
    const signature = await account.signMessage({ message: challenge.message })
    const response = await call('POST', '/auth/verify', { body: { nonce: challenge.nonce, signature } })
    if (response.status !== 200) throw new Error(`sign-in failed: ${response.status}`)
    return { account, address: account.address, cookie: response.headers.get('set-cookie')!.split(';')[0]! }
  }

  let visitor = 0
  /** Starts a provider sign-in and returns what the browser would then hold. */
  async function startSignIn(
    provider: 'google' | 'github',
    options: { cookie?: string; purpose?: 'signin' | 'reauth'; window?: boolean } = {},
  ) {
    oauth()
    const { cookie, ...rest } = options
    const response = await call('POST', '/auth/oauth/start', { body: { provider, ...rest }, cookie })
    if (response.status !== 200) throw new Error(`start failed: ${response.status}`)
    const { url } = (await response.json()) as { url: string }
    return { url, state: response.headers.get('set-cookie')!.split(';')[0]! }
  }

  /** The provider's redirect back: a navigation with the state cookie and no `Origin`. */
  async function callback(provider: string, query: URLSearchParams | string, state?: string) {
    // A fresh address each time, so that only tests about the limit meet it.
    const headers: Record<string, string> = { 'cf-connecting-ip': `198.51.100.${++visitor}` }
    if (state) headers.cookie = state
    const response = await app.request(`${API}/console/api/auth/callback/${provider}?${query}`, { headers }, env)
    const cookies = response.headers.getSetCookie()
    const session = cookies.find((value) => value.startsWith('__Host-pimpp_session='))
    return {
      response,
      status: response.status,
      location: response.headers.get('location'),
      result: response.headers.get('location')?.split('/').at(-1),
      cookies,
      cookie: session?.split(';')[0],
    }
  }

  /** A whole Google or GitHub sign-in as `subject`. */
  async function signInWith(
    provider: 'google' | 'github',
    subject: string,
    options: Parameters<typeof startSignIn>[1] = {},
  ) {
    const { url, state } = await startSignIn(provider, options)
    const done = await callback(provider, oauth().authorize(url, subject), state)
    return { ...done, cookie: done.cookie! }
  }

  return { redis, kv, env, upstreamCalls, call, signIn, oauth, startSignIn, callback, signInWith }
}
