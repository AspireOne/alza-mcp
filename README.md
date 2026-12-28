# alza-mcp

Maintained by [Matěj Pešl (AspireOne)](https://github.com/AspireOne/alza-mcp) for personal deployment. This fork is not published to npm or the MCP Registry.

An unofficial, read-only Alza.cz research server for MCP clients. Search and traverse product listings, inspect product detail, and read full reviews. It runs on a home Linux server and reads Alza either through a persistent Chromium profile or through Alza's mobile-app API; see [Choose a backend](#choose-a-backend). An Alza login is optional.

The browser backend attempts automatic challenge recovery, but cannot guarantee CAPTCHA-free access. Both backends report blocked access, expired login, changed pagination, and incomplete parsing explicitly. The server provides no checkout, order, pickup-point, or store-inventory tools.

## Run on a home server

Use Docker on x86_64 or ARM64 Linux. Chromium and both recovery images have native builds for these architectures. Account for the application and recovery browsers alongside the host's existing services; verify peak memory during recovery as well as normal requests.

```sh
cp .env.example .env
openssl rand -hex 32
# Put the generated value in ALZA_MCP_TOKEN in .env.
# Set ALZA_PUBLIC_URL to your HTTPS origin, or leave it empty for local use.
docker compose up -d --build
```

Connect an MCP client with:

```text
Transport: Streamable HTTP
URL: https://your-alza-domain.example/mcp
Authorization: Bearer <ALZA_MCP_TOKEN>
```

For ChatGPT web, protect the public hostname with a Cloudflare Access self-hosted application and enable **Managed OAuth** on that application. Give its Allow policy only the intended email address. Enable dynamic client registration and allow `https://chatgpt.com/connector/oauth/*` as a redirect URI; add `https://chatgpt.com/connector_platform_oauth_redirect` if the client uses the stable callback.

Set `ALZA_HTTP_AUTH=cloudflare-access`, `ALZA_ACCESS_TEAM_DOMAIN` to the Access team hostname (for example, `yourteam.cloudflareaccess.com`), `ALZA_ACCESS_AUDIENCE` to that application's AUD tag, and `ALZA_ACCESS_EMAIL` to the same allowed email. `ALZA_PUBLIC_URL` must be the MCP endpoint's HTTPS origin. The server validates Cloudflare's signed `Cf-Access-Jwt-Assertion` on every MCP request; an old `ALZA_MCP_TOKEN` cannot grant access in this mode.

In ChatGPT, create an MCP app with URL `https://your-alza-domain.example/mcp` and OAuth authentication. Leave the optional advanced OAuth fields empty so the client can use discovery. Cloudflare Access handles the OAuth flow and prompts the user to sign in. On a first email-code login, the browser may land on the MCP hostname's unimplemented root and show “Not found.” Return to ChatGPT and press **Connect** again to reach Cloudflare's consent screen.

Set the client’s per-tool timeout to at least 130 seconds to allow [bounded recovery](ARCHITECTURE.md#access-and-recovery) to finish and report its result.

The endpoint uses stateless JSON responses. GET/SSE sessions, DELETE session termination, and cancellation of an active call through a separate notification are not supported. Concurrent calls are accepted and queued for the single browser; a full queue returns `BUSY`, and a call that reaches its deadline while waiting returns `TIMEOUT`. Use a client that accepts Streamable HTTP JSON responses. Locally, use `http://127.0.0.1:3000/mcp`.

For Coolify, deploy [compose.yaml](compose.yaml), set the environment values, and retain the `alza-data` volume. Route Cloudflare Tunnel to the application's port 3000. A tunnel on the host can use `http://127.0.0.1:3000`; a tunnel container must share the application's Docker network and use `http://alza:3000`. Preserve the public Host header and set `ALZA_PUBLIC_URL` to that exact HTTPS origin. Expose only the application; both recovery services stay on the private Docker network. Cloudflare Access needs no additional client credential at the origin; use the Managed OAuth configuration above.

Container health checks, including the application’s `/healthz`, test local HTTP readiness. They do not contact Alza or prove that challenges can be solved. Compose replaces Byparr’s bundled browser-based Google probe with a local HTTP check to avoid background browser load. An unhealthy Alza session should not trigger a container restart loop.

On a Raspberry Pi, Docker must report working memory-limit support before relying on Compose limits. If the memory controller is disabled, back up `/boot/firmware/cmdline.txt`, append `cgroup_enable=memory` to its existing single line, and reboot during a maintenance window. Verify `memory` appears in `/sys/fs/cgroup/cgroup.controllers` and that `docker info` no longer warns about missing memory-limit support.

For a 4 GB Pi sharing the host with other services, start with `ALZA_MEMORY_LIMIT=1536m`, `FLARESOLVERR_MEMORY_LIMIT=1g`, and `BYPARR_MEMORY_LIMIT=1g`. These are ceilings, not reservations. Acceptance requires successful live browsing and forced recovery without out-of-memory kills or disruption to other services; insufficient capacity is a deployment failure. See [the recovery lifetime constraints](ARCHITECTURE.md#access-and-recovery).

Use a Git-based Docker Compose application in Coolify. Coolify clones the selected branch and builds the Alza image on the deployment server; it does not need an image registry. Set `ALZA_IMAGE=<coolify-application-uuid>:main` at build time and runtime so automatic builds and deployments use the same local image tag. For automatic updates, leave the Git commit SHA unpinned, enable **Auto Deploy**, and add a signed GitHub push webhook using Coolify's **Manual Git Webhooks** endpoint and a secret. If the dashboard is private, publish only `POST /webhooks/source/github/events/manual` through an HTTPS ingress and use that public URL in GitHub; keep all other Coolify paths private. A push to the configured branch then starts a new build; verify the first webhook delivery and deployment before relying on it. Pin a commit and deploy manually when a rollback is needed. With Cloudflare Tunnel terminating public HTTPS and forwarding to the local HTTP proxy, configure an HTTP origin route in Coolify and set `ALZA_PUBLIC_URL` to the external HTTPS origin. Avoid an origin HTTPS redirect loop. Store the bearer token or Cloudflare Access settings, according to the selected HTTP auth mode, in Coolify's runtime environment and retain the same application volume across deployments.

## Choose a backend

`ALZA_BACKEND` selects how the server reads Alza. Both backends serve the same tools and result contract.

| Backend | How it reads Alza | Account sign-in |
|---|---|---|
| `browser` (default) | A persistent Patchright Chromium profile, with FlareSolverr and Byparr recovery. Typical calls take 4–20 seconds. | `session import` of browser cookies |
| `api` | Alza's Android-app API over HTTP/2, without a browser. Typical calls take 0.1–1 second and use little memory. | [A link in the chat](#optional-account-session) |

The API backend has no browser fallback. If Alza changes or blocks its app interface, calls fail with `API_BLOCKED`, `API_REQUEST_REJECTED`, `API_CLIENT_REJECTED` or `SCHEMA_CHANGED`, and the message says to set `ALZA_BACKEND=browser`. Switching needs only that variable and a restart; each backend keeps its own sign-in in the data directory.

The API backend's results differ from the browser's in these ways:

- Product `availability` and `condition` use Alza's own text (`Skladem > 5 ks`, `Rozbaleno`), as listings already do, instead of schema.org URLs. New items have `condition: null`.
- `variants` groups always link each option to its product ID. Groups have a `kind`: `parameter`, `condition` (new, like-new, used) or `product_line` (sibling models).
- `get_category` returns every facet Alza's app offers, often more than the website shows. Text searches also accept manufacturer filters.
- Listing prices keep upstream decimals and include the reference price when Alza shows one. Coupon offers carry Alza's label but not the website's explanatory sentence.
- `attributes` holds Alza's own fields (`category`, `warranty`, pack and purchase limits), not the website's JSON-LD. Product names are as the app shows them and can include a promotion suffix.
- `html_aggregate` is `null`, because there is no HTML. Ratings come from the same review statistics as on the browser backend.
- Search results contain no sponsored inserts and pages hold 25 products instead of 24.
- A text search cannot be restricted to a category: `query` with `category_id` fails with `UNSUPPORTED_FILTER`.

## Research tools

| Tool | Input and result |
|---|---|
| `list_categories` | Current category navigation. |
| `get_category` | `category_id`; child categories, manufacturers, facets and supported sort orders. Some navigation pages do not support direct listings. |
| `search_products` | `query` or `category_id`, optional filters and sort; one complete upstream page, supported `sort_orders`, and a continuation cursor. |
| `get_product` | Exactly one of `product_id`, `url`, or `code`; optional `sections`. Codes can match multiple conditions, so numeric IDs are preferred. |
| `get_product_reviews` | `product_id`, optional `limit` from 1 to 50; written reviews, statistics and a continuation cursor. |
| `get_session_status` | Backend, account configuration, active requests and last failure, plus browser queue and recovery state or API token expiry. Does not verify a login. |

For example, start with:

```json
{
  "category_id": 18845887,
  "filters": { "max_price": 4000, "in_stock": true },
  "sort": "price_asc",
  "auth": "preferred"
}
```

Then call the same tool with only `{"cursor":"<next_cursor>"}` until `exhausted` is true. Do not change query, filters, page size, or authentication during a traversal. Cursors expire after an hour and are invalidated by a server restart or account replacement. There is no fixed total-result cap and no giant `get_all` response.

Price, manufacturer, condition, stock and parameter filters are applied by Alza. Get enum IDs and numeric range boundaries from `get_category`; numeric values use Alza's source units, which may differ from the displayed label. Navigation-only categories return their children with `listing_supported: false`, including categories that redirect to landing pages. Promotions from `list_categories`, such as “Mega výprodej”, can be listed by their ID like any category. Unsupported sorts fail with the listing's `sort_orders`. If Alza redirects a search to a category hub without listings, `CATEGORY_NOT_LISTABLE` supplies `category_id` and `suggested_categories` for a narrower search. Other unsupported filters fail explicitly. Search results retain Alza's own order and relevance, including broad matches and substitutes. A successful search does not establish that every product satisfies the intended use; inspect product identity and function before making a recommendation.

Product sections are `description`, `specifications`, `variants`, `media`, `documents`, `offers`, `attributes`, `ratings`, and `reliability`. Each requested section is available, not provided by Alza, or failed. Variant selectors expose their displayed options and price differences; on the browser backend these do not always include another product's ID. Condition-only buttons without links are retained as `displayed_options`, with labels, descriptions, displayed prices and `selected: null` when selection is not explicitly marked. Search for another listing to retrieve its full detail. Document and media results are links, not downloaded files.

Descriptions and specifications preserve Alza's source claims, including suspicious or conflicting values. Keep metric labels when comparing them: CADR and airflow are distinct claims, and identical minimum/maximum noise fields do not establish a corrected noise range.

## Read results correctly

Every tool result includes matching JSON in `structuredContent` and `content[0].text`:

- `status: "ok"`: the requested operation succeeded.
- `status: "partial"`: useful data is included with explicit `errors`; inspect each section and pagination state. MCP `isError` is true.
- `status: "error"`: an explicit `error` with `code`, `message`, and `retryable`. MCP `isError` is true.

Metadata identifies the provider, attempted recovery steps, verified authentication state, source URLs, cache age and warnings. `meta.challenge.status` is `not_detected`, `detected` (recovery failed), or `solved`; a solved challenge includes the recovery provider and milliseconds from detection to success. Detection covers Alza human-verification pages, including CAPTCHAs; a generic timeout followed by solver success is not evidence that a CAPTCHA occurred. `meta.auth.session_issue` is `null` unless a configured account failed verification during that request. `AUTH_REQUIRED` means the session is no longer signed in; `AUTH_ACCOUNT_MISMATCH` means it is signed into another account. This field remains set when `auth=preferred` falls back to public prices. `get_session_status` does not contact Alza, so a data call is needed to check the current login. `meta.cache.hit` means at least one cached contribution was reused; a composite response can still fetch other data. Cache age identifies the oldest cached contribution. Missing values are not zero. `exhausted: false` with no cursor means traversal failed; it does not mean all results were returned. A traversal is not a snapshot: additions, removals or reordered results can require a restart.

Offers distinguish public, effective, conditional and reference prices. Decimal amounts preserve upstream precision; `display` preserves Alza's displayed rounding. VAT-inclusive and VAT-exclusive offers remain separate. Advertised promotions add an optional `promotion` field to the existing offer: `{ "type": "coupon", "code": "ALZADNY15" }`, `{ "type": "cashback" }`, or `{ "type": "other" }`. A missing coupon code is `null`. Alza's labels and terms, including any advertised eligibility rules or validity dates, remain in `conditions`; absent restrictions are not inferred.

Use a coupon offer's `amount` as the actual purchase price for comparisons when its code is available and its conditions are met, and tell the user which code to apply. It remains `conditional` because checkout requires the code. Coupon and company benefits can stack; the signed-in advertised coupon total can already include both. Do not choose only one discount, apply either again, or invent a combined total. Cashback is a later reimbursement, not a checkout price. Search returns promotions present in its cards; check product-detail `offers` for promotions omitted from search. Alza's own price filters and sorting may not reflect coupon totals. Missing or malformed promotional prices cause an explicit parsing failure rather than a silently omitted offer.

Product `sections.ratings.data` and review `statistics.data` share an API-backed summary with `source: "review_stats"`: `ratingAverage`, `ratingCount` (star ratings), `reviewCount` (written reviews), `reviewCountTooltip`, and the upstream rating histogram. An unknown average stays `null`. The review endpoint includes foreign reviews; use the supplied tooltip to interpret the count's scope. Product ratings also retain Alza's original JSON-LD in `html_aggregate`, or `null` when absent. Its counts can cover a different scope and are not the primary summary. The primary average is now `ratingAverage`; the former JSON-LD `ratingValue` remains under `html_aggregate` when provided. An unavailable API summary explicitly fails the rating section while other product sections remain independently usable.

Reviews preserve the displayed variant, verified-purchase label and upstream source-country flag URL as `country_flag_url`. A foreign review can have `translated: false`; that flag alone does not establish its country or the review count's scope.

Product `sections.reliability.data` preserves Alza's `complaint` object (`rate`, `type`, `description`, `tooltip`), `purchaseCountFormatted`, and `showPurchaseCount`. Review `statistics.data` also includes these fields. `complaint.rate` is a fraction: `0.0565` means 5.65%. A `null` rate means unknown; an explicitly absent complaint object makes the product section `not_provided`. Missing or malformed expected fields fail explicitly. `type` is Alza's assessment code, not a threshold calculated by this server. Use the supplied label and tooltip to interpret it.

Treat reklamovanost as a secondary signal when comparing a shortlist. Prefer Alza's category-relative assessment and comparisons between similar products; there is no universal 2% cutoff. Avoid overinterpreting small differences among low rates, and highlight elevated rates when relevant. The observed claim rate is not a lifetime failure probability, and zero does not establish reliability. Sales volume is an approximate display, not an exact statistical denominator; `showPurchaseCount` indicates whether Alza displays it. Variant and condition listings can share statistics, so do not treat them as independent samples.

## Optional account session

Use `auth: "preferred"` for normal data requests so configured account and company benefits are retained. Reserve `anonymous` for an explicit public-price comparison or an anonymous-session diagnostic. Use `required` when account verification must succeed. Follow pagination cursors without changing authentication. The modes behave as follows:

| Mode | Behavior |
|---|---|
| `anonymous` | Dedicated anonymous profile; public pricing. |
| `preferred` | Uses the configured account when verified. May use anonymous access with an explicit warning if the login expires or cannot survive recovery. |
| `required` | Must verify the configured account, including on cache hits. Never silently returns anonymous pricing. |

Account sign-in depends on the [backend](#choose-a-backend).

On the API backend, you sign in from the chat while the server runs. When the session has expired, results contain a sign-in link: in a warning beside public prices with `preferred`, or in the error with `required`. Open the link on any device, sign in to Alza, check that the code matches, and confirm. Then tell the assistant to try again. The link works for 10 minutes, and every call returns the same one until then. While a link is open, signed-out calls can take up to 10 seconds longer, because they wait for the next check for your approval.

For the first sign-in on a new server, ask the assistant for a product with `auth: "required"`. The server keeps the account that approves this link and rejects any other account later. To switch accounts, stop the server, delete `api-session.json` from the data directory, and sign in again.

The session refreshes itself when you use it. Use one session per server: a refresh can rotate the token, so two servers sharing a copied session invalidate each other.

For the browser backend, import a browser session with the application stopped, which the data-directory lock enforces. The import validates the expected numeric account ID on Alza before atomically replacing the existing account. A failed validation leaves the previous account in place.

The portable import is a Playwright/Patchright storage-state JSON file containing Alza cookies and local storage. To export from a Chromium instance with an explicitly enabled, private CDP endpoint, build this repository and run:

```sh
node scripts/export-session.mjs http://127.0.0.1:9222 /private/alza-session.json
```

Only Alza session data is exported; Cloudflare cookies are excluded because they are not portable browser identity. The exporter detaches after reading. Do not expose the debugging port to the internet. Chromium may require a dedicated user-data directory to enable remote debugging.

Copy the export to the home server, then import it:

```sh
docker compose stop alza
docker compose run --rm --no-deps \
  -v /private/alza-session.json:/import/session.json:ro \
  alza session import --storage /import/session.json --expected-user-id YOUR_NUMERIC_ID
docker compose up -d alza
```

You can instead use `--profile /import/browser` with a mounted, **closed Chromium user-data directory containing the Default profile**. The importer reads a temporary copy, extracts Alza state, and validates it in a fresh managed profile. It does not preserve a complete device fingerprint. Encrypted browser cookies may not be readable across machines or operating systems; use a storage-state export when that happens. Never copy a running profile.

You can find your numeric ID in the signed-in site's `_pageData.userId` page bootstrap. After import, call a data tool with `auth: "required"` to verify the actual server session. Company discounts and AlzaPlus prices still need comparison against your signed-in browser; a configured session alone does not prove benefit eligibility.

Protect the data volume and export like a password. Delete the transfer file after a successful import. The application does not expose cookies, profile downloads or session-import tools over MCP.

For Coolify session renewal, stop the application through Coolify and mount its existing `/data` volume into a one-off import container using the deployed image. Obtain the actual volume name from the application's container mounts; running Compose under a different project name can create an unrelated empty volume. Use Coolify’s **Deploy** action after import and verify an `auth=required` product request. Compose applications use Deploy to start the complete stack; do not use the generic application-restart API.

For a consistent backup, stop the application, archive the complete `/data` volume with file permissions preserved, then restart it. Keep the archive private and copy it off the Pi. Record the deployed Git commit with the backup. Roll back application code by deploying the prior verified commit; restore the matching volume backup only when needed. A restarted server invalidates existing traversal cursors.

## Configuration and local development

| Variable | Default | Purpose |
|---|---|---|
| `ALZA_BACKEND` | `browser` | `browser` or `api`; see [Choose a backend](#choose-a-backend). |
| `ALZA_DATA_DIR` | `.alza-mcp` locally, `/data` in Docker | Persistent profiles, account manifest, API session and cursor key. |
| `ALZA_AUTH_MODE` | `preferred` | Default authentication mode. |
| `ALZA_BROWSER_CONCURRENCY` | `2` | Maximum simultaneous research operations, each with its own page. Set `1` for serialized access. Only `1` and `2` are supported. |
| `ALZA_BROWSER_IDLE_TIMEOUT_MS` | `3600000` (one hour) | Close managed Chromium browsers after this many milliseconds without pending research requests. `0` disables idle shutdown; maximum `2147483647`. The server and recovery services stay running. Profiles persist; the next research request relaunches Chromium. Status and health checks do not reset the timer. |
| `ALZA_HTTP_AUTH` | `token` | `token` for a static bearer token or `cloudflare-access` for Cloudflare Access Managed OAuth. |
| `ALZA_MCP_TOKEN` | Required in `token` mode | At least 32 characters; use a random value. Ignored in Cloudflare Access mode. |
| `ALZA_ACCESS_TEAM_DOMAIN` | Required in Cloudflare Access mode | Access team hostname without `https://` or a path. |
| `ALZA_ACCESS_AUDIENCE` | Required in Cloudflare Access mode | AUD tag of the self-hosted Access application. |
| `ALZA_ACCESS_EMAIL` | Required in Cloudflare Access mode | Email identity that the origin accepts. |
| `ALZA_PUBLIC_URL` | Unset | Allowed public HTTPS origin. |
| `PORT` | `3000` | HTTP listening port. |
| `ALZA_HTTP_HOST` | `0.0.0.0` | HTTP bind address. The native local harness sets `127.0.0.1`. |
| `ALZA_TRANSPORT` | stdio | Set `http`, or pass `--http`. |
| `ALZA_FLARESOLVERR_URL` | Unset locally | Private solver URL; Compose configures it. |
| `ALZA_BYPARR_URL` | Unset locally | Private final anonymous solver URL; Compose configures it. |
| `ALZA_HEADLESS` | `false` | Headed browser is the intended deployment. Docker supplies Xvfb. |
| `ALZA_BROWSER_EXECUTABLE` | Bundled Chromium | Diagnostic override; mismatched versions are not the tested configuration. |
| `ALZA_LOG_LEVEL` | `info` | Minimum level for structured stderr and file logging. |
| `ALZA_MEMORY_LIMIT` | `2g` | Compose memory ceiling for the application and its browser. |
| `ALZA_IMAGE` | `alza-mcp:0.2.0` | Compose image reference; use `<coolify-application-uuid>:main` for automatic deployment or a commit tag for a pinned deployment. |
| `FLARESOLVERR_MEMORY_LIMIT` | `1g` | Compose memory ceiling for FlareSolverr. |
| `BYPARR_MEMORY_LIMIT` | `1g` | Compose memory ceiling for Byparr. |

The running server writes the same JSON lines to stderr and to `ALZA_DATA_DIR/logs/alza.jsonl`: `/data/logs/alza.jsonl` in Docker, or `.alza-mcp/logs/alza.jsonl` by default locally. The files use the existing persistent data volume, so history survives container restarts and redeployments that retain that volume. Deleting the volume deletes the logs too.

File rotation keeps the active file and four archives (`alza.1.jsonl` through `alza.4.jsonl`, newest archive first), each capped at 10 MiB: at most 50 MiB total. Rotation preserves complete records and removes the oldest archive. Writes run asynchronously with a 1 MiB queue limit. Graceful shutdown drains pending writes before releasing the data-directory lock. Forced termination or power loss can lose recent writes. The server refuses to start if the log destination cannot be opened. Runtime write failures disable file logging until restart; queue overflow drops affected file records. Both conditions report an error on stderr, where normal logging continues.

- **Docker Compose:** View live stderr with `docker compose logs -f alza`. Follow the persistent file across rotations with `docker compose exec alza tail -n 100 -F /data/logs/alza.jsonl`. Copy current and archived files to the current directory with `docker compose cp alza:/data/logs ./alza-logs`. Compose also rotates Docker's separate container logs for all three services, retaining up to three files per container with `max-size: 10m`. Those Docker logs can disappear when containers are replaced; use `/data/logs` for history across deployments.
- **Coolify:** The application's **Logs** view shows container stderr. Persistent current and archived logs live under `/data/logs` in the application's existing data volume; read or copy them through the container terminal or the Docker host. Keep the same `/data` volume when redeploying.
- **Local execution:** Read `ALZA_DATA_DIR/logs/alza.jsonl` or the launching terminal/MCP client's process logs. No stderr redirection is needed for file persistence. Stdout remains available for MCP stdio. File logging applies to the running server; `--help` and `session import` do not initialize it.

At the default `info` level, `request.started` and `request.completed` identify each tool call by `request_id`, including invalid input, partial results, errors, cache use, provider attempts and total duration. HTTP logs include status and disconnects; `http_request_id` links them to tool calls. `step.started` and `step.completed` pair by `step_id` and record queue waits, browser preparation, network attempts, detail hydration, research execution, solver commands and cleanup. Durations use milliseconds. Nested step durations overlap; do not add them together. `challenge.detected`, `challenge.solved` and `challenge.unresolved` distinguish a detected verification page from recovery success or exhaustion. The provider identifies the browser, FlareSolverr or Byparr used; solver internals are outside this server's visibility. Logs omit tool arguments, query strings, cookies, response bodies and raw browser errors.

Request and step boundaries include a `memory` snapshot. `memory.sample` also runs at startup and every 10 seconds, including while idle or waiting for a solver. Memory sizes use bytes. Node RSS and heap cover only the server process; Linux `system_available_bytes`, swap counters and `memory_pressure` help reveal host pressure from Chromium and other services. Swap counters are cumulative pages; compare successive samples for activity. On cgroup v2, `cgroup_current_bytes`, `cgroup_limit_bytes`, swap usage and cumulative high/max/OOM counters cover the application container, including its Chromium processes. They exclude the separate solver containers. Unavailable Linux metrics and an unlimited cgroup ceiling are `null`. Low available RAM together with growing swap counters or sustained memory pressure is stronger evidence of a RAM bottleneck than low free RAM alone. Use `docker stats` to compare the application and solver containers. Existing `ALZA_LOG_LEVEL` filtering applies to all these events.

Only `www.alza.cz` is supported. Old CDP attachment, locale switching, pickup tools, product resources and shopping prompts were removed in 0.2. Browser downloads happen during explicit installation or Docker build, never during an MCP call.

For local Node.js development:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm exec patchright install --with-deps chromium
pnpm typecheck
pnpm test
pnpm build
xvfb-run -a node dist/index.js
```

Without `--http`, stdout is reserved for MCP stdio. A desktop MCP client can launch `xvfb-run -a node /absolute/path/dist/index.js`; use an absolute `ALZA_DATA_DIR`. Only one server or import command may own that directory.

See [ARCHITECTURE.md](ARCHITECTURE.md) for design constraints and [CONTRIBUTING.md](CONTRIBUTING.md) for verification and development conventions.

Unofficial; not affiliated with or endorsed by Alza.cz a.s. Licensed under [MIT](LICENSE).
