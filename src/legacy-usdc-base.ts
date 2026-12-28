import { Credential, Receipt } from 'mppx'

import { validateAndConsumePayment } from './payment.js'
import { getChallenge } from './replay.js'
import { logWarn } from './log.js'
import { getPaymentEntry } from './payments/index.js'
import { usdcBaseAdapter } from './payments/usdc-base.js'
import { LEGACY_USDC_BASE_METHOD, type Bindings, type PimpEndpoint } from './types.js'

/**
 * TRANSITION SHIM for the `usdc-base` -> `usdcbase` wire rename.
 * REMOVE AFTER 2027-01-31 (challenges issued before the rename have long expired by then).
 *
 * mppx 0.22 rejects hyphenated method ids, so credentials answering a challenge that was issued
 * as `method="usdc-base"` can no longer go through `Mppx`. Such a credential is accepted here
 * only if the challenge id exists in our own Redis challenge store (server-authored state,
 * checked for endpoint, route, expiry and exact payment details by `validateAndConsumePayment`),
 * the transfer verifies on-chain against that stored state, and the txid claim succeeds.
 * Everything downstream (delivery, release/consume, receipt) matches the normal usdcbase path.
 */
export type LegacyUsdcBaseAcceptance = {
  challengeId: string
  txid: string
  withReceipt: (response: Response) => Response
}

export function readLegacyUsdcBaseCredential(request: Request) {
  const header = request.headers.get('authorization')
  if (!header || !/^payment\s/i.test(header)) return null
  try {
    const credential = Credential.deserialize(header)
    if (credential.challenge.method !== LEGACY_USDC_BASE_METHOD) return null
    return credential
  } catch {
    return null
  }
}

/**
 * Returns null when the request carries no legacy credential or the credential is not valid;
 * the caller then falls through to the normal handler, which answers with a fresh 402.
 */
export async function acceptLegacyUsdcBaseCredential(
  request: Request,
  env: Bindings,
  endpoint: PimpEndpoint,
  routePath: string,
): Promise<LegacyUsdcBaseAcceptance | null> {
  const credential = readLegacyUsdcBaseCredential(request)
  if (!credential) return null
  if (!getPaymentEntry(endpoint, 'usdcbase')) return null
  const txid = (credential.payload as { txid?: unknown }).txid
  if (typeof txid !== 'string') return null

  const challengeId = credential.challenge.id
  // No HMAC binds this credential to the request, so the stored route must be the requested one:
  // otherwise a quote for a cheap route would buy a dearer one.
  const stored = await getChallenge(env, challengeId)
  if (stored && stored.routePath !== routePath) {
    logWarn('LEGACY', `rejected usdc-base credential id=${endpoint.id} challenge=${challengeId} error=challenge route mismatch`)
    return null
  }
  const result = await validateAndConsumePayment({
    adapter: usdcBaseAdapter,
    challengeId,
    endpoint,
    env,
    txid,
  })
  if (!result.valid) {
    logWarn('LEGACY', `rejected usdc-base credential id=${endpoint.id} challenge=${challengeId} error=${result.error}`)
    return null
  }
  const receipt = Receipt.from({
    method: LEGACY_USDC_BASE_METHOD,
    reference: result.txid,
    status: 'success',
    timestamp: new Date().toISOString(),
  })
  return {
    challengeId,
    txid: result.txid,
    withReceipt(response) {
      const headers = new Headers(response.headers)
      headers.set('payment-receipt', Receipt.serialize(receipt))
      headers.set('cache-control', 'private')
      return new Response(response.body, {
        headers,
        status: response.status,
        statusText: response.statusText,
      })
    },
  }
}
