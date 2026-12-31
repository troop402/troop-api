# AGENTS.md — Project Contract

Behavioral promises and regression guardrails for this project. Historical decisions, release notes, and shared conversation memory live in [`AGENTS_CONTEXT.md`](AGENTS_CONTEXT.md); the machine-readable API contract lives in [`openapi/openapi.yaml`](openapi/openapi.yaml); the authoritative UI & design contract lives in [`public/style-guide.html`](public/style-guide.html) (`/style-guide`, backed by `public/shared/ui.css`).

> **HARD SIZE LIMIT (`<= 24,000` bytes):** Keep this file strictly under **24,000 UTF-8 bytes** (enforced by `tests/static-guardrails.test.js`) so AI agents can load it inline without truncation.

---

## 1. Purpose & Scope
- 1.1 Bridging TroopWebHost (TWH) and troop ops (carpool, roster, compliance, notifications).
- 1.2 Currently in alpha. Deliberate breaking changes are allowed when documented and tested.
- 1.3 Host-agnostic, white-label adaptable for other troops, emphasis on free-tier hosts and open source.

## 2. Core Promises
- 2.1 **Lightweight runtime:** Prefer direct HTTP/ASP.NET over headless browsers (Playwright/Puppeteer).
- 2.2 **TWH = system of record:** Roster, member IDs/photos, training, and event `signupDeadline` originate from TWH.
- 2.4 **ETags:** Role-scoped ETags and honor `If-None-Match` (`304`, bypassed on `?forceRefresh=true`).
- 2.5 **Vanilla-JS & past-event guardrails:** Verify every helper called in inline `<script>` click handlers is defined on-page or in loaded /shared/*; handle past-event fallbacks for outings outside upcoming-only caches.

## 3. Core Behavior, TWH Transport & Auth
- 3.1 **Extensionless routes & view-mode routing:** All `*.html` URLs return `404`. Canonical routes: `/`, `/events`, `/carpool?id=:id`, `/coordinator?id=:id`, `/coordinator-mobile?id=:id`, `/driver?id=:id`, `/roster`, `/faq`, `/notifications`, `/admin`, `/style-guide`, `/seatbelt-law`, `/unsubscribe`, `/login`, `/setup`. Server-side UA + `troop_view_mode` cookie stamp `data-server-view-mode` on `/carpool` and route `/coordinator`.
- 3.2 **TWH CSV quirk:** `ReportFormat=XLS` returns UTF-8 CSV w/ BOM; `XLSX` returns `500`. Request `CSV` first, retry once w/ `XLS`, de-duped in flight.
- 3.3 Return clear HTTP errors for missing config/upstream failures—never silent empty successes.
- 3.4 **4-Capability Auth:**
  - **Login & sessions (`/login`):** Sign in via 6-digit Email OTP (`/api/auth/login/email/{start,verify,select}` with signed `twh_email_otp` backup cookie), TWH credentials (`/api/auth/login/twh`), or dev-only demo login (`ENABLE_DEMO_LOGIN=true`). Issues a 90-day `HttpOnly`, `SameSite=Lax` `twh_session` cookie.
  - **Capabilities (`canView`, `canDrive`, `canCoordinate`, `canAdmin`):** Defined in `config/security-policy.json` (`src/config/policies.js`, read-only on `/admin?tab=security`), resolved live from TWH (`45973`/`46073`/`45897`), plus Site Admin `previewRole`. Users removed from TWH lose roles immediately (`OWNER_EMAIL` always stays admin).
  - **Protected APIs & public guides:** Every live `/api/*` route requires an authenticated session (`requireUserAuth`/`Driver`/`Coordinator`/`Admin`) with no default app-key fallback, except session-optional `GET /api/faqs` (public FAQs anonymously, all FAQs when signed in; `POST /api/faqs` stays `requireCoordinatorAuth` without `reset`). `/faq`, `/seatbelt-law`, and `/images/*` load unauthenticated with a minimal header bar (Sign In link); `/seatbelt-law` progressively loads Scout Booster Plan only when signed in; `/login` links to `/faq` with Sign In collapsed unless `?returnTo=`/`?signin=1` is present (bare `/` redirects to `/login`).

## 4. Endpoint Invariants & TWH Quirks
Route paths, HTTP methods, auth scopes, and JSON schemas live canonically in [`openapi/openapi.yaml`](openapi/openapi.yaml) (Redocly-validated in CI). Below are only the behavioral invariants and TWH quirks not captured there.

### A. `GET /healthz` & `GET /api/health`
- Unauthenticated `200 OK`. External `/api/health` pings (no `?_probe=`, non-`GoogleHC`) trigger bounded (`<=20s` awaited) morning-digest & stale `cache/roster/*` sweeps; `GoogleHC` & `?_probe=` stay non-blocking.

### D. `GET /api/events`
- Defaults: `eventHorizonDays` `180` (`14–365`), `pastEventGraceDays` `3` days; `sidecarSummaries` uses a single `listEventStateIds()` call.

### E. `GET /api/events/:id/carpool`
- **Dual Compliance:** `isCompliant: true` requires BOTH current SYT (never `YPT`) AND CA AB-506 (Mandated Reporter + Live Scan). Flagged unconditionally for all registered drivers (`Y`/`?`/`N`).
- **Comment Resolution (`src/twh/comment-bridge.js`):** Primary > nickname (if unowned); collisions flag `clarificationsNeeded`; token tracking prevents double-claim; self-refs reserve driver seat (`passengerSeats = max(0, seats-1)`); explicit open-seat counts override derived totals (see §10.14 for rider order & §11.6 for `relatedScouts` priority).
- **TWH links & privacy:** `twhSignupUrl` uses `Menu_Item_ID=45926&Form_ID=3707` (warmup `Stack=2`; `45888` is Training `403`). `eventCompliance` applies the `>72h` Part C rule. Strips non-family contacts for non-coordinators.

### H. Driver Updates (`PUT /api/events/:id/drivers/:driverId`, `driver-update`)
- Canonical `PUT` allows `canDrive` self (`me`/own ID) or `canCoordinate` any (`driver-update` = `canCoordinate` desktop conflict-checked save).
- Saves `schemaVersion: 2`, `source: "app"` keyed by `adult:<id>` in `events/event-<id>-state.json`. Best-effort `<=100`-char writeback (`BOTH`/`TO`/`FROM (seats): First L`, no initial periods) to Form `3707` (`45926`, `OLDCB...`) when `twhCommentWritebackEnabled`.
- Concurrency: `normalizeCommentForComparison` (ignores whitespace/case/periods); `409` unless `force: true`; `>100` chars → `400`.
- **Pre-Warmed Forms:** Cache Form `3707` HTML (`cachedEventForms`, `3 min` TTL, `activeWarmupPromises` dedupe); auto-invalidate & retry live on save failure.

### J. `GET /api/events/my-signups` & `GET /api/events/my-summary`
- `/my-signups`: TWH `Menu_Item_ID=59976` (5-min cache, invalidated on writes) merged w/ `listEventStateIds()` sidecars (catches `Driving Only` / `Attending=N`). `/my-summary`: up to `30` numeric `?ids=...` (concurrency `3`, `skipTraining: true`).

### N. Notifications Engine (`src/notifications/engine.js`)
- 13 types across `inApp`/`push`/`email`/disabled `sms`; defaults `90d` In-App / `90d` Push / `60d` Email, `06:00 PT` digest q2d, quiet `22:00–06:00 PT` (urgent bypasses, never in-app), compliance footer on, `logistics_change` off, ledger `notifications/dispatch-ledger.json`, zero-cron sweeps on `GET` & external `/api/health`. Email threads: RFC 5322 `In-Reply-To`/`References`; OTP subject `Security Code: ######`.

### P. Roster, Group SMS & Self-Service
- `GET /api/roster`: Active members only (excludes `Left Unit`), `vehicle`/`seatBelts` on adults only, TWH Azure Blob `photoThumbUrl`/`photoUrl`, role-scoped scout contacts & compliance (own family + `canCoordinate`).
- **Group SMS:** Roster, All Cars, and My Car `Text Parents/Adults` show typed phone icons (`cell` vs other), preselect cells first (excluding current user), cap at 20 recipients w/ overflow notice, offer single-line `Clear`, and build OS-aware `sms:` links.
- **Deadlines:** `signupDeadline` comes from TWH Form `5429` (never overridden locally) and locks self-service attendance after deadline/past events.

## 5. Security & Operational Promises
- 5.1 **Master key & secret encoding (`secrets-vault.js`):**
  - **`APP_SECRETS_MASTER_KEY` (64-char hex):** Lives exclusively in host env vars / local `.env` — never in persistent storage or git. Derives both the AES-256-GCM encryption key and session-signing secret via HKDF-SHA256.
  - **Host env secrets (`enc:v1:...`):** Encrypt bootstrap tokens as `enc:v1:<base64(iv[12]|ciphertext|tag[16])>` (AES-256-GCM, Web Crypto compatible).
  - **App vault (`config/secrets.enc.json`):** Stores live secrets AES-256-GCM encrypted under the same master key. Rotating `APP_SECRETS_MASTER_KEY` requires re-encrypting both `enc:v1:...` env vars and vault secrets (`docs/ENV_AND_SETTINGS.md`).
- 5.2 Never expose TWH credentials in browser code or request bodies.

## 6. Documentation & CI Promises
- 6.1 Maintain four synced authorities: behavior (`AGENTS.md`, `AGENTS_CONTEXT.md`, `docs/`), API (`openapi/openapi.yaml`), UI (`public/style-guide.html` / `/style-guide` + `public/shared/ui.css`), and tests.
- 6.2 `openapi/openapi.yaml` is validated in CI via Redocly.
- 6.3 CI runs OpenAPI validation + offline tests (`npm test`) on PRs and pushes to `main`.
- 6.4 Behavior, endpoint, or shared-UI changes update docs, `openapi/openapi.yaml`, `public/style-guide.html`, and tests together.
- 6.5 **Setup Doc Sync:** Changes to setup, env vars, `enc:v1:...`, storage, hosting, email, auth, or Admin Settings update only the matching guides across `docs/` and `docs-site/src/content/docs/`. Keep guides host-agnostic and email-provider neutral; frame storage as two composable options (Private GitHub Repository and Local Disk `DATA_DIR`). Verify `cd docs-site && npm run build` (keep `#app_secrets_master_key` and `#owner-email` anchors) and `npm test`.
- 6.6 **Test Standards:** Offline suites import `./helpers/isolate-env.js` first (never touch live `./data/` or GitHub) and prefer `tests/helpers/harness.js`. Keep source-scanning checks in `tests/static-guardrails.test.js`. Every new `/api/` route must be in `openapi/openapi.yaml` and tested (`LEGACY_UNDOCUMENTED_API_ROUTES` stays empty).

## 8. Change, Branching & URL Delivery Policy
- 8.1 Behavior changes must be intentional and documented; prevent silent regressions.
- 8.4 **Dev & Branching:** "dev" means the local environment (`npm run dev`). Work directly on local `main` (no `dev/*`/`feat/*` branches unless asked; only short-lived `release/*` at PR merge time). Never push, open PRs, or deploy without explicit user instruction.
- 8.6 **Summary URL Delivery:** Every change summary includes clickable Home links plus optionally some specific page(s) touched using the deployment's configured dev and prod base URLs.

## 10. Client Caching, Dirty State & Sync Contract
- 10.1 **Optimistic Caching Philosophy & Two-Tier Policy (`config/cache-policy.json`, pushed via `/api/auth/me`):**
  - **Philosophy:** Show cached data fast (browser `localStorage` or persisted `cache/*` snapshots) even if slightly stale, then quietly check TWH in the background and update automatically when something changed—without making users wait on slow scrapes or rely on manual hard refreshes (content-hash gated so unchanged checks never write to GitHub).
  - **Non-edit pages** (`/`, `/events`, `/carpool`, `/roster`, `/faq`, `/seatbelt-law`): render `localStorage` at 0ms within TTL (`2d`; `14d` Roster; never age-expired offline/pinned) + background `If-None-Match` (`304`); roll back cache-render errors cleanly.
  - **Edit pages** (`/coordinator`, `/coordinator-mobile`, `/driver`): loading splash while revalidating via `If-None-Match`. Desktop Coordinator keeps drafts (`twh_coord_draft_${id}`) for conflict detection; `/admin` is always live.
- 10.2 **Non-Interruptive Sync Pill:** Background refreshes never blank rendered data; report via `TroopAuth.trackSync(...)` / `setSyncState(...)`. Explicit refresh sends `?forceRefresh=true`.
- 10.6 **Shared Event Cache (`public/shared/event-cache.js`):** Single user/role-scoped key `twh_event_carpool_${id}`; lite `?includeDetails=0` never downgrades full entries.
- 10.7 **Cache vs. Dirty State:** `twh_event_carpool_${id}` is read-only cache. Clean rows adopt fresh server truth; only `isDriverTrulyDirty`/pending debounce/in-flight writeback rows lock during refresh.
- 10.10 **Save UX:** Saving overlay blocks input until writeback settles; failures preserve edits in `localDraft`/`pendingDriversToSync` with retry (never mark clean on failure).
- 10.11 **Cross-Leg & Note Budget:** Identical ambiguity resolution offers cross-leg apply; Driver Note dialog shows live vs. proposed comment and enforces 100 chars.
- 10.13 **Stale Draft Escalation:** Desktop drafts >20 min old or on a shifted TWH baseline escalate to discard (recommended) vs. force-overwrite modal.
- 10.14 **Rider Order:** Preserve `textIndex` order end-to-end—never alphabetically re-sort comment riders.
- 10.15 **Dirty-Aware Rebuild:** Purge non-dirty `twh_coord_draft_${id}` on load; reloads/explicit refreshes pass `?forceRefresh=true`.
- 10.18 **Non-Attending Nicknames:** Check `NICKNAMES` & `relatedScouts` on non-attending claims, strip names/stopwords from notes, and save rows directly from dirty icon.

## 11. Authoritative Family Relationships & Contacts
- 11.1 Adult-scout relationship (parent) links come exclusively from TWH `52053`, `52055`, and `45897`—no address/phone/surname guessing.
- 11.2 Scouts carry `relatedAdults[]`; adults carry `relatedScouts[]`. Records include canonical `name` (`"Last, First"`) and `displayName` (`"First Last"`). Compact labels use `(Related)`; card/modal headings use Related Adults.
- 11.3 Parse quoted nicknames (`Last, First "Nickname"`) and index raw, display, and `NICKNAMES` variants.
- 11.4 `areExactSamePersonName` merges identical token sets; differing nicknames stay separate.
- 11.5 Deduplicate phones by 10-digit number and format `(XXX) XXX-XXXX`.
- 11.6 Prefer `relatedScouts` over shared surnames in ambiguity resolution (Passes 3A, 3B, 6) and Coordinator Ambiguity Modal.

## 12. Cross-Page UI, Data & Feature Consistency
- 12.1.2 **Authoritative Style Guide (`/style-guide`):** `public/style-guide.html` + `public/shared/ui.css` are the authoritative UI contract alongside `AGENTS.md` and `openapi/openapi.yaml`. Reference them before building or styling pages, and update them whenever shared components, tokens, or UI patterns in `public/shared/` change (CI-checked by `tests/static-guardrails.test.js`).
- 12.1.3 Portal pages (`/`, `/events`, `/driver`, `/admin`, `/roster`) use mobile-first `.troop-card-grid`; desktop tables (`/carpool`, `/coordinator`) keep density >`768px` and `.troop-responsive-table` + `data-label` on mobile.
- 12.1.4 **Style-Guide-First:** Add reusable button/card/badge variants to `public/shared/ui.css` and `/style-guide` FIRST. Inline `style="background:...;color:..."` on interactive buttons is forbidden.
- 12.2 Filter carpool-eligible events strictly via server `ev.isCarpoolCandidate`. Uniform `Carpool Events (N)` / `All Events (N)` toggle backed by `/api/events`.
- 12.3.1 Every authenticated HTML page loads `/shared/ui.css`, `/shared/person-utils.js`, `/shared/auth.js` (plus `/shared/event-cache.js` on event/portal pages).
- 12.3.2 Show only the single highest `user.primaryRole` (`Site Admin` > `Coordinator` > `Driver` > `Scout`).
- 12.3.3 Edge-to-edge fixed single-line header (`position: fixed; top: 0; left: 0; right: 0`); mobile drawer + circular avatar popover. No unscoped bare `header {` CSS rules.
- 12.4 **Offline Campout Mode:**
  - `public/sw.js` (`troop-shell-v12`, `troop-photos-v1`) caches read-only shells, `/shared/*` (`no-cache`), icons, Azure Blob thumbnails (thumb fallback for full-res); **never** `/api/*`.
  - `TroopAuth` boots offline from `troop_offline_user_v1` only on network failure (never `401`), probes `/api/health?_probe=` w/ backoff, purges storage + SW caches on logout/`401`. Home auto-pins next outing + Roster.
  - `/coordinator-mobile` + `coord-offline-queue.js` queue edits (adult `vehicle`/`seatBelts`), track `baseSnapshot` conflicts, expire (end+1d or 14d), show pending bar & `/carpool` banner, 1-tap `🚀 Sync Now`.
- 12.5 **Canonical Storage & 4-Layer Photo Guard:**
  - Paths: `config/{app-settings.json,secrets.enc.json,vapid-keys.json,faqs.json}`, `cache/roster/` (`roster-bundle.json` 24h, `member-directory.json` 24h, `adult-training.json` 12h — hash-gated, 14d hard cap), `cache/event-details.json` (15m soft SWR, 14d hard cap, hash-gated `5429`/`180`/`45925` metadata; refreshed live on `?forceRefresh=true`), `cache/event-participation-<id>.json`, `users/{member-profiles,push-subscriptions}.json`, `notifications/{dispatch-ledger,digest-queue}.json`, `events/{event-settings,event-<id>-state}.json`, `logs/diagnostics-YYYY-MM-DD.jsonl`, `audit/audit-event-*.jsonl`.
  - **Cold-start & Next-Outing warming:** On boot, chain storage-only `hydrateRosterFromStorage()` + `hydrateEventDetailsCache()` (zero TWH calls). Overlap storage hydration with TWH auth in `GET /api/events/:id/carpool`, and pre-warm at most 1 closest upcoming `isCarpoolCandidate` outing in the background from `/api/home` & `/api/events` (deduped in flight, silent on error).
  - **`member-directory.json` 4-layer guard:** (1) disposable TWH session (`cacheSession: false`) + sequential fetches; (2) pagination + Roster CSV (`45897`) `>=85%` check w/ retry; (3) per-role monotonic guard (`<70%` IDs, `<75%` photos, or incomplete role keeps prior); (4) `warn` log without advancing freshness or saving partials.
  - Merge-safe `storage.updateJson()` (409/422 retries, atomic local rename); `secrets-vault.js` never caches empty vaults; `ensureRuntimeConfigReady()` coalesces cold reads; audits log `change` & deduped `state_snapshot`.
- 12.7 **Home Sync & Empty-CSV Safety:** `index.html` runs Stage 1 + 2a (`59976`) + 2b (`/my-summary`, chunks of 3) in one `trackSync(...)`. `fetchEventSectionCsvWithStatus` never invalidates TWH sessions on HTTP 200 empty CSV bodies. `buildCanonicalMyCarSummary` outputs split TO/FROM legs uniformly.
- 12.8 **Desktop Ribbon & Carpool Layout:** Desktop uses `.troop-ribbon`; Carpool orders TO → FROM → Combined Adults & Drivers → Scouts + full-width Family Attendance.

## 13. White-Label, Console, Diagnostics & Modular Backend
- 13.1 Default brand is generic `Troop App` (`getAppBranding()`); shared CSS/classes use `.troop-*`.
- 13.2 `/` shows Next Outing, 2-tier notifications (sticky compliance vs. dismissable `venmo:*`/`ride:*`), Compliance Hub, profile write-back (Forms `127`/`110`; email changes via `POST /api/me/email-change-request`), opt-in Venmo consent, 2-state CA AB 435 booster toggle (`''`/`'needs_booster'`), pinned FAQs. `/events` shows logistics chips; `/faq` serves `#<slug>`; `/seatbelt-law` hosts AB 435 5-Step Fit Test.
- 13.3 **Role-Scoped `/admin` & Modules:** Coordinators: Events (`📦 Logistics`), Roster Health, Audits, FAQs, Cache Policy (`?tab=caching`), Roles (`?tab=security`). Admins also: Pinning, CSV Export, Notifications/Unsubscribed, Settings, Storage, Diagnostics (`?tab=diagnostics`). Zero-cycle modules: `src/config/{settings,policies}.js`, `src/domain/{identity,compliance,carpool}.js`, `src/auth/sessions.js`, `src/notifications/engine.js`, `src/twh/{session,roster,events,comment-bridge}.js`, `src/diagnostics/logger.js` (`server.js` re-exports).
- 13.4 **Diagnostics, Squash & GA4:** `logs/diagnostics-YYYY-MM-DD.jsonl` (`250 KB` rotation, retention pruning, SHA-256 dedupe, secret/OTP/header redaction, 8-step breadcrumbs via `POST /api/telemetry/client-errors`, default `info`, timed verbose, `10m` + `SIGTERM` flush, immediate `critical` flush + email). Guarded `POST /api/storage/squash` (`{ confirm: "SQUASH" }`) + `squash-history.yml`. Opt-in GA4 (`analyticsEnabled: false` default): zero Google scripts until `G-...` set; server-side `<head>` `gtag.js` on `/login` (`send_page_view: true`) and `/` (`send_page_view: false`, upgraded by `auth.js`); adults `twh_<digits>` (HMAC `u_<hex>`, none in View-As), scouts `null`; CSV decoder on `/admin?tab=diagnostics`.
