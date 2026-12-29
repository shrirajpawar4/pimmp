# Console sign-in with Privy, and a wallet for sellers who have none (backend)

Status: ready to implement. Planned 2026-12-29. The UI half is `docs/plans/console-privy-ui.md` in the landing repo; the two share only Appendix A. Facts marked (real app) could not be proven without a Privy app and are release gates, not assumptions to code around.

## 0. Rules for the implementer

- **no deploy, commit, push, real payments or transfers, account creation, or writes to live Cloudflare, Privy, Vercel, Google or GitHub resources. Never print or read secret values, including `.env`. No personal data about the owner in either repo. Leave changes uncommitted on branch `feat/x402-evm`.**
- Read first: `src/console/{auth,oauth,providers,config,index,endpoints,payout,http}.ts`, `test/helpers/{console,fake-oauth}.ts`, `test/console-{oauth,payout,endpoints}.test.ts`.
- No new dependency. Privy's server SDK is not needed.
- Keep every existing assertion except those listed in section 8. If another one fails, stop and report.
- Baseline: `npm test` 672 pass in about 19 s, `npm run typecheck` clean.

## 1. Decisions

1. **Privy is identity and wallet; our session stays ours.** The browser signs in with Privy, sends two Privy tokens once, and gets the existing `__Host-pimpp_session` cookie. Every other route is unchanged.
2. **No app secret.** Tokens are verified with Privy's public keys. The secret Privy creates with the app is never copied anywhere: it could act on the app's users and is not needed.
3. **Our own Google and GitHub OAuth code is removed**, not kept off. It has no users and was never configured in production (`/config` lists no providers). Keeping it would leave a second account system, a second state cookie and an `Origin` exemption to maintain. Git history has it if ever needed.
4. **Privy user id (DID) is the identity.** We never link or merge by email.
5. **Withdrawals go from the browser to Privy** and never through this Worker, which therefore cannot move seller money. The seller pays the network fee out of the USDC being held ("user pays" mode), so no ETH and no cost to the owner (section 6).
6. The console stays at `pimpp.dev/console` for this unlinked release. Moving it to `console.pimpp.dev` is a condition for linking it publicly (section 7).

## 2. Settings

| Name | Value | Effect |
| --- | --- | --- |
| `PIMP_PRIVY_APP_ID` | Privy app id, public | Unset: Privy is off and everything behaves as today. Must match `/^[a-z0-9]{10,64}$/`; otherwise Privy is off and `CONFIG` logs the setting's name, never its value |
| `PIMP_PRIVY_SIGNUP` | `off`, or unset | `off`: existing accounts sign in, new ones are refused |

Add both to `Bindings` in `src/types.ts` and remove `PIMP_GOOGLE_CLIENT_ID`, `PIMP_GOOGLE_CLIENT_SECRET`, `PIMP_GITHUB_CLIENT_ID`, `PIMP_GITHUB_CLIENT_SECRET`. There is no setting for Privy's address: it would be a sign-in bypass.

## 3. Verifying a Privy sign-in: new `src/console/privy.ts`

```ts
export type PrivyIdentity = { did: string; sid: string; wallets: `0x${string}`[] }
export class PrivyError extends Error { kind: 'invalid' | 'unavailable'; reason: string }
export function getPrivyConfig(env): { appId: string; signup: boolean } | null   // in config.ts
export async function verifyPrivy(appId: string, accessToken: string, identityToken: string): Promise<PrivyIdentity>
```

Keys: `GET https://auth.privy.io/api/v1/apps/<appId>/jwks.json`, once per sign-in, no cache. That endpoint is what Privy's own server SDK uses, needs no credentials, and was seen to return two ES256 keys with `kid`, so rotation needs nothing from us. Move `fetchJson` over from `providers.ts` unchanged (one attempt, 10 s, no redirects, 64 KiB). A failed fetch, 429 or 5xx is `unavailable`. Pass on only keys with `kty: 'EC'`, `crv: 'P-256'`.

Both tokens go through `verifyWithJwks` (`hono/jwt`) with `allowedAlgorithms: ['ES256']` and `verification: { iat: false }`, catching its errors (their messages quote the token). Then check by hand, `now` in seconds:

| Claim | Access token | Identity token |
| --- | --- | --- |
| `iss` | exactly `privy.io` | same |
| `aud` | a string equal to the app id (an array is refused) | same |
| `sub` | `/^did:privy:[A-Za-z0-9_-]{1,100}$/` | equal to the access token's |
| `exp` | number, `> now` | same |
| `iat` | number, `<= now + 60` and `>= now - 300` | same |
| `sid` | string, 1 to 200 visible ASCII characters | if present, equal to the access token's (Privy's token reference does not list it) |
| `linked_accounts` | must be absent | must be a string holding a JSON array |

The last row stops one token being used as the other.

**Created wallet**: entries of `linked_accounts` with `type === 'wallet'`, `wallet_client_type === 'privy'`, `chain_type === 'ethereum'`, a non-empty string `id`, and an `address` that `isAddress` accepts; return them with `getAddress`. Everything else in that array (emails, names, provider ids, external wallets) is ignored, never stored or logged. The browser is never asked for an address.

`PrivyError.reason` is a fixed word (`bad_signature`, `bad_aud`, `no_keys`, ...). Log `sign-in invalid method=privy reason=<word>`; never a token, DID, `sid`, email or account id.

## 4. Exchange: `POST /auth/privy` in new `src/console/privy-auth.ts`

In this order:

1. Origin and JSON checks happen in `index.ts` already. This prevents login CSRF at our API: another site cannot make this request. (A planted OAuth return is stopped in the UI by `state` and PKCE.)
2. `limit(c, 'console-auth:' + clientIp(c), 20)`, then the strict body schema.
3. Privy configured, else 400 `provider_unavailable`.
4. `reauth`: `requireSession`, method must be `privy`; remember `owner`.
5. `verifyPrivy`.
6. Claim the Privy session: `set pimpp:console:privy-used:<sha256(sid)> 1 nx ex 2678400` with `{ unpaid: true }`. Not set: 401 `signin_used`.
7. Identity `pimpp:identity:privy:<did>`:
   - `reauth` or sign-up off: `get` only. Missing: `reauth` gives 403 `account_mismatch`, sign-in gives 403 `signup_closed`. For `reauth`, another account than `owner` is also `account_mismatch`; the current session is untouched.
   - otherwise `set nx` with a new `acct_<32 hex>` and `get`, in one call. Move `newAccountId` and `ACCOUNT_PATTERN` here.
8. Wallet `pimpp:account-wallet:<acct>`: if the token lists at least one, `set nx` the first, then `get`. Use the stored address only if the token lists it; if it does not, `wallet` is `null` and `CONSOLE` logs `created wallet missing`. The first wallet is therefore permanent: a second one can never silently become the default payout.
9. `createSession(c, account, 'privy', previousHash, wallet)`, which deletes the previous session.

**Why this proves a fresh sign-in.** Privy access tokens live one hour and refresh silently for up to 30 days, so a valid token does not show that anyone just signed in. Privy starts a new `sid` only on a real login. Each `sid` works here once, and the 31-day marker outlives the refresh token, so a refreshed token, a replayed token and a copied token all fail. The UI starts each sign-in from an empty Privy client. Gate (real app): two sign-ins in a row give two different `sid` values and a refresh keeps the same one. As before, "fresh" does not mean that Google asked for a password.

Burning `sid` before the account check is intended: one attempt per sign-in. If the answer is lost, the seller signs in again.

## 5. Changes to existing files

- `auth.ts`: `Method = 'wallet' | 'privy'`. Account records become `{ account, method: 'privy', wallet?: string }`. `SessionInfo` gains `wallet: string | null` (null for wallet sessions). `sessionView` adds `wallet` only for `privy`. Wallet records and views stay byte for byte the same. A stored record with any other method is treated as signed out.
- `config.ts`: remove `getProviders` and its settings; `/config` returns `privy` as in Appendix A.
- `index.ts`: remove the callback exemption, so every request needs the exact `Origin` again; register the new routes.
- Delete `oauth.ts` and `providers.ts`.
- `endpoints.ts`:
  - `newPayout`: default `session.address ?? session.wallet`; the session's own wallet or created wallet skips `checkPayout`, on create and on edit. `requireFresh` on a payout change stays first and unconditional.
  - After methods and payout are resolved, on create and on any edit: if the resulting recipient equals `session.wallet` and `tempo` is enabled, refuse as in Appendix A. The withdraw screen moves only USDC on Base, and money must not arrive that cannot leave. Existing endpoints are not touched until edited.
  - New `account_required` text.
- New `src/console/wallet.ts`: `GET /wallet` (limit `console-wallet:<owner>` 30 a minute; `eth_call` `balanceOf` on `USDC_BASE_ADDRESS` through `BASE_RPC_URL`, 10 s, `formatUnits(…, 6)`, anything unreadable gives `null`) and `POST /wallet/check` (limit `console-check:<owner>` 10 a minute; `parsePayout`, refuse the created wallet with "That is the wallet you are sending from.", then `checkPayout` unless `confirm`).
- `src/types.ts` line 58 comment: `acct_…` for an email, Google or GitHub account.

Compatibility: the live UI shows provider buttons only for `config.providers`, which it does not get today either, so it keeps working as wallet-only. `/p`, `/register`, wallet sign-in, existing sessions and endpoints do not change.

## 6. The created wallet and getting money out

**Who controls it.** Privy creates a normal Base address owned by the Privy user. The key is split in two encrypted shares and joined only inside Privy's secure hardware for a request the signed-in user authorised. PIMPP holds no share, no secret and no signing right. Privy states it cannot move funds alone. Honest limits: whoever controls the seller's email, Google or GitHub account controls the wallet, and whoever can change the console's code could trick a seller into signing.

**Options for a wallet with USDC and no ETH**

| Option | Owner cost | Verdict |
| --- | --- | --- |
| **Privy transfer, "User pays"** | None: "your app's gas credits are not charged" | **v1.** Fee taken in USDC from the wallet, on Base. No ETH, no secret, no relay of ours |
| Privy transfer, "App pays" | Prepaid credits, a saved payment method, abuse to police | Fallback: the same call, changed by a dashboard switch, no code |
| Our EIP-3009 relay | A funded hot key or facilitator, plus code that touches seller money | Rejected. Also breaks once a sponsored transfer has upgraded the wallet (EIP-7702) |
| Key export only | None | Kept as the way out, but too hard as the main one: the seller then needs ETH |
| Bank payout through Privy | Provider contract and identity checks | Not v1. Sellers can send to an exchange that takes USDC on Base |

The browser calls `POST /v1/wallets/<id>/transfer` with the seller's Privy token and an authorisation signature. Privy documents this for its client SDKs (`useTransfer`) and says "User pays" applies to the transfer API with no extra parameters. The limit "server-side only" is about `sponsor_options` on other methods, which we do not use. Gate (real app): the owner withdraws a small amount before anyone else gets a wallet.

**Fee.** Taken from the wallet on top of the amount sent. On the planning day Base gas was 0.006 gwei; at an assumed 300,000 gas that is about $0.003. It varies, and the paymaster may add a margin. A balance smaller than the fee cannot leave this way.

**If something goes away.** Payments go straight to the address on Base and do not depend on Privy. With Privy down, email, Google and GitHub sign-in and withdrawals stop until it returns. If the seller loses the email or provider account, there is no recovery by us or by Privy; exporting the key beforehand is the backup. If the owner leaves Privy, sellers must first withdraw or export. **Never delete the Privy app or its users while any created wallet may hold money.**

**Accounts at Privy.** Email, Google and GitHub sign-ins normally make separate Privy users, so separate PIMPP accounts and wallets. Privy lets apps link methods to one user; we do not offer it. Its public app configuration also has an undocumented field, `merge_accounts_by_email`. Whatever Privy does, our rules hold: one DID, one account. If Privy joins a new method to an existing user, that method opens the same account and wallet, so taking over either login takes over both. Leave "Login method transfer" off: it deletes the other user and strands that user's wallet. Gate (real app): record whether email and Google with the same address give one DID or two.

## 7. Running this on pimpp.dev

`https://pimpp.dev` also serves articles published by an external service. Script running anywhere on that origin could already call our API with the seller's cookie; with Privy it could also pose as our app to Privy. Defences: articles are sanitised and their pages allow only `script-src 'self'` and `connect-src 'self'`; `/console` cannot be framed; its opener policy cuts off other windows; and the UI keeps Privy tokens in memory only, so another page finds nothing to steal and a withdrawal needs a sign-in in that tab within 10 minutes.

**Recommendation: stay for this release**, which is unlinked and meant for trying it out. **Move to `console.pimpp.dev` before `CONSOLE_LIVE` becomes true.** That is a separate change (Vercel domain and headers, `PIMP_CONSOLE_ORIGIN`, Privy allowed origin and redirect URL). It is cheap at any time: accounts and wallets are tied to the Privy app and not to the web address, as long as passkeys are not enabled.

## 8. Tests

New `test/helpers/fake-privy.ts`, replacing `fake-oauth.ts`: P-256 keys, serves the JWKS URL, and `tokens(person, options)` signs a pair. Switches: claims override per token, signature by another key, `none`, HS256 with the public key as secret, unknown `kid`, second (rotated) key, JWKS override, `sid`, wallets. `consoleContext` offers `privy()` and `signInPrivy(person, { cookie, purpose, wallet })` in place of `oauth`, `startSignIn`, `callback` and `signInWith`.

New `test/console-privy.test.ts`:

- **Off**: no `privy` in `/config`, 400 on exchange, `/wallet` 404. A malformed app id is off and logs only its name.
- **Good path**: one account per DID, strict session cookie, `wallet` from the token, second sign-in same account, previous session ended, planted cookie never adopted, everywhere sign-out. Calls and rows measured and asserted (expect about 6 calls and 5 rows; put the real numbers in the README).
- **Forged**: other key, `none`, HS256, unknown `kid`, tampered payload. **Wrong app**: `aud` of another app, `aud` array. **Expired**, future `iat`, `iat` older than 5 minutes, wrong `iss`, bad `sub`. Each also applied to the identity token alone. Two valid tokens of different people; the two tokens swapped; the same token twice.
- **Rotation**: a token signed by the second listed key works.
- **Replay**: same tokens twice, two at once (one wins), a refreshed token with the same `sid`, for sign-in and for reauth.
- **Wallet spoofing**: extra `wallet` or `address` in the body is 400; external wallet, Solana wallet, entry without `id`, bad address and broken JSON are never used; the first wallet stays when the token later lists two in another order; a stored wallet missing from the token gives `null`.
- **Reauth**: renews; mismatch leaves the session and creates no row; wallet session refused. **Sign-up off**: existing person in, new person 403, no row written.
- **Privy outage**: 5xx, timeout, redirect, oversized or non-JSON keys give 503; store failure 503. **No leak**: logs and responses contain no token, DID, `sid` or email.
- **Payout**: default to created wallet; change to and from it needs a fresh session (stale: 403, nothing saved, no RPC call); another person's created wallet gets the normal check; `tempo` refused on create, on a methods edit and on a payout edit.
- **Wallet routes**: balance, RPC failure `null`, wallet session 404, check of own wallet, sinks, typo, contract with and without `confirm`, rate limits, two accounts never see each other's wallet.
- **Old routes**: `/auth/oauth/start` and `/auth/callback/google` are 404 with the right origin and 403 without one.

Intentional changes to existing assertions:

| File | Change |
| --- | --- |
| `console-oauth.test.ts` | Deleted with the code it tests. **Keep by moving to `console-privy.test.ts`**, signing in through the fake Privy: "describes a wallet session with an account too", "never adopts a planted cookie…", "signs out everywhere by account", "does not read an account record through a wallet cookie…", "still reads a wallet session record as it is stored today", and all of "accounts are separate" |
| `console-payout.test.ts` | Method parameters `google` and `github` become `privy`; the same assertions |
| `console-endpoints.test.ts` (around line 631) | Two Privy people in place of a Google and a GitHub account |
| Any test matching "Sign in with Google or GitHub to move an endpoint." | New text |
| `worker.test.ts` (line 209, "signs in with Google, creates an endpoint…") | Signs in through the fake Privy; everything after the sign-in stays |

Commands (run the first two in parallel while working, the rest at the end):

```bash
npx tsx --test test/console-privy.test.ts test/console-payout.test.ts test/console-endpoints.test.ts test/console-auth.test.ts
npm run typecheck
npm test
npx wrangler deploy --dry-run --outdir /tmp/pimpp-dry
grep -rnE "PIMP_(GOOGLE|GITHUB)|oauth" src test --include='*.ts'   # nothing about sign-in may remain
```

`installFetch` must fail any unexpected request, so the tests prove that sign-in contacts only the JWKS URL.

**What only a real Privy app can prove**: `sid` behaviour; the identity token really listing the wallet right after it is made; Google, GitHub and email sign-in; "User pays" from the browser; the key export page; account joining by email.

## 9. Documentation in this repo

- README "Console API": sign-in methods, settings, account rules, created wallet and who controls it, stored keys (`pimpp:identity:privy:<did>`, `pimpp:account-wallet:<acct>`, `:privy-used:*`), limits table row, release, rollback, and the Privy steps of section 10 in place of the Google and GitHub ones. Erasure: also delete the account-wallet row, and the user in Privy only after the wallet is empty.
- SECURITY.md: replace the OAuth bullets by sections 3 and 4; update "What fresh proves", "Provider accounts" and "Scripts on the UI origin"; add Privy as a trusted party (it could issue a token for any user of the app) and the created wallet's risks. Remove the statement that callbacks are exempt from the `Origin` check.
- Mark `docs/plans/console-accounts.md` superseded for sign-in, in one line.
- No legal or tax statements.

## 10. Owner steps in Privy (about 20 minutes; menu names may differ slightly)

1. Create an account at `dashboard.privy.io` and an app for production. Make a second app for local trials, with `http://localhost:5173` as its origin.
2. **Login methods**: turn on Email, Google and GitHub. Leave SMS, wallets, passkeys and everything else off. Google and GitHub work at once on Privy's shared credentials; their consent screen then does not carry PIMPP's name. Own credentials can be entered on the same page later (redirect `https://auth.privy.io/api/v1/oauth/callback`), with no code change.
3. **Authentication > Advanced**: turn on *Return user data in an identity token*. Leave token lifetimes at their defaults (refresh 30 days or less). Leave *Login method transfer* and HttpOnly cookies off.
4. **App settings > Domains**: allowed origin `https://pimpp.dev` only. **Advanced**: allowed OAuth redirect URL, exactly `https://pimpp.dev/console`.
5. **Wallets**: Ethereum, user-owned, with TEE execution. Leave automatic creation off: the console asks for the wallet itself. Allow key export if there is a switch.
6. **Fee sponsorship**: turn *Sponsor gas fees* **off**, then under *Custom gas payment tokens* add **Base, USDC** and save. Leave swap fee sponsorship off.
7. **Security**: MFA on the Privy dashboard account. Leave CAPTCHA off: it needs another script source. Do not copy the app secret anywhere.
8. Copy the **app id**. It is public. After both deploys, run this and paste it at the prompt:

```bash
npx wrangler secret put PIMP_PRIVY_APP_ID --name pimpp
```

Set the same value as `VITE_PRIVY_APP_ID` in the Vercel project before deploying the UI (it serves the emergency wallet page). If any `PIMP_GOOGLE_*` or `PIMP_GITHUB_*` setting exists, delete it.

It is worth telling Privy, through its developer Slack, that the console uses `@privy-io/js-sdk-core` directly; Privy asks for that.

## 11. Release, rollback, costs

**Order**: this Worker with no Privy setting (check `/p`, `/register`, `/console/api/config`, wallet sign-in), then the UI, then `PIMP_PRIVY_APP_ID`. Then the owner, with their own accounts: sign in by all three methods, create an endpoint, receive a cent-sized payment, withdraw it, export the key, change a payout. Only then invite anyone.

**Rollback.** From the first created wallet on, sellers must be able to reach it:

- To stop growth: `npx wrangler secret put PIMP_PRIVY_SIGNUP --name pimpp`, value `off`. Everyone already in keeps access. This is the first choice.
- Unsetting the app id, or rolling this Worker back, ends console access for Privy sellers. Paid URLs keep selling and paying. The UI's emergency page `/console#/wallet-exit` still opens their wallet, because it talks only to Privy.
- Never roll the UI back past the version with that page, and never delete the Privy app. Fix forward.
- The previous Worker reads a Privy session record without error as an ordinary account.

**Costs.** Privy is free below 500 monthly active users (someone with an active session in the last 30 days); at 500 new people cannot sign up until the plan changes: $299 a month to 2,499, $499 to 9,999. 50,000 signatures and $1M moved a month are included. Withdrawals cost the owner nothing in "User pays" mode. Prices were read on 2026-12-29.

Workers Free allows 100,000 Durable Object calls and 100,000 rows written a day. At about 6 calls and 5 rows, 1,000 Privy sign-ins a day use 6% and 5%. One replay marker per sign-in stays 31 days. Failed token checks write nothing but the rate limit.

## Appendix A. API contract (identical in both plans)

Additions to `/console/api` (contract version stays 1). Unchanged: exact `Origin`, JSON bodies, credentials, error shape `{ error, code, field? }`, `Retry-After` on 429, unknown body fields refused. Times are Unix milliseconds. `account.id` is compared, never shown.

**`GET /config`** gains, only when Privy is configured: `"privy": { "appId": string, "signup": boolean }`. `signup: false` means existing accounts can sign in and new ones cannot be made. `providers` is never sent again. A UI that does not know `privy` ignores it; a UI that finds no `privy` offers wallets only.

**Session** (`GET /session`, `POST /auth/verify`, `POST /auth/privy`):

```ts
{ address: string | null, expiresAt: number, freshUntil: number,
  account: { id: string, method: 'wallet' | 'privy' },
  wallet?: string | null }  // only for method 'privy': the checksummed created wallet, null if there is none yet
```

For `privy`, `address` is always `null`. Signed out: `{ address: null }`.

**`POST /auth/privy`** body `{ accessToken: string, identityToken: string, purpose?: 'signin' | 'reauth' }` (each token at most 16384 characters). Success: 200, a session, a new cookie, `freshUntil` 10 minutes ahead. `reauth` needs a current `privy` session and never creates an account.

| Status, code | When | Message |
| --- | --- | --- |
| 400 `provider_unavailable` | Privy is not configured | That sign-in method is not available here. |
| 400 `invalid_request` | body shape, or `reauth` from a wallet session | existing wording |
| 401 `not_signed_in` | `reauth` without a session | Sign in first. |
| 401 `signin_invalid` | any token check failed | That sign-in could not be verified. Start again. |
| 401 `signin_used` | this Privy session was exchanged before | That sign-in was already used. Start again. |
| 403 `account_mismatch` | `reauth` ended in another account | That is a different account from the one you were using. Nothing changed. |
| 403 `signup_closed` | unknown person and `signup` is false | New sign-ups are paused. Existing accounts can still sign in. |
| 429 `rate_limited`, 503 `unavailable` | as today | existing wording |
| 503 `verification_unavailable` | Privy's keys could not be fetched | We could not check that sign-in right now. Try again shortly. |

**`GET /wallet`** (session with a created wallet, otherwise 404 `not_found`): `{ address: string, usdc: string | null }`. `usdc` is a plain decimal with up to 6 places, `null` when the balance could not be read. Never an error for an RPC outage.

**`POST /wallet/check`** body `{ address: string, confirm?: true }`, same session rule: 200 `{ address }` checksummed. Errors, all with `field: "payout"`: 400 `invalid_request` (typo, sink, or the created wallet itself), 422 `confirm_payout` (a contract, or it could not be checked) unless `confirm` is true. It moves no money and proves nothing about who owns the address.

**`POST /endpoints` and `PATCH /endpoints/:id`**:

- Payout omitted on create: `address`, else `wallet`, else 400 field `payout`, "Enter the address that should be paid."
- The session's own created wallet needs no `confirmPayout`. Changing the payout of an existing endpoint, to it or from it, still needs `freshUntil` in the future (403 `reauth_required`).
- An endpoint paid to the session's created wallet cannot offer `tempo`: 400 `invalid_request`, field `methods`, "The wallet we made for you takes USDC on Base only. Turn off OUSD on Tempo, or use your own address."

**`POST /endpoints/move/challenge`** and `/endpoints/move` work for `privy` accounts. A wallet session gets 403 `account_required`, "Sign in with email, Google or GitHub to move an endpoint."

**Removed**: `POST /auth/oauth/start`, `GET /auth/callback/:provider`, the cookie `__Host-pimpp_oauth`. They were never switched on.
