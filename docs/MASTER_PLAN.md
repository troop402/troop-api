# Master Implementation Plan: Persistent Storage, Global Auth, Modular UI & Driver Self-Service

This master plan documents the complete architecture and 3-milestone delivery roadmap for evolving `troop-api` from ad-hoc coordinator password auth into a globally authenticated, persistent, mobile-first troop carpool platform—while keeping the app 100% host-agnostic (standard Node.js/Express on Render or local Unraid on **port 3080**) and avoiding vendor lock-in.

> [!IMPORTANT]
> **Execution Policy:** All development, testing, and verification happen strictly on local `main` (`http://unraid:3080/...`) until you explicitly approve pushing a PR to GitHub / Render production. Once approved, we will also save a permanent copy of this plan to `docs/MASTER_PLAN.md` in the repository.

---

## Architecture Overview

```mermaid
flowchart TD
    Browser["Browser / Mobile Client"] -->|HTTP + HttpOnly Cookie| Gate["Global Auth Middleware (server.js)"]
    API["External / TWH Script"] -->|Bearer Token or TROOP_APP_KEY| Gate

    Gate -->|Public Allowlist| Public["/healthz, /login, /api/auth/*"]
    Gate -->|Unauthenticated HTML| LoginRedirect["302 -> /login?returnTo=..."]
    Gate -->|Unauthenticated /api/*| Deny401["401 Unauthorized JSON"]
    Gate -->|Authenticated| Caps["Capability Check\ncanView / canDrive / canCoordinate / canAdmin"]

    Caps --> Pages["Unified Home (/), /carpool.html, /coordinator.html,\n/driver.html, /manager.html, /admin.html"]
    Pages --> Shared["public/shared/\nauth.js · person-utils.js · ui.css"]

    Gate --> TWH["TroopWebHost Scraper\n45897 Roster · 52053/52055 Cross-Ref\n45973 User Permissions · 46073 Task Roles"]
    Gate --> Store["storage.js (Pluggable Persistence)\nDATA_DIR · Private GitHub Repo · Stateless Fallback"]
    Gate --> Notify["notifications.js (Pluggable Email Alerts)"]
```

### 4-Capability Authorization Model (Mirrors TroopWebHost Directly)
Instead of hardcoding role lists across pages, every authenticated session derives 4 explicit boolean capabilities from live TWH reports (`45973` + `46073` + `45897`):

| Capability | Authoritative TWH Rule | Access Granted |
| :--- | :--- | :--- |
| **`canView`** | Any authenticated TWH account (Scouts, Adults, Leaders) | Unified Home (`/`), `/carpool.html?id=:id`, read-only `.xlsx` exports |
| **`canDrive`** | `member.isAdult === true` **AND** TWH roles grant `"Sign Myself Up For Events"` (or `"Maintain Events"`) | Mobile-first Driver Self-Service Form (`/driver.html?id=:id`) scoped strictly to **their own** driver entry & `relatedScouts` |
| **`canCoordinate`** | TWH roles grant Task **`"Maintain Events"`** (via `46073`, no manual overrides) | `/coordinator.html?id=:id`, `/manager.html`, editing *any* driver's carpool, **Audit / Change History**, **Phone & Account Health Report** |
| **`canAdmin`** | TWH roles include **`"Site Administrator"`** | Dedicated `/admin.html`: **Storage & Cache Diagnostics**, `45973`/`46073` Role-Task Inspector, **"Preview As User / Role"** demo switcher |

---

## Milestone 1 — Foundation: `storage.js` Persistence & TWH Security Data (`45973` / `46073`)

Putting persistence first gives us instant (<50 ms) cold-start/dev-restart cache hydration and wires audit logging into all writebacks before auth and parent forms are built.

### 1.1 Pluggable Persistence Adapter ([`storage.js`](file:///config/workspace/troop-api/storage.js))
- Zero new npm dependencies; separated plain-text JSON & JSONL files with collision-free filenames:
  - `cache/roster-bundle.json` — serialized roster (`45897`), parent-scout cross-refs (`52053`/`52055`), user permissions (`45973`), and task-to-role maps (`46073`) with `cachedAt` timestamp.
  - `events/event-<eventId>-state.json` — rich per-driver sidecar metadata (departure time/place per leg, gear/cargo space, extended notes) for Milestone 3.
  - `audit/audit-event-<eventId>.jsonl` — append-only JSON Lines log supporting **two timestamped entry types**:
    1. **`entryType: "change"` (App-Performed Edit):**
       - `id`, `timestamp`, `eventId`, `actor: { userId, name, displayName, source }` (`coordinator` | `parent` | `api`), `driver: { name, displayName }`
       - `changes[]`: discrete array of `{ field, action, from, to, value }` + human-readable `summary`
       - `snapshot`: `{ before: { comment, seats, drivingToFrom, attending }, after: { ... } }`
    2. **`entryType: "state_snapshot"` (Timestamped Site State Checkpoint):**
       - `id`, `timestamp`, `eventId`, `reason` (`baseline` | `external_twh_change` | `manual_checkpoint`)
       - `drivers`: timestamped map of all drivers' TWH comments, seats, driving direction, and attendance—enabling full historical state tracking even for edits made directly on TroopWebHost outside the app.
- **4 Automatic Modes + In-App Sync (via Environment Variables):**
  1. **Local Disk Only (`DATA_DIR` set — default for Unraid dev):** Reads/writes safely to `DATA_DIR` (`./data`, gitignored) so local dev never pollutes live production data.
  2. **Private GitHub Repo Only (`GITHUB_DATA_REPO` + `GITHUB_DATA_TOKEN` — Render Free Tier mainline):** Uses GitHub's `v3` Contents REST API (`GET`/`PUT` with SHA optimistic-locking retry for concurrent edits).
  3. **Local Disk + GitHub In-App Sync (`DATA_DIR` + `GITHUB_DATA_REPO` both set):** Runs fast off local `DATA_DIR` (bootstrapping from GitHub if local folder is empty), and exposes **in-app Pull Live Snapshot** (recording remote GitHub `sha` per file) and **Push Local → Live** (with built-in SHA dirty/conflict detection so live coordinator edits are never silently overwritten).
  4. **Stateless Fallback (neither set):** Runs purely in memory with zero errors.
- **Starter Template & Docs (Dogfood-First Workflow):**
  - Add `docs/STORAGE_SETUP.md` + `docs/data-repo-template/` (starter directory skeleton + README for `troop402/troop-api-data`) + updated `.env.example`.
  - **Order of operations:** Complete & unit-test the public code + setup docs locally first (`DATA_DIR` + mocked GitHub API tests), then follow our own `docs/STORAGE_SETUP.md` to create `troop402/troop-api-data` and run a **dedicated live-persistence test round** against the real GitHub repo before starting Milestone 2.

### 1.2 Authoritative TWH User & Task Ingestion + Two-Tier Cache Policy ([`server.js`](file:///config/workspace/troop-api/server.js))
- Extend [`fetchRosterFromTroopWebHost`](file:///config/workspace/troop-api/server.js#L684-L703) to fetch in parallel:
  - **`45973` (*User Permissions Report* CSV):** `['User Name', 'User ID', 'Role', 'Role Description']` → `usersByUserId`, `usersByName`, `usersByPhone` (using `getNameVariations()` so all 34 quoted-nickname accounts link ~100% to roster members).
  - **`46073` (*Task Role Report* CSV):** `['Authorized Task', 'Task Description', 'Role', 'Role Description']` → `rolesByTask`, `tasksByRole`.
- **Two-Tier Cache Freshness Policy (Env-Configurable TTLs):**
  - **Tier 1 — Hydrate-First + Background Refresh (`ROSTER_CACHE_TTL_MS`, default 12h, shortenable in dev):** Roster, cross-ref, and `45973`/`46073` security maps hydrate immediately from `storage.js` on startup and always refresh in the background whenever expired (keeping the app resilient even if TWH is slow/unreachable).
  - **Tier 2 — Strict Live (`EVENT_CARPOOL`):** Live event sign-ups and driver comments (`38199`/`730`/`967`) remain strictly live on demand to minimize in-flight edit conflicts.
- Helper `resolveUserCapabilities(userRecord, taskMaps)` computing `{ canView, canDrive, canCoordinate, canAdmin }`.

### 1.3 Audit Logging on Writebacks
- Wire `storage.appendAuditLog(...)` into `POST /api/events/:id/driver-update` (computing both discrete `changes[]` + `summary` and full `snapshot.before` / `snapshot.after`).

### 1.4 Milestone 1 Verification & Plan Review Checkpoint
- Unit tests in [`tests/smoke.test.js`](file:///config/workspace/troop-api/tests/smoke.test.js) covering `storage.js` (`fs`, mocked `github` + SHA retry, bootstrap, stateless fallback), `45973`/`46073` ingestion, quoted-nickname linking, `"Maintain Events"` capability resolution, and structured audit logging.
- Live-persistence verification round once `troop402/troop-api-data` is created from `docs/STORAGE_SETUP.md`.
- **Checkpoint:** Review & refine Milestone 2 & 3 of this plan after Milestone 1 is verified.

---

## Milestone 2 — Global Auth Gate, Dual Login & Shared Frontend Shell (`public/shared/`)

### 2.1 Global Express Authentication Middleware ([`server.js`](file:///config/workspace/troop-api/server.js))
- Mounted **before** `express.static('public')` and API routes:
  - **Public Allowlist:** `/healthz`, `/login`, `/login.html`, `/api/auth/*`, and `/shared/*` (shared CSS/JS assets).
  - **Session Resolution (Priority Order):**
    1. Signed `HttpOnly`, `SameSite=Lax` cookie (`twh_session`) — **90-day rolling/persistent expiry** (configurable via `SESSION_MAX_AGE_DAYS`, default `90`).
    2. `Authorization: Bearer <token>` header (for API clients).
    3. `x-troop-key` / `?key=` (`TROOP_APP_KEY`) — retained **exclusively** for designated machine/website-to-API endpoints (no longer embedded in browser HTML for human users).
  - **Uniform Authoritative Capabilities:** Whichever login method authenticates the user (Phone Number or TWH Username + Password), their TWH `45973` + `46073` roles are authoritative and grant their full capabilities (`canView`, `canDrive`, `canCoordinate`, `canAdmin`) with no method-specific caps.
  - **Unauthenticated & Unauthorized Handling:**
    - Unauthenticated browser/HTML routes → `302 Redirect` to `/login?returnTo=<encoded_original_path_and_query>` (preserving `?id=1985`).
    - Unauthenticated `/api/*` routes → `401 Unauthorized` JSON.
    - Authenticated user lacking required capability → clean `403 Access Denied` HTML page (including the shared top auth bar with Home link & Log Out button) for browser routes, or `403 Forbidden` JSON for `/api/*`.
  - **Page & Endpoint Capability Gates:**
    - `/coordinator.html`, `/manager.html`, `/api/events/:id/driver-update`, `/api/events/:id/audit`, `/api/storage/*` → require `canCoordinate` (TWH Task `"Maintain Events"`).
    - `/admin.html`, `/api/admin/*` → require `canAdmin` (TWH Role `"Site Administrator"`).
    - `/driver.html`, `/api/events/:id/my-driver-update` → require `canDrive`.
    - `/`, `/index.html`, `/carpool.html`, `/api/events`, `/api/events/:id/carpool`, `.xlsx` exports → require `canView`.

### 2.2 Dual Authentication Endpoints (`/api/auth/*`)
1. **TWH Username + Password Login (`POST /api/auth/login/twh`):**
   - Verifies credentials against TroopWebHost using a **disposable, isolated `CookieJar`** (never touches the shared service-account session, never stores the user's password).
   - Looks up `User ID` in `45973` → builds canonical identity (`userId`, `name`, `displayName`, `isAdult`, `roles`, `capabilities`, `relatedScouts`).
   - Sets signed `HttpOnly` cookie and returns `{ user }`.
2. **Phone Number Login (`POST /api/auth/login/phone/start` + `POST /api/auth/login/phone/select`):**
   - Architected as a 2-step flow so SMS OTP verification can be plugged in later without changing the frontend contract.
   - Normalizes 10-digit input and matches against `usersByPhone` (checking Cell + Home + Work across roster members with TWH accounts).
   - If 1 match → immediately issues session cookie.
   - If >1 match (e.g., spouse pairs or Parent↔Scout shared phones) → returns `{ status: 'disambiguate', matches: [{ userId, displayName, isAdult, roles }] }` so the user picks who they are cleanly.
3. **Env-Gated Demo Login (`POST /api/auth/login/demo`, enabled only when `ENABLE_DEMO_LOGIN=true`):**
   - One-click demo buttons for **Demo General User (Scout)**, **Demo Driver (Adult)**, and **Demo Coordinator (`Maintain Events`)** to showcase role differences safely.
4. **Session Inspection & Logout:**
   - `GET /api/auth/me` → returns current user identity, capabilities, `relatedScouts`, and auth method.
   - `POST /api/auth/logout` → clears `HttpOnly` cookie and returns `{ ok: true }`.
5. **Retire Legacy Coordinator Password Modal:**
   - Remove the old `COORDINATOR_PASSWORD` lock overlay and per-page token-expiry modal from `coordinator.html` and `manager.html`.

### 2.3 Login Page (`public/login.html`), Minimal Mobile-First Home (`public/index.html`) & Shared Frontend (`public/shared/`)
- **`public/login.html`:** Clean, mobile-first tabbed login card (**TroopWebHost Login** | **Phone Number**) with clear reassurance that TWH passwords are never stored, phone-disambiguation picker when multiple accounts share a number, and optional Demo buttons when `ENABLE_DEMO_LOGIN=true`.
- **`public/index.html`:** Clean, minimal mobile-first Upcoming Events Home Screen (default landing page after login): lists upcoming outings as responsive cards with **"View Carpool"** for everyone (`canView`), plus **"Coordinator Worksheet"** & **Manager Console** links for coordinators (`canCoordinate`). Milestone 3 will enrich this with the Driver Self-Service button & family ride status.
- **`public/shared/auth.js`:** Included on every page; fetches `/api/auth/me`, injects a prominent global top-bar identity pill (`👤 Kim McGuire • Coordinator` + **Home** + **Log Out** button), and provides a unified `apiFetch()` helper (auto-redirects to `/login?returnTo=...` on `401`).
- **`public/shared/person-utils.js`:** Extracts duplicated `normalizeName`, `toDisplayName`, `formatLastFirst`, and `escapeHtml` helpers into one shared module.
- **`public/shared/ui.css`:** Shared responsive top bar, mobile-first cards, badges, and clean 403/login styles.

### 2.4 Milestone 2 Verification & Plan Review Checkpoint
- Automated tests in `tests/smoke.test.js` for global HTML redirect (`302` with `returnTo`), API `401`, clean `403` Access Denied, phone login (unique + disambiguation), demo login gating, `canView`/`canDrive`/`canCoordinate`/`canAdmin` enforcement, logout cookie clearing, and `TROOP_APP_KEY` preservation.
- Live local test on `http://unraid:3080` across real Coordinator, Driver, and Scout accounts.
- **Checkpoint:** Review & refine Milestone 3 of this plan after Milestone 2 is verified.

---

## Milestone 3 — Unified Mobile-First Home, Driver Self-Service Form, Notifications & Admin/Coordinator Tools

### 3.1 Unified Mobile-First Home Screen (`public/index.html`)
- Replaces the legacy bare `index.html` with a responsive, mobile-first event dashboard adapting to `user.capabilities`:
  - **All Users (`canView`):** Upcoming outings as clean mobile cards showing date, location, and **"View Carpool"** (plus quick family ride status for their `relatedScouts`).
  - **Drivers (`canDrive`):** Prominent **"Drive / Update My Carpool"** button on each event card.
  - **Coordinators (`canCoordinate`):** **"Coordinator Worksheet"** button, quick links to **Change History**, **Phone & Account Health**, and existing **`/manager.html`** (kept intact until you choose to retire it).
  - **Site Admins (`canAdmin`):** Link to **`/admin.html`**.

### 3.2 Mobile-First Driver Self-Service Form (`public/driver.html?id=:id`)
- Scoped strictly to the logged-in `canDrive` user (server enforces `req.user.name === targetDriverName`).
- **Progressive Disclosure UX (Simple Up Top, Full Carpool Visibility Below / One Tap Away):**
  - Keeps the primary mobile entry form clean and focused on the logged-in driver's own car.
  - Below the form (or via a 1-tap expandable section / link to the responsive `/carpool.html?id=:id` view), drivers can inspect **all current cars, open seats, and assigned scouts** so they have full context before claiming or changing riders.
- **Fields Supported:**
  - **Attending Status** (`Y` / `N`) & **Driving Direction** (`Both` / `To Only` / `From Only` / `Not Driving`).
  - **Seats Available** (auto-seeded from roster `seatBelts` if blank, with clear reminder about driver seatbelt).
  - **Split TO / FROM Rider Picker:** 1-tap chips for their own `relatedScouts` + searchable dropdown for other attending scouts/adults, supporting identical `Both` or independent `TO` / `FROM` leg rosters.
  - **Rich Sidecar Details (stored in `storage.js` → `events/event-<id>.json`):**
    - Departure Time & Place (`TO` leg and `FROM` leg independently).
    - **Gear / Cargo Space Guidance** (e.g., `Normal Trunk`, `Large / SUV / Roof Rack`, `Truck Bed / Trailer Hitch`, `Compact / Tight on Gear Space`) + extended notes.
- **Hybrid TWH + Sidecar Persistence (`POST /api/events/:id/my-driver-update`):**
  - Auto-formats a compact, parser-safe summary (<= 100 chars) and writes `Attending`, `Driving To / From`, `Seats`, and `Comment` directly to TroopWebHost (`Form_ID=3707`).
  - Saves rich per-leg metadata (`departureTime`, `departureLocation`, `gearCapacity`, `extendedNotes`) to `storage.js` and logs the change to `audit/event-<id>.jsonl`.
  - Surfaces the rich sidecar details cleanly in both `/carpool.html` and `/coordinator.html`.
- **Cross-Driver Conflict Warning & Email Notifications (`notifications.js`):**
  - Already-assigned scouts show a clear badge (`"Already riding TO with Brandon T."`).
  - Claiming an already-assigned scout or dropping existing riders triggers an explicit confirmation dialog (*"This affects Brandon Tsukroff's car — they and the coordinator will be notified by email."*).
  - Pluggable `notifications.js` sends lightweight email alerts (via configurable SMTP / Resend env vars; cleanly logs & skips if email env vars are unset).

### 3.3 Coordinator & Site Admin Diagnostic Views
- **Coordinator Tools (`canCoordinate`):**
  - **Change History Drawer/Modal** (in `/coordinator.html`): Filterable live feed from `audit/event-<id>.jsonl` showing actor, timestamp, driver, and before → after diff.
  - **Phone & Account Health Modal/View:** Live view of missing phone numbers and shared-phone collisions across `45897` vs. `45973`.
- **Site Administrator Page (`public/admin.html`, gated to `canAdmin`):**
  - **Storage & Cache Diagnostics:** Active `storage.js` mode (`DATA_DIR` / `GitHub` / `Bootstrap` / `Memory`), cache timestamps, manual flush/re-sync, and live `45973`/`46073` Role-to-Task explorer.
  - **"Preview As User / Role" Switcher:** Sets a signed preview override (only honor-checked if the real underlying cookie holds `canAdmin`) so you can safely test & demo General User, Driver, and Coordinator experiences from one browser.

### 3.4 Milestone 3 Verification
- Automated tests for `my-driver-update` self-scoping (rejects editing another driver with `403`), compact 100-char TWH formatting + sidecar round-trip, conflict detection + notification trigger, and `canAdmin` preview gating.
- Full end-to-end mobile & desktop walkthrough on `http://unraid:3080` across all 4 capability levels.
