/**
 * The real `Store` on in-memory SQLite, standing in for the Durable Object. The Node tests reach
 * it through a stub namespace, the way the Worker reaches the object.
 */
import { DatabaseSync } from 'node:sqlite'

import { type Command, type Sql, Store, UNPAID_ROWS_PER_DAY } from '../../src/store.js'
import type { Bindings } from '../../src/types.js'

export type Entry = { expiresAt?: number; value: string }
export type Batch = { commands: Command[]; unpaid: boolean; rowsWritten: number }

export class TestStore {
  readonly db = new DatabaseSync(':memory:')
  /** Every executed command, in order. */
  readonly commands: unknown[][] = []
  /** Every committed call. */
  readonly batches: Batch[] = []
  /** Return true for any command of a call to reject the call before it runs. */
  fail?: (command: unknown[]) => boolean
  /** Return true for any command of a call to reject the call after it has committed. */
  failAfter?: (command: unknown[]) => boolean
  core!: Store

  constructor(readonly unpaidRowsPerDay = UNPAID_ROWS_PER_DAY) {
    this.restart()
  }

  /** A new object instance over the same storage, as after an eviction. */
  restart() {
    this.core = new Store(this.sqlAdapter(), this.unpaidRowsPerDay)
  }

  async exec(commands: Command[], unpaid = false): Promise<unknown[]> {
    const sent = structuredClone(commands)
    await Promise.resolve()
    if (sent.some((command) => this.fail?.(command))) {
      this.commands.push(...sent)
      throw new Error('store unavailable')
    }
    const before = this.totalChanges()
    const results = this.transaction(() => this.core.run(sent, unpaid))
    const executed = sent.slice(0, results.length)
    this.commands.push(...executed)
    this.batches.push({ commands: executed, unpaid, rowsWritten: this.totalChanges() - before })
    if (executed.some((command) => this.failAfter?.(command))) {
      throw new Error('store reply lost')
    }
    return structuredClone(results)
  }

  sweep() {
    return this.transaction(() => this.core.sweep())
  }

  /** The live value of a key, or null. */
  get(key: string) {
    const row = this.db
      .prepare('SELECT value FROM kv WHERE key = ? AND (expires_at IS NULL OR expires_at > ?)')
      .get(key, Date.now())
    return row ? String(row.value) : null
  }

  /** Absolute expiry (epoch ms) of a key, or undefined if it has none. */
  expiresAt(key: string) {
    return this.store.get(key)?.expiresAt
  }

  /** Every stored key, expired or not. */
  get store() {
    const db = this.db
    const keys = () => db.prepare('SELECT key FROM kv ORDER BY key').all().map((row) => String(row.key))
    const write = (key: string, value: string, expiresAt?: number) => {
      db.prepare('INSERT OR REPLACE INTO kv (key, value, expires_at) VALUES (?, ?, ?)').run(
        key,
        value,
        expiresAt ?? null,
      )
    }
    const read = (key: string) => db.prepare('SELECT value, expires_at FROM kv WHERE key = ?').get(key)
    const entry = (key: string): Entry | undefined => {
      if (!read(key)) return undefined
      return {
        get value() {
          return String(read(key)!.value)
        },
        set value(value: string) {
          db.prepare('UPDATE kv SET value = ? WHERE key = ?').run(value, key)
        },
        get expiresAt() {
          const at = read(key)!.expires_at
          return at === null ? undefined : Number(at)
        },
        set expiresAt(at: number | undefined) {
          db.prepare('UPDATE kv SET expires_at = ? WHERE key = ?').run(at ?? null, key)
        },
      }
    }
    const entries = () => keys().map((key) => [key, entry(key)!] as [string, Entry])
    return {
      get: entry,
      has: (key: string) => read(key) !== undefined,
      set: (key: string, next: Entry) => write(key, next.value, next.expiresAt),
      delete: (key: string) => Number(db.prepare('DELETE FROM kv WHERE key = ?').run(key).changes) > 0,
      keys: () => keys()[Symbol.iterator](),
      forEach: (visit: (value: Entry, key: string) => void) => {
        for (const [key, value] of entries()) visit(value, key)
      },
      get size() {
        return keys().length
      },
      [Symbol.iterator]: () => entries()[Symbol.iterator](),
    }
  }

  /** Newest first. */
  get lists() {
    const db = this.db
    return {
      get: (key: string) => {
        const rows = db.prepare('SELECT value FROM items WHERE list = ? ORDER BY seq DESC').all(key)
        return rows.length === 0 ? undefined : rows.map((row) => String(row.value))
      },
      set: (key: string, values: string[]) => {
        db.prepare('DELETE FROM items WHERE list = ?').run(key)
        const insert = db.prepare('INSERT INTO items (list, seq, value) VALUES (?, ?, ?)')
        values.forEach((value, index) => insert.run(key, values.length - index, value))
      },
    }
  }

  get hashes() {
    const db = this.db
    return {
      get: (key: string) => {
        const rows = db.prepare('SELECT field, value FROM totals WHERE key = ?').all(key)
        return rows.length === 0
          ? undefined
          : new Map(rows.map((row) => [String(row.field), String(row.value)]))
      },
      set: (key: string, fields: Map<string, string>) => {
        db.prepare('DELETE FROM totals WHERE key = ?').run(key)
        const insert = db.prepare('INSERT INTO totals (key, field, value) VALUES (?, ?, ?)')
        for (const [field, value] of fields) insert.run(key, field, value)
      },
    }
  }

  get zsets() {
    const db = this.db
    return {
      get: (key: string) => {
        const rows = db.prepare('SELECT id, score FROM members WHERE list = ? ORDER BY score, id').all(key)
        return rows.length === 0
          ? undefined
          : new Map(rows.map((row) => [String(row.id), Number(row.score)]))
      },
      set: (key: string, members: Map<string, number>) => {
        db.prepare('DELETE FROM members WHERE list = ?').run(key)
        const insert = db.prepare('INSERT INTO members (list, id, score) VALUES (?, ?, ?)')
        for (const [id, score] of members) insert.run(key, id, score)
      },
    }
  }

  private transaction<T>(operation: () => T) {
    this.db.exec('BEGIN')
    try {
      const result = operation()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private totalChanges() {
    return Number(this.db.prepare('SELECT total_changes() AS n').get()!.n)
  }

  private sqlAdapter(): Sql {
    return {
      exec: (query, ...bindings) => {
        const before = this.totalChanges()
        const rows = this.db.prepare(query).all(...(bindings as (string | number | null)[]))
        const rowsWritten = this.totalChanges() - before
        return { toArray: () => rows as Record<string, unknown>[], rowsWritten }
      },
    }
  }
}

let current: TestStore | undefined

const namespace = {
  idFromName: (name: string) => name,
  get: () => ({
    exec: async (commands: Command[], unpaid: boolean) => {
      if (!current) throw new Error('no test store installed')
      return current.exec(commands, unpaid)
    },
  }),
} as unknown as DurableObjectNamespace

/** Points the store binding at `store` and sends every fetch to `upstream`. */
export function installFetch(
  store: TestStore,
  upstream: (request: Request) => Promise<Response> | Response = () =>
    new Response('unexpected fetch', { status: 599 }),
) {
  current = store
  const calls: Request[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    // Do not re-wrap Requests: copied abort signals follow their source only weakly.
    const request = input instanceof Request && !init ? input : new Request(input as RequestInfo, init)
    calls.push(request)
    return upstream(request)
  }) as typeof fetch
  return { upstreamCalls: calls }
}

export function createStoreEnv(overrides: Partial<Bindings> = {}) {
  return {
    BASE_RPC_URL: 'https://base.example.com',
    ENDPOINTS: {} as KVNamespace,
    GATEWAY_CACHE: {} as KVNamespace,
    PIMP_DATA_KEY: btoa('12345678901234567890123456789012'),
    PIMP_SECRET: 'secret',
    STORE: namespace,
    ...overrides,
  } as Bindings
}
