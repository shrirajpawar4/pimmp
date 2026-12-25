import { Store } from 'mppx/server'

import { getRedis } from './replay.js'
import type { Bindings } from './types.js'

/** The subset of the Upstash Redis client the replay store needs (and tests can fake). */
export type ReplayRedis = {
  del(...keys: string[]): Promise<unknown>
  eval(script: string, keys: string[], args: string[]): Promise<unknown>
  get(key: string): Promise<unknown>
  set(
    key: string,
    value: string,
    options?: { nx?: boolean; px?: number; pxat?: number },
  ): Promise<unknown>
}

// Values are stored with a non-JSON prefix so the Upstash client never auto-parses them and
// compare-and-swap can match the exact stored text.
const VALUE_PREFIX = 'm:'
const MAX_UPDATE_ATTEMPTS = 32

const CAS_SCRIPT = `
local cur = redis.call('GET', KEYS[1])
if ARGV[1] == 'absent' then
  if cur then return 0 end
elseif cur ~= ARGV[2] then
  return 0
end
if ARGV[3] == 'del' then
  redis.call('DEL', KEYS[1])
else
  redis.call('SET', KEYS[1], ARGV[4], 'KEEPTTL')
end
return 1
`

const RELEASE_CLAIM_SCRIPT = `
local cur = redis.call('GET', KEYS[1])
if not cur then return 0 end
local ok, decoded = pcall(cjson.decode, string.sub(cur, 3))
if ok and type(decoded) == 'table' and decoded.owner == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`

function encode(value: unknown) {
  return `${VALUE_PREFIX}${JSON.stringify(value)}`
}

function decode(raw: unknown) {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== 'string' || !raw.startsWith(VALUE_PREFIX)) return null
  return JSON.parse(raw.slice(VALUE_PREFIX.length)) as unknown
}

/**
 * Atomic mppx replay store on Upstash Redis. mppx's `Store.upstash` only reports atomic support
 * when the client has an `update` method, which `@upstash/redis` does not, so the atomic
 * primitives are built here: `tryClaim` is a single `SET NX PXAT` and `update` is a Lua
 * compare-and-swap retried against fresh reads (it keeps the key's existing TTL via KEEPTTL).
 */
export function createTempoReplayStore(redis: ReplayRedis, keyPrefix = '') {
  return Store.from(
    {
      async get(key: string) {
        return decode(await redis.get(key)) as never
      },
      async put(key: string, value: unknown, options?: { ttlMs?: number }) {
        const ttlMs = options?.ttlMs
        // Without the TTL, settled-receipt markers (and anything else put with `ttlMs`) would live forever.
        if (ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0) {
          await redis.set(key, encode(value), { px: Math.ceil(ttlMs) })
        } else {
          await redis.set(key, encode(value))
        }
      },
      async delete(key: string) {
        await redis.del(key)
      },
      async update(
        key: string,
        fn: (current: never) => { op: 'noop' | 'set' | 'delete'; result: unknown; value?: unknown },
      ) {
        for (let attempt = 0; attempt < MAX_UPDATE_ATTEMPTS; attempt += 1) {
          const rawCurrent = await redis.get(key)
          const raw = typeof rawCurrent === 'string' && rawCurrent.startsWith(VALUE_PREFIX) ? rawCurrent : null
          const change = fn(decode(raw) as never)
          if (change.op === 'noop') return change.result as never
          const applied = await redis.eval(
            CAS_SCRIPT,
            [key],
            [
              raw === null ? 'absent' : 'present',
              raw ?? '',
              change.op === 'delete' ? 'del' : 'set',
              change.op === 'set' ? encode(change.value) : '',
            ],
          )
          if (Number(applied) === 1) return change.result as never
        }
        throw new Error(`replay store update of "${key}" conflicted ${MAX_UPDATE_ATTEMPTS} times`)
      },
      async tryClaim(key: string, expires: number, owner?: string) {
        if (!Number.isFinite(expires) || expires <= Date.now()) return false
        const result = await redis.set(
          key,
          encode({ expires, type: 'mppx:replay', ...(owner === undefined ? {} : { owner }) }),
          { nx: true, pxat: Math.ceil(expires) },
        )
        return result === 'OK'
      },
      async releaseClaim(key: string, owner: string) {
        await redis.eval(RELEASE_CLAIM_SCRIPT, [key], [owner])
      },
    } as never,
    { keyPrefix },
  ) as Store.AtomicStore
}

/** @internal exported for tests. */
export function getTempoRedis(env: Bindings) {
  const redis = getRedis(env)
  return {
    del: (...keys: string[]) => redis.del(...keys),
    eval: (script: string, keys: string[], args: string[]) => redis.eval(script, keys, args),
    get: (key: string) => redis.get(key),
    set: (key: string, value: string, options?: { nx?: boolean; px?: number; pxat?: number }) => {
      if (options?.nx && options.pxat) return redis.set(key, value, { nx: true, pxat: options.pxat })
      if (options?.px) return redis.set(key, value, { px: options.px })
      return redis.set(key, value)
    },
  }
}
