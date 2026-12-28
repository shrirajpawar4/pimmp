import { Types } from 'mppx/x402'

import { logError } from '../log.js'
import type { Bindings } from '../types.js'

/**
 * Minimal x402 facilitator client for `/settle`. mppx's HTTP client has no timeout and cannot
 * tell "nothing moved" from "outcome unknown", which is what decides whether a payer may be
 * asked to pay again.
 */
export type X402Network = 'mainnet' | 'testnet'

export type X402Config = {
  chainId: 8453 | 84532
  /** No trailing slash. */
  facilitatorUrl: string
  network: X402Network
  cdp?: { keyId: string; secret: string }
}

export type SettlementOutcome =
  | { kind: 'settled'; response: Types.SettleResponse }
  /** Nothing moved: may re-challenge. */
  | { kind: 'rejected'; reason: string }
  /** The authorization is already spent. */
  | { kind: 'used' }
  | { kind: 'unknown'; reason: string; transaction?: string }
  /** Request refused, nothing moved. */
  | { kind: 'unavailable'; reason: string }

export type X402SettleClient = {
  settle(
    payload: Types.PaymentPayload,
    requirements: Types.PaymentRequirements,
  ): Promise<SettlementOutcome>
}

export const X402_SETTLE_TIMEOUT_MS = 30_000

type X402Env = Pick<
  Bindings,
  | 'CDP_API_KEY_ID'
  | 'CDP_API_KEY_SECRET'
  | 'X402_ENABLED'
  | 'X402_FACILITATOR_URL'
  | 'X402_NETWORK'
>

const CDP_HOST = 'api.cdp.coinbase.com'
const DEFAULT_FACILITATOR_URLS = {
  mainnet: `https://${CDP_HOST}/platform/v2/x402`,
  testnet: 'https://x402.org/facilitator',
} as const
const TRANSACTION_PATTERN = /^0x[0-9a-fA-F]{64}$/
const ED25519_SECRET_BYTES = 64
const JWT_LIFETIME_SECONDS = 120

/** Failure reasons after which the transfer may still have landed. */
const UNKNOWN_REASONS = new Set([
  'settlement_pending',
  'settle_exact_node_failure',
  'settle_exact_evm_transaction_confirmation_timed_out',
  'invalid_exact_evm_verification_failed',
  'unknown_error',
])
/** Failure reasons (besides other `invalid_*`) that guarantee nothing moved. */
const REJECTED_REASONS = new Set([
  'insufficient_funds',
  'settle_exact_failed_onchain',
  'kyt_risk_detected',
  'request_blocked_by_location',
  'preflight_validation_failed',
  'self_send_not_allowed',
  'amount_too_low',
  'missing_parameters',
])
const UNAVAILABLE_STATUSES = new Set([400, 401, 403, 404, 429])

/** Throws on invalid configuration. */
export function getX402Config(env: X402Env): X402Config {
  const network = env.X402_NETWORK?.trim() || 'mainnet'
  if (network !== 'mainnet' && network !== 'testnet') {
    throw new Error('X402_NETWORK must be mainnet or testnet')
  }
  const configured = env.X402_FACILITATOR_URL?.trim() || DEFAULT_FACILITATOR_URLS[network]
  let url: URL
  try {
    url = new URL(configured)
  } catch {
    throw new Error('X402_FACILITATOR_URL must be a valid https URL')
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error(
      'X402_FACILITATOR_URL must be an https URL without credentials, query or fragment',
    )
  }
  const config: X402Config = {
    chainId: network === 'mainnet' ? 8453 : 84532,
    facilitatorUrl: url.toString().replace(/\/+$/, ''),
    network,
  }
  if (url.hostname === CDP_HOST) {
    const keyId = env.CDP_API_KEY_ID?.trim()
    const secret = env.CDP_API_KEY_SECRET?.trim()
    if (!keyId || !secret) {
      throw new Error(`CDP_API_KEY_ID and CDP_API_KEY_SECRET are required for ${CDP_HOST}`)
    }
    decodeEd25519Secret(secret)
    config.cdp = { keyId, secret }
  }
  return config
}

/** Flag on AND configuration valid. Never throws: a config mistake must not break other methods. */
export function isX402Enabled(env: X402Env) {
  if (env.X402_ENABLED?.trim().toLowerCase() !== 'true') return false
  try {
    getX402Config(env)
    return true
  } catch (error) {
    logError('CONFIG', `x402 disabled: ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

function decodeEd25519Secret(secret: string) {
  const message =
    'CDP_API_KEY_SECRET must be the base64 64-byte Ed25519 key; PEM/EC keys are not supported'
  let binary: string
  try {
    binary = atob(secret)
  } catch {
    throw new Error(message)
  }
  if (binary.length !== ED25519_SECRET_BYTES) throw new Error(message)
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

function base64Url(value: Uint8Array | string) {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
}

/** EdDSA JWT for one CDP request (claims as in `cdp-sdk` `auth/utils/jwt.ts`). */
export async function createCdpJwt(parameters: {
  keyId: string
  secret: string
  method: 'POST'
  host: string
  path: string
  now?: number
}): Promise<string> {
  const { host, keyId, method, path, secret } = parameters
  const bytes = decodeEd25519Secret(secret)
  const key = await crypto.subtle.importKey(
    'jwk',
    {
      kty: 'OKP',
      crv: 'Ed25519',
      d: base64Url(bytes.slice(0, 32)),
      x: base64Url(bytes.slice(32)),
    },
    { name: 'Ed25519' },
    false,
    ['sign'],
  )
  const now = Math.floor((parameters.now ?? Date.now()) / 1000)
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
  const header = { alg: 'EdDSA', typ: 'JWT', kid: keyId, nonce }
  const claims = {
    sub: keyId,
    iss: 'cdp',
    aud: ['cdp_service'],
    iat: now,
    nbf: now,
    exp: now + JWT_LIFETIME_SECONDS,
    uris: [`${method} ${host}${path}`],
  }
  const input = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(claims))}`
  const signature = await crypto.subtle.sign(
    { name: 'Ed25519' },
    key,
    new TextEncoder().encode(input),
  )
  return `${input}.${base64Url(new Uint8Array(signature))}`
}

type Attempt = {
  outcome: SettlementOutcome
  /** The one byte-identical retry is allowed only for pending, timeout and network errors. */
  retryable: boolean
}

export function createX402SettleClient(config: X402Config): X402SettleClient {
  const url = new URL(`${config.facilitatorUrl}/settle`)

  async function attempt(body: string): Promise<Attempt> {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    // Credentials go to the Coinbase host only, whatever the configuration says.
    if (config.cdp && url.hostname === CDP_HOST) {
      try {
        const jwt = await createCdpJwt({
          keyId: config.cdp.keyId,
          secret: config.cdp.secret,
          method: 'POST',
          host: url.host,
          path: url.pathname,
        })
        headers.authorization = `Bearer ${jwt}`
      } catch {
        logError('CONFIG', 'x402 could not sign the facilitator request with the CDP key')
        return { outcome: { kind: 'unavailable', reason: 'signing failed' }, retryable: false }
      }
    }

    let status: number
    let text: string
    try {
      const response = await fetch(url.toString(), {
        body,
        headers,
        method: 'POST',
        // A redirect must not carry the payment or credentials elsewhere.
        redirect: 'manual',
        signal: AbortSignal.timeout(X402_SETTLE_TIMEOUT_MS),
      })
      status = response.status
      text = await response.text()
    } catch (error) {
      const reason =
        error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network error'
      return { outcome: { kind: 'unknown', reason }, retryable: true }
    }
    return classify(status, text)
  }

  return {
    async settle(paymentPayload, paymentRequirements) {
      const body = JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements })
      const first = await attempt(body)
      if (first.outcome.kind !== 'unknown' || !first.retryable) return first.outcome

      const second = (await attempt(body)).outcome
      if (second.kind === 'settled') return second
      // The first attempt may have moved the funds, so no other retry result (not even `used`)
      // can prove that it did not.
      const transaction =
        first.outcome.transaction ?? (second.kind === 'unknown' ? second.transaction : undefined)
      return { ...first.outcome, ...(transaction ? { transaction } : {}) }
    },
  }
}

/** First match wins. The body is read whatever the status: CDP reports pending with HTTP 500. */
function classify(status: number, text: string): Attempt {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  const parsed = Types.SettleResponseSchema.safeParse(json)
  const done = (outcome: SettlementOutcome, retryable = false) => ({ outcome, retryable })

  if (parsed.success) {
    const response = parsed.data
    const transaction = TRANSACTION_PATTERN.test(response.transaction)
      ? response.transaction
      : undefined
    if (response.success) {
      if (transaction) return done({ kind: 'settled', response })
    } else {
      const reason = response.errorReason ?? ''
      if (
        reason === 'invalid_exact_evm_nonce_already_used' ||
        reason === 'duplicate_settlement'
      ) {
        return done({ kind: 'used' })
      }
      if (!UNKNOWN_REASONS.has(reason)) {
        if (REJECTED_REASONS.has(reason) || reason.startsWith('invalid_')) {
          return done({ kind: 'rejected', reason })
        }
      }
      return done(
        {
          kind: 'unknown',
          reason: UNKNOWN_REASONS.has(reason) ? reason : 'unrecognized failure reason',
          ...(transaction ? { transaction } : {}),
        },
        reason === 'settlement_pending',
      )
    }
  }

  if ((status >= 300 && status < 400) || UNAVAILABLE_STATUSES.has(status)) {
    return done({ kind: 'unavailable', reason: `HTTP ${status}` })
  }
  return done({ kind: 'unknown', reason: `unusable response, HTTP ${status}` })
}
