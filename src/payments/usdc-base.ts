import {
  USDC_BASE_ADDRESS,
  USDC_BASE_CHAIN_ID,
  USDC_REFERENCE_STRATEGY,
  usdcBase,
  usdcBaseRequestSchema,
  verifyTransferWithRpc,
} from '@pimpp/usdc-base'
import type { Method } from 'mppx'
import { getAddress, isAddressEqual } from 'viem'
import { z } from 'zod'

import { parseOptionalPositiveInteger } from '../config.js'
import { validateAndConsumePayment } from '../payment.js'
import { finalizeTxid, releaseTxid } from '../replay.js'
import type {
  Bindings,
  MatchedRoute,
  PaymentCharge,
  UsdcBasePaymentEntry,
} from '../types.js'
import { type TxidPaymentAdapter, assertEntry } from './types.js'

function buildUsdcBaseCharge(
  endpointId: string,
  entry: UsdcBasePaymentEntry,
  matchedRoute: MatchedRoute,
  env?: Pick<Bindings, 'USDC_BASE_REFERENCE_MODE'>,
): PaymentCharge {
  return {
    amount: matchedRoute.priceAtomic,
    currency: entry.currency,
    recipient: entry.recipient,
    description: `Proxy access for ${endpointId}${matchedRoute.path}`,
    methodDetails: {
      chainId: entry.chainId,
      network: entry.network,
      token: entry.token,
      ...(env && getUsdcReferenceMode(env) === 'required'
        ? { referenceStrategy: USDC_REFERENCE_STRATEGY }
        : {}),
    },
  }
}

export const usdcBaseAdapter: TxidPaymentAdapter<'usdcbase'> = {
  method: 'usdcbase',
  intent: 'charge',
  undelivered: 'release',
  isEnabled: () => true,
  discovery: () => ({
    intent: 'charge',
    method: 'usdcbase',
    network: 'base',
    chainId: USDC_BASE_CHAIN_ID,
    token: USDC_BASE_ADDRESS,
  }),
  registration: {
    inputSchema: z.object({
      method: z.enum(['usdcbase', 'usdc-base']),
      recipient: z.string(),
      chainId: z.number().optional(),
      network: z.string().optional(),
      token: z.string().optional(),
    }),
    normalize(input) {
      if (input.method !== 'usdcbase' && input.method !== 'usdc-base') {
        throw new Error(`expected usdcbase payment input, got ${input.method}`)
      }
      if (input.network && input.network !== 'base') {
        throw new Error('usdcbase network must be base')
      }
      if (input.chainId && input.chainId !== USDC_BASE_CHAIN_ID) {
        throw new Error(`usdcbase chainId must be ${USDC_BASE_CHAIN_ID}`)
      }
      if (input.token && !addressesMatch(input.token, USDC_BASE_ADDRESS)) {
        throw new Error(`usdcbase token must be ${USDC_BASE_ADDRESS}`)
      }
      return createDefaultUsdcBasePayment(input.recipient)
    },
  },
  createServerMethod({ endpoint, env, state }) {
    return usdcBase({
      confirmationBlocks: getUsdcConfirmationBlocks(env),
      confirmationPollAttempts: getUsdcConfirmationPollAttempts(env),
      confirmationPollIntervalMs: getUsdcConfirmationPollIntervalMs(env),
      rpcUrl: env.BASE_RPC_URL,
      verifyTransfer: async ({ challengeId, txid }) => {
        const result = await validateAndConsumePayment({
          adapter: usdcBaseAdapter,
          challengeId,
          endpoint,
          env,
          txid,
        })
        if (!result.valid) {
          return { txid, valid: false }
        }
        state.verifiedMethod = 'usdcbase'
        state.challengeId = challengeId
        state.txid = result.txid
        return { txid: result.txid, valid: true }
      },
    }) as Method.AnyServer
  },
  buildOffer({ endpoint, entry, env, matchedRoute }) {
    assertEntry(entry, 'usdcbase')
    const charge = buildUsdcBaseCharge(endpoint.id, entry, matchedRoute, env)
    return {
      method: 'usdcbase',
      intent: 'charge',
      mppxRequest: charge,
      storedCharge: usdcBaseAdapter.serializeChargeRequest(charge),
    }
  },
  async releaseClaim(env, state) {
    if (state.txid && state.challengeId) {
      await releaseTxid(env, state.txid, state.challengeId)
    }
  },
  async finalizeClaim(env, state) {
    if (state.txid) {
      await finalizeTxid(env, state.txid)
    }
  },
  buildChargeRequest(endpoint, matchedRoute, env) {
    const entry = endpoint.payments.find((candidate) => candidate.method === 'usdcbase')
    if (!entry) {
      throw new Error('endpoint has no usdcbase payment entry')
    }
    return buildUsdcBaseCharge(endpoint.id, entry, matchedRoute, env)
  },
  storedChargeFromLegacyState(challenge, endpoint) {
    const entry = endpoint.payments.find((candidate) => candidate.method === 'usdcbase')
    if (!entry) return null
    return {
      amount: challenge.expectedAmount,
      currency: 'usdc',
      recipient: challenge.expectedRecipient,
      description: `Proxy access for ${endpoint.id}${challenge.routePath}`,
      methodDetails: {
        chainId: entry.chainId,
        network: entry.network,
        token: entry.token,
      },
    }
  },
  serializeChargeRequest(request) {
    return {
      amount: request.amount,
      currency: request.currency,
      recipient: request.recipient,
      ...(request.description ? { description: request.description } : {}),
      methodDetails: {
        chainId: request.methodDetails.chainId,
        network: request.methodDetails.network,
        token: request.methodDetails.token,
        ...(request.methodDetails.referenceStrategy
          ? { referenceStrategy: request.methodDetails.referenceStrategy }
          : {}),
      },
    }
  },
  matchesStoredChargeRequest(stored, request) {
    const parsedRequest = usdcBaseRequestSchema.parse(request)
    if (stored.amount !== request.amount || stored.currency !== request.currency) {
      return false
    }

    if (stored.description !== parsedRequest.description) {
      return false
    }

    if (!addressesMatch(stored.recipient, parsedRequest.recipient)) {
      return false
    }

    const storedMethodDetails = stored.methodDetails
    const { chainId, network, referenceStrategy, token } = parsedRequest.methodDetails
    return (
      storedMethodDetails.referenceStrategy === referenceStrategy &&
      typeof storedMethodDetails.chainId === 'number' &&
      storedMethodDetails.chainId === chainId &&
      storedMethodDetails.network === network &&
      typeof storedMethodDetails.token === 'string' &&
      addressesMatch(storedMethodDetails.token, token)
    )
  },
  async verifyTransfer(parameters) {
    const { challengeId, env, notBefore, request, txid } = parameters
    return verifyTransferWithRpc({
      challengeId,
      notBefore,
      confirmationBlocks: getUsdcConfirmationBlocks(env),
      confirmationPollAttempts: getUsdcConfirmationPollAttempts(env),
      confirmationPollIntervalMs: getUsdcConfirmationPollIntervalMs(env),
      request: usdcBaseRequestSchema.parse(request),
      rpcUrl: env.BASE_RPC_URL,
      txid,
    })
  },
}

export function createDefaultUsdcBasePayment(recipient: string): UsdcBasePaymentEntry {
  return {
    method: 'usdcbase',
    recipient: getAddress(recipient),
    currency: 'usdc',
    network: 'base',
    chainId: USDC_BASE_CHAIN_ID,
    token: USDC_BASE_ADDRESS,
  }
}

export function getUsdcReferenceMode(env: Pick<Bindings, 'USDC_BASE_REFERENCE_MODE'>) {
  const value = env.USDC_BASE_REFERENCE_MODE
  if (value === undefined || value === '' || value === 'off') return 'off'
  if (value === 'required') return 'required'
  throw new Error('USDC_BASE_REFERENCE_MODE must be off or required')
}

function addressesMatch(left: string, right: string) {
  try {
    return isAddressEqual(getAddress(left), getAddress(right))
  } catch {
    return false
  }
}

function getUsdcConfirmationPollIntervalMs(
  env: Pick<Bindings, 'USDC_CONFIRMATION_POLL_INTERVAL_MS'>,
) {
  return parseOptionalPositiveInteger(
    env.USDC_CONFIRMATION_POLL_INTERVAL_MS,
    'USDC_CONFIRMATION_POLL_INTERVAL_MS',
    1_000,
  )
}

function getUsdcConfirmationPollAttempts(
  env: Pick<Bindings, 'USDC_CONFIRMATION_POLL_ATTEMPTS'>,
) {
  return parseOptionalPositiveInteger(
    env.USDC_CONFIRMATION_POLL_ATTEMPTS,
    'USDC_CONFIRMATION_POLL_ATTEMPTS',
    10,
  )
}

function getUsdcConfirmationBlocks(env: Pick<Bindings, 'USDC_CONFIRMATION_BLOCKS'>) {
  return parseOptionalPositiveInteger(
    env.USDC_CONFIRMATION_BLOCKS,
    'USDC_CONFIRMATION_BLOCKS',
    1,
  )
}
