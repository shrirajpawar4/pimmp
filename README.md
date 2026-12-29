# pimpp

**Turn any API into a paid API.**

PIMPP puts a paid proxy in front of an existing HTTP API.
Clients get a standard `402 Payment Required` flow, pay with a configured MPP payment method, and PIMPP forwards the request to your upstream.

The repo currently includes `usdcbase` for USDC on Base, plus two opt-in per-call offers: Tempo OUSD and [x402](#x402-offer-opt-in) USDC.

Your API stays the same.

## Why this exists

Charging for an API should not require rebuilding the API.

PIMPP is for the simple case:

- you already have an HTTP endpoint
- you want to charge per request
- you do not want to rewrite the origin
- you want agents and normal clients to use the same paid URL

## Install

```bash
npm install
```

Node 22.13 or newer.

## How one paid request works

```text
Client  ->  GET /p/abc123/weather?q=London
PIMPP   ->  402 Payment Required + payment details
Client  ->  pay with the endpoint's configured method
Client  ->  retry with payment proof
PIMPP   ->  verify payment, forward upstream
Origin  ->  200 OK
PIMPP   ->  200 OK + Payment-Receipt
```

For `usdcbase`, verification checks the submitted transaction receipt for the expected USDC transfer on Base, mined no earlier than the challenge was issued. Optionally (`USDC_BASE_REFERENCE_MODE=required`) the transfer calldata must also carry a reference derived from the challenge id.

## Payment semantics

Settlement is not delivery. PIMPP claims the transaction id atomically (`pending`) before forwarding, then decides based on what the upstream did:

| Upstream outcome | Payment | `Payment-Receipt` | `x-pimpp-payment-status` | Counter |
| --- | --- | --- | --- | --- |
| 1xx-4xx except 429 (200, 201, 301, 400, 401, 403, 404, ...) | consumed | yes | `consumed` | paid calls +1 |
| 5xx or 429 | released | no | `released` | released calls +1 |
| Network error or timeout (`PIMP_UPSTREAM_TIMEOUT_MS`, default 30000) | released | no | `released` | released calls +1 |

When a payment is released, the same credential can be resent until the challenge expires and the request will be verified again. Upstream 401/403/404 responses caused by a misconfigured provider are still consumed: this is a known limitation and the provider's responsibility. `GET /p/:id/status` reports `callCount` (paid) and `releasedCount`.

See [SECURITY.md](SECURITY.md) for the security model.

## What is included

- Cloudflare Worker proxy for paid HTTP endpoints
- `@pimpp/usdc-base` payment method for USDC on Base
- Optional Tempo OUSD charge offer (mppx `tempo`) for MPP wallets such as Visa CLI
- `pimpp` CLI for registration and `402 -> pay -> retry`
- Optional x402 v2 `exact` offer in USDC on Base (also offered as an MPP `evm` challenge), settled through a facilitator
- Replay protection in a Cloudflare Durable Object using atomic transaction-id claims, with release/consume delivery semantics
- `/g/*` gateway: a passthrough discovery proxy to services listed in the `mpp.dev` registry (it does not charge; the upstream service issues its own `402`)
- agent demo showing how to call a paid endpoint from a tool

## Payment methods

- `usdcbase` (primary): USDC transfer on Base, verified by transaction receipt. The wire id was `usdc-base` before the mppx 0.22 upgrade (mppx method ids must be `[a-z]+`); `payment.method: "usdc-base"` is still accepted on registration as a deprecated alias, and stored records with the old id are read as `usdcbase`. Clients must use the new id (`@pimpp/usdc-base` package name unchanged).
- `tempo` (optional extra offer): the standard [mppx](https://github.com/wevm/mppx) Tempo `charge` in OUSD, for MPP wallets that pay Tempo challenges, including Visa CLI. The payer sends a signed transaction (pull credential) and the gateway broadcasts and confirms it before forwarding the request.

- `evm`, registered as `x402` (optional extra offer): x402 v2 `exact` in USDC on Base, see [below](#x402-offer-opt-in). The payer signs an EIP-3009 authorization and a facilitator submits it.

All three support one-shot charges only. The former `tempo-usd` method (a custom adapter) was removed on 2026-12-12; registering `payment.method: "tempo-usd"` still returns 400. Neither Tempo nor x402 is a replacement method id: each is an additional offer on a `usdcbase` endpoint.

### Tempo charge offer (opt-in)

Off by default. Both switches must be on for an endpoint to advertise Tempo:

1. Deployment: `TEMPO_ENABLED=true` (optionally `TEMPO_NETWORK=mainnet|testnet`, default `mainnet`; `TEMPO_RPC_URL` overrides the mppx default RPC).
2. Endpoint: a `tempo` entry in `payments` (recipient optional, defaults to the first recipient in the list), or the legacy `payment.tempo` shorthand, either `true` (recipient = the usdcbase recipient) or `{ "recipient": "0x..." }`.

```json
{
  "baseUrl": "https://api.example.com/v1",
  "payments": [
    { "method": "usdcbase", "recipient": "0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00" },
    { "method": "tempo" }
  ],
  "routePricesUsdc": { "/search": "0.01" }
}
```

`payments` is a list of 1 to 8 entries with no repeated method; the order of the list is the order of the offers in the 402. For now the list must include a `usdcbase` entry (the endpoint owner is derived from it). The single `payment` object (with `payment.tempo`) still works and is equivalent to `payments: [usdcbase, tempo]`; send either `payment` or `payments`, not both. `GET /p/:id/status` keeps its `payment` object and adds a `payments` array with an `enabled` flag per entry.

Existing endpoints can opt in without re-registering (without the console API) with `scripts/enable-tempo.ts <endpointId> [recipient]` (dry run; `--apply` writes the KV record; `--disable` removes the offer). The enable scripts refuse endpoints that are managed in the console: change those there.

The 402 then carries one `WWW-Authenticate: Payment` challenge per enabled entry, in list order (with the list above, `usdcbase` first and `tempo` second). The Tempo challenge is `intent="charge"` in OUSD (`0x20c0000000000000000000006a37DA5C996874BE`, 6 decimals, same address on Tempo mainnet chain 4217 and Moderato testnet chain 42431), priced from the route's USDC price one to one. Replay protection for Tempo uses an atomic mppx store in the gateway's [storage](#storage) under the `pimpp:tempo:` key prefix; it is independent of the `spent:<txid>` markers used by `usdcbase`. `/.well-known/payment` lists the `tempo` method when enabled.

#### Tempo delivery semantics: refund-owed

The Tempo transfer is settled before the request is forwarded, so unlike `usdcbase` it cannot be released and the payer's wallet will not resend the credential:

| Upstream outcome | Payment | `Payment-Receipt` | `x-pimpp-payment-status` | Bookkeeping |
| --- | --- | --- | --- | --- |
| Anything except 5xx/429 | consumed | yes | `consumed` | paid calls +1 |
| 5xx, 429, network error or timeout | settled, **refund owed** | yes | `refund-owed` | refund record written |

For a network error or timeout the response is the usual `502 {"error":"upstream unavailable","payment":"refund-owed"}` (no retry hint); for 5xx/429 the sanitized upstream response is returned. Refund records are the endpoint owner's to settle (refund the payer from the recipient wallet). Each is a JSON entry in the stored list `pimpp:refunds:<endpointId>` (newest first, capped at 1000, no TTL) and is also logged as `REFUND`:

```json
{"at":"2026-12-13T10:00:00.000Z","challengeId":"...","route":"/search","amountAtomic":"10000","currency":"0x20c0...74BE","recipient":"0x...","payer":"0x...","reference":"0x<tx hash>","upstreamStatus":503}
```

The Tempo offer is **pull mode only** (`supportedModes: ["pull"]`): the payer signs a transaction and the gateway broadcasts it after checking the stored challenge, so funds never move for a credential the gateway would reject. Hash (push) credentials are refused. Resending a Tempo credential that already settled never delivers or refunds twice: mppx recovers the receipt, and the gateway answers `409 {"error":"payment already used","payment":"consumed"}` with `x-pimpp-payment-status: consumed` and the original receipt. Challenge `expires` equals `PIMP_CHALLENGE_TTL_SECONDS`.

Read them in the Cloudflare dashboard with the Durable Objects **Data Studio**, object name `main`:

```sql
SELECT value FROM items WHERE list = 'pimpp:refunds:<endpointId>' ORDER BY seq DESC
```

These queries use the same [daily quota](#limits) as the gateway. The owner can also read and resolve them through the [console API](#console-api) once the endpoint is in their console. Newer records also carry `chainId` and `method`.

Test the Tempo flow against Moderato testnet with `E2E_TEMPO_PRIVATE_KEY=0x... npx tsx scripts/e2e-tempo.ts <endpoint url> testnet`, and `usdcbase` (real Base USDC) with `scripts/e2e-usdc-base.ts` or `pimpp request`.

### x402 offer (opt-in)

Off by default. Both switches must be on for an endpoint to advertise x402:

1. Deployment: `X402_ENABLED=true`, with a usable facilitator (below).
2. Endpoint: an `x402` entry in `payments`. `evm` is the same method; it is stored and shown as `evm`, and listing both is rejected. The recipient is optional and defaults to the first recipient in the list.

```json
{
  "baseUrl": "https://api.example.com/v1",
  "payments": [
    { "method": "usdcbase", "recipient": "0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00" },
    { "method": "x402" }
  ],
  "routePricesUsdc": { "/search": "0.01" }
}
```

With the CLI, add `--accept x402` to `register`. Existing endpoints opt in with `scripts/enable-x402.ts <endpointId> [recipient]` (dry run; `--apply` writes the KV record; `--disable` removes the offer).

| Variable | Default | Meaning |
| --- | --- | --- |
| `X402_ENABLED` | off | Only `true` enables the offer |
| `X402_NETWORK` | `mainnet` | `mainnet` = Base (8453); `testnet` = Base Sepolia (84532) |
| `X402_FACILITATOR_URL` | per network | https only. Mainnet: `https://api.cdp.coinbase.com/platform/v2/x402`. Testnet: `https://x402.org/facilitator` |
| `CDP_API_KEY_ID`, `CDP_API_KEY_SECRET` | none | Worker secrets, required when the facilitator host is `api.cdp.coinbase.com` and sent only there. The secret is the base64 64-byte Ed25519 form (PEM/EC keys are not supported) |

An invalid x402 configuration disables only this offer and logs `CONFIG`; `usdcbase` keeps working.

**Testnet warning:** `X402_NETWORK=testnet` changes only the x402 offer. The `usdcbase` offer in the same 402 is still real USDC on Base mainnet.

#### Two wire forms

One offer is advertised twice, and either credential is accepted:

- x402 v2: the `PAYMENT-REQUIRED` header, answered with `PAYMENT-SIGNATURE`. The response carries `PAYMENT-RESPONSE`.
- MPP: an `evm` `charge` challenge in `WWW-Authenticate`, answered with `Authorization: Payment ...`.

Both carry `Payment-Receipt`. Payments are EIP-3009 authorizations signed by an externally owned account; smart-contract wallet signatures, Permit2 and x402 v1 (`X-PAYMENT`) are not supported. The requirements advertise `extra.paymentFlow: "upfront"`, so an x402 client that does not know that flow will skip the offer.

#### Delivery semantics

The gateway settles **before** it calls the upstream (there is no `/verify` step). A settled payment cannot be released:

| Outcome | Status | `x-pimpp-payment-status` | Funds |
| --- | --- | --- | --- |
| Settled, upstream answers anything except 5xx/429 | upstream status | `consumed` | moved |
| Settled, upstream 5xx, 429, network error or timeout | upstream status or 502 | `refund-owed` | moved, seller owes a refund (same `pimpp:refunds:<endpointId>` list as Tempo) |
| Facilitator rejects the payment (for example insufficient funds) | 402 | none | not moved; the authorization may be reused |
| Authorization already used | 409 `{"error":"payment already used","payment":"consumed"}` | `consumed` | at most once |
| Store unavailable, or the facilitator refuses the request | 503 with `retry-after: 5` | none | not moved |
| Facilitator cannot confirm the result | 503 `{"error":"payment settlement unconfirmed","payment":"unknown",...}`, no `retry-after` | `settlement-unknown` | **unknown; do not pay again** |

The 409 and 503 responses carry no payment challenge. Unconfirmed settlements are logged as `SETTLE` and written to the stored list `pimpp:settlements-unknown:<endpointId>` (newest first, capped at 1000, no TTL):

```json
{"at":"2026-12-29T10:00:00.000Z","amountAtomic":"10000","currency":"0x8335...2913","nonce":"0x...","payer":"0x...","recipient":"0x...","route":"/search","validBefore":"1798540000","transaction":"0x... (only if known)"}
```

To resolve one, check `authorizationState(payer, nonce)` on the USDC contract (or the transaction). If it was used, the payer was charged and not served: refund them. If it is unused after `validBefore`, nothing moved.

End-to-end test (needs a funded Base Sepolia key): `E2E_X402_PRIVATE_KEY=0x... npx tsx scripts/e2e-x402.ts <endpoint url> testnet x402` (or `native` for the MPP form). It pays once, then requires that resending the same request returns 409.

Transition: credentials answering challenges issued before the `usdc-base` to `usdcbase` rename are still accepted through `src/legacy-usdc-base.ts` (stored-challenge verification); remove it after 2027-01-31.

Supported today: `usdcbase` on Base mainnet (chain id 8453), with opt-in `tempo` and `x402` offers, all one-shot charges. Planned or not supported: MPP sessions, streaming and vouchers. Updating, pausing and deleting endpoints with wallet sign-in is in the [console API](#console-api), which is off by default.

## Register an endpoint

```bash
npx tsx packages/pimpp-cli/src/cli.ts register \
  http://127.0.0.1:8787 \
  https://api.openai.com/v1 \
  --destination-wallet 0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00 \
  --template openai \
  --price 0.01 \
  --auth-header authorization="Bearer $OPENAI_API_KEY"
```

With explicit per-route prices:

```bash
npx tsx packages/pimpp-cli/src/cli.ts register \
  http://127.0.0.1:8787 \
  https://api.github.com \
  --destination-wallet 0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00 \
  --template github-rest \
  --price 0.01 \
  --route /search/issues=0.03 \
  --auth-header authorization="Bearer $GITHUB_TOKEN"
```

PIMPP returns a paid proxy base URL plus concrete paid route URLs:

```json
{
  "id": "abc123",
  "owner": {
    "type": "wallet",
    "chainId": 8453,
    "address": "0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00"
  },
  "proxiedBaseUrl": "https://pimpp.fun/p/abc123",
  "proxiedRoutes": {
    "/chat/completions": "https://pimpp.fun/p/abc123/chat/completions",
    "/embeddings": "https://pimpp.fun/p/abc123/embeddings",
    "/responses": "https://pimpp.fun/p/abc123/responses"
  },
  "instructions": "Call one of the proxied URLs. Unpaid requests receive a 402 MPP challenge."
}
```

The `POST /register` body is now:

```json
{
  "baseUrl": "https://api.example.com/v1",
  "destinationWallet": "0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00",
  "authHeader": {
    "name": "authorization",
    "value": "Bearer secret"
  },
  "routePricesUsdc": {
    "/search": "0.01",
    "/summarize": "0.02",
    "/export": "0.05"
  }
}
```

## Client

### CLI

```bash
PIMP_PRIVATE_KEY=0x... \
BASE_RPC_URL=https://mainnet.base.org \
npx tsx packages/pimpp-cli/src/cli.ts request \
  "https://pimpp.fun/p/abc123/weather?q=London"
```

The request command also supports gateway-style POST calls with headers and a body:

```bash
PIMP_PRIVATE_KEY=0x... \
BASE_RPC_URL=https://mainnet.base.org \
npx tsx packages/pimpp-cli/src/cli.ts request \
  "http://127.0.0.1:8787/g/openai/v1/responses" \
  --method POST \
  --header content-type=application/json \
  --body '{"model":"gpt-4.1-mini","input":"Say hello"}'
```

### TypeScript

```ts
import { Mppx } from 'mppx/client'
import { usdcBaseClient } from '@pimpp/usdc-base'

const mppx = Mppx.create({
  methods: [
    usdcBaseClient({
      privateKey: process.env.PIMP_PRIVATE_KEY as `0x${string}`,
      rpcUrl: process.env.BASE_RPC_URL,
    }),
  ],
  polyfill: false,
})

const response = await mppx.fetch('https://pimpp.fun/p/abc123/weather?q=London')
console.log(await response.text())
```

## Server

Worker routes:

- `/.well-known/payment`
- `GET /templates`
- `POST /register`
- `GET /gateway/services`
- `GET /gateway/services/llms.txt`
- `ALL /g/:serviceId/*`
- `GET /p/:id/status`
- `ALL /p/:id/*`
- `/console/api/*` (only when the [console](#console-api) is configured; 404 otherwise)

`GET /` returns a small service description:

```json
{
  "name": "pimpp",
  "description": "Transparent MPP payment proxy for HTTP APIs."
}
```

`GET /templates` returns the built-in registration presets:

```json
{
  "templates": [
    {
      "id": "openai",
      "label": "OpenAI-Compatible Proxy",
      "baseUrlExample": "https://api.openai.com/v1",
      "authHeaderName": "authorization",
      "routes": ["/chat/completions", "/embeddings", "/responses"]
    },
    {
      "id": "github-rest",
      "label": "GitHub REST Proxy",
      "baseUrlExample": "https://api.github.com",
      "authHeaderName": "authorization",
      "routes": ["/user", "/search/issues", "/search/repositories"]
    }
  ]
}
```

### Endpoint states

| Status | `/p/:id/*` | `GET /p/:id/status` |
| --- | --- | --- |
| Active | as described above | unchanged |
| Paused | 503 `{"error":"endpoint paused"}`, no payment challenge | adds `"status":"paused"` |
| Deleted | 410 `{"error":"endpoint deleted"}`, no payment challenge | 410 |
| Store unavailable | 503 `{"error":"payment service temporarily unavailable"}` with `retry-after: 5` | answered from KV with `callCountPartial` |

A `usdcbase` buyer pays on chain before retrying, so after a price change, pause or delete a `usdcbase` credential quoted before the change is still honoured until that quote expires (`PIMP_CHALLENGE_TTL_SECONDS`, plus up to a minute). Tempo and x402 credentials that have not settled are refused without settling.

## Console API

A browser API for sellers: sign-in with a wallet, or with email, Google or GitHub through Privy, endpoint create, edit, pause and delete, payout address, payment history, earnings, refunds owed and unclear payments. The UI is a separate site (the landing repo); this Worker serves no pages. The contract is Appendix A of [docs/plans/seller-console.md](docs/plans/seller-console.md), with the additions in Appendix A of [docs/plans/console-accounts.md](docs/plans/console-accounts.md) and, for sign-in and the created wallet, of [docs/plans/console-privy.md](docs/plans/console-privy.md).

It is **off** unless both variables are set to exact origins (`https`, or `http` on `localhost` / `127.0.0.1`):

| Variable | Production value | Role |
| --- | --- | --- |
| `PIMP_CONSOLE_ORIGIN` | `https://pimpp.dev` | The **UI's** origin: the only origin CORS allows, the only accepted `Origin` header, and the sign-in (EIP-4361) domain and URI |
| `PIMP_PUBLIC_ORIGIN` | `https://api.pimpp.dev` | **This API's** origin: builds paid URLs, and recognises paid URLs when an endpoint is added |

The two must be on the same site (same registrable domain and scheme), or the browser will not send the session cookie; this is not checked in code. If only one is set, or one is invalid, the console stays off and `CONFIG` is logged. Set them with `wrangler secret put`: they are not secret, but secrets survive `wrangler deploy` and dashboard variables do not.

### Sign-in methods

Wallet sign-in is always offered. Email, Google and GitHub are offered through [Privy](https://privy.io) when its app id is set.

| Setting | Value | Effect |
| --- | --- | --- |
| `PIMP_PRIVY_APP_ID` | Privy app id, public | Unset: Privy sign-in is off. Must match `^[a-z0-9]{10,64}$`; otherwise it is off and `CONFIG` logs the name of the setting |
| `PIMP_PRIVY_SIGNUP` | `off`, or unset | `off`: existing accounts sign in, new ones are refused |

There is no setting for Privy's address: it would be a sign-in bypass. No Privy app secret is used.

The browser signs in with Privy and sends Privy's access and identity token to `POST /auth/privy` once. Both are checked against Privy's public keys (ES256; issuer, audience, expiry, issue time under 5 minutes old, same user), and the answer is the usual pimpp session cookie. Each Privy session id is accepted once, so a refreshed, replayed or copied token cannot make another session.

**One Privy user, one account.** The Privy user id is the identity; nothing is merged or linked by email on this side. Email, Google and GitHub sign-ins normally make separate Privy users, so separate pimpp accounts and wallets. If Privy joins a method to an existing user, that method opens the same account. A wallet is always a separate account. Signing in another way shows a different, usually empty, account; sign out and use the original one.

Wallet sign-in works for ordinary wallets, and for smart-contract wallets already deployed on Base (checked through `BASE_RPC_URL`). Sessions last 12 hours.

### Created wallet

A Privy account can have an ordinary Base wallet that Privy makes for it. The UI asks Privy to make it; this Worker learns its address only from the signed identity token, never from the browser, and remembers the first one for good. If a later token does not list it, the account is treated as having no wallet and `CONSOLE` logs `created wallet missing`.

**Who controls it.** The seller. The key is split in two encrypted shares and joined only inside Privy's secure hardware for a request the signed-in user authorised. pimpp holds no share, no secret and no signing right; Privy states it cannot move funds alone. Whoever controls the seller's email, Google or GitHub account controls the wallet, and whoever can change the console's code could trick a seller into signing.

Withdrawals go from the browser to Privy and never through this Worker. The network fee is taken in USDC from the wallet (Privy's "user pays" mode), so the seller needs no ETH; a balance smaller than the fee cannot leave this way. `GET /wallet` shows the USDC balance and `POST /wallet/check` checks a destination address. The wallet takes USDC on Base only, so an endpoint paid to it cannot offer `tempo`.

Payments go straight to the address on Base and do not depend on Privy. With Privy down, email, Google and GitHub sign-in and withdrawals stop. A seller who loses the email or provider account has no recovery, by us or by Privy, unless the key was exported before. **Never delete the Privy app or its users while a created wallet may hold money.**

### Who can manage an endpoint

An endpoint has an **owner**, who manages it, and a **payout address**, which is paid. They are stored separately.

- An endpoint made in the console is owned by the account that made it. A wallet account is paid to that wallet, and a Privy account to its created wallet, unless another address is entered; a Privy account without a created wallet must enter one. **Being paid does not give control.**
- An endpoint made with the CLI or `/register` exists only in KV until someone manages it, and **naming a wallet as `destinationWallet` (or the `usdcbase` recipient) lets that wallet claim it**, including changing routes and prices that use the stored API key. It is not listed automatically; the seller adds it by id or paid URL while signed in with that wallet. From then on only its owner manages it.
- A Privy account takes over one endpoint at a time by signing a message with the wallet that manages it. The message names that endpoint. There is no standing wallet link and no move out of a Privy account.

### Payout address

It must be a `0x` address on Base (mixed case needs a valid checksum). Zero, precompile, burn, Base system and token contract addresses are always refused. A contract on Base, or an address that could not be checked, needs an explicit confirmation; an EIP-7702 delegated account does not.

The account's own wallet or created wallet needs no confirmation. Changing it needs a sign-in less than 10 minutes old, and sets the recipient of every payment method. A `usdcbase` quote already issued stays payable to the old address until it expires (the same window and limit of five changes as for prices). Tempo and x402 payments that have not settled are refused without moving money and get a new quote at the new address. Refunds owed and unclear payments keep the recipient they recorded.

Refunds are manual: the seller sends the funds from their own wallet and then marks the record resolved.

### Stored keys

For console-managed endpoints the [store](#storage) is authoritative and KV holds a copy. The copy never holds an account id.

| Key | Content |
| --- | --- |
| `pimpp:endpoint:<id>` | managed record, or a tombstone without secrets |
| `pimpp:endpoint-drain:<id>` | last record of a deleted endpoint, briefly, for payments in flight |
| `pimpp:owner:<owner>:endpoints` | endpoint ids of a wallet or account (at most 100) |
| `pimpp:identity:privy:<did>` | the account id of a Privy user; no expiry |
| `pimpp:account-wallet:<acct>` | the address of the account's first created wallet; no expiry |
| `pimpp:console:nonce:*`, `:move:*`, `:privy-used:*` (SHA-256 of a used Privy session id, 31 days), `:session:*`, `:epoch:*` | sign-in and move state; sessions are stored hashed |
| `pimpp:payments:<id>` | last 500 payments (written even with the console off) |
| `pimpp:earnings:<id>` | delivered totals per chain and token (written even with the console off) |
| `calls_refund_owed:<id>` | settled but undelivered calls |
| `pimpp:resolved:<id>` | resolved refunds and unclear payments, last 1000 |

Payment records and earnings are bookkeeping, not a ledger: a Worker that dies mid-request can miss one.

The identity and account-wallet rows are the only personal data stored: a Privy user id and a wallet address. No email, name, avatar, login or token. To erase a person, delete their endpoints, then delete the rows `pimpp:identity:privy:<did>` and `pimpp:account-wallet:<acct>` in Data Studio. Delete the user in Privy only after their created wallet is empty.

### Local development

Run the Worker and the UI, both on `localhost` (mixing it with `127.0.0.1` breaks the cookie), no external store is needed (`npm run dev` keeps the Durable Object on disk under `.wrangler/`):

```bash
PIMP_CONSOLE_ORIGIN=http://localhost:5173   # the UI dev server
PIMP_PUBLIC_ORIGIN=http://localhost:8787    # npm run dev
```

With `curl`, send `Origin: http://localhost:5173` on every call. The cookie behaviour was checked in Chrome; Firefox and Safari are untested, and Safari may refuse a `Secure` cookie over `http`.

### Release order

1. This Worker, with no Privy setting. Check `/p`, `/register`, `/console/api/config` and a wallet sign-in. The earlier UI keeps working as wallet-only.
2. The new UI.
3. Set `PIMP_PRIVY_APP_ID`. Then, with your own accounts: sign in by all three methods, create an endpoint, receive a cent-sized payment, withdraw it, export the key and change a payout. Only then invite anyone.

To switch the console off, turn the links off, then remove either origin variable; paid URLs keep working. Later releases deploy the backend first for additions.

The console stays at `pimpp.dev/console` while it is not linked publicly; move it to `console.pimpp.dev` before linking it (see [Scripts on the UI origin](SECURITY.md)).

### Setting up Privy

Menu names may differ slightly.

1. Create an account at `dashboard.privy.io` and an app for production. Make a second app for local trials, with `http://localhost:5173` as its origin.
2. **Login methods**: turn on Email, Google and GitHub. Leave SMS, wallets, passkeys and everything else off. Google and GitHub work at once on Privy's shared credentials, and their consent screen then does not carry the name PIMPP. Own credentials can be entered later on the same page (redirect `https://auth.privy.io/api/v1/oauth/callback`), with no code change.
3. **Authentication > Advanced**: turn on *Return user data in an identity token*. Leave token lifetimes at their defaults (refresh 30 days or less). Leave *Login method transfer* and HttpOnly cookies off: a transfer deletes the other user and strands its wallet.
4. **App settings > Domains**: allowed origin `https://pimpp.dev` only. **Advanced**: allowed OAuth redirect URL, exactly `https://pimpp.dev/console`.
5. **Wallets**: Ethereum, user-owned, with TEE execution. Leave automatic creation off: the console asks for the wallet itself. Allow key export if there is a switch.
6. **Fee sponsorship**: turn *Sponsor gas fees* **off**, then under *Custom gas payment tokens* add **Base, USDC** and save. Leave swap fee sponsorship off.
7. **Security**: MFA on the Privy dashboard account. Leave CAPTCHA off: it needs another script source. Do not copy the app secret anywhere.
8. Copy the **app id**. It is public. After both deploys, run this and paste it at the prompt:

```bash
npx wrangler secret put PIMP_PRIVY_APP_ID --name pimpp
```

Set the same value as `VITE_PRIVY_APP_ID` in the Vercel project before deploying the UI (it serves the emergency wallet page). Delete any `PIMP_GOOGLE_*` or `PIMP_GITHUB_*` setting that exists. It is worth telling Privy, through its developer Slack, that the console uses `@privy-io/js-sdk-core` directly; Privy asks for that.

Privy is free below 500 monthly active users; at 500 new people cannot sign up until the plan changes. Withdrawals cost the app owner nothing in "user pays" mode.

### Rollback

From the first created wallet on, sellers must be able to reach it.

- To stop growth, first choice: `npx wrangler secret put PIMP_PRIVY_SIGNUP --name pimpp`, value `off`. Everyone already in keeps access.
- Unsetting the app id, or rolling this Worker back, ends console access for Privy sellers (open sessions last up to 12 hours after unsetting). Paid URLs keep selling and paying. The UI's emergency page `/console#/wallet-exit` still opens their wallet, because it talks only to Privy.
- Never roll the UI back past the version with that page, and never delete the Privy app. Fix forward.
- The previous Worker reads a Privy session record as an ordinary account.
- `wrangler rollback` cannot go past the version that created the Durable Object class. Losing the object would also lose the identity rows, and with them access to account endpoints.

**Rollback warning:** a Worker from before the Durable Object reads only KV. Managed endpoints keep their last copied settings and deleted ones stay deleted, but **paused endpoints become live**. Before rolling back that far, list paused endpoints and delete them or warn their sellers.

## Storage

Challenges, replay markers, counters, console state and managed endpoint documents live in one SQLite-backed Durable Object (class `PimppStore`, binding `STORE`, object name `main`). Each call from the Worker runs a small batch of commands as one transaction, so claims are atomic. Nothing is retried: after a failed call the gateway fails closed, and a claim that did commit keeps blocking reuse. Reads ignore expired rows; an alarm deletes them later.

The object is created near eastern North America (`locationHint: 'enam'`) and every call is a round trip to it. A paid `usdcbase` retry makes 4 calls before the upstream is called. It is a single point of failure.

### Limits

The Workers Free plan allows, per day (UTC): 100,000 Durable Object requests (each call and each alarm), 5,000,000 rows read and 100,000 rows written (deletes and alarm writes count), with 5 GB stored. On the Free plan exceeding a limit gives errors, not charges; on Workers Paid, usage above the included amounts is billed. KV and the Worker have their own limits: 100,000 KV reads, 1,000 KV writes (so 1,000 registrations) and 100,000 Worker requests a day.

Once the row quota is gone the object cannot start until 00:00 UTC, and a `usdcbase` buyer pays on chain before retrying. So from 70,000 rows written in a day the store refuses work for unpaid, anonymous callers (new challenges, anonymous rate limits, sign-in nonces) with 503. Claims, deliveries, refunds, pause and delete continue on the remaining 30,000. The counter is approximate.

| Flow | Calls | Rows written | Deleted later |
| --- | --- | --- | --- |
| Unknown `/p/:id` | 1 | 0 | 0 |
| Unpaid 402 with n offers | 2 | 1 + n | 1 + n |
| Refused by a rate limit | 2 on `/p`, 1 on `/register` | 0 | 0 |
| `usdcbase` paid retry, delivered | 7 (4 before the upstream) | 5 | 1 |
| `usdcbase`, released | 6 | 3 | 0 |
| x402 header, delivered | 4 (native `evm`: 5) | 4 | 1 |
| Tempo (pull), delivered | 9 (5 of them mppx's replay calls) | 5 (2 of them mppx's) | 2 |
| `/register` | 1 | 1 | 1 |
| `/p/:id/status` | 2 | 0 | 0 |
| Console sign-in (challenge + verify) | 2 + 4 | 2 + 3 | 2 |
| Console read | 4 | 1 | 1 |
| Privy sign-in | 6 (reauth 7) | 4 to 5 | 2 to 3 |

The first delivered payment of an endpoint writes 1 row more, a delivery writes 1 more once the endpoint's 500 payment records are full, and the daily counter adds about 4%. A full `usdcbase` sale (402 plus paid retry) is about 9 calls and 10 rows, so the Free plan carries roughly **9,000 sales a day**.

- One client at the default 120 challenges a minute can reach the reserve in several hours. New sales then stop until 00:00 UTC; quotes already issued are still honoured. Lower `PIMP_CHALLENGE_RATE_LIMIT_PER_MIN` or add a Cloudflare WAF rate rule on `/p/*`.
- A Privy sign-in with a token that fails its checks writes nothing but the rate limit (1 call), at most 20 a minute per IP. 1,000 Privy sign-ins a day use about 6% of the calls and 5% of the rows; each leaves one replay marker for 31 days. Add the WAF rate rule to `/console/api/auth/*` too.
- Calls cannot be reserved: about 50,000 unpaid requests a day use up the 100,000 calls and stop everything until 00:00 UTC.
- Other Durable Objects in the same account share these limits, and the counter does not see them.
- Console list counts read up to 1,000 rows per list. Only real failed payments fill those lists.

### Release and rollback

The class is created by the `v1` migration in `wrangler.toml`. Migrations need `wrangler deploy`; `wrangler versions upload` and gradual deployments do not apply them. Every deploy restarts the object, and calls in flight may answer 503.

- `wrangler rollback` cannot go back past the version that created the class. To undo a later change, roll back to any version after it, or fix forward.
- Do not deploy a revert that removes `worker.ts`, the binding or the migration.
- Never add a `deleted_classes` migration: it erases endpoint documents, tombstones and replay markers, and without the markers a payment could be used twice while its quote is open.
- Restoring the object to an earlier point in time also brings back old claims and pauses. Do it only with payments stopped, and wait at least the challenge TTL plus one hour before resuming.

## Agent use

The model should not reason about the payment flow directly.

The clean pattern is:

1. make the PIMPP URL a tool
2. let the tool call the paid endpoint
3. let `mppx` handle `402 -> pay -> retry`
4. return only the upstream result to the model

Runnable demo:

```bash
PIMP_PRIVATE_KEY=0x... \
BASE_RPC_URL=https://mainnet.base.org \
npx tsx examples/agent-tool-demo.ts \
  "http://127.0.0.1:8787/p/<id>/tools/weather" \
  "What is the weather in London"
```

The installable Codex skill for the gateway lives in `skills/pimpp`.
Distribution details are documented in [docs/skill-install.md](docs/skill-install.md).

## Local development

### Env

Copy `.env.example` and fill in:

```bash
cp .env.example .env
```

Core values:

```bash
PIMP_SECRET=                         # required
PIMP_DATA_KEY=                       # required, base64-encoded 32-byte key
BASE_RPC_URL=                        # required for usdcbase verification
PIMP_DESTINATION_WALLET=             # legacy/local fallback for old endpoint records
PIMP_PRIVATE_KEY=
```

Challenge and replay state live in a Durable Object declared in `wrangler.toml`; there is no store to configure. A personal `wrangler.local.toml` needs the same `main`, `[[durable_objects.bindings]]` and `[[migrations]]` entries.

The Worker needs the `nodejs_compat` compatibility flag (set in `wrangler.toml`; add it to any local `wrangler.local.toml` too) because mppx imports `node:util`.

`PIMP_SECRET` should be at least 32 bytes (`openssl rand -base64 32`); mppx requires that for the challenge HMAC key. Shorter secrets still work: they are stretched with SHA-256 (challenge ids differ from those issued before the stretch).

Optional Worker configuration and defaults:

```bash
PIMP_CHALLENGE_TTL_SECONDS=300
PIMP_SPENT_TTL_SECONDS=2592000        # 30 days; never below challenge TTL + 3600
PIMP_UPSTREAM_TIMEOUT_MS=30000
USDC_BASE_REFERENCE_MODE=off          # off | required (calldata reference, EOA wallets only)
PIMP_REGISTER_RATE_LIMIT_PER_MIN=10
PIMP_CHALLENGE_RATE_LIMIT_PER_MIN=120
MPP_REGISTRY_URL=https://mpp.dev/api/services
GATEWAY_CACHE_KEY=gateway:services:v1
GATEWAY_CACHE_TTL_SECONDS=3600
PIMP_ENDPOINT_ID_LENGTH=10
PIMP_MIN_PRICE_USDC=0.001
PIMP_MAX_PRICE_USDC=100
PIMP_SERVICE_NAME=pimpp
PIMP_SERVICE_DESCRIPTION=Transparent MPP payment proxy for HTTP APIs with pluggable payment methods.
PIMP_REGISTER_INSTRUCTIONS=Call one of the proxied URLs. Unpaid requests receive a 402 MPP challenge.
PIMP_CONSOLE_ORIGIN=                  # console UI origin; the console API is off unless this and the next are set
PIMP_PUBLIC_ORIGIN=                   # this API's origin, used to build paid URLs
USDC_CONFIRMATION_POLL_INTERVAL_MS=1000
USDC_CONFIRMATION_POLL_ATTEMPTS=10
USDC_CONFIRMATION_BLOCKS=1
TEMPO_ENABLED=false                   # "true" advertises the Tempo charge on endpoints with a tempo entry
TEMPO_NETWORK=mainnet                 # mainnet (chain 4217) | testnet (chain 42431)
TEMPO_RPC_URL=                        # optional; defaults to the mppx Tempo RPCs
X402_ENABLED=false                    # "true" advertises the x402 offer on endpoints with an x402 entry
X402_NETWORK=mainnet                  # mainnet (Base) | testnet (Base Sepolia)
X402_FACILITATOR_URL=                 # optional https URL; defaults per network
CDP_API_KEY_ID=                       # secret; required for the Coinbase facilitator
CDP_API_KEY_SECRET=                   # secret; base64 Ed25519 key
```

TTL and polling values must be positive integers. Challenge state, replay prevention, paid-call counters and rate limits use the Durable Object; replay prevention depends on the atomic set-if-absent claim for `spent:<txid>` (txids are lowercased first).

`USDC_BASE_REFERENCE_MODE=required` makes new `usdcbase` challenges carry `referenceStrategy: "calldata-suffix-keccak256"`; the client must append `keccak256(challengeId)` to the USDC `transfer` calldata. It is incompatible with smart-contract / ERC-4337 wallets (the transaction `to` is not the USDC contract). Challenges issued before a mode change are rejected after it.

`PIMP_ENDPOINT_ID_LENGTH` must be between 6 and 64. `PIMP_MIN_PRICE_USDC` and `PIMP_MAX_PRICE_USDC` set registration price policy and must be positive decimal USDC values.

`USDC_BASE_ADDRESS`, `USDC_BASE_CHAIN_ID`, `USDC_DECIMALS`, and private-origin blocking rules are intentionally not environment-configurable because they are protocol and security invariants.

Generate local values:

```bash
openssl rand -hex 32
openssl rand -base64 32
```

### Run

```bash
npm run dev
```

### CI/CD

GitHub Actions runs typecheck, tests and a `wrangler deploy --dry-run` bundle check on pull requests and pushes to `main`.
Pushes to `main` deploy the Worker after checks pass. The deploy job first reports (by name only) which required secrets are missing.

Set these GitHub repository secrets before enabling deploys:

```bash
CLOUDFLARE_ACCOUNT_ID=              # Cloudflare account id
CLOUDFLARE_API_TOKEN=               # needs Workers Scripts:Edit, Workers KV Storage:Edit, Account Settings:Read
ENDPOINTS_KV_NAMESPACE_ID=          # production ENDPOINTS KV namespace id
GATEWAY_CACHE_KV_NAMESPACE_ID=      # production GATEWAY_CACHE KV namespace id
```

Runtime Worker secrets still need to exist in Cloudflare before the deployed Worker can handle traffic:

```bash
wrangler secret put PIMP_SECRET
wrangler secret put PIMP_DATA_KEY
wrangler secret put BASE_RPC_URL
```

`PIMP_DESTINATION_WALLET` is only a legacy/local fallback for old endpoint records. New registrations must pass `destinationWallet` or structured `payment.recipient`.

### Checks

```bash
npm run typecheck
npm test
```

## Architecture

```text
src/
  worker.ts         Worker entry: the app plus the Durable Object class
  index.ts          HTTP app and routes
  store.ts          storage commands, run inside the Durable Object
  proxy.ts          402, verify, forward flow
  registry.ts       endpoint registration and validation
  payment.ts        payment challenge and verification helpers
  replay.ts         replay protection
  console/          seller console API: sign-in, endpoints, payout checks, refunds
  payments/
    usdc-base.ts    pimpp adapter for USDC on Base
    tempo.ts        pimpp adapter for the Tempo charge
    evm.ts          pimpp adapter for x402 on Base
    x402-facilitator.ts  facilitator client and settlement classification
packages/
  pimpp-cli/        CLI for register, request, wallet whoami
  usdc-base/        USDC-on-Base payment method for mppx
examples/
  agent-tool-demo.ts
```

## Current scope

- one-shot charge flow
- USDC-on-Base support (`usdcbase`, and opt-in x402)
- no sessions yet
- no streaming yet
- exact-path route pricing for registered paths
- upstreams must be internet reachable

## Security notes

Full model: [SECURITY.md](SECURITY.md).

- upstream auth data is encrypted before storage
- payment transaction ids are lowercased and atomically claimed after verification to prevent replay
- Base transfers must be mined after the challenge was issued (and optionally carry a calldata reference)
- `Authorization`, cookies, `cf-*`, spoofable forwarding headers and hop-by-hop headers are stripped before forwarding upstream; upstream `Set-Cookie` is dropped and responses get `nosniff` plus `Content-Security-Policy: sandbox`
- localhost, private, reserved, IPv6-literal, single-label and wildcard-DNS origins are blocked at registration and again at proxy time
- registration and challenge issuance are rate limited per IP via the store (also add Cloudflare WAF rate limiting)
- logs never contain query-string values

## License

MIT
