import nodemailer from 'nodemailer';

const SMTP_CONNECTION_TIMEOUT_MS = 10_000;
const SMTP_GREETING_TIMEOUT_MS = 10_000;
const SMTP_SOCKET_TIMEOUT_MS = 15_000;
const RESEND_TIMEOUT_MS = 12_000;

function formatEmailError(err, cfg) {
  const msg = String(err?.message || 'Failed to send email.').trim();
  const code = String(err?.code || '').trim().toUpperCase();
  if (
    cfg?.provider === 'smtp'
    && (code === 'ETIMEDOUT' || code === 'ESOCKET' || code === 'ECONNREFUSED' || /timeout|timed out|ECONNREFUSED/i.test(msg))
  ) {
    return `${msg} — Connection to ${cfg.smtpHost}:${cfg.smtpPort} timed out or was refused. Some free cloud hosts block outbound SMTP ports (25, 465, 587); consider an alternate port (such as 2525), an HTTPS email API, or a host that allows outbound SMTP.`;
  }
  return msg;
}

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
  const resolveEnvSecret = typeof deps.resolveEnvSecret === 'function'
    ? deps.resolveEnvSecret
    : (_varName, rawVal) => {
      const raw = String(rawVal ?? '').trim();
      return { status: raw ? 'ok' : 'missing', value: raw };
    };

  let lastDelivery = null;
  let runtimeOverrides = {};

  function setOverrides(overrides = {}) {
    runtimeOverrides = (overrides && typeof overrides === 'object' && !Array.isArray(overrides))
      ? { ...overrides }
      : {};
  }

  function resolveConfig() {
    const ov = {
      ...(typeof deps.getOverrides === 'function' ? (deps.getOverrides() || {}) : {}),
      ...runtimeOverrides,
    };
    const ovProvider = String(ov.emailProvider || '').trim().toLowerCase();
    const forced = (ovProvider && ovProvider !== 'auto')
      ? ovProvider
      : String(env.EMAIL_PROVIDER || '').trim().toLowerCase();

    const resendCheck = resolveEnvSecret('RESEND_API_KEY', env.RESEND_API_KEY);
    const gmailPassCheck = resolveEnvSecret('GMAIL_APP_PASSWORD', env.GMAIL_APP_PASSWORD);
    const smtpPassCheck = resolveEnvSecret('SMTP_PASS', env.SMTP_PASS);
    const envSecretIssues = [];
    for (const [varName, check] of [
      ['RESEND_API_KEY', resendCheck],
      ['GMAIL_APP_PASSWORD', gmailPassCheck],
      ['SMTP_PASS', smtpPassCheck],
    ]) {
      if (check?.status === 'plaintext_rejected' || check?.status === 'decrypt_failed') {
        envSecretIssues.push({ varName, status: check.status });
      }
    }

    const envResendKey = resendCheck.status === 'ok' ? String(resendCheck.value || '').trim() : '';
    const resendApiKey = String(ov.resendApiKey || envResendKey || '').trim();
    const gmailUser = String(env.GMAIL_USER || '').trim();
    const gmailAppPass = gmailPassCheck.status === 'ok' ? String(gmailPassCheck.value || '').trim() : '';
    const smtpUser = String(ov.smtpUser || env.SMTP_USER || gmailUser || '').trim();
    const isGmailUser = smtpUser.toLowerCase().endsWith('@gmail.com') || Boolean(gmailUser);
    const smtpHost = String(ov.smtpHost || env.SMTP_HOST || (isGmailUser ? 'smtp.gmail.com' : '')).trim();
    const ovPortNum = Number(ov.smtpPort);
    const smtpPort = Number.isFinite(ovPortNum) && ovPortNum > 0
      ? Math.round(ovPortNum)
      : parseInt(env.SMTP_PORT || (smtpHost === 'smtp.gmail.com' ? '465' : '587'), 10);
    const ovSecure = ov.smtpSecure !== undefined && ov.smtpSecure !== null ? String(ov.smtpSecure).trim().toLowerCase() : 'auto';
    let smtpSecure;
    if (ovSecure === 'true') {
      smtpSecure = true;
    } else if (ovSecure === 'false') {
      smtpSecure = false;
    } else if (env.SMTP_SECURE !== undefined) {
      smtpSecure = String(env.SMTP_SECURE).toLowerCase() === 'true';
    } else {
      smtpSecure = smtpPort === 465;
    }
    const envSmtpPass = (smtpPassCheck.status === 'ok' ? String(smtpPassCheck.value || '').trim() : '') || gmailAppPass;
    const smtpPass = String(ov.smtpPass || envSmtpPass || '').trim();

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
      ov.emailFrom
      || env.EMAIL_FROM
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
      envSecretIssues,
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
      envSecretIssues: cfg.envSecretIssues,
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
          signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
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

      // SMTP / Gmail transport via nodemailer with fail-fast timeouts
      const transporter = createTransportImpl({
        host: cfg.smtpHost,
        port: cfg.smtpPort,
        secure: cfg.smtpSecure,
        connectionTimeout: SMTP_CONNECTION_TIMEOUT_MS,
        greetingTimeout: SMTP_GREETING_TIMEOUT_MS,
        socketTimeout: SMTP_SOCKET_TIMEOUT_MS,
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
        error: formatEmailError(err, cfg),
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

  async function verifyConnection() {
    const cfg = resolveConfig();
    if (cfg.provider === 'in-app') {
      return {
        ok: false,
        provider: 'in-app',
        error: 'No outbound email transport is configured.',
      };
    }
    if (cfg.provider === 'resend') {
      try {
        const resp = await fetchImpl('https://api.resend.com/domains', {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${cfg.resendApiKey}`,
          },
          signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
        });
        const data = await resp.json().catch(() => ({}));
        if (resp.ok) {
          return {
            ok: true,
            provider: 'resend',
            from: cfg.from,
            message: 'Connected to Resend HTTPS API.',
          };
        }
        const msg = String(data?.message || `Resend API returned HTTP ${resp.status}`);
        if ((resp.status === 401 || resp.status === 403) && /only send emails|restricted/i.test(msg)) {
          return {
            ok: true,
            provider: 'resend',
            from: cfg.from,
            message: 'Reached Resend HTTPS API (send-only API key verified).',
          };
        }
        return {
          ok: false,
          provider: 'resend',
          from: cfg.from,
          error: msg,
        };
      } catch (err) {
        return {
          ok: false,
          provider: 'resend',
          from: cfg.from,
          error: formatEmailError(err, cfg),
        };
      }
    }

    try {
      const transporter = createTransportImpl({
        host: cfg.smtpHost,
        port: cfg.smtpPort,
        secure: cfg.smtpSecure,
        connectionTimeout: SMTP_CONNECTION_TIMEOUT_MS,
        greetingTimeout: SMTP_GREETING_TIMEOUT_MS,
        socketTimeout: SMTP_SOCKET_TIMEOUT_MS,
        auth: {
          user: cfg.smtpUser,
          pass: cfg.smtpPass,
        },
      });
      await transporter.verify();
      return {
        ok: true,
        provider: 'smtp',
        host: cfg.smtpHost,
        port: cfg.smtpPort,
        secure: cfg.smtpSecure,
        user: cfg.smtpUser,
        message: `Connected cleanly to ${cfg.smtpHost}:${cfg.smtpPort} as ${cfg.smtpUser}.`,
      };
    } catch (err) {
      return {
        ok: false,
        provider: 'smtp',
        host: cfg.smtpHost,
        port: cfg.smtpPort,
        secure: cfg.smtpSecure,
        user: cfg.smtpUser,
        error: formatEmailError(err, cfg),
      };
    }
  }

  return {
    getStatus,
    setOverrides,
    verifyConnection,
    sendEmail,
    notifyConflict,
  };
}

export const notifier = createNotifier();
