/**
 * Google and GitHub as identity providers: where to send the browser, and who came back. Only a
 * numeric or opaque user id is taken from either; no email, name or login. Tokens stay in local
 * variables, and errors carry a fixed reason word so nothing a provider sent can reach a log.
 */
import { verifyWithJwks } from 'hono/jwt'

import type { Bindings } from '../types.js'

export type ProviderId = 'google' | 'github'
export type Identity = { provider: ProviderId; subject: string }

export class ProviderError extends Error {
  constructor(
    readonly kind: 'failed' | 'unavailable',
    readonly reason: string,
  ) {
    super(reason)
  }
}

/** If Google refuses this with `invalid_scope`, use `openid email`; other claims stay unread. */
const GOOGLE_SCOPE = 'openid'
const GOOGLE_AUTHORIZE = 'https://accounts.google.com/o/oauth2/v2/auth'
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token'
const GOOGLE_KEYS = 'https://www.googleapis.com/oauth2/v3/certs'
const GOOGLE_ISSUER = 'https://accounts.google.com'
const GITHUB_AUTHORIZE = 'https://github.com/login/oauth/authorize'
const GITHUB_TOKEN = 'https://github.com/login/oauth/access_token'
const GITHUB_USER = 'https://api.github.com/user'
const GITHUB_API_VERSION = '2026-03-10'

const TIMEOUT_MS = 10_000
const MAX_BODY_BYTES = 64 * 1024
/** Printable ASCII without spaces. */
const VISIBLE = /^[\x21-\x7e]+$/

export function authorizeUrl(
  provider: ProviderId,
  env: Bindings,
  p: { redirectUri: string; state: string; nonce: string; challenge: string },
) {
  const google = provider === 'google'
  const url = new URL(google ? GOOGLE_AUTHORIZE : GITHUB_AUTHORIZE)
  const parameters = {
    client_id: (google ? env.PIMP_GOOGLE_CLIENT_ID : env.PIMP_GITHUB_CLIENT_ID)!,
    redirect_uri: p.redirectUri,
    state: p.state,
    code_challenge: p.challenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
    // GitHub is asked for no scope at all.
    ...(google ? { response_type: 'code', scope: GOOGLE_SCOPE, nonce: p.nonce } : {}),
  }
  for (const [name, value] of Object.entries(parameters)) url.searchParams.set(name, value)
  return url.toString()
}

/** Exchanges the code and says who signed in. */
export async function identify(
  provider: ProviderId,
  env: Bindings,
  p: { code: string; verifier: string; nonce: string; redirectUri: string },
): Promise<Identity> {
  const subject = provider === 'google' ? await identifyGoogle(env, p) : await identifyGitHub(env, p)
  return { provider, subject }
}

async function identifyGoogle(
  env: Bindings,
  p: { code: string; verifier: string; nonce: string; redirectUri: string },
) {
  const clientId = env.PIMP_GOOGLE_CLIENT_ID!
  const token = await fetchJson(GOOGLE_TOKEN, {
    method: 'POST',
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: env.PIMP_GOOGLE_CLIENT_SECRET!,
      code: p.code,
      code_verifier: p.verifier,
      redirect_uri: p.redirectUri,
      grant_type: 'authorization_code',
    }),
  })
  const idToken = token.id_token
  if (typeof idToken !== 'string') throw new ProviderError('failed', 'no_id_token')

  const { keys } = await fetchJson(GOOGLE_KEYS, {})
  if (!Array.isArray(keys)) throw new ProviderError('failed', 'no_keys')
  let claims: Record<string, unknown>
  try {
    claims = (await verifyWithJwks(idToken, {
      keys,
      allowedAlgorithms: ['RS256'],
      // Its `iat` check fails on one second of clock difference; checked below instead.
      verification: { iat: false },
    })) as Record<string, unknown>
  } catch {
    // The library's messages quote the whole token.
    throw new ProviderError('failed', 'bad_signature')
  }

  const { iss, aud, azp, exp, iat, nonce, sub } = claims
  const now = Math.floor(Date.now() / 1000)
  const reject = (claim: string) => new ProviderError('failed', `bad_${claim}`)
  if (iss !== GOOGLE_ISSUER && iss !== 'accounts.google.com') throw reject('iss')
  if (aud !== clientId) throw reject('aud')
  if (azp !== undefined && azp !== clientId) throw reject('azp')
  if (typeof exp !== 'number' || !(exp > now)) throw reject('exp')
  if (typeof iat !== 'number' || !(iat <= now + 60 && iat >= now - 600)) throw reject('iat')
  if (nonce !== p.nonce) throw reject('nonce')
  if (typeof sub !== 'string' || sub.length > 255 || !VISIBLE.test(sub)) throw reject('sub')
  return sub
}

async function identifyGitHub(env: Bindings, p: { code: string; verifier: string; redirectUri: string }) {
  const token = await fetchJson(GITHUB_TOKEN, {
    method: 'POST',
    headers: { accept: 'application/json', 'user-agent': 'pimpp' },
    body: new URLSearchParams({
      client_id: env.PIMP_GITHUB_CLIENT_ID!,
      client_secret: env.PIMP_GITHUB_CLIENT_SECRET!,
      code: p.code,
      code_verifier: p.verifier,
      redirect_uri: p.redirectUri,
    }),
  })
  // A bad code is a 200 with an `error` field.
  const accessToken = token.access_token
  if (token.error !== undefined || typeof accessToken !== 'string' || !VISIBLE.test(accessToken)) {
    throw new ProviderError('failed', 'code_refused')
  }
  const { id } = await fetchJson(GITHUB_USER, {
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${accessToken}`,
      'x-github-api-version': GITHUB_API_VERSION,
      'user-agent': 'pimpp',
    },
  })
  // The login can be renamed and reused; the id cannot.
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
    throw new ProviderError('failed', 'bad_id')
  }
  return String(id)
}

/** One attempt, no redirects, a bounded 200 JSON object or nothing. */
async function fetchJson(url: string, init: RequestInit): Promise<Record<string, unknown>> {
  let response: Response
  try {
    response = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) })
  } catch {
    throw new ProviderError('unavailable', 'no_answer')
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {})
    const down = response.status === 429 || response.status >= 500
    throw new ProviderError(down ? 'unavailable' : 'failed', 'bad_status')
  }
  const text = await readText(response)
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw new ProviderError('failed', 'bad_body')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ProviderError('failed', 'bad_body')
  return body as Record<string, unknown>
}

async function readText(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const decoder = new TextDecoder()
  let text = ''
  let size = 0
  for (;;) {
    let chunk: Awaited<ReturnType<typeof reader.read>>
    try {
      chunk = await reader.read()
    } catch {
      throw new ProviderError('unavailable', 'no_answer')
    }
    if (chunk.done) return text + decoder.decode()
    size += chunk.value.byteLength
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {})
      throw new ProviderError('failed', 'oversize_body')
    }
    text += decoder.decode(chunk.value, { stream: true })
  }
}
