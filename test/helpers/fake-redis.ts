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
        return this.store.delete(String(args[0])) ? 1 : 0
      }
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
        // Emulates the compare-and-delete release script: eval script numkeys key arg
        const key = String(args[2])
        const expected = String(args[3])
        if (this.get(key) === expected) {
          this.store.delete(key)
          return 1
        }
        return 0
      }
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

  handle(body: unknown) {
    const pipeline = Array.isArray(body) && Array.isArray(body[0])
    const commands = (pipeline ? body : [body]) as unknown[][]
    for (const command of commands) {
      this.commands.push(command)
      if (this.fail?.(command)) {
        return new Response('redis unavailable', { status: 500 })
      }
    }
    const results = commands.map((command) => ({ result: this.run(command) }))
    return new Response(JSON.stringify(pipeline ? results : results[0]), {
      headers: { 'content-type': 'application/json' },
    })
  }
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
      return redis.handle(await request.json())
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
