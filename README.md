# ZeroFetch

Web-to-Clean-Markdown & Structured Extraction Engine with native x402 Solana USDC micropayments.

## Run locally

Use Node 22.13 or later for built-in SQLite. Node 22 may print an experimental SQLite warning. Run `npm ci`, `npm test`, then `npm start`. The default listener is `127.0.0.1:18110`. The separate `npm run check:live` command only reads PayAI's supported schemes.

## API

| Method and path | Input | USDC | Output |
| --- | --- | ---: | --- |
| GET /v1/markdown | url query parameter | 0.002 | Markdown and size statistics |
| POST /v1/markdown | JSON `{"url":"https://example.org/"}` | 0.002 | Same as GET |
| POST /v1/extract | Same JSON | 0.005 | Full result |
| POST /v1/batch | JSON `{"urls":["https://example.org/"]}` | 0.015 | Ordered results with per-page errors, up to ten URLs |
| POST /api/try | Same JSON as extract, same-origin browser | Free | Full result |

A full result contains top-level `url`, `markdown`, `title`, `description`, `author`, `publishedAt`, `canonicalUrl`, `language`, `wordCount`, `links`, `outboundLinks` (first 50 unique links), `headings` (level and text), `tables` (rows of strings), `rawHtmlBytes`, `markdownBytes`, `estimatedRawTokens`, `estimatedMarkdownTokens`, `tokensSaved` and `savingsPct`. Token counts use bytes divided by four rounded up. Savings are estimates and floored at zero. Render extracted content as untrusted input. The engine reads static pages and does not execute scripts.

An unpaid request returns HTTP 402. Read the base64 JSON `PAYMENT-REQUIRED` header for x402 v2 or the JSON body for v1. Retry with one base64 JSON payment header, `PAYMENT-SIGNATURE` for v2 or `X-PAYMENT` for v1. Settlement precedes retrieval, so an upstream failure can occur after a charge. Inspect `PAYMENT-RESPONSE` or `X-PAYMENT-RESPONSE` before retrying. After an ambiguous settlement timeout, check the chain before creating another payment. SQLite retains payment and receipt hashes for 24 hours.

GET endpoints include `/api/health`, `/.well-known/x402`, `/.well-known/x402.json`, `/openapi.json`, `/robots.txt` and `/sitemap.xml`. The listener starts while the fee payer loads. Paid endpoints fail closed without a valid cache. Refresh runs every minute with a ten-minute maximum cache age.

## Configuration

Set `HOST`, `PORT`, `ZEROFETCH_BASE_URL` (default `https://zero.wwxx.uk`), `ZEROFETCH_PAY_TO`, `ZEROFETCH_FACILITATOR_URL`, `ZEROFETCH_DB` (default `zerofetch.sqlite`), or `ZEROFETCH_TRY_LIMIT` (default 10 per rolling hour per IP). Set the base URL to the browser origin for local previews. Trial counters live in memory for one process. Origin checks limit browser access and can be imitated by non-browser clients.

The systemd template assumes a zerofetch user and group, application files under `/opt/zerofetch`, a Node executable at `/usr/bin/node` and optional overrides in `/etc/zerofetch.env`. It enables `ZEROFETCH_TRUST_PROXY=1` for a local reverse proxy that overwrites X-Forwarded-For. Keep the backend on loopback. Supply `ZEROSSL_EMAIL`, `ZEROSSL_EAB_KID` and `ZEROSSL_EAB_HMAC` to Caddy for the supplied ZeroSSL ACME configuration.
