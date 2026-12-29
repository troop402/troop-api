# PROJECT_CONTRACT: troop-api

This document is the human-readable promise list for the project’s current behavior. It is intentionally not a technical design document. Its purpose is to state what the service is expected to do right now, in plain language, so future AI work and human review stay aligned.

This file is not meant to explain every implementation detail. It exists to be the project’s current contract: what we are promising to deliver, and which behaviors we want to preserve as the project evolves.

---

## 1. Purpose and scope
1.1 The project exists to provide a lightweight backend for troop operations and troop data integration.
1.2 The service is intended to act as a bridge between TroopWebHost and future internal troop tools.
1.3 The project is intentionally alpha. API behavior may change, but those changes should be deliberate and documented.
1.4 The codebase is meant to stay lightweight, low-cost, and easy to host on free-tier infrastructure.

## 2. Core product promises
2.1 The application should remain lightweight enough to run on free-tier hosting without heavy runtime overhead.
2.2 The service should prefer direct HTTP access to TroopWebHost over heavy browser automation.
2.3 TroopWebHost is treated as the source of truth for roster-export workflows.
2.4 Event carpool lookups use a short-lived in-memory cache (`CARPOOL_CACHE_TTL_MS`, defaulting to `180` seconds / `3` minutes in `config/cache-policy.json`, invalidated on writes or bypassed via `?forceRefresh=true`, with in-place training/details upgrade so moving from Events/Drawer to Coordinator does not re-scrape all 3 CSVs), while drawer views (`?includeDetails=0`) skip slow TroopWebHost HTML/document scrapes; full event views fetch those details in parallel. Read endpoints (`/api/events/:id/carpool`, `/api/events`, `/api/home`, `/api/roster`) emit role-scoped HTTP `ETag` headers and return `304 Not Modified` on matching `If-None-Match` (always bypassed on `?forceRefresh=true`). Roster export/summary continues to use server in-memory caching to avoid heavy repeated scrapes.
2.5 The project should remain flexible enough to support future endpoints without requiring a full rewrite.
2.6 The codebase should remain understandable to future developers and future AI agents.

## 3. Current behavior promises
3.1 The project will expose a lightweight health check endpoint.
3.2 The health check endpoint will return a successful status when the app process is alive and able to respond.
3.3 The project will provide an export endpoint for the troop roster data.
3.4 The export endpoint will use the configured TroopWebHost account held by the server environment.
3.5 The export endpoint will retrieve the roster CSV from TroopWebHost and return it in a way suitable for browser download.
3.5.1 The service will request CSV first and may retry with the TroopWebHost XLS format if the CSV response is unusable.
3.6 The service should avoid issuing duplicate external fetches when multiple requests arrive at the same time.
3.7 The service should cache recent export data in memory to reduce redundant work.
3.8 When the export fails, the service should return a clear error rather than silently succeeding.
3.9 Missing server configuration should produce a predictable error with a clear response status.
3.10 The service enforces a 4-capability global authentication architecture:
3.10.1 Session Cookie & Auth Flows: Users authenticate via `/login` (6-digit Email OTP via `POST /api/auth/login/email/start` + `/verify` + `/select` with stateless signed `twh_email_otp` backup cookie, `POST /api/auth/login/twh`, or optional dev/testing `POST /api/auth/login/demo` when `ENABLE_DEMO_LOGIN=true`), receiving an `HttpOnly`, `SameSite=Lax` 90-day signed session cookie (`twh_session`). Legacy unverified phone login has been retired.
3.10.2 Capability Resolution (`canView`, `canDrive`, `canCoordinate`, `canAdmin`): Capability rules are defined canonically in **`config/security-policy.json`** (loaded via `src/config/policies.js` and reported live on `/admin?tab=security`, **🔐 Roles & Access**). Capabilities are derived live from TroopWebHost `45973` (User Permissions), `46073` (Task Roles), and `45897` (Roster), plus Site Admin `previewRole` inspection. Users removed from a populated `usersByUserId` map lose stale embedded roles immediately (verified `OWNER_EMAIL` retains admin access).
3.10.3 Strict Session Auth & Dormant `TROOP_APP_KEY`: All current `/api/` endpoints require authenticated user sessions (`requireUserAuth`, `requireDriverAuth`, `requireCoordinatorAuth`, or `requireAdminAuth`); `TROOP_APP_KEY` has no hardcoded default and is kept dormant for future opt-in public endpoints (`POST /api/auth/token` returns `403` when unconfigured). Query-string `?token=` auth and `COORDINATOR_PASSWORD` auth have been retired.

## 4. Expected endpoint behaviors

### A. GET /healthz
A.1 This endpoint exists for deployment and health monitoring.
A.2 It should return HTTP 200 when the service is running.
A.3 It should be minimal, fast, and not depend on external systems.
A.4 It should not require authentication.

### B. POST /api/export-roster
B.1 This endpoint exists to export roster data from TroopWebHost and requires **Site Admin (`canAdmin`)** authentication.
B.2 It should use `TWH_TROOP_URL`, `TWH_USERNAME`, and `TWH_PASSWORD` from the server environment.
B.3 It should not require callers to send TroopWebHost credentials.
B.4 It should return a downloadable CSV file when successful.
B.4.1 It should try the CSV report format first and use XLS as a fallback when necessary.
B.5 It should set reasonable response headers for file download behavior.
B.6 It should return clear JSON errors for missing fields and request failures.
B.7 It should use caching and in-flight de-duping to avoid repeated expensive requests.

### C. GET /api/roster/summary
C.1 This endpoint returns summary statistics of the troop membership roster.
C.2 It returns JSON with `totalMembers`, `scoutsCount`, `adultsCount`, and cache status (`cachedAt`, `fresh`).
C.3 It reuses the cached roster data when available or fetches fresh data when expired.
C.4 It returns HTTP 500 if server credentials are not configured.

### D. GET /api/events
D.1 This endpoint returns upcoming and in-progress troop events.
D.2 It accepts an optional `days` query parameter defaulting to the configured `eventHorizonDays` (default `180` days / ~6 months) and optional `forceRefresh=true`.
D.3 Events remain visible while in progress and until at least `pastEventGraceHours` (default `24` hours) after their start/end window for return trip carpooling.
D.4 Each event includes `id`, `title`, `eventType`, `location`, `start`, `end`, heuristic `isCarpoolHeuristic`, manual `carpoolOverride` (`events/event-settings.json`), and effective `isCarpoolCandidate`.
D.5 Stage 1 Instant Sidecars: Alongside `events`, the response includes `sidecarSummaries` (built from existing driver sidecars enumerated in 1 call via `storage.listEventStateIds()`) and `eventHorizonDays` so the home page highlights saved My Car cards on initial render without blocking on live TWH carpool scrapes.
D.6 It caches the raw scraped calendar list in memory (`eventsCacheTtlMinutes`, default `120` min) while computing `sidecarSummaries` and overrides dynamically per request.

### E. GET /api/events/:id/carpool
E.1 This endpoint returns combined carpool, attendance details, and comment intelligence for a specific event ID.
E.2 It retrieves driver registrations (`SectionID=38199`), attending adults (`SectionID=730`), and attending scouts (`SectionID=967`).
E.3 It calculates scout-centric carpool statistics: total drivers, total seats offered, total attending scouts, assigned scouts in driver notes, unassigned scouts needing rides, adult riders in vehicles, net scout seat balance (surplus/deficit), non-compliant drivers count, and leadership clarifications needed.
E.4 It cross-references driver contact details (phone, email, registered vehicle) from the cached roster and safety training compliance from both the attending adults roster (`SectionID=730`) and the Required Training By Person report (`Menu_Item_ID=46029` CSV). California State Training (`stateTraining`) requires completion of BOTH the online mandated reporter training (`AB-506`) and DOJ fingerprinting (`Live Scan`); drivers missing either requirement are marked with their specific gap (e.g. `'Missing Live Scan'`). A driver is marked `isCompliant: true` only if both BSA Safeguarding Youth Training (`sytStatus`) and California State Training (`stateTraining`) are 'Current'. Non-compliant status, metrics (`nonCompliantDriversCount`), and UI table row highlighting apply to all drivers registered on the event regardless of their attendance answer (`Y`, `?`, or `N`).
E.5 It parses driver comments against the attendee roster using layered name resolution:
E.5.1 Primary TWH Name Prioritization: The naming convention used as a scout's primary name in TroopWebHost takes absolute priority over nickname matches. If a commented name exactly matches the primary name of exactly one attending scout, it MUST always be derived as that scout.
E.5.2 Name Collision & Ambiguity: If a commented name matches the primary name of multiple attending scouts (e.g. identical first name or identical first name + last initial), it is treated as an ambiguous collision and flagged for coordinator resolution in `clarificationsNeeded`.
E.5.3 Nickname Fallback: Nicknames (e.g. Tom ↔ Thomas, Maddie ↔ Madison) are evaluated strictly as a secondary fallback only when NO attending scout possesses that name as their primary name in TroopWebHost.
E.5.4 Token Occurrence Enforcement: Tokens in a driver comment are tracked by occurrence (`countTokenOccurrences`). A word token can only be consumed once per appearance in the text, preventing multiple scouts from claiming the same word occurrence.
E.5.5 Migration to Primary Website Representation: Any editing, seat assignment by button press, or text compacting MUST seek to migrate a scout's name to the official representation used on the website (`First L` or `First Last` if collision, derived from the scout's primary TWH roster name).
E.5.6 Full-name matches and family matches are confirmed automatically. Family matching prioritizes scouts with an authoritative connection to the driver (`relatedScouts` or cross-reference linking), supporting scouts with different surnames, and falls back to matching driver surname when cross-reference data is not available.
E.5.7 Explicit open-seat notes in driver comments (e.g. "and 2 more") override derived calculations.
E.5.8 Tokens consumed by scout assignments are not re-claimed for adult passengers to prevent duplicate attributions.
E.5.9 Driver self-references (driver's own name, "myself", "me") account for the driver seat and do not occupy passenger seats. Available passenger seats are derived as `Math.max(0, seats - 1)`.
E.5.10 Ambiguous rider notes occupy passenger slots provisionally to prevent false open seat calculations.
E.6 It returns 400 for invalid or missing event IDs, and 500 if TroopWebHost retrieval fails.
E.7 It provides direct TroopWebHost URLs (`twhEventUrl` matching TWH's official Copy URL for Event `FormDetail.aspx?Menu_Item_ID=45922&Form_ID=5429&Stack=0&Application_ID=2858&ID=${eventId}`, and `twhSignupUrl` `FormDetail.aspx?Menu_Item_ID=45926&Form_ID=3707&FK=0&ID=${eventId}&Stack=0` with `Stack=0` to prevent ASP.NET session stack frame mismatch errors).
E.8 The accompanying Carpool HTML report (`/carpool`) provides an interactive Attending Scouts waitlist table with columns for Scout Name, Patrol, Ride TO, Ride FROM, Attendance Note / Comment, Permission, Medical Forms Needed, BSA Registration, and Swim Test & Date; clickable column sorting across all columns; live search across all scout attributes; and a one-click "⚡ Waitlist at Top" prioritization mode that places unassigned scouts at the top.
E.9 Attending scout records are enriched combining Event Section 967 (attendance `comment`, `permissionGiven`, `medicalNeeded`) and the troop roster (`swimTest` / `swimLevel`, `swimDate`, `bsaRegistered` status, `bsaId`, `bsaRegistrationEnds`, and medical clearance dates).

### F. GET /api/events/:id/carpool.xlsx
F.1 It generates a valid `.xlsx` binary spreadsheet workbook with `Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`.
F.2 It includes 4 tabs replicating the coordinator workbook: `Carpool`, `Summary` (with cross-checking formulas), `Scout roster`, and `Adult roster`.
F.3 In `Carpool`, available seats represent passenger seats for scouts (excluding driver: `Math.max(0, seats - 1)`), with helper availability formula columns (`=IF($C{row}<N$25, FALSE, TRUE)`), conditional formatting, and ice blue styling.
F.4 It renders "TO the event" and "FROM the event" sections with drivers, phone numbers, available passenger seats, special info/notes, and claimed scouts pre-assigned across horizontal slots 1 through 9, followed by a "WAITLIST" section.
F.5 It returns HTTP 400 for missing/invalid event IDs and 500 if TroopWebHost retrieval fails.

### G. POST /api/events/:id/carpool.xlsx
G.1 Accepts live custom working state (`toDrivers`, `fromDrivers`, `unassignedScouts`, `location`, `mapLink`) to produce an on-demand coordinator Excel spreadsheet reflective of in-browser edits.
G.2 Re-applies standard Lake Berryessa layout, data validation dropdowns, formulas, and roster references to the custom state.

### H. POST /api/events/:id/driver-update
H.1 Persists coordinator edits to a driver's comments, passenger seats, driving direction (`Both`, `To`, `From`), or driver status directly into TroopWebHost.
H.2 Submits directly to TroopWebHost's Admin Sign-Up Form (`FormReport.aspx?Menu_Item_ID=45888&Form_ID=3707`) via authenticated HTTP POST, parsing and sending ASP.NET WebForms ViewState.
H.3 TroopWebHost 100-Character Maximum Limit: Driver comments must not exceed 100 characters. Comments exceeding 100 characters are rejected with HTTP 400.
H.4 Compact Syntax & Single-Letter Surnames: Comments use compact syntax (`BOTH (seats): Scout A, Scout B.` with overlap factoring, and discrete `TO (seats): ... FROM (seats): ...`). Single-letter surnames omit periods (`Sam P, Julia B`) and sentences guarantee a single trailing period without double dots (`..`).
H.5 Functional Equivalence & False Conflict Suppression: Concurrency checks compare comments using functional normalization (`normalizeCommentForComparison`). If the live comment and the proposed comment (or live comment and baseline) are functionally equivalent (ignoring whitespace, initial periods, casing, or trailing punctuation), no HTTP 409 conflict is raised.
H.6 Provides optimistic concurrency / dirty-state conflict checking: callers may pass `baselineComment`. If the current value in TroopWebHost differs substantially from the baseline, the endpoint responds with HTTP 409 Conflict and the latest comment, unless `force: true` is supplied.
H.7 Injects discrete leg markup when TO and FROM trips are split (e.g. `TO (seats): ... FROM (seats): ...`).
H.8 Requires Coordinator authorization Bearer token (`Authorization: Bearer <token>`). Returns HTTP 401 if missing/expired or HTTP 403 if role is not coordinator.
H.9 Returns HTTP 400 for missing or invalid parameters, HTTP 409 for concurrency conflicts, and HTTP 500 for TroopWebHost submission failures.

### I. GET /api/events/:id/twh-status
I.1 Force-refreshes event carpool details to detect external changes made directly in TroopWebHost.
I.2 Returns JSON with `eventId`, `driverCount`, `scoutCount`, `totalSeatsOffered`, `signature` (string digest of drivers/seats/directions/comments), and `timestamp`.
I.3 Requires an authenticated user session (`requireUserAuth`).
I.4 Returns HTTP 400 for invalid event IDs and HTTP 500 if checking fails.

### J. GET and POST /api/events/:id/tabular.xlsx
J.1 Generates a flat Cartesian-style tabular Excel spreadsheet workbook (`.xlsx`) where each driver-rider assignment occupies its own discrete row.
J.2 Emits rows for assigned riders, extra rows for open passenger seats (`[Open Seat]`, enabled by default via `includeOpenSeats`), and rows for unassigned scouts (`(Unassigned)`, enabled by default via `includeUnassigned`).
J.3 Supports trip leg splitting via `splitTripLegs`:
J.3.1 When `splitTripLegs` is true (default), outbound (`TO`) and return (`FROM`) trips produce distinct individual rows labeled with their specific leg.
J.3.2 When `splitTripLegs` is false, identical driver-rider trips across both directions coalesce into a single row marked `Trip Leg: Both`, while asymmetric or one-way rides list `TO only` or `FROM only`.
J.4 Supports user-configurable column selection across 40+ attributes spanning trip details, adult driver data (name, cell, email, vehicle, license plate, SYT, AB506, seats), and rider data (name, patrol, rank, age, grade, parent contacts, emergency phone, permission slip, medical forms, BSA registration, swim test, and comments).
J.5 The default Standard preset provides a clean operational view without comment clutter (`adult_comment` and `rider_attendance_comment` are excluded by default from the preset).
J.6 Generates a single styled worksheet (`Carpool Tabular`) with a frozen header row (`ySplit: 1`), auto-filter enabled across all columns, subtle alternating row fills, distinctive styling for open seats and unassigned attendees, and auto-computed column widths.
J.7 `POST /api/events/:id/tabular.xlsx` accepts an optional live working state (`customState`) from the coordinator worksheet to export uncommitted in-browser edits.
J.8 Requires **Coordinator+ (`canCoordinate`, `requireCoordinatorAuth`)** authentication.
J.9 Returns HTTP 400 for invalid event IDs and HTTP 500 for generation failures.

### L. GET /api/events/my-signups
L.1 Stage 2a live signup discovery: fetches TroopWebHost's *Planned Participation In Future Events* report (`Menu_Item_ID=59976`, configurable via App Settings; CSV header `\uFEFF,Participant,Date,Event`) with a deduplicated `5`-minute in-memory cache (`config/cache-policy.json`, invalidated on any event driver/attendance write or Admin Clear Caches).
L.2 Matches rows belonging to the authenticated user or their connected scouts across the configured `eventHorizonDays` (default 180 days) and merges any saved driver sidecars (`storage.listEventStateIds()`) so `Driving Only` (`Attending=N`) entries are never missed.
L.3 Returns `{ discoverySource: 'twh_59976' | 'fallback', matchedEventIds, preliminarySummaries, scannedCount }` so the UI can reconcile stale local caches and render preliminary highlighted cards within ~1s before detailed carpool hydration completes.

### M. GET /api/events/my-summary
M.1 Stage 2b progressive ride hydration: accepts up to `30` deduplicated numeric event IDs via `?ids=...` and processes them with server concurrency `3`.
M.2 Uses `skipTraining: true` on `fetchEventCarpoolDetails` (avoiding adult training overhead on summary cards) and consults `storage.listEventStateIds()` before reading sidecars to eliminate unnecessary GitHub 404 lookups.
M.3 Serializes each carpool summary via `buildCanonicalMyCarSummary` so TWH-only and sidecar-backed drivers render identically.

### N. POST /api/events/:id/my-driver-update
N.1 Self-service driver writeback endpoint gated by `canDrive` (`requireDriverAuth`), strictly scoped to the authenticated adult driver (`403 Forbidden` if optional `driverId` targets a different member; legacy `driverName` rejected with `400`).
N.2 Formats a compact <=100-character comment for TroopWebHost Form 3707, persists rich ID-keyed driver sidecar state (`drivers` keyed by canonical `driverId`, storing `toRiderIds`/`fromRiderIds`, `departureToTime/Place`, `departureFromTime/Place`, `cargoNotes`, `extendedNotes`) into `events/event-<id>-state.json`, records an `entryType: 'change'` entry in `audit/audit-event-<id>.jsonl`, and detects TO/FROM rider conflicts.
N.3 When rider reassignments conflict with another driver, dispatches coordinator email alerts via `notifications.js` (merging `NOTIFY_COORDINATOR_EMAILS` with `appSettings.coordinatorNotifyEmails`), falling back cleanly to in-app audit logging if no email transport is configured.

### O. GET and POST /api/admin/settings
O.1 Site-Admin-only (`canAdmin`, `requireAdminAuth`) endpoints managing operational configuration in `config/app-settings.json` (range-clamped and applied immediately in memory without restarts).
O.2 Configurable keys cover `eventHorizonDays` (14–365, default 180), `pastEventGraceDays` (default `3` days), `defaultDepartureLocation`, `coordinatorNotifyEmails`, `clientAutoRefreshMinutes` (0–120, default `5`), cache/warmup/session TTLs (`eventsCacheTtlMinutes`, `rosterCacheTtlHours` [default `24`h soft SWR TTL; `14`-day hard expiry ceiling], `adultTrainingCacheTtlMinutes` [default `720`m / `12`h soft SWR TTL, `5–2880`m; `14`-day hard expiry ceiling], `eventFormWarmupTtlMinutes`, `twhSessionTtlMinutes`), `futureParticipationMenuItemId` (default 59976), and TWH comment bridge feature flags (`twhCommentImportEnabled`, `twhCommentWritebackEnabled`).
O.3 `POST /api/admin/settings` supports partial updates or `{ reset: true }` (restoring `DEFAULT_APP_SETTINGS`) and records `entryType: 'setting'`, `action: 'app_settings_update'` in `audit/audit-event-settings.jsonl`.

### P. Admin, Storage, and Audit Endpoints
P.1 Role-scoped Console & Admin endpoints: `GET /api/admin/overview` is accessible to **Coordinator+ (`canCoordinate`)** and returns role-scoped data — both Coordinators and Site Admins receive live read-only `cachePolicyReport` (from `config/cache-policy.json`) and `securityPolicyReport` (from `config/security-policy.json`), while `config/*` settings, secrets status, storage files, and notification settings remain strictly Site Admin (`canAdmin`) only. Site Admin-only endpoints: `GET /api/admin/audit` (cross-file JSONL query & download; Coordinator+ may query event audits), `POST /api/admin/event-settings/prune`, `POST /api/admin/notifications/test`, `POST /api/admin/caches/refresh`, `GET /api/storage/status`, `POST /api/storage/pull`, and `POST /api/storage/push` (with SHA conflict detection and `force` overwrite option). Notifications use a unified per-channel policy schema (`inApp`, `push`, `email`, disabled `sms` placeholder) in `app-settings.json`, separate lead windows (`travel_plan`/`carpool_shortfall`: 90d in-app, 60d push/email; `signup_deadline`: 21d/14d before deadline; `notifNearTermDays`: 14d), quiet hours (PT, urgent bypasses, never on in-app), far/near cooldown ledger (`notifications/dispatch-ledger.json`), unified multi-section HTML digest emails (events, driving/carpool, updates, passive compliance footer), unified `dispatchNotification()` routing across non-security notifications, and a host-agnostic self-gated background sweep triggered by any `GET` request including `/healthz` (no `CRON_SECRET`).
P.2 Coordinator endpoints (`canCoordinate`): `POST /api/events/:id/carpool-setting` (manual `carpoolEnabled` overrides in `events/event-settings.json`) and `GET /api/events/:id/audit`.

### Q. Global Authentication Endpoints
Q.1 `GET /api/auth/config` reports public login feature flags (`enableDemoLogin`, `sessionMaxAgeDays`).
Q.2 `GET /api/auth/me` returns the live capability-resolved session user and `previewRole` state (`401` if unauthenticated).
Q.3 Login/session routes: `POST /api/auth/login/twh`, `POST /api/auth/login/email/start`, `POST /api/auth/login/email/verify`, `POST /api/auth/login/email/select` (with stateless signed `twh_email_otp` backup cookie; unverified phone login is retired and returns `404`), `POST /api/auth/login/demo` (only when `ENABLE_DEMO_LOGIN=true`), `POST /api/auth/preview-role` (`canAdmin`), and `POST /api/auth/logout`.




## 5. Operational promises
5.1 Sensitive credentials should not be committed to the repository.
5.2 Secret values should live in environment variables or host-managed secrets.
5.3 The service must keep TroopWebHost credentials out of public browser code and request bodies.
5.4 The API contract should be kept in sync with the code, even during alpha.
5.5 Documentation should be reviewed alongside code changes when API behavior changes.

## 6. Documentation and CI promises
6.1 The project will keep both human-readable and machine-readable API documentation in the repository.
6.2 OpenAPI documentation should be treated as a contract that describes the API promises.
6.3 CI validates the OpenAPI contract and smoke-tests key endpoint behavior.
6.4 If an endpoint or response contract changes, the documentation and tests should change in the same change set.
6.5 Setup & Configuration Documentation Sync (Targeted to Save Tokens): Whenever changes touch setup, host environment variables, secret encryption (`enc:v1:...`), storage, outbound email, authentication, or Admin Console settings (`public/setup.html`, `public/admin`, `public/login.html`, `secrets-vault.js`, `storage.js`, `notifications.js`, or setup/auth/settings routes in `server.js`), inspect and update only the matching docs in `docs-site/src/content/docs/` and `docs/` (skip doc checks for unrelated carpool, roster, or Excel work):
  - Setup UX / `enc:v1:...` / `OWNER_EMAIL`: `docs-site/src/content/docs/setup/first-run.md` & `docs-site/src/content/docs/index.mdx`
  - Outbound email / 6-digit login: `docs-site/src/content/docs/setup/email.md` & `docs/EMAIL_SETUP.md`
  - Persistent storage (`GITHUB_DATA_*`, `DATA_DIR`): `docs-site/src/content/docs/setup/storage.md` & `docs/STORAGE_SETUP.md`
  - Host env vars vs. Admin Settings / key rotation: `docs-site/src/content/docs/configuration/env-vs-settings.md` & `docs/ENV_AND_SETTINGS.md`
  - Conventions: Keep `/setup` and setup docs host-agnostic (avoid Render/Unraid-specific wording); keep email providers neutral; present storage as two composable options (**Private GitHub Repository** recommended for off-site backups and **Local Disk `DATA_DIR`**, usable alone or together, avoiding "Hybrid" UI mode labels); keep *"Why can't I change this?"* explainers inside Admin Settings and docs rather than `/setup`.
  - Verification when docs change: Run `cd docs-site && npm run build` (confirming `#app_secrets_master_key` and `#owner-email` anchors remain intact) and `npm test`.
6.6 Automated Test Standards & Isolation Guardrails:
  - Test Layout & Isolation: All offline suites (`tests/smoke.test.js`, `tests/comment-parser.test.js`, `tests/roster-and-excel.test.js`, `tests/auth-and-admin.test.js`, `tests/storage-and-vault.test.js`, `tests/events-and-workflows.test.js`, `tests/static-guardrails.test.js`, `tests/routes-and-core.test.js`) MUST import `./helpers/isolate-env.js` first (and run via `node --import ./tests/helpers/isolate-env.js`) so tests never read or mutate live `./data/` or configured GitHub repos. Prefer `tests/helpers/harness.js` (`withTestServer`, `withEnv`, `withPatchedMethods`, `createMemoryStorageStub`, `makeSessionCookie`) over manual `storage.*` monkey-patching and ad-hoc `app.listen()` setup.
  - Behavior Over Fragile Internals: Prefer asserting real expected inputs/outputs, HTTP status codes, RBAC gating, persisted state, and audit logs. Reserve static `readFileSync` checks strictly for `tests/static-guardrails.test.js` (auto-discovered script compilation, Section 12 shared shell & Style-Guide-First exact-token parity, bare CSS rules, retired auth/PII scans, PWA assets, `targetMemberName` eradication, `faq.html` Markdown list rendering, Section 6.5 doc anchors, and the OpenAPI drift check). Do not assert brittle UI copy, emoji order, or raw CSS pixel values inside behavioral tests.
  - New `/api/` Routes: Every new `/api/` endpoint MUST be documented in `openapi/openapi.yaml` and covered by at least one behavioral test (auth/RBAC + primary input/output) in the same change set. `LEGACY_UNDOCUMENTED_API_ROUTES` in `tests/static-guardrails.test.js` is now empty, so every `/api/` route stays strictly 1:1 with OpenAPI.

## 7. Future-facing promises
7.1 The project may add more endpoints later for roster JSON, operational health checks, or future troop tools.
7.2 Any new endpoint should follow the same documentation and contract discipline.
7.3 Persistent database support may be added later if historical persistence becomes necessary.
7.4 Database support will not be treated as a current requirement unless the project explicitly adopts it.

## 8. Change policy
8.1 Breaking changes are allowed in alpha, but they should be intentional and called out.
8.2 The project should avoid silent regressions in endpoint behavior.
8.3 When a behavior changes, the corresponding contract and tests should be updated.
8.4 Local Development Definition & Default: The term "dev" explicitly and exclusively refers to the user's local Unraid development environment currently running via npm (`npm run dev`). The user only ever runs dev locally. Unless the user explicitly requests to create a branch, open a pull request, or push to live, all active iteration, commits, and testing MUST remain strictly local directly on local `main` (do NOT create `dev/*` or `feat/*` branches by default). AI assistants and contributors must NOT push commits to GitHub (`origin/main`), open PRs, or trigger deployment to live/production (Google Cloud Run) without explicit user instruction.
8.5 This file is a current promise list, not a historical document of every abandoned idea.
8.6 Summary URL Delivery: When publishing changes or delivering summaries, the AI assistant MUST always supply direct, clickable URLs to the relevant endpoints:
  - For local development iterations (Unraid dev server on port 3080): provide links to local endpoints (`http://unraid:3080/`, `http://unraid:3080/events`, `http://unraid:3080/setup`, `http://unraid:3080/login`, `http://unraid:3080/admin`, `http://unraid:3080/driver?id=1985`, `http://unraid:3080/coordinator?id=1985`, `http://unraid:3080/carpool?id=1985`, `http://unraid:3080/faq`, `http://unraid:3080/style-guide`).
  - When changes are merged or published live: provide links to the primary live Google Cloud Run custom domain (where outbound email works: `https://app.troop402.org/`, `https://app.troop402.org/events`, `https://app.troop402.org/setup`, `https://app.troop402.org/login`, `https://app.troop402.org/admin`, `https://app.troop402.org/driver?id=1985`, `https://app.troop402.org/coordinator?id=1985`, `https://app.troop402.org/carpool?id=1985`, `https://app.troop402.org/faq`, `https://app.troop402.org/style-guide`; alternate hosts `https://troop402.cloud.run` and `https://carpool.troop402.org` redirect to `https://app.troop402.org` in production).

## 9. Reference summary
9.1 This file is the current source of truth for what the project promises to do right now.
9.2 The implementation may evolve faster than the design docs, but the contract should not drift silently.
9.3 Longer historical context belongs in `PROJECT_CONTEXT.md`.
9.4 The technical design and implementation details are not the primary subject of this file.

## 10. Client-side loading, caching, and synchronization contract
10.1 Two-Tier Browser Caching Policy (`config/cache-policy.json`): All browser and server cache strategies/TTLs MUST be defined canonically in **`config/cache-policy.json`** (loaded via `src/config/policies.js`, pushed to clients in `/api/auth/me` `clientConfig.cachePolicy`, and reported read-only on `/admin?tab=caching`, **⚡ Cache Policy**). New caches or TTLs MUST be added there rather than hardcoded across pages.
  - **Non-edit & reference pages** (`carpool`, `all-cars-drawer`, `events`, `home` = **2-day** expiry; `roster` = **14-day** expiry): Render cached data from `localStorage` immediately (0ms) when younger than expiry and immediately run a background `If-None-Match` check (`304 Not Modified` skips re-render); at/over expiry or missing cache, show the loading splash until the server replies.
  - **Edit pages** (`coordinator`, `coordinator-mobile`, `driver`): Always display the loading splash while verifying against the server via `If-None-Match` (`~150ms` `304 Not Modified` from the shared cache when clean, full `200 OK` when dirty) so edits never begin on stale assignments. Desktop Coordinator preserves uncommitted local drafts (`twh_coord_draft_${id}`) for dirty/conflict detection.
  - **Cache-render rollback:** If instant-cache rendering throws on `carpool.html` or `coordinator.html`, client state MUST roll back so the loading/error view recovers cleanly instead of sticking on `Cached`.
10.2 Non-Interruptive Refreshing: Non-destructive backend refreshes—whether triggered automatically in the background on load or manually via "Refresh Website Data"—MUST NEVER tear down, hide, or blank out existing rendered data.
10.3 Subtle Activity Indicators: While revalidating or refreshing data in the background, pages MUST show a non-intrusive status indicator (e.g. animated refresh icon or sync badge), preserving the user's reading position and interaction state.
10.4 Canonical Data Source: Frontend views MUST rely on `GET /api/events/:id/carpool` as the single authoritative source for both carpool logistics and event metadata, eliminating redundant sequential calls to `/api/events`.
10.5 Force Refresh Parity: When a user explicitly requests a refresh ("Refresh Website Data"), the client MUST send `?forceRefresh=true` to the backend to bypass in-memory server TTL and scrape fresh data from TroopWebHost, while updating local cache seamlessly on completion.
10.6 Consistent Key Namespaces & Shared Event Cache: Event surfaces (`carpool.html`, `all-cars-drawer.js`, `coordinator.html`, `coordinator-mobile.html`, `driver.html`) share a single user/role-scoped cache key (`twh_event_carpool_${id}`, storing `{ userKey, savedAt, etag, hasDetails, data, meta }`) managed by **`public/shared/event-cache.js`** (`window.TroopEventCache`, preventing lite `?includeDetails=0` payloads from downgrading full entries). Legacy duplicate keys `twh_coord_carpool_*` and `twh_coord_mobile_cache_*` are retired. Other canonical keys: `twh_coord_draft_${id}`, `twh_coord_history_${id}`, `twh_tabular_export_settings`, `twh_manager_events_cache`, `troop_home_cache`, and `troop_roster_cache_v1`.
10.7 Cache as Read-Performance Optimization (Not Dirty State): A copy of event carpool data in client `localStorage` (`twh_event_carpool_${id}`) exists solely as a performance cache and `If-None-Match` ETag anchor and MUST NEVER be treated as evidence of uncommitted coordinator edits.
10.8 Aggressive Upstream Truth & Dirty State Granularity: Unless a driver row is currently in an active dirty state (pending a 3-second debounce timer or with an HTTP writeback actively in-flight), background fetches, page loads, and tab focus revalidations MUST aggressively adopt fresh data from TroopWebHost, overwriting local cache and re-rendering with zero prompts.
10.9 Row-Level Locking During Active Editing: If a background revalidation arrives while specific driver rows are in an active dirty state, the system locks and preserves only those specific dirty driver rows while freely updating all clean driver rows. A conflict prompt is raised if and only if an upstream change directly collides with an active dirty driver row.
10.10 Direct & Debounced Save Overlays with Seamless Screen Greyout:
10.10.1 Full Screen Blocking & Unbroken Greyout: When a save writeback is initiated from the note modal (`#noteSaveBtn`) or table row (`saveDriverDirectly`), the client MUST immediately disable the save button, show saving progress, and display the high-contrast full-screen saving overlay (`#savingOverlay`, background `rgba(15, 23, 42, 0.75)`, `backdrop-filter: blur(4px)`, `z-index: 999999`) before closing any open modal dialog. The screen MUST remain seamlessly and continuously greyed out and blocking until the HTTP writeback completes.
10.10.2 Graceful Save Failure & Local Preservation: If an HTTP writeback fails, the client MUST dismiss the saving overlay, retain the driver's edits locally in `localDraft`, mark the driver row with an active dirty indicator (`💾 (Unsaved)` and amber row styling), and surface clear failure feedback. The user is returned to the worksheet with their unsaved changes safely preserved and ready to retry, matching the open-seat assignment workflow.
10.11 Cross-Trip-Leg Clarification Sync Prompt: When a coordinator resolves a driver clarification or ambiguity on one trip leg (e.g. TO), and the exact same clarification condition exists on the opposite trip leg (e.g. FROM), the client MUST prompt the user (`#legSyncPromptModal`) asking whether to apply the identical resolution to the other leg, eliminating duplicate manual corrections.
10.12 Driver Note Dialog Comparison & Character Budget: The Driver Note dialog (`#noteModal`) MUST display the current live TroopWebHost comment field prominently above the proposed coordinator edit, feature a single-line input for Special Instructions / Constraints, and display a live preview of the complete proposed concatenated comment with an interactive character counter (`X / 100 chars`). If the total proposed comment exceeds the 100-character TroopWebHost limit, the dialog MUST highlight the overage and prevent saving.
10.13 Stale Dirty Data Escalation & Implicit Uncertainty: If uncommitted local dirty edits (`twh_coord_draft_${id}`) remain in `localStorage` across long periods (e.g. older than 15 minutes) or if upstream TroopWebHost data evolves underneath an uncommitted draft, the system MUST NOT silently overwrite or discard the draft. Because staleness introduces implicit uncertainty in which source of truth to trust, the client MUST escalate immediately to a conflict resolution modal (`#staleDraftModal`) displaying side-by-side comparisons of live TroopWebHost comments vs. stale coordinator edits, age indicators, and explicit options to either discard stale edits in favor of live TroopWebHost data (recommended) or force overwrite TroopWebHost with the stale edits.
10.14 Strict Preservation of Comment-Parsed Rider Order: The system MUST strictly preserve the exact sequential order in which riders are itemized in the driver's TroopWebHost comments across both backend parsing (`server.js`) and frontend rendering (`carpool.html` and `coordinator.html`). The parser and client MUST NEVER sort riders alphabetically or artificially group all scouts before adults. Preserving this order provides vital context (e.g., driver's own child or co-parent listed first, last rider added listed last) and prevents seat decrements from discarding the wrong passengers.
10.15 Dirty-Aware Full Reconstruction on Refresh & Invalidation of Non-Dirty Drafts:
10.15.1 A stored draft payload (`twh_coord_draft_${id}`) is valid ONLY if it contains active dirty drivers (`dirtyDrivers.length > 0`) that have verifiable differences from the live baseline (`isDriverTrulyDirty`). If no drivers are truly dirty, any stored draft payload MUST be purged immediately from `localStorage` on page load or refresh.
10.15.2 Browser page reloads (e.g. F5, Cmd+R, navigation reload type) and explicit refresh actions MUST bypass in-memory server caches via `?forceRefresh=true` and trigger a full rebuild (`buildBaselineDraft()`) of all clean driver rows and data structures from freshly scraped and parsed TroopWebHost comments.
10.15.3 The system MUST NEVER treat the mere presence of cached data in `localStorage` as a justification to retain obsolete drafts or display data inconsistent with the current codebase parsing logic. Clean driver rows are always reconstituted from live server truth.
10.16 Dynamic Seat Deficit & Surplus KPI Cards (Dual Card Display):
10.16.1 Separate Dedicated Cards: The coordinator worksheet summary KPI row features dedicated capacity balance cards for seat shortage ("Extra Seats Needed", `#kpiDeficitCard`, red theme) and surplus ("Extra Seats", `#kpiExtraCard`, blue theme) that evaluate true remaining seat balance relative to waitlisted scouts (`balanceTo = openSeatsTo - needsToCount`, `balanceFrom = openSeatsFrom - needsFromCount`).
10.16.2 Clean Numeric Representation: In all states, the TO and FROM split values MUST display clean, pure integer numbers without inline bold text descriptions or embedded words.
10.16.3 Dual Card Coexistence on Mixed Legs: When one trip leg has a deficit and the other leg has a surplus (e.g. TO has a deficit, FROM has a surplus), the worksheet MUST display BOTH cards simultaneously side-by-side:
  - "Extra Seats Needed" (red `.kpi-deficit`) displaying the shortage count for the deficit leg (e.g. TO: 1, FROM: 0).
  - "Extra Seats" (blue `.kpi-surplus`) displaying the surplus count for the extra leg (e.g. TO: 0, FROM: 2).
10.16.4 Pure Deficit / Pure Surplus Visibility: If all non-zero legs have a deficit, only "Extra Seats Needed" is displayed. If all legs have a surplus or exact capacity (0/0), only "Extra Seats" is displayed.
10.17 Session Authentication & Dirty-State Preservation on Writeback Failures:
10.17.1 Global Cookie Auth: Legacy `#coordinatorLockOverlay` / `COORDINATOR_PASSWORD` prompts are retired. All coordinator actions authenticate via the global `HttpOnly`, `SameSite=Lax` `twh_session` cookie (redirecting to `/login` or surfacing a clear re-auth error if expired).
10.17.2 Preservation of Dirty State on Writeback Failures: If a driver update fails due to authentication or network error, `persistDriverChange` MUST propagate the error, and the client MUST strictly preserve dirty drivers in `pendingDriversToSync` and `localDraft`. The system MUST NEVER mark a driver clean or disable the save button when synchronization has not succeeded.
10.18 Non-Attending Nickname Resolution, Surname Extraction Safeguards, and Direct Save Actions:
10.18.1 Nickname Aliasing for Non-Attending Troop Members: The system MUST check known nicknames (`NICKNAMES`) when evaluating claims of non-attending troop roster members (`rosterScoutEntries` and `rosterAdultEntries`), ensuring aliases like "Madeline" correctly match non-attending roster members like "Maddy Miller" as confirmed riders with `notAttending: true`.
10.18.2 Roster-Aware Ambiguity Resolution: The Ambiguity Resolution Modal MUST inspect both attending scouts and full troop roster entries, surfacing high-confidence family surname matches and nickname candidates with clear badge distinctions (`Family Match`, `Troop Roster (Not Registered)`).
10.18.3 Strict Surname & Driver Self-Reference Stripping: Custom driver note extraction (`extractDriverNote` and `cleanNote`) MUST strip driver surnames, driver full names, rider surnames, driver first names, nicknames, relationship stopwords (`kids`, `son`, `daughter`), and typo matches (Levenshtein distance <= 1), guaranteeing surnames are never mistakenly treated as special instructions or custom notes.
10.18.4 Direct Row-Level Writebacks: Clicking the dirty save icon (`💾`) in a driver table row MUST initiate an immediate HTTP writeback (`saveDriverDirectly`), display `#savingOverlay` with progress, and confirm success via toast notification, while reserving the note link/button for modal editing.
10.20 Persistent Download Feedback & Multi-Mode Dismissal:
10.20.1 Prominent Top-Center Download Toast: Whenever a user triggers a spreadsheet or report export (.xlsx) across the Manager Console, Coordinator Worksheet, or Carpool Portal, the UI MUST display a prominent top-center floating toast notification (`.download-toast`).
10.20.2 Distinct Preparation and Completion States:
  - While generating on the server: displays an active indicator ("Preparing report (.xlsx)..." or "Preparing spreadsheet (.xlsx)...").
  - Upon download completion: transitions to a prominent success state ("Downloaded! Saved to your Downloads folder.") with an explicit close button (`✕`).
10.20.3 Multi-Mode Dismissal: The completion toast remains visible until dismissed. It MUST support dismissal via:
  - Clicking the `✕` close button.
  - Clicking directly on the toast itself.
  - Clicking anywhere off the toast (document click).
  - Pressing the Escape key.
10.21 Pre-Warmed Event Sign-Up Form Caching & Sub-2s Save Latency:
10.21.1 Pre-Warmed Form Cache: The backend service MUST maintain an in-memory cache of pre-fetched sign-up forms (`cachedEventForms`) keyed by `eventId` with a 3-minute TTL (`EVENT_FORM_TTL_MS = 180000`). Active warm-up requests MUST be deduplicated in-flight via `activeWarmupPromises`.
10.21.2 Client-Side Warmup Cycling & Trigger Hooks: The coordinator client (`coordinator.html`) MUST proactively warm the event sign-up form on page load, on driver note modal open, immediately post-save, and on window focus, as well as maintaining a 2.5-minute client-side background timer to refresh the cache before expiry.
10.21.3 TWH Delta Submission Integrity: Because TroopWebHost uses hidden `OLD...` inputs to compare changed values, submitting from a pre-warmed form only updates fields modified by the coordinator, preventing accidental overwrite of untouched drivers or concurrent edits.
10.21.4 Automatic Save Fallback: If a save submitted with a pre-warmed form fails or is rejected, the service MUST automatically discard the cached form, perform a live re-scrape from TroopWebHost, and retry the update transparently.
10.22 Reverse Proxy Routing Compatibility & Manager Sync Resilience:
10.22.1 Roster Summary Endpoint Aliasing: The backend MUST handle both `/api/roster/summary` and `/api/roster-summary` interchangeably to support heterogeneous reverse proxy configurations (such as Nginx regex rules).
10.22.2 Client-Side Route Fallback: The manager console MUST catch 404 responses on `/api/roster/summary` and fall back to `/api/roster-summary` before reporting errors.
10.22.3 Auto-Retry & Revalidation: If a roster sync request fails, the manager console MUST retry automatically with backoff, re-check on tab focus/visibility, and provide manual retry controls (`🔄 Sync Roster` button and clickable status card).

## 11. Authoritative Family Relationship Linking & Contact Integrity Contract
11.1 Authoritative Relational Sources (Zero Heuristic Ambiguity):
11.1.1 Relationship data between scouts and adults MUST be ingested directly from official TroopWebHost relational reports:
  - **Menu_Item_ID=52053**: *Scout Parent Cross Reference With Contact Info* (authoritative mapping from scout to official parents/guardians, with primary phone and email).
  - **Menu_Item_ID=52055**: *Parent Scout Cross Reference* (authoritative bidirectional mapping from parent/guardian to scout children).
  - **Menu_Item_ID=45897**: *Troop Roster Export* (authoritative membership details including patrol, rank, age, grade, vehicle, and emergency contacts).
11.1.2 Heuristic or fuzzy guessing (such as matching by street address, phone area code, or shared last name) is strictly forbidden for establishing family relationships. The system relies entirely on TWH's relational tables for zero-ambiguity linking.
11.2 Discrete Object Structures for People & Relationships:
11.2.1 Scouts MUST carry a discrete `parents` array containing structured parent/contact objects:
  `{ name: string, displayName: string, relationship: string, phone: string, email: string, isEmergencyContact: boolean }`.
11.2.2 Adults and drivers MUST carry a discrete `relatedScouts` array containing structured scout child objects:
  `{ name: string, displayName: string, relationship: string, patrol: string, rank: string, age: string, grade: string, phone: string, email: string }`.
11.2.3 All person records MUST supply both a canonical identifier (`name`, e.g. `"Last, First"`) and a cleaned human-readable representation (`displayName`, e.g. `"First Last"`) to ensure uniform, unfragmented presentation across tables and hover cards.
11.3 Nickname & Quote Resolution for Cross-Referenced Entities:
11.3.1 TWH cross-reference reports often encapsulate nicknames in quotes (`Last, First "Nickname"`, e.g. `Rivera, Cynthia "Cindy"` or `Miller, Charles "Chuck "Sunny""`). The name variation resolver MUST parse quoted tokens and register both formal names (`Cynthia Rivera`) and nickname aliases (`Cindy Rivera`).
11.3.2 Roster indexing (`membersByName`) MUST index member objects under both raw names, display names, and known nickname variations (`NICKNAMES`), ensuring that parents registered on events under nicknames (e.g. `Cindy Rivera`) deterministically resolve their cross-referenced children (`Rachel Ellis`).
11.4 Safe Merging & Erroneous Duplication Elimination:
11.4.1 Exact Token Matching: When a scout's emergency contact name consists of the exact same word tokens as an official parent from report 52053 (e.g. `Parent, Melanie` $\leftrightarrow$ `Melanie Parent`, or `Taylor, Tammy` $\leftrightarrow$ `Tammy taylor`), the system MUST safely merge them into a single parent entry rather than duplicating.
11.4.2 Conservative Nickname Preservation: When an emergency contact name differs from a parent name by nickname (e.g. `Kim Allen` vs `Allen, Kimberly`, or `Jackie Brooks` vs `Brooks, Jacqueline`), the system MUST NOT combine them. Both entries are preserved distinctly to prevent erroneous assumptions.
11.4.3 Multi-Source Contact Coalescing: When merging an emergency contact with an existing parent, any additional phone numbers or email addresses are merged into the parent record.
11.5 Phone Number Deduplication & Formatting:
11.5.1 Redundant phone listings from TWH (e.g. `H: (925) 555-0140 C: (925) 555-0140` where identical numbers are saved for multiple phone types) MUST be deduplicated by their 10-digit number.
11.5.2 All phone numbers MUST be standardized into clean `(XXX) XXX-XXXX` format.
11.5.3 Genuinely distinct phone numbers (e.g. distinct home and cell lines) are preserved and separated with a clean delimiter (`(925) 555-0150 / (925) 555-0151`).
11.6 Authoritative Relationship Prioritization in Comment Disambiguation:
11.6.1 First-Name & Nickname Collision Resolution: When a driver mentions a first name or nickname that matches multiple attendee candidates, the parser MUST prioritize any candidate having an authoritative parent-child relationship to the driver (`relatedScouts` / cross-reference linking), regardless of whether they share the driver's surname (e.g. blended families or different last names).
11.6.2 Surname Fallback: Only when no candidate possesses an authoritative cross-reference link to the driver does the parser evaluate shared driver surname as a secondary fallback.
11.6.3 Non-Attending Troop Roster Matching (Pass 6): When evaluating driver mentions of non-attending troop members, scouts with an authoritative link to the driver in `relatedScouts` are recognized as family matches, resolving claims without requiring shared surnames.
11.6.4 Coordinator Ambiguity Resolution: The Ambiguity Resolution Modal surfaces authoritatively connected scouts with top priority (`priority: 1`) and the `Family Match` badge, regardless of last name.

## 12. Cross-Page UI, Data & Feature Consistency Contract
12.1 Single-Source-of-Truth Rule (Anti-Drift Guardrail):
12.1.1 Mandatory Pre-Implementation Audit: Before building any new page, filter, badge, modal, popover, or API consumer, developers and agents MUST inspect `PROJECT_CONTRACT.md`, `public/style-guide`, `public/shared/`, and existing pages (`index.html`, `events.html`, `carpool.html`, `coordinator.html`) to reuse canonical server flags, API endpoints, and `.troop-*` UI primitives rather than inventing parallel or ad-hoc alternatives.
12.1.2 Shared Module Extraction & Living Visual Style Guide: Whenever a UI pattern or client utility is needed on more than one page (e.g., top auth bar, sync indicator, person formatting, filter pills, buttons, toasts, tabular export modal, drawers/bottom sheets, shared event caching, `.troop-responsive-table`), it MUST live in `public/shared/` (`ui.css`, `auth.js`, `person-utils.js`, `toast.js`, `tabular-export.js`, `all-cars-drawer.js`, `event-cache.js`) and be documented + demonstrated directly on `public/style-guide` (single source of truth for both human visual review and AI reference).
12.1.3 Two-Mode Responsive Rule (Protect Desktop Spreadsheets): Portal/workflow pages (`index.html`, `login.html`, Milestone 3 `/driver`, `/admin`) use mobile-first `.troop-card-grid` cards. Desktop-first data/compliance tables (`carpool.html`, `coordinator.html`) MUST preserve full desktop column density, sorting, filtering, contact pills, and hover cards on `> 768px`, using CSS-only `.troop-responsive-table` + `data-label` for mobile card transformation (`<= 768px`) rather than duplicating HTML or downgrading desktop tables to cards.
12.1.4 Style-Guide-First Rule (No Inline Style Hacks): Any new reusable button variant, card state (e.g. `.troop-card-disabled`), badge, or interactive control MUST be added to `public/shared/ui.css` and showcased on `public/style-guide` FIRST, then consumed by app pages strictly via `.troop-*` class names. Inline `style="background:...;color:..."` overrides on interactive buttons are strictly forbidden because they block `:hover` feedback and cause drift from the Style Guide.
12.2 Canonical Event Filtering & Counts:
12.2.1 Server-Computed Filter Flag: All event lists across the application (`index.html`, `events.html`, `admin.html`, and any future page) MUST filter carpool-eligible outings strictly using the server-computed boolean `ev.isCarpoolCandidate` returned by `GET /api/events`. Client-side ad-hoc regexes for guessing whether an event is an outing are strictly forbidden.
12.2.2 Uniform Filter UI: Event list pages MUST present the canonical two-pill toggle — `🏕️ Carpool Events (N)` (default active) and `📋 All Events (N)` — displaying live counts derived from the same `/api/events` payload and shared `localStorage` cache (`twh_manager_events_cache`) so event lists and counts match 1:1 across every page.
12.3 Global Authentication Shell, Role Hierarchy & Mobile Responsiveness:
12.3.1 Shared Top Bar Inclusion: Every authenticated HTML page MUST include `/shared/ui.css`, `/shared/person-utils.js`, and `/shared/auth.js` (and event/portal pages using cached event data or All Cars include `/shared/event-cache.js`), authenticating via the `HttpOnly`, `SameSite=Lax` `twh_session` cookie (no hardcoded `TROOP_APP_KEY` or legacy coordinator password modals on pages).
12.3.2 Strict Single Role Hierarchy (Server-Provided `user.primaryRole`): Primary role/rank MUST be computed once on the server (`getPrimaryRoleInfo`) using the rules defined in **`config/security-policy.json`** (via `src/config/policies.js`) and returned on all user objects (`/api/auth/me`, login responses, and email disambiguation candidates) as `primaryRole: { key, label, badgeClass }`, evaluated in descending privilege order:
  1. `Site Admin` (`canAdmin`, from TWH `"Site Administrator"` role)
  2. `Coordinator` (`canCoordinate`, strictly from TWH Task `"Maintain Events"`)
  3. `Driver` (`canDrive`, adult with `"Sign Myself Up For Events"` or `canCoordinate`)
  4. `Scout` (`canView`, any authenticated TWH scout/viewer)
  All pages and components MUST display only this single highest `primaryRole` badge from the shared user object rather than recomputing role strings or stacking multiple role badges.
12.3.3 Full-Width, Zero-Wrap Mobile Header: The global top bar MUST span 100% viewport width edge-to-edge (`position: fixed; top: 0; left: 0; right: 0`) with an automatic spacer element so body padding on legacy pages never insets the header. The top bar MUST never wrap to a second line: on mobile (`<= 640px`), page navigation links collapse into a hamburger (`☰`) slide-down drawer and user identity collapses into a circular profile button displaying the member's allowlisted TroopWebHost photo (`photoThumbUrl`/`photoUrl`, initials fallback) opening an account popover with full identity details and Log Out.
12.4 Universal Instant-Cache + Immediate Background Sync Pattern:
12.4.1 Cache-First for Non-Edit Pages, Splash-Verify for Edit Pages: Non-edit pages (`index.html`, `events.html`, `carpool.html`, `roster.html`) render cached `localStorage` data immediately when within the `config/cache-policy.json` expiry window (`2` days; `14` days for Roster) and run an immediate background `If-None-Match` (`ETag` / `304`) check. Edit pages (`coordinator.html`, `coordinator-mobile.html`, `driver.html`) show the loading splash until `If-None-Match` completes (`~150ms` `304` when clean). `admin.html` is always live.
12.4.2 Visible Global Sync Status: All background refreshes MUST report their lifecycle through `window.TroopAuth.trackSync(...)` or `window.TroopAuth.setSyncState(...)`, displaying a consistent top-bar status pill (`↻ Syncing…` → `✨ Updated` / `✓ Up to date` → `✓ Synced HH:MM`, or `⚠ Cached` on error) and seamlessly updating the rendered DOM when fresh data arrives.
12.5 Persistent Storage & Audit File Naming Consistency:
12.5.1 Collision-Free Paths & Cold-Start Storage Resilience: Persistent data files MUST strictly adhere to the canonical storage layout: `config/app-settings.json` (operational settings), `config/secrets.enc.json` (encrypted vault including `twhPassword`, email keys, and `vapidPrivateKey`), `config/vapid-keys.json` (public VAPID key only), the dedicated **`cache/roster/` mock-CDN snapshot directory** — `cache/roster/roster-bundle.json` (5 TWH CSVs, content-hash gated, `24h` default soft SWR refresh), `cache/roster/member-directory.json` (unified single-pass `45883`/`45882` scrape of canonical TWH member IDs + permanent Azure Blob photo URLs, content-hash gated, `24h` soft SWR refresh, monotonic partial-scrape protection preserving prior data on 0-result or `>50%` drop scrapes), and `cache/roster/adult-training.json` (Report `46029`/`1243` CSV for AB-506/Live Scan, content-hash gated, `12h` / `720m` default soft SWR refresh) — `cache/event-participation-<id>.json` (slim `Y`/`N` only keyed by `twhMemberId`), `notifications/dispatch-ledger.json`, `notifications/digest-queue.json`, `events/event-settings.json` (top-level per-event carpool overrides & pins), `events/event-<id>-state.json`, `audit/audit-event-settings.jsonl` (app/config/secret setting changes), `audit/audit-event-event-settings.jsonl` (event overrides/pins/prune/FAQ changes), and `audit/audit-event-<id>.jsonl`. All three `cache/roster/*` files enforce a **two-tier expiration model**: soft SWR TTL triggers a non-blocking background rebuild while serving persisted data with zero TWH calls on normal loads (and `maybeRefreshStaleRosterCaches()` runs proactively inside `maybeRunOpportunisticJobs` on normal user `GET` requests and external `/healthz`/`/api/health` uptime pings), and a **14-day hard expiry ceiling** (`rosterCacheHardMaxAgeMs`) rejects stale files so the server rebuilds live from TWH. Legacy root paths (`cache/roster-bundle.json`, `cache/twh-member-ids.json`, `cache/twh-member-photos.json`) remain read-only fallbacks until overwritten in `cache/roster/`. `ensureRosterSnapshotHydrated()` hydrates all missing snapshot files in parallel and `attachMemberDirectoryToRosterSummary()` attaches `twhMemberId`, `photoThumbUrl`, and `photoUrl` directly onto every `cache.rosterSummary.members` object and cross-ref parent/scout entry. Shared multi-writer JSON files use merge-safe `storage.updateJson()` (jittered 409/422 retry on GitHub, per-path lock + temp-file rename locally). `secrets-vault.js` MUST coalesce concurrent reads and MUST NEVER permanently cache an empty vault on transient errors or `null`. `storage.js` enforces 15s timeout + transient retry (`429`/`>=500`/network) on `githubGetFile`, `60s` `listEventStateIds` directory caching (invalidated on writes), and TTLs from `config/cache-policy.json` (`60s` short / `5m` slow for `config/*` & `users/*`). `server.js` coalesces cold-start runtime config via `ensureRuntimeConfigReady()` middleware (after `globalPageAuthMiddleware`) so requests never race against an unloaded vault.
12.5.2 Dual Audit Entries: Event audit logs (`audit/audit-event-<id>.jsonl`) MUST record both timestamped, actor-attributed app mutations (`entryType: "change"`) and deduplicated point-in-time TWH state captures (`entryType: "state_snapshot"`).
12.6 Local Dev Server Restart After Git Branch / Merge Operations:
12.6.1 `node --watch` Inode Guardrail: Because `npm run dev` (`node --watch server.js`) watches a single file inode, `gh pr merge`, `git checkout`, or `git pull` can atomically replace `server.js` and leave the background dev server running a stale commit. After any merge, pull, or branch switch that updates `server.js`, developers and agents MUST restart `npm run dev` cleanly and verify a current API route (not just `/healthz`) returns the expected status.
12.7 Progressive Events Loading, Empty-CSV Session Safety, Canonical My Car Parity & Mobile Touch Polish:
12.7.1 Three-Stage Progressive Home Sync (`index.html`): Events Home loads in three non-blocking stages inside a single outer `trackSync('Events…', ...)` lifecycle so the compact top-bar sync pill (`Events…` → `Rides…` → `Rides 1/2` → `✓ Up to date` / `✨ Updated` → `✓ Synced HH:MM`) and inline `.troop-inline-sync` note remain honest until all stages settle: (1) instant `localStorage` + Stage 1 server `sidecarSummaries`, (2) Stage 2a live `Menu_Item_ID=59976` signup discovery (`/api/events/my-signups`) rendering preliminary cards, and (3) Stage 2b chunk-of-3 `/api/events/my-summary` hydration persisting and re-rendering after each batch.
12.7.2 Empty-CSV Session Safety (`fetchEventSectionCsvWithStatus`): An HTTP 200 non-HTML (`!ctype.includes('text/html')`) empty CSV response from TroopWebHost for an event with zero signups yet MUST return `{ text: '', authExpired: false }` and MUST NEVER invalidate the shared TWH session. Only HTML login pages or HTTP `302`/`401`/`403` indicate session expiration.
12.7.3 Canonical My Car Parity & Always-Split Legs (`buildCanonicalMyCarSummary`): TWH-only drivers and TWH + default-sidecar drivers MUST serialize into identical canonical `myCar` objects, and both Home My Car cards and the All Cars drawer MUST display Outbound (TO) and Return (FROM) legs distinctly when driving both directions.
12.7.4 Mobile Touch & Card Polish: Home card action rows (`.card-actions` / `.troop-mine-actions`) stay on one horizontal row (`flex-wrap: nowrap; flex: 1 1 0; min-width: 0;`) on narrow iPhone viewports; the coordinator card-dismiss button uses `❌ No Carpool`; `@media (hover: none), (pointer: coarse)` neutralizes sticky touch `:hover` borders/backgrounds; and the My Car wizard horizontal-scroll seat pills snap open seats into view without focusing the search `<input>` (avoiding unintended mobile keyboard popups).
12.8 Extensionless Routes, Smart View-Mode Routing & Desktop/Mobile UI Parity:
12.8.1 Retired `*.html` Routes: All `*.html` page URLs return `404 Not Found` and are forbidden in runtime source files (enforced by `tests/static-guardrails.test.js`). Canonical extensionless routes: `/`, `/events`, `/carpool`, `/coordinator`, `/coordinator-mobile`, `/driver`, `/roster`, `/faq`, `/notifications`, `/admin`, `/style-guide`, `/seatbelt-law`, `/unsubscribe`, `/login`, `/setup`.
12.8.2 Server-Side Smart View-Mode Routing: `server.js` resolves preferred mode using `?view=`, then sticky `troop_view_mode` cookie (`Path=/; Max-Age=31536000; SameSite=Lax`), then `Sec-CH-UA-Mobile` / phone User-Agent (excluding tablets, iPads, and macOS). `/carpool` stamps `data-server-view-mode` + `data-view-mode` server-side (`Vary: User-Agent, Sec-CH-UA-Mobile, Cookie`), and `/coordinator` serves `coordinator-mobile.html` vs `coordinator.html` accordingly. Legacy `localStorage('troop_carpool_view_mode')` is never read or migrated.
12.8.3 Desktop Ribbon & Mobile Coordinator Parity: Desktop Carpool and Desktop Coordinator use an MS Office–style full-height column ribbon (`.troop-ribbon`). Carpool desktop orders TO → FROM → Combined Adults & Drivers → Scouts with full-width Family Attendance. Mobile Coordinator (`/coordinator-mobile`) provides a 2-tab layout (`Cars & Waitlist` + `Event Roster`), collapsible TO/FROM driver cards, driver-wizard `.troop-chip` picker, and logistics/carpool parity, deferring `POST /warmup` until after initial `loadCarpool()` completes.

## 13. White-Label Branding, Home, Compliance Hub & Tools Console (`v0.3.1-alpha`)
13.1 White-Label Naming & CSS Prefixing:
- Default unconfigured display branding MUST use generic `Troop Data` (`getAppBranding()`), deriving `[organizationName] Data` or explicit `appName` override configured in App Settings (`config/app-settings.json`), reflected across HTML titles, `/shared/auth.js` top bar, dynamic `GET /manifest.webmanifest`, and outbound emails.
- All shared UI CSS classes and tokens use the `.troop-*` prefix (`public/shared/ui.css`, `public/style-guide`).
13.2 Navigation & Home (`/` vs `/events`, `/faq` & `/seatbelt-law`):
- `/` serves the mobile-first Home dashboard (`GET /api/home`) featuring the Primary Next Event spotlight (driving event prioritized over upcoming signed-up event), 2-tier notifications (Tier 1 sticky compliance alerts & AB 435 announcement that clear only from TWH data; Tier 2 dismissable `venmo:*` and `ride:*` parent ride prompts with driver phone & inline Venmo links audited on `POST /api/notifications/dismiss`), Family & Personal Compliance Hub, Adult-only self-edit contact/vehicle write-back (`POST /api/me/profile` -> TWH Forms `127`/`110`, excluding `email`/`email2` which route through audited `POST /api/me/email-change-request`), Venmo opt-in checkbox gate (handle hidden/cleared unless consent is true), per-scout CA AB 435 booster toggle, and pinned FAQ previews.
- `/events` serves the full Events card grid with event logistics chips (`expectedMiles`, `computedGasCost`, `gearRequirements`, `driverDeadline`, `minExtraSeats`).
- `/faq` serves standalone category-filterable troop FAQs with `#<slug>` permalinks (`GET/POST /api/faqs`); `/seatbelt-law` hosts the California AB 435 5-Step Seat Belt Fit Test guide and per-scout car seat preferences.
13.3 Role-Scoped Tools & Settings (`/admin`) & Event Enrichment:
- Coordinators (`canCoordinate`) access **Events** (`📦 Logistics` via `POST /api/events/:id/logistics`), **Roster Health**, **Audit Logs**, **FAQs**, and the two read-only policy tabs: **⚡ Cache Policy** (`/admin?tab=caching`, backed by `config/cache-policy.json`) and **🔐 Roles & Access** (`/admin?tab=security`, backed by `config/security-policy.json` + live TWH `45973`/`46073`); **Event Pinning** (`POST /api/events/:id/pin`), **Roster CSV Export** (`POST /api/export-roster`), **Notifications & Unsubscribed Members**, **Settings** (`config/app-settings.json`, `config/secrets.enc.json`), and `/api/storage/*` remain strictly Site Admin (`canAdmin`) only. All 4 `.xlsx` export endpoints (`carpool.xlsx`, `tabular.xlsx`) require Coordinator+ authentication.
- CA AB 435 booster status uses a strict 2-state parent declaration (`''` or `'needs_booster'`) on both Home and `/seatbelt-law` — parents never assert `passes_5step` (5-step fit is always a driver responsibility).
- Legacy `#tab-reminders`, `/api/reminders/*`, and `config/jobs-state.json` have been retired; scheduled digests/alerts use the unified Notifications policy engine with cold-start-safe zero-cron opportunistic sweeps on `GET` requests — running in parallel with `maybeRefreshStaleRosterCaches()` so stale `cache/roster/*` files refresh proactively (external uptime monitors hitting `/healthz` or `/api/health` await a due sweep up to 20s so scale-to-zero containers keep CPU alive, while `GoogleHC` probes and normal user `GET` requests remain non-blocking).
- `GET /api/events/:id/carpool` enriches participants with `eventCompliance` evaluated against the event's **end date** (including the `>72h` Part C Medical Form rule) plus `twhDetails` scraped from TWH (`Form_ID=5429`, `180`, `45925`), surfaced across dual-mode `public/carpool` (`📱 Mobile View` ↔ `🖥️ Desktop View`, with inline All Cars, family attendance selector, and horizontally scrolling Event Resources) and `public/coordinator`.
- Canonical Driver Source-of-Truth & Disposable TWH Comment Bridge: Driver plans are stored canonically under TWH member IDs (`adult:<id>`) inside `events/event-<id>-state.json` (`schemaVersion: 2`, `source: "app"`) and mutated through unified `PUT /api/events/:id/drivers/:driverId` (self-scoped for `canDrive` via `me` or own ID, any driver for `canCoordinate`; legacy `POST /api/events/:id/my-driver-update` delegates into the same `upsertEventDriverPlan` service, and `POST /api/events/:id/driver-update` also persists canonical `source: "app"` records). All legacy TWH 100-char comment parsing and best-effort `…`-truncated writeback is isolated in `src/twh/comment-bridge.js` behind Admin feature flags `twhCommentImportEnabled` and `twhCommentWritebackEnabled` (both default `true`). See `docs/TWH_COMMENT_RETIREMENT_PLAN.md`.
- Core backend logic is modularized under zero-cycle ES modules: `src/config/settings.js`, `src/config/policies.js` (loading canonical **`config/cache-policy.json`** and **`config/security-policy.json`**), `src/domain/identity.js`, `src/domain/compliance.js`, `src/domain/carpool.js`, and disposable `src/twh/comment-bridge.js`; `server.js` re-exports all public/test symbols.
- Additional persistent files in `storage.js`: `users/member-profiles.json`, `users/push-subscriptions.json`, `config/faqs.json`, `notifications/dispatch-ledger.json`, and `notifications/digest-queue.json`.

