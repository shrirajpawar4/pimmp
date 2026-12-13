import { Challenge } from 'mppx'

import { parseOptionalPositiveInteger } from './config.js'
import { describeQuery, logError, logStage, logSuccess, logWarn, redactUrl } from './log.js'
import { getPaymentAdapter } from './payments/index.js'
import { matchRoutePrice, normalizeRoutePath, validateOriginUrl } from './registry.js'
import {
  checkRateLimit,
  finalizeTxid,
  getChallengeRateLimit,
  getChallengeTtlSeconds,
  incrementPaidCalls,
  incrementReleasedCalls,
  releaseTxid,
  storeChallenge,
} from './replay.js'
import type { Bindings, ChallengeState, PaymentCharge, PimpEndpoint } from './types.js'
import { createPaymentHandler } from './mpp.js'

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
) {
  if ((endpoint.payment as { method: string }).method !== 'usdc-base') {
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
  const { mppx, state } = createPaymentHandler(env, endpoint, url.host)
  const result = await mppx.charge(chargeRequest)(request)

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

    const challenge = Challenge.fromResponse(result.challenge)
    const issuedAt = Date.now()
    const expiresAt = challenge.expires
      ? Date.parse(challenge.expires)
      : issuedAt + getChallengeTtlSeconds(env) * 1000
    logStage(
      'CHALLENGE',
      `issued id=${endpoint.id} challenge=${challenge.id} route=${matchedRoute.path} amount=${matchedRoute.priceAtomic}`,
    )
    try {
      await storeChallenge(
        env,
        challenge.id,
        createChallengeState({
          chargeRequest: adapter.serializeChargeRequest(chargeRequest),
          endpoint,
          expiresAt,
          issuedAt,
          routePath: matchedRoute.path,
        }),
      )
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

  let upstreamResponse: Response
  try {
    upstreamResponse = await fetch(new Request(upstreamUrl, proxyInit))
  } catch (error) {
    logError(
      'RESPONSE',
      `upstream failed id=${endpoint.id} timedOut=${signal.aborted} error=${formatError(error)}`,
    )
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
  routePath: string
}): ChallengeState {
  const { chargeRequest, endpoint, expiresAt, issuedAt, routePath } = parameters
  return {
    endpointId: endpoint.id,
    expiresAt,
    issuedAt,
    routePath,
    paymentMethod: endpoint.payment.method,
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
