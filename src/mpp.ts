import type { Method } from 'mppx'
import { Mppx } from 'mppx/server'
import { sha256 } from 'viem'

import { validateAndConsumePayment } from './payment.js'
import { getPaymentAdapter } from './payments/index.js'
import {
  type TempoConfig,
  type TempoMethodFactory,
  type TempoRouteOptions,
  buildTempoCharge,
  createTempoServerMethod,
  getTempoConfig,
  getTempoOfferRecipient,
} from './payments/tempo.js'
import { getChallenge, getChallengeTtlSeconds, getRedis } from './replay.js'
import { createTempoReplayStore } from './tempo-store.js'
import type { Bindings, MatchedRoute, PaymentCharge, PimpEndpoint } from './types.js'

export type PaymentRequestState = {
  /** Set to the normalized (lowercase) txid once verification succeeded and the txid was claimed. */
  challengeId?: string
  txid?: string
  /** Set once mppx has broadcast and confirmed a Tempo charge for this request. */
  tempo?: { challengeId?: string; payer?: string; reference?: string }
  /**
   * True only when THIS request completed a new Tempo settlement. mppx answers a re-sent
   * credential with the recovered receipt (200) without settling again; that must not deliver.
   */
  tempoSettledNow?: boolean
}

export type PaymentHandlerDeps = {
  /** Test seam: replaces the real mppx tempo method (which talks to Tempo RPC). */
  createTempoMethod?: TempoMethodFactory
}

export type PaymentResult =
  | { challenge: Response; status: 402 }
  | { challenge?: unknown; status: 200; withReceipt: (response: Response) => Response }

export type TempoOffer = {
  charge: PaymentCharge
  config: TempoConfig
  route: TempoRouteOptions
}

export function createPaymentHandler(
  env: Bindings,
  endpoint: PimpEndpoint,
  realm: string,
  deps: PaymentHandlerDeps = {},
) {
  const adapter = getPaymentAdapter(endpoint.payment.method)
  const state: PaymentRequestState = {}
  const methods: Method.AnyServer[] = [
    adapter.createServerMethod(env, async ({ challengeId, txid }) => {
      const result = await validateAndConsumePayment({
        challengeId,
        endpoint,
        env,
        txid,
      })
      if (!result.valid) {
        return { txid, valid: false }
      }
      state.challengeId = challengeId
      state.txid = result.txid
      return { txid: result.txid, valid: true }
    }) as Method.AnyServer,
  ]

  const tempoRecipient = getTempoOfferRecipient(env, endpoint)
  const tempoConfig = tempoRecipient ? getTempoConfig(env) : null
  if (tempoRecipient && tempoConfig) {
    const createTempoMethod = deps.createTempoMethod ?? createTempoServerMethod
    methods.push(
      createTempoMethod({
        config: tempoConfig,
        hooks: {
          async assertChallenge(challengeId) {
            const challenge = await getChallenge(env, challengeId)
            if (
              !challenge ||
              !('paymentMethod' in challenge) ||
              challenge.paymentMethod !== 'tempo' ||
              challenge.endpointId !== endpoint.id ||
              challenge.expiresAt < Date.now()
            ) {
              throw new Error('challenge not found, expired or not a tempo challenge')
            }
            state.tempo = { ...state.tempo, challengeId }
          },
          onPaymentSuccess({ payer, reference }) {
            state.tempo = { ...state.tempo, payer, reference }
          },
          onSettled() {
            state.tempoSettledNow = true
          },
        },
        recipient: tempoRecipient,
        store: createTempoReplayStore(getTempoRedis(env)),
      }),
    )
  }

  const mppx = Mppx.create({
    methods: methods as never,
    realm,
    secretKey: resolveChallengeSecret(env.PIMP_SECRET),
  }) as unknown as {
    charge(options: PaymentCharge): (request: Request) => Promise<PaymentResult>
    compose(
      ...entries: [string, unknown][]
    ): (request: Request) => Promise<PaymentResult>
  }

  /** Builds the request handler: usdcbase alone, or usdcbase then tempo composed in one 402. */
  function charge(parameters: {
    matchedRoute: MatchedRoute
    usdcBaseRequest: PaymentCharge
  }): { handler: (request: Request) => Promise<PaymentResult>; tempo: TempoOffer | null } {
    // mppx's own expiry must equal the lifetime of our stored challenge state, otherwise a
    // credential could be accepted by mppx after our state is gone (or the reverse).
    const expires = new Date(Date.now() + getChallengeTtlSeconds(env) * 1000).toISOString()
    const usdcBaseRequest = { ...parameters.usdcBaseRequest, expires } as PaymentCharge
    if (!tempoRecipient || !tempoConfig) {
      return { handler: mppx.charge(usdcBaseRequest), tempo: null }
    }
    const built = buildTempoCharge(endpoint, parameters.matchedRoute, tempoConfig, tempoRecipient)
    return {
      handler: mppx.compose(
        ['usdcbase/charge', usdcBaseRequest],
        ['tempo/charge', { ...built.route, expires }],
      ),
      tempo: { charge: built.charge, config: tempoConfig, route: built.route },
    }
  }

  return { charge, state }
}

/** @internal exported for tests. */
export function getTempoRedis(env: Bindings) {
  const redis = getRedis(env)
  return {
    del: (...keys: string[]) => redis.del(...keys),
    eval: (script: string, keys: string[], args: string[]) => redis.eval(script, keys, args),
    get: (key: string) => redis.get(key),
    set: (key: string, value: string, options?: { nx?: boolean; px?: number; pxat?: number }) => {
      if (options?.nx && options.pxat) return redis.set(key, value, { nx: true, pxat: options.pxat })
      if (options?.px) return redis.set(key, value, { px: options.px })
      return redis.set(key, value)
    },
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

