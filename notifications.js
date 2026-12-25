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
 * Pluggable Notification Dispatcher for Troop Data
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

function dedupeEmailsPreserveOrder(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const email = String(item || '').trim();
    if (!email || !email.includes('@')) continue;
    const key = email.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(email);
  }
  return out;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function buildThreadHeaders({ threadKey, threadTopic, from } = {}) {
  if (!threadKey) return null;
  const slug = String(threadKey)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug) return null;

  const domainMatch = String(from || '').match(/@([a-z0-9.-]+\.[a-z]{2,})/i);
  const domain = domainMatch ? domainMatch[1].toLowerCase() : 'troop-data.local';
  const anchorId = `<thread-${slug}@${domain}>`;
  const headers = {
    'In-Reply-To': anchorId,
    References: anchorId,
  };
  if (threadTopic && String(threadTopic).trim()) {
    headers['Thread-Topic'] = String(threadTopic).trim();
  }
  return { anchorId, headers };
}

export function createNotifier(env = process.env, deps = {}) {
  const fetchImpl = deps.fetch || globalThis.fetch;
  const createTransportImpl = deps.createTransport || nodemailer.createTransport.bind(nodemailer);
  const suppressLiveInTest = Boolean(process.env.NODE_TEST_CONTEXT)
    && !deps.fetch
    && !deps.createTransport
    && !deps.allowLiveEmailInTests;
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
    const outboundDisabled = String(env.EMAIL_DISABLE_OUTBOUND || '').trim().toLowerCase() === 'true';
    const ovProvider = String(ov.emailProvider || '').trim().toLowerCase();
    const forced = outboundDisabled
      ? 'in-app'
      : ((ovProvider && ovProvider !== 'auto')
        ? ovProvider
        : String(env.EMAIL_PROVIDER || '').trim().toLowerCase());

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

    // Non-secret host environment fallback values for Admin Console visibility
    const envSmtpUser = String(env.SMTP_USER || gmailUser || '').trim();
    const envIsGmail = envSmtpUser.toLowerCase().endsWith('@gmail.com') || Boolean(gmailUser);
    const envSmtpHost = String(env.SMTP_HOST || (envIsGmail ? 'smtp.gmail.com' : '')).trim();
    const envSmtpPort = env.SMTP_PORT
      ? (parseInt(env.SMTP_PORT, 10) || 0)
      : (envSmtpHost === 'smtp.gmail.com' ? 465 : (envSmtpHost ? 587 : 0));
    const envSmtpSecure = env.SMTP_SECURE !== undefined
      ? (String(env.SMTP_SECURE).toLowerCase() === 'true' ? 'true' : 'false')
      : (envSmtpPort === 465 ? 'true' : (envSmtpPort ? 'false' : 'auto'));
    const envEmailFrom = String(env.EMAIL_FROM || envSmtpUser || '').trim();
    const envCoordinatorEmails = parseEmailList(env.NOTIFY_COORDINATOR_EMAILS || '').join(', ');
    const envForcedProvider = String(env.EMAIL_PROVIDER || '').trim().toLowerCase();
    const envProvider = outboundDisabled
      ? 'in-app'
      : (envForcedProvider
        ? (envForcedProvider === 'none' ? 'in-app' : (envForcedProvider === 'gmail' ? 'smtp' : envForcedProvider))
        : (envResendKey ? 'resend' : (envSmtpHost && envSmtpUser && envSmtpPass ? 'smtp' : 'auto')));
    const envSmtpPassVar = (smtpPassCheck.status === 'ok' && smtpPassCheck.value)
      ? 'SMTP_PASS'
      : (gmailAppPass ? 'GMAIL_APP_PASSWORD' : null);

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

    const appDisplayName = String(ov.appDisplayName || 'Troop Data').trim() || 'Troop Data';
    const from = String(
      ov.emailFrom
      || env.EMAIL_FROM
      || (provider === 'smtp' ? smtpUser : '')
      || `${appDisplayName} <onboarding@resend.dev>`,
    ).trim();

    const coordinatorEmails = parseEmailList(env.NOTIFY_COORDINATOR_EMAILS || '');
    const overrideCoordinatorEmails = parseEmailList(ov.coordinatorNotifyEmails || '');
    const replyToEmails = dedupeEmailsPreserveOrder([
      ...overrideCoordinatorEmails,
      ...coordinatorEmails,
    ]);

    return {
      appDisplayName,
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
      overrideCoordinatorEmails,
      replyToEmails,
      envSecretIssues,
      envProvider,
      envEmailFrom,
      envSmtpHost,
      envSmtpPort,
      envSmtpSecure,
      envSmtpUser,
      envCoordinatorEmails,
      hasEnvResendApiKey: Boolean(envResendKey),
      hasEnvSmtpPass: Boolean(envSmtpPass),
      envSmtpPassVar,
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
    const mergedRecipients = dedupeEmailsPreserveOrder([
      ...cfg.overrideCoordinatorEmails,
      ...normalizeEmailList(extraRecipients),
      ...cfg.coordinatorEmails,
    ]);
    return {
      provider: cfg.provider,
      emailEnabled: cfg.provider === 'resend' || cfg.provider === 'smtp',
      availableProviders: {
        resend: cfg.hasResend,
        smtp: cfg.hasSmtp,
      },
      from: cfg.provider !== 'in-app' ? cfg.from : null,
      replyTo: cfg.replyToEmails,
      smtpHost: cfg.provider === 'smtp' ? cfg.smtpHost : null,
      smtpPort: cfg.provider === 'smtp' ? cfg.smtpPort : null,
      smtpSecure: cfg.provider === 'smtp' ? cfg.smtpSecure : null,
      smtpUser: cfg.provider === 'smtp' ? cfg.smtpUser : null,
      coordinatorRecipientCount: mergedRecipients.length,
      coordinatorRecipients: mergedRecipients,
      envSecretIssues: cfg.envSecretIssues,
      lastDelivery,
      effective: {
        provider: cfg.provider,
        from: cfg.from,
        replyTo: cfg.replyToEmails.join(', '),
        smtpHost: cfg.smtpHost,
        smtpPort: cfg.smtpPort,
        smtpSecure: cfg.smtpSecure ? 'true' : 'false',
        smtpUser: cfg.smtpUser,
        coordinatorEmails: mergedRecipients.join(', '),
      },
      envDefaults: {
        emailProvider: cfg.envProvider,
        emailFrom: cfg.envEmailFrom,
        smtpHost: cfg.envSmtpHost,
        smtpPort: cfg.envSmtpPort,
        smtpSecure: cfg.envSmtpSecure,
        smtpUser: cfg.envSmtpUser,
        coordinatorNotifyEmails: cfg.envCoordinatorEmails,
        hasEnvResendApiKey: cfg.hasEnvResendApiKey,
        hasEnvSmtpPass: cfg.hasEnvSmtpPass,
        envSmtpPassVar: cfg.envSmtpPassVar,
      },
    };
  }

  async function sendEmail({ to, subject, text, html, threadKey, threadTopic, replyTo, headers }) {
    const cfg = resolveConfig();
    let recipients = Array.isArray(to) ? to.filter((e) => e && e.includes('@')) : parseEmailList(to);
    let effectiveSubject = subject;
    let effectiveText = text;
    let effectiveHtml = html;
    const effectiveReplyTo = replyTo !== undefined
      ? dedupeEmailsPreserveOrder(normalizeEmailList(replyTo))
      : cfg.replyToEmails;
    const thread = buildThreadHeaders({ threadKey, threadTopic, from: cfg.from });
    const extraHeaders = (headers && typeof headers === 'object') ? headers : {};
    const mergedHeaders = { ...(thread?.headers || {}), ...extraHeaders };
    const hasMergedHeaders = Object.keys(mergedHeaders).length > 0;

    if (typeof deps.filterEmailPayload === 'function' && recipients.length > 0) {
      const filtered = deps.filterEmailPayload({
        to: recipients,
        subject: effectiveSubject,
        text: effectiveText,
        html: effectiveHtml,
        threadKey,
        headers: mergedHeaders,
      });
      if (filtered && typeof filtered === 'object') {
        if (filtered.skip) {
          lastDelivery = {
            at: new Date().toISOString(),
            provider: cfg.provider,
            delivered: false,
            recipients: [],
            skippedReason: filtered.reason || 'Filtered by notification audience guardrail.',
          };
          return lastDelivery;
        }
        if (Array.isArray(filtered.to)) recipients = filtered.to;
        if (typeof filtered.subject === 'string') effectiveSubject = filtered.subject;
        if (typeof filtered.text === 'string') effectiveText = filtered.text;
        if (typeof filtered.html === 'string') effectiveHtml = filtered.html;
      }
    }

    if (suppressLiveInTest) {
      lastDelivery = {
        at: new Date().toISOString(),
        provider: 'in-app',
        delivered: false,
        recipients: [],
        skippedReason: 'Outbound email suppressed during automated test runs.',
      };
      return lastDelivery;
    }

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
            ...(effectiveReplyTo.length ? { reply_to: effectiveReplyTo } : {}),
            subject: effectiveSubject,
            text: effectiveText,
            html: effectiveHtml,
            ...(hasMergedHeaders ? { headers: mergedHeaders } : {}),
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
          replyTo: effectiveReplyTo,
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
        ...(effectiveReplyTo.length ? { replyTo: effectiveReplyTo } : {}),
        subject: effectiveSubject,
        text: effectiveText,
        html: effectiveHtml,
        ...(thread ? {
          inReplyTo: thread.anchorId,
          references: thread.anchorId,
        } : {}),
        ...(hasMergedHeaders ? {
          headers: Object.fromEntries(
            Object.entries(mergedHeaders).filter(([k]) => k !== 'Message-ID' && k !== 'In-Reply-To' && k !== 'References'),
          ),
        } : {}),
      });

      lastDelivery = {
        at: new Date().toISOString(),
        provider: 'smtp',
        delivered: true,
        messageId: info?.messageId || null,
        recipients,
        replyTo: effectiveReplyTo,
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

    const subject = `[${cfg.appDisplayName}] Reassignment Conflict on ${evLabel}`;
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
      threadKey: `event-${eventId}`,
      threadTopic: eventTitle ? `${cfg.appDisplayName} — ${eventTitle} (#${eventId})` : `${cfg.appDisplayName} — Event #${eventId}`,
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
