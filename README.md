# Troop 402 Carpool (`troop-api`)

TroopWebHost integration, carpool coordination workspace, mobile-first driver self-service portal, and Site Admin console for Troop 402.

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

---

## Core Environment Variables

| Variable | Required | Purpose |
| :--- | :---: | :--- |
| `TROOPWEBHOST_BASE_URL` | Yes | TroopWebHost site URL (e.g., `https://www.troopwebhost.org/Troop402...`) |
| `TROOPWEBHOST_USERNAME` | Yes | Service account username for TWH sync & writeback |
| `TROOPWEBHOST_PASSWORD` | Yes | Service account password |
| `COORDINATOR_PASSWORD` | Yes | Fallback coordinator password & token signing secret |
| `AUTH_TOKEN_SECRET` | Recommended | Dedicated HMAC secret for 90-day session cookies |
| `DATA_DIR` / `GITHUB_DATA_REPO` / `GITHUB_DATA_TOKEN` | Optional | Persistent storage backend — see [`docs/STORAGE_SETUP.md`](docs/STORAGE_SETUP.md) |
| `RESEND_API_KEY` or `GMAIL_USER` + `GMAIL_APP_PASSWORD` | Optional | Conflict alert emails — see [`docs/EMAIL_SETUP.md`](docs/EMAIL_SETUP.md) |
| `NOTIFY_COORDINATOR_EMAILS` | Optional | Comma-separated coordinator recipient emails |