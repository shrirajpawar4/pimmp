# PIMPP security and correctness audit

Scope: gateway Worker (`/Users/shree/projects/pimmp`, branch `main` at commit `92e4eb2`) and the landing site repository. Baseline before changes: `npm run typecheck` passed, `npm test` 74/74 passed. Line numbers below refer to the audited commit (`git show 92e4eb2:<file>`).

Status legend: **fixed** (code change in the working tree, not committed or deployed), **documented** (residual risk or limitation recorded), **manual** (needs an action outside the repository).

## Architecture

### Request lifecycle

1. `GET|POST /p/:id/*` (`src/index.ts`) loads the endpoint from KV `ENDPOINTS` (`src/registry.ts#getEndpoint`) and decrypts stored upstream headers and query values with AES-GCM (`src/crypto.ts`).
2. `matchRoutePrice` selects the price (exact route path, or a flat `priceAtomic`). Unregistered routes return 404 without a challenge.
3. A payment adapter (`src/payments/{usdc-base,tempo-usd}.ts`) builds the charge request. `createPaymentHandler` (`src/mpp.ts`) builds `Mppx.create({ methods, realm, secretKey: PIMP_SECRET })`.
4. Without a credential mppx returns an HMAC-bound 402 challenge (default expiry 5 minutes). The proxy stores a `ChallengeState` in Redis `challenge:{id}` (now including `issuedAt`).
5. With a credential mppx checks the HMAC, expiry and payload schema (`node_modules/mppx/dist/server/Mppx.js`, approx. lines 200-300: the credential's challenge must equal the recomputed challenge, then expiry, then payload schema, then our `verify`). `verify` calls `validateAndConsumePayment` (`src/payment.ts`).
6. The proxy forwards upstream with a timeout and classifies the outcome (`classifyDelivery`): consume (finalize marker, count paid call, attach `Payment-Receipt`) or release (delete marker, no receipt).

### Payment lifecycle (after this change)

`validateAndConsumePayment`: validate and lowercase txid -> `isSpent` fast check (lowercase and legacy raw key) -> load challenge, `resolvePaymentVerification` (endpoint, route, method, charge details, expiry) -> adapter `verifyTransfer` over RPC with `notBefore = issuedAt - 30s` -> atomic `SET spent:{txid} pending:{challengeId} NX EX` (the replay security boundary) -> forward -> `finalizeTxid` (`consumed`) or `releaseTxid` (compare-and-delete Lua).

Base verification (`packages/usdc-base/src/server.ts#verifyTransferWithRpc`): successful receipt, confirmations, a USDC `Transfer` log to the recipient for the exact amount, block timestamp not before `notBefore`, and in strict mode a calldata suffix `keccak256(challengeId)` with `tx.to == USDC`. Tempo verification (`packages/tempo-usd/src/server.ts`): `TransferWithMemo` with memo `keccak256(challengeId)`, recipient, amount and token; also honours `notBefore`.

### Data storage

| Store | Keys | Contents |
| --- | --- | --- |
| KV `ENDPOINTS` | `{id}` | Endpoint record: origin, payment config, prices, owner, AES-GCM encrypted header and query maps, legacy `callCount` |
| KV `GATEWAY_CACHE` | `gateway:services:v1` | Cached `mpp.dev` service registry |
| Redis | `challenge:{id}` | Challenge state, TTL = challenge TTL |
| Redis | `spent:{txid}` | `pending:{challengeId}` or `consumed`, TTL >= challenge TTL + 3600 (default 30 days) |
| Redis | `calls:{id}`, `calls_released:{id}` | Paid and released delivery counters |
| Redis | `rl:{scope}:{window}` | Fixed-window rate limit counters |

### Trust boundaries

- Client <-> Worker: untrusted. Challenges are HMAC-bound (mppx) so amounts cannot be forged.
- Worker <-> upstream: provider-controlled. Responses are sanitized; requests are stripped of client credentials.
- Worker <-> RPC providers (`BASE_RPC_URL`, `TEMPO_RPC_URL`): **trusted for chain state**. A malicious or compromised provider can forge receipts.
- Worker <-> Upstash Redis: trusted; availability failures fail closed on the payment path.
- Worker <-> `mpp.dev` registry: trusted for service URLs in `/g/*`; cached in KV.

External dependencies: mppx, viem, hono, zod, @upstash/redis, nanoid, Cloudflare Workers/KV.

Other architectural facts: KV is eventually consistent (a new endpoint may 404 for up to about 60 s at other PoPs). There is no endpoint update/delete API and no owner authentication; the "owner" is the recipient address and is informational only (commit `92e4eb2`). Registration is unauthenticated by design. `/gateway/*` and `/g/*` forward all client headers (including credentials) to the registry service because the upstream performs its own MPP; this is intended.

## Findings

| ID | Sev | Title | Status |
| --- | --- | --- | --- |
| A1 | P0 | txid case replay | fixed |
| A2 | P0 | Base payment not bound to challenge | fixed (layers 1-2), layer 3 opt-in |
| A3 | P1 | Receipt and consumption on failed deliveries (GitHub issue #2) | fixed |
| A4 | P1 | Lossy KV call counter in the hot path | fixed |
| A5 | P1 | Redis failure on challenge store gives opaque 500 | fixed |
| B1 | P1 | Incomplete SSRF origin validation | fixed (DNS rebinding documented) |
| B2 | P1 | Header and response handling | fixed |
| B3 | P1 | Registration input validation | fixed |
| B4 | P1 | Secrets in logs | fixed |
| B5 | P1 | No rate limiting | fixed (WAF manual) |
| B6 | P3 | Encryption without AAD | documented |
| B7 | P3 | `/.well-known/payment` advertises one method | fixed |
| B8 | P2 | Vulnerable dependencies | partially fixed |
| C1 | P1 | Production deploy failing | fixed in workflow; secrets manual |
| C2 | P3 | `PIMP_DESTINATION_WALLET` typed as required | fixed |

### A1 (P0) txid case replay

- Where: `src/payment.ts:16,61` (`isSpent`/`claimTxid` keyed on the raw string), `src/replay.ts:26-36`.
- Evidence: RPC nodes accept mixed-case hashes, so `0xABC...` and `0xabc...` were different Redis keys for one transaction.
- Impact: the same payment could be consumed repeatedly (Base: any endpoint with the same recipient and amount; Tempo: same challenge within its TTL).
- Fix: txid validated against `/^0x[0-9a-fA-F]{64}$/` and lowercased before every use; credential payload schemas use `z.hash()`; `isSpent` also checks the legacy raw key.
- Tests: `test/payment-security.test.ts` (mixed-case replay, malformed ids, legacy marker, concurrent attempts).

### A2 (P0) Base payment not bound to the challenge

- Where: `packages/usdc-base/src/server.ts:150` (log match only on recipient and amount), `src/replay.ts:7` (24 h spent TTL).
- Evidence: any historical or third-party USDC transfer to the recipient with the exact amount verified once; after 24 h the same transaction could be replayed again.
- Fix: (1) challenge `issuedAt`; verification rejects transfers whose block timestamp is before `issuedAt - 30 s` (legacy states derive `issuedAt = expiresAt - challengeTtl`); Tempo applies the same check. (2) Spent TTL default 30 days and never below challenge TTL + 3600 s (warning logged); a transfer can only satisfy challenges issued before its block time + 30 s, so markers always outlive eligibility. (3) Opt-in `USDC_BASE_REFERENCE_MODE=required`: challenges carry `referenceStrategy: calldata-suffix-keccak256`; the client appends `keccak256(challengeId)` to `transfer` calldata; the server requires `tx.to == USDC`, exact calldata length and matching suffix.
- Residual: in `off` mode (default) a third party can still pay the exact amount to the recipient in the window between challenge issuance and the legitimate payer's credential and have it matched to the challenge (front-running window of at most the challenge TTL). Strict mode removes it. Strict mode is incompatible with smart-contract and ERC-4337 wallets.

### A3 (P1) Payment accounting semantics (GitHub issue #2)

- Where: `src/proxy.ts:63-70` (receipt attached and counter incremented for every status; a throwing `fetch` left the txid claimed and returned 500).
- Impact: payer funds lost on upstream failure with no receipt and no retry path.
- Fix: settlement is separated from delivery. Marker states `pending` -> `consumed`, or released via compare-and-delete. `classifyDelivery`: network error, timeout (`PIMP_UPSTREAM_TIMEOUT_MS`, default 30000), 5xx and 429 release (no receipt, `x-pimpp-payment-status: released`, 502 JSON for network errors); everything else consumes (receipt, paid counter). Finalize and counters run in `waitUntil` when available and never fail the response.
- Known limitation: 401/403/404 caused by provider misconfiguration are still consumed (the upstream answered). This is the provider's responsibility.

### A4 (P1) Call counting

- Where: `src/registry.ts:110-116` (KV read-modify-write on the hot path).
- Impact: lost updates under concurrency; KV allows about one write per second per key, so a throttled `put` could turn a delivered paid call into a 500.
- Fix: Redis `INCR calls:{id}` (and `calls_released:{id}`); status endpoint returns `callCount = legacy KV value + Redis count`, plus `releasedCount`, or `callCountPartial: true` if Redis cannot be read.

### A5 (P1) Redis failure handling

- Where: `src/proxy.ts:41`. `storeChallenge` failure surfaced as a generic 500.
- Fix: 503 `{error: 'payment service temporarily unavailable'}` with `retry-after: 5`; the verification path fails closed (mppx turns throws into 402) and never reaches the upstream.

### B1 (P1) SSRF and origin validation

- Where: `src/registry.ts:25-29,258-267`.
- Evidence: only localhost, two metadata hosts and a few IPv4 ranges were blocked.
- Fix: also blocks 0/8, 100.64/10, 192.0.0/24, 198.18/15, 224/4 and above, all IPv6 literals (incl. IPv4-mapped and NAT64), `*.localhost`, `*.local`, `*.internal`, `*.home.arpa`, single-label hosts, credentials in the URL, wildcard-DNS hosts (`nip.io`, `sslip.io`, `localtest.me`, `lvh.me`) and origins equal to the register request host, `pimpp.dev` or `www.pimpp.dev`. WHATWG URL normalizes decimal, octal and hex IPv4 forms before checking. Stored origins are re-validated at proxy time (502 `origin not allowed`).
- Residual (documented): DNS rebinding. Workers cannot pre-resolve hostnames, so a public hostname resolving to a private address cannot be fully prevented; the suffix blocklist is a partial mitigation. Workers `fetch` cannot reach third-party RFC1918 networks, which limits practical impact. Non-default ports remain allowed.

### B2 (P1) Header handling

- Where: `src/proxy.ts:110-128`.
- Fix: upstream requests drop `authorization`, `proxy-authorization`, `host`, `cookie`, hop-by-hop headers and anything named in `connection`, all `cf-*`, client `x-forwarded-*`, `x-real-ip`, `forwarded`, `true-client-ip`; then `x-forwarded-host/proto/for` are set; provider headers win. Responses drop `set-cookie` and hop-by-hop headers and gain `x-content-type-options: nosniff` and `content-security-policy: sandbox` (all endpoints share the gateway origin, so upstream HTML/JS must not run with its privileges and cookies must not cross tenants). Registration validates header names (token charset), values (no CR/LF/NUL, at most 8 KiB), forbids hop-by-hop, `host`, `content-length`, at most 20 headers; query entries at most 20, at most 2 KiB each.

### B3 (P1) Registration input validation

- Where: `src/index.ts:51` (malformed JSON threw outside `try` -> 500).
- Fix: body size limit 64 KiB (413), JSON parse inside `try` (400 `invalid JSON body`), zod schema (types, at most 100 routes, route path at most 512 chars), unexpected errors return a generic `registration failed` with a server log.

### B4 (P1) Log hygiene

- Where: `src/proxy.ts:55,67`, `src/gateway.ts:126,147,150,156`.
- Evidence: logs contained the decrypted upstream URL including `api_key=` style secrets and client query strings.
- Fix: logs contain `host/path` only and `query=[redacted]`.

### B5 (P1) Rate limiting

- Fix: fixed-window Redis limiter by `cf-connecting-ip`: `/register` 10 per minute (fails closed with 503), unpaid challenge issuance 120 per minute per IP per endpoint (fails open), configurable via `PIMP_REGISTER_RATE_LIMIT_PER_MIN` and `PIMP_CHALLENGE_RATE_LIMIT_PER_MIN`; 429 with `retry-after`.
- Manual: add Cloudflare WAF rate limiting rules as the primary control (the Redis limiter costs a Redis round trip per request and is a backstop).

### B6 (P3) Encryption without AAD (documented)

AES-GCM ciphertexts carry no associated data, so someone with KV write access could swap ciphertexts between records. The format was not changed; a future version should bind endpoint id and field name as AAD.

### B7 (P3) `/.well-known/payment`

Now returns `methods: [usdc-base (chain 8453, USDC), tempo-usd (if TEMPO_RPC_URL)]` and keeps the legacy top-level `intent`, `method`, `network`, `token`.

### B8 (P2) Dependencies

`npm audit --omit=dev`: 17 vulnerabilities (5 moderate, 10 high, 2 critical) before. `npm audit fix` fails with ERESOLVE (a viem upgrade conflicts with the installed mppx 0.4.12 peer range) and `--force` was not used. Targeted in-range updates (`npm update hono zod nanoid ws qs cross-spawn proxy-addr body-parser express-rate-limit fast-uri ip-address js-yaml @modelcontextprotocol/sdk @toon-format/toon @hono/node-server`) reduced it to 4 (3 moderate, 1 high, 0 critical); typecheck and tests still pass. Remaining: `ws` high (via viem 2.47.6), viem, mppx and `@hono/node-server` (fix requires the mppx 0.22 major upgrade). `@hono/node-server` moved to devDependencies (only `scripts/demo-upstream.ts` uses it directly). Remaining work: plan the mppx major upgrade.

### C1 (P1) Production deploy failing

- Evidence: run 27219940415 (commit `92e4eb2`) failed at "Write production Wrangler config" while the test job passed. `gh secret list` for the repository and the `production` environment returned nothing, so the step most likely threw `Missing required secret: ENDPOINTS_KV_NAMESPACE_ID`. The run logs had expired (HTTP 410), so the exact message could not be confirmed.
- Fix: workflow bumped to `actions/checkout@v5`/`setup-node@v5`, `permissions: contents: read`, deploy `concurrency`, a preflight step that names missing secrets as `::error::` annotations, a check that the `replace-me` substitution happened, and `wrangler deploy --dry-run` in the test job.
- Manual: create the four secrets (see `IMPLEMENTATION_REPORT.md`).

### C2 (P3)

`PIMP_DESTINATION_WALLET` is only used for legacy records; made optional in `Bindings`.

## Verified safe

- mppx HMAC binding prevents altering the amount, recipient or expiry of a challenge.
- Verification throws fail closed (mppx re-issues 402); the txid claim is a single atomic `SET NX`.
- Tempo payments are bound to the challenge via the memo.

## Known limitations and residual risks

- RPC provider trust (forged receipts if compromised): use a reputable provider or a quorum.
- Unreferenced Base payments in `off` mode (front-running window <= challenge TTL).
- DNS rebinding on registered origins.
- Unauthenticated registration; no update/delete; owner is informational.
- KV eventual consistency for new endpoints.
- 401/403/404 caused by provider misconfiguration consume the payment.
- Switching `USDC_BASE_REFERENCE_MODE` invalidates in-flight challenges (up to one challenge TTL).
- The pending marker of a crashed Worker invocation blocks retries until the challenge expires; the payer cannot retry afterwards.
