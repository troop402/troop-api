# troop-api-data (Private Data Repository)

This **private** repository stores persistent warm-cache snapshots, per-event carpool sidecar metadata, and append-only audit logs for `troop-api`.

> **Privacy Notice:** Files in this repository contain troop member contact details and carpool history. Keep this repository **Private** at all times.

## Directory Structure
- `cache/` — Warm cache bundles (`roster-bundle.json`) for fast cold-start hydration.
- `events/` — Per-event structured sidecar state (`event-<id>-state.json`).
- `audit/` — Append-only JSON Lines audit logs (`audit-event-<id>.jsonl`) containing both timestamped `change` events and `state_snapshot` checkpoints.
