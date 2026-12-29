# Plan: x402 on Base USDC, then prepaid credits

Written 2026-12-28 against `main` at `63eb4f7`, mppx 0.22.14. The implementer needs only this file.

- **Implement now:** sections 1 to 10 (x402).
- **Do NOT implement now:** section 11 (credits) and section 12 (later phases). They are design input for a follow-up plan.

Evidence labels: **[code]** read in this repo or `node_modules/mppx/dist`; **[ran]** observed by running a throwaway prototype of mppx 0.22.14 with a fake facilitator under Node 22; **[docs]** official docs read on 2026-12-28; **[unverified]** not confirmed.

## 1. Goal and non-goals

Product direction: any human payment method in, one agent-native payment out. This step lets a stock x402 v2 client pay a pimpp endpoint per call in USDC on Base.

Goals:
- A new opt-in per-call offer beside `usdcbase` and `tempo`, off by default at both deployment and endpoint level.
- No change to wire output or behaviour of endpoints that do not opt in, except the header stripping in 6.6.
- Fail closed. Never answer an uncertain settlement with a new payment challenge.

Non-goals: x402 v1 (`X-PAYMENT`), Permit2, smart-contract wallet signatures, `upto`/`batch-settlement`, Solana, Bazaar listing, sign-in-with-x, automatic refunds, dropping the mandatory `usdcbase` entry, direct per-call cards, credits. No new npm dependencies.

## 2. Baseline (2026-12-28, repo root)

- `npm run typecheck`: exit 0.
- `npm test`: exit 0, 271 tests, 59 suites, 271 pass, 0 fail.
- `wrangler deploy --dry-run`: bundles, 5381 KiB (1032 KiB gzip). `mppx/server` already re-exports `evm`.

## 3. Current behaviour

pimpp:
- Registry: `src/payments/index.ts:13-16`; `satisfies` forces an adapter per id. Adapter interface: `src/payments/types.ts:50-74`. Id and entry unions: `src/types.ts:21-24`.
- `src/mpp.ts:27-75` builds a fresh Mppx per request, uses the single handler for one offer and `compose` for several. Offers are keyed `${method}/${intent}`, so **the pimpp method id must equal mppx's method name**.
- `src/proxy.ts:115-176`: on 402, checks the rate limit and stores `challenge:<id>` per `WWW-Authenticate` offer. A non-402 `result.challenge` is returned untouched (118-120).
- `src/proxy.ts:178-182`: a 200 needs `state.verifiedMethod`, else 500 (`resolveVerifiedOffer`, `src/mpp.ts:82-99`).
- `src/proxy.ts:210-222, 232-240, 255-261`: `undelivered: 'refund'` records refund-owed and still attaches the receipt.
- Tempo's precedent for wrapping mppx's `broadcast` to check stored state before funds move: `src/payments/tempo.ts:162-173`, `217-239`.
- `src/replay.ts:40-67`: `claimTxid` is `SET NX EX` on `spent:<id>` with value `pending:<challengeId>`; `releaseTxid` is compare-and-delete.
- `src/registry.ts:278-285`: every endpoint needs a `usdcbase` entry (owner derives from it). `normalizeStoredPayments` (432-459) drops and logs unknown methods without rewriting KV.
- **Existing gap:** `STRIPPED_REQUEST_HEADERS` (`src/proxy.ts:48-56`) omits `payment-signature`, `x-payment` and `payment-authorization`, so those are forwarded upstream today. Fixed in 6.6.
- The `/g/*` gateway (`src/gateway.ts:139`) is a separate passthrough to services that do their own charging. It must keep forwarding payment headers. Do not touch it.

mppx:
- `evm.charge` (`dist/evm/server/Charge.js`) emits **two forms of one offer**: a native MPP `evm/charge` challenge in `WWW-Authenticate`, and an x402 v2 `exact` requirement in `PAYMENT-REQUIRED` (`dist/x402/server/EvmCharge.js`, `respondChallenge`). It accepts `Authorization: Payment ...` or `PAYMENT-SIGNATURE`. **[ran]**
- `compose` merges `PAYMENT-REQUIRED` and routes an x402 header by deep-comparing `accepted` with the route's requirements. An unpaid request makes no facilitator call. **[ran]**
- mppx has separate `validate` and `broadcast` hooks, but its request handler runs both **before returning 200** (`dist/server/Mppx.js:1060-1080`). In normal use it settles before pimpp calls the upstream. **[code]**
- **x402 credentials carry no pimpp challenge id.** mppx binds them to a challenge minted during the paid request, so a `challenge:<id>` lookup always misses. Native `evm` credentials echo the stored challenge id. **[code, ran]**
- pimpp sets no mppx `scope`, `meta` or `digest`, so third-party x402 payloads without mppx's own extension are accepted, including on POST. **[ran]**
- **`compose` calls the evm handler twice when an x402 credential fails** (`Mppx.js`: `transportMatches` loop, then `transportCredentialHandler`). Without memoization, one failing request calls `/settle` twice. **[ran]**
- mppx itself does no replay check for `evm`: the same authorization reached `settle` twice and got 200 twice with a permissive facilitator. **[ran]**
- `settlement_pending` from a facilitator becomes a normal 402 with a fresh challenge, **[ran]** In a separate run where settlement was rejected, mppx's client answered the same kind of 402 by signing and sending three new authorizations. **[ran]** Together, a pending settlement could charge the payer more than once (inferred; the two were not run together).
- mppx recovers the signer with ECDSA only, so ERC-1271/6492 wallets are rejected. **[code]**

x402:
- The default flow is `authorization` (verify, work, settle). `upfront` (settle, work) is also defined. A server using a non-default flow MUST advertise `accepts[].extra.paymentFlow`, and `upfront` omits `/verify`. Clients must skip flows they do not recognize and should prefer `authorization`. ([spec 6.1, 7.1](https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v2.md)) **[docs]**
- EVM `exact` with EIP-3009 supports `upfront` in the reference SDK and in [CDP's docs](https://docs.cdp.coinbase.com/x402/seller/production-configuration). CDP says refunds are then handled outside x402. **[docs]**
- CDP can return HTTP 500 with `success:false, errorReason:"settlement_pending", transaction`. This is [not a failure](https://docs.cdp.coinbase.com/x402/seller/settlement-pending): resend the identical request once, then monitor; never ask for a new payment. **[docs]**

## 4. Decisions

| # | Decision | Reason |
| --- | --- | --- |
| D1 | Use `evm.charge` from `mppx/server` with `x402` options, inside the existing `compose`. | It fits per-request dynamic endpoints. `mppx/x402/hono` needs `@x402/core`, takes static routes, and would bypass the adapter registry. |
| D2 | Method id is **`evm`**; registration also accepts the alias **`x402`**. | mppx fixes the wire name and pimpp keys offers by it. Sellers will look for "x402". |
| D3 | Keep `usdcbase` unchanged beside it, on the same chain and token. | They differ by method id and proof: `usdcbase` takes a txid the payer broadcast; `evm` takes an unsent EIP-3009 authorization. Existing clients select `usdcbase`. |
| D4 | **Settle first**, `undelivered: 'refund'`, advertise `extra.paymentFlow: 'upfront'`. | See below. |
| D5 | Replace the stored-challenge requirement for x402 credentials with (a) requirements recomputed from the current endpoint record and (b) an atomic Redis claim on the authorization **before** settlement. Native credentials need both the stored challenge and the claim. | x402 has no server-issued id to look up. If Redis is down the claim throws and nothing settles, so it still fails closed. |
| D6 | Classify settlement as settled, rejected, used, unknown or unavailable. Only `rejected` may produce a new 402. | Prevents double charging. |
| D7 | Mainnet default is the CDP facilitator; testnet default is `https://x402.org/facilitator`. URL is configurable. | x402.org is testnet-only by its docs, and its live `/supported` lists `exact` on `eip155:84532`. CDP supports Base with OFAC/KYT screening. |
| D8 | Small own facilitator client and WebCrypto JWT signer. | mppx's HTTP client has no timeout and is not publicly exported; CDP's SDK would be a large dependency for one signed header. |
| D9 | Invalid x402 config disables only this adapter (logged) instead of throwing. | A config mistake must not break `usdcbase` on the same endpoint. |

### D4 in detail

| | Settle first (chosen) | Verify, work, settle (x402 default) |
| --- | --- | --- |
| Upstream fails | Payer is charged; seller owes a manual refund | Nothing charged |
| Settlement fails | Upstream never called | Upstream work is done and unpaid; response must be withheld |
| Many authorizations against one small balance | Each must settle before work | All can pass verify, so sellers with costly upstreams can be drained of work |
| Fit | Existing `refund` path, same as Tempo | mppx's receipt is fixed before settlement; needs a mutable placeholder receipt and a new proxy phase |
| Client support | Clients that do not know `upfront` skip it | Widest |

Settle-first is the smaller and safer first release. Cost to accept: manual refunds are impractical for sub-cent calls. Credits need a reserve/capture phase in the proxy; once that exists, moving `evm` to the `authorization` flow is a contained change (adapter `capture` hook, drop `paymentFlow`). This is open question 1.

## 5. Contracts

### 5.1 Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `X402_ENABLED` | off | Only `true` (trimmed, case-insensitive) enables it |
| `X402_NETWORK` | `mainnet` | `mainnet` = Base 8453; `testnet` = Base Sepolia 84532 |
| `X402_FACILITATOR_URL` | per D7 | https only. mainnet default `https://api.cdp.coinbase.com/platform/v2/x402` |
| `CDP_API_KEY_ID`, `CDP_API_KEY_SECRET` | none | Worker secrets. Required when the facilitator host is `api.cdp.coinbase.com`, and **sent only to that host**. Secret is the base64 64-byte Ed25519 form |

On testnet, `usdcbase` offers in the same 402 are still real Base mainnet USDC. State this in the docs.

### 5.2 Registration

```json
{
  "baseUrl": "https://api.example.com/v1",
  "payments": [
    { "method": "usdcbase", "recipient": "0x..." },
    { "method": "x402" }
  ],
  "routePricesUsdc": { "/search": "0.01" }
}
```

Stored as `{ "method": "evm", "recipient": "0x<checksummed>" }`. Recipient defaults to the first recipient in the list. Network and token come from env per request, as with Tempo. `evm` plus `x402` in one list is a duplicate (400). Nothing is added to the legacy `payment` shape or its mirror.

### 5.3 Discovery and status

`/.well-known/payment`, only when enabled, after `tempo`, in this key order:

```json
{"intent":"charge","method":"evm","network":"base","chainId":8453,"token":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913","protocols":["mpp","x402"],"x402":{"version":2,"scheme":"exact","network":"eip155:8453","paymentFlow":"upfront"},"optIn":true}
```

Testnet uses `base-sepolia`, 84532 and token `0x036CbD53842c5426634e7929541eC2318f3dCF7e`. Top-level legacy fields stay `usdcbase`. Status needs no code: `payments[]` gains `{method:"evm", recipient, enabled}`.

### 5.4 Expected `PAYMENT-REQUIRED` (decoded)

`x402Version: 2`; `resource.url` is the full request URL including query; one `accepts` entry with `scheme:"exact"`, `network`, atomic `amount`, `asset`, `payTo`, `maxTimeoutSeconds` = challenge TTL, `extra: { paymentFlow:"upfront", assetTransferMethod:"eip3009", name, version }`. The EIP-712 token name is `USD Coin` on Base and `USDC` on Base Sepolia; mppx's asset metadata supplies it. An `extensions.mppx` block is also present and optional for clients.

## 6. Implementation steps

Order matters. Run typecheck and tests after each step.

### 6.1 `src/types.ts`

```ts
export type EvmPaymentEntry = {
  method: 'evm'
  /** EVM address receiving USDC. Network and token come from X402_NETWORK per request. */
  recipient: string
}
export type EndpointPaymentEntry = UsdcBasePaymentEntry | TempoPaymentEntry | EvmPaymentEntry
export type RegisterEvmEntryInput = { method: 'evm' | 'x402'; recipient?: string }
```

Add `RegisterEvmEntryInput` to `RegisterPaymentEntryInput`, and the five variables of 5.1 to `Bindings` as optional strings.

### 6.2 `src/payments/types.ts`

```ts
/** Set when a credential must be answered with something other than a new 402. */
export type PaymentRejection =
  | { kind: 'replayed' }
  | { kind: 'unavailable' }
  | { kind: 'settlement-unknown'; authorization: { nonce: string; validBefore: string }; reference?: string }
```

- `PaymentRequestState`: add `rejection?: PaymentRejection`.
- `PaymentHandlerDeps`: add `x402Client?: X402SettleClient` (test seam).

### 6.3 New `src/payments/x402-facilitator.ts`

```ts
import type { Types } from 'mppx/x402'

export type X402Network = 'mainnet' | 'testnet'
export type X402Config = {
  chainId: 8453 | 84532
  facilitatorUrl: string            // no trailing slash
  network: X402Network
  cdp?: { keyId: string; secret: string }
}
export type SettlementOutcome =
  | { kind: 'settled'; response: Types.SettleResponse }
  | { kind: 'rejected'; reason: string }          // nothing moved, may re-challenge
  | { kind: 'used' }                              // authorization already spent
  | { kind: 'unknown'; reason: string; transaction?: string }
  | { kind: 'unavailable'; reason: string }       // request refused, nothing moved
export type X402SettleClient = {
  settle(payload: Types.PaymentPayload, requirements: Types.PaymentRequirements): Promise<SettlementOutcome>
}
export const X402_SETTLE_TIMEOUT_MS = 30_000

export function getX402Config(env): X402Config           // throws on invalid config
export function isX402Enabled(env): boolean              // flag on AND config valid; logs CONFIG error if invalid; never throws
export function createX402SettleClient(config: X402Config): X402SettleClient
export async function createCdpJwt(p: { keyId: string; secret: string; method: 'POST'; host: string; path: string; now?: number }): Promise<string>
```

If a type name differs in `mppx/x402`, use the real export; the runtime schema is `SettleResponseSchema`.

**Request.** `POST ${facilitatorUrl}/settle` with JSON `{ x402Version: 2, paymentPayload, paymentRequirements }`, `signal: AbortSignal.timeout(X402_SETTLE_TIMEOUT_MS)`, `redirect: 'manual'` so a redirect cannot carry credentials elsewhere. Call `fetch(...)` through `globalThis` at call time so tests can stub it. Never log the payload, signature, JWT or secret.

**Classification**, first match wins. Parse the body whatever the HTTP status, because CDP uses 500 for pending.

1. Schema-valid with `success: true` and a `transaction` matching `/^0x[0-9a-fA-F]{64}$/`: `settled`.
2. `success: false` with `errorReason`:
   - `invalid_exact_evm_nonce_already_used`, `duplicate_settlement`: `used`.
   - `settlement_pending`, `settle_exact_node_failure`, `settle_exact_evm_transaction_confirmation_timed_out`, `invalid_exact_evm_verification_failed`, `unknown_error`: `unknown`. CDP documents several of these as possibly landed.
   - `insufficient_funds`, `settle_exact_failed_onchain`, `kyt_risk_detected`, `request_blocked_by_location`, `preflight_validation_failed`, `self_send_not_allowed`, `amount_too_low`, `missing_parameters`, or any other `invalid_*`: `rejected`.
   - Anything else: `unknown`.
3. No valid result: HTTP 3xx, 400, 401, 403, 404 or 429 is `unavailable`; other statuses, malformed 2xx, timeout or network error is `unknown`.

**Retry.** If the first result is `unknown` because of `settlement_pending`, timeout or network error, resend the byte-identical body once with a fresh JWT. If the retry is `settled`, return it. **After an ambiguous first attempt every other retry result stays `unknown`**, including `used`, because the first attempt may be what spent it. Keep the first known `transaction`.

**CDP JWT** (claims per CDP docs and `cdp-sdk` `auth/utils/jwt.ts`): header `{ alg:'EdDSA', typ:'JWT', kid: keyId, nonce: <16 random bytes hex> }`; claims `{ sub: keyId, iss:'cdp', aud:['cdp_service'], iat: now, nbf: now, exp: now+120, uris:['POST api.cdp.coinbase.com/platform/v2/x402/settle'] }`. CDP's doc samples use `uri` (string) while the current SDK uses `uris` (array); follow the SDK and confirm with a real key **[unverified]**. Sign with WebCrypto: decode the secret (must be 64 bytes), import as JWK `{ kty:'OKP', crv:'Ed25519', d: base64url(bytes 0-31), x: base64url(bytes 32-63) }` with algorithm `Ed25519`. This works in Node 22 **[ran]**; confirm it in `wrangler dev` **[unverified]**. PEM/EC keys are unsupported: `getX402Config` throws a clear message.

### 6.4 New `src/payments/evm.ts`

`evmAdapter: PaymentMethodAdapter<'evm'>` with `intent: 'charge'`, `undelivered: 'refund'`, `isEnabled: isX402Enabled`, discovery per 5.3, `inputSchema: z.object({ method: z.enum(['evm','x402']), recipient: z.string().optional() })`. `normalize` mirrors Tempo with the message `x402.recipient must be a valid EVM address`. Do not define `isRecoveredReplay`: mppx has no receipt recovery for `evm`.

`buildOffer`:
- `mppxRequest: { amount: formatUnits(BigInt(matchedRoute.priceAtomic), 6), description }` (mppx takes display units).
- `storedCharge: { amount: priceAtomic, currency: token, recipient, description, methodDetails: { chainId } }`.
- `description` is `Proxy access for ${endpoint.id}${matchedRoute.path}`, as in the other adapters.

`createServerMethod`:

```ts
const client = deps.x402Client ?? createX402SettleClient(config)
let outcome: SettlementOutcome | undefined
const [method] = evm({
  currency: config.chainId === 8453 ? evm.assets.base.USDC : evm.assets.baseSepolia.USDC,
  recipient: entry.recipient as `0x${string}`,
  x402: {
    extra: { paymentFlow: 'upfront' },
    maxTimeoutSeconds: getChallengeTtlSeconds(env),
    facilitator: {
      // `upfront` has no /verify step. mppx has already checked signature, amount, recipient and
      // time window locally, and /settle verifies again.
      async verify() { return { isValid: true } },
      async settle(payload, requirements) {
        outcome = await client.settle(payload, requirements)
        if (outcome.kind === 'settled') return outcome.response
        if (outcome.kind === 'rejected') {
          return { success: false, errorReason: outcome.reason, network: requirements.network, transaction: '' }
        }
        throw new Error(`x402 settlement ${outcome.kind}`)
      },
    },
  },
})
```

Wrap `method.broadcast`, spreading `method` as Tempo does. **Memoize it for the request**: `let attempt; broadcast: (p) => (attempt ??= run(p))`. `compose` calls the handler twice on failure; both calls must share one promise.

`run(parameters)`:
1. Read `{ challenge, payload }` from `parameters.credential`.
2. Native or x402: native means `payload.nonce` equals `keccak256(stringToBytes(JSON.stringify([challenge.id, challenge.realm])))`, compared lowercase. mppx has already forced this equality for native credentials, so the test is reliable here.
3. Native only: load `getChallenge(env, challenge.id)`. Require `paymentMethod === 'evm'`, matching `endpointId` and unexpired; otherwise throw `VerificationFailedError` (from mppx `Errors`), giving a normal 402.
4. If `validBefore - now > getSpentTtlSeconds(env) - 60`, throw `VerificationFailedError`. The claim must outlive the authorization.
5. Claim with the existing helper: `claimTxid(env, key, challenge.id)`, key = `evm:${chainId}:${token}:${payload.from}:${payload.nonce}` lowercased. This yields `spent:evm:...` with the 30-day default TTL and cannot collide with 66-character txids.
   - Redis throws: set `rejection = { kind: 'unavailable' }`, rethrow. Never settle.
   - Returns false: set `rejection = { kind: 'replayed' }`, throw.
6. `await originalBroadcast(parameters)`.
   - Success: set `verifiedMethod:'evm'`, `challengeId`, `payer: getAddress(payload.from)`, `reference`, `settledNow: true`; return the receipt. Leave the `pending:` claim in place: it blocks reuse, and no finalize step is needed.
   - `rejected` or `unavailable`: `releaseTxid(env, key, challenge.id)`, logging and swallowing a release error. For `unavailable`, also set that rejection.
   - `used`: keep the claim, set `replayed`.
   - `unknown`, or an exception with `outcome` undefined: keep the claim, set `settlement-unknown` with nonce, validBefore and any transaction.
   - Rethrow.

mppx logs non-PaymentError exceptions with `console.error`. That is acceptable; keep messages free of credentials.

### 6.5 Registry wiring

- `src/payments/index.ts`: add `evm: evmAdapter` after `tempo`; map `x402` to `evm` in `normalizePaymentMethodId`; export the adapter.
- `src/registry.ts`: the `payments` schema, default recipient and duplicate check work through the registry; confirm with tests. Leave the `usdcbase` requirement and legacy mirror alone.
- Add `updateEndpointEvmOffer(kv, id, { apply, recipient })`, with the same result shape as `updateEndpointTempoOffer`. For records without `payments`, build the list with `normalizeStoredPayments`, append or remove `evm`, and write both `payments` and the `toLegacyPaymentMirror` result. Preserve every other field, including unknown payment entries when `payments` already exists.
- New `scripts/enable-x402.ts`, following `scripts/enable-tempo.ts` (dry run by default, `--apply`, `--disable`).

### 6.6 `src/proxy.ts` and `src/replay.ts`

- Add `payment-signature`, `x-payment`, `payment-authorization` and `sign-in-with-x` to `STRIPPED_REQUEST_HEADERS`. This applies to all endpoints. The owner's configured `upstreamHeaders` are applied afterwards and still win.
- In `sanitizeUpstreamResponse`, delete `payment-required`, `payment-response` and `payment-receipt`, so an upstream cannot forge payment results on the gateway origin. `withReceipt` runs later and sets the real ones.
- At the top of `if (result.status === 402)`, before the `!== 402` check, handle `state.rejection`:

| kind | Status | Body | `x-pimpp-payment-status` |
| --- | --- | --- | --- |
| `replayed` | 409 | `{"error":"payment already used","payment":"consumed"}` | `consumed` |
| `unavailable` | 503, `retry-after: 5` | `{"error":"payment service temporarily unavailable"}` | none |
| `settlement-unknown` | 503, no `retry-after` | `{"error":"payment settlement unconfirmed","payment":"unknown","message":"do not pay again; check the authorization on chain","transaction":"0x..."}` (transaction only if known) | `settlement-unknown` |

None carries `WWW-Authenticate` or `PAYMENT-REQUIRED`, and none calls the upstream.

- For `settlement-unknown`, write to a **separate** list `pimpp:settlements-unknown:<endpointId>` through new `recordUnknownSettlement` in `src/replay.ts` (`LPUSH` + `LTRIM` 1000). A facilitator outage must not push real refund records out of the refunds list. Fields: `at, amountAtomic, currency, recipient, route, nonce, validBefore, transaction?`. A write failure is logged, not thrown.
- Settled but undelivered uses the existing refund path unchanged. Update the comment at `src/replay.ts:105`, which mentions only Tempo.

`src/mpp.ts`, `src/payment.ts` and `src/index.ts` should need no change.

### 6.7 CLI (`packages/pimpp-cli/src/cli.ts`)

- `register`: add repeatable `--accept x402|tempo`. With at least one, send `payments: [{method:'usdcbase',recipient}, {method}...]` instead of `destinationWallet`, and require `--destination-wallet`. Without it the request body stays identical. Update both usage strings.
- `request`: unchanged. It pays `usdcbase` and ignores other offers.

### 6.8 `scripts/e2e-x402.ts`

`E2E_X402_PRIVATE_KEY=0x... npx tsx scripts/e2e-x402.ts <url> [testnet|mainnet] [x402|native]`, defaults `testnet x402`. Follow `scripts/e2e-tempo.ts`: validate the key, never print it, print payer, status, payment status, receipt, transaction and the first 200 body characters.

- `Mppx.create` from `mppx/client` with `evm({ account, currencies: [evm.assets.baseSepolia.USDC or evm.assets.base.USDC], maxAmount: '0.05' })`, `polyfill: false`.
- mppx prefers the native challenge when both exist. For `x402` mode pass a custom `fetch` that removes `www-authenticate` from 402 responses. This forces `PAYMENT-SIGNATURE` **[ran]**. Record and print which header was sent; exit 1 if it is not the requested one.
- Then resend the exact paid request and require 409.

## 7. Failure cases

| Case | Behaviour | Funds | Client sees |
| --- | --- | --- | --- |
| Unpaid request while facilitator is down | Offer still advertised; no facilitator call | None | 402 |
| Bad signature, amount, recipient, network, resource or expired window | mppx rejects locally | None | 402 with reason |
| Malformed `PAYMENT-SIGNATURE`, or v1 `X-PAYMENT` | Rejected / ignored | None | 402 |
| Insufficient funds, KYT block, on-chain revert | Claim released | None | 402 |
| Redis down at claim | Not settled | None | 503 |
| Facilitator refuses (401, 403, 404, 429) | Claim released | None | 503 |
| `settlement_pending`, then settled on retry | Delivered once | Moved | 200 |
| Still pending, timeout, network error, unclear 5xx | Claim kept, upstream not called, unknown record written | **Unknown** | 503 `settlement-unknown` |
| Settled, upstream 5xx/429/timeout/network error | Refund record | Moved, seller owes refund | Upstream status or 502, `refund-owed`, receipt |
| Settled, upstream 4xx | Consumed, as today | Moved | Upstream status with receipt |
| Same authorization twice, concurrent or later | One atomic claim wins | Moved once at most | Loser gets 409 |
| Same authorization at another endpoint, same seller and price, before use | Accepted once if the client omitted `resource`; `resource` is outside the EIP-3009 signature | Moved once to the same seller | 200 once |
| Settlement fails after delivery | Cannot happen: settlement precedes delivery | | |
| Worker dies between claim and response | Claim blocks reuse; no refund record written | Possibly moved | Connection error, later 409 |
| x402 header sent to an endpoint without `evm` | Ignored and never forwarded | None | 402 for its own methods |

Accepted residual risks: the facilitator is trusted to report settlement truthfully; it sees payer, seller and the resource URL without query (mppx strips the query); junk authorizations can trigger settle calls, so keep WAF rate rules in front.

## 8. Tests

Use `node:test`, `test/helpers/fake-redis.ts` and `installFetch`. Sign real EIP-3009 payloads with a fixed local test key; no network. `test/wire-compat.test.ts` must pass **unmodified** except for additions.

`test/x402-facilitator.test.ts`
- Config: defaults, bad network, http URL, CDP host without keys or with a PEM key; `isX402Enabled` is false and does not throw.
- JWT: header, claims, 120 s lifetime, verifiable signature; sent to the CDP host only, never to another URL.
- Every classification row, including HTTP 500 pending; identical retry body; ambiguous then `used` stays `unknown`; timeout.

`test/evm.test.ts` (through `handleProxyRequest` with `deps.x402Client`)
- x402 GET and POST with body: 200, body reaches upstream intact, `payment-response` and `payment-receipt` present, one settle call.
- Payload without `resource` and without the mppx extension is accepted.
- Wrong amount, payTo, network or resource: 402 with zero settle calls.
- `rejected`: 402, claim released, **exactly one settle call** (guards the double dispatch).
- `unknown`: 503, no payment challenge headers, claim kept, unknown list written, refunds list untouched, upstream not called. `unavailable`: 503, claim released.
- Sequential replay and two concurrent requests with one authorization: one 200, one 409, one settle, one upstream call.
- Redis claim failure: 503, zero settle calls.
- Upstream 503 and network error after settlement: `refund-owed`, refund record with payer and transaction.
- Native credential: succeeds with stored state; 402 and zero settle calls when the state is missing or belongs to another endpoint.
- `validBefore` beyond the claim TTL is refused.

Additions elsewhere
- `test/wire-compat.test.ts`: exact discovery text for mainnet and testnet; opted-in 402 has `usdcbase` first and unchanged plus `evm` and decoded `PAYMENT-REQUIRED` per 5.4; opted-in endpoint with the flag off, or with invalid config, equals the usdcbase-only 402.
- `test/delivery.test.ts`: new request headers stripped and upstream-forged payment response headers removed.
- `test/registration.test.ts`, `test/registry.test.ts`: alias stored as `evm`, default recipient, duplicate rejection, old records hydrate as before, update function on both record shapes, encrypted headers preserved.
- `test/cli.test.ts`: `--accept` parsing and unchanged default body.
- `test/gateway.test.ts`: `/g/*` still forwards `payment-signature`.

Manual verification before mainnet:
1. `npx wrangler dev` with `X402_ENABLED=true X402_NETWORK=testnet`, register an endpoint, run the e2e script in both modes with Base Sepolia USDC.
2. Point the endpoint at an upstream returning 503 and confirm the refund record.
3. In a temporary directory outside the repo, pay once with the official `@x402/fetch` and `@x402/evm` clients. This proves interoperability with a non-mppx client.
4. With CDP keys, confirm the JWT is accepted from the Workers runtime.

## 9. Documentation changes

- `README.md`: method list, an "x402 (opt-in)" section after Tempo (switches, registration, both wire forms, delivery semantics, 409 and 503 meanings, unknown-settlement list, testnet warning), env table, script usage. Correct text that says the 402 carries only two challenges or that only `usdcbase` and `tempo` exist.
- `.env.example`: variables from 5.1, off by default.
- `SECURITY.md`: facilitator trust, authorization replay claim, unknown settlement handling, `resource` not being signed, payment headers stripped in both directions.
- `packages/pimpp-cli/README.md`: `--accept`.
- `skills/pimpp/SKILL.md` describes the `/g/*` gateway. Leave it unless it contradicts the new behaviour.

## 10. Rollout, rollback, commits

Rollout: (1) deploy with the flag off and confirm `/.well-known/payment` is byte-identical; (2) complete the manual checks on a testnet deployment; (3) add CDP secrets with `wrangler secret put`; (4) enable the flag in production, where no endpoint is opted in yet; (5) opt in one owned endpoint with `scripts/enable-x402.ts <id> --apply`, pay the minimum price and check the transaction; (6) announce to sellers. Watch `REFUND` logs, the unknown-settlements list and facilitator errors.

Rollback:
- Fast: `X402_ENABLED=false`. `evm` offers disappear and `usdcbase` keeps working. Claims remain in Redis.
- Worker built from `63eb4f7`: drops unknown `evm` entries with a log line, keeps `usdcbase`/`tempo`, never rewrites KV. Registering `evm` there returns 400.
- Worker older than the `payments` list: reads the `payment` mirror, which is still written.
- An authorization that is unused at rollback simply expires.

Deployment and enabling are the user's actions, not the implementer's.

Commits, if asked to commit: branch first (for example `feat/x402-base-usdc`), use the existing local git identity with no `--author` override, and **no `Co-Authored-By` trailer for Claude**. Suggested split: header stripping; facilitator client; adapter, wiring and proxy rejection handling; scripts and CLI; docs.

---

## 11. Credits design (NOT part of the first implementation)

Buyers prepay a balance with one seller and spend it per call. Credits are scoped to **one seller**, non-transferable and not redeemable by other sellers. Balances usable across sellers may raise money-transmission questions and need legal advice first. Get legal review of seller-scoped balances too (refunds, expiry, unclaimed balances).

### Prerequisite: seller authentication

Today `owner` is just the `usdcbase` recipient address, registration is unauthenticated and no owner API exists (`SECURITY.md`, residual risks). Anyone can register an endpoint naming someone else's wallet. **A wallet address therefore cannot be the credits scope.** First add a `sellerId` created by an authenticated seller (wallet signature or account login), bind endpoints to it, and leave credits unavailable on unbound endpoints.

### Money flow

Top-ups go **directly to the seller** (first x402/USDC, later cards with the seller as merchant). pimpp records the balance and does not hold funds. The unspent balance is the seller's obligation, and the buyer terms must say so.

### Ledger storage

Recommended: one SQLite-backed Cloudflare Durable Object per `sellerId:accountId`. It serializes operations for an account and gives durable transactions and alarms. Redis is suitable for replay markers but is a weak primary record for money (eviction, TTL and persistence settings); KV has no atomic update. Durable Object limits and pricing are **[unverified]** here. It needs a binding and migration in `wrangler.toml`.

```ts
type CreditAccount = { sellerId: string; accountId: string; availableAtomic: bigint; reservedAtomic: bigint; status: 'active' | 'frozen' }
type CreditHold = { id: string; endpointId: string; route: string; amountAtomic: bigint; state: 'reserved' | 'captured' | 'released'; createdAt: number; expiresAt: number }
type LedgerEntry = { id: string; at: number; kind: 'topup' | 'capture' | 'refund' | 'adjustment'; amountAtomic: bigint; source: string; externalId: string } // externalId unique
```

Amounts are atomic 6-decimal USDC units, matching route prices. Store them as TEXT or bounded integers; never as floats. Entries are append-only; balance must equal their sum minus open holds.

### Atomic operations

- `reserve(holdId, amount)`: in one transaction, require `active` and enough available balance, then move available to reserved. The same `holdId` with the same terms returns the existing state.
- `capture(holdId)`: only from `reserved`; writes one ledger entry. Repeating it is a no-op.
- `release(holdId)`: only from `reserved`; returns the amount. Repeating it is a no-op.
- `topup(externalId, amount)`: unique `externalId` makes webhook or transaction retries safe.
- An alarm resolves abandoned holds. Expiry must exceed the upstream timeout. Whether an expired hold is released (favours the buyer) or captured is an open decision.

Flow: reserve, call upstream, capture on `consume`, release on 5xx/429/network error. No refund-owed records are needed. Capture before streaming the body to the client; if capture fails, keep the hold for reconciliation instead of releasing it.

### Buyer authentication

- API key per account, shown once: `pimpp_ck_<accountId>_<32 random bytes>`. Store only a hash, compare in constant time, support rotation, revocation and optional per-key limits.
- Simple clients send `Authorization: Bearer pimpp_ck_...`. mppx treats non-Payment schemes as unpaid, so pimpp must check this key before calling the mppx handler, at the point where the legacy shim runs (`src/proxy.ts:105`). `authorization` is already stripped upstream.
- MPP clients answer a `credits` challenge. Prefer an HMAC over the challenge id made with a key-derived secret, so the raw key is not in every credential. Bind it to the stored challenge as native methods do.
- Accept `Idempotency-Key`, scoped to account, endpoint, route and body hash, to derive `holdId`. A repeat must not run the upstream twice.

### Adapter fit

```ts
export type UndeliveredPolicy = 'release' | 'refund'                  // unchanged
capture?(env: Bindings, state: PaymentRequestState): Promise<void>    // new, awaited after a deliverable upstream status, before responding
```

Credits use `undelivered: 'release'`, with `releaseClaim` calling `release`. The current `finalizeClaim` runs in `waitUntil` and swallows errors, so it is **not** suitable for capture. New entry: `{ method: 'credits', sellerId }`. Registration defaults assume every entry has a `recipient` (`src/registry.ts:243`); that needs adjusting.

x402 choices that keep this open: `evm` carries no seller-balance meaning; settlement and claim logic stay in the adapter; the settle client returns typed outcomes and can be reused for a top-up route that credits only on `settled`, with the transaction hash as `externalId`; the new `capture` phase can later support x402's `authorization` flow.

### Open credits decisions

Account creation and recovery; minimum top-up; expiry and refund policy; who can view or freeze an account; expired-hold policy; reconciliation and export; seller insolvency or closure terms.

## 12. Later phases (outline only)

1. **Hosted card top-ups**, about $10/$25/$50, on a hosted checkout page. Credit only from a verified, deduplicated webhook. Decide the merchant of record, dispute and negative-balance handling, tax and payout model. Larger top-ups avoid the poor economics of tiny card charges. Direct per-call cards with mppx `stripe.charge` stay out of scope: $0.50 minimum, and Stripe's docs describe a private preview.
2. **Spend controls and auto top-up**: per-key, per-day and per-call caps, alerts, then explicit opt-in auto top-up with a monthly ceiling.
3. **One regional rail or Whop**, chosen from seller demand, feeding the same top-up ledger. Zelle and phone payments need research into merchant APIs and confirmation signals **[unverified]**.
4. **x402 `authorization` flow** through the `capture` phase, if refunds prove painful.

## 13. Open questions for the user

1. **Settle first or after?** The plan charges before the upstream call, protecting sellers but leaving manual refunds on failure. The alternative matches x402's default and avoids refunds, but can leave sellers with unpaid work. Recommended: settle first now, revisit with the capture phase.
2. **Is CDP acceptable as the mainnet facilitator, and whose account pays?** CDP lists 1,000 free on-chain transactions a month, then $0.001 each. pimpp's minimum price is also $0.001. Options: absorb the fee or set a higher x402 minimum.
3. **Do CDP's terms allow one platform key to settle payments to many third-party sellers?** Not found in the docs read **[unverified]**; ask Coinbase before enabling it for sellers.
4. **Who resolves refund-owed and unknown-settlement records?** There is no owner API, so today only the operator can read them.
5. **Is seller login acceptable as the prerequisite for credits?** Credits should not start without it.
