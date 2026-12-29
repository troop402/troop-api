---
title: Hosting & Outbound Email Options
description: Compare hosting platforms (Google Cloud Run, Render, self-hosted Docker) and outbound email providers for a 100+ scout troop.
---

:::note[Subject to Provider Changes]
Hosting free tiers, outbound SMTP firewall policies, and email service pricing change frequently. The limits and behavior below were **verified as of December 2026** — confirm current terms with each provider when setting up a fresh deployment.
:::

Choosing a host and an email provider go hand-in-hand because several free PaaS hosts block standard outbound SMTP ports (`25`, `465`, `587`) to stop spam abuse.

---

## Hosting Platform Comparison

| Platform | GitHub Auto-Deploy | Outbound SMTP (`465` / `587`) | Free Tier & Pricing Notes | Cold Start | Operational Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Google Cloud Run** *(Recommended free PaaS)* | **Yes** (Cloud Build + included `Dockerfile`) | **Allowed** *(only port `25` blocked)* | **Always Free** (US regions: 2M req/mo, 180k vCPU-sec, 360k GiB-sec) | ~1–3 sec | Requires billing card + budget alert; set **Max instances = `1`** (for in-memory OTP codes) and an Artifact Registry cleanup policy; use Private GitHub storage (`troop-api-data`). |
| **Render** | **Yes** | **Blocked on Free** (`25`/`465`/`587` blocked; Paid lifts `465`/`587`) | Free tier spins down after 15m idle; Starter **\$7/mo** always-on | ~45–60s on Free | On Render Free, use **port `2525`** SMTP (e.g., SMTP2GO/Brevo/Mailjet) or an **HTTPS API** email provider. |
| **Self-Hosted Docker / Unraid** | Watchtower / git pull | **Allowed** | **\$0** on existing hardware | None | Native `DATA_DIR` disk + GitHub backup sync (`hybrid` mode); pair with a Cloudflare Tunnel for HTTPS. |

---

## Setting Up Google Cloud Run (Always Free)

This repository includes a production [Dockerfile](https://github.com/troop402/troop-api/blob/main/Dockerfile) and `.dockerignore` pre-configured for `NODE_ENV=production` and port `8080`.

1. **Create Project & Budget Guardrail:** In [Google Cloud Console](https://console.cloud.google.com/), create a project with billing enabled and set a **\$1–\$5 monthly budget alert**.
2. **Create Cloud Run Service:** Open **Cloud Run → Create Service → Continuously deploy from a repository (GitHub)** and connect your repository (`main` branch, build type **Dockerfile**).
3. **Configure Region & Scaling (Critical for Free Tier & Login Codes):**
   - **Region:** Pick an Always Free US region (`us-west1`, `us-central1`, or `us-east1`).
   - **Authentication:** **Allow public access / unauthenticated invocations** *(the app enforces its own `/setup` and `/login` auth gates)*.
   - **Minimum instances:** `0` *(stays \$0 while idle with ~1–3s cold starts)*.
   - **Maximum instances:** `1` *(keeps in-memory 6-digit email verification challenges on one container instance)*.
   - **Resources:** `1 vCPU`, `512 MiB` RAM (or `0.5 vCPU`).
4. **Environment Variables:** Add `APP_SECRETS_MASTER_KEY`, `OWNER_EMAIL`, encrypted email credentials (`GMAIL_USER` + `GMAIL_APP_PASSWORD`, or `SMTP_*`, or `RESEND_API_KEY`), and Private GitHub storage (`GITHUB_DATA_REPO`, `GITHUB_DATA_BRANCH`, encrypted `GITHUB_DATA_TOKEN`) — omit `DATA_DIR` so Cloud Run uses GitHub storage cleanly.
5. **Cleanup Policy (Artifact Registry):** Add a cleanup rule in **Artifact Registry → Clean up policies** to keep only the ~3 most recent container images so stored builds stay inside the 0.5 GB free tier.

:::tip[Cloud Run Storage Choice]
Cloud Run containers have ephemeral local filesystems. Keep **Private GitHub Repository (`troop-api-data`)** as your storage backend (`DATA_DIR` unset). Cloud Run also offers Cloud Storage FUSE bucket mounts (5 GB free/month in eligible US regions), though FUSE directory scans count toward Class A/B API quotas and consume container RAM, so GitHub storage is simpler and lower-overhead.
:::

---

## Outbound Email Provider Comparison (100+ Scout Troops)

When picking an email transport, check **two things**: whether the host allows the port it uses, and whether its **daily burst cap** covers carpool reminder spikes on peak trip days.

| Provider | Free Allowance / Pricing | Daily Burst Limit | Transport / Port | Footer Branding? | Works on Render Free? | Tradeoffs & Requirements |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Gmail SMTP** (`GMAIL_USER` + App Password) | Free (`@gmail.com`) | ~**500 / day** | SMTP (`465` TLS) | None | **No** *(Render Free blocks `465`/`587`)* | Works great on **Cloud Run**, Self-Hosted, or Render Paid with zero extra vendors. |
| **Google Workspace for Nonprofits** | **\$0/mo** *(if 501(c)(3) charter qualifies)* | **1,500–2,000 / day** | SMTP (`465`) or Gmail API / Apps Script | None | API/Script only | Real `@yourtroop.org` Google reputation; requires nonprofit eligibility verification & custom domain. |
| **Zoho ZeptoMail** | 10,000 test emails, then **\$2.50 / 10k** (~6-mo credits) | **No daily cap** | HTTPS API or SMTP (`465`/`587`) | None | Via HTTPS API *(custom code needed)* | Dedicated **transactional-only** IP pool; top cost-to-deliverability ratio; requires owning a domain (SPF/DKIM). |
| **SMTP2GO** | **1,000 / month** free | **200 / day** | SMTP (`2525`, `587`, `465`, `80`, `25025`) | None | **Yes** (`port 2525`) | Clean deliverability; works on Render Free today via `SMTP_PORT=2525`; unverified domains throttled to 25/hr. |
| **Brevo** | ~9,000 / month free | **300 / day** | SMTP (`2525`, `587`, `465`) | **Yes** *("Sent with Brevo" logo on free tier)* | **Yes** (`port 2525`) | Highest free daily cap over port `2525`; mandatory branding footer unless upgraded to paid tier. |
| **Mailjet** | **6,000 / month** free | **200 / day** | SMTP (`2525`, `587`, `465`, `80`) | **Yes** *(Mailjet logo on free tier)* | **Yes** (`port 2525`) | Works on port `2525`; mandatory branding footer unless upgraded to paid tier. |
| **Resend** | 3,000 / month free | **100 / day** | HTTPS (`443`) | None | **Yes** (built-in) | Sandbox sender only emails your own Resend address; sending to troop families requires verifying a custom domain, and 100/day can be tight on busy weeks. |
| **Google Apps Script Relay** | Free (`@gmail.com`) | **100 / day** | HTTPS (`443`) | None | HTTPS webhook *(requires custom relay endpoint)* | Uses your Gmail via `script.google.com` Web App, but shares Apps Script's strict 100/day consumer quota. |

---

## Diagnosing Mail Blocks Quickly

- In `/setup` Phase 2, click **🔌 Test Email Connection** (`POST /api/setup/email/test`) before requesting multiple verification codes.
- SMTP connections fail fast after **10 seconds** (`connectionTimeout` / `greetingTimeout`) and flag suspected host firewall blocks on `25`/`465`/`587` directly in the error message.

## Scheduled Morning Digests (Host-Agnostic `/api/health` Ping)

All notification scheduling, quiet hours, cooldowns, and daily/weekly digest timing live inside the app itself (configured under **Tools & Settings → 🔔 Notifications**), backed by a persisted dispatch ledger so digests never double-send.

- **Zero setup:** Any incoming `GET` page load after the configured digest time (default `05:00 PT`) triggers the non-blocking background sweep automatically.
- **Exact morning timing on scale-to-zero hosts (optional):** Point any free uptime pinger or cron (e.g., UptimeRobot, GitHub Actions schedule, home cron, or Google Cloud Scheduler) at `GET https://<your-site>/api/health` around your digest time. No secret token, extra endpoint, or vendor lock-in is required because `/api/health` only nudges the app to check its own clock. *(Note: Google Cloud Run reserves `/healthz` for internal container liveness probes and returns `404` externally.)*
