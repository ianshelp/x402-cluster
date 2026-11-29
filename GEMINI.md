# x402-cluster — Project State & Persistent Memory
*Last Updated: November 25, 2026*

## 1. Product Overview & Live Endpoints
**x402-cluster** is a zero-signup serverless headless-browser web scraping, HTML-to-JSON schema extraction, and payload compliance MCP server built for AI agents on Cloudflare Workers + Browser Run.

- **GitHub Repo:** https://github.com/ianshelp/x402-cluster
- **Landing Page & Self-Serve API Keys:** https://x402-site-6gt.pages.dev
- **Live MCP Endpoint (Streamable HTTP):** `https://x402-cluster.ian-944.workers.dev/v1/mcp.json`
- **Direct Execution Endpoint:** `https://x402-cluster.ian-944.workers.dev/v1/execute`
- **Official MCP Registry ID:** `io.github.ianshelp/x402-cluster` (`v3.4.0`)
- **X / Social:** `@TheMainBrainMan`

## 2. Architecture & Exact Code Behavior (`index.js`)
- **Core Execution (`executeOperatorInference`):**
  - Launches headless Chromium via Cloudflare Browser Run, blocks heavy assets (`image`, `media`, `font`), waits for `networkidle`, and extracts cleaned DOM text (`raw_text`).
  - **Tools Supported:**
    - `preview_extract`: Free (rate-limited to 3 calls/hr per IP). Runs the *exact same* headless Chromium + LLM extraction pass as paid runs, returning real `null`s for missing/blocked fields and masking populated values with type + character length (e.g., `"<populated: string (42 chars)>"`).
    - `parse_web_schema` (and `fields` extraction): Deterministic LLM entity extraction returning a **strict flat JSON object** containing *only* the requested keys (`null` if missing; never renames keys, adds unrequested metadata keys, or nests objects).
    - `validate_compliance`: Audits JSON payloads against specified rules (or default PII/secret checks) and outputs `{ compliant, violations, checked_rules, risk_level }`.
- **Error & Billing Semantics:**
  - Navigation/fetch failures return `{ status: "fetch_error", error: "Failed to fetch URL: ..." }` or an HTTP `502` with `{ error, details }` (not billed on infra/timeout crashes).
  - Pages that return HTTP `200 OK` behind a login wall or CAPTCHA return `null` for missing schema fields (charged on paid runs since Chromium + LLM compute ran—which is why `preview_extract` exists).
- **Snapshot Caching (Live):** `preview_extract` generates a 300-second `preview_token` stored in Cloudflare Workers KV (`PREVIEW_KV`, `expirationTtl: 300`) with `{ url, schema_hash, unmasked_result, raw_text }`. Passing `preview_token` on paid extraction calls returns the unmasked pinned snapshot immediately (~20ms latency, 0 compute, `X-Preview-Cache: HIT`), eliminating snapshot drift.

## 3. Dual Payment Rails (Both Live)
1. **Standard Fiat / Prepaid API Keys (No Crypto Needed):**
   - Self-serve Stripe checkout: **$10 USD for 1,000 credits** (`$0.01–$0.05/call`), instant `sk_live_...` key delivery.
   - Verified/debited per call via `verifyAndDebitApiKey` using `Authorization: Bearer sk_live_...`.
   - Responses return `X-Credits-Charged-Cents` and `X-Credits-Remaining-Cents` headers.
2. **Crypto Micropayments (x402):**
   - HTTP `402 Payment Required` (`EIP-3009 TransferWithAuthorization`, Base Mainnet Chain ID `8453`, USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`).

## 4. Current Traction & Market Feedback (Nov 2026)
- **Live Posts:**
  - `r/aiagents` launch thread live (link in first comment).
  - Pinned launch post live on X (`@TheMainBrainMan`).
- **Key Early User Feedback (`CapMonster1` on `r/aiagents`):**
  1. **Snapshot drift (Solved):** Implemented 300s `preview_token` KV cache (`PREVIEW_KV`). The paid extraction call reuses the pinned rendered snapshot without re-rendering or re-scraping, eliminating drift and dropping paid latency to <20ms.
  2. **Payment preference (Solved):** Clarified self-serve $10 prepaid `sk_live_` API key rail on landing page, README, and responses.
  3. **Output metadata (Solved):** Implemented `include_metadata: true` across all extraction tools. Returns `{ data, meta: { resolved_url, status, block_reason, cached } }` while preserving 100% strict flat schemas by default.
  4. **Product Positioning & Rebrand (Option A):** Adopted front-facing identity **CheapScrape** ("Powered by the x402 engine") to eliminate web3 friction, target developers seeking an affordable alternative to $49/mo scraping subscriptions, and preserve existing Cloudflare Worker and Stripe webhook URLs.

## 5. Post-Thanksgiving Priorities & Roadmap
- **Rule #1 — Distribution Before Feature Creep:** Prioritize getting real builders running live `preview_extract` calls and converting to keys before disappearing into long coding sprints.
- **Brand Positioning:** Outreach and public-facing collateral standardized on **CheapScrape** (focus: $0.05/call vs. $49/mo subscriptions, zero token bloat).
- **Growth / Distribution Channels Next:**
  - Targeted posts & helpful replies in `r/MCPservers`, `r/mcp`, and `r/webscraping` (focus on threads <6 hours old about Playwright/Docker RAM bloat, LLM token bloat from raw HTML, or MCP scraping).
  - Submit & claim listings on Smithery (`smithery.yaml`), Glama, and PulseMCP.
  - Track live developer conversion from the 1-line zero-auth `curl` preview in `README.md`.
- **High-ROI Technical Upgrades (All Complete):**
  - **Done:** **Short-lived `preview_token` KV Cache (`expirationTtl: 300`):** Remote `PREVIEW_KV` created, caching unmasked DOM results and returning snapshots in <20ms with `X-Preview-Cache: HIT`.
  - **Done:** **Optional Metadata Wrapper (`include_metadata: true`):** Opt-in `{ data, meta }` wrapper with `resolved_url`, `status`, `block_reason`, and `cached`.

## 6. Working Style & Copywriting Preferences
- Keep external replies (Reddit, X, HN) **natural, grounded, and human**: normal sentence capitalization, minimal/no inline code backticks (` `) in casual comments, no em-dashes or polished AI marketing fluff, and 100% honest about what the deployed code does today.
- End every working session by updating Sections 4 & 5 of this file.