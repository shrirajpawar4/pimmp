# SEO audit: pimpp.dev (landing site)

Site repository: `/Users/shree/projects/pimmp-landing` (Vite + React 19 SPA on Vercel). All measurements were taken with `curl` on 2026-12-10. No Lighthouse or Core Web Vitals lab run was performed (no Lighthouse available without installing a new dependency), and no field data was available.

## Measured facts (before changes)

| Check | Result |
| --- | --- |
| `https://pimpp.dev/` | 200 (apex is the primary host) |
| `https://www.pimpp.dev/*` | 308 permanent redirect to `https://pimpp.dev/*` |
| `http://pimpp.dev/` | 308 to `https://pimpp.dev/` |
| `http://www.pimpp.dev/` | 308 to `https://www.pimpp.dev/`, then 308 to apex (2 hops) |
| `https://pimpp.dev/robots.txt` | 404 (no `robots.txt`, so no `Sitemap:` line) |
| `https://pimpp.dev/sitemap.xml` | 200, one URL, `lastmod` 2026-07-05 |
| `https://pimpp.dev/llms.txt` | 200 |
| `og:image` / `twitter:image` | `/og-image.svg` (SVG is not rendered by X, Facebook, LinkedIn or Slack) |
| Rendered content | Client-rendered React; only a short `<noscript>` block was static |
| Structured data | One `SoftwareApplication` block |
| On-site docs | None; all docs links pointed to GitHub |
| API Worker | `https://api.pimpp.dev` serves `/.well-known/payment` (200). The landing host does not serve it (it redirects to apex then 404s), which is expected |

Note on the implementation plan: it was written when `www.pimpp.dev` was the primary host (apex 307 to www). The live configuration has since been inverted (apex primary, www 308 to apex). The canonical host was therefore kept as `https://pimpp.dev/`, which is the URL that is actually served with 200, instead of switching to `www`. No Vercel change is needed for canonicalization.

## Changes made

1. Canonical, `og:url`, sitemap, JSON-LD and `llms.txt` URLs all use `https://pimpp.dev/` (already correct against live behavior).
2. Added `public/robots.txt` (`Allow: /` plus `Sitemap: https://pimpp.dev/sitemap.xml`). It had returned 404.
3. Added a 1200x630 PNG `public/og-image.png` rendered from `og-image.svg` with macOS `qlmanage`/`sips` (no dependency added); `og:image`, `twitter:image` now point to it with `og:image:width/height`, `og:site_name`, `twitter:image:alt`. The SVG is kept.
4. JSON-LD is now an `@graph`: `WebSite`, `Organization` (logo `favicon-512.png`, `sameAs` GitHub), `SoftwareApplication` (kept fields, `offers` price 0 because the MIT-licensed software is free, `license`, `isAccessibleForFree`). No ratings or reviews. The block parses as JSON.
5. A semantic static fallback (H1, positioning sentence, how-it-works steps, payment rails, links) now lives inside `<div id="root">`; React's `createRoot` replaces it on mount, so it matches the rendered hero text and gives crawlers and no-JS users real HTML. The old `<noscript>` block was removed.
6. Four static docs pages under `public/docs/` (`/docs`, `/docs/how-it-works`, `/docs/integrate`, `/docs/payment-methods`) with unique `<title>` and description, canonical, OG tags, one H1, `BreadcrumbList` JSON-LD, shared inline dark CSS, no external scripts or fonts. `vercel.json` sets `cleanUrls: true` and `trailingSlash: false`. All are in `sitemap.xml` with `lastmod` 2026-12-10, and Header/Footer link `/docs` (`content.ts` `docsUrl`).
7. Removed `meta keywords` (ignored by Google).
8. `llms.txt` corrected: `/g/*` is a passthrough that does not charge; the upstream service issues the 402. The paid-proxy flow is described using `/p/<id>/...`.
9. `tsconfig.app.tsbuildinfo` added to `.gitignore` (the file is still tracked; untracking it needs `git rm --cached`, a git operation that was not run).

## Metadata per page

| URL | Title | Notes |
| --- | --- | --- |
| `/` | PIMPP \| Paid API Gateway for AI Agents | SPA with static fallback |
| `/docs` | PIMPP Docs \| HTTP 402 payments for APIs | index |
| `/docs/how-it-works` | How PIMPP works \| HTTP 402 payment lifecycle | lifecycle, consumed vs released |
| `/docs/integrate` | Integrate PIMPP \| Register a paid API endpoint | register, call, error table |
| `/docs/payment-methods` | PIMPP payment methods \| USDC on Base | verification rules, supported vs not |

## Content strategy and gaps

The brief with target queries was not available to this pass; the mapping below uses queries inferred from the product.

| Target query | Page | Status |
| --- | --- | --- |
| http 402 payment required api / pay per request api | `/docs/how-it-works` | built |
| paid api for ai agents / machine payments | `/`, `/docs` | built |
| monetize an api with usdc / per-request api pricing | `/docs/integrate` | built |
| usdc on base api payments | `/docs/payment-methods` | built |
| What is MPP (machine payments protocol) | none | recommended, not built |
| x402 vs MPP comparison | none | recommended, not built: only publish with verifiable, cited facts about both protocols |
| Per-service guides (OpenAI, Exa, ...) | none | future work; depends on the live registry |

The home page links to the docs from Header and Footer; docs pages link to each other and back home.

## Core Web Vitals and performance

- Not measured: no lab (Lighthouse) or field (CrUX) data was collected.
- Measured: production bundle (`tsc -b && vite build`) before: JS 369.30 kB (115.44 kB gzip), CSS 14.69 kB (3.80 kB gzip). After switching all components to `LazyMotion` with `domAnimation` and `m.*` components: JS 321.31 kB (101.34 kB gzip), CSS unchanged.
- Remaining risks: the hero is animated on mount (LCP/CLS should be checked in Lighthouse); fonts named in Tailwind (`Inter`, `Bricolage Grotesque`, `IBM Plex Mono`) are not self-hosted or preloaded in `index.html`, so the fallback fonts are used unless loaded elsewhere.

## GitHub repository metadata (manual, not changed)

- Description: "Transparent MPP payment proxy for HTTP APIs using USDC on Base stablecoins."
- Website: `https://pimpp.dev`
- Topics: `mpp`, `http-402`, `machine-payments`, `usdc`, `base`, `ai-agents`, `cloudflare-workers`, `api-monetization`

## Manual actions

- Deploy the landing site; then submit `https://pimpp.dev/sitemap.xml` in Search Console and request indexing for the new docs URLs.
- Publish the docs after the gateway changes are deployed: they describe the new release/consume semantics and `x-pimpp-payment-status` header.
- Run Lighthouse on the deployed site and record real numbers.
- Update the GitHub repository description, website and topics.
- Optionally `git rm --cached tsconfig.app.tsbuildinfo`.

Note, 2026-12-12: tempo-usd removed (no endpoints used it).
