import { logError, logStage, logSuccess, logWarn } from './log.js'
import { getPaymentAdapter } from './payments/index.js'
import { matchRoutePrice } from './registry.js'
import { claimTxid, getChallenge, getChallengeTtlSeconds, isSpent } from './replay.js'
import {
  LEGACY_USDC_BASE_METHOD,
  type Bindings,
  type ChallengeState,
  type LegacyChallengeState,
  type PaymentCharge,
  type PimpEndpoint,
} from './types.js'

export const TXID_PATTERN = /^0x[0-9a-fA-F]{64}$/
const CLOCK_SKEW_SECONDS = 30

export type ConsumePaymentResult =
  | { error: string; valid: false }
  | { txid: string; valid: true }

export async function validateAndConsumePayment(parameters: {
  challengeId: string
  endpoint: PimpEndpoint
  env: Bindings
  txid: string
}): Promise<ConsumePaymentResult> {
  const { challengeId, endpoint, env } = parameters
  if (typeof parameters.txid !== 'string' || !TXID_PATTERN.test(parameters.txid)) {
    logWarn('VERIFY', `invalid txid format id=${endpoint.id} challenge=${challengeId}`)
    return { valid: false, error: 'invalid transaction id' }
  }
  const rawTxid = parameters.txid
  const txid = rawTxid.toLowerCase()
  logStage('VERIFY', `start id=${endpoint.id} challenge=${challengeId} txid=${txid}`)

  if (await isSpent(env, rawTxid)) {
    logWarn('REPLAY', `reused txid=${txid} id=${endpoint.id}`)
    return { valid: false, error: 'transaction already spent' }
  }

  const resolution = resolvePaymentVerification({
    challenge: await getChallenge(env, challengeId),
    endpoint,
    env,
  })

  if (!resolution.ok) {
    if (
      resolution.error === 'challenge not found or expired' ||
      resolution.error === 'challenge expired' ||
      resolution.error === 'challenge endpoint mismatch' ||
      resolution.error === 'challenge route mismatch' ||
      resolution.error === 'challenge payment method mismatch' ||
      resolution.error === 'challenge payment details mismatch'
    ) {
      logError('VERIFY', `${resolution.error} id=${endpoint.id} challenge=${challengeId}`)
    }
    return { valid: false, error: resolution.error }
  }

  let result
  try {
    result = await resolution.adapter.verifyTransfer({
      challengeId,
      env,
      notBefore: Math.floor(resolution.issuedAt / 1000) - CLOCK_SKEW_SECONDS,
      request: resolution.chargeRequest,
      txid,
    })
  } catch (error) {
    logError(
      'VERIFY',
      `verification threw id=${endpoint.id} txid=${txid} error=${error instanceof Error ? error.message : String(error)}`,
    )
    return { valid: false, error: 'payment transfer did not match challenge' }
  }

  if (!result.valid) {
    logError('VERIFY', `transfer did not match id=${endpoint.id} txid=${txid}`)
    return { valid: false, error: 'payment transfer did not match challenge' }
  }

  if (!(await claimTxid(env, txid, challengeId))) {
    logWarn('REPLAY', `atomic claim lost txid=${txid} id=${endpoint.id}`)
    return { valid: false, error: 'transaction already spent' }
  }

  logSuccess(
    'PAID',
    `verified id=${endpoint.id} txid=${txid} route=${resolution.matchedRoute.path} amount=${resolution.matchedRoute.priceAtomic} recipient=${resolution.chargeRequest.recipient}`,
  )
  return { valid: true, txid }
}

export function resolvePaymentVerification(parameters: {
  challenge: ChallengeState | LegacyChallengeState | null
  endpoint: PimpEndpoint
  env?: Pick<Bindings, 'PIMP_CHALLENGE_TTL_SECONDS' | 'USDC_BASE_REFERENCE_MODE'>
  now?: number
}):
  | {
      ok: true
      adapter: ReturnType<typeof getPaymentAdapter>
      chargeRequest: PaymentCharge
      issuedAt: number
      matchedRoute: NonNullable<ReturnType<typeof matchRoutePrice>>
    }
  | {
      error:
        | 'challenge endpoint mismatch'
        | 'challenge expired'
        | 'challenge not found or expired'
        | 'challenge payment details mismatch'
        | 'challenge payment method mismatch'
        | 'challenge route mismatch'
      ok: false
    } {
  const { challenge, endpoint } = parameters
  const now = parameters.now ?? Date.now()

  if (!challenge) {
    return { ok: false, error: 'challenge not found or expired' }
  }

  if (challenge.expiresAt < now) {
    return { ok: false, error: 'challenge expired' }
  }

  if (challenge.endpointId !== endpoint.id) {
    return { ok: false, error: 'challenge endpoint mismatch' }
  }

  const matchedRoute = matchRoutePrice(endpoint, challenge.routePath)
  if (!matchedRoute || challenge.routePath !== matchedRoute.path) {
    return { ok: false, error: 'challenge route mismatch' }
  }

  const adapter = getPaymentAdapter(endpoint.payment.method)
  // States stored before the rename say `usdc-base`; they are the same method.
  const challengeMethod =
    'paymentMethod' in challenge && (challenge.paymentMethod as string) === LEGACY_USDC_BASE_METHOD
      ? 'usdcbase'
      : 'paymentMethod' in challenge
        ? challenge.paymentMethod
        : undefined
  if (challengeMethod !== undefined && challengeMethod !== endpoint.payment.method) {
    return { ok: false, error: 'challenge payment method mismatch' }
  }

  const chargeRequest = adapter.buildChargeRequest(endpoint, matchedRoute, parameters.env)
  const storedChargeRequest = toStoredChargeRequest(challenge, endpoint)
  if (!storedChargeRequest || !adapter.matchesStoredChargeRequest(storedChargeRequest, chargeRequest)) {
    return { ok: false, error: 'challenge payment details mismatch' }
  }

  return {
    ok: true,
    adapter,
    chargeRequest: adapter.serializeChargeRequest(chargeRequest),
    issuedAt:
      'issuedAt' in challenge && typeof challenge.issuedAt === 'number'
        ? challenge.issuedAt
        : challenge.expiresAt - getChallengeTtlSeconds(parameters.env ?? {}) * 1000,
    matchedRoute,
  }
}

function toStoredChargeRequest(
  challenge: ChallengeState | LegacyChallengeState,
  endpoint: Pick<PimpEndpoint, 'id' | 'payment'>,
): PaymentCharge | null {
  if ('paymentMethod' in challenge) {
    return challenge.chargeRequest
  }

  if (endpoint.payment.method !== 'usdcbase') {
    return null
  }

  return {
    amount: challenge.expectedAmount,
    currency: 'usdc',
    recipient: challenge.expectedRecipient,
    description: `Proxy access for ${endpoint.id}${challenge.routePath}`,
    methodDetails: {
      chainId: endpoint.payment.chainId,
      network: endpoint.payment.network,
      token: endpoint.payment.token,
    },
  }
}
