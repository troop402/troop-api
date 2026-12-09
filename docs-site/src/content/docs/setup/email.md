---
title: Outbound Email Setup
description: Configure Resend, Gmail App Passwords, or Custom SMTP with enc:v1:... host encryption.
---

Troop Data (`troop-api`) sends email for:
- **6-Digit Email Sign-In** (primary `/login` method and `/setup` Phase 2 Owner Email verification)
- **Carpool Reassignment Conflict Alerts** (when a driver claims a scout already assigned to another driver)
- **Compliance & Deadline Reminders** (manual or optional piggybacked sweeps triggered from Tools & Settings → Reminders; email change requests from Home)

---

## Strict `enc:v1:...` Encryption Requirement

Secret email environment variables (**`RESEND_API_KEY`**, **`GMAIL_APP_PASSWORD`**, and **`SMTP_PASS`**) **must be encrypted** using `APP_SECRETS_MASTER_KEY` before being saved to your host environment settings or local `.env`:

```dotenv
RESEND_API_KEY=enc:v1:<base64(iv|ciphertext|tag)>
```

Plaintext secrets in these environment variables are **rejected at runtime** and flagged in `/setup` Phase 1. Use the encryptor inside Section 3 of `/setup` (or Admin Vault overrides after setup) rather than placing plaintext keys into host environment variables.

---

## Option A: Resend HTTPS API

[Resend](https://resend.com) delivers email over standard HTTPS (`fetch`).

1. Create an account at [resend.com](https://resend.com) and generate an API key (`re_...`).
2. Verify your sending domain (e.g., `your-troop.org`) under **Domains** in Resend for full troop delivery, or use `onboarding@resend.dev` for initial owner testing.
3. Paste `re_...` into the `/setup` Section 3 encryptor and copy the generated variables into your host environment or `.env`:

```dotenv
RESEND_API_KEY=enc:v1:...
EMAIL_FROM=Troop Data <carpool@your-verified-domain.org>
```

---

## Option B: Gmail / Google Workspace SMTP (App Password)

1. Enable **2-Step Verification** on the Google account.
2. Open **Google Account → Security → App passwords** and create a 16-character App Password labeled `Troop Data`.
3. Paste the 16-character App Password into `/setup` Section 3 and copy the generated variables:

```dotenv
GMAIL_USER=troopdata@gmail.com
GMAIL_APP_PASSWORD=enc:v1:...
EMAIL_FROM=Troop Data <troopdata@gmail.com>
```

`GMAIL_USER` automatically selects `smtp.gmail.com` on port `465` (`TLS`).

---

## Option C: Custom SMTP Server

```dotenv
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=your-smtp-username
SMTP_PASS=enc:v1:...
EMAIL_FROM=Troop Data <carpool@example.com>
```

---

## Overriding Email Settings After Setup (No Restart Needed)

Once setup completes, Site Admins can inspect host environment defaults, switch providers, update `RESEND_API_KEY` / `SMTP_PASS`, or toggle **Copy Site Owner (`OWNER_EMAIL`) on Coordinator & Email-Change Requests** (default off) live from **⚙️ Tools & Settings → Settings → ✉️ Email & SMTP Transport**. Outbound system emails automatically set **`Reply-To`** to your configured Coordinator email list (`coordinatorNotifyEmails` in **Outings & Carpool** merged with `NOTIFY_COORDINATOR_EMAILS`, preserving Admin Settings order first). Vault overrides save encrypted inside `config/secrets.enc.json` and take effect immediately without restarting the server. Host environment variables remain an automatic fallback when overrides are blank; setting `EMAIL_DISABLE_OUTBOUND=true` forces In-App Only mode in staging or local test environments.

---

## Troubleshooting Email Delivery

- **Test in `/setup` Phase 2:** Click **🔌 Test Email Connection** next to the verification form to check SMTP/Resend connectivity (10-second fail-fast timeout) without consuming verification code rate limits, or expand **Troubleshoot / Re-encrypt Email Env Vars** to replace a credential.
- **Test in Admin Console:** Open `/admin.html` (**Tools & Settings**) → **⚙️ Settings** → **✉️ Email &amp; SMTP Transport** → click **🔌 Test Email Connection** or **📨 Send Test Email**.
- **Timeouts on SMTP ports `25`, `465`, or `587`:** Several free PaaS hosts block outbound standard SMTP ports. Switch to alternate port `2525` where supported, use an HTTPS email provider, or deploy on a host that permits `465`/`587` — see [Hosting & Email Options](/troop-api/setup/hosting/).
- **Resend 403 / Sandbox errors:** Ensure `EMAIL_FROM` uses a verified domain in Resend (or `onboarding@resend.dev` when sending only to your Resend account email).
- **Gmail `Username and Password not accepted`:** Standard account passwords do not work with SMTP — create a 16-character Google App Password instead.
