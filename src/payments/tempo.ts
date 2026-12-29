import type { Method } from 'mppx'
import { Store, tempo } from 'mppx/server'
import { createClient, formatUnits, getAddress, http, isAddress } from 'viem'
import { tempo as tempoMainnetChain, tempoModerato as tempoTestnetChain } from 'viem/chains'

import { z } from 'zod'

import { getChallenge } from '../replay.js'
import { createTempoReplayStore, getTempoBackend } from '../tempo-store.js'
import type { Bindings, MatchedRoute, PaymentCharge, PimpEndpoint } from '../types.js'
import { type PaymentMethodAdapter, assertEntry } from './types.js'

/**
 * Optional Tempo `charge` offer served next to usdcbase. This is the standard mppx `tempo`
 * method (what Visa CLI and other MPP wallets speak), NOT the removed `tempo-usd` adapter.
 */
export const TEMPO_METHOD = 'tempo'
export const TEMPO_CHAIN_IDS = { mainnet: 4217, testnet: 42431 } as const
/** OpenUSD (OUSD): same address on Tempo mainnet and Moderato, 6 decimals. */
export const TEMPO_OUSD_ADDRESS = getAddress('0x20c0000000000000000000006a37da5c996874be')
export const TEMPO_OUSD_DECIMALS = 6
export const TEMPO_REPLAY_KEY_PREFIX = 'pimpp:tempo:'
/** Gateway prices are atomic USDC (6 decimals). */
export const PRICE_DECIMALS = 6

export type TempoNetwork = 'mainnet' | 'testnet'

export type TempoConfig = {
  chainId: number
  currency: `0x${string}`
  decimals: number
  network: TempoNetwork
  rpcUrl?: string
  testnet: boolean
}

export type TempoRouteOptions = {
  amount: string
  description: string
  recipient: string
  /**
   * Pull mode only: the payer signs a transaction and mppx broadcasts it after our challenge
   * check. Push (hash) credentials mean funds already moved before the gateway can reject them,
   * which would strand a payment if challenge state were missing. Visa CLI sends pull credentials.
   */
  supportedModes: ('pull' | 'push')[]
}

export type TempoMethodHooks = {
  /** Throws to reject a credential before anything is broadcast. */
  assertChallenge(challengeId: string): Promise<void>
  onPaymentSuccess(info: { payer?: string; reference: string }): void
  /**
   * Called only when this request's broadcast/verify completed a NEW settlement. mppx also
   * answers a re-sent credential with the recovered receipt (HTTP 200) although the inner
   * broadcast rejected the replay; that case never reaches this hook.
   */
  onSettled(): void
}

export type TempoMethodFactory = (parameters: {
  config: TempoConfig
  hooks: TempoMethodHooks
  recipient: string
  store: Store.AtomicStore
}) => Method.AnyServer

export function isTempoEnabled(env: Pick<Bindings, 'TEMPO_ENABLED'>) {
  return env.TEMPO_ENABLED?.trim().toLowerCase() === 'true'
}

export function getTempoConfig(
  env: Pick<Bindings, 'TEMPO_NETWORK' | 'TEMPO_RPC_URL'>,
): TempoConfig {
  const network = env.TEMPO_NETWORK?.trim() || 'mainnet'
  if (network !== 'mainnet' && network !== 'testnet') {
    throw new Error('TEMPO_NETWORK must be mainnet or testnet')
  }
  const rpcUrl = env.TEMPO_RPC_URL?.trim()
  if (rpcUrl) {
    const parsed = new URL(rpcUrl)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('TEMPO_RPC_URL must be an http(s) URL')
    }
  }
  return {
    chainId: TEMPO_CHAIN_IDS[network],
    currency: TEMPO_OUSD_ADDRESS,
    decimals: TEMPO_OUSD_DECIMALS,
    network,
    ...(rpcUrl ? { rpcUrl } : {}),
    testnet: network === 'testnet',
  }
}

/** Rescales an atomic amount between decimal precisions, refusing to lose value. */
export function convertAtomicAmount(amountAtomic: string, fromDecimals: number, toDecimals: number) {
  const value = BigInt(amountAtomic)
  if (toDecimals === fromDecimals) return value
  if (toDecimals > fromDecimals) return value * 10n ** BigInt(toDecimals - fromDecimals)
  const divisor = 10n ** BigInt(fromDecimals - toDecimals)
  if (value % divisor !== 0n) {
    throw new Error('price cannot be represented in the Tempo currency decimals')
  }
  return value / divisor
}

export function buildTempoCharge(
  endpoint: Pick<PimpEndpoint, 'id'>,
  matchedRoute: MatchedRoute,
  config: TempoConfig,
  recipient: string,
): { charge: PaymentCharge; route: TempoRouteOptions } {
  const amountAtomic = convertAtomicAmount(matchedRoute.priceAtomic, PRICE_DECIMALS, config.decimals)
  const description = `Proxy access for ${endpoint.id}${matchedRoute.path}`
  const checksummed = getAddress(recipient)
  return {
    charge: {
      amount: amountAtomic.toString(),
      currency: config.currency,
      recipient: checksummed,
      description,
      methodDetails: { chainId: config.chainId },
    },
    route: {
      // mppx takes the human-readable amount and scales it by the method's `decimals`.
      amount: formatUnits(amountAtomic, config.decimals),
      description,
      recipient: checksummed,
      supportedModes: ['pull'],
    },
  }
}

export function isValidTempoRecipient(value: unknown): value is string {
  return typeof value === 'string' && isAddress(value, { strict: false })
}

export const createTempoServerMethod: TempoMethodFactory = ({ config, hooks, recipient, store }) => {
  // `tempo.charge` returns one offer per accepted currency; a single OUSD offer is configured.
  const [method] = tempo.charge({
    currency: config.currency,
    recipient: recipient as `0x${string}`,
    store,
    storeKeyPrefix: TEMPO_REPLAY_KEY_PREFIX,
    testnet: config.testnet,
    waitForConfirmation: true,
    ...(config.rpcUrl
      ? {
          getClient: () =>
            createClient({
              chain: config.testnet ? tempoTestnetChain : tempoMainnetChain,
              transport: http(config.rpcUrl),
            }),
        }
      : {}),
    onPaymentSuccess: ({ payer, receipt }) => {
      hooks.onPaymentSuccess({ payer, reference: receipt.reference })
    },
  })

  const broadcast = method.broadcast
  if (!broadcast) return method as Method.AnyServer
  return {
    ...method,
    async broadcast(parameters: Parameters<typeof broadcast>[0]) {
      // Fail closed before any funds move: the challenge must be one this gateway issued and stored.
      await hooks.assertChallenge(parameters.credential.challenge.id)
      const receipt = await broadcast(parameters)
      hooks.onSettled()
      return receipt
    },
  } as Method.AnyServer
}

export const tempoAdapter: PaymentMethodAdapter<'tempo'> = {
  method: 'tempo',
  intent: 'charge',
  undelivered: 'refund',
  isEnabled: isTempoEnabled,
  discovery(env) {
    const config = getTempoConfig(env)
    return {
      intent: 'charge',
      method: 'tempo',
      network: config.network,
      chainId: config.chainId,
      currency: config.currency,
      optIn: true,
    }
  },
  registration: {
    inputSchema: z.object({
      method: z.literal('tempo'),
      recipient: z.string().optional(),
    }),
    normalize(input, { defaultRecipient }) {
      if (input.method !== 'tempo') {
        throw new Error(`expected tempo payment input, got ${input.method}`)
      }
      const recipient = input.recipient ?? defaultRecipient
      if (!isValidTempoRecipient(recipient)) {
        throw new Error('tempo.recipient must be a valid EVM address')
      }
      return { method: 'tempo', recipient: getAddress(recipient) }
    },
  },
  buildOffer({ endpoint, entry, env, matchedRoute }) {
    assertEntry(entry, 'tempo')
    const built = buildTempoCharge(endpoint, matchedRoute, getTempoConfig(env), entry.recipient)
    return { method: 'tempo', intent: 'charge', mppxRequest: built.route, storedCharge: built.charge }
  },
  createServerMethod({ deps, endpoint, entry, env, state }) {
    assertEntry(entry, 'tempo')
    return (deps.createTempoMethod ?? createTempoServerMethod)({
      config: getTempoConfig(env),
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
          state.verifiedMethod = 'tempo'
          state.challengeId = challengeId
        },
        onPaymentSuccess({ payer, reference }) {
          state.payer = payer
          state.reference = reference
        },
        onSettled() {
          state.settledNow = true
        },
      },
      recipient: entry.recipient,
      store: createTempoReplayStore(getTempoBackend(env)),
    })
  },
  isRecoveredReplay: (state) => state.settledNow !== true,
}
