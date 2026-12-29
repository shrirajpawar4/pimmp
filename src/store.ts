/**
 * The gateway's storage: challenges, replay markers, counters, console state and managed endpoint
 * documents, all in one SQLite-backed Durable Object. `execute` is how the Worker calls it;
 * `Store` is what runs inside it. No `cloudflare:workers` import, so Node tests can load it.
 */
import type { Bindings } from './types.js'

export type SetOptions = { nx?: boolean; xx?: boolean; ex?: number /* s */; px?: number /* ms */; pxat?: number /* epoch ms */ }
export type Command =
  | ['get', key: string]
  | ['set', key: string, value: string, options?: SetOptions]
  | ['del', key: string]
  | ['getdel', key: string]
  | ['incr', key: string]
  | ['limit', key: string, max: number, ttlSeconds: number]
  | ['cas', key: string, expected: string | null, next: string | null]
  | ['releaseOwned', key: string, owner: string]
  | ['push', list: string, value: string, cap: number, contiguous?: boolean]
  | ['range', list: string, count: number] // -1 = all
  | ['len', list: string]
  | ['earn', key: string, field: string, amount: string, since: number]
  | ['earnings', key: string]
  | ['members', index: string]
  | ['save', doc: string, index: string, expected: string, next: string, score: number, id: string, max: number, fromIndex?: string]
  | ['delete', doc: string, drain: string, expected: string, tombstone: string, drainSeconds: number]
  | ['move', from: string, to: string, raw: string, next: string, cap: number, refuseWhenFull: boolean]

/** The part of ctx.storage.sql used here. */
export type Sql = { exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[]; rowsWritten: number } }

export const UNPAID_ROWS_PER_DAY = 70_000

const OBJECT_NAME = 'main'
/** The daily counter is written each time this many more rows have accumulated. */
const COUNTER_SAVE_ROWS = 25
const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000
const SWEEP_BATCH = 20_000
const SWEEP_CONTINUE_MS = 60_000
/** Drain copies hold a deleted endpoint's encrypted keys, so they are swept as soon as they expire. */
const DRAIN_PREFIX = 'pimpp:endpoint-drain:'
const DRAIN_PREFIX_END = 'pimpp:endpoint-drain;'

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS items (list TEXT NOT NULL, seq INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY (list, seq)) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS members (list TEXT NOT NULL, id TEXT NOT NULL, score INTEGER NOT NULL, PRIMARY KEY (list, id)) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS totals (key TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (key, field)) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID',
]

/**
 * Runs a batch of commands as one transaction. No retry here: the runtime already retries calls
 * that never reached the object, and after an ambiguous failure the caller must fail closed.
 */
export async function execute(
  env: Pick<Bindings, 'STORE'>,
  commands: Command[],
  options?: { unpaid?: boolean },
): Promise<unknown[]> {
  // A new stub for every call: a stub that threw can stay broken.
  const stub = env.STORE.get(env.STORE.idFromName(OBJECT_NAME), { locationHint: 'enam' }) as unknown as {
    exec(commands: Command[], unpaid: boolean): Promise<unknown[]>
  }
  return await stub.exec(commands, options?.unpaid === true)
}

export async function executeOne<T>(
  env: Pick<Bindings, 'STORE'>,
  command: Command,
  options?: { unpaid?: boolean },
): Promise<T> {
  const [result] = await execute(env, [command], options)
  return result as T
}

export class Store {
  private day = utcDay(Date.now())
  private rows = 0
  private savedRows = 0
  private wakeAt: number | null = null

  constructor(
    private readonly db: Sql,
    private readonly unpaidRowsPerDay = UNPAID_ROWS_PER_DAY,
  ) {
    for (const statement of SCHEMA) this.sql(statement)
    const saved = this.sql("SELECT value FROM meta WHERE key = 'rows'")[0]?.value
    if (typeof saved === 'string') {
      const [day, rows] = saved.split(' ')
      if (day === this.day) {
        this.rows += Number(rows)
        this.savedRows = this.rows
      }
    }
  }

  /** Call inside a transaction. Throws to roll everything back. */
  run(commands: Command[], unpaid: boolean): unknown[] {
    const now = Date.now()
    this.rollDay(now)
    if (unpaid && this.rows >= this.unpaidRowsPerDay) {
      throw new Error('daily write reserve reached')
    }
    const results: unknown[] = []
    for (const command of commands) {
      const result = this.apply(command, now)
      results.push(result)
      // A refused limit ends the batch: nothing after it may run.
      if (command[0] === 'limit' && result === false) break
    }
    this.saveCounter()
    return results
  }

  /** Call inside a transaction. Returns when to run next, or null. */
  sweep(): number | null {
    const now = Date.now()
    this.rollDay(now)
    if (this.rows >= this.unpaidRowsPerDay) return nextDay(now)

    const deleted = this.write(
      'DELETE FROM kv WHERE key IN (SELECT key FROM kv WHERE expires_at <= ? LIMIT ?)',
      now,
      SWEEP_BATCH,
    )
    this.saveCounter()
    if (deleted >= SWEEP_BATCH) return now + SWEEP_CONTINUE_MS
    if (this.sql('SELECT 1 AS found FROM kv WHERE expires_at IS NOT NULL LIMIT 1').length === 0) return null

    const drain = this.sql(
      'SELECT MIN(expires_at) AS at FROM kv WHERE key >= ? AND key < ?',
      DRAIN_PREFIX,
      DRAIN_PREFIX_END,
    )[0]?.at
    const later = now + SWEEP_INTERVAL_MS
    return typeof drain === 'number' ? Math.min(later, drain + 1000) : later
  }

  /** When cleanup is wanted because of commands run since the last call, or null. */
  takeWakeAt(): number | null {
    const wakeAt = this.wakeAt
    this.wakeAt = null
    return wakeAt
  }

  private apply(command: Command, now: number): unknown {
    switch (command[0]) {
      case 'get':
        return this.live(command[1], now)
      case 'set': {
        const [, key, value, options = {}] = command
        if (options.nx || options.xx) {
          const exists = this.live(key, now) !== null
          if ((options.nx && exists) || (options.xx && !exists)) return false
        }
        const expiresAt =
          options.ex !== undefined
            ? now + options.ex * 1000
            : options.px !== undefined
              ? now + options.px
              : (options.pxat ?? null)
        this.put(key, value, expiresAt)
        if (expiresAt !== null) this.wake(now + SWEEP_INTERVAL_MS)
        return true
      }
      case 'del': {
        if (this.live(command[1], now) === null) return 0
        this.remove(command[1])
        return 1
      }
      case 'getdel': {
        const value = this.live(command[1], now)
        if (value !== null) this.remove(command[1])
        return value
      }
      case 'incr': {
        const current = this.live(command[1], now)
        const next = Number(current ?? 0) + 1
        if (current === null) this.put(command[1], String(next), null)
        else this.replace(command[1], String(next))
        return next
      }
      case 'limit': {
        const [, key, max, ttlSeconds] = command
        const current = this.live(key, now)
        const count = Number(current ?? 0)
        if (count >= max) return false
        if (current === null) {
          this.put(key, '1', now + ttlSeconds * 1000)
          this.wake(now + SWEEP_INTERVAL_MS)
        } else {
          this.replace(key, String(count + 1))
        }
        return true
      }
      case 'cas': {
        const [, key, expected, next] = command
        const current = this.live(key, now)
        if (current !== expected) return false
        if (next === null) {
          if (current !== null) this.remove(key)
        } else if (current === null) {
          this.put(key, next, null)
        } else {
          this.replace(key, next)
        }
        return true
      }
      case 'releaseOwned': {
        const [, key, owner] = command
        const current = this.live(key, now)
        if (current === null || ownerOf(current) !== owner) return false
        this.remove(key)
        return true
      }
      case 'push': {
        const [, list, value, cap, contiguous] = command
        this.push(list, value, cap, contiguous)
        return null
      }
      case 'range':
        return this.sql('SELECT value FROM items WHERE list = ? ORDER BY seq DESC LIMIT ?', command[1], command[2]).map(
          (row) => row.value,
        )
      case 'len':
        return this.length(command[1])
      case 'earn': {
        const [, key, field, amount, since] = command
        const current = this.sql('SELECT value FROM totals WHERE key = ? AND field = ?', key, field)[0]?.value
        this.sql(
          'INSERT INTO totals (key, field, value) VALUES (?, ?, ?) ON CONFLICT (key, field) DO UPDATE SET value = excluded.value',
          key,
          field,
          addAmounts(current ?? '0', amount),
        )
        this.sql("INSERT OR IGNORE INTO totals (key, field, value) VALUES (?, 'since', ?)", key, String(since))
        return null
      }
      case 'earnings':
        return this.sql('SELECT field, value FROM totals WHERE key = ? ORDER BY CAST(field AS INTEGER), field', command[1]).flatMap((row) => [
          row.field,
          row.value,
        ])
      case 'members':
        return this.sql('SELECT id FROM members WHERE list = ? ORDER BY score, id', command[1]).map((row) => row.id)
      case 'save': {
        const [, doc, index, expected, next, score, id, max, fromIndex] = command
        if ((this.live(doc, now) ?? '') !== expected) return 0
        if (max > 0 && Number(this.sql('SELECT COUNT(*) AS n FROM members WHERE list = ?', index)[0]?.n) >= max) {
          return -1
        }
        this.put(doc, next, null)
        this.sql('INSERT OR IGNORE INTO members (list, id, score) VALUES (?, ?, ?)', index, id, score)
        // A move takes the id off the previous owner's list in the same transaction.
        if (fromIndex && fromIndex !== index) {
          this.sql('DELETE FROM members WHERE list = ? AND id = ?', fromIndex, id)
        }
        return 1
      }
      case 'delete': {
        const [, doc, drain, expected, tombstone, drainSeconds] = command
        if (this.live(doc, now) !== expected) return 0
        const expiresAt = now + drainSeconds * 1000
        this.put(drain, expected, expiresAt)
        this.put(doc, tombstone, null)
        this.wake(expiresAt + 1000)
        return 1
      }
      case 'move': {
        const [, from, to, raw, next, cap, refuseWhenFull] = command
        if (refuseWhenFull && this.length(to) >= cap) return -1
        const seq = this.sql('SELECT seq FROM items WHERE list = ? AND value = ? ORDER BY seq DESC LIMIT 1', from, raw)[0]
          ?.seq
        if (seq === undefined) return 0
        this.sql('DELETE FROM items WHERE list = ? AND seq = ?', from, seq)
        this.push(to, next, cap)
        return 1
      }
      default:
        throw new Error('unknown store command')
    }
  }

  private live(key: string, now: number): string | null {
    const row = this.sql('SELECT value FROM kv WHERE key = ? AND (expires_at IS NULL OR expires_at > ?)', key, now)[0]
    return (row?.value as string | undefined) ?? null
  }

  /** Replaces value and expiry. */
  private put(key: string, value: string, expiresAt: number | null) {
    this.sql(
      'INSERT INTO kv (key, value, expires_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at',
      key,
      value,
      expiresAt,
    )
  }

  /** Replaces the value of an existing row, keeping its expiry. */
  private replace(key: string, value: string) {
    this.sql('UPDATE kv SET value = ? WHERE key = ?', value, key)
  }

  private remove(key: string) {
    this.sql('DELETE FROM kv WHERE key = ?', key)
  }

  private length(list: string) {
    return Number(this.sql('SELECT COUNT(*) AS n FROM items WHERE list = ?', list)[0]?.n)
  }

  private push(list: string, value: string, cap: number, contiguous = false) {
    this.sql(
      'INSERT INTO items (list, seq, value) VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM items WHERE list = ?), ?)',
      list,
      list,
      value,
    )
    // Two subqueries: each is a single primary key lookup.
    const bounds = this.sql(
      'SELECT (SELECT MIN(seq) FROM items WHERE list = ?) AS lo, (SELECT MAX(seq) FROM items WHERE list = ?) AS hi',
      list,
      list,
    )[0]!
    const hi = Number(bounds.hi)
    if (hi - Number(bounds.lo) < cap) return
    if (contiguous) {
      // Nothing is ever removed from such a list, so sequence numbers have no gaps.
      this.sql('DELETE FROM items WHERE list = ? AND seq <= ?', list, hi - cap)
      return
    }
    this.sql(
      'DELETE FROM items WHERE list = ? AND seq <= (SELECT seq FROM items WHERE list = ? ORDER BY seq DESC LIMIT 1 OFFSET ?)',
      list,
      list,
      cap,
    )
  }

  private wake(at: number) {
    this.wakeAt = this.wakeAt === null ? at : Math.min(this.wakeAt, at)
  }

  private rollDay(now: number) {
    const day = utcDay(now)
    if (day === this.day) return
    this.day = day
    this.rows = 0
    this.savedRows = 0
  }

  /** Approximate: up to COUNTER_SAVE_ROWS - 1 rows are forgotten when the object is evicted. */
  private saveCounter() {
    if (this.rows - this.savedRows < COUNTER_SAVE_ROWS) return
    this.sql(
      "INSERT INTO meta (key, value) VALUES ('rows', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      // Includes the row this statement writes.
      `${this.day} ${this.rows + 1}`,
    )
    this.savedRows = this.rows
  }

  /** Every statement goes through here, so that every written row is counted. */
  private statement(query: string, bindings: unknown[]) {
    const cursor = this.db.exec(query, ...bindings)
    const rows = cursor.toArray()
    const written = cursor.rowsWritten
    this.rows += written
    return { rows, written }
  }

  private sql(query: string, ...bindings: unknown[]) {
    return this.statement(query, bindings).rows
  }

  private write(query: string, ...bindings: unknown[]) {
    return this.statement(query, bindings).written
  }
}

function utcDay(now: number) {
  return new Date(now).toISOString().slice(0, 10)
}

/** 00:05 UTC tomorrow: the free plan's limits have reset by then. */
function nextDay(now: number) {
  const date = new Date(now)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1, 0, 5)
}

/** The owner of a stored mppx claim: JSON behind a 2-character `m:` prefix. */
function ownerOf(value: string): unknown {
  try {
    return (JSON.parse(value.slice(2)) as { owner?: unknown } | null)?.owner
  } catch {
    return undefined
  }
}

function addAmounts(total: unknown, amount: string) {
  try {
    return String(BigInt(String(total)) + BigInt(amount))
  } catch {
    // BigInt's own message quotes the value.
    throw new Error('invalid amount')
  }
}
