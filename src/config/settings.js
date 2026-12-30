import {
  ENV_ENC_PREFIX,
  getRawMasterKey,
  inspectEncryptedEnvVar,
  maskEmail,
} from '../../secrets-vault.js';

export const DEFAULT_SESSION_MAX_AGE_DAYS = process.env.SESSION_MAX_AGE_DAYS !== undefined
  ? Math.max(1, parseFloat(process.env.SESSION_MAX_AGE_DAYS) || 90)
  : 90;

export function isProductionRuntime(env = process.env) {
  return String(env?.NODE_ENV || '').trim().toLowerCase() === 'production'
    || Boolean(env?.K_SERVICE || env?.RENDER);
}

export function getOwnerEmail(env = process.env) {
  const raw = String(env?.OWNER_EMAIL || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw) ? raw : '';
}

export function clampIntSetting(val, fallback, min, max) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

export function clampFloatSetting(val, fallback, min, max, decimals = 2) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.max(min, Math.min(max, n));
  const factor = 10 ** decimals;
  return Math.round(clamped * factor) / factor;
}

export function normalizeGaMeasurementId(raw) {
  const s = String(raw || '').trim().toUpperCase().slice(0, 32);
  if (!s) return '';
  return /^G-[A-Z0-9]{4,24}$/.test(s) ? s : '';
}

export function normalizeIsoTimestampOrNull(raw) {
  if (!raw) return null;
  const s = String(raw).trim().slice(0, 64);
  if (!s) return null;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function normalizePublicBaseUrl(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '').slice(0, 300);
  if (!s) return '';
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

export function normalizeSubdomainRedirects(raw) {
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item || '').trim()).filter(Boolean).join('\n').slice(0, 2000);
  }
  return String(raw || '').trim().slice(0, 2000);
}

export function normalizeHostValue(rawHost) {
  const first = String(rawHost || '').split(',')[0].trim().toLowerCase();
  if (!first || /[\s/\\@#?]/.test(first)) return { host: '', hostname: '' };
  const portStripped = first.replace(/:(80|443)$/, '');
  try {
    const parsed = new URL(`https://${portStripped}`);
    if (parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.username || parsed.password) {
      return { host: '', hostname: '' };
    }
    const hostname = parsed.hostname.toLowerCase();
    const port = parsed.port && parsed.port !== '80' && parsed.port !== '443' ? `:${parsed.port}` : '';
    return { host: `${hostname}${port}`, hostname };
  } catch {
    return { host: '', hostname: '' };
  }
}

export function isLocalHostname(hostname) {
  const clean = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return !clean
    || clean === 'localhost'
    || clean === '127.0.0.1'
    || clean === '::1'
    || clean === '0.0.0.0'
    || clean.endsWith('.localhost')
    || clean.endsWith('.local');
}

export function parseSubdomainRedirectRules(raw, targetUrl = null) {
  const rules = new Map();
  const text = normalizeSubdomainRedirects(raw);
  if (!text) return rules;

  let parentDomain = '';
  if (targetUrl && targetUrl.hostname) {
    const parts = targetUrl.hostname.toLowerCase().split('.').filter(Boolean);
    parentDomain = parts.length >= 3 ? parts.slice(1).join('.') : targetUrl.hostname.toLowerCase();
  }
  const targetNorm = targetUrl ? normalizeHostValue(targetUrl.host) : { host: '' };

  for (const rawLine of text.split(/[\n,;]+/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^(.+?)\s*(?:=>|->|=)\s*(.+)$/);
    if (!match) continue;

    let hostPart = match[1].trim().toLowerCase();
    const destPart = match[2].trim();
    if (!hostPart || !destPart) continue;
    if (!hostPart.includes('.') && parentDomain) {
      hostPart = `${hostPart}.${parentDomain}`;
    }

    const hostNorm = normalizeHostValue(hostPart);
    if (!hostNorm.host || (targetNorm.host && hostNorm.host === targetNorm.host)) continue;

    const isRootRel = /^\/(?!\/)/.test(destPart);
    let isAbsolute = false;
    if (!isRootRel) {
      try {
        const parsedDest = new URL(destPart);
        if (parsedDest.protocol !== 'http:' && parsedDest.protocol !== 'https:') continue;
        isAbsolute = true;
      } catch {
        continue;
      }
    }

    rules.set(hostNorm.host, { target: destPart, isAbsolute });
  }
  return rules;
}

export function normalizeAnnualMedFormDeadline(raw) {
  const s = String(raw || '').trim().slice(0, 16);
  if (!s) return '';
  if (/^(0?[1-9]|1[0-2])-(0?[1-9]|[12]\d|3[01])$/.test(s)) {
    const [m, d] = s.split('-').map((n) => String(parseInt(n, 10)).padStart(2, '0'));
    return `${m}-${d}`;
  }
  if (/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(s)) {
    return s;
  }
  return '';
}

export const DEFAULT_APP_SETTINGS = {
  organizationName: '',
  appName: '',
  publicBaseUrl: '',
  subdomainRedirects: '',
  annualMedFormDeadline: '',
  defaultGasCostPerMile: 0.35,
  eventHorizonDays: 180,
  pastEventGraceDays: 3,
  defaultDepartureLocation: 'Scout Cabin',
  coordinatorNotifyEmails: '',
  notifyOwnerOnAdminEmails: false,
  eventsCacheTtlMinutes: 120,
  rosterCacheTtlHours: 24,
  adultTrainingCacheTtlMinutes: 720,
  eventFormWarmupTtlMinutes: 3,
  twhSessionTtlMinutes: 20,
  clientAutoRefreshMinutes: 5,
  futureParticipationMenuItemId: 59976,
  twhTroopUrl: '',
  twhUsername: '',
  twhCommentImportEnabled: true,
  twhCommentWritebackEnabled: true,
  emailProvider: 'auto',
  emailFrom: '',
  smtpHost: '',
  smtpPort: 0,
  smtpSecure: 'auto',
  smtpUser: '',
  carpoolExcludeLocations: 'CABIN',
  carpoolExcludeEventTypes: 'Information Only, Holiday',
  sessionMaxAgeDays: DEFAULT_SESSION_MAX_AGE_DAYS,
  setupCompletedAt: null,
  // Analytics (Opt-in GA4, disabled by default) & Diagnostic Error Logging
  analyticsEnabled: false,
  gaMeasurementId: '',
  analyticsSendUserId: true,
  diagLoggingEnabled: true,
  diagLogLevel: 'info',
  diagVerboseUntil: null,
  diagRetentionDays: 30,
  diagFlushIntervalMinutes: 10,
  diagAdminAlertLevel: 'critical',
  diagAlertCooldownHours: 6,
  // Notification & PWA Policy Settings
  notifPromptCooldownDays: 7,
  notifNearTermDays: 14,
  notifDefaultDeadlineDaysBefore: 14,
  notifDefaultInAppStartDays: 90,
  notifDefaultPushStartDays: 90,
  notifDefaultEmailStartDays: 60,
  notifFarTermCooldownDays: 7,
  notifNearTermCooldownDays: 2,
  notifDigestIntervalDays: 2,
  notifDigestCadence: 'daily',
  notifDigestTime: '06:00',
  notifWeeklyDigestDay: 0,
  notifQuietHoursEnabled: true,
  notifQuietHoursStart: '22:00',
  notifQuietHoursEnd: '06:00',
  notifSweepCheckMinutes: 15,
  notifComplianceCooldownDays: 14,
  notifPushCollapseThreshold: 3,
  notifPastEventCutoffDays: 3,
  notifAdoptionPreset: 'conservative',
  notifRolloutScope: 'admins_coordinators',
  notifRolloutAllowlist: '',
  devNotifAllowlist: '',
  devNotifRedirectToOwner: false,
  notifTypePolicies: {
    security: {
      enabled: true, mode: 'always_email', anchor: 'immediate', stopAfterDays: null, urgent: true, includeComplianceFooter: false,
      inApp: { enabled: false, startDaysBefore: 0, dismissable: false },
      push: { enabled: false, startDaysBefore: 0, mode: 'off' },
      email: { enabled: true, startDaysBefore: 0, mode: 'immediate', includeComplianceFooter: false },
      sms: { enabled: false, startDaysBefore: 0, mode: 'off' },
    },
    ride_assignment: {
      enabled: true, mode: 'always_all', anchor: 'immediate', stopAfterDays: null, urgent: true, includeComplianceFooter: true,
      inApp: { enabled: true, startDaysBefore: 0, dismissable: true },
      push: { enabled: true, startDaysBefore: 0, mode: 'immediate' },
      email: { enabled: true, startDaysBefore: 0, mode: 'immediate', includeComplianceFooter: true },
      sms: { enabled: false, startDaysBefore: 0, mode: 'off' },
    },
    rider_moved: {
      enabled: true, mode: 'always_all', anchor: 'immediate', stopAfterDays: null, urgent: true, includeComplianceFooter: true,
      inApp: { enabled: true, startDaysBefore: 0, dismissable: true },
      push: { enabled: true, startDaysBefore: 0, mode: 'immediate' },
      email: { enabled: true, startDaysBefore: 0, mode: 'immediate', includeComplianceFooter: true },
      sms: { enabled: false, startDaysBefore: 0, mode: 'off' },
    },
    driver_conflict: {
      enabled: true, mode: 'always_all', anchor: 'immediate', stopAfterDays: 0, urgent: true, includeComplianceFooter: true,
      inApp: { enabled: true, startDaysBefore: 0, dismissable: false },
      push: { enabled: true, startDaysBefore: 0, mode: 'immediate' },
      email: { enabled: true, startDaysBefore: 0, mode: 'immediate', includeComplianceFooter: true },
      sms: { enabled: false, startDaysBefore: 0, mode: 'off' },
    },
    seat_request: {
      enabled: true, mode: 'push_first', anchor: 'immediate', stopAfterDays: 0, urgent: true, includeComplianceFooter: true,
      inApp: { enabled: true, startDaysBefore: 0, dismissable: false },
      push: { enabled: true, startDaysBefore: 0, mode: 'immediate' },
      email: { enabled: true, startDaysBefore: 0, mode: 'fallback', includeComplianceFooter: true },
      sms: { enabled: false, startDaysBefore: 0, mode: 'off' },
    },
    travel_plan: {
      enabled: true, mode: 'daily_digest', anchor: 'event_start', stopAfterDays: 0, urgent: false, includeComplianceFooter: true,
      inApp: { enabled: true, startDaysBefore: 90, dismissable: false },
      push: { enabled: true, startDaysBefore: 90, mode: 'immediate' },
      email: { enabled: true, startDaysBefore: 60, mode: 'digest', includeComplianceFooter: true },
      sms: { enabled: false, startDaysBefore: 14, mode: 'off' },
    },
    departure_day: {
      enabled: true, mode: 'push_only', anchor: 'event_start', stopAfterDays: 0, urgent: true, includeComplianceFooter: true,
      inApp: { enabled: true, startDaysBefore: 1, dismissable: true },
      push: { enabled: true, startDaysBefore: 1, mode: 'immediate' },
      email: { enabled: false, startDaysBefore: 1, mode: 'off', includeComplianceFooter: true },
      sms: { enabled: false, startDaysBefore: 1, mode: 'off' },
    },
    signup_deadline: {
      enabled: true, mode: 'push_first', anchor: 'signup_deadline', stopAfterDays: 0, urgent: false, includeComplianceFooter: true,
      inApp: { enabled: true, startDaysBefore: 21, dismissable: false },
      push: { enabled: true, startDaysBefore: 21, mode: 'immediate' },
      email: { enabled: true, startDaysBefore: 14, mode: 'digest', includeComplianceFooter: true },
      sms: { enabled: false, startDaysBefore: 7, mode: 'off' },
    },
    carpool_shortfall: {
      enabled: true, mode: 'digest_near', anchor: 'event_start', stopAfterDays: 0, urgent: false, includeComplianceFooter: true,
      inApp: { enabled: true, startDaysBefore: 90, dismissable: false },
      push: { enabled: true, startDaysBefore: 90, mode: 'immediate' },
      email: { enabled: true, startDaysBefore: 60, mode: 'digest_near', includeComplianceFooter: true },
      sms: { enabled: false, startDaysBefore: 14, mode: 'off' },
    },
    logistics_change: {
      enabled: false, mode: 'digest_near', anchor: 'event_start', stopAfterDays: 0, urgent: false, includeComplianceFooter: true,
      inApp: { enabled: false, startDaysBefore: 90, dismissable: true },
      push: { enabled: false, startDaysBefore: 90, mode: 'off' },
      email: { enabled: false, startDaysBefore: 60, mode: 'off', includeComplianceFooter: true },
      sms: { enabled: false, startDaysBefore: 14, mode: 'off' },
    },
    compliance: {
      enabled: true, mode: 'footer_and_manual', anchor: 'immediate', stopAfterDays: null, urgent: false, includeComplianceFooter: true,
      inApp: { enabled: true, startDaysBefore: 0, dismissable: false },
      push: { enabled: true, startDaysBefore: 0, mode: 'immediate' },
      email: { enabled: true, startDaysBefore: 0, mode: 'footer_only', includeComplianceFooter: true },
      sms: { enabled: false, startDaysBefore: 0, mode: 'off' },
    },
    venmo: {
      enabled: true, mode: 'banner_only', anchor: 'immediate', stopAfterDays: 30, urgent: false, includeComplianceFooter: true,
      inApp: { enabled: true, startDaysBefore: 0, dismissable: true },
      push: { enabled: true, startDaysBefore: 0, mode: 'immediate' },
      email: { enabled: false, startDaysBefore: 0, mode: 'off', includeComplianceFooter: true },
      sms: { enabled: false, startDaysBefore: 0, mode: 'off' },
    },
    announcement: {
      enabled: true, mode: 'digest_only', anchor: 'immediate', stopAfterDays: null, urgent: false, includeComplianceFooter: true,
      inApp: { enabled: true, startDaysBefore: 0, dismissable: false },
      push: { enabled: true, startDaysBefore: 0, mode: 'immediate' },
      email: { enabled: true, startDaysBefore: 0, mode: 'digest', includeComplianceFooter: true },
      sms: { enabled: false, startDaysBefore: 0, mode: 'off' },
    },
  },
};

export function resolveCanonicalRedirect(req, settings = DEFAULT_APP_SETTINGS, env = process.env) {
  if (!isProductionRuntime(env)) return null;
  if (String(env?.DISABLE_CANONICAL_REDIRECT || '').trim().toLowerCase() === 'true') return null;

  const method = String(req?.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return null;

  const reqPath = String(req?.path || req?.originalUrl || req?.url || '/').split('?')[0];
  if (reqPath === '/healthz' || reqPath === '/api/health') return null;

  const targetBase = normalizePublicBaseUrl(settings?.publicBaseUrl || '');
  if (!targetBase) return null;

  let targetUrl;
  try {
    targetUrl = new URL(targetBase);
  } catch {
    return null;
  }
  const targetNorm = normalizeHostValue(targetUrl.host);
  if (!targetNorm.host || isLocalHostname(targetNorm.hostname)) return null;

  const rawIncomingHost = req?.headers?.['x-forwarded-host']
    || req?.headers?.host
    || (typeof req?.get === 'function' ? req.get('host') : '')
    || '';
  const incoming = normalizeHostValue(rawIncomingHost);
  if (!incoming.host || isLocalHostname(incoming.hostname)) return null;

  const rawOriginal = String(req?.originalUrl || req?.url || '/').trim() || '/';
  let safeOriginal = rawOriginal.startsWith('/') ? rawOriginal.replace(/^\/+/, '/') : `/${rawOriginal}`;
  if (/^[a-z][a-z0-9+.-]*:/i.test(safeOriginal)) safeOriginal = '/';

  let inUrl;
  try {
    inUrl = new URL(safeOriginal, 'https://placeholder.invalid');
  } catch {
    return null;
  }

  const fwdProto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const rules = parseSubdomainRedirectRules(settings?.subdomainRedirects || '', targetUrl);
  const rule = rules.get(incoming.host) || rules.get(incoming.hostname);

  let candidateUrl = null;
  if (rule && inUrl.pathname === '/') {
    const destUrl = rule.isAbsolute ? new URL(rule.target) : new URL(rule.target, targetUrl.origin);
    for (const [k, v] of inUrl.searchParams.entries()) {
      if (!destUrl.searchParams.has(k)) destUrl.searchParams.append(k, v);
    }
    candidateUrl = destUrl;
  } else if (incoming.host !== targetNorm.host) {
    candidateUrl = new URL(`${inUrl.pathname}${inUrl.search}`, targetUrl.origin);
  } else if (targetUrl.protocol === 'https:' && fwdProto === 'http') {
    candidateUrl = new URL(`${inUrl.pathname}${inUrl.search}`, targetUrl.origin);
  }

  if (!candidateUrl) return null;

  const destNorm = normalizeHostValue(candidateUrl.host);
  const inProto = fwdProto || (req?.secure ? 'https' : (req?.protocol ? String(req.protocol).toLowerCase() : ''));
  if (
    destNorm.host === incoming.host
    && (!inProto || candidateUrl.protocol === `${inProto}:`)
    && `${candidateUrl.pathname}${candidateUrl.search}` === `${inUrl.pathname}${inUrl.search}`
  ) {
    return null;
  }

  return candidateUrl.toString();
}

export function getAppBranding(settings = DEFAULT_APP_SETTINGS) {
  const s = (settings && typeof settings === 'object') ? settings : DEFAULT_APP_SETTINGS;
  const organizationName = String(s.organizationName || '').trim().slice(0, 80);
  const appName = String(s.appName || '').trim().slice(0, 80);
  const displayName = appName || (organizationName ? `${organizationName} Data` : 'Troop Data');
  const shortName = appName || organizationName || 'Troop Data';
  const publicBaseUrl = normalizePublicBaseUrl(s.publicBaseUrl || '');
  return {
    organizationName,
    appName,
    displayName,
    shortName,
    publicBaseUrl,
  };
}

export function getRequestBaseUrl(req, settings = DEFAULT_APP_SETTINGS) {
  const configured = normalizePublicBaseUrl(settings?.publicBaseUrl || '');
  if (configured) return configured;
  if (!req) return '';
  const proto = String(req.headers?.['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  const host = String(req.headers?.['x-forwarded-host'] || req.get?.('host') || '').split(',')[0].trim();
  return host ? `${proto}://${host}` : '';
}

function normalizeDefaultTrueFlag(val, fallback = true) {
  if (val === undefined || val === null) return fallback;
  if (typeof val === 'boolean') return val;
  const s = String(val).trim().toLowerCase();
  if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
  if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
  return fallback;
}

export function normalizeAppSettings(raw = {}) {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const depLoc = src.defaultDepartureLocation !== undefined
    ? String(src.defaultDepartureLocation || '').trim().slice(0, 80)
    : DEFAULT_APP_SETTINGS.defaultDepartureLocation;

  const rawEmailProvider = String(src.emailProvider ?? DEFAULT_APP_SETTINGS.emailProvider).trim().toLowerCase();
  const normalizedProvider = rawEmailProvider === 'none'
    ? 'in-app'
    : (['auto', 'resend', 'smtp', 'in-app'].includes(rawEmailProvider) ? rawEmailProvider : 'auto');

  let normalizedSecure = 'auto';
  if (src.smtpSecure === true || String(src.smtpSecure).toLowerCase() === 'true') normalizedSecure = 'true';
  else if (src.smtpSecure === false || String(src.smtpSecure).toLowerCase() === 'false') normalizedSecure = 'false';

  const rawPort = Number(src.smtpPort);
  const smtpPort = Number.isFinite(rawPort) && rawPort > 0
    ? clampIntSetting(rawPort, 0, 1, 65535)
    : 0;

  return {
    organizationName: String(src.organizationName ?? DEFAULT_APP_SETTINGS.organizationName).trim().slice(0, 80),
    appName: String(src.appName ?? DEFAULT_APP_SETTINGS.appName).trim().slice(0, 80),
    publicBaseUrl: normalizePublicBaseUrl(src.publicBaseUrl ?? DEFAULT_APP_SETTINGS.publicBaseUrl),
    subdomainRedirects: normalizeSubdomainRedirects(src.subdomainRedirects ?? DEFAULT_APP_SETTINGS.subdomainRedirects),
    annualMedFormDeadline: normalizeAnnualMedFormDeadline(src.annualMedFormDeadline ?? DEFAULT_APP_SETTINGS.annualMedFormDeadline),
    defaultGasCostPerMile: clampFloatSetting(
      src.defaultGasCostPerMile,
      DEFAULT_APP_SETTINGS.defaultGasCostPerMile,
      0,
      5,
      2,
    ),
    eventHorizonDays: clampIntSetting(src.eventHorizonDays, DEFAULT_APP_SETTINGS.eventHorizonDays, 14, 365),
    pastEventGraceDays: clampIntSetting(src.pastEventGraceDays, DEFAULT_APP_SETTINGS.pastEventGraceDays, 0, 30),
    defaultDepartureLocation: depLoc || DEFAULT_APP_SETTINGS.defaultDepartureLocation,
    coordinatorNotifyEmails: String(src.coordinatorNotifyEmails ?? DEFAULT_APP_SETTINGS.coordinatorNotifyEmails).trim().slice(0, 500),
    notifyOwnerOnAdminEmails: Boolean(
      src.notifyOwnerOnAdminEmails === true || String(src.notifyOwnerOnAdminEmails).toLowerCase() === 'true',
    ),
    eventsCacheTtlMinutes: clampIntSetting(src.eventsCacheTtlMinutes, DEFAULT_APP_SETTINGS.eventsCacheTtlMinutes, 5, 1440),
    rosterCacheTtlHours: clampIntSetting(src.rosterCacheTtlHours, DEFAULT_APP_SETTINGS.rosterCacheTtlHours, 1, 168),
    adultTrainingCacheTtlMinutes: clampIntSetting(src.adultTrainingCacheTtlMinutes, DEFAULT_APP_SETTINGS.adultTrainingCacheTtlMinutes, 5, 2880),
    eventFormWarmupTtlMinutes: clampIntSetting(src.eventFormWarmupTtlMinutes, DEFAULT_APP_SETTINGS.eventFormWarmupTtlMinutes, 1, 30),
    twhSessionTtlMinutes: clampIntSetting(src.twhSessionTtlMinutes, DEFAULT_APP_SETTINGS.twhSessionTtlMinutes, 5, 60),
    clientAutoRefreshMinutes: clampIntSetting(src.clientAutoRefreshMinutes, DEFAULT_APP_SETTINGS.clientAutoRefreshMinutes, 0, 120),
    futureParticipationMenuItemId: clampIntSetting(src.futureParticipationMenuItemId, DEFAULT_APP_SETTINGS.futureParticipationMenuItemId, 1, 9999999),
    twhTroopUrl: String(src.twhTroopUrl ?? DEFAULT_APP_SETTINGS.twhTroopUrl).trim().slice(0, 300),
    twhUsername: String(src.twhUsername ?? DEFAULT_APP_SETTINGS.twhUsername).trim().slice(0, 120),
    twhCommentImportEnabled: normalizeDefaultTrueFlag(src.twhCommentImportEnabled, DEFAULT_APP_SETTINGS.twhCommentImportEnabled),
    twhCommentWritebackEnabled: normalizeDefaultTrueFlag(src.twhCommentWritebackEnabled, DEFAULT_APP_SETTINGS.twhCommentWritebackEnabled),
    emailProvider: normalizedProvider,
    emailFrom: String(src.emailFrom ?? DEFAULT_APP_SETTINGS.emailFrom).trim().slice(0, 200),
    smtpHost: String(src.smtpHost ?? DEFAULT_APP_SETTINGS.smtpHost).trim().slice(0, 200),
    smtpPort,
    smtpSecure: normalizedSecure,
    smtpUser: String(src.smtpUser ?? DEFAULT_APP_SETTINGS.smtpUser).trim().slice(0, 200),
    carpoolExcludeLocations: String(src.carpoolExcludeLocations ?? DEFAULT_APP_SETTINGS.carpoolExcludeLocations).trim().slice(0, 300),
    carpoolExcludeEventTypes: String(src.carpoolExcludeEventTypes ?? DEFAULT_APP_SETTINGS.carpoolExcludeEventTypes).trim().slice(0, 300),
    sessionMaxAgeDays: clampIntSetting(src.sessionMaxAgeDays, DEFAULT_APP_SETTINGS.sessionMaxAgeDays, 1, 365),
    setupCompletedAt: src.setupCompletedAt ? String(src.setupCompletedAt).trim().slice(0, 64) : null,
    analyticsEnabled: src.analyticsEnabled === undefined
      ? DEFAULT_APP_SETTINGS.analyticsEnabled
      : Boolean(src.analyticsEnabled === true || String(src.analyticsEnabled).toLowerCase() === 'true'),
    gaMeasurementId: normalizeGaMeasurementId(src.gaMeasurementId ?? DEFAULT_APP_SETTINGS.gaMeasurementId),
    analyticsSendUserId: normalizeDefaultTrueFlag(src.analyticsSendUserId, DEFAULT_APP_SETTINGS.analyticsSendUserId),
    diagLoggingEnabled: normalizeDefaultTrueFlag(src.diagLoggingEnabled, DEFAULT_APP_SETTINGS.diagLoggingEnabled),
    diagLogLevel: ['info', 'warn', 'errors', 'verbose'].includes(String(src.diagLogLevel || '').toLowerCase())
      ? String(src.diagLogLevel).toLowerCase()
      : DEFAULT_APP_SETTINGS.diagLogLevel,
    diagVerboseUntil: normalizeIsoTimestampOrNull(src.diagVerboseUntil),
    diagRetentionDays: clampIntSetting(src.diagRetentionDays, DEFAULT_APP_SETTINGS.diagRetentionDays, 7, 365),
    diagFlushIntervalMinutes: clampIntSetting(src.diagFlushIntervalMinutes, DEFAULT_APP_SETTINGS.diagFlushIntervalMinutes, 1, 240),
    diagAdminAlertLevel: ['off', 'critical', 'error'].includes(String(src.diagAdminAlertLevel || '').toLowerCase())
      ? String(src.diagAdminAlertLevel).toLowerCase()
      : DEFAULT_APP_SETTINGS.diagAdminAlertLevel,
    diagAlertCooldownHours: clampIntSetting(src.diagAlertCooldownHours, DEFAULT_APP_SETTINGS.diagAlertCooldownHours, 1, 72),
    notifPromptCooldownDays: clampIntSetting(src.notifPromptCooldownDays, DEFAULT_APP_SETTINGS.notifPromptCooldownDays, 0, 90),
    notifNearTermDays: clampIntSetting(src.notifNearTermDays, DEFAULT_APP_SETTINGS.notifNearTermDays, 1, 60),
    notifDefaultDeadlineDaysBefore: clampIntSetting(src.notifDefaultDeadlineDaysBefore, DEFAULT_APP_SETTINGS.notifDefaultDeadlineDaysBefore, 1, 90),
    notifDefaultInAppStartDays: clampIntSetting(src.notifDefaultInAppStartDays, DEFAULT_APP_SETTINGS.notifDefaultInAppStartDays, 0, 365),
    notifDefaultPushStartDays: clampIntSetting(src.notifDefaultPushStartDays, DEFAULT_APP_SETTINGS.notifDefaultPushStartDays, 0, 365),
    notifDefaultEmailStartDays: clampIntSetting(src.notifDefaultEmailStartDays, DEFAULT_APP_SETTINGS.notifDefaultEmailStartDays, 0, 365),
    notifFarTermCooldownDays: clampIntSetting(src.notifFarTermCooldownDays, DEFAULT_APP_SETTINGS.notifFarTermCooldownDays, 1, 90),
    notifNearTermCooldownDays: clampIntSetting(src.notifNearTermCooldownDays, DEFAULT_APP_SETTINGS.notifNearTermCooldownDays, 1, 30),
    notifDigestIntervalDays: (() => {
      if (src.notifDigestIntervalDays !== undefined && src.notifDigestIntervalDays !== null && src.notifDigestIntervalDays !== '') {
        return clampIntSetting(src.notifDigestIntervalDays, DEFAULT_APP_SETTINGS.notifDigestIntervalDays, 0, 30);
      }
      const leg = String(src.notifDigestCadence || '').toLowerCase();
      if (leg === 'off') return 0;
      if (leg === 'weekly') return 7;
      if (leg === 'daily') return 1;
      return DEFAULT_APP_SETTINGS.notifDigestIntervalDays;
    })(),
    notifDigestCadence: (() => {
      if (src.notifDigestIntervalDays !== undefined && src.notifDigestIntervalDays !== null && src.notifDigestIntervalDays !== '') {
        const iv = clampIntSetting(src.notifDigestIntervalDays, DEFAULT_APP_SETTINGS.notifDigestIntervalDays, 0, 30);
        return iv === 0 ? 'off' : (iv === 7 ? 'weekly' : 'daily');
      }
      return ['off', 'daily', 'weekly'].includes(String(src.notifDigestCadence || '').toLowerCase())
        ? String(src.notifDigestCadence).toLowerCase()
        : DEFAULT_APP_SETTINGS.notifDigestCadence;
    })(),
    notifDigestTime: /^\d{2}:\d{2}$/.test(String(src.notifDigestTime || '').trim())
      && Number(String(src.notifDigestTime).slice(0, 2)) >= 0
      && Number(String(src.notifDigestTime).slice(0, 2)) <= 23
      && Number(String(src.notifDigestTime).slice(3, 5)) >= 0
      && Number(String(src.notifDigestTime).slice(3, 5)) <= 59
      ? String(src.notifDigestTime).trim()
      : DEFAULT_APP_SETTINGS.notifDigestTime,
    notifWeeklyDigestDay: clampIntSetting(src.notifWeeklyDigestDay, DEFAULT_APP_SETTINGS.notifWeeklyDigestDay, 0, 6),
    notifQuietHoursEnabled: src.notifQuietHoursEnabled === undefined
      ? DEFAULT_APP_SETTINGS.notifQuietHoursEnabled
      : Boolean(src.notifQuietHoursEnabled === true || String(src.notifQuietHoursEnabled).toLowerCase() === 'true'),
    notifQuietHoursStart: /^\d{2}:\d{2}$/.test(String(src.notifQuietHoursStart || '').trim())
      && Number(String(src.notifQuietHoursStart).slice(0, 2)) >= 0
      && Number(String(src.notifQuietHoursStart).slice(0, 2)) <= 23
      && Number(String(src.notifQuietHoursStart).slice(3, 5)) >= 0
      && Number(String(src.notifQuietHoursStart).slice(3, 5)) <= 59
      ? String(src.notifQuietHoursStart).trim()
      : DEFAULT_APP_SETTINGS.notifQuietHoursStart,
    notifQuietHoursEnd: /^\d{2}:\d{2}$/.test(String(src.notifQuietHoursEnd || '').trim())
      && Number(String(src.notifQuietHoursEnd).slice(0, 2)) >= 0
      && Number(String(src.notifQuietHoursEnd).slice(0, 2)) <= 23
      && Number(String(src.notifQuietHoursEnd).slice(3, 5)) >= 0
      && Number(String(src.notifQuietHoursEnd).slice(3, 5)) <= 59
      ? String(src.notifQuietHoursEnd).trim()
      : DEFAULT_APP_SETTINGS.notifQuietHoursEnd,
    notifSweepCheckMinutes: clampIntSetting(src.notifSweepCheckMinutes, DEFAULT_APP_SETTINGS.notifSweepCheckMinutes, 1, 1440),
    notifComplianceCooldownDays: clampIntSetting(src.notifComplianceCooldownDays, DEFAULT_APP_SETTINGS.notifComplianceCooldownDays, 1, 90),
    notifPushCollapseThreshold: clampIntSetting(src.notifPushCollapseThreshold, DEFAULT_APP_SETTINGS.notifPushCollapseThreshold, 1, 10),
    notifPastEventCutoffDays: clampIntSetting(src.notifPastEventCutoffDays, DEFAULT_APP_SETTINGS.notifPastEventCutoffDays, 0, 30),
    notifAdoptionPreset: ['conservative', 'standard'].includes(String(src.notifAdoptionPreset || '').toLowerCase())
      ? String(src.notifAdoptionPreset).toLowerCase()
      : DEFAULT_APP_SETTINGS.notifAdoptionPreset,
    notifRolloutScope: ['admins_only', 'admins_coordinators', 'allowlist', 'all_members'].includes(String(src.notifRolloutScope || '').toLowerCase())
      ? String(src.notifRolloutScope).toLowerCase()
      : DEFAULT_APP_SETTINGS.notifRolloutScope,
    notifRolloutAllowlist: String(src.notifRolloutAllowlist ?? DEFAULT_APP_SETTINGS.notifRolloutAllowlist).trim().slice(0, 1000),
    devNotifAllowlist: String(src.devNotifAllowlist ?? DEFAULT_APP_SETTINGS.devNotifAllowlist).trim().slice(0, 1000),
    devNotifRedirectToOwner: src.devNotifRedirectToOwner === undefined
      ? DEFAULT_APP_SETTINGS.devNotifRedirectToOwner
      : Boolean(src.devNotifRedirectToOwner),
    notifTypePolicies: (() => {
      const allowedModes = new Set(['always_all', 'always_email', 'push_first', 'daily_digest', 'digest_near', 'digest_only', 'push_only', 'banner_only', 'footer_and_manual']);
      const allowedAnchors = new Set(['immediate', 'event_start', 'signup_deadline', 'event_end']);
      const allowedPushModes = new Set(['off', 'immediate', 'digest', 'digest_near']);
      const allowedEmailModes = new Set(['off', 'immediate', 'fallback', 'digest', 'digest_near', 'footer_only']);
      const cloneRule = (def) => ({
        enabled: def.enabled,
        mode: def.mode,
        anchor: def.anchor,
        stopAfterDays: def.stopAfterDays,
        urgent: def.urgent,
        includeComplianceFooter: def.includeComplianceFooter,
        inApp: { ...def.inApp },
        push: { ...def.push },
        email: { ...def.email },
        sms: { ...def.sms },
      });
      const deriveChannelsFromLegacyMode = (target, legacyMode) => {
        if (legacyMode === 'always_all') {
          target.push.enabled = true; target.push.mode = 'immediate';
          target.email.enabled = true; target.email.mode = 'immediate';
        } else if (legacyMode === 'always_email') {
          target.push.enabled = false; target.push.mode = 'off';
          target.email.enabled = true; target.email.mode = 'immediate';
        } else if (legacyMode === 'push_first') {
          target.push.enabled = true; target.push.mode = 'immediate';
          target.email.enabled = true; target.email.mode = 'fallback';
        } else if (legacyMode === 'daily_digest' || legacyMode === 'digest_only') {
          target.push.enabled = false; target.push.mode = 'off';
          target.email.enabled = true; target.email.mode = 'digest';
        } else if (legacyMode === 'digest_near') {
          target.push.enabled = true; target.push.mode = 'digest_near';
          target.email.enabled = true; target.email.mode = 'digest_near';
        } else if (legacyMode === 'push_only') {
          target.push.enabled = true; target.push.mode = 'immediate';
          target.email.enabled = false; target.email.mode = 'off';
        } else if (legacyMode === 'banner_only') {
          target.inApp.enabled = true;
          target.push.enabled = false; target.push.mode = 'off';
          target.email.enabled = false; target.email.mode = 'off';
        } else if (legacyMode === 'footer_and_manual') {
          target.push.enabled = false; target.push.mode = 'off';
          target.email.enabled = true; target.email.mode = 'footer_only';
        }
      };
      const base = {};
      for (const [k, def] of Object.entries(DEFAULT_APP_SETTINGS.notifTypePolicies)) {
        base[k] = cloneRule(def);
        const v = src.notifTypePolicies?.[k];
        if (v && typeof v === 'object') {
          if (v.enabled !== undefined) base[k].enabled = Boolean(v.enabled);
          if (allowedModes.has(String(v.mode || ''))) {
            base[k].mode = String(v.mode);
            if (!v.push && !v.email) {
              deriveChannelsFromLegacyMode(base[k], String(v.mode));
            }
          }
          if (allowedAnchors.has(String(v.anchor || ''))) base[k].anchor = String(v.anchor);
          if (v.stopAfterDays === null || v.stopAfterDays === '') base[k].stopAfterDays = null;
          else if (v.stopAfterDays !== undefined) base[k].stopAfterDays = clampIntSetting(v.stopAfterDays, base[k].stopAfterDays ?? 0, 0, 365);
          if (v.urgent !== undefined) base[k].urgent = Boolean(v.urgent);
          if (v.includeComplianceFooter !== undefined) {
            base[k].includeComplianceFooter = Boolean(v.includeComplianceFooter);
            base[k].email.includeComplianceFooter = Boolean(v.includeComplianceFooter);
          }
          if (v.inApp && typeof v.inApp === 'object') {
            if (v.inApp.enabled !== undefined) base[k].inApp.enabled = Boolean(v.inApp.enabled);
            if (v.inApp.startDaysBefore !== undefined) base[k].inApp.startDaysBefore = clampIntSetting(v.inApp.startDaysBefore, base[k].inApp.startDaysBefore, 0, 365);
            if (v.inApp.dismissable !== undefined) base[k].inApp.dismissable = Boolean(v.inApp.dismissable);
          }
          if (v.push && typeof v.push === 'object') {
            if (v.push.enabled !== undefined) base[k].push.enabled = Boolean(v.push.enabled);
            if (v.push.startDaysBefore !== undefined) base[k].push.startDaysBefore = clampIntSetting(v.push.startDaysBefore, base[k].push.startDaysBefore, 0, 365);
            if (allowedPushModes.has(String(v.push.mode || ''))) base[k].push.mode = String(v.push.mode);
            if (!base[k].push.enabled) base[k].push.mode = 'off';
            else if (base[k].push.mode === 'off') base[k].push.enabled = false;
          }
          if (v.email && typeof v.email === 'object') {
            if (v.email.enabled !== undefined) base[k].email.enabled = Boolean(v.email.enabled);
            if (v.email.startDaysBefore !== undefined) base[k].email.startDaysBefore = clampIntSetting(v.email.startDaysBefore, base[k].email.startDaysBefore, 0, 365);
            if (allowedEmailModes.has(String(v.email.mode || ''))) base[k].email.mode = String(v.email.mode);
            if (v.email.includeComplianceFooter !== undefined) {
              base[k].email.includeComplianceFooter = Boolean(v.email.includeComplianceFooter);
              base[k].includeComplianceFooter = Boolean(v.email.includeComplianceFooter);
            }
            if (!base[k].email.enabled) base[k].email.mode = 'off';
            else if (base[k].email.mode === 'off') base[k].email.enabled = false;
          }
          base[k].sms = { enabled: false, startDaysBefore: clampIntSetting(v.sms?.startDaysBefore, base[k].sms.startDaysBefore, 0, 365), mode: 'off' };
        }
      }
      base.security = cloneRule(DEFAULT_APP_SETTINGS.notifTypePolicies.security);
      return base;
    })(),
  };
}

export function evaluatePhase1EnvChecks(env = process.env) {
  const mk = getRawMasterKey(env);
  let masterKey;
  if (!mk) {
    masterKey = {
      ok: false,
      status: 'missing',
      message: 'APP_SECRETS_MASTER_KEY is not set in host environment variables.',
    };
  } else if (mk.length < 16) {
    masterKey = {
      ok: false,
      status: 'invalid',
      message: 'APP_SECRETS_MASTER_KEY must be at least 16 characters (64-char hex recommended).',
    };
  } else {
    masterKey = {
      ok: true,
      status: 'ok',
      message: 'Master encryption key is configured.',
    };
  }

  const rawOwner = String(env?.OWNER_EMAIL || '').trim();
  const validOwner = getOwnerEmail(env);
  let ownerEmail;
  if (!rawOwner) {
    ownerEmail = {
      ok: false,
      status: 'missing',
      maskedEmail: '',
      message: 'OWNER_EMAIL is not set in host environment variables.',
    };
  } else if (!validOwner) {
    ownerEmail = {
      ok: false,
      status: 'invalid',
      maskedEmail: '',
      message: 'OWNER_EMAIL is not a valid email address.',
    };
  } else {
    ownerEmail = {
      ok: true,
      status: 'ok',
      maskedEmail: maskEmail(validOwner),
      message: `Bootstrap owner email set (${maskEmail(validOwner)}).`,
    };
  }

  const forcedProvider = String(env?.EMAIL_PROVIDER || '').trim().toLowerCase();
  const resendCheck = inspectEncryptedEnvVar(env?.RESEND_API_KEY, mk, { strict: true });
  const smtpPassCheck = inspectEncryptedEnvVar(env?.SMTP_PASS, mk, { strict: true });
  const gmailPassCheck = inspectEncryptedEnvVar(env?.GMAIL_APP_PASSWORD, mk, { strict: true });

  const gmailUser = String(env?.GMAIL_USER || '').trim();
  const smtpUser = String(env?.SMTP_USER || gmailUser || '').trim();
  const isGmailUser = smtpUser.toLowerCase().endsWith('@gmail.com') || Boolean(gmailUser);
  const smtpHost = String(env?.SMTP_HOST || (isGmailUser ? 'smtp.gmail.com' : '')).trim();

  const resendOk = resendCheck.status === 'ok';
  const smtpPassOk = smtpPassCheck.status === 'ok';
  const gmailPassOk = gmailPassCheck.status === 'ok';
  const smtpCompleteOk = Boolean(smtpHost && smtpUser && (smtpPassOk || gmailPassOk));

  const relevanceChecks = [];
  if (forcedProvider === 'resend') {
    relevanceChecks.push(['RESEND_API_KEY', resendCheck]);
  } else if (forcedProvider === 'smtp' || forcedProvider === 'gmail') {
    relevanceChecks.push(['SMTP_PASS', smtpPassCheck], ['GMAIL_APP_PASSWORD', gmailPassCheck]);
  } else {
    relevanceChecks.push(['RESEND_API_KEY', resendCheck], ['SMTP_PASS', smtpPassCheck], ['GMAIL_APP_PASSWORD', gmailPassCheck]);
  }

  const plaintextVars = relevanceChecks.filter(([, chk]) => chk.status === 'plaintext_rejected').map(([name]) => name);
  const decryptFailedVars = relevanceChecks.filter(([, chk]) => chk.status === 'decrypt_failed').map(([name]) => name);

  let activeEmailProvider = null;
  if (forcedProvider === 'none' || forcedProvider === 'in-app') {
    activeEmailProvider = null;
  } else if (forcedProvider === 'resend') {
    if (resendOk) activeEmailProvider = 'resend';
  } else if (forcedProvider === 'smtp' || forcedProvider === 'gmail') {
    if (smtpCompleteOk) activeEmailProvider = 'smtp';
  } else if (resendOk) {
    activeEmailProvider = 'resend';
  } else if (smtpCompleteOk) {
    activeEmailProvider = 'smtp';
  }

  let email;
  if (plaintextVars.length > 0 && !activeEmailProvider) {
    email = {
      ok: false,
      status: 'plaintext_rejected',
      provider: null,
      invalidVars: plaintextVars,
      message: `Plaintext secret rejected in ${plaintextVars.join(', ')}. Encrypt to ${ENV_ENC_PREFIX}... using your Master Key below.`,
    };
  } else if (decryptFailedVars.length > 0 && !activeEmailProvider) {
    email = {
      ok: false,
      status: 'decrypt_failed',
      provider: null,
      invalidVars: decryptFailedVars,
      message: `Could not decrypt ${decryptFailedVars.join(', ')} with the current APP_SECRETS_MASTER_KEY.`,
    };
  } else if (activeEmailProvider) {
    email = {
      ok: true,
      status: 'ok',
      provider: activeEmailProvider,
      invalidVars: [],
      message: activeEmailProvider === 'resend'
        ? 'Resend API key verified.'
        : `SMTP outbound email verified (${smtpHost}).`,
    };
  } else {
    const hint = (smtpPassOk || gmailPassOk)
      ? 'Encrypted SMTP password is present, but SMTP_HOST / SMTP_USER (or GMAIL_USER) is missing.'
      : 'Outbound email transport is not configured (set encrypted RESEND_API_KEY or SMTP/Gmail credentials).';
    email = {
      ok: false,
      status: 'missing',
      provider: null,
      invalidVars: [],
      message: hint,
    };
  }

  const dataDir = String(env?.DATA_DIR || '').trim();
  const githubRepo = String(env?.GITHUB_DATA_REPO || '').trim();
  const ghCheck = inspectEncryptedEnvVar(env?.GITHUB_DATA_TOKEN, mk, { strict: true });
  const hasFs = Boolean(dataDir);
  const hasGhRepo = Boolean(githubRepo);
  const hasGhRawToken = Boolean(String(env?.GITHUB_DATA_TOKEN || '').trim());

  let storageCheck;
  if (hasGhRepo || hasGhRawToken) {
    const mode = hasFs ? 'hybrid' : 'github';
    if (ghCheck.status === 'plaintext_rejected') {
      storageCheck = {
        ok: false,
        status: 'plaintext_rejected',
        mode,
        invalidVars: ['GITHUB_DATA_TOKEN'],
        message: `GITHUB_DATA_TOKEN is stored in plaintext. Encrypt it to ${ENV_ENC_PREFIX}... using your Master Key below.`,
      };
    } else if (ghCheck.status === 'decrypt_failed') {
      storageCheck = {
        ok: false,
        status: 'decrypt_failed',
        mode,
        invalidVars: ['GITHUB_DATA_TOKEN'],
        message: 'Could not decrypt GITHUB_DATA_TOKEN with the current APP_SECRETS_MASTER_KEY.',
      };
    } else if (hasGhRepo && ghCheck.status === 'missing') {
      storageCheck = {
        ok: false,
        status: 'missing',
        mode,
        invalidVars: ['GITHUB_DATA_TOKEN'],
        message: `GITHUB_DATA_REPO is set (${githubRepo}), but encrypted GITHUB_DATA_TOKEN (${ENV_ENC_PREFIX}...) is missing.`,
      };
    } else if (!hasGhRepo && ghCheck.status === 'ok') {
      storageCheck = {
        ok: false,
        status: 'missing',
        mode,
        invalidVars: ['GITHUB_DATA_REPO'],
        message: 'GITHUB_DATA_TOKEN is set, but GITHUB_DATA_REPO (owner/repo) is missing.',
      };
    } else {
      storageCheck = {
        ok: true,
        status: 'ok',
        mode,
        invalidVars: [],
        message: mode === 'hybrid'
          ? `GitHub + Local disk storage configured (${githubRepo} & ${dataDir}).`
          : `GitHub persistent storage configured (${githubRepo}).`,
      };
    }
  } else if (hasFs) {
    storageCheck = {
      ok: true,
      status: 'ok',
      mode: 'fs',
      invalidVars: [],
      message: `Local disk persistent storage configured (${dataDir}).`,
    };
  } else {
    storageCheck = {
      ok: false,
      status: 'missing',
      mode: 'memory',
      invalidVars: ['DATA_DIR', 'GITHUB_DATA_REPO', 'GITHUB_DATA_TOKEN'],
      message: 'Persistent storage is not configured (set GITHUB_DATA_REPO + encrypted GITHUB_DATA_TOKEN, or DATA_DIR).',
    };
  }

  return {
    masterKey,
    ownerEmail,
    email,
    storage: storageCheck,
    phase1Ready: Boolean(masterKey.ok && ownerEmail.ok && email.ok && storageCheck.ok),
  };
}
