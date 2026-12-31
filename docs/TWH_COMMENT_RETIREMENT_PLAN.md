# TroopWebHost (TWH) Comment Parsing Retirement Plan

During the alpha/beta transition (~3 months of real events), the app stores **canonical structured carpool plans** keyed by TWH member ID (`events/event-<id>-state.json`, `schemaVersion: 2`, `source: "app"`).

**Goal:** Retire fragile **comment import/parsing** (freeform TWH text → structured rider IDs), while **keeping one-way comment writeback** (structured app state → deterministic `<=100`-char TWH Form `3707` summary) permanently so families and leaders glancing at TWH still see who is riding with whom.

- **`src/twh/comment-bridge.js`** currently mixes both:
  - **Parser (to retire):** `firstMatches`, `levenshteinDistance`, `buildNameDictionary`, `matchAttendeesInText`, `parseDriverComments`, `normalizeCommentForComparison`, `areCommentsFunctionallyEquivalent` (~1,650 lines).
  - **Formatter (to keep):** `formatShortRiderLabel`, `formatDriverSelfServiceComment` (one-way projection, already called by `PUT /api/events/:id/drivers/:driverId`).

Two Admin feature flags (`Admin → Settings → TroopWebHost`) control both halves at runtime without code changes or redeploys:

| Flag | Default | Long-Term Plan |
| --- | --- | --- |
| `twhCommentImportEnabled` | `true` | **Retire.** Currently parses riders from TWH Form `3707` comments for drivers without a canonical `source: "app"` record and attaches non-blocking `twhExternalDrift`. |
| `twhCommentWritebackEnabled` | `true` | **Keep (default on).** Projects a best-effort `<=100`-char summary (with clean `…` truncation) into TWH Form `3707` comments on save without blocking canonical app saves. |

---

## Phase 1: Stop Importing Riders from TWH Comments

**When:** All event coordinators and drivers enter carpool assignments in the app instead of typing rider names into TWH comments.

1. In `/admin` → **Settings → TroopWebHost**, uncheck **Import driver riders from TroopWebHost comments** (`twhCommentImportEnabled: false`) and click **Save TroopWebHost**.
2. Verify on a live upcoming event:
   - `GET /api/events/:id/carpool` skips `parseDriverComments` completely.
   - All drivers saved via `PUT /api/events/:id/drivers/:driverId` or `POST /api/events/:id/driver-update` render their canonical `toRiderIds`/`fromRiderIds`, seats, and notes.
   - `twhExternalDrift` and `clarificationsNeeded` are empty.
   - One-way TWH Form `3707` comment writeback continues to update cleanly on save (`twhCommentWritebackEnabled: true`).
3. Monitor for 1–2 events. If any legacy driver still relies on manually typed TWH comments, simply re-check `twhCommentImportEnabled`.

## Phase 2: Migrate Desktop Coordinator & Remove Parser Code

**When:** Phase 1 has run cleanly with zero regressions (one-way writeback remains enabled).

### Backend Simplification
- [ ] Switch `public/coordinator.html` to send structured `toRiderIds`/`fromRiderIds`, seats, and notes to `PUT /api/events/:id/drivers/:driverId` (if multi-coordinator concurrent editing matters, replace `baselineComment` with a lightweight `expectedUpdatedAt` / version check).
- [ ] Remove `POST /api/events/:id/driver-update` (leaving `PUT /api/events/:id/drivers/:driverId` as the single write endpoint across Desktop Coordinator, Mobile Coordinator, Offline Queue, and My Car Wizard — `my-driver-update` is already retired).
- [ ] In `src/twh/comment-bridge.js`, strip the parser functions (`parseDriverComments`, `matchAttendeesInText`, `buildNameDictionary`, `firstMatches`, `levenshteinDistance`, `normalizeCommentForComparison`, `areCommentsFunctionallyEquivalent`) and keep only the lightweight one-way formatter (`formatShortRiderLabel`, `formatDriverSelfServiceComment`). *(Keep `twhCommentWritebackEnabled` as a runtime toggle in case a troop ever wants to disable writeback.)*
- [ ] In `server.js` / `src/twh/events.js`, remove the `if (twhCommentImportEnabled) { parseDriverComments(...); }` branch and keep the baseline + `mergeCanonicalDriverStateIntoCarpool(...)` path.
- [ ] Remove `twhCommentImportEnabled` from `src/config/settings.js`, `public/admin.html`, and `openapi/openapi.yaml`.
- [ ] Remove `twhExternalDrift` handling in `src/domain/carpool.js`.

### Frontend Cleanup
- [ ] `public/coordinator.html`: Remove comment-parsing `clarificationsNeeded` alerts, ambiguous rider slots, and the `baselineComment` conflict modal (keep structured seat/rider editor, optional version conflict check, and app History float).
- [ ] `public/carpool.html`: Remove legacy `clarificationsNeeded` / `twhExternalDrift` badges once all riders are canonical app assignments.

### Tests & Docs
- [ ] Remove parser-specific unit tests (`parseDriverComments`, `areCommentsFunctionallyEquivalent`) and parser references in `AGENTS.md` §4.E / §4.H. **Keep** formatter tests (`formatDriverSelfServiceComment` / `<=100`-char truncation).
- [ ] Run `npm test`, `npm run api:validate`, and `cd docs-site && npm run build`.
