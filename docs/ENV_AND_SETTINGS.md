# Host Environment Variables vs. App Settings

> 📚 **Public Docs:** Also published at [Troop Data Docs — Env Vars vs. App Settings](https://troop402.github.io/troop-api/configuration/env-vs-settings/).

Troop Data (`troop-api`) splits configuration cleanly across two layers:

1. **Host Environment Variables (Read-Only Bootstrap Layer)** — set in your host environment settings or local `.env`.
2. **In-App Settings & Encrypted Vault (`config/app-settings.json` & `config/secrets.enc.json`)** — editable live in `/admin` without restarting the server.

---

## Why Some Settings Stay in Host Environment Variables

Four bootstrap items cannot be changed from inside the web app UI:

1. **`APP_SECRETS_MASTER_KEY`** — Keeping the master encryption key exclusively on the host guarantees that anyone who compromises persistent storage (`troop-api-data`) or backups still cannot decrypt `config/secrets.enc.json` or `enc:v1:...` tokens.
2. **`OWNER_EMAIL`** — Bootstrap and permanent recovery Site Admin identity (signed in via 6-digit email code). Because it lives in host env vars, a rogue or compromised app-level admin session cannot lock out the deployment owner, and transferring ownership is simply updating `OWNER_EMAIL` in your host environment and restarting.
   - **Recommended best practice:** Set `OWNER_EMAIL` to a role-based troop alias (such as `carpool-admin@your-troop.org`) forwarded to your current tech chair / committee lead rather than tying it to one personal inbox forever.
3. **Storage Bootstrap (`GITHUB_DATA_REPO` / encrypted `GITHUB_DATA_TOKEN` / `DATA_DIR`)** — The app cannot fetch or write `config/app-settings.json` or `config/secrets.enc.json` until it knows *where* persistent storage lives.
4. **Bootstrap Email Fallback (`RESEND_API_KEY` or `SMTP_*` / `GMAIL_*`)** — Ensures 6-digit `OWNER_EMAIL` verification and login recovery remain reachable on cold boot or if Admin Vault overrides haven't been saved yet.

---

## Rotating `APP_SECRETS_MASTER_KEY`

Because `APP_SECRETS_MASTER_KEY` encrypts both `enc:v1:...` environment variables AND `config/secrets.enc.json`:

1. Generate a new 64-character hex master key.
2. Re-encrypt every `enc:v1:...` env var (`RESEND_API_KEY`, `SMTP_PASS` / `GMAIL_APP_PASSWORD`, `GITHUB_DATA_TOKEN`) using the new key.
3. Update `APP_SECRETS_MASTER_KEY` plus the newly encrypted env vars together in your host environment settings (or `.env`) and restart.
4. Sign in via `OWNER_EMAIL` (6-digit code) or your TWH Site Admin login, open **⚙️ Tools & Settings → Settings**, and re-enter `twhPassword` and any vault secret overrides so `config/secrets.enc.json` is re-encrypted under the new key.

---

## What Can Be Changed Live in Admin Settings (`/admin`)

All operational settings save independently per section with zero restart, ship with sensible defaults displayed alongside each field (with `(i)` hover/tap tooltips), and are optional to customize:

- **TroopWebHost Connection (`config/app-settings.json` + encrypted `twhPassword`):** stored strictly in persistent storage (never read from plaintext host env vars outside automated test suites): troop URL, service account username, and encrypted password.
- **Email Overrides:** `emailProvider`, `emailFrom`, SMTP host/port/TLS/user, and encrypted `resendApiKey` / `smtpPass` vault overrides.
- **Branding, Compliance & Automation:** `organizationName`, `appName`, `publicBaseUrl`, `subdomainRedirects`, `annualMedFormDeadline`, `defaultGasCostPerMile`.
  - When `publicBaseUrl` (for example `https://app.yourtroop.org`) is set, production deployments automatically `302` redirect visitors arriving via alternate domains or subdomains (preserving paths and query strings) without affecting local dev instances (emergency host env bypass: `DISABLE_CANONICAL_REDIRECT=true`).
  - Optional `subdomainRedirects` rules (e.g. `carpool.yourtroop.org=/events` or shorthand `carpool=/events`) send matching subdomain root `/` requests to a specific destination path in production.
- **Outings & Carpool Rules:** `eventHorizonDays`, `pastEventGraceDays` (default 3 days), `defaultDepartureLocation`, `carpoolExcludeLocations`, `carpoolExcludeEventTypes`, `coordinatorNotifyEmails` (also used automatically as `Reply-To` on all system emails, merged with `NOTIFY_COORDINATOR_EMAILS`).
- **Auth & Caching:** `sessionMaxAgeDays`, `clientAutoRefreshMinutes` (default `5` min for background PWA/stale-screen checks; `0` = manual only), `eventsCacheTtlMinutes`, `rosterCacheTtlHours`, `adultTrainingCacheTtlMinutes`, `eventFormWarmupTtlMinutes`, `twhSessionTtlMinutes`.
- **Analytics (Opt-In GA4) & Diagnostic Logging:** `analyticsEnabled` (default `false`), `gaMeasurementId` (`G-XXXXXXXXXX`), `analyticsSendUserId` (default `true`; sends numeric TWH Member ID `twh_<id>` for **adults only** — Scouts stay anonymous), `diagLoggingEnabled` (default `true`), `diagLogLevel` (default `info`: logins & system milestones + warn/error/critical; `warn` keeps logins + warn+; `errors` keeps warn+; `verbose` logs full HTTP + sanitized headers), `diagVerboseUntil` (auto-expiring ISO window for timed 15–30m verbose HTTP capture), `diagRetentionDays` (default `30`), `diagFlushIntervalMinutes` (default `10`, safely below Cloud Run's ~15m idle spin-down), `diagAdminAlertLevel` (`critical` | `error` | `off`), `diagAlertCooldownHours` (default `6`).
