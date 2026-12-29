/**
 * Console-managed endpoints. the store holds the authoritative record and KV holds a copy; unmanaged
 * endpoints keep using KV alone.
 */
import { logError, logWarn } from './log.js'
import { getPaymentEntry } from './payments/index.js'
import {
  createWalletOwner,
  hydrateEndpoint,
  normalizeStoredPayments,
  resolveStoredOwner,
} from './registry.js'
import { CHALLENGE_STORE_MARGIN_SECONDS, getChallengeTtlSeconds } from './replay.js'
import { execute, executeOne } from './store.js'
import type {
  Bindings,
  EndpointOwner,
  ManagedRecord,
  PimpEndpoint,
  PreviousPricing,
  Pricing,
  RawStoredEndpoint,
  Tombstone,
} from './types.js'

export const MAX_ENDPOINTS_PER_OWNER = 100
export const MAX_PREVIOUS_PRICINGS = 5
const DRAIN_MARGIN_SECONDS = 30
/** KV allows one write per second to a key. */
const KV_RETRY_DELAY_MS = 1_100

export function endpointDocKey(id: string) {
  return `pimpp:endpoint:${id}`
}

export function endpointDrainKey(id: string) {
  return `pimpp:endpoint-drain:${id}`
}

export function ownerIndexKey(address: string) {
  return `pimpp:owner:${address.toLowerCase()}:endpoints`
}

/** The KV copy of a record: it never holds an account id, or anything only the console needs. */
export function kvCopy(record: ManagedRecord) {
  const { payoutChangedAt: _, ...copy } = record
  return JSON.stringify(
    record.owner.type === 'account' ? { ...copy, owner: { ...record.owner, address: 'account' } } : copy,
  )
}

/** Where `usdcbase` quotes for a record pay. */
export function usdcRecipient(record: RawStoredEndpoint): string | undefined {
  return getPaymentEntry({ payments: normalizeStoredPayments(record) }, 'usdcbase')?.recipient
}

/** How long a deleted endpoint, or a replaced price, can still be paid against. */
export function getDrainSeconds(env: Pick<Bindings, 'PIMP_CHALLENGE_TTL_SECONDS'>) {
  return getChallengeTtlSeconds(env) + CHALLENGE_STORE_MARGIN_SECONDS + DRAIN_MARGIN_SECONDS
}

type EndpointView = { endpoint: PimpEndpoint; previousPricing: PreviousPricing[] }

export type ResolvedEndpoint =
  | ({ status: 'active' | 'paused' } & EndpointView)
  | { status: 'deleted'; drain: EndpointView | null }

/** The store could not say what state an endpoint is in. */
export class EndpointStoreError extends Error {}

export async function resolveEndpoint(env: Bindings, id: string): Promise<ResolvedEndpoint | null> {
  const [stored, copy] = await Promise.allSettled([
    execute(env, [
      ['get', endpointDocKey(id)],
      ['get', endpointDrainKey(id)],
    ]),
    Promise.resolve().then(() => env.ENDPOINTS.get(id)),
  ])
  if (stored.status === 'rejected') throw storeError(stored.reason)
  const [document, drain] = stored.value as [string | null, string | null]

  if (document !== null) {
    const record = JSON.parse(document) as ManagedRecord | Tombstone
    if (record.status !== 'deleted') return toResolved(env, record)
    if (drain === null) return { status: 'deleted', drain: null }
    const last = JSON.parse(drain) as ManagedRecord
    return {
      status: 'deleted',
      drain: {
        endpoint: await hydrateEndpoint(env, last),
        previousPricing: last.previousPricing ?? [],
      },
    }
  }

  if (copy.status === 'rejected') throw copy.reason
  return copy.value ? toResolved(env, JSON.parse(copy.value) as RawStoredEndpoint) : null
}

/** KV only. For callers that may answer from the copy when the store is down. */
export async function resolveKvEndpoint(env: Bindings, id: string): Promise<ResolvedEndpoint | null> {
  const raw = await env.ENDPOINTS.get(id)
  return raw ? toResolved(env, JSON.parse(raw) as RawStoredEndpoint) : null
}

async function toResolved(env: Bindings, record: RawStoredEndpoint): Promise<ResolvedEndpoint> {
  const managed = record as Partial<ManagedRecord>
  return {
    status: managed.status === 'paused' ? 'paused' : 'active',
    endpoint: await hydrateEndpoint(env, record),
    previousPricing: managed.previousPricing ?? [],
  }
}

export function readDocument(env: Bindings, id: string) {
  return executeOne<string | null>(env, ['get', endpointDocKey(id)])
}

async function runSave(
  env: Bindings,
  record: ManagedRecord,
  expectedRaw: string,
  maxEndpoints: number,
  fromIndex?: string,
) {
  return executeOne<number>(env, [
    'save',
    endpointDocKey(record.id),
    ownerIndexKey(record.owner.address),
    expectedRaw,
    JSON.stringify(record),
    record.managedAt,
    record.id,
    maxEndpoints,
    fromIndex,
  ])
}

export type CreateResult = 'ok' | 'limit' | 'conflict'

/** KV first, then the store: the id is random and unpublished, so a failed save leaves nothing usable. */
export async function createManaged(env: Bindings, record: ManagedRecord): Promise<CreateResult> {
  await env.ENDPOINTS.put(record.id, kvCopy(record))
  const discard = async () => {
    try {
      await env.ENDPOINTS.delete(record.id)
    } catch (error) {
      logWarn('MIRROR', `orphan copy left id=${record.id} error=${formatError(error)}`)
    }
  }
  let saved: number
  try {
    saved = await runSave(env, record, '', MAX_ENDPOINTS_PER_OWNER)
  } catch (error) {
    await discard()
    throw error
  }
  if (saved === 1) return 'ok'
  await discard()
  return saved === -1 ? 'limit' : 'conflict'
}

/** Compare-and-swap on the document read by the caller; false means another write won. */
export async function saveManaged(env: Bindings, expectedRaw: string, next: ManagedRecord) {
  if ((await runSave(env, next, expectedRaw, 0)) !== 1) return false
  if (!(await withKvRetry(() => env.ENDPOINTS.put(next.id, kvCopy(next))))) {
    // The proxy reads the store; the next write repairs the copy.
    logError('MIRROR', `copy not written id=${next.id} rev=${next.rev}`)
  }
  return true
}

/** What a refusal needs to word itself: who manages the endpoint and where it pays. */
type NotOwner = { kind: 'not_owner'; owner: string; ownerType: EndpointOwner['type']; payout?: string }

export type ClaimResult =
  | { kind: 'ok'; record: ManagedRecord }
  | NotOwner
  | { kind: 'not_found' }
  | { kind: 'deleted' }
  | { kind: 'limit' }

function notOwner(owner: EndpointOwner, record: RawStoredEndpoint): NotOwner {
  return {
    kind: 'not_owner',
    owner: owner.address,
    ownerType: owner.type,
    payout: usdcRecipient(record),
  }
}

/**
 * The record that managing a KV-only endpoint would create, still owned by its wallet. Null when
 * there is none. A copy of an account's endpoint is never given to the wallet it pays.
 */
async function readUnmanaged(env: Bindings, id: string) {
  const copy = await env.ENDPOINTS.get(id)
  if (!copy) return null
  const stored = JSON.parse(copy) as RawStoredEndpoint & Partial<ManagedRecord>
  if (stored.owner?.type === 'account') return null
  let owner: EndpointOwner
  try {
    owner = resolveStoredOwner(stored, normalizeStoredPayments(stored))
  } catch {
    return null
  }
  const record: ManagedRecord = {
    ...stored,
    id,
    owner: stored.owner ?? createWalletOwner({ chainId: owner.chainId, recipient: owner.address }),
    name: new URL(stored.originUrl).host,
    // A pause recorded in the copy survives the loss of the stored document.
    status: stored.status === 'paused' ? 'paused' : 'active',
    rev: 1,
    managedAt: Date.now(),
  }
  return record
}

async function copyAfterSave(env: Bindings, record: ManagedRecord) {
  if (!(await withKvRetry(() => env.ENDPOINTS.put(record.id, kvCopy(record))))) {
    logError('MIRROR', `copy not written id=${record.id} rev=${record.rev}`)
  }
}

export async function claimManaged(env: Bindings, id: string, address: string): Promise<ClaimResult> {
  const mine = (owner: string) => owner.toLowerCase() === address.toLowerCase()
  // Twice: a lost race means another claim of the same id just created the document.
  for (let attempt = 0; attempt < 2; attempt++) {
    const existing = await readDocument(env, id)
    if (existing !== null) {
      const record = JSON.parse(existing) as ManagedRecord | Tombstone
      if (record.status === 'deleted') {
        return mine(record.owner.address) ? { kind: 'deleted' } : { kind: 'not_found' }
      }
      return mine(record.owner.address) ? { kind: 'ok', record } : notOwner(record.owner, record)
    }

    const record = await readUnmanaged(env, id)
    if (!record) return { kind: 'not_found' }
    if (!mine(record.owner.address)) return notOwner(record.owner, record)

    const saved = await runSave(env, record, '', MAX_ENDPOINTS_PER_OWNER)
    if (saved === -1) return { kind: 'limit' }
    if (saved === 1) {
      await copyAfterSave(env, record)
      return { kind: 'ok', record }
    }
  }
  return { kind: 'not_found' }
}

export type MoveResult = ClaimResult | { kind: 'conflict' }

/**
 * Hands an endpoint managed by `wallet` to another owner. The caller has verified the wallet's
 * signature. Name, prices, keys, payout and history stay.
 */
export async function moveManaged(
  env: Bindings,
  id: string,
  wallet: string,
  target: EndpointOwner,
): Promise<MoveResult> {
  const mine = (owner: string) => owner.toLowerCase() === wallet.toLowerCase()
  for (let attempt = 0; attempt < 3; attempt++) {
    const existing = await readDocument(env, id)
    let record: ManagedRecord
    let fromIndex: string | undefined
    if (existing !== null) {
      const current = JSON.parse(existing) as ManagedRecord | Tombstone
      if (current.status === 'deleted') {
        return mine(current.owner.address) ? { kind: 'deleted' } : { kind: 'not_found' }
      }
      if (!mine(current.owner.address)) return notOwner(current.owner, current)
      record = { ...current, owner: target, rev: current.rev + 1 }
      fromIndex = ownerIndexKey(current.owner.address)
    } else {
      const unmanaged = await readUnmanaged(env, id)
      if (!unmanaged) return { kind: 'not_found' }
      if (!mine(unmanaged.owner.address)) return notOwner(unmanaged.owner, unmanaged)
      record = { ...unmanaged, owner: target }
    }

    const saved = await runSave(env, record, existing ?? '', MAX_ENDPOINTS_PER_OWNER, fromIndex)
    if (saved === -1) return { kind: 'limit' }
    if (saved === 1) {
      await copyAfterSave(env, record)
      return { kind: 'ok', record }
    }
  }
  return { kind: 'conflict' }
}

export type DeleteResult = 'ok' | 'conflict' | 'cleanup_pending'

export async function deleteManaged(
  env: Bindings,
  expectedRaw: string,
  record: ManagedRecord,
): Promise<DeleteResult> {
  const tombstone: Tombstone = {
    id: record.id,
    name: record.name,
    owner: record.owner,
    status: 'deleted',
    deletedAt: Date.now(),
    rev: record.rev + 1,
    callCount: record.callCount,
  }
  const result = await executeOne<number>(env, [
    'delete',
    endpointDocKey(record.id),
    endpointDrainKey(record.id),
    expectedRaw,
    JSON.stringify(tombstone),
    getDrainSeconds(env),
  ])
  if (result !== 1) return 'conflict'
  return (await removeCopy(env, record.id)) ? 'ok' : 'cleanup_pending'
}

/** Removes the KV copy (and with it the encrypted secrets). Safe to repeat. */
export async function removeCopy(env: Bindings, id: string) {
  const removed = await withKvRetry(() => env.ENDPOINTS.delete(id))
  if (!removed) logError('MIRROR', `copy not deleted id=${id}`)
  return removed
}

/**
 * Applies new pricing or payment entries, remembering the old price and `usdcbase` recipient for
 * quotes still in flight. Returns null when the window is full: nothing remembered is dropped early.
 */
export function withTerms(
  record: ManagedRecord,
  terms: { pricing?: Pricing; payments?: ManagedRecord['payments'] },
  now: number,
  drainSeconds: number,
): ManagedRecord | null {
  const { pricing, payments } = terms
  const next: ManagedRecord = payments ? { ...record, payments } : record
  const repriced = pricing !== undefined && !samePricing(record, pricing)
  const oldRecipient = payments ? usdcRecipient(record) : undefined
  const redirected =
    oldRecipient !== undefined && oldRecipient.toLowerCase() !== usdcRecipient(next)?.toLowerCase()
  if (!repriced && !redirected) return next

  let unexpired = (record.previousPricing ?? []).filter((previous) => previous.until > now)
  if (unexpired.length >= MAX_PREVIOUS_PRICINGS) return null
  // Until now an absent `payTo` meant the recipient being replaced.
  if (redirected) unexpired = unexpired.map((previous) => ({ payTo: oldRecipient, ...previous }))

  const { priceAtomic, routePricesAtomic } = record
  let changed = next
  if (repriced) {
    const { priceAtomic: _, routePricesAtomic: __, ...rest } = next
    changed = { ...rest, ...pricing }
  }
  return {
    ...changed,
    previousPricing: [
      ...unexpired,
      {
        ...(priceAtomic ? { priceAtomic } : {}),
        ...(routePricesAtomic ? { routePricesAtomic } : {}),
        ...(redirected ? { payTo: oldRecipient } : {}),
        until: now + drainSeconds * 1000,
      },
    ],
  }
}

export function withPricing(
  record: ManagedRecord,
  pricing: Pricing,
  now: number,
  drainSeconds: number,
): ManagedRecord | null {
  return withTerms(record, { pricing }, now, drainSeconds)
}

function samePricing(a: Pricing, b: Pricing) {
  const canonical = (pricing: Pricing) => {
    const routes = Object.entries(pricing.routePricesAtomic ?? {}).sort(([x], [y]) => (x < y ? -1 : 1))
    return JSON.stringify(routes.length > 0 ? routes : (pricing.priceAtomic ?? null))
  }
  return canonical(a) === canonical(b)
}

async function withKvRetry(write: () => Promise<unknown>) {
  try {
    await write()
    return true
  } catch {
    await new Promise((resolve) => setTimeout(resolve, KV_RETRY_DELAY_MS))
  }
  try {
    await write()
    return true
  } catch (error) {
    logWarn('MIRROR', `retry failed error=${formatError(error)}`)
    return false
  }
}

function storeError(error: unknown) {
  return new EndpointStoreError(formatError(error))
}

function formatError(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
