/**
 * Applies pause, delete and price changes to paid requests. A `usdcbase` buyer pays on chain
 * before retrying, so a price quoted before a change is honoured until the quote expires.
 */
import { Credential } from 'mppx'

import type { ResolvedEndpoint } from './managed.js'
import type { PaymentHandlerDeps } from './payments/types.js'
import { getPaymentEntry } from './payments/index.js'
import { handleProxyRequest } from './proxy.js'
import { matchRoutePrice, normalizeRoutePath } from './routes.js'
import {
  LEGACY_USDC_BASE_METHOD,
  type Bindings,
  type PimpEndpoint,
  type PreviousPricing,
  type Pricing,
} from './types.js'

const PAYMENT_REQUEST_HEADERS = ['authorization', 'payment-signature', 'payment-authorization', 'x-payment']

export async function handleEndpointRequest(
  request: Request,
  env: Bindings,
  resolved: ResolvedEndpoint,
  suffix: string,
  waitUntil?: (promise: Promise<unknown>) => void,
  deps: PaymentHandlerDeps = {},
): Promise<Response> {
  const view = resolved.status === 'deleted' ? resolved.drain : resolved
  if (!view) return lifecycleResponse('deleted')
  const { endpoint } = view
  const forward = (target: PimpEndpoint, onChallenge?: () => Response | Promise<Response>) =>
    handleProxyRequest(request, env, target, suffix, waitUntil, deps, { onChallenge })

  // Only a selector: mppx and validateAndConsumePayment still check the credential.
  const quoted = readQuote(request)
  const match = quoted === null ? null : findQuotedPricing(endpoint, view.previousPricing, suffix, quoted)

  if (resolved.status === 'active') {
    const restricted = match && !match.current ? restrict(endpoint, match) : null
    if (!restricted) return forward(endpoint)
    // An old quote must never produce another quote at the old price or recipient.
    return forward(restricted, () =>
      handleProxyRequest(withoutPayment(request), env, endpoint, suffix, waitUntil, deps),
    )
  }

  const status = resolved.status
  const restricted = match ? restrict(endpoint, match) : null
  if (!restricted) return lifecycleResponse(status)
  return forward(restricted, () => lifecycleResponse(status))
}

type Quote = { amount: string; recipient?: string }

/** The amount and recipient in a `usdcbase` credential, or null. */
function readQuote(request: Request): Quote | null {
  const header = request.headers.get('authorization')
  if (!header) return null
  try {
    const payment = Credential.extractPaymentScheme(header)
    if (!payment) return null
    const { method, request: quote } = Credential.deserialize(payment).challenge
    if (method !== 'usdcbase' && method !== LEGACY_USDC_BASE_METHOD) return null
    const { amount, recipient } = quote as { amount?: unknown; recipient?: unknown }
    if (typeof amount !== 'string') return null
    return { amount, ...(typeof recipient === 'string' ? { recipient } : {}) }
  } catch {
    return null
  }
}

type QuotedTerms = { current: boolean; pricing: Pricing; recipient?: string }

/** The first terms, current before previous, that ask what was quoted for this path. */
function findQuotedPricing(
  endpoint: PimpEndpoint,
  previous: PreviousPricing[],
  suffix: string,
  quoted: Quote,
): QuotedTerms | null {
  const now = Date.now()
  const recipient = getPaymentEntry(endpoint, 'usdcbase')?.recipient
  const views: QuotedTerms[] = [
    { current: true, pricing: endpoint, recipient },
    ...previous
      .filter((pricing) => pricing.until > now)
      .map((pricing) => ({ current: false, pricing, recipient: pricing.payTo ?? recipient })),
  ]
  const samePayee = (view: QuotedTerms) =>
    quoted.recipient === undefined || view.recipient?.toLowerCase() === quoted.recipient.toLowerCase()
  try {
    const path = normalizeRoutePath(suffix || '/')
    return (
      views.find(
        (view) =>
          samePayee(view) &&
          matchRoutePrice({ ...endpoint, ...priceFields(view.pricing) }, path)?.priceAtomic === quoted.amount,
      ) ?? null
    )
  } catch {
    // Unusable path: the proxy answers it as it always has.
    return null
  }
}

/** The endpoint as it was quoted then, offering `usdcbase` alone so nothing else can settle. */
function restrict(endpoint: PimpEndpoint, { pricing, recipient }: QuotedTerms): PimpEndpoint | null {
  const usdc = getPaymentEntry(endpoint, 'usdcbase')
  return usdc
    ? { ...endpoint, ...priceFields(pricing), payments: [{ ...usdc, recipient: recipient ?? usdc.recipient }] }
    : null
}

function priceFields({ priceAtomic, routePricesAtomic }: Pricing) {
  return { priceAtomic, routePricesAtomic }
}

function withoutPayment(request: Request) {
  const headers = new Headers(request.headers)
  for (const name of PAYMENT_REQUEST_HEADERS) headers.delete(name)
  return new Request(request.url, { method: request.method, headers })
}

function lifecycleResponse(status: 'paused' | 'deleted') {
  return new Response(
    JSON.stringify({ error: status === 'paused' ? 'endpoint paused' : 'endpoint deleted' }),
    { status: status === 'paused' ? 503 : 410, headers: { 'content-type': 'application/json' } },
  )
}
