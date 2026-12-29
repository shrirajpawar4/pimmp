import { nanoid } from 'nanoid'
import { getAddress, isAddress, parseUnits } from 'viem'
import { z } from 'zod'

import { parseOptionalIntegerInRange } from './config.js'
import { getConsoleSelfHosts } from './console/config.js'
import { decryptMap, encryptMap } from './crypto.js'
import { DEFAULT_ROUTE_PATH, MAX_ROUTE_PATH_LENGTH, normalizeRoutePath } from './routes.js'
import { logWarn } from './log.js'
import {
  getPaymentEntry,
  isKnownPaymentMethod,
  listPaymentAdapters,
  normalizePaymentMethodId,
  tempoAdapter,
  usdcBaseAdapter,
} from './payments/index.js'
import { createDefaultUsdcBasePayment } from './payments/usdc-base.js'
import {
  LEGACY_USDC_BASE_METHOD,
  type Bindings,
  type EndpointOwner,
  type EndpointPaymentEntry,
  type LegacyPaymentConfig,
  type PimpEndpoint,
  type RawStoredEndpoint,
  type RegisterEndpointInput,
  type RegisterEndpointResult,
  type RegisterPaymentEntryInput,
  type StoredEndpoint,
  type TempoPaymentEntry,
  type UsdcBasePaymentEntry,
} from './types.js'

export { MAX_ROUTE_PATH_LENGTH, matchRoutePrice, normalizeRoutePath } from './routes.js'

const MIN_PRICE_ATOMIC = 1_000n
const MAX_PRICE_ATOMIC = 100_000_000n
const DEFAULT_ENDPOINT_ID_LENGTH = 10
const SELF_HOSTS = ['pimpp.dev', 'www.pimpp.dev']
const BLOCKED_HOST_NAMES = new Set(['localhost', 'metadata.google.internal'])
const BLOCKED_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.home.arpa',
  '.localdomain',
  // wildcard DNS services that resolve to arbitrary (often private) addresses
  'nip.io',
  'sslip.io',
  'localtest.me',
  'lvh.me',
]
export const MAX_ROUTE_PRICES = 100
export const MAX_PAYMENT_ENTRIES = 8
export const MAX_REGISTER_BODY_BYTES = 64 * 1024
const MAX_UPSTREAM_HEADERS = 20
const MAX_UPSTREAM_HEADER_VALUE_BYTES = 8 * 1024
const MAX_UPSTREAM_QUERY_ENTRIES = 20
const MAX_UPSTREAM_QUERY_BYTES = 2 * 1024
const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
export const HOP_BY_HOP_HEADERS = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]
const FORBIDDEN_UPSTREAM_HEADER_NAMES = new Set([...HOP_BY_HOP_HEADERS, 'host', 'content-length'])

export const registerEndpointInputSchema = z.object({
  authHeader: z.object({ name: z.string(), value: z.string() }).optional(),
  baseUrl: z.string().optional(),
  destinationWallet: z.string().optional(),
  originUrl: z.string().optional(),
  payment: z
    .discriminatedUnion('method', [
      z.object({
        method: z.enum(['usdcbase', 'usdc-base']),
        recipient: z.string(),
        chainId: z.number().optional(),
        network: z.string().optional(),
        token: z.string().optional(),
        tempo: z.union([z.literal(true), z.object({ recipient: z.string() })]).optional(),
      }),
    ])
    .optional(),
  payments: z
    .array(
      z.discriminatedUnion(
        'method',
        listPaymentAdapters().map((adapter) => adapter.registration.inputSchema) as unknown as [
          z.ZodObject,
          ...z.ZodObject[],
        ],
      ),
    )
    .min(1, 'payments must include at least one entry')
    .max(MAX_PAYMENT_ENTRIES)
    .optional(),
  priceUsdc: z.string().optional(),
  routePricesUsdc: z
    .record(z.string().max(MAX_ROUTE_PATH_LENGTH), z.string().max(64))
    .refine((value) => Object.keys(value).length <= MAX_ROUTE_PRICES, {
      message: `routePricesUsdc must have at most ${MAX_ROUTE_PRICES} entries`,
    })
    .optional(),
  upstreamHeaders: z.record(z.string(), z.string()).optional(),
  upstreamQuery: z.record(z.string(), z.string()).optional(),
})

export function parseRegisterEndpointInput(value: unknown): RegisterEndpointInput {
  if (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { payment?: unknown }).payment === 'object' &&
    (value as { payment: { method?: unknown } | null }).payment?.method === 'tempo-usd'
  ) {
    throw new Error('payment method tempo-usd is no longer supported; use usdcbase')
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as { payments?: unknown }).payments) &&
    (value as { payments: unknown[] }).payments.some(
      (entry) => (entry as { method?: unknown } | null)?.method === 'tempo-usd',
    )
  ) {
    throw new Error('payment method tempo-usd is no longer supported; use usdcbase')
  }
  const parsed = registerEndpointInputSchema.safeParse(value)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const path = issue?.path.length ? `${issue.path.join('.')}: ` : ''
    throw new Error(`invalid request body: ${path}${issue?.message ?? 'invalid'}`)
  }
  return parsed.data as RegisterEndpointInput
}

/** Wraps storage/crypto failures so callers can avoid leaking internals. */
export class RegistrationInternalError extends Error {}

export async function registerEndpoint(
  env: Bindings,
  origin: string,
  input: RegisterEndpointInput,
): Promise<RegisterEndpointResult> {
  const originUrl = validateOriginUrl(input.baseUrl ?? input.originUrl ?? '', {
    selfHosts: [safeHostname(origin), ...getConsoleSelfHosts(env)],
  })
  const routePricesAtomic = normalizeRoutePrices(input, env)
  const fallbackPriceAtomic = !routePricesAtomic && input.priceUsdc ? normalizePrice(input.priceUsdc, env) : null
  if (!routePricesAtomic && !fallbackPriceAtomic) {
    throw new Error('routePricesUsdc must include at least one route price')
  }
  const id = nanoid(getEndpointIdLength(env))
  const upstreamHeaders = normalizeUpstreamHeaders(input)
  const upstreamQuery = normalizeUpstreamQuery(input)
  const payments = normalizeEndpointPayments(input)
  const owner = createWalletOwner(getPaymentEntry({ payments }, 'usdcbase')!)

  let encryptedHeaders: StoredEndpoint['upstreamHeaders']
  let encryptedQuery: StoredEndpoint['upstreamQuery']
  try {
    encryptedHeaders = await encryptMap(upstreamHeaders, env.PIMP_DATA_KEY)
    encryptedQuery = await encryptMap(upstreamQuery, env.PIMP_DATA_KEY)
  } catch (error) {
    throw new RegistrationInternalError(error instanceof Error ? error.message : 'encryption failed')
  }

  const stored: StoredEndpoint = {
    callCount: 0,
    createdAt: Date.now(),
    id,
    originUrl: originUrl.toString(),
    owner,
    payment: toLegacyPaymentMirror(payments),
    payments,
    ...(routePricesAtomic ? { routePricesAtomic } : {}),
    ...(fallbackPriceAtomic ? { priceAtomic: fallbackPriceAtomic } : {}),
    upstreamHeaders: encryptedHeaders,
    upstreamQuery: encryptedQuery,
  }

  try {
    await env.ENDPOINTS.put(id, JSON.stringify(stored))
  } catch (error) {
    throw new RegistrationInternalError(error instanceof Error ? error.message : 'storage failed')
  }
  const proxiedBaseUrl = new URL(`/p/${id}`, origin).toString()
  const proxiedRoutes = Object.fromEntries(
    Object.keys(routePricesAtomic ?? { [DEFAULT_ROUTE_PATH]: stored.priceAtomic! }).map((path) => [
      path,
      buildProxiedRouteUrl(proxiedBaseUrl, path),
    ]),
  )
  return {
    id,
    owner,
    proxiedBaseUrl,
    proxiedRoutes,
    proxiedUrl: proxiedBaseUrl,
  }
}

function normalizeEndpointPayments(input: RegisterEndpointInput): EndpointPaymentEntry[] {
  if (input.payment && input.payments) {
    throw new Error('use either payment or payments, not both')
  }
  let entries: EndpointPaymentEntry[]
  if (input.payments) {
    entries = normalizePaymentEntries(input.payments)
  } else if (input.payment) {
    entries = legacyPaymentInputToEntries(input.payment)
  } else {
    if (!input.destinationWallet) {
      throw new Error('destinationWallet is required')
    }
    entries = [createDefaultUsdcBasePayment(validateDestinationWallet(input.destinationWallet))]
  }
  assertRegistrablePayments(entries)
  return entries
}

function findAdapterFor(method: string) {
  const normalized = normalizePaymentMethodId(method)
  const adapter = listPaymentAdapters().find((candidate) => candidate.method === normalized)
  if (!adapter) throw new Error(`unsupported payment method: ${method}`)
  return adapter
}

function normalizePaymentEntries(inputs: RegisterPaymentEntryInput[]): EndpointPaymentEntry[] {
  const out: Array<EndpointPaymentEntry | undefined> = inputs.map(() => undefined)
  // Pass 1: entries that carry their own recipient. Pass 2: the rest default to the first of those.
  inputs.forEach((input, index) => {
    if (input.recipient !== undefined) {
      out[index] = findAdapterFor(input.method).registration.normalize(input, {})
    }
  })
  const defaultRecipient = out.find((entry) => entry !== undefined)?.recipient
  inputs.forEach((input, index) => {
    if (out[index] === undefined) {
      out[index] = findAdapterFor(input.method).registration.normalize(input, { defaultRecipient })
    }
  })
  return out as EndpointPaymentEntry[]
}

function legacyPaymentInputToEntries(
  payment: NonNullable<RegisterEndpointInput['payment']>,
): EndpointPaymentEntry[] {
  const usdc = usdcBaseAdapter.registration.normalize(
    {
      method: payment.method,
      recipient: payment.recipient,
      chainId: payment.chainId,
      network: payment.network,
      token: payment.token,
    },
    {},
  )
  if (payment.tempo === undefined) return [usdc]
  const tempo = tempoAdapter.registration.normalize(
    payment.tempo === true ? { method: 'tempo' } : { method: 'tempo', recipient: payment.tempo.recipient },
    { defaultRecipient: usdc.recipient },
  )
  return [usdc, tempo]
}

/**
 * Step-1 restriction: every endpoint must carry a usdcbase entry (owner wallet derives from it,
 * the rollback mirror needs it, and it prevents tempo-only endpoints that die when
 * TEMPO_ENABLED=false). Relax here once owner auth lands.
 */
function assertRegistrablePayments(entries: EndpointPaymentEntry[]) {
  if (new Set(entries.map((entry) => entry.method)).size !== entries.length) {
    throw new Error('payments must not repeat a method')
  }
  if (!entries.some((entry) => entry.method === 'usdcbase')) {
    throw new Error('payments must include a usdcbase entry')
  }
}

/** Single-method shape older workers understand: first usdcbase entry plus an optional tempo offer. */
export function toLegacyPaymentMirror(entries: EndpointPaymentEntry[]): LegacyPaymentConfig {
  const usdc = entries.find((entry): entry is UsdcBasePaymentEntry => entry.method === 'usdcbase')
  if (!usdc) throw new Error('payments must include a usdcbase entry')
  const tempo = entries.find((entry): entry is TempoPaymentEntry => entry.method === 'tempo')
  return tempo ? { ...usdc, tempo: { recipient: tempo.recipient } } : { ...usdc }
}

/**
 * Sets or clears the x402 (`evm`) offer on a stored endpoint (used by scripts/enable-x402.ts).
 * Records without a `payments` list get one built from their old shape. The legacy `payment`
 * mirror is rewritten; every other field, including entries this worker does not know, is kept.
 * Writes only when `apply`.
 */
export async function updateEndpointEvmOffer(
  kv: Pick<KVNamespace, 'get' | 'put'>,
  id: string,
  options: { apply: boolean; recipient: string | true | null },
): Promise<{ after: unknown; before: unknown }> {
  const raw = await kv.get(id)
  if (!raw) throw new Error(`endpoint ${id} not found`)
  const record = JSON.parse(raw) as RawStoredEndpoint
  assertNotManaged(record, id)
  const list: Array<{ method: string } & Record<string, unknown>> = Array.isArray(record.payments)
    ? record.payments
    : normalizeStoredPayments(record)
  const usdcEntry = list.find((entry) => normalizePaymentMethodId(entry.method) === 'usdcbase') as
    | ({ recipient: string } & Record<string, unknown>)
    | undefined
  if (!usdcEntry) throw new Error(`endpoint ${id} does not have a usdcbase payment config`)

  const isEvm = (entry: { method: string }) => normalizePaymentMethodId(entry.method) === 'evm'
  const index = list.findIndex(isEvm)
  const beforeEntry = index >= 0 ? (list[index] as unknown as { recipient: string }) : undefined
  const before = beforeEntry ? { recipient: beforeEntry.recipient } : undefined

  let payments: typeof list
  let after: { recipient: string } | undefined
  if (options.recipient === null) {
    payments = list.filter((entry) => !isEvm(entry))
  } else {
    const recipient = options.recipient === true ? usdcEntry.recipient : options.recipient
    if (!isAddress(recipient, { strict: false })) {
      throw new Error('x402.recipient must be a valid EVM address')
    }
    after = { recipient: getAddress(recipient) }
    const entry = { method: 'evm', recipient: after.recipient }
    payments =
      index >= 0
        ? list.map((existing, position) => (position === index ? entry : existing))
        : [...list, entry]
  }
  if (options.apply) {
    const mirror = toLegacyPaymentMirror(normalizeStoredPayments({ ...record, payments }))
    await kv.put(id, JSON.stringify({ ...record, payment: mirror, payments }))
  }
  return { after, before }
}

/**
 * Sets or clears the Tempo offer on a stored endpoint (used by scripts/enable-tempo.ts; the
 * gateway has no owner-authenticated update API). Records with a `payments` list get their tempo
 * entry replaced, appended or removed and the legacy `payment` mirror rewritten; older records
 * only have `payment.tempo` touched. Encrypted upstream headers and counters are preserved.
 * Writes only when `apply`.
 */
export async function updateEndpointTempoOffer(
  kv: Pick<KVNamespace, 'get' | 'put'>,
  id: string,
  options: { apply: boolean; recipient: string | true | null },
): Promise<{ after: unknown; before: unknown }> {
  const raw = await kv.get(id)
  if (!raw) throw new Error(`endpoint ${id} not found`)
  const record = JSON.parse(raw) as RawStoredEndpoint
  assertNotManaged(record, id)
  const noUsdc = () => new Error(`endpoint ${id} does not have a usdcbase payment config`)

  if (Array.isArray(record.payments)) {
    const list = record.payments
    const usdcEntry = list.find((entry) => normalizePaymentMethodId(entry.method) === 'usdcbase') as
      | ({ recipient: string } & Record<string, unknown>)
      | undefined
    if (!usdcEntry) throw noUsdc()
    const tempoIndex = list.findIndex((entry) => entry.method === 'tempo')
    const beforeEntry = tempoIndex >= 0 ? (list[tempoIndex] as unknown as { recipient: string }) : undefined
    const before = beforeEntry ? { recipient: beforeEntry.recipient } : undefined
    let payments: Array<{ method: string } & Record<string, unknown>>
    let after: { recipient: string } | undefined
    if (options.recipient === null) {
      payments = list.filter((entry) => entry.method !== 'tempo')
    } else {
      const recipient = options.recipient === true ? usdcEntry.recipient : options.recipient
      if (!isAddress(recipient, { strict: false })) {
        throw new Error('tempo.recipient must be a valid EVM address')
      }
      after = { recipient: getAddress(recipient) }
      const entry = { method: 'tempo', recipient: after.recipient }
      payments =
        tempoIndex >= 0
          ? list.map((existing, index) => (index === tempoIndex ? entry : existing))
          : [...list, entry]
    }
    if (options.apply) {
      const mirror = toLegacyPaymentMirror(normalizeStoredPayments({ ...record, payments }))
      await kv.put(id, JSON.stringify({ ...record, payment: mirror, payments }))
    }
    return { after, before }
  }

  const stored = record as unknown as { payment?: LegacyPaymentConfig }
  if (!stored.payment || ![LEGACY_USDC_BASE_METHOD, 'usdcbase'].includes(stored.payment.method)) {
    throw noUsdc()
  }
  const { tempo: before, ...rest } = stored.payment
  let payment: LegacyPaymentConfig
  if (options.recipient === null) {
    payment = rest
  } else {
    const recipient = options.recipient === true ? stored.payment.recipient : options.recipient
    if (!isAddress(recipient, { strict: false })) {
      throw new Error('tempo.recipient must be a valid EVM address')
    }
    payment = { ...rest, tempo: { recipient: getAddress(recipient) } }
  }
  if (options.apply) {
    await kv.put(id, JSON.stringify({ ...record, payment }))
  }
  return { after: payment.tempo, before }
}

/** The stored document is authoritative for console-managed endpoints: a KV write would be ignored. */
function assertNotManaged(record: RawStoredEndpoint, id: string) {
  if (typeof (record as { rev?: unknown }).rev === 'number') {
    throw new Error(`endpoint ${id} is managed in the console; change it there`)
  }
}

export function createWalletOwner(payment: { chainId: number; recipient: string }): EndpointOwner {
  return {
    type: 'wallet',
    chainId: payment.chainId,
    address: payment.recipient,
  }
}

export async function getEndpoint(env: Bindings, id: string): Promise<PimpEndpoint | null> {
  const raw = await env.ENDPOINTS.get(id)
  if (!raw) return null
  const stored = JSON.parse(raw) as RawStoredEndpoint
  return hydrateEndpoint(env, stored)
}

export function validateOriginUrl(value: string, options: { selfHosts?: string[] } = {}) {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('originUrl must be a valid URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('originUrl must use http or https')
  }
  if (url.username || url.password) {
    throw new Error('originUrl must not include credentials')
  }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '')
  if (isBlockedHost(hostname)) {
    throw new Error('originUrl host is not allowed')
  }
  const selfHosts = new Set([...SELF_HOSTS, ...(options.selfHosts ?? [])].map((h) => h.toLowerCase()))
  if (selfHosts.has(hostname)) {
    throw new Error('originUrl must not point back at this gateway')
  }
  return url
}

export function normalizePrice(
  value: string,
  env?: Pick<Bindings, 'PIMP_MAX_PRICE_USDC' | 'PIMP_MIN_PRICE_USDC'>,
) {
  let atomic: bigint
  try {
    atomic = parseUnits(value, 6)
  } catch {
    throw new Error('priceUsdc must be a decimal USDC amount')
  }
  const bounds = getPriceBoundsAtomic(env)
  if (atomic < bounds.min || atomic > bounds.max) {
    throw new Error(`priceUsdc must be between ${bounds.minUsdc} and ${bounds.maxUsdc}`)
  }
  return atomic.toString()
}

export function validateDestinationWallet(value: string) {
  if (!isAddress(value)) {
    throw new Error('destinationWallet must be a valid EVM address')
  }
  return getAddress(value)
}

/**
 * Hydrates the payment entries of a stored record (current, `payment`-only, `destinationWallet`).
 * Unknown methods are dropped; the KV record is never rewritten.
 */
export function normalizeStoredPayments(raw: RawStoredEndpoint): EndpointPaymentEntry[] {
  if (Array.isArray(raw.payments)) {
    const entries: EndpointPaymentEntry[] = []
    for (const entry of raw.payments) {
      const method = normalizePaymentMethodId(String(entry?.method))
      if (!isKnownPaymentMethod(method)) {
        logWarn('ENDPOINT', `dropped unknown payment method=${String(entry?.method)} id=${raw.id}`)
        continue
      }
      entries.push({ ...entry, method } as EndpointPaymentEntry)
    }
    return entries
  }
  if (raw.payment) {
    if (raw.payment.method !== 'usdcbase' && raw.payment.method !== LEGACY_USDC_BASE_METHOD) {
      return []
    }
    const { tempo, ...usdc } = raw.payment as unknown as LegacyPaymentConfig
    return [
      { ...usdc, method: 'usdcbase' },
      ...(tempo ? [{ method: 'tempo', recipient: tempo.recipient } as TempoPaymentEntry] : []),
    ]
  }
  if (raw.destinationWallet) {
    return [createDefaultUsdcBasePayment(raw.destinationWallet)]
  }
  return []
}

export async function hydrateEndpoint(env: Bindings, stored: RawStoredEndpoint): Promise<PimpEndpoint> {
  const payments = normalizeStoredPayments(stored)
  const owner = resolveStoredOwner(stored, payments)
  return {
    callCount: stored.callCount,
    createdAt: stored.createdAt,
    id: stored.id,
    originUrl: stored.originUrl,
    owner,
    payments,
    priceAtomic: stored.priceAtomic,
    routePricesAtomic: stored.routePricesAtomic,
    upstreamHeaders: await decryptMap(stored.upstreamHeaders, env.PIMP_DATA_KEY),
    upstreamQuery: await decryptMap(stored.upstreamQuery, env.PIMP_DATA_KEY),
  }
}

export function resolveStoredOwner(stored: RawStoredEndpoint, payments: EndpointPaymentEntry[]): EndpointOwner {
  if (stored.owner) return stored.owner
  if (stored.payment) {
    return {
      type: 'wallet',
      chainId: stored.payment.chainId as number,
      address: stored.payment.recipient as string,
    }
  }
  const usdc = getPaymentEntry({ payments }, 'usdcbase')
  if (usdc) return createWalletOwner(usdc)
  throw new Error(`endpoint record ${stored.id} has no owner`)
}

export function getEndpointIdLength(env: Pick<Bindings, 'PIMP_ENDPOINT_ID_LENGTH'>) {
  return parseOptionalIntegerInRange(
    env.PIMP_ENDPOINT_ID_LENGTH,
    'PIMP_ENDPOINT_ID_LENGTH',
    DEFAULT_ENDPOINT_ID_LENGTH,
    6,
    64,
  )
}

function normalizeRoutePrices(
  input: RegisterEndpointInput,
  env: Pick<Bindings, 'PIMP_MAX_PRICE_USDC' | 'PIMP_MIN_PRICE_USDC'>,
) {
  if (input.routePricesUsdc && Object.keys(input.routePricesUsdc).length > 0) {
    if (Object.keys(input.routePricesUsdc).length > MAX_ROUTE_PRICES) {
      throw new Error(`routePricesUsdc must have at most ${MAX_ROUTE_PRICES} entries`)
    }
    const normalizedEntries = Object.entries(input.routePricesUsdc).map(([path, priceUsdc]) => [
      normalizeRoutePath(path),
      normalizePrice(priceUsdc, env),
    ])
    return Object.fromEntries(normalizedEntries)
  }
  return null
}

function normalizeUpstreamHeaders(input: RegisterEndpointInput) {
  const headers: Record<string, string> = { ...(input.upstreamHeaders ?? {}) }
  if (input.authHeader) {
    const name = input.authHeader.name.trim()
    const value = input.authHeader.value.trim()
    if (!name || !value) {
      throw new Error('authHeader must include non-empty name and value')
    }
    headers[name] = value
  }
  validateUpstreamHeaders(headers)
  return headers
}

export function validateUpstreamHeaders(headers: Record<string, unknown>) {
  const entries = Object.entries(headers)
  if (entries.length > MAX_UPSTREAM_HEADERS) {
    throw new Error(`at most ${MAX_UPSTREAM_HEADERS} upstream headers are allowed`)
  }
  const seen = new Set<string>()
  for (const [name, value] of entries) {
    if (!HEADER_NAME_PATTERN.test(name)) {
      throw new Error(`invalid upstream header name: ${name.slice(0, 64)}`)
    }
    const lower = name.toLowerCase()
    if (FORBIDDEN_UPSTREAM_HEADER_NAMES.has(lower)) {
      throw new Error(`upstream header not allowed: ${lower}`)
    }
    if (seen.has(lower)) {
      throw new Error(`duplicate upstream header: ${lower}`)
    }
    seen.add(lower)
    if (typeof value !== 'string' || /[\r\n\0]/.test(value)) {
      throw new Error(`invalid upstream header value for ${lower}`)
    }
    if (new TextEncoder().encode(value).length > MAX_UPSTREAM_HEADER_VALUE_BYTES) {
      throw new Error(`upstream header value too large: ${lower}`)
    }
  }
}

function normalizeUpstreamQuery(input: RegisterEndpointInput) {
  const query = input.upstreamQuery
  if (query === undefined) return undefined
  if (typeof query !== 'object' || query === null || Array.isArray(query)) {
    throw new Error('upstreamQuery must be an object of strings')
  }
  const entries = Object.entries(query)
  if (entries.length > MAX_UPSTREAM_QUERY_ENTRIES) {
    throw new Error(`at most ${MAX_UPSTREAM_QUERY_ENTRIES} upstream query entries are allowed`)
  }
  const encoder = new TextEncoder()
  for (const [key, value] of entries) {
    if (typeof value !== 'string') {
      throw new Error('upstreamQuery values must be strings')
    }
    if (
      encoder.encode(key).length > MAX_UPSTREAM_QUERY_BYTES ||
      encoder.encode(value).length > MAX_UPSTREAM_QUERY_BYTES
    ) {
      throw new Error('upstreamQuery keys and values must be at most 2 KiB')
    }
  }
  return query
}

function buildProxiedRouteUrl(proxiedBaseUrl: string, path: string) {
  if (path === DEFAULT_ROUTE_PATH) return proxiedBaseUrl
  return `${proxiedBaseUrl}${path}`
}

function safeHostname(value: string) {
  try {
    return new URL(value).hostname
  } catch {
    return ''
  }
}

function isBlockedHost(hostname: string) {
  if (!hostname) return true
  if (BLOCKED_HOST_NAMES.has(hostname)) return true
  // Any IPv6 literal (incl. IPv4-mapped and NAT64 forms) is rejected outright.
  if (hostname.startsWith('[') || hostname.includes(':')) return true
  if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname)) {
    return isBlockedIPv4(hostname.split('.').map(Number))
  }
  // Single-label hosts resolve via internal search domains.
  if (!hostname.includes('.')) return true
  return BLOCKED_HOST_SUFFIXES.some((suffix) => {
    const bare = suffix.startsWith('.') ? suffix.slice(1) : suffix
    return hostname === bare || hostname.endsWith(suffix.startsWith('.') ? suffix : `.${suffix}`)
  })
}

function isBlockedIPv4([a, b, c]: number[]) {
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 0 && c === 0) return true
  if (a === 192 && b === 168) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  return a >= 224
}

export function getPriceBoundsAtomic(
  env?: Pick<Bindings, 'PIMP_MAX_PRICE_USDC' | 'PIMP_MIN_PRICE_USDC'>,
) {
  const minUsdc = env?.PIMP_MIN_PRICE_USDC || '0.001'
  const maxUsdc = env?.PIMP_MAX_PRICE_USDC || '100'
  const min = parsePriceConfig(minUsdc, 'PIMP_MIN_PRICE_USDC')
  const max = parsePriceConfig(maxUsdc, 'PIMP_MAX_PRICE_USDC')
  if (min > max) {
    throw new Error('PIMP_MIN_PRICE_USDC must be less than or equal to PIMP_MAX_PRICE_USDC')
  }
  return { max, maxUsdc, min, minUsdc }
}

function parsePriceConfig(value: string, name: string) {
  let atomic: bigint
  try {
    atomic = parseUnits(value, 6)
  } catch {
    throw new Error(`${name} must be a decimal USDC amount`)
  }
  if (atomic <= 0n) {
    throw new Error(`${name} must be greater than 0`)
  }
  return atomic
}
