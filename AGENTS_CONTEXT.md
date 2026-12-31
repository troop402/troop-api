# AGENTS_CONTEXT: troop-api

> Companion shared project memory & conversation history for AI-assisted work across sessions and agents. For the self-contained behavioral contract, active promises, and regression guardrails (always loaded inline), see [`AGENTS.md`](AGENTS.md).

This file carries forward the user’s intent, goals, decisions, trade-offs, and historical context so any agent switching into this codebase understands the full trajectory and avoids architectural or functional regressions.

---

## 1. Project Purpose, Policies & Implementation Guardrails
The project was born out of a practical operational need: Troop 402 needed a lightweight backend service to automate access to TroopWebHost (TWH) roster and membership data without manual spreadsheet downloads and without incurring recurring infrastructure costs.

The core vision established during early brainstorming:
- **Zero-Cost Operation:** Run indefinitely on free-tier hosting (**Google Cloud Run** Always Free tier in `us-west1`, where outbound SMTP/email works cleanly unlike Render Free) without subscription fees.
- **No Heavy Browser Automation:** Avoid resource-heavy headless browser frameworks (Playwright, Puppeteer, Chromium). Maintain a tiny Node.js footprint (<50–100 MB RAM) to run cleanly inside Cloud Run's Always Free container limits (`Dockerfile`, 512 MiB ceiling).
- **TroopWebHost as System of Record:** Read data from TWH directly rather than replacing it.
- **Developer Workflow:** Developed in VS Code with AI pair programming on the user's local Unraid machine, version-controlled via GitHub (`main` branch), protected by CI, and deployed live to Google Cloud Run (`us-west1`).
  - **Local Development Policy ("dev" = Local Unraid) & Branching:** The user is only ever running "dev" on local. When the user says "dev", that explicitly and exclusively means their local Unraid development environment running via npm (`npm run dev`). Active solo iteration, commits, refactoring, and testing remain strictly local directly on local `main` (do **not** create `dev/*` or `feat/*` branches unless explicitly requested). The AI MUST NOT push to GitHub (`origin/main`), open a PR, or deploy to live/production (Google Cloud Run) without explicit user instruction.
  - **Summary URL Delivery:** Whenever changes are summarized, the AI assistant ALWAYS includes the **Home** link alongside clickable URLs to the specific page(s) touched:
    - **Local dev** (Unraid box on **PORT 3080**, query parameter `?id=:id` required for event pages):
      - Home: `http://unraid:3080/`
      - Events: `http://unraid:3080/events`
      - Roster: `http://unraid:3080/roster`
      - My Car Wizard: `http://unraid:3080/driver?id=:id`
      - Coordinator: `http://unraid:3080/coordinator?id=:id`
      - Carpool View: `http://unraid:3080/carpool?id=:id`
      - Tools & Settings: `http://unraid:3080/admin`
      - FAQs: `http://unraid:3080/faq`
      - Living Style Guide: `http://unraid:3080/style-guide`
    - **Live Google Cloud Run (Primary — outbound email enabled; `https://troop402.cloud.run` & `https://carpool.troop402.org` redirect here in production):**
      - Home: `https://app.troop402.org/`
      - Events: `https://app.troop402.org/events`
      - Roster: `https://app.troop402.org/roster`
      - My Car Wizard: `https://app.troop402.org/driver?id=:id`
      - Coordinator: `https://app.troop402.org/coordinator?id=:id`
      - Carpool View: `https://app.troop402.org/carpool?id=:id`
      - Tools & Settings: `https://app.troop402.org/admin`
      - FAQs: `https://app.troop402.org/faq`
      - Living Style Guide: `https://app.troop402.org/style-guide`
  - **Implementation Guardrails:**
    - **Frontend Scope, Contrast & Mobile Wrapping:** When editing inline HTML `<script>` blocks, verify every helper called is defined in that page or its loaded shared scripts (`node --check` won't catch missing globals). Whenever overriding `background` on an existing CSS class, explicitly verify/set contrasting `color`. Keep mobile header and filter rows unwrapped by placing secondary actions (e.g., `Text Group`, `Text Parents/Adults`) on their own bottom row and using `flex-wrap: nowrap` with compact labels on sticky action bars.
    - **Verify Server Producer Shapes & Past-Record Fallbacks:** Before writing UI consumers or mock tests, inspect the actual server producer shape (e.g., `evaluateMemberCompliance()`, `Map` vs. plain objects, `getNameVariations()` keys without commas) and verify metadata fallbacks for past records that age out of upcoming-only caches (like `cache.events`).
- **Alpha Framing:** The project is in active alpha development (`0.3.7-alpha`). Breaking changes to internal routes or contracts are acceptable when intentional and documented.

---

## 2. TroopWebHost Integration Reference & Core Invariants

### 2.1 Direct HTTP Scraping Transport
- Uses lightweight `got-scraping`, `cheerio`, and `tough-cookie` (no headless browser).
- Follows TWH's frameset redirect from troop base URL (`Index.htm`) to `FormLandingPage.aspx`, extracts ASP.NET WebForms hidden fields (`__VIEWSTATE`, `__EVENTVALIDATION`, `__VIEWSTATEGENERATOR`), submits credentials, and retains the authenticated cookie jar (`ASP.NET_SessionId`, `.ASPXAUTH`).
- **CSV Export Format Quirk:** `ReportFormat=XLS` actually returns a UTF-8 CSV with BOM, and `ReportFormat=XLSX` returns HTTP 500. Always request `ReportFormat=CSV` first and retry once with `ReportFormat=XLS` on failure/empty/login-bounce.
- **Empty-CSV Session Safety:** Legitimate 0-signup events return empty `""` CSV bodies. `fetchEventSectionCsvWithStatus` checks `content-type: text/html` and HTTP `302`/`401`/`403` to detect expired sessions — never invalidate the TWH session purely on empty CSV text.
- **Pre-Warmed Form Cache:** Writing to Form `3707` requires loading a ~1.5 MB `FormDetail.aspx`. `getWarmedEventForm(eventId)` caches parsed forms for 3 min with in-flight deduplication (`activeWarmupPromises`), dropping save latency from ~10s to ~1.4s. TWH uses `OLDCB...` delta tracking so unedited rows are untouched; failed saves invalidate cache/session and retry live.

### 2.2 Key TroopWebHost Report & Form IDs

| ID / Form | Name / Purpose | Key Invariants & Quirks |
| :--- | :--- | :--- |
| `Menu_Item_ID=45897` | Troop Roster CSV | Authoritative member details, BSA Reg dates, `Swim Level` / `Swim Date` (absent from Event Section 967 CSV), vehicle & `seatBelts`. Excludes inactive `Left Unit` rows. |
| `Menu_Item_ID=52053` | Scout → Parent Cross-Ref | Authoritative scout-to-parent mapping with contact phone/email. Handles quoted nicknames (e.g. `Rivera, Cynthia "Cindy"`). |
| `Menu_Item_ID=52055` | Parent → Scout Cross-Ref | Authoritative parent-to-scout mapping compiled into internal `scoutToParents` / `adultToScouts` Maps; exposed in APIs as `relatedAdults[]` on scouts (`(Related)` compact labels, **Related Adults** headings) and `relatedScouts[]` on adults. |
| `Menu_Item_ID=45973` | User Permissions | Live security input for `canView`, `canDrive`, `canCoordinate`, `canAdmin`. |
| `Menu_Item_ID=46073` | Task Roles | Paired with `45973` & `45897` via `config/security-policy.json` (`src/config/policies.js`). |
| `Menu_Item_ID=46029` | Required Training By Person | Dual CA AB-506 compliance: **both** `AB-506 - CA Mandated Reporter` AND `Live Scan - Finger Print Registration`. Uses BSA term **SYT** (Safeguarding Youth Training), never legacy "YPT". |
| `Menu_Item_ID=45883` / `45882` | Member Directory HTML | Single-pass scrape combining canonical numeric `twhMemberId`s and permanent Azure Blob photo URLs (`116×120` thumbs + `257×267` full-size). Guarded by 4 layers (PR #89): isolated disposable session (`cacheSession: false`), sequential Adult/Scout scraping, pagination + Roster CSV (`45897`) `>=85%` count check w/ retry, and per-role `<70%` ID / `<75%` photo monotonic merge guard. |
| `Menu_Item_ID=59976` | Planned Participation | Single ~950ms UTF-8 CSV covering 6+ months of Scout & Adult future signups (catches Summer Camp beyond default event list window). |
| `Menu_Item_ID=45922` / Form `5429` | Event Details & Deadlines | Direct URL requires `Stack=0&Application_ID=2858&ID=${eventId}` (no troop slug prefix). Source of truth for `signupDeadline` and past-event fallback titles. |
| `Menu_Item_ID=45926` / Form `3707` | Event Member Sign-Ups | Direct browser URL uses `FK=0&ID=${eventId}&Stack=0` (server warmup GETs use `Stack=2`; `45888` is the Training report `Form_ID=403`, not sign-ups). **Hard 100-char comment limit** (`VARCHAR(100)`); writes via `OLDCB...` delta inputs. |
| Forms `127` / `110` | Member Profile Write-Back | `multipart/form-data` atomic profile saves; respects TWH `onLoad` gender rule without enforcing binary gender in app UI. |

### 2.3 Durable Domain Invariants
- **ID-First Identity & Authoritative Family Linking:** Match structured roster members by `twhMemberId` wherever possible (never name-only matching when an ID exists). Family links come from `52053`/`52055` rather than address/phone heuristics. `areExactSamePersonName` merges identical emergency-contact/parent token sets, while differing nicknames (e.g. `Kim Allen` vs `Allen, Kimberly`) are conservatively kept separate. `cleanAndDedupePhones` formats `(XXX) XXX-XXXX` and deduplicates identical Home/Cell numbers.
- **TWH Comment Parser & Bridge (`src/twh/comment-bridge.js`):**
  - Compact syntax respects TWH's 100-char ceiling (`BOTH (seats): First L, ...` / `TO (seats):` / `FROM (seats):`, no periods after initials).
  - Strict matching priority: Pass 1A Exact Primary Full Name → 1B Nickname Full Name → 2 Primary `First L` → 3A Primary First Name → 3B Nickname Fallback → 4 Attending Adults → 6 Non-Attending Roster Members. Authoritative `relatedScouts` links resolve collisions before shared-surname fallback.
  - Token occurrence tracking prevents one word from matching two scouts.
  - **Order Preservation:** Matched riders are sorted strictly by `textIndex` (comment position), never alphabetically, so dropping the last seat removes the most recently added rider.
  - **Functional Equivalence:** `normalizeCommentForComparison` ignores whitespace, capitalization, and trailing/initial periods to suppress false-positive conflict prompts.
  - Retirement plan (import/parsing only — **one-way Form `3707` comment writeback stays permanently** via `formatDriverSelfServiceComment` / `twhCommentWritebackEnabled`) lives in [`docs/TWH_COMMENT_RETIREMENT_PLAN.md`](docs/TWH_COMMENT_RETIREMENT_PLAN.md).
- **Dual Compliance Rule:** Drivers require **both** current SYT and current CA AB-506 (Mandated Reporter + DOJ Live Scan) to be `isCompliant: true`. Non-compliant registered drivers are flagged unconditionally regardless of attendance (`?` vs `Y`).
- **Cartesian Tabular Export (`excel-export.js`):** `normalizeNameKey()` transposes `"Last, First"` → `"first last"` so `carpoolData.scouts` and comment-parsed riders resolve consistently with full attributes and zero duplicate `(Unassigned)` rows.
- **Clean View-Mode & Dirty-State Separation:** `twh_event_carpool_${eventId}` is strictly a read-through cache (never implies uncommitted work). Coordinator edits are tracked per-driver via `isDriverTrulyDirty`; clean rows always adopt fresh server data on reload.
- **Dev Server Restart Guardrail:** `node --watch server.js` tracks a single replaced file inode — restart `npm run dev` cleanly after `git pull`/merge (moved to personal global `GEMINI.md` rules).

---

## 3. CI, Testing & Deployment Architecture

- **Two-Tiered Test Suite:**
  1. **Deterministic Offline Suite (`npm test`):** **166/166** tests across 8 isolated domain files (`tests/smoke.test.js`, `tests/comment-parser.test.js`, `tests/roster-and-excel.test.js`, `tests/auth-and-admin.test.js`, `tests/storage-and-vault.test.js`, `tests/events-and-workflows.test.js`, `tests/static-guardrails.test.js`, `tests/routes-and-core.test.js`, isolated via `tests/helpers/isolate-env.js`). Includes Style-Guide-First parity checks, `node:vm` page-boot smoke tests, and extensionless-route guardrails.
  2. **Live Integration Suite (`tests/twh-integration.test.js`):** Conditioned on `TWH_USERNAME`/`TWH_PASSWORD`; outputs JUnit XML and summaries via `dorny/test-reporter`.
  3. **OpenAPI Lint (`npm run api:validate`):** Redocly validation of `openapi/openapi.yaml` (must stay valid with 0 errors).
- **Deployment Pipeline:**
  - Solo development iterates directly on local `main` (no `dev/*` or `feat/*` branches unless requested; only short-lived `release/*` branches at PR merge time).
  - `.github/workflows/validate.yml` runs on PRs and pushes to `main`; branch ruleset requires `validate` to pass before merge.
  - **Google Cloud Run (`us-west1`):** Built via Cloud Build from `Dockerfile` with `Min instances = 0` and `Max instances = 1` (Always Free tier; keeps in-memory OTP state on one instance). Cloud Run probes `/healthz` internally; external uptime monitors should ping `/api/health` for opportunistic digest & cache sweeps.

---

## 4. Documentation, Contract & Release History

- **Four-Authority Sync Model & Agent File Split:**
  - **`AGENTS.md`:** Self-contained, implementation-agnostic behavioral contract & regression guardrails (`<= 24,000` UTF-8 bytes, CI-enforced by `tests/static-guardrails.test.js`, `- ` bullet format). Replaced `PROJECT_CONTRACT.md` so AI agents always load the full contract inline without truncation.
  - **`AGENTS_CONTEXT.md` (this file):** Renamed from `PROJECT_CONTEXT.md` to sit side-by-side as shared project memory, TWH quirks, decisions, release history, and roadmap when switching between sessions or agents.
  - **`openapi/openapi.yaml`:** Machine-readable OpenAPI 3.0 contract validated in CI via Redocly (0 errors).
  - **Living Style Guide (`public/style-guide.html` / `/style-guide` + `public/shared/ui.css`):** Co-equal authoritative UI & design contract — reference before building/styling and update alongside shared UI changes.
  - **Global `GEMINI.md` (outside repo):** Holds personal environment rules (local Unraid dev URL, prod URL, local `main` branching, summary link rule, `node --watch` restart) so repo docs stay open-source and host-agnostic.
- **Public Docs Site:** `docs/` markdown guides mirrored to Astro Starlight under `docs-site/` (`https://troop402.github.io/troop-api/`).
- **Tagged Alpha Milestones (on `main`):**
  - `v0.1.0-alpha` — Pre-security scraping baseline.
  - `v0.2.0-alpha` — Bidirectional TWH Form 3707 persistence and coordinator workflow.
  - `v0.3.0-alpha` — 4-capability auth, My Car wizard, All Cars drawer, and Admin Console.
  - `v0.3.1-alpha` — `.troop-*` white-label branding, Member Home Hub, FAQs, Compliance reminders (PR #40).
  - `v0.3.2-alpha` — ID-first member architecture, Form 127/110 `multipart/form-data` & `onLoad` gender fixes, atomic profile saves.
  - `v0.3.3-alpha` — Floating event audit history & normalized TWH snapshot diffing, 2-step non-driving parent travel wizard & open-seat requests, coordinator `Reply-To`, prod-only canonical/subdomain redirects, PWA auto-refresh.
  - `v0.3.4-alpha` — Cold-start TWH auth & cache resilience fixes.
  - `v0.3.5-alpha` — Troop Roster (`/roster`), TWH Azure Blob photo sync, Group SMS builder, signup deadlines, slide-out nav drawer, CA Seat Belt Law booster reporting (PRs #44–#47).
  - `v0.3.6-alpha` — PWA Web Push & quantified notifications engine, pre-beta B1–B4 foundation, Office-ribbon UI & mobile coordinator, clean extensionless routes, `cache/roster/` mock-CDN + `ETag`/`304`, offline Campout Mode & Coordinator scratchpad w/ 1-tap sync, severity-batched GitHub diagnostic logs, git squash tools, opt-in GA4 + server-side `<head>` `gtag.js` injection on `/login` & `/` (PRs #48–#87).
  - `v0.3.7-alpha` — Modular `src/{notifications,auth,twh}` extraction & 4-layer member-directory/photo scrape guard, `AGENTS.md`/`AGENTS_CONTEXT.md` consolidation (24 KB guardrail) & Style Guide co-authority, `parents[]` → `relatedAdults[]` & `Troop App` default branding, retired `/api/roster-summary` & `my-driver-update`, lazy-loaded `exceljs`/`cheerio`/`got-scraping` (3.8× faster cold boot), boot hydration + parallel carpool waterfall + persisted SWR `cache/event-details.json` + decoupled Next-Outing pre-warm, and public `/faq` & `/seatbelt-law` with `membersOnly` privacy toggle, sticky sign-in bar, retired Restore Defaults, & collapsible `/login` landing (PRs #88–#94).

---

## 5. Current State (`0.3.7-alpha`, `main`)

- **4-Capability Auth & Persistent Cookie Sessions:**
  - Login at `/login` via **6-digit Email OTP** (`/api/auth/login/email/start` + `/verify` + `/select` w/ stateless signed `twh_email_otp` backup cookie), **TroopWebHost credentials** (`/api/auth/login/twh`), or opt-in dev demo mode (`ENABLE_DEMO_LOGIN=true`), issuing an `HttpOnly`, `SameSite=Lax` 90-day `twh_session` cookie. Legacy phone login, `COORDINATOR_PASSWORD`, and hardcoded `TROOP_APP_KEY` default are retired.
  - Capabilities (`canView`, `canDrive`, `canCoordinate`, `canAdmin`) and `primaryRole` (`Site Admin`, `Coordinator`, `Driver`, `Scout`) are defined canonically in `config/security-policy.json` (`src/config/policies.js`), resolved live from `45973`/`46073`/`45897`, and displayed on `/admin?tab=security`.
  - Shared frontend shell modules in `public/shared/` (`auth.js`, `ui.css`, `person-utils.js`, `toast.js`, `tabular-export.js`, `all-cars-drawer.js`, `event-cache.js`, `coord-offline-queue.js`).
- **Modular Backend & Pluggable Storage (`storage.js`, `secrets-vault.js`):**
  - Zero-cycle modules under `src/config/` (`settings.js`, `policies.js`), `src/domain/` (`identity.js`, `compliance.js`, `carpool.js`), `src/auth/sessions.js`, `src/notifications/engine.js`, `src/twh/` (`session.js`, `roster.js`, `events.js`, `comment-bridge.js`), and `src/diagnostics/logger.js`; `server.js` re-exports public/test symbols.
  - Storage options: **Private GitHub Repository** (preferred prod backing), **Local Disk `DATA_DIR`** (or both composed together with Pull/Push sync), plus `memory` fallback — atomic local writes, merge-safe `storage.updateJson()` / `storage.appendLines()` (jittered 409/422 retries), AES-256-GCM encrypted `config/secrets.enc.json`, and `ensureRuntimeConfigReady()`.
  - Default white-label branding is `Troop App` when empty; when `organizationName` is set, `displayName` matches it directly without appending `" Data"`.
- **`cache/roster/` Mock-CDN & `ETag`/`304` Dirty Checks:**
  - `config/cache-policy.json` defines all browser & server TTLs (reported read-only on `/admin?tab=caching`).
  - Consolidated snapshots under `cache/roster/`: `roster-bundle.json` (24h soft SWR), `member-directory.json` (24h soft SWR, 4-layer disposable-session / sequential / CSV-checked / per-role partial-scrape guard — never advances timestamps or writes partial snapshots to GitHub), and `adult-training.json` (12h soft SWR). All three are content-hash gated with a **14-day hard expiry ceiling** and proactive sequential background refreshes via `maybeRefreshStaleRosterCaches()`.
  - Role-scoped `ETag` / `304 Not Modified` on `/api/events/:id/carpool`, `/api/events`, `/api/home`, and `/api/roster` (bypassed on `?forceRefresh=true`). Shared client key `twh_event_carpool_${eventId}` unifies all event pages.
  - Persisted content-hash-gated `cache/event-details.json` (15m soft SWR / 14d hard cap, surfaced on `/admin?tab=caching`, cold partial clobber guard, `FormLogin` retry), boot storage-only hydration, parallelized TWH auth + storage reads on `/api/events/:id/carpool`, and decoupled Next-Outing pre-warm (parallel lite CSV + details warm followed by in-place upgrade).
- **Clean Extensionless Routes, Public Guides, Ribbon UI & Smart View-Mode Routing:**
  - `/faq`, `/seatbelt-law`, and `/images/*` load unauthenticated with a minimal public top bar (`Sign In` preserving `returnTo` + `#hash`); `GET /api/faqs` is session-optional (`membersOnly` flag, existing public / new private by default, sticky `.troop-pwa-toast` sign-in footer bar, Restore Defaults retired); `/seatbelt-law` progressively loads Scout Booster Plan only when signed in; `/login` links to `/faq` with `<details>` **Sign In** collapsed unless `?returnTo=`/`?signin=1` is present (bare `/` redirects to `/login`).
  - All `*.html` page routes return `404` (guardrail-enforced). Server-side UA + sticky `troop_view_mode` cookie stamp `data-server-view-mode` on `/carpool` and route `/coordinator` between desktop (`coordinator.html`) and mobile (`coordinator-mobile.html`).
  - Pages: `/` (Member Home), `/events`, `/driver?id=:id` (canonical `PUT /api/events/:id/drivers/me`; `my-driver-update` and `/api/roster-summary` aliases removed), `/carpool?id=:id`, `/coordinator?id=:id` & `/coordinator-mobile?id=:id`, `/roster`, `/admin`, `/notifications`, `/faq`, `/seatbelt-law`, `/style-guide`, `/login`, `/setup`, `/unsubscribe`.
- **Notifications, Threaded Email & OTP Formatting (`src/notifications/engine.js` + `notifications.js`):**
  - Unified per-channel policy engine (`inApp`, `push`, `email`, disabled `sms`) across 13 types with defaults (`90d` In-App / `90d` Push / `60d` Email, `06:00 PT` digest every 2 days, quiet hours `22:00`–`06:00` PT, compliance footer shown by default, `logistics_change` off), VAPID Web Push with SW unread collapsing, rollout scopes (`admins_only` etc.), dev-only tester guardrails, and zero-cron opportunistic sweeps via `GET` / `/api/health`.
  - **Email Threading & OTP Caveat:** `buildThreadHeaders` emits RFC 5322 `In-Reply-To`/`References` (`login`, `event-<id>`, `general`). Gmail requires matching **subjects** to merge threads, so OTP subjects intentionally use `Security Code: ######` with one contiguous 6-digit block (`123456`) for reliable lock-screen/copy-code detection.
- **Offline Campout Mode & Phase 2 Coordinator Scratchpad:**
  - `public/sw.js` (`troop-shell-v12` / `troop-photos-v1`) caches read-only navigation shells, `/shared/*` (`no-cache` revalidation), and Azure Blob photo thumbnails (with thumbnail fallback for full-size photos), while **never** caching `/api/*`.
  - `auth.js` keeps non-secret `troop_offline_user_v1`, probes `/api/health?_probe=` with verified reconnect backoff (`[0, 1200, 2500, 4500, 8000]` ms), and purges caches/queues on logout/`401`.
  - `event-cache.js` supports per-event `📥 Save Offline` pinning; `coord-offline-queue.js` powers warm-amber `/coordinator-mobile` offline editing (adult vehicles + `seatBelts` defaults), `baseSnapshot` conflict tracking, global pending-sync bar, `/carpool` banner, and universal 1-tap `🚀 Sync Now` with clean (green) vs. conflict (red) UX and background form warmup.
- **Diagnostics, Git Squash Tools & Opt-In GA4:**
  - `src/diagnostics/logger.js` buffers daily segmented `logs/diagnostics-YYYY-MM-DD.jsonl` (`250 KB` rotation, retention pruning, secret/OTP redaction, fingerprint dedupe, 8-step client breadcrumbs via `POST /api/telemetry/client-errors`, GCP JSON `stderr`, timed verbose HTTP capture, `10m` batch flush + priority client-error flush).
  - Guarded Site-Admin Git history squash via `POST /api/storage/squash` (`confirm: "SQUASH"`), CLI snippet in `/admin?tab=storage`, and `docs/data-repo-template/.github/workflows/squash-history.yml`.
  - Opt-in GA4 (`analyticsEnabled: false` default) emits zero Google scripts until enabled with a valid `G-...` ID. When enabled, `server.js` injects `gtag.js` server-side into `<head>` on `/login` (`send_page_view: true`, anonymous) and authenticated `/` (`send_page_view: false`, upgraded by `auth.js` without duplicate script tags) so Google's validator detects `app.troop402.org` without login. Adults send numeric `twh_<digits>` (omitted during View-As preview); Scouts stay anonymous (`null`); `/admin?tab=diagnostics` includes a browser-local bulk CSV/text decoder.

---

## 6. Long-Term Architecture Roadmap & Explorations

- **Storage Direction (Private GitHub Repo Preferred; Managed DB Only a Brainstorm):** The current **private GitHub data repository** is the preferred long-term backing with **no active plans to replace it** — it is simple, free, versioned, auditable, and easy for any troop to set up by creating their own private GitHub organization/repo. A free managed DB (e.g., Turso SQLite, Supabase, or Neon PostgreSQL) remains strictly a low-priority brainstorming possibility if scale or analytics needs ever outgrow GitHub-backed JSON.
- **Phase 5 — Frontend Extraction:** Once schemas stabilize, extract `public/` into a separate static repo (GitHub Pages / Vercel) consuming `openapi/openapi.yaml` as the decoupled API boundary.
- **Automated SMS Landscape (Future Consideration):** Carrier email-to-SMS gateways (`@vtext.com`, `@txt.att.net`) are deprecated/throttled, and cloud 10DLC SMS requires EIN vetting + ongoing TCR fees. The zero-cost native `sms:` Group SMS launcher is already shipped; if automated outbound texting is ever funded, **Twilio Toll-Free SMS** (~$2–$3/mo, bypasses 10DLC) is the simplest candidate over Remind (no public API) or self-hosted Android relays.
- **Why the `0.1.0-alpha` DB Prototype Was Originally Shelved:** Early explorations prototyped a standalone SQL signup portal (`public/wireframe.html`), but it was shelved once HTTP POST persistence to TWH Form `3707` proved viable — keeping TWH as the single source of truth with zero dual-write drift or DB hosting cost. Those designs remain in git history if Troop 402 ever outgrows TWH-backed persistence.
