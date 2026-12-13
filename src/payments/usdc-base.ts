import {
  USDC_BASE_ADDRESS,
  USDC_BASE_CHAIN_ID,
  USDC_REFERENCE_STRATEGY,
  usdcBase,
  usdcBaseRequestSchema,
  verifyTransferWithRpc,
} from '@pimpp/usdc-base'
import { getAddress, isAddressEqual } from 'viem'

import { parseOptionalPositiveInteger } from '../config.js'
import type { Bindings, PaymentCharge, PimpEndpoint, RegisterEndpointPaymentInput } from '../types.js'
import type { PaymentMethodAdapter } from './types.js'
import { isValidTempoRecipient } from './tempo.js'

export const usdcBaseAdapter: PaymentMethodAdapter = {
  method: 'usdc-base',
  createServerMethod(env, verifyTransfer) {
    return usdcBase({
      confirmationBlocks: getUsdcConfirmationBlocks(env),
      confirmationPollAttempts: getUsdcConfirmationPollAttempts(env),
      confirmationPollIntervalMs: getUsdcConfirmationPollIntervalMs(env),
      rpcUrl: env.BASE_RPC_URL,
      verifyTransfer,
    })
  },
  buildChargeRequest(endpoint, matchedRoute, env) {
    if (endpoint.payment.method !== 'usdc-base') {
      throw new Error(`Unsupported payment method: ${endpoint.payment.method}`)
    }

    return {
      amount: matchedRoute.priceAtomic,
      currency: endpoint.payment.currency,
      recipient: endpoint.payment.recipient,
      description: `Proxy access for ${endpoint.id}${matchedRoute.path}`,
      methodDetails: {
        chainId: endpoint.payment.chainId,
        network: endpoint.payment.network,
        token: endpoint.payment.token,
        ...(env && getUsdcReferenceMode(env) === 'required'
          ? { referenceStrategy: USDC_REFERENCE_STRATEGY }
          : {}),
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

export function createDefaultUsdcBasePayment(recipient: string): PimpEndpoint['payment'] {
  return {
    method: 'usdc-base',
    recipient: getAddress(recipient),
    currency: 'usdc',
    network: 'base',
    chainId: USDC_BASE_CHAIN_ID,
    token: USDC_BASE_ADDRESS,
  }
}

export function normalizeUsdcBasePaymentInput(
  payment: Extract<RegisterEndpointPaymentInput, { method: 'usdc-base' }>,
) {
  if (payment.network && payment.network !== 'base') {
    throw new Error('usdc-base network must be base')
  }
  if (payment.chainId && payment.chainId !== USDC_BASE_CHAIN_ID) {
    throw new Error(`usdc-base chainId must be ${USDC_BASE_CHAIN_ID}`)
  }
  if (payment.token && !addressesMatch(payment.token, USDC_BASE_ADDRESS)) {
    throw new Error(`usdc-base token must be ${USDC_BASE_ADDRESS}`)
  }

  const normalized = createDefaultUsdcBasePayment(payment.recipient)
  if (payment.tempo === undefined) return normalized
  const tempoRecipient = payment.tempo === true ? normalized.recipient : payment.tempo.recipient
  if (!isValidTempoRecipient(tempoRecipient)) {
    throw new Error('tempo.recipient must be a valid EVM address')
  }
  return { ...normalized, tempo: { recipient: getAddress(tempoRecipient) } }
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
