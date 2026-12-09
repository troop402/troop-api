# Email Notifications & Sign-In Setup Guide (Resend & Gmail / SMTP)

> 📚 **Public Docs:** Also published at [Troop Data Docs — Email Setup](https://troop402.github.io/troop-api/setup/email/).

Troop Data (`troop-api`) uses outbound email for:
- **6-Digit Email Sign-In** (`/login` primary sign-in tab and `/setup` Phase 2 Owner Email verification)
- **Carpool Reassignment Conflict Alerts** (`notifications.js`, when a driver claims a scout already assigned to another driver)

---

## Strict `enc:v1:...` Encryption Requirement for Env Vars

When configuring email credentials in **host environment variables** (`RESEND_API_KEY`, `SMTP_PASS`, or `GMAIL_APP_PASSWORD`), values **must be encrypted** with your `APP_SECRETS_MASTER_KEY` using the **`enc:v1:`** format:

```env
RESEND_API_KEY=enc:v1:<base64(iv|ciphertext|tag)>
```

Plaintext secrets in these environment variables are strictly rejected at runtime and flagged during `/setup` Phase 1. Use the encryptor inside Section 3 of `/setup` to generate your encrypted `enc:v1:...` value (you can also update email overrides later inside `/admin.html` → Settings → Encrypted Vault, which stores secrets in `config/secrets.enc.json`).

---

## Provider Selection Order

By default, `notifications.js` selects the active transport as follows (with Admin Vault overrides taking precedence over host env fallbacks):

1. **Resend HTTPS API** — selected when an encrypted `RESEND_API_KEY` (or Admin Vault `resendApiKey`) is configured.
2. **Gmail / Generic SMTP** — selected when `GMAIL_USER` + encrypted `GMAIL_APP_PASSWORD` OR `SMTP_HOST` + `SMTP_USER` + encrypted `SMTP_PASS` (or Admin Vault `smtpPass`) are configured.
3. **In-App Fallback (Post-Setup Only)** — if `EMAIL_PROVIDER=none` or `EMAIL_DISABLE_OUTBOUND=true` (useful in staging/local test environments to suppress all outbound emails), conflict alerts still write to the in-app Audit Log. *(Initial setup Phase 2 requires an active email transport to verify `OWNER_EMAIL`.)*

You can also control whether admin notices (such as member email-change requests) CC `OWNER_EMAIL` via **Tools & Settings → Settings → Copy Site Owner (`OWNER_EMAIL`)** (off by default, so `OWNER_EMAIL` stays isolated for Site Admin sign-in recovery unless opted in). All outbound system emails (sign-in codes, conflict notices, and coordinator reminders) automatically set **`Reply-To`** to your configured Coordinator notification email list (`coordinatorNotifyEmails` in Admin Settings merged with `NOTIFY_COORDINATOR_EMAILS`, preserving Admin Settings order first).

---

## Option A: Resend HTTPS API

[Resend](https://resend.com) delivers email over standard HTTPS (`fetch()`).

1. Create an account at [resend.com](https://resend.com) and generate an API key (`re_...`).
2. Verify your sending domain (e.g., `your-troop.org`) under **Domains** in Resend for full troop delivery, or use `onboarding@resend.dev` for initial owner testing.
3. Encrypt your API key in `/setup` Section 3 and add the generated variables to your host environment settings (or local `.env`):

```env
RESEND_API_KEY=enc:v1:...your-encrypted-resend-key...
EMAIL_FROM=Troop Data <carpool@your-verified-domain.org>
NOTIFY_COORDINATOR_EMAILS=coordinator1@example.com,coordinator2@example.com
```

---

## Option B: Gmail / Google Workspace SMTP (App Password)

If your troop already uses a shared Gmail or Google Workspace account:

1. Enable **2-Step Verification** on the Google account.
2. Open **Google Account → Security → App passwords** and create a 16-character App Password labeled `Troop Data`.
3. Encrypt the 16-character App Password in `/setup` Section 3 and add the generated variables to your host environment settings (or local `.env`):

```env
GMAIL_USER=troopdata@gmail.com
GMAIL_APP_PASSWORD=enc:v1:...your-encrypted-app-password...
NOTIFY_COORDINATOR_EMAILS=coordinator1@example.com,coordinator2@example.com
```

`GMAIL_USER` automatically selects `smtp.gmail.com` on port `465` (`TLS`).

---

## Option C: Custom SMTP Server

For Fastmail, Postmark, Mailgun, or a self-hosted relay:

```env
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=your-smtp-username
SMTP_PASS=enc:v1:...your-encrypted-smtp-password...
EMAIL_FROM=Troop Data <carpool@example.com>
NOTIFY_COORDINATOR_EMAILS=coordinator1@example.com
```

---

## Verifying Your Setup

- **During Initial Setup (`/setup` Phase 2):** Click **🔌 Test Email Connection** to verify SMTP/Resend reachability with 10-second timeouts, or send a 6-digit code to `OWNER_EMAIL`. If delivery fails (for example, an SMTP port firewall block — see [Hosting & Email Options](HOSTING_AND_EMAIL_OPTIONS.md)), expand **Troubleshoot / Re-encrypt Email Env Vars** directly on the setup page to generate a replacement `enc:v1:...` secret.
- **After Setup (`/admin.html`):** Sign in as Site Admin → **⚙️ Settings** → **✉️ Email & SMTP Transport** → click **🔌 Test Email Connection** (to verify Resend/SMTP reachability) or **📨 Send Test Email** (to verify inbox delivery).
