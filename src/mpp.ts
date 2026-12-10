import { Mppx } from 'mppx/server'

import { getPaymentAdapter } from './payments/index.js'
import { validateAndConsumePayment } from './payment.js'
import type { Bindings, PimpEndpoint } from './types.js'

export type PaymentRequestState = {
  /** Set to the normalized (lowercase) txid once verification succeeded and the txid was claimed. */
  challengeId?: string
  txid?: string
}

export function createPaymentHandler(env: Bindings, endpoint: PimpEndpoint, realm: string) {
  const adapter = getPaymentAdapter(endpoint.payment.method)
  const state: PaymentRequestState = {}
  const mppx = Mppx.create({
    methods: [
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
      }),
    ],
    realm,
    secretKey: env.PIMP_SECRET,
  })
  return { mppx, state }
}
