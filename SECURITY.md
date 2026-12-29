# Security

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub private advisories: https://github.com/shrirajpawar4/pimmp/security/advisories/new

Do not open public issues for security problems. Include reproduction steps and the affected endpoint or commit.

## Assets

- Payer funds (stablecoin transfers made against a challenge).
- Provider credentials (upstream auth headers and query secrets stored encrypted in KV, decrypted per request in the Worker).
- Provider revenue (payments must be verified, unique and bound to the request).
- Console sessions, and with them control of a seller's endpoints (the optional console API).
- Payout addresses: where a seller's revenue goes.
- The link between a Privy user id and a console account.
- Money in a wallet that Privy created for a seller.

## Attackers considered

- A paying client trying to replay, reuse or underpay a transaction.
- A third party watching the chain trying to front-run or reuse another payer's transfer.
- A malicious provider registering an origin to reach internal services (SSRF) or to attack other tenants through shared origin state (cookies, HTML).
- An unauthenticated caller abusing registration or challenge issuance for cost or denial of service.
- A compromised or malicious RPC provider.
- A website or a proxied page trying to use a signed-in seller's session, and another wallet or account trying to see or change a seller's endpoints.
- A website forging or replaying a sign-in return, or signing a seller's browser in to the attacker's account.
- Someone holding a stolen session cookie and trying to redirect payouts.

## Controls

| Threat | Control | Status |
| --- | --- | --- |
| Replay via txid casing | Strict txid format, lowercase normalization, atomic set-if-absent claim, legacy-key check | fixed |
| Historical or foreign Base transfer reuse | Block time must be at or after challenge issuance minus 30 s; spent markers kept >= challenge TTL + 3600 s (default 30 days); optional calldata reference (`USDC_BASE_REFERENCE_MODE=required`) | fixed / opt-in |
| Forged price | mppx HMAC-bound challenge, stored challenge re-compared to current route price | existing |
| Paying for a failed delivery | Release on network error, timeout, 5xx and 429; no receipt | fixed |
| SSRF | Origin blocklist (private, reserved, IPv6 literals, internal suffixes, wildcard DNS, self host) at registration and at proxy time | fixed |
| Cross-tenant cookies and active content | On `/p/*` and `/g/*`: strip `cookie`, drop `set-cookie`, `service-worker-allowed` and `clear-site-data`, add `nosniff` and CSP `sandbox` | fixed |
| Header injection | Header name and value validation at registration | fixed |
| Secret leakage in logs | Logs never contain query strings or upstream URLs with queries | fixed |
| Abuse | Per-IP rate limits in the store for `/register` and challenge issuance | fixed |
| Store outage | Verification fails closed; challenge store failure returns 503 | fixed |
| Redeeming an x402 settlement again as a `usdcbase` txid (same chain and token) | `usdcbase` rejects any receipt in which USDC emitted `AuthorizationUsed`, wherever it sits among the logs. As a result, direct EIP-3009 payments (`transferWithAuthorization` or `receiveWithAuthorization`, including through a relayer) are not accepted by `usdcbase`, whether or not x402 is enabled | fixed |
| Reuse of an x402 authorization | Atomic claim on chain, token, payer and nonce before settlement | fixed |
| Charging a payer twice after an unclear settlement | Only a definite rejection gets a new 402; otherwise 409 or 503 without a challenge, and the claim is kept | fixed |
| Payment credentials reaching the upstream, or forged payment results | `payment-signature`, `x-payment`, `payment-authorization`, `sign-in-with-x` stripped from requests; `payment-required`, `payment-response`, `payment-receipt` stripped from upstream responses (`/g/*` passes payment headers through unchanged) | fixed |

| A cheap quote buying a dearer route through the legacy `usdc-base` path | The stored challenge's route must equal the requested route | fixed |
| Old prices surviving a change | A replaced price is honoured only for `usdcbase` credentials, until the quote window closes; a failed one is answered at the current price, never with a new quote at the old one. Paused and deleted endpoints never settle Tempo or x402 | console |
| Stale or resurrected endpoint state | The store is authoritative for managed endpoints, writes are compare-and-swap, a store failure answers 503 rather than using the KV copy, delete leaves a tombstone | console |

### Console API

Off unless `PIMP_CONSOLE_ORIGIN` and `PIMP_PUBLIC_ORIGIN` are both set.

- The sign-in domain and URI come from configuration, never from the request. The server builds and stores the message; nonces are single use, consumed before verification, and expire in 5 minutes.
- Session tokens are random, stored as SHA-256, revocable and expire after 12 hours. The cookie is `__Host-`, `HttpOnly`, `Secure`, `SameSite=Strict`.
- Every request, GET included, needs the exact UI `Origin`; `null` and a missing origin are refused. Writes also need a JSON content type. CORS allows that one origin, on `/console/api` only, and never reflects or uses `*`.
- Email, Google and GitHub sign-in go through Privy. The browser sends Privy's access and identity token once; both are verified with Privy's public keys (fetched per sign-in, ES256 only), and no Privy app secret is held. Checked on both: signature, `iss`, `aud` equal to the app id (arrays refused), `sub`, expiry, issue time within 5 minutes, and that both name the same user. The access token must have a session id and no `linked_accounts`, the identity token a `linked_accounts` list, so neither can stand in for the other. The key fetch follows no redirects, times out after 10 s and reads at most 64 KiB. Tokens, user ids, session ids, emails and account ids are never logged.
- A Privy session id is accepted once (stored hashed for 31 days, longer than a Privy refresh token lives), so a refreshed, replayed or copied token cannot make another session. The exchange needs the exact UI `Origin` and a JSON body, which prevents login CSRF against this API.
- A created wallet's address is taken only from the signed identity token, only for entries Privy marks as its own Ethereum wallets. The first one is permanent for the account.
- Each Privy user id is its own account; nothing is linked by email. A sign-in always creates a new session token and ends the previous one.
- Who manages an endpoint and who is paid are stored separately; being paid gives no control, and the KV copy of an account's endpoint is never claimable by the wallet it pays.
- Changing a payout needs a sign-in less than 10 minutes old, checked before any RPC call. Zero, precompile, burn, system and token addresses are refused; contracts need confirmation.
- Moving an endpoint from a wallet to a Privy account needs that wallet's signature over a single-use message naming the endpoint, which cannot be used to sign in.
- Every endpoint and issue route checks ownership; someone else's endpoint is a 404.
- Stored keys are never returned, and changing the base URL requires entering the key again or removing it. Base URLs are SSRF-checked on create, edit and every proxied request.
- Rate limits fail closed. Refund and unclear records are moved atomically.

Primary rate-limit control should be Cloudflare WAF rules in front of the Worker; the store's limiter is a backstop.

## Residual risks

- **RPC trust.** Verification reads receipts from `BASE_RPC_URL`. A malicious or compromised provider can forge receipts and obtain free service. Use a reputable provider; consider a quorum.
- **Unreferenced Base payments (`off` mode).** Without the calldata reference, a transfer to the recipient for the exact amount made after a challenge was issued can be matched to that challenge, so a third party can front-run the intended payer within the challenge TTL (default 5 minutes). `required` mode removes this, but is incompatible with smart-contract and ERC-4337 wallets (the transaction target is not the USDC contract). It is recommended once clients upgrade to a version that appends the reference.
- **DNS rebinding.** A registered hostname can later resolve to a private address; Workers cannot pre-resolve DNS. The suffix blocklist is partial. Cloudflare Workers cannot reach third-party RFC1918 networks, which limits impact.
- **x402 facilitator trust.** The gateway trusts the facilitator to report settlement truthfully; a dishonest one yields free service. It sees payer, seller and the resource URL (without the query string). Junk authorizations that pass local signature checks still cost a settle call: keep WAF rate rules in front.
- **x402 resource is not signed.** The EIP-3009 signature covers amount, recipient and nonce, not `resource`. An unused authorization whose payload omits `resource` can be spent once at another endpoint of the same seller with the same price.
- **x402 unconfirmed settlements.** Recorded in `pimpp:settlements-unknown:<endpointId>` and resolved by hand. A Worker that dies between the claim and the response leaves the authorization claimed, possibly settled, with no record.
- **Unauthenticated registration.** Anyone can register an endpoint, naming any recipient. With the console on, the named wallet can claim that endpoint, and then controls it, including adding routes that use its stored key. Without the console the owner is informational only.
- **Scripts on the UI origin.** Any script running on the console's origin (`https://pimpp.dev`) can use the API as the signed-in seller, and could pose as the console to Privy. That site publishes articles from an external service automatically; its sanitizer and Content-Security-Policy (articles allow only same-origin scripts and connections; `/console` cannot be framed) are the defences, and the UI keeps Privy tokens in memory only, so a withdrawal needs a sign-in in that tab. Move the console to its own host before linking it publicly. Stored keys cannot be read or sent elsewhere, but during the 10 minutes after a sign-in such a script can change a payout address.
- **Smart-wallet sign-in trusts the RPC.** A malicious `BASE_RPC_URL` could sign in as any wallet, including its fresh-sign-in window, so it could change that wallet's payout addresses; stored keys still cannot be read or redirected.
- **Stolen sessions.** Without a fresh sign-in a stolen session can still pause, delete, lower prices or open more paths of an endpoint with a stored key, and point the base URL elsewhere if the key is removed or replaced.
- **What "fresh" proves.** For email, Google and GitHub it means a Privy session that began at a real login and had not been exchanged before, with a token under 5 minutes old. The provider need not have asked for a password again. It stops someone holding only a stolen pimpp cookie, not someone at the unlocked computer.
- **Privy is trusted.** It could issue a token for any user of the app, and so sign in as that seller and change a payout. Its outage stops sign-in by these methods and withdrawals; payments do not depend on it.
- **Provider accounts.** Whoever controls the email, Google or GitHub account controls its endpoints and its created wallet. Losing it means losing the console; payouts keep going to the address. There is no recovery, by pimpp or Privy, for a created wallet whose key was not exported.
- **Created wallet.** The key is split between shares that are joined only inside Privy's secure hardware for a request the user authorised; pimpp cannot move the money. Code served by the console could still trick a seller into signing. Deleting the Privy app or a user strands the money.
- **Wrong payout addresses.** One that passes the checks cannot be detected or undone, and a malicious `BASE_RPC_URL` could hide that an address is a contract.
- **Phished signatures.** A signature obtained by a look-alike site works for sign-in or for moving the endpoint it names; wallets warn when the domain does not match.
- **Challenge on failed `usdcbase` verification.** When a credential fails verification, mppx answers 500 with a `WWW-Authenticate` challenge that the gateway never stored. A client that paid that challenge would not be served. (Not sent for replaced prices or paused endpoints.)
- **Encryption without AAD.** Anyone with KV write access can swap encrypted header/query ciphertexts between records. The format is unchanged.
- **Provider misconfiguration.** Upstream 401/403/404 responses consume the payment.
- **Daily storage quota.** On the Workers Free plan the store has daily request and row limits. Unpaid traffic can use them up: at 70,000 rows written new quotes stop until 00:00 UTC (issued quotes are still honoured), and about 50,000 unpaid requests use up the 100,000 calls and stop everything, including paid retries of `usdcbase` transfers already sent. Keep WAF rate rules on `/p/*`. Other Durable Objects in the account share the limits.
- **One storage object.** All state is in a single Durable Object; while it is unreachable, payments answer 503. Removing its class or restoring it to an earlier time loses or revives replay claims.

Note, 2026-12-12: tempo-usd removed (no endpoints used it).
