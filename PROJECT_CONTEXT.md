# PROJECT_CONTEXT: troop-api

This file is a project memory file for AI-assisted work. It exists to carry forward the user’s intent, goals, decisions, trade-offs, and historical context across development sessions, ensuring that any AI working on this codebase understands the full trajectory and doesn't introduce architectural or functional regressions.

---

## 1. Project Purpose & Original Intent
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
    - **Frontend Scope, Contrast & Mobile Wrapping:** When editing inline HTML `<script>` blocks, verify every helper called is defined in that page or its loaded shared scripts (`node --check` won't catch missing globals). Whenever overriding `background` on an existing CSS class, explicitly verify/set contrasting `color`. Keep mobile header and filter rows unwrapped by placing secondary actions (e.g., `Text Group`, `Text Parents`) on their own bottom row and using `flex-wrap: nowrap` with compact labels on sticky action bars.
    - **Verify Server Producer Shapes & Past-Record Fallbacks:** Before writing UI consumers or mock tests, inspect the actual server producer shape (e.g., `evaluateMemberCompliance()`, `Map` vs. plain objects, `getNameVariations()` keys without commas) and verify metadata fallbacks for past records that age out of upcoming-only caches (like `cache.events`).
- **Alpha Framing:** The project is in active alpha development (`0.3.6-alpha`). Breaking changes to internal routes or contracts are acceptable when intentional and documented.

---

## 2. Evolution of the Architecture Through Development

### 2.1 The Direct HTTP Breakthrough
Initially, browser automation seemed required because TroopWebHost is a legacy ASP.NET WebForms application dependent on hidden form state (`__VIEWSTATE`, `__EVENTVALIDATION`, `__VIEWSTATEGENERATOR`) and session cookies (`ASP.NET_SessionId`, `.ASPXAUTH`).

However, inspection of the "Export Roster to Excel" link revealed it was a client-side wrapper:
```html
<a href="javascript:LinkTo('FormReport.aspx?Menu_Item_ID=45897&amp;Stack=1&amp;ReportFormat=XLS','');">Export Roster to Excel</a>
```
This is an ordinary HTTP `GET` request, not an asynchronous AJAX `__doPostBack`. This made pure HTTP scraping viable using lightweight Node.js libraries (`got-scraping`, `cheerio`, `tough-cookie`).

### 2.2 Root URL Redirection & Frameset Traversal
The service was updated to accept the troop's base URL (e.g., `https://www.troopwebhost.org/Troop402lafayette`). TroopWebHost does not serve the login form directly at `Index.htm`; it loads a frameset and redirects to `FormLandingPage.aspx`. The scraper was built to follow redirects, parse the landing page, extract ASP.NET hidden fields, submit credentials, and maintain the authenticated cookie jar.

### 2.3 The CSV Format Discovery & Fallback Strategy
When live-testing against real credentials in PR #2, inspecting the raw bytes returned by `ReportFormat=XLS` revealed a surprise:
* TroopWebHost returned a **UTF-8 CSV payload with a Byte Order Mark (BOM)**, not a binary `.xls` or `.xlsx` workbook.
* Testing `ReportFormat=CSV` returned the exact same clean CSV export (~204 KB).
* Testing `ReportFormat=XLSX` resulted in an HTTP 500 server error from TroopWebHost.

**Decision**: The service requests `ReportFormat=CSV` first. If that request fails or returns unusable data (empty, non-200, or HTML login bounce), it retries once with `ReportFormat=XLS`. Regardless of which upstream format succeeded, the service normalizes the response to `text/csv` and delivers `troop_roster.csv`.

### 2.4 Server-Managed Credentials
The initial prototype accepted credentials in the request body from the frontend. This was quickly deprecated for security:
* Production credentials live in server environment variables: `TWH_TROOP_URL`, `TWH_USERNAME`, `TWH_PASSWORD`.
* The browser UI (`public/index.html`) simply triggers the export without handling sensitive credentials.
* Secret environments are segregated: local `.env` / Codespaces secrets (development/testing), GitHub Actions repository secrets (CI validation), and Google Cloud Run environment variables (production).

---

## 3. CI, Testing & Deployment Architecture

### 3.1 Two-Tiered Test Suite
To prevent AI regressions while keeping CI fast and independent:
1. **Deterministic Smoke Tests (`tests/smoke.test.js`):**
   - Runs completely offline against an in-process ephemeral Express server.
   - Verifies `GET /healthz` returns `200 OK`.
   - Verifies that missing server credentials return an immediate `500` JSON error without attempting external network calls.
2. **Live Integration Tests (`tests/twh-integration.test.js`):**
   - Conditioned on the presence of `TWH_USERNAME` and `TWH_PASSWORD`.
   - Tests are decoupled:
     - Test 1 verifies authentication and confirms the resulting page displays "Log Off".
     - Test 2 executes the full export flow via the running API server and validates CSV content.
   - Generates JUnit XML test results and visual GitHub Actions summaries via `dorny/test-reporter`.

### 3.2 Deployment Pipeline (Google Cloud Run + GitHub Actions)
* Solo development iterates directly on local `main` (no `dev/*` or `feat/*` branches by default unless requested); commits are pushed or PR'd only on explicit user instruction.
* GitHub Actions (`.github/workflows/validate.yml`) runs on PRs and on pushes to `main`.
* A GitHub branch ruleset protects `main`, requiring the `validate` check to pass before merging.
* **Google Cloud Run** (`https://app.troop402.org` custom domain / `https://troop402.cloud.run` custom Cloud Run URL / `https://carpool.troop402.org` alias redirecting in prod, `us-west1`) is the primary live deployment (where outbound SMTP/email works cleanly), built via Cloud Build from `Dockerfile` with `Min instances = 0` and `Max instances = 1` to stay in the Always Free tier while keeping in-memory OTP login codes on a single instance.
* Cloud Run pings `GET /healthz` to confirm the new container booted before routing live traffic.

---

## 4. Documentation & Contract System

To prevent architectural drift and regressions across sessions, the repository maintains a strict documentation hierarchy:

* **`PROJECT_CONTEXT.md` (this file):** The historical memory of decisions, discoveries, architecture, and trade-offs.
* **`PROJECT_CONTRACT.md`:** The plain-language, numbered contract specifying active behavioral promises and endpoint requirements.
* **`openapi/openapi.yaml`:** Machine-readable API contract (OpenAPI 3.0), validated during CI via Redocly.
* **Version Control Policy:** Milestone releases `v0.1.0-alpha` (pre-security baseline), `v0.2.0-alpha` (bidirectional website persistence and coordinator workflow), `v0.3.0-alpha` (4-capability auth, My Car wizard, Admin Console), `v0.3.1-alpha` (`.troop-*` white-label branding, Home Hub, FAQs, Compliance reminders, PR #40), `v0.3.2-alpha` (ID-first member architecture, Form 127/110 `multipart/form-data` & `onLoad` gender rule fixes, atomic profile saves, alpha by-name API cleanup), `v0.3.3-alpha` (floating event audit history & normalized TWH snapshot diffing, non-driving parent 2-step travel wizard & open-seat requests, coordinator `Reply-To`, cache freshness & Home alert fixes, prod-only canonical/subdomain redirects, configurable PWA auto-refresh), `v0.3.5-alpha` (Troop Roster, TWH photos, group SMS builder, signup deadlines, PRs #44–#47), and `v0.3.6-alpha` (PWA Web Push & quantified notifications engine, pre-beta B1–B4 foundation, Office-ribbon UI & mobile coordinator, clean extensionless routes, `cache/roster/` mock-CDN + `ETag`/`304`, offline Campout Mode & Coordinator scratchpad with 1-tap sync, severity-batched GitHub diagnostic logs, git squash tools, and opt-in GA4, PRs #48–#85) are tagged on `main`. Solo development iterates directly on local `main` without creating `dev/*` or `feat/*` branches unless explicitly requested; the repository owner directs pushes, PRs, and version tags.

---

## 5. Current State & Roadmap

### Current Status: `0.3.6-alpha` (`main`)
* **4-Capability Global Auth & Persistent Cookie Sessions**:
  - Users log in at `/login` using **6-digit Email OTP** (`POST /api/auth/login/email/start` + `/verify` + `/select` with stateless signed `twh_email_otp` backup cookie), **TroopWebHost credentials** (`POST /api/auth/login/twh`), or optional dev/testing demo mode (`ENABLE_DEMO_LOGIN=true`), receiving an `HttpOnly`, `SameSite=Lax` 90-day signed cookie (`twh_session`). Legacy unverified phone login and `COORDINATOR_PASSWORD` are retired.
  - Four explicit capabilities (`canView`, `canDrive`, `canCoordinate`, `canAdmin`) and single highest `primaryRole` (`Site Admin`, `Coordinator`, `Driver`, `Scout`) are defined canonically in **`config/security-policy.json`** (`src/config/policies.js`), resolved live from TWH reports `45973` (User Permissions), `46073` (Task Roles), and `45897` (Roster), and reported live on `/admin?tab=security` (**🔐 Roles & Access**). `TROOP_APP_KEY` has no default and stays dormant for future opt-in public endpoints.
  - Shared frontend modules (`public/shared/auth.js`, `public/shared/ui.css`, `public/shared/person-utils.js`, `public/shared/toast.js`, `public/shared/tabular-export.js`, `public/shared/all-cars-drawer.js`, `public/shared/event-cache.js`) provide unified navigation, allowlisted TWH header profile photos, mobile drawer, top-bar sync status pill, and Site Admin **View As Role** preview switching (`POST /api/auth/preview-role`).
* **Codebase Policy Files, Shared Event Cache & `ETag` / `304` Dirty-Checking**:
  - **`config/cache-policy.json`** (`src/config/policies.js`) defines all browser strategies (`2-day` non-edit optimistic+ETag on `/`, `/events`, `/carpool`, All Cars Drawer; `14-day` on `/roster`; strict splash+ETag on `/coordinator`, `/coordinator-mobile`, `/driver`; live-only on `/admin`) and all 16 server/GitHub storage TTLs (including `3 min` default `CARPOOL_CACHE_TTL_MS` with in-place training upgrade, `5 min` `59976` Planned Participation cache, `60s` GitHub `listEventStateIds` dir cache, and `5 min` GitHub `config/*`/`users/*` TTL), reported read-only on `/admin?tab=caching` (**⚡ Cache Policy**).
  - `/api/events/:id/carpool`, `/api/events`, `/api/home`, and `/api/roster` emit role-scoped `ETag` headers and return `304 Not Modified` on matching `If-None-Match` (bypassed on `?forceRefresh=true`).
* **Pluggable Persistent Storage (`storage.js`) & Cold-Start Resilience**:
  - Supports `fs`, `github` (private `troop-api-data` repo), `hybrid` (local disk + GitHub Pull/Push sync), and `memory` fallback with atomic local writes, merge-safe `storage.updateJson()` (jittered GitHub 409/422 retry), transient `githubGetFile` retry/timeout, non-poisoning `secrets-vault.js` read coalescing, and `ensureRuntimeConfigReady()` middleware in `server.js`.
* **Clean Extensionless Routes, Smart View-Mode Routing & Unified UI**:
  - All `*.html` page URLs return `404` (guardrail-enforced). Server-side UA (`Sec-CH-UA-Mobile` + phone UA excluding tablets/macOS) + sticky `troop_view_mode` cookie stamp `data-server-view-mode` on `/carpool` and serve `coordinator-mobile.html` vs `coordinator.html` on `/coordinator`.
  - `/` (`index.html`): Mobile-first Home dashboard with primary event spotlight, 2-tier notifications, family compliance & attendance controls, and profile editing.
  - `/events`: Full upcoming Events list with `My Car` / `Signed-Up Scout` summaries, shared `All Cars` drawer, and `Reports` dropdown.
  - `/driver?id=:id`: Mobile-first `My Car` wizard strictly self-scoped via canonical `PUT /api/events/:id/drivers/:driverId` (legacy `POST /api/events/:id/my-driver-update` delegates to the same service).
  - `/carpool?id=:id`: Dual-mode event carpool view with MS Office–style full-height ribbon (desktop), TO → FROM → Combined Adults & Drivers → Scouts, full-width Family Attendance, and mobile spotlight.
  - `/coordinator?id=:id` & `/coordinator-mobile?id=:id`: Desktop spreadsheet ribbon Coordinator Worksheet (2-line floating History bar, draft conflict detection) and 2-tab mobile Coordinator Worksheet (collapsible TO/FROM cards, driver-wizard `.troop-chip` picker, full parity).
  - `/admin`: Role-scoped **Tools & Settings** console where Coordinators & Site Admins access Events, Roster Health, Audit Logs, **⚡ Cache Policy** (`?tab=caching`), and **🔐 Roles & Access** (`?tab=security`), while Site Admins retain exclusive access to Settings, Notifications, and Storage & Sync.
  - `/faq`, `/seatbelt-law`, `/notifications`, `/roster`, `/style-guide`: Standalone hubs following Style-Guide-First `.troop-*` parity.
* **Pluggable Email & Push Notifications (`notifications.js`)**:
  - Unified per-channel policy engine (`inApp`, `push`, `email`, disabled `sms`) with host-agnostic zero-cron opportunistic sweeps on `GET` requests including `/api/health` (legacy Reminders tab retired; Cloud Run reserves `/healthz` for internal probes).
* **Hosting & Environment**:
  - Target Troop: `https://www.troopwebhost.org/Troop402lafayette/` (Troop 402 Lafayette, CA).
  - **Primary Live Deployment (Google Cloud Run, outbound email enabled):** `https://app.troop402.org` (custom Cloud Run URL `https://troop402.cloud.run` and subdomain `https://carpool.troop402.org` redirect here in production).
  - Test suite: **166/166** deterministic offline tests across 8 domain suites (`tests/smoke.test.js`, `tests/comment-parser.test.js`, `tests/roster-and-excel.test.js`, `tests/auth-and-admin.test.js`, `tests/storage-and-vault.test.js`, `tests/events-and-workflows.test.js`, `tests/static-guardrails.test.js`, `tests/routes-and-core.test.js`, isolated via `tests/helpers/isolate-env.js`) + zero-warning Redocly OpenAPI lint + live TWH integration tests (`tests/twh-integration.test.js`).


---

## 6. Long-Term Architecture & Strategic Roadmap

### Phase 4: Free Database Backing & Asynchronous Sync
To enable the application to behave like a fast, responsive website without user-facing serverless / Cloud Run cold starts:
1. **Free-Tier Database**: Introduce a zero-cost managed database (e.g. Supabase, Turso SQLite, or Neon PostgreSQL) for persistent storage of rosters, events, and carpool logs.
2. **Asynchronous Background Ingestion**: 
   - Public frontend / user queries read directly from the database or lightweight edge functions with instantaneous sub-second response times and zero cold starts.
   - The serverless / Cloud Run Node.js instance functions as an on-demand scraper/worker: it only needs to spin up when an explicit refresh or scheduled sync runs in the background to ingest updated tables from TroopWebHost into the database.
3. **Data History & Analytics**: Store historical attendance and driver metrics across past events to better plan carpool needs and monitor scout participation over time.

### Phase 5: Architectural Decoupling (Frontend Extraction)
* **Current Monorepo Strategy (Phases 1–3)**: Kept `public/index.html` in the same repository as Express and `server.js` to maximize "vibe coding" iteration speed with AI assistants. This allows full-stack changes, live Codespace testing with secrets, OpenAPI spec validation, and PR creation in single conversational turns.
* **Planned Frontend Extraction (Phase 5)**: 
  - Once the data schema and database backing stabilize, extract the user-facing web interface into its own repository (e.g. hosted on GitHub Pages or Vercel).
  - The OpenAPI contract (`openapi/openapi.yaml`) and database schema will serve as the decoupled boundary between the frontend UI repo and the backend TWH ingestion engine.
  - AI tooling will assist in smoothly migrating the frontend into a standalone application without disrupting the core API.

---

## 7. Driver Communication & Automated Messaging Strategy (Exploratory)

Because carpool drivers manage their own vehicle notes on TroopWebHost, situations frequently arise where leadership needs to contact them:
1. **Clarification on Ambiguous Notes**: A driver lists a first name shared by multiple attending scouts (e.g. "Pat" or "Sam") and needs to be prompted for the scout's surname.
2. **Driver Safety & Youth Protection Gaps**: A registered driver has missing or incomplete CA State AB 506 training or expired Youth Protection (SYT) records.
3. **Trip Departure & Logistics Updates**: Broadcast departure times, parking instructions, or open seat changes to all drivers as the trip approaches.

### 7.1 The Telecom & Carrier Landscape (Why Free SMS is Hard)
* **The Death of Email-to-SMS Gateways**: TroopWebHost historically used free email-to-SMS relays (`number@vtext.com`, `number@txt.att.net`). As documented by [TWH (Help ID 562)](https://www.troopwebhost.org/help.aspx?ID=562), carriers have largely discontinued or heavily throttled these gateways due to spam abuse. Delivery rates are now unacceptably poor.
* **A2P 10DLC Regulations**: Major US mobile carriers (AT&T, Verizon, T-Mobile) now mandate that **any** cloud/software application sending automated SMS must register via The Campaign Registry (TCR). This requires business entity vetting (EIN/tax ID), one-time registration fees ($15–$50), and recurring monthly campaign fees ($1.50–$10/month), plus per-message carrier surcharges. Unregistered 10-digit cloud SMS is blocked outright by carriers.

### 7.2 Evaluated Tools & Architectural Options

| Approach / Tool | Type | Monthly Cost | Automated by Server? | 1:1 Targeted? | Carrier 10DLC Req? | Notes & Trade-offs |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Native `sms:` Deep-Links** | Mobile URI | $0 | No (1-tap coordinator action) | Yes | No | Generates prefilled text on leader's phone. 100% delivery via peer-to-peer cellular plan. Drivers reply directly to leader. |
| **Group SMS Launcher** | Mobile URI | $0 | No (1-tap coordinator action) | No (Group) | No | Launches comma-separated group SMS with all driver cell numbers for departure day coordination. |
| **Resend / SendGrid** | Transactional Email | $0 (Free tier 3k/mo) | Yes (100% hands-off) | Yes | No | Backend automatically dispatches emails using driver email already scraped from TWH roster. Zero parent enrollment required. |
| **Twilio Toll-Free SMS** | Cloud SMS | ~$2–$3 / mo | Yes (100% hands-off) | Yes | No (Bypasses 10DLC) | Toll-free numbers (800/888) bypass 10DLC via a free verification form. $2.15/mo number rental + $0.0079/msg. Very cheap, but not zero-cost. |
| **GroupMe Bots API** | Group Messaging | $0 | Yes (via HTTP POST) | No (Group only) | No | Free public Bot API. Parents can receive messages as real SMS. Catch: Bots can only post into the group, not send private 1:1 DMs. |
| **Remind.com** | EdTech Messaging | Closed / N/A | No | Yes | N/A | Evaluated but ruled out: Remind has no public, self-serve developer REST API. Its Share SDK is restricted to invite-only enterprise partners. |
| **Self-Hosted Android Relay** | Android HTTP Gateway | $0 (using existing phone plan) | Yes | Yes | No | Runs an open-source SMS gateway app (e.g. `android-sms-gateway`) on a spare Android phone connected to Wi-Fi. Free and automated, but introduces hardware maintenance. |

### 7.3 Candidate Workflow Models

* **Model A: "One-Tap Coordinator Cockpit" (Low Tech, Highest Reliability)**:
  - Add contextual `📱 Text Driver to Clarify` buttons directly in the Amber Alert box and Drivers table in `carpool.html`.
  - Clicking pre-fills a targeted message on the leader's phone (e.g., *"Hi Alison, Troop 402 carpool coordinator here regarding Mt. Lassen. In your driver note you listed 'Anya'. We have Anya L. and Anya P. attending—could you let us know which one is riding in your car? Thanks!"*).
  - Add a `📱 Group Text Drivers` button for departure day announcements.
* **Model B: "Automated Email Ingestion Bot" (Zero Coordinator Effort)**:
  - When the background sync detects an ambiguity or incomplete training, the Node server automatically fires a templated email to the driver's email address via Resend.
  - Drivers can reply to the email or edit their note directly on TroopWebHost.
* **Model C: "Hybrid Automated Email + Urgent One-Tap Text"**:
  - The system auto-emails drivers as soon as notes are saved on TWH.
  - If notes remain unclarified within 48–72 hours of departure, the carpool UI surfaces the one-tap SMS button for the trip lead to quickly ping them by text.

---

## 8. Shelved Database Exploration & Self-Service Parent Portal

During `0.1.0-alpha` development, an alternative architecture was explored and prototyped before being intentionally shelved in favor of direct TroopWebHost persistence:

### 8.1 The Self-Service Concept & Wireframe Prototype
* **Prototype**: Preserved in `public/wireframe.html` and artifact `wireframe_signup_portal.html`.
* **Concept**: A dedicated mobile-first signup and carpool portal where parents and drivers could:
  - Log in without full TWH access.
  - Directly declare vehicle seat capacity and driving availability (Outbound, Return, Both).
  - Claim their own scouts and additional passenger scouts into open seats.
  - Add departure or arrival timing notes.
* **Authentication Concept ("Loose Auth")**:
  - Rather than provisioning full TroopWebHost accounts or passwords, drivers would authenticate via phone number or email lookup against the scraped TWH roster.
  - Verification handled via one-time passcodes (SMS/Email OTP) or magic links.
  - Parent-to-scout relationships cross-referenced via TWH family linkage (`SectionID=1130` and `967`) so parents could automatically claim their registered children.
* **Database Backends Evaluated**:
  - Serverless SQL (Neon PostgreSQL or Turso LibSQL/SQLite) with schemas for `events`, `drivers`, `scout_assignments`, and `undo_log`.
  - Intended to provide instant, sub-second responses without Render cold starts or TWH HTTP roundtrips.

### 8.2 Why Shelved in Favor of Direct TroopWebHost Persistence
1. **Administrative Edit Feature in TroopWebHost**:
   - Troop leadership identified that TroopWebHost already provides an administrative capability to edit any member's sign-up records, seat capacities, and driver notes at:
     `Menu > Calendar > Sign Up Members > Sign Up Members For Events > [Sign Up Members]` (`FormReport.aspx?Menu_Item_ID=45888&Form_ID=3707`).
2. **Direct HTTP Scraper Feasibility**:
   - Technical investigation confirmed that our service can programmatically read and submit changes to Form 3707 using standard HTTP POST with ASP.NET WebForms ViewState extraction without requiring headless browsers.
3. **Single Source of Truth**:
   - TroopWebHost is a paid platform that Troop 402 is committed to long-term with a very slow software change cadence.
   - Using TWH as the primary datastore eliminates dual-write drift, sync race conditions, and external database maintenance costs.
4. **Preservation**:
   - All database connection configs, schema designs, and wireframe prototypes remain preserved in project configuration secrets and git history so they can be readily reactivated if the troop later decides to expose a direct self-service portal to parents.

---

## 9. Recent Major Milestones & Squashed Regressions

### 9.1 Direct TroopWebHost Writeback (`POST /api/events/:id/driver-update`)
* The Coordinator Worksheet (`public/coordinator`) writes seat counts, driving leg, and structured comments directly to TWH Form 3707.
* **Structured Comment Standard**: Formats comments deterministically (e.g. `Taking: Scout A, Scout B. Notes: Depart 4:30 PM`) so subsequent API runs parse assignments with 100% confidence.
* **Discrete Leg Split**: Supports discrete split legs: `Taking TO: Scout A. Taking FROM: Scout B.` when travel legs differ.
* **Dirty-State / Concurrency Checking**: Accepts `baselineComment` to detect if a parent has changed their note concurrently in TWH, returning HTTP 409 Conflict with the latest text unless `force: true` is set.

### 9.2 Coordinator In-Browser & Local-Storage Undo Stack
* Maintains a reversible action history in `coordinator.html`.
* Coordinators can roll back scout assignments and seat adjustments sequentially, with automatic writeback to TroopWebHost.

### 9.3 TroopWebHost Direct URL Architecture
* Direct links to event details (`Menu_Item_ID=36979`) and signup tables (`Menu_Item_ID=45888&Form_ID=3707`) initially returned HTTP 404 when prefixed with `/Troop402Danville/` or `/Troop402lafayette/`.
* Updated backend to generate direct URLs rooted at `https://www.troopwebhost.org/...`:
  - **Event Details (`twhEventUrl`)**: Matches TroopWebHost's official *Copy URL for this Event* pattern: `https://www.troopwebhost.org/FormDetail.aspx?Menu_Item_ID=45922&Form_ID=5429&Stack=0&Application_ID=2858&ID=${eventId}`.
  - **Member Sign-Ups (`twhSignupUrl`)**: Uses `https://www.troopwebhost.org/FormDetail.aspx?Menu_Item_ID=45926&Form_ID=3707&FK=0&ID=${eventId}&Stack=0`. The `Stack=0` parameter is critical: previous attempts with `Stack=2` triggered ASP.NET session stack-frame mismatch errors when opened directly in a new browser tab. With `Stack=0`, TWH renders the sign-up table cleanly without parent stack dependency.

### 9.4 Adult Safety Training & SYT (Youth Protection) Resolution
* **Centralized Compliance Scraping**: Rather than relying solely on individual course records in Section 1243, the backend queries TroopWebHost's centralized troop-wide report: **"Required Training By Person"** (`Menu_Item_ID=46029` &rarr; `FormReport.aspx?Menu_Item_ID=46029&Stack=1&ReportFormat=CSV`).
* **Dual California AB-506 Requirements**: California youth organization compliance mandates BOTH:
  1. Mandated Reporter Training (`AB-506 - CA Mandated Reporter`)
  2. DOJ Live Scan Fingerprint Background Check (`Live Scan - Finger Print Registration`)
* **Accurate Status Granularity**: Adults who completed the mandated reporter training but lack Live Scan fingerprinting (e.g. Vanessa Stewart, David Kersten) are accurately flagged with `stateTraining: 'Missing Live Scan'`, making `isCompliant: false`.
* **Terminology Modernization**: Completely replaced legacy "YPT" with BSA's official "SYT" (Safeguarding Youth Training) across backend, exports, and frontends.
* **Dual Compliance Rule**: A driver is marked `isCompliant: true` only if both SYT status and CA AB-506 State Training status are 'Current'.
* **Unconditional Safety Flagging**: Drivers who are registered in the event driver table but lack required compliance (e.g. Vanessa Stewart with `attending: '?'` and David Kersten with `attending: 'Y'`) are highlighted in amber (`#fffbeb`) and tagged with `Safety Non-Compliant` / `⚠️ Safety Gaps` across all driver and leg tables regardless of their attending answer. Troop safety compliance is an absolute prerequisite for any driver listed on the event roster.


### 9.5 Ambiguity Deduplication & Streamlined Button Format Across Trip Legs
* When an ambiguous note (e.g. "Taking Anya") applies to a driver driving both legs, `coordinator.html` previously displayed duplicate amber alert buttons.
* Deduplicated into a single unified action button and resolution modal that resolves both legs simultaneously.
* **Streamlined Alert Button Format**: The top-of-page alert banner button text is kept clean and concise (`⚠️ Driver Name: "token" →`, e.g. `⚠️ Pat Parent: "sam" →`), omitting cluttered candidate lists and trip leg tags from the button label while preserving full candidate names and leg context within the resolution modal dialog.

### 9.6 One-Way Driver Differentiation
* Visual differentiation for drivers driving only outbound or return:
  - Lavender row background and border (`#8b5cf6`).
  - Clear `🔄 One-Way: TO Only` / `🔄 One-Way: FROM Only` badges.
  - Section subtitles clearly itemizing driver count disparities (e.g., 11 outbound vs. 12 return drivers).

### 9.7 Attending Scouts Waitlist & Interactive Table (`carpool.html`)
* Fixed broken scout search input by implementing comprehensive `filterScouts()` logic.
* Added live search filtering across scout name, patrol, and assigned driver.
* Implemented multi-column sorting (Scout Name, Patrol, Ride TO, Ride FROM, Permission Slip, Swim Test) with toggleable sort indicators (`▲`/`▼`).
* Added "⚡ Waitlist at Top" prioritization placing unassigned scouts needing rides at the very top.
* Added quick filter buttons (`All`, `⚠️ Needs Ride`, `🚗 Has Ride`) with dynamic scout counters.

### 9.8 Client-Side LocalStorage Instant Caching & Cross-Page Synchronization
* Both `carpool.html` and `coordinator.html` utilize `localStorage` with a stale-while-revalidate pattern (`twh_event_carpool_${eventId}`).
* **0ms Instant Render**: When navigating between the public carpool view and coordinator worksheet, or returning to a previously viewed event, the page renders immediately from `localStorage` without showing a loading spinner.
* **Background Revalidation**: Fetches fresh data silently in the background and updates the UI if upstream changes occurred.
* **Cross-Page Synchrony**: When a coordinator saves an edit on `coordinator.html`, the updated state is immediately saved to `localStorage`, so switching to `carpool.html` displays the updated assignments instantly without network delay.
* **Hard Refresh Flush**: Clicking the "🔄 Refresh" button clears `localStorage` and requests `/api/events/:id/carpool?forceRefresh=true`, forcing the server to bypass in-memory caches and fetch fresh from TroopWebHost.

### 9.9 Attending Scout Enrichment (BSA Registration, Medical Needs, Attendance Comments, Swim Date/Test)
* **Root Cause of Empty Swim Data**:
  - The Event Section 967 CSV (`Attending Scouts`) has columns: `Participant,Leadership,Patrol,Medical Forms Needed,Permission Given?,Additional Guests,Comment,Signed Up`.
  - It does NOT have a `Swim Test` column.
  - Swim test results and completion dates (`Swim Level`, `Swim Date`) reside globally in the Troop Roster export (`Menu_Item_ID=45897`).
  - Previously, `computeRosterSummary` did not extract these fields from the roster records.
* **Enriched Attributes**:
  - `swimTest` & `swimDate`: Populated from `Swim Level` (e.g., 'Swimmer', 'Beginner') and `Swim Date` in the troop roster.
  - `bsaRegistered`, `bsaId`, `bsaRegistrationEnds`: Evaluated from the troop roster (`Current`, `Expired`, or `No`).
  - `medicalNeeded`: Extracted directly from Event Section 967 `Medical Forms Needed` (e.g. `'A B'`, `'B'`).
  - `comment`: Extracted directly from Event Section 967 `Comment`. Parents and scouts frequently leave critical logistics notes here (e.g., Subhi Balaji: *"need to leave sunday morning have school on monday"*).
* **UI Integration**:
  - **`carpool.html` Table 4**: Expanded to 9 dedicated columns: Scout Name, Patrol, Ride TO, Ride FROM, Note / Comment, Permission, Medical Forms Needed, BSA Reg, and Swim Test & Date.
  - **Attendance Note Popover Modal**: Scouts with notes have a speech bubble button (`💬 Note`) that opens a clean modal with the full text, with previews in the table cell.
  - **Interactive Sorting & Live Filtering**: Multi-column sorting (`toggleScoutSort`) and live search (`scoutSearch`) search across all scout attributes including notes, medical status, and swim tests.
  - **`coordinator.html` Waitlist & Seat Modal**: Waitlist cards and the seat assignment selection modal display scout attendance comments inline (e.g. `💬 need to leave sunday morning...`), preventing coordinators from assigning riders with early departure constraints to the wrong drivers.

### 9.10 Customizable Cartesian Tabular Excel Export (`tabular.xlsx`)
* **Design Rationale**:
  - While the 4-sheet Lake Berryessa coordinator workbook (`carpool.xlsx`) serves printable roster check-in and complex cell-formula coordination, troop leadership often needs flat, plain-text relational data exports for pivot tables, ad-hoc filtering, external rosters, and custom analysis.
  - Rather than fixed columns, leadership requested full control to pick and order exported attributes from a rich catalog.
* **Cartesian Row Architecture**:
  - Each adult-driver-rider assignment is split into its own discrete row.
  - **Open Seats**: Drivers with remaining passenger capacity emit individual rows labeled `[Open Seat]` (with vehicle and driver info filled, rider info blank), making unfilled capacity instantly auditable. Toggleable via `includeOpenSeats` (default: on).
  - **Unassigned Attendees**: Scouts without rides emit individual rows with Driver labeled `(Unassigned)`, ensuring no attendee is missed during early export stages. Toggleable via `includeUnassigned` (default: on).
* **Trip Leg Splitting & Coalescing**:
  - Controlled by the `splitTripLegs` toggle (default: true).
  - When true: Outbound (`TO`) and return (`FROM`) trips produce distinct individual rows labeled with their specific leg, allowing users to filter by leg using Excel's built-in column auto-filter.
  - When false: Identical driver-rider trips across both directions coalesce into a single row marked `Trip Leg: Both`. One-way or asymmetric rides emit separate `TO only` or `FROM only` rows.
* **Column Catalog & Standard Preset**:
  - Supports 40+ selectable columns covering trip/event details, driver info (vehicle, license plate, driver status, SYT, AB506), and passenger info (rank, age, grade, parent emergency contacts 1 & 2, phone, permission, medical clearance dates, swim level, allergies, and dietary restrictions).
  - **Standard Preset**: Focused on core carpool logistics (`trip_leg`, `adult_name`, `adult_cell`, `adult_vehicle`, `adult_passenger_seats`, `seat_number`, `rider_name`, `rider_patrol`, `rider_parent_names`, `rider_parent_phone`, `rider_permission`, `rider_medical_forms`).
  - **Comments Excluded by Default**: In response to user feedback, driver comments and rider attendance comments are unchecked by default in the standard preset to keep exports clean and tabular, but remain selectable.
* **Client-Side Persistence & Workflow**:
  - Both `coordinator.html` and `carpool.html` feature a dedicated `📑 Tabular Export (.xlsx)` button opening an interactive modal with live column count badges, category groups, quick preset actions, and row toggles.
  - User selections persist across sessions in `localStorage` under `twh_tabular_export_settings`.
  - When triggered from `coordinator.html`, `POST /api/events/:id/tabular.xlsx` transmits the live in-browser `localDraft` state so exports reflect uncommitted assignments.

### 9.11 Tabular Export Scout Attribute Resolution & Unassigned Deduplication
* **Bug Squashed**:
  - In initial testing of the tabular export, scouts assigned to drivers had blank values for all scout-related columns (`rider_patrol`, `rider_parent_names`, `rider_parent_phone`, `rider_age`, `rider_grade`, `rider_rank`), and were simultaneously duplicated as unassigned rows (`(Unassigned)`) at the bottom of the spreadsheet.
* **Root Cause**:
  - In `carpoolData.scouts`, attendee names are stored as `"Last, First"` (e.g. `"Parker, Riley"`), whereas in driver comments parsed by `parseDriverComments`, riders are represented as `"First Last"` (e.g. `"Riley Parker"`).
  - The previous `normalizeNameKey(name)` merely stripped commas without transposing word order, producing `"annis allison"` vs. `"allison annis"`.
  - Consequently, `resolveScout()` failed to locate the scout in `scoutsByName` and returned a bare `{ name }` stub without attributes.
  - In parallel, `assignedToKeys.has("annis allison")` evaluated to `false`, wrongly classifying the assigned scout as unassigned and re-emitting them at the bottom.
* **Solution**:
  - Transposed `"Last, First"` &rarr; `"first last"` in `normalizeNameKey()`, ensuring identical normalized keys across all sources.
  - Enriched `scoutsByName` with multi-key indexing (including middle name/initial omission and original raw names) and merged attributes from `rosterSummary` when available.
  - Upgraded `resolveScout()` to accept both objects and strings, inspect `originalName`, and match first + last parts.
  - Updated `assignedToKeys` and `assignedFromKeys` to register both `r.name` and `r.originalName` while ignoring `r.type === 'adult'`.
  - Direct end-to-end testing on Event 1957 confirmed 100% attribute population on driver rows and 0 duplicate unassigned rows.

### 9.12 TroopWebHost 100-Character Maximum Comment Limit & Compact Syntax
* **Upstream Ceiling Discovery**:
  - When persisting driver comments to TroopWebHost Form 3707, strings longer than 100 characters trigger an upstream server error or silent rejection. TWH's underlying database schema hard-limits this field to 100 characters (`VARCHAR(100)`).
* **Backend Enforcement**:
  - `POST /api/events/:id/driver-update` strictly enforces `maxLength: 100`. Comments exceeding 100 characters return HTTP 400 with a descriptive error message (`Comment exceeds TroopWebHost 100-character maximum limit`).
* **Compact Syntax Generation**:
  - Replaced verbose phrases (`Taking: ... Notes: ...`) with ultra-compact syntax.
  - Symmetrical legs are coalesced into a single prefix: `BOTH (seats): Scout A, Scout B.`
  - Overlap factoring: Shared riders appear under `BOTH (seats):`, while direction-specific additions appear under `TO: ...` or `FROM: ...`.
  - Asymmetric legs format discretely: `TO (seats): ... FROM (seats): ...`
* **Single-Letter Surnames Without Periods**:
  - To conserve character budget while eliminating ambiguity, scouts are rendered by default with their first name and single-letter surname initial (`First L`, e.g. `Sam P, Julia B`).
  - Periods after initials are omitted (`Sam P` instead of `Sam P.`) because comma separation in lists provides sufficient clarity without consuming an extra character per rider.
  - Sentence trailing periods are normalized (`withDot`) to prevent doubled punctuation (`..`).

### 9.13 Primary TWH Naming Convention Prioritization & Migration to Official Website Representation
* **Core Principle & Priority**:
  - While intelligent nickname matching (e.g. Maddie ↔ Madison, Tom ↔ Thomas) is helpful, the naming convention used as a scout's primary name in TroopWebHost MUST take absolute priority.
  - If a commented name matches exactly one scout's primary name in TWH, it MUST always be derived as that scout with 100% confidence.
  - If multiple scouts share the primary name (e.g., duplicate first names or identical first name + last initial), it is flagged as an ambiguous collision (`Ambiguous "Name"`), prompting leadership clarification.
  - Nicknames are evaluated strictly as a secondary fallback only when NO attending scout has that name as their primary name in TWH.
* **Pass Structure in `matchAttendeesInText` (`server.js`)**:
  - **Pass 1A**: Exact Primary Full Name (`First + Last`).
  - **Pass 1B**: Nickname Full Name (`Nickname + Last`).
  - **Pass 2**: Primary First Name + Last Initial (`First L` / `First L.`).
  - **Pass 3A**: Exact Primary First Name (`sc.first`). If unique among attendees, matches immediately. If collision, flags ambiguity.
  - **Pass 3B**: Nickname Fallback (`sc.nickname`). Only evaluated for scouts whose primary name was not matched in Pass 3A.
  - **Pass 4**: Attending adults (primary names or nicknames).
* **Token Occurrence Enforcement**:
  - Word tokens in the comment are tracked by occurrence index (`countTokenOccurrences`).
  - A word appearance can only be consumed once, preventing multiple scouts (e.g. Maddie Carter and Madison Brooks) from claiming the same word occurrence.
* **Migration to Official Website Representation**:
  - Any user action—whether assigning a seat via button, resolving ambiguity via modal, or compacting comments—migrates the scout's representation in the generated TWH comment to the official website standard (`First L` or `First Last` if initials collide), based on their primary TWH roster name.

### 9.14 Driver Note Dialog Redesign & Token Re-use Prevention
* **Side-by-Side Comparison UI**:
  - When opening the Driver Note modal (`#noteModal`), coordinators see:
    1. **Live in TroopWebHost Right Now**: The current raw comment from TWH (`#noteLiveCommentBox`), shown in a subtle card for direct comparison.
    2. **Special Instructions / Constraints**: A clean, single-line text input (`#editNoteInput`) dedicated exclusively to driver notes, departure times, or constraints.
    3. **Proposed Coordinator Output**: A live preview box (`#noteProposedOutputBox`) showing the full concatenated text (`Trip clause + Note`) that will be saved to TWH.
* **Real-Time Character Budget Meter**:
  - The dialog dynamically tallies characters against the 100-character ceiling (`X / 100 chars`).
  - If the combined string exceeds 100 characters, the meter turns red (`(N chars over limit!)`) and disables the Save Note button, preventing accidental rejection by TWH.
* **Smart Note Stripping**:
  - When extracting driver constraints from raw comments, matched rider names and boilerplate words (`driving`, `and`, `to`, `from`) are stripped cleanly across sentences so rider names don't duplicate into custom notes.

### 9.15 Debounced Web Sync, Visual Saving Overlay, and Cross-Leg Clarification Modal
* **3-Second Debounce**:
  - Rapid adjustments (e.g. incrementing or decrementing seat counts or typing notes) are debounced by 3,000ms.
  - This ensures multi-click adjustments settle into a single HTTP transaction rather than firing rapid cascading requests to TroopWebHost.
* **Visual Saving Overlay (`#savingOverlay`)**:
  - When the debounced timer expires and the HTTP request fires to `POST /api/events/:id/driver-update`, the screen briefly dims with a semi-transparent backdrop and displays a spinning save icon with status text (`"Saving changes to TroopWebHost..."`).
  - This gives clear visual feedback that a live sync is underway and prevents conflicting inputs during network latency.
* **Cross-Leg Clarification Prompt (`#legSyncPromptModal`)**:
  - When a coordinator resolves a driver clarification or ambiguity on one trip leg (e.g. TO), and the exact same clarification condition exists on the opposite trip leg (e.g. FROM), a modal proactively asks: *"Would you like to apply this same resolution to the FROM trip leg as well?"*
  - Clicking "Yes, Apply to Both Legs" updates both legs simultaneously, eliminating redundant manual corrections.

### 9.16 Functional Equivalence & False-Conflict Suppression
* **The Problem**:
  - Optimistic concurrency checking compares `baselineComment` against the live comment in TroopWebHost.
  - Minor differences in formatting, extra whitespace, single trailing periods, or capitalization caused false-positive conflict resolution modals even though the semantic meaning was identical.
* **Normalized Functional Comparison (`normalizeCommentForComparison`)**:
  - Normalizes text by lowercasing, stripping punctuation (including periods after initials and trailing periods), collapsing consecutive whitespace, and trimming.
  - If the live comment and the proposed comment (or live comment and baseline) are functionally equivalent, the system suppresses the conflict modal and allows the save to proceed seamlessly without interrupting the coordinator.

### 9.17 Zero-Friction Disparity Toast & Non-Destructive Refresh
* **Normalized Signature Hashing**:
  - Background polling computes `normalizedSignature` alongside raw MD5 signatures, comparing normalized representations of driver comments and seat counts across the event.
  - Trivial formatting discrepancies do not trigger disparity alerts.
* **Absolute-Positioned Disparity Toast (`#disparityBanner`)**:
  - When genuine upstream changes by parents or other coordinators are detected, the system displays an unobtrusive, fixed-position toast banner at the top of the viewport.
  - Coordinators can click "🔄 Refresh Website Data" to fetch fresh data via `?forceRefresh=true` without losing scroll position or having modal dialogs block their workflow.

### 9.18 Granular Row-Level Dirty State & Cache Invalidation Paradigm
* **The Problem (Cache Mistaken for Active Work)**:
  - In earlier iterations, `localStorage` contained a whole-worksheet draft key (`troop402_coord_v1_${eventId}`).
  - Simply having cached data in `localStorage` was mistakenly treated as proof that a coordinator had active, uncommitted local edits that needed to be preserved over live server data.
  - In reality, 99% of the time, `localStorage` was just an old read-cache. As a result, coordinators visiting the page days later were trapped in frozen local drafts (e.g. seeing 12 drivers instead of 20, or retaining stale assignments).
* **Unified Model Across View and Coordinator Pages**:
  - `twh_event_carpool_${eventId}` is strictly a read-through performance cache to guarantee 0ms instant initial rendering on both `carpool.html` and `coordinator.html`.
  - It NEVER implies dirty/uncommitted state.
* **Row-Level Dirty State (Spreadsheet-Row Locking)**:
  - Active work is tracked at the individual driver level (`pendingDriversToSync`).
  - A driver is dirty only during an active user edit, debounce countdown (3s), or while an HTTP writeback is actively in-flight.
  - Once the writeback succeeds (200 OK), the driver returns to clean state.
  - When all drivers are clean (`pendingDriversToSync.size === 0`), background fetches, window focus events, and tab switches AGGRESSIVELY adopt fresh data from TroopWebHost, rebuild the baseline, and re-render without prompt or friction.
  - If a refresh occurs while specific drivers are dirty, only those dirty driver rows are locked and preserved, while all clean rows update freely from TroopWebHost.
  - Conflict resolution dialogs are reserved strictly for genuine collisions on active dirty rows.

### 9.19 Stale Dirty Data Escalation & Implicit Uncertainty
* **Implicit Uncertainty in Old Edits**:
  - When an uncommitted coordinator draft remains in browser storage for hours or days, or when TroopWebHost's baseline evolves underneath it, implicit uncertainty arises: was the uncommitted edit intentional work that should take precedence, or was it an abandoned experiment from days ago?
  - Neither silent overwriting of TroopWebHost nor silent discarding of coordinator work is acceptable in this state.
* **Escalation Trigger**:
  - `twh_coord_draft_${eventId}` stores `{ savedAt, baselineSignature, dirtyDrivers, draft }`.
  - When the coordinator loads the worksheet:
    - If `savedAt` is older than 15 minutes (`ageMs > 15 * 60 * 1000`) OR `baselineSignature !== freshNormalizedSignature`, the system evaluates whether the proposed edits functionally differ from live TroopWebHost.
    - If differences exist, it triggers the Stale Draft Conflict Modal (`#staleDraftModal`).
* **Visual Side-by-Side Resolution**:
  - The modal explicitly displays the age of the uncommitted edit (e.g. "3 hours ago", "yesterday") and presents cards for each conflicting driver showing:
    - Live in TroopWebHost (with character count)
    - Stale Uncommitted Coordinator Edit (with character count)
  - Action buttons:
    - `✓ Discard Stale Edits & Use Live TroopWebHost (Recommended)`: Purges the stale draft key, rebuilds from live TroopWebHost data, and cleanly synchronizes the worksheet.
    - `⚠️ Overwrite TroopWebHost with Stale Edits`: Adopts the draft and queues dirty drivers to persist to TroopWebHost via the debounced sync engine.

### 9.20 Strict Preservation of Comment-Parsed Rider Order
* **The Problem (Alphabetical Reordering Side-Effects)**:
  - Previously, matching passes in `server.js` iterated over `scoutEntries` and `adultEntries` in alphabetical order by last name, and appended matched attendees in that loop order.
  - Additionally, `buildBaselineDraft()` in `coordinator.html` grouped all scouts first, then all adults, then all ambiguous notes.
  - As a result, if a driver wrote `Driving Riley, Maddie Carter, and Casey Reed`, the system displayed them as `Maddie Carter, Casey Reed, Riley Parker` (Carter &rarr; Reed &rarr; Parker).
  - This destroyed semantic context: drivers often list their own child or a co-parent adult first, and the last person added last. When seat adjustments occur (`seats - 1`), the system pops from the end of the array, which was previously dropping the wrong person rather than the most recently added rider.
* **Position-Aware Parser & Rendering**:
  - `matchAttendeesInText` records the `textIndex` (character position in comment text) of every matched attendee (scouts, adults, ambiguous notes).
  - Matched arrays and unified `claimedRidersTo` / `claimedRidersFrom` are sorted strictly by `textIndex`.
  - Both `coordinator.html` (`buildBaselineDraft`, seat grid, and synthesized TWH comment) and `carpool.html` (driver card tags) render riders in the exact order parsed from the driver's comment without any alphabetical reordering.

### 9.21 Dirty-Aware Full Reconstruction on Refresh & Invalidation of Non-Dirty Drafts
* **The Problem (LocalStorage Over-Preservation of Obsolete Drafts)**:
  - Previously, visiting the coordinator page and performing temporary adjustments could leave a serialized draft object in `localStorage` under `twh_coord_draft_${eventId}` even when no actual changes were pending or when adjustments canceled each other out.
  - Upon subsequent page visits or standard browser reloads (F5), `initCoordinator` inspected `draftStorageKey` and, if within 15 minutes and without comment disparity, unconditionally restored `localDraft = uncommittedDraftPayload.draft`.
  - This completely bypassed `buildBaselineDraft()` and ignored fresh server data, causing the coordinator sheet to display an obsolete driver roster (e.g. 12 drivers instead of 20), outdated rider assignments, or alphabetical rider ordering from prior code versions.
* **Dirty-State Truth Engine (`isDriverTrulyDirty`)**:
  - A driver is verified as dirty if and only if their seat counts or synthesized comment functionally differ from the live baseline (`!areCommentsFunctionallyEquivalent`).
  - Drafts with `dirtyDrivers.length === 0` or where all drivers pass equality checks are purged immediately from `localStorage`.
* **Clean Row Reconstruction on Refresh**:
  - Browser page reloads (detected via `performance.getEntriesByType('navigation')[0].type === 'reload'`) and manual refreshes automatically send `?forceRefresh=true` to bypass in-memory server TTL.
  - Upon network resolution, clean driver rows are fully reconstructed via `buildBaselineDraft()`, ensuring immediate uptake of server comments and parsing updates.
  - Only active, verified dirty driver rows retain their in-flight edits, preventing stale local cache from corrupting clean data.

### 9.22 Dynamic Seat Deficit (Red) & Surplus (Blue) Dual KPI Cards
* **The Problem & Clarified User Intent**:
  - The user requested clean numeric representation in the KPI split values (pure integer numbers, not inline bold text sentences) and preferred the classic clear titles: **"Extra Seats Needed"** when seats are needed, and **"Extra Seats"** when surplus capacity exists.
  - When trip legs diverge (e.g. TO has a deficit and FROM has a surplus), instead of forcing both concepts into one card with conflicting labels, the worksheet renders **both boxes simultaneously side-by-side**.
* **Clean Number Representation & Dual Card Coexistence**:
  - The values in the TO and FROM split slots are always clean, pure numbers (e.g. `1`, `0`, `2`).
  - **Extra Seats Needed (`#kpiDeficitCard`, Red)**: Displays when a deficit exists on any leg. Styled with `.kpi-deficit` (soft red `#fef2f2`, red border `#fecaca`, red numbers `#b91c1c`), titled **`Extra Seats Needed`**, with subtext identifying shortage legs (e.g. *"Shortage on TO leg (1 needed)"*).
  - **Extra Seats (`#kpiExtraCard`, Blue)**: Displays when surplus capacity exists on any leg (or exact 0/0 capacity). Styled with `.kpi-surplus` (soft blue `#eff6ff`, blue border `#bfdbfe`, blue numbers `#1d4ed8`), titled **`Extra Seats`**, with subtext identifying extra capacity (e.g. *"2 extra on FROM leg"* or *"Seats to spare"*).
  - **Dual Card Display on Mixed Legs**: When one leg has a shortage and the other has a surplus (e.g. TO: -1, FROM: +2), both cards are visible side-by-side: "Extra Seats Needed" shows `TO: 1, FROM: 0`, and "Extra Seats" shows `TO: 0, FROM: 2`.

* **Historical Auth & Non-Attending Nickname Notes:** (Legacy coordinator password modal and `/api/auth/coordinator-login` have been retired in favor of cookie sessions.)
  - When drivers claim troop members who are not registered on the campout, backend Pass 6 now checks `NICKNAMES[first]` alongside exact first names. When driver Dan Miller comments *"taking both his kids, Lucy and Madeline"*, the system recognizes `Madeline` as a nickname for `Maddy Miller` in the troop roster, matching her as a confirmed non-attending scout rider (`notAttending: true`).
  - `/api/events/:id/carpool` delivers the troop `roster` to the frontend, enabling `buildAmbiguityCandidateList()` in the Ambiguity Resolution Modal to search both registered scouts and roster members for nickname and family surname matches, surfacing suggestions like `Miller, Maddy [Family Match] [Troop Roster (Not Registered)]`.
  - Stopwords and relationship terms (`kids`, `son`, `daughter`, `family`, `chaperone`, `mom`, `dad`) are stripped so surnames like `Parker` or `Brooks` are never mistakenly isolated as custom notes / special instructions.

### 9.25 Manager Console Authentication, Opportunistic Loading & Cold-Start Resilience
* **Coordinator Authentication Modal on Manager Console (`manager.html`)**:
  - Integrated the `#coordinatorLockOverlay` password prompt modal directly into `manager.html` with Render spin-down detection (2.5s and 15s wake notices).
  - Displays coordinator authentication status in the console header with a live status button (`🔒 Coordinator Login` / `🔓 Coordinator Active`), allowing coordinators to unlock or manage sessions directly.
  - Segregates viewer endpoints (roster summary, upcoming events) to authenticate seamlessly via `x-troop-key`, while reserving coordinator password prompts for privileged actions like tabular spreadsheet exports.
* **Server Fallback for Viewer Access (`server.js`)**:
  - `requireRole('viewer')` allows requests with invalid or expired Bearer tokens to fall through to `x-troop-key` verification, guaranteeing that client read requests succeed seamlessly even if an older session token has expired in the browser.
* **0ms Instant Cache & Opportunistic Seamless Background Loading**:
  - Automatically caches upcoming events (`twh_manager_events_cache`) and roster summary (`twh_manager_roster_summary`) in browser `localStorage`.
  - On page load, cached events and summary counts render instantly (0ms). The console opportunistically fetches fresh data in the background and seamlessly updates the UI upon arrival, eliminating the need for cluttering manual sync/refresh buttons.
* **Render Cold-Start & Network Spin-Down Resilience**:
  - Automatically retries network failures once with a 2.5s backoff if the Render web instance is cold-starting from idle.
* **Authenticated Spreadsheet Downloads**:
  - Spreadsheet generation actions on the Manager Console route through authenticated `managerFetch`, downloading blobs directly and prompting for coordinator credentials if unauthorized rather than exposing raw unauthenticated endpoints.

### 9.26 Persistent Download Toast Feedback & Multi-Mode Dismissal
* **Cross-Browser & Safari Download Clarity**:
  - Because browser download managers (especially Safari on macOS and iOS) route file downloads into subtle toolbar icons that users frequently overlook, report and spreadsheet generation actions now display a prominent, top-centered floating toast notification (`.download-toast`).
* **Active Preparation & Completion States**:
  - Displays `⏳ Preparing report (.xlsx)...` during backend generation, immediately communicating that server processing is occurring.
  - Transitions to an emerald green success indicator (`📥 Downloaded! Saved to your Downloads folder.`) once the browser initiates file saving.
* **Persistent Display with Multi-Mode Dismissal**:
  - The completion toast remains visible until explicitly dismissed, preventing missed feedback.
  - Users can dismiss the toast via:
    1. Clicking the `✕` close button.
    2. Clicking directly on the toast itself.
    3. Clicking anywhere off the toast (document click).
    4. Pressing the `Escape` key.
  - Implemented uniformly across `manager.html`, `coordinator.html`, and `carpool.html`.

### 9.27 Pre-Warmed Sign-Up Form Caching, Proactive Keep-Alive & Sub-2s Save Latency
* **Pre-Warmed Sign-Up Form Caching (`server.js`)**:
  - TWH driver updates require loading `FormDetail.aspx` (a massive 1.5MB page with thousands of form inputs) before submitting changes via POST.
  - To eliminate the 6-8s GET latency on every save, the backend implements `getWarmedEventForm(eventId)`, maintaining an in-memory cache of parsed event sign-up forms with a 3-minute TTL (`EVENT_FORM_TTL_MS = 180000`).
  - Active warm-up requests are deduplicated in-flight (`activeWarmupPromises`) so concurrent triggers never double-scrape TroopWebHost.
* **TWH Change-Tracking Integrity**:
  - TroopWebHost forms use hidden change-tracking inputs (`OLDCB...`) and perform delta comparisons on the server, only updating rows whose values differ from their original state. Because unedited rows match their original state, saving from a pre-warmed form only commits the specific driver note edited by the coordinator, preventing accidental overwrite of untouched drivers or concurrent edits.
* **Proactive Client-Side Trigger Hooks & Warmup Cycling (`coordinator.html`)**:
  - The coordinator worksheet automatically triggers background warmup requests on page load, when opening any driver note modal, immediately post-save, and on window focus.
  - A client-side background timer cycles warmup requests every 2.5 minutes while active, ensuring that when the coordinator clicks "Save to Website", the form is already pre-loaded in memory.
  - Live benchmarks on Event 1985 show total save time dropped from ~10s down to **1.39s** (0ms GET + ~1000ms POST).
* **Automatic Fallback on Stale Session / Form Rejection**:
  - If a save submitted with a cached form fails or is rejected by TWH, the backend automatically invalidates the cached form and session, re-scrapes live from TroopWebHost, and retries the save transparently.

### 9.28 Reverse Proxy Routing Compatibility & Manager Sync Resilience
* **Reverse Proxy Mismatch Diagnosis**:
  - On local development environments behind Nginx reverse proxies (such as Unraid / Selkies on port 3000), routing regex rules may contain legacy hyphenated aliases (e.g. `api/roster-summary`) rather than standard slashed paths (`api/roster/summary`), resulting in unexpected 404s when requests fall through to other container services.
* **Multi-Layer Route Support & Fallback**:
  - Express routes both `/api/roster/summary` and `/api/roster-summary` natively.
  - The manager console frontend (`public/manager.html`) includes automatic 404 fallback to `/api/roster-summary`.
* **Automated Sync Resilience & Manual Refresh**:
  - `fetchRosterSummary()` includes automated exponential backoff retries (3s and 6s) during server cold-starts or wakeups.
  - Added tab focus & visibility revalidation so switching back to the manager tab automatically heals failed sync states.
### 9.29 Authoritative Family Relationships, Nickname Resolution & Safe Contact Deduplication
* **Elimination of Heuristic Linking in Favor of Official TWH Relational Reports**:
  - Previously, family linking attempted heuristic matches (shared address stems, phone area code guessing, surname matching), which was prone to omissions when data entry was incomplete or when maiden names were used (e.g. Eunice Lin & Calista Patel).
  - The architecture was overhauled to ingest official TroopWebHost relational tables:
    - `Menu_Item_ID=52053`: **Scout Parent Cross Reference With Contact Info** (authoritative scout-to-parent mapping, with phone and email).
    - `Menu_Item_ID=52055`: **Parent Scout Cross Reference** (authoritative parent-to-scout mapping).
    - `Menu_Item_ID=45897`: **Troop Roster Export** (authoritative member details and emergency contacts).
  - Fetched in parallel via `fetchRosterFromTroopWebHost()` and compiled into bidirectional Maps (`scoutToParents`, `adultToScouts`).
* **Quoted Nicknames & Dual-Name Ingestion**:
  - In TroopWebHost, cross-reference reports format names with quoted nicknames (e.g. `Rivera, Cynthia "Cindy"` or `Miller, Charles "Chuck "Sunny""`), while roster records and event driver signups use informal names (e.g. `Rivera, Cindy`).
  - `getNameVariations()` was enhanced to parse quoted nicknames into discrete tokens, generating variations for both the formal name (`Cynthia Rivera`), the nickname (`Cindy Rivera`), and the raw normalized string (`rivera cynthia cindy`).
  - `membersByName` indexes members across both their primary display name, formal first/last name, and known nickname mappings (`NICKNAMES`), enabling deterministic resolution for adults signed up under any name variant (e.g. Cindy Rivera resolving her daughter Rachel Ellis).
* **Discrete Object Structures**:
  - Scouts carry a structured `parents` array (`{ name, displayName, relationship, phone, email, isEmergencyContact }`).
  - Adults/drivers carry a structured `relatedScouts` array (`{ name, displayName, relationship, patrol, rank, age, grade, phone, email }`).
  - UI components format names using `displayName` (`First Last`) rather than raw comma-separated strings.
* **Safe Merging & Erroneous Duplication Elimination**:
  - **Exact Token Matching (`areExactSamePersonName`)**: When a scout's emergency contact name contains the exact same word tokens as an official parent (e.g. `Taylor, Melanie` $\leftrightarrow$ `Melanie Taylor`), the system merges them into a single parent entry rather than duplicating.
  - **Conservative Nickname Preservation**: When an emergency contact name differs from a parent name by nickname (e.g. `Kim Allen` vs `Allen, Kimberly`, or `Jackie Brooks` vs `Brooks, Jacqueline`), the system intentionally avoids combining them to preserve distinctions and prevent incorrect assumptions.
  - **Phone Deduplication (`cleanAndDedupePhones`)**: Strips redundant phone listings within an individual's records (e.g. identical numbers entered for Home and Cell), formats them uniformly as `(XXX) XXX-XXXX`, and preserves genuinely distinct numbers (`(925) 555-0150 / (925) 555-0151`).
### 9.30 Authoritative Relationship Prioritization in Driver Comment Disambiguation
* **Cross-Reference Over Shared Surnames**:
  - Previously, when multiple attendees shared a first name (e.g. "Calista"), the comment parser looked only at `c.last === driverLast` to auto-resolve a "family match". If a driver and scout had different surnames (blended families, different last names), the system failed to match the child and flagged an ambiguous collision.
  - The comment parser (`matchAttendeesInText` and `parseDriverComments`) now accepts and prioritizes official parent-scout links (`relatedScouts` from TWH reports 52053 & 52055) across all passes:
    - **Pass 3A (Primary First Name Collision)**: If multiple attending scouts share a first name, the parser matches the candidate officially connected to the driver via `isOfficialConnectedScout(c)` with status `'family_match'`, without triggering an ambiguity warning.
    - **Pass 3B (Nickname Collision)**: Same prioritization for nickname matches.
    - **Pass 6 (Non-Attending Roster Members)**: When evaluating driver claims of non-attending scouts on the troop roster, connected scouts in `relatedScouts` are recognized as family matches, resolving claims without requiring a shared surname.
  - **Shared Surname Fallback**: If no candidate has an authoritative cross-reference link to the driver, the system safely falls back to matching driver surname, preserving 100% backward compatibility.
* **Ambiguity Resolution Modal Enrichment (`coordinator.html`)**:
  - `buildAmbiguityCandidateList` now inspects the driver's `relatedScouts` in addition to surnames. Connected scouts with different surnames are tagged with `isFamily: true`, displayed with the `Family Match` badge, and sorted to the top (`priority: 1`).

### 9.31 Milestones 1 & 2: Persistent Storage, TWH Security Maps & Global Auth (PR #30 & PR #31)
* **Persistent Storage (`storage.js`, `docs/STORAGE_SETUP.md`)**:
  - Pluggable storage supporting `fs`, `github` (private `troop-api-data` repo via GitHub Contents API with 409 SHA conflict retry on audit appends), `hybrid` (local disk + explicit Pull/Push conflict detection), and stateless `memory` fallback.
  - Dual JSONL audit logging per event (`audit/audit-event-<id>.jsonl`): app mutations (`entryType: 'change'`) + deduplicated point-in-time TWH state snapshots (`entryType: 'state_snapshot'`).
* **Global Auth & 45973/46073 Live Security Maps**:
  - Ingests TWH `Menu_Item_ID=45973` (User Permissions) and `Menu_Item_ID=46073` (Task Roles) alongside `45897` (Roster) to derive `canView`, `canDrive` (`isAdult && Sign Myself Up For Events`), `canCoordinate` (`Maintain Events`), and `canAdmin` (`Site Administrator`).
  - Global `HttpOnly`, `SameSite=Lax` 90-day `twh_session` cookie with TWH credential login, Phone + family-disambiguation login, and opt-in `ENABLE_DEMO_LOGIN=true` switcher.
  - **Instant Stale-While-Revalidate Login (PR #31)**: Serves persisted `cache/roster-bundle.json` immediately on boot/login while refreshing stale roster data in the background, eliminating 15–20s blocking stalls during cold logins.
* **Shared Shell & Living Style Guide**:
  - Consolidated navigation, responsive hamburger menu, avatar popover, sync pill, and role preview into `public/shared/` (`auth.js`, `ui.css`, `person-utils.js`) and `public/style-guide`, enforced automatically by CI Style-Guide-First parity checks in `tests/smoke.test.js`.

### 9.32 Milestone 3: My Car Wizard, All Cars Drawer, Notifications, History & Site Admin Console (PR #32)
* **Mobile-First `🚘 My Car` Wizard (`/driver`)**:
  - Strictly self-scoped via `POST /api/events/:id/my-driver-update` (cannot modify another driver's record). Lets adult drivers set driving status/plan (`To and From`, `To Only`, `From Only`, `Not Driving`), departure/return deviation times & places, capacity, riders, and cargo/driver notes.
* **Shared `🚗🚗 All Cars` Drawer (`public/shared/all-cars-drawer.js`)**:
  - Bottom-sheet/side drawer launched from Home cards showing full roster carpools, open seats, and departure times without leaving `/`.
* **Pluggable Conflict Email Notifications (`notifications.js`, `docs/EMAIL_SETUP.md`)**:
  - Auto-selects **Resend HTTPS API** (`RESEND_API_KEY` — external third-party service with free 3,000/mo tier; Render itself has no native transactional email product) or **Gmail / SMTP** via `nodemailer` (`GMAIL_USER` + `GMAIL_APP_PASSWORD` or `SMTP_HOST`/`PORT`/`USER`/`PASS`), falling back to in-app audit logs when unset.
  - **Current Trigger Scope (Confirmed Status)**: Emails are currently sent **ONLY** to configured coordinators (`NOTIFY_COORDINATOR_EMAILS` + `appSettings.coordinatorNotifyEmails`) when a driver or coordinator reassignment creates a rider conflict (`notifyConflict`), plus Admin Console test emails (`POST /api/admin/notifications/test`). Automated driver-to-driver direct emails and reminder broadcasts are **not** yet implemented — `driver.html` shows an in-UI conflict banner instructing the driver to notify the other driver and parent directly.
* **Coordinator `🕒 History` Drawer & Site Admin Console (`/admin`)**:
  - Added slide-over audit history on `coordinator.html` and gated `/admin` (`/manager` redirects here) strictly to `canAdmin`.

### 9.33 Canonical My Car Parity, Touch UX Polish & `node --watch` Restart Guardrail (PR #33)
* **Canonical Serialization (`buildCanonicalMyCarSummary`) & Always-Split Legs**:
  - Ensures TWH-only drivers and TWH + default-sidecar drivers serialize into identical `myCar` payloads (e.g., fallback departure time/location `'Scout Cabin'`). Home My Car cards and the All Cars drawer consistently render both Outbound (TO) and Return (FROM) legs separately when driving both directions.
* **Mobile Touch Ergonomics**:
  - Eliminated sticky "half-selected" `:hover` borders/backgrounds on touch devices via `@media (hover: none), (pointer: coarse)` rules in `ui.css` so un-tapping option buttons leaves clean unselected styling.
  - Upgraded `driver.html` rider/seat selection to horizontal-scroll unstacked seat chips with edge fades and a 2px scroll progress bar, and ensured advancing to open seat slots scrolls smoothly without focusing the search input (preventing the mobile keyboard from popping up and hiding preselection pills).
* **Admin Push All Local & Dev Server Guardrail**:
  - Added `⬆️ Push All Local to GitHub` in `admin.html` and documented `PROJECT_CONTRACT.md` §12.6 requiring clean `npm run dev` restarts after git pull/merge because `node --watch server.js` tracks a single replaced file inode.

### 9.34 Progressive 6-Month Event Loading (`59976`), Empty-CSV Session Safety & iPhone Card Polish (PR #34)
* **Why Highlighted Cards Were Slow & Missing Far-Out Signups**:
  - Previously `index.html` waited for `/api/events` (default `90`-day horizon) before calling `/api/events/my-summary` on only the first `15` carpool candidates in a single blocking batch — hitting TWH for 39+ CSVs even for empty events, plus wasted GitHub 404 misses on missing sidecars, and missing trips signed up 4–6 months ahead (e.g., Summer Camp).
  - Worse, an old bug in `fetchEventCarpoolDetails` invalidated the shared TWH session whenever all three section CSVs (`drivers`, `adults`, `scouts`) came back empty (`""`) for an event that legitimately had 0 signups!
* **Implemented 3-Stage Architecture**:
  - **TWH `Menu_Item_ID=59976` (*Planned Participation In Future Events*)**: Probed live and verified as a single ~950ms UTF-8 CSV report covering 6+ months of Scout & Adult signups (`\uFEFF,Participant,Date,Event`, col 0 `Scout`/`Adult`). Integrated via `parsePlannedParticipationCsv` + `fetchPlannedFutureParticipation` and exposed via `GET /api/events/my-signups` (merged with `storage.listEventStateIds()` sidecars to catch `Driving Only` / `Attending=N` entries).
  - **Stage 1 Instant Sidecars**: `GET /api/events` (default horizon now **180 days**) returns `sidecarSummaries` immediately using a single `storage.listEventStateIds()` call.
  - **Stage 2a Preliminary Cards & Stage 2b Chunked Hydration**: `index.html` runs Stage 1 + Stage 2 inside ONE outer `trackSync('Events…', ...)` so the brief mobile top-bar sync pill stays accurate (`Events…` → `Rides…` → `Rides 1/2` → `✓ Up to date`/`✨ Updated` → `✓ Synced`) alongside `.t402-inline-sync`, and fetches `/api/events/my-summary` in chunks of 3 (`skipTraining: true`, cap 30).
  - **Empty-CSV Session Fix**: Added `fetchEventSectionCsvWithStatus` checking `ctype.includes('text/html')` and HTTP 302/401/403 instead of empty CSV text.
* **iPhone Card Polish**: Changed `🚫 No Carpool` corner dismiss button to `🗑️ No Carpool` and constrained `.card-actions` / `.t402-mine-actions` (`flex-wrap: nowrap; flex: 1 1 0; min-width: 0;`, compact `<=480px` styles) so all 3 buttons fit on a single row on narrow iPhones.

### 9.35 Persistent App Settings (`config/app-settings.json`), Live-Cache Policy & Shelved Follow-Up Plan
* **Persistent Admin Operational Settings (PR #34)**:
  - Introduced `config/app-settings.json` (`GET`/`POST /api/admin/settings`, audited to `audit/audit-event-settings.jsonl`, synced via `config` dir in `storage.js`, editable in Admin **⚙️ Settings** tab): `eventHorizonDays` (180), `pastEventGraceHours` (24), `defaultDepartureLocation` (`Scout Cabin`), `coordinatorNotifyEmails` (merged with env), `eventsCacheTtlMinutes` (120), `rosterCacheTtlHours` (12), `adultTrainingCacheTtlMinutes` (120), `eventFormWarmupTtlMinutes` (3), `twhSessionTtlMinutes` (20), and `futureParticipationMenuItemId` (59976).
* **Caching & Render Free-Tier Decision (Historical PR #34)**:
  - User explicitly reaffirmed keeping server-side carpool caching **OFF** (`carpoolTtlMs: 0`) so live user-entered edits remain immediately visible without stale delays. Also noted that background timer/worker loops keeping a Render free-tier web instance awake against idle spin-down policies are inappropriate/unnecessary now that `Menu_Item_ID=59976` delivers fast discovery on live data. *(Historical PR #34 note: primary live hosting later moved to Google Cloud Run, and a 60s carpool cache with writeback invalidation was added in `v0.3.1-alpha`.)*
* **📌 Shelved Follow-Up Plan — Remind User to Revisit Together Next Pass**:
  1. **Encrypted Secrets at Rest in Persistent Storage (User-Proposed Pattern)**:
     - Store a single master key in an env var (e.g., `APP_SECRETS_MASTER_KEY`) to perform **authenticated symmetric encryption (`AES-256-GCM` via Node `node:crypto`)** with per-save random 12-byte IV (`{ alg: 'aes-256-gcm', iv, tag, ciphertext }`) for secrets stored in `config/` (`SMTP_PASS`, `GMAIL_APP_PASSWORD`, `RESEND_API_KEY`).
     - Must enforce: **write-only Admin UI** (GET returns presence/last-4 hint flags only, never plaintext secrets), **strict audit-log redaction** (no plaintext/ciphertext diffs in JSONL), and dev/prod awareness since `troop-api-data` is shared across environments.
  2. **Admin Settings Tab Reorganization & Non-Secret Additions**:
     - Split flat **⚙️ Settings** list into clearer sections: **General & Outings**, **Email & SMTP** (adding non-secret `emailProvider` selector, `emailFrom`, `smtpHost`, `smtpPort`, `smtpSecure`, `smtpUser` with env fallback), and a collapsed **🔧 Advanced / Cache & TWH IDs** section (with plain-English labels/tooltips).
     - Make carpool auto-detection keywords (`CABIN`, `Information Only`, `Holiday`) configurable; wire `defaultDepartureLocation` into `public/driver` (currently hardcoded `'Scout Cabin'`); consider adding `SESSION_MAX_AGE_DAYS` and notification behavior toggles.
  3. **Future Email Notifications Expansion**:
     - Direct driver-to-driver conflict/change alerts and event-day reminder emails (beyond coordinator conflict alerts) when ready.

### 9.36 Threaded Email Notifications, OTP Detectability & Future Notification Center Vision
* **Threaded Email Headers (`notifications.js` → `buildThreadHeaders`)**:
  - `sendEmail()` supports optional `threadKey` and `threadTopic` parameters to emit standard RFC 5322 `In-Reply-To` and `References` anchor headers (`<thread-<slug>@<senderDomain>>`) plus Outlook `Thread-Topic` headers across both Resend HTTPS and Nodemailer SMTP transports.
  - Current topic threads are `login` (6-digit sign-in & setup verification codes), `event-<eventId>` (all reminders, alerts, and reassignment conflict notifications for a given event), and `general` (admin/system/future general alerts). Using deterministic per-topic anchor IDs avoids persisting per-user Message-ID trees while remaining shared-inbox friendly.
  - **Gmail Threading Caveat:** Apple Mail, Outlook, and Thunderbird group by `References`/`In-Reply-To`, whereas Gmail requires **matching subjects** in addition to `References` to merge emails into one thread. When unique values are placed in the subject for mobile glanceability (such as `Security Code: ######`), Gmail will split those messages across separate threads even with matching headers.
* **OTP Email Compatibility (`POST /api/auth/login/email/start`, `POST /api/setup/owner-email/start`)**:
  - Verification subjects use `Security Code: ######` (omitting site names so the code stays visible on mobile lock screens/notifications), and email bodies use `Troop 402 API` branding with `"security code"`, `OTP` in the footer, and one **contiguous** 6-digit block (`123456`, never space-split `123 456`) placed on its own line/block in both `text/plain` and `text/html` so Gmail/iOS/Android copy-code heuristics detect it reliably.
* **Future Vision — Centralized User Notification Center**:
  - Longer term, expand `notifications.js` + storage into a centralized multi-channel user notification system covering both **threaded outbound email** (`login`, `event-<id>`, `compliance`/`general`) and **displayable/dismissible in-app notifications** — for example: adult Youth Protection / CA AB 506 training renewal alerts, annual Scout/Adult registration & dues renewals, event departure reminders, and carpool reassignment notices.

### 9.37 Milestone 4 Vision — White-Label Naming (`Troop Data`), `.troop-*` CSS, Member Home Dashboard & Event Enrichment (`v0.4.0-alpha` Target)
* **Naming Conventions & White-Label Configurability:**
  - **Formal project / repository name:** `troop-api`
  - **Generic application name (defaults & docs):** `Troop Data` (decoupled from carpool-only framing so the platform can grow into broader troop operations)
  - **Deployed instance name (this troop):** `Troop 402 Data`
  - Add `organizationName` (e.g. `Troop 402`) and optional `appName` override in `config/app-settings.json` (editable in `/setup` Phase 2 and Admin Settings), resolving display titles/subjects/PWA manifests via `appName || (organizationName ? "${organizationName} Data" : "Troop Data")`. Decouple hardcoded `402` references across runtime code, email copy, UI, and docs.
  - **CSS Prefix Migration:** Rename `.t402-*` classes/tokens → `.troop-*` across `public/`, `tests/smoke.test.js`, and `PROJECT_CONTRACT.md` (~1,721 mechanical occurrences across 13 files, guarded by existing Style-Guide-First CI parity checks).
* **Mobile-First Member Home Dashboard (`/`) + Dedicated Events List:**
  - Shift `/` from an events-only list into a mobile-first (desktop-responsive) **Member Home** hub, with a prominent link/nav tab to the full Events list:
  - **User Notifications & Triage:** In-app notification inbox allowing users to view and dismiss/action alerts (unified longer-term with threaded email notifications).
  - **Primary Next Event Spotlight:** Highlights the member's immediate next priority event using the current Home ordering (next event where the user is driving first, else next signed-up event), plus direct link to all upcoming events.
  - **Family & Personal Compliance Hub:** Surfaces personal + linked-scout readiness using already-scraped TWH data (BSA registration end dates, Medical Forms Parts A/B/C, adult `SYT/YPT`, `AB-506`, and `Live Scan` training + expiry dates, swim test level/date, and contact-info completeness / potential self-service contact fixes).
  - **Driver Venmo Handle:** Optional member/driver Venmo handle collection so parents can easily reimburse drivers for gas.
  - **Parent & Scout FAQs + California AB 435 Guidance:** Built-in general troop FAQs plus clear guidance on California **AB 435** (effective **Jan 1, 2027** for ages **8–15**, requiring kids to pass the vehicle-specific **5-Step Seat Belt Fit Test** or use a booster seat). Because fit depends on each vehicle, prefer a practical **"needs booster / parent will supply booster"** flag + 5-Step guide rather than a blanket vehicle-independent compliance attestation.
* **Coordinator Event Enrichment & TWH Event Details:**
  - **Troop/Coordinator Sidecar Metadata (`events/event-<id>-state.json`):** Expected round-trip driver miles & projected gas costs/share, equipment/gear transport flags & requirements (tents, patrol boxes, backpacks, water-sport rentals, etc.), driver sign-up deadline, and minimum extra seat buffer requirements.
  - **TWH Event Fields Inspection (and Potential Write-Back):** Scrape and surface existing TWH event detail fields not yet pulled (TWH sign-up deadline, street address, directions, and event document attachments), flag missing/empty fields for coordinators, and evaluate controlled write-back into the corresponding TWH event fields later.

**Implemented in `v0.3.1-alpha` (Merged via PR #40, tagged `v0.3.1-alpha`):**
- Completed `.t402-*` -> `.troop-*` CSS/token migration and white-label branding (`getAppBranding()` defaulting to `Troop Data`, dynamic `organizationName`/`appName`/`publicBaseUrl` settings, dynamic `/manifest.webmanifest`, dynamic email headers/subjects).
- Split `/` (mobile-first Member Home Hub: `GET /api/home`, Tier 1 sticky compliance alerts, Tier 2 dismissable audited `venmo:*` prompts, Primary Event spotlight, Family Compliance Hub, adult self-edit TWH write-back via Forms `127`/`110` with email changes routed to coordinator request emails, Venmo consent checkbox gate, scout CA AB 435 booster toggle) from `/events` (full Events list) and `/faq` (permalink FAQ catalog w/ CA AB 435 5-Step Seat Belt Fit Test).
- Expanded `/admin` into role-scoped `⚙️ Tools & Settings`: Coordinators manage Events (`📌 Pin`, `📦 Logistics`), Roster, human-readable Audit Logs, FAQs (`GET/POST /api/faqs`), and Compliance/Deadline Reminders (`GET /api/reminders/preview`, `POST /api/reminders/send` + optional piggyback sweep defaulting OFF); Site Admins retain exclusive access to Settings and `/api/storage/*`.
- Upgraded `public/carpool` (dual-mode `📱 Event View` ↔ `🖥️ Full Report View`, compact `📊 More ▾` dropdown, inline All Cars cards, My Ride Spotlight, `twhDetails` + logistics display) and `public/coordinator` (Logistics editor modal + TWH missing-field chips + event-end-date compliance warnings).

### 9.38 Dedicated `cache/roster/` Mock-CDN Directory & Anti-Regression Photo Architecture
- Consolidated the three independent TWH roster scrapes into `cache/roster/` (via `storage.getRosterCache` / `storage.setRosterCache`, synced in Dev↔Live Pull):
  - `cache/roster/roster-bundle.json` (5 CSV reports, `24h` default soft SWR TTL)
  - `cache/roster/member-directory.json` (single-pass `45883`/`45882` HTML scrape combining canonical `twhMemberId`s + permanent Azure Blob photo URLs, `24h` soft SWR TTL, monotonic partial-scrape protection on 0-result or `>50%` drop scrapes)
  - `cache/roster/adult-training.json` (Report `46029`/`1243` CSV for AB-506/Live Scan, `12h` / `720m` default soft SWR TTL)
- All three files are content-hash gated and enforce a **14-day hard expiry ceiling** (`ROSTER_CACHE_HARD_MAX_AGE_MS`): normal loads within 14 days serve immediately from GitHub/RAM with zero TWH calls (refreshing stale data in the background), while files `>= 14` days old are rejected so the server rebuilds live from TWH.
- `maybeRefreshStaleRosterCaches()` runs inside `maybeRunOpportunisticJobs()` in parallel with notification sweeps, so external uptime checks (`/api/health`, awaited up to 20s; Cloud Run reserves `/healthz` for internal probes) and normal user `GET` requests (non-blocking) proactively keep `cache/roster/*` fresh in the background.

### 9.39 Phase 1 Read-Only Offline "Campout Mode" & Phase 2 Coordinator Mobile Scratchpad
- `public/sw.js` (`troop-shell-v12` / `troop-photos-v1`) caches read-only navigation shells (`/`, `/events`, `/carpool`, `/roster`, `/faq`, `/seatbelt-law`, `/coordinator-mobile`), static assets (`/shared/*` served with `Cache-Control: no-cache`, `/icons/*`, manifest), and allowlisted Azure Blob photo thumbnails using network-first for shells/assets and cache-first for photos, while **never** caching `/api/*` in Service Worker Cache Storage.
- `public/shared/auth.js` persists a non-secret offline boot snapshot (`troop_offline_user_v1`) used exclusively on network failure (never on HTTP `401`), displays the clickable `📡 Offline - Recheck 🔄` pill (probing `/api/health?_probe=`), emits `troop:connectivity` events, pre-caches shells once per session, and purges both `localStorage` and SW caches on logout/`401`.
- `public/shared/event-cache.js` adds per-event `📥 Save Offline` / `📥 Saving Offline` preference (`troop_offline_saved_events_v1`), eviction protection, offline non-expiry, photo pre-caching, `refreshSavedOfflineEvents(...)`, and `saveEventForOffline(...)` (also auto-triggered once per session on Home for the closest upcoming spotlight outing + Roster). Phase 2 (`public/shared/coord-offline-queue.js` + `public/coordinator-mobile.html`) adds offline Coordinator Mobile editing (including adult `vehicle` & `seatBelts` defaults from `cache/roster/roster-bundle.json`), optimistic overlay with adult passenger partitioning, `baseSnapshot` conflict review on reconnect, and a desktop pending-queue banner on `/coordinator`.
- Legacy root cache files (`cache/roster-bundle.json`, `cache/twh-member-ids.json`, `cache/twh-member-photos.json`) remain zero-downtime read fallbacks until replaced under `cache/roster/`.
- `ensureRosterSnapshotHydrated()` hydrates all missing snapshot files in parallel and `attachMemberDirectoryToRosterSummary()` attaches `twhMemberId`, `photoThumbUrl`, and `photoUrl` directly onto every `cache.rosterSummary.members` object and cross-ref parent/scout entry.

### 9.40 Diagnostics & Error Logging, Git History Squash Tools & Opt-In GA4
- **Severity-Prioritized Diagnostics (`src/diagnostics/logger.js`):** Daily segmented `logs/diagnostics-YYYY-MM-DD.jsonl` files (`250 KB` rotation, configurable `diagRetentionDays` auto-pruning), in-memory fingerprint deduplication, strict secret/OTP/cookie/header redaction, 8-step client pathway breadcrumbs (`POST /api/telemetry/client-errors` with active-CPU priority flush for Cloud Run), structured JSON `stderr` for GCP Error Reporting, customizable `diagLogLevel` (default `'info'` logging logins + system milestones), timed 15–30m `diagVerboseUntil` HTTP/header capture (`POST /api/admin/diagnostics/verbose`), `10m` default batch flush (`< 15m` Cloud Run idle spin-down), `SIGTERM` backup flush, immediate `critical` flush + cooldown-gated admin email alerts, `POST /api/admin/diagnostics/test`, and Site-Admin-only `/admin?tab=diagnostics`.
- **Git Data-Repo Squash Maintenance:** Supports guarded in-app squashing (`POST /api/storage/squash` with `confirm: "SQUASH"` via GitHub Git Database API), pre-filled copyable CLI commands in `/admin?tab=storage`, and `docs/data-repo-template/.github/workflows/squash-history.yml`.
- **Opt-In Google Analytics 4 (`analyticsEnabled: false` default):** Disabled and completely omitted from HTML until configured in `/setup` Phase 2 or `/admin` Settings (`G-XXXXXXXXXX`). Uses `allow_google_signals: false` and `allow_ad_personalization_signals: false`, tracks custom PWA/error events (`login_success`, `my_car_saved`, `coordinator_driver_saved`, `all_cars_opened`, `offline_event_saved`, `carpool_export`, `pwa_install_accepted`, `app_error`), excludes Scouts from `user_id` (`null`), and sends numeric TWH Member IDs (`twh_<digits>`) for adults directly (permanent across master-key rotation and compliant with GA4's non-PII opaque database ID rule), paired with a browser-local bulk GA4 report/CSV decoder in `/admin?tab=diagnostics`.

