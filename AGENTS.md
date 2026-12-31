# AGENTS.md — Behavioral Contract & Guardrails (`troop-api`)

> **HARD SIZE LIMIT (`<= 24,000` bytes):** Keep this file strictly under **24,000 UTF-8 bytes** (enforced by `tests/static-guardrails.test.js`) so AI agents load it completely inline without truncation. Edit concisely; never grow past the cap.

Self-contained contract of active behavioral promises and regression guardrails for **Troop Data (`troop-api`)**. Historical decisions, release notes, and shared conversation memory live in [`AGENTS_CONTEXT.md`](AGENTS_CONTEXT.md); the machine-readable API contract lives in `openapi/openapi.yaml`.

---

## 1. Purpose & Scope
1.1 Zero-cost backend bridging TroopWebHost (TWH) and troop ops (carpool, roster, compliance, notifications, offline campout mode).
1.2 Active alpha (`0.3.6-alpha`). Deliberate breaking changes are allowed when documented and tested.
1.3 Host-agnostic, white-label adaptable for other troops on free-tier hosts.

## 2. Core Product Promises
2.1 **Lightweight runtime:** Direct HTTP/ASP.NET only—no headless browsers (Playwright/Puppeteer/Chromium).
2.2 **TWH = system of record:** Roster, member IDs/photos, training, and event `signupDeadline` originate from TWH.
2.3 **Server carpool cache:** `CARPOOL_CACHE_TTL_MS` (default `180s`, `config/cache-policy.json`), invalidated on writes, bypassed on `?forceRefresh=true`, upgraded in place w/ training/details. `?includeDetails=0` skips slow scrapes.
2.4 **ETags:** `/api/events`, `/api/events/:id/carpool`, `/api/home`, `/api/roster` emit role-scoped `ETag` and honor `If-None-Match` (`304`, bypassed on `?forceRefresh=true`).
2.5 **Regression guardrails (check before editing):**
  - Inline `<script>`: verify every helper is defined on-page or in loaded `/shared/*` (`node --check` misses undefined globals).
  - CSS overrides: changing `background` on an existing class requires checking/setting contrasting `color`.
  - Mobile wrapping: secondary actions (`Text Group`, `Text Parents`) go on their own bottom row; sticky action bars stay `flex-wrap: nowrap` w/ compact labels.
  - Producer shapes & past events: inspect real producer shapes (`Map` vs object, `getNameVariations()` keys without commas, `evaluateMemberCompliance()`) and past-event fallbacks outside upcoming-only caches.

## 3. Core Behavior, TWH Transport & Auth
3.1 Health: `/healthz` (internal host probe), `/api/health` (external uptime & client `?_probe=`).
3.2 **TWH CSV quirk:** `ReportFormat=XLS` returns UTF-8 CSV w/ BOM; `XLSX` returns `500`. Request `CSV` first, retry once w/ `XLS`, de-duped in flight.
3.3 Return clear HTTP errors for missing config/upstream failures—never silent empty successes.
3.4 **4-Capability Auth:**
  - `/login`: **6-digit Email OTP** (`/api/auth/login/email/{start,verify,select}` + signed `twh_email_otp` backup cookie), **TWH creds** (`/api/auth/login/twh`), or opt-in dev demo (`ENABLE_DEMO_LOGIN=true`) → `HttpOnly`, `SameSite=Lax`, 90d `twh_session` cookie. Legacy phone login, `?token=`, `COORDINATOR_PASSWORD` retired.
  - Capabilities (`canView`/`canDrive`/`canCoordinate`/`canAdmin`): canonical in `config/security-policy.json` (`src/config/policies.js`, read-only `/admin?tab=security`), live from TWH `45973`/`46073`/`45897`, plus Admin `previewRole`. Removed users lose stale roles immediately (`OWNER_EMAIL` stays admin).
  - All live `/api/*` require session auth (`requireUserAuth`/`Driver`/`Coordinator`/`Admin`). `TROOP_APP_KEY` has no default (`POST /api/auth/token` → `403` unconfigured).

## 4. Active Endpoint Contracts

### A. `GET /healthz` & `GET /api/health`
- Unauthenticated `200 OK`. External `/api/health` pings (no `?_probe=`, non-`GoogleHC`) trigger bounded (<=20s awaited) morning-digest & stale `cache/roster/*` sweeps; `GoogleHC` & `?_probe=` stay non-blocking.

### B. `POST /api/export-roster`
- `canAdmin` only. Uses server-managed TWH creds (`config/app-settings.json` + `config/secrets.enc.json`, never plaintext host env outside tests or caller-supplied). `CSV` → `XLS` fallback; returns downloadable CSV.

### C. `GET /api/roster/summary` (alias `/api/roster-summary`)
- Returns `{ totalMembers, scoutsCount, adultsCount, cachedAt, fresh }` (§10.22.1); `500` if TWH unconfigured.

### D. `GET /api/events`
- Returns outings within `eventHorizonDays` (default `180`, `14–365`) and visible through `pastEventGraceDays` (default `3` days). Accepts `days`, `forceRefresh=true`, `If-None-Match`. Includes `id`, `title`, `eventType`, `location`, `start`, `end`, `signupDeadline`, `isCarpoolHeuristic`, `carpoolOverride`, `isCarpoolCandidate`, `sidecarSummaries` (single `listEventStateIds()`), `eventHorizonDays`.

### E. `GET /api/events/:id/carpool`
- Merges drivers (`38199`), adults (`730`), scouts (`967`), roster (`45897`: `swimTest`/`swimDate`, BSA reg, medicals, `vehicle`, `seatBelts`), and training (`46029`).
- **Dual Compliance:** `isCompliant: true` requires BOTH current **SYT** (never `YPT`) AND CA **AB-506** (Mandated Reporter + Live Scan). Flagged unconditionally for all registered drivers (`Y`/`?`/`N`).
- **Comment Resolution (`src/twh/comment-bridge.js`):** Primary > nickname (if unowned); collisions flag `clarificationsNeeded` (`relatedScouts` beats surname); token tracking prevents double-claim; keep `textIndex` order; self-refs reserve driver seat (`passengerSeats = max(0, seats-1)`); explicit open-seat counts override derived totals.
- Links: `twhEventUrl` (`Form_ID=5429&Stack=0&Application_ID=2858&ID=${id}`), `twhSignupUrl` (`Menu_Item_ID=45926&Form_ID=3707&FK=0&ID=${id}&Stack=0`; warmup `Stack=2`; `45888` is Training `403`). Returns `twhDetails`, `eventCompliance` (`>72h` Part C). Strips non-family contacts for non-coordinators.

### F. `GET`/`POST /api/events/:id/carpool.xlsx`
- `canCoordinate`. 4-tab workbook (`Carpool`, `Summary` formulas, `Scout roster`, `Adult roster`). `POST` takes live state.

### G. `GET`/`POST /api/events/:id/tabular.xlsx`
- `canCoordinate`. Flat Cartesian workbook (frozen header, auto-filter, optional open/unassigned, `splitTripLegs`, 40+ cols; comments off in Standard). `POST` takes `customState`.

### H. `POST /api/events/:id/driver-update` & `PUT /api/events/:id/drivers/:driverId`
- `driver-update`: `canCoordinate`. Canonical `PUT`: `canDrive` self (`me`/own ID) or `canCoordinate` any.
- Saves `schemaVersion: 2`, `source: "app"` keyed by `adult:<id>` in `events/event-<id>-state.json`. Best-effort <=100-char writeback (`BOTH`/`TO`/`FROM (seats): First L`, no initial periods) to Form `3707` (`45926`, `OLDCB...`) when `twhCommentWritebackEnabled`.
- Concurrency: `normalizeCommentForComparison` (ignores whitespace/case/periods); `409` unless `force: true`; >100 chars → `400`.

### I. `GET /api/events/:id/twh-status`
- `requireUserAuth`. Force-refreshes and returns `{ eventId, driverCount, scoutCount, totalSeatsOffered, signature, timestamp }`.

### J. `GET /api/events/my-signups` & `GET /api/events/my-summary`
- `/my-signups`: TWH `Menu_Item_ID=59976` (5-min cache, invalidated on writes) merged w/ `listEventStateIds()` sidecars (catches `Driving Only` / `Attending=N`).
- `/my-summary`: Up to `30` numeric `?ids=...` (concurrency `3`, `skipTraining: true`) via `buildCanonicalMyCarSummary`.

### L. `POST /api/events/:id/my-driver-update`
- Self-scoped `canDrive` delegating to `upsertEventDriverPlan` (`403` wrong driver; `400` legacy `driverName`). Persists sidecar, writes Form `3707`, audits, detects TO/FROM conflicts, triggers notifications.

### M. `GET`/`POST /api/admin/settings`
- `canAdmin`. Clamped live settings in `config/app-settings.json` (zero restart, `{ reset: true }` supported, audits `app_settings_update`): `eventHorizonDays`, `pastEventGraceDays` (`3`), `defaultDepartureLocation`, `coordinatorNotifyEmails` (`Reply-To`), `clientAutoRefreshMinutes` (`5`), cache/warmup/session TTLs, `futureParticipationMenuItemId`, `twhCommentImportEnabled`/`WritebackEnabled`, notifications policy/timing/rollout, opt-in GA4, diagnostics.

### N. Console, Storage, Audit & Notifications
- **`canCoordinate`:** `GET /api/admin/{overview,audit}`, `POST /api/admin/event-settings/prune`, `POST /api/events/:id/{carpool-setting,logistics}`, `GET /api/events/:id/audit`, `GET /api/admin/notifications/{unsubscribed,preview}`, `POST /api/admin/notifications/{override-optout,trigger}`.
- **`canAdmin`:** Full overview, `POST /api/admin/notifications/test`, `POST /api/admin/caches/refresh`, `POST /api/events/:id/pin`, `GET /api/storage/status`, `POST /api/storage/{pull,push,squash}` (`push` SHA/`force`; `squash` `{ confirm: "SQUASH" }`), `/api/admin/diagnostics*`.
- **Notifications (`src/notifications/engine.js`):** 13 types across `inApp`/`push`/`email`/disabled `sms`; defaults **`90d` In-App / `90d` Push / `60d` Email**, `06:00 PT` digest q2d, quiet `22:00–06:00 PT` (urgent bypasses, never in-app), compliance footer on, `logistics_change` off, ledger `notifications/dispatch-ledger.json`, zero-cron sweeps on `GET` & external `/api/health`. Email threads: RFC 5322 `In-Reply-To`/`References`; OTP subject `Security Code: ######`.

### O. Global Auth Endpoints
- `GET /api/auth/{config,me}`, `POST /api/auth/login/{twh,demo,email/start,email/verify,email/select}`, `POST /api/auth/preview-role` (`canAdmin`), `POST /api/auth/logout`.

### P. Roster, Group SMS & Self-Service
- `GET /api/roster`: Active members only (excludes `Left Unit`), `vehicle`/`seatBelts` on adults only, TWH Azure Blob `photoThumbUrl`/`photoUrl`, role-scoped scout contacts & compliance (own family + `canCoordinate`), `ETag`/`304`.
- **Group SMS:** Roster, All Cars, and My Car `Text Parents` show typed phone icons (`cell` vs other), preselect cells first (excluding current user), cap at 20 recipients w/ overflow notice, offer single-line `Clear`, and build OS-aware `sms:` links.
- **Deadlines:** `signupDeadline` comes from TWH Form `5429` (never overridden locally) and locks self-service attendance after deadline/past events.

## 5. Security & Operational Promises
5.1 Never commit secrets. Host secrets live in env vars (`enc:v1:...` in prod); app secrets live in AES-256-GCM `config/secrets.enc.json`.
5.2 Never expose TWH credentials in browser code or request bodies.
5.3 Keep API spec, docs, and tests synchronized in the same change set.

## 6. Documentation & CI Promises
6.1 Maintain human docs (`AGENTS.md`, `AGENTS_CONTEXT.md`, `docs/`) and machine contract (`openapi/openapi.yaml`).
6.2 `openapi/openapi.yaml` is validated in CI via Redocly (0 errors).
6.3 CI runs OpenAPI validation + offline tests (`npm test`) on PRs and pushes to `main`.
6.4 Behavior/endpoint changes update docs and tests together.
6.5 **Setup Doc Sync (Targeted):** Changes touching setup, env vars, `enc:v1:...`, storage, email, auth, or Admin Settings update only matching files in `docs-site/src/content/docs/` and `docs/` (`first-run.md`, `index.mdx`, `email.md`/`EMAIL_SETUP.md`, `storage.md`/`STORAGE_SETUP.md`, `env-vs-settings.md`/`ENV_AND_SETTINGS.md`). Keep host-agnostic and email-provider neutral; describe storage as two composable options (**Private GitHub Repository** and **Local Disk `DATA_DIR`**, no `"Hybrid"` UI label). Verify `cd docs-site && npm run build` (keep `#app_secrets_master_key` and `#owner-email` anchors) and `npm test`.
6.6 **Test Standards & Isolation:** All offline suites import `./helpers/isolate-env.js` first (never touch live `./data/` or GitHub). Prefer `tests/helpers/harness.js`. Keep static `readFileSync` checks in `tests/static-guardrails.test.js`. Every new `/api/` route must be in `openapi/openapi.yaml` and tested (`LEGACY_UNDOCUMENTED_API_ROUTES` stays empty).

## 7. Future-Facing Promises
7.1 Optional managed DB (Phase 4) and static frontend extraction (Phase 5) remain future roadmap items.
7.2 New endpoints follow the same OpenAPI, RBAC, and test discipline.

## 8. Change, Branching & URL Delivery Policy
8.1 Alpha breaking changes must be intentional and documented; prevent silent regressions.
8.2 Update contract + tests whenever behavior changes.
8.4 **Dev & Branching:** "dev" means the local environment (`npm run dev`). Work directly on local `main` (no `dev/*`/`feat/*` branches unless asked; only short-lived `release/*` at PR merge time). Never push, open PRs, or deploy without explicit user instruction.
8.6 **Summary URL Delivery:** Every change summary includes clickable **Home** links plus the specific page(s) touched using the deployment's configured dev and prod base URLs (see local agent rules or environment config for instance-specific URLs). Canonical routes: `/`, `/events`, `/roster`, `/setup`, `/login`, `/admin`, `/driver?id=:id`, `/coordinator?id=:id`, `/carpool?id=:id`, `/notifications`, `/faq`, `/style-guide`.

## 9. Reference Summary
9.1 This file defines active promises and guardrails.
9.2 Historical context, release history, and instance notes live in `AGENTS_CONTEXT.md`.

## 10. Client Caching, Dirty State & Sync Contract
10.1 **Two-Tier Caching (`config/cache-policy.json`, pushed via `/api/auth/me`):**
  - **Non-edit pages** (`/`, `/events`, `/carpool`, `/roster`, `/faq`, `/seatbelt-law`): render `localStorage` at 0ms within TTL (`2d`; `14d` Roster; never age-expired offline/pinned) + background `If-None-Match` (`304`); roll back cache-render errors cleanly.
  - **Edit pages** (`/coordinator`, `/coordinator-mobile`, `/driver`): loading splash while revalidating via `If-None-Match`. Desktop Coordinator keeps drafts (`twh_coord_draft_${id}`) for conflict detection; `/admin` is always live.
10.2 **Non-Interruptive Sync Pill:** Background refreshes never blank rendered data; report via `TroopAuth.trackSync(...)` / `setSyncState(...)`. Explicit refresh sends `?forceRefresh=true`.
10.6 **Shared Event Cache (`public/shared/event-cache.js`):** Single user/role-scoped key `twh_event_carpool_${id}`; lite `?includeDetails=0` never downgrades full entries. Legacy `twh_coord_carpool_*`/`twh_coord_mobile_cache_*` are retired.
10.7 **Cache vs. Dirty State:** `twh_event_carpool_${id}` is read-only cache. Clean rows adopt fresh server truth; only `isDriverTrulyDirty`/pending debounce/in-flight writeback rows lock during refresh.
10.10 **Save UX:** Saving overlay blocks input until writeback settles; failures preserve edits in `localDraft`/`pendingDriversToSync` with retry (never mark clean on failure).
10.11 **Cross-Leg & Note Budget:** Identical ambiguity resolution offers cross-leg apply; Driver Note dialog shows live vs. proposed comment and enforces 100 chars.
10.13 **Stale Draft Escalation:** Desktop drafts >15 min old or on a shifted TWH baseline escalate to discard (recommended) vs. force-overwrite modal.
10.14 **Rider Order:** Preserve `textIndex` order end-to-end—never alphabetically re-sort comment riders.
10.15 **Dirty-Aware Rebuild:** Purge non-dirty `twh_coord_draft_${id}` on load; reloads/explicit refreshes pass `?forceRefresh=true`.
10.16 **Dual Seat Balance KPIs:** Dedicated pure-integer TO/FROM **Extra Seats Needed** and **Extra Seats** cards (side-by-side when legs diverge).
10.18 **Non-Attending Nicknames:** Check `NICKNAMES` & `relatedScouts` on non-attending claims, strip names/stopwords from notes, and save rows directly from dirty icon.
10.20 **Export Toasts (`TroopToast`):** Persistent preparing → downloaded toasts for `.xlsx` exports, dismissible via close, click, outside click, or `Escape`.
10.21 **Pre-Warmed Forms:** Cache Form `3707` HTML (`cachedEventForms`, `3 min` TTL, `activeWarmupPromises` dedupe); auto-invalidate & retry live on save failure.
10.22.1 Reverse-proxy alias: `/api/roster/summary` and `/api/roster-summary` behave identically (`manager.html` retired).

## 11. Authoritative Family Relationships & Contacts
11.1 Parent-scout links come exclusively from TWH `52053`, `52055`, and `45897`—no address/phone/surname guessing.
11.2 Scouts carry `parents[]`; adults carry `relatedScouts[]`. Records include canonical `name` (`"Last, First"`) and `displayName` (`"First Last"`).
11.3 Parse quoted nicknames (`Last, First "Nickname"`) and index raw, display, and `NICKNAMES` variants.
11.4 `areExactSamePersonName` merges identical token sets; differing nicknames stay separate.
11.5 Deduplicate phones by 10-digit number and format `(XXX) XXX-XXXX`.
11.6 Prefer `relatedScouts` over shared surnames in ambiguity resolution (Passes 3A, 3B, 6) and Coordinator Ambiguity Modal.

## 12. Cross-Page UI, Data & Feature Consistency
12.1.2 Shared UI lives in `public/shared/` (`ui.css`, `auth.js`, `person-utils.js`, `toast.js`, `tabular-export.js`, `all-cars-drawer.js`, `event-cache.js`, `coord-offline-queue.js`), showcased on `/style-guide`.
12.1.3 Portal pages (`/`, `/events`, `/driver`, `/admin`, `/roster`) use mobile-first `.troop-card-grid`; desktop tables (`/carpool`, `/coordinator`) keep density >`768px` and `.troop-responsive-table` + `data-label` on mobile.
12.1.4 **Style-Guide-First:** Add reusable button/card/badge variants to `public/shared/ui.css` and `/style-guide` FIRST. Inline `style="background:...;color:..."` on interactive buttons is forbidden.
12.2.1 Filter carpool-eligible events strictly via server `ev.isCarpoolCandidate` (no client regex).
12.2.2 Uniform `Carpool Events (N)` / `All Events (N)` toggle backed by `/api/events`.
12.3.1 Every authenticated HTML page loads `/shared/ui.css`, `/shared/person-utils.js`, `/shared/auth.js` (plus `/shared/event-cache.js` on event/portal pages) using `twh_session` cookies—no hardcoded app keys or password modals.
12.3.2 Show only the single highest `user.primaryRole` (`Site Admin` > `Coordinator` > `Driver` > `Scout`).
12.3.3 Edge-to-edge fixed single-line header (`position: fixed; top: 0; left: 0; right: 0`); mobile drawer + circular avatar popover. No unscoped bare `header {` CSS rules.
12.4 **Offline Campout Mode:**
  - `public/sw.js` (`troop-shell-v12`, `troop-photos-v1`) caches read-only shells, `/shared/*` (`no-cache`), icons, Azure Blob thumbnails (thumb fallback for full-res); **never** `/api/*`.
  - `TroopAuth` boots offline from `troop_offline_user_v1` only on network failure (never `401`), probes `/api/health?_probe=` w/ backoff, purges storage + SW caches on logout/`401`. Home auto-pins next outing + Roster.
  - `/coordinator-mobile` + `coord-offline-queue.js` queue edits (adult `vehicle`/`seatBelts`), track `baseSnapshot` conflicts, expire (end+1d or 14d), show pending bar & `/carpool` banner, 1-tap `🚀 Sync Now`.
12.5 **Canonical Storage & 4-Layer Photo Guard:**
  - Paths: `config/{app-settings.json,secrets.enc.json,vapid-keys.json,faqs.json}`, **`cache/roster/`** (`roster-bundle.json` 24h, `member-directory.json` 24h, `adult-training.json` 12h — hash-gated, **14d hard cap**), `cache/event-participation-<id>.json`, `users/{member-profiles,push-subscriptions}.json`, `notifications/{dispatch-ledger,digest-queue}.json`, `events/{event-settings,event-<id>-state}.json`, `logs/diagnostics-YYYY-MM-DD.jsonl`, `audit/audit-event-*.jsonl`.
  - **`member-directory.json` 4-layer guard:** (1) disposable TWH session (`cacheSession: false`) + sequential fetches; (2) pagination + Roster CSV (`45897`) `>=85%` check w/ retry; (3) per-role monotonic guard (`<70%` IDs, `<75%` photos, or incomplete role keeps prior); (4) `warn` log without advancing freshness or saving partials.
  - Merge-safe `storage.updateJson()` (409/422 retries, atomic local rename); `secrets-vault.js` never caches empty vaults; `ensureRuntimeConfigReady()` coalesces cold reads; audits log `change` & deduped `state_snapshot`.
12.6.1 **Local Dev Restart:** `node --watch server.js` tracks one inode—restart `npm run dev` cleanly after `git pull`, merge, or branch switch touching `server.js` and verify an API route (not just `/healthz`).
12.7 **Home Sync & Empty-CSV Safety:** `index.html` runs Stage 1 + 2a (`59976`) + 2b (`/my-summary`, chunks of 3) in one `trackSync(...)`. `fetchEventSectionCsvWithStatus` never invalidates TWH sessions on HTTP 200 empty CSV bodies. `buildCanonicalMyCarSummary` outputs split TO/FROM legs uniformly. Clear sticky touch `:hover` under `@media (hover: none), (pointer: coarse)`.
12.8 **Extensionless Routes & Ribbon UI:** All `*.html` URLs return `404`. Canonical: `/`, `/events`, `/carpool`, `/coordinator`, `/coordinator-mobile`, `/driver`, `/roster`, `/faq`, `/notifications`, `/admin`, `/style-guide`, `/seatbelt-law`, `/unsubscribe`, `/login`, `/setup`. Server-side UA + `troop_view_mode` cookie stamp `data-server-view-mode` on `/carpool` and route `/coordinator`. Desktop uses `.troop-ribbon`; Carpool orders TO → FROM → Combined Adults & Drivers → Scouts + full-width Family Attendance.

## 13. White-Label, Console, Diagnostics & Modular Backend
13.1 Default brand is generic **`Troop Data`** (`getAppBranding()`); shared CSS/classes use `.troop-*`.
13.2 `/` shows Next Outing, 2-tier notifications (sticky compliance vs. dismissable `venmo:*`/`ride:*`), Compliance Hub, profile write-back (Forms `127`/`110`; email changes via `POST /api/me/email-change-request`), opt-in Venmo consent, 2-state CA AB 435 booster toggle (`''`/`'needs_booster'`), pinned FAQs. `/events` shows logistics chips; `/faq` serves `#<slug>`; `/seatbelt-law` hosts AB 435 5-Step Fit Test.
13.3 **Role-Scoped `/admin` & Modules:** Coordinators: Events (`📦 Logistics`), Roster Health, Audits, FAQs, Cache Policy (`?tab=caching`), Roles (`?tab=security`). Admins also: Pinning, CSV Export, Notifications/Unsubscribed, Settings, Storage, Diagnostics (`?tab=diagnostics`). Legacy `#tab-reminders`, `/api/reminders/*`, `config/jobs-state.json` retired. Zero-cycle modules: `src/config/{settings,policies}.js`, `src/domain/{identity,compliance,carpool}.js`, `src/auth/sessions.js`, `src/notifications/engine.js`, `src/twh/{session,roster,events,comment-bridge}.js`, `src/diagnostics/logger.js` (`server.js` re-exports).
13.4 **Diagnostics, Squash & GA4:** `logs/diagnostics-YYYY-MM-DD.jsonl` (`250 KB` rotation, retention pruning, SHA-256 dedupe, secret/OTP/header redaction, 8-step breadcrumbs via `POST /api/telemetry/client-errors`, default `info`, timed verbose, `10m` + `SIGTERM` flush, immediate `critical` flush + email). Guarded `POST /api/storage/squash` (`{ confirm: "SQUASH" }`) + `squash-history.yml`. Opt-in GA4 (`analyticsEnabled: false` default): zero Google scripts until `G-...` set; server-side `<head>` `gtag.js` on `/login` (`send_page_view: true`) and `/` (`send_page_view: false`, upgraded by `auth.js`); adults `twh_<digits>` (HMAC `u_<hex>`, none in View-As), scouts `null`; CSV decoder on `/admin?tab=diagnostics`.
