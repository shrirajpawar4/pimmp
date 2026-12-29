/**
 * Console-managed endpoints. Redis holds the authoritative record and KV holds a copy; unmanaged
 * endpoints keep using KV alone.
 */
import { logError, logWarn } from './log.js'
import {
  createWalletOwner,
  hydrateEndpoint,
  normalizeStoredPayments,
  resolveStoredOwner,
} from './registry.js'
import { CHALLENGE_STORE_MARGIN_SECONDS, getChallengeTtlSeconds, getRawRedis } from './replay.js'
import type {
  Bindings,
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

export const SAVE_SCRIPT = `local cur = redis.call('GET', KEYS[1])
if (cur or '') ~= ARGV[1] then return 0 end
if tonumber(ARGV[5]) > 0 and redis.call('ZCARD', KEYS[2]) >= tonumber(ARGV[5]) then return -1 end
redis.call('SET', KEYS[1], ARGV[2])
redis.call('ZADD', KEYS[2], 'NX', ARGV[3], ARGV[4])
return 1`

export const DELETE_SCRIPT = `if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[2], ARGV[1], 'EX', ARGV[3])
redis.call('SET', KEYS[1], ARGV[2])
return 1`

export const MOVE_SCRIPT = `if ARGV[4] == '1' and redis.call('LLEN', KEYS[2]) >= tonumber(ARGV[3]) then return -1 end
if redis.call('LREM', KEYS[1], 1, ARGV[1]) == 0 then return 0 end
redis.call('LPUSH', KEYS[2], ARGV[2])
redis.call('LTRIM', KEYS[2], 0, tonumber(ARGV[3]) - 1)
return 1`

export function endpointDocKey(id: string) {
  return `pimpp:endpoint:${id}`
}

export function endpointDrainKey(id: string) {
  return `pimpp:endpoint-drain:${id}`
}

export function ownerIndexKey(address: string) {
  return `pimpp:owner:${address.toLowerCase()}:endpoints`
}

/** How long a deleted endpoint, or a replaced price, can still be paid against. */
export function getDrainSeconds(env: Pick<Bindings, 'PIMP_CHALLENGE_TTL_SECONDS'>) {
  return getChallengeTtlSeconds(env) + CHALLENGE_STORE_MARGIN_SECONDS + DRAIN_MARGIN_SECONDS
}

type EndpointView = { endpoint: PimpEndpoint; previousPricing: PreviousPricing[] }

export type ResolvedEndpoint =
  | ({ status: 'active' | 'paused' } & EndpointView)
  | { status: 'deleted'; drain: EndpointView | null }

/** Redis could not say what state an endpoint is in. */
export class EndpointStoreError extends Error {}

export async function resolveEndpoint(env: Bindings, id: string): Promise<ResolvedEndpoint | null> {
  const [document, copy] = await Promise.allSettled([
    readDocument(env, id),
    Promise.resolve().then(() => env.ENDPOINTS.get(id)),
  ])
  if (document.status === 'rejected') throw storeError(document.reason)

  if (document.value !== null) {
    const record = JSON.parse(document.value) as ManagedRecord | Tombstone
    if (record.status !== 'deleted') return toResolved(env, record)
    let drain: string | null
    try {
      drain = await getRawRedis(env).get<string>(endpointDrainKey(id))
    } catch (error) {
      throw storeError(error)
    }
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

/** KV only. For callers that may answer from the copy when Redis is down. */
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
  return getRawRedis(env).get<string>(endpointDocKey(id))
}

async function runSave(
  env: Bindings,
  record: ManagedRecord,
  expectedRaw: string,
  maxEndpoints: number,
) {
  const result = await getRawRedis(env).eval<string[], number>(
    SAVE_SCRIPT,
    [endpointDocKey(record.id), ownerIndexKey(record.owner.address)],
    [expectedRaw, JSON.stringify(record), String(record.managedAt), record.id, String(maxEndpoints)],
  )
  return Number(result)
}

export type CreateResult = 'ok' | 'limit' | 'conflict'

/** KV first, then Redis: the id is random and unpublished, so a failed save leaves nothing usable. */
export async function createManaged(env: Bindings, record: ManagedRecord): Promise<CreateResult> {
  await env.ENDPOINTS.put(record.id, JSON.stringify(record))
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
  if (!(await withKvRetry(() => env.ENDPOINTS.put(next.id, JSON.stringify(next))))) {
    // The proxy reads Redis; the next write repairs the copy.
    logError('MIRROR', `copy not written id=${next.id} rev=${next.rev}`)
  }
  return true
}

export type ClaimResult =
  | { kind: 'ok'; record: ManagedRecord }
  | { kind: 'not_found' }
  | { kind: 'not_owner'; owner: string }
  | { kind: 'deleted' }
  | { kind: 'limit' }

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
      return mine(record.owner.address)
        ? { kind: 'ok', record }
        : { kind: 'not_owner', owner: record.owner.address }
    }

    const copy = await env.ENDPOINTS.get(id)
    if (!copy) return { kind: 'not_found' }
    const stored = JSON.parse(copy) as RawStoredEndpoint & Partial<ManagedRecord>
    let owner: ManagedRecord['owner']
    try {
      owner = resolveStoredOwner(stored, normalizeStoredPayments(stored))
    } catch {
      return { kind: 'not_found' }
    }
    if (!mine(owner.address)) return { kind: 'not_owner', owner: owner.address }

    const record: ManagedRecord = {
      ...stored,
      id,
      owner: stored.owner ?? createWalletOwner({ chainId: owner.chainId, recipient: owner.address }),
      name: new URL(stored.originUrl).host,
      // A pause recorded in the copy survives the loss of the Redis document.
      status: stored.status === 'paused' ? 'paused' : 'active',
      rev: 1,
      managedAt: Date.now(),
    }
    const saved = await runSave(env, record, '', MAX_ENDPOINTS_PER_OWNER)
    if (saved === -1) return { kind: 'limit' }
    if (saved === 1) {
      if (!(await withKvRetry(() => env.ENDPOINTS.put(id, JSON.stringify(record))))) {
        logError('MIRROR', `copy not written id=${id} rev=1`)
      }
      return { kind: 'ok', record }
    }
  }
  return { kind: 'not_found' }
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
  const result = await getRawRedis(env).eval<string[], number>(
    DELETE_SCRIPT,
    [endpointDocKey(record.id), endpointDrainKey(record.id)],
    [expectedRaw, JSON.stringify(tombstone), String(getDrainSeconds(env))],
  )
  if (Number(result) !== 1) return 'conflict'
  return (await removeCopy(env, record.id)) ? 'ok' : 'cleanup_pending'
}

/** Removes the KV copy (and with it the encrypted secrets). Safe to repeat. */
export async function removeCopy(env: Bindings, id: string) {
  const removed = await withKvRetry(() => env.ENDPOINTS.delete(id))
  if (!removed) logError('MIRROR', `copy not deleted id=${id}`)
  return removed
}

/**
 * Applies new pricing, remembering the old one for quotes still in flight. Returns null when the
 * window is full: a remembered price is never dropped early.
 */
export function withPricing(
  record: ManagedRecord,
  pricing: Pricing,
  now: number,
  drainSeconds: number,
): ManagedRecord | null {
  if (samePricing(record, pricing)) return record
  const unexpired = (record.previousPricing ?? []).filter((previous) => previous.until > now)
  if (unexpired.length >= MAX_PREVIOUS_PRICINGS) return null
  const { priceAtomic, routePricesAtomic, ...rest } = record
  return {
    ...rest,
    ...pricing,
    previousPricing: [
      ...unexpired,
      {
        ...(priceAtomic ? { priceAtomic } : {}),
        ...(routePricesAtomic ? { routePricesAtomic } : {}),
        until: now + drainSeconds * 1000,
      },
    ],
  }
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
