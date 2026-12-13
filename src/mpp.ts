import { Mppx } from 'mppx/server'
import { sha256 } from 'viem'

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
    secretKey: resolveChallengeSecret(env.PIMP_SECRET),
  })
  return { mppx, state }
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
