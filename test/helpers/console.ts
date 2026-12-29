import app from '../../src/index.js'
import type { Bindings } from '../../src/types.js'
import { FakeKv } from './fake-kv.js'
import { FakePrivy, createdWallet } from './fake-privy.js'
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
  let provider: FakePrivy | undefined
  const privy = () => (provider ??= new FakePrivy())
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
  /** A whole Privy sign-in as `person`. `wallet` is the address of the wallet Privy made for them. */
  async function signInPrivy(
    person: string,
    options: { cookie?: string; purpose?: 'signin' | 'reauth'; wallet?: string } = {},
  ) {
    const { cookie, purpose, wallet } = options
    const tokens = privy().tokens(person, wallet ? { wallets: [createdWallet(wallet)] } : {})
    const response = await call('POST', '/auth/privy', {
      body: { ...tokens, ...(purpose ? { purpose } : {}) },
      cookie,
      // A fresh address each time, so that only tests about the limit meet it.
      headers: { 'cf-connecting-ip': `198.51.100.${++visitor}` },
    })
    const header = response.headers.get('set-cookie')
    return {
      response,
      status: response.status,
      body: (await response.json()) as Record<string, any>,
      cookie: header?.split(';')[0]!,
      header,
    }
  }

  return { redis, kv, env, upstreamCalls, call, signIn, privy, signInPrivy }
}
