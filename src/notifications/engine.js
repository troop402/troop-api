import crypto from 'node:crypto';
import * as webpush from 'web-push';
import {
  DEFAULT_APP_SETTINGS,
  clampIntSetting,
  getAppBranding,
  getRequestBaseUrl,
  isProductionRuntime,
  getOwnerEmail,
} from '../config/settings.js';
import {
  normalizeFullName,
  toDisplayName,
  getNameVariations,
  resolveRosterMemberByIdentity,
} from '../domain/identity.js';
import {
  DEFAULT_TROOP_TIMEZONE,
  parseEventDate,
  evaluateMemberCompliance,
  resolveAdultTrainingInfo,
} from '../domain/compliance.js';
import { normalizeEventLogistics } from '../domain/carpool.js';

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const PUSH_SUBSCRIPTIONS_PATH = 'users/push-subscriptions.json';
export const VAPID_KEYS_PATH = 'config/vapid-keys.json';
export const DIGEST_QUEUE_PATH = 'notifications/digest-queue.json';
export const DISPATCH_LEDGER_PATH = 'notifications/dispatch-ledger.json';
export const NOTIF_AUDIT_KEY = 'notifications';



export function parseHhMmToMinutes(hhmm, fallbackMinutes = 0) {
  const m = String(hhmm || '').trim().match(/^(\d{2}):(\d{2})$/);
  if (!m) return fallbackMinutes;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return fallbackMinutes;
  return h * 60 + min;
}

export function getZonedHourMinute(date = new Date(), timeZone = DEFAULT_TROOP_TIMEZONE) {
  const d = date instanceof Date ? date : new Date(date);
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hour12: false,
    }).formatToParts(d);
    const get = (t) => parts.find((p) => p.type === t)?.value || '';
    const hourRaw = Number(get('hour'));
    const hour = hourRaw === 24 ? 0 : (Number.isFinite(hourRaw) ? hourRaw : 0);
    const minute = Number(get('minute')) || 0;
    const wkMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    return {
      hour,
      minute,
      minutesSinceMidnight: hour * 60 + minute,
      ymd: `${get('year')}-${get('month')}-${get('day')}`,
      dayOfWeek: wkMap[get('weekday')] ?? d.getDay(),
    };
  } catch {
    return {
      hour: d.getHours(),
      minute: d.getMinutes(),
      minutesSinceMidnight: d.getHours() * 60 + d.getMinutes(),
      ymd: d.toISOString().slice(0, 10),
      dayOfWeek: d.getDay(),
    };
  }
}

export function isWithinQuietHoursPT(appSettings = DEFAULT_APP_SETTINGS, nowDate = new Date()) {
  if (!appSettings?.notifQuietHoursEnabled) return false;
  const startMin = parseHhMmToMinutes(appSettings.notifQuietHoursStart || '21:00', 21 * 60);
  const endMin = parseHhMmToMinutes(appSettings.notifQuietHoursEnd || '07:00', 7 * 60);
  if (startMin === endMin) return false;
  const { minutesSinceMidnight } = getZonedHourMinute(nowDate, DEFAULT_TROOP_TIMEZONE);
  if (startMin > endMin) {
    return minutesSinceMidnight >= startMin || minutesSinceMidnight < endMin;
  }
  return minutesSinceMidnight >= startMin && minutesSinceMidnight < endMin;
}

export function resolveNotificationRule(type, appSettings = DEFAULT_APP_SETTINGS) {
  const def = DEFAULT_APP_SETTINGS.notifTypePolicies[type] || DEFAULT_APP_SETTINGS.notifTypePolicies.announcement;
  const raw = appSettings?.notifTypePolicies?.[type];
  if (!raw || typeof raw !== 'object') {
    return {
      ...def,
      inApp: { ...def.inApp },
      push: { ...def.push },
      email: { ...def.email },
      sms: { ...def.sms },
    };
  }
  return {
    ...def,
    ...raw,
    inApp: { ...def.inApp, ...(raw.inApp && typeof raw.inApp === 'object' ? raw.inApp : {}) },
    push: { ...def.push, ...(raw.push && typeof raw.push === 'object' ? raw.push : {}) },
    email: { ...def.email, ...(raw.email && typeof raw.email === 'object' ? raw.email : {}) },
    sms: { ...def.sms, ...(raw.sms && typeof raw.sms === 'object' ? raw.sms : {}) },
  };
}

export function evaluateNotificationEligibility({
  type = 'announcement',
  rule = null,
  appSettings = DEFAULT_APP_SETTINGS,
  eventStartDate = null,
  eventEndDate = null,
  signupDeadlineDate = null,
  now = new Date(),
  channel = 'inApp',
} = {}) {
  const effRule = rule && typeof rule === 'object' && rule.inApp && rule.push && rule.email
    ? rule
    : resolveNotificationRule(type, { ...appSettings, notifTypePolicies: { ...(appSettings?.notifTypePolicies || {}), ...(rule ? { [type]: rule } : {}) } });
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const nearTermDays = Number(appSettings?.notifNearTermDays || DEFAULT_APP_SETTINGS.notifNearTermDays || 14);
  const inQuietHours = channel === 'inApp' ? false : isWithinQuietHoursPT(appSettings, nowDate);

  const toDateObj = (val) => {
    if (!val) return null;
    if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val;
    const parsed = parseEventDate(val);
    if (parsed && !Number.isNaN(parsed.getTime())) return parsed;
    const ms = Date.parse(String(val));
    return Number.isFinite(ms) ? new Date(ms) : null;
  };

  if (type !== 'security' && effRule.enabled === false) {
    return { eligible: false, isNearTerm: false, daysUntilAnchor: null, anchorDate: null, inQuietHours, reason: 'disabled' };
  }

  const chCfg = channel === 'push'
    ? effRule.push
    : (channel === 'email' ? effRule.email : (channel === 'sms' ? effRule.sms : effRule.inApp));
  if (type !== 'security' && (!chCfg || chCfg.enabled === false || (channel !== 'inApp' && chCfg.mode === 'off'))) {
    return { eligible: false, isNearTerm: false, daysUntilAnchor: null, anchorDate: null, inQuietHours, reason: 'channel_disabled' };
  }

  const evStart = toDateObj(eventStartDate);
  const evEnd = toDateObj(eventEndDate) || evStart;
  const deadlineDt = toDateObj(signupDeadlineDate);
  const anchor = effRule.anchor || 'event_start';
  let anchorDate = null;
  if (anchor === 'signup_deadline') {
    const defaultDlDays = Number(appSettings?.notifDefaultDeadlineDaysBefore ?? DEFAULT_APP_SETTINGS.notifDefaultDeadlineDaysBefore ?? 14);
    anchorDate = deadlineDt || (evStart ? new Date(evStart.getTime() - defaultDlDays * 86400000) : null);
  } else if (anchor === 'event_end') {
    anchorDate = evEnd;
  } else if (anchor === 'event_start') {
    anchorDate = evStart;
  } else {
    anchorDate = evStart;
  }

  const daysUntilAnchor = anchorDate ? (anchorDate.getTime() - nowMs) / 86400000 : null;
  const isNearTerm = daysUntilAnchor === null ? true : daysUntilAnchor <= nearTermDays;

  // Past-event cutoff check (null = keep visible/active until resolved or dismissed)
  const stopAfterRaw = effRule.stopAfterDays;
  const stopAfterDays = stopAfterRaw === undefined
    ? Number(appSettings?.notifPastEventCutoffDays ?? DEFAULT_APP_SETTINGS.notifPastEventCutoffDays)
    : stopAfterRaw;
  if (stopAfterDays !== null && stopAfterDays !== undefined) {
    const cutoffRef = anchor === 'signup_deadline' ? anchorDate : (type === 'venmo' ? evEnd : evStart);
    if (cutoffRef) {
      const daysSinceCutoff = (nowMs - cutoffRef.getTime()) / 86400000;
      if (daysSinceCutoff > Number(stopAfterDays) + 1) {
        return { eligible: false, isNearTerm, daysUntilAnchor, anchorDate, inQuietHours, reason: 'past_cutoff' };
      }
    }
  }

  // Lead-time window check (only applies to date-anchored rules; 'immediate' shows right away)
  const startDaysBefore = Number(chCfg?.startDaysBefore ?? 0);
  if (type !== 'security' && anchor !== 'immediate' && anchorDate !== null && startDaysBefore > 0 && daysUntilAnchor > startDaysBefore) {
    return { eligible: false, isNearTerm, daysUntilAnchor, anchorDate, inQuietHours, reason: 'too_early' };
  }

  return { eligible: true, isNearTerm, daysUntilAnchor, anchorDate, inQuietHours, reason: 'ok' };
}



export function canSendWithCooldown(ledger, key, { isNearTerm = false, appSettings = DEFAULT_APP_SETTINGS, nowMs = Date.now() } = {}) {
  if (!key) return { allowed: true, reason: 'ok', count: 0, nextAllowedAt: null };
  const entry = ledger?.entries?.[key];
  if (!entry) return { allowed: true, reason: 'ok', count: 0, nextAllowedAt: null };
  const count = Number(entry.count || 0);
  const cooldownDays = Number(isNearTerm
    ? (appSettings?.notifNearTermCooldownDays ?? DEFAULT_APP_SETTINGS.notifNearTermCooldownDays ?? 2)
    : (appSettings?.notifFarTermCooldownDays ?? DEFAULT_APP_SETTINGS.notifFarTermCooldownDays ?? 7));
  const lastMs = entry.lastSentAt ? Date.parse(entry.lastSentAt) : 0;
  if (lastMs && nowMs - lastMs < cooldownDays * 86400000) {
    return {
      allowed: false,
      reason: 'cooldown',
      count,
      nextAllowedAt: new Date(lastMs + cooldownDays * 86400000).toISOString(),
    };
  }
  return { allowed: true, reason: 'ok', count, nextAllowedAt: null };
}

export function recordLedgerDispatch(ledger, key, nowIso = new Date().toISOString()) {
  if (!ledger || !key) return;
  if (!ledger.entries || typeof ledger.entries !== 'object') ledger.entries = {};
  const prev = ledger.entries[key];
  ledger.entries[key] = {
    lastSentAt: nowIso,
    count: Number(prev?.count || 0) + 1,
  };
}



export function hashPushEndpoint(endpoint) {
  return crypto.createHash('sha256').update(String(endpoint || '')).digest('hex').slice(0, 24);
}



export function buildVapidSubject(appSettings) {
  const coordList = String(appSettings?.coordinatorNotifyEmails || '').split(/[,;\s]+/).find((e) => e.includes('@'));
  if (coordList) return `mailto:${coordList}`;
  const pubUrl = String(appSettings?.publicBaseUrl || '').trim();
  if (/^https:\/\//i.test(pubUrl)) return pubUrl;
  return 'mailto:admin@troop402.org';
}

export function buildComplianceFooterForMember(displayName, compliance) {
  if (!compliance || typeof compliance !== 'object') return { text: '', html: '' };
  const items = [];
  if (compliance.bsa?.status === 'expired' || compliance.bsa?.status === 'missing') {
    items.push(`BSA registration ${compliance.bsa.status}${compliance.bsa.expiresAt ? ` (${compliance.bsa.expiresAt})` : ''}`);
  }
  if (compliance.medical?.overall === 'expired' || compliance.medical?.overall === 'missing') {
    items.push(`Medical Forms A/B ${compliance.medical.overall}`);
  }
  if (compliance.training?.syt?.status === 'expired' || compliance.training?.syt?.status === 'missing') {
    items.push(`SYT training ${compliance.training.syt.status}`);
  }
  if (compliance.training?.ab506?.status === 'expired' || compliance.training?.ab506?.status === 'missing') {
    items.push(`CA AB-506 training ${compliance.training.ab506.status}`);
  }
  if (compliance.training?.liveScan?.status === 'expired' || compliance.training?.liveScan?.status === 'missing') {
    items.push(`DOJ Live Scan ${compliance.training.liveScan.status}`);
  }
  if (!items.length) return { text: '', html: '' };
  const label = displayName ? `Items needing attention for ${displayName}:` : 'Items needing attention:';
  return {
    text: `\n---\n${label}\n${items.map((x) => `- ${x}`).join('\n')}\n`,
    html: `<div style="margin-top:16px;padding:10px 12px;border-radius:8px;background:#fffbeb;border:1px solid #fde68a;font-size:13px;color:#92400e;"><strong>${escapeHtml(label)}</strong><ul style="margin:6px 0 0 18px;padding:0;">${items.map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul></div>`,
  };
}



export function parseNotifAllowlistEntries(raw) {
  return String(raw || '')
    .split(/[,;\s\n]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}



export function resolveDigestSectionForType(type) {
  if (['travel_plan', 'signup_deadline', 'departure_day'].includes(type)) return 'events';
  if (['carpool_shortfall', 'ride_assignment', 'rider_moved', 'driver_conflict', 'seat_request', 'logistics_change'].includes(type)) return 'driving';
  if (type === 'compliance') return 'compliance';
  return 'updates';
}

export function createNotificationEngine({
  storage,
  secretsVault,
  notifier,
  cache,
  isTestEnvironment = false,
  getAppSettings,
  getCachedAppSettings,
  getActiveSessionSecret,
  readMemberProfiles,
  getMemberProfileEntry,
  getRosterData,
  fetchUpcomingEvents,
}) {
  async function readDispatchLedger() {
    try {
      const doc = await storage.readJson(DISPATCH_LEDGER_PATH);
      if (doc && typeof doc === 'object') {
        return {
          entries: (doc.entries && typeof doc.entries === 'object') ? doc.entries : {},
          lastSweepAt: doc.lastSweepAt || null,
          lastDigestAt: doc.lastDigestAt || null,
          lastDigestDatePT: doc.lastDigestDatePT || null,
          lastSweepSummary: doc.lastSweepSummary || null,
        };
      }
    } catch {}
    return { entries: {}, lastSweepAt: null, lastDigestAt: null, lastDigestDatePT: null, lastSweepSummary: null };
  }

  async function writeDispatchLedger(doc) {
    const cutoffMs = Date.now() - 180 * 86400000;
    let saved = null;
    await storage.updateJson(
      DISPATCH_LEDGER_PATH,
      (latest) => {
        const mergedEntries = {
          ...((latest?.entries && typeof latest.entries === 'object') ? latest.entries : {}),
          ...((doc?.entries && typeof doc.entries === 'object') ? doc.entries : {}),
        };
        for (const [k, v] of Object.entries(mergedEntries)) {
          const ts = v?.lastSentAt ? Date.parse(v.lastSentAt) : 0;
          if (ts && ts < cutoffMs) delete mergedEntries[k];
        }
        saved = {
          entries: mergedEntries,
          lastSweepAt: doc?.lastSweepAt || latest?.lastSweepAt || null,
          lastDigestAt: doc?.lastDigestAt || latest?.lastDigestAt || null,
          lastDigestDatePT: doc?.lastDigestDatePT || latest?.lastDigestDatePT || null,
          lastSweepSummary: doc?.lastSweepSummary || latest?.lastSweepSummary || null,
          updatedAt: new Date().toISOString(),
        };
        return saved;
      },
      'notifications: update dispatch ledger',
    );
    return saved || doc;
  }



  function getUnsubscribeSecret() {
    return String(getActiveSessionSecret() || 'troop-notif-fallback');
  }

  function createUnsubscribeToken({ memberId = '', email = '', displayName = '' } = {}) {
    const payload = {
      kind: 'unsub',
      memberId: String(memberId || '').trim(),
      email: String(email || '').trim().toLowerCase(),
      displayName: String(displayName || '').trim().slice(0, 120),
      iat: Math.floor(Date.now() / 1000),
    };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', getUnsubscribeSecret()).update(encoded).digest('base64url');
    return `${encoded}.${sig}`;
  }

  function verifyUnsubscribeToken(token) {
    if (!token || typeof token !== 'string' || !token.includes('.')) return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [encoded, sig] = parts;
    const expected = crypto.createHmac('sha256', getUnsubscribeSecret()).update(encoded).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
      const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
      if (!parsed || parsed.kind !== 'unsub' || (!parsed.memberId && !parsed.email)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  async function appendNotificationAudit(entry) {
    try {
      await storage.appendAuditEntry(NOTIF_AUDIT_KEY, {
        eventId: 'notifications',
        entryType: 'notification_pref',
        timestamp: new Date().toISOString(),
        ...entry,
      });
    } catch {
      // Never break user flow on audit write failure
    }
  }

  async function readPushSubscriptions() {
    try {
      const data = await storage.readJson(PUSH_SUBSCRIPTIONS_PATH);
      return (data && typeof data === 'object' && Array.isArray(data.items)) ? data : { items: [], updatedAt: null };
    } catch {
      return { items: [], updatedAt: null };
    }
  }

  async function writePushSubscriptions(doc) {
    const payload = { items: Array.isArray(doc?.items) ? doc.items : [], updatedAt: new Date().toISOString() };
    await storage.writeJson(PUSH_SUBSCRIPTIONS_PATH, payload);
    return payload;
  }



  let cachedVapidKeys = null;
  async function getOrCreateVapidKeys() {
    if (cachedVapidKeys && cachedVapidKeys.publicKey && cachedVapidKeys.privateKey) {
      return cachedVapidKeys;
    }
    const envPub = String(process.env.VAPID_PUBLIC_KEY || '').trim();
    const envPriv = String(process.env.VAPID_PRIVATE_KEY || '').trim();
    if (envPub && envPriv) {
      cachedVapidKeys = { publicKey: envPub, privateKey: envPriv };
      return cachedVapidKeys;
    }

    let savedPub = '';
    let legacySaved = null;
    try {
      legacySaved = await storage.readJson(VAPID_KEYS_PATH);
      if (legacySaved && legacySaved.publicKey) {
        savedPub = String(legacySaved.publicKey).trim();
      }
    } catch {}

    // Preferred: encrypted private key in secretsVault paired with public key in VAPID_KEYS_PATH
    if (secretsVault.hasMasterKey()) {
      try {
        const dec = await secretsVault.getAllDecryptedSecrets({ forceRefresh: false });
        const vaultPriv = String(dec?.secrets?.vapidPrivateKey || '').trim();
        if (savedPub && vaultPriv) {
          // Strip legacy plaintext privateKey if still lingering on disk
          if (legacySaved?.privateKey) {
            await storage.writeJson(VAPID_KEYS_PATH, {
              publicKey: savedPub,
              migratedToVaultAt: new Date().toISOString(),
            }, 'security: remove plaintext VAPID private key after vault migration').catch(() => {});
          }
          cachedVapidKeys = { publicKey: savedPub, privateKey: vaultPriv };
          return cachedVapidKeys;
        }
        // Auto-migrate legacy plaintext privateKey into encrypted secretsVault
        if (savedPub && legacySaved?.privateKey) {
          const priv = String(legacySaved.privateKey).trim();
          await secretsVault.saveSecrets(
            { vapidPrivateKey: priv },
            { actor: { userId: 'system', displayName: 'System Migration' } },
          );
          await storage.writeJson(VAPID_KEYS_PATH, {
            publicKey: savedPub,
            migratedToVaultAt: new Date().toISOString(),
          }, 'security: migrate VAPID private key to encrypted vault').catch(() => {});
          cachedVapidKeys = { publicKey: savedPub, privateKey: priv };
          return cachedVapidKeys;
        }
      } catch {}
    } else if (savedPub && legacySaved?.privateKey) {
      cachedVapidKeys = { publicKey: savedPub, privateKey: String(legacySaved.privateKey).trim() };
      return cachedVapidKeys;
    }

    const generated = webpush.generateVAPIDKeys();
    cachedVapidKeys = generated;
    if (secretsVault.hasMasterKey()) {
      await secretsVault.saveSecrets(
        { vapidPrivateKey: generated.privateKey },
        { actor: { userId: 'system', displayName: 'System' } },
      ).catch(() => {});
      await storage.writeJson(VAPID_KEYS_PATH, {
        publicKey: generated.publicKey,
        createdAt: new Date().toISOString(),
      }, 'config: store VAPID public key').catch(() => {});
    } else {
      await storage.writeJson(VAPID_KEYS_PATH, { ...generated, createdAt: new Date().toISOString() }).catch(() => {});
    }
    return generated;
  }



  function buildUnsubscribeHeadersAndFooter({ memberId = '', email = '', displayName = '', req = null, appSettings = DEFAULT_APP_SETTINGS } = {}) {
    const token = createUnsubscribeToken({ memberId, email, displayName });
    const baseUrl = getRequestBaseUrl(req, appSettings) || 'https://app.troop402.org';
    const unsubUrl = `${baseUrl.replace(/\/$/, '')}/unsubscribe?token=${encodeURIComponent(token)}`;
    const oneClickUrl = `${baseUrl.replace(/\/$/, '')}/api/notifications/unsubscribe?token=${encodeURIComponent(token)}`;
    return {
      token,
      unsubscribeUrl: unsubUrl,
      headers: {
        'List-Unsubscribe': `<${oneClickUrl}>, <${unsubUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
      textFooter: `\n---\nStop receiving non-security troop emails: ${unsubUrl}\n`,
      htmlFooter: `<div style="margin-top:16px;padding-top:10px;border-top:1px solid #e2e8f0;font-size:12px;color:#64748b;">To stop receiving non-security troop emails, <a href="${escapeHtml(unsubUrl)}" style="color:#475569;text-decoration:underline;">unsubscribe here</a>. Security login codes will still be sent.</div>`,
    };
  }

  async function sendWebPushToUser({ memberId = '', userId = '', title, body, url = '/', tag = '', renotify = false, resolveTags = [] } = {}) {
    const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
    const subDoc = await readPushSubscriptions();
    const targets = subDoc.items.filter((s) => (
      (memberId && s.memberId && String(s.memberId) === String(memberId))
      || (userId && s.userId && String(s.userId).toLowerCase() === String(userId).toLowerCase())
    ));
    if (!targets.length) return { sent: 0, failed: 0, removed: 0, hasSubscription: false };

    const keys = await getOrCreateVapidKeys();
    webpush.setVapidDetails(buildVapidSubject(appSettings), keys.publicKey, keys.privateKey);
    const payload = JSON.stringify({
      title: String(title || 'Troop Data'),
      body: String(body || ''),
      url: String(url || '/'),
      tag: String(tag || ''),
      renotify: Boolean(renotify),
      resolveTags: Array.isArray(resolveTags) ? resolveTags : [],
      collapseThreshold: clampIntSetting(appSettings?.notifPushCollapseThreshold, 3, 1, 10),
      icon: '/icons/icon-192.png',
      badge: '/icons/favicon-32x32.png',
      ts: Date.now(),
    });

    let sent = 0;
    let failed = 0;
    const deadIds = new Set();
    const errors = [];
    for (const sub of targets) {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: sub.keys },
          payload,
          { TTL: 86400, urgency: 'high' },
        );
        sent += 1;
      } catch (err) {
        const status = err?.statusCode || err?.status || null;
        const msg = String(err?.body || err?.message || err || 'Push failed').slice(0, 180);
        if (status === 404 || status === 410) {
          deadIds.add(sub.id);
          console.warn(`[WebPush] Removing expired subscription ${sub.id} (HTTP ${status})`);
        } else {
          failed += 1;
          errors.push({ id: sub.id, status, message: msg });
          console.warn(`[WebPush] Send failed for ${sub.id} (HTTP ${status || 'err'}): ${msg}`);
        }
      }
    }
    if (deadIds.size > 0) {
      await writePushSubscriptions({ items: subDoc.items.filter((s) => !deadIds.has(s.id)) });
    }
    return {
      sent,
      failed,
      removed: deadIds.size,
      hasSubscription: true,
      ...(errors.length ? { errors, lastError: errors[0].status ? `HTTP ${errors[0].status}: ${errors[0].message}` : errors[0].message } : {}),
    };
  }

  async function queueDigestItem(item) {
    try {
      await storage.updateJson(
        DIGEST_QUEUE_PATH,
        (latest) => {
          const items = Array.isArray(latest?.items) ? [...latest.items] : [];
          items.push({ ...item, queuedAt: new Date().toISOString() });
          return { items: items.slice(-500), updatedAt: new Date().toISOString() };
        },
        'notifications: queue digest item',
      );
    } catch {}
  }



  function applyDevEmailGuard({ to, subject, text, html, threadKey }) {
    if (isProductionRuntime()) return null;
    if (threadKey === 'otp') return null; // Never break sign-in OTP codes in dev
    const settings = (typeof getCachedAppSettings === "function" ? getCachedAppSettings() : null) || DEFAULT_APP_SETTINGS;
    const allowEntries = parseNotifAllowlistEntries(settings.devNotifAllowlist);
    const ownerEmail = getOwnerEmail();
    const allowedSet = new Set(allowEntries.length ? allowEntries : (ownerEmail ? [ownerEmail] : []));

    const allowedTo = [];
    const blockedTo = [];
    for (const addr of to) {
      const norm = String(addr || '').trim().toLowerCase();
      if (norm && allowedSet.has(norm)) allowedTo.push(addr);
      else if (norm) blockedTo.push(addr);
    }
    if (blockedTo.length === 0) return null;

    if (settings.devNotifRedirectToOwner && ownerEmail) {
      const mergedTo = Array.from(new Set([...allowedTo, ownerEmail]));
      const note = `Originally addressed to: ${blockedTo.join(', ')}`;
      return {
        to: mergedTo,
        subject: String(subject || '').startsWith('[DEV]') ? subject : `[DEV] ${subject || ''}`,
        text: `[DEV REDIRECT — ${note}]\n\n${text || ''}`,
        html: `<div style="margin-bottom:12px;padding:8px 10px;border-radius:6px;background:#fef3c7;border:1px solid #fcd34d;font-size:12px;color:#92400e;"><strong>DEV REDIRECT:</strong> ${escapeHtml(note)}</div>${html || ''}`,
      };
    }
    if (allowedTo.length === 0) {
      return { skip: true, reason: `Dev audience guardrail skipped ${blockedTo.join(', ')} (not on Dev Tester Allowlist).` };
    }
    return { to: allowedTo };
  }

  function isRecipientInRolloutScope(recipient, appSettings) {
    const email = String(recipient?.email || '').trim().toLowerCase();
    const memberId = String(recipient?.memberId || recipient?.twhMemberId || '').trim().toLowerCase();
    const userId = String(recipient?.userId || '').trim().toLowerCase();

    // In non-production environments, enforce the dedicated Dev Tester Allowlist
    // (never risk hitting all_members even if prod settings are copied/synced).
    if (!isProductionRuntime()) {
      const devEntries = parseNotifAllowlistEntries(appSettings?.devNotifAllowlist);
      if (devEntries.length > 0) {
        return devEntries.some((e) => (email && e === email) || (memberId && e === memberId) || (userId && e === userId));
      }
      if (recipient?.isAdmin) return true;
      const ownerEmail = getOwnerEmail();
      return Boolean(ownerEmail && email && email === ownerEmail);
    }

    const scope = appSettings?.notifRolloutScope || 'admins_coordinators';
    if (scope === 'all_members') return true;
    if (scope === 'allowlist') {
      const entries = parseNotifAllowlistEntries(appSettings?.notifRolloutAllowlist);
      return entries.some((e) => (email && e === email) || (memberId && e === memberId) || (userId && e === userId));
    }
    if (scope === 'admins_only') {
      if (recipient?.isAdmin) return true;
      const ownerEmail = getOwnerEmail();
      return Boolean(ownerEmail && email && email === ownerEmail);
    }
    // admins_coordinators: allow if explicitly flagged coordinator/admin OR matches coordinatorNotifyEmails
    if (recipient?.isCoordinatorOrAdmin) return true;
    const coordEmails = String(appSettings?.coordinatorNotifyEmails || '')
      .split(/[,;\s]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    return Boolean(email && coordEmails.includes(email));
  }

  async function notifyRiderAssignmentDiff({
    eventId,
    eventTitle = '',
    eventStartDate = null,
    driverName = '',
    beforeRiders = [],
    afterRiders = [],
    actor = {},
    req = null,
  } = {}) {
    const summary = cache.rosterSummary;
    const crossRef = summary?.crossRef || { scoutToParents: new Map() };
    const normKey = (name) => normalizeFullName(String(name || '').trim());
    const beforeMap = new Map();
    for (const r of (Array.isArray(beforeRiders) ? beforeRiders : [])) {
      const k = normKey(r);
      if (k && !beforeMap.has(k)) beforeMap.set(k, String(r).trim());
    }
    const afterMap = new Map();
    for (const r of (Array.isArray(afterRiders) ? afterRiders : [])) {
      const k = normKey(r);
      if (k && !afterMap.has(k)) afterMap.set(k, String(r).trim());
    }
    const added = [...afterMap.entries()].filter(([k]) => !beforeMap.has(k)).map(([, v]) => v);
    const removed = [...beforeMap.entries()].filter(([k]) => !afterMap.has(k)).map(([, v]) => v);
    if (!added.length && !removed.length) return;

    const evLabel = eventTitle || `Event #${eventId}`;
    const drvDisp = toDisplayName(driverName) || driverName || 'Driver';
    const actorUserId = String(actor?.userId || '').toLowerCase();

    const notifyForScout = async (scoutRaw, type, verb) => {
      const sRec = resolveRosterMemberByIdentity(summary, { name: scoutRaw });
      const sDisp = sRec?.displayName || toDisplayName(scoutRaw) || scoutRaw;
      const parentSet = new Map();
      for (const v of getNameVariations(sRec?.name || scoutRaw)) {
        const hits = crossRef.scoutToParents?.get(v) || [];
        for (const p of hits) {
          if (!p) continue;
          const pKey = String(p.memberId || p.twhMemberId || p.email || p.name || '').toLowerCase();
          if (pKey && !parentSet.has(pKey)) parentSet.set(pKey, p);
        }
      }
      for (const parent of parentSet.values()) {
        if (actorUserId && parent.userId && String(parent.userId).toLowerCase() === actorUserId) continue;
        await dispatchNotification({
          type,
          eventId: String(eventId),
          eventStartDate,
          recipient: {
            memberId: parent.memberId || '',
            twhMemberId: parent.twhMemberId || '',
            userId: parent.userId || '',
            name: parent.name || '',
            displayName: parent.displayName || toDisplayName(parent.name || ''),
            email: parent.email || '',
          },
          title: type === 'ride_assignment'
            ? `Ride Assigned: ${sDisp}`
            : `Carpool Update: ${sDisp}`,
          body: `${sDisp} was ${verb} ${drvDisp}'s car for ${evLabel}.`,
          url: `/carpool?id=${encodeURIComponent(eventId)}`,
          tag: `${type}:${eventId}:${sRec?.twhMemberId || sRec?.memberId || normKey(scoutRaw)}`,
          skipCooldown: true,
          req,
        }).catch(() => {});
      }
    };

    for (const s of added) await notifyForScout(s, 'ride_assignment', 'added to');
    for (const s of removed) await notifyForScout(s, 'rider_moved', 'removed from');
  }



  function buildUnifiedDigestEmail({
    recipient = {},
    items = [],
    compliance = null,
    appSettings = DEFAULT_APP_SETTINGS,
    req = null,
  } = {}) {
    const branding = getAppBranding(appSettings);
    const baseUrl = (getRequestBaseUrl(req, appSettings) || appSettings?.publicBaseUrl || 'https://app.troop402.org').replace(/\/$/, '');
    const toFullUrl = (u) => {
      const raw = String(u || '/').trim() || '/';
      return /^https?:\/\//i.test(raw) ? raw : `${baseUrl}${raw.startsWith('/') ? '' : '/'}${raw}`;
    };
    const sections = {
      events: [],
      driving: [],
      updates: [],
    };
    let wantCompFooter = false;
    for (const it of (Array.isArray(items) ? items : [])) {
      const rule = resolveNotificationRule(it.type || 'announcement', appSettings);
      if (rule.email?.includeComplianceFooter || rule.includeComplianceFooter) wantCompFooter = true;
      const sec = it.section || resolveDigestSectionForType(it.type);
      if (sec === 'events') sections.events.push(it);
      else if (sec === 'driving') sections.driving.push(it);
      else if (sec !== 'compliance') sections.updates.push(it);
    }
    const compFooter = (wantCompFooter || items.some((x) => x.type === 'compliance')) && compliance
      ? buildComplianceFooterForMember(recipient.displayName || recipient.name || '', compliance)
      : { text: '', html: '' };
    const unsub = buildUnsubscribeHeadersAndFooter({
      memberId: recipient.memberId || '',
      email: recipient.email || '',
      displayName: recipient.displayName || recipient.name || '',
      req,
      appSettings,
    });

    const sectionDefs = [
      ['events', '📅 Upcoming Events & Travel Plans'],
      ['driving', '🚗 Driving & Carpool Alerts'],
      ['updates', '📢 Troop Updates'],
    ];

    const htmlSections = [];
    const textSections = [];
    for (const [key, heading] of sectionDefs) {
      const list = sections[key];
      if (!list.length) continue;
      htmlSections.push(`
        <div style="margin:14px 0 0;">
          <h3 style="margin:0 0 8px;font-size:15px;color:#1e3a8a;border-bottom:1px solid #e2e8f0;padding-bottom:4px;">${escapeHtml(heading)}</h3>
          ${list.map((it) => {
            const link = toFullUrl(it.url);
            return `<div style="padding:8px 10px;margin:0 0 8px;border-radius:8px;background:#f8fafc;border:1px solid #e2e8f0;">
              <div style="font-weight:700;color:#0f172a;font-size:14px;">${escapeHtml(it.title || it.eventTitle || 'Update')}</div>
              <div style="color:#334155;font-size:13px;margin-top:2px;">${escapeHtml(it.body || it.summary || '')}</div>
              <div style="margin-top:5px;"><a href="${escapeHtml(link)}" style="font-size:12px;font-weight:700;color:#2563eb;text-decoration:none;">Open in App &rarr;</a></div>
            </div>`;
          }).join('')}
        </div>
      `);
      textSections.push(`${heading}\n${list.map((it) => `- ${it.title || it.eventTitle || 'Update'}: ${it.body || it.summary || ''} (${toFullUrl(it.url)})`).join('\n')}`);
    }

    const totalCount = sections.events.length + sections.driving.length + sections.updates.length;
    const subject = `[${branding.displayName}] ${totalCount > 0 ? `${totalCount} Troop Update${totalCount === 1 ? '' : 's'}` : 'Troop Digest Summary'}`;
    const greeting = recipient.displayName ? `Hi ${recipient.displayName},` : 'Hello,';
    const html = `
      <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;line-height:1.5;max-width:580px;">
        <h2 style="margin:0 0 6px;color:#0f172a;font-size:19px;">${escapeHtml(branding.displayName)} Digest</h2>
        <p style="margin:0 0 10px;color:#475569;font-size:14px;">${escapeHtml(greeting)} Here is a summary of your unresolved carpool, event, and readiness items.</p>
        ${htmlSections.join('') || '<p style="color:#64748b;font-size:13px;">No new unresolved event alerts right now.</p>'}
        ${compFooter.html}
        <p style="margin:16px 0 0;"><a href="${escapeHtml(baseUrl)}/" style="display:inline-block;padding:8px 14px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:700;font-size:13px;">Open ${escapeHtml(branding.displayName)}</a></p>
        ${unsub.htmlFooter}
      </div>
    `.trim();
    const text = [
      `${branding.displayName} Digest`,
      '',
      greeting,
      '',
      textSections.join('\n\n') || 'No new unresolved event alerts right now.',
      compFooter.text || '',
      `\nOpen app: ${baseUrl}/`,
      unsub.textFooter || '',
    ].filter(Boolean).join('\n');

    return { subject, html, text, headers: unsub.headers, sectionCounts: { events: sections.events.length, driving: sections.driving.length, updates: sections.updates.length, hasCompliance: Boolean(compFooter.text) } };
  }

  async function runNotificationSweep({
    source = 'opportunistic',
    dryRun = false,
    forceEarlyDigest = false,
    actor = null,
    req = null,
    now = new Date(),
  } = {}) {
    const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
    // Cold-start hydration for zero-cron scale-to-zero containers: run roster, events, and storage reads concurrently
    const needRoster = !isTestEnvironment && !cache.rosterSummary;
    const needEvents = !isTestEnvironment && (!Array.isArray(cache.events) || cache.events.length === 0);
    const [, , digestDoc, profilesDoc, ledger] = await Promise.all([
      needRoster ? getRosterData(false).catch(() => null) : Promise.resolve(null),
      needEvents ? fetchUpcomingEvents({ forceRefresh: false }).catch(() => null) : Promise.resolve(null),
      storage.readJson(DIGEST_QUEUE_PATH).catch(() => ({ items: [] })),
      readMemberProfiles().catch(() => ({ members: {} })),
      readDispatchLedger(),
    ]);
    const policies = appSettings.notifTypePolicies || DEFAULT_APP_SETTINGS.notifTypePolicies;
    const nearTermDays = Number(appSettings.notifNearTermDays || DEFAULT_APP_SETTINGS.notifNearTermDays || 14);
    const pastCutoffDays = Number(appSettings.notifPastEventCutoffDays ?? DEFAULT_APP_SETTINGS.notifPastEventCutoffDays ?? 3);
    const nowDate = now instanceof Date ? now : new Date(now);
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const ptClock = getZonedHourMinute(nowDate, DEFAULT_TROOP_TIMEZONE);
    const digestTargetMin = parseHhMmToMinutes(appSettings.notifDigestTime || '05:00', 5 * 60);

    // Determine dynamic lookahead from all configured per-channel startDaysBefore (removes hardcoded 45d cap)
    let maxLookaheadDays = 90;
    for (const key of Object.keys(policies)) {
      const r = resolveNotificationRule(key, appSettings);
      maxLookaheadDays = Math.max(
        maxLookaheadDays,
        Number(r.inApp?.startDaysBefore || 0),
        Number(r.push?.startDaysBefore || 0),
        Number(r.email?.startDaysBefore || 0),
      );
    }

    const events = Array.isArray(cache.events) ? cache.events : [];
    const summary = cache.rosterSummary;
    const crossRef = summary?.crossRef || { scoutToParents: new Map() };
    const previewItems = [];
    const scheduledRecipients = new Map(); // recipientKey -> { recipient, items: [], ledgerKeys: [] }
    const pushTargets = [];

    const addRecipientItem = (recip, item, ledgerKey, { canDigest = false, canPush = false } = {}) => {
      const rKey = String(recip.memberId || recip.email || recip.userId || '').trim().toLowerCase();
      if (!rKey) return;
      if (canDigest) {
        if (!scheduledRecipients.has(rKey)) {
          scheduledRecipients.set(rKey, { recipient: recip, items: [], ledgerKeys: [] });
        }
        const bucket = scheduledRecipients.get(rKey);
        if (!bucket.items.some((x) => x.dedupeId === item.dedupeId)) {
          bucket.items.push(item);
          if (ledgerKey) bucket.ledgerKeys.push(ledgerKey);
        }
      }
      if (canPush) {
        pushTargets.push({ recipient: recip, item, ledgerKey });
      }
    };

    const evLogisticsCache = new Map();
    const formatEvLogisticsSuffix = async (evId, cachedObj) => {
      try {
        if (!evLogisticsCache.has(evId)) {
          const st = await storage.getEventState(evId).catch(() => null);
          const log = normalizeEventLogistics(st?.logistics || cachedObj?.logistics || {}, appSettings.defaultGasCostPerMile);
          const bits = [];
          if (log.expectedMiles !== null) bits.push(`${log.expectedMiles} mi`);
          if (log.computedGasCost !== null) bits.push(`~$${log.computedGasCost.toFixed(2)} gas`);
          if (log.gearRequirements?.length) bits.push(`Gear: ${log.gearRequirements.join(', ')}`);
          if (log.driverDeadline) bits.push(`Driver deadline: ${log.driverDeadline}`);
          evLogisticsCache.set(evId, bits.length ? ` (${bits.join(' • ')})` : '');
        }
        return evLogisticsCache.get(evId) || '';
      } catch { return ''; }
    };

    for (const ev of events) {
      const evDt = parseEventDate(ev.start) || (ev.start && Number.isFinite(Date.parse(String(ev.start))) ? new Date(String(ev.start)) : null);
      if (!evDt) continue;
      const daysUntilStart = (evDt.getTime() - nowMs) / 86400000;
      if (daysUntilStart < -(pastCutoffDays + 1) || daysUntilStart > maxLookaheadDays) continue;
      const evId = String(ev.id);
      const evTitle = ev.title || `Event #${evId}`;
      const evEnd = ev.end || ev.start || null;
      const evDeadline = ev.signupDeadline || null;
      const cached = cache.carpoolByEventId.get(evId)?.data || null;
      const logisticsSuffix = cached ? await formatEvLogisticsSuffix(evId, cached) : '';

      // 1. carpool_shortfall (coordinators)
      if (cached) {
        const stats = cached.stats || {};
        if ((stats.unassignedScoutsCount || 0) > 0 && (stats.seatBalance ?? 0) < 0) {
          const r = resolveNotificationRule('carpool_shortfall', appSettings);
          const inAppElig = evaluateNotificationEligibility({ type: 'carpool_shortfall', rule: r, appSettings, eventStartDate: ev.start, eventEndDate: evEnd, signupDeadlineDate: evDeadline, now: nowDate, channel: 'inApp' });
          const pushElig = evaluateNotificationEligibility({ type: 'carpool_shortfall', rule: r, appSettings, eventStartDate: ev.start, eventEndDate: evEnd, signupDeadlineDate: evDeadline, now: nowDate, channel: 'push' });
          const emailElig = evaluateNotificationEligibility({ type: 'carpool_shortfall', rule: r, appSettings, eventStartDate: ev.start, eventEndDate: evEnd, signupDeadlineDate: evDeadline, now: nowDate, channel: 'email' });
          if (inAppElig.eligible || pushElig.eligible || emailElig.eligible) {
            const itemSummary = `Shortfall of ${Math.abs(stats.seatBalance)} seat(s) (${stats.unassignedScoutsCount} scout(s) waiting)${logisticsSuffix}`;
            const intervalLabel = Number(appSettings.notifDigestIntervalDays ?? 2) === 0 ? 'off' : `every ${appSettings.notifDigestIntervalDays ?? 2}d`;
            previewItems.push({
              type: 'carpool_shortfall',
              eventId: evId,
              eventTitle: evTitle,
              mode: r.mode,
              urgent: Boolean(r.urgent),
              daysUntilAnchor: Math.round((emailElig.daysUntilAnchor ?? pushElig.daysUntilAnchor ?? inAppElig.daysUntilAnchor ?? daysUntilStart) * 10) / 10,
              channelEligibility: { inApp: inAppElig.eligible, push: pushElig.eligible, email: emailElig.eligible },
              timing: (emailElig.isNearTerm || pushElig.isNearTerm)
                ? `Near-term (≤${nearTermDays}d) — ${r.push?.mode === 'digest_near' || r.email?.mode === 'digest_near' ? 'Immediate' : `Digest (${intervalLabel})`}`
                : (pushElig.eligible || emailElig.eligible ? `Included in ${appSettings.notifDigestTime} PT digest (${intervalLabel})` : `In-App only until ${Math.max(r.push?.startDaysBefore || 0, r.email?.startDaysBefore || 0)}d before event`),
              summary: itemSummary,
            });
            if (!dryRun && (emailElig.eligible || pushElig.eligible)) {
              const coordEmails = String(appSettings.coordinatorNotifyEmails || '').split(/[,;\s]+/).map((s) => s.trim()).filter((s) => s.includes('@'));
              for (const em of coordEmails) {
                const lKey = `${em.toLowerCase()}:carpool_shortfall:${evId}`;
                const cd = canSendWithCooldown(ledger, lKey, { isNearTerm: emailElig.isNearTerm || pushElig.isNearTerm, appSettings, nowMs });
                const wantDigestNow = emailElig.eligible && (r.email.mode === 'digest' || r.email.mode === 'immediate' || r.email.mode === 'digest_near');
                const wantPushNow = cd.allowed && pushElig.eligible && (r.push.mode === 'immediate' || (r.push.mode === 'digest_near' && pushElig.isNearTerm));
                addRecipientItem(
                  { email: em, isCoordinatorOrAdmin: true, displayName: 'Coordinator' },
                  { dedupeId: `shortfall:${evId}`, type: 'carpool_shortfall', section: 'driving', eventId: evId, title: `Carpool Shortfall: ${evTitle}`, body: itemSummary, url: `/coordinator?id=${encodeURIComponent(evId)}` },
                  lKey,
                  { canDigest: wantDigestNow, canPush: wantPushNow },
                );
              }
            }
          }
        }

        // 2. travel_plan (parents of unanswered attending scouts)
        const unanswered = (cached.scouts || []).filter((s) => s.attending !== 'N' && !s.assignedDriverTo && !s.assignedDriverFrom && !s.travelPlan?.answered);
        if (unanswered.length > 0) {
          const r = resolveNotificationRule('travel_plan', appSettings);
          const inAppElig = evaluateNotificationEligibility({ type: 'travel_plan', rule: r, appSettings, eventStartDate: ev.start, eventEndDate: evEnd, signupDeadlineDate: evDeadline, now: nowDate, channel: 'inApp' });
          const pushElig = evaluateNotificationEligibility({ type: 'travel_plan', rule: r, appSettings, eventStartDate: ev.start, eventEndDate: evEnd, signupDeadlineDate: evDeadline, now: nowDate, channel: 'push' });
          const emailElig = evaluateNotificationEligibility({ type: 'travel_plan', rule: r, appSettings, eventStartDate: ev.start, eventEndDate: evEnd, signupDeadlineDate: evDeadline, now: nowDate, channel: 'email' });
          if (inAppElig.eligible || pushElig.eligible || emailElig.eligible) {
            const intervalLabel = Number(appSettings.notifDigestIntervalDays ?? 2) === 0 ? 'off' : `every ${appSettings.notifDigestIntervalDays ?? 2}d`;
            previewItems.push({
              type: 'travel_plan',
              eventId: evId,
              eventTitle: evTitle,
              mode: r.mode,
              urgent: Boolean(r.urgent),
              daysUntilAnchor: Math.round((emailElig.daysUntilAnchor ?? pushElig.daysUntilAnchor ?? inAppElig.daysUntilAnchor ?? daysUntilStart) * 10) / 10,
              channelEligibility: { inApp: inAppElig.eligible, push: pushElig.eligible, email: emailElig.eligible },
              timing: (pushElig.eligible || emailElig.eligible)
                ? `${appSettings.notifDigestTime} PT digest (${intervalLabel})`
                : `In-App only until ${Math.max(r.push?.startDaysBefore || 0, r.email?.startDaysBefore || 0)}d before event`,
              summary: `${unanswered.length} attending scout(s) without a travel plan${logisticsSuffix}`,
            });
            if (!dryRun && (emailElig.eligible || pushElig.eligible)) {
              for (const sc of unanswered) {
                const sName = sc.originalName || sc.name || '';
                const sDisp = sc.displayName || toDisplayName(sName);
                for (const v of getNameVariations(sName)) {
                  const parents = crossRef.scoutToParents?.get(v) || [];
                  for (const p of parents) {
                    if (!p) continue;
                    const lKey = `${String(p.memberId || p.email || '').toLowerCase()}:travel_plan:${evId}`;
                    const cd = canSendWithCooldown(ledger, lKey, { isNearTerm: emailElig.isNearTerm || pushElig.isNearTerm, appSettings, nowMs });
                    const wantPushNow = cd.allowed && pushElig.eligible && (r.push.mode === 'immediate' || (r.push.mode === 'digest_near' && pushElig.isNearTerm));
                    const wantDigestNow = emailElig.eligible && r.email.mode !== 'off' && r.email.mode !== 'footer_only';
                    addRecipientItem(
                      { memberId: p.memberId || '', twhMemberId: p.twhMemberId || '', userId: p.userId || '', name: p.name || '', displayName: p.displayName || toDisplayName(p.name || ''), email: p.email || '' },
                      { dedupeId: `travel:${evId}:${sName}`, type: 'travel_plan', section: 'events', eventId: evId, title: `Travel Plan Needed: ${sDisp} (${evTitle})`, body: `Let coordinators know if ${sDisp} needs a carpool seat or has their own ride.${logisticsSuffix}`, url: `/carpool?id=${encodeURIComponent(evId)}` },
                      lKey,
                      { canDigest: wantDigestNow, canPush: wantPushNow },
                    );
                  }
                  if (parents.length > 0) break;
                }
              }
            }
          }
        }

        // 3. departure_day (drivers + riders' parents within departure window)
        const depRule = resolveNotificationRule('departure_day', appSettings);
        const depPushElig = evaluateNotificationEligibility({ type: 'departure_day', rule: depRule, appSettings, eventStartDate: ev.start, eventEndDate: evEnd, now: nowDate, channel: 'push' });
        const depEmailElig = evaluateNotificationEligibility({ type: 'departure_day', rule: depRule, appSettings, eventStartDate: ev.start, eventEndDate: evEnd, now: nowDate, channel: 'email' });
        if ((depPushElig.eligible || depEmailElig.eligible) && Array.isArray(cached.drivers) && cached.drivers.length > 0) {
          previewItems.push({
            type: 'departure_day',
            eventId: evId,
            eventTitle: evTitle,
            mode: depRule.mode,
            urgent: Boolean(depRule.urgent),
            daysUntilAnchor: Math.round((depPushElig.daysUntilAnchor ?? daysUntilStart) * 10) / 10,
            channelEligibility: { inApp: depRule.inApp?.enabled !== false, push: depPushElig.eligible, email: depEmailElig.eligible },
            timing: 'Departure-day heads-up',
            summary: `${cached.drivers.length} driver(s) scheduled to depart`,
          });
          if (!dryRun) {
            for (const drv of cached.drivers) {
              const dRec = resolveRosterMemberByIdentity(summary, { memberId: drv.memberId, twhMemberId: drv.twhMemberId, name: drv.name });
              const lKey = `${String(dRec?.memberId || dRec?.email || drv.name || '').toLowerCase()}:departure_day:${evId}`;
              const cd = canSendWithCooldown(ledger, lKey, { isNearTerm: true, appSettings, nowMs });
              if (!cd.allowed) continue;
              addRecipientItem(
                { memberId: dRec?.memberId || drv.memberId || '', twhMemberId: dRec?.twhMemberId || drv.twhMemberId || '', userId: dRec?.userId || '', name: dRec?.name || drv.name, displayName: dRec?.displayName || toDisplayName(drv.name), email: dRec?.email || '' },
                { dedupeId: `depart:${evId}:${drv.name}`, type: 'departure_day', section: 'events', eventId: evId, title: `Departure Heads-Up: ${evTitle}`, body: `Event departs soon. Check your carpool roster in the app.`, url: `/driver?id=${encodeURIComponent(evId)}` },
                lKey,
                { canDigest: depEmailElig.eligible && depRule.email.mode !== 'off', canPush: depPushElig.eligible && depRule.push.mode !== 'off' },
              );
            }
          }
        }
      }

      // 4. signup_deadline (events with an explicit TWH signup deadline)
      if (evDeadline) {
        const dlRule = resolveNotificationRule('signup_deadline', appSettings);
        const dlInApp = evaluateNotificationEligibility({ type: 'signup_deadline', rule: dlRule, appSettings, eventStartDate: ev.start, eventEndDate: evEnd, signupDeadlineDate: evDeadline, now: nowDate, channel: 'inApp' });
        const dlPush = evaluateNotificationEligibility({ type: 'signup_deadline', rule: dlRule, appSettings, eventStartDate: ev.start, eventEndDate: evEnd, signupDeadlineDate: evDeadline, now: nowDate, channel: 'push' });
        const dlEmail = evaluateNotificationEligibility({ type: 'signup_deadline', rule: dlRule, appSettings, eventStartDate: ev.start, eventEndDate: evEnd, signupDeadlineDate: evDeadline, now: nowDate, channel: 'email' });
        if (dlInApp.eligible || dlPush.eligible || dlEmail.eligible) {
          previewItems.push({
            type: 'signup_deadline',
            eventId: evId,
            eventTitle: evTitle,
            mode: dlRule.mode,
            urgent: Boolean(dlRule.urgent),
            daysUntilAnchor: Math.round((dlEmail.daysUntilAnchor ?? dlPush.daysUntilAnchor ?? dlInApp.daysUntilAnchor ?? 0) * 10) / 10,
            channelEligibility: { inApp: dlInApp.eligible, push: dlPush.eligible, email: dlEmail.eligible },
            timing: `Sign-up deadline: ${evDeadline}`,
            summary: `Sign-up closes ${evDeadline}`,
          });
          if (!dryRun && (dlEmail.eligible || dlPush.eligible)) {
            const coordEmails = String(appSettings.coordinatorNotifyEmails || '').split(/[,;\s]+/).map((s) => s.trim()).filter((s) => s.includes('@'));
            for (const em of coordEmails) {
              const lKey = `${em.toLowerCase()}:signup_deadline:${evId}`;
              const cd = canSendWithCooldown(ledger, lKey, { isNearTerm: dlEmail.isNearTerm || dlPush.isNearTerm, appSettings, nowMs });
              if (!cd.allowed) continue;
              addRecipientItem(
                { email: em, isCoordinatorOrAdmin: true, displayName: 'Coordinator' },
                { dedupeId: `deadline:${evId}`, type: 'signup_deadline', section: 'events', eventId: evId, title: `Sign-Up Deadline Approaching: ${evTitle}`, body: `TWH sign-up closes ${evDeadline}.`, url: `/carpool?id=${encodeURIComponent(evId)}` },
                lKey,
                { canDigest: dlEmail.eligible && dlRule.email.mode !== 'off', canPush: dlPush.eligible && (dlRule.push.mode === 'immediate' || (dlRule.push.mode === 'digest_near' && dlPush.isNearTerm)) },
              );
            }
          }
        }
      }
    }

    // Fold in explicitly queued digest items (e.g., quiet-hours holds or announcements)
    const queuedDigestItems = Array.isArray(digestDoc?.items) ? digestDoc.items : [];
    if (!dryRun) {
      for (const q of queuedDigestItems) {
        addRecipientItem(
          { memberId: q.memberId || '', email: q.email || '', displayName: q.displayName || '' },
          { dedupeId: q.dedupeId || `q:${q.type}:${q.eventId || ''}:${q.title}`, type: q.type || 'announcement', section: q.section || resolveDigestSectionForType(q.type), eventId: q.eventId || null, title: q.title || 'Update', body: q.body || '', url: q.url || '/' },
          null,
          { canDigest: true, canPush: false },
        );
      }
    }

    const optOutCount = Object.values(profilesDoc.members || {}).filter((m) => Boolean(m?.notificationPrefs?.emailOptOut)).length;
    const digestIntervalDays = Number(appSettings.notifDigestIntervalDays ?? DEFAULT_APP_SETTINGS.notifDigestIntervalDays ?? 2);
    const digestScheduleLabel = digestIntervalDays === 0 ? 'off' : (digestIntervalDays === 7 ? 'weekly' : `every ${digestIntervalDays}d`);
    const runnerStatus = {
      lastSweepAt: ledger.lastSweepAt || null,
      lastDigestAt: ledger.lastDigestAt || null,
      lastDigestDatePT: ledger.lastDigestDatePT || null,
      nextDigestTimePT: `${appSettings.notifDigestTime || '06:00'} PT (${digestScheduleLabel})`,
      quietHoursPT: appSettings.notifQuietHoursEnabled ? `${appSettings.notifQuietHoursStart || '22:00'}–${appSettings.notifQuietHoursEnd || '06:00'} PT` : 'Off',
      sweepCheckMinutes: Number(appSettings.notifSweepCheckMinutes || 15),
      maxLookaheadDays,
      lastSweepSummary: ledger.lastSweepSummary || null,
    };

    if (dryRun) {
      return {
        digestTime: appSettings.notifDigestTime || '06:00',
        digestIntervalDays,
        digestCadence: digestScheduleLabel,
        nearTermDays,
        adoptionPreset: appSettings.notifAdoptionPreset || 'conservative',
        rolloutScope: appSettings.notifRolloutScope || 'admins_coordinators',
        optOutCount,
        queuedDigestCount: queuedDigestItems.length,
        dueCount: previewItems.length,
        items: previewItems,
        queuedDigestItems: queuedDigestItems.slice(-20).reverse(),
        runnerStatus,
      };
    }

    const lastDigestMs = ledger.lastDigestAt ? Date.parse(ledger.lastDigestAt) : 0;
    const minIntervalMs = Math.max(1, digestIntervalDays) * 86400000 - 3600000; // 1h grace so daily/2d runs hit the exact target morning slot
    const intervalElapsed = !lastDigestMs || (nowMs - lastDigestMs >= minIntervalMs);
    const weeklyOk = digestIntervalDays !== 7 || ptClock.dayOfWeek === Number(appSettings.notifWeeklyDigestDay || 0);
    const digestDueNow = Boolean(
      forceEarlyDigest
      || (digestIntervalDays > 0 && weeklyOk && intervalElapsed && ptClock.minutesSinceMidnight >= digestTargetMin && ledger.lastDigestDatePT !== ptClock.ymd),
    );

    let pushesSent = 0;
    let digestsSent = 0;
    let itemsSent = 0;
    const inQuiet = isWithinQuietHoursPT(appSettings, nowDate);

    // Send immediate/near-term Push alerts (unless quiet hours apply to non-urgent alerts)
    if (!isTestEnvironment) {
      for (const pt of pushTargets) {
        const rule = resolveNotificationRule(pt.item.type, appSettings);
        if (inQuiet && !rule.urgent && !forceEarlyDigest) continue;
        if (!isRecipientInRolloutScope(pt.recipient, appSettings)) continue;
        const pRes = await sendWebPushToUser({
          memberId: pt.recipient.memberId || '',
          userId: pt.recipient.userId || '',
          title: pt.item.title,
          body: pt.item.body,
          url: pt.item.url,
          tag: `${pt.item.type}:${pt.item.eventId || 'gen'}`,
          renotify: Boolean(rule.urgent),
        }).catch(() => ({ sent: 0 }));
        if (pRes?.sent > 0) {
          pushesSent += pRes.sent;
          if (pt.ledgerKey) recordLedgerDispatch(ledger, pt.ledgerKey, nowIso);
        }
      }
    }

    // Send unified multi-section HTML digest emails when digest is due (or forced early)
    if (digestDueNow) {
      for (const bucket of scheduledRecipients.values()) {
        const recip = bucket.recipient;
        if (!recip.email || !bucket.items.length) continue;
        const prof = getMemberProfileEntry(profilesDoc, recip);
        if (prof?.notificationPrefs?.emailOptOut) continue;
        if (!isRecipientInRolloutScope(recip, appSettings)) continue;
        const rMember = resolveRosterMemberByIdentity(summary, recip);
        const comp = rMember
          ? evaluateMemberCompliance(rMember, {
            adultTrainingInfo: rMember.isAdult ? resolveAdultTrainingInfo(cache.adultTrainingMap || new Map(), rMember.name) : null,
            targetDate: nowDate,
            annualMedFormDeadline: appSettings.annualMedFormDeadline,
          })
          : null;
        const built = buildUnifiedDigestEmail({ recipient: recip, items: bucket.items, compliance: comp, appSettings, req });
        const sendRes = await notifier.sendEmail({
          to: [recip.email],
          subject: built.subject,
          text: built.text,
          html: built.html,
          headers: built.headers,
        }).catch(() => ({ delivered: false }));
        if (sendRes?.delivered) {
          digestsSent += 1;
          itemsSent += bucket.items.length;
          for (const lKey of bucket.ledgerKeys) recordLedgerDispatch(ledger, lKey, nowIso);
        }
      }
      if (queuedDigestItems.length > 0) {
        await storage.writeJson(DIGEST_QUEUE_PATH, { items: [], updatedAt: nowIso }).catch(() => {});
      }
      ledger.lastDigestAt = nowIso;
      ledger.lastDigestDatePT = ptClock.ymd;
    }

    ledger.lastSweepAt = nowIso;
    ledger.lastSweepSummary = `${source}: digestDue=${digestDueNow}, digestsSent=${digestsSent}, items=${itemsSent}, pushes=${pushesSent}`;
    await writeDispatchLedger(ledger).catch(() => {});

    if (digestsSent > 0 || pushesSent > 0 || forceEarlyDigest) {
      await appendNotificationAudit({
        action: forceEarlyDigest ? 'admin_early_digest' : 'scheduled_notification_sweep',
        source,
        actor: actor ? { userId: actor.userId || null, displayName: actor.displayName || actor.name || 'Coordinator' } : null,
        summary: `${source === 'admin_early_digest' ? `${actor?.displayName || 'Admin'} sent early digest` : 'Notification sweep'} (${digestsSent} digest email(s), ${itemsSent} item(s), ${pushesSent} push alert(s))`,
      });
    }

    return {
      ok: true,
      digestDueNow,
      digestsSent,
      sentCount: digestsSent,
      itemCount: itemsSent,
      pushesSent,
      queuedDigestCount: digestDueNow ? 0 : queuedDigestItems.length,
      runnerStatus,
    };
  }

  async function buildNotificationPreviewData(appSettings) {
    return runNotificationSweep({ source: 'preview', dryRun: true, appSettings });
  }

  async function dispatchNotification({
    type = 'announcement',
    recipient = {},
    title = '',
    body = '',
    url = '/',
    tag = '',
    eventId = null,
    eventStartDate = null,
    eventEndDate = null,
    signupDeadlineDate = null,
    section = '',
    customHtml = '',
    customText = '',
    threadKey = '',
    threadTopic = '',
    compliance = null,
    req = null,
    suppressEmail = false,
    suppressPush = false,
    forceEmail = false,
    skipCooldown = false,
    skipQuietHours = false,
  } = {}) {
    const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
    const rule = resolveNotificationRule(type, appSettings);
    const policy = rule.mode || 'digest_only';
    const profilesDoc = await readMemberProfiles().catch(() => ({ members: {} }));
    const profile = getMemberProfileEntry(profilesDoc, {
      memberId: recipient.memberId,
      twhMemberId: recipient.twhMemberId,
      userId: recipient.userId,
      name: recipient.name,
    });
    const emailOptOut = Boolean(profile?.notificationPrefs?.emailOptOut);
    const isSecurity = type === 'security';
    const outcome = {
      type,
      policy,
      enabled: Boolean(rule.enabled),
      urgent: Boolean(rule.urgent),
      isNearTerm: true,
      emailOptOut,
      skippedRollout: false,
      skippedCooldown: false,
      heldForQuietHours: false,
      push: null,
      email: null,
      digestQueued: false,
      sms: { skipped: true, reason: 'Phase 4 SMS adapter stub' },
    };
    if (!isSecurity && rule.enabled === false) {
      return outcome;
    }
    if (!isSecurity && !recipient.bypassRollout && !isRecipientInRolloutScope(recipient, appSettings)) {
      outcome.skippedRollout = true;
      return outcome;
    }

    const pushElig = isSecurity
      ? { eligible: false, isNearTerm: true, inQuietHours: false, reason: 'security_email_only' }
      : evaluateNotificationEligibility({ type, rule, appSettings, eventStartDate, eventEndDate, signupDeadlineDate, channel: 'push' });
    const emailElig = isSecurity
      ? { eligible: true, isNearTerm: true, inQuietHours: false, reason: 'ok' }
      : evaluateNotificationEligibility({ type, rule, appSettings, eventStartDate, eventEndDate, signupDeadlineDate, channel: 'email' });
    const isNearTerm = emailElig.isNearTerm && pushElig.isNearTerm;
    outcome.isNearTerm = isNearTerm;

    const ledgerKey = eventId ? `${String(recipient.memberId || recipient.email || recipient.userId || '').toLowerCase()}:${type}:${eventId}` : '';
    if (!isSecurity && !skipCooldown && !recipient.bypassRollout && ledgerKey) {
      const ledger = await readDispatchLedger();
      const cd = canSendWithCooldown(ledger, ledgerKey, { isNearTerm, appSettings });
      if (!cd.allowed) {
        outcome.skippedCooldown = true;
        outcome.cooldownReason = cd.reason;
        outcome.nextAllowedAt = cd.nextAllowedAt;
        return outcome;
      }
    }

    const pushMode = rule.push?.mode || 'off';
    const emailMode = rule.email?.mode || 'off';
    const wantPush = !suppressPush && !isSecurity && pushElig.eligible && (
      pushMode === 'immediate'
      || (pushMode === 'digest_near' && pushElig.isNearTerm)
    );
    const wantEmailRaw = forceEmail || isSecurity || (emailElig.eligible && (
      emailMode === 'immediate'
      || (emailMode === 'digest_near' && emailElig.isNearTerm)
    ));
    const wantDigest = !isSecurity && emailElig.eligible && (
      emailMode === 'digest'
      || (emailMode === 'digest_near' && !emailElig.isNearTerm)
      || (pushMode === 'digest' && !wantPush)
    );

    const inQuiet = !isSecurity && !rule.urgent && !skipQuietHours && isWithinQuietHoursPT(appSettings);
    if (inQuiet && (wantPush || wantEmailRaw)) {
      outcome.heldForQuietHours = true;
      if (!emailOptOut) {
        await queueDigestItem({
          type,
          section: section || resolveDigestSectionForType(type),
          eventId: eventId || null,
          memberId: recipient.memberId || '',
          email: recipient.email || '',
          displayName: recipient.displayName || recipient.name || '',
          title,
          body,
          url,
          heldForQuietHours: true,
        });
        outcome.digestQueued = true;
      }
      return outcome;
    }

    let pushSucceeded = false;
    if (wantPush && !isTestEnvironment) {
      outcome.push = await sendWebPushToUser({
        memberId: recipient.memberId || '',
        userId: recipient.userId || '',
        title,
        body,
        url,
        tag: tag || `${type}:${recipient.memberId || ''}`,
        renotify: Boolean(rule.urgent || policy === 'always_all'),
      }).catch((err) => ({
        sent: 0,
        failed: 1,
        removed: 0,
        hasSubscription: false,
        lastError: String(err?.message || err || 'Push dispatch failed').slice(0, 180),
      }));
      pushSucceeded = Boolean(outcome.push?.sent > 0);
    } else if (wantPush) {
      outcome.push = { sent: 0, skipped: true, reason: 'test' };
    }

    const emailFallbackNeeded = !isSecurity && emailElig.eligible && emailMode === 'fallback' && !pushSucceeded;
    const shouldSendEmail = !suppressEmail && recipient.email && (isSecurity || (!emailOptOut && (wantEmailRaw || emailFallbackNeeded)));

    if (shouldSendEmail) {
      const useCompFooter = !isSecurity && (rule.email?.includeComplianceFooter !== false && rule.includeComplianceFooter !== false) && compliance;
      const compFooter = useCompFooter ? buildComplianceFooterForMember(recipient.displayName || recipient.name, compliance) : { text: '', html: '' };
      const unsub = isSecurity
        ? { headers: {}, textFooter: '', htmlFooter: '' }
        : buildUnsubscribeHeadersAndFooter({ memberId: recipient.memberId || '', email: recipient.email, displayName: recipient.displayName || recipient.name || '', req, appSettings });
      const baseUrl = getRequestBaseUrl(req, appSettings) || 'https://app.troop402.org';
      const fullLink = /^https?:\/\//i.test(url) ? url : `${baseUrl.replace(/\/$/, '')}${url.startsWith('/') ? '' : '/'}${url}`;
      const emailText = customText ? `${customText}${compFooter.text}${unsub.textFooter}` : `${body}\n\nOpen: ${fullLink}${compFooter.text}${unsub.textFooter}`;
      const emailHtml = customHtml
        ? `${customHtml}${compFooter.html}${unsub.htmlFooter}`
        : `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;line-height:1.5;max-width:540px;"><h2 style="margin:0 0 8px;color:#1e3a8a;">${escapeHtml(title)}</h2><p style="margin:0 0 12px;">${escapeHtml(body)}</p><p style="margin:0 0 12px;"><a href="${escapeHtml(fullLink)}" style="display:inline-block;padding:8px 14px;background:#2563eb;color:#fff;text-decoration:none;border-radius:8px;font-weight:700;">Open in App</a></p>${compFooter.html}${unsub.htmlFooter}</div>`;
      outcome.email = await notifier.sendEmail({
        to: [recipient.email],
        subject: `[${getAppBranding(appSettings).displayName}] ${title}`,
        text: emailText,
        html: emailHtml,
        ...(threadKey ? { threadKey } : {}),
        ...(threadTopic ? { threadTopic } : {}),
        headers: unsub.headers,
      });
    } else if (wantDigest && !emailOptOut) {
      await queueDigestItem({
        type,
        section: section || resolveDigestSectionForType(type),
        eventId: eventId || null,
        memberId: recipient.memberId || '',
        email: recipient.email || '',
        displayName: recipient.displayName || recipient.name || '',
        title,
        body,
        url,
      });
      outcome.digestQueued = true;
    }

    if (ledgerKey && !isSecurity && !skipCooldown && !recipient.bypassRollout && (pushSucceeded || outcome.email?.delivered)) {
      const ledger = await readDispatchLedger();
      recordLedgerDispatch(ledger, ledgerKey, new Date().toISOString());
      await writeDispatchLedger(ledger).catch(() => {});
    }

    return outcome;
  }

  return {
    readDispatchLedger,
    writeDispatchLedger,
    createUnsubscribeToken,
    verifyUnsubscribeToken,
    buildUnsubscribeHeadersAndFooter,
    appendNotificationAudit,
    readPushSubscriptions,
    writePushSubscriptions,
    getOrCreateVapidKeys,
    sendWebPushToUser,
    queueDigestItem,
    applyDevEmailGuard,
    isRecipientInRolloutScope,
    notifyRiderAssignmentDiff,
    buildUnifiedDigestEmail,
    runNotificationSweep,
    buildNotificationPreviewData,
    dispatchNotification,
  };
}
