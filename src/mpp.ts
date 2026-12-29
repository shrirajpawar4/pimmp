import { Credential } from 'mppx'
import { Mppx } from 'mppx/server'
import { sha256 } from 'viem'

import { getActivePaymentEntries, getPaymentAdapter } from './payments/index.js'
import type {
  PaymentHandlerDeps,
  PaymentOffer,
  PaymentRequestState,
} from './payments/types.js'
import { getChallengeTtlSeconds } from './replay.js'
import type { Bindings, MatchedRoute, PimpEndpoint } from './types.js'

export { getTempoBackend } from './tempo-store.js'
export type { PaymentHandlerDeps, PaymentRequestState } from './payments/types.js'

export type PaymentResult =
  | { challenge: Response; status: 402 }
  | { challenge?: unknown; status: 200; withReceipt: (response: Response) => Response }

export type PreparedCharge = {
  handler: (request: Request) => Promise<PaymentResult>
  /** One per active entry, in the endpoint's configured order. */
  offers: PaymentOffer[]
}

export function createPaymentHandler(
  env: Bindings,
  endpoint: PimpEndpoint,
  realm: string,
  deps: PaymentHandlerDeps = {},
) {
  const state: PaymentRequestState = {}
  const active = getActivePaymentEntries(env, endpoint)
  if (active.length === 0) {
    throw new Error(`endpoint ${endpoint.id} has no active payment method`)
  }
  const methods = active.map(({ adapter, entry }) =>
    adapter.createServerMethod({ deps, endpoint, entry, env, state }),
  )
  const mppx = Mppx.create({
    methods: methods as never,
    realm,
    secretKey: resolveChallengeSecret(env.PIMP_SECRET),
  }) as unknown as Record<
    string,
    (options: Record<string, unknown>) => (request: Request) => Promise<PaymentResult>
  > & {
    compose(...entries: [string, unknown][]): (request: Request) => Promise<PaymentResult>
  }

  /** Builds the request handler for every active offer: one method alone, or several composed in one 402. */
  function charge({ matchedRoute }: { matchedRoute: MatchedRoute }): PreparedCharge {
    // mppx's own expiry must equal the lifetime of our stored challenge state, otherwise a
    // credential could be accepted by mppx after our state is gone (or the reverse).
    const expires = new Date(Date.now() + getChallengeTtlSeconds(env) * 1000).toISOString()
    const offers = active.map(({ adapter, entry }) =>
      adapter.buildOffer({ endpoint, entry, env, matchedRoute }),
    )
    const key = (offer: PaymentOffer) => `${offer.method}/${offer.intent}`
    const [only] = offers
    if (offers.length === 1 && only) {
      // compose() rebuilds the 402 (headers, unmatched-credential dispatch): keep the single-method handler.
      return { handler: mppx[key(only)]!({ ...only.mppxRequest, expires }), offers }
    }
    return {
      handler: mppx.compose(
        ...offers.map((offer) => [key(offer), { ...offer.mppxRequest, expires }] as [string, unknown]),
      ),
      offers,
    }
  }

  return { charge, state }
}

/**
 * @internal Which offer a 200 belongs to. Hooks set `verifiedMethod`; mppx's expired-credential replay
 * recovery answers 200 without calling them, so fall back to the credential's method, but only for
 * adapters that declare `isRecoveredReplay` (they will answer 409). Otherwise null: fail closed.
 */
export function resolveVerifiedOffer(
  request: Request,
  state: PaymentRequestState,
  offers: PaymentOffer[],
): PaymentOffer | null {
  if (state.verifiedMethod) {
    return offers.find((offer) => offer.method === state.verifiedMethod) ?? null
  }
  const header = request.headers.get('authorization')
  if (!header) return null
  try {
    const method = Credential.deserialize(header).challenge.method
    const offer = offers.find((candidate) => candidate.method === method)
    return offer && getPaymentAdapter(offer.method).isRecoveredReplay ? offer : null
  } catch {
    return null
  }
}

const MIN_SECRET_BYTES = 32

/**
 * mppx refuses challenge HMAC keys shorter than 32 bytes. Secrets that already meet the minimum
 * are used unchanged (challenge ids stay stable); shorter legacy secrets are stretched with
 * SHA-256 so the gateway keeps working. Prefer `openssl rand -base64 32`.
 */
export function resolveChallengeSecret(secret: string) {
  const bytes = new TextEncoder().encode(secret)
  return bytes.length >= MIN_SECRET_BYTES ? secret : sha256(bytes)
}

