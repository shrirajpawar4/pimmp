import { parseOptionalPositiveInteger } from './config.js'
import { logWarn } from './log.js'
import { type Command, execute, executeOne } from './store.js'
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

/** Stored state outlives the mppx challenge expiry (issued just before the write) by this much. */
export const CHALLENGE_STORE_MARGIN_SECONDS = 30

export async function storeChallenge(env: Bindings, challengeId: string, state: ChallengeState) {
  await execute(env, [challengeCommand(env, challengeId, state)], { unpaid: true })
}

function challengeCommand(env: Bindings, challengeId: string, state: ChallengeState): Command {
  return [
    'set',
    `challenge:${challengeId}`,
    JSON.stringify(state),
    { ex: getChallengeTtlSeconds(env) + CHALLENGE_STORE_MARGIN_SECONDS },
  ]
}

/** Counts one unpaid request and stores its quotes in one call. A refused request stores nothing. */
export async function issueChallenges(
  env: Bindings,
  scope: string,
  limitPerMinute: number,
  entries: { id: string; state: ChallengeState }[],
  now = Date.now(),
) {
  const { command, retryAfter } = rateLimitWindow(scope, limitPerMinute, now)
  const [allowed] = await execute(
    env,
    [command, ...entries.map((entry) => challengeCommand(env, entry.id, entry.state))],
    { unpaid: true },
  )
  return { allowed: allowed === true, retryAfter }
}

export async function getChallenge(env: Bindings, challengeId: string) {
  const raw = await executeOne<string | null>(env, ['get', `challenge:${challengeId}`])
  return raw === null ? null : (JSON.parse(raw) as ChallengeState | LegacyChallengeState)
}

export function pendingMarker(challengeId: string) {
  return `pending:${challengeId}`
}

/**
 * Atomically claims a (lowercase) txid. The marker starts as `pending:<challengeId>` and is
 * either finalized to `consumed` or released when the upstream delivery fails.
 */
export async function claimTxid(env: Bindings, txid: string, challengeId = 'unknown') {
  return executeOne<boolean>(env, [
    'set',
    `spent:${txid}`,
    pendingMarker(challengeId),
    { nx: true, ex: getSpentTtlSeconds(env) },
  ])
}

export async function finalizeTxid(env: Bindings, txid: string) {
  return executeOne<boolean>(env, [
    'set',
    `spent:${txid}`,
    CONSUMED_MARKER,
    { xx: true, ex: getSpentTtlSeconds(env) },
  ])
}

/** Deletes the spent marker only while it still holds this challenge's pending value. */
export async function releaseTxid(env: Bindings, txid: string, challengeId: string) {
  return executeOne<boolean>(env, ['cas', `spent:${txid}`, pendingMarker(challengeId), null])
}

export async function isSpent(env: Bindings, rawTxid: string) {
  // Fast-fail optimization only. The atomic claim is the replay security boundary.
  const txid = rawTxid.toLowerCase()
  if ((await executeOne(env, ['get', `spent:${txid}`])) !== null) return true
  // Compat: markers written before txid canonicalization used the raw string as key.
  if (rawTxid !== txid && (await executeOne(env, ['get', `spent:${rawTxid}`])) !== null) return true
  return false
}

export async function incrementPaidCalls(env: Bindings, endpointId: string) {
  await execute(env, [['incr', `calls:${endpointId}`]])
}

export async function incrementReleasedCalls(env: Bindings, endpointId: string) {
  await execute(env, [['incr', `calls_released:${endpointId}`]])
}

export async function incrementRefundOwedCalls(env: Bindings, endpointId: string) {
  await execute(env, [['incr', `calls_refund_owed:${endpointId}`]])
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
  const commands: Command[] = [
    ['push', paymentListKey(endpointId), JSON.stringify(record), MAX_PAYMENT_RECORDS, true],
  ]
  if (record.outcome === 'delivered') {
    const field = `${record.chainId}:${record.currency.toLowerCase()}`
    commands.push(['earn', earningsKey(endpointId), field, record.amountAtomic, Date.now()])
  }
  await execute(env, commands)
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
  await execute(env, [['push', refundListKey(endpointId), JSON.stringify(record), MAX_REFUND_RECORDS]])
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
  await execute(env, [
    ['push', unknownSettlementListKey(endpointId), JSON.stringify(record), MAX_UNKNOWN_SETTLEMENT_RECORDS],
  ])
}

export async function getCallCounts(env: Bindings, endpointId: string) {
  const [paid, released] = await execute(env, [
    ['get', `calls:${endpointId}`],
    ['get', `calls_released:${endpointId}`],
  ])
  return { paid: Number(paid ?? 0), released: Number(released ?? 0) }
}

/** Signed-in sellers keep these after the daily reserve is reached, so a flood cannot stop a pause. */
const SELLER_SCOPES = /^console-(read|write|create|check):/

/** The limit command for a batch that does more than count. */
export function rateLimitWindow(scope: string, limitPerMinute: number, now: number) {
  const windowSeconds = 60
  const window = Math.floor(now / 1000 / windowSeconds)
  const command: Command = ['limit', `rl:${scope}:${window}`, limitPerMinute, windowSeconds * 2]
  return { command, retryAfter: windowSeconds - (Math.floor(now / 1000) % windowSeconds) }
}

/** Fixed-window per-minute limiter. Throws if the store is unavailable; callers choose fail-open/closed. */
export async function checkRateLimit(
  env: Bindings,
  scope: string,
  limitPerMinute: number,
  now = Date.now(),
) {
  const { command, retryAfter } = rateLimitWindow(scope, limitPerMinute, now)
  const allowed = await executeOne<boolean>(env, command, { unpaid: !SELLER_SCOPES.test(scope) })
  return { allowed, retryAfter }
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
