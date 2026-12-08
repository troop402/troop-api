# Troop Data (`troop-api`)

TroopWebHost integration, mobile-first Member Home & compliance hub, event carpool coordination workspace, driver self-service portal, permalink FAQs, and role-scoped Tools & Settings console.

> White-label ready: configure `organizationName` / `appName` (e.g., `Troop 123 Data`) in **⚙️ Tools & Settings → Settings → Branding & Compliance** without code edits.

---

## Quick Start (Local Development)

```bash
npm install
npm run dev      # Starts on http://0.0.0.0:3080 with auto-reload
npm test         # Runs syntax check + full automated smoke & style-guide guardrail suite
```

---

## Deployment & Setup Guides

- **[Persistent Storage Setup (`docs/STORAGE_SETUP.md`)](docs/STORAGE_SETUP.md)** — Configure local filesystem (`fs`), Render private GitHub repo (`github`), or local dev sync (`hybrid`) modes for caches, event sidecar state, and JSONL audit logs.
- **[Email Notifications Setup (`docs/EMAIL_SETUP.md`)](docs/EMAIL_SETUP.md)** — Configure **Resend** (free-tier HTTPS API) or **Gmail / SMTP** (App Password) for carpool reassignment conflict alerts, with automatic in-app fallback when unset.
- **[Master Plan & Architecture (`docs/MASTER_PLAN.md`)](docs/MASTER_PLAN.md)** — Roadmap and design decisions across Milestones 1–3.
- **[Project Contract & UI Guardrails (`PROJECT_CONTRACT.md`)](PROJECT_CONTRACT.md)** — Core invariants, security rules, and Living Style Guide (`/style-guide.html`) conventions.
- **[Project Context & Historical Memory (`PROJECT_CONTEXT.md`)](PROJECT_CONTEXT.md)** — Architectural history, live configuration policies, and shelved roadmap items.

---

## Operational Configuration vs. Secrets

- **Operational Settings (`config/app-settings.json`)**: Site Admins can tune white-label branding (`organizationName`, `appName`, `publicBaseUrl`), annual Med Form collection deadline (`annualMedFormDeadline`), gas reimbursement rate (`defaultGasCostPerMile`), opportunistic reminder sweeps (`enableAutoReminderEmails`), event horizon (`180` days), past-event grace period (`3` days), default departure location (`Scout Cabin`), coordinator notification emails, cache TTLs, and TWH `Menu_Item_ID=59976` directly from **⚙️ Tools & Settings → Settings** (`/admin.html`) without restarting the server. Coordinators access **Events**, **Roster**, **Audit Logs**, **FAQs**, and **Reminders** on the same role-scoped console.
- **Core Environment Variables**: Secrets and environment-specific deployment settings live in `.env` / Render environment variables:

| Variable | Required | Purpose |
| :--- | :---: | :--- |
| `TWH_TROOP_URL` | Yes | TroopWebHost site URL (e.g., `https://www.troopwebhost.org/Troop123City/`) |
| `TWH_USERNAME` | Yes | Service account username for TWH sync & writeback |
| `TWH_PASSWORD` | Yes | Service account password |
| `SESSION_SECRET` | Recommended | Dedicated HMAC secret for 90-day `twh_session` cookies |
| `DATA_DIR` / `GITHUB_DATA_REPO` / `GITHUB_DATA_TOKEN` | Optional | Persistent storage backend — see [`docs/STORAGE_SETUP.md`](docs/STORAGE_SETUP.md) |
| `RESEND_API_KEY` or `GMAIL_USER` + `GMAIL_APP_PASSWORD` | Optional | Conflict alert emails — see [`docs/EMAIL_SETUP.md`](docs/EMAIL_SETUP.md) |
| `NOTIFY_COORDINATOR_EMAILS` | Optional | Comma-separated coordinator recipient emails (merged with Admin Settings) |
| `ENABLE_DEMO_LOGIN` | Optional (`true` in dev) | Enables quick demo-role switching on `/login` |