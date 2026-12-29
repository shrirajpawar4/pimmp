import { Store } from 'mppx/server'

import { executeOne } from './store.js'
import type { Bindings } from './types.js'

/** The storage operations the replay store needs (and tests can fake). */
export type ReplayBackend = {
  /** Writes `next` (null deletes) only while the key holds `expected` (null: is absent), keeping its expiry. */
  cas(key: string, expected: string | null, next: string | null): Promise<boolean>
  del(key: string): Promise<unknown>
  get(key: string): Promise<unknown>
  /** Deletes a claim only while `owner` holds it. */
  releaseOwned(key: string, owner: string): Promise<unknown>
  set(
    key: string,
    value: string,
    options?: { nx?: boolean; px?: number; pxat?: number },
  ): Promise<boolean>
}

// Marks values written by this store; compare-and-swap matches the exact stored text.
const VALUE_PREFIX = 'm:'
const MAX_UPDATE_ATTEMPTS = 32

function encode(value: unknown) {
  return `${VALUE_PREFIX}${JSON.stringify(value)}`
}

function decode(raw: unknown) {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== 'string' || !raw.startsWith(VALUE_PREFIX)) return null
  return JSON.parse(raw.slice(VALUE_PREFIX.length)) as unknown
}

/**
 * Atomic mppx replay store on the gateway's storage: `tryClaim` is a single set-if-absent and
 * `update` is a compare-and-swap retried against fresh reads (it keeps the key's existing TTL).
 */
export function createTempoReplayStore(backend: ReplayBackend, keyPrefix = '') {
  return Store.from(
    {
      async get(key: string) {
        return decode(await backend.get(key)) as never
      },
      async put(key: string, value: unknown, options?: { ttlMs?: number }) {
        const ttlMs = options?.ttlMs
        // Without the TTL, settled-receipt markers (and anything else put with `ttlMs`) would live forever.
        if (ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0) {
          await backend.set(key, encode(value), { px: Math.ceil(ttlMs) })
        } else {
          await backend.set(key, encode(value))
        }
      },
      async delete(key: string) {
        await backend.del(key)
      },
      async update(
        key: string,
        fn: (current: never) => { op: 'noop' | 'set' | 'delete'; result: unknown; value?: unknown },
      ) {
        for (let attempt = 0; attempt < MAX_UPDATE_ATTEMPTS; attempt += 1) {
          const rawCurrent = await backend.get(key)
          const raw = typeof rawCurrent === 'string' && rawCurrent.startsWith(VALUE_PREFIX) ? rawCurrent : null
          const change = fn(decode(raw) as never)
          if (change.op === 'noop') return change.result as never
          const next = change.op === 'delete' ? null : encode(change.value)
          if (await backend.cas(key, raw, next)) return change.result as never
        }
        throw new Error(`replay store update of "${key}" conflicted ${MAX_UPDATE_ATTEMPTS} times`)
      },
      async tryClaim(key: string, expires: number, owner?: string) {
        if (!Number.isFinite(expires) || expires <= Date.now()) return false
        return backend.set(
          key,
          encode({ expires, type: 'mppx:replay', ...(owner === undefined ? {} : { owner }) }),
          { nx: true, pxat: Math.ceil(expires) },
        )
      },
      async releaseClaim(key: string, owner: string) {
        await backend.releaseOwned(key, owner)
      },
    } as never,
    { keyPrefix },
  ) as Store.AtomicStore
}

/** @internal exported for tests. */
export function getTempoBackend(env: Bindings): ReplayBackend {
  return {
    cas: (key, expected, next) => executeOne<boolean>(env, ['cas', key, expected, next]),
    del: (key) => executeOne(env, ['del', key]),
    get: (key) => executeOne(env, ['get', key]),
    releaseOwned: (key, owner) => executeOne(env, ['releaseOwned', key, owner]),
    set: (key, value, options) =>
      executeOne<boolean>(env, options ? ['set', key, value, options] : ['set', key, value]),
  }
}
