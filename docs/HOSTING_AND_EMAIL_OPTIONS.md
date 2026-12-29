# Hosting & Outbound Email Options

> 📚 **Public Docs:** Also published at [Troop Data Docs — Hosting & Email Options](https://troop402.github.io/troop-api/setup/hosting/).
>
> *Disclaimer: Hosting free tiers, outbound SMTP port rules, and email vendor plans change over time. Details below were verified as of December 2026.*

---

## Hosting Platform Options

| Platform | GitHub Auto-Deploy | Outbound SMTP (`465`/`587`) | Free Tier Summary | Cold Start | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Google Cloud Run** *(Recommended free PaaS)* | Yes (Cloud Build + included `Dockerfile`) | **Allowed** *(port `25` blocked)* | Always Free (US regions: 2M req/mo, 180k vCPU-sec, 360k GiB-sec) | ~1–3s | Requires billing card + budget alert; set **Min instances = 0**, **Max instances = 1**, Artifact Registry cleanup rule, and Private GitHub storage (`DATA_DIR` unset). |
| **Render** | Yes | **Blocked on Free** (`25`/`465`/`587`); Paid (\$7/mo) allows `465`/`587` | Free spins down after 15m idle | ~45–60s (Free) | On Render Free, use SMTP **port `2525`** (e.g., SMTP2GO/Brevo/Mailjet) or an HTTPS API provider. |
| **Self-Hosted Docker / Unraid** | Watchtower / git pull | **Allowed** | \$0 on own hardware | None | Uses `Dockerfile` or Node directly; supports local `DATA_DIR` + GitHub backup sync. |

---

## Deploying to Google Cloud Run (Quick Checklist)

1. Enable billing on a GCP project and add a **\$1–\$5 budget alert**.
2. In **Cloud Run → Create Service**, select **Continuously deploy from a repository (GitHub)** and choose `Dockerfile`.
3. Select an Always Free US region (`us-west1`, `us-central1`, or `us-east1`), allow unauthenticated web traffic, set **Min instances = `0`**, **Max instances = `1`** (keeps in-memory login codes on a single instance), and `512 MiB` RAM.
4. Configure host env vars (`APP_SECRETS_MASTER_KEY`, `OWNER_EMAIL`, encrypted email creds, and `GITHUB_DATA_*` without `DATA_DIR`).
5. Add an Artifact Registry cleanup policy keeping the last ~3 images so image storage stays inside the 0.5 GB free tier.

---

## Email Service Comparison (100+ Scout Troops)

| Provider | Quota & Cost | Port / Transport | Footer Branding | Render Free Compatible? | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Gmail SMTP** | ~500/day free (`@gmail.com`) | `smtp.gmail.com:465` TLS | None | No | Works cleanly on Cloud Run or self-hosted with zero new accounts. |
| **Google Workspace for Nonprofits** | 1,500–2,000/day (\$0 if charter qualifies) | SMTP `465` / Workspace API | None | API only | Custom `@troop...org` Google reputation; requires 501(c)(3) approval + domain. |
| **Zoho ZeptoMail** | 10k test free, then \$2.50/10k (no daily cap) | HTTPS API / SMTP `465`/`587` | None | HTTPS API *(would require adapter)* | Dedicated transactional IP pool; requires owning a domain. |
| **SMTP2GO** | 1,000/mo free (200/day) | SMTP `2525`, `587`, `465` | None | **Yes (`port 2525`)** | Works on Render Free today via `SMTP_PORT=2525`; 25/hr unverified throttle. |
| **Brevo / Mailjet** | Brevo 300/day; Mailjet 200/day (6k/mo) | SMTP `2525`, `587`, `465` | **Yes on free tier** | **Yes (`port 2525`)** | High free caps over `2525`, but injects vendor logo footer unless paid. |
| **Resend** | 3,000/mo free (**100/day**) | HTTPS (`443`) | None | Yes | Requires custom domain to email non-self addresses; 100/day tight for peaks. |

For diagnostic testing during first-run setup, `/setup` Phase 2 includes **🔌 Test Email Connection** (`POST /api/setup/email/test`) backed by fail-fast 10-second SMTP timeouts.

---

## Scheduled Morning Digests (Host-Agnostic `/api/health` Ping)

All notification scheduling, quiet hours, cooldowns, and daily/weekly digest timing live inside the app itself (configured under **Tools & Settings → 🔔 Notifications**), backed by a persisted dispatch ledger so digests never double-send.

- **Zero setup:** Any incoming `GET` page load after the configured digest time (default `05:00 PT`) triggers the non-blocking background sweep automatically.
- **Exact morning timing on scale-to-zero hosts (optional):** Point any free uptime pinger or cron (e.g., UptimeRobot, GitHub Actions schedule, home cron, or Google Cloud Scheduler) at `GET https://<your-site>/api/health` around your digest time. No secret token, extra endpoint, or vendor lock-in is required because `/api/health` only nudges the app to check its own clock. *(Note: Google Cloud Run reserves `/healthz` for internal container liveness probes and returns `404` externally.)*
