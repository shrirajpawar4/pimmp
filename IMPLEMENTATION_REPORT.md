# Implementation report

Nothing was committed, pushed or deployed. `.env` and `wrangler.local.toml` were not read or modified.

## Commands run (gateway repo) and results

| Command | Result |
| --- | --- |
| `npm run typecheck` (baseline) | pass |
| `npm test` (baseline) | 74/74 pass |
| `npm run typecheck` (final) | pass |
| `npm test` (final) | 197/197 pass, 44 suites, 0 failures (repeated 5 times, stable) |
| `npx wrangler deploy --dry-run --outdir <tmp>` | bundles OK (about 1970 KiB, 354 KiB gzip) |
| `npm audit --omit=dev` | before: 17 (5 moderate, 10 high, 2 critical); after targeted in-range `npm update`: 4 (3 moderate, 1 high, 0 critical) |
| `npm audit fix` | ERESOLVE (viem upgrade conflicts with mppx 0.4.12 peer range); `--force` not used |
| `npm ci --dry-run` | lockfile in sync |

Landing repo: `npx tsc -b && npx vite build` (npm tools; `pnpm build` tried to run `pnpm install` and failed on the build-approval prompt, so the stray `pnpm-lock.yaml` / `pnpm-workspace.yaml` it created were removed): success. Bundle before JS 369.30 kB / 115.44 kB gzip, after 321.31 kB / 101.34 kB gzip.

## Changes by phase

### Phase A and B (gateway source)

- `packages/usdc-base/src/{shared,server,client,index}.ts`: `z.hash()` txid schema, optional `referenceStrategy`, `deriveCalldataReference`, `buildTransferData(..., reference)`, `notBefore` check via `getBlock`, strict reference verification, client appends the suffix.
- `packages/tempo-usd/src/{shared,server}.ts`: `z.hash()` txid schema, `notBefore` support, injectable client for tests.
- `src/payment.ts`: txid validation and lowercase, `issuedAt`/`notBefore`, returns normalized txid.
- `src/replay.ts`: pending/consumed/released marker state machine (`claimTxid`, `finalizeTxid`, `releaseTxid` via Lua EVAL), legacy-key `isSpent`, Redis counters, rate limiter, spent TTL default 30 days with floor.
- `src/mpp.ts`: returns `{ mppx, state }` to carry the normalized txid and challenge id.
- `src/proxy.ts`: `classifyDelivery`, upstream timeout, release/consume handling, 503 on challenge store failure, challenge rate limit, origin re-validation, header and response sanitization, log redaction, `waitUntil` support.
- `src/registry.ts`: SSRF rules, header and query validation, zod schema, limits, `RegistrationInternalError`; `incrementCallCount` removed.
- `src/index.ts`: JSON/size handling, register rate limit, status counters (`releasedCount`, `callCountPartial`), `/.well-known/payment` methods, log redaction, `waitUntil` wiring.
- `src/gateway.ts`, `src/log.ts`: URL and query redaction helpers.
- `src/payments/*`, `src/types.ts`: `notBefore`, reference mode (`USDC_BASE_REFERENCE_MODE`), new env bindings, `PIMP_DESTINATION_WALLET` optional.
- `package.json`: `@hono/node-server` to devDependencies; repository/homepage/bugs URLs fixed; description and keywords; lockfile updated by `npm update`.

### Phase C

`.github/workflows/ci.yml`: v5 actions, `permissions`, concurrency, secret preflight, substitution check, dry-run bundle step.

### Phase D (tests)

New: `test/delivery.test.ts`, `test/payment-security.test.ts`, `test/registration.test.ts`, `test/helpers/fake-redis.ts` (in-memory Upstash fake with atomic `SET NX`). Extended: `test/payment.test.ts`, `test/proxy.test.ts`, `test/gateway.test.ts`, `packages/usdc-base/test/usdc-base.test.ts`, `packages/tempo-usd/test/tempo-usd.test.ts`.

### Phase E (docs)

`README.md`, `.env.example`, `skills/pimpp/SKILL.md`, new `AUDIT.md`, `SECURITY.md`, `SEO_AUDIT.md`, this file. `docs/skill-install.md` needed no change.

### Phase F (landing repo)

`index.html`, `public/{robots.txt,sitemap.xml,llms.txt,og-image.png}`, `public/docs/*.html`, `vercel.json`, `.gitignore`, `src/App.tsx`, `src/components/landing/*.tsx` (LazyMotion `m` components), `Header.tsx`/`Footer.tsx` (internal docs link), `content.ts`.

## Deviations from the plan

- **Canonical host.** The plan assumed `www.pimpp.dev` was primary. Live checks show apex 200 and www 308 to apex, so apex `https://pimpp.dev/` was kept as canonical (see `SEO_AUDIT.md`). Docs/sitemap use apex.
- **`npm audit fix`** could not run non-force (ERESOLVE); used targeted in-range `npm update` instead. Four advisories remain (mppx major upgrade needed).
- **Landing build** used `npx tsc -b && npx vite build` because `pnpm build` triggered a failing `pnpm install`.
- **Pending marker TTL** uses the spent TTL as the plan said; a crashed invocation leaves a `pending:` marker that blocks reuse (security-safe) while the payer cannot retry once the challenge expires.
- **`createPaymentHandler`** now returns `{ mppx, state }` (plan allowed updating callers).
- **`/register` fails closed** with 503 when Redis is unavailable (as planned), so registration needs Redis in tests; existing gateway tests install the Redis fake.
- Credential schemas use `z.hash()` (mppx exposes it) rather than a custom regex.
- Rate limiter uses INCR + EXPIRE (two calls) for simplicity.
- Challenges issued before changing `USDC_BASE_REFERENCE_MODE` are rejected afterwards (strict equality of `referenceStrategy`, as specified).
- Site docs describe the new payment semantics, which are only true after the gateway is deployed.

## Remaining work

- Upgrade mppx to a version compatible with current viem to clear remaining `npm audit` items.
- Calldata-reference mode rollout (client release first, then `USDC_BASE_REFERENCE_MODE=required`).
- Bind AES-GCM AAD in a future record format; endpoint update/delete and owner authentication.
- "What is MPP" and "x402 vs MPP" content; Lighthouse measurement.
- Consider an RPC quorum for chain verification.

## Manual actions

1. Create four GitHub `production` environment secrets: `CLOUDFLARE_API_TOKEN` (permissions Workers Scripts:Edit, Workers KV Storage:Edit, Account Settings:Read), `CLOUDFLARE_ACCOUNT_ID`, `ENDPOINTS_KV_NAMESPACE_ID`, `GATEWAY_CACHE_KV_NAMESPACE_ID`. The failing run 27219940415 most likely lacked these (logs expired, not confirmable).
2. Worker runtime secrets via `wrangler secret put`: `PIMP_SECRET`, `PIMP_DATA_KEY`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`; plain vars `BASE_RPC_URL`, optional `TEMPO_RPC_URL`, `TEMPO_CHAIN_ID`.
3. Add Cloudflare WAF rate-limiting rules for `/register` and `/p/*`.
4. Deploy gateway, then landing site; submit sitemap in Search Console; update GitHub repo description, website and topics.
5. Optionally `git rm --cached tsconfig.app.tsbuildinfo` in the landing repo.

Note, 2026-12-12: tempo-usd removed (no endpoints used it). Remaining Tempo references above are historical.
