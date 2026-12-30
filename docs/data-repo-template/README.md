# troop-api-data (Private Data Repository)

This **private** repository stores persistent warm-cache snapshots, per-event carpool sidecar metadata, append-only audit logs, and segmented diagnostic error logs for `troop-api`.

> **Privacy Notice:** Files in this repository contain troop member contact details, carpool history, and encrypted vault secrets. Keep this repository **Private** at all times.

## Directory Structure
- `config/` — Operational app settings (`app-settings.json`), encrypted vault secrets (`secrets.enc.json`), and public VAPID key (`vapid-keys.json`).
- `cache/` — Warm cache bundles (`roster/`, `event-participation-<id>.json`).
- `events/` — Per-event structured sidecar state (`event-<id>-state.json`) and overrides (`event-settings.json`).
- `audit/` — Append-only JSON Lines audit logs (`audit-event-<id>.jsonl`) containing both timestamped `change` events and `state_snapshot` checkpoints.
- `logs/` — Daily segmented diagnostic & error logs (`diagnostics-YYYY-MM-DD.jsonl`), automatically pruned according to Admin Console retention settings.
- `notifications/` — Cooldown dispatch ledger and digest queue.
- `users/` — Member profiles, booster preferences, and WebPush subscriptions.
- `.github/workflows/squash-history.yml` — Optional manual GitHub Action to collapse commit history into a single clean commit while preserving every current file.
