import { Challenge, Receipt } from 'mppx'

import { parseOptionalPositiveInteger } from './config.js'
import { acceptLegacyUsdcBaseCredential } from './legacy-usdc-base.js'
import { describeQuery, logError, logStage, logSuccess, logWarn, redactUrl } from './log.js'
import { getPaymentAdapter } from './payments/index.js'
import { validateOriginUrl } from './registry.js'
import {
  checkRateLimit,
  finalizeTxid,
  getChallengeRateLimit,
  getChallengeTtlSeconds,
  incrementPaidCalls,
  incrementReleasedCalls,
  recordRefundOwed,
  releaseTxid,
  storeChallenge,
  type RefundOwedRecord,
} from './replay.js'
import type {
  Bindings,
  ChallengeMethodId,
  ChallengeState,
  PaymentCharge,
  PimpEndpoint,
} from './types.js'
import { matchRoutePrice, normalizeRoutePath } from './routes.js'
import { type PaymentHandlerDeps, type PaymentResult, createPaymentHandler } from './mpp.js'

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
) {
  if ((endpoint.payment as { method: string }).method !== 'usdcbase') {
    return jsonResponse({ error: 'payment method no longer supported' }, 410)
  }

  const url = new URL(request.url)
  const routePath = normalizeRoutePath(suffix || '/')
  const matchedRoute = matchRoutePrice(endpoint, routePath)
  if (!matchedRoute) {
    return jsonResponse({ error: 'route not registered' }, 404)
  }

  try {
    validateOriginUrl(endpoint.originUrl, { selfHosts: [url.hostname] })
  } catch {
    logWarn('PROXY', `blocked origin id=${endpoint.id}`)
    return jsonResponse({ error: 'origin not allowed' }, 502)
  }

  const adapter = getPaymentAdapter(endpoint.payment.method)
  const chargeRequest = adapter.buildChargeRequest(endpoint, matchedRoute, env)
  const { charge, state } = createPaymentHandler(env, endpoint, url.host, deps)
  const { handler, tempo } = charge({ matchedRoute, usdcBaseRequest: chargeRequest })
  // Transition shim (remove after 2027-01-31): credentials for challenges issued as `usdc-base`.
  const legacy = await acceptLegacyUsdcBaseCredential(request, env, endpoint)
  if (legacy) {
    state.challengeId = legacy.challengeId
    state.txid = legacy.txid
  }
  const result: PaymentResult = legacy
    ? { status: 200, withReceipt: legacy.withReceipt }
    : await handler(request)

  if (result.status === 402) {
    // mppx answers internal verification errors with a non-402 response (e.g. 500). There is no
    // challenge to store in that case; fail closed by returning it untouched.
    if (result.challenge.status !== 402) {
      return result.challenge
    }
    const ip = request.headers.get('cf-connecting-ip') ?? 'unknown'
    try {
      const limit = await checkRateLimit(
        env,
        `challenge:${endpoint.id}:${ip}`,
        getChallengeRateLimit(env),
      )
      if (!limit.allowed) {
        return jsonResponse({ error: 'rate limit exceeded' }, 429, {
          'retry-after': String(limit.retryAfter),
        })
      }
    } catch (error) {
      // Fail open: the challenge store below fails closed if Redis is really down.
      logWarn('RATELIMIT', `challenge limiter unavailable error=${formatError(error)}`)
    }

    // One 402 can carry several offers (usdcbase, optionally tempo); store state for each.
    const challenges = Challenge.fromResponseList(result.challenge)
    const issuedAt = Date.now()
    const pending: Array<{ id: string; state: ChallengeState }> = []
    for (const challenge of challenges) {
      const offer = challenge.method === 'tempo' ? tempo?.charge : adapter.serializeChargeRequest(chargeRequest)
      const method: ChallengeMethodId | null =
        challenge.method === 'tempo' ? (tempo ? 'tempo' : null) : challenge.method === adapter.method ? adapter.method : null
      if (!offer || !method) continue
      const expiresAt = challenge.expires
        ? Date.parse(challenge.expires)
        : issuedAt + getChallengeTtlSeconds(env) * 1000
      logStage(
        'CHALLENGE',
        `issued id=${endpoint.id} challenge=${challenge.id} method=${method} route=${matchedRoute.path} amount=${offer.amount}`,
      )
      pending.push({
        id: challenge.id,
        state: createChallengeState({
          chargeRequest: offer,
          endpoint,
          expiresAt,
          issuedAt,
          paymentMethod: method,
          routePath: matchedRoute.path,
        }),
      })
    }
    if (pending.length === 0) {
      return result.challenge
    }
    try {
      await Promise.all(pending.map((entry) => storeChallenge(env, entry.id, entry.state)))
    } catch (error) {
      logError('CHALLENGE', `store failed id=${endpoint.id} error=${formatError(error)}`)
      return jsonResponse({ error: 'payment service temporarily unavailable' }, 503, {
        'retry-after': '5',
      })
    }
    return result.challenge
  }

  const txid = state.txid
  const challengeId = state.challengeId
  // usdcbase verification sets `state.txid`; otherwise this is a Tempo credential mppx accepted.
  const isTempoCredential = txid === undefined && tempo !== null
  const tempoPayment = isTempoCredential ? (state.tempo ?? {}) : undefined
  if (isTempoCredential && !state.tempoSettledNow) {
    // mppx recovers the receipt of an already settled credential (GET / body-bound requests) and
    // answers 200 although the inner broadcast rejected the replay. The payment was already
    // delivered (or refund-recorded) by the request that settled it: never forward or refund again.
    logWarn('REPLAY', `tempo credential already used id=${endpoint.id} challenge=${state.tempo?.challengeId ?? 'unknown'}`)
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

  /** Tempo funds already moved: nothing can be released, so the owner owes the payer a refund. */
  const refundOwed = async (response: Response, upstreamStatus: number | 'network') => {
    response.headers.set(PAYMENT_STATUS_HEADER, 'refund-owed')
    const final = result.withReceipt(response)
    await recordTempoRefund(env, endpoint, {
      challengeId: tempoPayment?.challengeId,
      charge: tempo!.charge,
      payer: tempoPayment?.payer,
      reference: tempoPayment?.reference ?? readReceiptReference(final),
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
    if (tempoPayment !== undefined) {
      return refundOwed(
        jsonResponse(
          { error: 'upstream unavailable', payment: 'refund-owed' },
          502,
        ),
        'network',
      )
    }
    await release(env, endpoint, txid, challengeId)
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
    if (tempoPayment !== undefined) {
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
    await release(env, endpoint, txid, challengeId)
    sanitized.headers.set(PAYMENT_STATUS_HEADER, 'released')
    return sanitized
  }

  logSuccess(
    'RESPONSE',
    `status=${upstreamResponse.status} id=${endpoint.id} route=${matchedRoute.path} payment=consumed upstream=${redactUrl(upstreamUrl)}`,
  )
  const bookkeeping = consume(env, endpoint, txid)
  if (waitUntil) {
    waitUntil(bookkeeping)
  } else {
    await bookkeeping
  }
  sanitized.headers.set(PAYMENT_STATUS_HEADER, 'consumed')
  return result.withReceipt(sanitized)
}

async function recordTempoRefund(
  env: Bindings,
  endpoint: PimpEndpoint,
  details: {
    challengeId?: string
    charge: PaymentCharge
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
  txid: string | undefined,
  challengeId: string | undefined,
) {
  try {
    if (txid && challengeId) {
      await releaseTxid(env, txid, challengeId)
    }
    await incrementReleasedCalls(env, endpoint.id)
  } catch (error) {
    logError('RELEASE', `failed id=${endpoint.id} error=${formatError(error)}`)
  }
}

async function consume(env: Bindings, endpoint: PimpEndpoint, txid: string | undefined) {
  try {
    if (txid) {
      await finalizeTxid(env, txid)
    }
  } catch (error) {
    logError('FINALIZE', `failed id=${endpoint.id} error=${formatError(error)}`)
  }
  try {
    await incrementPaidCalls(env, endpoint.id)
  } catch (error) {
    logError('COUNTER', `failed id=${endpoint.id} error=${formatError(error)}`)
  }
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
  endpoint: Pick<PimpEndpoint, 'id' | 'payment'>
  expiresAt: number
  issuedAt: number
  paymentMethod?: ChallengeMethodId
  routePath: string
}): ChallengeState {
  const { chargeRequest, endpoint, expiresAt, issuedAt, routePath } = parameters
  return {
    endpointId: endpoint.id,
    expiresAt,
    issuedAt,
    routePath,
    paymentMethod: parameters.paymentMethod ?? endpoint.payment.method,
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
