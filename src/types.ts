import type { RefundOwedRecord, UnknownSettlementRecord } from './replay.js'

export type EncryptedValue = {
  ciphertext: string
  iv: string
}

export type UsdcBasePaymentEntry = {
  method: 'usdcbase'
  recipient: string
  currency: 'usdc'
  network: 'base'
  chainId: 8453
  token: string
}

export type TempoPaymentEntry = {
  method: 'tempo'
  /** EVM address receiving OUSD on Tempo. Network/currency come from TEMPO_NETWORK per request. */
  recipient: string
}

export type EvmPaymentEntry = {
  method: 'evm'
  /** EVM address receiving USDC. Network and token come from X402_NETWORK per request. */
  recipient: string
}

export type EndpointPaymentEntry = UsdcBasePaymentEntry | TempoPaymentEntry | EvmPaymentEntry
/** Union of registered adapter ids; src/payments/index.ts enforces an adapter for each via `satisfies`. */
export type PaymentMethodId = EndpointPaymentEntry['method']
export type PaymentEntryFor<M extends PaymentMethodId> = Extract<EndpointPaymentEntry, { method: M }>
/** @deprecated Alias kept for imports; every registered method can own a challenge. */
export type ChallengeMethodId = PaymentMethodId

/** Pre-rename wire/stored id, still accepted on registration and read from old records. */
export const LEGACY_USDC_BASE_METHOD = 'usdc-base'

export type TempoOfferConfig = {
  recipient: string
}

export type PaymentCharge = {
  amount: string
  currency: string
  recipient: string
  description?: string
  methodDetails: Record<string, unknown>
}

/** Pre-list single-method shape: read from old records, still written as a rollback mirror. */
export type LegacyPaymentConfig = UsdcBasePaymentEntry & { tempo?: TempoOfferConfig }
/** @deprecated Alias of LegacyPaymentConfig. */
export type UsdcBasePaymentConfig = LegacyPaymentConfig

/**
 * Who manages an endpoint; who is paid is in `payments`. `address` is the owner id: a wallet
 * address, or `acct_…` for a Google or GitHub account.
 */
export type EndpointOwner = {
  type: 'wallet' | 'account'
  chainId: number
  address: string
}

export type RegisterEndpointPaymentInput = {
  /** `usdc-base` is a deprecated alias for `usdcbase`. */
  method: 'usdcbase' | 'usdc-base'
  recipient: string
  chainId?: 8453
  network?: 'base'
  token?: string
  tempo?: true | TempoOfferConfig
}

export type StoredEndpoint = {
  createdAt: number
  id: string
  originUrl: string
  owner: EndpointOwner
  /** Source of truth. Absent on records written before multi-method payments. */
  payments?: EndpointPaymentEntry[]
  /** Legacy shape; on new records a mirror derived from `payments` (ignored on read when `payments` exists). */
  payment?: LegacyPaymentConfig
  priceAtomic?: string
  routePricesAtomic?: Record<string, string>
  callCount: number
  upstreamHeaders?: Record<string, EncryptedValue>
  upstreamQuery?: Record<string, EncryptedValue>
}

/** Anything that can be found in KV (current, `payment`-only, `destinationWallet`, unknown methods). */
export type RawStoredEndpoint = Omit<StoredEndpoint, 'owner' | 'payment' | 'payments'> & {
  owner?: EndpointOwner
  destinationWallet?: string
  payment?: { method: string; recipient?: string; chainId?: number; tempo?: TempoOfferConfig } & Record<string, unknown>
  payments?: Array<{ method: string } & Record<string, unknown>>
}

export type Pricing = { priceAtomic?: string; routePricesAtomic?: Record<string, string> }
/** `payTo` is the `usdcbase` recipient quoted then; absent means the current one. */
export type PreviousPricing = Pricing & { until: number; payTo?: string }

/** Console-managed record. Superset of StoredEndpoint, so the KV copy stays readable by older Workers. */
export type ManagedRecord = RawStoredEndpoint & {
  owner: EndpointOwner
  name: string
  status: 'active' | 'paused'
  /** Starts at 1, +1 on each write. */
  rev: number
  managedAt: number
  previousPricing?: PreviousPricing[]
  /** When the payout address was last changed in the console. */
  payoutChangedAt?: number
}

/** What remains of a deleted endpoint. Holds no secrets; `callCount` keeps the paid total accurate. */
export type Tombstone = {
  id: string
  name: string
  owner: EndpointOwner
  status: 'deleted'
  deletedAt: number
  rev: number
  callCount?: number
}

export type PaymentRecord = {
  at: string
  method: PaymentMethodId
  route: string
  amountAtomic: string
  /** Token address. */
  currency: string
  chainId: number
  outcome: 'delivered' | 'refund-owed'
  payer?: string
  reference?: string
}

export type ResolvedRecord = {
  at: string
  resolution: 'refunded' | 'not_charged' | 'canceled'
  source: 'refund' | 'unclear'
  record: RefundOwedRecord | UnknownSettlementRecord
  /** Refund hash supplied by the seller; not checked. */
  transaction?: string
}

export type LegacyStoredEndpoint = {
  createdAt: number
  destinationWallet: string
  id: string
  originUrl: string
  priceAtomic?: string
  routePricesAtomic?: Record<string, string>
  callCount: number
  upstreamHeaders?: Record<string, EncryptedValue>
  upstreamQuery?: Record<string, EncryptedValue>
}

export type PimpEndpoint = {
  createdAt: number
  id: string
  originUrl: string
  owner: EndpointOwner
  /** Known methods only, in configured order (includes env-disabled entries). */
  payments: EndpointPaymentEntry[]
  priceAtomic?: string
  routePricesAtomic?: Record<string, string>
  callCount: number
  upstreamHeaders: Record<string, string>
  upstreamQuery: Record<string, string>
}

export type RegisterUsdcBaseEntryInput = {
  method: 'usdcbase' | 'usdc-base'
  recipient: string
  chainId?: number
  network?: string
  token?: string
}
export type RegisterTempoEntryInput = { method: 'tempo'; recipient?: string }
/** `x402` is accepted as an alias and stored as `evm` (mppx fixes the wire method name). */
export type RegisterEvmEntryInput = { method: 'evm' | 'x402'; recipient?: string }
export type RegisterPaymentEntryInput =
  | RegisterUsdcBaseEntryInput
  | RegisterTempoEntryInput
  | RegisterEvmEntryInput

export type RegisterEndpointInput = {
  authHeader?: {
    name: string
    value: string
  }
  baseUrl?: string
  destinationWallet?: string
  originUrl?: string
  payment?: RegisterEndpointPaymentInput
  payments?: RegisterPaymentEntryInput[]
  priceUsdc?: string
  routePricesUsdc?: Record<string, string>
  upstreamHeaders?: Record<string, string>
  upstreamQuery?: Record<string, string>
}

export type RegisterEndpointResult = {
  id: string
  owner: EndpointOwner
  proxiedBaseUrl: string
  proxiedRoutes: Record<string, string>
  proxiedUrl: string
}

export type MatchedRoute = {
  path: string
  priceAtomic: string
}

export type ChallengeState = {
  endpointId: string
  expiresAt: number
  /** Issuance time in ms. Absent on challenge states written before payment binding. */
  issuedAt?: number
  routePath: string
  paymentMethod: ChallengeMethodId
  chargeRequest: PaymentCharge
}

export type LegacyChallengeState = {
  endpointId: string
  expectedAmount: string
  expectedRecipient: string
  expiresAt: number
  routePath: string
}

export interface MppService {
  id: string
  name: string
  serviceUrl: string
  description: string
  categories: string[]
}

export type Bindings = {
  BASE_RPC_URL: string
  /** Worker secrets for the Coinbase facilitator; sent to api.cdp.coinbase.com only. */
  CDP_API_KEY_ID?: string
  CDP_API_KEY_SECRET?: string
  ENDPOINTS: KVNamespace
  GATEWAY_CACHE: KVNamespace
  GATEWAY_CACHE_KEY?: string
  GATEWAY_CACHE_TTL_SECONDS?: string
  MPP_REGISTRY_URL?: string
  PIMP_DATA_KEY: string
  PIMP_CHALLENGE_RATE_LIMIT_PER_MIN?: string
  PIMP_CHALLENGE_TTL_SECONDS?: string
  /** The console UI's origin. The console API is off unless this and PIMP_PUBLIC_ORIGIN are set. */
  PIMP_CONSOLE_ORIGIN?: string
  PIMP_DESTINATION_WALLET?: string
  PIMP_ENDPOINT_ID_LENGTH?: string
  /** Console sign-in with GitHub. Offered only when both are set. */
  PIMP_GITHUB_CLIENT_ID?: string
  PIMP_GITHUB_CLIENT_SECRET?: string
  /** Console sign-in with Google. Offered only when both are set. */
  PIMP_GOOGLE_CLIENT_ID?: string
  PIMP_GOOGLE_CLIENT_SECRET?: string
  PIMP_MAX_PRICE_USDC?: string
  PIMP_MIN_PRICE_USDC?: string
  /** This API's own origin, used to build paid URLs for the console. */
  PIMP_PUBLIC_ORIGIN?: string
  PIMP_REGISTER_INSTRUCTIONS?: string
  PIMP_REGISTER_RATE_LIMIT_PER_MIN?: string
  PIMP_SECRET: string
  PIMP_SERVICE_DESCRIPTION?: string
  PIMP_SERVICE_NAME?: string
  PIMP_SPENT_TTL_SECONDS?: string
  PIMP_UPSTREAM_TIMEOUT_MS?: string
  STORE: DurableObjectNamespace
  TEMPO_ENABLED?: string
  TEMPO_NETWORK?: string
  TEMPO_RPC_URL?: string
  USDC_BASE_REFERENCE_MODE?: string
  USDC_CONFIRMATION_BLOCKS?: string
  USDC_CONFIRMATION_POLL_ATTEMPTS?: string
  USDC_CONFIRMATION_POLL_INTERVAL_MS?: string
  X402_ENABLED?: string
  X402_FACILITATOR_URL?: string
  X402_NETWORK?: string
}
