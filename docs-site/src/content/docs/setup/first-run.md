---
title: First-Run Deployment Setup
description: Walkthrough of the two-phase /setup wizard, accordion env sections, strict enc:v1:... encryption, and Owner Email verification.
---

When you deploy **Troop Data** (`troop-api`) for the first time (or whenever required host environment variables are missing or invalid), every page and API route directs you safely to `/setup`.

The setup flow has **two phases** so you only need **one host restart** once your environment variables are set.

---

## Phase 1: Host Environment Variables

Before unlocking the app UI, `/setup` displays collapsible accordion sections for the **four** required environment variable categories. Each heading shows its live status (`✅` confirmed, `⚠️` plaintext rejected, `❌` decrypt/validation error, or `⬜` missing), and satisfied sections automatically collapse on page load so you can focus on what remains:

1. **Master Encryption Key (`APP_SECRETS_MASTER_KEY`)**
   - `/setup` generates a 64-character random hex key and stores it temporarily in browser `localStorage` **only until the server confirms `APP_SECRETS_MASTER_KEY` is present**. Once confirmed, the draft key is automatically wiped from `localStorage`.
   - Clicking **Generate New Key** automatically re-encrypts any email or GitHub credentials currently entered in your open setup tab.
   - Use the **Copy Master Key Env Var** button inside Section 1 to copy `APP_SECRETS_MASTER_KEY=...`.
2. **Bootstrap Owner Email (`OWNER_EMAIL`)**
   - Your permanent bootstrap and recovery Site Admin email address (verified via 6-digit code in Phase 2).
   - Tip: a troop role email alias (such as `carpool-admin@your-troop.org`) is easier to hand off than a personal inbox. Full architectural details ("Why can't I change these?") are available inside Tools & Settings → Settings once live and in [Env Vars vs. App Settings](/troop-api/configuration/env-vs-settings/#owner-email).
3. **Outbound Email Transport (`RESEND_API_KEY` or `SMTP_*` / `GMAIL_*`)**
   - Required in Phase 1 so Phase 2 can email your 6-digit `OWNER_EMAIL` verification code immediately after restart.
   - Secret credentials (`RESEND_API_KEY`, `SMTP_PASS`, `GMAIL_APP_PASSWORD`) **must be encrypted as `enc:v1:...`**. Each provider option builds its own section env snippet ready to copy. See [Email Setup Guide](/troop-api/setup/email/).
4. **Persistent Storage (`GITHUB_DATA_REPO` + `GITHUB_DATA_TOKEN`, and/or `DATA_DIR`)**
   - Ensures your settings, vault (`config/secrets.enc.json`), roster cache, and carpool audit logs survive restarts.
   - Configure **Private GitHub Repository (Recommended)** for off-site versioned backups, **Local Disk Directory (`DATA_DIR`)**, or **both** together, copying either section's env snippet directly.
   - `GITHUB_DATA_TOKEN` **must be encrypted as `enc:v1:...`**. Plaintext `github_pat_...` values are explicitly flagged and rejected until encrypted. See [Storage Setup Guide](/troop-api/setup/storage/).

### How Per-Section Encryption Works

- In secure browser contexts (`https://` or `http://localhost`), `/setup` encrypts secret credentials **directly in your browser** via the Web Crypto API (`HKDF-SHA256` + `AES-256-GCM`), producing `enc:v1:<base64(iv|ciphertext|tag)>`.
- On plain LAN HTTP hostnames where browser Web Crypto is restricted (or when using an already-saved host Master Key), `/setup` transparently calls the stateless `/api/setup/encrypt-env` endpoint (active only while setup is incomplete) without logging or storing plaintext inputs.
- Plaintext secret values are **never** written to `localStorage`.

### Saving Variables, Background Reload & Triage

- Copy the environment variables from each incomplete section into your host environment settings (or local `.env` file) and restart the server.
- While in Phase 1, `/setup` polls `/api/setup/status` quietly in the background and reloads the page automatically as soon as environment changes take effect.
- If you already saved and restarted your host and expected Phase 2 to unlock, click **Re-Check Environment** at the bottom of the page to inspect exactly which section(s) are still missing or invalid.

---

## Phase 2: Owner Verification & TroopWebHost Configuration

Once all four Phase 1 sections are ✅:

1. **Step 2.1 — Inline Owner Email Verification:**
   - `/setup` displays a masked hint of your `OWNER_EMAIL` (for example, `c***n@your-troop.org`).
   - Confirm the email address and click **Send 6-Digit Verification Code**.
   - Enter the 6-digit code from your inbox. Verifying issues a signed `HttpOnly` **Site Admin (`owner_email`) session cookie**, keeping you signed in across refreshes while finishing setup.
   - If email delivery fails, `/setup` displays the provider error alongside an inline **Troubleshoot / Re-encrypt Email Env Vars** panel so you can encrypt an updated key or password immediately.
2. **Step 2.2 — Connect TroopWebHost & Finish Setup:**
   - Enter your TroopWebHost URL, service account User ID, and service account password. TroopWebHost credentials live strictly inside persistent storage (`config/app-settings.json` and AES-256-GCM encrypted `config/secrets.enc.json`), not host environment variables.
   - Use **Test Connection** to verify credentials without saving, or **Save Credentials** to encrypt and save them first and automatically run a live connection test (if the live test fails, your credentials still remain saved so you can adjust or proceed).
   - *(Optional)* Expand **App Usage Analytics (Google Analytics 4)** to opt into GA4 with a `G-XXXXXXXXXX` Measurement ID. Disabled by default; sends zero names or emails (adults use numeric `twh_<id>` Member IDs; Scouts remain anonymous) and can be toggled anytime in Admin Settings.
   - Click **Complete Setup & Open Admin Settings** to record `setupCompletedAt`, lock `/setup`, and redirect to **Admin Console → Settings** (`/admin?tab=settings&welcome=1`). All remaining operational settings already have sensible defaults and are optional to change.
