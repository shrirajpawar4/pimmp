import { DELETE_SCRIPT, MOVE_SCRIPT, SAVE_SCRIPT } from '../../src/managed.js'
import { RELEASE_SCRIPT } from '../../src/replay.js'
import type { Bindings } from '../../src/types.js'

export const REDIS_URL = 'https://redis.example.com'

type Entry = { expiresAt?: number; value: string }

/**
 * Minimal in-memory Upstash REST fake. Commands execute synchronously per request, so SET NX is
 * atomic exactly like Redis.
 */
export class FakeRedis {
  readonly store = new Map<string, Entry>()
  readonly lists = new Map<string, string[]>()
  readonly zsets = new Map<string, Map<string, number>>()
  readonly hashes = new Map<string, Map<string, string>>()
  readonly commands: unknown[][] = []
  /** Return true to make the request fail with HTTP 500. */
  fail?: (command: unknown[]) => boolean

  /** Absolute expiry (epoch ms) of a key set with EX/PX/PXAT, or undefined if it has none. */
  expiresAt(key: string) {
    return this.store.get(key)?.expiresAt
  }

  get(key: string) {
    const entry = this.store.get(key)
    if (!entry) return null
    if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      this.store.delete(key)
      return null
    }
    return entry.value
  }

  private run(command: unknown[]): unknown {
    const [name, ...args] = command
    switch (String(name).toLowerCase()) {
      case 'get':
        return this.get(String(args[0]))
      case 'set': {
        const key = String(args[0])
        const value = String(args[1])
        const flags = args.slice(2).map((arg) => String(arg).toLowerCase())
        const nx = flags.includes('nx')
        const xx = flags.includes('xx')
        const exIndex = flags.indexOf('ex')
        const pxatIndex = flags.indexOf('pxat')
        const pxIndex = flags.indexOf('px')
        const exists = this.get(key) !== null
        if ((nx && exists) || (xx && !exists)) return null
        this.store.set(key, {
          value,
          expiresAt:
            exIndex >= 0
              ? Date.now() + Number(args[2 + exIndex + 1]) * 1000
              : pxIndex >= 0
                ? Date.now() + Number(args[2 + pxIndex + 1])
                : pxatIndex >= 0
                  ? Number(args[2 + pxatIndex + 1])
                  : undefined,
        })
        return 'OK'
      }
      case 'del': {
        const key = String(args[0])
        const removed = [this.store.delete(key), this.lists.delete(key)]
        return removed.some(Boolean) ? 1 : 0
      }
      case 'getdel': {
        const value = this.get(String(args[0]))
        this.store.delete(String(args[0]))
        return value
      }
      case 'mget':
        return args.map((key) => this.get(String(key)))
      case 'incr': {
        const key = String(args[0])
        const next = Number(this.get(key) ?? 0) + 1
        const existing = this.store.get(key)
        this.store.set(key, { value: String(next), expiresAt: existing?.expiresAt })
        return next
      }
      case 'expire': {
        const entry = this.store.get(String(args[0]))
        if (!entry) return 0
        entry.expiresAt = Date.now() + Number(args[1]) * 1000
        return 1
      }
      case 'eval': {
        // eval script numkeys key... arg... Each script is emulated by its exact text.
        const count = Number(args[1])
        const keys = args.slice(2, 2 + count).map(String)
        const argv = args.slice(2 + count).map(String)
        return this.evaluate(String(args[0]), keys, argv)
      }
      case 'llen':
        return this.lists.get(String(args[0]))?.length ?? 0
      case 'lrem': {
        // Only the positive-count form the gateway uses.
        const list = this.lists.get(String(args[0])) ?? []
        let remaining = Number(args[1])
        let removed = 0
        const kept = list.filter((value) => {
          if (value !== String(args[2]) || remaining === 0) return true
          remaining -= 1
          removed += 1
          return false
        })
        this.lists.set(String(args[0]), kept)
        return removed
      }
      case 'zadd': {
        const key = String(args[0])
        const nx = String(args[1]).toLowerCase() === 'nx'
        const [score, member] = args.slice(nx ? 2 : 1)
        const set = this.zsets.get(key) ?? new Map<string, number>()
        this.zsets.set(key, set)
        const exists = set.has(String(member))
        if (!(nx && exists)) set.set(String(member), Number(score))
        return exists ? 0 : 1
      }
      case 'zcard':
        return this.zsets.get(String(args[0]))?.size ?? 0
      case 'zrange': {
        const members = [...(this.zsets.get(String(args[0])) ?? [])]
          .sort(([a, x], [b, y]) => x - y || (a < b ? -1 : 1))
          .map(([member]) => member)
        const stop = Number(args[2])
        return members.slice(Number(args[1]), stop === -1 ? undefined : stop + 1)
      }
      case 'hincrby':
      case 'hsetnx': {
        const key = String(args[0])
        const hash = this.hashes.get(key) ?? new Map<string, string>()
        this.hashes.set(key, hash)
        const field = String(args[1])
        if (String(name).toLowerCase() === 'hsetnx') {
          if (hash.has(field)) return 0
          hash.set(field, String(args[2]))
          return 1
        }
        const next = BigInt(hash.get(field) ?? 0) + BigInt(String(args[2]))
        hash.set(field, String(next))
        return Number(next)
      }
      case 'hgetall':
        return [...(this.hashes.get(String(args[0])) ?? [])].flat()
      case 'lpush': {
        const key = String(args[0])
        const list = this.lists.get(key) ?? []
        list.unshift(...args.slice(1).map(String))
        this.lists.set(key, list)
        return list.length
      }
      case 'ltrim': {
        const key = String(args[0])
        const list = this.lists.get(key) ?? []
        this.lists.set(key, list.slice(Number(args[1]), Number(args[2]) + 1))
        return 'OK'
      }
      case 'lrange': {
        const list = this.lists.get(String(args[0])) ?? []
        const stop = Number(args[2])
        return list.slice(Number(args[1]), stop === -1 ? undefined : stop + 1)
      }
      default:
        throw new Error(`FakeRedis: unsupported command ${String(name)}`)
    }
  }

  private evaluate(script: string, keys: string[], argv: string[]): number {
    const [first = '', second = ''] = keys
    if (script === RELEASE_SCRIPT) {
      if (this.get(first) !== argv[0]) return 0
      this.store.delete(first)
      return 1
    }
    if (script === SAVE_SCRIPT) {
      const [expected, next, score, id, max] = argv
      if ((this.get(first) ?? '') !== expected) return 0
      if (Number(max) > 0 && Number(this.run(['zcard', second])) >= Number(max)) return -1
      this.run(['set', first, next])
      this.run(['zadd', second, 'NX', score, id])
      return 1
    }
    if (script === DELETE_SCRIPT) {
      const [expected, tombstone, seconds] = argv
      if (this.get(first) !== expected) return 0
      this.run(['set', second, expected, 'EX', seconds])
      this.run(['set', first, tombstone])
      return 1
    }
    if (script === MOVE_SCRIPT) {
      const [raw, next, cap, refuseWhenFull] = argv
      if (refuseWhenFull === '1' && Number(this.run(['llen', second])) >= Number(cap)) return -1
      if (this.run(['lrem', first, 1, raw]) === 0) return 0
      this.run(['lpush', second, next])
      this.run(['ltrim', second, 0, Number(cap) - 1])
      return 1
    }
    throw new Error('FakeRedis: unsupported script')
  }

  handle(body: unknown, base64 = false) {
    const pipeline = Array.isArray(body) && Array.isArray(body[0])
    const commands = (pipeline ? body : [body]) as unknown[][]
    for (const command of commands) {
      this.commands.push(command)
      if (this.fail?.(command)) {
        return new Response('redis unavailable', { status: 500 })
      }
    }
    const results = commands.map((command) => {
      const result = this.run(command)
      return { result: base64 ? encode(result) : result }
    })
    return new Response(JSON.stringify(pipeline ? results : results[0]), {
      headers: { 'content-type': 'application/json' },
    })
  }
}

/** What Upstash does when asked for `Upstash-Encoding: base64` (the client's default). */
function encode(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(encode)
  if (typeof value !== 'string' || value === 'OK') return value
  return Buffer.from(value, 'utf8').toString('base64')
}

/** Routes Redis REST calls to the fake and everything else to `upstream`. */
export function installFetch(
  redis: FakeRedis,
  upstream: (request: Request) => Promise<Response> | Response = () =>
    new Response('unexpected fetch', { status: 599 }),
) {
  const calls: Request[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    // Do not re-wrap Requests: copied abort signals follow their source only weakly.
    const request = input instanceof Request && !init ? input : new Request(input as RequestInfo, init)
    if (request.url.startsWith(REDIS_URL)) {
      return redis.handle(await request.json(), request.headers.get('upstash-encoding') === 'base64')
    }
    calls.push(request)
    return upstream(request)
  }) as typeof fetch
  return { upstreamCalls: calls }
}

export function createRedisEnv(overrides: Partial<Bindings> = {}) {
  return {
    BASE_RPC_URL: 'https://base.example.com',
    ENDPOINTS: {} as KVNamespace,
    GATEWAY_CACHE: {} as KVNamespace,
    PIMP_DATA_KEY: btoa('12345678901234567890123456789012'),
    PIMP_SECRET: 'secret',
    UPSTASH_REDIS_REST_TOKEN: 'token',
    UPSTASH_REDIS_REST_URL: REDIS_URL,
    ...overrides,
  } as Bindings
}
