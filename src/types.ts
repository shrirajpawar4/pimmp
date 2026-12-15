export type EncryptedValue = {
  ciphertext: string
  iv: string
}

export type PaymentMethodId = 'usdcbase'

/** Method ids a stored challenge can belong to: the endpoint's primary method or the Tempo offer. */
export type ChallengeMethodId = PaymentMethodId | 'tempo'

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

export type UsdcBasePaymentConfig = {
  method: 'usdcbase'
  recipient: string
  currency: 'usdc'
  network: 'base'
  chainId: 8453
  token: string
  /** Opt-in Tempo OUSD charge offer (only used while TEMPO_ENABLED=true). */
  tempo?: TempoOfferConfig
}

export type EndpointPaymentConfig = UsdcBasePaymentConfig

export type EndpointOwner = {
  type: 'wallet'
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
  payment: EndpointPaymentConfig
  priceAtomic?: string
  routePricesAtomic?: Record<string, string>
  callCount: number
  upstreamHeaders?: Record<string, EncryptedValue>
  upstreamQuery?: Record<string, EncryptedValue>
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
  payment: EndpointPaymentConfig
  priceAtomic?: string
  routePricesAtomic?: Record<string, string>
  callCount: number
  upstreamHeaders: Record<string, string>
  upstreamQuery: Record<string, string>
}

export type RegisterEndpointInput = {
  authHeader?: {
    name: string
    value: string
  }
  baseUrl?: string
  destinationWallet?: string
  originUrl?: string
  payment?: RegisterEndpointPaymentInput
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
  ENDPOINTS: KVNamespace
  GATEWAY_CACHE: KVNamespace
  GATEWAY_CACHE_KEY?: string
  GATEWAY_CACHE_TTL_SECONDS?: string
  MPP_REGISTRY_URL?: string
  PIMP_DATA_KEY: string
  PIMP_CHALLENGE_RATE_LIMIT_PER_MIN?: string
  PIMP_CHALLENGE_TTL_SECONDS?: string
  PIMP_DESTINATION_WALLET?: string
  PIMP_ENDPOINT_ID_LENGTH?: string
  PIMP_MAX_PRICE_USDC?: string
  PIMP_MIN_PRICE_USDC?: string
  PIMP_REGISTER_INSTRUCTIONS?: string
  PIMP_REGISTER_RATE_LIMIT_PER_MIN?: string
  PIMP_SECRET: string
  PIMP_SERVICE_DESCRIPTION?: string
  PIMP_SERVICE_NAME?: string
  PIMP_SPENT_TTL_SECONDS?: string
  PIMP_UPSTREAM_TIMEOUT_MS?: string
  TEMPO_ENABLED?: string
  TEMPO_NETWORK?: string
  TEMPO_RPC_URL?: string
  UPSTASH_REDIS_REST_TOKEN: string
  UPSTASH_REDIS_REST_URL: string
  USDC_BASE_REFERENCE_MODE?: string
  USDC_CONFIRMATION_BLOCKS?: string
  USDC_CONFIRMATION_POLL_ATTEMPTS?: string
  USDC_CONFIRMATION_POLL_INTERVAL_MS?: string
}
