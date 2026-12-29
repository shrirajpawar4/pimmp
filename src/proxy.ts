import { Challenge, Receipt } from 'mppx'

import { parseOptionalPositiveInteger } from './config.js'
import { getConsoleSelfHosts } from './console/config.js'
import { acceptLegacyUsdcBaseCredential } from './legacy-usdc-base.js'
import { describeQuery, logError, logStage, logSuccess, logWarn, redactUrl } from './log.js'
import { getActivePaymentEntries, getPaymentAdapter } from './payments/index.js'
import type {
  PaymentMethodAdapter,
  PaymentOffer,
  PaymentRejection,
  PaymentRequestState,
} from './payments/types.js'
import { validateOriginUrl } from './registry.js'
import {
  getChallengeRateLimit,
  getChallengeTtlSeconds,
  incrementPaidCalls,
  incrementRefundOwedCalls,
  incrementReleasedCalls,
  issueChallenges,
  recordPayment,
  recordRefundOwed,
  recordUnknownSettlement,
  type RefundOwedRecord,
  type UnknownSettlementRecord,
} from './replay.js'
import type {
  Bindings,
  ChallengeState,
  PaymentCharge,
  PaymentMethodId,
  PaymentRecord,
  PimpEndpoint,
} from './types.js'
import { matchRoutePrice, normalizeRoutePath } from './routes.js'
import {
  type PaymentHandlerDeps,
  type PaymentResult,
  createPaymentHandler,
  resolveVerifiedOffer,
} from './mpp.js'

export const DEFAULT_UPSTREAM_TIMEOUT_MS = 30_000
export const PAYMENT_STATUS_HEADER = 'x-pimpp-payment-status'

const HOP_BY_HOP = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]
const STRIPPED_REQUEST_HEADERS = [
  'authorization',
  'cookie',
  'forwarded',
  'host',
  // Payment credentials are for this gateway; the upstream must never receive them.
  'payment-authorization',
  'payment-signature',
  'sign-in-with-x',
  'x-payment',
  'true-client-ip',
  'x-real-ip',
  ...HOP_BY_HOP,
]

export type DeliveryOutcome = 'consume' | 'release'

/**
 * Settlement is not delivery. If the upstream could not serve the request (network error, 5xx,
 * 429) the payer keeps the right to retry with the same credential; any other response means
 * the upstream processed the request and the payment is consumed.
 */
export function classifyDelivery(status: number | 'network_error'): DeliveryOutcome {
  if (status === 'network_error') return 'release'
  if (status === 429 || status >= 500) return 'release'
  return 'consume'
}

export async function handleProxyRequest(
  request: Request,
  env: Bindings,
  endpoint: PimpEndpoint,
  suffix: string,
  waitUntil?: (promise: Promise<unknown>) => void,
  deps: PaymentHandlerDeps = {},
  options: {
    /** Answers instead of a new 402: no challenge is rate-limited, stored or sent. */
    onChallenge?: () => Response | Promise<Response>
  } = {},
) {
  if (endpoint.payments.length === 0) {
    return jsonResponse({ error: 'payment method no longer supported' }, 410)
  }
  if (getActivePaymentEntries(env, endpoint).length === 0) {
    return jsonResponse({ error: 'no payment method currently available' }, 503, {
      'retry-after': '60',
    })
  }

  const url = new URL(request.url)
  const routePath = normalizeRoutePath(suffix || '/')
  const matchedRoute = matchRoutePrice(endpoint, routePath)
  if (!matchedRoute) {
    return jsonResponse({ error: 'route not registered' }, 404)
  }

  try {
    validateOriginUrl(endpoint.originUrl, { selfHosts: [url.hostname, ...getConsoleSelfHosts(env)] })
  } catch {
    logWarn('PROXY', `blocked origin id=${endpoint.id}`)
    return jsonResponse({ error: 'origin not allowed' }, 502)
  }

  const { charge, state } = createPaymentHandler(env, endpoint, url.host, deps)
  const { handler, offers } = charge({ matchedRoute })
  // Transition shim (remove after 2027-01-31): credentials for challenges issued as `usdc-base`.
  const legacy = await acceptLegacyUsdcBaseCredential(request, env, endpoint, matchedRoute.path)
  if (legacy) {
    state.verifiedMethod = 'usdcbase'
    state.challengeId = legacy.challengeId
    state.txid = legacy.txid
  }
  const result: PaymentResult = legacy
    ? { status: 200, withReceipt: legacy.withReceipt }
    : await handler(request)

  if (result.status === 402) {
    // Checked first: these credentials must never be answered with a new payment challenge.
    if (state.rejection) {
      return rejectionResponse(env, endpoint, state.rejection, {
        charge: offers.find((offer) => offer.method === 'evm')?.storedCharge,
        route: matchedRoute.path,
      })
    }
    // A failed verification can be a non-402 (e.g. 500) that still carries a challenge at this
    // view's price, so the caller's replacement answer covers it too.
    if (
      options.onChallenge &&
      (result.challenge.status === 402 || result.challenge.headers.has('www-authenticate'))
    ) {
      return options.onChallenge()
    }
    // mppx answers internal verification errors with a non-402 response (e.g. 500). There is no
    // challenge to store in that case; fail closed by returning it untouched.
    if (result.challenge.status !== 402) {
      return result.challenge
    }
    // One 402 can carry several offers; store state for each.
    const challenges = Challenge.fromResponseList(result.challenge)
    const issuedAt = Date.now()
    const pending: Array<{ id: string; state: ChallengeState }> = []
    const issued: string[] = []
    for (const challenge of challenges) {
      const offer = offers.find((candidate) => candidate.method === challenge.method)
      if (!offer) continue
      const expiresAt = challenge.expires
        ? Date.parse(challenge.expires)
        : issuedAt + getChallengeTtlSeconds(env) * 1000
      issued.push(
        `issued id=${endpoint.id} challenge=${challenge.id} method=${offer.method} route=${matchedRoute.path} amount=${offer.storedCharge.amount}`,
      )
      pending.push({
        id: challenge.id,
        state: createChallengeState({
          chargeRequest: offer.storedCharge,
          endpoint,
          expiresAt,
          issuedAt,
          paymentMethod: offer.method,
          routePath: matchedRoute.path,
        }),
      })
    }
    // One call counts the request and stores every quote; a refused request stores nothing.
    const ip = request.headers.get('cf-connecting-ip') ?? 'unknown'
    try {
      const limit = await issueChallenges(
        env,
        `challenge:${endpoint.id}:${ip}`,
        getChallengeRateLimit(env),
        pending,
      )
      if (!limit.allowed) {
        return jsonResponse({ error: 'rate limit exceeded' }, 429, {
          'retry-after': String(limit.retryAfter),
        })
      }
    } catch (error) {
      if (pending.length === 0) {
        // Nothing to store, so only the limiter is missing: fail open.
        logWarn('RATELIMIT', `challenge limiter unavailable error=${formatError(error)}`)
        return result.challenge
      }
      logError('CHALLENGE', `store failed id=${endpoint.id} error=${formatError(error)}`)
      return jsonResponse({ error: 'payment service temporarily unavailable' }, 503, {
        'retry-after': '5',
      })
    }
    for (const line of issued) logStage('CHALLENGE', line)
    return result.challenge
  }

  const offer = resolveVerifiedOffer(request, state, offers)
  if (!offer) {
    logError('VERIFY', `paid response without verified method id=${endpoint.id}`)
    return jsonResponse({ error: 'payment verification failed' }, 500)
  }
  const adapter = getPaymentAdapter(offer.method) as PaymentMethodAdapter
  if (adapter.isRecoveredReplay?.(state)) {
    // mppx recovers the receipt of an already settled credential (GET / body-bound requests) and
    // answers 200 although the inner broadcast rejected the replay. The payment was already
    // delivered (or refund-recorded) by the request that settled it: never forward or refund again.
    logWarn('REPLAY', `${offer.method} credential already used id=${endpoint.id} challenge=${state.challengeId ?? 'unknown'}`)
    const consumed = jsonResponse({ error: 'payment already used', payment: 'consumed' }, 409, {
      [PAYMENT_STATUS_HEADER]: 'consumed',
    })
    return result.withReceipt(consumed)
  }
  const upstreamUrl = buildUpstreamUrl(endpoint.originUrl, suffix, url.searchParams, endpoint.upstreamQuery)
  logStage('PROXY', `forward id=${endpoint.id} upstream=${redactUrl(upstreamUrl)} query=${describeQuery(url.search)}`)
  // Held in a local that is read after the await so the timeout signal stays reachable.
  const signal = AbortSignal.timeout(getUpstreamTimeoutMs(env))
  const proxyInit: RequestInit & { duplex?: 'half' } = {
    body: request.body,
    headers: buildProxyHeaders(request, url.host, endpoint.upstreamHeaders),
    method: request.method,
    redirect: 'manual',
    signal,
  }
  if (request.body) {
    proxyInit.duplex = 'half'
  }

  /** Funds already moved: nothing can be released, so the owner owes the payer a refund. */
  const refundOwed = async (response: Response, upstreamStatus: number | 'network') => {
    response.headers.set(PAYMENT_STATUS_HEADER, 'refund-owed')
    const final = result.withReceipt(response)
    await recordRefund(env, endpoint, {
      challengeId: state.challengeId,
      charge: offer.storedCharge,
      method: offer.method,
      payer: state.payer,
      reference: state.reference ?? readReceiptReference(final),
      route: matchedRoute.path,
      upstreamStatus,
    })
    return final
  }

  let upstreamResponse: Response
  try {
    upstreamResponse = await fetch(new Request(upstreamUrl, proxyInit))
  } catch (error) {
    logError(
      'RESPONSE',
      `upstream failed id=${endpoint.id} timedOut=${signal.aborted} error=${formatError(error)}`,
    )
    if (adapter.undelivered === 'refund') {
      return refundOwed(
        jsonResponse(
          { error: 'upstream unavailable', payment: 'refund-owed' },
          502,
        ),
        'network',
      )
    }
    await release(env, endpoint, adapter, state)
    return jsonResponse(
      {
        error: 'upstream unavailable',
        payment: 'released',
        retry: 'resend the same credential before the challenge expires',
      },
      502,
      { [PAYMENT_STATUS_HEADER]: 'released' },
    )
  }

  const sanitized = sanitizeUpstreamResponse(upstreamResponse)
  if (classifyDelivery(upstreamResponse.status) === 'release') {
    if (adapter.undelivered === 'refund') {
      logWarn(
        'RESPONSE',
        `status=${upstreamResponse.status} id=${endpoint.id} route=${matchedRoute.path} payment=refund-owed`,
      )
      return refundOwed(sanitized, upstreamResponse.status)
    }
    logWarn(
      'RESPONSE',
      `status=${upstreamResponse.status} id=${endpoint.id} route=${matchedRoute.path} payment=released`,
    )
    await release(env, endpoint, adapter, state)
    sanitized.headers.set(PAYMENT_STATUS_HEADER, 'released')
    return sanitized
  }

  logSuccess(
    'RESPONSE',
    `status=${upstreamResponse.status} id=${endpoint.id} route=${matchedRoute.path} payment=consumed upstream=${redactUrl(upstreamUrl)}`,
  )
  const bookkeeping = consume(env, endpoint, adapter, state, offer, matchedRoute.path)
  if (waitUntil) {
    waitUntil(bookkeeping)
  } else {
    await bookkeeping
  }
  sanitized.headers.set(PAYMENT_STATUS_HEADER, 'consumed')
  return result.withReceipt(sanitized)
}

/** Answers a credential that must not be met with another 402 (which would invite a second payment). */
async function rejectionResponse(
  env: Bindings,
  endpoint: PimpEndpoint,
  rejection: PaymentRejection,
  details: { charge?: PaymentCharge; route: string },
) {
  if (rejection.kind === 'replayed') {
    logWarn('REPLAY', `payment already used id=${endpoint.id}`)
    return jsonResponse({ error: 'payment already used', payment: 'consumed' }, 409, {
      [PAYMENT_STATUS_HEADER]: 'consumed',
    })
  }
  if (rejection.kind === 'unavailable') {
    logError('VERIFY', `payment service unavailable id=${endpoint.id}`)
    return jsonResponse({ error: 'payment service temporarily unavailable' }, 503, {
      'retry-after': '5',
    })
  }

  const { authorization, reference } = rejection
  logError(
    'SETTLE',
    `unconfirmed id=${endpoint.id} route=${details.route} payer=${authorization.payer} nonce=${authorization.nonce} tx=${reference ?? 'unknown'}`,
  )
  if (details.charge) {
    const record: UnknownSettlementRecord = {
      amountAtomic: details.charge.amount,
      at: new Date().toISOString(),
      currency: details.charge.currency,
      nonce: authorization.nonce,
      payer: authorization.payer,
      recipient: details.charge.recipient,
      route: details.route,
      ...(reference ? { transaction: reference } : {}),
      validBefore: authorization.validBefore,
      ...chainIdField(details.charge),
    }
    try {
      await recordUnknownSettlement(env, endpoint.id, record)
    } catch (error) {
      logError('SETTLE', `record failed id=${endpoint.id} error=${formatError(error)} record=${JSON.stringify(record)}`)
    }
  }
  return jsonResponse(
    {
      error: 'payment settlement unconfirmed',
      payment: 'unknown',
      message: 'do not pay again; check the authorization on chain',
      ...(reference ? { transaction: reference } : {}),
    },
    503,
    { [PAYMENT_STATUS_HEADER]: 'settlement-unknown' },
  )
}

async function recordRefund(
  env: Bindings,
  endpoint: PimpEndpoint,
  details: {
    challengeId?: string
    charge: PaymentCharge
    method: PaymentMethodId
    payer?: string
    reference?: string
    route: string
    upstreamStatus: number | 'network'
  },
) {
  const record: RefundOwedRecord = {
    amountAtomic: details.charge.amount,
    at: new Date().toISOString(),
    ...(details.challengeId ? { challengeId: details.challengeId } : {}),
    currency: details.charge.currency,
    ...(details.payer ? { payer: details.payer } : {}),
    recipient: details.charge.recipient,
    ...(details.reference ? { reference: details.reference } : {}),
    route: details.route,
    upstreamStatus: details.upstreamStatus,
    ...chainIdField(details.charge),
    method: details.method,
  }
  logWarn(
    'REFUND',
    `owed id=${endpoint.id} route=${record.route} amount=${record.amountAtomic} payer=${record.payer ?? 'unknown'} tx=${record.reference ?? 'unknown'} upstream=${record.upstreamStatus}`,
  )
  try {
    await recordRefundOwed(env, endpoint.id, record)
  } catch (error) {
    logError('REFUND', `record failed id=${endpoint.id} error=${formatError(error)} record=${JSON.stringify(record)}`)
  }
  try {
    await incrementRefundOwedCalls(env, endpoint.id)
  } catch (error) {
    logError('COUNTER', `failed id=${endpoint.id} error=${formatError(error)}`)
  }
  await writePayment(env, endpoint.id, {
    charge: details.charge,
    method: details.method,
    outcome: 'refund-owed',
    payer: details.payer,
    reference: details.reference,
    route: details.route,
  })
}

function chainIdField(charge: PaymentCharge) {
  const { chainId } = charge.methodDetails
  return typeof chainId === 'number' ? { chainId } : {}
}

/** `usdcbase` charges name their currency `usdc`: record the token so USDC shares one bucket. */
function chargeToken(charge: PaymentCharge) {
  const { token } = charge.methodDetails
  return typeof token === 'string' ? token : charge.currency
}

/** Never throws: a failed record must not change what the buyer receives. */
async function writePayment(
  env: Bindings,
  endpointId: string,
  details: {
    charge: PaymentCharge
    method: PaymentMethodId
    outcome: PaymentRecord['outcome']
    payer?: string
    reference?: string
    route: string
  },
) {
  try {
    await recordPayment(env, endpointId, {
      at: new Date().toISOString(),
      method: details.method,
      route: details.route,
      amountAtomic: details.charge.amount,
      currency: chargeToken(details.charge),
      chainId: Number(details.charge.methodDetails.chainId),
      outcome: details.outcome,
      ...(details.payer ? { payer: details.payer } : {}),
      ...(details.reference ? { reference: details.reference } : {}),
    })
  } catch (error) {
    logError('EARNINGS', `record failed id=${endpointId} error=${formatError(error)}`)
  }
}

function readReceiptReference(response: Response) {
  try {
    const header = response.headers.get('payment-receipt')
    return header ? Receipt.deserialize(header).reference : undefined
  } catch {
    return undefined
  }
}

async function release(
  env: Bindings,
  endpoint: PimpEndpoint,
  adapter: PaymentMethodAdapter,
  state: PaymentRequestState,
) {
  try {
    await adapter.releaseClaim?.(env, state)
    await incrementReleasedCalls(env, endpoint.id)
  } catch (error) {
    logError('RELEASE', `failed id=${endpoint.id} error=${formatError(error)}`)
  }
}

async function consume(
  env: Bindings,
  endpoint: PimpEndpoint,
  adapter: PaymentMethodAdapter,
  state: PaymentRequestState,
  offer: PaymentOffer,
  route: string,
) {
  try {
    await adapter.finalizeClaim?.(env, state)
  } catch (error) {
    logError('FINALIZE', `failed id=${endpoint.id} error=${formatError(error)}`)
  }
  try {
    await incrementPaidCalls(env, endpoint.id)
  } catch (error) {
    logError('COUNTER', `failed id=${endpoint.id} error=${formatError(error)}`)
  }
  await writePayment(env, endpoint.id, {
    charge: offer.storedCharge,
    method: offer.method,
    outcome: 'delivered',
    payer: state.payer,
    reference: state.reference ?? state.txid,
    route,
  })
}

export function getUpstreamTimeoutMs(env: Pick<Bindings, 'PIMP_UPSTREAM_TIMEOUT_MS'>) {
  return parseOptionalPositiveInteger(
    env.PIMP_UPSTREAM_TIMEOUT_MS,
    'PIMP_UPSTREAM_TIMEOUT_MS',
    DEFAULT_UPSTREAM_TIMEOUT_MS,
  )
}

export function createChallengeState(parameters: {
  chargeRequest: PaymentCharge
  endpoint: Pick<PimpEndpoint, 'id'>
  expiresAt: number
  issuedAt: number
  paymentMethod: PaymentMethodId
  routePath: string
}): ChallengeState {
  const { chargeRequest, endpoint, expiresAt, issuedAt, routePath } = parameters
  return {
    endpointId: endpoint.id,
    expiresAt,
    issuedAt,
    routePath,
    paymentMethod: parameters.paymentMethod,
    chargeRequest,
  }
}

export function buildUpstreamUrl(
  originUrl: string,
  suffix: string,
  incomingQuery: URLSearchParams,
  upstreamQuery: Record<string, string>,
) {
  const baseUrl = new URL(originUrl)
  const joinedPath = [baseUrl.pathname.replace(/\/$/, ''), suffix.replace(/^\//, '')]
    .filter(Boolean)
    .join('/')
  baseUrl.pathname = joinedPath.startsWith('/') ? joinedPath : `/${joinedPath}`

  for (const [key, value] of Object.entries(upstreamQuery)) {
    baseUrl.searchParams.set(key, value)
  }
  for (const [key, value] of incomingQuery.entries()) {
    baseUrl.searchParams.set(key, value)
  }
  return baseUrl.toString()
}

export function buildProxyHeaders(
  request: Request,
  originalHost: string,
  upstreamHeaders: Record<string, string>,
) {
  const headers = new Headers(request.headers)
  const named = (headers.get('connection') ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean)

  for (const name of [...STRIPPED_REQUEST_HEADERS, ...named]) {
    headers.delete(name)
  }
  for (const name of [...headers.keys()]) {
    if (name.startsWith('cf-') || name.startsWith('x-forwarded-')) {
      headers.delete(name)
    }
  }

  headers.set('x-forwarded-host', originalHost)
  headers.set('x-forwarded-proto', 'https')
  const ip = request.headers.get('cf-connecting-ip')
  if (ip) {
    headers.set('x-forwarded-for', ip)
  }

  for (const [name, value] of Object.entries(upstreamHeaders)) {
    headers.set(name, value)
  }
  return headers
}

/**
 * All endpoints share the gateway origin, so upstream responses must not set cookies on it or
 * run active content with its privileges.
 */
export function sanitizeUpstreamResponse(response: Response) {
  const headers = new Headers(response.headers)
  headers.delete('set-cookie')
  headers.delete('set-cookie2')
  headers.delete('service-worker-allowed')
  headers.delete('clear-site-data')
  // Only the gateway may report payment results on its origin; `withReceipt` sets the real ones.
  headers.delete('payment-required')
  headers.delete('payment-response')
  headers.delete('payment-receipt')
  for (const name of HOP_BY_HOP) {
    headers.delete(name)
  }
  headers.set('x-content-type-options', 'nosniff')
  headers.set('content-security-policy', 'sandbox')
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  })
}

function jsonResponse(payload: unknown, status: number, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
  })
}

function formatError(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
