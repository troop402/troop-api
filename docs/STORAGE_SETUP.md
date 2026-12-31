# Persistent Data Storage Setup (`troop-api-data`)

> 📚 **Public Docs:** Also published at [Troop App Docs — Storage Setup](https://troop402.github.io/troop-api/setup/storage/).

`troop-api` uses a pluggable, zero-dependency persistence layer (`storage.js`) that stores plain-text JSON and JSON Lines files. Configure **either or both** persistent storage options below:

| Storage Option | Environment Variables | Summary |
| :--- | :--- | :--- |
| **Private GitHub Repository *(Recommended)*** | `GITHUB_DATA_REPO`, `GITHUB_DATA_BRANCH`, encrypted `GITHUB_DATA_TOKEN` | Stores off-site versioned backups in GitHub — reduces risk of data loss from container restarts or disk failure |
| **Local Disk Directory** | `DATA_DIR` | Reads and writes plain-text files directly to a host filesystem directory or attached persistent volume |
| **Using Both Together** | `DATA_DIR` + `GITHUB_DATA_REPO` + encrypted `GITHUB_DATA_TOKEN` | Fast local disk reads/writes, automatic GitHub bootstrap, and in-app Pull/Push backup sync with SHA conflict detection |

If neither option is set, the app falls back to in-memory storage, which is not permitted past initial setup Phase 1.

---

## Strict `enc:v1:...` Requirement on `GITHUB_DATA_TOKEN`

Like email credentials, `GITHUB_DATA_TOKEN` in your host environment **must be encrypted** using your `APP_SECRETS_MASTER_KEY` (`enc:v1:<base64(iv|ciphertext|tag)>`). Plaintext `github_pat_...` values are rejected at runtime and flagged during `/setup` Phase 1 so `/setup` can encrypt them for you cleanly.

---

## Option A: Private GitHub Data Repository (Recommended)

> [!CAUTION]
> The data repository stores troop member names, phone numbers, emails, encrypted app vault secrets (`config/secrets.enc.json`), and carpool audit logs. **It MUST be a Private repository.** Never point `GITHUB_DATA_REPO` at a public repository.

Using a private GitHub repository is recommended even if you also mount local disk storage, because every config update and audit log has off-site commit history backups.

### Step 1: Create the Private Repository
1. In your GitHub Organization or account (e.g., `<your-org>`), click **New repository**.
2. Name it **`troop-api-data`**.
3. Set visibility to **Private**.
4. Initialize with a `README` (so the `main` branch exists), or push the starter skeleton from `docs/data-repo-template/` in this repository:
   ```bash
   # Optional: seed the new private repo from docs/data-repo-template/
   git clone https://github.com/<your-org>/troop-api-data.git
   cp -r docs/data-repo-template/* troop-api-data/
   cd troop-api-data && git add . && git commit -m "chore: initialize troop-api-data skeleton" && git push
   ```

### Step 2: Create a Least-Privilege Fine-Grained Personal Access Token
1. In GitHub, go to **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. **Token name:** `troop-api-data-storage`
3. **Resource owner:** Your GitHub Organization (`<your-org>`)
4. **Repository access:** Select **Only select repositories** → choose **`<your-org>/troop-api-data`** (do **not** grant access to `troop-api` code!).
5. **Permissions → Repository permissions:**
   - **Contents:** `Read and write`
   - Leave all other permissions as `No access`.
6. Click **Generate token**, copy `github_pat_...`, and paste it into `/setup` Section 4 (Option A) to encrypt it into `enc:v1:...`:

```env
GITHUB_DATA_REPO=<your-org>/troop-api-data
GITHUB_DATA_BRANCH=main
GITHUB_DATA_TOKEN=enc:v1:...your-encrypted-github-pat...
```

### Optional: Squashing Git History (Maintenance)
Every write to a GitHub data repository creates a Git commit. The app automatically content-hash gates `cache/roster/` files, stores only explicit `Y`/`N` entries in `cache/event-participation-<id>.json`, and buffers diagnostic logs (`logs/diagnostics-YYYY-MM-DD.jsonl`) in memory using severity-prioritized batch flushing (with automatic retention pruning). To trim old commit history without losing any current data, choose any of three methods:

1. **In-App Guarded Button (Recommended):** Open **Tools & Settings → Storage & Sync → Squash Commit History…** and type `SQUASH` to collapse prior commits into 1 clean root commit via GitHub's Git Database API (using your existing PAT permissions).
2. **Manual GitHub Action (`workflow_dispatch`):** Copy `docs/data-repo-template/.github/workflows/squash-history.yml` into your private data repo to get a one-click **Run workflow** button in GitHub Actions (with an optional commented seasonal cron schedule).
3. **CLI Orphan Branch Commands:**

```bash
git clone https://github.com/<your-org>/troop-api-data.git
cd troop-api-data
git checkout --orphan clean-main
git add -A && git commit -m "chore: squash data repository history"
git branch -D main && git branch -m main
git push --force origin main
```

> [!NOTE]
> The app only reads the latest commit (`HEAD`), so squashing Git history has no impact on normal app behavior. Your operational change audit trail lives inside `audit/audit-event-*.jsonl`, and diagnostic error logs live in daily segmented files under `logs/diagnostics-YYYY-MM-DD.jsonl` (auto-pruned per `diagRetentionDays`).

---

## Option B: Local Disk Directory (`DATA_DIR`)

Set `DATA_DIR` to store JSON and JSONL files on a local directory or persistent volume:

```env
DATA_DIR=./data
```

- **Used alone:** Ideal for self-hosted or offline environments with local filesystem backups.
- **Used together with Option A (GitHub):** Combines fast local disk access with GitHub bootstrapping and manual Pull/Push backup sync inside **⚙️ Tools & Settings → Storage & Sync** (Site Admin only).
- **Dev Config Isolation (`NODE_ENV !== 'production'`):** Non-production instances using `DATA_DIR` + GitHub keep `config/*` (`app-settings.json` and `secrets.enc.json`) strictly local and exclude it from GitHub Pull/Push sync so dev settings and dev encryption keys cannot overwrite production.

---

## File Layout Inside `troop-api-data`

```text
troop-api-data/
├── config/
│   ├── app-settings.json           # Admin Console operational settings
│   ├── secrets.enc.json            # AES-256-GCM encrypted TWH, email & VAPID private key vault
│   ├── vapid-keys.json             # Public VAPID key only (private key stored encrypted in vault)
│   └── faqs.json                   # Custom troop FAQ entries
├── cache/
│   ├── roster/
│   │   ├── roster-bundle.json      # Content-hash gated Roster (45897), Cross-Ref (52053/52055), Security (45973/46073)
│   │   ├── member-directory.json   # Member IDs & Azure Blob photo URLs (4-layer scrape guard)
│   │   └── adult-training.json     # SYT / AB-506 / Live Scan training compliance cache
│   ├── event-details.json          # Content-hash gated SWR cache of TWH event details, deadlines, locations & docs (15m SWR / 14d cap)
│   └── event-participation-<id>.json # Slim Y/N-only participation cache keyed by twhMemberId
├── users/
│   ├── member-profiles.json        # Member preferences, Venmo consent, booster status
│   └── push-subscriptions.json     # PWA Web Push device subscriptions
├── notifications/
│   ├── dispatch-ledger.json        # Cooldown & digest tracking ledger
│   └── digest-queue.json           # Pending queued digest items
├── events/
│   └── event-<id>-state.json       # Per-event rich sidecar metadata (TO/FROM times, locations, gear space, notes)
├── audit/
│   └── audit-event-<id>.jsonl      # Append-only timestamped change log & TWH state snapshots
└── logs/
    └── diagnostics-YYYY-MM-DD.jsonl # Daily segmented diagnostic & error logs (auto-pruned)
```
