---
title: Environment Variables vs. App Settings
description: Why root secrets and owner identity live in host env vars, how to rotate keys, and what admins can edit live.
---

In Troop Data (`troop-api`), configuration is intentionally divided between **read-only host environment variables** (managed in your host environment settings or local `.env`) and **live in-app settings** (managed inside **⚙️ Tools & Settings** at `/admin` by Site Admins).

This separation keeps your deployment secure and recoverable even if TroopWebHost or persistent storage goes down.

---

## Read-Only Host Environment Variables

### APP_SECRETS_MASTER_KEY

`APP_SECRETS_MASTER_KEY` is the root encryption seed used (via HKDF-SHA256 + AES-256-GCM) to encrypt:
1. Secret deployment env vars (`enc:v1:...` values for `RESEND_API_KEY`, `SMTP_PASS`, `GMAIL_APP_PASSWORD`, `GITHUB_DATA_TOKEN`)
2. Encrypted runtime vault secrets inside persistent storage (`config/secrets.enc.json`)
3. Signed `HttpOnly` session cookies (`twh_session`)

Because it protects storage at rest, `APP_SECRETS_MASTER_KEY` must never be stored inside persistent storage or editable from the web UI.

### Owner Email

`OWNER_EMAIL` designates the bootstrap and permanent recovery **Site Administrator**.

- During **Setup Phase 2**, verifying `OWNER_EMAIL` via 6-digit email code proves ownership of the instance without ever storing a static local admin password.
- Post-setup, signing in with `OWNER_EMAIL` on `/login` grants **Site Admin** access (`canAdmin: true`) **even if TroopWebHost is unreachable or the roster hasn't listed that account as a Site Administrator**.
- **Why it is read-only in Admin Console:** If a compromised admin session could edit `OWNER_EMAIL` in-app, someone could lock out the true deployment owner. Instead, transferring ownership requires host environment access (your host control panel or server `.env`). When `OWNER_EMAIL` changes on the host and restarts, any older standalone `owner_email` sessions for the previous email are immediately stripped of admin privileges.

:::tip[Recommended Best Practice]
Point `OWNER_EMAIL` at a **troop role alias** (for example, `carpool-admin@your-troop.org` or `techchair@your-troop.org`) forwarded to your current administrator rather than a personal email address. When troop leadership rotates, forwarding changes cleanly in email administration without needing to redeploy—or you can update `OWNER_EMAIL` in your host environment settings and restart.
:::

### Storage Bootstrap Variables

`GITHUB_DATA_REPO`, `GITHUB_DATA_BRANCH`, `GITHUB_DATA_TOKEN`, and `DATA_DIR` tell the server *where* to read and write `config/app-settings.json` and `config/secrets.enc.json` on startup. They must exist in the host environment before persistent config can load.

### Bootstrap Email Fallback Variables

`RESEND_API_KEY`, `SMTP_*`, and `GMAIL_*` on the host act as the bootstrap outbound email transport during setup Phase 2 and serve as an automatic fallback if vault overrides are cleared or storage is unavailable.

### Canonical Redirect Bypass (`DISABLE_CANONICAL_REDIRECT`)

Optional emergency host env var (`true`) to disable automatic production `302` redirects from alternate domains or subdomains to `publicBaseUrl`. Local development servers never trigger canonical redirects.

---

## Rotating `APP_SECRETS_MASTER_KEY`

If you need to rotate your master key:

1. Generate a new 64-character hex master key (for example, `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`).
2. Re-encrypt every `enc:v1:...` host env var (`RESEND_API_KEY`, `SMTP_PASS` / `GMAIL_APP_PASSWORD`, `GITHUB_DATA_TOKEN`) under the **new** master key.
3. Update `APP_SECRETS_MASTER_KEY` and all re-encrypted env vars together in your host environment settings (or `.env`) and restart.
4. Sign in via `OWNER_EMAIL` 6-digit code (or a TWH Site Admin account), open **⚙️ Tools & Settings → Settings**, and re-save `twhPassword` (plus any email overrides in `config/secrets.enc.json`) so the storage vault re-encrypts under the new key.

---

## Live In-App Settings (`/admin` → ⚙️ Settings)

Everything outside root bootstrap config lives in persistent storage and updates immediately per section with **zero server restart**. Each setting sits on its own row with its default shown clearly and an inline `(i)` tooltip explaining what it controls—hover over the setting name or `(i)` (or tap on mobile) to inspect details. All operational settings include sensible defaults and are optional to change:

| Category | Storage File | Examples |
| :--- | :--- | :--- |
| **White-Label Branding, Compliance &amp; Automation** | `app-settings.json` | `organizationName`, `appName`, `publicBaseUrl`, `subdomainRedirects`, `annualMedFormDeadline`, `defaultGasCostPerMile` |
| **TroopWebHost Credentials** *(storage-only, no host env fallback)* | `app-settings.json` + `secrets.enc.json` | `twhTroopUrl`, `twhUsername`, encrypted `twhPassword` |
| **Email Provider Overrides** | `app-settings.json` + `secrets.enc.json` | `emailProvider`, `emailFrom`, SMTP settings, encrypted `resendApiKey` / `smtpPass` |
| **Outings & Carpool Rules** | `app-settings.json` | `eventHorizonDays`, `pastEventGraceDays` (default 3 days), `defaultDepartureLocation`, exclusion filters |
| **Authentication & Cache Lifetimes** | `app-settings.json` | `sessionMaxAgeDays`, `clientAutoRefreshMinutes` (default `5` min; `0` = manual only), roster/event/form cache intervals |
| **Analytics (GA4) & Diagnostics** | `app-settings.json` | `analyticsEnabled` (off by default), `gaMeasurementId`, `analyticsSendUserId` (adults-only `twh_<id>`), `diagLoggingEnabled`, `diagLogLevel` (`info` default: logins & system milestones), `diagVerboseUntil` (timed 15–30m verbose HTTP capture), `diagRetentionDays` (`30`), `diagFlushIntervalMinutes` (`10`), `diagAdminAlertLevel`, `diagAlertCooldownHours` (`6`) |

When **Public App URL** (`publicBaseUrl`, such as `https://app.yourtroop.org`) is configured, production deployments automatically `302` redirect traffic arriving on alternate hostnames or subdomains to that primary URL while preserving paths and query strings (without affecting local dev servers). Optional **Subdomain Redirects** (`subdomainRedirects`, e.g. `carpool.yourtroop.org=/events` or shorthand `carpool=/events`) send a matching subdomain's root `/` request to a specific page in production.
