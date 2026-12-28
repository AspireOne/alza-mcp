# Changelog

## 0.2.0

- Replace the legacy tools with paginated product and review research, category facets, full product sections, and explicit partial/error results.
- Add persistent account-separated browser profiles, verified offline session import, and bounded FlareSolverr/Byparr recovery.
- Add authenticated Streamable HTTP, Docker/Coolify deployment files, and live traversal/soak validation.
- Breaking: require Node.js 24; remove pickup tools, locale switching, live CDP attachment, product resources and shopping prompts. Browser installation is now explicit.


All notable changes to this project will be documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- `ALZA_BACKEND=api` reads Alza through its Android-app API instead of a browser: calls take 0.1–1 s instead of 4–20 s, without Chromium. You sign in by opening a link that the assistant shows in the chat, without stopping the server. The browser backend stays the default, and API failures that suggest an Alza-side change tell you to switch back.
- On the API backend, variants link every option to its product ID, including condition alternatives and product lines; categories expose all facets; text search accepts manufacturer filters.
- Every tool advertises a typed output schema, and every input property has a description.

### Changed
- Tool descriptions lead with what each tool does. Authentication guidance lives only on the `auth` parameter, and server instructions no longer repeat the price, rating and reliability guidance.
- `get_session_status` reports `backend` on both backends.

### Fixed
- Product descriptions load again on the browser backend after Alza renamed the description tab.
- Apple product descriptions are complete on both backends.
- Promotions such as "Mega výprodej" can be listed. The browser backend rejected them, and the API backend returned no products.
- Like-new ("Zánovní") listings report their condition.
- On the API backend, paging through public results works while the account session is expired.
- Early failures name the configured backend as the provider.

## [0.1.2] — 2026-05-11

### Changed
- Honest tool descriptions for known v0.1 partial-failures. `get_product_reviews` now states it returns aggregate ratings only (individual review bodies are v0.2). `get_product` notes that the `params` spec table is often empty in v0.1.

### Removed
- Dead `fetchAllAlzaboxes()` HTTP code in `pickup.ts` — `api.alzabox.cz` no longer resolves and we never used it. AlzaBox discovery returns in v0.2 via DOM scrape of the public locker map.



## [0.1.1] — 2026-05-09

### Fixed
- **Memory leak.** The browser used to hold up to 4 pooled pages forever, and one of them ballooned to ~1.9 GB after a few searches because pooled pages accumulate DOM/JS heap across navigations. Pages are now closed after each tool call.
- **Browser never shut down.** Once launched, the headless Chromium ran until the MCP process itself exited — meaning a long-running Claude Code session held a few hundred MB of headless-shell forever. Browser now auto-closes after 3 minutes of tool inactivity (`ALZA_IDLE_TTL_MS` to override). Next tool call relaunches transparently.

Memory profile after the fix: ~215 MB peak during active use, **0 MB** within 3 minutes of the last tool call. Was 4+ GB and growing.

### Added
- `ALZA_IDLE_TTL_MS` env var to tune the idle-shutdown window.



## [0.1.0] — 2026-05-09

### Added
- Initial release. Read-only MCP server for Alza.cz over stdio.
- Tools: `search_products`, `get_product`, `get_product_reviews`, `find_pickup_points`, `list_categories`.
- Resource: `alza://product/{code}`.
- Prompt: `find-product`.
- Cloudflare-aware HTTP client with mobile-app fingerprint, handshake, cookie jar, retry, and proxy hook.
- AlzaBox API integration for parcel-locker discovery.
- Static dataset of major Alza brick-and-mortar branches.
- Locales: `.cz`, `.sk`, `.hu`, `.at`, `.de`, `.co.uk`.
- `validate-api` script for upstream drift detection.
