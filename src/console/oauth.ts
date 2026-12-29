/**
 * Google and GitHub sign-in. Starting one stores nothing: the state travels in a signed cookie that
 * only this browser holds, and the store enforces single use when the provider sends it back. The
 * session cookie is `SameSite=Strict`, so the callback never sees the previous session; anything it
 * needs from it is in the state cookie.
 */
import type { Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { z } from 'zod'

import { logWarn } from '../log.js'
import { rateLimitWindow } from '../replay.js'
import { execute, executeOne } from '../store.js'
import { clientIp, createSession, randomToken, readCookie, requireSession } from './auth.js'
import { getProviders } from './config.js'
import {
  ConsoleError,
  type ConsoleContext,
  type ConsoleEnv,
  invalidRequest,
  notFound,
  readBody,
  safeDetail,
  sha256Hex,
} from './http.js'
import { type ProviderId, ProviderError, authorizeUrl, identify } from './providers.js'

const STATE_COOKIE = 'pimpp_oauth'
const STATE_TTL_SECONDS = 10 * 60
const CALLBACKS_PER_MINUTE = 10
const MAX_CODE_LENGTH = 2048
const KEY_INFO = 'pimpp console oauth state v1'
const CALLBACK_PATH = /^\/console\/api\/auth\/callback\/(google|github)$/
const ACCOUNT_PATTERN = /^acct_[a-f0-9]{32}$/

type OAuthState = {
  provider: ProviderId
  state: string
  verifier: string
  nonce: string
  expiresAt: number
  window: boolean
  /** Reauth: the owner id the sign-in must end in. */
  expect?: string
  /** SHA-256 of the session cookie value, deleted on success. */
  previous?: string
}

type Result = 'ok' | 'cancelled' | 'expired' | 'mismatch' | 'failed' | 'unavailable'
/** The result, and a fixed word for the log when it is not `ok`. */
type Outcome = [Result, string]

const startSchema = z.strictObject({
  provider: z.enum(['google', 'github']),
  purpose: z.enum(['signin', 'reauth']).optional(),
  window: z.boolean().optional(),
})

const stateCookie = { httpOnly: true, path: '/', prefix: 'host', sameSite: 'Lax', secure: true } as const

/** Whether `path` is the callback of a provider this server offers. */
export function isCallbackPath(env: ConsoleEnv['Bindings'], path: string) {
  const provider = CALLBACK_PATH.exec(path)?.[1] as ProviderId | undefined
  return provider !== undefined && getProviders(env).includes(provider)
}

export function registerOAuthRoutes(app: Hono<ConsoleEnv>) {
  app.post('/auth/oauth/start', async (c) => {
    const { provider, purpose, window } = await readBody(c, startSchema)
    if (!getProviders(c.env).includes(provider)) {
      throw new ConsoleError(400, 'provider_unavailable', 'That sign-in method is not available here.')
    }
    let expect: string | undefined
    if (purpose === 'reauth') {
      const session = await requireSession(c)
      if (session.method === 'wallet') throw invalidRequest('Sign in with your wallet again instead.')
      expect = session.owner
    }
    const current = readCookie(c)
    const flow: OAuthState = {
      provider,
      state: randomToken(),
      verifier: randomToken(),
      nonce: randomToken(),
      expiresAt: Date.now() + STATE_TTL_SECONDS * 1000,
      window: window === true,
      ...(expect ? { expect } : {}),
      ...(current ? { previous: await sha256Hex(current) } : {}),
    }
    setCookie(c, STATE_COOKIE, await seal(c.env, flow), { ...stateCookie, maxAge: STATE_TTL_SECONDS })
    const url = authorizeUrl(provider, c.env, {
      redirectUri: redirectUri(c, provider),
      state: flow.state,
      nonce: flow.nonce,
      challenge: base64Url(await crypto.subtle.digest('SHA-256', encode(flow.verifier))),
    })
    return c.json({ url })
  })

  // Every outcome is a redirect to the console with a word from a fixed list.
  app.get('/auth/callback/:provider', async (c) => {
    if (c.req.method !== 'GET' || !isCallbackPath(c.env, c.req.path)) throw notFound()
    const provider = c.req.param('provider') as ProviderId
    let flow: OAuthState | null = null
    let outcome: Outcome
    try {
      flow = await unseal(c.env, getCookie(c, STATE_COOKIE, 'host'))
      outcome = await completeSignIn(c, provider, flow)
    } catch (error) {
      outcome =
        error instanceof ProviderError
          ? [error.kind, error.reason]
          : error instanceof ConsoleError
            ? ['unavailable', 'storage']
            : ['failed', 'unexpected']
    }
    deleteCookie(c, STATE_COOKIE, stateCookie)
    const [result, reason] = outcome
    if (result !== 'ok') logWarn('CONSOLE', `sign-in ${result} provider=${provider} reason=${reason}`)
    const route = flow?.window ? 'auth-window' : 'auth'
    return c.redirect(`${c.get('config').consoleOrigin}/console#/${route}/${result}`, 303)
  })
}

async function completeSignIn(c: ConsoleContext, provider: ProviderId, flow: OAuthState | null): Promise<Outcome> {
  // Nothing is stored or fetched until the request is shown to belong to this browser's sign-in.
  const query = new URL(c.req.url).searchParams
  const names = [...query.keys()]
  if (!flow) return ['expired', 'no_state']
  if (names.length !== new Set(names).size) return ['expired', 'repeated_parameter']
  if (flow.provider !== provider) return ['expired', 'other_provider']
  const state = query.get('state')
  if (state === null || (await sha256Hex(state)) !== (await sha256Hex(flow.state))) {
    return ['expired', 'other_state']
  }

  const issuer = query.get('iss')
  if (provider === 'google' && issuer !== null && issuer !== 'https://accounts.google.com') {
    return ['failed', 'other_issuer']
  }
  const error = query.get('error')
  if (error === 'access_denied') return ['cancelled', 'access_denied']
  const code = query.get('code')
  if (error !== null) return ['failed', 'provider_error']
  if (!code || code.length > MAX_CODE_LENGTH) return ['failed', 'no_code']

  let claimed: unknown[]
  try {
    const { command } = rateLimitWindow(`console-oauth:${clientIp(c)}`, CALLBACKS_PER_MINUTE, Date.now())
    const used = `pimpp:console:oauth-used:${await sha256Hex(flow.state)}`
    claimed = await execute(c.env, [command, ['set', used, '1', { nx: true, ex: STATE_TTL_SECONDS }]], {
      unpaid: true,
    })
  } catch (error) {
    logWarn('CONSOLE', `storage failed error=${safeDetail(error)}`)
    return ['unavailable', 'storage']
  }
  if (claimed[0] !== true) return ['unavailable', 'rate_limited']
  if (claimed[1] !== true) return ['expired', 'state_used']

  const { subject } = await identify(provider, c.env, {
    code,
    verifier: flow.verifier,
    nonce: flow.nonce,
    redirectUri: redirectUri(c, provider),
  })

  const key = `pimpp:identity:${provider}:${subject}`
  let account: unknown
  try {
    account = flow.expect
      ? await executeOne(c.env, ['get', key])
      : (
          await execute(c.env, [
            ['set', key, newAccountId(), { nx: true }],
            ['get', key],
          ])
        )[1]
  } catch (error) {
    logWarn('CONSOLE', `storage failed error=${safeDetail(error)}`)
    return ['unavailable', 'storage']
  }
  // Reauth must not create an account or touch a session.
  if (flow.expect && account !== flow.expect) return ['mismatch', 'other_account']
  if (typeof account !== 'string' || !ACCOUNT_PATTERN.test(account)) return ['failed', 'bad_account']

  await createSession(c, account, provider, flow.previous)
  return ['ok', '']
}

/** From configuration, never the request, and the same bytes in both steps. */
function redirectUri(c: ConsoleContext, provider: ProviderId) {
  return `${c.get('config').publicOrigin}/console/api/auth/callback/${provider}`
}

function newAccountId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return `acct_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`
}

/** Derived, so it can never collide with mppx's use of the same secret. */
async function stateKey(env: ConsoleEnv['Bindings']) {
  if (!env.PIMP_SECRET) throw new Error('PIMP_SECRET is not set')
  const secret = await crypto.subtle.importKey('raw', encode(env.PIMP_SECRET), 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: encode(KEY_INFO) },
    secret,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign', 'verify'],
  )
}

async function seal(env: ConsoleEnv['Bindings'], flow: OAuthState) {
  const payload = base64Url(encode(JSON.stringify(flow)))
  const signature = await crypto.subtle.sign('HMAC', await stateKey(env), encode(payload))
  return `${payload}.${base64Url(signature)}`
}

/** Null unless the signature is ours and the flow has not expired. Parsed only after both. */
async function unseal(env: ConsoleEnv['Bindings'], value: string | undefined): Promise<OAuthState | null> {
  const [payload, signature, extra] = value?.split('.') ?? []
  if (!payload || !signature || extra !== undefined) return null
  let bytes: Uint8Array<ArrayBuffer>
  try {
    bytes = fromBase64Url(signature)
  } catch {
    return null
  }
  if (!(await crypto.subtle.verify('HMAC', await stateKey(env), bytes, encode(payload)))) return null
  const flow = JSON.parse(new TextDecoder().decode(fromBase64Url(payload))) as OAuthState
  return flow.expiresAt > Date.now() ? flow : null
}

function encode(value: string) {
  return new TextEncoder().encode(value)
}

function base64Url(bytes: ArrayBuffer | Uint8Array) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

function fromBase64Url(value: string) {
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0))
}
