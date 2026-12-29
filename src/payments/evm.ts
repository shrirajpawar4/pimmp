import { Errors, type Method } from 'mppx'
import { evm } from 'mppx/server'
import { formatUnits, getAddress, isAddress, keccak256, stringToBytes } from 'viem'
import { z } from 'zod'

import { logError } from '../log.js'
import {
  claimTxid,
  getChallenge,
  getChallengeTtlSeconds,
  getSpentTtlSeconds,
  releaseTxid,
} from '../replay.js'
import type { PaymentCharge } from '../types.js'
import { type PaymentMethodAdapter, assertEntry } from './types.js'
import {
  type SettlementOutcome,
  createX402SettleClient,
  getX402Config,
  isX402Enabled,
} from './x402-facilitator.js'

/**
 * x402 `exact` on Base USDC, served by mppx's `evm` method. mppx offers it in two forms (a native
 * MPP `evm` challenge and an x402 `PAYMENT-REQUIRED`) and accepts either credential. The payer
 * only signs an EIP-3009 authorization; settlement happens here, BEFORE the upstream is called.
 */
export const EVM_METHOD = 'evm'
const USDC_DECIMALS = 6
/** The replay claim must still exist when the authorization stops being redeemable. */
const CLAIM_MARGIN_SECONDS = 60

function getAsset(chainId: 8453 | 84532) {
  return chainId === 8453 ? evm.assets.base.USDC : evm.assets.baseSepolia.USDC
}

type EvmAuthorization = {
  from: string
  nonce: string
  validBefore: string
}

export const evmAdapter: PaymentMethodAdapter<'evm'> = {
  method: EVM_METHOD,
  intent: 'charge',
  undelivered: 'refund',
  isEnabled: isX402Enabled,
  discovery(env) {
    const config = getX402Config(env)
    return {
      intent: 'charge',
      method: EVM_METHOD,
      network: config.network === 'mainnet' ? 'base' : 'base-sepolia',
      chainId: config.chainId,
      token: getAsset(config.chainId).address,
      protocols: ['mpp', 'x402'],
      x402: {
        version: 2,
        scheme: 'exact',
        network: `eip155:${config.chainId}`,
        paymentFlow: 'upfront',
      },
      optIn: true,
    }
  },
  registration: {
    inputSchema: z.object({
      method: z.enum(['evm', 'x402']),
      recipient: z.string().optional(),
    }),
    normalize(input, { defaultRecipient }) {
      if (input.method !== 'evm' && input.method !== 'x402') {
        throw new Error(`expected x402 payment input, got ${input.method}`)
      }
      const recipient = input.recipient ?? defaultRecipient
      if (typeof recipient !== 'string' || !isAddress(recipient, { strict: false })) {
        throw new Error('x402.recipient must be a valid EVM address')
      }
      return { method: EVM_METHOD, recipient: getAddress(recipient) }
    },
  },
  buildOffer({ endpoint, entry, env, matchedRoute }) {
    assertEntry(entry, 'evm')
    const config = getX402Config(env)
    const description = `Proxy access for ${endpoint.id}${matchedRoute.path}`
    const storedCharge: PaymentCharge = {
      amount: matchedRoute.priceAtomic,
      currency: getAsset(config.chainId).address,
      recipient: getAddress(entry.recipient),
      description,
      methodDetails: { chainId: config.chainId },
    }
    return {
      method: EVM_METHOD,
      intent: 'charge',
      // mppx takes the human-readable amount.
      mppxRequest: {
        amount: formatUnits(BigInt(matchedRoute.priceAtomic), USDC_DECIMALS),
        description,
      },
      storedCharge,
    }
  },
  createServerMethod({ deps, endpoint, entry, env, state }) {
    assertEntry(entry, 'evm')
    const config = getX402Config(env)
    const asset = getAsset(config.chainId)
    const client = deps.x402Client ?? createX402SettleClient(config)
    let outcome: SettlementOutcome | undefined
    const [method] = evm({
      currency: asset,
      recipient: entry.recipient as `0x${string}`,
      x402: {
        extra: { paymentFlow: 'upfront' },
        maxTimeoutSeconds: getChallengeTtlSeconds(env),
        facilitator: {
          // `upfront` has no /verify step. mppx has already checked signature, amount, recipient
          // and time window locally, and /settle verifies again.
          async verify() {
            return { isValid: true }
          },
          async settle(payload, requirements) {
            outcome = await client.settle(payload, requirements)
            if (outcome.kind === 'settled') return outcome.response
            if (outcome.kind === 'rejected') {
              return {
                success: false,
                errorReason: outcome.reason,
                network: requirements.network,
                transaction: '',
              }
            }
            throw new Error(`x402 settlement ${outcome.kind}`)
          },
        },
      },
    })

    const originalBroadcast = method.broadcast
    if (!originalBroadcast) throw new Error('mppx evm method has no broadcast hook')
    type BroadcastParameters = Parameters<typeof originalBroadcast>[0]

    const run = async (parameters: BroadcastParameters) => {
      const { challenge } = parameters.credential
      const payload = parameters.credential.payload as EvmAuthorization

      // Native MPP credentials answer a challenge we issued and stored: their nonce is its hash
      // (mppx enforces it). x402 credentials carry no challenge id; mppx has checked their terms
      // against the requirements recomputed from the current endpoint record.
      const challengeHash = keccak256(
        stringToBytes(JSON.stringify([challenge.id, challenge.realm])),
      )
      if (payload.nonce.toLowerCase() === challengeHash.toLowerCase()) {
        let stored
        try {
          stored = await getChallenge(env, challenge.id)
        } catch (error) {
          state.rejection = { kind: 'unavailable' }
          throw error
        }
        if (
          !stored ||
          !('paymentMethod' in stored) ||
          stored.paymentMethod !== EVM_METHOD ||
          stored.endpointId !== endpoint.id ||
          stored.expiresAt < Date.now()
        ) {
          throw new Errors.VerificationFailedError({
            reason: 'challenge not found, expired or not an evm challenge',
          })
        }
      }

      const lifetime = BigInt(payload.validBefore) - BigInt(Math.floor(Date.now() / 1000))
      if (lifetime > BigInt(getSpentTtlSeconds(env) - CLAIM_MARGIN_SECONDS)) {
        throw new Errors.VerificationFailedError({
          reason: 'authorization validBefore is too far in the future',
        })
      }

      // One atomic claim per authorization, taken before any funds can move.
      const key =
        `evm:${config.chainId}:${asset.address}:${payload.from}:${payload.nonce}`.toLowerCase()
      let claimed: boolean
      try {
        claimed = await claimTxid(env, key, challenge.id)
      } catch (error) {
        state.rejection = { kind: 'unavailable' }
        throw error
      }
      if (!claimed) {
        state.rejection = { kind: 'replayed' }
        throw new Errors.VerificationFailedError({ reason: 'authorization already used' })
      }

      try {
        const receipt = await originalBroadcast(parameters)
        state.verifiedMethod = EVM_METHOD
        state.challengeId = challenge.id
        state.payer = getAddress(payload.from)
        state.reference = receipt.reference
        state.settledNow = true
        // The `pending:` claim stays in place: it blocks reuse and needs no finalize step.
        return receipt
      } catch (error) {
        if (outcome?.kind === 'rejected' || outcome?.kind === 'unavailable') {
          // Nothing moved, so the authorization may be used again.
          if (outcome.kind === 'unavailable') state.rejection = { kind: 'unavailable' }
          try {
            await releaseTxid(env, key, challenge.id)
          } catch (releaseError) {
            logError(
              'RELEASE',
              `failed id=${endpoint.id} error=${releaseError instanceof Error ? releaseError.message : String(releaseError)}`,
            )
          }
        } else if (outcome?.kind === 'used') {
          state.rejection = { kind: 'replayed' }
        } else {
          // Funds may have moved: keep the claim and never ask for a new payment.
          const reference = outcome?.kind === 'unknown' ? outcome.transaction : undefined
          state.rejection = {
            kind: 'settlement-unknown',
            authorization: {
              nonce: payload.nonce,
              payer: getAddress(payload.from),
              validBefore: payload.validBefore,
            },
            ...(reference ? { reference } : {}),
          }
        }
        throw error
      }
    }

    // `compose` calls the handler twice when a credential fails; both calls must share one
    // settlement attempt.
    let attempt: ReturnType<typeof run> | undefined
    return {
      ...method,
      broadcast: (parameters: BroadcastParameters) => (attempt ??= run(parameters)),
    } as Method.AnyServer
  },
}
