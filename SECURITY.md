# Security

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub private advisories: https://github.com/shrirajpawar4/pimmp/security/advisories/new

Do not open public issues for security problems. Include reproduction steps and the affected endpoint or commit.

## Assets

- Payer funds (stablecoin transfers made against a challenge).
- Provider credentials (upstream auth headers and query secrets stored encrypted in KV, decrypted per request in the Worker).
- Provider revenue (payments must be verified, unique and bound to the request).

## Attackers considered

- A paying client trying to replay, reuse or underpay a transaction.
- A third party watching the chain trying to front-run or reuse another payer's transfer.
- A malicious provider registering an origin to reach internal services (SSRF) or to attack other tenants through shared origin state (cookies, HTML).
- An unauthenticated caller abusing registration or challenge issuance for cost or denial of service.
- A compromised or malicious RPC provider.

## Controls

| Threat | Control | Status |
| --- | --- | --- |
| Replay via txid casing | Strict txid format, lowercase normalization, atomic `SET NX` claim, legacy-key check | fixed |
| Historical or foreign Base transfer reuse | Block time must be at or after challenge issuance minus 30 s; spent markers kept >= challenge TTL + 3600 s (default 30 days); optional calldata reference (`USDC_BASE_REFERENCE_MODE=required`) | fixed / opt-in |
| Forged price | mppx HMAC-bound challenge, stored challenge re-compared to current route price | existing |
| Paying for a failed delivery | Release on network error, timeout, 5xx and 429; no receipt | fixed |
| SSRF | Origin blocklist (private, reserved, IPv6 literals, internal suffixes, wildcard DNS, self host) at registration and at proxy time | fixed |
| Cross-tenant cookies and active content | Strip `cookie`, drop `set-cookie`, `nosniff`, CSP `sandbox` | fixed |
| Header injection | Header name and value validation at registration | fixed |
| Secret leakage in logs | Logs never contain query strings or upstream URLs with queries | fixed |
| Abuse | Redis rate limits for `/register` and challenge issuance | fixed |
| Redis outage | Verification fails closed; challenge store failure returns 503 | fixed |
| Redeeming an x402 settlement again as a `usdcbase` txid (same chain and token) | `usdcbase` rejects any receipt in which USDC emitted `AuthorizationUsed`, wherever it sits among the logs. As a result, direct EIP-3009 payments (`transferWithAuthorization` or `receiveWithAuthorization`, including through a relayer) are not accepted by `usdcbase`, whether or not x402 is enabled | fixed |
| Reuse of an x402 authorization | Atomic claim on chain, token, payer and nonce before settlement | fixed |
| Charging a payer twice after an unclear settlement | Only a definite rejection gets a new 402; otherwise 409 or 503 without a challenge, and the claim is kept | fixed |
| Payment credentials reaching the upstream, or forged payment results | `payment-signature`, `x-payment`, `payment-authorization`, `sign-in-with-x` stripped from requests; `payment-required`, `payment-response`, `payment-receipt` stripped from upstream responses (`/g/*` is a passthrough and unchanged) | fixed |

Primary rate-limit control should be Cloudflare WAF rules in front of the Worker; the Redis limiter is a backstop.

## Residual risks

- **RPC trust.** Verification reads receipts from `BASE_RPC_URL`. A malicious or compromised provider can forge receipts and obtain free service. Use a reputable provider; consider a quorum.
- **Unreferenced Base payments (`off` mode).** Without the calldata reference, a transfer to the recipient for the exact amount made after a challenge was issued can be matched to that challenge, so a third party can front-run the intended payer within the challenge TTL (default 5 minutes). `required` mode removes this, but is incompatible with smart-contract and ERC-4337 wallets (the transaction target is not the USDC contract). It is recommended once clients upgrade to a version that appends the reference.
- **DNS rebinding.** A registered hostname can later resolve to a private address; Workers cannot pre-resolve DNS. The suffix blocklist is partial. Cloudflare Workers cannot reach third-party RFC1918 networks, which limits impact.
- **x402 facilitator trust.** The gateway trusts the facilitator to report settlement truthfully; a dishonest one yields free service. It sees payer, seller and the resource URL (without the query string). Junk authorizations that pass local signature checks still cost a settle call: keep WAF rate rules in front.
- **x402 resource is not signed.** The EIP-3009 signature covers amount, recipient and nonce, not `resource`. An unused authorization whose payload omits `resource` can be spent once at another endpoint of the same seller with the same price.
- **x402 unconfirmed settlements.** Recorded in `pimpp:settlements-unknown:<endpointId>` and resolved by hand. A Worker that dies between the claim and the response leaves the authorization claimed, possibly settled, with no record.
- **Unauthenticated registration.** Anyone can register an endpoint. Owner is the recipient address and is informational only. There is no update or delete API.
- **Encryption without AAD.** Anyone with KV write access can swap encrypted header/query ciphertexts between records. The format is unchanged.
- **Provider misconfiguration.** Upstream 401/403/404 responses consume the payment.

Note, 2026-12-12: tempo-usd removed (no endpoints used it).
