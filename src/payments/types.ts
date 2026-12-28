import type { Method } from 'mppx'
import type { z } from 'zod'

import type {
  Bindings,
  EndpointPaymentEntry,
  LegacyChallengeState,
  MatchedRoute,
  PaymentCharge,
  PaymentEntryFor,
  PaymentMethodId,
  PimpEndpoint,
  RegisterPaymentEntryInput,
} from '../types.js'
import type { TempoMethodFactory } from './tempo.js'
import type { X402SettleClient } from './x402-facilitator.js'

export type VerifyTransferResult = { error?: string; valid: boolean }

/** Set when a credential must be answered with something other than a new 402. */
export type PaymentRejection =
  | { kind: 'replayed' }
  | { kind: 'unavailable' }
  | {
      kind: 'settlement-unknown'
      /** `payer` is needed to look the authorization up on chain: `authorizationState(payer, nonce)`. */
      authorization: { nonce: string; payer: string; validBefore: string }
      reference?: string
    }

/** Per-request facts written by the method that verified the credential. */
export type PaymentRequestState = {
  /** Set by the method whose credential passed our pre-settlement checks. */
  verifiedMethod?: PaymentMethodId
  challengeId?: string
  /** txid-claim methods: normalized (lowercase) txid claimed under `spent:`. */
  txid?: string
  /** settle-at-verify methods: payer and on-chain reference from the settlement. */
  payer?: string
  reference?: string
  /** True only when THIS request completed a new settlement (vs mppx replay recovery). */
  settledNow?: boolean
  rejection?: PaymentRejection
}

/** Test seams. */
export type PaymentHandlerDeps = {
  createTempoMethod?: TempoMethodFactory
  x402Client?: X402SettleClient
}

export type PaymentOffer = {
  method: PaymentMethodId
  intent: 'charge'
  /** Route options handed to mppx (before `expires` is added). */
  mppxRequest: Record<string, unknown>
  /** Persisted as ChallengeState.chargeRequest; also the amount source for refund records. */
  storedCharge: PaymentCharge
}

/** What happens when settlement succeeded but the upstream did not deliver. */
export type UndeliveredPolicy = 'release' | 'refund'

export type PaymentEntryContext = { endpoint: PimpEndpoint; entry: EndpointPaymentEntry; env: Bindings }

export type PaymentMethodAdapter<M extends PaymentMethodId = PaymentMethodId> = {
  readonly method: M
  readonly intent: 'charge'
  /** release: undo the claim so the same credential can be resent; refund: funds moved, record refund-owed. */
  readonly undelivered: UndeliveredPolicy
  isEnabled(env: Bindings): boolean
  /** One `/.well-known/payment` `methods[]` entry (key order is wire-visible). */
  discovery(env: Bindings): Record<string, unknown>
  registration: {
    /** zod object discriminated on `method` (literal or enum incl. aliases). */
    inputSchema: z.ZodObject
    /** Throws Error with a user-facing message. `defaultRecipient` fills an omitted recipient. */
    normalize(input: RegisterPaymentEntryInput, ctx: { defaultRecipient?: string }): PaymentEntryFor<M>
  }
  createServerMethod(
    ctx: PaymentEntryContext & { deps: PaymentHandlerDeps; state: PaymentRequestState },
  ): Method.AnyServer
  buildOffer(ctx: PaymentEntryContext & { matchedRoute: MatchedRoute }): PaymentOffer
  /** Settle-at-verify methods: true when mppx answered 200 from replay recovery, not a new settlement. */
  isRecoveredReplay?(state: PaymentRequestState): boolean
  /** release policy: undo this request's claim. */
  releaseClaim?(env: Bindings, state: PaymentRequestState): Promise<void>
  /** after consumed delivery. */
  finalizeClaim?(env: Bindings, state: PaymentRequestState): Promise<void>
}

/** Methods verified by the txid-claim pipeline in src/payment.ts (usdcbase). */
export type TxidPaymentAdapter<M extends PaymentMethodId = PaymentMethodId> = PaymentMethodAdapter<M> & {
  buildChargeRequest(
    endpoint: Pick<PimpEndpoint, 'id' | 'payments'>,
    matchedRoute: MatchedRoute,
    env?: Pick<Bindings, 'USDC_BASE_REFERENCE_MODE'>,
  ): PaymentCharge
  serializeChargeRequest(request: PaymentCharge): PaymentCharge
  matchesStoredChargeRequest(stored: PaymentCharge, request: PaymentCharge): boolean
  /** Charge snapshot for challenge states written before `paymentMethod` existed; null if unsupported. */
  storedChargeFromLegacyState?(
    challenge: LegacyChallengeState,
    endpoint: Pick<PimpEndpoint, 'id' | 'payments'>,
  ): PaymentCharge | null
  verifyTransfer(parameters: {
    challengeId: string
    env: Bindings
    notBefore?: number
    request: PaymentCharge
    txid: string
  }): Promise<VerifyTransferResult>
}

/** Narrowing helper used inside adapters. */
export function assertEntry<M extends PaymentMethodId>(
  entry: EndpointPaymentEntry,
  method: M,
): asserts entry is PaymentEntryFor<M> {
  if (entry.method !== method) throw new Error(`expected ${method} payment entry, got ${entry.method}`)
}
