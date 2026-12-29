# Console accounts: Google and GitHub sign-in, separate payout address (backend)

Superseded for sign-in by [console-privy.md](console-privy.md): the Google and GitHub OAuth code was removed.

Status: ready to implement. Branch `feat/x402-evm`. Planned 2026-12-29. The UI half is `docs/plans/console-accounts-ui.md` in the landing repo; the two share only Appendix A.

## 0. Rules for the implementer

- No deploy, commit, push, real payment, or write to live Cloudflare, Google, GitHub or Vercel resources (`wrangler secret`, `--remote` included). Leave changes uncommitted on `feat/x402-evm`.
- Never print or read secret values, including `.env` and `wrangler.local.toml`. Pass `--env-file` with an empty or dummy file to every `wrangler` command.
- No personal data about the owner in the repo.
- Never weaken, skip or delete an existing assertion. **No existing assertion needs to change.** If one fails, the code is wrong: stop and report.
- No new dependencies.

Baseline: `npm test` 551 pass in about 10 s; typecheck clean.

## 1. What changes

| Today | After |
| --- | --- |
| Sign in with a wallet only | Google and GitHub too, each only when configured |
| Wallet = account = payout address | An endpoint has an **owner** (who manages it) and a **payout address** (who is paid), stored separately |
| The payout address cannot change | It can, with a sign-in less than 10 minutes old |

### Decisions

1. **One sign-in, one account.** A Google account, a GitHub account and a wallet are three separate pimpp accounts. Nothing is merged or linked, and email is neither requested nor compared. Signing in "the wrong way" shows a different, usually empty, account; signing out and using the original method fixes it. Linking can be added later because identities already map to random account ids.
2. **CLI endpoints are moved, not linked.** A Google or GitHub account takes over one endpoint at a time by signing a message with the wallet that manages it. The message names that endpoint. This also lets a wallet seller switch to Google. There is no standing wallet link and no move out of a Google or GitHub account.
3. **Being paid does not give control.** For endpoints that exist only in KV (CLI, `/register`), the wallet still claims as today. Once an endpoint has a stored document, only its owner manages it. Otherwise anyone whose address was pasted as payout would control someone else's endpoint and its stored API key.
4. **Fresh sign-in is only for payout changes.** Requiring it elsewhere would break the live UI's wallet sessions. See residual risks in section 8.

## 2. Settings

| Name | Notes |
| --- | --- |
| `PIMP_GOOGLE_CLIENT_ID`, `PIMP_GOOGLE_CLIENT_SECRET` | Google is offered only when both are non-empty |
| `PIMP_GITHUB_CLIENT_ID`, `PIMP_GITHUB_CLIENT_SECRET` | GitHub is offered only when both are non-empty |

One without the other: that provider stays off and `CONFIG` logs the **name** of the missing setting, never a value. Nothing throws. The console itself must also be on. With none set, `/config`, `/session` when signed out, and the callback paths (403 `bad_origin`) answer exactly as today. Payout addresses work regardless.

Add to `Bindings` in `src/types.ts`, `.env.example` and the README. There is **no** setting to override provider URLs: it would be a sign-in bypass. Tests intercept `fetch` instead.

## 3. OAuth flow

New file `src/console/oauth.ts` (routes, state cookie, orchestration) and `src/console/providers.ts` (the two providers).

### 3.1 Why the cookies work

Verified in Chromium with an API and UI on one site and a provider on another:

| Step | Request | Cookies sent |
| --- | --- | --- |
| `POST /auth/oauth/start` | `fetch` from `pimpp.dev` to `api.pimpp.dev`: cross-origin, **same-site** | session (Strict); the response can set the state cookie |
| Provider redirects to the callback | cross-site, top-level GET | **Lax state cookie only**. The Strict session cookie is absent, so the callback can never read the current session |
| Callback response | sets the new Strict session cookie, 303 to the UI | |
| UI calls `/session` | same-site `fetch` | the new session cookie |

So the session cookie stays Strict and unchanged. Anything the callback needs from the old session must travel in the signed state cookie. Do not use `response_mode=form_post`: a cross-site POST would not carry a Lax cookie.

### 3.2 State cookie

`__Host-pimpp_oauth`: HttpOnly, Secure, Path=/, SameSite=Lax, Max-Age 600. Value: `base64url(JSON payload) + '.' + base64url(HMAC-SHA-256)`.

```ts
type OAuthState = {
  provider: ProviderId; state: string; verifier: string; nonce: string   // each 32 random bytes, base64url
  expiresAt: number                                                       // now + 10 min; checked by us, not only by Max-Age
  window: boolean
  expect?: string      // reauth: the owner id the sign-in must end in
  previous?: string    // sha256 hex of the session cookie value, deleted on success
}
```

HMAC key: HKDF-SHA-256 from `PIMP_SECRET`, empty salt, info `pimpp console oauth state v1`, so it can never collide with mppx's use of that secret. Verify with `crypto.subtle.verify`. Parse only after the signature is valid.

The cookie holds the state so that starting a sign-in costs **no store call**. Single use is enforced in the store at the callback.

### 3.3 `POST /auth/oauth/start`

Goes through the existing middleware (exact `Origin`, JSON), so no other site can start a flow. Strict body schema as in `OAuthStart`.

1. Provider not configured: 400 `provider_unavailable`.
2. `purpose: 'reauth'`: `requireSession`, set `expect` to its owner id. A wallet session gets 400 `invalid_request`.
3. If a well-formed session cookie is present, set `previous` to its hash (no lookup).
4. Set the cookie, return `{ url }`.

| | Google | GitHub |
| --- | --- | --- |
| Authorize | `https://accounts.google.com/o/oauth2/v2/auth` | `https://github.com/login/oauth/authorize` |
| Parameters | `client_id`, `redirect_uri`, `response_type=code`, `scope=openid`, `state`, `nonce`, `code_challenge`, `code_challenge_method=S256`, `prompt=select_account` | `client_id`, `redirect_uri`, `state`, `code_challenge`, `code_challenge_method=S256`, `prompt=select_account`; **no `scope`** |

`redirect_uri` is `${config.publicOrigin}/console/api/auth/callback/<provider>`, from configuration, never from the request, and byte-identical in the token call. One path per provider prevents mix-up between them.

Scope: Google's reference says `openid` should be followed by `profile` or `email`, while its OpenID configuration and consent rules treat `openid` alone as valid. Use `openid`, in one constant. If the owner's first live sign-in returns `invalid_scope`, change it to `openid email`; the code must ignore every claim except those in 3.5 either way.

### 3.4 Callback

`GET /auth/callback/:provider`. In `src/console/index.ts`, before the `Origin` check, let through only: method exactly `GET` (not `HEAD`), path exactly a callback path, provider configured. Everything else keeps the current check. This response gets the security headers and HSTS but **no CORS headers**.

Every outcome is 303 to `${config.consoleOrigin}/console#/auth[-window]/<result>` with `result` from the fixed list in A.3, and always clears the state cookie. Nothing from the request may reach `Location`. If the state cookie is not valid, use the non-window form.

1. Read and verify the cookie: signature, `expiresAt`, provider equals the path, `state` query parameter equal (constant time; compare SHA-256 digests). Any failure: `expired`, with **no store call and no outbound request**. This covers login CSRF and state from another browser. Repeated query parameters are a failure.
2. Google only: if `iss` is present it must be `https://accounts.google.com`, else `failed`.
3. `error=access_denied`: `cancelled`. Any other `error`, or `code` missing or longer than 2048: `failed`.
4. One `unpaid` batch: `['limit', <window key for console-oauth:<ip>>, 10, …]`, then `['set', 'pimpp:console:oauth-used:<sha256(state)>', '1', { nx: true, ex: 600 }]`. Refused limit or store failure: `unavailable`. `set` false: `expired`. Export a small helper from `src/replay.ts` for the limit command (as `issueChallenges` does).
5. Exchange the code and identify the person (3.5): `failed` or `unavailable`.
6. Find the account (3.6). With `expect`: a different or unknown account is `mismatch`; do not create an account and do not touch any session.
7. Create the session (3.7), `ok`.

Log one line per failure with provider and a fixed reason word. **Never log** the URL, query, code, state, tokens, provider ids, account ids or a caught error's message: Hono's JWT errors quote the whole token.

### 3.5 Providers

```ts
export type Identity = { provider: ProviderId; subject: string }
export class ProviderError extends Error { constructor(readonly kind: 'failed' | 'unavailable', readonly reason: string) }
export async function identify(provider: ProviderId, env: Bindings, p: { code: string; verifier: string; nonce: string; redirectUri: string }): Promise<Identity>
```

All calls: `redirect: 'manual'`, `AbortSignal.timeout(10_000)`, status must be 200, body at most 64 KiB, parsed defensively. Network error, timeout, 429 or 5xx: `unavailable`. Anything else unexpected: `failed`. Never retry a code. Tokens stay in local variables.

**Google.** POST form to `https://oauth2.googleapis.com/token` with `client_id`, `client_secret`, `code`, `code_verifier`, `redirect_uri`, `grant_type=authorization_code`. Use only `id_token`; no userinfo call. Check the signature with `verifyWithJwks` from `hono/jwt`, `allowedAlgorithms: ['RS256']`, keys from `https://www.googleapis.com/oauth2/v3/certs` (fetch them yourself and pass `keys`, so the rules above apply), `verification: { iat: false }` (its strict check fails on one second of clock difference). Then check yourself:

- `iss` is `https://accounts.google.com` or `accounts.google.com`
- `aud` is a string equal to our client id (an array is refused); `azp`, if present, equals it too
- `exp` is a number in the future; `iat` is a number, at most 60 s in the future and 10 min old
- `nonce` equals ours
- `sub` is 1 to 255 printable ASCII characters without spaces

**GitHub.** POST form with `Accept: application/json` to `https://github.com/login/oauth/access_token` (`client_id`, `client_secret`, `code`, `code_verifier`, `redirect_uri`). GitHub answers 200 with an `error` field for a bad code: `failed`. Then GET `https://api.github.com/user` with `Authorization: Bearer`, `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2026-03-10`, `User-Agent: pimpp` (required). `id` must be a positive safe integer; subject is its decimal string. Ignore `login`, name and email: a login can be renamed and reused.

### 3.6 Accounts

- Owner id: `acct_` + 32 lower-case hex (16 random bytes). Wallet owner ids stay addresses.
- `pimpp:identity:<provider>:<subject>` holds the owner id, no expiry. Find or create in one batch: `[['set', key, newId, { nx: true }], ['get', key]]`; use the `get` result. For `reauth` only `get`.
- This row is the only personal data stored: a provider name and its numeric user id. No email, name, avatar, login, IP history or token.

### 3.7 Sessions (`src/console/auth.ts`)

Cookie name and attributes unchanged. Value is `<40 hex>.<43 chars>` for a wallet (as today) or `u<32 hex>.<43 chars>` for an account; extend `COOKIE_PATTERN` with that alternative and derive the owner id from the prefix. An older Worker's pattern rejects the new form, so after a rollback those people are signed out rather than misread.

Records: wallet unchanged (`{ address, createdAt, expiresAt, epoch }`), so live sessions survive in both directions. Account: `{ account: 'acct_…', method, createdAt, expiresAt, epoch }`. Keep every existing check (prefix match, expiry, epoch). A sign-in always creates a new token and never adopts an existing one, so `createdAt` is the sign-in time.

```ts
export type SessionInfo = {
  owner: string                       // checksummed address or acct_…; used for ownership, index and rate-limit keys
  address: string | null; method: 'wallet' | ProviderId
  expiresAt: number; freshUntil: number   // createdAt + FRESH_MS
}
export const FRESH_MS = 10 * 60 * 1000
export function requireFresh(session: SessionInfo): void   // 403 reauth_required, field 'payout'
export async function createSession(c, owner: string, method, previousHash?: string): Promise<SessionInfo>
```

`createSession` does what `/auth/verify` does now (read epoch, then store and delete the previous in one batch); both callers use it. `/session` and `/auth/verify` return `Session` from A.2 (wallet `account.id` is the lower-case address). Signed out stays exactly `{ address: null }`. The epoch key and "sign out everywhere" work on owner ids. Change the 401 text to `Sign in first.`

**What "fresh" proves.** Wallet: a new signature. Google and GitHub: the provider just confirmed the same account in this browser; neither will reliably ask for a password again (GitHub has no such option; Google's `auth_time` needs app settings and only reports). It stops someone holding only a stolen pimpp cookie. It does not stop someone at the unlocked computer.

Cost of one Google or GitHub sign-in: start 0 calls (reauth 1), callback 4 calls and 3 to 5 rows, later 2 to 3 cleanup deletes. A wallet sign-in is unchanged at 6 calls and 5 rows.

## 4. Owner and payout

### 4.1 Types (`src/types.ts`)

```ts
export type EndpointOwner = { type: 'wallet' | 'account'; chainId: number; address: string }   // address = owner id
export type PreviousPricing = Pricing & { until: number; payTo?: string }   // usdcbase recipient quoted then; absent = the current one
// ManagedRecord gains: payoutChangedAt?: number
```

Account owners are stored as `{ type: 'account', chainId: 8453, address: 'acct_…' }`. Keeping the shape means every existing ownership comparison and `ownerIndexKey` work unchanged, and an older Worker treats such an endpoint as somebody else's instead of giving it to the payout wallet.

`buildRecord` sets `owner` from the session, **not** from the `usdcbase` entry. Existing records need no migration.

### 4.2 Public output and KV

- `GET /p/:id/status`: `owner` becomes the payout wallet, `createWalletOwner(usdcbase entry)`; without such an entry keep the stored owner if its type is `wallet`, else omit it. Unchanged bytes for every existing endpoint. Never return an account id, or a wallet owner that differs from the payout.
- KV copy: write it through one helper `kvCopy(record)` in `src/managed.ts`, used by create, save, claim and move. It drops `payoutChangedAt` and, for account owners, replaces `owner.address` with the constant `account`. In `claimManaged`, a KV record whose owner type is `account` is `not_found`: it must never fall back to the payout wallet.
- Error texts: `not_owner` may name a wallet only when it equals the endpoint's `usdcbase` recipient (public anyway), as today. Otherwise: `That endpoint is managed by another account.`
- Never log owner ids.

### 4.3 Payout validation, new `src/console/payout.ts`

`parsePayout(value)` (pure) then `checkPayout(env, address)`.

- Trim; must match `^0x[0-9a-fA-F]{40}$`; `isAddress` strict (mixed case needs a valid checksum; all lower case passes); return `getAddress`. ENS names get their own message: `Paste the 0x address, not a name.`
- Always refused, 400 with field `payout`: anything up to `0xffff` (zero and precompiles), `0x…dEaD`, `0x4200…0000` to `0x4200…ffff` (Base system contracts), USDC on Base, USDC on Base Sepolia, OUSD on Tempo (import the existing constants).
- `getCode` on Base through `BASE_RPC_URL`, 10 s timeout. No code, or an EIP-7702 delegation (`0xef0100` + 20 bytes): accepted. Other code: 422 `confirm_payout`, `That address is a contract on Base. Continue only if it is a smart wallet you control, such as a Safe. Token and exchange contracts lose the money.` RPC missing or failing: 422 `confirm_payout`, `We could not check that address right now. Check every character before you continue.` `confirmPayout: true` passes both, never the refusals.
- Skip the check when the address is the session's own wallet or equals the current payout. Without `payout` in a wallet session, behave exactly as today: no RPC call.
- Run it after all other validation of the request. Log RPC failures with `safeDetail` only.

Schemas: add optional `payout: z.string().max(256)` and `confirmPayout: z.literal(true)` to create and edit; add `payout` to `ERROR_FIELDS`. An account session creating without `payout`: 400, field `payout`, `Enter the address that should be paid.`

### 4.4 Editing

`buildPayments` takes the payout address instead of the owner: a **newly added** method uses the endpoint's current `usdcbase` recipient. Existing entries keep theirs.

When `payout` is given and differs from the recipient of any known entry: `requireFresh` first (before any RPC call), then validation, then set it on **every known entry**, including ones disabled on this server; leave unknown methods alone; update the legacy `payment` mirror; set `payoutChangedAt = now`. The response lists all recipients. Compare-and-swap on `rev` as today.

### 4.5 Quotes already issued

A `usdcbase` buyer pays on chain before retrying, so a quote must stay valid at the recipient it named.

- Replace the body of `withPricing` with `withTerms(record, { pricing?, payments? }, now, drainSeconds)`; keep `withPricing` as a wrapper with identical results (existing tests). If the price or the `usdcbase` recipient changes, push **one** entry holding the old price, plus `payTo` when the recipient changes. In that case also fill `payTo` with the old recipient on every unexpired entry that lacks it: until now "absent" meant that recipient. Same limit of 5 and the same 429.
- `src/lifecycle.ts`: read `{ amount, recipient }` from the credential. A view matches when price and recipient (case-insensitive) both match; the current view uses the current recipient, a previous one `payTo ?? current`. A credential without a string recipient matches on amount, as today. `restrict` puts the matched recipient into the `usdcbase` entry. Challenge HMAC, stored-challenge comparison and the legacy `usdc-base` path then check against the right recipient without changes.
- An old quote must never produce a new quote at the old recipient (same `onChallenge` route as for prices).
- Tempo and x402 credentials that have not settled are refused without moving money and get a new quote at the new address, exactly as after a price change. This is deliberate: money must not go to an address the seller has just replaced.
- Refund and unclear records already store their own `recipient`, and `settlement-check.ts` uses it. Do not change either; add tests.

### 4.6 Moving an endpoint

- `POST /endpoints/claim` in an account session, when the endpoint is managed by a wallet: 403 `wallet_proof_required`, field `endpoint`. Text: `That endpoint pays <address>. Sign with that wallet to move it here.` if owner and recipient are equal, else `Sign with the wallet that manages that endpoint to move it here.` Already ours: 200. Owned by another account: `not_owner`. Wallet sessions behave as today.
- `POST /endpoints/move/challenge`: account sessions only (`console-create` limit). Validates endpoint (`parseClaimTarget`) and address; does **not** reveal whether they belong together. Builds an EIP-4361 message like sign-in, with statement `Move pimpp endpoint <id> to the pimpp account signed in here. That account will control it. This costs nothing and moves no money.` Stores `{ address, message, endpoint, owner }` under `pimpp:console:move:<nonce>` for 5 min. The separate prefix means a sign-in signature can never move an endpoint and a move signature can never sign in.
- `POST /endpoints/move`: `getdel` the nonce before anything else; stored `owner` must be the session's, else `nonce_invalid`; `verifySignature` (export it); then `moveManaged(env, id, wallet, target)` in `src/managed.ts`:
  - document exists: owner must be that wallet (else `not_owner`; tombstone 410); write `{ ...record, owner: target, rev + 1 }`. Name, prices, keys, payout and history stay.
  - only in KV: same rules as `claimManaged`, with `owner: target`.
  - up to 3 attempts on a lost race, then `conflict`.
- `src/store.ts`: `save` gets an optional last element `fromIndex?: string`. On success only, `DELETE FROM members WHERE list = fromIndex AND id = ?` in the same transaction. The limit of 100 applies to the target.

## 5. Files

| File | Change |
| --- | --- |
| `src/console/oauth.ts`, `providers.ts`, `payout.ts` | new |
| `src/console/auth.ts`, `index.ts`, `http.ts`, `config.ts`, `endpoints.ts`, `issues.ts`, `views.ts` | sessions by owner id; callback exemption; `payout` field; `getProviders(env)` and `providers`; edit, claim, move; `payoutChangedAt` in the view |
| `src/managed.ts`, `lifecycle.ts`, `store.ts`, `replay.ts`, `types.ts`, `index.ts` | as in section 4 |
| `README.md` | Console API: methods, settings, owner and payout, stored keys, usage table, section 9, release and rollback notes. `Who can manage an endpoint` must be rewritten |
| `SECURITY.md` | new threats and controls; correct `payouts cannot be changed` (twice); section 8 |
| `.env.example` | the four names, empty |

`/register`, `/p/*` for buyers, `/.well-known/payment`, the CLI and the skill do not change. No `wrangler.toml` change and no migration.

## 6. Tests

Add `test/console-oauth.test.ts`, `test/console-payout.test.ts` and a helper `test/helpers/fake-oauth.ts`. New files go directly in `test/`. Extend `lifecycle`, `managed`, `store`, `console-endpoints`, `console-issues` and `worker` tests.

The helper is an `upstream` for `installFetch` with a generated RSA key: token, JWKS, GitHub token and user endpoints, with the PKCE verifier really checked against the challenge, single-use codes, and switches to break each part. Add `t.signInWith(provider, subject)` beside `t.signIn`.

**Attacks, each must create no session and, where stated, make no store call or outbound request**

- State: replayed after success; two concurrent callbacks with the same state (one wins); no cookie; cookie from another browser; changed payload or signature; expired by time; Google state on the GitHub path; duplicated `state` or `code`.
- ID token: wrong `aud`, array `aud`, wrong `azp`, wrong `iss`, wrong or missing `nonce`, expired, issued in the future, bad signature, unknown `kid`, `alg: none`, HS256 signed with the client secret, missing `sub`.
- Wrong PKCE verifier; `iss` query parameter of another issuer; GitHub `error` in a 200 answer; `id` as string, zero or negative; provider redirect, 500, timeout, oversize body.
- Forged return: extra query parameters (`redirect`, `return_to`, `next`, a hostile `Host` header) never change `Location`; `redirect_uri` always comes from settings.
- `start` with a foreign, `null` or missing `Origin`, or a non-JSON type: 403 or 415. `HEAD` and `POST` on the callback are refused. Callback responses have no CORS header.
- Session fixation: a planted session cookie value is never adopted; the new token differs and the previous session is dead.
- Cross-account: Google A, Google B, a GitHub account with the same number as a Google `sub`, and a wallet: each gets 404 on every endpoint and issue route of the others and sees none in its list. A payout wallet signing in cannot see, claim or edit an account's endpoint, also when the document is missing and only the KV copy is left.
- Payout change with a session of 10 min + 1 ms: 403 `reauth_required`, for wallet, Google and GitHub, with no RPC call and nothing written; after re-authentication it works. `reauth` ending in another account: `mismatch`, old session intact, no account created.
- Move: replayed nonce; another account's nonce; a sign-in signature used to move and the reverse; wrong wallet; two accounts racing (one wins); tombstone; target at 100 endpoints; index rows correct afterwards.
- No secret, code, token, subject or account id in logs, `/p/:id/status`, KV or any error text, on success and on every failure above.

**Behaviour**

- Configuration matrix: none, one, both, half-set (logged by name). With none, `/config` equals today's object.
- Existing wallet session records and endpoint documents, written literally as they are now, still work.
- Payout validation table: each refusal, checksum, lower case, contract, 7702, RPC down, `confirmPayout`, unchanged address needs no freshness.
- Quotes: paid quote at the old recipient delivered once after a payout change, after payout and price changed together, after price then payout then price, while paused, while draining after delete, and through legacy `usdc-base`; refused after the window; a failed old credential is re-quoted at the **new** recipient; x402 and Tempo at the old recipient never settle; the sixth change gives 429.
- An unclear payment recorded before a payout change is still checked against its recorded recipient.
- A newly added method uses the current payout. Rollback shape: `resolveStoredOwner` and `hydrateEndpoint` accept an account document.
- Row and call budget of a sign-in asserted against 3.7; rejected callbacks and `start` use 0 calls.
- `worker.test.ts`: one full Google sign-in and create in real workerd (`outboundService` plays Google), then 402 at the pasted payout.

## 7. Verification

Run 1 in parallel, then the rest. Report results.

1. `npm run typecheck & npm test & wait` (check both exit codes), and the dry-run bundle: `T=$(mktemp -d); : > $T/empty.env; npx wrangler deploy --dry-run --outdir $T/out --env-file $T/empty.env`.
2. `git diff --stat -- test` and a scan of the diff: no existing assertion removed or changed.
3. Browser end to end, everything in a temp folder outside the repo (`npm i playwright-core@1.66.1` there; a matching Chromium is in the Playwright cache, or use `channel: 'chrome'`):
   - Run the bundle from step 1 in Miniflare as `test/worker.test.ts` does, plus `port: 8787`, `host: 'localhost'`, dummy settings for both providers, console origin `http://localhost:5173`, public origin `http://localhost:8787`, and the fake providers as `outboundService`.
   - Serve a one-line page at `http://localhost:5173/console`. Intercept `accounts.google.com` and `github.com` in the browser with `page.route` and answer with a page whose link goes to the callback. Always use `localhost`, never `127.0.0.1`.
   - Check: sign-in with each provider and the cookies of 3.1; replaying the callback URL gives `expired`; opening it in a second browser context gives `expired`; cancel; reauth; create; 402 at the payout. No request may reach the real providers.
4. `git status --short`: only intended files. Stop only processes you started; delete temp folders.

**Joint check after both repos are done** (coordinator): same Miniflare setup with the real UI (`npm run dev -- --strictPort` in the landing repo) instead of the one-line page; desktop and 320px screenshots outside the repos. Also run the **unchanged live UI** (landing repo at its last commit, in a temporary worktree) against this backend: wallet sign-in, create, edit, pause, delete.

## 8. Limits, risks and rollback

**Daily limits.** Free plan: 100,000 object calls and 100,000 rows written a day. Anonymous requests to `/auth/oauth/start`, and callbacks without a valid state cookie, use none. A callback with a valid state and an invented code uses 1 call and up to 2 rows (plus cleanup), at most 10 a minute per IP. `/auth/challenge` still uses 2 calls and 2 rows as today, at 20 a minute per IP. All stop at the 70,000-row reserve, which also stops **new sales** until 00:00 UTC, so one determined address can still cause that within a day; many can faster. Recommend a Cloudflare WAF rate rule covering `/console/api/auth/*` as well as `/p/*`. Worker requests (100,000 a day) are a separate limit that any URL can use up.

**Residual risks for SECURITY.md**

- A script running on `https://pimpp.dev` can now change a payout during the 10 minutes after a sign-in. Before, it could not change payouts at all. The site publishes external articles; its CSP and sanitizer are the defence.
- A stolen session can still, without a fresh sign-in, pause, delete, lower prices or open more paths of an endpoint with a stored key, and point the base URL elsewhere if the key is removed or replaced. Same as today.
- Whoever controls the Google or GitHub account controls the endpoints. Losing it means losing the console, not the money: payouts keep going to the address. There is no recovery in v1; make a new endpoint.
- A wrong payout address that passes the checks cannot be detected or undone.
- A malicious RPC could hide that an address is a contract.

**Release order**

1. This backend, with none of the four settings. The live UI keeps working. Check `/p`, `/register`, `/console/api/config` and a wallet sign-in.
2. The new UI (wallet only so far, with payout addresses).
3. The `/privacy` page is live (UI repo). Create the two apps, then set the secrets. The buttons appear on the next page load. Sign in with each and change a payout.

**Rollback**

- UI only: Google and GitHub sellers see the old wallet page and cannot manage endpoints until it is fixed. Payments continue.
- Turn one provider off: delete its client id secret. Its open sessions last up to 12 hours; its endpoints keep selling.
- Backend to the previous version: account sessions are ignored; account endpoints keep selling at their current payout, cannot be managed or claimed, and `/status` shows their opaque `acct_…` id. A buyer who paid an old recipient within the last 6 minutes is not served.
- `wrangler rollback` cannot go past the version that created the Durable Object class, and the class, binding and migration must stay. Losing the object would now also lose the identity rows, and with them access to account endpoints.

Record in the README how to erase a person: delete the row `pimpp:identity:<provider>:<id>` in Data Studio, after their endpoints are deleted.

## 9. Owner steps

Do this after release step 2. No secret goes into the repo, chat or shell history.

**Google** (console.cloud.google.com, Google Auth Platform)

1. Create a project. *Get started*: app name `PIMPP`, support email, audience **External**, contact email. The support email is shown to everyone who signs in; use a shared address or Google Group if you do not want yours shown.
2. *Branding*: home page `https://pimpp.dev`, privacy policy `https://pimpp.dev/privacy`, authorized domain `pimpp.dev`.
3. *Clients*, *Create client*, **Web application**. Authorized redirect URI, exactly: `https://api.pimpp.dev/console/api/auth/callback/google`. No JavaScript origins. Copy the id and secret.
4. *Data access*: add no scopes beyond `openid`.
5. *Audience*: press **Publish app** so the status is **In production**.

Verification: not required, because only a basic sign-in scope is used. Without it the Google screen shows the domain instead of the name and logo. To show them, use *Verify branding* (needs `pimpp.dev` verified in Search Console and the privacy page linked from the home page; usually minutes), then *Publish branding*.

**GitHub** (Settings, Developer settings, **OAuth apps**, New OAuth app; not a GitHub App)

1. Name `PIMPP`, homepage `https://pimpp.dev`.
2. Authorization callback URL, exactly: `https://api.pimpp.dev/console/api/auth/callback/github`.
3. Leave device flow off and *Expire user access tokens* on. Register, then *Generate a new client secret*.

The GitHub screen names the app's owner. Create it under an organization if that should not be a personal account. There is no review.

**Secrets.** Each command asks for the value; paste it at the prompt, never on the command line. Each takes effect at once, and a provider appears only when both of its values exist.

```bash
npx wrangler secret put PIMP_GOOGLE_CLIENT_ID --name pimpp
npx wrangler secret put PIMP_GOOGLE_CLIENT_SECRET --name pimpp
npx wrangler secret put PIMP_GITHUB_CLIENT_ID --name pimpp
npx wrangler secret put PIMP_GITHUB_CLIENT_SECRET --name pimpp
```

## Appendix A. API contract, additions to version 1

Identical in both repos. It extends the "Appendix A. API contract, version 1" of the repo's earlier seller-console plan; everything not listed here is unchanged. `apiVersion` stays 1. Paths are below `/console/api`.

### A.1 Calls

| Call | Success | Own errors |
| --- | --- | --- |
| `GET /config` | 200 `Config`. `providers` is present only when at least one is configured | |
| `GET /session` | 200 `Session` | |
| `POST /auth/oauth/start` `OAuthStart` | 200 `{ url: string }` and a short-lived cookie. The browser must then navigate to `url` | 400 `provider_unavailable`; 401 `not_signed_in` (only for `reauth`) |
| `GET /auth/callback/google`, `GET /auth/callback/github` | Browser navigation, never `fetch`. Always 303 to the console, see A.3 | |
| `POST /auth/challenge`, `POST /auth/verify`, `POST /auth/logout` | Same requests. `verify` returns `Session` | |
| `POST /endpoints` `CreateEndpoint` | 201 `EndpointView` | also 422 `confirm_payout` |
| `PATCH /endpoints/:id` `EditEndpoint` | 200 `EndpointView` | also 403 `reauth_required`, 422 `confirm_payout` |
| `POST /endpoints/claim` `{ endpoint }` | 200 `EndpointView` | also 403 `wallet_proof_required` (Google and GitHub accounts only) |
| `POST /endpoints/move/challenge` `{ endpoint, address }` | 200 `Challenge` (`{ nonce, message, expiresAt }`) | 400 `invalid_request`; 403 `account_required` for a wallet session |
| `POST /endpoints/move` `{ nonce, signature }` | 200 `EndpointView`, now managed by the signed-in account | 401 `nonce_invalid`, `signature_invalid`; 403 `not_owner`; 404 `not_found`; 409 `too_many_endpoints`, `conflict`; 410 `deleted`; 503 `verification_unavailable` |

`payout` is a new possible `field` in error bodies. It accompanies `reauth_required`, `confirm_payout` and `invalid_request` for a bad address.

### A.2 Types

```ts
type ProviderId = 'google' | 'github'

type Config = /* version 1 fields */ & { providers?: ProviderId[] }        // google first

type Session =
  | { address: null }                                                       // signed out; no `account`
  | { address: string; expiresAt: number; account: { id: string; method: 'wallet' }; freshUntil: number }
  | { address: null; expiresAt: number; account: { id: string; method: ProviderId }; freshUntil: number }
// Signed in = `account` present. `account.id` is opaque: compare it, never show it. Times are ms.
// Sensitive changes are accepted while Date.now() < freshUntil (10 minutes after sign-in).

type OAuthStart = {
  provider: ProviderId
  purpose?: 'signin' | 'reauth'      // default 'signin'. 'reauth' must end in the same account
  window?: boolean                   // true when opened in a separate window; only changes the return address
}

type CreateEndpoint = /* version 1 fields */ & {
  payout?: string                    // address on Base. Required for Google and GitHub accounts; default for a wallet session: that wallet
  confirmPayout?: true               // answers `confirm_payout`
}
type EditEndpoint = { rev: number } & Partial<CreateEndpoint>
// `payout` in an edit sets the recipient of every payment method. An unchanged address is ignored and needs no fresh sign-in.

type LiveEndpoint = /* version 1 fields */ & { payoutChangedAt?: number }   // ms; absent = never changed in the console
// The payout address is the recipient of the 'usdcbase' method.
```

Address rules: `0x` and 40 hex digits; mixed case must have a valid checksum; all lower case is accepted and returned checksummed. Zero, burn, system and token contract addresses are always refused (400). An address that has contract code on Base, or that could not be checked, gives 422 `confirm_payout`; the message says which. The same request with `confirmPayout: true` is then accepted.

### A.3 Return from a provider

Location: `<console origin>/console#/auth/<result>`, or `#/auth-window/<result>` when started with `window: true`.

| `result` | Meaning |
| --- | --- |
| `ok` | Signed in. Read `GET /session` |
| `cancelled` | The person declined at the provider |
| `expired` | Too old, already used, or started in another browser or tab. Nothing changed |
| `mismatch` | `reauth` ended in a different account. The session is unchanged |
| `failed` | The provider's answer was not valid |
| `unavailable` | The provider or our storage did not answer, or there were too many attempts |

The address never carries an identity, a code or free text. Treat an unknown `result` as `failed`. Anyone can link to these addresses, so `ok` only means "ask `/session`".

### A.4 Compatibility

- Backend first. The earlier UI keeps working: it ignores `providers`, `account` and `freshUntil`, never sends `payout`, and shows its wallet sign-in for a Google or GitHub session because `address` is `null`.
- A UI that knows these additions may send `payout`, `confirmPayout` and the new calls only when `session.account` is present: an earlier backend rejects unknown request fields.
