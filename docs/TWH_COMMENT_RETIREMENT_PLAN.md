# TroopWebHost (TWH) Comment Parsing Retirement Plan

During the alpha/beta transition (~3 months of real events), the app stores **canonical structured carpool plans** keyed by TWH member ID (`events/event-<id>-state.json`, `schemaVersion: 2`, `source: "app"`), while isolating legacy TWH 100-character comment parsing and writeback inside a single disposable module:

- **`src/twh/comment-bridge.js`** — contains `firstMatches`, `levenshteinDistance`, `buildNameDictionary`, `matchAttendeesInText`, `parseDriverComments`, `normalizeCommentForComparison`, `areCommentsFunctionallyEquivalent`, `formatShortRiderLabel`, and `formatDriverSelfServiceComment`.

Two Admin feature flags (`Admin → Settings → TroopWebHost`) control this bridge at runtime without code changes or redeploys:

| Flag | Default | Purpose |
| --- | --- | --- |
| `twhCommentImportEnabled` | `true` | Parses riders from TWH Form 3707 comments for drivers who do not yet have a canonical `source: "app"` record, and attaches non-blocking `twhExternalDrift` when live TWH text diverges from the app's last projected comment. |
| `twhCommentWritebackEnabled` | `true` | Projects a best-effort ≤100-char summary (with clean `…` truncation) into TWH Form 3707 comments on save without blocking canonical app saves. |

---

## Phase 1: Stop Importing Riders from TWH Comments

**When:** All event coordinators and drivers enter carpool assignments in the app instead of typing rider names into TWH comments.

1. In `/admin.html` → **Settings → TroopWebHost**, uncheck **Import driver riders from TroopWebHost comments** (`twhCommentImportEnabled: false`) and click **Save TroopWebHost**.
2. Verify on a live upcoming event:
   - `GET /api/events/:id/carpool` skips `parseDriverComments` completely.
   - All drivers saved via `PUT /api/events/:id/drivers/:driverId`, `POST /api/events/:id/my-driver-update`, or `POST /api/events/:id/driver-update` render their canonical `toRiderIds`/`fromRiderIds`, seats, and notes.
   - `twhExternalDrift` and `clarificationsNeeded` are empty.
3. Monitor for 1–2 events. If any legacy driver still relies on TWH comments, simply re-check the flag.

## Phase 2: Stop Writing Back to TWH Comments

**When:** Families and coordinators no longer read rider lists from the TroopWebHost event signup table.

1. In `/admin.html` → **Settings → TroopWebHost**, uncheck **Write carpool summaries back to TroopWebHost comments** (`twhCommentWritebackEnabled: false`) and click **Save TroopWebHost**.
2. Verify saves succeed instantly in `events/event-<id>-state.json` with `twhProjection.writebackSkipped: true`.
3. Optionally keep TWH attendance/driver sign-up sync (`POST /api/events/:id/family-attendance` and Form 3707 `Driving?` / `Seats` if desired) independently of comment parsing.

## Phase 3: Remove Disposable Bridge Code

**When:** Phases 1 and 2 have run cleanly with zero regressions.

### Backend Files to Delete / Simplify
- [ ] Delete `src/twh/comment-bridge.js`.
- [ ] In `server.js`:
  - Remove imports/re-exports from `./src/twh/comment-bridge.js`.
  - In `fetchEventCarpoolDetails`, remove the `if (twhCommentImportEnabled) { parseDriverComments(...); }` branch and keep the baseline + `mergeCanonicalDriverStateIntoCarpool(...)` path.
  - Switch `public/coordinator.html` to call `PUT /api/events/:id/drivers/:driverId` with structured `toRiderIds`/`fromRiderIds`, then retire comment-string parsing from `POST /api/events/:id/driver-update` (or deprecate the route in favor of `PUT /api/events/:id/drivers/:driverId`).
  - Remove `twhCommentImportEnabled` and `twhCommentWritebackEnabled` from `src/config/settings.js`, `public/admin.html`, and `openapi/openapi.yaml`.
  - Remove `twhExternalDrift` handling in `src/domain/carpool.js`.

### Frontend Cleanup
- [ ] `public/coordinator.html`: Remove comment-parsing `clarificationsNeeded` alerts, TWH 100-char comment counter, and `baselineComment` conflict modal (keep structured seat/rider editor and app History float).
- [ ] `public/carpool.html`: Remove legacy `clarificationsNeeded` / raw TWH comment badges once all riders are canonical app assignments.
- [ ] `public/driver.html`: Remove TWH 100-char comment preview meter (notes remain unlimited up to `extendedNotes` 600 chars).

### Tests & Docs
- [ ] Remove comment-parser-specific unit tests (`parseDriverComments`, `areCommentsFunctionallyEquivalent`, `formatDriverSelfServiceComment` truncation tests) and bridge references in `PROJECT_CONTRACT.md` §E.5 / §H.3–H.7.
- [ ] Run `npm test`, `npm run api:validate`, and `cd docs-site && npm run build`.
