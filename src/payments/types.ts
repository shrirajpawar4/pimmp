import type { Bindings, MatchedRoute, PaymentCharge, PimpEndpoint, PaymentMethodId } from '../types.js'

export type VerifyTransferResult = {
  error?: string
  valid: boolean
}

export type CreateServerMethodVerifyFn = (parameters: {
  challengeId: string
  request: PaymentCharge
  txid: string
}) => Promise<{ txid: string; valid: boolean }>

export type PaymentMethodAdapter = {
  method: PaymentMethodId
  createServerMethod(env: Bindings, verifyTransfer: CreateServerMethodVerifyFn): unknown
  buildChargeRequest(
    endpoint: PimpEndpoint,
    matchedRoute: MatchedRoute,
    env?: Pick<Bindings, 'USDC_BASE_REFERENCE_MODE'>,
  ): PaymentCharge
  serializeChargeRequest(request: PaymentCharge): PaymentCharge
  matchesStoredChargeRequest(stored: PaymentCharge, request: PaymentCharge): boolean
  verifyTransfer(parameters: {
    challengeId: string
    env: Bindings
    /** Unix seconds; transfers mined before this are rejected. */
    notBefore?: number
    request: PaymentCharge
    txid: string
  }): Promise<VerifyTransferResult>
}
