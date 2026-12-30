---
title: Persistent Data Storage
description: Set up a private GitHub repository (recommended for backups), a local disk directory, or both together.
---

Troop Data (`troop-api`) persists operational config (`config/app-settings.json`), AES-256-GCM vault secrets (`config/secrets.enc.json`, including `twhPassword`, email keys, and `vapidPrivateKey`), member profiles & Venmo/booster preferences (`users/member-profiles.json`), custom FAQs (`config/faqs.json`), notification ledger & digest queue (`notifications/`), content-hash gated roster cache, slim event participation cache, event carpool & logistics metadata, and audit logs (`storage.js`).

You can configure **either or both** persistent storage options below:

| Storage Option | Environment Variables | Summary |
| :--- | :--- | :--- |
| **Private GitHub Repository *(Recommended)*** | `GITHUB_DATA_REPO`, `GITHUB_DATA_BRANCH`, encrypted `GITHUB_DATA_TOKEN` | Stores off-site versioned backups in GitHub — protects against data loss from container restarts or local disk failure |
| **Local Disk Directory** | `DATA_DIR` | Reads and writes plain-text files directly to a host filesystem path or attached persistent volume |
| **Using Both Together** | `DATA_DIR` + `GITHUB_DATA_REPO` + encrypted `GITHUB_DATA_TOKEN` | Uses local disk for fast reads/writes, bootstraps missing files from GitHub automatically, and enables Pull/Push backup sync with SHA conflict detection in Admin Console |

If neither option is configured, the server runs ephemerally in memory — Phase 1 setup requires at least one persistent storage option before continuing.

---

## Strict `enc:v1:...` Requirement for `GITHUB_DATA_TOKEN`

`GITHUB_DATA_TOKEN` **must be encrypted** as `enc:v1:<base64(iv|ciphertext|tag)>` using `APP_SECRETS_MASTER_KEY`. Any plaintext `github_pat_...` token in your host environment or `.env` is explicitly rejected at runtime and flagged in `/setup` Phase 1 so you can encrypt it cleanly.

---

## Option A: Private GitHub Data Repository (Recommended)

:::caution
The data repository stores troop member contact details, encrypted app vault secrets, and audit logs. **It MUST be a Private repository.** Never point `GITHUB_DATA_REPO` at a public repository.
:::

GitHub storage is recommended even if you also use a local disk directory, because every config change, carpool snapshot, and audit entry is backed up off-site with commit history.

### 1. Create the Private Repository
1. In your GitHub Organization or personal account (e.g., `<your-org>`), click **New repository**.
2. Name it `troop-api-data` and choose **Private**.
3. Initialize with a `README` so the `main` branch exists.

### 2. Generate a Least-Privilege Fine-Grained PAT
1. Open **GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. Name it `troop-api-data-storage` and select Resource Owner (`<your-org>`).
3. Under **Repository access**, select **Only select repositories** → **`<your-org>/troop-api-data`** (never grant access to application source repositories).
4. Under **Repository permissions**, set **Contents** to **Read and write** and leave all others **No access**.
5. Generate the token and paste it into `/setup` Section 4 (Option A) to copy the encrypted variables:

```dotenv
GITHUB_DATA_REPO=<your-org>/troop-api-data
GITHUB_DATA_BRANCH=main
GITHUB_DATA_TOKEN=enc:v1:...
```

### Optional: Squashing Git History (Maintenance)
Every write to a GitHub data repository creates a Git commit. The app automatically content-hash gates `cache/roster/` files, stores only explicit `Y`/`N` entries in `cache/event-participation-<id>.json`, and buffers diagnostic logs (`logs/diagnostics-YYYY-MM-DD.jsonl`) in memory using severity-prioritized batch flushing (with automatic retention pruning). To trim old commit history without losing any current files, use any of three options:

1. **In-App Guarded Button (Site Admin):** Open **Tools & Settings → Storage & Sync → Squash Commit History…** and type `SQUASH` to collapse prior commits into 1 clean root commit via GitHub's Git Database API.
2. **Manual GitHub Action (`workflow_dispatch`):** Copy `docs/data-repo-template/.github/workflows/squash-history.yml` into your private data repo (includes an optional commented seasonal schedule).
3. **CLI Orphan Branch Commands:**

```bash
git clone https://github.com/<your-org>/troop-api-data.git
cd troop-api-data
git checkout --orphan clean-main
git add -A && git commit -m "chore: squash data repository history"
git branch -D main && git branch -m main
git push --force origin main
```

:::note
The app only reads the latest commit (`HEAD`), so squashing Git history does not affect app behavior. Your operational change audit trail lives inside `audit/audit-event-*.jsonl`, and diagnostic error logs live in `logs/diagnostics-YYYY-MM-DD.jsonl`.
:::

---

## Option B: Local Disk Directory (`DATA_DIR`)

Set `DATA_DIR` to store JSON and JSONL files directly on a persistent host directory or mounted volume:

```dotenv
DATA_DIR=./data
```

- **Used alone:** Ideal for self-hosted or offline instances with reliable filesystem snapshots, though without off-site GitHub backups.
- **Used together with Option A (GitHub):** Fast local disk reads/writes paired with automatic GitHub bootstrapping and manual Pull/Push backup sync inside **⚙️ Tools & Settings → Storage & Sync** (Site Admin only).
- **Dev Config Isolation (`NODE_ENV !== 'production'`):** When running in local development alongside GitHub storage, `config/` (`app-settings.json` and `secrets.enc.json`) stays strictly local to `DATA_DIR` and is excluded from GitHub Pull/Push sync and automatic bootstrap so development settings or keys never overwrite production.
