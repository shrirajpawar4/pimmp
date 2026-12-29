# pimpp

CLI for MPP-compatible USDC-on-Base endpoints.

Register an origin and get back a paid proxy URL:

```bash
npx tsx packages/pimpp-cli/src/cli.ts register \
  http://127.0.0.1:8787 \
  https://api.openai.com/v1 \
  --destination-wallet 0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00 \
  --template openai \
  --price 0.01 \
  --auth-header authorization="Bearer $OPENAI_API_KEY"
```

Set explicit per-route pricing with or without a template:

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

Offer extra per-call methods next to USDC on Base with `--accept x402` and/or `--accept tempo` (repeatable; requires `--destination-wallet`, which is used as the recipient). The deployment must have the method enabled (`X402_ENABLED`, `TEMPO_ENABLED`). `pimpp request` still pays with `usdcbase`.

The same built-in templates are available from the worker at `GET /templates`.

Pay a proxied endpoint:

```bash
PIMP_PRIVATE_KEY=0x... \
BASE_RPC_URL=https://mainnet.base.org \
npx pimpp request https://pimpp.fun/p/abc123/weather?q=London
```

Show the configured wallet address:

```bash
PIMP_PRIVATE_KEY=0x... npx pimpp wallet whoami
```
