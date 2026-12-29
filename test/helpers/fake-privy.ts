/** Privy as `fetch` sees it: the public keys, and tokens signed with them. */
import { type KeyObject, createHmac, generateKeyPairSync, randomBytes, sign } from 'node:crypto'

export const APP_ID = 'testprivyappid0000000001'
export const PRIVY_SETTINGS = { PIMP_PRIVY_APP_ID: APP_ID }
export const JWKS_URL = `https://auth.privy.io/api/v1/apps/${APP_ID}/jwks.json`

type Claims = Record<string, unknown>

/** What breaks one token. */
export type Tamper = {
  claims?: (claims: Claims) => Claims
  signature?: 'ok' | 'other-key' | 'none' | 'hs256'
  kid?: string
}

export type TokenOptions = {
  sid?: string
  /** Entries of `linked_accounts`. */
  wallets?: unknown[]
  /** Sign with the second listed key, as after a rotation. */
  rotated?: boolean
  access?: Tamper
  identity?: Tamper
}

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
const keyPair = () => generateKeyPairSync('ec', { namedCurve: 'P-256' })

export const didOf = (person: string) => `did:privy:${person}`

/** A wallet entry as the identity token lists one that Privy created. */
export function createdWallet(address: string, extra: Claims = {}) {
  return {
    type: 'wallet',
    wallet_client_type: 'privy',
    chain_type: 'ethereum',
    id: `wallet-${address.slice(2, 10)}`,
    address,
    ...extra,
  }
}

export class FakePrivy {
  private readonly first = keyPair()
  private readonly second = keyPair()
  private readonly other = keyPair()
  /** Every token, user id and session id issued, for checking logs and responses. */
  readonly secrets: string[] = []
  /** Replaces the answer of the key URL. */
  override?: () => Response | Promise<Response> | undefined

  handles(request: { url: string }) {
    return request.url === JWKS_URL
  }

  async handle(_request: { url: string }): Promise<Response> {
    return (await this.override?.()) ?? Response.json({ keys: this.keys() })
  }

  keys() {
    const jwk = (key: KeyObject, kid: string) => ({ ...key.export({ format: 'jwk' }), kid, alg: 'ES256', use: 'sig' })
    return [jwk(this.first.publicKey, 'first'), jwk(this.second.publicKey, 'second')]
  }

  /** The two tokens the browser holds after one sign-in. */
  tokens(person: string, options: TokenOptions = {}) {
    const now = Math.floor(Date.now() / 1000)
    const sid = options.sid ?? `sid-${randomBytes(12).toString('hex')}`
    const shared = { iss: 'privy.io', aud: APP_ID, sub: didOf(person), iat: now, exp: now + 3600 }
    const accessToken = this.token({ ...shared, sid }, options.access, options.rotated)
    const linked = [{ type: 'email', address: `${person}@example.com` }, ...(options.wallets ?? [])]
    const identityToken = this.token(
      { ...shared, linked_accounts: JSON.stringify(linked) },
      options.identity,
      options.rotated,
    )
    this.secrets.push(accessToken, identityToken, didOf(person), sid)
    return { accessToken, identityToken }
  }

  private token(base: Claims, tamper: Tamper = {}, rotated = false) {
    const claims = tamper.claims?.(base) ?? base
    const mode = tamper.signature ?? 'ok'
    const alg = mode === 'none' ? 'none' : mode === 'hs256' ? 'HS256' : 'ES256'
    const kid = tamper.kid ?? (rotated ? 'second' : 'first')
    const body = `${encode({ alg, kid, typ: 'JWT' })}.${encode(claims)}`
    if (mode === 'none') return `${body}.`
    if (mode === 'hs256') {
      const secret = JSON.stringify(this.keys()[0])
      return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`
    }
    const pair = mode === 'other-key' ? this.other : rotated ? this.second : this.first
    const signature = sign('sha256', Buffer.from(body), { key: pair.privateKey, dsaEncoding: 'ieee-p1363' })
    return `${body}.${signature.toString('base64url')}`
  }
}
