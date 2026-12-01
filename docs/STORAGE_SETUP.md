# Persistent Data Storage Setup (`troop-api-data`)

`troop-api` uses a pluggable, zero-dependency persistence layer (`storage.js`) that stores plain-text JSON and JSON Lines files. It supports four automatic modes based on environment variables:

| Mode | Required Env Vars | Intended Environment |
| :--- | :--- | :--- |
| **`github`** | `GITHUB_DATA_REPO`, `GITHUB_DATA_TOKEN` | **Render Free Tier (Production Mainline)** — zero extra vendors, survives Render restarts |
| **`fs`** | `DATA_DIR` | **Local Dev (Unraid)** or **Paid Render Persistent Disk** (`/var/data`) |
| **`hybrid`** | `DATA_DIR` + `GITHUB_DATA_REPO` + `GITHUB_DATA_TOKEN` | **Local Dev with Live Sync** — fast local disk + automatic GitHub bootstrap + in-app Pull/Push with SHA conflict protection |
| **`memory`** | *(none)* | **Stateless Fallback** — runs cleanly in memory if storage is not configured |

---

## Setting Up the Private GitHub Data Repository (Mainline Free Tier)

> [!CAUTION]
> The data repository stores troop member names, phone numbers, emails, and carpool audit logs. **It MUST be a Private repository.** Never point `GITHUB_DATA_REPO` at a public repository.

### Step 1: Create the Private Repository
1. In your GitHub Organization (e.g., `troop402`), click **New repository**.
2. Name it **`troop-api-data`**.
3. Set visibility to **Private**.
4. Initialize with a `README` (so the `main` branch exists), or push the starter skeleton from `docs/data-repo-template/` in this repository:
   ```bash
   # Optional: seed the new private repo from docs/data-repo-template/
   git clone https://github.com/troop402/troop-api-data.git
   cp -r docs/data-repo-template/* troop-api-data/
   cd troop-api-data && git add . && git commit -m "chore: initialize troop-api-data skeleton" && git push
   ```

### Step 2: Create a Least-Privilege Fine-Grained Personal Access Token
1. In GitHub, go to **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. **Token name:** `troop-api-data-storage`
3. **Resource owner:** Your GitHub Organization (`troop402`)
4. **Expiration:** Up to 1 year (set a calendar reminder to rotate annually).
5. **Repository access:** Select **Only select repositories** → choose **`troop402/troop-api-data`** (do **not** grant access to `troop-api` code!).
6. **Permissions → Repository permissions:**
   - **Contents:** `Read and write`
   - Leave all other permissions as `No access`.
7. Click **Generate token** and copy the token (`github_pat_...`).

### Step 3: Configure Environment Variables
- **On Render (Production — `github` mode):** Add to your Web Service's Environment tab (do **not** set `DATA_DIR` unless you attach a paid Render Persistent Disk):
  ```env
  GITHUB_DATA_REPO=troop402/troop-api-data
  GITHUB_DATA_TOKEN=github_pat_...
  GITHUB_DATA_BRANCH=main
  ```
- **On Local Unraid Dev (Recommended — `hybrid` mode):** Add all four to your local `.env` so local dev runs safely off `./data` while supporting automatic bootstrap and in-app Pull/Push sync with SHA conflict detection:
  ```env
  DATA_DIR=./data
  GITHUB_DATA_REPO=troop402/troop-api-data
  GITHUB_DATA_TOKEN=github_pat_...
  GITHUB_DATA_BRANCH=main
  ```
  *(If you want 100% offline local dev without any GitHub connectivity, omit `GITHUB_DATA_REPO` and `GITHUB_DATA_TOKEN` and set only `DATA_DIR=./data` for `fs` mode.)*

---

## File Layout Inside `troop-api-data`

```text
troop-api-data/
├── cache/
│   └── roster-bundle.json          # Warm cache: Roster (45897), Cross-Ref (52053/52055), Security (45973/46073)
├── events/
│   └── event-<id>-state.json       # Per-event rich sidecar metadata (TO/FROM times, locations, gear space, notes)
└── audit/
    └── audit-event-<id>.jsonl      # Append-only timestamped change log & TWH state snapshots (1 JSON line per entry)
```

---

## Upgrading Later to a Render Persistent Disk (Optional)
If the troop later upgrades Render to a paid Starter service + Persistent Disk mounted at `/var/data`:
1. Set `DATA_DIR=/var/data` in Render Environment Variables.
2. On first boot, if `GITHUB_DATA_REPO` is still set, `storage.js` will automatically bootstrap `/var/data` from `troop-api-data`.
3. Once bootstrapped, you may remove `GITHUB_DATA_TOKEN` if you no longer want GitHub storage.
