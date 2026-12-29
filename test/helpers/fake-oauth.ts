/** Google and GitHub as `fetch` sees them, with real signatures, PKCE and single-use codes. */
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign } from 'node:crypto'

export const OAUTH_SETTINGS = {
  PIMP_GOOGLE_CLIENT_ID: 'google-client-id',
  PIMP_GOOGLE_CLIENT_SECRET: 'google-SECRET-VALUE',
  PIMP_GITHUB_CLIENT_ID: 'github-client-id',
  PIMP_GITHUB_CLIENT_SECRET: 'github-SECRET-VALUE',
}

const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token'
const GOOGLE_KEYS = 'https://www.googleapis.com/oauth2/v3/certs'
const GITHUB_TOKEN = 'https://github.com/login/oauth/access_token'
const GITHUB_USER = 'https://api.github.com/user'
const PROVIDER_URLS = [GOOGLE_TOKEN, GOOGLE_KEYS, GITHUB_TOKEN, GITHUB_USER]
const KID = 'test-key'

type Grant = { provider: 'google' | 'github'; subject: string; challenge: string; nonce: string; redirectUri: string }
type Claims = Record<string, unknown>

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')

export class FakeOAuth {
  private readonly keys = generateKeyPairSync('rsa', { modulusLength: 2048 })
  private readonly otherKeys = generateKeyPairSync('rsa', { modulusLength: 2048 })
  private readonly codes = new Map<string, Grant>()
  private readonly tokens = new Map<string, string>()
  /** Everything secret that passed through, for checking logs and responses. */
  readonly secrets: string[] = [OAUTH_SETTINGS.PIMP_GOOGLE_CLIENT_SECRET, OAUTH_SETTINGS.PIMP_GITHUB_CLIENT_SECRET]

  // Switches that break one part each.
  claims?: (claims: Claims) => Claims
  signature: 'ok' | 'other-key' | 'none' | 'hs256' = 'ok'
  kid = KID
  /** Replaces the answer of a provider URL. */
  override?: (url: string) => Response | Promise<Response> | undefined

  handles(request: Request) {
    return PROVIDER_URLS.includes(request.url)
  }

  /** The person approving at the provider: the authorize URL in, the callback query out. */
  authorize(url: string, subject: string) {
    const target = new URL(url)
    const google = target.origin === 'https://accounts.google.com'
    const code = randomBytes(16).toString('hex')
    this.codes.set(code, {
      provider: google ? 'google' : 'github',
      subject,
      challenge: target.searchParams.get('code_challenge')!,
      nonce: target.searchParams.get('nonce') ?? '',
      redirectUri: target.searchParams.get('redirect_uri')!,
    })
    this.secrets.push(code, target.searchParams.get('state')!, subject)
    return new URLSearchParams({ state: target.searchParams.get('state')!, code })
  }

  async handle(request: Request): Promise<Response> {
    const replaced = await this.override?.(request.url)
    if (replaced) return replaced
    if (request.url === GOOGLE_KEYS) {
      const jwk = this.keys.publicKey.export({ format: 'jwk' })
      return Response.json({ keys: [{ ...jwk, kid: KID, alg: 'RS256', use: 'sig' }] })
    }
    if (request.url === GITHUB_USER) {
      const subject = this.tokens.get((request.headers.get('authorization') ?? '').replace('Bearer ', ''))
      if (!subject || !request.headers.get('user-agent')) return new Response('no', { status: 401 })
      return Response.json({ id: Number(subject), login: 'someone', email: 'someone@example.com' })
    }

    const google = request.url === GOOGLE_TOKEN
    const form = new URLSearchParams(await request.text())
    const grant = this.codes.get(form.get('code') ?? '')
    this.codes.delete(form.get('code') ?? '')
    const provider = google ? 'google' : 'github'
    const verified =
      grant?.provider === provider &&
      form.get('client_id') === `${provider}-client-id` &&
      form.get('client_secret') === `${provider}-SECRET-VALUE` &&
      form.get('redirect_uri') === grant.redirectUri &&
      (!google || form.get('grant_type') === 'authorization_code') &&
      createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') === grant.challenge
    this.secrets.push(form.get('code_verifier') ?? '')
    if (!verified) {
      // GitHub reports a bad code with status 200.
      return Response.json({ error: 'invalid_grant' }, { status: google ? 400 : 200 })
    }
    if (!google) {
      const token = `gho_${randomBytes(16).toString('hex')}`
      this.tokens.set(token, grant.subject)
      this.secrets.push(token)
      return Response.json({ access_token: token, token_type: 'bearer' })
    }
    const idToken = this.idToken(grant)
    this.secrets.push(idToken)
    return Response.json({ id_token: idToken, access_token: 'unused' })
  }

  private idToken({ subject, nonce }: Grant) {
    const now = Math.floor(Date.now() / 1000)
    let claims: Claims = {
      iss: 'https://accounts.google.com',
      aud: OAUTH_SETTINGS.PIMP_GOOGLE_CLIENT_ID,
      azp: OAUTH_SETTINGS.PIMP_GOOGLE_CLIENT_ID,
      sub: subject,
      nonce,
      iat: now,
      exp: now + 3600,
    }
    claims = this.claims?.(claims) ?? claims
    const alg = this.signature === 'none' ? 'none' : this.signature === 'hs256' ? 'HS256' : 'RS256'
    const body = `${encode({ alg, kid: this.kid, typ: 'JWT' })}.${encode(claims)}`
    if (alg === 'none') return `${body}.`
    if (alg === 'HS256') {
      return `${body}.${createHmac('sha256', OAUTH_SETTINGS.PIMP_GOOGLE_CLIENT_SECRET).update(body).digest('base64url')}`
    }
    const key = this.signature === 'other-key' ? this.otherKeys.privateKey : this.keys.privateKey
    return `${body}.${sign('sha256', Buffer.from(body), key).toString('base64url')}`
  }
}
