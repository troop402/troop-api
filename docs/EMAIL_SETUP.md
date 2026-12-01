# Email Notifications Setup Guide (Resend & Gmail / SMTP)

Troop 402 Carpool supports pluggable email notifications for **carpool reassignment conflicts** (when a driver claims a scout already assigned to another driver) and coordinator alerts via [`notifications.js`](../notifications.js).

If no email environment variables are configured, the app **automatically falls back to the in-app Audit Log** (`audit/audit-event-<id>.jsonl` and the Coordinator **🕒 History** drawer) with zero errors.

---

## Provider Selection Order

By default, `notifications.js` automatically picks the active provider based on environment variables:

1. **Resend HTTPS API** — selected automatically if `RESEND_API_KEY` is set.
2. **Gmail / Generic SMTP** — selected automatically if `GMAIL_USER` + `GMAIL_APP_PASSWORD` or `SMTP_HOST` + `SMTP_USER` + `SMTP_PASS` are set.
3. **In-App Fallback** — used if neither provider is configured (or if `EMAIL_PROVIDER=none`).

You can explicitly force a provider when both are configured by setting `EMAIL_PROVIDER=resend`, `EMAIL_PROVIDER=smtp`, or `EMAIL_PROVIDER=none`.

---

## Option A: Resend (Recommended for Render — Free 3,000 emails/month)

Resend works over standard HTTPS (`fetch()`), requires zero SMTP ports, and never gets blocked by cloud hosting providers.

1. Create a free account at [resend.com](https://resend.com) and generate an API key.
2. *(Optional for custom sender)* Verify your domain (e.g., `troop402.org`) in Resend, or use Resend's default onboarding sender for initial testing.
3. Add these environment variables in **Render → Environment** (or your local `.env`):

```env
RESEND_API_KEY=re_xxxxxxxxxxxxxxxxxxxxxxxxx
EMAIL_FROM=Troop 402 Carpool <carpool@your-verified-domain.org>
NOTIFY_COORDINATOR_EMAILS=coordinator1@example.com,coordinator2@example.com
```

---

## Option B: Gmail / Google Workspace SMTP (App Password)

If your troop already uses a shared Gmail or Google Workspace account:

1. Enable **2-Step Verification** on the Google account.
2. Go to **Google Account → Security → App passwords** and create a 16-character App Password (e.g., labeled `Troop 402 Carpool`).
3. Add these environment variables in **Render → Environment** (or your local `.env`):

```env
GMAIL_USER=troop402carpool@gmail.com
GMAIL_APP_PASSWORD=xxxx xxxx xxxx xxxx
NOTIFY_COORDINATOR_EMAILS=coordinator1@example.com,coordinator2@example.com
```

*(Optional)* Set `EMAIL_FROM="Troop 402 Carpool <troop402carpool@gmail.com>"` to customize the display name. `GMAIL_USER` automatically configures `smtp.gmail.com` on port `465` (TLS).

---

## Option C: Generic SMTP Server

For any other SMTP provider (Fastmail, Postmark, Mailgun, self-hosted relay):

```env
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=your-smtp-username
SMTP_PASS=your-smtp-password
EMAIL_FROM=Troop 402 Carpool <carpool@example.com>
NOTIFY_COORDINATOR_EMAILS=coordinator1@example.com
```

---

## Verifying Your Setup

1. Sign in as a **Site Admin** and open **⚙️ Admin Console** (`/admin.html`).
2. Click the **✉️ Notifications** tab.
3. Confirm the **Active Provider** (`resend` or `smtp`) and coordinator recipient count.
4. Click **📨 Send Test Email** to verify live delivery immediately.
