# Replace Upstash Redis with a Durable Object

Status: ready to implement. Branch `feat/x402-evm`. Planned 2026-12-29 against the repo and current Cloudflare docs.

## 0. Rules for the implementer

- No deploy, no commit, no push, no real payments, no writes to live Cloudflare resources (including `wrangler secret`, `wrangler kv ... --remote`).
- Never print or read secret values, including `.env` and `wrangler.local.toml`. Every `wrangler` command below passes `--env-file` so `.env` is not loaded; keep it that way.
- Leave the changes uncommitted for review.
- Do not weaken, skip or delete an existing assertion. If one cannot be kept, stop and report it.

## 1. Background

The `pimpp` Worker (Hono, HTTP 402 payments) keeps challenges, replay markers, counters, console state and managed endpoint documents in Upstash Redis over REST. That database is gone (NXDOMAIN), so live `/register` and `/p/*` answer 503. Nothing needs migrating. Endpoints that exist only in the KV namespace `ENDPOINTS` keep working, because "no document in the store" already means "use the KV record".

Losing the old replay markers is safe: `usdcbase`, Tempo and native `evm` credentials need a stored challenge (also gone), and a used x402 authorization is refused on chain. If a managed endpoint existed, its KV copy still serves; its owner re-adds it by id in the console.

Baseline: `npm test` = 503 tests passing in about 6.5 s, typecheck clean, Node 22.15, wrangler 4.80.0, miniflare 4.20260401.0.

## 2. Design

**One SQLite-backed Durable Object, name `main`, class `PimppStore`, binding `STORE`.** It takes the place of the Redis database and executes small batches of commands. Existing key names stay the same.

Why one object:

- `SAVE` touches an endpoint document and its owner's index; `MOVE`, `DELETE` and `recordPayment` touch several keys of one endpoint; replay markers must be unique across all endpoints. One object makes all of these plain transactions. Sharding by endpoint would split `SAVE`.
- Free duration is 13,000 GB-s/day. One object running all day uses 86,400 s x 0.128 GB = about 11,060. Several busy objects could exceed the limit; one cannot.
- Throughput: an object has a soft limit of 1,000 requests/s. The free quota (100,000 requests/day, about 1.2/s on average) is reached long before that.
- Cost: every call is a round trip to one place, and that place is a single point of failure, as the Redis database was. A paid `usdcbase` retry makes 4 sequential calls before the upstream is called. Expect roughly 4 x the round trip to eastern North America (tens of ms from the US, about 1 s in total from distant regions).
- `locationHint: 'enam'`: near the facilitator, RPC providers and most cloud-hosted agents. Without a hint the object is placed near whoever calls first, possibly a bot. Only the first `get()` ever counts; it cannot be changed later.

**Why claims are safe**

- `exec` is synchronous from first read to last write, inside `transactionSync`. No `await`, `fetch`, hashing or crypto in it, so requests cannot interleave (input/output gates do not cover non-storage awaits). A throw rolls back the whole batch.
- The output gate holds the RPC reply until the writes are durable. Never use `allowUnconfirmed`.
- **Do not write retries.** The Workers runtime already retries calls that never reached the object, and by default never runs a method twice. Do not mark anything `retryable()`. After an ambiguous failure the caller sees an error and fails closed; if the claim did commit, the marker stays and blocks reuse. A blind retry of a release could delete a newer claim.
- Create a new stub for every call: a stub that threw can stay broken.

**Expiry.** Every read of `kv` filters `expires_at > now`, so expired data is never live even if cleanup never runs. An alarm deletes expired rows later. There is no index on `expires_at`: it would double the rows written by each insert and delete.

**Daily reserve.** On the Free plan, once rows read or written run out, objects *cannot even start* until 00:00 UTC. A `usdcbase` buyer pays on chain before retrying, so an outage in that window loses their money. The store therefore counts rows written per UTC day and, from 70,000, refuses only work for unpaid, anonymous callers (new challenges, anonymous rate limits, sign-in nonces). Those answer 503, as a storage failure does. Claims, deliveries, refunds, pause and delete continue on the remaining 30,000.

### Facts checked

- Free limits: 100,000 requests/day (each RPC call and each alarm is one), 5M rows read, 100,000 rows written (deletes, index writes and `setAlarm` count), 5 GB. On the Free plan exceeding them gives errors, not charges.
- Row/value limit is far above our 64 KiB bodies; 100 bound parameters per query (never build `IN (?, ?, ...)` from user-sized lists).
- Wrangler 4.80.0 accepts `[[migrations]]` with `new_sqlite_classes` (dry run and local dev tried). The docs now prefer a newer `exports` config but `migrations` stays fully supported; use `migrations`, do not upgrade wrangler.
- A prototype on local workerd confirmed: one row written per insert, update or delete on `WITHOUT ROWID` tables; `CREATE TABLE IF NOT EXISTS` writes nothing after the first start; 50 concurrent claims gave one winner; alarms fire; a batch that throws is rolled back.

## 3. Files

### 3.1 New `src/store.ts` (no `cloudflare:workers` import, so Node tests can load it)

```ts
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
  | ['range', list: string, count: number]            // -1 = all
  | ['len', list: string]
  | ['earn', key: string, field: string, amount: string, since: number]
  | ['earnings', key: string]
  | ['members', index: string]
  | ['save', doc: string, index: string, expected: string, next: string, score: number, id: string, max: number]
  | ['delete', doc: string, drain: string, expected: string, tombstone: string, drainSeconds: number]
  | ['move', from: string, to: string, raw: string, next: string, cap: number, refuseWhenFull: boolean]

/** The part of ctx.storage.sql used here. */
export type Sql = { exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[]; rowsWritten: number } }

export const UNPAID_ROWS_PER_DAY = 70_000
export async function execute(env: Pick<Bindings, 'STORE'>, commands: Command[], options?: { unpaid?: boolean }): Promise<unknown[]>
export class Store {
  constructor(sql: Sql, unpaidRowsPerDay = UNPAID_ROWS_PER_DAY)
  /** Call inside a transaction. Throws to roll everything back. */
  run(commands: Command[], unpaid: boolean): unknown[]
  /** Call inside a transaction. Returns when to run next, or null. */
  sweep(): number | null
  /** When cleanup is wanted because of commands run since the last call, or null. */
  takeWakeAt(): number | null
}
```

`execute` is `async` (a missing binding must reject, not throw synchronously). It does `env.STORE.get(env.STORE.idFromName('main'), { locationHint: 'enam' })`, casts the stub to `{ exec(commands, unpaid): Promise<unknown[]> }`, and awaits `exec(commands, options?.unpaid === true)`. No catch, no retry, no cached stub. Add a small typed helper for a single command if it shortens callers.

Schema, one statement per `exec`, all `CREATE TABLE IF NOT EXISTS ... WITHOUT ROWID`:

```sql
kv     (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER)
items  (list TEXT NOT NULL, seq INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY (list, seq))
members(list TEXT NOT NULL, id TEXT NOT NULL, score INTEGER NOT NULL, PRIMARY KEY (list, id))
totals (key TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (key, field))
meta   (key TEXT PRIMARY KEY, value TEXT NOT NULL)
```

Route every statement through one private method that calls `toArray()` and adds `rowsWritten` to the daily counter. Use plain `?` placeholders only (`?1` fails in `node:sqlite`). Error messages must not contain keys or values. "Live" below means not expired.

| Command | Result and semantics |
| --- | --- |
| `get` | live value or `null` |
| `set` | `true` if written, else `false`. `nx`: only if there is no live value (an expired row is overwritten). `xx`: only if there is one. Upsert replacing value **and** expiry; no TTL option clears the expiry |
| `del` | 1 if a live value was removed, else 0 |
| `getdel` | live value or `null`, and deletes it |
| `incr` | new number; keeps the expiry; starts at 1 with no expiry |
| `limit` | live count >= `max`: `false`, writes nothing, and **ends the batch** (later commands do not run; the result array ends here). Otherwise count + 1 and `true`; the TTL is set when the count starts and not extended |
| `cas` | `expected === null` means "absent". On mismatch `false`. `next === null` deletes. Otherwise writes `next` **keeping the expiry**. Returns `true` |
| `releaseOwned` | strips the 2-character `m:` prefix, parses JSON (unparsable: `false`), deletes only if `.owner === owner`; returns whether it did |
| `push` | inserts at `COALESCE(MAX(seq), 0) + 1`, then trims to the newest `cap`; returns nothing useful |
| `range` | values, newest first (`ORDER BY seq DESC`) |
| `len` | row count |
| `earn` | `totals[field] += amount` using `BigInt` in JS on the TEXT value; inserts field `since` once (`INSERT OR IGNORE`) |
| `earnings` | flat `[field, value, ...]`, as `HGETALL` gave |
| `members` | ids `ORDER BY score, id` |
| `save` | `(live doc ?? '') !== expected`: `0`. `max > 0` and index size >= `max`: `-1`. Else write doc without expiry, `INSERT OR IGNORE` the member, `1` |
| `delete` | live doc !== expected: `0`. Else drain = expected with TTL, doc = tombstone, `1` |
| `move` | if `refuseWhenFull` and `len(to) >= cap`: `-1`. Remove the **newest** entry equal to `raw`; none: `0`. Else `push(to, next, cap)`, `1` |

Trimming: compute `hi - lo` from `MIN(seq)`/`MAX(seq)` (cheap primary key lookups) and do nothing while `hi - lo < cap`. With `contiguous` (the payments list, from which nothing is ever removed) delete `seq <= hi - cap`. Otherwise removals leave gaps, so delete `seq <= (SELECT seq FROM items WHERE list = ? ORDER BY seq DESC LIMIT 1 OFFSET ?)` with offset `cap`. Do not use the second form for payments: it reads 500 rows per payment.

Daily counter: in memory, keyed by UTC date, loaded from `meta` in the constructor, reset when the date changes. Write it to `meta` each time another 25 rows have accumulated, and count that write. It is approximate: up to 24 rows are lost per eviction. `run(..., unpaid = true)` throws `daily write reserve reached` before doing anything once the counter is at the limit.

Cleanup:

- A `set` with an expiry, or a `limit` that starts a count, asks for a wake-up at now + 6 h. `delete` asks for drain expiry + 1 s, because the drain copy holds the deleted endpoint's encrypted keys. `takeWakeAt` returns the earliest request.
- `sweep`: if the daily counter is at the unpaid limit, do nothing and return 00:05 UTC tomorrow. Otherwise `DELETE FROM kv WHERE key IN (SELECT key FROM kv WHERE expires_at <= ? LIMIT 20000)`. If 20,000 went, return now + 60 s. Otherwise return the earlier of now + 6 h and the earliest remaining drain expiry + 1 s (range scan `key >= 'pimpp:endpoint-drain:' AND key < 'pimpp:endpoint-drain;'`), or `null` when no row has an expiry.

### 3.2 New `src/worker.ts` (Worker entry)

```ts
import { DurableObject } from 'cloudflare:workers'
import { type Command, Store } from './store.js'
import type { Bindings } from './types.js'

export { default } from './index.js'

export class PimppStore extends DurableObject<Bindings> {
  // constructor: build Store(ctx.storage.sql); ctx.blockConcurrencyWhile(async () => { this.alarmAt = await ctx.storage.getAlarm() })
  exec(commands: Command[], unpaid = false) {
    const results = this.ctx.storage.transactionSync(() => this.store.run(commands, unpaid))
    this.schedule(this.store.takeWakeAt())
    return results
  }
  async alarm() { /* this.alarmAt = next = transactionSync(sweep); if (next !== null) await setAlarm(next) */ }
}
```

`schedule(at)`: do nothing for `null`. Set the alarm when none is known, when `at` is earlier than the known one, or when the known one is more than 10 minutes overdue (alarms give up after 6 failed retries). Call `setAlarm` without awaiting it, and on rejection reset `alarmAt` to `null`: cleanup must never fail a payment.

`src/index.ts` keeps its default export and does not import `worker.ts` or `cloudflare:workers`. That is what lets the Node tests keep importing the app.

### 3.3 Edited source files

Keep exported names and signatures unless stated. Keys, JSON shapes and TTL values stay the same.

**`src/types.ts`**: replace the two `UPSTASH_*` bindings with `STORE: DurableObjectNamespace`.

**`src/replay.ts`**: delete `getRedis`, `getRawRedis`, `RELEASE_SCRIPT` and the Upstash import.

| Function | Batch |
| --- | --- |
| `getChallenge` | `get`, then `JSON.parse` in the Worker (`null` stays `null`) |
| `storeChallenge` | `set challenge:<id>` with `ex` = challenge TTL + 30, `unpaid` |
| new `issueChallenges(env, scope, limitPerMinute, entries: { id, state }[], now?)` | one `unpaid` batch: the `limit` command, then one `set` per entry. Returns `{ allowed, retryAfter }`. A refused limit stores nothing |
| `claimTxid` | `set` `pending:<challengeId>` with `{ nx: true, ex }`; return the boolean |
| `finalizeTxid` | `set` `consumed` with `{ xx: true, ex }` |
| `releaseTxid` | `cas(key, pendingMarker(challengeId), null)` |
| `isSpent` | unchanged two-step `get` (lowercase, then raw only if different) |
| `increment*Calls` | `incr` |
| `recordPayment` | one batch: `push(..., 500, true)`, plus `earn` when delivered. Pass the amount as the original string |
| `recordRefundOwed`, `recordUnknownSettlement` | one `push` with cap 1000 |
| `getCallCounts` | one batch of two `get` |
| `checkRateLimit` | `limit rl:<scope>:<window>`, TTL 120 s, same return shape. `unpaid` unless the scope matches `/^console-(read\|write\|create\|check):/`, so a flood cannot stop a signed-in seller from pausing |

**`src/proxy.ts`** (402 branch only): build `pending` first, then make one `issueChallenges` call with scope `challenge:<endpoint id>:<ip>`. Not allowed: the same 429 as now. Throws: if `pending` is empty, log and return `result.challenge` (today's fail-open case); otherwise the same 503 with `retry-after: 5`. Log `CHALLENGE issued` after success. This makes an unpaid request 2 calls instead of 3 or more. Nothing else in the payment flow changes, including the order claim, settle, forward, finalize.

**`src/tempo-store.ts`**: replace `ReplayRedis` with `ReplayBackend`: `get`, `set(key, value, { nx?, px?, pxat? }): Promise<boolean>`, `del(key)`, `cas(key, expected, next): Promise<boolean>`, `releaseOwned(key, owner)`. Drop both Lua scripts. Keep the `m:` prefix, the 32-attempt compare-and-swap loop, the expiry pre-check in `tryClaim` and `createTempoReplayStore(backend, keyPrefix)`. In `update`, a stored value without the prefix is still treated as absent. Rename `getTempoRedis` to `getTempoBackend` (also in `src/mpp.ts` and `src/payments/tempo.ts`).

**`src/managed.ts`**: remove the three `*_SCRIPT` exports; use `save`, `delete` and `get`. `resolveEndpoint` fetches document and drain key in one batch, still in parallel with KV. Any store error is still an `EndpointStoreError` whatever KV said; a found document still wins over KV, including when KV failed. Do not reorder to "KV first": KV caches misses, so a new endpoint would 404 and a deleted one would lose its 410 and its drain.

**`src/console/auth.ts`**: nonce `set` is `unpaid`; `getdel` for the nonce; session `set` and optional `del` in one batch after reading the epoch; logout sends `incr` (if everywhere) and `del` in one batch; `readSession` reads both keys in one batch. Hash before calling `execute`.

**`src/console/issues.ts`, `src/console/views.ts`**: `MOVE_SCRIPT` becomes `move`; `lrange`, `llen`, `hgetall` and pipelines become one batch each. `listEndpoints`: `members`, then one batch for everything else.

**`src/console/http.ts`**: `safeDetail` no longer needs the `, command was` split; keep the 200-character cut and the viem `shortMessage` rule. Reword comments here and in `src/console/index.ts`, `src/legacy-usdc-base.ts` and `src/registry.ts` that say Redis.

**`wrangler.toml`**: `main = "src/worker.ts"`, and after the KV blocks:

```toml
[[durable_objects.bindings]]
name = "STORE"
class_name = "PimppStore"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["PimppStore"]
```

Do not touch the KV blocks: CI matches `binding = "..."\nid = "replace-me"` literally and fails if `replace-me` remains. No workflow change is needed.

**`package.json`**: `npm uninstall @upstash/redis`; `npm install --save-dev --save-exact miniflare@4.20260401.0`; set `engines.node` to `>=22.13` (tests use `node:sqlite` without a flag; CI already uses Node 22). Miniflare is already installed as a dependency of wrangler; declaring it adds no package. Check that the lockfile diff shows only these changes. When wrangler is upgraded, bump miniflare to match.

**Docs**: remove the two `UPSTASH_*` lines from `.env.example`. In `README.md` update every Redis or Upstash mention: feature list, reading refund records, the x402 failure table, unconfirmed settlements, endpoint states, "Redis keys" (now "Stored keys"), local development (no external store needed), env block, TTL paragraph, `wrangler secret put` list, architecture (`worker.ts` entry, `store.ts`), security notes. Replace the `redis-cli` hint with the dashboard's Durable Objects **Data Studio**, object name `main`: `SELECT value FROM items WHERE list = 'pimpp:refunds:<endpointId>' ORDER BY seq DESC` (its queries use the same quota). Add the usage table and limits from section 5 and the rollback notes from section 7. In `SECURITY.md` update the four Redis rows and lines, and add the residual risks from section 5. Leave the older files in `docs/plans/` as history.

## 4. Tests

Runner stays `tsx --test`. Put new test files **directly in `test/`**: the npm script's glob is expanded by `sh`, and a file in a subfolder ending in `.test.ts` would make it skip all the others.

**A. Existing suites: real `Store`, real SQLite, in process.** Replace `test/helpers/fake-redis.ts` with `test/helpers/test-store.ts`, exporting `TestStore`, `createStoreEnv` and `installFetch`. It runs the real `Store` class on `node:sqlite` (`new DatabaseSync(':memory:')`):

- `Sql` adapter: `prepare(query).all(...bindings)`; `rowsWritten` is the difference in `total_changes()`.
- `exec` wraps `Store.run` in `BEGIN`/`COMMIT`, with `ROLLBACK` on a throw, and passes arguments and results through `structuredClone`, as RPC would.
- `createStoreEnv().STORE` is a stub namespace that forwards to the store given to the last `installFetch(store, upstream)` call, and rejects when there is none. This matches how tests link the two today. `installFetch` no longer intercepts any store URL.
- `commands` records each executed command tuple. `fail(command)` returning true for any command in a batch rejects the call **before** it runs. New `failAfter(command)` runs and commits the batch, **then** rejects (the ambiguous failure).
- To keep test bodies as they are, provide the old inspection surface on top of SQL: `get`, `expiresAt`, and Map-like views `store` (entries whose `value` and `expiresAt` setters write through; `get`, `set`, `delete`, `keys`, `forEach`, `size`, iteration), `lists`, `hashes` and `zsets` (`get` returns `undefined` when empty; `set` replaces).

Then rename mechanically: `FakeRedis` to `TestStore`, `createRedisEnv` to `createStoreEnv`, the import path. Local variables called `redis` may stay. Only these need hand edits, all at equal strength:

- `test/payment.test.ts`: `mockRedis` becomes a queued `STORE` stub recording batches. `[['set', key, 'pending:challenge-1', 'nx', 'ex', N]]` becomes `[['set', key, 'pending:challenge-1', { nx: true, ex: N }]]`; `'OK'`/`null` claim results become `true`/`false`.
- `test/tempo-store.test.ts`: run on `getTempoBackend` with a `TestStore` instead of its private fake. Keep the raced-update test.
- `test/managed.test.ts` (fails on `eval`): use `save`. `test/tempo.test.ts` (no `eval` issued): use `cas`.
- Env literals with `UPSTASH_*` in `gateway`, `proxy`, `registry` and `payment` tests: supply `STORE`.

**B. New `test/store.test.ts`** (Node, `TestStore`):

- Each command in the table, both outcomes, including `set` over an expired row, `cas` keeping the expiry, `limit` ending a batch and not writing when refused, `move` with duplicate entries, trims with and without gaps, totals above 2^53.
- Expiry for every reading command with mocked time (`mock.timers`, `Date` only): live 1 ms before, dead at the exact expiry, **without** running `sweep`. The same through the public API for a challenge, nonce, session, drain copy and rate-limit window.
- A batch whose last command throws leaves nothing behind.
- `sweep`: removes only expired rows, never documents, markers still live or lists; batch limit; next times including the drain; waits when the reserve is reached.
- Reserve, with a small limit: an unpaid request gets 503 and `/register` 503, while a payment for an already issued challenge is delivered and a seller can still pause. The counter survives a new `Store` on the same database and resets on the next UTC day.
- Row budget: assert the rows written for an unpaid 402 and a delivered `usdcbase` payment against section 5, so a later index or extra write is noticed.
- Failure before commit and `failAfter`, for `usdcbase`, native `evm` and x402: when the claim call fails, nothing settles and the upstream is not called; after `failAfter`, resending the credential is refused and the upstream is still never called. When finalize fails, the delivered response is unchanged and a resend is refused.

**C. New `test/worker.test.ts`** (the real `PimppStore` in real workerd). This setup was tried and takes under 2 s:

1. In `before`, bundle once into a temp folder outside the repo: `wrangler deploy --dry-run --outdir <tmp> --env-file <tmp>/empty.env`, with `WRANGLER_SEND_METRICS=false`.
2. `new Miniflare({ modules: [{ type: 'ESModule', path: 'worker.js', contents }], compatibilityDate: '2026-04-02', compatibilityFlags: ['nodejs_compat'], durableObjects: { STORE: { className: 'PimppStore', useSQLite: true } }, durableObjectsPersist: <tmp>, kvNamespaces: ['ENDPOINTS', 'GATEWAY_CACHE'], bindings: <dummy values>, outboundService })`. Pass `contents`; `scriptPath` outside the working folder crashes workerd.
3. `outboundService` answers **all** outbound requests: the fake upstream and the fake Base RPC (`eth_getTransactionReceipt`, `eth_blockNumber`, `eth_getBlockByNumber`; see the fake chain in `test/console-issues.test.ts`). Anything else fails the test. Use `mf.dispatchFetch` with `cf-connecting-ip`.
4. Dispose Miniflare and delete the temp folder in `after`.

Cases:

- `/register`, then 402, then a paid retry gives 200; a second use is refused.
- 20 concurrent retries with the same credential: exactly one 200 and exactly one upstream call. The same txid against two different challenges: one 200.
- Upstream 503 releases, then the same credential succeeds once.
- 50 concurrent `set nx` calls through `mf.getDurableObjectNamespace('STORE')`: one `true`. Two concurrent `save` calls with the same expected value: one `1`.
- An endpoint present only in KV is served.
- After disposing and starting a second Miniflare on the same storage folder, the spent credential is still refused.
- The alarm removes an expired row (short TTL drain through a `delete` command; poll with a deadline).
- An unknown path still answers from the default export; a Miniflare without the `STORE` binding gives 503 on `/register` and `/p/:id/x`.

Miniflare's direct namespace proxy reports remote errors badly, so check failures through HTTP responses, not error messages.

Total must be the original 503 plus the new tests, 0 skipped. Files already run in parallel; expect under 10 s.

## 5. Usage per flow

Calls are RPC requests. "Later" is the cleanup delete.

| Flow | Calls | Rows written | Later |
| --- | --- | --- | --- |
| Unknown `/p/:id` | 1 | 0 | 0 |
| Unpaid 402 with n offers | 2 | 1 + n | 1 + n |
| Refused by a rate limit | 2 on `/p`, 1 on `/register` | 0 | 0 |
| `usdcbase` paid retry, delivered | 7 (4 before the upstream) | 5, plus 1 when the 500-payment list is full | 1 |
| `usdcbase`, released | 6 | 3 | 0 |
| x402 header, delivered | 4 (native `evm`: 5) | 4, plus 1 when full | 1 |
| Tempo, delivered | 4 plus mppx's own replay calls (measure and record in the README) | 3 plus mppx's | mppx's |
| `/register` | 1 | 1 | 1 |
| `/p/:id/status` | 2 | 0 | 0 |
| Console sign-in (challenge + verify) | 2 + 4 | 2 + 3 | 4 |
| Console read | 4 | 1 | 1 |

The first delivered payment of an endpoint writes 1 row more (`since`), and the daily counter adds about 4%. Correct the table if the tests measure otherwise.

A full `usdcbase` sale (402 plus paid retry) is about 9 calls and 10 to 11 rows, so the free plan carries roughly **9,000 sales a day**; rows run out first. KV and the Worker itself have free limits too: 100,000 KV reads, 1,000 KV writes (so 1,000 registrations) and 100,000 Worker requests a day.

What remains, to document:

- One client at the default 120 challenges a minute can reach the reserve in several hours. New sales then stop until 00:00 UTC; quotes already issued are still honoured. Lower `PIMP_CHALLENGE_RATE_LIMIT_PER_MIN` or add a Cloudflare WAF rate rule on `/p/*`.
- Calls cannot be reserved: about 50,000 unpaid requests a day use up the 100,000 calls and stop everything until 00:00 UTC. Flooding the Worker's own 100,000 requests would do the same without the store.
- Other Durable Objects in the same account share these limits, and the counter does not see them.
- Console `len` and resolved-list reads scan up to 1,000 rows per list. Only real failed payments fill those lists.

## 6. Verification

Run from the repo root and report the results.

1. `npm ci && npm run typecheck && npm test`
2. `grep -rniE 'redis|upstash' src README.md SECURITY.md .env.example package.json package-lock.json wrangler.toml` prints nothing.
3. Dry run: `T=$(mktemp -d); : > $T/empty.env; npx wrangler deploy --dry-run --outdir $T/out --env-file $T/empty.env`. It must list `env.STORE (PimppStore)`.
4. CI substitution: copy `wrangler.toml` to a temp folder, run the Node script from the "Write production Wrangler config" step of `.github/workflows/ci.yml` there with dummy ids, and check that both ids are in place and the new blocks are intact.
5. Local end to end, local storage only. Write `$T/dev.env` with **dummy** values: `PIMP_SECRET` (32+ characters), `PIMP_DATA_KEY` (`openssl rand -base64 32`), `BASE_RPC_URL=http://127.0.0.1:9`, `PIMP_CONSOLE_ORIGIN=http://localhost:5173`, `PIMP_PUBLIC_ORIGIN=http://localhost:8799`, `PIMP_REGISTER_RATE_LIMIT_PER_MIN=2`. Then in the background:
   `npx wrangler dev --local --port 8799 --persist-to $T/state --env-file $T/dev.env`
   - `POST /register` with `{"originUrl":"https://api.example.com","priceUsdc":"0.01","destinationWallet":"0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00"}`: 200. The third call in one minute: 429.
   - `GET /p/<id>/x`: 402 with `WWW-Authenticate`. `GET /p/<id>/status`: 200. `GET /p/unknown0000/x`: 404.
   - A `usdcbase` credential built from that challenge with a made-up txid: not 200. No payment is made.
   - Console with `Origin: http://localhost:5173`: sign in with a freshly generated throwaway key (viem), add the endpoint, pause (`/p/<id>/x` gives 503 `endpoint paused`), resume, delete (410). The endpoint must name the throwaway wallet as `destinationWallet`.
   - Stop and restart with the same `--persist-to`: the deleted endpoint is still 410.
   - Stop only the process you started, then delete `$T`.
6. `git status --short` shows only the intended files, uncommitted.

## 7. Release and rollback (owner)

**Before merging**

- Confirm the account is on the Workers **Free** plan. There, limits cause errors, never charges. On Workers Paid, usage above the included amounts is billed.
- The CI token needs nothing new: Durable Objects have no separate permission and follow the Worker's own. The set in the README is enough (Workers Scripts:Edit, Workers KV Storage:Edit, Account Settings:Read).

**Release.** Merging to `main` runs CI and then `wrangler deploy`, which creates the class (migration `v1`) and the new code together. Migrations need `wrangler deploy`; `wrangler versions upload` and gradual deployments do not apply them. The live store is already failing, so there is no working state to interrupt. Every later deploy restarts the object; calls in flight may fail and answer 503.

Check afterwards: an existing endpoint answers 402, `/status` answers 200, an unknown id 404, and the Durable Objects page shows requests and rows. The first call fixes the object's location. Upstash secrets that are still set are ignored; delete them whenever convenient. A personal `wrangler.local.toml` needs the new `main`, binding and migration blocks.

**Rollback**

- `wrangler rollback` cannot go back past the version that created the class. Going back would not help either: the old code needs the dead database and would answer 503.
- To undo a later change, roll back to any version after this one, or fix forward.
- A `git revert` of this whole change must not be deployed: it drops the class from the code, which Cloudflare is expected to reject while objects exist (not tested here). Keep `worker.ts`, the binding and the migration.
- Never add a `deleted_classes` migration: it erases endpoint documents, tombstones and replay markers. Without the markers a payment could be used twice while its quote is open.
- Restoring the object to an earlier point in time (available for 30 days) also brings back old claims and pauses. Use it only with payments stopped, and wait at least the challenge TTL plus one hour before resuming.

## 8. Report back

Test count and duration, the measured version of the section 5 table, the results of section 6, every existing assertion that was edited and why, and anything that differs from this plan.
