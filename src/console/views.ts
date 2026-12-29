/** Builds console responses field by field: a stored record is never spread into a response. */
import { USDC_BASE_ADDRESS } from '@pimpp/usdc-base'
import { evm } from 'mppx/server'
import { formatUnits, isAddress } from 'viem'

import { logWarn } from '../log.js'
import { endpointDocKey, ownerIndexKey } from '../managed.js'
import { getPaymentAdapter } from '../payments/index.js'
import { TEMPO_CHAIN_IDS, TEMPO_OUSD_ADDRESS } from '../payments/tempo.js'
import { normalizeStoredPayments } from '../registry.js'
import {
  MAX_REFUND_RECORDS,
  MAX_UNKNOWN_SETTLEMENT_RECORDS,
  earningsKey,
  paymentListKey,
  refundListKey,
  unknownSettlementListKey,
} from '../replay.js'
import { type Command, execute, executeOne } from '../store.js'
import type { Bindings, ManagedRecord, PaymentRecord, Pricing, Tombstone } from '../types.js'
import { type ConsoleConfig, toWireMethod } from './config.js'

const DECIMALS = 6
const RECENT_PAYMENTS = 20

export function resolvedListKey(endpointId: string) {
  return `pimpp:resolved:${endpointId}`
}

type Token = { symbol: string; network: string; testnet: boolean | null }

const SEPOLIA_USDC_ADDRESS = evm.assets.baseSepolia.USDC.address
const tokenKey = (chainId: number, currency: string) => `${chainId}:${currency.toLowerCase()}`
const TOKENS = new Map<string, Token>([
  [tokenKey(8453, USDC_BASE_ADDRESS), { symbol: 'USDC', network: 'Base', testnet: false }],
  [tokenKey(84532, SEPOLIA_USDC_ADDRESS), { symbol: 'USDC', network: 'Base Sepolia', testnet: true }],
  [tokenKey(TEMPO_CHAIN_IDS.mainnet, TEMPO_OUSD_ADDRESS), { symbol: 'OUSD', network: 'Tempo', testnet: false }],
  [tokenKey(TEMPO_CHAIN_IDS.testnet, TEMPO_OUSD_ADDRESS), { symbol: 'OUSD', network: 'Tempo testnet', testnet: true }],
])

/** Records written before chain ids: USDC addresses say which chain, the OUSD address does not. */
export function inferChainId(currency: string, chainId: number | undefined) {
  if (typeof chainId === 'number') return chainId
  const address = currency.toLowerCase()
  if (address === USDC_BASE_ADDRESS.toLowerCase()) return 8453
  if (address === SEPOLIA_USDC_ADDRESS.toLowerCase()) return 84532
  return undefined
}

export function money(amountAtomic: string, currency: string, chainId: number | undefined) {
  const chain = inferChainId(currency, chainId)
  let token = chain === undefined ? undefined : TOKENS.get(tokenKey(chain, currency))
  if (!token && chain === undefined && currency.toLowerCase() === TEMPO_OUSD_ADDRESS.toLowerCase()) {
    token = { symbol: 'OUSD', network: 'Tempo', testnet: null }
  }
  return {
    amount: formatUnits(BigInt(amountAtomic), DECIMALS),
    ...(token ?? { symbol: 'unknown token', network: 'unknown network', testnet: null }),
  }
}

const EXPLORERS: Record<number, string> = {
  8453: 'https://basescan.org',
  84532: 'https://sepolia.basescan.org',
}

export function transactionUrl(chainId: number | undefined, hash: unknown) {
  const explorer = chainId === undefined ? undefined : EXPLORERS[chainId]
  return explorer && typeof hash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(hash)
    ? `${explorer}/tx/${hash}`
    : undefined
}

export function addressUrl(chainId: number | undefined, address: unknown) {
  const explorer = chainId === undefined ? undefined : EXPLORERS[chainId]
  return explorer && typeof address === 'string' && isAddress(address, { strict: false })
    ? `${explorer}/address/${address}`
    : undefined
}

/** Parses a stored list entry; a malformed one is skipped, never fatal. */
export function parseEntry<T>(raw: string, isValid: (value: T) => boolean, list: string): T | null {
  try {
    const value = JSON.parse(raw) as T
    if (value && typeof value === 'object' && isValid(value)) return value
  } catch {
    // Reported below.
  }
  logWarn('CONSOLE', `skipped malformed entry in ${list}`)
  return null
}

export const isAtomic = (value: unknown) => typeof value === 'string' && /^\d{1,30}$/.test(value)

export function paidUrl(config: ConsoleConfig, id: string) {
  return `${config.publicOrigin}/p/${id}`
}

/** The base URL without anything that could hold a key. */
function publicBaseUrl(originUrl: string) {
  const url = new URL(originUrl)
  url.search = ''
  url.hash = ''
  url.username = ''
  url.password = ''
  return url.toString()
}

export function pricingView({ priceAtomic, routePricesAtomic }: Pricing) {
  const routes = Object.entries(routePricesAtomic ?? {})
  const price = (atomic: string) => formatUnits(BigInt(atomic), DECIMALS)
  return routes.length > 0
    ? { mode: 'routes' as const, routes: routes.map(([path, atomic]) => ({ path, price: price(atomic) })) }
    : { mode: 'all' as const, price: price(priceAtomic ?? '0') }
}

type Activity = {
  calls: number
  released: number
  refundOwed: number
  openRefunds: number
  openUnclear: number
  resolvedRefunds: number
}

function counts(callCount: number, activity: Activity) {
  return {
    paid: callCount + activity.calls,
    // The list-based figure covers refunds owed before the counter existed.
    failed:
      activity.released + Math.max(activity.refundOwed, activity.openRefunds + activity.resolvedRefunds),
    refundsOwed: activity.openRefunds,
    unclear: activity.openUnclear,
    listFull:
      activity.openRefunds >= MAX_REFUND_RECORDS || activity.openUnclear >= MAX_UNKNOWN_SETTLEMENT_RECORDS,
  }
}

function countResolvedRefunds(entries: string[]) {
  return entries.filter(
    (raw) => parseEntry<{ source?: string }>(raw, () => true, 'resolved')?.source === 'refund',
  ).length
}

const counterKeys = (id: string) => [`calls:${id}`, `calls_released:${id}`, `calls_refund_owed:${id}`]

function callCountOf(record: ManagedRecord | Tombstone) {
  return record.callCount ?? 0
}

export async function listEndpoints(env: Bindings, config: ConsoleConfig, owner: string) {
  const ids = await executeOne<string[]>(env, ['members', ownerIndexKey(owner)])
  if (ids.length === 0) return []
  const reads: Command[] = [...ids.map(endpointDocKey), ...ids.flatMap(counterKeys)].map((key) => ['get', key])
  const results = await execute(env, [
    ...reads,
    ...ids.flatMap((id): Command[] => [
      ['len', refundListKey(id)],
      ['len', unknownSettlementListKey(id)],
      ['range', resolvedListKey(id), -1],
    ]),
  ])
  const values = results.slice(0, reads.length) as (string | null)[]
  const lists = results.slice(reads.length)

  return ids.flatMap((id, index) => {
    const raw = values[index]
    if (!raw) return []
    const record = JSON.parse(raw) as ManagedRecord | Tombstone
    if (record.owner.address.toLowerCase() !== owner.toLowerCase()) return []
    const [calls, released, refundOwed] = values
      .slice(ids.length + index * 3, ids.length + index * 3 + 3)
      .map((value) => Number(value ?? 0))
    const activity = {
      calls: calls!,
      released: released!,
      refundOwed: refundOwed!,
      openRefunds: Number(lists[index * 3]),
      openUnclear: Number(lists[index * 3 + 1]),
      resolvedRefunds: countResolvedRefunds(lists[index * 3 + 2] as string[]),
    }
    // A deleted endpoint stays listed only while something is still open.
    if (record.status === 'deleted' && activity.openRefunds + activity.openUnclear === 0) return []
    return [
      {
        id,
        name: record.name,
        status: record.status,
        paidUrl: paidUrl(config, id),
        baseUrl: record.status === 'deleted' ? null : publicBaseUrl(record.originUrl),
        counts: counts(callCountOf(record), activity),
      },
    ]
  })
}

function earningsView(flat: string[]) {
  let since: number | null = null
  const totals: ReturnType<typeof money>[] = []
  for (let index = 0; index + 1 < flat.length; index += 2) {
    const field = String(flat[index])
    const value = String(flat[index + 1])
    if (field === 'since') {
      since = Number(value)
      continue
    }
    const [chainId, currency] = field.split(':')
    if (currency && isAtomic(value)) totals.push(money(value, currency, Number(chainId)))
  }
  return { since, totals }
}

function paymentViews(entries: string[]) {
  return entries.flatMap((raw) => {
    const record = parseEntry<PaymentRecord>(
      raw,
      (value) =>
        isAtomic(value.amountAtomic) && typeof value.currency === 'string' && typeof value.route === 'string',
      'payments',
    )
    if (!record) return []
    const referenceUrl = transactionUrl(record.chainId, record.reference)
    return [
      {
        ...money(record.amountAtomic, record.currency, record.chainId),
        at: record.at,
        method: toWireMethod(record.method),
        route: record.route,
        outcome: record.outcome,
        ...(record.payer ? { payer: record.payer } : {}),
        ...(record.reference ? { reference: record.reference } : {}),
        ...(referenceUrl ? { referenceUrl } : {}),
      },
    ]
  })
}

export async function endpointView(env: Bindings, config: ConsoleConfig, record: ManagedRecord | Tombstone) {
  const { id } = record
  const [calls, released, refundOwed, openRefunds, openUnclear, resolved, earnings, payments] = await execute(env, [
    ...counterKeys(id).map((key): Command => ['get', key]),
    ['len', refundListKey(id)],
    ['len', unknownSettlementListKey(id)],
    ['range', resolvedListKey(id), -1],
    ['earnings', earningsKey(id)],
    ['range', paymentListKey(id), RECENT_PAYMENTS],
  ])

  const activity = {
    calls: Number(calls ?? 0),
    released: Number(released ?? 0),
    refundOwed: Number(refundOwed ?? 0),
    openRefunds: Number(openRefunds),
    openUnclear: Number(openUnclear),
    resolvedRefunds: countResolvedRefunds(resolved as string[]),
  }
  const history = {
    counts: counts(callCountOf(record), activity),
    earnings: earningsView(earnings as string[]),
    recentPayments: paymentViews(payments as string[]),
  }

  if (record.status === 'deleted') {
    return {
      id,
      name: record.name,
      status: record.status,
      rev: record.rev,
      deletedAt: record.deletedAt,
      paidUrl: paidUrl(config, id),
      ...history,
    }
  }
  return {
    id,
    name: record.name,
    status: record.status,
    rev: record.rev,
    createdAt: record.createdAt,
    paidUrl: paidUrl(config, id),
    baseUrl: publicBaseUrl(record.originUrl),
    baseUrlHasQuery: new URL(record.originUrl).search !== '',
    secrets: {
      headerNames: Object.keys(record.upstreamHeaders ?? {}),
      queryNames: Object.keys(record.upstreamQuery ?? {}),
    },
    pricing: pricingView(record),
    ...(record.payoutChangedAt ? { payoutChangedAt: record.payoutChangedAt } : {}),
    methods: normalizeStoredPayments(record).map((entry) => ({
      id: toWireMethod(entry.method),
      recipient: entry.recipient,
      enabled: getPaymentAdapter(entry.method).isEnabled(env),
    })),
    ...history,
  }
}
