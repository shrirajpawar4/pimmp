import { Redis } from '@upstash/redis/cloudflare'

import { parseOptionalPositiveInteger } from './config.js'
import { logWarn } from './log.js'
import type {
  Bindings,
  ChallengeState,
  LegacyChallengeState,
  PaymentMethodId,
  PaymentRecord,
} from './types.js'

export const DEFAULT_CHALLENGE_TTL_SECONDS = 300
export const DEFAULT_SPENT_TTL_SECONDS = 60 * 60 * 24 * 30
export const SPENT_TTL_MARGIN_SECONDS = 3600
export const CONSUMED_MARKER = 'consumed'

export function getRedis(env: Bindings) {
  return new Redis({
    token: env.UPSTASH_REDIS_REST_TOKEN,
    url: env.UPSTASH_REDIS_REST_URL,
  })
}

/** Returns stored strings untouched: console documents are compared and removed byte for byte. */
export function getRawRedis(env: Bindings) {
  return new Redis({
    token: env.UPSTASH_REDIS_REST_TOKEN,
    url: env.UPSTASH_REDIS_REST_URL,
    automaticDeserialization: false,
  })
}

/** Stored state outlives the mppx challenge expiry (issued just before the write) by this much. */
export const CHALLENGE_STORE_MARGIN_SECONDS = 30

export async function storeChallenge(env: Bindings, challengeId: string, state: ChallengeState) {
  await getRedis(env).set(`challenge:${challengeId}`, state, {
    ex: getChallengeTtlSeconds(env) + CHALLENGE_STORE_MARGIN_SECONDS,
  })
}

export async function getChallenge(env: Bindings, challengeId: string) {
  return getRedis(env).get<ChallengeState | LegacyChallengeState>(`challenge:${challengeId}`)
}

export function pendingMarker(challengeId: string) {
  return `pending:${challengeId}`
}

/**
 * Atomically claims a (lowercase) txid. The marker starts as `pending:<challengeId>` and is
 * either finalized to `consumed` or released when the upstream delivery fails.
 */
export async function claimTxid(env: Bindings, txid: string, challengeId = 'unknown') {
  const result = await getRedis(env).set(`spent:${txid}`, pendingMarker(challengeId), {
    nx: true,
    ex: getSpentTtlSeconds(env),
  })
  return result === 'OK'
}

export async function finalizeTxid(env: Bindings, txid: string) {
  const result = await getRedis(env).set(`spent:${txid}`, CONSUMED_MARKER, {
    xx: true,
    ex: getSpentTtlSeconds(env),
  })
  return result === 'OK'
}

export const RELEASE_SCRIPT =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end"

/** Deletes the spent marker only while it still holds this challenge's pending value. */
export async function releaseTxid(env: Bindings, txid: string, challengeId: string) {
  const deleted = await getRedis(env).eval<[string], number>(
    RELEASE_SCRIPT,
    [`spent:${txid}`],
    [pendingMarker(challengeId)],
  )
  return Number(deleted) === 1
}

export async function isSpent(env: Bindings, rawTxid: string) {
  // Fast-fail optimization only. The atomic claim is the replay security boundary.
  const redis = getRedis(env)
  const txid = rawTxid.toLowerCase()
  if ((await redis.get(`spent:${txid}`)) !== null) return true
  // Compat: markers written before txid canonicalization used the raw string as key.
  if (rawTxid !== txid && (await redis.get(`spent:${rawTxid}`)) !== null) return true
  return false
}

export async function incrementPaidCalls(env: Bindings, endpointId: string) {
  await getRedis(env).incr(`calls:${endpointId}`)
}

export async function incrementReleasedCalls(env: Bindings, endpointId: string) {
  await getRedis(env).incr(`calls_released:${endpointId}`)
}

export async function incrementRefundOwedCalls(env: Bindings, endpointId: string) {
  await getRedis(env).incr(`calls_refund_owed:${endpointId}`)
}

export const MAX_PAYMENT_RECORDS = 500

export function paymentListKey(endpointId: string) {
  return `pimpp:payments:${endpointId}`
}

export function earningsKey(endpointId: string) {
  return `pimpp:earnings:${endpointId}`
}

/**
 * Newest-first payment history, plus running totals for delivered payments. Bookkeeping, not a
 * ledger: a Worker that dies mid-request can miss one.
 */
export async function recordPayment(env: Bindings, endpointId: string, record: PaymentRecord) {
  const transaction = getRedis(env).multi()
  transaction.lpush(paymentListKey(endpointId), JSON.stringify(record))
  transaction.ltrim(paymentListKey(endpointId), 0, MAX_PAYMENT_RECORDS - 1)
  if (record.outcome === 'delivered') {
    const key = earningsKey(endpointId)
    transaction.hincrby(key, `${record.chainId}:${record.currency.toLowerCase()}`, Number(record.amountAtomic))
    transaction.hsetnx(key, 'since', Date.now())
  }
  await transaction.exec()
}

export const MAX_REFUND_RECORDS = 1000

export type RefundOwedRecord = {
  amountAtomic: string
  at: string
  challengeId?: string
  currency: string
  payer?: string
  recipient: string
  reference?: string
  route: string
  upstreamStatus: number | 'network' | 'settlement-unknown'
  /** Absent on records written before the console. */
  chainId?: number
  method?: PaymentMethodId
}

export function refundListKey(endpointId: string) {
  return `pimpp:refunds:${endpointId}`
}

/** Newest-first list of settled (Tempo, x402) payments whose delivery failed. Capped, no TTL. */
export async function recordRefundOwed(env: Bindings, endpointId: string, record: RefundOwedRecord) {
  const key = refundListKey(endpointId)
  const redis = getRedis(env)
  await redis.lpush(key, JSON.stringify(record))
  await redis.ltrim(key, 0, MAX_REFUND_RECORDS - 1)
}

export const MAX_UNKNOWN_SETTLEMENT_RECORDS = 1000

export type UnknownSettlementRecord = {
  amountAtomic: string
  at: string
  currency: string
  nonce: string
  payer: string
  recipient: string
  route: string
  transaction?: string
  validBefore: string
  chainId?: number
}

export function unknownSettlementListKey(endpointId: string) {
  return `pimpp:settlements-unknown:${endpointId}`
}

/**
 * Newest-first list of settlements whose outcome the facilitator did not confirm. Separate from
 * the refunds list so a facilitator outage cannot push real refund records out of it.
 */
export async function recordUnknownSettlement(
  env: Bindings,
  endpointId: string,
  record: UnknownSettlementRecord,
) {
  const key = unknownSettlementListKey(endpointId)
  const redis = getRedis(env)
  await redis.lpush(key, JSON.stringify(record))
  await redis.ltrim(key, 0, MAX_UNKNOWN_SETTLEMENT_RECORDS - 1)
}

export async function getCallCounts(env: Bindings, endpointId: string) {
  const redis = getRedis(env)
  const [paid, released] = await Promise.all([
    redis.get<number | string>(`calls:${endpointId}`),
    redis.get<number | string>(`calls_released:${endpointId}`),
  ])
  return { paid: Number(paid ?? 0), released: Number(released ?? 0) }
}

/** Fixed-window per-minute limiter. Throws if Redis is unreachable; callers choose fail-open/closed. */
export async function checkRateLimit(
  env: Bindings,
  scope: string,
  limitPerMinute: number,
  now = Date.now(),
) {
  const windowSeconds = 60
  const window = Math.floor(now / 1000 / windowSeconds)
  const key = `rl:${scope}:${window}`
  const redis = getRedis(env)
  const count = await redis.incr(key)
  if (count === 1) {
    await redis.expire(key, windowSeconds * 2)
  }
  const retryAfter = windowSeconds - (Math.floor(now / 1000) % windowSeconds)
  return { allowed: count <= limitPerMinute, retryAfter }
}

export function getChallengeTtlSeconds(env: Pick<Bindings, 'PIMP_CHALLENGE_TTL_SECONDS'>) {
  return parseOptionalPositiveInteger(
    env.PIMP_CHALLENGE_TTL_SECONDS,
    'PIMP_CHALLENGE_TTL_SECONDS',
    DEFAULT_CHALLENGE_TTL_SECONDS,
  )
}

/**
 * Spent markers must outlive the window in which a transfer can satisfy any challenge, so the
 * effective TTL is never below the challenge TTL plus a safety margin.
 */
export function getSpentTtlSeconds(
  env: Pick<Bindings, 'PIMP_CHALLENGE_TTL_SECONDS' | 'PIMP_SPENT_TTL_SECONDS'>,
) {
  const configured = parseOptionalPositiveInteger(
    env.PIMP_SPENT_TTL_SECONDS,
    'PIMP_SPENT_TTL_SECONDS',
    DEFAULT_SPENT_TTL_SECONDS,
  )
  const minimum = getChallengeTtlSeconds(env) + SPENT_TTL_MARGIN_SECONDS
  if (configured < minimum) {
    logWarn(
      'CONFIG',
      `PIMP_SPENT_TTL_SECONDS=${configured} is below challenge TTL + ${SPENT_TTL_MARGIN_SECONDS}s; using ${minimum}`,
    )
    return minimum
  }
  return configured
}

export const DEFAULT_REGISTER_RATE_LIMIT_PER_MIN = 10
export const DEFAULT_CHALLENGE_RATE_LIMIT_PER_MIN = 120

export function getRegisterRateLimit(env: Pick<Bindings, 'PIMP_REGISTER_RATE_LIMIT_PER_MIN'>) {
  return parseOptionalPositiveInteger(
    env.PIMP_REGISTER_RATE_LIMIT_PER_MIN,
    'PIMP_REGISTER_RATE_LIMIT_PER_MIN',
    DEFAULT_REGISTER_RATE_LIMIT_PER_MIN,
  )
}

export function getChallengeRateLimit(env: Pick<Bindings, 'PIMP_CHALLENGE_RATE_LIMIT_PER_MIN'>) {
  return parseOptionalPositiveInteger(
    env.PIMP_CHALLENGE_RATE_LIMIT_PER_MIN,
    'PIMP_CHALLENGE_RATE_LIMIT_PER_MIN',
    DEFAULT_CHALLENGE_RATE_LIMIT_PER_MIN,
  )
}
