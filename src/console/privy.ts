/**
 * Verifying a Privy sign-in. The browser sends two Privy tokens and both are checked with Privy's
 * public keys; no app secret exists here. Only the user id, the session id and the addresses of
 * wallets Privy created are taken. Tokens stay in local variables, and errors carry a fixed reason
 * word so nothing Privy sent can reach a log.
 */
import { verifyWithJwks } from 'hono/jwt'
import { getAddress, isAddress } from 'viem'

export type PrivyIdentity = { did: string; sid: string; wallets: `0x${string}`[] }

export class PrivyError extends Error {
  constructor(
    readonly kind: 'invalid' | 'unavailable',
    readonly reason: string,
  ) {
    super(reason)
  }
}

const ISSUER = 'privy.io'
const DID = /^did:privy:[A-Za-z0-9_-]{1,100}$/
/** Printable ASCII without spaces. */
const SESSION_ID = /^[\x21-\x7e]{1,200}$/
const MAX_AGE_SECONDS = 5 * 60
const CLOCK_SKEW_SECONDS = 60
const TIMEOUT_MS = 10_000
const MAX_BODY_BYTES = 64 * 1024

type Claims = Record<string, unknown>
type Keys = NonNullable<Parameters<typeof verifyWithJwks>[1]['keys']>

export async function verifyPrivy(appId: string, accessToken: string, identityToken: string): Promise<PrivyIdentity> {
  const keys = await fetchKeys(appId)
  const access = await verifyToken(accessToken, keys, appId)
  const identity = await verifyToken(identityToken, keys, appId)

  // Each token has something the other lacks, so neither can be used as the other.
  if ('linked_accounts' in access) throw reject('linked_accounts')
  const { sid } = access
  if (typeof sid !== 'string' || !SESSION_ID.test(sid)) throw reject('sid')
  if (identity.sub !== access.sub) throw reject('sub')
  if (identity.sid !== undefined && identity.sid !== sid) throw reject('sid')

  return { did: access.sub as string, sid, wallets: createdWallets(identity.linked_accounts) }
}

async function fetchKeys(appId: string): Promise<Keys> {
  const { keys } = await fetchJson(`https://auth.privy.io/api/v1/apps/${appId}/jwks.json`, {})
  const usable = Array.isArray(keys)
    ? (keys as Array<{ kty?: unknown; crv?: unknown } | null>).filter(
        (key) => key?.kty === 'EC' && key.crv === 'P-256',
      )
    : []
  if (usable.length === 0) throw new PrivyError('unavailable', 'no_keys')
  return usable as Keys
}

/** Signature and the claims both tokens share. */
async function verifyToken(token: string, keys: Keys, appId: string): Promise<Claims> {
  let claims: Claims
  try {
    claims = (await verifyWithJwks(token, {
      keys,
      allowedAlgorithms: ['ES256'],
      // Its `iat` check fails on one second of clock difference; checked below instead.
      verification: { iat: false },
    })) as Claims
  } catch {
    // The library's messages quote the whole token.
    throw reject('signature')
  }

  const { iss, aud, sub, exp, iat } = claims
  const now = Math.floor(Date.now() / 1000)
  if (iss !== ISSUER) throw reject('iss')
  if (aud !== appId) throw reject('aud')
  if (typeof sub !== 'string' || !DID.test(sub)) throw reject('sub')
  if (typeof exp !== 'number' || !(exp > now)) throw reject('exp')
  if (typeof iat !== 'number' || !(iat <= now + CLOCK_SKEW_SECONDS && iat >= now - MAX_AGE_SECONDS)) {
    throw reject('iat')
  }
  return claims
}

/** Addresses of the wallets Privy made for this user. Everything else in the list is ignored. */
function createdWallets(linked: unknown) {
  let entries: unknown
  try {
    entries = typeof linked === 'string' ? JSON.parse(linked) : null
  } catch {
    entries = null
  }
  if (!Array.isArray(entries)) throw reject('linked_accounts')
  return entries.flatMap((entry) => {
    const { type, wallet_client_type, chain_type, id, address } = (entry ?? {}) as Claims
    const created = type === 'wallet' && wallet_client_type === 'privy' && chain_type === 'ethereum'
    if (!created || typeof id !== 'string' || !id) return []
    return typeof address === 'string' && isAddress(address) ? [getAddress(address)] : []
  })
}

function reject(claim: string) {
  return new PrivyError('invalid', `bad_${claim}`)
}

function unavailable(reason: string) {
  return new PrivyError('unavailable', reason)
}

/** One attempt, no redirects, a bounded 200 JSON object or nothing. */
async function fetchJson(url: string, init: RequestInit): Promise<Record<string, unknown>> {
  let response: Response
  try {
    response = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) })
  } catch {
    throw unavailable('no_answer')
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {})
    throw unavailable('bad_status')
  }
  const text = await readText(response)
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw unavailable('bad_body')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw unavailable('bad_body')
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
      throw unavailable('no_answer')
    }
    if (chunk.done) return text + decoder.decode()
    size += chunk.value.byteLength
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {})
      throw unavailable('oversize_body')
    }
    text += decoder.decode(chunk.value, { stream: true })
  }
}
