import nodemailer from 'nodemailer';

/**
 * Pluggable Notification Dispatcher for Troop 402 Carpool
 *
 * Transport selection (automatic via environment variables, or forced via EMAIL_PROVIDER):
 *  1. Resend HTTPS API (free tier: 3,000/mo, zero extra deps):
 *       RESEND_API_KEY, EMAIL_FROM, NOTIFY_COORDINATOR_EMAILS
 *  2. Gmail / Generic SMTP (via nodemailer):
 *       GMAIL_USER + GMAIL_APP_PASSWORD   (shortcut for smtp.gmail.com:465 TLS)
 *       OR SMTP_HOST + SMTP_PORT + SMTP_USER + SMTP_PASS (+ optional SMTP_SECURE=true|false)
 *       + EMAIL_FROM (defaults to SMTP_USER / GMAIL_USER) + NOTIFY_COORDINATOR_EMAILS
 *  3. Graceful In-App Fallback:
 *       When no email provider is configured, returns { delivered: false, provider: 'in-app' }
 *       and relies on the Coordinator / Audit feed without throwing or blocking saves.
 *
 * See docs/EMAIL_SETUP.md for full deployment setup instructions.
 */

function parseEmailList(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.includes('@'));
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function createNotifier(env = process.env, deps = {}) {
  const fetchImpl = deps.fetch || globalThis.fetch;
  const createTransportImpl = deps.createTransport || nodemailer.createTransport.bind(nodemailer);

  let lastDelivery = null;

  function resolveConfig() {
    const forced = String(env.EMAIL_PROVIDER || '').trim().toLowerCase();
    const resendApiKey = String(env.RESEND_API_KEY || '').trim();
    const gmailUser = String(env.GMAIL_USER || '').trim();
    const gmailAppPass = String(env.GMAIL_APP_PASSWORD || '').trim();
    const smtpHost = String(env.SMTP_HOST || (gmailUser ? 'smtp.gmail.com' : '')).trim();
    const smtpPort = parseInt(env.SMTP_PORT || (gmailUser ? '465' : '587'), 10);
    const smtpSecure = env.SMTP_SECURE !== undefined
      ? String(env.SMTP_SECURE).toLowerCase() === 'true'
      : smtpPort === 465;
    const smtpUser = String(env.SMTP_USER || gmailUser || '').trim();
    const smtpPass = String(env.SMTP_PASS || gmailAppPass || '').trim();

    const hasResend = Boolean(resendApiKey);
    const hasSmtp = Boolean(smtpHost && smtpUser && smtpPass);

    let provider = 'in-app';
    if (forced === 'none' || forced === 'in-app') {
      provider = 'in-app';
    } else if (forced === 'resend' && hasResend) {
      provider = 'resend';
    } else if ((forced === 'smtp' || forced === 'gmail') && hasSmtp) {
      provider = 'smtp';
    } else if (!forced) {
      if (hasResend) provider = 'resend';
      else if (hasSmtp) provider = 'smtp';
    }

    const from = String(
      env.EMAIL_FROM
      || (provider === 'smtp' ? smtpUser : '')
      || 'Troop 402 Carpool <onboarding@resend.dev>',
    ).trim();

    const coordinatorEmails = parseEmailList(env.NOTIFY_COORDINATOR_EMAILS || '');

    return {
      provider,
      hasResend,
      hasSmtp,
      resendApiKey,
      smtpHost,
      smtpPort,
      smtpSecure,
      smtpUser,
      smtpPass,
      from,
      coordinatorEmails,
    };
  }

  function normalizeEmailList(input) {
    if (!input) return [];
    if (Array.isArray(input)) {
      return input.flatMap((item) => parseEmailList(String(item || '')));
    }
    return parseEmailList(String(input));
  }

  function getStatus(extraRecipients = []) {
    const cfg = resolveConfig();
    const mergedRecipients = Array.from(new Set([
      ...cfg.coordinatorEmails,
      ...normalizeEmailList(extraRecipients),
    ]));
    return {
      provider: cfg.provider,
      emailEnabled: cfg.provider === 'resend' || cfg.provider === 'smtp',
      availableProviders: {
        resend: cfg.hasResend,
        smtp: cfg.hasSmtp,
      },
      from: cfg.provider !== 'in-app' ? cfg.from : null,
      smtpHost: cfg.provider === 'smtp' ? cfg.smtpHost : null,
      coordinatorRecipientCount: mergedRecipients.length,
      coordinatorRecipients: mergedRecipients,
      lastDelivery,
    };
  }

  async function sendEmail({ to, subject, text, html }) {
    const cfg = resolveConfig();
    const recipients = Array.isArray(to) ? to.filter((e) => e && e.includes('@')) : parseEmailList(to);

    if (cfg.provider === 'in-app') {
      lastDelivery = {
        at: new Date().toISOString(),
        provider: 'in-app',
        delivered: false,
        recipients: [],
        skippedReason: 'No email provider configured (set RESEND_API_KEY or SMTP_HOST/GMAIL_USER). Logged to in-app audit feed.',
      };
      return lastDelivery;
    }

    if (recipients.length === 0) {
      lastDelivery = {
        at: new Date().toISOString(),
        provider: cfg.provider,
        delivered: false,
        recipients: [],
        skippedReason: 'No recipient email addresses configured (set NOTIFY_COORDINATOR_EMAILS).',
      };
      return lastDelivery;
    }

    try {
      if (cfg.provider === 'resend') {
        const resp = await fetchImpl('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cfg.resendApiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: cfg.from,
            to: recipients,
            subject,
            text,
            html,
          }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          throw new Error(data?.message || `Resend API returned HTTP ${resp.status}`);
        }
        lastDelivery = {
          at: new Date().toISOString(),
          provider: 'resend',
          delivered: true,
          messageId: data?.id || null,
          recipients,
        };
        return lastDelivery;
      }

      // SMTP / Gmail transport via nodemailer
      const transporter = createTransportImpl({
        host: cfg.smtpHost,
        port: cfg.smtpPort,
        secure: cfg.smtpSecure,
        auth: {
          user: cfg.smtpUser,
          pass: cfg.smtpPass,
        },
      });

      const info = await transporter.sendMail({
        from: cfg.from,
        to: recipients.join(', '),
        subject,
        text,
        html,
      });

      lastDelivery = {
        at: new Date().toISOString(),
        provider: 'smtp',
        delivered: true,
        messageId: info?.messageId || null,
        recipients,
      };
      return lastDelivery;
    } catch (err) {
      lastDelivery = {
        at: new Date().toISOString(),
        provider: cfg.provider,
        delivered: false,
        recipients,
        error: err.message || 'Failed to send email.',
      };
      return lastDelivery;
    }
  }

  async function notifyConflict({
    eventId,
    eventTitle = '',
    actor = {},
    driverName = '',
    conflicts = [],
    extraRecipients = [],
    appBaseUrl = '',
  }) {
    const cfg = resolveConfig();
    const to = Array.from(new Set([...cfg.coordinatorEmails, ...normalizeEmailList(extraRecipients)]));
    const evLabel = eventTitle ? `${eventTitle} (#${eventId})` : `Event #${eventId}`;
    const actorName = actor.name || driverName || 'A driver';

    const subject = `[Troop 402 Carpool] Reassignment Conflict on ${evLabel}`;
    const lines = [
      `A driver self-service update flagged a carpool reassignment conflict on ${evLabel}.`,
      '',
      `Driver / Actor: ${actorName}`,
      `Conflicts (${conflicts.length}):`,
      ...conflicts.map((c) => `  - ${c.riderName} (${c.leg}): previously assigned to ${c.previousDriver}`),
      '',
      'Please review the Coordinator Worksheet and confirm both drivers and the scout/parent are aligned.',
    ];
    if (appBaseUrl) {
      lines.push('', `Open Coordinator Worksheet: ${appBaseUrl.replace(/\/$/, '')}/coordinator.html?id=${eventId}`);
    }

    const htmlList = conflicts
      .map((c) => `<li><strong>${escapeHtml(c.riderName)}</strong> (${escapeHtml(c.leg)}) — previously riding with <strong>${escapeHtml(c.previousDriver)}</strong></li>`)
      .join('');
    const coordLink = appBaseUrl
      ? `<p><a href="${escapeHtml(appBaseUrl.replace(/\/$/, ''))}/coordinator.html?id=${encodeURIComponent(eventId)}">Open Coordinator Worksheet &rarr;</a></p>`
      : '';
    const html = `
      <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;line-height:1.5;">
        <h2 style="color:#b91c1c;margin:0 0 12px;">⚠️ Carpool Reassignment Conflict</h2>
        <p><strong>${escapeHtml(actorName)}</strong> updated their carpool for <strong>${escapeHtml(evLabel)}</strong> and claimed scout(s) already assigned to another driver:</p>
        <ul>${htmlList}</ul>
        <p>Please verify that both drivers and the scout's family have been notified so nobody is left behind.</p>
        ${coordLink}
      </div>
    `.trim();

    return sendEmail({
      to,
      subject,
      text: lines.join('\n'),
      html,
    });
  }

  return {
    getStatus,
    sendEmail,
    notifyConflict,
  };
}

export const notifier = createNotifier();
