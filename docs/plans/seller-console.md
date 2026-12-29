# Plan: seller console, backend

Status: ready to implement. Written 2026-12-28 against branch `feat/x402-evm` at `759ad78`; revised the same day to move the UI out of this repo.
Audience: an implementer who has only this file and this repository.

This plan covers the Worker only: endpoint lifecycle, payment records, sign-in and the console API. The UI is a separate job in the landing repo (`docs/plans/seller-console-ui.md` there) and is served at `https://pimpp.dev/console`. The Worker runs at `https://api.pimpp.dev`. The contract between them is Appendix A.

Rules for the implementer:

- Edit this repository only. Work through the phases in section 9 in order. Run `npm run typecheck`, `npm test` and `npx wrangler deploy --dry-run --outdir dist` after each one.
- Do not deploy, push, or make real payments. Commit only if asked; use the local git identity and add no co-author trailer.
- Keep the console off by default (`PIMP_CONSOLE_ORIGIN` unset). With it unset, only the changes listed in 8.1 may be observable.
- Line numbers refer to `759ad78`. Re-find the symbol if they have moved.

## 1. Goal

API owners who are not developers can create and manage paid endpoints from a browser. Today that takes the API or CLI.

Agreed scope:

- The API supports these screens: wallet sign-in; endpoint list; create/edit form with templates and a 402 preview; test and share; endpoint detail (paid and failed calls, refunds owed, unclear payments, edit, pause, delete).
- Payments go to the signed-in wallet. There is no separate payout address in v1.
- `usdcbase` (USDC on Base) is mandatory on every endpoint.
- Refunds are manual: the seller sends funds from their own wallet, then marks the record done.
- The backend stays in this repo. The UI lives in the landing repo and calls this API across origins.
- x402 stays off by default on the server. `GET /config` reports only enabled methods, so the UI can hide the rest. Tempo is treated the same way.
- One price for the whole API by default; per-route prices are an advanced option (qualified in D9).
- Per-payment amounts are recorded so earnings can be shown.

Out of scope: any UI or static asset in this repo, credits, card top-ups, email or social login, mainnet x402 enablement, deployment, payout address changes, automatic refunds, WalletConnect or other wallet SDKs, custom domains per seller.

## 2. Verified current state

Baseline: `npm test` = 369 pass, 0 fail. `npm run typecheck` is clean.

| Fact | Where |
| --- | --- |
| `POST /register` has no authentication, only a per-IP Redis rate limit that fails closed, and a 64 KiB body cap | `src/index.ts:67-112`, `src/registry.ts:55` |
| The owner is just the `usdcbase` recipient, so anyone can register an endpoint naming any wallet. No update or delete API exists | `src/registry.ts:163`, `:415-421`; `SECURITY.md` residual risks |
| Records are JSON in KV `ENDPOINTS` under the bare endpoint id | `src/registry.ts:174-192`, `:423-428` |
| Older records may have only `payment` or `destinationWallet`, and no `owner`. The owner is derived at read time; a record with neither throws | `src/registry.ts:482-540` |
| Upstream secrets **are stored**: header and query values are AES-GCM encrypted with `PIMP_DATA_KEY`. Names are plaintext. There is no AAD | `src/crypto.ts:24-61`, `src/registry.ts:165-185` |
| `originUrl` is stored in plaintext and may contain a query string, which may hold a key | `src/registry.ts:151`, `:178`, `:430-452` |
| SSRF checks run at registration and on every proxied request | `src/registry.ts:430-452`, `:648-673`; `src/proxy.ts:106-111` |
| `priceAtomic` without routes matches **every** path and method, and the matched path is `/`. `routePricesAtomic` matches exact paths only, any method | `src/routes.ts:6-24` |
| `/register` silently overwrites duplicate routes after normalization | `src/registry.ts:560-564` |
| `GET /p/:id/status` is handled by the gateway, so an upstream `GET /status` can never be sold | `src/index.ts:114` |
| `usdcbase` buyers pay on chain **before** they retry. Undelivered means `release`: they can resend until the challenge expires (default 300 s) | `src/payments/usdc-base.ts`, `src/proxy.ts:259-287` |
| Tempo and x402 settle inside our request, before the upstream call. Undelivered means `refund` | `src/payments/tempo.ts`, `src/payments/evm.ts:43-46` |
| **A price change today strands paid `usdcbase` buyers.** Reproduced locally: a credential for the old price gets 402 "credential amount does not match this route's requirements" from mppx. `resolvePaymentVerification` also compares price and route | `src/payment.ts:137-162` |
| A challenge is stored for TTL + 30 s in Redis `challenge:<id>` | `src/replay.ts:20-26` |
| `pimpp:refunds:<id>` and `pimpp:settlements-unknown:<id>` are newest-first Redis lists of JSON strings, no record id, capped at 1000 by `LTRIM`, which silently drops the **oldest** | `src/replay.ts:87-144` |
| Refund records have no chain id or method. The OUSD address is the same on Tempo mainnet and testnet, so old OUSD records do not say which | `src/replay.ts:89-99`, `src/payments/tempo.ts` |
| Counters: `calls:<id>` (delivered), `calls_released:<id>`. Refund-owed calls are in neither. No amounts are recorded | `src/replay.ts:79-85`, `:146-153`; `src/proxy.ts:401-431` |
| `/g/*` forwards **all** request headers, cookies included, to third parties and returns their responses untouched, so third-party HTML runs on the gateway origin | `src/gateway.ts:137-159` |
| `/p/*` strips request cookies and sets `Content-Security-Policy: sandbox` and `nosniff` | `src/proxy.ts:54-67`, `:518-536` |
| `scripts/enable-tempo.ts` and `scripts/enable-x402.ts` write KV directly | `src/registry.ts:301-413` |
| `wrangler.toml` sets no `[vars]`. By default `wrangler deploy` removes plain variables that were set only in the dashboard, but not secrets | `wrangler.toml`, wrangler's `keep_vars` schema text |

### Library and platform facts (checked)

- Installed: viem 2.58.13, hono 4.13.24, mppx 0.22.14, `@upstash/redis` 1.37.0, zod 4.6.7, wrangler 4.80.0, Node 22.
- `viem/siwe` exports `createSiweMessage` and `generateSiweNonce` (96 hex characters). `createSiweMessage` accepts `localhost:8787` as a domain.
- viem's `verifyMessage` utility recovers an EOA signer locally. It **throws** on a malformed signature. `publicClient.verifyMessage` asks the RPC, and a lying RPC can make it return `true` for anyone.
- `@upstash/redis`: `lrange` parses JSON entries by default. `new Redis({ url, token, automaticDeserialization: false })` returns the raw strings, which exact-match `LREM` needs. `eval`, `getdel`, `mget`, `multi`, `lrem`, `llen`, `hincrby`, `hgetall`, `hsetnx`, `zadd` and `zrange` exist in the client. `multi().exec()` posts to `/multi-exec`. Single commands issued in one tick may be auto-batched to `/pipeline`.
- Upstash eviction is off by default; at the size limit it rejects writes. Keep it off, because Redis will now hold endpoint state.
- Cloudflare KV: changes and cached "not found" results can take 60 s or more to appear elsewhere; reading your own write is not guaranteed; the last write wins; more than one write per second to a key returns 429.
- Cross-origin sessions, tested in Chrome 159 with local servers mapped to the real hostnames over TLS:
  - A page on `https://pimpp.dev` calling `https://api.pimpp.dev` with credentials is `Sec-Fetch-Site: same-site`. A `__Host-`, `HttpOnly`, `Secure`, `SameSite=Strict` cookie set by the API is stored and sent back on GET and PATCH.
  - A page on the API host with `Content-Security-Policy: sandbox allow-scripts` sends `Origin: null` and **no** cookie.
  - A page on a `vercel.app` host is `cross-site`: no cookie, and CORS blocks it.
  - `http://localhost:<ui port>` calling `http://localhost:<api port>` behaves like production, including the `Secure` and `__Host-` cookie. Ports do not affect same-site; mixing `localhost` with `127.0.0.1` does.
  - Browsers send `Origin` on every cross-origin `fetch`, GET included.
- EIP-3009: `authorizationState(authorizer, nonce)` is `true` for used **and cancelled** nonces (checked in Circle's `EIP3009.sol`). A transfer needs `now < validBefore`. Topics:
  - `AuthorizationUsed(address indexed, bytes32 indexed)` = `0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5`
  - `AuthorizationCanceled(address indexed, bytes32 indexed)` = `0x1cdd46ff242716cdaa72d159d339a485b3438398348d68f09d7c8c0a59353d81`
- Base produces about five blocks per second (measured; viem has `blockTime: 200`). Do **not** assume 2 s blocks. The `safe` tag works on both public RPCs and trailed latest by about 22 s on mainnet.
- `eth_getLogs`: `https://sepolia.base.org` allows a 200-block range. `https://mainnet.base.org` refused every attempt ("request limit reached"). Log search must be optional.

## 3. Decisions

| # | Decision | Reason |
| --- | --- | --- |
| D1 | The console API is on only when both `PIMP_CONSOLE_ORIGIN` (the UI's origin) and `PIMP_PUBLIC_ORIGIN` (this API's origin) are set and valid | Off by default. The sign-in domain, the CORS origin and paid URLs never come from request headers |
| D2 | Harden `/g/*` and `/p/*` before any cookie exists (phase 1) | The session cookie lives on the same host as both. Today `/g` would forward it to third parties, and a `/g` page would run on this origin |
| D3 | For managed endpoints, **Redis holds the authoritative record** and KV holds a copy. Unmanaged endpoints keep using KV alone | KV staleness could undo a key rotation, un-pause an endpoint or resurrect a deleted one. The proxy already depends on Redis for every payment |
| D4 | SIWE (EIP-4361) with the message built and stored by the server; opaque sessions in Redis | No parsing of client-supplied messages, instant revocation, no new dependency |
| D5 | Support EOAs and smart-contract wallets **already deployed on Base**. Refuse undeployed ones | A contract wallet that exists only on another chain may not control the same address on Base, so payouts could be lost |
| D6 | Endpoints created by API or CLI are added by pasting their URL or id while signed in with the payout wallet. They are not listed automatically | `/register` is unauthenticated. Automatic listing would let anyone put endpoints into another person's console |
| D7 | Changing the base URL requires re-entering the API key or removing it | Otherwise a stolen session, or a wallet that claimed an endpoint, could point the stored key at its own server |
| D8 | After an edit, pause or delete, `usdcbase` payments against prices already quoted are honoured until those quotes expire | Those buyers may have paid on chain already |
| D9 | "One price" is the default. Templates apply it to their listed routes only. "Any path" plus an API key needs an explicit confirmation | A whole-API price lets buyers call every path and method the seller's key can reach, including destructive ones |
| D10 | Delete leaves a permanent tombstone without secrets. Refund and unclear records are untouched | Refunds are still owed, and a failed KV delete cannot bring the endpoint back |
| D11 | The UI calls this API directly with a credentialed cross-origin `fetch`, not through a Vercel rewrite | A rewrite would hide the client IP from the per-IP limits. The two hosts are same-site, so a strict cookie works |
| D12 | "Test" runs inside the Worker rather than as a browser or network request | `/p/*` sends no CORS headers, and a Worker should not fetch its own zone |
| D13 | Every console API request, GET included, must carry the exact UI origin | The real UI always sends it. It also stops scripts on this host, and top-level navigation, from reading seller data |

## 4. Configuration

Add to `Bindings` (`src/types.ts:190`), `.env.example` and README:

| Variable | Production value | Role |
| --- | --- | --- |
| `PIMP_CONSOLE_ORIGIN` | `https://pimpp.dev` | The **UI's** origin. The only origin CORS allows, the only accepted `Origin` header, and the SIWE `domain` and `uri` |
| `PIMP_PUBLIC_ORIGIN` | `https://api.pimpp.dev` | **This API's** origin. Used to build paid URLs (`/p/...`) and to recognise them when claiming |

- Both unset: console off, no log. Only one set, or either invalid: console off, and log `CONFIG`. This must never break the proxy.
- Validation: an exact origin (`new URL(value).origin === value`), `https:` only, except `http://localhost[:port]` and `http://127.0.0.1[:port]`. `*` and `null` are invalid.
- The two must be on the same site (same registrable domain and scheme), or the browser will not send the cookie. Document this; do not try to check it in code. If both hosts are local, require the same hostname.
- `src/console/config.ts` exports `getConsoleConfig(env): { consoleOrigin, consoleHost, publicOrigin, publicHost } | null`. Hosts include the port.
- In production set both with `wrangler secret put`. They are not secret, but secrets survive `wrangler deploy`, whereas dashboard variables do not.
- `/register` keeps building URLs from the request, as today.

## 5. Data model

Addresses inside keys are lowercase with the `0x` prefix. Use a raw Redis client (`getRawRedis(env)`, `automaticDeserialization: false`) for everything in this section, and call `JSON.parse` explicitly.

### 5.1 Keys

| Key | Type | TTL | Content |
| --- | --- | --- | --- |
| `pimpp:endpoint:<id>` | string | none | `ManagedRecord` or `Tombstone` JSON. Authoritative when present |
| `pimpp:endpoint-drain:<id>` | string | drain window | Last `ManagedRecord` of a deleted endpoint, for payments in flight |
| `pimpp:owner:<address>:endpoints` | zset | none | member = endpoint id, score = time first managed (ms). Includes tombstoned ids |
| `pimpp:console:nonce:<nonce>` | string | 300 s | `{ address, message }` |
| `pimpp:console:session:<sha256hex(cookie value)>` | string | 12 h | `{ address, createdAt, expiresAt, epoch }` |
| `pimpp:console:epoch:<address>` | integer | none | Incremented by "sign out on all devices" |
| `pimpp:payments:<id>` | list | none | Newest-first `PaymentRecord` JSON, capped at 500 |
| `pimpp:earnings:<id>` | hash | none | Field `<chainId>:<currency lowercase>` = atomic total; field `since` = ms |
| `calls_refund_owed:<id>` | integer | none | Settled but undelivered calls |
| `pimpp:refunds:<id>`, `pimpp:settlements-unknown:<id>` | list | none | Existing, format extended compatibly |
| `pimpp:resolved:<id>` | list | none | Newest-first `ResolvedRecord` JSON, capped at 1000 |

Drain window: `getChallengeTtlSeconds(env) + CHALLENGE_STORE_MARGIN_SECONDS + 30`.

### 5.2 Types

```ts
type Pricing = { priceAtomic?: string; routePricesAtomic?: Record<string, string> }

// Superset of StoredEndpoint, so the KV copy stays readable by older Workers.
type ManagedRecord = RawStoredEndpoint & {
  owner: EndpointOwner
  name: string
  status: 'active' | 'paused'
  rev: number                 // starts at 1, +1 on each write
  managedAt: number
  previousPricing?: Array<Pricing & { until: number }>   // max 5 unexpired
}
type Tombstone = { id: string; name: string; owner: EndpointOwner; status: 'deleted'; deletedAt: number; rev: number }

type PaymentRecord = {
  at: string; method: PaymentMethodId; route: string; amountAtomic: string
  currency: string; chainId: number; outcome: 'delivered' | 'refund-owed'
  payer?: string; reference?: string
}
type ResolvedRecord = {
  at: string
  resolution: 'refunded' | 'not_charged' | 'canceled'
  source: 'refund' | 'unclear'
  record: RefundOwedRecord | UnknownSettlementRecord
  transaction?: string        // seller-supplied refund hash, not checked
}
```

- Unknown KV fields and unknown `payments` entries must survive every rewrite. Spread the raw record, as `updateEndpointEvmOffer` does, and rewrite the `payment` mirror with `toLegacyPaymentMirror`.
- `RefundOwedRecord`: add optional `chainId` and `method`, and allow `'settlement-unknown'` in `upstreamStatus`. `UnknownSettlementRecord`: add optional `chainId`. Fill them from `offer.storedCharge.methodDetails.chainId`, which all three adapters set. Readers must accept records without them.
- Issue id = lowercase hex SHA-256 of the exact raw list entry, computed in the Worker with WebCrypto.
- For `usdcbase`, `storedCharge.currency` is `'usdc'`. Write `methodDetails.token` instead, so `usdcbase` and mainnet x402 earnings share one bucket.

### 5.3 Atomic scripts

```lua
-- SAVE: KEYS[1]=doc KEYS[2]=owner zset; ARGV: expectedRaw ('' = absent), newRaw, score, id, maxEndpoints (0 = no check)
local cur = redis.call('GET', KEYS[1])
if (cur or '') ~= ARGV[1] then return 0 end
if tonumber(ARGV[5]) > 0 and redis.call('ZCARD', KEYS[2]) >= tonumber(ARGV[5]) then return -1 end
redis.call('SET', KEYS[1], ARGV[2])
redis.call('ZADD', KEYS[2], 'NX', ARGV[3], ARGV[4])
return 1

-- DELETE: KEYS[1]=doc KEYS[2]=drain; ARGV: expectedRaw, tombstoneRaw, drainSeconds
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[2], ARGV[1], 'EX', ARGV[3])
redis.call('SET', KEYS[1], ARGV[2])
return 1

-- MOVE: KEYS[1]=from KEYS[2]=to; ARGV: raw, newRaw, cap, refuseWhenFull ('1' or '0')
if ARGV[4] == '1' and redis.call('LLEN', KEYS[2]) >= tonumber(ARGV[3]) then return -1 end
if redis.call('LREM', KEYS[1], 1, ARGV[1]) == 0 then return 0 end
redis.call('LPUSH', KEYS[2], ARGV[2])
redis.call('LTRIM', KEYS[2], 0, tonumber(ARGV[3]) - 1)
return 1
```

Limit: 100 ids per owner (tombstones count). Use `refuseWhenFull = 1` when moving into the refunds list, so no owed refund is dropped, and `0` for the resolved list.

### 5.4 Write order

- **Create:** put the KV copy first, then run SAVE with `expectedRaw = ''`. If SAVE fails, delete the KV key (best effort) and return an error. The id is random and was never shown to anyone.
- **Claim:** read KV and check the owner. Build `ManagedRecord` with `name` = origin host, `status: 'active'`, `rev: 1`. Run SAVE, then put the KV copy.
- **Edit, pause, resume:** SAVE with the raw value just read, then put the KV copy. On a KV failure retry once after 1.1 s, then log `MIRROR` and still return success. The proxy reads Redis, and the next write repairs the copy.
- **Delete:** run DELETE, then `ENDPOINTS.delete(id)`. If the KV delete fails after one retry, return 503 `cleanup_pending`. The endpoint is already stopped. `DELETE` on a tombstone repeats the KV delete and returns 200, so the seller can retry until the encrypted key is gone from KV.

The KV copy contains `status`. If Redis ever loses a document, the fallback therefore still honours a pause. `updateEndpointTempoOffer` and `updateEndpointEvmOffer` must throw `endpoint <id> is managed in the console; change it there` when the KV record has a numeric `rev`.

## 6. Proxy behaviour

### 6.1 Resolving an endpoint

New `src/managed.ts`:

```ts
type ResolvedEndpoint =
  | { status: 'active' | 'paused'; endpoint: PimpEndpoint; previousPricing: Array<Pricing & { until: number }> }
  | { status: 'deleted'; drain: { endpoint: PimpEndpoint; previousPricing: ... } | null }
resolveEndpoint(env, id): Promise<ResolvedEndpoint | null>
```

1. In parallel: raw Redis `GET pimpp:endpoint:<id>`, and `ENDPOINTS.get(id)`.
2. Redis document found: use it and ignore KV. For a tombstone, also read the drain key.
3. No Redis document: use the KV record. `status` defaults to `active`; unmanaged records behave exactly as today.
4. Neither: `null`, which gives 404 `{"error":"not found"}`.
5. Redis error: throw. `ALL /p/:id/*` answers 503 `{"error":"payment service temporarily unavailable"}` with `retry-after: 5`. It must not fall back to KV, because the endpoint could be paused or deleted. This costs little: without Redis no challenge can be stored, so no payment can complete today either.

`GET /p/:id/status` keeps its current body for active endpoints and adds `"status":"paused"` only when paused. Deleted gives 410 `{"error":"endpoint deleted"}`. On a Redis error it falls back to KV and keeps the current `callCountPartial` behaviour.

### 6.2 Honouring quoted prices (D8)

New `src/lifecycle.ts`: `handleEndpointRequest(request, env, resolved, suffix, waitUntil?, deps?)`, called by `src/index.ts` instead of `handleProxyRequest`.

Add an optional last parameter `options: { onChallenge?: () => Response | Promise<Response> }` to `handleProxyRequest`. In the 402 branch, **after** the `state.rejection` check and **after** the `result.challenge.status !== 402` check (`src/proxy.ts:128-138`), return `options.onChallenge()` if set. That way no challenge is rate-limited, stored or sent.

```text
quoted = amount in the Authorization: Payment credential, if it parses and its challenge.method
         is usdcbase or usdc-base; otherwise null
views  = [current pricing, ...previousPricing where until > now]
match  = first view where quoted != null and matchRoutePrice(view, path)?.priceAtomic === quoted

active:
  quoted is null, or match is the current view, or there is no match
      -> handleProxyRequest as today
  match is an older view
      -> handleProxyRequest(endpoint with that pricing and only its usdcbase entry,
           onChallenge = freshChallenge)
paused, or deleted with a drain copy:
  match -> handleProxyRequest(same restricted view, onChallenge = lifecycleResponse)
  else  -> lifecycleResponse
deleted without a drain copy -> lifecycleResponse
```

- `freshChallenge` calls `handleProxyRequest` for the **current** endpoint with a new body-less `Request`: same URL and method, and headers without `authorization`, `payment-signature`, `payment-authorization` and `x-payment`. Without this step an old quote plus a fake transaction id would earn a new quote at the old price, forever.
- `lifecycleResponse`: paused gives 503 `{"error":"endpoint paused"}`; deleted gives 410 `{"error":"endpoint deleted"}`. Neither has `retry-after` or any payment challenge header.
- Security does not rest on `quoted`, which is only a selector. mppx still checks the challenge HMAC and terms, and `validateAndConsumePayment` still checks the stored challenge, route, amount and transaction.
- Do **not** price a request from the stored challenge alone. A cheap `/` route could then pay for an expensive one.
- `matchRoutePrice` can throw for bad paths; keep today's behaviour for that case.
- When the console is configured, `validateOriginUrl` in the proxy and in `/register` must also treat the console and public hostnames as self hosts.

Effect of a change on payments in flight:

| Payment | Price change | Pause or delete |
| --- | --- | --- |
| `usdcbase`, quoted before the change | Accepted at the quoted price until the quote expires | Accepted until the quote expires; a 5xx can still be retried in that window |
| Tempo or x402 credential not yet settled | New 402 at the new price; nothing moved | Refused before settlement; nothing moved |
| Already forwarded upstream | Finishes normally | Finishes normally |
| Refund and unclear records | Unchanged, at the original amount | Unchanged; still visible after delete |

`previousPricing`: on a pricing change, drop expired entries, then append the old pricing with `until = now + drain window`. If five unexpired entries already exist, reject the edit with 429 `too_many_price_changes`; never drop one. A new base URL or API key applies to in-flight payments immediately. Recipients never change.

### 6.3 Payment records

In `src/replay.ts` add `recordPayment(env, id, record)`, one `multi()` with `LPUSH`, `LTRIM 0 499`, and, for `delivered` only, `HINCRBY` and `HSETNX since`.

- `consume()` (`src/proxy.ts:415`) receives `offer.storedCharge`, `offer.method` and the route, then writes `delivered` after `incrementPaidCalls`.
- `recordRefund()` writes `refund-owed` and increments `calls_refund_owed`. It does not add to earnings.
- `reference` is `state.reference ?? state.txid`. `payer` is absent for `usdcbase`.
- Each write is caught and logged on its own (`EARNINGS`). A failure must never change the buyer's response.
- Earnings are bookkeeping, not the ledger. A Worker that dies mid-request can miss one.

## 7. Console server

`src/console/index.ts` exports a Hono app mounted at `/console/api`. With the console off, `/console*` is 404 like any unknown path. There are no pages, assets or host-based routing in the Worker.

### 7.1 CORS and headers

Handle these before rate limits, sessions and Redis:

1. Every response under `/console/api`, whatever its status, has `Vary: Origin`.
2. If `Origin` is exactly `PIMP_CONSOLE_ORIGIN` (string comparison), every response, including 4xx, 5xx and unknown paths, also has:

   ```text
   Access-Control-Allow-Origin: <PIMP_CONSOLE_ORIGIN>
   Access-Control-Allow-Credentials: true
   Access-Control-Expose-Headers: Retry-After
   ```

3. Any other `Origin`, `null` or a missing header: 403 `bad_origin`, with no `Access-Control-*` header.
4. An `OPTIONS` request from the allowed origin: 204 with `Access-Control-Allow-Methods: GET, POST, PATCH, DELETE`, `Access-Control-Allow-Headers: content-type` and `Access-Control-Max-Age: 600`. It touches no session and no Redis.

Never reflect the request's origin, never use `*`, and add no CORS header outside `/console/api`. Without the headers on errors, the UI cannot read them and shows a network failure instead. Use an outer middleware plus `onError` and `notFound`, and test all three.

Also on every response:

```text
Cache-Control: no-store
Content-Security-Policy: default-src 'none'; frame-ancestors 'none'
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
Cross-Origin-Resource-Policy: same-origin
Strict-Transport-Security: max-age=31536000        (only when the public origin is https)
```

### 7.2 Sign-in

`POST /console/api/auth/challenge` with `{ "address": "0x..." }`:

- Validate with `isAddress(value, { strict: false })`, then checksum. Reject the zero address.
- Build with `createSiweMessage`: `domain` = host of `PIMP_CONSOLE_ORIGIN` including any port, `uri` = `PIMP_CONSOLE_ORIGIN`, `version: '1'`, `chainId: 8453`, `nonce` from `generateSiweNonce()`, `issuedAt` = now, `expirationTime` = now + 5 min, statement `Sign in to pimpp as the owner of this wallet. This costs nothing and moves no money.`
- Store `{ address, message }` under the nonce for 300 s. Return `{ nonce, message, expiresAt }`, with `expiresAt` in ms.

`POST /console/api/auth/verify` with `{ "nonce", "signature" }`:

1. `nonce` must match `/^[a-f0-9]{96}$/`. `signature` must be `0x` hex, at most 8192 characters.
2. `GETDEL` the nonce first; nothing found is 401 `nonce_invalid`. Each nonce gets exactly one attempt, successful or not.
3. EOA: viem's `verifyMessage({ address, message, signature })`, treating a throw as false. No RPC call.
4. Otherwise, if `BASE_RPC_URL` is set: `getCode(address)` on Base. No code: 401 `signature_invalid`. The UI explains that a smart wallet must already be used on Base. With code: `publicClient.verifyMessage`. An RPC error gives 503 `verification_unavailable`.
5. Create the session.

The signature is always checked against the message **stored by the server**, for the address stored with it. Domain, chain, address, expiry and nonce are bound by construction.

Session:

- Cookie value: `<address without 0x, lowercase>.<43 base64url characters from 32 random bytes>`. The address prefix lets one `MGET` load the session and the epoch.
- Cookie: `__Host-pimpp_session`, `HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=43200`. Use Hono's `setCookie` with `prefix: 'host'`. It is host-only on the API host. `Path=/` is required by the prefix, which is why phase 1 must stop `/g` from forwarding it.
- Redis stores only the SHA-256 of the value. The lifetime is 12 h, absolute, with no renewal.
- Valid when the record exists, `expiresAt > now`, its address equals the cookie prefix, and its epoch equals the current epoch (absent = 0).
- Always create a new session on sign-in, and delete the old one if a cookie was sent.
- `POST /console/api/auth/logout` deletes the session and clears the cookie. `{ "everywhere": true }` also increments the epoch.
- A Redis error gives 503, never "signed in".

### 7.3 Rules for every API call

- The `Origin` check in 7.1 applies to every method. For every method except GET, `Content-Type` must also be `application/json`, else 415. GET has no side effects.
- Body cap 64 KiB, counted in bytes (reuse the approach at `src/index.ts:80-87`). Validate with zod `strictObject`, so unknown fields are 400.
- The owner always comes from the session. No request body carries an owner or a recipient.
- `:id` must match `/^[A-Za-z0-9_-]{6,64}$/`. An endpoint owned by someone else gives the same 404 as one that does not exist. Compare lowercase addresses.
- Errors have the shape in A.1. Internal failures are 500 `internal` with no detail; log the detail without secrets.
- Rate limits use `checkRateLimit` and fail closed (503) on a Redis error. 429 has `retry-after`.

| Scope | Limit per minute |
| --- | --- |
| `console-auth:<ip>` (challenge and verify together) | 20 |
| `console-read:<address>` | 120 |
| `console-write:<address>` | 30 |
| `console-create:<address>` (create and claim) | 10 |
| `console-check:<address>` (test and on-chain check) | 10 |

### 7.4 Endpoint API

Calls, bodies, response types and error codes are in Appendix A. Behaviour behind them:

- `Config.methods` lists `usdcbase` always, then `x402` and `tempo` only when their adapter is enabled. `testnet` reflects `X402_NETWORK` or `TEMPO_NETWORK`.
- `Config.templates` comes from `getProxyTemplates()`, mapped to the shape in A.2. `minPrice` and `maxPrice` come from the existing price bounds. `quoteSeconds` is the challenge TTL.
- `evm` entries appear as `x402` in every response.
- Claim accepts a bare id, or a URL whose origin is `PIMP_PUBLIC_ORIGIN` and whose path starts with `/p/<id>`. Anything else is 400.
- Pause and resume need no `rev`: read, change `status`, SAVE, and retry up to three times on a race.
- `not_owner` may name the payout wallet, since `/p/:id/status` already publishes it. For claim, `not_found` says: `We could not find that endpoint. If you just created it, wait a minute and try again.`

Validation, shared by create and edit:

- `name`: trimmed, 1 to 60 characters, no control characters.
- `baseUrl`: `https:` only, no credentials, query or fragment; then `validateOriginUrl` with the console and public hostnames as self hosts. This is stricter than `/register`, whose rules do not change. A claimed `http:` URL may stay until it is edited.
- `credential`: `null`, or an object checked by `validateUpstreamHeaders`, with a non-empty value.
- `price`: `/^\d+(\.\d{1,6})?$/`, then `normalizePrice` (viem rounds extra decimals silently, hence the regex).
- `routes`: 1 to 100. Each path starts with `/`, has no whitespace, `?` or `#`, and passes `normalizeRoutePath`. Reject duplicates **after** normalization, and reject `/status`: `/status is reserved by pimpp.`
- `mode: 'all'` with a stored or new credential needs `confirmAllPaths: true`, else 400 `confirm_all_paths`. This also applies when an edit adds a key to an any-path endpoint without sending `pricing`; the client must then send it.
- `methods`: unique and containing `usdcbase`. A method the server has not enabled gives 400 `method_unavailable`.

Reuse the validators in `src/registry.ts`; export what is private rather than copying it. Build entries through each adapter's `registration.normalize`, with the session address as recipient.

For edits, omitted fields do not change. If `rev` differs from the stored one, or SAVE returns 0: 409 `conflict`.

- `credential` omitted keeps the stored secrets, whose ciphertext is copied untouched. An object **replaces all** stored headers and query values with this one header. `null` removes them all.
- If `baseUrl` is sent and differs from the stored URL, any secret is stored (including a query string in the old URL), and `credential` is omitted: 422 `credential_required`.
- `methods`: existing entries keep their recipient; new ones use the session address. Entries for methods the server currently has disabled, and unknown entries, are preserved and never dropped.

Responses are built field by field. Never spread a stored record.

- `paid` = `callCount` + `calls`. `failed` = `calls_released` + max(`calls_refund_owed`, open refunds + resolved records with `source: 'refund'`). The max covers calls made before the counter existed.
- `listFull` is true when either issue list has 1000 entries.
- Build the list with one `ZRANGE`, one `MGET` and one pipeline. Include a tombstone only while it has open issues.
- Known tokens: `8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913` = USDC on Base; `84532:0x036cbd53842c5426634e7929541ec2318f3dcf7e` = USDC on Base Sepolia (testnet); OUSD on Tempo 4217 (mainnet) and 42431 (testnet). Take the addresses from existing constants. Never add different buckets together. An old OUSD record without a chain id has network `Tempo` and `testnet: null`. All known tokens have 6 decimals; format an unknown one with 6 as well.

Test: build `GET <paidUrl><first route>` in memory, forward only `cf-connecting-ip`, call `handleEndpointRequest`, and parse with `Challenge.fromResponseList`. `ok` means status 402 and at least one offer. No upstream call and no payment happen.

### 7.5 Issues API

All three issue calls work for tombstones. `:issueId` is 64 hex characters. Explorer URLs are built only for Base (`https://basescan.org`) and Base Sepolia (`https://sepolia.basescan.org`), and only from values that match a strict address or transaction pattern. Convert `validBefore` from Unix seconds to ISO 8601. A malformed list entry is skipped and logged, never fatal.

Resolving a refund: read the raw list, find the entry whose hash is `issueId`, then run MOVE into `pimpp:resolved`. MOVE returning 0 means another request won: 404 `issue_not_found`. `transaction` is optional and must match `/^0x[0-9a-fA-F]{64}$/`. It is stored as the seller's note, not verified.

Checking an unclear payment (`src/console/settlement-check.ts`):

1. The chain comes from `chainId`, else from the USDC address. Base uses `BASE_RPC_URL`. Base Sepolia uses viem's `baseSepolia` default RPC. Anything else: 503 `check_unavailable`.
2. Read the `safe` block, then `authorizationState(payer, nonce)` at that block number.
3. `false`: if the safe block's timestamp is at or past `validBefore`, the outcome is `not_charged`; MOVE to resolved. Otherwise `pending` with `checkAgainAt = validBefore + 60 s`.
4. `true` means used **or cancelled**, so find out which:
   - If a transaction is known (from the record or the request), read its receipt. It must have succeeded, be at or below the safe block, and hold a USDC log `AuthorizationUsed(payer, nonce)` plus a USDC `Transfer` from payer to the recorded recipient for the recorded amount: `charged`. With `AuthorizationCanceled(payer, nonce)` instead: `canceled`.
   - Otherwise search logs for both topics, filtered by payer and nonce, from `at - 60 s` to `min(validBefore, at + 300 s)`. Convert times to blocks by bisection on block timestamps (at most 12 probes). Use ranges of at most 200 blocks and at most 12 ranges.
   - If the RPC refuses or nothing matches: `used_unverified`. The record stays, and the seller can supply the transaction hash.
5. `charged`: MOVE to the refunds list as a `RefundOwedRecord` with the transaction as `reference` and `upstreamStatus: 'settlement-unknown'`. MOVE returning -1 is 409 `refund_list_full`. Increment `calls_refund_owed` and record a `refund-owed` payment.
6. `canceled`: MOVE to resolved.

A seller cannot dismiss an unclear payment without a definite result.

## 8. Changes outside the console

### 8.1 Observable changes with the console off

1. `/g/*`: the `cookie` request header is no longer forwarded. Responses lose `set-cookie`, `set-cookie2`, `service-worker-allowed` and `clear-site-data`, and gain `x-content-type-options: nosniff` and `content-security-policy: sandbox`. Status, body and payment headers are unchanged.
2. `/p/*`: responses also lose `service-worker-allowed` and `clear-site-data`.
3. `/p/:id/*` answers 503 when Redis is unreachable, where some paths used to answer 404 or a later 503.
4. New Redis keys for payments and earnings.
5. `/console*` stays 404.

`/register`, its response, the CLI, `/templates` and `/.well-known/payment` do not change.

### 8.2 Rollback

An older Worker reads only KV. Managed endpoints keep working with their last copied settings and deleted ones stay deleted, but **paused endpoints become live**, because it ignores `status`. Before a rollback, list paused endpoints and delete them or warn their sellers. Refund lists stay readable.

### 8.3 Release order across the two repos

For the user; not part of implementation:

1. Landing: deploy its site-wide security headers (its phase 1). Independent of everything else.
2. Backend: deploy phases 1 to 7 with both variables unset. Check `/p`, `/g`, `/register` and `/.well-known/payment`.
3. Landing: deploy the console page, unlinked. It reports that pimpp cannot be reached until step 4.
4. Backend: set both variables with `wrangler secret put`. Sign in at `https://pimpp.dev/console` and run the manual checks.
5. Landing: turn on the links to the console.

To switch the console off, turn the links off, then remove either variable. Paid URLs keep working. Later releases follow A.3: backend first for additions.

### 8.4 Documentation

- README: console API section, the two variables and their different roles, local development with both servers, the release order, "naming a wallet as `destinationWallet` lets that wallet manage the endpoint", new statuses, new Redis keys. Correct "Planned or not supported: ... endpoint update/delete and owner authentication", "There is no owner-authenticated read API yet", and the note about the enable scripts.
- SECURITY.md: new assets (sessions, endpoint control), the controls in section 10, and these residual risks:
  - Any script that runs on `https://pimpp.dev` can use the API as the signed-in seller, because the origin is the same. That site publishes articles from an external service automatically. Its sanitizer and Content-Security-Policy are the defences. The damage is bounded: payouts cannot be changed, stored keys cannot be read or sent elsewhere.
  - `BASE_RPC_URL` is trusted for smart-wallet sign-in; a malicious RPC could sign in as any wallet. The limits are that payouts cannot be changed and stored keys cannot be read or redirected.
  - A signature phished through a look-alike site works for sign-in; wallets warn when the domain does not match.
  - A wallet named in `/register` gains control of that endpoint, including adding routes that use its stored key.

## 9. Phases

Each phase is shippable alone, and the console stays off throughout.

**Test file trap:** `npm test` runs `test/**/*.test.ts` through `sh`, where `**` behaves like `*`. Nothing matches today, so the runner gets the pattern itself and finds the files. Putting any `*.test.ts` in a subfolder of `test/` would make the shell match only that folder and silently skip every other test. Keep new tests flat, and check that the total never drops below 369.

`test/helpers/fake-redis.ts` needs extending as you go: `getdel`, `mget`, `llen`, `lrem`, `zadd` (with `NX`), `zrange`, `zcard`, `hincrby`, `hsetnx`, `hgetall`; `del` for lists; and `eval` dispatching on the exact script text, because it currently assumes the release script for every call. Export the script constants for that. Keep the current behaviour for existing scripts.

### Phase 1: isolate third-party content

- Files: `src/gateway.ts`, `src/proxy.ts` (`sanitizeUpstreamResponse`), `test/gateway.test.ts`, `test/proxy.test.ts`.
- Why first: the session cookie will be on this host.
- Tests: `/g` does not forward `cookie`; it still forwards `authorization` and payment headers; the listed response headers are removed or set; 402 status, body and challenge headers pass through.

### Phase 2: managed records and lifecycle

- Files: new `src/managed.ts`, `src/lifecycle.ts`; edit `src/index.ts`, `src/proxy.ts`, `src/registry.ts`, `src/replay.ts` (`getRawRedis`), `src/types.ts`, the fake Redis.
- `src/managed.ts` holds `resolveEndpoint`, `createManaged`, `claimManaged`, `saveManaged`, `deleteManaged` and the scripts. No HTTP routes yet.
- `test/gateway.test.ts:328` calls `/p/missing/chat` without a Redis fake; add `installFetch(new FakeRedis())` there. That test should be the only existing one needing a change; investigate any other failure.
- Tests (`test/managed.test.ts`, `test/lifecycle.test.ts`):
  - An unmanaged endpoint behaves as before. The Redis document wins over a stale KV record. A Redis error gives 503 and no upstream call.
  - Two concurrent saves: one wins. The owner limit holds. Unknown fields and entries survive.
  - Price change: an old-price `usdcbase` credential is delivered, once; it is refused after `until`; **an old-price credential with a bad transaction gets a 402 at the new price**; an unpaid request gets the new price.
  - A credential quoted for a cheap `/` route cannot buy a dearer route, before or after a change of pricing mode.
  - Paused: unpaid gives 503 without challenge headers; a quoted `usdcbase` payment is delivered; x402 and Tempo credentials cause no settlement.
  - Deleted: 410; a quoted payment works during the drain and not after it; the tombstone contains no secret; a KV delete failure does not revive the endpoint.
  - The legacy `usdc-base` credential works through an older view.
  - A sixth price change inside the window is refused. The enable scripts refuse managed records.

### Phase 3: payment and earnings records

- Files: `src/replay.ts`, `src/proxy.ts`, `src/types.ts`; `test/payment-records.test.ts`.
- Tests: exactly one record per delivered payment for each method; a release writes none; refund-owed adds a record and a counter but no earnings; mainnet and testnet stay separate; `usdcbase` and mainnet x402 share a bucket; a Redis failure here does not change the response; old refund records without `chainId` still parse.

### Phase 4: CORS and sign-in

- Files: new `src/console/{index,config,http,auth}.ts`; edit `src/index.ts`, `src/types.ts`, `.env.example`; `test/console-auth.test.ts`.
- Includes `GET /config` and `GET /session`.
- Tests, using `privateKeyToAccount` with a generated key:
  - Off by default, with one variable missing, and with an invalid origin; `/p` is unaffected in each case.
  - CORS: the exact origin gets the headers on success, 400, 401, 404, 415, 429, 500 and 503. `null`, a missing origin, `https://pimpp.dev.evil.example`, `http://pimpp.dev`, `https://www.pimpp.dev` and the API's own origin get 403 without them, for GET too. `Vary: Origin` is always there. Preflight works and makes no Redis call. No other route gains CORS headers.
  - The message names the UI's domain and URI, never the API's or the Host header's.
  - Sign-in succeeds. A reused nonce, expired nonce, wrong signer, malformed signature and other-domain message all fail. A failed attempt burns the nonce.
  - Contract wallet: accepted with code and a valid result; refused without code; 503 on an RPC error; an EOA sign-in makes no RPC call.
  - Cookie attributes; only the hash is stored; expiry; logout; logout everywhere; a tampered address prefix fails.
  - A wrong content type is 415. Limits work and fail closed. The security headers are on every response, errors included.

### Phase 5: endpoint API

- Files: new `src/console/endpoints.ts`, `src/console/views.ts`; export validators from `src/registry.ts`; `test/console-endpoints.test.ts`.
- Tests:
  - Create, then an unpaid call returns the right 402. The recipient is always the session wallet.
  - Another wallet gets 404 on every route.
  - **No response contains a secret:** create with a marker key, and claim a record with a marker in the base URL query; no owner response body contains either.
  - Edit: the key is kept, replaced or removed as specified; a new base URL without a key is 422; SSRF targets are rejected on create and edit (localhost, private IPv4, IPv6, `nip.io`, the console host, the public host, `http:`); a stale `rev` is 409.
  - Disabled methods are rejected but preserved when stored. Duplicate-after-normalization, `/status`, 7-decimal prices and unconfirmed any-path pricing are rejected.
  - Response bodies match Appendix A exactly. Compare whole objects, not single fields.
  - Claim: by id and by paid URL, a URL on another host, old record shapes, wrong owner, repeat, deleted. Test: returns offers without calling the upstream.

### Phase 6: issues API

- Files: new `src/console/issues.ts`, `src/console/settlement-check.ts`; `test/console-issues.test.ts`.
- Tests: resolving twice moves one record; two identical records resolve one at a time; it works after delete; every outcome in 7.5, including a cancelled authorization **not** reported as charged, a receipt with the wrong amount, recipient or nonce, an RPC that refuses logs, and a full refund list.

### Phase 7: documentation

- Files: `README.md`, `SECURITY.md`, `.env.example` (section 8.4).

## 10. Security checklist

- [ ] Phase 1 is in place before any cookie is issued.
- [ ] The sign-in domain and URI are the UI's, from configuration, never from the request.
- [ ] Nonces are single use, consumed before verification, and expire in 5 minutes.
- [ ] Session tokens are random, stored hashed, revocable and time-limited; cookie flags are as in 7.2.
- [ ] Every console API request needs the exact UI origin; `null` and a missing origin are refused. Writes also need a JSON content type.
- [ ] CORS allows one configured origin, on `/console/api` only, and never reflects or uses `*`.
- [ ] Every endpoint and issue route checks ownership on the server.
- [ ] No response or log contains a secret, cookie, signature, session hash or base URL query.
- [ ] Changing the base URL never carries a stored key along.
- [ ] SSRF checks run on create, edit and every proxied request.
- [ ] An old quote can never produce a new quote at an old price.
- [ ] Paused and deleted endpoints never settle a Tempo or x402 payment.
- [ ] Every document write is compare-and-swap; list moves are atomic.
- [ ] Rate limits fail closed.
- [ ] Buyer-controlled values (payer, route, transaction) are returned as plain JSON strings, and URLs are built only from validated values.

## 11. Acceptance criteria and manual checks

Done when:

1. All old and new tests pass, `npm run typecheck` is clean, and the wrangler dry run bundles.
2. With either variable unset, only the changes in 8.1 are observable.
3. Every call in Appendix A behaves as written, with CORS headers on every status for the UI's origin only.
4. An existing CLI endpoint can be added, edited, paused and deleted, and works the same until it is changed.
5. A buyer quoted before a price change, pause or delete still gets served within the quote window. Nobody can get the old price after it.
6. Another wallet can neither see nor change an endpoint through the console API.
7. No stored key appears in any response or log.
8. Refunds and unclear payments can be resolved, also after delete, and each one appears in `resolved` afterwards.

Manual checks, local only. No payments, and use a development Redis. Run `npm run dev` with `PIMP_CONSOLE_ORIGIN=http://localhost:5173` and `PIMP_PUBLIC_ORIGIN=http://localhost:8787`. Send `Origin: http://localhost:5173` with `curl`.

1. `curl -i` a preflight, a GET and an unknown path, with the right origin, with `null` and without one.
2. Sign in with a script that signs using a throwaway key. Create, edit, pause (check the paid URL at once), resume and delete.
3. Seed refund and unclear records with `LPUSH` and resolve them, twice in parallel for one of them.
4. Run every script and a `/multi-exec` call against a real development Upstash database; the fake does not run Lua.

With the UI, once it exists: sign in from `http://localhost:5173` and repeat step 2 in the browser. Local cookies work in Chrome (tested); Firefox and Safari are untested, and Safari may refuse a `Secure` cookie over `http`.

For the user, before enabling it in production: test sign-in with a deployed smart wallet; complete the x402 testnet checks in `docs/plans/x402-and-credits.md`; run one real unclear-payment check with the production RPC.

## 12. Open questions for the user

None blocks this plan; the backend is the same either way.

1. **Console at `https://pimpp.dev/console` or `https://console.pimpp.dev`?** Recommended: `/console` for v1, with the Content-Security-Policy in the UI plan. A separate hostname would stop a script on the main site from using the API as the seller, and only changes `PIMP_CONSOLE_ORIGIN` here. Move before adding analytics or any other third-party script to the site.
2. **Should endpoints made with the CLI appear by themselves?** The mockup said so. Recommended: no, add them by URL, because anyone can register an endpoint in someone else's name.
3. **Is it acceptable that a wallet named as payout in the CLI or API controls that endpoint?** Recommended: yes, and document it. The alternative is a claim secret, which existing endpoints do not have.
4. **Smart wallets?** Recommended: allow those already used on Base, accepting that the Base RPC provider is trusted for their sign-in. The alternative is ordinary wallets only.
5. **Keep the cap of 1000 open refunds per endpoint?** Recommended: keep it and warn when the list is full.

## 13. Not verified

- Behaviour of the scripts on a real Upstash database.
- Whether the production `BASE_RPC_URL` allows log queries, and over what range. The design works without them.
- The cookie and CORS behaviour in Firefox and Safari, and against the real deployed hosts.
- Whether Cloudflare rules in front of the Worker add responses without CORS headers (a WAF block would look like a network failure to the UI).
- Sign-in with a real smart wallet.

## Appendix A. API contract, version 1

This appendix is identical in the backend plan (`docs/plans/seller-console.md` in the gateway repo) and the UI plan (`docs/plans/seller-console-ui.md` in the landing repo). Change both or neither.

Base: `https://api.pimpp.dev/console/api`. Every call uses `credentials: 'include'`. Every call with a method other than GET sends `Content-Type: application/json` and a JSON object body, `{}` if there is nothing to say. Unknown request fields are rejected with 400; unknown response fields must be ignored.

### A.1 Calls

All calls need a session except `session`, `config`, `auth/challenge` and `auth/verify`.

| Call | Success | Specific errors |
| --- | --- | --- |
| `GET /config` | 200 `Config` | |
| `GET /session` | 200 `Session` | |
| `POST /auth/challenge` `{ address }` | 200 `{ nonce, message, expiresAt }` | 400 |
| `POST /auth/verify` `{ nonce, signature }` | 200 `Session`, sets the cookie | 401 `signature_invalid`, 401 `nonce_invalid`, 503 `verification_unavailable` |
| `POST /auth/logout` `{ everywhere?: boolean }` | 200 `{ address: null }`, clears the cookie | |
| `GET /endpoints` | 200 `{ endpoints: EndpointSummary[] }` | |
| `POST /endpoints` `CreateEndpoint` | 201 `EndpointView` | 400 `confirm_all_paths`, 400 `method_unavailable`, 409 `too_many_endpoints` |
| `POST /endpoints/claim` `{ endpoint }` (id or paid URL) | 200 `EndpointView`; repeating is harmless | 403 `not_owner`, 404 `not_found`, 409 `too_many_endpoints`, 410 `deleted` |
| `GET /endpoints/:id` | 200 `EndpointView`, also when deleted | 404 `not_found` |
| `PATCH /endpoints/:id` `EditEndpoint` | 200 `EndpointView` | as create, plus 409 `conflict`, 410 `deleted`, 422 `credential_required`, 429 `too_many_price_changes` |
| `POST /endpoints/:id/pause`, `POST /endpoints/:id/resume` `{}` | 200 `EndpointView`; idempotent | 410 `deleted` |
| `DELETE /endpoints/:id` `{}` | 200 `{ deleted: true }`; idempotent | 503 `cleanup_pending` |
| `POST /endpoints/:id/test` `{}` | 200 `TestResult` | 409 `not_active` |
| `GET /endpoints/:id/issues` | 200 `Issues`, also when deleted | 404 `not_found` |
| `POST /endpoints/:id/refunds/:issueId/resolve` `{ transaction? }` | 200 `{ resolved: true }` | 404 `issue_not_found` |
| `POST /endpoints/:id/unclear/:issueId/check` `{ transaction? }` | 200 `CheckResult` | 404 `issue_not_found`, 409 `refund_list_full`, 503 `check_unavailable` |

Errors that any call can return: 400 `invalid_request`, 401 `not_signed_in`, 403 `bad_origin`, 404 `not_found`, 409 `conflict`, 413 `too_large`, 415 `unsupported_type`, 429 `rate_limited`, 500 `internal`, 503 `unavailable`.

Error body: `{ "error": string, "code": string, "field"?: string }`. `error` is a sentence that can be shown to the seller. `field` is one of `name`, `baseUrl`, `credential`, `price`, `routes`, `methods`, `endpoint`, `transaction`. A 429 has a `Retry-After` header in seconds.

### A.2 Types

```ts
type MethodId = 'usdcbase' | 'x402' | 'tempo'          // on the wire always 'x402', never 'evm'

type Config = {
  apiVersion: 1
  publicOrigin: string                                  // paid URLs are `${publicOrigin}/p/<id>`
  minPrice: string; maxPrice: string                    // decimal USD, e.g. "0.001"
  quoteSeconds: number                                  // how long a quoted price stays valid
  methods: Array<{ id: MethodId; testnet: boolean }>    // only what this server has enabled; usdcbase is always first
  templates: Array<{ id: string; baseUrl: string; routes: string[] }>   // ids: 'openai', 'github-rest'
}
type Session = { address: string; expiresAt: number } | { address: null }   // checksummed; ms

type Pricing =
  | { mode: 'all'; price: string }
  | { mode: 'routes'; routes: Array<{ path: string; price: string }> }

type CreateEndpoint = {
  name: string                                          // 1 to 60 characters
  baseUrl: string                                       // https, no query or fragment
  credential?: { headerName: string; value: string } | null
  pricing: Pricing & { confirmAllPaths?: true }         // required for mode 'all' with a key
  methods: MethodId[]                                   // must contain 'usdcbase'
}
// Omitted fields do not change. credential: omitted = keep, object = replace every stored value, null = remove all.
type EditEndpoint = { rev: number } & Partial<CreateEndpoint>

type Counts = { paid: number; failed: number; refundsOwed: number; unclear: number; listFull: boolean }
type Status = 'active' | 'paused' | 'deleted'
type EndpointSummary = {
  id: string; name: string; status: Status; paidUrl: string
  baseUrl: string | null                                // null when deleted
  counts: Counts
}
type EndpointView = LiveEndpoint | DeletedEndpoint
type LiveEndpoint = {
  id: string; name: string; status: 'active' | 'paused'; rev: number; createdAt: number   // ms
  paidUrl: string
  baseUrl: string; baseUrlHasQuery: boolean             // the query itself is never returned
  secrets: { headerNames: string[]; queryNames: string[] }   // names only, never values
  pricing: Pricing
  methods: Array<{ id: MethodId; recipient: string; enabled: boolean }>
  counts: Counts; earnings: Earnings; recentPayments: PaymentView[]   // newest 20
}
type DeletedEndpoint = {
  id: string; name: string; status: 'deleted'; rev: number; deletedAt: number; paidUrl: string
  counts: Counts; earnings: Earnings; recentPayments: PaymentView[]
}

type Money = {
  amount: string                                        // decimal, e.g. "0.01"
  symbol: string                                        // 'USDC', 'OUSD' or 'unknown token'
  network: string                                       // 'Base', 'Base Sepolia', 'Tempo', 'Tempo testnet' or 'unknown network'
  testnet: boolean | null                               // null = an old record that does not say
}
type Earnings = { since: number | null; totals: Money[] }   // delivered payments only; ms

// `at`, `validBefore` and `checkAgainAt` are ISO 8601 strings. *Url fields exist for Base and Base Sepolia only.
type PaymentView = Money & {
  at: string; method: MethodId; route: string; outcome: 'delivered' | 'refund-owed'
  payer?: string; reference?: string; referenceUrl?: string
}
type RefundView = Money & {
  id: string; at: string; route: string
  upstreamStatus: number | 'network' | 'settlement-unknown'
  method?: MethodId; payer?: string; reference?: string; referenceUrl?: string
}
type UnclearView = Money & {
  id: string; at: string; route: string; payer: string; validBefore: string
  transaction?: string; payerUrl?: string
}
type ResolvedView = Money & {
  id: string; at: string; route: string; source: 'refund' | 'unclear'
  resolution: 'refunded' | 'not_charged' | 'canceled'
  payer?: string; transaction?: string; transactionUrl?: string   // the seller's own note, not checked
}
type Issues = { refunds: RefundView[]; unclear: UnclearView[]; resolved: ResolvedView[] }   // newest 200, 200 and 50

type TestResult = { ok: boolean; status: number; url: string; offers: Array<Money & { method: MethodId }> }
type CheckResult =
  | { outcome: 'not_charged' | 'canceled' | 'used_unverified' }
  | { outcome: 'charged'; transaction: string }
  | { outcome: 'pending'; checkAgainAt: string }
```

Money values are strings; never parse them as floating point for arithmetic. Clients must tolerate unknown string values in `network`, `symbol`, `code`, `outcome` and `resolution`.

### A.3 Compatibility between the two deployments

- The two sides deploy separately, so the backend must accept the previous UI and the UI must tolerate a newer backend.
- Adding a response field, an error code or an optional request field is compatible. Deploy the backend first, because it rejects request fields it does not know.
- Removing or changing a field, or making one required, is breaking. Raise `apiVersion`, ship a UI that supports both, then remove the old behaviour.
- A UI that receives an `apiVersion` it does not know must stop and ask for a reload.
