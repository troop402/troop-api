# Troop Data (`troop-api`)

TroopWebHost integration, mobile-first Member Home & family compliance hub, dual-mode Event Carpool & Coordinator workspace (Desktop Office-ribbon + Mobile Coordinator companion), My Car driver wizard, Troop Roster with TWH photos & Group SMS builder, PWA Web Push & quantified notifications engine, Offline Campout Mode with 1-tap conflict-safe coordinator sync, severity-batched GitHub diagnostic logs, opt-in Google Analytics 4, permalink FAQs, and role-scoped Tools & Settings console.

> White-label ready: configure `organizationName` / `appName` (e.g., `Troop 123 Data`) and `publicBaseUrl` in **⚙️ Tools & Settings → Settings** without code edits. All browser pages use clean extensionless routes (e.g., `/events`, `/roster`, `/admin`).

---

## Quick Start (Local Development)

```bash
npm install
npm run dev                   # Starts on http://0.0.0.0:3080 with auto-reload
npm test                      # Syntax check + 166 offline tests & static/style-guide guardrails
npm run api:validate          # Redocly OpenAPI 3.0 spec lint
cd docs-site && npm run build # Build the Astro Starlight documentation site
```

---

## Deployment & Setup Guides

Full hosted documentation is also published at **[troop402.github.io/troop-api](https://troop402.github.io/troop-api/)**.

- **[Hosting & Email Options (`docs/HOSTING_AND_EMAIL_OPTIONS.md`)](docs/HOSTING_AND_EMAIL_OPTIONS.md)** — Google Cloud Run Always Free deployment, outbound email support, and host-agnostic `/api/health` scheduling for morning digests & cache sweeps.
- **[Persistent Storage Setup (`docs/STORAGE_SETUP.md`)](docs/STORAGE_SETUP.md)** — Configure local disk (`DATA_DIR`), a private GitHub repo, or both together with Pull/Push sync plus Git history squash maintenance.
- **[Email Notifications Setup (`docs/EMAIL_SETUP.md`)](docs/EMAIL_SETUP.md)** — Configure **Resend** (free-tier HTTPS API) or **Gmail / SMTP** (App Password) for 6-digit email sign-in, unified morning digests, and conflict alerts.
- **[Env Vars vs. App Settings (`docs/ENV_AND_SETTINGS.md`)](docs/ENV_AND_SETTINGS.md)** — Read-only host bootstrap environment variables vs. live `/admin` operational settings & encrypted vault (`config/secrets.enc.json`).
- **[TWH Comment Retirement Plan (`docs/TWH_COMMENT_RETIREMENT_PLAN.md`)](docs/TWH_COMMENT_RETIREMENT_PLAN.md)** — Roadmap for moving from TWH comment-string parsing to canonical app-owned driver state.
- **[Agents Contract & UI Guardrails (`AGENTS.md`)](AGENTS.md)** — Self-contained behavioral promises, security/regression guardrails, and Living Style Guide (`/style-guide`) parity checks (enforced `<= 24 KB`).
- **[Agents Context & Project Memory (`AGENTS_CONTEXT.md`)](AGENTS_CONTEXT.md)** — Shared project history, TroopWebHost integration invariants, release history, and roadmap.

---

## Configuration Split: In-App Settings vs. Bootstrap Env Vars

Troop Data uses a two-layer configuration model (see [`docs/ENV_AND_SETTINGS.md`](docs/ENV_AND_SETTINGS.md)):

- **In-App Settings & Encrypted Vault (`/setup` 2-Phase Wizard & `/admin`)** — Stored in `config/app-settings.json` and AES-256-GCM encrypted `config/secrets.enc.json`, editable live with zero restart:
  - TroopWebHost URL, service account username, and encrypted password (configured in `/setup` Phase 2 or `/admin`, never required as plaintext host env vars outside tests)
  - Email provider overrides (`emailProvider`, `emailFrom`, SMTP settings, encrypted `resendApiKey` / `smtpPass`)
  - White-label branding (`organizationName`, `appName`, `publicBaseUrl`), production subdomain redirects, compliance deadlines, and gas reimbursement rate
  - Outings & carpool rules (`eventHorizonDays`, `pastEventGraceDays`, `defaultDepartureLocation`, exclusion filters, `coordinatorNotifyEmails` / `Reply-To`)
  - Per-channel notifications engine (`inApp`, `push`, `email`, disabled `sms`), digest schedule, quiet hours, rollout scope, and dev-only tester guardrails
  - Cache TTLs, severity-batched diagnostic logging & retention (`diagLogLevel`, `diagRetentionDays`, `diagFlushIntervalMinutes`), and opt-in Google Analytics 4 (`analyticsEnabled: false` by default)
  - **Role scoping on `/admin`:** Coordinators access **Events**, **Roster Health**, **Audit Logs**, **FAQs**, **Cache Policy**, and **Roles & Access**; Site Admins additionally manage **Settings**, **Notifications**, **Storage & Sync**, and **Diagnostics**.

- **Host Bootstrap Environment Variables** — Read-only deployment secrets set on the host (or local `.env`):

| Variable | Required | Purpose |
| :--- | :---: | :--- |
| `APP_SECRETS_MASTER_KEY` | Yes (prod) | 64-char hex key encrypting `config/secrets.enc.json` and `enc:v1:...` env vars |
| `OWNER_EMAIL` | Yes (prod) | Bootstrap & recovery Site Admin identity (6-digit email sign-in; use a role alias) |
| `GITHUB_DATA_REPO` / `GITHUB_DATA_TOKEN` / `DATA_DIR` | Optional | Persistent storage backend (`GITHUB_DATA_TOKEN` encrypted as `enc:v1:...` in prod) — see [`docs/STORAGE_SETUP.md`](docs/STORAGE_SETUP.md) |
| `RESEND_API_KEY` or `GMAIL_USER` + `GMAIL_APP_PASSWORD` / `SMTP_*` | Optional | Bootstrap outbound email fallback for 6-digit OTP sign-in & alerts (`enc:v1:...` in prod) — see [`docs/EMAIL_SETUP.md`](docs/EMAIL_SETUP.md) |
| `NOTIFY_COORDINATOR_EMAILS` | Optional | Comma-separated coordinator recipient emails (merged with Admin Settings) |
| `ENABLE_DEMO_LOGIN` | Optional (`true` in dev) | Enables quick demo-role switching on `/login` |
