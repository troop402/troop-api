import express from 'express';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import * as webpush from 'web-push';
import * as cheerio from 'cheerio';
import { gotScraping } from 'got-scraping';
import { CookieJar } from 'tough-cookie';
import path from 'path';
import { fileURLToPath } from 'url';
import { pathToFileURL } from 'url';
import { buildCarpoolWorkbook, buildTabularWorkbook } from './excel-export.js';
import { createStorage } from './storage.js';
import { createNotifier } from './notifications.js';
import {
  createSecretsVault,
  generateMasterKey,
  deriveSessionSecret,
  SECRET_KEYS,
  getRawMasterKey,
  ENV_ENC_PREFIX,
  encryptEnvValue,
  decryptEnvValue,
  decryptSecret,
  inspectEncryptedEnvVar,
  maskEmail,
} from './secrets-vault.js';

try {
  process.loadEnvFile?.();
} catch {}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3080;

function isProductionRuntime(env = process.env) {
  return String(env?.NODE_ENV || '').trim().toLowerCase() === 'production'
    || Boolean(env?.K_SERVICE || env?.RENDER);
}

// Security & Authentication Configuration
const TROOP_APP_KEY = process.env.TROOP_APP_KEY || 'troop402-app-access';
const isTestEnvironment = process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);

if (!process.env.APP_SECRETS_MASTER_KEY && isTestEnvironment && process.env.FORCE_SETUP_MODE !== 'true') {
  process.env.APP_SECRETS_MASTER_KEY = 'test-master-key-0123456789abcdef0123456789abcdef';
}

const bootGhTokenCheck = inspectEncryptedEnvVar(
  process.env.GITHUB_DATA_TOKEN,
  getRawMasterKey(process.env),
  { strict: true },
);
function canDecryptVaultJson(rawJson) {
  try {
    const doc = JSON.parse(String(rawJson || ''));
    const secrets = doc?.secrets;
    if (!secrets || typeof secrets !== 'object' || Array.isArray(secrets)) return true;
    const entries = Object.values(secrets);
    if (entries.length === 0) return true;
    const masterKey = getRawMasterKey(process.env);
    if (!masterKey) return false;
    for (const envelope of entries) {
      if (envelope && typeof envelope === 'object') {
        decryptSecret(envelope, masterKey);
      }
    }
    return true;
  } catch {
    return false;
  }
}

const storage = createStorage({
  githubToken: bootGhTokenCheck.status === 'ok' ? bootGhTokenCheck.value : '',
  githubTokenStatus: bootGhTokenCheck.status,
  isProduction: isProductionRuntime(),
  validateVaultContent: canDecryptVaultJson,
});
const secretsVault = createSecretsVault(storage, process.env);
const notifier = createNotifier(process.env, {
  resolveEnvSecret: (_varName, rawVal) => inspectEncryptedEnvVar(rawVal, getRawMasterKey(process.env), { strict: true }),
  filterEmailPayload: (payload) => applyDevEmailGuard(payload),
});

function getDocsBaseUrl() {
  return String(process.env.DOCS_BASE_URL || 'https://troop402.github.io/troop-api').trim().replace(/\/+$/, '');
}

function getOwnerEmail(env = process.env) {
  const raw = String(env?.OWNER_EMAIL || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw) ? raw : '';
}

const BOOT_EPHEMERAL_SECRET = crypto.randomBytes(32).toString('hex');
let runtimeSecrets = {};

function isPlaintextTestEnvAllowed() {
  return (process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT))
    && process.env.FORCE_SETUP_MODE !== 'true';
}

function getActiveSessionSecret() {
  const allowTestPlain = isPlaintextTestEnvAllowed();
  const rawEnvSecret = String(process.env.SESSION_SECRET || '').trim();
  if (rawEnvSecret) {
    if (allowTestPlain) return rawEnvSecret;
    const chk = inspectEncryptedEnvVar(rawEnvSecret, getRawMasterKey(process.env), { strict: true });
    if (chk.status === 'ok' && chk.value) return chk.value;
  }
  if (secretsVault.hasMasterKey()) {
    return deriveSessionSecret(getRawMasterKey(process.env));
  }
  return BOOT_EPHEMERAL_SECRET;
}

const VIEWER_SESSION_TIMEOUT_MS = parseInt(process.env.VIEWER_SESSION_TIMEOUT_MS || '86400000', 10); // default 24 hours
const CARPOOL_CACHE_TTL_MS = process.env.CARPOOL_CACHE_TTL_MS !== undefined
  ? Math.max(0, parseInt(process.env.CARPOOL_CACHE_TTL_MS, 10) || 0)
  : 60 * 1000; // default 60 seconds (reduces repeated TWH scrapes across Home/Events -> All Cars)

function createSignedToken(payload) {
  const payloadStr = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', getActiveSessionSecret()).update(payloadStr).digest('base64url');
  return `${payloadStr}.${signature}`;
}

function verifySignedToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadStr, signature] = parts;

  const expectedSig = crypto.createHmac('sha256', getActiveSessionSecret()).update(payloadStr).digest('base64url');
  const sigBuf = Buffer.from(signature);
  const expSigBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expSigBuf.length || !crypto.timingSafeEqual(sigBuf, expSigBuf)) {
    return null;
  }

  try {
    const payload = JSON.parse(Buffer.from(payloadStr, 'base64url').toString('utf8'));
    if (payload.exp && Date.now() > payload.exp) {
      return null; // Expired
    }
    return payload;
  } catch {
    return null;
  }
}

const SESSION_COOKIE_NAME = 'twh_session';
const EMAIL_PICK_COOKIE_NAME = 'twh_email_pick';
const SESSION_MAX_AGE_DAYS = process.env.SESSION_MAX_AGE_DAYS !== undefined
  ? Math.max(1, parseFloat(process.env.SESSION_MAX_AGE_DAYS) || 90)
  : 90;
const SESSION_MAX_AGE_MS = Math.round(SESSION_MAX_AGE_DAYS * 24 * 60 * 60 * 1000);

function parseCookies(req) {
  const header = req.headers?.cookie || '';
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function appendSetCookie(res, cookieStr) {
  const prev = res.getHeader('Set-Cookie');
  if (!prev) {
    res.setHeader('Set-Cookie', cookieStr);
  } else if (Array.isArray(prev)) {
    res.setHeader('Set-Cookie', [...prev, cookieStr]);
  } else {
    res.setHeader('Set-Cookie', [String(prev), cookieStr]);
  }
}

function setScopedCookie(res, name, val, maxAgeSec) {
  const isProd = isProductionRuntime();
  const parts = [
    `${name}=${encodeURIComponent(val)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`,
  ];
  if (isProd) parts.push('Secure');
  appendSetCookie(res, parts.join('; '));
}

function clearScopedCookie(res, name) {
  const parts = [
    `${name}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (isProductionRuntime()) parts.push('Secure');
  appendSetCookie(res, parts.join('; '));
}

function getEffectiveSessionMaxAgeDays() {
  return clampIntSetting(cachedAppSettings?.sessionMaxAgeDays, SESSION_MAX_AGE_DAYS, 1, 365);
}

function getSessionMaxAgeMs() {
  return Math.round(getEffectiveSessionMaxAgeDays() * 24 * 60 * 60 * 1000);
}

function setSessionCookie(res, token) {
  setScopedCookie(res, SESSION_COOKIE_NAME, token, Math.floor(getSessionMaxAgeMs() / 1000));
}

function clearSessionCookie(res) {
  clearScopedCookie(res, SESSION_COOKIE_NAME);
}

function extractBearerToken(req) {
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  if (req.query && req.query.token) {
    return String(req.query.token).trim();
  }
  return null;
}

function extractSessionToken(req) {
  const cookies = parseCookies(req);
  if (cookies[SESSION_COOKIE_NAME]) {
    return cookies[SESSION_COOKIE_NAME];
  }
  return extractBearerToken(req);
}

function getRealCapabilities(payload) {
  if (!payload) {
    return { canView: false, canDrive: false, canCoordinate: false, canAdmin: false };
  }

  const currentOwner = getOwnerEmail();

  if (payload.authMethod === 'owner_email') {
    if (currentOwner && payload.email && String(payload.email).toLowerCase() !== currentOwner) {
      return { canView: false, canDrive: false, canCoordinate: false, canAdmin: false };
    }
    return {
      canView: true,
      canDrive: Boolean(payload.capabilities?.canDrive),
      canCoordinate: true,
      canAdmin: true,
    };
  }

  // Dynamically re-evaluate capabilities against live cached 45973/46073 maps when available
  if (payload.sessionType === 'user_session' && payload.authMethod !== 'demo' && payload.userId && cache.rosterSummary?.security) {
    const sec = cache.rosterSummary.security;
    const liveUser = sec.usersByUserId.get(String(payload.userId).toLowerCase());
    if (liveUser) {
      const liveCaps = resolveUserCapabilities(liveUser, sec);
      if (payload.isOwnerEmail === true && (!currentOwner || String(payload.email || '').toLowerCase() === currentOwner)) {
        return {
          ...liveCaps,
          canView: true,
          canCoordinate: true,
          canAdmin: true,
        };
      }
      return liveCaps;
    }
  }

  if (payload.capabilities && typeof payload.capabilities === 'object') {
    return {
      canView: Boolean(payload.capabilities.canView),
      canDrive: Boolean(payload.capabilities.canDrive),
      canCoordinate: Boolean(payload.capabilities.canCoordinate),
      canAdmin: Boolean(payload.capabilities.canAdmin),
    };
  }

  // Legacy token backwards compatibility
  const hasCoord = payload.role === 'coordinator' ||
    (Array.isArray(payload.roles) && (payload.roles.includes('coordinator') || payload.roles.includes('Event Planner')));
  const hasView = hasCoord || payload.role === 'viewer' ||
    (Array.isArray(payload.roles) && (payload.roles.includes('viewer') || payload.roles.includes('Adult') || payload.roles.includes('Scout')));
  return {
    canView: Boolean(hasView),
    canDrive: Boolean(hasCoord),
    canCoordinate: Boolean(hasCoord),
    canAdmin: Array.isArray(payload.roles) && payload.roles.some((r) => String(r).toLowerCase() === 'site administrator'),
  };
}

function getEffectiveCapabilities(payload) {
  const realCaps = getRealCapabilities(payload);
  if (realCaps.canAdmin && payload?.previewRole) {
    const mode = String(payload.previewRole).toLowerCase();
    if (mode === 'coordinator') {
      return { canView: true, canDrive: true, canCoordinate: true, canAdmin: false };
    }
    if (mode === 'driver') {
      return { canView: true, canDrive: true, canCoordinate: false, canAdmin: false };
    }
    if (mode === 'viewer' || mode === 'scout') {
      return { canView: true, canDrive: false, canCoordinate: false, canAdmin: false };
    }
  }
  return realCaps;
}

function checkRequirement(caps, requiredRole) {
  if (requiredRole === 'admin' || requiredRole === 'canAdmin') return Boolean(caps.canAdmin);
  if (requiredRole === 'coordinator' || requiredRole === 'canCoordinate') return Boolean(caps.canCoordinate);
  if (requiredRole === 'driver' || requiredRole === 'canDrive') return Boolean(caps.canDrive);
  return Boolean(caps.canView);
}

// Role & Capability-Based Access Control Middleware (Cookie + Bearer + read-only TROOP_APP_KEY)
function requireRole(requiredRole = 'viewer', { allowAppKey = true } = {}) {
  return (req, res, next) => {
    const token = extractSessionToken(req);
    if (token) {
      const payload = verifySignedToken(token);
      if (payload) {
        if (!allowAppKey && payload.authMethod === 'app_key') {
          return res.status(401).json({ error: 'Authenticated user session required.' });
        }
        const caps = getEffectiveCapabilities(payload);
        if (!checkRequirement(caps, requiredRole)) {
          const roleLabelMap = {
            admin: 'Admin',
            canAdmin: 'Admin',
            coordinator: 'Coordinator',
            canCoordinate: 'Coordinator',
            driver: 'Driver',
            canDrive: 'Driver',
            viewer: 'Viewer',
            canView: 'Viewer',
          };
          const roleLabel = roleLabelMap[requiredRole] || requiredRole;
          return res.status(403).json({ error: `Forbidden: ${roleLabel} privileges required.` });
        }
        req.user = { ...payload, capabilities: caps };
        if (caps.canCoordinate) {
          req.coordinator = req.user;
        }
        return next();
      }
      if (requiredRole === 'coordinator' || requiredRole === 'canCoordinate' || requiredRole === 'admin' || requiredRole === 'canAdmin') {
        return res.status(401).json({ error: 'Invalid or expired session token.' });
      }
    }

    // Retain TROOP_APP_KEY only for designated read-only viewer endpoints
    if (allowAppKey && (requiredRole === 'viewer' || requiredRole === 'canView')) {
      const expectedKey = process.env.TROOP_APP_KEY || TROOP_APP_KEY;
      const providedKey = req.headers['x-troop-key'] || req.query.key;
      if (providedKey && providedKey === expectedKey) {
        req.user = {
          role: 'viewer',
          authMethod: 'app_key',
          capabilities: { canView: true, canDrive: false, canCoordinate: false, canAdmin: false },
          exp: null,
        };
        return next();
      }
    }

    return res.status(401).json({ error: token ? 'Invalid or expired session token.' : 'Authentication token required.' });
  };
}

const requireViewerAuth = requireRole('viewer');
const requireUserAuth = requireRole('viewer', { allowAppKey: false });
const requireDriverAuth = requireRole('canDrive');
const requireCoordinatorAuth = requireRole('coordinator');
const requireAdminAuth = requireRole('canAdmin');
const requireAppAuth = requireViewerAuth; // Read-only viewer endpoints (allows TROOP_APP_KEY)

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseEmailList(raw) {
  return Array.from(new Set(
    String(raw || '')
      .split(/[,;\s]+/)
      .map((s) => s.trim().toLowerCase())
      .filter((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)),
  ));
}

function renderAccessDeniedHtml(requiredLabel = 'Coordinator') {
  const branding = getAppBranding();
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Access Denied — ${branding.displayName.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="icon" type="image/png" sizes="32x32" href="/icons/favicon-32x32.png">
  <link rel="icon" href="/favicon.ico" sizes="any">
  <link rel="apple-touch-icon" sizes="180x180" href="/icons/apple-touch-icon.png">
  <link rel="manifest" href="/manifest.webmanifest">
  <meta name="theme-color" content="#0f172a">
  <meta name="mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-status-bar-style" content="black">
  <meta name="apple-mobile-web-app-title" content="${branding.shortName.replace(/"/g, '&quot;')}">
  <link rel="stylesheet" href="/shared/ui.css">
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f8fafc; color: #0f172a; }
    .denied-wrap { max-width: 520px; margin: 4rem auto; padding: 2rem; background: #fff; border: 1px solid #e2e8f0; border-radius: 14px; text-align: center; box-shadow: 0 6px 20px rgba(15,23,42,0.06); }
    .denied-wrap h1 { margin: 0.5rem 0; font-size: 1.4rem; color: #991b1b; }
    .denied-wrap p { color: #475569; line-height: 1.5; font-size: 0.94rem; }
    .denied-btn { display: inline-block; margin-top: 1rem; padding: 0.65rem 1.2rem; background: #2563eb; color: #fff; text-decoration: none; border-radius: 9px; font-weight: 700; font-size: 0.9rem; }
  </style>
</head>
<body>
  <main class="denied-wrap">
    <div style="font-size:2.4rem;">🔒</div>
    <h1>Access Denied</h1>
    <p>Your current account does not have <strong>${requiredLabel}</strong> permissions required to view this page.</p>
    <p style="font-size:0.84rem; color:#64748b;">If you signed in with the wrong account, use <strong>Log Out</strong> in the top bar to switch accounts.</p>
    <a class="denied-btn" href="/">Return to Events Home</a>
  </main>
  <script src="/shared/person-utils.js"></script>
  <script src="/shared/auth.js"></script>
</body>
</html>`;
}

// Global Auth Gate Middleware (runs BEFORE express.static to protect all pages)
async function globalPageAuthMiddleware(req, res, next) {
  try {
    const p = req.path || '/';

    // Always allow health checks, shared static assets, favicon, and PWA manifest/icons
    if (
      p === '/healthz'
      || p === '/api/health'
      || p === '/favicon.ico'
      || p === '/favicon.svg'
      || p === '/apple-touch-icon.png'
      || p === '/manifest.webmanifest'
      || p === '/sw.js'
      || p.startsWith('/icons/')
      || p.startsWith('/shared/')
    ) {
      return next();
    }

    const setupState = await getSetupState();
    if (setupState.setupRequired) {
      if (p === '/setup' || p === '/setup.html' || p.startsWith('/api/setup/')) {
        return next();
      }
      if (p.startsWith('/api/')) {
        return res.status(503).json({
          error: 'Initial setup required before using this app.',
          setupRequired: true,
          stage: setupState.stage,
          setupUrl: '/setup',
        });
      }
      return res.redirect(302, '/setup');
    }

    if (p === '/setup' || p === '/setup.html') {
      const token = extractSessionToken(req);
      const payload = token ? verifySignedToken(token) : null;
      const caps = payload ? getEffectiveCapabilities(payload) : null;
      return res.redirect(302, caps?.canAdmin ? '/admin.html' : '/login');
    }

    // Public allowlist after setup completion: login page, auth API, setup status
    if (
      p === '/login'
      || p === '/login.html'
      || p === '/unsubscribe'
      || p === '/unsubscribe.html'
      || p === '/api/setup/status'
      || p.startsWith('/api/setup/')
      || p.startsWith('/api/auth/')
      || p === '/api/notifications/unsubscribe'
    ) {
      return next();
    }

    // Let API routes handle their own 401/403 JSON auth via requireRole(...)
    if (p.startsWith('/api/')) {
      return next();
    }

    // Friendly redirect routes (/carpool/:id, /coordinator/:id) preserve query redirect
    if (/^\/(carpool|coordinator)\/\d+$/.test(p)) {
      return next();
    }

    // Browser / HTML route: require valid session cookie (or Bearer token)
    const token = extractSessionToken(req);
    const payload = token ? verifySignedToken(token) : null;

    if (!payload) {
      const returnTo = encodeURIComponent(req.originalUrl || '/');
      return res.redirect(302, `/login?returnTo=${returnTo}`);
    }

    const caps = getEffectiveCapabilities(payload);
    req.user = { ...payload, capabilities: caps };

    // Enforce page-level capability gates
    if (p === '/coordinator.html' && !caps.canCoordinate) {
      return res.status(403).type('html').send(renderAccessDeniedHtml('Coordinator (Maintain Events)'));
    }
    if ((p === '/admin.html' || p === '/admin') && !(caps.canCoordinate || caps.canAdmin)) {
      return res.status(403).type('html').send(renderAccessDeniedHtml('Coordinator or Site Administrator'));
    }
    if ((p === '/driver.html' || p === '/driver') && !caps.canDrive) {
      return res.status(403).type('html').send(renderAccessDeniedHtml('Driver'));
    }

    if ((p === '/style-guide.html' || p === '/style-guide') && !caps.canAdmin) {
      return res.status(403).type('html').send(renderAccessDeniedHtml('Site Admin'));
    }

    return next();
  } catch (err) {
    return next(err);
  }
}

const ROSTER_CACHE_TTL_MS = process.env.ROSTER_CACHE_TTL_MS !== undefined
  ? Math.max(0, parseInt(process.env.ROSTER_CACHE_TTL_MS, 10) || 0)
  : 12 * 60 * 60 * 1000; // default 12 hours

const APP_SETTINGS_PATH = 'config/app-settings.json';
const DEFAULT_APP_SETTINGS = {
  organizationName: '',
  appName: '',
  publicBaseUrl: '',
  subdomainRedirects: '',
  annualMedFormDeadline: '',
  enableAutoReminderEmails: false,
  defaultGasCostPerMile: 0.35,
  eventHorizonDays: 180,
  pastEventGraceDays: 3,
  defaultDepartureLocation: 'Scout Cabin',
  coordinatorNotifyEmails: '',
  notifyOwnerOnAdminEmails: false,
  eventsCacheTtlMinutes: 120,
  rosterCacheTtlHours: 12,
  adultTrainingCacheTtlMinutes: 120,
  eventFormWarmupTtlMinutes: 3,
  twhSessionTtlMinutes: 20,
  clientAutoRefreshMinutes: 5,
  futureParticipationMenuItemId: 59976,
  twhTroopUrl: '',
  twhUsername: '',
  emailProvider: 'auto',
  emailFrom: '',
  smtpHost: '',
  smtpPort: 0,
  smtpSecure: 'auto',
  smtpUser: '',
  carpoolExcludeLocations: 'CABIN',
  carpoolExcludeEventTypes: 'Information Only, Holiday',
  enablePhoneLogin: false,
  sessionMaxAgeDays: SESSION_MAX_AGE_DAYS,
  setupCompletedAt: null,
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

let runtimePastEventGraceDays = DEFAULT_APP_SETTINGS.pastEventGraceDays;
let TWH_SESSION_TTL_MS = DEFAULT_APP_SETTINGS.twhSessionTtlMinutes * 60 * 1000; // configurable via app-settings
let EVENT_FORM_TTL_MS = DEFAULT_APP_SETTINGS.eventFormWarmupTtlMinutes * 60 * 1000; // configurable via app-settings
let cachedAppSettings = null;
let activeAppSettingsPromise = null;

const cache = {
  rosterBuffer: null,
  rosterSummary: null,
  rosterTimestamp: 0,
  rosterTtlMs: ROSTER_CACHE_TTL_MS,

  events: null,
  eventsTimestamp: 0,
  eventsTtlMs: 2 * 60 * 60 * 1000, // 2 hours

  carpoolByEventId: new Map(), // in-memory carpool cache
  carpoolTtlMs: CARPOOL_CACHE_TTL_MS, // 0 = live queries; >0 = configurable TTL in ms
  participationByEventId: new Map(), // parsed Form 3707 Y/N/? map cache by eventId

  adultTrainingMap: null,
  adultTrainingTimestamp: 0,
  adultTrainingTtlMs: 2 * 60 * 60 * 1000, // 2 hours

  eventDetailsByEventId: new Map(), // 15-min TTL
  locationById: new Map(), // 60-min TTL
  eventDocumentsList: null, // 30-min TTL
  eventDocumentsTimestamp: 0,
  twhMemberIdMap: null, // 7-day persisted TWH member ID map
  twhMemberIdMapTimestamp: 0,
  twhMemberIdRolesLoaded: new Set(),
  twhMemberIdItemsByKey: new Map(),
  memberPhotosByKey: new Map(), // 24-hr persisted TWH Azure Blob thumbnail URL map
  memberPhotosByName: new Map(),
  memberPhotosTimestamp: 0,
  profileFormWarmupByKey: new Map(), // 2-min pre-warmed TWH profile edit HTML
};

const TWH_MEMBER_IDS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TWH_MEMBER_PHOTOS_TTL_MS = 24 * 60 * 60 * 1000;
let activeMemberPhotosPromise = null;
const PROFILE_FORM_WARMUP_TTL_MS = 2 * 60 * 1000;
const activeProfileWarmupPromises = new Map();
let profileRosterRefreshTimer = null;

let activeRosterPromise = null;
let activeAdultTrainingPromise = null;
let activeEventsPromise = null;
let activeParticipationPromise = null;
const activeCarpoolPromises = new Map();

function clampIntSetting(val, fallback, min, max) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function clampFloatSetting(val, fallback, min, max, decimals = 2) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  const clamped = Math.min(max, Math.max(min, num));
  const factor = Math.pow(10, decimals);
  return Math.round(clamped * factor) / factor;
}

function normalizePublicBaseUrl(raw) {
  const s = String(raw || '').trim().slice(0, 300).replace(/\/+$/, '');
  if (!s) return '';
  if (!/^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(s)) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function normalizeSubdomainRedirects(raw) {
  return String(raw ?? '')
    .replace(/\r\n/g, '\n')
    .trim()
    .slice(0, 1000);
}

function normalizeHostValue(rawHost) {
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

function isLocalHostname(hostname) {
  const clean = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return !clean
    || clean === 'localhost'
    || clean === '127.0.0.1'
    || clean === '::1'
    || clean === '0.0.0.0'
    || clean.endsWith('.localhost')
    || clean.endsWith('.local');
}

function parseSubdomainRedirectRules(raw, targetUrl = null) {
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

function resolveCanonicalRedirect(req, settings = cachedAppSettings || DEFAULT_APP_SETTINGS, env = process.env) {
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

function normalizeAnnualMedFormDeadline(raw) {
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

function getAppBranding(settings = cachedAppSettings || DEFAULT_APP_SETTINGS) {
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

function getRequestBaseUrl(req, settings = cachedAppSettings || DEFAULT_APP_SETTINGS) {
  const configured = normalizePublicBaseUrl(settings?.publicBaseUrl || '');
  if (configured) return configured;
  if (!req) return '';
  const proto = String(req.headers?.['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  const host = String(req.headers?.['x-forwarded-host'] || req.get?.('host') || '').split(',')[0].trim();
  return host ? `${proto}://${host}` : '';
}

function normalizeAppSettings(raw = {}) {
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
    enableAutoReminderEmails: Boolean(
      src.enableAutoReminderEmails === true || String(src.enableAutoReminderEmails).toLowerCase() === 'true',
    ),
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
    adultTrainingCacheTtlMinutes: clampIntSetting(src.adultTrainingCacheTtlMinutes, DEFAULT_APP_SETTINGS.adultTrainingCacheTtlMinutes, 5, 1440),
    eventFormWarmupTtlMinutes: clampIntSetting(src.eventFormWarmupTtlMinutes, DEFAULT_APP_SETTINGS.eventFormWarmupTtlMinutes, 1, 30),
    twhSessionTtlMinutes: clampIntSetting(src.twhSessionTtlMinutes, DEFAULT_APP_SETTINGS.twhSessionTtlMinutes, 5, 60),
    clientAutoRefreshMinutes: clampIntSetting(src.clientAutoRefreshMinutes, DEFAULT_APP_SETTINGS.clientAutoRefreshMinutes, 0, 120),
    futureParticipationMenuItemId: clampIntSetting(src.futureParticipationMenuItemId, DEFAULT_APP_SETTINGS.futureParticipationMenuItemId, 1, 9999999),
    twhTroopUrl: String(src.twhTroopUrl ?? DEFAULT_APP_SETTINGS.twhTroopUrl).trim().slice(0, 300),
    twhUsername: String(src.twhUsername ?? DEFAULT_APP_SETTINGS.twhUsername).trim().slice(0, 120),
    emailProvider: normalizedProvider,
    emailFrom: String(src.emailFrom ?? DEFAULT_APP_SETTINGS.emailFrom).trim().slice(0, 200),
    smtpHost: String(src.smtpHost ?? DEFAULT_APP_SETTINGS.smtpHost).trim().slice(0, 200),
    smtpPort,
    smtpSecure: normalizedSecure,
    smtpUser: String(src.smtpUser ?? DEFAULT_APP_SETTINGS.smtpUser).trim().slice(0, 200),
    carpoolExcludeLocations: String(src.carpoolExcludeLocations ?? DEFAULT_APP_SETTINGS.carpoolExcludeLocations).trim().slice(0, 300),
    carpoolExcludeEventTypes: String(src.carpoolExcludeEventTypes ?? DEFAULT_APP_SETTINGS.carpoolExcludeEventTypes).trim().slice(0, 300),
    enablePhoneLogin: Boolean(src.enablePhoneLogin === true || String(src.enablePhoneLogin).toLowerCase() === 'true'),
    sessionMaxAgeDays: clampIntSetting(src.sessionMaxAgeDays, DEFAULT_APP_SETTINGS.sessionMaxAgeDays, 1, 365),
    setupCompletedAt: src.setupCompletedAt ? String(src.setupCompletedAt).trim().slice(0, 64) : null,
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
      }
      const raw = src.notifTypePolicies && typeof src.notifTypePolicies === 'object' ? src.notifTypePolicies : {};
      for (const [k, v] of Object.entries(raw)) {
        if (!Object.prototype.hasOwnProperty.call(base, k)) continue;
        const target = base[k];
        if (typeof v === 'string' && allowedModes.has(v)) {
          target.mode = v;
          deriveChannelsFromLegacyMode(target, v);
        } else if (v && typeof v === 'object') {
          if (v.enabled !== undefined) target.enabled = Boolean(v.enabled);
          if (allowedModes.has(String(v.mode || ''))) {
            target.mode = String(v.mode);
            if (!v.push && !v.email) deriveChannelsFromLegacyMode(target, target.mode);
          }
          if (allowedAnchors.has(String(v.anchor || ''))) target.anchor = String(v.anchor);
          if (v.stopAfterDays === null || v.stopAfterDays === '') {
            target.stopAfterDays = null;
          } else if (v.stopAfterDays !== undefined && Number.isFinite(Number(v.stopAfterDays))) {
            target.stopAfterDays = clampIntSetting(v.stopAfterDays, 0, 0, 365);
          }
          if (v.urgent !== undefined) target.urgent = Boolean(v.urgent);
          if (v.includeComplianceFooter !== undefined) {
            target.includeComplianceFooter = Boolean(v.includeComplianceFooter);
            target.email.includeComplianceFooter = Boolean(v.includeComplianceFooter);
          }
          if (v.inApp && typeof v.inApp === 'object') {
            if (v.inApp.enabled !== undefined) target.inApp.enabled = Boolean(v.inApp.enabled);
            if (v.inApp.startDaysBefore !== undefined) target.inApp.startDaysBefore = clampIntSetting(v.inApp.startDaysBefore, target.inApp.startDaysBefore, 0, 365);
            if (v.inApp.dismissable !== undefined) target.inApp.dismissable = Boolean(v.inApp.dismissable);
          }
          if (v.push && typeof v.push === 'object') {
            if (v.push.enabled !== undefined) target.push.enabled = Boolean(v.push.enabled);
            if (v.push.startDaysBefore !== undefined) target.push.startDaysBefore = clampIntSetting(v.push.startDaysBefore, target.push.startDaysBefore, 0, 365);
            if (allowedPushModes.has(String(v.push.mode || ''))) target.push.mode = String(v.push.mode);
            if (!target.push.enabled) target.push.mode = 'off';
            else if (target.push.mode === 'off') target.push.enabled = false;
          }
          if (v.email && typeof v.email === 'object') {
            if (v.email.enabled !== undefined) target.email.enabled = Boolean(v.email.enabled);
            if (v.email.startDaysBefore !== undefined) target.email.startDaysBefore = clampIntSetting(v.email.startDaysBefore, target.email.startDaysBefore, 0, 365);
            if (allowedEmailModes.has(String(v.email.mode || ''))) target.email.mode = String(v.email.mode);
            if (v.email.includeComplianceFooter !== undefined) {
              target.email.includeComplianceFooter = Boolean(v.email.includeComplianceFooter);
              target.includeComplianceFooter = Boolean(v.email.includeComplianceFooter);
            }
            if (!target.email.enabled) target.email.mode = 'off';
            else if (target.email.mode === 'off') target.email.enabled = false;
          }
          // SMS stays a disabled placeholder until Phase 4 SMS provider is configured
          target.sms = { enabled: false, startDaysBefore: clampIntSetting(v.sms?.startDaysBefore, target.sms.startDaysBefore, 0, 365), mode: 'off' };
        }
      }
      base.security = cloneRule(DEFAULT_APP_SETTINGS.notifTypePolicies.security);
      return base;
    })(),
  };
}

function applyAppSettingsToRuntime(settings, { overrideRosterEnv = false } = {}) {
  const norm = normalizeAppSettings(settings);
  runtimePastEventGraceDays = norm.pastEventGraceDays;
  cache.eventsTtlMs = norm.eventsCacheTtlMinutes * 60 * 1000;
  cache.adultTrainingTtlMs = norm.adultTrainingCacheTtlMinutes * 60 * 1000;
  if (overrideRosterEnv || process.env.ROSTER_CACHE_TTL_MS === undefined) {
    cache.rosterTtlMs = norm.rosterCacheTtlHours * 3600 * 1000;
  }
  EVENT_FORM_TTL_MS = norm.eventFormWarmupTtlMinutes * 60 * 1000;
  TWH_SESSION_TTL_MS = norm.twhSessionTtlMinutes * 60 * 1000;
  notifier.setOverrides({
    appDisplayName: getAppBranding(norm).displayName,
    emailProvider: norm.emailProvider,
    emailFrom: norm.emailFrom,
    smtpHost: norm.smtpHost,
    smtpPort: norm.smtpPort,
    smtpSecure: norm.smtpSecure,
    smtpUser: norm.smtpUser,
    coordinatorNotifyEmails: norm.coordinatorNotifyEmails,
    resendApiKey: runtimeSecrets?.resendApiKey || '',
    smtpPass: runtimeSecrets?.smtpPass || '',
  });
  return norm;
}

function resetAppSettingsCache() {
  cachedAppSettings = null;
  activeAppSettingsPromise = null;
  runtimeSecrets = {};
  secretsVault.resetCache();
  notifier.setOverrides({});
}

async function getAppSettings({ forceRefresh = false } = {}) {
  if (!forceRefresh && cachedAppSettings) {
    return cachedAppSettings;
  }
  if (!forceRefresh && activeAppSettingsPromise) {
    return activeAppSettingsPromise;
  }
  activeAppSettingsPromise = (async () => {
    try {
      const stored = await storage.readJson(APP_SETTINGS_PATH);
      const norm = normalizeAppSettings(stored || {});
      cachedAppSettings = norm;
      applyAppSettingsToRuntime(norm);
      return norm;
    } catch {
      const fallback = normalizeAppSettings(DEFAULT_APP_SETTINGS);
      cachedAppSettings = fallback;
      applyAppSettingsToRuntime(fallback);
      return fallback;
    } finally {
      activeAppSettingsPromise = null;
    }
  })();
  return activeAppSettingsPromise;
}

async function refreshRuntimeConfig({ forceRefresh = false } = {}) {
  const settings = await getAppSettings({ forceRefresh });
  let secrets = {};
  let decryptErrors = [];
  try {
    const res = await secretsVault.getAllDecryptedSecrets({ forceRefresh });
    secrets = res.secrets || {};
    decryptErrors = res.decryptErrors || [];
  } catch {
    secrets = {};
  }
  runtimeSecrets = secrets;
  applyAppSettingsToRuntime(settings);
  return { settings, secrets, decryptErrors };
}

function evaluatePhase1EnvChecks(env = process.env) {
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

  // Email env check (strict enc:v1: required on RESEND_API_KEY, SMTP_PASS, GMAIL_APP_PASSWORD)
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
      message: `Plaintext secret rejected for ${plaintextVars.join(', ')}. Encrypt to ${ENV_ENC_PREFIX}... before saving.`,
    };
  } else if (plaintextVars.length > 0 && activeEmailProvider) {
    // Reject even if another fallback exists when the supplied secret var was left plaintext
    email = {
      ok: false,
      status: 'plaintext_rejected',
      provider: activeEmailProvider,
      invalidVars: plaintextVars,
      message: `Plaintext secret detected in ${plaintextVars.join(', ')}. All secret email env vars must be encrypted (${ENV_ENC_PREFIX}...).`,
    };
  } else if (decryptFailedVars.length > 0) {
    email = {
      ok: false,
      status: 'decrypt_failed',
      provider: activeEmailProvider,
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
        ? 'Encrypted Resend email transport is configured.'
        : `Encrypted SMTP transport is configured (${smtpHost}).`,
    };
  } else if (forcedProvider === 'none' || forcedProvider === 'in-app') {
    email = {
      ok: false,
      status: 'missing',
      provider: 'in-app',
      invalidVars: [],
      message: 'EMAIL_PROVIDER is disabled (none/in-app). Phase 2 requires an outbound email provider for Owner Email verification.',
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

  // Persistent Storage env check (strict enc:v1: required on GITHUB_DATA_TOKEN)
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

function buildHostEnvSummary() {
  const checks = evaluatePhase1EnvChecks(process.env);
  const ghTokenCheck = inspectEncryptedEnvVar(process.env.GITHUB_DATA_TOKEN, getRawMasterKey(process.env), { strict: true });
  return {
    masterKeyConfigured: checks.masterKey.ok,
    masterKeyStatus: checks.masterKey.status,
    ownerEmailConfigured: checks.ownerEmail.ok,
    ownerEmailStatus: checks.ownerEmail.status,
    ownerEmailMasked: checks.ownerEmail.maskedEmail || '',
    storageMode: storage.mode,
    storageStatus: checks.storage.status,
    dataDirConfigured: Boolean(String(process.env.DATA_DIR || '').trim()),
    githubRepo: String(process.env.GITHUB_DATA_REPO || '').trim() || null,
    githubTokenStatus: ghTokenCheck.status,
    envEmailProvider: checks.email.provider || null,
    envEmailStatus: checks.email.status,
  };
}

async function getSetupState({ forceRefresh = false } = {}) {
  const isTestBypass = isPlaintextTestEnvAllowed();
  const checks = evaluatePhase1EnvChecks(process.env);

  if (isTestBypass) {
    return {
      setupRequired: false,
      stage: 'complete',
      phase1Ready: true,
      checks,
      masterKeyConfigured: secretsVault.hasMasterKey(),
      ownerEmailMasked: checks.ownerEmail.maskedEmail || maskEmail(getOwnerEmail()),
      decryptErrors: [],
      storageMode: storage.mode,
      persistentStorageReady: storage.mode !== 'memory',
      envDetected: {
        emailConfigured: Boolean(notifier.getStatus().emailEnabled),
      },
      twhConfigured: true,
      twhPasswordStored: true,
      emailConfigured: Boolean(notifier.getStatus().emailEnabled),
      setupCompletedAt: 'test-bypass',
    };
  }

  if (!checks.phase1Ready) {
    return {
      setupRequired: true,
      stage: 'phase1_env',
      phase1Ready: false,
      checks,
      masterKeyConfigured: checks.masterKey.ok,
      ownerEmailMasked: checks.ownerEmail.maskedEmail || '',
      decryptErrors: [],
      storageMode: checks.storage.mode,
      persistentStorageReady: checks.storage.ok,
      envDetected: {
        emailConfigured: checks.email.ok,
      },
      twhConfigured: false,
      twhPasswordStored: false,
      emailConfigured: checks.email.ok,
      setupCompletedAt: null,
    };
  }

  const { settings, secrets, decryptErrors } = await refreshRuntimeConfig({ forceRefresh });

  const effTwhUrl = String(settings.twhTroopUrl || '').trim();
  const effTwhUser = String(settings.twhUsername || '').trim();
  const effTwhPass = String(secrets.twhPassword || '').trim();
  const twhConfigured = Boolean(effTwhUrl && effTwhUser && effTwhPass);
  const setupCompletedAt = settings.setupCompletedAt || null;
  const setupRequired = !setupCompletedAt;
  const emailConfigured = Boolean(notifier.getStatus(settings.coordinatorNotifyEmails).emailEnabled);

  return {
    setupRequired,
    stage: setupRequired ? 'phase2_verify_and_config' : 'complete',
    phase1Ready: true,
    checks,
    masterKeyConfigured: true,
    ownerEmailMasked: checks.ownerEmail.maskedEmail || '',
    decryptErrors,
    storageMode: checks.storage.mode,
    persistentStorageReady: checks.storage.ok,
    envDetected: {
      emailConfigured: checks.email.ok,
    },
    twhConfigured,
    twhPasswordStored: Boolean(effTwhPass),
    emailConfigured,
    setupCompletedAt,
  };
}

async function saveAppSettings(patch = {}, actor = {}, { allowSetupComplete = false } = {}) {
  const prev = await getAppSettings();
  const nextPatch = (patch && typeof patch === 'object') ? { ...patch } : {};
  if (!allowSetupComplete) {
    nextPatch.setupCompletedAt = prev.setupCompletedAt || null;
  }
  const merged = normalizeAppSettings({ ...prev, ...nextPatch });
  const nowIso = new Date().toISOString();
  const actorMeta = {
    userId: actor?.userId || null,
    displayName: actor?.displayName || actor?.name || 'Site Admin',
    authMethod: actor?.authMethod || 'session',
  };
  await storage.writeJson(
    APP_SETTINGS_PATH,
    {
      ...merged,
      updatedAt: nowIso,
      updatedBy: actorMeta,
    },
    `config: update app settings by ${actorMeta.displayName}`,
  );
  cachedAppSettings = merged;
  applyAppSettingsToRuntime(merged, { overrideRosterEnv: true });

  if (
    prev.carpoolExcludeLocations !== merged.carpoolExcludeLocations
    || prev.carpoolExcludeEventTypes !== merged.carpoolExcludeEventTypes
    || prev.eventHorizonDays !== merged.eventHorizonDays
    || prev.pastEventGraceDays !== merged.pastEventGraceDays
  ) {
    cache.events = null;
    cache.eventsTimestamp = 0;
  }
  if (prev.twhTroopUrl !== merged.twhTroopUrl || prev.twhUsername !== merged.twhUsername) {
    invalidateTwhSession();
  }

  const changes = [];
  for (const key of Object.keys(DEFAULT_APP_SETTINGS)) {
    if (prev[key] !== merged[key]) {
      changes.push({ field: key, from: prev[key], to: merged[key] });
    }
  }
  if (changes.length > 0) {
    storage.appendAuditEntry('event-settings', {
      eventId: 'app-settings',
      entryType: 'setting',
      action: 'app_settings_update',
      timestamp: nowIso,
      actor: actorMeta,
      changes,
      summary: `${actorMeta.displayName} updated ${changes.length} app setting(s): ${changes.map((c) => c.field).join(', ')}`,
    }).catch(() => {});
  }

  return merged;
}

async function canonicalHostRedirectMiddleware(req, res, next) {
  try {
    if (!isProductionRuntime(process.env)) return next();
    if (String(process.env.DISABLE_CANONICAL_REDIRECT || '').trim().toLowerCase() === 'true') return next();
    const method = String(req.method || '').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return next();
    const p = req.path || '/';
    if (p === '/healthz' || p === '/api/health') return next();

    const settings = cachedAppSettings || await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
    const redirectUrl = resolveCanonicalRedirect(req, settings, process.env);
    if (redirectUrl) {
      return res.redirect(302, redirectUrl);
    }
    return next();
  } catch {
    return next();
  }
}

app.use(express.json());

// Zero-dependency gzip compression for text/JSON/CSS/JS/SVG/manifest payloads >= 1 KB
const COMPRESSIBLE_CT_RE = /^(?:text\/|application\/(?:json|javascript|manifest\+json|xml)|image\/svg\+xml)/i;
app.use((req, res, next) => {
  if (req.method === 'HEAD') return next();
  const acceptEnc = String(req.headers['accept-encoding'] || '');
  if (!/\bgzip\b/i.test(acceptEnc)) return next();

  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);
  const chunks = [];
  let buffering = null; // null = undecided, true = buffer for gzip, false = pass through

  function decideMode() {
    if (buffering !== null) return buffering;
    if (res.getHeader('content-encoding')) {
      buffering = false;
      return false;
    }
    const ct = String(res.getHeader('content-type') || '');
    const status = res.statusCode || 200;
    if (status === 204 || status === 304 || !COMPRESSIBLE_CT_RE.test(ct)) {
      buffering = false;
      return false;
    }
    buffering = true;
    return true;
  }

  res.write = (chunk, encoding, cb) => {
    if (decideMode()) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      if (typeof encoding === 'function') encoding();
      else if (typeof cb === 'function') cb();
      return true;
    }
    return origWrite(chunk, encoding, cb);
  };

  res.end = (chunk, encoding, cb) => {
    if (decideMode()) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      const full = Buffer.concat(chunks);
      res.vary('Accept-Encoding');
      if (full.length >= 1024 && !res.headersSent) {
        try {
          const gzipped = zlib.gzipSync(full, { level: 6 });
          res.removeHeader('Content-Length');
          res.setHeader('Content-Encoding', 'gzip');
          res.setHeader('Content-Length', gzipped.length);
          return origEnd(gzipped, cb);
        } catch {
          // Fall back to uncompressed body on unexpected zlib error
        }
      }
      return origEnd(full, cb);
    }
    return origEnd(chunk, encoding, cb);
  };

  return next();
});

app.use(canonicalHostRedirectMiddleware);
app.use(globalPageAuthMiddleware);
app.get('/setup', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'setup.html'));
});
app.get('/login', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});
app.get('/admin', (_req, res) => {
  return res.redirect(302, '/admin.html');
});
app.get('/driver/:id', (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).send('Invalid event ID');
  }
  return res.redirect(302, `/driver.html?id=${encodeURIComponent(eventId)}`);
});
app.get('/manifest.webmanifest', async (_req, res) => {
  try {
    const settings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
    const branding = getAppBranding(settings);
    const isDevManifest = !isProductionRuntime() && !isTestEnvironment;
    const manifestName = isDevManifest ? `${branding.displayName} (Dev)` : branding.displayName;
    const manifestShortName = isDevManifest
      ? `${branding.shortName.replace(/^Troop\s+/i, 'T')} Dev`
      : branding.shortName;
    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    return res.json({
      id: '/',
      name: manifestName,
      short_name: manifestShortName,
      description: `${manifestName} — troop events, carpool coordination, compliance, and member logistics.`,
      start_url: '/',
      scope: '/',
      display: 'standalone',
      orientation: 'portrait-primary',
      background_color: '#f8fafc',
      theme_color: '#0f172a',
      icons: [
        { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-maskable-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
        { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    });
  } catch {
    return res.sendFile(path.join(__dirname, 'public', 'manifest.webmanifest'));
  }
});
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res, filePath) {
    if (filePath.endsWith('.webmanifest')) {
      res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      return;
    }
    if (filePath.endsWith('sw.js')) {
      res.setHeader('Cache-Control', 'no-cache');
      return;
    }
    const norm = filePath.replace(/\\/g, '/');
    if (norm.includes('/public/icons/') || norm.includes('/public/images/')) {
      res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
      return;
    }
    if (norm.includes('/public/shared/')) {
      res.setHeader(
        'Cache-Control',
        isProductionRuntime()
          ? 'public, max-age=3600, stale-while-revalidate=86400'
          : 'no-cache',
      );
    }
  },
}));

app.get(['/healthz', '/api/health'], (req, res) => {
  maybeRunOpportunisticJobs(req);
  res.status(200).send('OK');
});

// Host-agnostic opportunistic background notification & compliance sweep hook (non-blocking)
let lastOpportunisticCheckMs = 0;
let activeOpportunisticSweepPromise = null;

function maybeRunOpportunisticJobs(req) {
  if (!req || req.method !== 'GET') return;
  const p = req.path || '';
  if (p === '/manifest.webmanifest' || p.startsWith('/shared/') || p.startsWith('/icons/') || p.startsWith('/setup') || p.startsWith('/login')) {
    return;
  }
  if (isTestEnvironment && process.env.ALLOW_OPPORTUNISTIC_JOBS_IN_TEST !== 'true') {
    return;
  }
  const now = Date.now();
  const checkIntervalMs = clampIntSetting(
    cachedAppSettings?.notifSweepCheckMinutes,
    DEFAULT_APP_SETTINGS.notifSweepCheckMinutes,
    1,
    1440,
  ) * 60 * 1000;
  if (activeOpportunisticSweepPromise || now - lastOpportunisticCheckMs < checkIntervalMs) {
    return;
  }
  lastOpportunisticCheckMs = now;
  activeOpportunisticSweepPromise = (async () => {
    try {
      const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
      // 1. Unified notification & scheduled morning digest sweep (self-gated by digestTime PT + ledger)
      await runNotificationSweep({ source: 'opportunistic', dryRun: false, req }).catch(() => null);
      // 2. Legacy standalone compliance reminder email sweep (only when explicitly enabled)
      if (!appSettings.enableAutoReminderEmails) return;
      const jobsState = await readJobsState();
      const lastTs = jobsState.lastSweepAt ? Date.parse(jobsState.lastSweepAt) : 0;
      if (lastTs && now - lastTs < 24 * 3600 * 1000) return;
      await runReminderSweep({ source: 'opportunistic', dryRun: false, req });
    } catch {
      // Never impact live user requests
    } finally {
      activeOpportunisticSweepPromise = null;
    }
  })();
}

app.use((req, _res, next) => {
  maybeRunOpportunisticJobs(req);
  next();
});

function isRosterCacheFresh() {
  return Boolean(cache.rosterBuffer) && Date.now() - cache.rosterTimestamp < cache.rosterTtlMs;
}

function parseCsv(text) {
  const lines = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  const cleanText = (text || '').replace(/^\uFEFF/, '');

  for (let i = 0; i < cleanText.length; i++) {
    const c = cleanText[i];
    const next = cleanText[i + 1];

    if (inQuotes) {
      if (c === '"' && next === '"') {
        cell += '"';
        i++;
      } else if (c === '"') {
        inQuotes = false;
      } else {
        cell += c;
      }
    } else {
      if (c === '"') {
        inQuotes = true;
      } else if (c === ',') {
        row.push(cell.trim());
        cell = '';
      } else if (c === '\r' && next === '\n') {
        row.push(cell.trim());
        lines.push(row);
        row = [];
        cell = '';
        i++;
      } else if (c === '\n' || c === '\r') {
        row.push(cell.trim());
        lines.push(row);
        row = [];
        cell = '';
      } else {
        cell += c;
      }
    }
  }
  if (cell || row.length > 0) {
    row.push(cell.trim());
    lines.push(row);
  }

  if (lines.length === 0) return [];

  const headers = lines[0].map((h) => h.replace(/^["']|["']$/g, '').trim());
  const records = [];

  for (let r = 1; r < lines.length; r++) {
    const rData = lines[r];
    if (rData.length === 1 && !rData[0]) continue;
    const obj = {};
    for (let c = 0; c < headers.length; c++) {
      obj[headers[c]] = rData[c] !== undefined ? rData[c] : '';
    }
    records.push(obj);
  }

  return records;
}

function sendDownload(res, buffer, cacheHit) {
  res.setHeader('X-Cache-Hit', String(cacheHit));
  res.setHeader('Content-Disposition', 'attachment; filename="troop_roster.csv"');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  return res.send(buffer);
}

function makeClient() {
  const cookieJar = new CookieJar();

  return gotScraping.extend({
    cookieJar,
    timeout: {
      request: 20000,
    },
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
    },
  });
}

function getTroopWebHostConfig() {
  const allowTestPlain = isPlaintextTestEnvAllowed();
  const troopUrl = String(cachedAppSettings?.twhTroopUrl || (allowTestPlain ? process.env.TWH_TROOP_URL : '') || '').trim();
  const username = String(cachedAppSettings?.twhUsername || (allowTestPlain ? process.env.TWH_USERNAME : '') || '').trim();
  const password = String(runtimeSecrets?.twhPassword || (allowTestPlain ? process.env.TWH_PASSWORD : '') || '').trim();

  if (!troopUrl || !username || !password) {
    throw new Error('TroopWebHost environment variables are not configured.');
  }

  return { troopUrl, username, password };
}

function getTroopWebHostRootUrl(troopUrl) {
  const url = new URL(troopUrl);
  const pathname = url.pathname
    .replace(/\/Index\.htm(?:l)?$/i, '')
    .replace(/\/+$/, '');

  return `${url.origin}${pathname}`;
}

let cachedTwhSession = null;
let cachedTwhSessionExpiresAt = 0;
let cachedTwhSessionKey = '';
let activeTwhAuthPromise = null;
let activeTwhAuthKey = '';

let twhKeepAliveInterval = null;

function ensureTwhKeepAlive() {
  if (twhKeepAliveInterval) return;
  // Proactive background keep-alive every 5 minutes:
  // If session exists and has less than 8 minutes of TTL remaining, refresh it in the background
  twhKeepAliveInterval = setInterval(async () => {
    try {
      if (cachedTwhSession && Date.now() > (cachedTwhSessionExpiresAt - 8 * 60 * 1000)) {
        const config = getTroopWebHostConfig();
        await authenticateTroopWebHost(config, true);
        console.log('[TWH Session] Proactively refreshed background session.');
      }
    } catch {
      // Background refresh is best-effort
    }
  }, 5 * 60 * 1000);
  if (twhKeepAliveInterval.unref) {
    twhKeepAliveInterval.unref();
  }
}

function invalidateTwhSession() {
  cachedTwhSession = null;
  cachedTwhSessionExpiresAt = 0;
  cachedTwhSessionKey = '';
}

async function authenticateTroopWebHost({ troopUrl, username, password }, forceFresh = false, cacheSession = true) {
  if (!troopUrl || !username || !password) {
    throw new Error('Missing troopUrl, username, or password.');
  }

  const sessionKey = `${troopUrl}|${username}`;
  if (cacheSession && !forceFresh && cachedTwhSession && cachedTwhSessionKey === sessionKey && Date.now() < cachedTwhSessionExpiresAt) {
    return cachedTwhSession;
  }

  if (cacheSession && activeTwhAuthPromise && activeTwhAuthKey === sessionKey) {
    return activeTwhAuthPromise;
  }

  const runAuth = async () => {
    const client = makeClient();
    const rootUrl = getTroopWebHostRootUrl(troopUrl);

    let $;
    let loginResponse;
    let html = '';

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const homeResponse = await client.get(`${rootUrl}/Index.htm`);
      html = typeof homeResponse.body === 'string' ? homeResponse.body : String(homeResponse.body ?? '');

      if (!html) {
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 500));
          continue;
        }
        throw new Error('Unable to load TroopWebHost landing page.');
      }

      $ = cheerio.load(html);
      loginResponse = homeResponse;

      if ($('form').length === 0) {
        const redirectResponse = await client.get(`${rootUrl}/Redirect.htm`);
        const redirectBody = String(redirectResponse.body ?? '');
        const $redirect = cheerio.load(redirectBody);
        const redirectAction = $redirect('form').attr('action');
        let loginUrl = redirectAction ? new URL(redirectAction, redirectResponse.url).toString() : '';

        if (!loginUrl) {
          console.warn('[TWH Auth] Redirect.htm missing form:', {
            attempt,
            status: redirectResponse.statusCode,
            url: redirectResponse.url,
            snippet: redirectBody.replace(/\s+/g, ' ').slice(0, 200),
          });
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 600));
            continue;
          }
          // Fallback to standard TroopWebHost Application_ID landing URL if Redirect.htm was rate-limited/empty
          const fallbackOrigin = new URL(rootUrl).origin;
          if (/troopwebhost\.org$/i.test(new URL(rootUrl).hostname)) {
            loginUrl = `${fallbackOrigin}/Index.aspx?Application_ID=2858`;
          } else {
            throw new Error('TroopWebHost landing page did not provide a login redirect.');
          }
        }

        loginResponse = await client.get(loginUrl);
        html = typeof loginResponse.body === 'string'
          ? loginResponse.body
          : String(loginResponse.body ?? '');
        $ = cheerio.load(html);
      }

      if ($('form').length > 0) break;
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 600));
      }
    }

    const loginForm = $('form').first();
    if (loginForm.length === 0) {
      throw new Error('TroopWebHost login form was not found.');
    }

    const loginPayload = {};

    loginForm.find('input').each((_, element) => {
      const name = $(element).attr('name');
      if (!name) {
        return;
      }

      loginPayload[name] = $(element).attr('value') || '';
    });

    const userInputName = loginForm.find('input[type="text"][name*="User" i]').attr('name') || 'txtUser';
    const passInputName = loginForm.find('input[type="password"]').attr('name') || 'txtPassword';

    loginPayload[userInputName] = username;
    loginPayload[passInputName] = password;
    loginPayload.Selected_Action = 'login';
    loginPayload.Selected_Button_ID = loginForm.find('input[name="login"]').attr('id') || 'login';

    const formAction = loginForm.attr('action') || loginResponse.url;
    const postUrl = new URL(formAction, loginResponse.url).toString();

    const loginPostResponse = await client.post(postUrl, {
      form: loginPayload,
      followRedirect: false,
      headers: {
        Referer: `${rootUrl}/Index.htm`,
      },
    });

    let sessionResult;
    if (loginPostResponse.statusCode >= 300 && loginPostResponse.statusCode < 400) {
      const redirectUrl = loginPostResponse.headers.location;
      if (!redirectUrl) {
        throw new Error('TroopWebHost login did not provide a redirect.');
      }

      const authenticatedResponse = await client.get(new URL(redirectUrl, postUrl).toString(), {
        followRedirect: false,
      });
      const bodyStr = String(authenticatedResponse.body || '');
      const isLoggedIn = !/Invalid User ID|invalid password|Log On\s*</i.test(bodyStr)
        && (/Log Off|Menu_Item_ID=|formCustom\.aspx/i.test(bodyStr) || authenticatedResponse.statusCode === 200);

      sessionResult = { client, rootUrl, loginUrl: authenticatedResponse.url, authenticatedResponse, isLoggedIn };
    } else {
      const bodyStr = String(loginPostResponse.body || '');
      const isLoggedIn = /Log Off/i.test(bodyStr) && !/Invalid User ID|invalid password/i.test(bodyStr);
      sessionResult = { client, rootUrl, loginUrl: loginResponse.url, authenticatedResponse: loginPostResponse, isLoggedIn };
    }

    if (cacheSession) {
      cachedTwhSession = sessionResult;
      cachedTwhSessionKey = sessionKey;
      cachedTwhSessionExpiresAt = Date.now() + TWH_SESSION_TTL_MS;
      ensureTwhKeepAlive();
    }

    return sessionResult;
  };

  if (!cacheSession) {
    return runAuth();
  }

  activeTwhAuthKey = sessionKey;
  activeTwhAuthPromise = runAuth().finally(() => {
    if (activeTwhAuthKey === sessionKey) {
      activeTwhAuthPromise = null;
      activeTwhAuthKey = '';
    }
  });
  return activeTwhAuthPromise;
}

function getFirstAndLast(rawName) {
  if (!rawName) return { first: '', last: '' };
  const trimmed = rawName.trim();
  if (trimmed.includes(',')) {
    const parts = trimmed.split(',').map((s) => s.trim().toLowerCase());
    return { last: parts[0] || '', first: parts.slice(1).join(' ') || '' };
  }
  const parts = trimmed.split(/\s+/).map((s) => s.toLowerCase());
  return { first: parts.slice(0, parts.length - 1).join(' ') || '', last: parts[parts.length - 1] || '' };
}

const NICKNAMES = {
  tom: ['thomas', 'tommy'],
  thomas: ['tom', 'tommy'],
  tommy: ['tom', 'thomas'],
  mike: ['michael', 'mikey'],
  michael: ['mike', 'mikey'],
  mikey: ['mike', 'michael'],
  chris: ['christopher', 'christina', 'christine'],
  christopher: ['chris'],
  dan: ['daniel', 'danny'],
  daniel: ['dan', 'danny'],
  dave: ['david', 'davey'],
  david: ['dave', 'davey'],
  matt: ['matthew'],
  matthew: ['matt'],
  ben: ['benjamin', 'benny'],
  benjamin: ['ben', 'benny'],
  alex: ['alexander', 'alexandra', 'alexis'],
  alexander: ['alex'],
  alexandra: ['alex', 'ally', 'allie'],
  sam: ['samuel', 'samantha', 'sammy'],
  samuel: ['sam', 'sammy'],
  samantha: ['sam', 'sammy'],
  nick: ['nicholas'],
  nicholas: ['nick'],
  kate: ['katherine', 'catherine', 'katie'],
  katie: ['katherine', 'catherine', 'kate'],
  katherine: ['kate', 'katie', 'kathy'],
  catherine: ['kate', 'katie', 'cathy'],
  liz: ['elizabeth', 'lizzie', 'beth', 'ellie'],
  beth: ['elizabeth'],
  ellie: ['elizabeth', 'eleanor', 'ellen'],
  elizabeth: ['liz', 'lizzie', 'beth', 'ellie'],
  jen: ['jennifer', 'jenny'],
  jenny: ['jennifer', 'jen'],
  jennifer: ['jen', 'jenny'],
  em: ['emily', 'emma'],
  emily: ['em'],
  emma: ['em'],
  madi: ['madison', 'madelaine', 'madeline', 'maddie', 'maddy'],
  maddie: ['madison', 'madelaine', 'madeline', 'madi', 'maddy'],
  maddy: ['madison', 'madelaine', 'madeline', 'maddie', 'madi'],
  madison: ['madi', 'maddie', 'maddy'],
  madeline: ['madi', 'maddie', 'maddy'],
  madelaine: ['madi', 'maddie', 'maddy'],
  will: ['william', 'bill', 'billy', 'liam'],
  bill: ['william', 'will', 'billy'],
  william: ['will', 'bill', 'billy', 'liam'],
  rob: ['robert', 'bob', 'bobby'],
  bob: ['robert', 'rob', 'bobby'],
  robert: ['rob', 'bob', 'bobby'],
  jim: ['james', 'jimmy'],
  james: ['jim', 'jimmy'],
  joe: ['joseph', 'joey'],
  joseph: ['joe', 'joey'],
  jon: ['jonathan', 'john'],
  john: ['jon', 'johnny', 'jonathan'],
  jonathan: ['jon', 'john'],
  greg: ['gregory'],
  gregory: ['greg'],
  steve: ['steven', 'stephen'],
  steven: ['steve'],
  stephen: ['steve'],
  andy: ['andrew', 'drew'],
  andrew: ['andy', 'drew'],
  zach: ['zachary', 'zack'],
  zachary: ['zach', 'zack'],
  josh: ['joshua'],
  joshua: ['josh'],
  tim: ['timothy', 'timmy'],
  timothy: ['tim', 'timmy'],
  ken: ['kenneth', 'kenny'],
  kenneth: ['ken', 'kenny'],
  tony: ['anthony'],
  anthony: ['tony'],
  cindy: ['cynthia'],
  cynthia: ['cindy'],
  chuck: ['charles'],
  charles: ['chuck'],
  sandy: ['sandra'],
  sandra: ['sandy'],
  kim: ['kimberly'],
  kimberly: ['kim'],
  jackie: ['jacqueline'],
  jacqueline: ['jackie'],
  penny: ['penelope'],
  penelope: ['penny'],
  katrina: ['ekaterina'],
  ekaterina: ['katrina'],
};

function normalizeFullName(name) {
  return (name || '').toLowerCase().replace(/[^a-z0-9]/g, ' ').trim().replace(/\s+/g, ' ');
}

function toDisplayName(rawName) {
  if (!rawName) return '';
  const trimmed = rawName.trim();
  if (trimmed.includes(',')) {
    const parts = trimmed.split(',').map((s) => s.trim());
    const last = parts[0] || '';
    const first = parts.slice(1).join(' ') || '';
    return `${first} ${last}`.trim();
  }
  return trimmed;
}

function cleanAndDedupePhones(...phoneInputs) {
  const rawList = phoneInputs.filter(Boolean).join(' ');
  if (!rawList) return '';

  const phoneRegex = /(?:([HCW]):\s*)?(\+?1?[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4})/gi;
  const found = [];
  let match;
  while ((match = phoneRegex.exec(rawList)) !== null) {
    const rawNum = match[2];
    const digits = rawNum.replace(/\D/g, '').slice(-10);
    if (digits.length === 10) {
      found.push({ rawNum: rawNum.trim(), digits });
    }
  }

  if (found.length === 0) {
    return rawList.replace(/\s+/g, ' ').trim();
  }

  const seenDigits = new Set();
  const unique = [];
  for (const item of found) {
    if (!seenDigits.has(item.digits)) {
      seenDigits.add(item.digits);
      const formatted = `(${item.digits.slice(0, 3)}) ${item.digits.slice(3, 6)}-${item.digits.slice(6)}`;
      unique.push(formatted);
    }
  }
  return unique.join(' / ');
}

function areExactSamePersonName(nameA, nameB) {
  if (!nameA || !nameB) return false;
  const tokensA = normalizeFullName(nameA).split(' ').filter(Boolean).sort();
  const tokensB = normalizeFullName(nameB).split(' ').filter(Boolean).sort();
  if (tokensA.length === 0 || tokensB.length === 0) return false;
  if (tokensA.length !== tokensB.length) return false;
  return tokensA.every((t, i) => t === tokensB[i]);
}

function getNameVariations(rawName) {
  if (!rawName) return [];
  const trimmed = rawName.trim();
  const set = new Set();

  function addPair(last, first) {
    if (!last && !first) return;
    if (last && first) {
      set.add(normalizeFullName(`${last} ${first}`));
      set.add(normalizeFullName(`${first} ${last}`));
    } else if (last) {
      set.add(normalizeFullName(last));
    }
  }

  // Raw normalized representation
  set.add(normalizeFullName(trimmed));

  // Extract quoted nicknames (e.g. Rivera, Cynthia "Cindy" or Miller, Charles "Chuck "Sunny"")
  const nicknames = [];
  const quoteRegex = /"([^"]+)"/g;
  let qMatch;
  while ((qMatch = quoteRegex.exec(trimmed)) !== null) {
    const n = qMatch[1].trim();
    if (n) nicknames.push(n);
  }

  const unquoted = trimmed.replace(/"[^"]*"/g, ' ').replace(/\s+/g, ' ').trim();

  let lastName = '';
  let firstName = '';
  if (unquoted.includes(',')) {
    const parts = unquoted.split(',').map((s) => s.trim());
    lastName = parts[0] || '';
    firstName = parts.slice(1).join(' ') || '';
    addPair(lastName, firstName);
  } else {
    const parts = unquoted.split(/\s+/);
    if (parts.length >= 2) {
      lastName = parts[parts.length - 1];
      firstName = parts.slice(0, -1).join(' ');
      addPair(lastName, firstName);
    }
  }

  // Add variations for each quoted nickname
  for (const nick of nicknames) {
    const cleanNicks = nick.replace(/"/g, ' ').split(/\s+/).filter(Boolean);
    for (const cn of cleanNicks) {
      if (lastName) {
        addPair(lastName, cn);
      }
    }
  }

  // Add variations for known dictionary nicknames
  if (firstName && lastName) {
    const fnTokens = firstName.toLowerCase().split(/\s+/);
    for (const tok of fnTokens) {
      const aliases = NICKNAMES[tok] || [];
      for (const alias of aliases) {
        addPair(lastName, alias);
      }
    }
  }

  return Array.from(set).filter(Boolean);
}

async function downloadReportExport({ client, rootUrl, loginUrl }, menuItemId) {
  let lastError;

  for (const format of ['CSV', 'XLS']) {
    try {
      const reportUrl = new URL(
        `/FormReport.aspx?Menu_Item_ID=${menuItemId}&Stack=1&ReportFormat=${format}`,
        loginUrl,
      ).toString();
      const reportResponse = await client.get(reportUrl, {
        responseType: 'buffer',
        headers: {
          Referer: `${rootUrl}/Index.htm`,
        },
        timeout: { request: 25000 },
      });

      const reportBody = reportResponse.body ?? reportResponse.rawBody;
      const reportBuffer = Buffer.isBuffer(reportBody)
        ? reportBody
        : Buffer.from(reportBody ?? '');
      const contentType = String(reportResponse.headers['content-type'] || '');

      if (
        reportResponse.statusCode >= 200
        && reportResponse.statusCode < 300
        && reportBuffer.length > 0
        && !contentType.includes('text/html')
      ) {
        return reportBuffer;
      }

      lastError = new Error(`TroopWebHost returned an unusable ${format} export response for menu item ${menuItemId}.`);
    } catch (error) {
      lastError = error;
    }
  }

  return null;
}

async function downloadRosterExport(session) {
  const buf = await downloadReportExport(session, 45897);
  if (!buf) {
    throw new Error('TroopWebHost roster export (Menu_Item_ID=45897) could not be retrieved.');
  }
  return buf;
}

async function fetchRosterFromTroopWebHost(config) {
  let session = await authenticateTroopWebHost(config);
  try {
    const [
      rosterBuffer,
      crossRef52053Buffer,
      crossRef52055Buffer,
      userPerm45973Buffer,
      taskRole46073Buffer,
    ] = await Promise.all([
      downloadRosterExport(session),
      downloadReportExport(session, 52053).catch(() => null),
      downloadReportExport(session, 52055).catch(() => null),
      downloadReportExport(session, 45973).catch(() => null),
      downloadReportExport(session, 46073).catch(() => null),
    ]);
    return {
      rosterBuffer,
      crossRef52053Buffer,
      crossRef52055Buffer,
      userPerm45973Buffer,
      taskRole46073Buffer,
    };
  } catch (err) {
    invalidateTwhSession();
    session = await authenticateTroopWebHost(config, true);
    const [
      rosterBuffer,
      crossRef52053Buffer,
      crossRef52055Buffer,
      userPerm45973Buffer,
      taskRole46073Buffer,
    ] = await Promise.all([
      downloadRosterExport(session),
      downloadReportExport(session, 52053).catch(() => null),
      downloadReportExport(session, 52055).catch(() => null),
      downloadReportExport(session, 45973).catch(() => null),
      downloadReportExport(session, 46073).catch(() => null),
    ]);
    return {
      rosterBuffer,
      crossRef52053Buffer,
      crossRef52055Buffer,
      userPerm45973Buffer,
      taskRole46073Buffer,
    };
  }
}

function getOrderedNameLookupKeys(rawName) {
  if (!rawName) return [];
  const trimmed = String(rawName).trim();
  if (!trimmed) return [];
  const out = [];
  const seen = new Set();
  const add = (k) => {
    const clean = String(k || '').trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  };

  // 1. Exact raw string
  add(trimmed.toLowerCase());

  // 2. Quoted nicknames before unquoted legal name (e.g. 'Diaz, Isabel "Izzy"' -> prefer 'Diaz, Izzy')
  const commaIdx = trimmed.indexOf(',');
  const firstQ = trimmed.indexOf('"');
  const lastQ = trimmed.lastIndexOf('"');
  if (commaIdx !== -1 && firstQ > commaIdx && lastQ > firstQ) {
    const lastPart = trimmed.slice(0, commaIdx).trim();
    const lastLower = lastPart.toLowerCase();
    const nickTokens = trimmed.slice(firstQ + 1, lastQ).split(/["\s]+/).map((t) => t.trim()).filter(Boolean);
    for (const nt of nickTokens) {
      add(`${lastLower}, ${nt.toLowerCase()}`);
      add(normalizeFullName(`${lastPart} ${nt}`));
      add(normalizeFullName(`${nt} ${lastPart}`));
    }
  }

  // 3. Remaining normalized/dictionary variations
  for (const v of getNameVariations(trimmed)) {
    add(v);
  }
  return out;
}

function buildRoleAwareNameIndex(membersByName, membersList = null) {
  const adults = new Map();
  const scouts = new Map();
  const all = new Map();
  const unique = Array.isArray(membersList)
    ? membersList
    : (membersByName instanceof Map ? Array.from(new Set(membersByName.values())) : []);

  const put = (m, rawKey) => {
    const key = String(rawKey || '').trim();
    if (!key) return;
    if (m.isAdult !== false && !adults.has(key)) adults.set(key, m);
    if (m.isAdult !== true && !scouts.has(key)) scouts.set(key, m);
    if (!all.has(key)) all.set(key, m);
  };

  // Pass 1: exact canonical roster name
  for (const m of unique) {
    if (m?.name) put(m, String(m.name).trim().toLowerCase());
  }
  // Pass 2: variations derived from m.name
  for (const m of unique) {
    if (!m?.name) continue;
    for (const v of getNameVariations(m.name)) put(m, v);
  }
  // Pass 3: variations derived from legal firstName + lastName
  for (const m of unique) {
    if (!m?.firstName || !m?.lastName) continue;
    for (const v of getNameVariations(`${m.lastName}, ${m.firstName}`)) put(m, v);
    for (const v of getNameVariations(`${m.firstName} ${m.lastName}`)) put(m, v);
  }

  return { adults, scouts, all };
}

function lookupMemberInRoleIndex(roleIndex, rawName, expectedIsAdult = null, fallbackMembersByName = null) {
  if (!rawName) return null;
  const keys = getOrderedNameLookupKeys(rawName);
  const targetMap = expectedIsAdult === true
    ? roleIndex.adults
    : (expectedIsAdult === false ? roleIndex.scouts : roleIndex.all);

  for (const k of keys) {
    if (targetMap.has(k)) return targetMap.get(k);
  }
  if (fallbackMembersByName instanceof Map) {
    for (const k of keys) {
      if (!fallbackMembersByName.has(k)) continue;
      const hit = fallbackMembersByName.get(k);
      if (expectedIsAdult === null || hit?.isAdult == null || Boolean(hit.isAdult) === expectedIsAdult) {
        return hit;
      }
    }
  }
  return null;
}

function computeCrossReferenceMaps(crossRef52053Buffer, crossRef52055Buffer, membersByName, membersList = null) {
  const scoutToParents = new Map();
  const adultToScouts = new Map();
  const roleIndex = buildRoleAwareNameIndex(membersByName, membersList);

  function addLink(scoutName, parentName, relationship, parentPhone = '', parentEmail = '') {
    if (!scoutName || !parentName) return;
    const sVars = getNameVariations(scoutName);
    const aVars = getNameVariations(parentName);

    const sInfo = lookupMemberInRoleIndex(roleIndex, scoutName, false, membersByName);
    const aInfo = lookupMemberInRoleIndex(roleIndex, parentName, true, membersByName);

    const pCell = cleanAndDedupePhones(aInfo?.cellPhone || '');
    const pHome = cleanAndDedupePhones(aInfo?.homePhone || '');
    const pWork = cleanAndDedupePhones(aInfo?.workPhone || '');
    const pPhone = cleanAndDedupePhones(aInfo?.phone || pCell || pHome || parentPhone || '');
    const pEmail = String(aInfo?.email || parentEmail || '').trim();
    const pEmail2Raw = String(aInfo?.email2 || '').trim();
    const pEmail2 = (pEmail2Raw && pEmail && pEmail2Raw.toLowerCase() === pEmail.toLowerCase()) ? '' : pEmail2Raw;

    // Add to scoutToParents
    for (const sv of sVars) {
      const list = scoutToParents.get(sv) || [];
      const already = list.some((p) => {
        const pVars = getNameVariations(p.name);
        return aVars.some((av) => pVars.includes(av));
      });
      if (!already) {
        list.push({
          memberId: aInfo?.memberId || null,
          twhMemberId: aInfo?.twhMemberId || null,
          name: aInfo?.name || parentName,
          displayName: aInfo?.name ? toDisplayName(aInfo.name) : toDisplayName(parentName),
          relationship: relationship || 'Parent',
          cellPhone: pCell,
          homePhone: pHome,
          workPhone: pWork,
          phone: pPhone,
          email: pEmail,
          email2: pEmail2,
        });
      }
      scoutToParents.set(sv, list);
    }

    // Add to adultToScouts
    for (const av of aVars) {
      const list = adultToScouts.get(av) || [];
      const already = list.some((s) => {
        const sVarsList = getNameVariations(s.name);
        return sVars.some((sv) => sVarsList.includes(sv));
      });
      if (!already) {
        list.push({
          name: sInfo?.name || scoutName,
          displayName: sInfo?.name ? toDisplayName(sInfo.name) : toDisplayName(scoutName),
          relationship: relationship || 'Parent',
          patrol: sInfo?.patrol || '',
          rank: sInfo?.rank || '',
          age: sInfo?.age || '',
          grade: sInfo?.grade || '',
          phone: cleanAndDedupePhones(sInfo?.phone || sInfo?.cellPhone || ''),
          email: sInfo?.email || '',
        });
      }
      adultToScouts.set(av, list);
    }
  }

  if (crossRef52053Buffer) {
    const text = crossRef52053Buffer.toString('utf8');
    const records = parseCsv(text);
    for (const row of records) {
      const sName = (row.Scout || '').trim();
      const pName = (row['Parent/Guardian'] || '').trim();
      const rel = (row.Relationship || '').trim();
      const pPhone = (row["Parent's Phone"] || '').trim();
      const pEmail = (row["Parent's E-Mail"] || '').trim();
      addLink(sName, pName, rel, pPhone, pEmail);
    }
  }

  if (crossRef52055Buffer) {
    const text = crossRef52055Buffer.toString('utf8');
    const records = parseCsv(text);
    for (const row of records) {
      const sName = (row.Scout || '').trim();
      const pName = (row['Parent/Guardian'] || '').trim();
      const rel = (row.Relationship || '').trim();
      addLink(sName, pName, rel);
    }
  }

  return { scoutToParents, adultToScouts };
}

function extract10DigitPhones(...values) {
  const nums = new Set();
  for (const val of values) {
    if (!val) continue;
    const parts = String(val).split(/[\/,;]+/);
    for (const p of parts) {
      let digits = p.replace(/\D/g, '');
      if (digits.length === 11 && digits.startsWith('1')) {
        digits = digits.slice(1);
      }
      if (digits.length === 10) {
        nums.add(digits);
      }
    }
  }
  return Array.from(nums);
}

/**
 * Compute authoritative TWH security maps from:
 *  - Menu_Item_ID=45973 (User Permissions Report CSV: User Name, User ID, Role, Role Description)
 *  - Menu_Item_ID=46073 (Task Role Report CSV: Authorized Task, Task Description, Role, Role Description)
 */
function computeSecurityMaps(userPerm45973Buffer, taskRole46073Buffer, membersByName, membersList = null) {
  const rolesByTask = new Map();
  const tasksByRole = new Map();
  const usersByUserId = new Map();
  const usersByName = new Map();
  const usersByRoleName = new Map();
  const usersByPhone = new Map();
  const usersByEmail = new Map();
  const roleIndex = buildRoleAwareNameIndex(membersByName, membersList);

  // 1. Parse 46073 (Task Role Report)
  if (taskRole46073Buffer) {
    const text = Buffer.isBuffer(taskRole46073Buffer)
      ? taskRole46073Buffer.toString('utf8')
      : String(taskRole46073Buffer);
    const rows = parseCsv(text);
    for (const r of rows) {
      const task = String(r['Authorized Task'] || r.Task || '').trim();
      const role = String(r.Role || '').trim();
      if (!task || !role) continue;
      // Guard against TWH rows where an unassigned task has its description shifted into the Role column
      if (role.length > 60 && role.includes(' ')) continue;

      const taskKey = task.toLowerCase();
      if (!rolesByTask.has(taskKey)) rolesByTask.set(taskKey, new Set());
      rolesByTask.get(taskKey).add(role);

      const roleKey = role.toLowerCase();
      if (!tasksByRole.has(roleKey)) tasksByRole.set(roleKey, new Set());
      tasksByRole.get(roleKey).add(task);
    }
  }

  // 2. Parse 45973 (User Permissions Report)
  if (userPerm45973Buffer) {
    const text = Buffer.isBuffer(userPerm45973Buffer)
      ? userPerm45973Buffer.toString('utf8')
      : String(userPerm45973Buffer);
    const rows = parseCsv(text);
    const grouped = new Map();

    for (const r of rows) {
      const rawName = String(r['User Name'] || '').trim();
      const userId = String(r['User ID'] || '').trim();
      const role = String(r.Role || '').trim();
      if (!userId) continue;

      const uidKey = userId.toLowerCase();
      if (!grouped.has(uidKey)) {
        grouped.set(uidKey, { userId, rawName, roles: [] });
      }
      const entry = grouped.get(uidKey);
      if (role && !entry.roles.includes(role)) {
        entry.roles.push(role);
      }
    }

    const builtUserRecords = [];
    for (const [uidKey, entry] of grouped.entries()) {
      // Link to authoritative roster member using role-aware lookup (note: Scouts can hold Site Administrator)
      const hasAdultRole = entry.roles.some((r) => /^(Adult|Adult Leader|ASM Leader)$/i.test(r));
      const hasScoutRole = entry.roles.some((r) => /^(Scout|Scout Leader)$/i.test(r));
      const expectedIsAdult = (hasScoutRole && !hasAdultRole)
        ? false
        : (hasAdultRole && !hasScoutRole ? true : null);
      const member = lookupMemberInRoleIndex(roleIndex, entry.rawName, expectedIsAdult, membersByName);

      const canonicalName = member?.name || entry.rawName;
      const isAdult = member
        ? Boolean(member.isAdult)
        : (hasScoutRole && !hasAdultRole
          ? false
          : entry.roles.some((r) => /^(Adult|Adult Leader|ASM Leader|Event Planner|Site Administrator)$/i.test(r)));
      const phones = member
        ? extract10DigitPhones(member.cellPhone, member.homePhone, member.workPhone, member.phone)
        : [];

      const memberEmail = String(member?.email || '').trim();
      const memberEmail2Raw = String(member?.email2 || '').trim();
      const memberEmail2 = (memberEmail2Raw && memberEmail && memberEmail2Raw.toLowerCase() === memberEmail.toLowerCase())
        ? ''
        : memberEmail2Raw;
      const memberEmails = member
        ? Array.from(new Set(
          [memberEmail, memberEmail2]
            .filter(Boolean)
            .flatMap((v) => String(v).split(/[,;\s]+/))
            .map((e) => e.trim().toLowerCase())
            .filter((e) => e && e.includes('@')),
        ))
        : [];

      const userRecord = {
        userId: entry.userId,
        name: canonicalName,
        rawUserName: entry.rawName,
        displayName: member?.displayName || toDisplayName(canonicalName),
        isAdult,
        roles: entry.roles,
        email: memberEmail,
        email2: memberEmail2,
        emails: memberEmails,
        phone: member?.phone || '',
        phones,
        patrol: member?.patrol || '',
        leadership: member?.leadership || '',
        linkedToRoster: Boolean(member),
      };

      usersByUserId.set(uidKey, userRecord);
      builtUserRecords.push(userRecord);

      // Index by normalized 10-digit phone numbers (supporting shared phones)
      for (const num of phones) {
        const list = usersByPhone.get(num) || [];
        if (!list.some((u) => u.userId.toLowerCase() === uidKey)) {
          list.push(userRecord);
        }
        usersByPhone.set(num, list);
      }

      // Index by normalized email addresses (Email + Email #2, supporting shared family emails)
      for (const em of memberEmails) {
        const list = usersByEmail.get(em) || [];
        if (!list.some((u) => u.userId.toLowerCase() === uidKey)) {
          list.push(userRecord);
        }
        usersByEmail.set(em, list);
      }
    }

    // Pass 1: index canonical name keys first (preserving entry order so primary accounts win)
    for (const userRecord of builtUserRecords) {
      const roleKey = userRecord.isAdult ? 'adult' : 'scout';
      const primaryKeys = new Set([
        String(userRecord.name || '').toLowerCase(),
        ...getNameVariations(userRecord.name),
      ]);
      for (const nk of primaryKeys) {
        if (!nk) continue;
        if (!usersByName.has(nk)) usersByName.set(nk, userRecord);
        const rnk = `${roleKey}:${nk}`;
        if (!usersByRoleName.has(rnk)) usersByRoleName.set(rnk, userRecord);
      }
    }
    // Pass 2: index secondary rawUserName variations without shadowing canonical names
    for (const userRecord of builtUserRecords) {
      const roleKey = userRecord.isAdult ? 'adult' : 'scout';
      for (const nk of getNameVariations(userRecord.rawUserName)) {
        if (!nk) continue;
        if (!usersByName.has(nk)) usersByName.set(nk, userRecord);
        const rnk = `${roleKey}:${nk}`;
        if (!usersByRoleName.has(rnk)) usersByRoleName.set(rnk, userRecord);
      }
    }
  }

  return {
    rolesByTask,
    tasksByRole,
    usersByUserId,
    usersByName,
    usersByRoleName,
    usersByPhone,
    usersByEmail,
  };
}

/**
 * Derive explicit 4-tier capabilities from TWH roles + 46073 Task-Role mapping:
 *  - canView:       any authenticated TWH user
 *  - canCoordinate: strictly driven by TWH Task "Maintain Events" (no manual overrides)
 *  - canAdmin:      TWH Role "Site Administrator"
 *  - canDrive:      Adult member authorized for "Sign Myself Up For Events" (or canCoordinate)
 */
function resolveUserCapabilities(userRecord, securityMaps) {
  if (!userRecord) {
    return { canView: false, canDrive: false, canCoordinate: false, canAdmin: false };
  }

  const roles = Array.isArray(userRecord.roles) ? userRecord.roles : [];
  const roleSetLower = new Set(roles.map((r) => String(r).toLowerCase()));
  const rolesByTask = securityMaps?.rolesByTask || new Map();

  function hasTask(taskName) {
    const allowedRoles = rolesByTask.get(String(taskName).toLowerCase());
    if (!allowedRoles || allowedRoles.size === 0) return false;
    for (const r of allowedRoles) {
      if (roleSetLower.has(String(r).toLowerCase())) return true;
    }
    return false;
  }

  const canView = true;
  const canCoordinate = hasTask('Maintain Events');
  const canAdmin = roleSetLower.has('site administrator');
  const canSignUpSelf = hasTask('Sign Myself Up For Events');
  const canDrive = Boolean(userRecord.isAdult) && (canSignUpSelf || canCoordinate);

  return { canView, canDrive, canCoordinate, canAdmin };
}

function computeRosterSummary(
  csvBuffer,
  crossRef52053Buffer = null,
  crossRef52055Buffer = null,
  userPerm45973Buffer = null,
  taskRole46073Buffer = null,
) {
  const text = csvBuffer.toString('utf8');
  const records = parseCsv(text);

  let adultsCount = 0;
  let scoutsCount = 0;
  const members = [];
  const membersByName = new Map();

  for (const row of records) {
    // Skip inactive / former members who have a Left Unit date populated in TWH
    const leftUnit = String(row['Left Unit'] || '').trim();
    if (leftUnit) continue;

    const isAdult = String(row.Adult || '').trim().toUpperCase() === 'Y';
    if (isAdult) {
      adultsCount++;
    } else {
      scoutsCount++;
    }

    const name = String(row.Name || '').trim();
    if (name) {
      const parent1 = (row['Emergency Contact 1'] || '').trim();
      const parent2 = (row['Emergency Contact 2'] || '').trim();
      const parentPhone1 = (row['Emergency Contact 1 Phone'] || '').trim();
      const parentPhone2 = (row['Emergency Contact 2 Phone'] || '').trim();

      const parentNames = [parent1, parent2].filter(Boolean).join(' / ');
      const parentPhone = [parentPhone1, parentPhone2].filter(Boolean).join(' / ');

      const rawCell = row['Cell Phone'] || '';
      const rawHome = row['Home Phone'] || '';
      const rawWork = row['Business Phone'] || row['Work Phone'] || '';
      const rawEmail = String(row.Email || '').trim();
      const rawEmail2Raw = String(row['Email #2'] || '').trim();
      const rawEmail2 = (rawEmail2Raw && rawEmail && rawEmail2Raw.toLowerCase() === rawEmail.toLowerCase()) ? '' : rawEmail2Raw;
      const rawAddress = row.Address || '';
      const rawMailing = row['Mailing Address Line 1'] || '';
      const rawCity = row.City || '';
      let rawLastName = (row['Last Name'] || '').trim();
      let rawFirstName = (row['FIrst Name'] || row['First Name'] || '').trim();
      if (!rawLastName && name.includes(',')) rawLastName = name.split(',')[0].trim();
      if (!rawFirstName && name.includes(',')) rawFirstName = name.split(',')[1].trim();
      const rawSpouse = row.Spouse || '';

      const memberObj = {
        name,
        displayName: toDisplayName(name),
        isAdult,
        leadership: row.Leadership || '',
        patrol: row.Patrol || '',
        rank: row.Rank || '',
        age: row.Age || '',
        grade: row.Grade || '',
        phone: cleanAndDedupePhones(rawCell, rawHome),
        cellPhone: cleanAndDedupePhones(rawCell),
        homePhone: cleanAndDedupePhones(rawHome),
        workPhone: cleanAndDedupePhones(rawWork),
        email: rawEmail,
        email2: rawEmail2,
        address: rawAddress,
        mailingAddress: rawMailing,
        city: rawCity,
        lastName: rawLastName,
        firstName: rawFirstName,
        spouse: rawSpouse,
        seatBelts: parseInt(row['Seat Belts'], 10) || 0,
        vehicle: row['Make/Model/Year'] || '',
        licensePlate: row['License Plate'] || '',
        driverLicense: row["Driver's License"] || '',
        parentNames,
        parentPhone: cleanAndDedupePhones(parentPhone),
        emergencyContact1: parent1,
        emergencyContact1Phone: cleanAndDedupePhones(parentPhone1),
        emergencyContact2: parent2,
        emergencyContact2Phone: cleanAndDedupePhones(parentPhone2),
        allergies: row.Allergies || '',
        dietary: row['Dietary Restrictions'] || '',
        swimLevel: row['Swim Level'] || '',
        swimDate: row['Swim Date'] || '',
        bsaId: row['BSA ID'] || '',
        bsaRegistrationEnds: row['BSA Registration Ends'] || '',
        sytCompleted: row['SYT Last Completed'] || row['YPT Last Completed'] || row['Youth Protection Completed'] || '',
        sytExpires: row['SYT Expires'] || row['YPT Expires'] || row['Youth Protection Expires'] || '',
        medicalPartA: row['Medical Part A'] || '',
        medicalPartB: row['Medical Part B'] || '',
        medicalPartC: row['Medical Part C'] || '',
      };

      members.push(memberObj);
    }
  }

  // Populate membersByName in 3 prioritized passes so exact canonical names are never partially overwritten
  for (const memberObj of members) {
    const exactKey = memberObj.name.toLowerCase();
    if (!membersByName.has(exactKey)) {
      membersByName.set(exactKey, memberObj);
    }
  }
  for (const memberObj of members) {
    for (const v of getNameVariations(memberObj.name)) {
      if (!membersByName.has(v)) {
        membersByName.set(v, memberObj);
      }
    }
  }
  for (const memberObj of members) {
    if (!memberObj.firstName || !memberObj.lastName) continue;
    const legalVars = new Set([
      ...getNameVariations(`${memberObj.lastName}, ${memberObj.firstName}`),
      ...getNameVariations(`${memberObj.firstName} ${memberObj.lastName}`),
    ]);
    for (const v of legalVars) {
      if (!membersByName.has(v)) {
        membersByName.set(v, memberObj);
      }
    }
  }

  const crossRef = computeCrossReferenceMaps(crossRef52053Buffer, crossRef52055Buffer, membersByName, members);
  const security = computeSecurityMaps(userPerm45973Buffer, taskRole46073Buffer, membersByName, members);

  const membersById = new Map();
  const membersByUserId = new Map();
  for (const memberObj of members) {
    if (!memberObj) continue;
    const roleKey = memberObj.isAdult ? 'adult' : 'scout';
    const nameLower = String(memberObj.name || '').toLowerCase();
    const rawSecUser = security?.usersByRoleName?.get(`${roleKey}:${nameLower}`)
      || security?.usersByName?.get(nameLower)
      || null;
    const secUser = (rawSecUser && Boolean(rawSecUser.isAdult) === Boolean(memberObj.isAdult)) ? rawSecUser : null;
    if (secUser?.userId) {
      memberObj.userId = secUser.userId;
      membersByUserId.set(String(secUser.userId).trim().toLowerCase(), memberObj);
    }
    memberObj.memberId = buildCanonicalMemberId(memberObj);
    if (memberObj.memberId) {
      membersById.set(memberObj.memberId, memberObj);
    }
    if (secUser) {
      secUser.memberId = memberObj.memberId;
    }
  }

  return {
    totalMembers: scoutsCount + adultsCount,
    scoutsCount,
    adultsCount,
    members,
    membersByName,
    membersById,
    membersByUserId,
    crossRef,
    security,
  };
}

function isCanonicalMemberIdString(val) {
  return /^(adult|scout):\d+$|^user:[^\s]+$|^bsa:\d+$/i.test(String(val || '').trim());
}

function normalizeMemberRef(memberRef) {
  if (!memberRef) return { memberId: '', twhMemberId: '', userId: '', name: '' };
  if (typeof memberRef === 'string') {
    const s = memberRef.trim();
    if (isCanonicalMemberIdString(s)) {
      return {
        memberId: /^(adult|scout):\d+$/i.test(s)
          ? s.toLowerCase()
          : (/^user:/i.test(s) ? `user:${s.slice(5).toLowerCase()}` : s),
        twhMemberId: /^(adult|scout):\d+$/i.test(s) ? s.toLowerCase() : '',
        userId: /^user:/i.test(s) ? s.slice(5) : '',
        name: '',
      };
    }
    return { memberId: '', twhMemberId: '', userId: '', name: s };
  }
  const rawMemberId = String(memberRef.memberId || memberRef.driverId || memberRef.riderId || '').trim();
  const rawTwhId = String(memberRef.twhMemberId || '').trim();
  const normTwhId = /^(adult|scout):\d+$/i.test(rawTwhId)
    ? rawTwhId.toLowerCase()
    : (/^(adult|scout):\d+$/i.test(rawMemberId) ? rawMemberId.toLowerCase() : '');
  const rawUserId = String(memberRef.userId || '').trim();
  const normMemberId = normTwhId
    || (rawUserId && /^user:/i.test(rawMemberId) ? `user:${rawUserId.toLowerCase()}` : rawMemberId);
  return {
    memberId: normMemberId,
    twhMemberId: normTwhId,
    userId: rawUserId || (/^user:/i.test(rawMemberId) ? rawMemberId.slice(5) : ''),
    name: String(
      memberRef.name
      || memberRef.driverName
      || memberRef.riderName
      || memberRef.matchedName
      || memberRef.originalName
      || memberRef.displayName
      || '',
    ).trim(),
  };
}

function matchesMemberIdentity(a, b) {
  if (!a || !b) return false;
  const refA = normalizeMemberRef(a);
  const refB = normalizeMemberRef(b);
  if (refA.twhMemberId && refB.twhMemberId) {
    return refA.twhMemberId === refB.twhMemberId;
  }
  if (refA.memberId && refB.memberId && isCanonicalMemberIdString(refA.memberId) && isCanonicalMemberIdString(refB.memberId)) {
    if (refA.memberId === refB.memberId) return true;
    if (/^(adult|scout):\d+$/i.test(refA.memberId) && /^(adult|scout):\d+$/i.test(refB.memberId)) {
      return false;
    }
  }
  if ((refA.twhMemberId && refB.memberId === refA.twhMemberId)
    || (refB.twhMemberId && refA.memberId === refB.twhMemberId)) {
    return true;
  }
  if (refA.userId && refB.userId) {
    return refA.userId.toLowerCase() === refB.userId.toLowerCase();
  }
  if (refA.name && refB.name) {
    return areExactSamePersonName(refA.name, refB.name);
  }
  return false;
}

function buildCanonicalMemberId(member) {
  if (!member || typeof member !== 'object') return '';
  if (member.twhMemberId) return String(member.twhMemberId).trim();
  if (member.userId) return `user:${String(member.userId).trim().toLowerCase()}`;
  const bsaDigits = String(member.bsaId || '').replace(/\D/g, '');
  if (bsaDigits) return `bsa:${bsaDigits}`;
  return normalizeFullName(member.name || member.displayName || '');
}

function attachTwhMemberIdsToRosterSummary(summary) {
  if (!summary?.membersByName || !(cache.twhMemberIdMap instanceof Map) || cache.twhMemberIdMap.size === 0) {
    return summary;
  }
  if (!(summary.membersById instanceof Map)) summary.membersById = new Map();
  if (!(summary.membersByUserId instanceof Map)) summary.membersByUserId = new Map();

  const uniqueMembers = Array.isArray(summary.members)
    ? summary.members
    : Array.from(new Set(summary.membersByName.values()));
  for (const memberObj of uniqueMembers) {
    if (!memberObj || !memberObj.name) continue;
    const entry = lookupTwhMemberIdEntry(cache.twhMemberIdMap, memberObj.name, Boolean(memberObj.isAdult));
    if (entry && entry.memberId) {
      const rk = memberObj.isAdult ? 'adult' : 'scout';
      const twhMemberId = `${rk}:${entry.memberId}`;
      memberObj.twhNumericId = String(entry.memberId);
      memberObj.twhMemberId = twhMemberId;
      memberObj.twhFormId = entry.formId;
      memberObj.twhMenuItemId = entry.menuItemId;
      memberObj.memberId = twhMemberId;
      summary.membersById.set(twhMemberId, memberObj);
    } else if (!memberObj.memberId) {
      memberObj.memberId = buildCanonicalMemberId(memberObj);
    }
    if (memberObj.memberId && !summary.membersById.has(memberObj.memberId)) {
      summary.membersById.set(memberObj.memberId, memberObj);
    }
    if (memberObj.userId) {
      const uidLower = String(memberObj.userId).trim().toLowerCase();
      summary.membersByUserId.set(uidLower, memberObj);
      const secRec = summary.security?.usersByUserId?.get(uidLower);
      if (secRec) {
        secRec.memberId = memberObj.memberId;
        secRec.twhMemberId = memberObj.twhMemberId || secRec.twhMemberId || null;
        secRec.twhNumericId = memberObj.twhNumericId || secRec.twhNumericId || null;
      }
    }
  }

  const enrichLinkTarget = (item, isAdultTarget) => {
    if (!item || !item.name) return;
    const m = resolveRosterMemberByIdentity(summary, item.name, { isAdult: Boolean(isAdultTarget) });
    if (m && Boolean(m.isAdult) === Boolean(isAdultTarget)) {
      if (m.memberId) item.memberId = m.memberId;
      if (m.twhMemberId) item.twhMemberId = m.twhMemberId;
      if (m.twhNumericId) item.twhNumericId = m.twhNumericId;
      if (m.userId) item.userId = m.userId;
    }
  };
  if (summary.crossRef?.adultToScouts instanceof Map) {
    for (const list of summary.crossRef.adultToScouts.values()) {
      if (Array.isArray(list)) list.forEach((sc) => enrichLinkTarget(sc, false));
    }
  }
  if (summary.crossRef?.scoutToParents instanceof Map) {
    for (const list of summary.crossRef.scoutToParents.values()) {
      if (Array.isArray(list)) list.forEach((p) => enrichLinkTarget(p, true));
    }
  }
  return summary;
}

function resolveRosterMemberByIdentity(rosterSummary, ref, { isAdult = null } = {}) {
  if (!rosterSummary || !ref) return null;
  const lookupByName = (candidateName) => {
    const membersByName = rosterSummary.membersByName;
    if (!candidateName) return null;
    const keys = getOrderedNameLookupKeys(candidateName);
    if (isAdult !== null) {
      if (membersByName instanceof Map) {
        for (const k of keys) {
          if (!membersByName.has(k)) continue;
          const hit = membersByName.get(k);
          if (hit && Boolean(hit.isAdult) === Boolean(isAdult)) return hit;
        }
      }
      const uniqueList = Array.isArray(rosterSummary.members)
        ? rosterSummary.members
        : (membersByName instanceof Map ? Array.from(new Set(membersByName.values())) : []);
      const roleIndex = buildRoleAwareNameIndex(membersByName, uniqueList);
      return lookupMemberInRoleIndex(roleIndex, candidateName, Boolean(isAdult), membersByName);
    }
    if (!(membersByName instanceof Map)) return null;
    for (const k of keys) {
      if (membersByName.has(k)) return membersByName.get(k);
    }
    return null;
  };
  if (typeof ref === 'string') {
    const s = ref.trim();
    if (isCanonicalMemberIdString(s)) {
      const byIdHit = rosterSummary.membersById?.get(s) || rosterSummary.membersById?.get(s.toLowerCase());
      if (byIdHit) return byIdHit;
      if (/^user:/i.test(s)) {
        const uidHit = rosterSummary.membersByUserId?.get(s.slice(5).toLowerCase());
        if (uidHit) return uidHit;
      }
    }
    return lookupByName(s);
  }
  const norm = normalizeMemberRef(ref);
  const byId = rosterSummary.membersById;
  if (byId instanceof Map) {
    if (norm.twhMemberId && byId.has(norm.twhMemberId)) return byId.get(norm.twhMemberId);
    if (norm.memberId && byId.has(norm.memberId)) return byId.get(norm.memberId);
  }
  const byUid = rosterSummary.membersByUserId;
  if (norm.userId && byUid instanceof Map && byUid.has(norm.userId.toLowerCase())) {
    return byUid.get(norm.userId.toLowerCase());
  }
  if ((norm.twhMemberId || norm.memberId || norm.userId) && rosterSummary.membersByName instanceof Map) {
    for (const m of rosterSummary.membersByName.values()) {
      if (!m) continue;
      if (norm.twhMemberId && m.twhMemberId === norm.twhMemberId) return m;
      if (norm.memberId && (m.memberId === norm.memberId || m.twhMemberId === norm.memberId)) return m;
      if (norm.userId && m.userId && String(m.userId).trim().toLowerCase() === norm.userId.toLowerCase()) return m;
    }
  }
  if (norm.name) {
    return lookupByName(norm.name);
  }
  return null;
}

function resolveCanonicalStorageId(ref, rosterSummary = null) {
  if (!ref) return '';
  const rosterRec = rosterSummary ? resolveRosterMemberByIdentity(rosterSummary, ref) : null;
  if (rosterRec) {
    return rosterRec.twhMemberId || rosterRec.memberId || buildCanonicalMemberId(rosterRec);
  }
  if (typeof ref === 'string') {
    const s = ref.trim();
    if (isCanonicalMemberIdString(s)) return normalizeMemberRef(s).memberId;
    return normalizeFullName(s);
  }
  const norm = normalizeMemberRef(ref);
  if (norm.twhMemberId) return norm.twhMemberId;
  if (norm.memberId) return norm.memberId;
  if (norm.userId) return `user:${norm.userId.toLowerCase()}`;
  const bsaDigits = String(ref.bsaId || '').replace(/\D/g, '');
  if (bsaDigits) return `bsa:${bsaDigits}`;
  return normalizeFullName(norm.name);
}

async function hydrateRosterFromStorage() {
  try {
    const bundle = await storage.getCache('roster-bundle');
    if (!bundle || !bundle.rosterCsv) return null;
    if (cache.twhMemberIdRolesLoaded.size === 0) {
      await hydrateTwhMemberIdMapFromStorage().catch(() => false);
    }
    const rosterBuffer = Buffer.from(bundle.rosterCsv, 'utf8');
    const crossRef52053Buffer = bundle.crossRef52053Csv ? Buffer.from(bundle.crossRef52053Csv, 'utf8') : null;
    const crossRef52055Buffer = bundle.crossRef52055Csv ? Buffer.from(bundle.crossRef52055Csv, 'utf8') : null;
    const userPerm45973Buffer = bundle.userPerm45973Csv ? Buffer.from(bundle.userPerm45973Csv, 'utf8') : null;
    const taskRole46073Buffer = bundle.taskRole46073Csv ? Buffer.from(bundle.taskRole46073Csv, 'utf8') : null;
    const summary = computeRosterSummary(
      rosterBuffer,
      crossRef52053Buffer,
      crossRef52055Buffer,
      userPerm45973Buffer,
      taskRole46073Buffer,
    );
    attachTwhMemberIdsToRosterSummary(summary);
    const ts = bundle.cachedAt ? new Date(bundle.cachedAt).getTime() : Date.now();
    cache.rosterBuffer = rosterBuffer;
    cache.crossRef52053Buffer = crossRef52053Buffer;
    cache.crossRef52055Buffer = crossRef52055Buffer;
    cache.userPerm45973Buffer = userPerm45973Buffer;
    cache.taskRole46073Buffer = taskRole46073Buffer;
    cache.rosterSummary = summary;
    cache.rosterTimestamp = Number.isNaN(ts) ? Date.now() : ts;
    return {
      buffer: rosterBuffer,
      summary,
      cachedAt: new Date(cache.rosterTimestamp).toISOString(),
      fresh: true,
      hydratedFromStorage: true,
    };
  } catch {
    return null;
  }
}

async function getRosterData(forceRefresh = false) {
  if (!cachedAppSettings) await getAppSettings().catch(() => null);
  // Stale-While-Revalidate: if rosterSummary is already in RAM and forceRefresh is false,
  // return it immediately (<5ms) even if a background TWH refresh is currently in flight.
  if (!forceRefresh && cache.rosterSummary) {
    const fresh = isRosterCacheFresh();
    if (!fresh && !activeRosterPromise) {
      getRosterData(true).catch(() => {});
    }
    return {
      buffer: cache.rosterBuffer,
      summary: cache.rosterSummary,
      cachedAt: new Date(cache.rosterTimestamp).toISOString(),
      fresh,
    };
  }

  // Tier 1 Hydrate-First Policy: if in-memory cache is cold, hydrate instantly from storage.js
  // and trigger a non-blocking background TWH refresh if persisted data is older than TTL.
  if (!forceRefresh && !cache.rosterSummary) {
    const hydrated = await hydrateRosterFromStorage();
    if (hydrated) {
      if (!isRosterCacheFresh() && !activeRosterPromise) {
        // Trigger non-blocking background refresh (never blocks caller or crashes if TWH is down)
        getRosterData(true).catch(() => {});
      }
      return hydrated;
    }
  }

  if (activeRosterPromise) {
    return activeRosterPromise;
  }

  activeRosterPromise = (async () => {
    const config = getTroopWebHostConfig();
    const fetchResult = await fetchRosterFromTroopWebHost(config);
    const rosterBuffer = Buffer.isBuffer(fetchResult) ? fetchResult : fetchResult.rosterBuffer;
    const crossRef52053Buffer = fetchResult.crossRef52053Buffer || null;
    const crossRef52055Buffer = fetchResult.crossRef52055Buffer || null;
    const userPerm45973Buffer = fetchResult.userPerm45973Buffer || null;
    const taskRole46073Buffer = fetchResult.taskRole46073Buffer || null;
    const summary = computeRosterSummary(
      rosterBuffer,
      crossRef52053Buffer,
      crossRef52055Buffer,
      userPerm45973Buffer,
      taskRole46073Buffer,
    );
    if (cache.twhMemberIdRolesLoaded.size === 0 && !isTestEnvironment) {
      await hydrateTwhMemberIdMapFromStorage().catch(() => false);
    }
    attachTwhMemberIdsToRosterSummary(summary);

    cache.rosterBuffer = rosterBuffer;
    cache.crossRef52053Buffer = crossRef52053Buffer;
    cache.crossRef52055Buffer = crossRef52055Buffer;
    cache.userPerm45973Buffer = userPerm45973Buffer;
    cache.taskRole46073Buffer = taskRole46073Buffer;
    cache.rosterSummary = summary;
    cache.rosterTimestamp = Date.now();

    const cachedAtIso = new Date(cache.rosterTimestamp).toISOString();

    // Persist warm cache bundle to storage.js (best-effort, non-fatal)
    storage.setCache('roster-bundle', {
      cachedAt: cachedAtIso,
      rosterCsv: rosterBuffer.toString('utf8'),
      crossRef52053Csv: crossRef52053Buffer ? crossRef52053Buffer.toString('utf8') : null,
      crossRef52055Csv: crossRef52055Buffer ? crossRef52055Buffer.toString('utf8') : null,
      userPerm45973Csv: userPerm45973Buffer ? userPerm45973Buffer.toString('utf8') : null,
      taskRole46073Csv: taskRole46073Buffer ? taskRole46073Buffer.toString('utf8') : null,
    }).catch((err) => {
      console.warn('[Storage] Failed to persist roster-bundle cache:', err.message);
    });

    return {
      buffer: rosterBuffer,
      summary,
      cachedAt: cachedAtIso,
      fresh: false,
    };
  })();

  try {
    return await activeRosterPromise;
  } finally {
    activeRosterPromise = null;
  }
}

function evaluateStateTrainingStatus(trainingInfo) {
  if (!trainingInfo) return 'None';
  if (trainingInfo.hasAb506 && trainingInfo.hasLiveScan) {
    return 'Current';
  }
  if (trainingInfo.hasAb506 || trainingInfo.hasLiveScan) {
    return 'Incomplete';
  }
  return 'None';
}

// ============================================================
// Domain Storage Models & Compliance Engine (v0.3.1-alpha)
// ============================================================
const FAQS_PATH = 'config/faqs.json';
const MEMBER_PROFILES_PATH = 'users/member-profiles.json';
const JOBS_STATE_PATH = 'config/jobs-state.json';

const DEFAULT_FAQS = [
  {
    slug: 'carpool-gas-reimbursement',
    category: 'Carpool',
    audience: 'Parents',
    pinned: true,
    title: 'Gas Cost Sharing & Driver Venmo Opt-In',
    body: [
      'Adult drivers can check the optional **Venmo reimbursement consent box** inside **Member & Driver Profile** on [Home](/) to share their Venmo handle with troop families for gas sharing.',
      '- When your Scout is placed in an opted-in driver\'s car, a dismissable **Venmo prompt** appears in your top notifications strip with a direct payment link.',
      '- Drivers who prefer not to share a Venmo handle remain opted out — their handle is never requested or displayed.',
    ].join('\n\n'),
  },
  {
    slug: 'annual-medical-forms',
    category: 'Compliance',
    audience: 'All',
    pinned: true,
    title: 'Annual Health & Medical Forms (Parts A, B & C)',
    body: [
      'Scouting America **Annual Health & Medical Record Parts A and B** are required for every troop outing and expire **12 months** from the completion month (last day of that month).',
      '- Forms must remain valid through the **end date** of every attended trip, not only departure.',
      '- **Part C** (physician physical exam) is required for trips lasting longer than **72 hours** such as summer camp or high-adventure treks.',
    ].join('\n\n'),
  },
  {
    slug: 'adult-driver-training',
    category: 'Compliance',
    audience: 'Adults',
    pinned: false,
    title: 'Adult Driver Safety & Training Requirements (SYT, AB-506, Live Scan)',
    body: [
      'All adults transporting scouts or staying overnight must hold current:',
      '- **BSA Safeguarding Youth Training (`SYT` / `YPT`)**',
      '- **California AB-506** mandated reporter training',
      '- **DOJ Live Scan** background fingerprinting',
      'Adult compliance must remain current through the end of each attended outing and appears on [Home](/) as well as on event carpool rosters.',
    ].join('\n\n'),
  },
  {
    slug: 'updating-contact-info',
    category: 'Account',
    audience: 'All',
    pinned: false,
    title: 'Updating Contact, Vehicle & Email Information',
    body: [
      'Adults can edit phone numbers, street address, vehicle details, seat belt count, allergies, and linked scouts\' contact details directly from **Member & Driver Profile** on [Home](/) — saves write straight back to TroopWebHost.',
      'Because primary email addresses control troop accounts and 6-digit login codes, click **Request Email Change** in your profile when an email address needs updating.',
    ].join('\n\n'),
  },
];

function sanitizeFaqSlug(raw, fallbackTitle = '') {
  const base = String(raw || fallbackTitle || 'faq-item')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return base || `faq-${Date.now()}`;
}

function normalizeFaqsList(list) {
  const arr = Array.isArray(list) ? list : [];
  const seen = new Set();
  const clean = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const title = String(item.title || '').trim().slice(0, 180);
    const body = String(item.body || '').trim().slice(0, 4000);
    if (!title || !body) continue;
    let slug = sanitizeFaqSlug(item.slug, title);
    while (seen.has(slug)) {
      slug = `${slug.slice(0, 70)}-${clean.length + 1}`;
    }
    seen.add(slug);
    clean.push({
      slug,
      title,
      body,
      category: String(item.category || 'General').trim().slice(0, 60) || 'General',
      audience: ['All', 'Parents', 'Adults', 'Scouts'].includes(item.audience) ? item.audience : 'All',
      pinned: Boolean(item.pinned),
      updatedAt: item.updatedAt || null,
      updatedBy: item.updatedBy || null,
    });
  }
  return clean;
}

async function readFaqs() {
  try {
    const data = await storage.readJson(FAQS_PATH);
    if (Array.isArray(data)) {
      const normalized = normalizeFaqsList(data);
      return normalized.length > 0 ? normalized : DEFAULT_FAQS.map((f) => ({ ...f }));
    }
    if (data && Array.isArray(data.faqs)) {
      const normalized = normalizeFaqsList(data.faqs);
      return normalized.length > 0 ? normalized : DEFAULT_FAQS.map((f) => ({ ...f }));
    }
  } catch {
    // Fall back to pre-seeded defaults
  }
  return DEFAULT_FAQS.map((f) => ({ ...f }));
}

async function saveFaqs(faqs, actor = {}) {
  const normalized = normalizeFaqsList(faqs);
  const nowIso = new Date().toISOString();
  const actorMeta = {
    userId: actor?.userId || null,
    displayName: actor?.displayName || actor?.name || 'Coordinator',
    authMethod: actor?.authMethod || 'session',
  };
  await storage.writeJson(
    FAQS_PATH,
    {
      faqs: normalized,
      updatedAt: nowIso,
      updatedBy: actorMeta,
    },
    `config: update FAQs by ${actorMeta.displayName}`,
  );
  return normalized;
}

function normalizeVenmoHandle(raw) {
  const clean = String(raw || '').trim().replace(/^@+/, '').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 39);
  return clean ? `@${clean}` : '';
}

async function readMemberProfiles() {
  try {
    const data = await storage.readJson(MEMBER_PROFILES_PATH);
    if (data && typeof data === 'object' && data.members && typeof data.members === 'object') {
      return { members: data.members, updatedAt: data.updatedAt || null };
    }
  } catch {
    // Default empty doc
  }
  return { members: {}, updatedAt: null };
}

function getCanonicalPersonKey(memberName) {
  return normalizeFullName(memberName).split(' ').filter(Boolean).sort().join(' ');
}

function findMemberProfileKey(profilesDoc, memberRef) {
  const members = profilesDoc?.members;
  if (!members || typeof members !== 'object') return null;
  const ref = normalizeMemberRef(memberRef);
  if (!ref.twhMemberId && !ref.memberId && !ref.userId && !ref.name) return null;

  if (ref.twhMemberId && Object.prototype.hasOwnProperty.call(members, ref.twhMemberId)) {
    return ref.twhMemberId;
  }
  if (ref.memberId && Object.prototype.hasOwnProperty.call(members, ref.memberId)) {
    return ref.memberId;
  }
  if (ref.userId) {
    const uidKey = `user:${ref.userId.toLowerCase()}`;
    if (Object.prototype.hasOwnProperty.call(members, uidKey)) {
      return uidKey;
    }
  }

  for (const [k, entry] of Object.entries(members)) {
    if (!entry || typeof entry !== 'object') continue;
    if (ref.twhMemberId && entry.twhMemberId === ref.twhMemberId) return k;
    if (ref.memberId && (entry.memberId === ref.memberId || entry.twhMemberId === ref.memberId)) return k;
    if (ref.userId && entry.userId && String(entry.userId).trim().toLowerCase() === ref.userId.toLowerCase()) return k;
  }

  if (!ref.name) return null;

  const directKey = normalizeFullName(ref.name);
  if (directKey && Object.prototype.hasOwnProperty.call(members, directKey)) {
    return directKey;
  }

  for (const variation of getNameVariations(ref.name)) {
    const varKey = normalizeFullName(variation);
    if (varKey && Object.prototype.hasOwnProperty.call(members, varKey)) {
      return varKey;
    }
  }

  for (const [k, entry] of Object.entries(members)) {
    if (entry?.name && areExactSamePersonName(entry.name, ref.name)) {
      return k;
    }
    if (!entry?.name && !isCanonicalMemberIdString(k) && areExactSamePersonName(k, ref.name)) {
      return k;
    }
  }
  return null;
}

function getMemberProfileEntry(profilesDoc, memberRef) {
  const ref = normalizeMemberRef(memberRef);
  const matchedKey = findMemberProfileKey(profilesDoc, ref);
  const raw = matchedKey && profilesDoc?.members ? profilesDoc.members[matchedKey] : null;
  if (!raw || typeof raw !== 'object') {
    return {
      memberId: ref.twhMemberId || ref.memberId || null,
      twhMemberId: ref.twhMemberId || null,
      userId: ref.userId || null,
      name: ref.name,
      venmoShareConsent: false,
      venmoHandle: '',
      boosterStatus: '',
      dismissedNotifications: {},
      notificationPrefs: {},
      updatedAt: null,
    };
  }
  const consent = Boolean(raw.venmoShareConsent);
  return {
    memberId: raw.memberId || ref.twhMemberId || ref.memberId || matchedKey,
    twhMemberId: raw.twhMemberId || ref.twhMemberId || null,
    userId: raw.userId || ref.userId || null,
    name: raw.name || ref.name,
    venmoShareConsent: consent,
    venmoHandle: consent ? normalizeVenmoHandle(raw.venmoHandle || '') : '',
    boosterStatus: ['needs_booster', 'passes_5step'].includes(raw.boosterStatus) ? raw.boosterStatus : '',
    dismissedNotifications: (raw.dismissedNotifications && typeof raw.dismissedNotifications === 'object')
      ? raw.dismissedNotifications
      : {},
    notificationPrefs: (raw.notificationPrefs && typeof raw.notificationPrefs === 'object')
      ? raw.notificationPrefs
      : {},
    updatedAt: raw.updatedAt || null,
  };
}

async function updateMemberProfileEntry({
  memberId = '',
  twhMemberId = '',
  userId = '',
  memberName = '',
  patch = {},
  actor = {},
}) {
  const ref = normalizeMemberRef({ memberId, twhMemberId, userId, name: memberName });
  const canonicalIdKey = ref.twhMemberId || ref.memberId || (ref.userId ? `user:${ref.userId.toLowerCase()}` : '');
  const fallbackKey = normalizeFullName(ref.name);
  if (!canonicalIdKey && !fallbackKey) throw new Error('Member ID or name is required.');

  const doc = await readMemberProfiles();
  const existingKey = findMemberProfileKey(doc, ref);
  const prev = getMemberProfileEntry(doc, ref);
  const preferredKey = canonicalIdKey || existingKey || fallbackKey;
  const nowIso = new Date().toISOString();

  const nextConsent = patch.venmoShareConsent !== undefined
    ? Boolean(patch.venmoShareConsent)
    : prev.venmoShareConsent;
  const rawHandle = patch.venmoHandle !== undefined ? patch.venmoHandle : prev.venmoHandle;
  const nextHandle = nextConsent ? normalizeVenmoHandle(rawHandle) : '';
  const nextBooster = patch.boosterStatus !== undefined
    ? (['needs_booster', 'passes_5step'].includes(patch.boosterStatus) ? patch.boosterStatus : '')
    : prev.boosterStatus;
  const nextDismissed = (patch.dismissedNotifications && typeof patch.dismissedNotifications === 'object')
    ? { ...prev.dismissedNotifications, ...patch.dismissedNotifications }
    : prev.dismissedNotifications;
  const nextNotifPrefs = (patch.notificationPrefs && typeof patch.notificationPrefs === 'object')
    ? { ...(prev.notificationPrefs || {}), ...patch.notificationPrefs }
    : (prev.notificationPrefs || {});

  const consentChanged = nextConsent !== prev.venmoShareConsent;
  const handleChanged = nextHandle !== prev.venmoHandle;
  const boosterChanged = nextBooster !== prev.boosterStatus;
  const dismissedChanged = Boolean(
    patch.dismissedNotifications && typeof patch.dismissedNotifications === 'object'
    && Object.keys(patch.dismissedNotifications).some((dk) => prev.dismissedNotifications[dk] !== nextDismissed[dk]),
  );
  const notifChanged = Boolean(
    patch.notificationPrefs && typeof patch.notificationPrefs === 'object'
    && JSON.stringify(prev.notificationPrefs || {}) !== JSON.stringify(nextNotifPrefs),
  );

  const needsMigration = Boolean(existingKey && preferredKey && existingKey !== preferredKey);
  if (existingKey && !needsMigration && !consentChanged && !handleChanged && !boosterChanged && !dismissedChanged && !notifChanged) {
    return prev;
  }

  const entry = {
    memberId: canonicalIdKey || prev.memberId || preferredKey,
    twhMemberId: ref.twhMemberId || prev.twhMemberId || null,
    userId: ref.userId || prev.userId || null,
    name: prev.name || ref.name || '',
    venmoShareConsent: nextConsent,
    venmoHandle: nextHandle,
    boosterStatus: nextBooster,
    dismissedNotifications: nextDismissed,
    notificationPrefs: nextNotifPrefs,
    updatedAt: nowIso,
    updatedBy: {
      userId: actor?.userId || null,
      displayName: actor?.displayName || actor?.name || ref.name || canonicalIdKey,
    },
  };

  if (needsMigration) {
    delete doc.members[existingKey];
  }
  doc.members[preferredKey] = entry;
  doc.updatedAt = nowIso;
  await storage.writeJson(
    MEMBER_PROFILES_PATH,
    doc,
    `users: update profile for ${entry.name || preferredKey}`,
  );
  return entry;
}

async function readJobsState() {
  try {
    const data = await storage.readJson(JOBS_STATE_PATH);
    if (data && typeof data === 'object') {
      return {
        lastSweepAt: data.lastSweepAt || null,
        lastRunSource: data.lastRunSource || null,
        sentKeys: (data.sentKeys && typeof data.sentKeys === 'object') ? data.sentKeys : {},
        history: Array.isArray(data.history) ? data.history : [],
      };
    }
  } catch {
    // Fallback empty state
  }
  return { lastSweepAt: null, lastRunSource: null, sentKeys: {}, history: [] };
}

async function saveJobsState(state) {
  const payload = {
    lastSweepAt: state.lastSweepAt || null,
    lastRunSource: state.lastRunSource || null,
    sentKeys: state.sentKeys || {},
    history: Array.isArray(state.history) ? state.history.slice(-30) : [],
    updatedAt: new Date().toISOString(),
  };
  await storage.writeJson(JOBS_STATE_PATH, payload, 'config: update reminder jobs state');
  return payload;
}

function normalizeEventLogistics(raw = {}, defaultGasCostPerMile = DEFAULT_APP_SETTINGS.defaultGasCostPerMile) {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const rate = clampFloatSetting(defaultGasCostPerMile, DEFAULT_APP_SETTINGS.defaultGasCostPerMile, 0, 5, 2);

  let expectedMiles = null;
  if (src.expectedMiles !== undefined && src.expectedMiles !== null && String(src.expectedMiles).trim() !== '') {
    const n = Number(src.expectedMiles);
    if (Number.isFinite(n) && n >= 0) {
      expectedMiles = Math.round(Math.min(5000, n) * 10) / 10;
    }
  }

  let projectedGasCost = null;
  if (src.projectedGasCost !== undefined && src.projectedGasCost !== null && String(src.projectedGasCost).trim() !== '') {
    const n = Number(src.projectedGasCost);
    if (Number.isFinite(n) && n >= 0) {
      projectedGasCost = Math.round(Math.min(2000, n) * 100) / 100;
    }
  }

  const computedGasCost = projectedGasCost !== null
    ? projectedGasCost
    : (expectedMiles !== null && expectedMiles > 0 ? Math.round(expectedMiles * rate * 100) / 100 : null);

  const rawGear = Array.isArray(src.gearRequirements)
    ? src.gearRequirements
    : (typeof src.gearRequirements === 'string' ? src.gearRequirements.split(',') : []);
  const gearRequirements = Array.from(new Set(
    rawGear.map((g) => String(g || '').trim().slice(0, 60)).filter(Boolean),
  )).slice(0, 12);

  const driverDeadline = String(src.driverDeadline || '').trim().slice(0, 32);
  let minExtraSeats = null;
  if (src.minExtraSeats !== undefined && src.minExtraSeats !== null && String(src.minExtraSeats).trim() !== '') {
    const m = Number(src.minExtraSeats);
    if (Number.isFinite(m) && m >= 0) {
      minExtraSeats = Math.min(50, Math.round(m));
    }
  }

  return {
    expectedMiles,
    projectedGasCost,
    computedGasCost,
    gasRatePerMile: rate,
    gearRequirements,
    gearNotes: String(src.gearNotes || '').trim().slice(0, 500),
    driverDeadline,
    minExtraSeats,
    updatedAt: src.updatedAt || null,
    updatedBy: src.updatedBy || null,
  };
}

function parseComplianceDate(raw) {
  if (!raw) return null;
  if (raw instanceof Date) {
    return isNaN(raw.getTime()) ? null : new Date(raw.getFullYear(), raw.getMonth(), raw.getDate(), 12, 0, 0);
  }
  const s = String(raw).trim();
  if (!s || /^(none|n\/a|pending|no date)$/i.test(s)) return null;
  const isoMatch = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (isoMatch) {
    const y = parseInt(isoMatch[1], 10);
    const m = parseInt(isoMatch[2], 10) - 1;
    const d = parseInt(isoMatch[3], 10);
    const dt = new Date(y, m, d, 12, 0, 0);
    return isNaN(dt.getTime()) ? null : dt;
  }
  const slashMatch = s.match(/(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})/);
  if (slashMatch) {
    const m = parseInt(slashMatch[1], 10) - 1;
    const d = parseInt(slashMatch[2], 10);
    let y = parseInt(slashMatch[3], 10);
    if (y < 100) y += y < 70 ? 2000 : 1900;
    const dt = new Date(y, m, d, 12, 0, 0);
    return isNaN(dt.getTime()) ? null : dt;
  }
  const parsed = new Date(s);
  if (isNaN(parsed.getTime())) return null;
  return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate(), 12, 0, 0);
}

function formatShortDate(dt) {
  if (!dt || isNaN(dt.getTime())) return '';
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${m}/${d}/${dt.getFullYear()}`;
}

function computeMedFormExpiryDate(completedDate) {
  if (!completedDate || isNaN(completedDate.getTime())) return null;
  // BSA AHMR Parts A, B, and C expire at the end of the 12th month after completion.
  return new Date(completedDate.getFullYear() + 1, completedDate.getMonth() + 1, 0, 23, 59, 59);
}

function evaluateExpiryStatus(expiryDate, targetDate, nowDate = new Date()) {
  if (!expiryDate || isNaN(expiryDate.getTime())) {
    return { status: 'missing', expiredBeforeTarget: true, alreadyExpired: false, expiresBeforeTarget: false, daysRemaining: null, expiresAt: '' };
  }
  const expEnd = new Date(expiryDate.getFullYear(), expiryDate.getMonth(), expiryDate.getDate(), 23, 59, 59, 999);
  const nowStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate(), 0, 0, 0, 0);
  const targetStart = targetDate
    ? new Date(targetDate.getFullYear(), targetDate.getMonth(), targetDate.getDate(), 0, 0, 0, 0)
    : nowStart;
  const soonCutoff = new Date(targetStart.getTime() + 30 * 86400000);
  const daysRemaining = Math.ceil((expEnd.getTime() - targetStart.getTime()) / 86400000);

  if (expEnd < nowStart) {
    return {
      status: 'expired',
      expiredBeforeTarget: true,
      alreadyExpired: true,
      expiresBeforeTarget: false,
      daysRemaining,
      expiresAt: formatShortDate(expEnd),
    };
  }
  if (expEnd < targetStart) {
    return {
      status: 'expired',
      expiredBeforeTarget: true,
      alreadyExpired: false,
      expiresBeforeTarget: true,
      daysRemaining,
      expiresAt: formatShortDate(expEnd),
    };
  }
  if (expEnd <= soonCutoff) {
    return {
      status: 'expiring_soon',
      expiredBeforeTarget: false,
      alreadyExpired: false,
      expiresBeforeTarget: false,
      daysRemaining,
      expiresAt: formatShortDate(expEnd),
    };
  }
  return {
    status: 'current',
    expiredBeforeTarget: false,
    alreadyExpired: false,
    expiresBeforeTarget: false,
    daysRemaining,
    expiresAt: formatShortDate(expEnd),
  };
}

function evaluateMemberCompliance(member = {}, opts = {}) {
  const nowDate = opts.nowDate instanceof Date ? opts.nowDate : new Date();
  const targetDate = opts.targetDate instanceof Date ? opts.targetDate : nowDate;
  const eventDurationHours = Number(opts.eventDurationHours) || 0;
  const annualMedFormDeadline = String(opts.annualMedFormDeadline || '').trim();
  const adultTrainingInfo = opts.adultTrainingInfo || null;
  const trainingDataLoaded = opts.trainingDataLoaded !== false;
  const isAdult = Boolean(member?.isAdult);

  // 1. BSA Registration
  const bsaRaw = String(member?.bsaRegistrationEnds || '').trim();
  const bsaEndsDt = parseComplianceDate(bsaRaw);
  const bsaEval = bsaEndsDt
    ? evaluateExpiryStatus(bsaEndsDt, targetDate, nowDate)
    : (String(member?.registered || '').toLowerCase() === 'yes' || member?.bsaId
      ? { status: 'current', expiredBeforeTarget: false, alreadyExpired: false, expiresBeforeTarget: false, daysRemaining: null, expiresAt: bsaRaw }
      : { status: 'missing', expiredBeforeTarget: true, alreadyExpired: false, expiresBeforeTarget: false, daysRemaining: null, expiresAt: '' });

  // 2. Medical Forms Parts A, B, C
  function evalMedPart(rawDateStr) {
    const compDt = parseComplianceDate(rawDateStr);
    if (!compDt) {
      return {
        raw: String(rawDateStr || '').trim(),
        completedAt: '',
        expiresAt: '',
        status: 'missing',
        expiredBeforeTarget: true,
        alreadyExpired: false,
        expiresBeforeTarget: false,
      };
    }
    const expDt = computeMedFormExpiryDate(compDt);
    const res = evaluateExpiryStatus(expDt, targetDate, nowDate);
    return {
      raw: String(rawDateStr || '').trim(),
      completedAt: formatShortDate(compDt),
      expiresAt: res.expiresAt,
      status: res.status,
      expiredBeforeTarget: res.expiredBeforeTarget,
      alreadyExpired: res.alreadyExpired,
      expiresBeforeTarget: res.expiresBeforeTarget,
      daysRemaining: res.daysRemaining,
    };
  }

  const partA = evalMedPart(member?.medicalPartA);
  const partB = evalMedPart(member?.medicalPartB);
  const partC = evalMedPart(member?.medicalPartC);
  const partCRequired = eventDurationHours > 72;

  let annualMedDeadlineDue = false;
  let annualMedDeadlineLabel = '';
  if (annualMedFormDeadline) {
    let dlDt = null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(annualMedFormDeadline)) {
      dlDt = parseComplianceDate(annualMedFormDeadline);
    } else if (/^\d{2}-\d{2}$/.test(annualMedFormDeadline)) {
      const [mm, dd] = annualMedFormDeadline.split('-').map((n) => parseInt(n, 10));
      const thisYear = new Date(nowDate.getFullYear(), mm - 1, dd, 12, 0, 0);
      const diffFromNow = (thisYear.getTime() - nowDate.getTime()) / 86400000;
      dlDt = diffFromNow < -90
        ? new Date(nowDate.getFullYear() + 1, mm - 1, dd, 12, 0, 0)
        : thisYear;
    }
    if (dlDt) {
      annualMedDeadlineLabel = formatShortDate(dlDt);
      const daysUntil = Math.ceil((dlDt.getTime() - nowDate.getTime()) / 86400000);
      if (daysUntil <= 45 && daysUntil >= -60) {
        const aMissingOrExpiredBefore = partA.status === 'missing'
          || (parseComplianceDate(partA.expiresAt) && parseComplianceDate(partA.expiresAt) <= dlDt);
        const bMissingOrExpiredBefore = partB.status === 'missing'
          || (parseComplianceDate(partB.expiresAt) && parseComplianceDate(partB.expiresAt) <= dlDt);
        if (aMissingOrExpiredBefore || bMissingOrExpiredBefore) {
          annualMedDeadlineDue = true;
        }
      }
    }
  }

  const medWorst = (partA.status === 'missing' || partA.status === 'expired' || partB.status === 'missing' || partB.status === 'expired' || (partCRequired && (partC.status === 'missing' || partC.status === 'expired')))
    ? ((partA.status === 'expired' || partB.status === 'expired' || (partCRequired && partC.status === 'expired')) ? 'expired' : 'missing')
    : ((partA.status === 'expiring_soon' || partB.status === 'expiring_soon' || (partCRequired && partC.status === 'expiring_soon')) ? 'expiring_soon' : 'current');

  // 3. Adult Training (SYT, AB-506, Live Scan)
  let training = null;
  if (isAdult) {
    const courses = Array.isArray(adultTrainingInfo?.courses) ? adultTrainingInfo.courses : [];
    const findCourse = (regex) => courses.find((c) => regex.test(String(c?.training || '')));
    const sytCourse = findCourse(/syt|ypt|youth protection|safeguarding youth/i);
    const ab506Course = findCourse(/ab-?506|mandated reporter/i);
    const liveScanCourse = findCourse(/live\s*scan|finger\s*print/i);

    function evalTrainingItem(courseObj, fallbackBool, fallbackCompleted, fallbackStatusStr) {
      if (courseObj?.expires) {
        const expDt = parseComplianceDate(courseObj.expires);
        if (expDt) {
          const ev = evaluateExpiryStatus(expDt, targetDate, nowDate);
          return { ...ev, completedAt: String(courseObj.completed || fallbackCompleted || '').trim() };
        }
      }
      if (courseObj?.completed || fallbackBool || String(fallbackStatusStr || '').toLowerCase() === 'current') {
        return {
          status: 'current',
          expiredBeforeTarget: false,
          alreadyExpired: false,
          expiresBeforeTarget: false,
          daysRemaining: null,
          expiresAt: String(courseObj?.expires || '').trim(),
          completedAt: String(courseObj?.completed || fallbackCompleted || '').trim(),
        };
      }
      if (!trainingDataLoaded) {
        return {
          status: 'pending',
          expiredBeforeTarget: false,
          alreadyExpired: false,
          expiresBeforeTarget: false,
          daysRemaining: null,
          expiresAt: '',
          completedAt: '',
        };
      }
      return {
        status: 'missing',
        expiredBeforeTarget: true,
        alreadyExpired: false,
        expiresBeforeTarget: false,
        daysRemaining: null,
        expiresAt: '',
        completedAt: '',
      };
    }

    const rosterSytObj = (member?.sytExpires || member?.sytCompleted)
      ? { expires: member.sytExpires || '', completed: member.sytCompleted || '' }
      : null;
    const syt = evalTrainingItem(sytCourse || rosterSytObj, false, member?.sytCompleted || '', member?.sytStatus);
    const ab506 = evalTrainingItem(ab506Course, Boolean(adultTrainingInfo?.hasAb506), adultTrainingInfo?.ab506Completed, '');
    const liveScan = evalTrainingItem(liveScanCourse, Boolean(adultTrainingInfo?.hasLiveScan), adultTrainingInfo?.liveScanCompleted, '');
    const allItems = [syt, ab506, liveScan];
    const overallTraining = allItems.some((x) => x.status === 'expired')
      ? 'expired'
      : allItems.some((x) => x.status === 'missing')
        ? 'missing'
        : allItems.some((x) => x.status === 'expiring_soon')
          ? 'expiring_soon'
          : allItems.some((x) => x.status === 'pending')
            ? 'pending'
            : 'current';

    training = { syt, ab506, liveScan, overall: overallTraining };
  }

  // 4. Swim Test (informational annual)
  const swimLevel = String(member?.swimLevel || member?.swimTest || '').trim();
  const swimDt = parseComplianceDate(member?.swimDate);
  let swimStatus = 'none';
  if (swimLevel) {
    if (swimDt) {
      const swimExp = computeMedFormExpiryDate(swimDt);
      swimStatus = (swimExp && swimExp < nowDate) ? 'expired' : 'current';
    } else {
      swimStatus = 'current';
    }
  }
  const swim = {
    level: swimLevel,
    date: String(member?.swimDate || '').trim(),
    status: swimStatus,
  };

  // 4b. Booster Plan (informational, non-blocking — CA AB 435)
  const rawBoosterStatus = String(member?.boosterStatus || member?.profile?.boosterStatus || '').trim();
  const booster = member?.isAdult
    ? null
    : {
      status: rawBoosterStatus === 'needs_booster' || rawBoosterStatus === 'passes_5step' ? rawBoosterStatus : 'unset',
      label: rawBoosterStatus === 'needs_booster'
        ? 'Needs Booster'
        : (rawBoosterStatus === 'passes_5step' ? 'Passes 5-Step' : ''),
    };

  // 5. Contact Completeness
  const phones = extract10DigitPhones(member?.cellPhone, member?.homePhone, member?.workPhone, member?.phone);
  const emails = [member?.email, member?.email2]
    .filter(Boolean)
    .flatMap((v) => String(v).split(/[,;\s]+/))
    .map((e) => e.trim())
    .filter((e) => e && e.includes('@'));
  const missingPhone = phones.length === 0;
  const missingEmail = emails.length === 0;
  const contact = {
    missingPhone,
    missingEmail,
    status: (missingPhone || missingEmail) ? 'warning' : 'ok',
  };

  const warnings = [];
  if (bsaEval.status === 'expired' || bsaEval.status === 'missing') {
    warnings.push(
      bsaEval.expiresBeforeTarget
        ? `BSA registration expires ${bsaEval.expiresAt} (before event ends)`
        : (bsaEval.status === 'expired' ? `BSA registration expired ${bsaEval.expiresAt}` : 'BSA registration date missing'),
    );
  }
  if (partA.status === 'expired' || partB.status === 'expired') {
    const expStr = partA.status === 'expired' ? partA.expiresAt : partB.expiresAt;
    const beforeEnd = (partA.expiresBeforeTarget || partB.expiresBeforeTarget);
    warnings.push(beforeEnd ? `Med Forms A/B expire ${expStr} (before event ends)` : `Med Forms A/B expired (${expStr})`);
  } else if (partA.status === 'missing' || partB.status === 'missing') {
    warnings.push('Medical Forms Parts A & B missing');
  }
  if (partCRequired && (partC.status === 'missing' || partC.status === 'expired')) {
    warnings.push(partC.status === 'expired'
      ? `Medical Part C expired (${partC.expiresAt}) for >72h trip`
      : 'Medical Part C (physician exam) required for >72h trip');
  }
  if (training) {
    if (training.syt.status === 'expired' || training.syt.status === 'missing') {
      warnings.push(training.syt.expiresBeforeTarget
        ? `SYT expires ${training.syt.expiresAt} (before event ends)`
        : (training.syt.status === 'expired' ? `SYT expired ${training.syt.expiresAt}` : 'SYT missing'));
    }
    if (training.ab506.status === 'expired' || training.ab506.status === 'missing') {
      warnings.push(training.ab506.status === 'expired' ? `AB-506 expired ${training.ab506.expiresAt}` : 'AB-506 missing');
    }
    if (training.liveScan.status === 'expired' || training.liveScan.status === 'missing') {
      warnings.push(training.liveScan.status === 'expired' ? `Live Scan expired ${training.liveScan.expiresAt}` : 'Live Scan missing');
    }
  }

  const medicalExpiredBeforeEnd = partA.status === 'expired' || partB.status === 'expired' || partA.status === 'missing' || partB.status === 'missing' || (partCRequired && (partC.status === 'expired' || partC.status === 'missing'));
  const trainingExpiredBeforeEnd = Boolean(training && training.overall !== 'current' && training.overall !== 'expiring_soon' && training.overall !== 'pending');
  const bsaExpiredBeforeEnd = bsaEval.status === 'expired' || bsaEval.status === 'missing';

  return {
    bsa: { ...bsaEval, endsRaw: bsaRaw },
    medical: {
      partA,
      partB,
      partC,
      partCRequired,
      annualMedDeadlineDue,
      annualMedDeadlineLabel,
      overall: medWorst,
    },
    training,
    swim,
    booster,
    contact,
    warnings,
    medicalExpiredBeforeEnd,
    trainingExpiredBeforeEnd,
    bsaExpiredBeforeEnd,
    hasBlockingIssues: medicalExpiredBeforeEnd || trainingExpiredBeforeEnd || bsaExpiredBeforeEnd,
  };
}

async function getAdultTrainingData(forceRefresh = false) {
  await getAppSettings().catch(() => null);
  const isTrainingFresh =
    Boolean(cache.adultTrainingMap) &&
    Date.now() - cache.adultTrainingTimestamp < cache.adultTrainingTtlMs;

  if (!forceRefresh && isTrainingFresh) {
    return cache.adultTrainingMap;
  }

  if (activeAdultTrainingPromise) {
    return activeAdultTrainingPromise;
  }

  activeAdultTrainingPromise = (async () => {
    try {
      const config = getTroopWebHostConfig();
      const session = await authenticateTroopWebHost(config);
      const { client, rootUrl, loginUrl } = session;

      // Fetch Required Training By Person (Menu_Item_ID=46029) which tracks both AB-506 and Live Scan for all adults
      const reportUrl = new URL(
        '/FormReport.aspx?Menu_Item_ID=46029&Stack=1&ReportFormat=CSV',
        loginUrl,
      ).toString();

      let res = await client.get(reportUrl, {
        headers: { Referer: `${rootUrl}/Index.htm` },
        timeout: { request: 25000 },
      });

      let text = typeof res.body === 'string' ? res.body : String(res.body ?? '');
      let rows = parseCsv(text);

      // If Menu_Item_ID=46029 returns empty or non-CSV, fallback to Section 1243
      if (rows.length === 0) {
        const fallbackUrl = new URL(
          '/FormReport.aspx?Menu_Item_ID=45888&Form_ID=403&Stack=1&SectionID=1243&ReportFormat=CSV',
          loginUrl,
        ).toString();
        res = await client.get(fallbackUrl, {
          headers: { Referer: `${rootUrl}/Index.htm` },
          timeout: { request: 25000 },
        });
        text = typeof res.body === 'string' ? res.body : String(res.body ?? '');
        rows = parseCsv(text);
      }

      const trainingMap = new Map();

      for (const row of rows) {
        const adultName = String(row.Name || row.Adult || '').trim().toLowerCase();
        if (!adultName) continue;

        const trainingName = String(row['Training Course'] || row.Training || '').toLowerCase();
        const completed = String(row['Last Completed'] || row.Completed || '').trim();

        if (!trainingMap.has(adultName)) {
          trainingMap.set(adultName, {
            name: row.Name || row.Adult,
            hasAb506: false,
            hasLiveScan: false,
            ab506Completed: '',
            liveScanCompleted: '',
            courses: [],
          });
        }

        const entry = trainingMap.get(adultName);
        entry.courses.push({
          training: row['Training Course'] || row.Training,
          completed,
          expires: row.Expires,
        });

        if ((trainingName.includes('ab-506') || trainingName.includes('mandated reporter')) && completed) {
          entry.hasAb506 = true;
          entry.ab506Completed = completed;
        }

        if ((trainingName.includes('live scan') || trainingName.includes('finger print')) && completed) {
          entry.hasLiveScan = true;
          entry.liveScanCompleted = completed;
        }
      }

      cache.adultTrainingMap = trainingMap;
      cache.adultTrainingTimestamp = Date.now();
      return trainingMap;
    } catch (err) {
      console.error('Failed to fetch adult training data from TWH:', err.message);
      return cache.adultTrainingMap || new Map();
    } finally {
      activeAdultTrainingPromise = null;
    }
  })();

  return activeAdultTrainingPromise;
}

function buildEasyFormBasePayload($, form, { includeDisabled = false } = {}) {
  const payload = {};
  form.find('input, select, textarea').each((_, el) => {
    const $el = $(el);
    const name = $el.attr('name');
    if (!name || (!includeDisabled && $el.is(':disabled'))) return;
    const type = ($el.attr('type') || el.tagName).toLowerCase();
    if (type === 'radio') {
      if ($el.attr('checked') !== undefined) {
        payload[name] = $el.val() ?? '';
      }
    } else if (type === 'checkbox') {
      if ($el.attr('checked') !== undefined) {
        payload[name] = $el.val() || 'Y';
      }
    } else if (type === 'submit' || type === 'button' || type === 'reset' || type === 'image' || type === 'file') {
      // Omit non-data action/file buttons (multipart builders re-attach empty file fields)
    } else if (el.tagName.toLowerCase() === 'select') {
      const selOpt = $el.find('option:selected').first();
      payload[name] = selOpt.length ? (selOpt.attr('value') ?? selOpt.val() ?? '') : ($el.val() ?? '');
    } else {
      payload[name] = $el.val() ?? '';
    }
  });
  return payload;
}

function parseOnLoadRequiredRules($) {
  const rules = new Map();
  if (!$) return rules;
  const inlineScripts = $('script:not([src])')
    .map((_, el) => $(el).html() || '')
    .get()
    .join('\n');
  if (!inlineScripts) return rules;

  const blockRegex = /if\s*\(\s*onLoad\s*\)\s*\{([^}]*)\}|if\s*\(\s*onLoad\s*\)\s*(easySetRequired\([^)]*\))/gi;
  let blockMatch;
  while ((blockMatch = blockRegex.exec(inlineScripts)) !== null) {
    const body = blockMatch[1] || blockMatch[2] || '';
    const callRegex = /easySetRequired\s*\(\s*(['"])([A-Za-z0-9_]+)\1\s*,\s*(true|false)\s*\)/gi;
    let callMatch;
    while ((callMatch = callRegex.exec(body)) !== null) {
      rules.set(callMatch[2], callMatch[3].toLowerCase() === 'true');
    }
  }
  return rules;
}

function applyEasyFormOnLoadRules($, payload) {
  const adjusted = [];
  if (!payload || typeof payload !== 'object') return adjusted;
  const rules = parseOnLoadRequiredRules($);
  for (const [fieldName, isRequired] of rules.entries()) {
    const rvalKey = `RVAL${fieldName}`;
    if (Object.prototype.hasOwnProperty.call(payload, rvalKey)) {
      const nextVal = isRequired ? 'Y' : 'N';
      if (payload[rvalKey] !== nextVal) {
        payload[rvalKey] = nextVal;
        adjusted.push(rvalKey);
      }
    }
  }
  return adjusted;
}

function buildEasyFormSubmitOptions($, form, payload) {
  const enctype = String(form?.attr?.('enctype') || '').toLowerCase();
  if (!enctype.includes('multipart/form-data')) {
    return { isMultipart: false, postOptions: { form: payload } };
  }
  const fd = new FormData();
  for (const [k, v] of Object.entries(payload || {})) {
    fd.append(k, String(v ?? ''));
  }
  const seenFiles = new Set();
  form.find('input[type="file"]').each((_, el) => {
    const fileName = $(el).attr('name');
    if (!fileName || seenFiles.has(fileName)) return;
    seenFiles.add(fileName);
    fd.append(fileName, new Blob([]), '');
  });
  return { isMultipart: true, postOptions: { body: fd } };
}

function extractTwhFormValidationError(html) {
  if (!html || typeof html !== 'string') return '';
  const $ = cheerio.load(html);

  const inlineScripts = $('script:not([src])')
    .map((_, el) => $(el).html() || '')
    .get()
    .join('\n');
  const alertMatch = inlineScripts.match(/alert\(\s*(['"])([\s\S]*?)\1\s*\)/);
  if (alertMatch && alertMatch[2]) {
    const msg = alertMatch[2]
      .replace(/\\r\\n|\\n|\\r/g, ' ')
      .replace(/\\(['"])/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();
    if (msg) return msg.slice(0, 220);
  }

  for (const sel of ['.alert-danger', '.alert-warning', '[id*="Error" i]', 'span[style*="color:red" i]', 'span[style*="color: red" i]', 'font[color="red" i]']) {
    const el = $(sel).filter((_, node) => {
      const txt = $(node).text().replace(/\s+/g, ' ').trim();
      return txt.length > 0 && txt.length < 400;
    }).first();
    if (el.length) {
      return el.text().replace(/\s+/g, ' ').trim().slice(0, 220);
    }
  }

  const knownRequiredLabels = {
    ENTRY195658: 'Registered Gender',
    ENTRY193725: 'First Name',
    ENTRY193728: 'Last Name',
  };
  const missingLabels = [];
  const form = $('form#easyform');
  const onLoadRules = parseOnLoadRequiredRules($);
  if (form.length) {
    form.find('input[name^="RVALENTRY"][value="Y"]').each((_, el) => {
      const rvalName = $(el).attr('name') || '';
      const entryName = rvalName.replace(/^RVAL/, '');
      if (onLoadRules.get(entryName) === false) return; // TWH's own browser onLoad makes this optional
      const controls = form.find(`[name="${entryName}"]`);
      if (!controls.length) return;
      const firstCtrl = controls.first();
      const ctrlType = (firstCtrl.attr('type') || firstCtrl[0]?.tagName || '').toLowerCase();
      let hasVal = false;
      if (ctrlType === 'radio' || ctrlType === 'checkbox') {
        hasVal = controls.toArray().some((c) => $(c).attr('checked') !== undefined);
      } else if (firstCtrl[0]?.tagName?.toLowerCase() === 'select') {
        const selOpt = firstCtrl.find('option:selected').first();
        hasVal = Boolean(selOpt.length && String(selOpt.attr('value') ?? selOpt.val() ?? '').trim());
      } else {
        hasVal = Boolean(String(firstCtrl.val() ?? '').trim());
      }
      if (!hasVal) {
        const ctrlId = firstCtrl.attr('id') || entryName;
        const forLbl = $(`label[for="${ctrlId}"]`).text().replace(/\s+/g, ' ').replace(/^\*\s*/, '').trim();
        const rowLbl = firstCtrl.closest('tr').find('td, th, label, span').first().text().replace(/\s+/g, ' ').replace(/^\*\s*/, '').trim();
        const cleanLbl = knownRequiredLabels[entryName]
          || (forLbl && forLbl.length <= 60 ? forLbl : '')
          || (rowLbl && rowLbl.length <= 60 ? rowLbl : '')
          || entryName;
        if (!missingLabels.includes(cleanLbl)) {
          missingLabels.push(cleanLbl);
        }
      }
    });
  }
  if (missingLabels.length > 0) {
    return `Missing required TroopWebHost field: ${missingLabels.join(', ')} (set it on TroopWebHost first)`.slice(0, 220);
  }
  return '';
}

function extractTwhDetailPairs($, scopeEl) {
  const fields = new Map();
  const root = scopeEl && scopeEl.length ? scopeEl : $('form#easyform');
  if (!root.length) return fields;

  // Pass 1: TroopWebHost desktop/responsive Form 5429 detail rows (<tr id="DIVENTRY..."> + <tr id="DIVENTRY...X">).
  // Labels live inside <label class="mobile-control-label-display"> and often contain a hidden
  // <span class="RequiredIndicator"> * </span> child, so inspect these BEFORE participant grid rows.
  root.find('tr[id^="DIVENTRY"]').each((_, tr) => {
    const $tr = $(tr);
    const id = String($tr.attr('id') || '');
    if (!id || id.endsWith('X')) return;
    const $label = $tr.find('label.mobile-control-label-display').first();
    if (!$label.length) return;
    const cleanLbl = $label.text().replace(/\s+/g, ' ').trim().replace(/^\*\s*/, '').replace(/:$/, '').trim().toLowerCase();
    if (!cleanLbl || fields.has(cleanLbl)) return;
    const $valRow = root.find(`tr[id="${id}X"]`).first();
    const valCell = $valRow.length ? $valRow.find('td').first() : $tr.next('tr').find('td').first();
    if (valCell.length) {
      const valText = valCell.text().replace(/\s+/g, ' ').trim();
      fields.set(cleanLbl, valText);
    }
  });

  // Pass 2: Standard mobile-grid caption/data pairs (skip overwriting fields already extracted from DIVENTRY header)
  root.find('.mobile-grid-caption').each((_, cap) => {
    const label = $(cap).text().replace(/\s+/g, ' ').trim().replace(/^\*\s*/, '').replace(/:$/, '').trim();
    const valCell = $(cap).closest('tr').find('.mobile-grid-data').first();
    if (label && valCell.length && !fields.has(label.toLowerCase())) {
      fields.set(label.toLowerCase(), valCell.text().replace(/\s+/g, ' ').trim());
    }
  });

  // Pass 3: Two-column key/value table rows whose left cell starts with '*'
  root.find('tr').each((_, tr) => {
    const $tr = $(tr);
    if ($tr.find('table').length > 0) return;
    const tds = $tr.children('td,th');
    if (tds.length === 2) {
      const leftText = $(tds[0]).text().replace(/\s+/g, ' ').trim();
      const rightText = $(tds[1]).text().replace(/\s+/g, ' ').trim();
      if (leftText.startsWith('*') && leftText.length < 70 && !rightText.startsWith('*')) {
        const cleanLbl = leftText.replace(/^\*\s*/, '').replace(/:$/, '').trim().toLowerCase();
        if (cleanLbl && !fields.has(cleanLbl)) {
          fields.set(cleanLbl, rightText);
        }
      }
    }
  });

  // Pass 4: Fallback stacked label rows starting with '*'
  const labelSpans = root.find('span, label, td, div').filter((_, el) => {
    if ($(el).children().length > 0) return false;
    const t = $(el).text().replace(/\s+/g, ' ').trim();
    return t.startsWith('*') && t.length > 2 && t.length < 65;
  });
  labelSpans.each((_, el) => {
    const rawLbl = $(el).text().replace(/\s+/g, ' ').trim();
    const cleanLbl = rawLbl.replace(/^\*\s*/, '').replace(/:$/, '').trim().toLowerCase();
    if (!cleanLbl || fields.has(cleanLbl)) return;
    const $tr = $(el).closest('tr');
    const nextRow = $tr.next('tr');
    if (nextRow.length && nextRow.find('table').length === 0) {
      const nextText = nextRow.text().replace(/\s+/g, ' ').trim();
      if (!nextText.startsWith('*') && !/Format this site|Open reports|Rows Per Page/i.test(nextText)) {
        fields.set(cleanLbl, nextText.slice(0, 600));
      }
    }
  });

  return fields;
}

async function fetchTwhEventDocuments(client, loginUrl, rootUrl, forceRefresh = false) {
  const TTL_MS = 30 * 60 * 1000;
  if (!forceRefresh && Array.isArray(cache.eventDocumentsList) && Date.now() - cache.eventDocumentsTimestamp < TTL_MS) {
    return cache.eventDocumentsList;
  }
  const url = new URL('/FormList.aspx?Menu_Item_ID=45925&Stack=1', loginUrl).toString();
  const res = await client.get(url, {
    headers: { Referer: `${rootUrl}/Index.htm` },
    timeout: { request: 15000 },
  });
  const $ = cheerio.load(res.body);
  const docs = [];
  const seen = new Set();

  $('table tr').each((_, tr) => {
    const $tr = $(tr);
    if ($tr.find('table').length > 0) return;
    const link = $tr.find('a[href]').filter((__, a) => {
      const h = $(a).attr('href') || '';
      return /^https?:\/\//i.test(h) && !/troopwebhost\.com|youtube\.com/i.test(h);
    }).first();
    if (!link.length) return;
    const docUrl = link.attr('href') || '';
    const docTitle = link.text().replace(/\s+/g, ' ').trim() || 'Event Document';
    const cells = $tr.children('td,th').map((__, c) => $(c).text().replace(/\s+/g, ' ').trim()).get();
    let eventCell = '';
    if ($tr.find('.mobile-grid-caption').length) {
      eventCell = $tr.closest('table').find('tr').filter((__, r) => /event/i.test($(r).find('.mobile-grid-caption').text())).find('.mobile-grid-data').text().replace(/\s+/g, ' ').trim();
    } else if (cells.length >= 2) {
      eventCell = cells[0].replace(/^Event\s+/i, '').trim();
    }
    const dedupeKey = `${eventCell.toLowerCase()}|${docUrl}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    docs.push({
      eventLabel: eventCell,
      title: docTitle.replace(/^Document\s+/i, '').trim(),
      url: docUrl,
    });
  });

  cache.eventDocumentsList = docs;
  cache.eventDocumentsTimestamp = Date.now();
  return docs;
}

async function fetchTwhLocationDetail(client, loginUrl, rootUrl, locId, forceRefresh = false) {
  const TTL_MS = 60 * 60 * 1000;
  const cached = cache.locationById.get(String(locId));
  if (!forceRefresh && cached && Date.now() - cached.ts < TTL_MS) {
    return cached.data;
  }
  const url = new URL(`/FormDetail.aspx?Menu_Item_ID=45922&Form_ID=180&ID=${locId}&Stack=2`, loginUrl).toString();
  const res = await client.get(url, {
    headers: { Referer: `${rootUrl}/Index.htm` },
    timeout: { request: 15000 },
  });
  const $ = cheerio.load(res.body);
  const fields = extractTwhDetailPairs($, $('form#easyform'));
  const cleanField = (val) => {
    const s = String(val || '').replace(/\s+/g, ' ').trim();
    return /^tbd$/i.test(s) ? '' : s;
  };
  const locationName = cleanField(fields.get('location name'));
  const address = cleanField(fields.get('address'));
  const cityStateZip = cleanField(fields.get('city, state - zip'));
  const distance = cleanField(fields.get('distance'));
  const directions = cleanField(fields.get('directions'));
  const webSite = cleanField(fields.get('web site') || fields.get('website'));
  const phone = cleanField(fields.get('telephone number'));
  const fullAddress = [address, cityStateZip].filter(Boolean).join(', ');
  const mapUrl = $('form#easyform a[href*="google.com/maps"], form#easyform a[href*="maps."]').first().attr('href')
    || (fullAddress ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(fullAddress)}` : '');

  const data = {
    locationId: String(locId),
    locationName,
    address,
    cityStateZip,
    fullAddress,
    distance,
    directions,
    webSite,
    phone,
    mapUrl,
  };
  cache.locationById.set(String(locId), { data, ts: Date.now() });
  return data;
}

async function fetchEventTwhDetails({ eventId, forceRefresh = false, eventTitle = '' } = {}) {
  const evId = String(eventId || '').trim();
  if (!evId) return null;

  const TTL_MS = 15 * 60 * 1000;
  const cached = cache.eventDetailsByEventId.get(evId);
  if (!forceRefresh && cached && Date.now() - cached.ts < TTL_MS) {
    return cached.data;
  }

  const config = getTroopWebHostConfig();
  const session = await authenticateTroopWebHost(config);
  const { client, loginUrl, rootUrl } = session;

  const evUrl = new URL(`/FormDetail.aspx?Menu_Item_ID=45922&Form_ID=5429&Stack=0&Application_ID=2858&ID=${evId}`, loginUrl).toString();
  // Kick off independent Event Documents fetch (30m cache) in parallel with Event Detail HTML (Form_ID=5429)
  const docsPromise = fetchTwhEventDocuments(client, loginUrl, rootUrl, forceRefresh).catch(() => []);
  const evRes = await client.get(evUrl, {
    headers: { Referer: `${rootUrl}/Index.htm` },
    timeout: { request: 15000 },
  });
  const $ = cheerio.load(evRes.body);
  const form = $('form#easyform');
  const fields = extractTwhDetailPairs($, form);

  const parsedTitle = fields.get('event name') || eventTitle || '';
  const parsedEventType = fields.get('event type') || fields.get('type') || '';
  const parsedStart = fields.get('start date & time') || fields.get('start date') || fields.get('begin date/time') || '';
  const parsedEnd = fields.get('end date & time') || fields.get('end date') || fields.get('end date/time') || '';
  const signupStartDate = fields.get('sign-up start date') || '';
  const signupDeadline = fields.get('sign-up deadline') || '';
  const estimatedCost = fields.get('estimated cost per person') || '';
  const departingFrom = fields.get('departing from / returning to') || '';
  const leaders = fields.get('leaders') || '';
  const locationLabel = fields.get('location') || '';

  let locationId = '';
  const locLink = form.find('a[onclick*="Form_ID=180"], a[href*="Form_ID=180"]').first();
  const locRaw = locLink.attr('onclick') || locLink.attr('href') || '';
  const locMatch = locRaw.match(/Form_ID=180&(?:amp;)?ID=(\d+)/i);
  if (locMatch) locationId = locMatch[1];

  const externalLinks = [];
  const seenExt = new Set();
  form.find('a[href]').each((_, a) => {
    const href = String($(a).attr('href') || '').trim();
    const txt = $(a).text().replace(/\s+/g, ' ').trim();
    if (!href || !/^https?:\/\//i.test(href)) return;
    if (/troopwebhost\.com|youtube\.com\/playlist|javascript:/i.test(href)) return;
    if (/^(Upload |Mobile App Tutorials|TroopWebHost)/i.test(txt)) return;
    if (seenExt.has(href)) return;
    seenExt.add(href);
    externalLinks.push({ title: txt || href, url: href });
  });

  const [locationDetails, allDocs] = await Promise.all([
    locationId ? fetchTwhLocationDetail(client, loginUrl, rootUrl, locationId, forceRefresh).catch(() => null) : Promise.resolve(null),
    docsPromise,
  ]);

  const normEvTitle = String(parsedTitle || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const matchedDocuments = (allDocs || []).filter((doc) => {
    const lbl = String(doc.eventLabel || '').replace(/\s*\(\d{2}\/\d{2}\/\d{2,4}\)\s*$/, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (!lbl || !normEvTitle) return false;
    return lbl === normEvTitle || normEvTitle.includes(lbl) || lbl.includes(normEvTitle);
  });

  const descMapLink = externalLinks.find((l) => /google\.com\/maps/i.test(l.url)) || null;
  const fullAddress = locationDetails?.fullAddress
    || (descMapLink && descMapLink.title && descMapLink.title !== descMapLink.url ? descMapLink.title : '')
    || (/^\d+/.test(locationLabel) ? locationLabel : '');
  const directions = locationDetails?.directions || '';

  const missingFields = {
    missingDeadline: !signupDeadline,
    missingAddress: !fullAddress,
    missingDirections: !directions,
    missingDocuments: matchedDocuments.length === 0 && externalLinks.length === 0,
  };
  const missingCoordinatorWarnings = [];
  if (missingFields.missingDeadline) missingCoordinatorWarnings.push('No TWH Sign-Up Deadline');
  if (missingFields.missingAddress) missingCoordinatorWarnings.push('Missing Location Street Address');
  if (missingFields.missingDirections) missingCoordinatorWarnings.push('Missing Driving Directions');

  const details = {
    eventId: evId,
    title: parsedTitle,
    eventType: parsedEventType,
    start: parsedStart,
    end: parsedEnd,
    signupStartDate,
    signupDeadline,
    estimatedCost,
    departingFrom,
    leaders,
    locationLabel,
    locationDetails: locationDetails || (fullAddress ? { fullAddress, directions: '', mapUrl: descMapLink?.url || '' } : null),
    documents: matchedDocuments,
    externalLinks,
    missingFields,
    missingCoordinatorWarnings,
  };

  cache.eventDetailsByEventId.set(evId, { data: details, ts: Date.now() });
  return details;
}

const TWH_MEMBER_EDIT_ALLOWLIST = {
  adult: {
    cellPhone: { defaultEntry: 'ENTRY194952', labelRegex: /\*?\s*Cell Phone$/i, rosterKey: 'cellPhone', maxLen: 40 },
    homePhone: { defaultEntry: 'ENTRY194152', labelRegex: /\*?\s*Home Phone$/i, rosterKey: 'homePhone', maxLen: 40 },
    workPhone: { defaultEntry: 'ENTRY194852', labelRegex: /\*?\s*Business Phone$/i, rosterKey: 'workPhone', maxLen: 40 },
    address: { defaultEntry: 'ENTRY193929', labelRegex: /\*?\s*Address$/i, rosterKey: 'address', maxLen: 120 },
    address2: { defaultEntry: 'ENTRY193930', labelRegex: null, rosterKey: 'mailingAddress', maxLen: 120 },
    city: { defaultEntry: 'ENTRY193931', labelRegex: /\*?\s*City,\s*State/i, rosterKey: 'city', maxLen: 60 },
    state: { defaultEntry: 'ENTRY193932', labelRegex: null, rosterKey: 'state', maxLen: 10 },
    zip: { defaultEntry: 'ENTRY193933', labelRegex: null, rosterKey: 'zip', maxLen: 20 },
    vehicle: { defaultEntry: 'ENTRY53051', labelRegex: /Vehicle Make/i, rosterKey: 'vehicle', maxLen: 120 },
    seatBelts: { defaultEntry: 'ENTRY121435', labelRegex: /\*?\s*Seat Belts$/i, rosterKey: 'seatBelts', maxLen: 4, isInt: true },
    licensePlate: { defaultEntry: 'ENTRY121441', labelRegex: /\*?\s*License Plate$/i, rosterKey: 'licensePlate', maxLen: 30 },
    allergies: { defaultEntry: 'ENTRY121401', labelRegex: /\*?\s*Allergies$/i, rosterKey: 'allergies', maxLen: 200 },
    dietary: { defaultEntry: 'ENTRY538351', labelRegex: /\*?\s*Dietary Restrictions$/i, rosterKey: 'dietary', maxLen: 200 },
    emergencyContact1: { defaultEntry: 'ENTRY121471', labelRegex: /\*?\s*Emergency Contact 1 Name$/i, rosterKey: 'emergencyContact1', maxLen: 80 },
    emergencyContact1Phone: { defaultEntry: 'ENTRY1214892', labelRegex: /\*?\s*Emergency Contact 1 Phone$/i, rosterKey: 'emergencyContact1Phone', maxLen: 40 },
    emergencyContact2: { defaultEntry: 'ENTRY121491', labelRegex: /\*?\s*Emergency Contact 2 Name$/i, rosterKey: 'emergencyContact2', maxLen: 80 },
    emergencyContact2Phone: { defaultEntry: 'ENTRY1215092', labelRegex: /\*?\s*Emergency Contact 2 Phone$/i, rosterKey: 'emergencyContact2Phone', maxLen: 40 },
  },
  scout: {
    cellPhone: { defaultEntry: 'ENTRY176352', labelRegex: /\*?\s*Cell Phone$/i, rosterKey: 'cellPhone', maxLen: 40 },
    homePhone: { defaultEntry: 'ENTRY175552', labelRegex: /\*?\s*Home Phone$/i, rosterKey: 'homePhone', maxLen: 40 },
    address: { defaultEntry: 'ENTRY175329', labelRegex: /\*?\s*Address$/i, rosterKey: 'address', maxLen: 120 },
    address2: { defaultEntry: 'ENTRY175330', labelRegex: null, rosterKey: 'mailingAddress', maxLen: 120 },
    city: { defaultEntry: 'ENTRY175331', labelRegex: /\*?\s*City,\s*State/i, rosterKey: 'city', maxLen: 60 },
    state: { defaultEntry: 'ENTRY175332', labelRegex: null, rosterKey: 'state', maxLen: 10 },
    zip: { defaultEntry: 'ENTRY175333', labelRegex: null, rosterKey: 'zip', maxLen: 20 },
    allergies: { defaultEntry: 'ENTRY121211', labelRegex: /\*?\s*Allergies$/i, rosterKey: 'allergies', maxLen: 200 },
    dietary: { defaultEntry: 'ENTRY538371', labelRegex: /\*?\s*Dietary Restrictions$/i, rosterKey: 'dietary', maxLen: 200 },
    emergencyContact1: { defaultEntry: 'ENTRY121161', labelRegex: /\*?\s*Emergency Contact 1 Name$/i, rosterKey: 'emergencyContact1', maxLen: 80 },
    emergencyContact1Phone: { defaultEntry: 'ENTRY1211792', labelRegex: /\*?\s*Emergency Contact 1 Phone$/i, rosterKey: 'emergencyContact1Phone', maxLen: 40 },
    emergencyContact2: { defaultEntry: 'ENTRY121181', labelRegex: /\*?\s*Emergency Contact 2 Name$/i, rosterKey: 'emergencyContact2', maxLen: 80 },
    emergencyContact2Phone: { defaultEntry: 'ENTRY1211992', labelRegex: /\*?\s*Emergency Contact 2 Phone$/i, rosterKey: 'emergencyContact2Phone', maxLen: 40 },
  },
};

function parseFormListMemberLinks(html, { isAdult, menuItemId, formId }) {
  const $ = cheerio.load(html);
  const found = [];
  const rowRegex = new RegExp(`Form_ID=${formId}&(?:amp;)?FK=0&(?:amp;)?ID=(\\d+)`, 'i');
  $('a[onclick*="FormDetail"], button[onclick*="FormDetail"], input[onclick*="FormDetail"]').each((_, el) => {
    const onclick = $(el).attr('onclick') || '';
    const m = onclick.match(rowRegex);
    if (!m || m[1] === '0') return;
    const memberId = m[1];

    // TroopWebHost places Update buttons inside a nested <table>; walk ancestor rows to find the member row
    let rawName = '';
    $(el).parents('tr').each((__, tr) => {
      if (rawName) return;
      const $tr = $(tr);
      const t = $tr.text().replace(/\s+/g, ' ').trim();
      if (t.length > 2000) return;

      const nameLabel = $tr.find('*').filter((___, node) => /^Name$/i.test($(node).text().trim())).first();
      if (nameLabel.length) {
        rawName = nameLabel.next().text().replace(/\s+/g, ' ').trim()
          || nameLabel.parent().text().replace(/\s+/g, ' ').replace(/^Name\s*/i, '').trim();
      }
      if (!rawName && /Name\s+/i.test(t)) {
        const nameMatch = t.match(/Name\s+(.+?)(?:\s+(?:Leadership|Patrol|Rank|Address|Phone|Email|Update|Delete)\b|$)/i);
        if (nameMatch) rawName = nameMatch[1].trim();
      }
    });

    if (rawName) {
      found.push({ memberId, name: rawName, isAdult, menuItemId, formId });
    }
  });
  return found;
}

async function fetchFormListExpandedHtml(client, loginUrl, rootUrl, { menuItemId, timeoutMs = 25000 }) {
  const listPath = `/FormList.aspx?Menu_Item_ID=${menuItemId}&Stack=0`;
  const listUrl = new URL(listPath, loginUrl).toString();
  const res = await client.get(listUrl, {
    headers: { Referer: `${rootUrl}/Index.htm` },
    timeout: { request: 20000 },
  });
  let bodyStr = String(res.body || '');
  const $ = cheerio.load(bodyStr);
  if (bodyStr.includes('FormLogin') || ($('table').length === 0 && !bodyStr.includes('FormList'))) {
    const err = new Error('TroopWebHost session expired while fetching member directory.');
    err.isSessionExpired = true;
    throw err;
  }

  const hasPagination = $('select[name="SelectRowsPerPage"], a[href*="GoToSectionPageNumber"]').length > 0;
  if (hasPagination) {
    const form = $('form#easyform');
    if (form.length) {
      const action = form.attr('action') ? new URL(form.attr('action'), listUrl).toString() : listUrl;
      const payload = buildEasyFormBasePayload($, form);
      payload.SelectRowsPerPage = 'ALL';
      payload.NewRowsPerPage = 'ALL';
      payload.Selected_Action = 'save';
      try {
        const allRes = await client.post(action, {
          form: payload,
          headers: { Referer: listUrl },
          timeout: { request: timeoutMs },
        });
        const allBody = String(allRes.body || '');
        if (allBody.includes('FormLogin')) {
          const err = new Error('TroopWebHost session expired while expanding member directory.');
          err.isSessionExpired = true;
          throw err;
        }
        if (allBody.length > bodyStr.length) {
          bodyStr = allBody;
        }
      } catch (err) {
        if (err?.isSessionExpired) throw err;
        // Keep initial page HTML if ALL post fails
      }
    }
  }
  return bodyStr;
}

async function fetchAllFormListMembers(client, loginUrl, rootUrl, opts) {
  const bodyStr = await fetchFormListExpandedHtml(client, loginUrl, rootUrl, { menuItemId: opts.menuItemId });
  return parseFormListMemberLinks(bodyStr, opts);
}

function rebuildTwhMemberIdMapFromItems() {
  const map = new Map();
  for (const item of cache.twhMemberIdItemsByKey.values()) {
    const rolePrefix = item.isAdult ? 'adult:' : 'scout:';
    for (const v of getNameVariations(item.name)) {
      if (!map.has(`${rolePrefix}${v}`)) {
        map.set(`${rolePrefix}${v}`, item);
      }
      if (!map.has(v)) {
        map.set(v, item);
      }
    }
  }
  cache.twhMemberIdMap = map;
  return map;
}

async function hydrateTwhMemberIdMapFromStorage() {
  try {
    const saved = await storage.getCache('twh-member-ids');
    if (!saved || !Array.isArray(saved.items) || saved.items.length === 0) return false;
    const savedAtMs = saved.cachedAt ? Date.parse(saved.cachedAt) : 0;
    if (!savedAtMs || Date.now() - savedAtMs >= TWH_MEMBER_IDS_TTL_MS) return false;

    cache.twhMemberIdItemsByKey.clear();
    cache.twhMemberIdRolesLoaded.clear();
    for (const item of saved.items) {
      if (!item || !item.memberId || !item.name) continue;
      const rk = item.isAdult ? 'adult' : 'scout';
      cache.twhMemberIdItemsByKey.set(`${rk}:${item.memberId}`, item);
      if (!Array.isArray(saved.roles)) {
        cache.twhMemberIdRolesLoaded.add(rk);
      }
    }
    if (Array.isArray(saved.roles)) {
      for (const r of saved.roles) {
        if (r === 'adult' || r === 'scout') {
          cache.twhMemberIdRolesLoaded.add(r);
        }
      }
    }
    if (cache.twhMemberIdItemsByKey.size === 0) return false;
    rebuildTwhMemberIdMapFromItems();
    cache.twhMemberIdMapTimestamp = savedAtMs;
    if (cache.rosterSummary) {
      attachTwhMemberIdsToRosterSummary(cache.rosterSummary);
    }
    return true;
  } catch {
    return false;
  }
}

async function hydrateMemberPhotosFromStorage() {
  try {
    const saved = await storage.getCache('twh-member-photos');
    if (!saved || typeof saved !== 'object') return false;
    const savedAtMs = saved.cachedAt ? Date.parse(saved.cachedAt) : 0;
    if (!savedAtMs || Date.now() - savedAtMs >= TWH_MEMBER_PHOTOS_TTL_MS) return false;
    if (saved.byKey && typeof saved.byKey === 'object') {
      cache.memberPhotosByKey = new Map(Object.entries(saved.byKey));
    }
    if (saved.byName && typeof saved.byName === 'object') {
      cache.memberPhotosByName = new Map(Object.entries(saved.byName));
    }
    cache.memberPhotosTimestamp = savedAtMs;
    return cache.memberPhotosByKey.size > 0 || cache.memberPhotosByName.size > 0;
  } catch {
    return false;
  }
}

function resolveMemberPhotoUrls(member) {
  if (!member) return { photoThumbUrl: '', photoUrl: '' };
  const rolePrefix = member.isAdult ? 'adult:' : 'scout:';
  const keys = [
    member.twhMemberId ? `${rolePrefix}${member.twhMemberId}` : '',
    member.memberId,
    member.twhMemberId,
  ].filter(Boolean);
  let thumb = '';
  for (const k of keys) {
    const hit = cache.memberPhotosByKey.get(String(k));
    if (hit) { thumb = hit; break; }
  }
  if (!thumb && member.name) {
    const norm = normalizeFullName(member.name);
    thumb = cache.memberPhotosByName.get(`${rolePrefix}${norm}`)
      || cache.memberPhotosByName.get(norm)
      || '';
  }
  if (!thumb || !/^https:\/\/troopwebhost\.blob\.core\.windows\.net\//i.test(thumb)) {
    return { photoThumbUrl: '', photoUrl: '' };
  }
  return {
    photoThumbUrl: thumb,
    photoUrl: thumb.replace('/Thumbnails/', '/'),
  };
}

function parseMemberPhotosFromHtml(html, isAdult = true) {
  const byKey = {};
  const byName = {};
  if (!html || typeof html !== 'string') return { byKey, byName };
  const $ = cheerio.load(html);
  const rolePrefix = isAdult ? 'adult' : 'scout';

  $('img[src*="troopwebhost.blob.core.windows.net"]').each((_, img) => {
    const src = String($(img).attr('src') || '').trim();
    if (!/^https:\/\/troopwebhost\.blob\.core\.windows\.net\//i.test(src)) return;
    if (!/\/Thumbnails\//i.test(src)) return;

    const container = $(img).closest('tr[id*="ROW"], table.no-border, tr').first();
    const rowScope = container.closest('td[id*="ROW"]').length ? container.closest('td[id*="ROW"]') : container;
    let numericId = '';
    rowScope.find('a[href*="ID="], a[onclick*="ID="], button[onclick*="FormDetail"], input[onclick*="FormDetail"]').each((__, el) => {
      if (numericId) return;
      const raw = `${$(el).attr('href') || ''} ${$(el).attr('onclick') || ''}`;
      const m = raw.match(/Form_ID=\d+[^"']*?[&?]ID=(\d+)/i)
        || raw.match(/(?:&amp;ID=|[?&]ID=)(\d+)/i);
      if (m && m[1] !== '0') numericId = m[1];
    });
    if (numericId) {
      byKey[`${rolePrefix}:${numericId}`] = src;
    }

    let memberName = '';
    rowScope.find('a').each((__, a) => {
      if (memberName) return;
      const txt = $(a).text().replace(/\s+/g, ' ').trim();
      if (txt && txt.length > 2 && txt.length < 70 && /,/.test(txt)) {
        memberName = txt;
      }
    });
    if (!memberName) {
      rowScope.find('.mobile-grid-data').each((__, td) => {
        if (memberName) return;
        const txt = $(td).text().replace(/\s+/g, ' ').trim();
        if (txt && /,/.test(txt) && txt.length < 70 && !/\d{3}/.test(txt)) {
          memberName = txt;
        }
      });
    }
    if (memberName) {
      const norm = normalizeFullName(memberName);
      if (norm) byName[`${rolePrefix}:${norm}`] = src;
    }
  });

  return { byKey, byName };
}

async function getMemberPhotosMap({ forceRefresh = false } = {}) {
  if (!forceRefresh && cache.memberPhotosTimestamp && Date.now() - cache.memberPhotosTimestamp < TWH_MEMBER_PHOTOS_TTL_MS && (cache.memberPhotosByKey.size > 0 || cache.memberPhotosByName.size > 0)) {
    return { byKey: cache.memberPhotosByKey, byName: cache.memberPhotosByName };
  }
  if (!forceRefresh && !cache.memberPhotosTimestamp) {
    const hydrated = await hydrateMemberPhotosFromStorage();
    if (hydrated) return { byKey: cache.memberPhotosByKey, byName: cache.memberPhotosByName };
  }
  if (isTestEnvironment) {
    return { byKey: cache.memberPhotosByKey, byName: cache.memberPhotosByName };
  }
  if (activeMemberPhotosPromise) return activeMemberPhotosPromise;

  activeMemberPhotosPromise = (async () => {
    try {
      const config = getTroopWebHostConfig();
      const session = await authenticateTroopWebHost(config);
      const { client, loginUrl, rootUrl } = session;
      const [adultHtml, scoutHtml] = await Promise.all([
        fetchFormListExpandedHtml(client, loginUrl, rootUrl, { menuItemId: 45883 }).catch(() => ''),
        fetchFormListExpandedHtml(client, loginUrl, rootUrl, { menuItemId: 45882 }).catch(() => ''),
      ]);
      const aMap = parseMemberPhotosFromHtml(adultHtml, true);
      const sMap = parseMemberPhotosFromHtml(scoutHtml, false);
      const nextByKey = { ...aMap.byKey, ...sMap.byKey };
      const nextByName = { ...aMap.byName, ...sMap.byName };
      const totalFound = Object.keys(nextByKey).length + Object.keys(nextByName).length;
      if (totalFound > 0) {
        const nowMs = Date.now();
        cache.memberPhotosByKey = new Map(Object.entries(nextByKey));
        cache.memberPhotosByName = new Map(Object.entries(nextByName));
        cache.memberPhotosTimestamp = nowMs;
        storage.setCache('twh-member-photos', {
          cachedAt: new Date(nowMs).toISOString(),
          byKey: nextByKey,
          byName: nextByName,
        }).catch(() => {});
      } else {
        console.warn('[Member Photos] Scrape returned 0 photos; preserving existing cache and skipping empty persist.');
      }
    } catch (err) {
      console.warn('[Member Photos] Refresh skipped:', err?.message || err);
    } finally {
      activeMemberPhotosPromise = null;
    }
    return { byKey: cache.memberPhotosByKey, byName: cache.memberPhotosByName };
  })();

  return activeMemberPhotosPromise;
}

function persistTwhMemberIdMapToStorage() {
  if (isTestEnvironment) return;
  try {
    const payload = {
      cachedAt: new Date(cache.twhMemberIdMapTimestamp || Date.now()).toISOString(),
      roles: Array.from(cache.twhMemberIdRolesLoaded),
      items: Array.from(cache.twhMemberIdItemsByKey.values()),
    };
    storage.setCache('twh-member-ids', payload).catch(() => {});
  } catch {
    // Non-blocking best-effort persistence
  }
}

async function getTwhMemberIdMap(opts = false) {
  const { forceRefresh = false, role = 'all' } = typeof opts === 'boolean'
    ? { forceRefresh: opts, role: 'all' }
    : (opts || {});

  const hasNeededRoles = (r) => (
    r === 'all'
      ? (cache.twhMemberIdRolesLoaded.has('adult') && cache.twhMemberIdRolesLoaded.has('scout'))
      : cache.twhMemberIdRolesLoaded.has(r)
  );
  const isFreshInMem = () => Boolean(
    cache.twhMemberIdMap instanceof Map
    && Date.now() - cache.twhMemberIdMapTimestamp < TWH_MEMBER_IDS_TTL_MS,
  );

  if (!forceRefresh) {
    if (isFreshInMem() && (hasNeededRoles(role) || cache.twhMemberIdRolesLoaded.size === 0 && role === 'all')) {
      if (hasNeededRoles(role)) return cache.twhMemberIdMap;
    }
    if (cache.twhMemberIdRolesLoaded.size === 0) {
      await hydrateTwhMemberIdMapFromStorage();
    }
    if (isFreshInMem() && hasNeededRoles(role)) {
      return cache.twhMemberIdMap;
    }
  }

  const wantRoles = role === 'adult'
    ? ['adult']
    : (role === 'scout' ? ['scout'] : ['adult', 'scout']);
  const rolesToFetch = forceRefresh
    ? wantRoles
    : wantRoles.filter((rk) => !cache.twhMemberIdRolesLoaded.has(rk) || !isFreshInMem());

  if (rolesToFetch.length === 0 && cache.twhMemberIdMap instanceof Map) {
    return cache.twhMemberIdMap;
  }

  const config = getTroopWebHostConfig();
  let session = await authenticateTroopWebHost(config);

  const runFetch = async (sess) => Promise.all(
    rolesToFetch.map((rk) => (
      rk === 'adult'
        ? fetchAllFormListMembers(sess.client, sess.loginUrl, sess.rootUrl, { isAdult: true, menuItemId: 45883, formId: 127 })
        : fetchAllFormListMembers(sess.client, sess.loginUrl, sess.rootUrl, { isAdult: false, menuItemId: 45882, formId: 110 })
    )),
  );

  let results;
  try {
    results = await runFetch(session);
  } catch (err) {
    if (!err?.isSessionExpired) throw err;
    invalidateTwhSession();
    session = await authenticateTroopWebHost(config, true);
    results = await runFetch(session);
  }

  if (forceRefresh && role === 'all') {
    cache.twhMemberIdItemsByKey.clear();
    cache.twhMemberIdRolesLoaded.clear();
  }

  rolesToFetch.forEach((rk, idx) => {
    for (const existingKey of Array.from(cache.twhMemberIdItemsByKey.keys())) {
      if (existingKey.startsWith(`${rk}:`)) {
        cache.twhMemberIdItemsByKey.delete(existingKey);
      }
    }
    for (const item of results[idx] || []) {
      cache.twhMemberIdItemsByKey.set(`${rk}:${item.memberId}`, item);
    }
    cache.twhMemberIdRolesLoaded.add(rk);
  });

  const map = rebuildTwhMemberIdMapFromItems();
  cache.twhMemberIdMapTimestamp = Date.now();
  if (cache.rosterSummary) {
    attachTwhMemberIdsToRosterSummary(cache.rosterSummary);
  }
  persistTwhMemberIdMapToStorage();
  return map;
}

function lookupTwhMemberIdEntry(idMap, memberName, isAdult) {
  if (!(idMap instanceof Map) || !memberName) return null;
  const rolePrefix = isAdult ? 'adult:' : 'scout:';
  for (const v of getNameVariations(memberName)) {
    if (idMap.has(`${rolePrefix}${v}`)) return idMap.get(`${rolePrefix}${v}`);
  }
  for (const v of getNameVariations(memberName)) {
    if (idMap.has(v)) return idMap.get(v);
  }
  return null;
}

async function fetchMemberEditFormHtml({ config, targetEntry }) {
  let session = await authenticateTroopWebHost(config);
  const attemptGet = async (sess) => {
    const detailUrl = new URL(
      `/FormDetail.aspx?Menu_Item_ID=${targetEntry.menuItemId}&Form_ID=${targetEntry.formId}&FK=0&ID=${targetEntry.memberId}&Stack=2`,
      sess.loginUrl,
    ).toString();
    const res = await sess.client.get(detailUrl, {
      headers: { Referer: `${sess.rootUrl}/Index.htm` },
      timeout: { request: 20000 },
    });
    const body = String(res.body || '');
    const $ = cheerio.load(body);
    const form = $('form#easyform');
    const loginBounce = !form.length || body.includes('FormLogin');
    return { body, $, form, detailUrl, loginBounce };
  };

  let fetched = await attemptGet(session);
  if (fetched.loginBounce) {
    invalidateTwhSession();
    session = await authenticateTroopWebHost(config, true);
    fetched = await attemptGet(session);
  }
  if (!fetched.form.length) {
    throw new Error('TroopWebHost member edit form could not be loaded.');
  }
  const actionUrl = fetched.form.attr('action')
    ? new URL(fetched.form.attr('action'), fetched.detailUrl).toString()
    : fetched.detailUrl;
  return {
    html: fetched.body,
    detailUrl: fetched.detailUrl,
    actionUrl,
    fetchedAt: Date.now(),
  };
}

async function warmMemberProfileEditForm({ memberName = '', isAdult, twhNumericId = null }) {
  const roleKey = isAdult ? 'adult' : 'scout';
  let targetEntry = null;
  if (twhNumericId && /^\d+$/.test(String(twhNumericId).trim())) {
    targetEntry = {
      memberId: String(twhNumericId).trim(),
      name: memberName,
      isAdult: Boolean(isAdult),
      menuItemId: isAdult ? 45883 : 45882,
      formId: isAdult ? 127 : 110,
    };
  } else {
    if (!memberName) return { warmed: false, skipped: true };
    let idMap = await getTwhMemberIdMap({ forceRefresh: false, role: roleKey });
    targetEntry = lookupTwhMemberIdEntry(idMap, memberName, isAdult);
    if (!targetEntry) {
      idMap = await getTwhMemberIdMap({ forceRefresh: true, role: roleKey });
      targetEntry = lookupTwhMemberIdEntry(idMap, memberName, isAdult);
    }
  }
  if (!targetEntry) {
    return { warmed: false, reason: 'member_not_found' };
  }

  const warmKey = `${roleKey}:${targetEntry.memberId}`;
  const existing = cache.profileFormWarmupByKey.get(warmKey);
  if (existing && (Date.now() - existing.fetchedAt < PROFILE_FORM_WARMUP_TTL_MS)) {
    return { warmed: true, fromCache: true, memberId: targetEntry.memberId };
  }
  if (activeProfileWarmupPromises.has(warmKey)) {
    await activeProfileWarmupPromises.get(warmKey);
    return { warmed: true, fromCache: false, deduped: true, memberId: targetEntry.memberId };
  }

  const warmupPromise = (async () => {
    const config = getTroopWebHostConfig();
    const formData = await fetchMemberEditFormHtml({ config, targetEntry });
    cache.profileFormWarmupByKey.set(warmKey, formData);
    return formData;
  })().finally(() => {
    activeProfileWarmupPromises.delete(warmKey);
  });

  activeProfileWarmupPromises.set(warmKey, warmupPromise);
  await warmupPromise;
  return { warmed: true, fromCache: false, memberId: targetEntry.memberId };
}

async function updateMemberProfileInTWH({
  memberName = '',
  isAdult,
  twhNumericId = null,
  twhMemberId = null,
  updates = {},
}) {
  if (!memberName && !twhNumericId) throw new Error('Member ID or name is required.');
  if (updates.email !== undefined || updates.email2 !== undefined) {
    throw new Error('Email addresses cannot be edited directly. Use Request Email Change to notify a coordinator.');
  }

  const roleKey = isAdult ? 'adult' : 'scout';
  const allowMap = TWH_MEMBER_EDIT_ALLOWLIST[roleKey];
  const filteredUpdates = {};
  for (const [k, v] of Object.entries(updates || {})) {
    if (allowMap[k] && v !== undefined) {
      filteredUpdates[k] = v;
    }
  }
  if (Object.keys(filteredUpdates).length === 0) {
    return { updated: false, changedFields: [] };
  }

  const config = getTroopWebHostConfig();
  let targetEntry = null;
  if (twhNumericId && /^\d+$/.test(String(twhNumericId).trim())) {
    targetEntry = {
      memberId: String(twhNumericId).trim(),
      name: memberName,
      isAdult: Boolean(isAdult),
      menuItemId: isAdult ? 45883 : 45882,
      formId: isAdult ? 127 : 110,
    };
  } else {
    let idMap = await getTwhMemberIdMap({ forceRefresh: false, role: roleKey });
    targetEntry = lookupTwhMemberIdEntry(idMap, memberName, isAdult);
    if (!targetEntry) {
      idMap = await getTwhMemberIdMap({ forceRefresh: true, role: roleKey });
      targetEntry = lookupTwhMemberIdEntry(idMap, memberName, isAdult);
    }
  }
  if (!targetEntry) {
    throw new Error(`Member "${memberName || twhMemberId}" could not be located in TroopWebHost member directory.`);
  }

  const warmKey = `${roleKey}:${targetEntry.memberId}`;
  if (activeProfileWarmupPromises.has(warmKey)) {
    await activeProfileWarmupPromises.get(warmKey).catch(() => null);
  }

  let formData = cache.profileFormWarmupByKey.get(warmKey);
  let usedWarmedForm = false;
  if (formData && (Date.now() - formData.fetchedAt < PROFILE_FORM_WARMUP_TTL_MS)) {
    cache.profileFormWarmupByKey.delete(warmKey);
    usedWarmedForm = true;
  } else {
    formData = await fetchMemberEditFormHtml({ config, targetEntry });
  }

  const submitForm = async (formObj) => {
    const $ = cheerio.load(formObj.html);
    const form = $('form#easyform');
    if (!form.length) {
      throw new Error('TroopWebHost member edit form could not be loaded.');
    }

    const payload = buildEasyFormBasePayload($, form, { includeDisabled: true });
    applyEasyFormOnLoadRules($, payload);
    const changedFields = [];

    for (const [fieldKey, rawVal] of Object.entries(filteredUpdates)) {
      const spec = allowMap[fieldKey];
      let cleanVal = spec.isInt
        ? String(Math.max(0, Math.min(20, parseInt(rawVal, 10) || 0)))
        : String(rawVal ?? '').trim().slice(0, spec.maxLen);

      if (/Phone$/i.test(fieldKey) && cleanVal) {
        cleanVal = cleanAndDedupePhones(cleanVal);
      }

      let inputName = form.find(`[name="${spec.defaultEntry}"]`).length ? spec.defaultEntry : '';
      if (!inputName && spec.labelRegex) {
        form.find('input[name^="ENTRY"], select[name^="ENTRY"], textarea[name^="ENTRY"]').each((_, el) => {
          if (inputName) return;
          const type = ($(el).attr('type') || '').toLowerCase();
          if (type === 'hidden') return;
          const rowLbl = $(el).closest('tr').find('td, th, label, span').first().text().replace(/\s+/g, ' ').trim();
          if (spec.labelRegex.test(rowLbl)) {
            inputName = $(el).attr('name') || '';
          }
        });
      }
      if (!inputName || payload[inputName] === undefined) {
        continue;
      }
      if (String(payload[inputName]) !== String(cleanVal)) {
        payload[inputName] = cleanVal;
        changedFields.push(fieldKey);
      }
    }

    if (changedFields.length === 0) {
      return { noChanges: true, changedFields: [] };
    }

    const saveExitBtn = form.find('input[name="save exit"], button[name="save exit"]').first();
    payload.Selected_Action = saveExitBtn.length ? 'save exit' : 'save';
    payload.Selected_Button_ID = saveExitBtn.attr('id') || 'BUTTON1';

    const { postOptions } = buildEasyFormSubmitOptions($, form, payload);
    const session = await authenticateTroopWebHost(config);
    const postRes = await session.client.post(formObj.actionUrl, {
      ...postOptions,
      followRedirect: false,
      headers: { Referer: formObj.detailUrl },
      timeout: { request: 25000 },
    });

    const postBody = String(postRes.body || '');
    const isRedirect = postRes.statusCode === 302 || Boolean(postRes.headers?.location);
    const isInitError = postBody.includes('Initialization Error');
    const isLoginBounce = postBody.includes('FormLogin');
    // Save & Exit on TWH FormDetail redirects (HTTP 302) on success; HTTP 200 re-renders indicate validation failure
    const okStatus = isRedirect && !isInitError && !isLoginBounce;
    const validationError = (!okStatus && !isInitError && !isLoginBounce)
      ? extractTwhFormValidationError(postBody)
      : '';
    return { noChanges: false, changedFields, okStatus, isInitError, isLoginBounce, validationError, statusCode: postRes.statusCode };
  };

  let submitRes = await submitForm(formData);
  if (submitRes.noChanges) {
    return { updated: false, changedFields: [], memberId: targetEntry.memberId };
  }

  const shouldRetryFresh = submitRes.isLoginBounce
    || (usedWarmedForm && !submitRes.okStatus && (submitRes.isInitError || !submitRes.validationError));
  if (shouldRetryFresh) {
    if (submitRes.isLoginBounce) {
      invalidateTwhSession();
    }
    const freshFormData = await fetchMemberEditFormHtml({ config, targetEntry });
    submitRes = await submitForm(freshFormData);
    if (submitRes.noChanges) {
      return { updated: false, changedFields: [], memberId: targetEntry.memberId };
    }
  }

  if (!submitRes.okStatus || submitRes.isInitError) {
    if (submitRes.validationError) {
      const err = new Error(`TroopWebHost rejected profile update: ${submitRes.validationError}`);
      err.statusCode = 400;
      throw err;
    }
    throw new Error(`TroopWebHost rejected profile update (HTTP ${submitRes.statusCode}).`);
  }

  const changedFields = submitRes.changedFields;
  const resolvedTwhId = twhMemberId || `${roleKey}:${targetEntry.memberId}`;
  const memberRec = resolveRosterMemberByIdentity(cache.rosterSummary, {
    twhMemberId: resolvedTwhId,
    memberId: resolvedTwhId,
    name: memberName,
  });
  if (memberRec) {
    for (const k of changedFields) {
      const val = filteredUpdates[k];
      if (k === 'seatBelts') {
        memberRec.seatBelts = Math.max(0, Math.min(20, parseInt(val, 10) || 0));
      } else if (k === 'cellPhone' || k === 'homePhone' || k === 'workPhone') {
        memberRec[k] = cleanAndDedupePhones(val);
        memberRec.phone = cleanAndDedupePhones(memberRec.cellPhone, memberRec.homePhone);
      } else if (k === 'emergencyContact1Phone' || k === 'emergencyContact2Phone') {
        memberRec[k] = cleanAndDedupePhones(val);
        memberRec.parentPhone = cleanAndDedupePhones(memberRec.emergencyContact1Phone, memberRec.emergencyContact2Phone);
      } else {
        const rKey = allowMap[k].rosterKey;
        memberRec[rKey] = String(val ?? '').trim();
      }
    }
    cache.rosterTimestamp = 0;
  }

  if (!isTestEnvironment) {
    if (profileRosterRefreshTimer) {
      clearTimeout(profileRosterRefreshTimer);
    }
    profileRosterRefreshTimer = setTimeout(() => {
      profileRosterRefreshTimer = null;
      getRosterData(true).catch(() => {});
    }, 5000);
    if (typeof profileRosterRefreshTimer.unref === 'function') {
      profileRosterRefreshTimer.unref();
    }
  }

  return {
    updated: true,
    changedFields,
    memberId: targetEntry.memberId,
  };
}

function parseEventDate(dateStr) {
  if (!dateStr) return null;
  const match = dateStr.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?:\s*([AP]M))?)?/i);
  if (!match) return null;
  let [, month, day, year, hour, min, ampm] = match;
  month = parseInt(month, 10) - 1;
  day = parseInt(day, 10);
  year = parseInt(year, 10);
  if (year < 100) year += 2000;
  hour = hour ? parseInt(hour, 10) : 0;
  min = min ? parseInt(min, 10) : 0;
  if (ampm) {
    if (ampm.toUpperCase() === 'PM' && hour < 12) hour += 12;
    if (ampm.toUpperCase() === 'AM' && hour === 12) hour = 0;
  }
  return new Date(year, month, day, hour, min);
}

function parseKeywordList(raw, fallback = []) {
  const s = String(raw ?? '').trim();
  if (!s) return fallback;
  return s.split(',').map((item) => item.trim()).filter(Boolean);
}

async function fetchUpcomingEvents({ days = DEFAULT_APP_SETTINGS.eventHorizonDays, forceRefresh = false, pastEventGraceDays } = {}) {
  const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
  const excludeLocationTerms = parseKeywordList(appSettings.carpoolExcludeLocations, ['CABIN']).map((t) => t.toUpperCase());
  const excludeTypeTerms = parseKeywordList(appSettings.carpoolExcludeEventTypes, ['Information Only', 'Holiday']).map((t) => t.toUpperCase());
  const effectiveGrace = pastEventGraceDays !== undefined ? pastEventGraceDays : appSettings.pastEventGraceDays;
  const isEventsFresh = Boolean(cache.events) && Date.now() - cache.eventsTimestamp < cache.eventsTtlMs;
  if (!forceRefresh && isEventsFresh) {
    return filterEventsByDays(cache.events, days, effectiveGrace);
  }

  if (activeEventsPromise) {
    const events = await activeEventsPromise;
    return filterEventsByDays(events, days, effectiveGrace);
  }

  activeEventsPromise = (async () => {
    const config = getTroopWebHostConfig();
    const session = await authenticateTroopWebHost(config);
    const { client, loginUrl, rootUrl } = session;

    const listUrl = new URL('/FormList.aspx?Menu_Item_ID=45931&Stack=0', loginUrl).toString();
    const res = await client.get(listUrl, {
      headers: { Referer: `${rootUrl}/Index.htm` },
      timeout: { request: 20000 },
    });

    let $ = cheerio.load(res.body);

    // If tables are missing or redirected to landing page, session expired on TWH
    if ($('table').length === 0 && !String(res.body ?? '').includes('FormList.aspx')) {
      invalidateTwhSession();
      const freshSession = await authenticateTroopWebHost(config, true);
      const retryUrl = new URL('/FormList.aspx?Menu_Item_ID=45931&Stack=0', freshSession.loginUrl).toString();
      const retryRes = await freshSession.client.get(retryUrl, {
        headers: { Referer: `${freshSession.rootUrl}/Index.htm` },
        timeout: { request: 20000 },
      });
      $ = cheerio.load(retryRes.body);
    }

    const parsedEvents = [];
    const seenIds = new Set();

    $('table').each((_, tbl) => {
      const link = $(tbl).find('a[onclick*="Form_ID=259" i], input[onclick*="Form_ID=167" i]').first();
      if (link.length === 0) return;
      const onclick = link.attr('onclick') || '';
      const match = onclick.match(/[?&]ID=(\d+)/i);
      if (!match) return;
      const id = match[1];
      if (seenIds.has(id)) return;
      seenIds.add(id);

      let title = '';
      let eventType = '';
      let location = '';
      let mapLink = '';
      let start = '';
      let end = '';

      $(tbl).find('tr').each((_, tr) => {
        const caption = $(tr).find('.mobile-grid-caption').text().trim();
        const data = $(tr).find('.mobile-grid-data').text().trim().replace(/\s+/g, ' ');
        if (/event type/i.test(caption)) eventType = data;
        else if (/^event$/i.test(caption)) title = data;
        else if (/location/i.test(caption)) {
          location = data;
          const href = $(tr).find('.mobile-grid-data a').attr('href');
          if (href) mapLink = href;
        }
        else if (/start/i.test(caption)) start = data;
        else if (/end/i.test(caption)) end = data;
      });

      const locUpper = (location || '').trim().toUpperCase();
      const typeUpper = (eventType || '').trim().toUpperCase();
      const isExcludedLocation = excludeLocationTerms.some((term) => locUpper.includes(term));
      const isExcludedType = excludeTypeTerms.some((term) => typeUpper.includes(term));

      if (!mapLink && location && !isExcludedLocation) {
        mapLink = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(location)}`;
      }

      const isCarpoolCandidate = !isExcludedLocation && !isExcludedType && Boolean(title || eventType);

      if (id && (title || eventType)) {
        parsedEvents.push({
          id,
          title: title || eventType,
          eventType,
          location,
          mapLink,
          start,
          end,
          isCarpoolCandidate,
          startDateObj: parseEventDate(start),
          endDateObj: parseEventDate(end || start),
        });
      }
    });

    cache.events = parsedEvents;
    cache.eventsTimestamp = Date.now();
    return parsedEvents;
  })();

  try {
    const events = await activeEventsPromise;
    return filterEventsByDays(events, days, effectiveGrace);
  } finally {
    activeEventsPromise = null;
  }
}

function filterEventsByDays(events, days, pastEventGraceDays = 3) {
  if (!days || days <= 0) return events;
  const now = new Date();
  const graceDays = Number.isFinite(Number(pastEventGraceDays)) ? Math.max(0, Number(pastEventGraceDays)) : 3;
  // Retain events in progress and through configurable grace days after their end date
  const cutoffDate = new Date(now.getTime() - graceDays * 24 * 60 * 60 * 1000);
  if (graceDays > 0) {
    cutoffDate.setHours(0, 0, 0, 0);
  }

  const maxFuture = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
  maxFuture.setHours(23, 59, 59, 999);

  return events
    .filter((e) => {
      const endOrStart = e.endDateObj || e.startDateObj;
      if (!endOrStart) return true;
      const startOrEnd = e.startDateObj || e.endDateObj;
      return endOrStart >= cutoffDate && startOrEnd <= maxFuture;
    })
    .map(({ startDateObj, endDateObj, ...rest }) => rest);
}

function normShortParticipationDate(dateStr) {
  const m = String(dateStr || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (!m) return '';
  return `${String(parseInt(m[1], 10)).padStart(2, '0')}/${String(parseInt(m[2], 10)).padStart(2, '0')}/${m[3].slice(-2)}`;
}

function normParticipationTitle(titleStr, stripPunct = false) {
  const base = String(titleStr || '').toLowerCase().trim();
  if (!stripPunct) return base.replace(/\s+/g, ' ').trim();
  return base.replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function parsePlannedParticipationCsv(csvText, eventsList = []) {
  const records = parseCsv(String(csvText || ''));
  const byExact = new Map();
  const byAlnum = new Map();
  const uniqueExactTitleCounts = new Map();
  const uniqueAlnumTitleCounts = new Map();
  const byUniqueExactTitle = new Map();
  const byUniqueAlnumTitle = new Map();

  for (const ev of (Array.isArray(eventsList) ? eventsList : [])) {
    const id = String(ev?.id || '').trim();
    if (!id) continue;
    const d = normShortParticipationDate(ev.start);
    const tExact = normParticipationTitle(ev.title, false);
    const tAlnum = normParticipationTitle(ev.title, true);

    if (d && tExact) {
      const k = `${d}|${tExact}`;
      if (!byExact.has(k)) byExact.set(k, []);
      byExact.get(k).push(id);
    }
    if (d && tAlnum) {
      const k = `${d}|${tAlnum}`;
      if (!byAlnum.has(k)) byAlnum.set(k, []);
      byAlnum.get(k).push(id);
    }
    if (tExact) {
      uniqueExactTitleCounts.set(tExact, (uniqueExactTitleCounts.get(tExact) || 0) + 1);
      byUniqueExactTitle.set(tExact, id);
    }
    if (tAlnum) {
      uniqueAlnumTitleCounts.set(tAlnum, (uniqueAlnumTitleCounts.get(tAlnum) || 0) + 1);
      byUniqueAlnumTitle.set(tAlnum, id);
    }
  }

  const rows = [];
  for (const rec of records) {
    const kind = String(rec[''] || rec.Type || rec.Role || '').trim();
    const participant = String(rec.Participant || rec.Name || '').trim();
    const date = String(rec.Date || '').trim();
    const title = String(rec.Event || '').trim();
    if (!participant || !title) continue;

    const d = normShortParticipationDate(date);
    const tExact = normParticipationTitle(title, false);
    const tAlnum = normParticipationTitle(title, true);

    let eventIds = [];
    if (d && tExact && byExact.has(`${d}|${tExact}`)) {
      eventIds = byExact.get(`${d}|${tExact}`).slice();
    } else if (d && tAlnum && byAlnum.has(`${d}|${tAlnum}`)) {
      eventIds = byAlnum.get(`${d}|${tAlnum}`).slice();
    } else if (tExact && uniqueExactTitleCounts.get(tExact) === 1) {
      eventIds = [byUniqueExactTitle.get(tExact)];
    } else if (tAlnum && uniqueAlnumTitleCounts.get(tAlnum) === 1) {
      eventIds = [byUniqueAlnumTitle.get(tAlnum)];
    }

    rows.push({
      kind,
      participant,
      date,
      title,
      eventIds,
    });
  }

  return { ok: true, rows };
}

async function fetchPlannedFutureParticipation({ eventsList = [], menuItemId } = {}) {
  const settings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
  const targetMenuId = clampIntSetting(menuItemId, settings.futureParticipationMenuItemId || 59976, 1, 9999999);

  if (!activeParticipationPromise) {
    activeParticipationPromise = (async () => {
      const config = getTroopWebHostConfig();
      let session = await authenticateTroopWebHost(config);
      let buf = await downloadReportExport(session, targetMenuId);
      if (!buf) {
        invalidateTwhSession();
        session = await authenticateTroopWebHost(config, true);
        buf = await downloadReportExport(session, targetMenuId);
      }
      if (!buf) {
        throw new Error(`TroopWebHost report Menu_Item_ID=${targetMenuId} could not be retrieved.`);
      }
      return buf.toString('utf8');
    })();
  }

  try {
    const csvText = await activeParticipationPromise;
    return parsePlannedParticipationCsv(csvText, eventsList);
  } catch (error) {
    return { ok: false, rows: [], error: error.message || 'Failed to load planned participation.' };
  } finally {
    activeParticipationPromise = null;
  }
}

function firstMatches(token, candidateFirst) {
  if (!token || !candidateFirst) return false;
  const t = token.toLowerCase();
  const c = candidateFirst.toLowerCase();
  if (t === c) return true;
  const n1 = NICKNAMES[t] || [];
  if (n1.includes(c)) return true;
  const n2 = NICKNAMES[c] || [];
  if (n2.includes(t)) return true;
  return false;
}


function levenshteinDistance(s1, s2) {
  if (s1 === s2) return 0;
  if (!s1.length) return s2.length;
  if (!s2.length) return s1.length;
  const d = [];
  for (let i = 0; i <= s1.length; i++) d[i] = [i];
  for (let j = 0; j <= s2.length; j++) d[0][j] = j;
  for (let i = 1; i <= s1.length; i++) {
    for (let j = 1; j <= s2.length; j++) {
      const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
      d[i][j] = Math.min(
        d[i - 1][j] + 1,
        d[i - 1][j - 1] + cost,
        d[i][j - 1] + 1
      );
    }
  }
  return d[s1.length][s2.length];
}

function isLastNameMatch(candidateStr, actualLast) {
  if (!candidateStr || !actualLast) return false;
  const cNorm = candidateStr.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const aNorm = actualLast.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cNorm || !aNorm) return false;

  // Exact match
  if (cNorm === aNorm) return true;

  // Space-collapsed match (e.g. "dipasqualucci" vs "di pasqualucci")
  const cNoSpace = cNorm.replace(/\s+/g, '');
  const aNoSpace = aNorm.replace(/\s+/g, '');
  if (cNoSpace === aNoSpace) return true;

  // Suffix/main surname word for compound surnames (e.g. "pasqualucci" or "pasqulucci" vs "di pasqualucci")
  const aWords = aNorm.split(/\s+/);
  if (aWords.length > 1) {
    const mainWord = aWords[aWords.length - 1];
    if (cNorm === mainWord) return true;
    if (mainWord.length >= 6 && levenshteinDistance(cNorm, mainWord) <= 1) return true;
  }

  // Levenshtein distance on full / no-space string (minor typos)
  const minLen = Math.min(cNoSpace.length, aNoSpace.length);
  const maxLen = Math.max(cNoSpace.length, aNoSpace.length);
  if (minLen >= 5 && Math.abs(cNoSpace.length - aNoSpace.length) <= 1) {
    const dist = levenshteinDistance(cNoSpace, aNoSpace);
    if (dist <= 1) return true;
    if (maxLen >= 10 && dist <= 2) return true;
  }

  return false;
}

/**
 * Normalizes and splits a member name into clean first name, clean surname,
 * single-character initial, and display name.
 * Handles "Last, First [Middle]" and "First [Middle] Last" (including compound surnames like De La Cruz).
 */
function parseNameComponents(nameStr) {
  if (!nameStr || typeof nameStr !== 'string') return null;
  let raw = nameStr.trim();
  if (!raw || raw.startsWith('⚠️')) return null;

  // Remove leading "Scout " or "Scouts " if present
  raw = raw.replace(/^scouts?\s*:\s*/i, '').replace(/^scouts?\s+/i, '').trim();

  let first = '';
  let last = '';
  let middle = '';

  if (raw.includes(',')) {
    const [lastPart, ...firstParts] = raw.split(',');
    last = lastPart.trim();
    const firstTokens = firstParts.join(' ').trim().split(/\s+/).filter(Boolean);
    first = firstTokens[0] || '';
    if (firstTokens.length > 1) {
      middle = firstTokens.slice(1).join(' ');
    }
  } else {
    const parts = raw.split(/\s+/).filter(Boolean);
    if (parts.length >= 3 && /^(?:di|de|van|von|la|le|del|dos)$/i.test(parts[parts.length - 2])) {
      last = parts.slice(parts.length - 2).join(' ');
      first = parts[0] || '';
      if (parts.length > 3) {
        middle = parts.slice(1, parts.length - 2).join(' ');
      }
    } else if (parts.length > 1) {
      last = parts.pop() || '';
      first = parts[0] || '';
      if (parts.length > 1) {
        middle = parts.slice(1).join(' ');
      }
    } else {
      first = parts[0] || '';
    }
  }

  // Capitalize first name token
  const cleanFirst = first ? (first[0].toUpperCase() + first.slice(1).toLowerCase()) : '';

  // Clean surname and compute single-letter surname initial (without period)
  // Compound surnames like "De La Cruz" take the first letter "D"
  let cleanLast = last.trim();
  let surnameInitial = '';
  if (cleanLast) {
    const match = cleanLast.match(/[a-zA-Z]/);
    surnameInitial = match ? match[0].toUpperCase() : cleanLast[0].toUpperCase();
  }

  const displayName = cleanLast ? `${cleanFirst} ${cleanLast}` : cleanFirst;

  return {
    raw,
    cleanFirst,
    cleanLast,
    surnameInitial,
    displayName,
    middle,
  };
}

/**
 * Builds a deterministic dictionary of member names across the troop roster/attendees.
 * Outputs:
 * - compactName: "First L" (no period in initial, compound surnames abbreviated to "D")
 * - If collision exists for `${First} ${L}`, disambiguates to Full Name "First Last"
 * - tokens: comprehensive list of name representations for clean note stripping
 */
function buildNameDictionary(persons = []) {
  const records = [];
  const seenRaw = new Set();

  for (const item of persons) {
    if (!item) continue;
    const nameStr = typeof item === 'string' ? item : (item.name || item.Participant || '');
    if (!nameStr || nameStr.startsWith('⚠️')) continue;
    const lowerKey = nameStr.toLowerCase().trim();
    if (seenRaw.has(lowerKey)) continue;
    seenRaw.add(lowerKey);

    const parsed = parseNameComponents(nameStr);
    if (!parsed || !parsed.cleanFirst) continue;

    const isAdult = typeof item === 'object' ? Boolean(item.isAdult || item.leadership) : false;
    records.push({
      originalName: nameStr.trim(),
      parsed,
      isAdult,
    });
  }

  // Collision map based on key: `${cleanFirst.toLowerCase()} ${surnameInitial.toLowerCase()}`
  const initialCollisionMap = new Map();
  for (const r of records) {
    if (!r.parsed.surnameInitial) continue;
    const key = `${r.parsed.cleanFirst.toLowerCase()} ${r.parsed.surnameInitial.toLowerCase()}`;
    const list = initialCollisionMap.get(key) || [];
    list.push(r);
    initialCollisionMap.set(key, list);
  }

  const dictionary = new Map();
  const plainObj = {};

  for (const r of records) {
    const { cleanFirst, cleanLast, surnameInitial, displayName } = r.parsed;
    const raw = r.originalName;
    let compactName = cleanFirst;

    if (surnameInitial) {
      const key = `${cleanFirst.toLowerCase()} ${surnameInitial.toLowerCase()}`;
      const group = initialCollisionMap.get(key) || [];
      // Only 2 representations:
      // Either "First L" (no period) or "First Last" (full name if collision)
      if (group.length > 1) {
        compactName = displayName;
      } else {
        compactName = `${cleanFirst} ${surnameInitial}`;
      }
    }

    // Comprehensive token set for driver comment & note stripping
    const tokens = [];
    if (displayName) tokens.push(displayName);
    if (raw && raw !== displayName) tokens.push(raw);
    if (cleanFirst && cleanLast) {
      tokens.push(`${cleanFirst} ${cleanLast}`);
      tokens.push(`${cleanLast}, ${cleanFirst}`);
      tokens.push(`${cleanLast} ${cleanFirst}`);
    }
    if (compactName && !tokens.includes(compactName)) tokens.push(compactName);
    if (surnameInitial) tokens.push(`${cleanFirst} ${surnameInitial}.`);
    if (cleanFirst && cleanFirst.length > 1 && !tokens.includes(cleanFirst)) {
      tokens.push(cleanFirst);
    }

    // Common adult nicknames
    if (cleanFirst.toLowerCase() === 'thomas') {
      tokens.push('Tom');
      tokens.push('Tom ' + cleanLast);
    }
    if (cleanFirst.toLowerCase() === 'william') {
      tokens.push('Bill', 'Will', 'Bill ' + cleanLast, 'Will ' + cleanLast);
    }
    if (cleanFirst.toLowerCase() === 'robert') {
      tokens.push('Bob', 'Rob', 'Bob ' + cleanLast, 'Rob ' + cleanLast);
    }
    if (cleanFirst.toLowerCase() === 'richard') {
      tokens.push('Rick', 'Dick', 'Rick ' + cleanLast, 'Dick ' + cleanLast);
    }
    if (cleanFirst.toLowerCase() === 'james') {
      tokens.push('Jim', 'Jim ' + cleanLast);
    }

    const uniqueTokens = Array.from(new Set(tokens.filter(Boolean))).sort((a, b) => b.length - a.length);

    const entry = {
      originalName: raw,
      displayName,
      compactName,
      first: cleanFirst,
      last: cleanLast,
      initial: surnameInitial,
      isAdult: r.isAdult,
      tokens: uniqueTokens,
    };

    dictionary.set(raw, entry);
    dictionary.set(raw.toLowerCase(), entry);
    if (displayName) dictionary.set(displayName.toLowerCase(), entry);
    if (compactName) dictionary.set(compactName.toLowerCase(), entry);

    plainObj[raw] = entry;
    plainObj[raw.toLowerCase()] = entry;
    if (displayName) plainObj[displayName.toLowerCase()] = entry;
    if (compactName) plainObj[compactName.toLowerCase()] = entry;
  }

  dictionary.toPlainObject = () => plainObj;
  return dictionary;
}

function matchAttendeesInText(text, driverFirst, driverLast, scoutEntries, adultEntries, firstNameFrequency, rosterScoutEntries = [], rosterAdultEntries = [], nameDictionary = null, driverRelatedScouts = []) {
  if (!text || typeof text !== 'string') {
    return { matchedScouts: [], matchedAdults: [], ambiguousNotes: [] };
  }

  const matchedScouts = [];
  const matchedAdults = [];
  const matchedAdultObjects = [];
  const ambiguousNotes = [];
  const checkedFirstNames = new Set();
  const checkedFirstInitials = new Set();

  // Helper to determine if a scout candidate has an official relationship connection to the driver
  function isOfficialConnectedScout(candidate) {
    if (!candidate || !driverRelatedScouts || driverRelatedScouts.length === 0) return false;
    const candOriginal = (candidate.originalName || '').toLowerCase();
    const candDisplay = (candidate.displayName || '').toLowerCase();

    for (const rel of driverRelatedScouts) {
      if (!rel) continue;
      if (typeof rel === 'string') {
        const rLow = rel.toLowerCase();
        if (rLow === candOriginal || rLow === candDisplay) return true;
        const vars = getNameVariations(rel);
        if (vars.some((v) => v.toLowerCase() === candOriginal || v.toLowerCase() === candDisplay)) return true;
      } else {
        const relName = (rel.name || rel.originalName || '').toLowerCase();
        const relDisplay = (rel.displayName || '').toLowerCase();
        if (relName && (relName === candOriginal || relName === candDisplay)) return true;
        if (relDisplay && (relDisplay === candOriginal || relDisplay === candDisplay)) return true;
        const vars = getNameVariations(rel.name || rel.originalName || rel.displayName || '');
        if (vars.some((v) => v.toLowerCase() === candOriginal || v.toLowerCase() === candDisplay)) return true;
      }
    }
    return false;
  }

  function isDriverFamilyScout(candidate) {
    if (!candidate) return false;
    // 1. Authoritative relationship cross-reference (works across different last names)
    if (isOfficialConnectedScout(candidate)) return true;
    // 2. Shared surname fallback (when official relationship data is absent)
    if (driverLast && candidate.last && candidate.last.toLowerCase() === driverLast.toLowerCase()) {
      return true;
    }
    return false;
  }

  function escapeRegExp(s) {
    return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function findTokenPosition(tok, occurrenceIndex = 0) {
    if (!tok) return 999;
    const r = new RegExp(`\\b${escapeRegExp(tok)}\\b`, 'gi');
    let m;
    let count = 0;
    while ((m = r.exec(text)) !== null) {
      if (count === occurrenceIndex) return m.index;
      count++;
    }
    return 999;
  }

  function countTokenOccurrences(str, token) {
    if (!str || !token) return 0;
    const escaped = escapeRegExp(token);
    const regex = new RegExp(`\\b${escaped}\\b`, 'gi');
    const matches = str.match(regex);
    return matches ? matches.length : 0;
  }

  const consumedCounts = new Map();

  function getConsumedCount(tok) {
    return consumedCounts.get(tok.toLowerCase()) || 0;
  }

  function recordConsumedToken(tok) {
    if (!tok) return;
    const t = tok.toLowerCase();
    consumedCounts.set(t, (consumedCounts.get(t) || 0) + 1);
  }

  function isTokenAvailable(tok) {
    if (!tok) return false;
    const t = tok.toLowerCase();
    return countTokenOccurrences(text, t) > getConsumedCount(t);
  }

  function findAdjacentFullName(firstTok, lastTarget) {
    if (!firstTok || !lastTarget || !isTokenAvailable(firstTok)) return null;
    const r = new RegExp(`\\b${escapeRegExp(firstTok)}\\b`, 'gi');
    let m;
    while ((m = r.exec(text)) !== null) {
      // 1. Check after firstTok: e.g. "Jordan De La Vega"
      const afterSlice = text.slice(m.index + m[0].length);
      const afterWordsMatch = afterSlice.match(/^\s+([a-zA-Z'-]+(?:\s+[a-zA-Z'-]+){0,2})/);
      if (afterWordsMatch) {
        const words = afterWordsMatch[1].split(/\s+/);
        for (let numWords = words.length; numWords >= 1; numWords--) {
          const candidate = words.slice(0, numWords).join(' ');
          if (isLastNameMatch(candidate, lastTarget)) {
            return {
              textIndex: m.index,
              matchedFirst: m[0],
              matchedLast: candidate,
              fullMatchText: `${m[0]} ${candidate}`,
            };
          }
        }
      }

      // 2. Check before firstTok: e.g. "De La Vega, Jordan" or "De La Vega Jordan"
      const beforeSlice = text.slice(0, m.index);
      const beforeWordsMatch = beforeSlice.match(/([a-zA-Z'-]+(?:\s+[a-zA-Z'-]+){0,2})[,\s]*$/);
      if (beforeWordsMatch) {
        const words = beforeWordsMatch[1].split(/\s+/);
        for (let numWords = 1; numWords <= words.length; numWords++) {
          const candidate = words.slice(-numWords).join(' ');
          if (isLastNameMatch(candidate, lastTarget)) {
            return {
              textIndex: m.index - candidate.length,
              matchedFirst: m[0],
              matchedLast: candidate,
              fullMatchText: `${candidate} ${m[0]}`,
            };
          }
        }
      }
    }
    return null;
  }

  // Consume self-referential driver tokens present in text so driver isn't matched as passenger
  const selfTokens = ['myself', 'me', 'i', 'self', 'driver'];
  selfTokens.forEach((tok) => {
    if (tok && isTokenAvailable(tok)) {
      recordConsumedToken(tok);
    }
  });

  // If driver wrote their own full name (e.g. "Jordan Parker"), consume those tokens
  if (driverLast && isTokenAvailable(driverLast) && isTokenAvailable(driverFirst)) {
    const adj = findAdjacentFullName(driverFirst, driverLast);
    if (adj) {
      recordConsumedToken(driverFirst);
      recordConsumedToken(driverLast);
    }
  }

  const matchedScoutOriginals = new Set();
  const matchedAdultNames = new Set();

  // -------------------------------------------------------------
  // PASS 1A: Exact Primary Full Name Matches (First + Last)
  // -------------------------------------------------------------
  for (const sc of scoutEntries) {
    if (sc.first === driverFirst && sc.last === driverLast) continue;
    if (!sc.last || !sc.first) continue;

    let adjacentMatch = null;
    if (isTokenAvailable(sc.last) && isTokenAvailable(sc.first)) {
      recordConsumedToken(sc.last);
      recordConsumedToken(sc.first);
      checkedFirstNames.add(sc.first);
      matchedScoutOriginals.add(sc.originalName);

      let idx = findTokenPosition(`${sc.first} ${sc.last}`);
      if (idx === 999) idx = findTokenPosition(`${sc.last} ${sc.first}`);
      if (idx === 999) idx = findTokenPosition(sc.first);

      matchedScouts.push({
        name: sc.displayName,
        originalName: sc.originalName,
        status: 'confirmed',
        note: 'Full name matched',
        textIndex: idx,
      });
    } else if ((adjacentMatch = findAdjacentFullName(sc.first, sc.last)) !== null) {
      recordConsumedToken(sc.first);
      adjacentMatch.matchedLast.toLowerCase().split(/\s+/).forEach((w) => recordConsumedToken(w));
      recordConsumedToken(sc.last);
      checkedFirstNames.add(sc.first);
      matchedScoutOriginals.add(sc.originalName);

      matchedScouts.push({
        name: sc.displayName,
        originalName: sc.originalName,
        status: 'confirmed',
        note: 'Full name matched',
        textIndex: adjacentMatch.textIndex,
      });
    }
  }

  // Exact Primary Full Name matches for adults
  for (const ad of adultEntries) {
    if (ad.first === driverFirst && ad.last === driverLast) continue;
    if (matchedScoutOriginals.has(ad.originalName) || matchedScouts.some((m) => m.name === ad.displayName)) continue;
    if (!ad.last || !ad.first) continue;

    let adjacentMatch = null;
    if (isTokenAvailable(ad.last) && isTokenAvailable(ad.first)) {
      recordConsumedToken(ad.last);
      recordConsumedToken(ad.first);
      matchedAdultNames.add(ad.displayName);
      matchedAdults.push(ad.displayName);

      let idx = findTokenPosition(`${ad.first} ${ad.last}`);
      if (idx === 999) idx = findTokenPosition(`${ad.last} ${ad.first}`);
      if (idx === 999) idx = findTokenPosition(ad.first);

      matchedAdultObjects.push({
        name: ad.displayName,
        textIndex: idx,
      });
    } else if ((adjacentMatch = findAdjacentFullName(ad.first, ad.last)) !== null) {
      recordConsumedToken(ad.first);
      adjacentMatch.matchedLast.toLowerCase().split(/\s+/).forEach((w) => recordConsumedToken(w));
      recordConsumedToken(ad.last);
      matchedAdultNames.add(ad.displayName);
      matchedAdults.push(ad.displayName);

      matchedAdultObjects.push({
        name: ad.displayName,
        textIndex: adjacentMatch.textIndex,
      });
    }
  }

  // -------------------------------------------------------------
  // PASS 1B: Nickname Full Name Matches (Nickname + Last)
  // -------------------------------------------------------------
  for (const sc of scoutEntries) {
    if (sc.first === driverFirst && sc.last === driverLast) continue;
    if (matchedScoutOriginals.has(sc.originalName)) continue;
    if (!sc.last) continue;

    const nickTokens = (NICKNAMES[sc.first] || []);
    let matchedNick = null;
    let adjacentMatch = null;

    if (isTokenAvailable(sc.last)) {
      matchedNick = nickTokens.find((n) => n && isTokenAvailable(n));
    }
    if (!matchedNick) {
      for (const n of nickTokens) {
        if (n && isTokenAvailable(n)) {
          const adj = findAdjacentFullName(n, sc.last);
          if (adj) {
            matchedNick = n;
            adjacentMatch = adj;
            break;
          }
        }
      }
    }

    if (matchedNick) {
      recordConsumedToken(sc.last);
      recordConsumedToken(matchedNick);
      if (adjacentMatch) {
        adjacentMatch.matchedLast.toLowerCase().split(/\s+/).forEach((w) => recordConsumedToken(w));
      }
      checkedFirstNames.add(sc.first);
      matchedScoutOriginals.add(sc.originalName);

      let idx = adjacentMatch ? adjacentMatch.textIndex : findTokenPosition(`${matchedNick} ${sc.last}`);
      if (idx === 999) idx = findTokenPosition(matchedNick);

      matchedScouts.push({
        name: sc.displayName,
        originalName: sc.originalName,
        status: 'confirmed',
        note: 'Full name matched (nickname)',
        textIndex: idx,
      });
    }
  }

  for (const ad of adultEntries) {
    if (ad.first === driverFirst && ad.last === driverLast) continue;
    if (matchedAdultNames.has(ad.displayName) || matchedScoutOriginals.has(ad.originalName) || matchedScouts.some((m) => m.name === ad.displayName)) continue;
    if (!ad.last) continue;

    const nickTokens = (NICKNAMES[ad.first] || []);
    let matchedNick = null;
    let adjacentMatch = null;

    if (isTokenAvailable(ad.last)) {
      matchedNick = nickTokens.find((n) => n && isTokenAvailable(n));
    }
    if (!matchedNick) {
      for (const n of nickTokens) {
        if (n && isTokenAvailable(n)) {
          const adj = findAdjacentFullName(n, ad.last);
          if (adj) {
            matchedNick = n;
            adjacentMatch = adj;
            break;
          }
        }
      }
    }

    if (matchedNick) {
      recordConsumedToken(ad.last);
      recordConsumedToken(matchedNick);
      if (adjacentMatch) {
        adjacentMatch.matchedLast.toLowerCase().split(/\s+/).forEach((w) => recordConsumedToken(w));
      }
      matchedAdultNames.add(ad.displayName);
      matchedAdults.push(ad.displayName);

      let idx = adjacentMatch ? adjacentMatch.textIndex : findTokenPosition(`${matchedNick} ${ad.last}`);
      if (idx === 999) idx = findTokenPosition(matchedNick);

      matchedAdultObjects.push({
        name: ad.displayName,
        textIndex: idx,
      });
    }
  }

  // After full-name passes, consume remaining driver first-name token so driver isn't matched as bare first-name passenger
  const driverFirstTokens = [driverFirst, ...(NICKNAMES[driverFirst] || [])];
  driverFirstTokens.forEach((tok) => {
    if (tok && isTokenAvailable(tok)) {
      recordConsumedToken(tok);
    }
  });

  // -------------------------------------------------------------
  // PASS 2: Primary First Name + Last Initial (e.g. "Iris K." or "Iris K")
  // -------------------------------------------------------------
  for (const sc of scoutEntries) {
    if (sc.first === driverFirst && sc.last === driverLast) continue;
    if (matchedScoutOriginals.has(sc.originalName)) continue;

    const initialPattern = sc.last ? sc.last[0] : '';
    const initialKey = initialPattern ? `${sc.first}_${initialPattern}` : '';
    if (!initialKey || checkedFirstInitials.has(initialKey)) continue;

    if (!isTokenAvailable(sc.first)) continue;
    const regex = new RegExp(`\\b${escapeRegExp(sc.first)}\\s+${initialPattern}\\.?\\b`, 'i');
    if (!regex.test(text)) continue;

    checkedFirstInitials.add(initialKey);
    checkedFirstNames.add(sc.first);
    recordConsumedToken(sc.first);

    const allWithFirst = firstNameFrequency.get(sc.first) || [];
    const matchingInitials = allWithFirst.filter((c) => c.last && c.last[0] === initialPattern);
    const idx = findTokenPosition(sc.first);

    if (matchingInitials.length === 1) {
      const singleScout = matchingInitials[0];
      if (!matchedScouts.some((m) => m.name === singleScout.displayName)) {
        matchedScoutOriginals.add(singleScout.originalName);
        matchedScouts.push({
          name: singleScout.displayName,
          originalName: singleScout.originalName,
          status: 'confirmed',
          note: 'First name and last initial matched',
          textIndex: idx,
        });
      }
    } else if (matchingInitials.length > 1) {
      const candidateNames = matchingInitials.map((c) => c.displayName);
      const displayTok = sc.first.charAt(0).toUpperCase() + sc.first.slice(1);
      const tokenLabel = `${displayTok} ${initialPattern.toUpperCase()}.`;
      const warningMsg = `Ambiguous "${tokenLabel}": matches ${candidateNames.length} attending scouts (${candidateNames.join(', ')}). Driver clarification needed.`;
      ambiguousNotes.push({
        token: tokenLabel,
        candidates: candidateNames,
        candidateScouts: matchingInitials,
        note: warningMsg,
        textIndex: idx,
      });
    }
  }

  // -------------------------------------------------------------
  // PASS 3A: Exact Primary First Name Matches
  // Prioritize the actual primary name used for the scout in TWH.
  // If a commented name exactly matches exactly one scout's primary name,
  // it MUST always be derived as that scout.
  // -------------------------------------------------------------
  for (const sc of scoutEntries) {
    if (sc.first === driverFirst && sc.last === driverLast) continue;
    if (matchedScoutOriginals.has(sc.originalName)) continue;
    if (sc.first.length <= 2 || checkedFirstNames.has(sc.first)) continue;

    if (isTokenAvailable(sc.first)) {
      checkedFirstNames.add(sc.first);
      recordConsumedToken(sc.first);
      const candidates = firstNameFrequency.get(sc.first) || [];
      const idx = findTokenPosition(sc.first);

      if (candidates.length === 1) {
        const singleScout = candidates[0];
        if (!matchedScouts.some((m) => m.name === singleScout.displayName)) {
          matchedScoutOriginals.add(singleScout.originalName);
          matchedScouts.push({
            name: singleScout.displayName,
            originalName: singleScout.originalName,
            status: 'unique_first',
            note: 'Unique first name',
            textIndex: idx,
          });
        }
      } else {
        // Collision: multiple candidates share exact primary first name
        const officialMatches = candidates.filter((c) => isOfficialConnectedScout(c));
        let familyCandidate = null;
        if (officialMatches.length === 1) {
          familyCandidate = officialMatches[0];
        } else if (officialMatches.length === 0) {
          const surnameMatches = candidates.filter((c) => driverLast && c.last && c.last.toLowerCase() === driverLast.toLowerCase());
          if (surnameMatches.length === 1) {
            familyCandidate = surnameMatches[0];
          }
        }

        if (familyCandidate) {
          if (!matchedScouts.some((m) => m.name === familyCandidate.displayName)) {
            matchedScoutOriginals.add(familyCandidate.originalName);
            matchedScouts.push({
              name: familyCandidate.displayName,
              originalName: familyCandidate.originalName,
              status: 'family_match',
              note: `Family match with driver`,
              textIndex: idx,
            });
          }
        } else {
          // Ambiguous collision
          const candidateNames = candidates.map((c) => c.displayName);
          const displayTok = sc.first.charAt(0).toUpperCase() + sc.first.slice(1);
          const warningMsg = `Ambiguous "${displayTok}": matches ${candidateNames.length} attending scouts (${candidateNames.join(', ')}). Driver clarification needed.`;
          ambiguousNotes.push({
            token: sc.first,
            candidates: candidateNames,
            candidateScouts: candidates,
            note: warningMsg,
            textIndex: idx,
          });
        }
      }
    }
  }

  // -------------------------------------------------------------
  // PASS 3B: Nickname Matches for Scouts (Fallback only when NO exact primary match exists)
  // -------------------------------------------------------------
  for (const sc of scoutEntries) {
    if (sc.first === driverFirst && sc.last === driverLast) continue;
    if (matchedScoutOriginals.has(sc.originalName)) continue;
    if (checkedFirstNames.has(sc.first)) continue;

    const nickTokens = (NICKNAMES[sc.first] || []);
    const matchedNick = nickTokens.find((tok) => tok && isTokenAvailable(tok));

    if (matchedNick) {
      checkedFirstNames.add(sc.first);
      recordConsumedToken(matchedNick);

      const allCandidates = scoutEntries.filter((c) =>
        !(c.first === driverFirst && c.last === driverLast) &&
        (c.first === matchedNick || (NICKNAMES[c.first] || []).includes(matchedNick))
      );

      const hasAlreadyMatched = allCandidates.some((c) => matchedScoutOriginals.has(c.originalName));
      const idx = findTokenPosition(matchedNick);

      if (allCandidates.length === 1 && !hasAlreadyMatched) {
        const singleScout = allCandidates[0];
        if (!matchedScouts.some((m) => m.name === singleScout.displayName)) {
          matchedScoutOriginals.add(singleScout.originalName);
          matchedScouts.push({
            name: singleScout.displayName,
            originalName: singleScout.originalName,
            status: 'unique_first',
            note: 'Unique nickname match',
            textIndex: idx,
          });
        }
      } else if (allCandidates.length > 1 && !hasAlreadyMatched) {
        const officialMatches = allCandidates.filter((c) => isOfficialConnectedScout(c));
        let familyCandidate = null;
        if (officialMatches.length === 1) {
          familyCandidate = officialMatches[0];
        } else if (officialMatches.length === 0) {
          const surnameMatches = allCandidates.filter((c) => driverLast && c.last && c.last.toLowerCase() === driverLast.toLowerCase());
          if (surnameMatches.length === 1) {
            familyCandidate = surnameMatches[0];
          }
        }

        if (familyCandidate) {
          if (!matchedScouts.some((m) => m.name === familyCandidate.displayName)) {
            matchedScoutOriginals.add(familyCandidate.originalName);
            matchedScouts.push({
              name: familyCandidate.displayName,
              originalName: familyCandidate.originalName,
              status: 'family_match',
              note: `Family match with driver (nickname)`,
              textIndex: idx,
            });
          }
        } else {
          const candidateNames = allCandidates.map((c) => c.displayName);
          const displayTok = matchedNick.charAt(0).toUpperCase() + matchedNick.slice(1);
          const warningMsg = `Ambiguous "${displayTok}": matches ${candidateNames.length} attending scouts (${candidateNames.join(', ')}). Driver clarification needed.`;
          ambiguousNotes.push({
            token: displayTok,
            candidates: candidateNames,
            candidateScouts: allCandidates,
            note: warningMsg,
            textIndex: idx,
          });
        }
      } else {
        // Token matches a scout who is already claimed—flag as ambiguous repeated mention
        const candidateNames = allCandidates.map((c) => c.displayName);
        const displayTok = matchedNick.charAt(0).toUpperCase() + matchedNick.slice(1);
        const warningMsg = `Ambiguous "${displayTok}": matches ${candidateNames.length} attending scouts (${candidateNames.join(', ')}). Driver clarification needed.`;
        ambiguousNotes.push({
          token: displayTok,
          candidates: candidateNames,
          candidateScouts: allCandidates,
          note: warningMsg,
          textIndex: idx,
        });
      }
    }
  }

  // -------------------------------------------------------------
  // PASS 4: Attending Adults by Primary Name or Nickname
  // -------------------------------------------------------------
  for (const ad of adultEntries) {
    if (ad.first === driverFirst && ad.last === driverLast) continue;
    if (matchedAdultNames.has(ad.displayName) || matchedScoutOriginals.has(ad.originalName) || matchedScouts.some((m) => m.name === ad.displayName)) continue;

    const adFirst = ad.first;
    const adLast = ad.last;
    const isFamily = adLast && adLast === driverLast;

    const possibleNames = [adFirst, ...(NICKNAMES[adFirst] || [])];
    for (const pName of possibleNames) {
      if (pName.length < 2) continue;
      if (!isTokenAvailable(pName)) continue;

      const adultCandidates = adultEntries.filter(
        (other) => !matchedAdultNames.has(other.displayName) &&
                   (other.first === adFirst || (NICKNAMES[other.first] || []).includes(pName) || firstMatches(pName, other.first)) &&
                   !(other.first === driverFirst && other.last === driverLast)
      );

      if (adultCandidates.length === 1 || isFamily) {
        matchedAdultNames.add(ad.displayName);
        matchedAdults.push(ad.displayName);
        matchedAdultObjects.push({
          name: ad.displayName,
          textIndex: findTokenPosition(pName),
        });
        recordConsumedToken(pName);
        break;
      }
    }
  }

  // -------------------------------------------------------------
  // PASS 5A: Repeated First Names (e.g. "Madison W.. Madison")
  // -------------------------------------------------------------
  for (const sc of scoutEntries) {
    if (sc.first === driverFirst && sc.last === driverLast) continue;
    if (sc.first.length <= 2) continue;

    while (isTokenAvailable(sc.first)) {
      const occIndex = getConsumedCount(sc.first);
      recordConsumedToken(sc.first);
      const candidates = scoutEntries.filter((c) =>
        c.first === sc.first ||
        (NICKNAMES[c.first] || []).includes(sc.first) ||
        (NICKNAMES[sc.first] || []).includes(c.first)
      );
      const candidateNames = candidates.map((c) => c.displayName);
      const displayTok = sc.first.charAt(0).toUpperCase() + sc.first.slice(1);
      const idx = findTokenPosition(sc.first, occIndex);
      ambiguousNotes.push({
        token: displayTok,
        candidates: candidateNames,
        candidateScouts: candidates,
        note: `Ambiguous "${displayTok}" (repeated mention): matches ${candidateNames.length} attending scout${candidateNames.length > 1 ? 's' : ''} (${candidateNames.join(', ')}). Driver clarification needed.`,
        textIndex: idx,
      });
    }
  }

  // -------------------------------------------------------------
  // PASS 5B: Unknown First Name + Attending Scout Surname (e.g. "Ren Carter")
  // -------------------------------------------------------------
  for (const sc of scoutEntries) {
    if (sc.first === driverFirst && sc.last === driverLast) continue;
    if (matchedScoutOriginals.has(sc.originalName)) continue;
    if (!sc.last || sc.last.length <= 2) continue;

    if (isTokenAvailable(sc.last)) {
      const rIdx = findTokenPosition(sc.last);
      if (rIdx !== 999) {
        const beforeSlice = text.slice(0, rIdx).trim();
        const precedingMatch = beforeSlice.match(/([a-zA-Z'-]+)[,\s]*$/);
        const precedingWord = precedingMatch ? precedingMatch[1] : '';
        const stopwords = new Set([
          'and', 'or', 'to', 'from', 'for', 'with', 'taking', 'takes', 'take',
          'driving', 'drives', 'drive', 'myself', 'me', 'i', 'self', 'driver', 'car', 'both', 'only'
        ]);

        let candidateToken = sc.last.charAt(0).toUpperCase() + sc.last.slice(1);
        let tokenIdx = rIdx;
        if (precedingWord && !stopwords.has(precedingWord.toLowerCase()) && isTokenAvailable(precedingWord)) {
          candidateToken = `${precedingWord} ${candidateToken}`;
          tokenIdx = rIdx - precedingWord.length;
          recordConsumedToken(precedingWord);
        }
        recordConsumedToken(sc.last);

        const sameLastScouts = scoutEntries.filter((c) => c.last === sc.last);
        const candidateNames = sameLastScouts.map((c) => c.displayName);
        ambiguousNotes.push({
          token: candidateToken,
          candidates: candidateNames,
          candidateScouts: sameLastScouts,
          note: `Ambiguous "${candidateToken}": surname matches ${candidateNames.length} attending scout${candidateNames.length > 1 ? 's' : ''} (${candidateNames.join(', ')}). Driver clarification needed.`,
          textIndex: tokenIdx,
        });
      }
    }
  }

  // -------------------------------------------------------------
  // PASS 6: Non-Attending Troop Roster Members (Fallback for drivers claiming roster members not registered on event)
  // E.g. Jordan Baker claiming "Chris & Alina" or Dan Miller claiming "Lucy and Madeline" (Maddy Miller)
  // -------------------------------------------------------------
  for (const sc of rosterScoutEntries) {
    if (sc.first === driverFirst && sc.last === driverLast) continue;
    if (matchedScoutOriginals.has(sc.originalName)) continue;

    const isFamily = isDriverFamilyScout(sc);
    let matched = false;
    let idx = 999;

    const firstTokens = [sc.first, ...(NICKNAMES[sc.first] || [])];
    const availableFirst = firstTokens.find((tok) => tok && isTokenAvailable(tok));

    if (isTokenAvailable(sc.last) && availableFirst) {
      matched = true;
      recordConsumedToken(sc.last);
      recordConsumedToken(availableFirst);
      idx = findTokenPosition(`${availableFirst} ${sc.last}`);
      if (idx === 999) idx = findTokenPosition(availableFirst);
    } else if (isFamily && availableFirst) {
      matched = true;
      recordConsumedToken(availableFirst);
      idx = findTokenPosition(availableFirst);
    }

    if (matched) {
      matchedScoutOriginals.add(sc.originalName);
      matchedScouts.push({
        name: sc.displayName,
        originalName: sc.originalName,
        status: 'confirmed',
        notAttending: true,
        note: 'Troop member (not registered on event)',
        textIndex: idx,
      });
    }
  }

  for (const ad of rosterAdultEntries) {
    if (ad.first === driverFirst && ad.last === driverLast) continue;
    if (matchedAdultNames.has(ad.displayName) || matchedScoutOriginals.has(ad.originalName)) continue;

    const isFamily = ad.last && ad.last === driverLast;
    let matched = false;
    let idx = 999;

    const firstTokens = [ad.first, ...(NICKNAMES[ad.first] || [])];
    const availableFirst = firstTokens.find((tok) => tok && isTokenAvailable(tok));

    if (isTokenAvailable(ad.last) && availableFirst) {
      matched = true;
      recordConsumedToken(ad.last);
      recordConsumedToken(availableFirst);
      idx = findTokenPosition(`${availableFirst} ${ad.last}`);
      if (idx === 999) idx = findTokenPosition(availableFirst);
    } else if (isFamily && availableFirst) {
      matched = true;
      recordConsumedToken(availableFirst);
      idx = findTokenPosition(availableFirst);
    }

    if (matched) {
      matchedAdultNames.add(ad.displayName);
      matchedAdults.push(ad.displayName);
      matchedAdultObjects.push({
        name: ad.displayName,
        notAttending: true,
        textIndex: idx,
      });
    }
  }

  // Sort matched attendees by textIndex to strictly preserve the original comment order
  matchedScouts.sort((a, b) => (a.textIndex ?? 999) - (b.textIndex ?? 999));
  matchedAdults.sort((a, b) => {
    const aObj = matchedAdultObjects.find((o) => o.name === a);
    const bObj = matchedAdultObjects.find((o) => o.name === b);
    return ((aObj && aObj.textIndex) ?? 999) - ((bObj && bObj.textIndex) ?? 999);
  });
  ambiguousNotes.sort((a, b) => (a.textIndex ?? 999) - (b.textIndex ?? 999));

  // Unified list of all claimed riders in comment order
  const matchedRiders = [
    ...matchedScouts.map((s) => {
      const entry = nameDictionary ? (nameDictionary.get(s.originalName) || nameDictionary.get(s.name) || nameDictionary.get((s.name || '').toLowerCase())) : null;
      return {
        name: s.name,
        originalName: s.originalName,
        type: 'scout',
        status: s.status,
        notAttending: Boolean(s.notAttending),
        textIndex: s.textIndex ?? 999,
        compactName: entry ? entry.compactName : (s.displayName || s.name),
        displayName: entry ? entry.displayName : (s.displayName || s.name),
        tokens: entry ? entry.tokens : [s.name],
      };
    }),
    ...matchedAdultObjects.map((a) => {
      const entry = nameDictionary ? (nameDictionary.get(a.name) || nameDictionary.get((a.name || '').toLowerCase())) : null;
      return {
        name: a.name,
        type: 'adult',
        notAttending: Boolean(a.notAttending),
        textIndex: a.textIndex ?? 999,
        compactName: entry ? entry.compactName : a.name,
        displayName: entry ? entry.displayName : a.name,
        tokens: entry ? entry.tokens : [a.name],
      };
    }),
    ...ambiguousNotes.map((an) => ({
      name: `⚠️ Ambiguous: "${an.token}"`,
      type: 'ambiguous',
      token: an.token,
      candidates: an.candidates,
      note: an.note,
      textIndex: an.textIndex ?? 999,
      compactName: an.token,
      displayName: an.token,
      tokens: [an.token],
    })),
  ].sort((a, b) => a.textIndex - b.textIndex);

  return { matchedScouts, matchedAdults, ambiguousNotes, matchedRiders };
}

function toTwhDrivingDirection(val) {
  const s = String(val || '').trim();
  if (!s || /^not\s*driving$/i.test(s)) return '';
  if (/^to(\s*only)?$/i.test(s)) return 'To';
  if (/^from(\s*only)?$/i.test(s)) return 'From';
  if (/^(both|to\s*(and|&|\/)\s*from)$/i.test(s)) return 'Both';
  return s;
}

function getDrivingLegFlags(val) {
  const s = String(val || '').trim();
  if (/^not\s*driving$/i.test(s)) return { drivesTo: false, drivesFrom: false };
  if (/^to(\s*only)?$/i.test(s)) return { drivesTo: true, drivesFrom: false };
  if (/^from(\s*only)?$/i.test(s)) return { drivesTo: false, drivesFrom: true };
  return { drivesTo: true, drivesFrom: true };
}

function parseDriverComments(drivers, scouts, adults, rosterMembers = [], existingNameDictionary = null) {
  const nameDictionary = existingNameDictionary || buildNameDictionary([
    ...(rosterMembers || []),
    ...(scouts || []),
    ...(adults || []),
    ...(drivers || []),
  ]);
  const scoutEntries = scouts.map((s) => {
    const parts = s.name.split(',').map((p) => p.trim());
    const first = parts.length > 1 ? parts[1].split(' ')[0] : parts[0].split(' ')[0];
    const last = parts.length > 1 ? parts[0] : '';
    const full = parts.length > 1 ? `${parts[1]} ${parts[0]}` : s.name;
    return {
      originalName: s.name,
      displayName: full,
      first: first.toLowerCase(),
      last: last.toLowerCase(),
    };
  });

  // Track first-name frequency to detect collisions
  const firstNameFrequency = new Map();
  scoutEntries.forEach((sc) => {
    const list = firstNameFrequency.get(sc.first) || [];
    list.push(sc);
    firstNameFrequency.set(sc.first, list);
  });

  const adultEntries = adults.map((a) => {
    const parts = a.name.split(',').map((p) => p.trim());
    const first = parts.length > 1 ? parts[1].split(' ')[0] : parts[0].split(' ')[0];
    const last = parts.length > 1 ? parts[0] : '';
    const full = parts.length > 1 ? `${parts[1]} ${parts[0]}` : a.name;
    return {
      originalName: a.name,
      displayName: full,
      first: first.toLowerCase(),
      last: last.toLowerCase(),
    };
  });

  const rosterScoutEntries = [];
  const rosterAdultEntries = [];
  (rosterMembers || []).forEach((m) => {
    const mName = m.name || '';
    const parts = mName.split(',').map((p) => p.trim());
    const first = parts.length > 1 ? parts[1].split(' ')[0] : parts[0].split(' ')[0];
    const last = parts.length > 1 ? parts[0] : '';
    const full = parts.length > 1 ? `${parts[1]} ${parts[0]}` : mName;
    const entry = {
      originalName: mName,
      displayName: full,
      first: first.toLowerCase(),
      last: last.toLowerCase(),
      patrol: m.patrol || '',
    };
    if (m.isAdult) {
      rosterAdultEntries.push(entry);
    } else {
      rosterScoutEntries.push(entry);
    }
  });

  const scoutRideMap = new Map();
  const scoutAmbiguousMentions = new Map();
  const claimedAdultsSet = new Set();
  const allClarifications = [];
  const scoutDriversTo = new Map();   // originalName -> array of driver names
  const scoutDriversFrom = new Map(); // originalName -> array of driver names

  const enrichedDrivers = drivers.map((d) => {
    const comment = (d.comment || '').trim();
    // TWH seats represent total seatbelts; available passenger seats is 1 less (excluding driver)
    const passengerCapacity = d.seats > 0 ? Math.max(0, d.seats - 1) : 0;

    if (!comment) {
      const isAttending = d.attending === 'Y';
      const { drivesTo, drivesFrom } = getDrivingLegFlags(d.drivingToFrom);
      const toSeats = drivesTo ? passengerCapacity : 0;
      const fromSeats = drivesFrom ? passengerCapacity : 0;
      return {
        ...d,
        claimedScouts: [],
        claimedAdults: [],
        claimedScoutsTo: [],
        claimedScoutsFrom: [],
        claimedAdultsTo: [],
        claimedAdultsFrom: [],
        toSeats,
        fromSeats,
        openSeatsTo: isAttending ? toSeats : 0,
        openSeatsFrom: isAttending ? fromSeats : 0,
        ambiguousNotes: [],
        openSeats: isAttending ? passengerCapacity : 0,
        explicitOpenNote: '',
        cleanNote: '',
      };
    }

    const dParts = d.name.split(',').map((p) => p.trim());
    const driverFirst = (dParts.length > 1 ? dParts[1].split(' ')[0] : dParts[0].split(' ')[0]).toLowerCase();
    const driverLast = (dParts.length > 1 ? dParts[0] : '').toLowerCase();
    let driverRelatedScouts = d.relatedScouts || [];
    if (driverRelatedScouts.length === 0 && rosterMembers && rosterMembers.length > 0) {
      const dVars = getNameVariations(d.name).map((v) => v.toLowerCase());
      for (const rm of rosterMembers) {
        if (!rm.isAdult && rm.parentNames) {
          const pNames = rm.parentNames.toLowerCase();
          if (dVars.some((v) => pNames.includes(v))) {
            driverRelatedScouts.push({
              name: rm.name,
              displayName: rm.displayName || rm.name,
              originalName: rm.originalName || rm.name,
            });
          }
        }
      }
    }

    // Check if the comment follows structured discrete TO/FROM/Both notation (must have colon)
    const hasDiscrete = /(?:(?:TO|FROM|Both)(?:\s*only)?(?:\s*\([^)]*\))?\s*:)/i.test(comment);

    let matchedScouts = [];
    let matchedAdults = [];
    let claimedScoutsTo = [];
    let claimedScoutsFrom = [];
    let claimedAdultsTo = [];
    let claimedAdultsFrom = [];
    let claimedRidersTo = [];
    let claimedRidersFrom = [];
    let toSeats = passengerCapacity;
    let fromSeats = passengerCapacity;
    let ambiguousNotes = [];
    let cleanNote = '';

    if (hasDiscrete) {
      // Discrete parser: Both (...): ... TO (...): ... FROM (...): ...
      let bothText = '';
      let toText = '';
      let fromText = '';

      // Check for prefix note before Both/TO/FROM (e.g. "Returning sunday evening.")
      const prefixMatch = comment.match(/^([^]*?)(?=(?:Both|TO|FROM)(?:\s*only)?(?:\s*\([^)]*\))?\s*:)/i);
      if (prefixMatch && prefixMatch[1] && prefixMatch[1].trim()) {
        cleanNote = prefixMatch[1].trim().replace(/[.,;]+$/, '').trim();
      }

      const bothBlockMatch = comment.match(/Both(?:\s*only)?(?:\s*\(([^)]*)\))?\s*:\s*([^]*?)(?=(?:TO|FROM)(?:\s*only)?(?:\s*\([^)]*\))?\s*:|$)/i);
      if (bothBlockMatch) {
        if (bothBlockMatch[1]) {
          const numMatch = bothBlockMatch[1].match(/(\d+)/);
          if (numMatch) {
            toSeats = parseInt(numMatch[1], 10);
            fromSeats = toSeats;
          }
        }
        const rawBoth = (bothBlockMatch[2] || '').trim();
        bothText = rawBoth;
        const dotSplit = rawBoth.match(/^(.*?\.)\s+([^.]*.*)$/);
        if (dotSplit) {
          const testMatch = matchAttendeesInText(dotSplit[2], driverFirst, driverLast, scoutEntries, adultEntries, firstNameFrequency, rosterScoutEntries, rosterAdultEntries, nameDictionary, driverRelatedScouts);
          if (testMatch.matchedScouts.length === 0 && testMatch.matchedAdults.length === 0 && testMatch.ambiguousNotes.length === 0) {
            if (!cleanNote) cleanNote = dotSplit[2].trim();
            else cleanNote = `${cleanNote}. ${dotSplit[2].trim()}`;
          }
        }
      }

      const fromBlockMatch = comment.match(/FROM(?:\s*only)?(?:\s*\(([^)]*)\))?\s*:\s*([^]*?)$/i);
      if (fromBlockMatch) {
        if (fromBlockMatch[1]) {
          const numMatch = fromBlockMatch[1].match(/(\d+)/);
          if (numMatch) fromSeats = parseInt(numMatch[1], 10);
        }
        const rawFrom = (fromBlockMatch[2] || '').trim();
        fromText = rawFrom;
        const dotSplit = rawFrom.match(/^(.*?\.)\s+([^.]*.*)$/);
        if (dotSplit) {
          const testMatch = matchAttendeesInText(dotSplit[2], driverFirst, driverLast, scoutEntries, adultEntries, firstNameFrequency, rosterScoutEntries, rosterAdultEntries, nameDictionary, driverRelatedScouts);
          if (testMatch.matchedScouts.length === 0 && testMatch.matchedAdults.length === 0 && testMatch.ambiguousNotes.length === 0) {
            cleanNote = cleanNote ? `${cleanNote}. ${dotSplit[2].trim()}` : dotSplit[2].trim();
          }
        }
      }

      const toBlockMatch = comment.match(/TO(?:\s*only)?(?:\s*\(([^)]*)\))?\s*:\s*([^]*?)(?=(?:FROM(?:\s*only)?(?:\s*\([^)]*\))?\s*:|$))/i);
      if (toBlockMatch) {
        if (toBlockMatch[1]) {
          const numMatch = toBlockMatch[1].match(/(\d+)/);
          if (numMatch) toSeats = parseInt(numMatch[1], 10);
        }
        const rawTo = (toBlockMatch[2] || '').trim();
        toText = rawTo;
        if (!fromBlockMatch) {
          const dotSplit = rawTo.match(/^(.*?\.)\s+([^.]*.*)$/);
          if (dotSplit) {
            const testMatch = matchAttendeesInText(dotSplit[2], driverFirst, driverLast, scoutEntries, adultEntries, firstNameFrequency, rosterScoutEntries, rosterAdultEntries, nameDictionary, driverRelatedScouts);
            if (testMatch.matchedScouts.length === 0 && testMatch.matchedAdults.length === 0 && testMatch.ambiguousNotes.length === 0) {
              cleanNote = cleanNote ? `${cleanNote}. ${dotSplit[2].trim()}` : dotSplit[2].trim();
            }
          }
        }
      }

      if (/^open\.?$/i.test(bothText.trim())) bothText = '';
      if (/^open\.?$/i.test(toText.trim())) toText = '';
      if (/^open\.?$/i.test(fromText.trim())) fromText = '';
      bothText = bothText.replace(/^taking\s+/i, '');
      toText = toText.replace(/^taking\s+/i, '');
      fromText = fromText.replace(/^taking\s+/i, '');

      const fullToText = [bothText, toText].filter(Boolean).join(', ');
      const fullFromText = [bothText, fromText].filter(Boolean).join(', ');

      const toMatch = matchAttendeesInText(fullToText, driverFirst, driverLast, scoutEntries, adultEntries, firstNameFrequency, rosterScoutEntries, rosterAdultEntries, nameDictionary, driverRelatedScouts);
      const fromMatch = matchAttendeesInText(fullFromText, driverFirst, driverLast, scoutEntries, adultEntries, firstNameFrequency, rosterScoutEntries, rosterAdultEntries, nameDictionary, driverRelatedScouts);

      claimedScoutsTo = toMatch.matchedScouts;
      claimedAdultsTo = toMatch.matchedAdults;
      claimedScoutsFrom = fromMatch.matchedScouts;
      claimedAdultsFrom = fromMatch.matchedAdults;
      claimedRidersTo = toMatch.matchedRiders || [];
      claimedRidersFrom = fromMatch.matchedRiders || [];

      // Register TO scouts in scoutRideMap
      claimedScoutsTo.forEach((sc) => {
        const cur = scoutRideMap.get(sc.originalName) || { driverNameTo: null, driverNameFrom: null, statusTo: null, statusFrom: null };
        cur.driverNameTo = d.name;
        cur.statusTo = sc.status;
        scoutRideMap.set(sc.originalName, cur);

        const list = scoutDriversTo.get(sc.originalName) || [];
        if (!list.includes(d.name)) list.push(d.name);
        scoutDriversTo.set(sc.originalName, list);
      });

      // Register FROM scouts in scoutRideMap
      claimedScoutsFrom.forEach((sc) => {
        const cur = scoutRideMap.get(sc.originalName) || { driverNameTo: null, driverNameFrom: null, statusTo: null, statusFrom: null };
        cur.driverNameFrom = d.name;
        cur.statusFrom = sc.status;
        scoutRideMap.set(sc.originalName, cur);

        const list = scoutDriversFrom.get(sc.originalName) || [];
        if (!list.includes(d.name)) list.push(d.name);
        scoutDriversFrom.set(sc.originalName, list);
      });

      // Combine matched scouts & adults for backwards-compatible arrays
      const scoutNameSet = new Set();
      [...claimedScoutsTo, ...claimedScoutsFrom].forEach((sc) => {
        if (!scoutNameSet.has(sc.name)) {
          scoutNameSet.add(sc.name);
          matchedScouts.push(sc);
        }
      });

      const adultNameSet = new Set();
      [...claimedAdultsTo, ...claimedAdultsFrom].forEach((ad) => {
        if (!adultNameSet.has(ad)) {
          adultNameSet.add(ad);
          matchedAdults.push(ad);
          claimedAdultsSet.add(ad);
        }
      });

      const seenAmbTokens = new Set();
      ambiguousNotes = [];
      [...toMatch.ambiguousNotes, ...fromMatch.ambiguousNotes].forEach((amb) => {
        if (!seenAmbTokens.has(amb.token)) {
          seenAmbTokens.add(amb.token);
          ambiguousNotes.push(amb);
        }
      });

      ambiguousNotes.forEach((amb) => {
        allClarifications.push({
          driverName: d.name,
          token: amb.token,
          candidates: amb.candidates,
          note: amb.note,
        });
        (amb.candidateScouts || []).forEach((c) => {
          const mentions = scoutAmbiguousMentions.get(c.originalName) || [];
          mentions.push(d.name);
          scoutAmbiguousMentions.set(c.originalName, mentions);
        });
      });
    } else {
      // Standard / unified parser
      const match = matchAttendeesInText(comment, driverFirst, driverLast, scoutEntries, adultEntries, firstNameFrequency, rosterScoutEntries, rosterAdultEntries, nameDictionary, driverRelatedScouts);
      matchedScouts = match.matchedScouts;
      matchedAdults = match.matchedAdults;
      ambiguousNotes = match.ambiguousNotes;

      // Extract clean note if comment starts with "Taking: ... ." or "Both (...): ... ."
      const takingMatch = comment.match(/^(?:Taking|Both(?:\s*\(\d+\))?):\s*([^.]+)\.?(.*)$/i);
      if (takingMatch) {
        cleanNote = (takingMatch[2] || '').trim();
      } else {
        // Strip matched rider names, driver name/surname, and boilerplate words to extract clean driver notes
        const riderWords = new Set();
        matchedScouts.forEach((sc) => {
          const scName = (typeof sc === 'string' ? sc : (sc.name || sc.displayName || '')).toLowerCase();
          scName.replace(/[^a-z0-9]/g, ' ').split(/\s+/).filter(Boolean).forEach((w) => {
            riderWords.add(w);
            (NICKNAMES[w] || []).forEach((n) => riderWords.add(n));
          });
          if (sc.originalName) {
            sc.originalName.toLowerCase().replace(/[^a-z0-9]/g, ' ').split(/\s+/).filter(Boolean).forEach((w) => {
              riderWords.add(w);
              (NICKNAMES[w] || []).forEach((n) => riderWords.add(n));
            });
          }
        });
        matchedAdults.forEach((ad) => {
          const adName = (typeof ad === 'string' ? ad : (ad.name || ad.displayName || '')).toLowerCase();
          adName.replace(/[^a-z0-9]/g, ' ').split(/\s+/).filter(Boolean).forEach((w) => {
            riderWords.add(w);
            (NICKNAMES[w] || []).forEach((n) => riderWords.add(n));
          });
        });

        // Add driver's own name components so driver full name or surname is never treated as a special instruction
        if (driverFirst) {
          riderWords.add(driverFirst);
          (NICKNAMES[driverFirst] || []).forEach((n) => riderWords.add(n));
        }
        if (driverLast) {
          riderWords.add(driverLast);
        }
        if (d.name) {
          d.name.toLowerCase().replace(/[^a-z0-9]/g, ' ').split(/\s+/).filter(Boolean).forEach((w) => riderWords.add(w));
        }

        const boilerplate = new Set([
          'to', 'from', 'taking', 'takes', 'take', 'driving', 'drives', 'drive', 'with', 'and', 'seats',
          'seat', 'room', 'space', 'more', 'spots', 'spot', 'both', 'ways', 'way', 'only',
          'car', 'rides', 'ride', 'riding', 'for', 'scouts', 'scout', 'open', 'myself', 'self',
          'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
          'available', 'avaliable', 'return', 'trip', 'inbound', 'outbound', 'none', 'full', 'no',
          'driver', 'me', 'i', 'mom', 'dad', 'parent', 'chaperone', 'kids', 'kid', 'son', 'sons',
          'daughter', 'daughters', 'child', 'children', 'family', 'his', 'her', 'my', 'our', 'their',
        ]);

        function isFuzzyNameMatch(word, target) {
          if (!word || !target || word.length < 4 || target.length < 4) return false;
          if (word === target) return true;
          // Levenshtein distance 1 for typo tolerance (e.g. christana vs christina)
          if (Math.abs(word.length - target.length) > 1) return false;
          let diffs = 0;
          let i = 0, j = 0;
          while (i < word.length && j < target.length) {
            if (word[i] !== target[j]) {
              diffs++;
              if (diffs > 1) return false;
              if (word.length > target.length) i++;
              else if (target.length > word.length) j++;
              else { i++; j++; }
            } else {
              i++; j++;
            }
          }
          return true;
        }

        const sentences = comment.split(/(?<=[.!?])\s+/);
        const nonRiderSentences = [];
        for (const s of sentences) {
          const sNorm = s.toLowerCase().replace(/[^a-z0-9]/g, ' ');
          const words = sNorm.split(/\s+/).filter((w) => w.length > 2);
          const meaningfulWords = words.filter((w) => {
            if (boilerplate.has(w) || riderWords.has(w)) return false;
            if (driverFirst && isFuzzyNameMatch(w, driverFirst)) return false;
            if (driverLast && isFuzzyNameMatch(w, driverLast)) return false;
            return true;
          });
          if (meaningfulWords.length > 0) {
            nonRiderSentences.push(s.trim());
          }
        }
        cleanNote = nonRiderSentences.join(' ').replace(/^[.\s,;:]+|[.\s,;:]+$/g, '').trim();
      }

      const { drivesTo, drivesFrom } = getDrivingLegFlags(d.drivingToFrom);

      const bothSeatsMatch = comment.match(/^Both\s*\((?:(\d+)(?:\s*seats?)?)?\)/i);
      const effectiveCap = (bothSeatsMatch && bothSeatsMatch[1]) ? parseInt(bothSeatsMatch[1], 10) : passengerCapacity;
      toSeats = drivesTo ? effectiveCap : 0;
      fromSeats = drivesFrom ? effectiveCap : 0;

      claimedScoutsTo = drivesTo ? matchedScouts : [];
      claimedScoutsFrom = drivesFrom ? matchedScouts : [];
      claimedAdultsTo = drivesTo ? matchedAdults : [];
      claimedAdultsFrom = drivesFrom ? matchedAdults : [];
      claimedRidersTo = drivesTo ? (match.matchedRiders || []) : [];
      claimedRidersFrom = drivesFrom ? (match.matchedRiders || []) : [];

      matchedScouts.forEach((sc) => {
        const cur = scoutRideMap.get(sc.originalName) || { driverNameTo: null, driverNameFrom: null, statusTo: null, statusFrom: null };
        if (drivesTo) {
          cur.driverNameTo = d.name;
          cur.statusTo = sc.status;
          const list = scoutDriversTo.get(sc.originalName) || [];
          if (!list.includes(d.name)) list.push(d.name);
          scoutDriversTo.set(sc.originalName, list);
        }
        if (drivesFrom) {
          cur.driverNameFrom = d.name;
          cur.statusFrom = sc.status;
          const list = scoutDriversFrom.get(sc.originalName) || [];
          if (!list.includes(d.name)) list.push(d.name);
          scoutDriversFrom.set(sc.originalName, list);
        }
        scoutRideMap.set(sc.originalName, cur);
      });

      matchedAdults.forEach((ad) => claimedAdultsSet.add(ad));

      ambiguousNotes.forEach((amb) => {
        allClarifications.push({
          driverName: d.name,
          token: amb.token,
          candidates: amb.candidates,
          note: amb.note,
        });
        (amb.candidateScouts || []).forEach((c) => {
          const mentions = scoutAmbiguousMentions.get(c.originalName) || [];
          mentions.push(d.name);
          scoutAmbiguousMentions.set(c.originalName, mentions);
        });
      });
    }

    // Explicit open seats note check
    let explicitOpen = null;
    let explicitOpenNote = '';
    const openMatch = comment.match(/(?:and\s+)?(\d+)\s+(?:more|open|spots|extra|available|avaliable)/i)
      || comment.match(/(?:room|space)\s+for\s+(\d+)/i)
      || comment.match(/(\d+)\s+open\s+seats?/i)
      || comment.match(/(\d+)\s+seats?\s+(?:open|available|avaliable)/i);
    if (openMatch) {
      explicitOpen = parseInt(openMatch[1], 10);
      explicitOpenNote = openMatch[0];
    }

    const openSeatsTo = Math.max(0, toSeats - (claimedScoutsTo.length + claimedAdultsTo.length));
    const openSeatsFrom = Math.max(0, fromSeats - (claimedScoutsFrom.length + claimedAdultsFrom.length));
    const totalFilled = matchedScouts.length + matchedAdults.length + ambiguousNotes.length;
    const openSeats = explicitOpen !== null ? explicitOpen : Math.max(0, passengerCapacity - totalFilled);

    return {
      ...d,
      claimedScouts: matchedScouts,
      claimedAdults: matchedAdults,
      claimedScoutsTo,
      claimedScoutsFrom,
      claimedAdultsTo,
      claimedAdultsFrom,
      claimedRidersTo,
      claimedRidersFrom,
      claimedRiders: [...claimedRidersTo, ...claimedRidersFrom],
      toSeats,
      fromSeats,
      openSeatsTo: d.attending === 'Y' ? openSeatsTo : 0,
      openSeatsFrom: d.attending === 'Y' ? openSeatsFrom : 0,
      ambiguousNotes,
      openSeats: d.attending === 'Y' ? openSeats : 0,
      explicitOpenNote,
      cleanNote,
    };
  });

  const duplicateClaimsMap = new Map();
  scoutDriversTo.forEach((driversList, origName) => {
    if (driversList.length > 1) {
      const cur = duplicateClaimsMap.get(origName) || { scoutName: origName, driversTo: [], driversFrom: [] };
      cur.driversTo = driversList;
      duplicateClaimsMap.set(origName, cur);
    }
  });
  scoutDriversFrom.forEach((driversList, origName) => {
    if (driversList.length > 1) {
      const cur = duplicateClaimsMap.get(origName) || { scoutName: origName, driversTo: [], driversFrom: [] };
      cur.driversFrom = driversList;
      duplicateClaimsMap.set(origName, cur);
    }
  });

  const duplicateRiderClaims = Array.from(duplicateClaimsMap.values()).map((item) => {
    const isBoth = item.driversTo.length > 1 && item.driversFrom.length > 1;
    const direction = isBoth ? 'Both' : (item.driversTo.length > 1 ? 'TO' : 'FROM');
    const allDrivers = Array.from(new Set([...item.driversTo, ...item.driversFrom]));
    return {
      scoutName: item.scoutName,
      direction,
      drivers: allDrivers,
      driversTo: item.driversTo,
      driversFrom: item.driversFrom,
    };
  });

  const baseScoutOriginalNames = new Set(scouts.map((s) => s.name));
  const nonAttendingRosterScouts = [];

  scoutRideMap.forEach((rideInfo, scName) => {
    if (!baseScoutOriginalNames.has(scName)) {
      const rosterEntry = rosterScoutEntries.find((r) => r.originalName === scName);
      nonAttendingRosterScouts.push({
        name: scName,
        patrol: rosterEntry ? rosterEntry.patrol : '',
        comment: '',
        permissionGiven: '',
        medicalNeeded: '',
        bsaRegistered: 'Current',
        attending: 'N',
      });
    }
  });

  const allScoutsForEnrichment = [...scouts, ...nonAttendingRosterScouts];

  const enrichedScouts = allScoutsForEnrichment.map((s) => {
    const rideInfo = scoutRideMap.get(s.name);
    const ambiguousDrivers = scoutAmbiguousMentions.get(s.name);
    const driversToList = scoutDriversTo.get(s.name) || [];
    const driversFromList = scoutDriversFrom.get(s.name) || [];
    const isDuplicate = driversToList.length > 1 || driversFromList.length > 1;

    let rideStatus = 'unassigned';
    let assignedDriver = null;
    let assignedDriverTo = null;
    let assignedDriverFrom = null;
    let rideDirection = 'None';
    let rideNote = s.attending === 'N' ? 'Not Attending' : '';

    if (rideInfo) {
      assignedDriverTo = driversToList.join(' and ') || rideInfo.driverNameTo;
      assignedDriverFrom = driversFromList.join(' and ') || rideInfo.driverNameFrom;

      if (assignedDriverTo && assignedDriverFrom) {
        rideDirection = 'Both';
        rideStatus = isDuplicate ? 'duplicate' : (rideInfo.statusTo || rideInfo.statusFrom || 'confirmed');
        assignedDriver = assignedDriverTo === assignedDriverFrom
          ? assignedDriverTo
          : `${assignedDriverTo} / ${assignedDriverFrom}`;
      } else if (assignedDriverTo) {
        rideDirection = 'To';
        rideStatus = isDuplicate ? 'duplicate' : (rideInfo.statusTo || 'confirmed');
        assignedDriver = assignedDriverTo;
      } else if (assignedDriverFrom) {
        rideDirection = 'From';
        rideStatus = isDuplicate ? 'duplicate' : (rideInfo.statusFrom || 'confirmed');
        assignedDriver = assignedDriverFrom;
      }
    } else if (ambiguousDrivers && ambiguousDrivers.length > 0) {
      rideStatus = 'ambiguous';
      rideNote = `Mentioned without last name by ${ambiguousDrivers.join(', ')}`;
    }

    const nameEntry = nameDictionary ? (nameDictionary.get(s.name) || nameDictionary.get((s.name || '').toLowerCase())) : null;

    return {
      ...s,
      compactName: nameEntry ? nameEntry.compactName : s.name,
      displayName: nameEntry ? nameEntry.displayName : (s.displayName || s.name),
      assignedDriver,
      assignedDriverTo,
      assignedDriverFrom,
      rideDirection,
      rideStatus,
      rideNote,
      isDuplicate,
      duplicateDriversTo: driversToList.length > 1 ? driversToList : [],
      duplicateDriversFrom: driversFromList.length > 1 ? driversFromList : [],
    };
  });

  const assignedAttendingScoutsCount = Array.from(scoutRideMap.keys()).filter((name) => baseScoutOriginalNames.has(name)).length;

  return {
    enrichedDrivers,
    enrichedScouts,
    adultRidersCount: claimedAdultsSet.size,
    assignedScoutsCount: assignedAttendingScoutsCount,
    clarificationsNeeded: allClarifications,
    duplicateRiderClaims,
    nameMap: nameDictionary ? nameDictionary.toPlainObject() : {},
    nameDictionary,
  };
}

async function fetchEventSectionCsvWithStatus({ client, loginUrl, rootUrl, eventId, sectionId }) {
  const url = new URL(
    `/FormReport.aspx?Menu_Item_ID=45931&Form_ID=259&ID=${eventId}&Stack=2&SectionID=${sectionId}&ReportFormat=CSV`,
    loginUrl,
  ).toString();

  try {
    const res = await client.get(url, {
      responseType: 'buffer',
      headers: { Referer: `${rootUrl}/Index.htm` },
      timeout: { request: 15000 },
    });

    const ctype = String(res.headers['content-type'] || '').toLowerCase();
    if (res.statusCode >= 200 && res.statusCode < 300 && !ctype.includes('text/html')) {
      return { text: res.body.toString('utf8'), authExpired: false };
    }
    return { text: '', authExpired: ctype.includes('text/html') || res.statusCode === 302 || res.statusCode === 401 || res.statusCode === 403 };
  } catch {
    return { text: '', authExpired: true };
  }
}

async function fetchEventSectionCsv(opts) {
  const res = await fetchEventSectionCsvWithStatus(opts);
  return res.text;
}

async function fetchEventCarpoolDetails({
  eventId,
  forceRefresh = false,
  forceAll = false,
  skipTraining = false,
  includeDetails = !skipTraining,
  prefetchedEventState = undefined,
  prefetchedAppSettings = undefined,
}) {
  if (!eventId) {
    throw new Error('Event ID is required.');
  }

  const evKey = String(eventId);
  const cachedEv = (Array.isArray(cache.events) ? cache.events : []).find((e) => String(e.id) === evKey);
  const knownTitle = cachedEv?.title || '';
  const trainingAlreadyFresh = Boolean(
    cache.adultTrainingMap && Date.now() - cache.adultTrainingTimestamp < cache.adultTrainingTtlMs,
  );

  // Short-lived in-memory cache so opening All Cars after Home/Events load or Coordinator edits avoids re-scraping TWH
  const cachedEntry = !forceRefresh ? cache.carpoolByEventId.get(evKey) : null;
  const cacheValid = Boolean(
    cachedEntry?.data
    && Array.isArray(cachedEntry.data.drivers)
    && cachedEntry.timestamp
    && cache.carpoolTtlMs > 0
    && (Date.now() - cachedEntry.timestamp < cache.carpoolTtlMs),
  );
  if (cacheValid && (skipTraining || cachedEntry.hasTraining)) {
    if (!includeDetails || cachedEntry.hasDetails) {
      return cachedEntry.data;
    }
    const twhDetails = await fetchEventTwhDetails({
      eventId: evKey,
      forceRefresh: false,
      eventTitle: cachedEntry.data.meta?.title || knownTitle,
    }).catch(() => null);
    const upgraded = { ...cachedEntry.data, twhDetails };
    if (upgraded.meta && (!upgraded.meta.title || upgraded.meta.title === `Event #${evKey}`) && twhDetails?.title) {
      upgraded.meta = {
        ...upgraded.meta,
        title: twhDetails.title,
        eventType: (upgraded.meta.eventType && upgraded.meta.eventType !== 'Troop Event') ? upgraded.meta.eventType : (twhDetails.eventType || upgraded.meta.eventType),
        location: upgraded.meta.location || twhDetails.locationLabel || '',
        start: upgraded.meta.start || twhDetails.start || '',
        end: upgraded.meta.end || twhDetails.end || '',
      };
    }
    cache.carpoolByEventId.set(evKey, {
      data: upgraded,
      timestamp: cachedEntry.timestamp,
      hasTraining: cachedEntry.hasTraining,
      hasDetails: true,
    });
    return upgraded;
  }

  const inFlightKey = `${evKey}:${skipTraining ? 'notrain' : 'train'}:${includeDetails ? 'full' : 'lite'}`;
  if (activeCarpoolPromises.has(inFlightKey)) {
    return activeCarpoolPromises.get(inFlightKey);
  }
  if (!includeDetails && activeCarpoolPromises.has(`${evKey}:train:full`)) {
    return activeCarpoolPromises.get(`${evKey}:train:full`);
  }
  if (skipTraining && activeCarpoolPromises.has(`${evKey}:train:${includeDetails ? 'full' : 'lite'}`)) {
    return activeCarpoolPromises.get(`${evKey}:train:${includeDetails ? 'full' : 'lite'}`);
  }
  if (skipTraining && !includeDetails && activeCarpoolPromises.has(`${evKey}:notrain:full`)) {
    return activeCarpoolPromises.get(`${evKey}:notrain:full`);
  }

  const fetchPromise = (async () => {
    const config = getTroopWebHostConfig();
    const session = await authenticateTroopWebHost(config);
    const { client, loginUrl, rootUrl } = session;

    // Fetch drivers (38199), adults (730), scouts (967), member profiles, event state, training, and optionally event HTML details in parallel.
    // On normal forceRefresh=true, re-scrape the 3 live event CSVs while keeping slow rarely-changing caches
    // (2h Adult Training 46029, 15m Event Details HTML 5429/180/45925) warm unless forceAll=true is explicitly passed.
    let [driversRes, adultsRes, scoutsRes, adultTrainingMap, profilesDoc, eventState, appSettings, twhDetails] = await Promise.all([
      fetchEventSectionCsvWithStatus({ client, loginUrl, rootUrl, eventId: evKey, sectionId: 38199 }),
      fetchEventSectionCsvWithStatus({ client, loginUrl, rootUrl, eventId: evKey, sectionId: 730 }),
      fetchEventSectionCsvWithStatus({ client, loginUrl, rootUrl, eventId: evKey, sectionId: 967 }),
      skipTraining ? Promise.resolve(cache.adultTrainingMap || new Map()) : getAdultTrainingData(forceAll),
      readMemberProfiles().catch(() => ({ members: {} })),
      prefetchedEventState !== undefined
        ? Promise.resolve(prefetchedEventState)
        : storage.getEventState(evKey).catch(() => null),
      prefetchedAppSettings !== undefined
        ? Promise.resolve(prefetchedAppSettings)
        : getAppSettings().catch(() => DEFAULT_APP_SETTINGS),
      includeDetails
        ? fetchEventTwhDetails({ eventId: evKey, forceRefresh: forceAll, eventTitle: knownTitle }).catch(() => null)
        : Promise.resolve(null),
    ]);

    // Only re-authenticate if TWH actually indicated expired session (HTML login page / HTTP auth error),
    // NOT merely because an upcoming event legitimately has 0 signups yet.
    const authExpired = driversRes.authExpired || adultsRes.authExpired || scoutsRes.authExpired;
    if (authExpired) {
      invalidateTwhSession();
      const freshSession = await authenticateTroopWebHost(config, true);
      [driversRes, adultsRes, scoutsRes, adultTrainingMap, twhDetails] = await Promise.all([
        fetchEventSectionCsvWithStatus({ client: freshSession.client, loginUrl: freshSession.loginUrl, rootUrl: freshSession.rootUrl, eventId: evKey, sectionId: 38199 }),
        fetchEventSectionCsvWithStatus({ client: freshSession.client, loginUrl: freshSession.loginUrl, rootUrl: freshSession.rootUrl, eventId: evKey, sectionId: 730 }),
        fetchEventSectionCsvWithStatus({ client: freshSession.client, loginUrl: freshSession.loginUrl, rootUrl: freshSession.rootUrl, eventId: evKey, sectionId: 967 }),
        skipTraining ? Promise.resolve(cache.adultTrainingMap || new Map()) : getAdultTrainingData(true),
        includeDetails
          ? (twhDetails ? Promise.resolve(twhDetails) : fetchEventTwhDetails({ eventId: evKey, forceRefresh: true, eventTitle: knownTitle }).catch(() => null))
          : Promise.resolve(null),
      ]);
    }

    const driversCsv = driversRes.text;
    const adultsCsv = adultsRes.text;
    const scoutsCsv = scoutsRes.text;

    const rawDrivers = parseCsv(driversCsv);
    const rawAdults = parseCsv(adultsCsv);
    const rawScouts = parseCsv(scoutsCsv);

    // Get roster members map and cross-reference maps if available to enrich contact details
    let rosterSummary = null;
    let membersMap = new Map();
    let rosterMembers = [];
    let crossRefMaps = { scoutToParents: new Map(), adultToScouts: new Map() };
    try {
      const rosterData = await getRosterData(false);
      rosterSummary = rosterData.summary;
      membersMap = rosterData.summary.membersByName;
      rosterMembers = Array.isArray(rosterData.summary.members)
        ? rosterData.summary.members
        : Array.from(new Set(rosterData.summary.membersByName.values()));
      if (rosterData.summary.crossRef) {
        crossRefMaps = rosterData.summary.crossRef;
      }
    } catch {
      // Enrichment is best-effort
    }

    const adults = rawAdults.map((row) => {
      const name = row.Participant || '';
      const rosterInfo = membersMap.get(name.toLowerCase()) || resolveRosterMemberByIdentity(rosterSummary, name) || {};
      const trainingInfo = adultTrainingMap.get(name.toLowerCase()) || null;
      return {
        memberId: rosterInfo.memberId || null,
        twhMemberId: rosterInfo.twhMemberId || null,
        userId: rosterInfo.userId || null,
        name,
        leadership: row.Leadership || rosterInfo.leadership || '',
        sytStatus: row['SYT Status'] || 'None',
        stateTraining: row['State Training'] || row['State Training Status'] || evaluateStateTrainingStatus(trainingInfo),
        registered: row['BSA Registered?'] || '',
        phone: rosterInfo.phone || '',
        cellPhone: rosterInfo.cellPhone || '',
        homePhone: rosterInfo.homePhone || '',
        workPhone: rosterInfo.workPhone || '',
        email: rosterInfo.email || '',
        email2: rosterInfo.email2 || '',
        ...resolveMemberPhotoUrls(rosterInfo),
        vehicle: rosterInfo.vehicle || '',
        licensePlate: rosterInfo.licensePlate || '',
      };
    });

    const baseScouts = rawScouts.map((row) => {
      const name = row.Participant || '';
      const rosterInfo = membersMap.get(name.toLowerCase()) || resolveRosterMemberByIdentity(rosterSummary, name) || {};

      let bsaRegistered = 'No';
      const bsaEnds = rosterInfo.bsaRegistrationEnds || '';
      if (bsaEnds) {
        const endsDate = new Date(bsaEnds);
        if (!isNaN(endsDate.getTime()) && endsDate >= new Date()) {
          bsaRegistered = 'Current';
        } else if (!isNaN(endsDate.getTime())) {
          bsaRegistered = 'Expired';
        } else {
          bsaRegistered = rosterInfo.bsaId ? 'Current' : 'No';
        }
      } else if (rosterInfo.bsaId) {
        bsaRegistered = 'Current';
      }

      return {
        memberId: rosterInfo.memberId || null,
        twhMemberId: rosterInfo.twhMemberId || null,
        userId: rosterInfo.userId || null,
        name,
        patrol: row.Patrol || rosterInfo.patrol || '',
        comment: row.Comment || '',
        permissionGiven: row['Permission Given?'] || '',
        medicalNeeded: row['Medical Forms Needed'] || '',
        medicalPartA: rosterInfo.medicalPartA || '',
        medicalPartB: rosterInfo.medicalPartB || '',
        medicalPartC: rosterInfo.medicalPartC || '',
        bsaRegistered,
        bsaId: rosterInfo.bsaId || '',
        bsaRegistrationEnds: bsaEnds,
        swimTest: rosterInfo.swimLevel || row['Swim Test'] || '',
        swimDate: rosterInfo.swimDate || '',
        age: rosterInfo.age || '',
        grade: rosterInfo.grade || '',
        rank: rosterInfo.rank || '',
        parentNames: rosterInfo.parentNames || '',
        parentPhone: rosterInfo.parentPhone || '',
        emergencyContact1: rosterInfo.emergencyContact1 || '',
        emergencyContact1Phone: rosterInfo.emergencyContact1Phone || '',
        emergencyContact2: rosterInfo.emergencyContact2 || '',
        emergencyContact2Phone: rosterInfo.emergencyContact2Phone || '',
        allergies: rosterInfo.allergies || '',
        dietary: rosterInfo.dietary || '',
      };
    });

    let totalSeatsOffered = 0;
    const baseDrivers = rawDrivers.map((row) => {
      const name = row.Participant || '';
      const seats = parseInt(row.Seats, 10) || 0;
      const attending = (row['Attending?'] || '').toUpperCase() === 'Y';
      const drivingToFrom = row['Driving To / From'] || '';
      const comment = row.Comment || '';

      if (attending && seats > 0) {
        totalSeatsOffered += Math.max(0, seats - 1);
      }

      const rosterInfo = membersMap.get(name.toLowerCase()) || resolveRosterMemberByIdentity(rosterSummary, name) || {};
      const matchingAdult = adults.find((a) => a.name.toLowerCase() === name.toLowerCase());
      const trainingInfo = adultTrainingMap.get(name.toLowerCase()) || null;

      const sytStatus = row['SYT Status'] || matchingAdult?.sytStatus || 'None';
      const stateTraining = row['State Training'] || row['State Training Status'] || matchingAdult?.stateTraining || evaluateStateTrainingStatus(trainingInfo);
      const bsaRegistered = matchingAdult?.registered || 'No';
      const isCompliant = sytStatus.toLowerCase() === 'current' && stateTraining.toLowerCase() === 'current';

      const dVars = getNameVariations(name);
      let relatedScouts = [];
      for (const v of dVars) {
        const found = crossRefMaps.adultToScouts.get(v);
        if (found && found.length > 0) {
          relatedScouts = found;
          break;
        }
      }

      return {
        memberId: rosterInfo.memberId || null,
        twhMemberId: rosterInfo.twhMemberId || null,
        userId: rosterInfo.userId || null,
        name,
        attending: row['Attending?'] || 'N',
        drivingToFrom,
        seats,
        comment,
        phone: rosterInfo.phone || '',
        cellPhone: rosterInfo.cellPhone || '',
        homePhone: rosterInfo.homePhone || '',
        workPhone: rosterInfo.workPhone || '',
        email: rosterInfo.email || '',
        email2: rosterInfo.email2 || '',
        ...resolveMemberPhotoUrls(rosterInfo),
        registeredVehicle: rosterInfo.vehicle || '',
        leadership: matchingAdult?.leadership || rosterInfo.leadership || '',
        licensePlate: rosterInfo.licensePlate || '',
        driverLicense: rosterInfo.driverLicense || '',
        sytStatus,
        stateTraining,
        bsaRegistered,
        isCompliant,
        relatedScouts,
      };
    });

    const nameDictionary = buildNameDictionary([
      ...(rosterMembers || []),
      ...baseScouts,
      ...adults,
      ...baseDrivers,
    ]);

    const {
      enrichedDrivers: drivers,
      enrichedScouts: scouts,
      adultRidersCount,
      assignedScoutsCount,
      clarificationsNeeded,
      duplicateRiderClaims,
      nameMap,
    } = parseDriverComments(baseDrivers, baseScouts, adults, rosterMembers, nameDictionary);

    const totalAttendingScouts = scouts.filter((s) => s.attending !== 'N').length;
    const totalAttendingAdults = adults.length;
    const totalAttendees = totalAttendingScouts + totalAttendingAdults;
    const unassignedScoutsCount = Math.max(0, totalAttendingScouts - assignedScoutsCount);
    const totalOpenSeats = drivers
      .filter((d) => d.attending === 'Y')
      .reduce((sum, d) => sum + (d.openSeats || 0), 0);

    const nonCompliantDriversCount = drivers
      .filter((d) => !d.isCompliant).length;

    // Scout-centric seat balance: passenger seats offered vs (scouts + adult ride-alongs)
    const seatBalance = totalSeatsOffered - (totalAttendingScouts + adultRidersCount);

    // Enrich drivers with relatedScouts from official TWH cross-reference data
    for (const d of drivers) {
      const vars = getNameVariations(d.name);
      let related = [];
      for (const v of vars) {
        const found = crossRefMaps.adultToScouts.get(v);
        if (found && found.length > 0) {
          related = found;
          break;
        }
      }
      d.relatedScouts = related;
    }

    // Enrich adults with relatedScouts from official TWH cross-reference data
    for (const a of adults) {
      const vars = getNameVariations(a.name);
      let related = [];
      for (const v of vars) {
        const found = crossRefMaps.adultToScouts.get(v);
        if (found && found.length > 0) {
          related = found;
          break;
        }
      }
      a.relatedScouts = related;
    }

    // Enrich all scouts with full parent objects & contact details from official TWH cross-reference data
    for (const s of scouts) {
      const rosterInfo = membersMap.get(s.name.toLowerCase()) || {};
      const sVars = getNameVariations(s.name);

      let matchedParents = [];
      for (const v of sVars) {
        const found = crossRefMaps.scoutToParents.get(v);
        if (found && found.length > 0) {
          matchedParents = found;
          break;
        }
      }

      // Deduplicate parent contacts from official cross-reference
      const dedupedParents = [];
      for (const p of matchedParents) {
        const pRoster = resolveRosterMemberByIdentity(rosterSummary, p) || {};
        const pCell = cleanAndDedupePhones(p.cellPhone || pRoster.cellPhone || '');
        const pHome = cleanAndDedupePhones(p.homePhone || pRoster.homePhone || '');
        const pWork = cleanAndDedupePhones(p.workPhone || pRoster.workPhone || '');
        const cleanPhone = cleanAndDedupePhones(p.phone || pCell || pHome);
        const existing = dedupedParents.find((x) => areExactSamePersonName(x.name, p.name));
        if (existing) {
          existing.cellPhone = cleanAndDedupePhones(existing.cellPhone, pCell);
          existing.homePhone = cleanAndDedupePhones(existing.homePhone, pHome);
          existing.workPhone = cleanAndDedupePhones(existing.workPhone, pWork);
          existing.phone = cleanAndDedupePhones(existing.phone, cleanPhone);
          if (!existing.email && (p.email || pRoster.email)) existing.email = p.email || pRoster.email;
          if (!existing.email2 && (p.email2 || pRoster.email2)) existing.email2 = p.email2 || pRoster.email2;
          if (!existing.twhMemberId && (p.twhMemberId || pRoster.twhMemberId)) existing.twhMemberId = p.twhMemberId || pRoster.twhMemberId;
          if (!existing.memberId && (p.memberId || pRoster.memberId)) existing.memberId = p.memberId || pRoster.memberId;
        } else {
          const pPhotos = resolveMemberPhotoUrls({
            twhMemberId: p.twhMemberId || pRoster.twhMemberId,
            memberId: p.memberId || pRoster.memberId,
            name: p.name,
            isAdult: true,
          });
          dedupedParents.push({
            memberId: p.memberId || pRoster.memberId || null,
            twhMemberId: p.twhMemberId || pRoster.twhMemberId || null,
            name: p.name,
            displayName: p.displayName || toDisplayName(p.name),
            relationship: p.relationship || 'Parent',
            cellPhone: pCell,
            homePhone: pHome,
            workPhone: pWork,
            phone: cleanPhone,
            email: p.email || pRoster.email || '',
            email2: p.email2 || pRoster.email2 || '',
            ...pPhotos,
            isEmergencyContact: false,
          });
        }
      }

      // Merge external emergency contacts from scout record if not already present
      const p1 = s.emergencyContact1 || rosterInfo.emergencyContact1 || '';
      const p1Phone = cleanAndDedupePhones(s.emergencyContact1Phone || rosterInfo.emergencyContact1Phone || '');
      const p2 = s.emergencyContact2 || rosterInfo.emergencyContact2 || '';
      const p2Phone = cleanAndDedupePhones(s.emergencyContact2Phone || rosterInfo.emergencyContact2Phone || '');

      if (p1) {
        const existing = dedupedParents.find((p) => areExactSamePersonName(p.name, p1));
        if (existing) {
          existing.phone = cleanAndDedupePhones(existing.phone, p1Phone);
        } else {
          dedupedParents.push({
            name: p1,
            displayName: toDisplayName(p1),
            relationship: 'Emergency Contact',
            phone: p1Phone,
            email: '',
            isEmergencyContact: true,
          });
        }
      }

      if (p2) {
        const existing = dedupedParents.find((p) => areExactSamePersonName(p.name, p2));
        if (existing) {
          existing.phone = cleanAndDedupePhones(existing.phone, p2Phone);
        } else {
          dedupedParents.push({
            name: p2,
            displayName: toDisplayName(p2),
            relationship: 'Emergency Contact',
            phone: p2Phone,
            email: '',
            isEmergencyContact: true,
          });
        }
      }

      s.emergencyContact1 = p1;
      s.emergencyContact1Phone = p1Phone;
      s.emergencyContact2 = p2;
      s.emergencyContact2Phone = p2Phone;
      s.phone = cleanAndDedupePhones(s.phone || rosterInfo.phone || rosterInfo.cellPhone || '');
      s.email = s.email || rosterInfo.email || '';
      s.rank = s.rank || rosterInfo.rank || '';
      s.age = s.age || rosterInfo.age || '';
      s.grade = s.grade || rosterInfo.grade || '';

      s.parents = dedupedParents;
      if (dedupedParents.length > 0) {
        s.parentNames = dedupedParents.map((p) => p.displayName || toDisplayName(p.name)).join(' / ');
        s.parentPhone = cleanAndDedupePhones(...dedupedParents.map((p) => p.phone));
      } else {
        s.parentNames = s.parentNames || rosterInfo.parentNames || [p1, p2].filter(Boolean).map(toDisplayName).join(' / ');
        s.parentPhone = s.parentPhone || rosterInfo.parentPhone || cleanAndDedupePhones(p1Phone, p2Phone);
      }
    }

    let meta = {
      id: eventId,
      title: `Event #${eventId}`,
      eventType: 'Troop Event',
      location: '',
      mapLink: '',
      start: '',
      end: '',
    };

    try {
      let eventsList = cache.events;
      if (!eventsList || eventsList.length === 0) {
        eventsList = await fetchUpcomingEvents({ days: 365 });
      }
      const found = (eventsList || []).find((e) => String(e.id) === String(eventId));
      if (found) {
        meta = {
          id: found.id,
          title: found.title || `Event #${eventId}`,
          eventType: found.eventType || 'Troop Event',
          location: found.location || '',
          mapLink: found.mapLink || '',
          start: found.start || '',
          end: found.end || '',
        };
      }
    } catch {
      // Best-effort metadata enrichment
    }

    // Past events (e.g., Lassen, Año Nuevo) drop out of fetchUpcomingEvents().
    // Fall back to Form 5429 details so title/type/location/dates stay populated.
    if (twhDetails) {
      if ((!meta.title || meta.title === `Event #${eventId}`) && twhDetails.title) {
        meta.title = twhDetails.title;
      }
      if ((!meta.eventType || meta.eventType === 'Troop Event') && twhDetails.eventType) {
        meta.eventType = twhDetails.eventType;
      }
      if (!meta.location && twhDetails.locationLabel) {
        meta.location = twhDetails.locationLabel;
      }
      if (!meta.start && twhDetails.start) {
        meta.start = twhDetails.start;
      }
      if (!meta.end && twhDetails.end) {
        meta.end = twhDetails.end;
      }
    }
    if ((!meta.title || meta.title === `Event #${eventId}`) && eventState?.pinnedTitle) {
      meta.title = eventState.pinnedTitle;
    }

    try {
      const config = getTroopWebHostConfig();
      const origin = new URL(config.troopUrl).origin;
      meta.twhEventUrl = `${origin}/FormDetail.aspx?Menu_Item_ID=45922&Form_ID=5429&Stack=0&Application_ID=2858&ID=${eventId}`;
      meta.twhSignupUrl = `${origin}/FormDetail.aspx?Menu_Item_ID=45926&Form_ID=3707&FK=0&ID=${eventId}&Stack=0`;
    } catch {
      // Best-effort TWH URL generation
    }

    // Evaluate event-end-date compliance + enrich Venmo/booster profiles across drivers, adults, and scouts
    const eventStartDate = parseEventDate(meta.start);
    const eventEndDate = parseEventDate(meta.end || meta.start) || eventStartDate || new Date();
    const eventDurationHours = (eventStartDate && eventEndDate && eventEndDate >= eventStartDate)
      ? Math.round((eventEndDate.getTime() - eventStartDate.getTime()) / 3600000)
      : 0;

    for (const d of drivers) {
      const rosterInfo = resolveRosterMemberByIdentity(rosterSummary, d) || {};
      const trainingInfo = resolveAdultTrainingInfo(adultTrainingMap, d.name);
      const prof = getMemberProfileEntry(profilesDoc, {
        memberId: rosterInfo.memberId || d.memberId,
        twhMemberId: rosterInfo.twhMemberId || d.twhMemberId,
        userId: rosterInfo.userId || d.userId,
        name: d.name,
      });
      d.memberId = d.memberId || rosterInfo.memberId || null;
      d.twhMemberId = d.twhMemberId || rosterInfo.twhMemberId || null;
      d.venmoShareConsent = prof.venmoShareConsent;
      d.venmoHandle = prof.venmoShareConsent ? prof.venmoHandle : '';
      d.eventCompliance = evaluateMemberCompliance(
        {
          ...rosterInfo,
          isAdult: true,
          sytStatus: d.sytStatus,
          registered: d.bsaRegistered,
        },
        {
          adultTrainingInfo: trainingInfo,
          targetDate: eventEndDate,
          eventDurationHours,
          annualMedFormDeadline: appSettings.annualMedFormDeadline,
        },
      );
      d.isCompliantForEvent = d.isCompliant && !d.eventCompliance.trainingExpiredBeforeEnd && !d.eventCompliance.bsaExpiredBeforeEnd;
    }

    for (const a of adults) {
      const rosterInfo = resolveRosterMemberByIdentity(rosterSummary, a) || {};
      const trainingInfo = resolveAdultTrainingInfo(adultTrainingMap, a.name);
      a.eventCompliance = evaluateMemberCompliance(
        {
          ...rosterInfo,
          isAdult: true,
          sytStatus: a.sytStatus,
          registered: a.registered,
        },
        {
          adultTrainingInfo: trainingInfo,
          targetDate: eventEndDate,
          eventDurationHours,
          annualMedFormDeadline: appSettings.annualMedFormDeadline,
        },
      );
    }

    for (const s of scouts) {
      const rosterInfo = resolveRosterMemberByIdentity(rosterSummary, s) || {};
      const prof = getMemberProfileEntry(profilesDoc, {
        memberId: rosterInfo.memberId || s.memberId,
        twhMemberId: rosterInfo.twhMemberId || s.twhMemberId,
        userId: rosterInfo.userId || s.userId,
        name: s.name,
      });
      s.memberId = s.memberId || rosterInfo.memberId || null;
      s.twhMemberId = s.twhMemberId || rosterInfo.twhMemberId || null;
      s.cellPhone = s.cellPhone || rosterInfo.cellPhone || '';
      s.homePhone = s.homePhone || rosterInfo.homePhone || '';
      s.workPhone = s.workPhone || rosterInfo.workPhone || '';
      Object.assign(s, resolveMemberPhotoUrls({ ...rosterInfo, twhMemberId: s.twhMemberId, memberId: s.memberId, name: s.name, isAdult: false }));
      s.boosterStatus = prof.boosterStatus || '';
      s.eventCompliance = evaluateMemberCompliance(
        {
          ...rosterInfo,
          isAdult: false,
          boosterStatus: s.boosterStatus,
          medicalPartA: s.medicalPartA || rosterInfo.medicalPartA,
          medicalPartB: s.medicalPartB || rosterInfo.medicalPartB,
          medicalPartC: s.medicalPartC || rosterInfo.medicalPartC,
          bsaRegistrationEnds: s.bsaRegistrationEnds || rosterInfo.bsaRegistrationEnds,
          bsaId: s.bsaId || rosterInfo.bsaId,
        },
        {
          targetDate: eventEndDate,
          eventDurationHours,
          annualMedFormDeadline: appSettings.annualMedFormDeadline,
        },
      );
    }

    const computedCapacity = applyScoutTravelAndComputeStats({
      scouts,
      drivers,
      eventState,
      rosterSummary,
      totalSeatsOffered,
      adultRidersCount,
    });

    const logistics = normalizeEventLogistics(eventState?.logistics || {}, appSettings.defaultGasCostPerMile);

    const result = {
      eventId: evKey,
      meta,
      logistics,
      twhDetails,
      stats: {
        totalDrivers: drivers.filter((d) => d.seats > 0 && d.attending === 'Y').length,
        totalSeatsOffered,
        totalOpenSeats,
        totalAttendingScouts: computedCapacity.totalAttendingScouts,
        assignedScoutsCount: computedCapacity.assignedScoutsCount,
        unassignedScoutsCount: computedCapacity.unassignedScoutsCount,
        ownRideScoutsCount: computedCapacity.ownRideScoutsCount,
        totalAttendingAdults,
        adultRidersCount,
        totalAttendees: computedCapacity.totalAttendingScouts + totalAttendingAdults,
        seatBalance: computedCapacity.seatBalance,
        nonCompliantDriversCount,
        clarificationsNeeded,
        duplicateRiderClaims,
      },
      duplicateRiderClaims,
      drivers,
      adults,
      scouts,
      scoutTravel: eventState?.scoutTravel || {},
      seatRequests: normalizeSeatRequestsList(eventState?.seatRequests),
      roster: (rosterMembers || []).map((m) => ({
        memberId: m.memberId || null,
        twhMemberId: m.twhMemberId || null,
        name: m.name,
        isAdult: Boolean(m.isAdult),
        patrol: m.patrol || '',
      })),
      nameMap: nameMap || nameDictionary.toPlainObject(),
      cachedAt: new Date().toISOString(),
    };

    cache.carpoolByEventId.set(evKey, {
      data: result,
      timestamp: Date.now(),
      hasTraining: Boolean(!skipTraining || trainingAlreadyFresh),
      hasDetails: Boolean(includeDetails),
    });
    // Non-blocking audit state snapshot (records initial baseline or external TWH changes)
    maybeRecordEventStateSnapshot(evKey, drivers).catch(() => {});
    return result;
  })();

  activeCarpoolPromises.set(inFlightKey, fetchPromise);
  try {
    return await fetchPromise;
  } finally {
    activeCarpoolPromises.delete(inFlightKey);
  }
}

// --- Milestone 2 Global Authentication Routes ---
function buildUserSessionPayload(userRecord, securityMaps, crossRefMaps, authMethod, opts = {}) {
  const baseCaps = resolveUserCapabilities(userRecord, securityMaps);
  const isOwnerEmail = Boolean(opts?.isOwnerEmail);
  const verifiedEmail = String(opts?.verifiedEmail || '').trim().toLowerCase();
  const capabilities = isOwnerEmail
    ? {
      ...baseCaps,
      canView: true,
      canCoordinate: true,
      canAdmin: true,
    }
    : baseCaps;

  const rosterSummary = cache.rosterSummary;
  const rosterMember = resolveRosterMemberByIdentity(rosterSummary, {
    userId: userRecord.userId,
    memberId: userRecord.memberId,
    twhMemberId: userRecord.twhMemberId,
    name: userRecord.name,
  });

  let relatedScouts = [];
  if (crossRefMaps?.adultToScouts && userRecord.name) {
    for (const v of getNameVariations(userRecord.name)) {
      const found = crossRefMaps.adultToScouts.get(v);
      if (found && found.length > 0) {
        relatedScouts = found.map((s) => {
          const sRoster = resolveRosterMemberByIdentity(rosterSummary, s) || s;
          return {
            memberId: sRoster.memberId || s.memberId || null,
            twhMemberId: sRoster.twhMemberId || s.twhMemberId || null,
            userId: sRoster.userId || s.userId || null,
            name: s.name,
            displayName: s.displayName || toDisplayName(s.name),
            patrol: s.patrol || '',
          };
        });
        break;
      }
    }
  }

  const now = Date.now();
  return {
    sessionType: 'user_session',
    authMethod,
    userId: userRecord.userId,
    memberId: rosterMember?.memberId || userRecord.memberId || buildCanonicalMemberId(userRecord),
    twhMemberId: rosterMember?.twhMemberId || userRecord.twhMemberId || null,
    name: userRecord.name,
    displayName: userRecord.displayName || toDisplayName(userRecord.name),
    isAdult: Boolean(userRecord.isAdult),
    roles: userRecord.roles || [],
    capabilities,
    ...(isOwnerEmail ? { isOwnerEmail: true, email: verifiedEmail || null } : {}),
    relatedScouts,
    role: capabilities.canCoordinate ? 'coordinator' : 'viewer',
    authAt: now,
    exp: now + getSessionMaxAgeMs(),
  };
}

function getPrimaryRoleInfo(capabilities) {
  const caps = capabilities || {};
  if (caps.canAdmin) {
    return { key: 'admin', label: 'Site Admin', badgeClass: 'troop-role-admin' };
  }
  if (caps.canCoordinate) {
    return { key: 'coordinator', label: 'Coordinator', badgeClass: 'troop-role-coordinator' };
  }
  if (caps.canDrive) {
    return { key: 'driver', label: 'Driver', badgeClass: 'troop-role-driver' };
  }
  return { key: 'viewer', label: 'Scout', badgeClass: 'troop-role-viewer' };
}

function issueUserSession(res, userRecord, securityMaps, crossRefMaps, authMethod, opts = {}) {
  const payload = buildUserSessionPayload(userRecord, securityMaps, crossRefMaps, authMethod, opts);
  const token = createSignedToken(payload);
  setSessionCookie(res, token);
  const primaryRole = getPrimaryRoleInfo(payload.capabilities);
  return { token, user: { ...payload, primaryRole } };
}

function issueOwnerEmailSession(res, ownerEmail) {
  const cleanEmail = String(ownerEmail || '').trim().toLowerCase();
  const now = Date.now();
  const capabilities = { canView: true, canDrive: false, canCoordinate: true, canAdmin: true };
  const payload = {
    sessionType: 'user_session',
    authMethod: 'owner_email',
    isOwnerEmail: true,
    userId: 'owner',
    name: 'Site Owner',
    displayName: 'Site Owner',
    email: cleanEmail,
    isAdult: true,
    roles: ['Site Administrator'],
    capabilities,
    relatedScouts: [],
    role: 'coordinator',
    authAt: now,
    exp: now + getSessionMaxAgeMs(),
  };
  const token = createSignedToken(payload);
  setSessionCookie(res, token);
  const primaryRole = getPrimaryRoleInfo(capabilities);
  return { token, user: { ...payload, primaryRole } };
}

const emailOtpChallenges = new Map();
const emailRateByAddr = new Map();
const emailRateByIp = new Map();
const AUTH_MAP_MAX_ENTRIES = 2000;
const AUTH_RATE_WINDOW_MS = 15 * 60 * 1000;

function pruneAuthMaps(now = Date.now()) {
  for (const [key, ch] of emailOtpChallenges.entries()) {
    if (!ch || (ch.expiresAt && now > ch.expiresAt)) {
      emailOtpChallenges.delete(key);
    }
  }
  for (const store of [emailRateByAddr, emailRateByIp]) {
    for (const [key, hits] of store.entries()) {
      const fresh = Array.isArray(hits) ? hits.filter((ts) => now - ts < AUTH_RATE_WINDOW_MS) : [];
      if (fresh.length === 0) store.delete(key);
      else if (fresh.length !== hits.length) store.set(key, fresh);
    }
  }
  // Safety cap against memory spikes on small containers
  for (const store of [emailOtpChallenges, emailRateByAddr, emailRateByIp]) {
    while (store.size > AUTH_MAP_MAX_ENTRIES) {
      const oldestKey = store.keys().next().value;
      if (oldestKey === undefined) break;
      store.delete(oldestKey);
    }
  }
}

const authPruneInterval = setInterval(() => pruneAuthMaps(), 10 * 60 * 1000);
if (authPruneInterval.unref) authPruneInterval.unref();

function resetAuthRateLimits() {
  emailOtpChallenges.clear();
  emailRateByAddr.clear();
  emailRateByIp.clear();
}

function getClientIp(req) {
  const fwd = req.headers?.['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return String(req.ip || req.socket?.remoteAddress || 'unknown');
}

function checkSlidingRateLimit(store, key, maxHits, windowMs) {
  const now = Date.now();
  if (store.size > 250) pruneAuthMaps(now);
  const prev = (store.get(key) || []).filter((ts) => now - ts < windowMs);
  if (prev.length >= maxHits) {
    const oldest = prev[0];
    const retryAfterSeconds = Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000));
    store.set(key, prev);
    return { allowed: false, retryAfterSeconds };
  }
  prev.push(now);
  store.set(key, prev);
  return { allowed: true, retryAfterSeconds: 0 };
}

function isAuthenticatedRealAdmin(req) {
  const token = extractSessionToken(req);
  if (!token) return false;
  const payload = verifySignedToken(token);
  if (!payload) return false;
  return Boolean(getRealCapabilities(payload).canAdmin);
}

app.get('/api/setup/status', async (req, res) => {
  try {
    const state = await getSetupState();
    const settings = cachedAppSettings || DEFAULT_APP_SETTINGS;
    return res.json({
      ...state,
      ownerVerified: state.phase1Ready ? isAuthenticatedRealAdmin(req) : false,
      docsBaseUrl: getDocsBaseUrl(),
      branding: getAppBranding(settings),
      hostEnvSummary: buildHostEnvSummary(),
      defaults: {
        organizationName: settings.organizationName || '',
        appName: settings.appName || '',
        publicBaseUrl: settings.publicBaseUrl || '',
        twhTroopUrl: settings.twhTroopUrl || '',
        twhUsername: settings.twhUsername || '',
        eventHorizonDays: settings.eventHorizonDays || DEFAULT_APP_SETTINGS.eventHorizonDays,
        defaultDepartureLocation: settings.defaultDepartureLocation || DEFAULT_APP_SETTINGS.defaultDepartureLocation,
        coordinatorNotifyEmails: settings.coordinatorNotifyEmails || process.env.NOTIFY_COORDINATOR_EMAILS || '',
        emailProvider: settings.emailProvider || 'auto',
        emailFrom: settings.emailFrom || process.env.EMAIL_FROM || '',
        smtpHost: settings.smtpHost || process.env.SMTP_HOST || '',
        smtpPort: settings.smtpPort || process.env.SMTP_PORT || '',
        smtpSecure: settings.smtpSecure || 'auto',
        smtpUser: settings.smtpUser || process.env.SMTP_USER || process.env.GMAIL_USER || '',
        dataDir: String(process.env.DATA_DIR || '').trim(),
        githubRepo: String(process.env.GITHUB_DATA_REPO || '').trim(),
        githubBranch: String(process.env.GITHUB_DATA_BRANCH || 'main').trim() || 'main',
      },
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to inspect setup status.' });
  }
});

app.get('/api/setup/generate-key', async (req, res) => {
  try {
    const state = await getSetupState();
    if (!state.setupRequired && !isAuthenticatedRealAdmin(req)) {
      return res.status(403).json({ error: 'Initial setup has already been completed. Use /admin.html instead.' });
    }
    return res.json({ key: generateMasterKey() });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to generate master key.' });
  }
});

app.post('/api/setup/encrypt-env', async (req, res) => {
  try {
    const state = await getSetupState();
    if (!state.setupRequired) {
      return res.status(403).json({ error: 'Initial setup has already been completed. Use /admin.html instead.' });
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const plaintext = String(body.value ?? '');
    if (!plaintext.trim()) {
      return res.status(400).json({ error: 'A non-empty secret value is required to encrypt.' });
    }
    const useServerKey = body.useServerKey === true;
    const effectiveKey = useServerKey && secretsVault.hasMasterKey()
      ? getRawMasterKey(process.env)
      : String(body.masterKey || '').trim();
    if (effectiveKey.length < 16) {
      return res.status(400).json({ error: 'Master key (min 16 characters) is required to encrypt environment values.' });
    }
    return res.json({
      ok: true,
      encrypted: encryptEnvValue(plaintext, effectiveKey),
    });
  } catch (error) {
    return res.status(400).json({ error: error.message || 'Failed to encrypt environment value.' });
  }
});

app.post('/api/setup/email/test', async (req, res) => {
  try {
    const state = await getSetupState();
    if (!state.setupRequired) {
      return res.status(403).json({ ok: false, error: 'Initial setup has already been completed. Use /admin.html instead.' });
    }
    if (!state.phase1Ready) {
      return res.status(400).json({ ok: false, error: 'Please complete all Phase 1 environment variables before testing outbound email.' });
    }

    const ipRate = checkSlidingRateLimit(emailRateByIp, getClientIp(req), 15, 15 * 60 * 1000);
    if (!ipRate.allowed) {
      return res.status(429).json({
        ok: false,
        error: `Too many connection test attempts from this network. Try again in ${ipRate.retryAfterSeconds}s.`,
        retryAfterSeconds: ipRate.retryAfterSeconds,
      });
    }

    const result = await notifier.verifyConnection();
    return res.status(result.ok ? 200 : 400).json(result);
  } catch (error) {
    return res.status(500).json({ ok: false, error: error.message || 'Unable to test email connection.' });
  }
});

app.post('/api/setup/owner-email/start', async (req, res) => {
  try {
    const state = await getSetupState();
    if (!state.setupRequired) {
      return res.status(403).json({ error: 'Initial setup has already been completed. Use /admin.html instead.' });
    }
    if (!state.phase1Ready) {
      return res.status(400).json({ error: 'Please complete all Phase 1 environment variables before verifying Owner Email.' });
    }

    const ownerEmail = getOwnerEmail();
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    if (!ownerEmail || email !== ownerEmail) {
      return res.status(403).json({ error: 'Entered email does not match OWNER_EMAIL configured in host environment variables.' });
    }

    const ipRate = checkSlidingRateLimit(emailRateByIp, getClientIp(req), 20, 15 * 60 * 1000);
    if (!ipRate.allowed) {
      return res.status(429).json({
        error: `Too many verification attempts from this network. Try again in ${ipRate.retryAfterSeconds}s.`,
        retryAfterSeconds: ipRate.retryAfterSeconds,
      });
    }

    const now = Date.now();
    const addrKey = `setup:${email}`;
    const prevAddrHits = (emailRateByAddr.get(addrKey) || []).filter((ts) => now - ts < 15 * 60 * 1000);
    if (prevAddrHits.length > 0 && now - prevAddrHits[prevAddrHits.length - 1] < 30 * 1000) {
      const waitSec = Math.max(1, Math.ceil((30 * 1000 - (now - prevAddrHits[prevAddrHits.length - 1])) / 1000));
      return res.status(429).json({
        error: `Please wait ${waitSec}s before requesting another verification code.`,
        retryAfterSeconds: waitSec,
      });
    }
    if (prevAddrHits.length >= 5) {
      return res.status(429).json({
        error: 'Too many verification code requests. Please wait 15 minutes and try again.',
        retryAfterSeconds: 900,
      });
    }

    const code = String(crypto.randomInt(100000, 1000000));
    const codeHash = crypto.createHmac('sha256', getActiveSessionSecret()).update(`setup:${email}:${code}`).digest();
    emailOtpChallenges.set(addrKey, {
      codeHash,
      expiresAt: now + 15 * 60 * 1000,
      attempts: 0,
      createdAt: now,
    });

    const brandName = getAppBranding(await getAppSettings().catch(() => DEFAULT_APP_SETTINGS)).displayName;
    const brandEsc = brandName.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const sendRes = await notifier.sendEmail({
      to: email,
      subject: `Security Code: ${code}`,
      text: [
        `Your ${brandName} initial setup security code is:`,
        '',
        code,
        '',
        `Enter this 6-digit one-time passcode (OTP) in the setup wizard within 15 minutes to confirm Owner Email (${ownerEmail}) and continue setup.`,
      ].join('\n'),
      html: `
        <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;line-height:1.5;max-width:460px;">
          <h2 style="margin:0 0 12px;color:#1e3a8a;">${brandEsc} Setup Security Code</h2>
          <p style="margin:0 0 14px;">Your ${brandEsc} initial setup security code is:</p>
          <div style="font-size:28px;font-weight:800;letter-spacing:4px;padding:14px 18px;background:#f1f5f9;border-radius:10px;text-align:center;color:#0f172a;font-family:ui-monospace,monospace;">${code}</div>
          <p style="margin:14px 0 0;font-size:13px;color:#64748b;">This 6-digit one-time passcode (OTP) expires in 15 minutes and can only be used once.</p>
        </div>
      `.trim(),
      threadKey: 'login',
      threadTopic: `${brandName} Sign-In`,
    });

    if (!sendRes || !sendRes.delivered) {
      emailOtpChallenges.delete(addrKey);
      return res.status(502).json({
        error: sendRes?.error || sendRes?.skippedReason || 'Unable to deliver verification email.',
        providerError: sendRes?.error || sendRes?.skippedReason || null,
        provider: sendRes?.provider || 'in-app',
      });
    }

    prevAddrHits.push(now);
    emailRateByAddr.set(addrKey, prevAddrHits);
    return res.json({
      ok: true,
      status: 'code_sent',
      maskedEmail: maskEmail(ownerEmail),
      expiresInMinutes: 15,
      resendCooldownSeconds: 30,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Unable to send owner verification code.' });
  }
});

app.post('/api/setup/owner-email/verify', async (req, res) => {
  try {
    const state = await getSetupState();
    if (!state.setupRequired) {
      return res.status(403).json({ error: 'Initial setup has already been completed. Use /admin.html instead.' });
    }
    if (!state.phase1Ready) {
      return res.status(400).json({ error: 'Please complete all Phase 1 environment variables before verifying Owner Email.' });
    }

    const ownerEmail = getOwnerEmail();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const code = String(req.body?.code || '').replace(/[\s-]+/g, '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: 'Valid email address and 6-digit code are required.' });
    }
    if (!ownerEmail || email !== ownerEmail) {
      return res.status(403).json({ error: 'Entered email does not match OWNER_EMAIL configured in host environment variables.' });
    }

    const addrKey = `setup:${email}`;
    const challenge = emailOtpChallenges.get(addrKey);
    if (!challenge || Date.now() > challenge.expiresAt) {
      if (challenge) emailOtpChallenges.delete(addrKey);
      return res.status(401).json({ error: 'Verification code is invalid or expired. Please request a new code.' });
    }

    const expectedHash = crypto.createHmac('sha256', getActiveSessionSecret()).update(`setup:${email}:${code}`).digest();
    const matchesCode = expectedHash.length === challenge.codeHash.length
      && crypto.timingSafeEqual(expectedHash, challenge.codeHash);

    if (!matchesCode) {
      challenge.attempts += 1;
      if (challenge.attempts >= 5) {
        emailOtpChallenges.delete(addrKey);
        return res.status(429).json({ error: 'Too many incorrect code attempts. Please request a new 6-digit code.' });
      }
      return res.status(401).json({ error: 'Incorrect 6-digit code. Please check your email and try again.' });
    }

    emailOtpChallenges.delete(addrKey);
    const { user } = issueOwnerEmailSession(res, ownerEmail);

    await storage.appendAuditEntry('event-settings', {
      eventId: 'app-settings',
      entryType: 'setting',
      action: 'owner_email_verified',
      timestamp: new Date().toISOString(),
      actor: { userId: 'owner', displayName: 'Site Owner', authMethod: 'owner_email' },
      maskedEmail: maskEmail(ownerEmail),
      summary: `Bootstrap owner email verified (${maskEmail(ownerEmail)}) during initial setup.`,
    }).catch(() => {});

    return res.json({ ok: true, ownerVerified: true, user });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to verify owner email code.' });
  }
});

function resolveSetupTwhCredentials(body, currentSettings) {
  const troopUrlInput = String(body?.twhTroopUrl || '').trim();
  const usernameInput = String(body?.twhUsername || '').trim();
  const passwordInput = String(body?.twhPassword || '');
  const effUrl = troopUrlInput || currentSettings?.twhTroopUrl || '';
  const effUser = usernameInput || currentSettings?.twhUsername || '';
  const effPass = passwordInput || String(runtimeSecrets?.twhPassword || '').trim();
  return { troopUrlInput, usernameInput, passwordInput, effUrl, effUser, effPass };
}

app.post('/api/setup/twh/test', async (req, res) => {
  try {
    const state = await getSetupState();
    if (!state.setupRequired) {
      return res.status(403).json({ ok: false, connected: false, error: 'Initial setup has already been completed. Use /admin.html instead.' });
    }
    if (!state.phase1Ready) {
      return res.status(400).json({ ok: false, connected: false, error: 'Please complete Phase 1 environment variables first.' });
    }
    if (!isAuthenticatedRealAdmin(req)) {
      return res.status(401).json({ ok: false, connected: false, error: 'Please verify your OWNER_EMAIL first before testing TroopWebHost.' });
    }

    const currentSettings = await getAppSettings();
    const { effUrl, effUser, effPass } = resolveSetupTwhCredentials(req.body, currentSettings);
    if (!effUrl || !effUser || !effPass) {
      return res.status(400).json({ ok: false, connected: false, error: 'TroopWebHost URL, service username, and password are required.' });
    }

    const testSess = await authenticateTroopWebHost(
      { troopUrl: effUrl, username: effUser, password: effPass },
      true,
      false,
    );
    if (!testSess || !testSess.isLoggedIn) {
      return res.status(400).json({
        ok: false,
        connected: false,
        error: 'TroopWebHost rejected those credentials. Please check your URL, username, and password.',
      });
    }
    return res.json({ ok: true, connected: true, troopUrl: effUrl, username: effUser });
  } catch (error) {
    return res.status(400).json({ ok: false, connected: false, error: error.message || 'TroopWebHost connection test failed.' });
  }
});

app.post('/api/setup/twh', async (req, res) => {
  try {
    const state = await getSetupState();
    if (!state.setupRequired) {
      return res.status(403).json({ ok: false, saved: false, error: 'Initial setup has already been completed. Use /admin.html instead.' });
    }
    if (!state.phase1Ready) {
      return res.status(400).json({ ok: false, saved: false, error: 'Please complete Phase 1 environment variables first.' });
    }
    if (!isAuthenticatedRealAdmin(req)) {
      return res.status(401).json({ ok: false, saved: false, error: 'Please verify your OWNER_EMAIL first before configuring TroopWebHost.' });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const currentSettings = await getAppSettings();
    const { passwordInput, effUrl, effUser, effPass } = resolveSetupTwhCredentials(body, currentSettings);

    if (!effUrl || !effUser || !effPass) {
      return res.status(400).json({ ok: false, saved: false, error: 'TroopWebHost URL, service username, and password are required.' });
    }

    const actor = { userId: 'owner', displayName: 'Site Owner', authMethod: 'owner_email' };
    const twhPatch = {
      twhTroopUrl: effUrl,
      twhUsername: effUser,
    };
    if (typeof body.organizationName === 'string') {
      twhPatch.organizationName = body.organizationName.trim();
    }
    if (typeof body.appName === 'string') {
      twhPatch.appName = body.appName.trim();
    }
    if (typeof body.publicBaseUrl === 'string') {
      twhPatch.publicBaseUrl = body.publicBaseUrl.trim();
    }
    await saveAppSettings(twhPatch, actor);

    if (passwordInput.trim()) {
      await secretsVault.saveSecrets({ twhPassword: passwordInput }, { actor });
      await storage.appendAuditEntry('event-settings', {
        eventId: 'app-settings',
        entryType: 'setting',
        action: 'app_secrets_update',
        timestamp: new Date().toISOString(),
        actor,
        updatedSecrets: ['twhPassword'],
        summary: 'Initial Setup saved encrypted secrets: twhPassword',
      }).catch(() => {});
    }

    await refreshRuntimeConfig({ forceRefresh: true });
    invalidateTwhSession();

    let connected = false;
    let testError = null;
    if (body.skipTest !== true) {
      try {
        const testSess = await authenticateTroopWebHost(
          { troopUrl: effUrl, username: effUser, password: effPass },
          true,
          false,
        );
        if (testSess && testSess.isLoggedIn) {
          connected = true;
        } else {
          testError = 'TroopWebHost rejected those credentials. Please check your URL, username, and password.';
        }
      } catch (err) {
        testError = err?.message || 'TroopWebHost connection test failed.';
      }
    }

    return res.json({
      ok: true,
      saved: true,
      connected,
      testError,
      twhConfigured: true,
    });
  } catch (error) {
    return res.status(400).json({ ok: false, saved: false, error: error.message || 'Failed to save TroopWebHost credentials.' });
  }
});

app.post('/api/setup/complete', async (req, res) => {
  try {
    const state = await getSetupState({ forceRefresh: true });
    if (!state.setupRequired) {
      return res.status(403).json({ error: 'Initial setup has already been completed. Use /admin.html instead.' });
    }
    if (!state.phase1Ready) {
      return res.status(400).json({ error: 'Please complete Phase 1 environment variables first.' });
    }
    if (!isAuthenticatedRealAdmin(req)) {
      return res.status(401).json({ error: 'Please verify your OWNER_EMAIL first before finishing setup.' });
    }
    if (!state.twhConfigured) {
      return res.status(400).json({ error: 'Please configure your TroopWebHost connection before finishing setup.' });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const patch = { setupCompletedAt: new Date().toISOString() };
    if (typeof body.organizationName === 'string') {
      patch.organizationName = body.organizationName.trim();
    }
    if (typeof body.appName === 'string') {
      patch.appName = body.appName.trim();
    }
    if (typeof body.publicBaseUrl === 'string') {
      patch.publicBaseUrl = body.publicBaseUrl.trim();
    }
    if (body.eventHorizonDays !== undefined && body.eventHorizonDays !== '') {
      patch.eventHorizonDays = body.eventHorizonDays;
    }
    if (typeof body.defaultDepartureLocation === 'string' && body.defaultDepartureLocation.trim()) {
      patch.defaultDepartureLocation = body.defaultDepartureLocation.trim();
    }
    if (typeof body.coordinatorNotifyEmails === 'string') {
      patch.coordinatorNotifyEmails = body.coordinatorNotifyEmails.trim();
    }

    const actor = { userId: 'owner', displayName: 'Site Owner', authMethod: 'owner_email' };
    await saveAppSettings(patch, actor, { allowSetupComplete: true });
    return res.json({ ok: true, redirectTo: '/admin.html?tab=settings&welcome=1' });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to complete setup.' });
  }
});

app.get('/api/auth/config', async (_req, res) => {
  try {
    const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
    const enableEmailLogin = Boolean(notifier.getStatus(appSettings.coordinatorNotifyEmails).emailEnabled);
    const enablePhoneLogin = Boolean(appSettings.enablePhoneLogin);
    const methods = [];
    if (enableEmailLogin) methods.push('email');
    methods.push('twh');
    if (enablePhoneLogin) methods.push('phone');
    return res.json({
      enableDemoLogin: process.env.ENABLE_DEMO_LOGIN === 'true',
      enableEmailLogin,
      enablePhoneLogin,
      sessionMaxAgeDays: getEffectiveSessionMaxAgeDays(),
      branding: getAppBranding(appSettings),
      methods,
    });
  } catch {
    return res.json({
      enableDemoLogin: process.env.ENABLE_DEMO_LOGIN === 'true',
      enableEmailLogin: false,
      enablePhoneLogin: false,
      sessionMaxAgeDays: SESSION_MAX_AGE_DAYS,
      branding: getAppBranding(DEFAULT_APP_SETTINGS),
      methods: ['twh'],
    });
  }
});

app.get('/api/auth/me', async (req, res) => {
  const token = extractSessionToken(req);
  if (!token) {
    return res.status(401).json({ authenticated: false, error: 'Not signed in.' });
  }
  const payload = verifySignedToken(token);
  if (!payload) {
    clearSessionCookie(res);
    return res.status(401).json({ authenticated: false, error: 'Session expired.' });
  }
  const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
  const realCaps = getRealCapabilities(payload);
  const capabilities = getEffectiveCapabilities(payload);
  const primaryRole = getPrimaryRoleInfo(capabilities);
  return res.json({
    authenticated: true,
    branding: getAppBranding(appSettings),
    clientConfig: {
      autoRefreshMinutes: appSettings.clientAutoRefreshMinutes,
      notifPromptCooldownDays: appSettings.notifPromptCooldownDays,
      notifAdoptionPreset: appSettings.notifAdoptionPreset,
    },
    user: {
      userId: payload.userId || null,
      name: payload.name || (capabilities.canCoordinate ? 'Coordinator' : 'Member'),
      displayName: payload.displayName || payload.name || (capabilities.canCoordinate ? 'Coordinator' : 'Member'),
      isAdult: Boolean(payload.isAdult),
      roles: payload.roles || [],
      capabilities,
      primaryRole,
      isRealAdmin: Boolean(realCaps.canAdmin),
      previewRole: (realCaps.canAdmin && payload.previewRole) ? String(payload.previewRole) : null,
      relatedScouts: payload.relatedScouts || [],
      authMethod: payload.authMethod || 'token',
      exp: payload.exp || null,
    },
  });
});

app.post('/api/auth/preview-role', (req, res) => {
  const token = extractSessionToken(req);
  if (!token) {
    return res.status(401).json({ error: 'Authentication required.' });
  }
  const payload = verifySignedToken(token);
  if (!payload) {
    return res.status(401).json({ error: 'Invalid or expired session.' });
  }
  const realCaps = getRealCapabilities(payload);
  if (!realCaps.canAdmin) {
    return res.status(403).json({ error: 'Forbidden: Site Admin privileges required to switch preview role.' });
  }

  const rawRole = String(req.body?.role || 'admin').trim().toLowerCase();
  const allowed = new Set(['admin', 'coordinator', 'driver', 'viewer']);
  if (!allowed.has(rawRole)) {
    return res.status(400).json({ error: 'Invalid preview role. Use admin, coordinator, driver, or viewer.' });
  }

  const nextPayload = {
    ...payload,
    previewRole: rawRole === 'admin' ? null : rawRole,
    exp: Date.now() + getSessionMaxAgeMs(),
  };
  delete nextPayload.iat;
  const newToken = createSignedToken(nextPayload);
  setSessionCookie(res, newToken);

  const capabilities = getEffectiveCapabilities(nextPayload);
  return res.json({
    ok: true,
    previewRole: nextPayload.previewRole,
    capabilities,
  });
});

app.post('/api/auth/logout', (_req, res) => {
  clearSessionCookie(res);
  clearScopedCookie(res, EMAIL_PICK_COOKIE_NAME);
  return res.json({ ok: true });
});

app.post('/api/auth/login/email/start', async (req, res) => {
  const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
  const emailStatus = notifier.getStatus(appSettings.coordinatorNotifyEmails);
  if (!emailStatus.emailEnabled) {
    return res.status(503).json({ error: 'Email sign-in is not configured yet. Please use TroopWebHost Login.' });
  }

  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }

  const ipRate = checkSlidingRateLimit(emailRateByIp, getClientIp(req), 20, 15 * 60 * 1000);
  if (!ipRate.allowed) {
    return res.status(429).json({
      error: `Too many sign-in attempts from this network. Try again in ${ipRate.retryAfterSeconds}s.`,
      retryAfterSeconds: ipRate.retryAfterSeconds,
    });
  }

  const now = Date.now();
  const prevAddrHits = (emailRateByAddr.get(email) || []).filter((ts) => now - ts < 15 * 60 * 1000);
  if (prevAddrHits.length > 0 && now - prevAddrHits[prevAddrHits.length - 1] < 30 * 1000) {
    const waitSec = Math.max(1, Math.ceil((30 * 1000 - (now - prevAddrHits[prevAddrHits.length - 1])) / 1000));
    return res.status(429).json({
      error: `Please wait ${waitSec}s before requesting another verification code.`,
      retryAfterSeconds: waitSec,
    });
  }
  if (prevAddrHits.length >= 5) {
    return res.status(429).json({
      error: 'Too many sign-in code requests for this email. Please wait 15 minutes and try again.',
      retryAfterSeconds: 900,
    });
  }

  try {
    const ownerEmail = getOwnerEmail();
    const isOwner = Boolean(ownerEmail && email === ownerEmail);
    let matches = [];
    let rosterError = null;
    try {
      const rosterData = await getRosterData(false);
      const security = rosterData.summary?.security;
      matches = security?.usersByEmail?.get(email) || [];
    } catch (err) {
      rosterError = err;
    }

    if (rosterError && !isOwner) {
      throw rosterError;
    }
    if (matches.length === 0 && !isOwner) {
      return res.status(404).json({
        error: 'We could not find that email address on the troop roster. Check for typos or sign in with TroopWebHost Login.',
      });
    }

    const code = String(crypto.randomInt(100000, 1000000));
    const codeHash = crypto.createHmac('sha256', getActiveSessionSecret()).update(`${email}:${code}`).digest();
    emailOtpChallenges.set(email, {
      codeHash,
      expiresAt: now + 15 * 60 * 1000,
      attempts: 0,
      createdAt: now,
    });

    const brandName = getAppBranding(await getAppSettings().catch(() => DEFAULT_APP_SETTINGS)).displayName;
    const brandEsc = brandName.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const sendRes = await notifier.sendEmail({
      to: email,
      subject: `Security Code: ${code}`,
      text: [
        `Your ${brandName} security code is:`,
        '',
        code,
        '',
        'This 6-digit one-time passcode (OTP) expires in 15 minutes and can only be used once.',
        '',
        'If you did not request this code, you can safely ignore this email.',
      ].join('\n'),
      html: `
        <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;line-height:1.5;max-width:460px;">
          <h2 style="margin:0 0 12px;color:#1e3a8a;">${brandEsc} Security Code</h2>
          <p style="margin:0 0 14px;">Your ${brandEsc} security code is:</p>
          <div style="font-size:28px;font-weight:800;letter-spacing:4px;padding:14px 18px;background:#f1f5f9;border-radius:10px;text-align:center;color:#0f172a;font-family:ui-monospace,monospace;">${code}</div>
          <p style="margin:14px 0 0;font-size:13px;color:#64748b;">This 6-digit one-time passcode (OTP) expires in 15 minutes and can only be used once. If you did not request it, you can ignore this email.</p>
        </div>
      `.trim(),
      threadKey: 'login',
      threadTopic: `${brandName} Sign-In`,
    });

    if (!sendRes || !sendRes.delivered) {
      emailOtpChallenges.delete(email);
      return res.status(502).json({
        error: sendRes?.error || sendRes?.skippedReason || 'Unable to deliver verification email.',
      });
    }

    prevAddrHits.push(now);
    emailRateByAddr.set(email, prevAddrHits);
    return res.json({
      ok: true,
      status: 'code_sent',
      email,
      expiresInMinutes: 15,
      resendCooldownSeconds: 30,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Unable to send sign-in code.' });
  }
});

app.post('/api/auth/login/email/verify', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const code = String(req.body?.code || '').replace(/[\s-]+/g, '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{6}$/.test(code)) {
    return res.status(400).json({ error: 'Valid email address and 6-digit code are required.' });
  }

  const challenge = emailOtpChallenges.get(email);
  if (!challenge || Date.now() > challenge.expiresAt) {
    if (challenge) emailOtpChallenges.delete(email);
    return res.status(401).json({ error: 'Verification code is invalid or expired. Please request a new code.' });
  }

  const expectedHash = crypto.createHmac('sha256', getActiveSessionSecret()).update(`${email}:${code}`).digest();
  const matchesCode = expectedHash.length === challenge.codeHash.length
    && crypto.timingSafeEqual(expectedHash, challenge.codeHash);

  if (!matchesCode) {
    challenge.attempts += 1;
    if (challenge.attempts >= 5) {
      emailOtpChallenges.delete(email);
      return res.status(429).json({ error: 'Too many incorrect code attempts. Please request a new 6-digit code.' });
    }
    return res.status(401).json({ error: 'Incorrect 6-digit code. Please check your email and try again.' });
  }

  // Single-use: consume challenge immediately on successful verification
  emailOtpChallenges.delete(email);

  try {
    const ownerEmail = getOwnerEmail();
    const isOwner = Boolean(ownerEmail && email === ownerEmail);
    let security = null;
    let crossRef = null;
    let matches = [];
    let rosterError = null;
    try {
      const rosterData = await getRosterData(false);
      security = rosterData.summary?.security || null;
      crossRef = rosterData.summary?.crossRef || null;
      matches = security?.usersByEmail?.get(email) || [];
    } catch (err) {
      rosterError = err;
    }

    if (rosterError && !isOwner) {
      throw rosterError;
    }

    if (matches.length === 0) {
      if (isOwner) {
        const { user } = issueOwnerEmailSession(res, email);
        return res.json({ ok: true, status: 'authenticated', user });
      }
      return res.status(404).json({ error: 'No troop account is associated with this email address.' });
    }

    if (matches.length === 1) {
      const { user } = issueUserSession(res, matches[0], security, crossRef, 'email', {
        isOwnerEmail: isOwner,
        verifiedEmail: email,
      });
      return res.json({ ok: true, status: 'authenticated', user });
    }

    const pickToken = createSignedToken({
      purpose: 'email_pick',
      email,
      exp: Date.now() + 10 * 60 * 1000,
    });
    setScopedCookie(res, EMAIL_PICK_COOKIE_NAME, pickToken, 600);

    return res.json({
      ok: true,
      status: 'disambiguate',
      email,
      matches: matches.map((u) => {
        const caps = resolveUserCapabilities(u, security);
        const primaryRole = getPrimaryRoleInfo(caps);
        return {
          userId: u.userId,
          displayName: u.displayName,
          isAdult: Boolean(u.isAdult),
          primaryRole,
          roleLabel: primaryRole.label,
        };
      }),
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Unable to verify email code.' });
  }
});

app.post('/api/auth/login/email/select', async (req, res) => {
  const cookies = parseCookies(req);
  const pickToken = cookies[EMAIL_PICK_COOKIE_NAME];
  const pickPayload = pickToken ? verifySignedToken(pickToken) : null;
  if (!pickPayload || pickPayload.purpose !== 'email_pick' || !pickPayload.email) {
    return res.status(401).json({ error: 'Your email verification expired. Please request a new 6-digit code.' });
  }

  const userId = String(req.body?.userId || '').trim();
  if (!userId) {
    return res.status(400).json({ error: 'Selected userId is required.' });
  }

  try {
    const pickedEmail = String(pickPayload.email).toLowerCase();
    const ownerEmail = getOwnerEmail();
    const isOwner = Boolean(ownerEmail && pickedEmail === ownerEmail);
    const rosterData = await getRosterData(false);
    const security = rosterData.summary?.security;
    const crossRef = rosterData.summary?.crossRef;
    const matches = security?.usersByEmail?.get(pickedEmail) || [];
    const selected = matches.find((u) => u.userId.toLowerCase() === userId.toLowerCase());
    if (!selected) {
      return res.status(403).json({ error: 'Selected account is not linked to the verified email address.' });
    }

    clearScopedCookie(res, EMAIL_PICK_COOKIE_NAME);
    const { user } = issueUserSession(res, selected, security, crossRef, 'email', {
      isOwnerEmail: isOwner,
      verifiedEmail: pickedEmail,
    });
    return res.json({ ok: true, status: 'authenticated', user });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Unable to complete email sign-in.' });
  }
});

app.post('/api/auth/login/twh', async (req, res) => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');

  if (!username || !password) {
    return res.status(400).json({ error: 'TroopWebHost User ID and password are required.' });
  }

  let config;
  try {
    config = getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  try {
    // 1. Verify user's credentials against TroopWebHost in an isolated disposable CookieJar
    const testSession = await authenticateTroopWebHost(
      { troopUrl: config.troopUrl, username, password },
      true,
      false, // NEVER overwrite shared service-account session!
    );

    if (!testSession || !testSession.isLoggedIn) {
      return res.status(401).json({ error: 'Invalid TroopWebHost User ID or password.' });
    }

    // 2. Look up authoritative user record & roles from cached 45973/46073 maps
    const rosterData = await getRosterData(false);
    const security = rosterData.summary.security;
    const crossRef = rosterData.summary.crossRef;
    let userRecord = security?.usersByUserId?.get(username.toLowerCase()) || null;

    if (!userRecord) {
      // Fallback if user was added to TWH after last cache refresh: trigger fresh roster fetch once
      const freshRoster = await getRosterData(true);
      userRecord = freshRoster.summary.security?.usersByUserId?.get(username.toLowerCase()) || {
        userId: username,
        name: username,
        displayName: username,
        isAdult: false,
        roles: [],
      };
      const { user } = issueUserSession(res, userRecord, freshRoster.summary.security, freshRoster.summary.crossRef, 'twh');
      return res.json({ ok: true, status: 'authenticated', user });
    }

    const { user } = issueUserSession(res, userRecord, security, crossRef, 'twh');
    return res.json({ ok: true, status: 'authenticated', user });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'TroopWebHost login verification failed.' });
  }
});

app.post('/api/auth/login/phone/start', async (req, res) => {
  const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
  if (!appSettings.enablePhoneLogin) {
    return res.status(403).json({
      error: 'Phone number login is disabled. Please sign in with your email code or TroopWebHost account.',
    });
  }
  const rawPhone = String(req.body?.phone || '').trim();
  const digitsList = extract10DigitPhones(rawPhone);
  if (digitsList.length === 0) {
    return res.status(400).json({ error: 'Please enter a valid 10-digit phone number.' });
  }
  const phone = digitsList[0];

  try {
    const rosterData = await getRosterData(false);
    const security = rosterData.summary.security;
    const crossRef = rosterData.summary.crossRef;
    const matches = security?.usersByPhone?.get(phone) || [];

    if (matches.length === 0) {
      return res.status(404).json({
        error: 'No troop account found for that phone number. Try signing in with your TroopWebHost User ID & password instead.',
      });
    }

    if (matches.length === 1) {
      const { user } = issueUserSession(res, matches[0], security, crossRef, 'phone');
      return res.json({ ok: true, status: 'authenticated', user });
    }

    // Multiple accounts share this number (e.g., spouses or parent + scout): return disambiguation list
    return res.json({
      ok: true,
      status: 'disambiguate',
      phone,
      matches: matches.map((u) => {
        const caps = resolveUserCapabilities(u, security);
        const primaryRole = getPrimaryRoleInfo(caps);
        return {
          userId: u.userId,
          displayName: u.displayName,
          isAdult: Boolean(u.isAdult),
          primaryRole,
          roleLabel: primaryRole.label,
        };
      }),
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Unable to look up phone number.' });
  }
});

app.post('/api/auth/login/phone/select', async (req, res) => {
  const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
  if (!appSettings.enablePhoneLogin) {
    return res.status(403).json({
      error: 'Phone number login is disabled. Please sign in with your email code or TroopWebHost account.',
    });
  }
  const rawPhone = String(req.body?.phone || '').trim();
  const userId = String(req.body?.userId || '').trim();
  const digitsList = extract10DigitPhones(rawPhone);

  if (digitsList.length === 0 || !userId) {
    return res.status(400).json({ error: 'Phone number and selected userId are required.' });
  }
  const phone = digitsList[0];

  try {
    const rosterData = await getRosterData(false);
    const security = rosterData.summary.security;
    const crossRef = rosterData.summary.crossRef;
    const matches = security?.usersByPhone?.get(phone) || [];
    const selected = matches.find((u) => u.userId.toLowerCase() === userId.toLowerCase());

    if (!selected) {
      return res.status(403).json({ error: 'Selected account does not match the provided phone number.' });
    }

    const { user } = issueUserSession(res, selected, security, crossRef, 'phone');
    return res.json({ ok: true, status: 'authenticated', user });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Unable to complete phone sign-in.' });
  }
});

app.post('/api/auth/login/demo', (req, res) => {
  if (process.env.ENABLE_DEMO_LOGIN !== 'true') {
    return res.status(403).json({ error: 'Demo login is disabled.' });
  }

  const preset = String(req.body?.preset || '').toLowerCase();
  const presets = {
    scout: {
      userId: 'demo-scout',
      name: 'Demo, Scout',
      displayName: 'Demo Scout',
      isAdult: false,
      roles: ['Scout'],
      capabilities: { canView: true, canDrive: false, canCoordinate: false, canAdmin: false },
    },
    driver: {
      userId: 'demo-driver',
      name: 'Demo, Driver',
      displayName: 'Demo Driver',
      isAdult: true,
      roles: ['Adult'],
      capabilities: { canView: true, canDrive: true, canCoordinate: false, canAdmin: false },
    },
    coordinator: {
      userId: 'demo-coordinator',
      name: 'Demo, Coordinator',
      displayName: 'Demo Coordinator',
      isAdult: true,
      roles: ['Adult', 'Event Planner'],
      capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: false },
    },
    admin: {
      userId: 'demo-admin',
      name: 'Demo, Admin',
      displayName: 'Demo Site Admin',
      isAdult: true,
      roles: ['Adult', 'Event Planner', 'Site Administrator'],
      capabilities: { canView: true, canDrive: true, canCoordinate: true, canAdmin: true },
    },
  };

  const chosen = presets[preset];
  if (!chosen) {
    return res.status(400).json({ error: 'Invalid demo preset. Use scout, driver, coordinator, or admin.' });
  }

  const now = Date.now();
  const payload = {
    sessionType: 'user_session',
    authMethod: 'demo',
    ...chosen,
    relatedScouts: [],
    role: chosen.capabilities.canCoordinate ? 'coordinator' : 'viewer',
    authAt: now,
    exp: now + getSessionMaxAgeMs(),
  };
  const token = createSignedToken(payload);
  setSessionCookie(res, token);
  return res.json({ ok: true, status: 'authenticated', user: payload });
});

// Programmatic Read-Only Viewer Token Exchange (appKey only)
app.post('/api/auth/token', (req, res) => {
  const { appKey } = req.body || {};
  const expectedKey = process.env.TROOP_APP_KEY || TROOP_APP_KEY;

  if (!appKey || typeof appKey !== 'string') {
    return res.status(400).json({ error: 'appKey is required.' });
  }

  const keyBuf = Buffer.from(appKey);
  const expKeyBuf = Buffer.from(expectedKey);
  const isValid = keyBuf.length === expKeyBuf.length && crypto.timingSafeEqual(keyBuf, expKeyBuf);

  if (!isValid) {
    return res.status(401).json({ error: 'Incorrect troop application key.' });
  }

  const now = Date.now();
  const expiresInMs = VIEWER_SESSION_TIMEOUT_MS;
  const payload = {
    role: 'viewer',
    authMethod: 'app_key',
    roles: ['Adult'],
    authAt: now,
    exp: now + expiresInMs,
  };
  const token = createSignedToken(payload);

  return res.status(200).json({
    ok: true,
    token,
    role: 'viewer',
    roles: payload.roles,
    expiresIn: Math.floor(expiresInMs / 1000),
    expiresInMs,
    expiresAt: payload.exp,
    authAt: payload.authAt,
  });
});

app.post('/api/export-roster', requireAppAuth, async (req, res) => {
  const { forceRefresh } = req.body || {};

  try {
    getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  try {
    const data = await getRosterData(Boolean(forceRefresh));
    return sendDownload(res, data.buffer, data.fresh);
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Scrape failed.' });
  }
});

app.get('/api/roster', requireUserAuth, async (req, res) => {
  try {
    const forceRefresh = req.query.forceRefresh === 'true';
    const user = req.user || {};
    const canSeeGroupComp = Boolean(user?.capabilities?.canCoordinate || user?.capabilities?.canAdmin);

    if (forceRefresh) {
      await getRosterData(true);
    } else if (!cache.rosterSummary) {
      await hydrateRosterFromStorage().catch(() => null);
      if (!cache.rosterSummary) {
        await getRosterData(false).catch(() => null);
      }
    } else {
      // Trigger non-blocking SWR background refresh if cached roster is past TTL
      await getRosterData(false).catch(() => null);
    }

    const photosPromise = forceRefresh
      ? getMemberPhotosMap({ forceRefresh: true }).catch(() => null)
      : (() => {
        if (!isTestEnvironment) {
          getMemberPhotosMap({ forceRefresh: false }).catch(() => {});
        }
        return Promise.resolve(null);
      })();

    const [profilesDoc, appSettings] = await Promise.all([
      readMemberProfiles().catch(() => ({ members: {} })),
      getAppSettings().catch(() => DEFAULT_APP_SETTINGS),
      photosPromise,
    ]);

    const summary = cache.rosterSummary;
    const uniqueMembers = Array.isArray(summary?.members)
      ? summary.members
      : (summary?.membersByName instanceof Map
        ? Array.from(new Set(summary.membersByName.values()))
        : []);
    const crossRef = summary?.crossRef || { adultToScouts: new Map(), scoutToParents: new Map() };
    const trainingMap = (canSeeGroupComp && cache.adultTrainingMap instanceof Map) ? cache.adultTrainingMap : new Map();

    const myName = String(user.name || user.displayName || '').trim();
    const myEmail = String(user.verifiedEmail || user.email || '').trim().toLowerCase();
    const linked = Array.isArray(user.relatedScouts) ? user.relatedScouts : [];
    const isOwnFamilyMember = (m) => {
      if (myName && areExactSamePersonName(m.name, myName)) return true;
      if (user.userId && m.userId && String(m.userId).toLowerCase() === String(user.userId).toLowerCase()) return true;
      if (!m.isAdult && linked.some((sc) => areExactSamePersonName(typeof sc === 'string' ? sc : (sc?.name || sc?.displayName || ''), m.name))) {
        return true;
      }
      if (!m.isAdult) {
        const sVars = getNameVariations(m.name);
        for (const v of sVars) {
          const parents = crossRef.scoutToParents?.get(v) || [];
          if (parents.some((p) => (myName && areExactSamePersonName(p.name, myName)) || (myEmail && String(p.email || '').toLowerCase() === myEmail))) {
            return true;
          }
        }
      }
      return false;
    };

    const members = uniqueMembers
      .filter((m) => m && m.name)
      .map((m) => {
        const isAdult = Boolean(m.isAdult);
        const ownFamily = isOwnFamilyMember(m);
        const canSeeDirectContact = isAdult || canSeeGroupComp || ownFamily;
        const mId = m.memberId || buildCanonicalMemberId(m) || '';
        const prof = getMemberProfileEntry(profilesDoc, {
          memberId: mId,
          twhMemberId: m.twhMemberId,
          userId: m.userId,
          name: m.name,
        });
        const photos = resolveMemberPhotoUrls(m);

        const base = {
          memberId: mId || null,
          twhMemberId: m.twhMemberId || null,
          name: m.name,
          displayName: m.displayName || toDisplayName(m.name),
          isAdult,
          isOwnFamily: ownFamily,
          patrol: m.patrol || '',
          rank: m.rank || '',
          leadership: m.leadership || '',
          age: isAdult ? '' : (m.age || ''),
          grade: isAdult ? '' : (m.grade || ''),
          photoThumbUrl: photos.photoThumbUrl,
          photoUrl: photos.photoUrl,
        };

        if (canSeeDirectContact) {
          base.cellPhone = m.cellPhone || '';
          base.homePhone = m.homePhone || '';
          base.workPhone = m.workPhone || '';
          base.email = m.email || '';
          base.email2 = m.email2 || '';
        }

        if (isAdult) {
          if (prof.venmoShareConsent && prof.venmoHandle) {
            base.venmoHandle = prof.venmoHandle;
          }
          const aVars = getNameVariations(m.name);
          let relScouts = [];
          for (const v of aVars) {
            const hit = crossRef.adultToScouts?.get(v);
            if (Array.isArray(hit) && hit.length > 0) {
              relScouts = hit;
              break;
            }
          }
          base.relatedScouts = relScouts.map((sc) => {
            const scRoster = resolveRosterMemberByIdentity(summary, sc, { isAdult: false }) || sc;
            return {
              memberId: scRoster.memberId || null,
              twhMemberId: scRoster.twhMemberId || null,
              name: scRoster.name || sc.name,
              displayName: scRoster.displayName || sc.displayName || toDisplayName(sc.name),
              patrol: scRoster.patrol || sc.patrol || '',
              relationship: sc.relationship || 'Parent',
            };
          });
        } else {
          base.boosterStatus = prof.boosterStatus || '';
          const sVars = getNameVariations(m.name);
          let rawParents = [];
          for (const v of sVars) {
            const hit = crossRef.scoutToParents?.get(v);
            if (Array.isArray(hit) && hit.length > 0) {
              rawParents = hit;
              break;
            }
          }
          base.parents = rawParents.map((p) => {
            const pRoster = resolveRosterMemberByIdentity(summary, p, { isAdult: true }) || {};
            const pPhotos = resolveMemberPhotoUrls({
              twhMemberId: p.twhMemberId || pRoster.twhMemberId,
              memberId: p.memberId || pRoster.memberId,
              name: p.name,
              isAdult: true,
            });
            const pEmail = String(p.email || pRoster.email || '').trim();
            const pEmail2Raw = String(p.email2 || pRoster.email2 || '').trim();
            const pEmail2 = (pEmail2Raw && pEmail && pEmail2Raw.toLowerCase() === pEmail.toLowerCase()) ? '' : pEmail2Raw;
            return {
              memberId: p.memberId || pRoster.memberId || null,
              twhMemberId: p.twhMemberId || pRoster.twhMemberId || null,
              name: p.name,
              displayName: p.displayName || toDisplayName(p.name),
              relationship: p.relationship || 'Parent',
              cellPhone: p.cellPhone || pRoster.cellPhone || '',
              homePhone: p.homePhone || pRoster.homePhone || '',
              workPhone: p.workPhone || pRoster.workPhone || '',
              email: pEmail,
              email2: pEmail2,
              photoThumbUrl: pPhotos.photoThumbUrl,
            };
          });
        }

        if (canSeeGroupComp || ownFamily) {
          const tInfo = isAdult ? resolveAdultTrainingInfo(trainingMap, m.name) : null;
          base.compliance = evaluateMemberCompliance(
            { ...m, boosterStatus: prof.boosterStatus || '' },
            {
              adultTrainingInfo: tInfo,
              targetDate: new Date(),
              annualMedFormDeadline: appSettings.annualMedFormDeadline,
            },
          );
        }

        return base;
      })
      .sort((a, b) => String(a.displayName || a.name).localeCompare(String(b.displayName || b.name)));

    return res.json({
      cachedAt: cache.rosterTimestamp ? new Date(cache.rosterTimestamp).toISOString() : new Date().toISOString(),
      photosCachedAt: cache.memberPhotosTimestamp ? new Date(cache.memberPhotosTimestamp).toISOString() : null,
      canSeeScoutContacts: canSeeGroupComp,
      canSeeCompliance: canSeeGroupComp,
      totalMembers: members.length,
      adultsCount: members.filter((m) => m.isAdult).length,
      scoutsCount: members.filter((m) => !m.isAdult).length,
      members,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to load troop roster.' });
  }
});

app.get(['/api/roster/summary', '/api/roster-summary'], requireAppAuth, async (req, res) => {
  const { forceRefresh } = req.query;

  try {
    getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  try {
    const data = await getRosterData(forceRefresh === 'true');
    return res.status(200).json({
      totalMembers: data.summary.totalMembers,
      scoutsCount: data.summary.scoutsCount,
      adultsCount: data.summary.adultsCount,
      cachedAt: data.cachedAt,
      fresh: data.fresh,
    });
  } catch (error) {
    console.warn('[Roster Summary] Failed to retrieve roster summary:', error.message || error);
    return res.status(500).json({ error: error.message || 'Failed to retrieve roster summary.' });
  }
});

const EVENT_SETTINGS_PATH = 'events/event-settings.json';

async function readEventSettings() {
  try {
    const data = await storage.readJson(EVENT_SETTINGS_PATH);
    return (data && typeof data === 'object' && !Array.isArray(data)) ? data : {};
  } catch {
    return {};
  }
}

function formatCompactDisplayName(fullName, nameMap = {}) {
  const raw = String(fullName || '').trim();
  if (!raw) return '';
  const mapped = nameMap?.[raw];
  if (typeof mapped === 'string' && mapped.trim()) return mapped.trim();
  if (mapped && typeof mapped === 'object') {
    const s = mapped.compact || mapped.short || mapped.shortName || mapped.display || '';
    if (typeof s === 'string' && s.trim()) return s.trim();
  }
  if (raw.includes(',')) {
    const [l, f] = raw.split(',').map((x) => x.trim());
    const first = (f || '').split(/\s+/)[0] || '';
    return first && l ? `${first} ${l[0]}.` : raw;
  }
  const parts = raw.split(/\s+/);
  return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0]}.` : raw;
}

function getUserMatchIdentity(user) {
  const myName = String(user?.name || user?.displayName || '').trim();
  const myTwhId = String(user?.twhMemberId || '').trim();
  const myUserId = String(user?.userId || '').trim();
  const myId = myTwhId || String(user?.memberId || '').trim() || (myUserId ? `user:${myUserId.toLowerCase()}` : '');
  const relatedScouts = (Array.isArray(user?.relatedScouts) ? user.relatedScouts : [])
    .map((r) => (typeof r === 'string' ? { name: r } : (r || {})))
    .filter((r) => r.name || r.twhMemberId || r.memberId);
  const relatedIds = relatedScouts.map((r) => r.twhMemberId || r.memberId).filter(Boolean);
  const relatedNames = relatedScouts.map((r) => r.name || r.displayName || '').filter(Boolean);
  return { myId, myTwhId, myUserId, myName, relatedScouts, relatedIds, relatedNames };
}

function enrichEventsWithCarpoolSettings(rawEvents, settings = {}) {
  return (Array.isArray(rawEvents) ? rawEvents : []).map((ev) => {
    const setting = settings[String(ev.id)];
    const isCarpoolHeuristic = Boolean(ev.isCarpoolCandidate);
    const carpoolOverride = typeof setting?.carpoolEnabled === 'boolean' ? setting.carpoolEnabled : null;
    return {
      ...ev,
      isCarpoolHeuristic,
      carpoolOverride,
      isCarpoolCandidate: carpoolOverride !== null ? carpoolOverride : isCarpoolHeuristic,
      pinned: Boolean(setting?.pinned),
      pinnedTitle: setting?.pinnedTitle || '',
      carpoolUpdatedAt: setting?.updatedAt || null,
      carpoolUpdatedBy: setting?.updatedBy || null,
    };
  });
}

function findDriverSidecarKey(eventState, identity) {
  const drivers = eventState?.drivers;
  if (!drivers || typeof drivers !== 'object' || !identity) return null;
  const ref = normalizeMemberRef(identity);
  if (!ref.twhMemberId && !ref.memberId && !ref.userId && !ref.name) return null;

  if (ref.twhMemberId && Object.prototype.hasOwnProperty.call(drivers, ref.twhMemberId)) {
    return ref.twhMemberId;
  }
  if (ref.memberId && Object.prototype.hasOwnProperty.call(drivers, ref.memberId)) {
    return ref.memberId;
  }
  if (ref.userId) {
    const uidKey = `user:${ref.userId.toLowerCase()}`;
    if (Object.prototype.hasOwnProperty.call(drivers, uidKey)) {
      return uidKey;
    }
  }

  for (const [k, entry] of Object.entries(drivers)) {
    if (!entry || typeof entry !== 'object') continue;
    if (ref.twhMemberId && (entry.twhMemberId === ref.twhMemberId || entry.driverId === ref.twhMemberId)) return k;
    if (ref.memberId && (entry.driverId === ref.memberId || entry.twhMemberId === ref.memberId)) return k;
    const entryUid = String(entry.userId || entry.updatedBy?.userId || '').trim().toLowerCase();
    if (ref.userId && entryUid && entryUid === ref.userId.toLowerCase()) return k;
  }

  if (!ref.name) return null;
  for (const [k, entry] of Object.entries(drivers)) {
    const candidateName = entry?.driverName || (!isCanonicalMemberIdString(k) ? k : '');
    if (candidateName && areExactSamePersonName(candidateName, ref.name)) {
      return k;
    }
  }
  return null;
}

function findDriverSidecar(eventState, identity) {
  const key = findDriverSidecarKey(eventState, identity);
  return key && eventState?.drivers ? eventState.drivers[key] : null;
}

function findMemberMapKey(memberMap, member) {
  if (!memberMap || typeof memberMap !== 'object' || !member) return null;
  const ref = normalizeMemberRef(member);
  if (ref.twhMemberId && Object.prototype.hasOwnProperty.call(memberMap, ref.twhMemberId)) {
    return ref.twhMemberId;
  }
  if (ref.memberId && Object.prototype.hasOwnProperty.call(memberMap, ref.memberId)) {
    return ref.memberId;
  }
  if (ref.userId) {
    const uidKey = `user:${ref.userId.toLowerCase()}`;
    if (Object.prototype.hasOwnProperty.call(memberMap, uidKey)) {
      return uidKey;
    }
  }
  for (const [k, entry] of Object.entries(memberMap)) {
    if (!entry || typeof entry !== 'object') continue;
    if (ref.twhMemberId && (entry.twhMemberId === ref.twhMemberId || entry.memberId === ref.twhMemberId)) return k;
    if (ref.memberId && (entry.memberId === ref.memberId || entry.twhMemberId === ref.memberId)) return k;
  }
  if (!ref.name) return null;
  const legacyNormKey = normalizeFullName(ref.name);
  if (legacyNormKey && Object.prototype.hasOwnProperty.call(memberMap, legacyNormKey)) {
    return legacyNormKey;
  }
  for (const [k, entry] of Object.entries(memberMap)) {
    const candidateName = entry?.name || (!isCanonicalMemberIdString(k) ? k : '');
    if (candidateName && areExactSamePersonName(candidateName, ref.name)) {
      return k;
    }
  }
  return null;
}

function findFamilyAttendanceKey(savedFamAtt, member) {
  return findMemberMapKey(savedFamAtt, member);
}

function findFamilyAttendanceEntry(savedFamAtt, member) {
  const key = findMemberMapKey(savedFamAtt, member);
  return key && savedFamAtt ? savedFamAtt[key] : null;
}

function findScoutTravelKey(scoutTravelMap, member) {
  return findMemberMapKey(scoutTravelMap, member);
}

function findScoutTravelEntry(scoutTravelMap, member) {
  const key = findMemberMapKey(scoutTravelMap, member);
  return key && scoutTravelMap ? scoutTravelMap[key] : null;
}

function normalizeLegTravelPlan(v) {
  const clean = String(v || '').trim().toLowerCase();
  if (clean === 'own_ride' || clean === 'own') return 'own_ride';
  if (clean === 'needs_ride' || clean === 'needs') return 'needs_ride';
  return '';
}

function buildDefaultTravelPlanView(rawEntry = null) {
  const toPlan = normalizeLegTravelPlan(rawEntry?.toPlan);
  const fromPlan = normalizeLegTravelPlan(rawEntry?.fromPlan);
  const answered = Boolean(rawEntry && (toPlan || fromPlan));
  return {
    answered,
    toPlan: toPlan || 'needs_ride',
    fromPlan: fromPlan || 'needs_ride',
    ownRideTo: toPlan === 'own_ride',
    ownRideFrom: fromPlan === 'own_ride',
    ownRideBoth: toPlan === 'own_ride' && fromPlan === 'own_ride',
    note: String(rawEntry?.note || '').trim(),
    updatedAt: rawEntry?.updatedAt || null,
  };
}

function normalizeSeatRequestsList(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .filter((r) => r && typeof r === 'object' && r.id)
    .map((r) => ({
      id: String(r.id),
      scoutMemberId: r.scoutMemberId || null,
      scoutTwhMemberId: r.scoutTwhMemberId || null,
      scoutName: String(r.scoutName || '').trim(),
      requestedByUserId: r.requestedByUserId || null,
      requestedByName: String(r.requestedByName || '').trim(),
      requestedByPhone: String(r.requestedByPhone || '').trim(),
      requestedByEmail: String(r.requestedByEmail || '').trim(),
      driverKey: r.driverKey || null,
      driverId: r.driverId || null,
      driverTwhMemberId: r.driverTwhMemberId || null,
      driverName: String(r.driverName || '').trim(),
      legs: Array.isArray(r.legs)
        ? r.legs.map((l) => String(l || '').trim().toUpperCase()).filter((l) => l === 'TO' || l === 'FROM')
        : [],
      note: String(r.note || '').trim(),
      status: ['pending', 'accepted', 'declined', 'cancelled'].includes(r.status) ? r.status : 'pending',
      createdAt: r.createdAt || null,
      updatedAt: r.updatedAt || null,
      resolvedAt: r.resolvedAt || null,
      resolvedBy: r.resolvedBy || null,
      responseNote: String(r.responseNote || '').trim(),
    }));
}

function getPendingSeatRequestsForScout(seatRequests, scoutRef, assignedToDriver = '', assignedFromDriver = '') {
  const list = normalizeSeatRequestsList(seatRequests);
  return list
    .filter((r) => r.status === 'pending' && matchesMemberIdentity({
      memberId: r.scoutMemberId,
      twhMemberId: r.scoutTwhMemberId,
      name: r.scoutName,
    }, scoutRef))
    .map((r) => {
      const remainingLegs = (r.legs || []).filter((leg) => (leg === 'TO' ? !assignedToDriver : !assignedFromDriver));
      return { ...r, remainingLegs };
    })
    .filter((r) => r.remainingLegs.length > 0);
}

function getPendingSeatRequestsForDriver(seatRequests, driverRef) {
  const list = normalizeSeatRequestsList(seatRequests);
  return list.filter((r) => r.status === 'pending' && matchesMemberIdentity({
    memberId: r.driverId || r.driverKey,
    twhMemberId: r.driverTwhMemberId,
    name: r.driverName,
  }, driverRef));
}

function applyScoutTravelAndComputeStats({
  scouts = [],
  drivers = [],
  eventState = null,
  rosterSummary = null,
  totalSeatsOffered = 0,
  adultRidersCount = 0,
} = {}) {
  const scoutTravelMap = (eventState?.scoutTravel && typeof eventState.scoutTravel === 'object')
    ? eventState.scoutTravel
    : {};
  const seatRequests = normalizeSeatRequestsList(eventState?.seatRequests);

  let totalAttendingScouts = 0;
  let assignedScoutsCount = 0;
  let unassignedScoutsCount = 0;
  let ownRideScoutsCount = 0;

  for (const s of scouts) {
    if (!s || typeof s !== 'object') continue;
    const rosterRec = (!s.memberId || !s.twhMemberId) && rosterSummary
      ? resolveRosterMemberByIdentity(rosterSummary, s)
      : null;
    if (rosterRec) {
      s.memberId = s.memberId || rosterRec.memberId || null;
      s.twhMemberId = s.twhMemberId || rosterRec.twhMemberId || null;
    }
    const rawTravel = findScoutTravelEntry(scoutTravelMap, s);
    s.travelPlan = buildDefaultTravelPlanView(rawTravel);

    const hasTo = Boolean(
      s.assignedDriverTo
      || (s.assignedDriver && (!s.rideDirection || s.rideDirection === 'Both' || s.rideDirection === 'To')),
    );
    const hasFrom = Boolean(
      s.assignedDriverFrom
      || (s.assignedDriver && (!s.rideDirection || s.rideDirection === 'Both' || s.rideDirection === 'From')),
    );

    s.pendingSeatRequests = getPendingSeatRequestsForScout(
      seatRequests,
      s,
      hasTo ? (s.assignedDriverTo || s.assignedDriver || 'assigned') : '',
      hasFrom ? (s.assignedDriverFrom || s.assignedDriver || 'assigned') : '',
    );

    if (s.attending === 'N') continue;
    totalAttendingScouts += 1;

    if (hasTo || hasFrom) {
      assignedScoutsCount += 1;
    }

    const needsTo = !hasTo && !s.travelPlan.ownRideTo;
    const needsFrom = !hasFrom && !s.travelPlan.ownRideFrom;
    if (needsTo || needsFrom) {
      unassignedScoutsCount += 1;
    }
    if (s.travelPlan.ownRideBoth && !hasTo && !hasFrom) {
      ownRideScoutsCount += 1;
    }
  }

  const scoutsNeedingCarpoolSeats = Math.max(0, totalAttendingScouts - ownRideScoutsCount);
  const seatBalance = totalSeatsOffered - (scoutsNeedingCarpoolSeats + adultRidersCount);

  return {
    totalAttendingScouts,
    assignedScoutsCount,
    unassignedScoutsCount,
    ownRideScoutsCount,
    scoutsNeedingCarpoolSeats,
    seatBalance,
  };
}

app.get('/api/events', requireAppAuth, async (req, res) => {
  const appSettings = await getAppSettings();
  const days = req.query.days ? parseInt(req.query.days, 10) : appSettings.eventHorizonDays;
  const forceRefresh = req.query.forceRefresh === 'true';

  try {
    getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  try {
    const [rawEvents, settings, existingSidecarIds] = await Promise.all([
      fetchUpcomingEvents({ days, forceRefresh, pastEventGraceDays: appSettings.pastEventGraceDays }),
      readEventSettings(),
      storage.listEventStateIds().catch(() => new Set()),
    ]);
    const events = enrichEventsWithCarpoolSettings(rawEvents, settings);

    // Stage 1 Instant Sidecar Pass: immediately hydrate saved My Car cards & event logistics from disk sidecars
    const { myId, myName } = getUserMatchIdentity(req.user);
    const sidecarSummaries = {};
    if (existingSidecarIds.size > 0) {
      const candidateSidecars = events.filter((ev) => existingSidecarIds.has(String(ev.id)));
      await Promise.all(candidateSidecars.map(async (ev) => {
        try {
          const eventState = await storage.getEventState(ev.id);
          if (eventState?.logistics) {
            ev.logistics = normalizeEventLogistics(eventState.logistics, appSettings.defaultGasCostPerMile);
          }
          if ((!myId && !myName) || !ev.isCarpoolCandidate) return;
          const mySidecar = findDriverSidecar(eventState, req.user);
          if (!mySidecar) return;
          const { myCar, isDriving } = buildCanonicalMyCarSummary({
            myDriver: null,
            myAdult: null,
            mySidecar,
            eventMeta: ev,
            nameMap: {},
            defaultDepartureLocation: appSettings.defaultDepartureLocation,
          });
          if (myCar) {
            sidecarSummaries[String(ev.id)] = {
              isSignedUp: Boolean(isDriving || myCar.attending === 'Y'),
              isDriving,
              fromSidecar: true,
              myCar,
              myScouts: [],
            };
          }
        } catch {
          // Non-fatal
        }
      }));
    }

    // Non-blocking background training warmup so All Cars compliance checks are warm before user interaction
    if (!isTestEnvironment && (!cache.adultTrainingMap || Date.now() - cache.adultTrainingTimestamp >= cache.adultTrainingTtlMs)) {
      getAdultTrainingData(false).catch(() => {});
    }

    return res.status(200).json({
      events,
      sidecarSummaries,
      eventHorizonDays: days,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to retrieve upcoming events.' });
  }
});

function buildCanonicalMyCarSummary({
  myDriver = null,
  myAdult = null,
  mySidecar = null,
  eventMeta = null,
  nameMap = {},
  defaultDepartureLocation = DEFAULT_APP_SETTINGS.defaultDepartureLocation,
} = {}) {
  if (!myDriver && !mySidecar) {
    return { myCar: null, isDriving: false };
  }

  const fallbackPlace = String(defaultDepartureLocation || DEFAULT_APP_SETTINGS.defaultDepartureLocation).trim() || 'Scout Cabin';
  const rawPlan = String(mySidecar?.drivingToFrom || myDriver?.drivingToFrom || 'To and From').trim();
  const isNotDriving = /^not\s*driving$/i.test(rawPlan);
  const isToOnly = /^to(\s*only)?$/i.test(rawPlan);
  const isFromOnly = /^from(\s*only)?$/i.test(rawPlan);
  const canonicalPlan = isNotDriving
    ? 'Not Driving'
    : (isToOnly ? 'To Only' : (isFromOnly ? 'From Only' : 'To and From'));
  const isDriving = !isNotDriving;

  const rawAtt = mySidecar?.attending ?? myDriver?.attending ?? myAdult?.attending ?? 'Y';
  const attending = String(rawAtt).toUpperCase() === 'N' ? 'N' : 'Y';

  const unwrapRiderName = (r) => (typeof r === 'string' ? r : (r?.name || r?.originalName || r?.matchedName || '')).trim();
  const toRidersRaw = (isNotDriving || isFromOnly
    ? []
    : (myDriver?.claimedRidersTo || myDriver?.claimedScoutsTo || myDriver?.assignedScoutsTo || mySidecar?.toRiders || [])
  ).map(unwrapRiderName).filter(Boolean);
  const fromRidersRaw = (isNotDriving || isToOnly
    ? []
    : (myDriver?.claimedRidersFrom || myDriver?.claimedScoutsFrom || myDriver?.assignedScoutsFrom || mySidecar?.fromRiders || [])
  ).map(unwrapRiderName).filter(Boolean);

  const baseSeats = myDriver ? Math.max(0, (parseInt(myDriver.seatBelts, 10) || parseInt(myDriver.seats, 10) || 0) - 1) : 0;
  const toSeats = isNotDriving || isFromOnly
    ? 0
    : (Number.isFinite(mySidecar?.toSeats) ? mySidecar.toSeats : (Number.isFinite(myDriver?.toSeats) ? myDriver.toSeats : baseSeats));
  const fromSeats = isNotDriving || isToOnly
    ? 0
    : (Number.isFinite(mySidecar?.fromSeats) ? mySidecar.fromSeats : (Number.isFinite(myDriver?.fromSeats) ? myDriver.fromSeats : baseSeats));

  const openSeatsTo = isNotDriving || isFromOnly ? 0 : Math.max(0, toSeats - toRidersRaw.length);
  const openSeatsFrom = isNotDriving || isToOnly ? 0 : Math.max(0, fromSeats - fromRidersRaw.length);

  const defaultStart = String(eventMeta?.start || '').trim();
  const defaultEnd = String(eventMeta?.end || '').trim();
  const departureToPlace = String(mySidecar?.departureToPlace || '').trim() || fallbackPlace;
  const departureFromPlace = String(mySidecar?.departureFromPlace || '').trim() || fallbackPlace;
  const departureToTime = String(mySidecar?.departureToTime || '').trim() || defaultStart;
  const departureFromTime = String(mySidecar?.departureFromTime || '').trim() || defaultEnd;

  return {
    isDriving,
    myCar: {
      drivingToFrom: canonicalPlan,
      attending,
      toSeats,
      fromSeats,
      toRiders: toRidersRaw.map((n) => ({ name: n, compact: formatCompactDisplayName(n, nameMap) })),
      fromRiders: fromRidersRaw.map((n) => ({ name: n, compact: formatCompactDisplayName(n, nameMap) })),
      openSeatsTo,
      openSeatsFrom,
      departureToTime,
      departureToPlace,
      departureFromTime,
      departureFromPlace,
      cargoNotes: String(mySidecar?.cargoNotes || '').trim(),
      note: String(mySidecar?.extendedNotes || myDriver?.cleanNote || '').trim(),
    },
  };
}

app.get('/api/events/my-signups', requireUserAuth, async (req, res) => {
  const appSettings = await getAppSettings();
  const days = req.query.days ? parseInt(req.query.days, 10) : appSettings.eventHorizonDays;

  try {
    getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  try {
    const [rawEvents, eventSettings, existingSidecarIds] = await Promise.all([
      fetchUpcomingEvents({ days, forceRefresh: false, pastEventGraceDays: appSettings.pastEventGraceDays }),
      readEventSettings(),
      storage.listEventStateIds().catch(() => new Set()),
    ]);
    const events = enrichEventsWithCarpoolSettings(rawEvents, eventSettings);
    const carpoolEvents = events.filter((ev) => ev.isCarpoolCandidate);
    const carpoolById = new Map(carpoolEvents.map((ev) => [String(ev.id), ev]));
    const carpoolEventIds = carpoolEvents.map((ev) => String(ev.id));

    const { myId, myName, relatedScouts, relatedNames } = getUserMatchIdentity(req.user);
    const participation = await fetchPlannedFutureParticipation({
      eventsList: events,
      menuItemId: appSettings.futureParticipationMenuItemId,
    });

    if (!participation.ok) {
      return res.status(200).json({
        discoverySource: 'fallback',
        matchedEventIds: carpoolEventIds.slice(0, 15),
        preliminarySummaries: {},
        scannedCount: carpoolEventIds.length,
      });
    }

    const matchedSet = new Set();
    const scoutsByEvent = new Map();
    const myAdultPresentByEvent = new Set();

    for (const row of participation.rows) {
      const rowRoster = cache.rosterSummary ? resolveRosterMemberByIdentity(cache.rosterSummary, row.participant) : null;
      const isMe = rowRoster
        ? matchesMemberIdentity(rowRoster, req.user)
        : Boolean(myName && areExactSamePersonName(row.participant, myName));
      const isMyScout = rowRoster
        ? relatedScouts.some((rs) => matchesMemberIdentity(rowRoster, rs))
        : relatedNames.some((rn) => areExactSamePersonName(row.participant, rn));
      if (!isMe && !isMyScout) continue;

      for (const rawEvId of row.eventIds) {
        const evId = String(rawEvId);
        if (!carpoolById.has(evId)) continue;
        matchedSet.add(evId);

        if (isMe && String(row.kind).toLowerCase() === 'adult') {
          myAdultPresentByEvent.add(evId);
        }
        if (isMyScout || String(row.kind).toLowerCase() === 'scout') {
          if (!scoutsByEvent.has(evId)) scoutsByEvent.set(evId, []);
          const list = scoutsByEvent.get(evId);
          const alreadyListed = list.some((s) => (
            rowRoster ? matchesMemberIdentity(s, rowRoster) : areExactSamePersonName(s.name, row.participant)
          ));
          if (!alreadyListed) {
            list.push({
              memberId: rowRoster?.memberId || null,
              twhMemberId: rowRoster?.twhMemberId || null,
              name: row.participant,
              compact: formatCompactDisplayName(row.participant),
              rideStatus: 'unassigned',
              assignedDriverTo: '',
              assignedDriverFrom: '',
            });
          }
        }
      }
    }

    // Also include any event where user has a saved sidecar (e.g., Driving Only with Attending=N)
    const sidecarSummaryById = {};
    if ((myId || myName) && existingSidecarIds.size > 0) {
      const sidecarCandidates = carpoolEventIds.filter((id) => existingSidecarIds.has(id));
      await Promise.all(sidecarCandidates.map(async (evId) => {
        try {
          const eventState = await storage.getEventState(evId);
          const mySidecar = findDriverSidecar(eventState, req.user);
          if (!mySidecar) return;
          const { myCar, isDriving } = buildCanonicalMyCarSummary({
            myDriver: null,
            myAdult: null,
            mySidecar,
            eventMeta: carpoolById.get(evId) || null,
            nameMap: {},
            defaultDepartureLocation: appSettings.defaultDepartureLocation,
          });
          if (isDriving || (myCar && myCar.attending === 'Y')) {
            matchedSet.add(evId);
            sidecarSummaryById[evId] = { myCar, isDriving };
          }
        } catch {
          // Non-fatal
        }
      }));
    }

    const matchedEventIds = carpoolEventIds.filter((id) => matchedSet.has(id));
    const preliminarySummaries = {};
    for (const evId of matchedEventIds) {
      const sideInfo = sidecarSummaryById[evId] || null;
      const myCar = sideInfo?.myCar || null;
      const isDrivingEv = Boolean(sideInfo?.isDriving && myCar);
      const rawScouts = scoutsByEvent.get(evId) || [];
      const myScouts = rawScouts.map((sc) => {
        if (!isDrivingEv) return sc;
        const matchRider = (arr) => (Array.isArray(arr) ? arr : []).some((r) => (
          r && (matchesMemberIdentity(sc, r) || (sc.name && r.name && areExactSamePersonName(sc.name, r.name)))
        ));
        const hasTo = matchRider(myCar.toRiders);
        const hasFrom = matchRider(myCar.fromRiders);
        if (!hasTo && !hasFrom) return sc;
        const drvDisplay = toDisplayName(myName);
        return {
          ...sc,
          rideStatus: (hasTo && hasFrom) ? 'both' : (hasTo ? 'to' : 'from'),
          assignedDriverTo: hasTo ? drvDisplay : sc.assignedDriverTo,
          assignedDriverFrom: hasFrom ? drvDisplay : sc.assignedDriverFrom,
        };
      });
      preliminarySummaries[evId] = {
        isSignedUp: true,
        isDriving: Boolean(sideInfo?.isDriving),
        preliminary: true,
        myCar,
        myScouts,
      };
    }

    return res.status(200).json({
      discoverySource: 'twh_59976',
      matchedEventIds,
      preliminarySummaries,
      scannedCount: carpoolEventIds.length,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to discover planned signups.' });
  }
});

app.get('/api/events/my-summary', requireUserAuth, async (req, res) => {
  const rawIds = String(req.query.ids || '').split(',').map((s) => s.trim()).filter((s) => /^\d+$/.test(s));
  const ids = Array.from(new Set(rawIds)).slice(0, 30);
  if (!ids.length) {
    return res.status(200).json({ summaries: {} });
  }

  try {
    getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  const appSettings = await getAppSettings();
  const existingSidecarIds = await storage.listEventStateIds().catch(() => new Set());
  const { relatedScouts } = getUserMatchIdentity(req.user);

  const summaries = {};
  const CONCURRENCY = 3;
  let idx = 0;

  async function worker() {
    while (idx < ids.length) {
      const eventId = ids[idx++];
      try {
        const [carpool, eventState] = await Promise.all([
          fetchEventCarpoolDetails({ eventId, forceRefresh: false, skipTraining: true }),
          existingSidecarIds.has(String(eventId))
            ? storage.getEventState(eventId).catch(() => null)
            : Promise.resolve(null),
        ]);
        const nameMap = carpool.nameMap || {};
        const drivers = Array.isArray(carpool.drivers) ? carpool.drivers : [];
        const adults = Array.isArray(carpool.adults) ? carpool.adults : [];
        const scouts = Array.isArray(carpool.scouts) ? carpool.scouts : [];

        const myDriver = drivers.find((d) => matchesMemberIdentity(d, req.user)) || null;
        const myAdult = adults.find((a) => matchesMemberIdentity(a, req.user)) || null;
        const mySidecar = findDriverSidecar(eventState, req.user);

        const myScouts = scouts
          .filter((s) => s.attending !== 'N' && (
            matchesMemberIdentity(s, req.user)
            || relatedScouts.some((rs) => matchesMemberIdentity(s, rs))
          ))
          .map((s) => ({
            memberId: s.memberId || null,
            twhMemberId: s.twhMemberId || null,
            name: s.name,
            compact: formatCompactDisplayName(s.name, nameMap),
            rideStatus: s.rideStatus || 'unassigned',
            assignedDriverTo: s.assignedDriverTo ? formatCompactDisplayName(s.assignedDriverTo, nameMap) : '',
            assignedDriverFrom: s.assignedDriverFrom ? formatCompactDisplayName(s.assignedDriverFrom, nameMap) : '',
          }));

        const { myCar, isDriving } = buildCanonicalMyCarSummary({
          myDriver,
          myAdult,
          mySidecar,
          eventMeta: carpool.meta || null,
          nameMap,
          defaultDepartureLocation: appSettings.defaultDepartureLocation,
        });

        const isAdultAttending = Boolean(myAdult && myAdult.attending !== 'N');
        const isSignedUp = Boolean(isDriving || isAdultAttending || myScouts.length > 0 || (myCar && myCar.attending === 'Y'));

        if (isSignedUp || myCar) {
          summaries[eventId] = {
            isSignedUp,
            isDriving,
            myCar,
            myScouts,
          };
        }
      } catch (err) {
        // Non-fatal: skip individual event errors so other summaries still load
        console.warn(`[Events my-summary] Skipping event ${eventId}:`, err.message || err);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, () => worker()));
  return res.status(200).json({ summaries });
});

app.post('/api/events/:id/carpool-setting', requireCoordinatorAuth, async (req, res) => {
  const eventId = String(req.params.id || '').trim();
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }

  const rawEnabled = req.body?.carpoolEnabled;
  if (rawEnabled !== true && rawEnabled !== false && rawEnabled !== null) {
    return res.status(400).json({ error: 'carpoolEnabled must be true, false, or null (auto).' });
  }

  try {
    const settings = await readEventSettings();
    const prevSetting = settings[eventId] || null;
    const prevValue = typeof prevSetting?.carpoolEnabled === 'boolean' ? prevSetting.carpoolEnabled : null;
    const nowIso = new Date().toISOString();
    const actor = {
      userId: req.user?.userId || null,
      displayName: req.user?.displayName || req.user?.name || 'Coordinator',
      authMethod: req.user?.authMethod || 'session',
    };

    if (rawEnabled === null) {
      if (prevSetting?.pinned) {
        settings[eventId] = {
          pinned: true,
          pinnedTitle: prevSetting.pinnedTitle || '',
          pinnedAt: prevSetting.pinnedAt || null,
          pinnedBy: prevSetting.pinnedBy || null,
          updatedAt: nowIso,
          updatedBy: actor,
        };
      } else {
        delete settings[eventId];
      }
    } else {
      settings[eventId] = {
        ...prevSetting,
        carpoolEnabled: rawEnabled,
        updatedAt: nowIso,
        updatedBy: actor,
      };
    }

    await storage.writeJson(
      EVENT_SETTINGS_PATH,
      settings,
      `events: set carpoolEnabled=${rawEnabled} for event ${eventId} by ${actor.displayName}`,
    );

    // Record timestamped, actor-attributed audit entry in top-level audit/audit-event-settings.jsonl
    storage.appendAuditEntry('settings', {
      eventId,
      entryType: 'change',
      action: 'carpool_setting_update',
      timestamp: nowIso,
      actor,
      changes: [
        {
          field: 'carpoolEnabled',
          from: prevValue,
          to: rawEnabled,
        },
      ],
      summary: rawEnabled === false
        ? `${actor.displayName} marked event #${eventId} as not providing troop carpool`
        : rawEnabled === true
          ? `${actor.displayName} enabled troop carpool for event #${eventId}`
          : `${actor.displayName} reset event #${eventId} carpool setting to automatic`,
    }).catch((err) => {
      console.warn(`[Audit] Failed to append carpool_setting_update for event ${eventId}:`, err.message || err);
    });

    return res.json({
      ok: true,
      eventId,
      carpoolOverride: rawEnabled,
      updatedAt: nowIso,
      updatedBy: actor,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to save event carpool setting.' });
  }
});

/**
 * Strip group-wide compliance fields from an event carpool payload unless the viewer is a Coordinator or Site Admin.
 * Own-family records remain intact so Parents/Drivers see their own warnings in Family Spotlight.
 */
function sanitizeCarpoolForViewer(carpool, user) {
  const canViewGroupCompliance = Boolean(user?.capabilities?.canCoordinate || user?.capabilities?.canAdmin);
  if (canViewGroupCompliance || !carpool || typeof carpool !== 'object') {
    return { ...carpool, canViewGroupCompliance };
  }

  const myName = String(user?.name || user?.displayName || '').trim();
  const myEmail = String(user?.verifiedEmail || user?.email || '').trim().toLowerCase();
  const linked = Array.isArray(user?.relatedScouts) ? user.relatedScouts : [];
  const isFamilyPerson = (name, parents) => {
    if (myName && areExactSamePersonName(name, myName)) return true;
    if (linked.some((sc) => areExactSamePersonName(typeof sc === 'string' ? sc : (sc?.name || sc?.displayName || ''), name))) {
      return true;
    }
    if (Array.isArray(parents)) {
      return parents.some((p) => (
        (myName && areExactSamePersonName(p.name, myName))
        || (myEmail && String(p.email || '').trim().toLowerCase() === myEmail)
      ));
    }
    return false;
  };

  const sanitizeDriver = (d) => {
    if (isFamilyPerson(d.name)) return d;
    const {
      eventCompliance: _ec,
      sytStatus: _syt,
      stateTraining: _st,
      bsaRegistered: _bsa,
      bsaRegistrationEnds: _bsaEnd,
      ...rest
    } = d;
    return { ...rest, isCompliant: true, isCompliantForEvent: true };
  };
  const sanitizeAdult = (a) => {
    if (isFamilyPerson(a.name)) return a;
    const {
      eventCompliance: _ec,
      sytStatus: _syt,
      stateTraining: _st,
      registered: _reg,
      ...rest
    } = a;
    return rest;
  };
  const sanitizeScout = (s) => {
    if (isFamilyPerson(s.name, s.parents)) return s;
    const {
      eventCompliance: _ec,
      permissionGiven: _perm,
      medicalNeeded: _medNeed,
      medicalPartA: _medA,
      medicalPartB: _medB,
      medicalPartC: _medC,
      bsaRegistered: _bsa,
      bsaRegistrationEnds: _bsaEnd,
      // Safer privacy policy: non-coordinators see parent/guardian contact info, not scout direct contact info
      phone: _ph,
      cellPhone: _cp,
      homePhone: _hp,
      workPhone: _wp,
      email: _em,
      email2: _em2,
      ...rest
    } = s;
    return rest;
  };

  return {
    ...carpool,
    canViewGroupCompliance: false,
    drivers: Array.isArray(carpool.drivers) ? carpool.drivers.map(sanitizeDriver) : [],
    adults: Array.isArray(carpool.adults) ? carpool.adults.map(sanitizeAdult) : [],
    scouts: Array.isArray(carpool.scouts) ? carpool.scouts.map(sanitizeScout) : [],
    seatRequests: Array.isArray(carpool.seatRequests)
      ? carpool.seatRequests.filter((r) => (
        isFamilyPerson(r.scoutName)
        || isFamilyPerson(r.driverName)
        || (user?.userId && r.requestedByUserId === user.userId)
      ))
      : [],
    stats: carpool.stats ? { ...carpool.stats, nonCompliantDriversCount: 0 } : carpool.stats,
  };
}

function extractNumericTwhMemberId(ref) {
  if (!ref) return '';
  const candidates = typeof ref === 'string'
    ? [ref]
    : [ref.twhMemberId, ref.memberId];
  for (const c of candidates) {
    const raw = String(c || '').trim();
    if (!raw) continue;
    const m = raw.match(/^(?:adult|scout):(\d+)$/i);
    if (m) return m[1];
    if (/^\d+$/.test(raw)) return raw;
  }
  return '';
}

function indexTwhEventParticipationRows($, form) {
  const byFieldName = new Map();
  const scope = (form && form.length) ? form : $.root();
  scope.find('input[name$="DATA73080"]').each((_, el) => {
    const $el = $(el);
    const type = String($el.attr('type') || '').toLowerCase();
    const fieldName = String($el.attr('name') || '').trim();
    // Skip TWH EasyForm tracking hidden inputs ("OLDCB...DATA73080") — only index live "CB...DATA73080" controls
    if (!fieldName || type === 'hidden') return;
    const prefixMatch = fieldName.match(/^(CB\d+ROW\d+)DATA73080$/i);
    if (!prefixMatch) return;
    const prefix = prefixMatch[1];

    if (!byFieldName.has(fieldName)) {
      let rowName = '';
      let twhNumericId = null;
      const linkInp = scope.find(`input[name="LINK${prefix}"]`).first();
      if (linkInp.length) {
        const rawLink = String(linkInp.val() || '').trim();
        if (rawLink) twhNumericId = rawLink;
      }
      $el.parents('tr').each((__, tr) => {
        if (rowName) return;
        const $tr = $(tr);
        const t = $tr.text().replace(/\s+/g, ' ').trim();
        if (t.length > 2000) return;
        if (!twhNumericId) {
          const rowLinkInp = $tr.find(`input[name="LINK${prefix}"]`).first();
          if (rowLinkInp.length) {
            const rawLink = String(rowLinkInp.val() || '').trim();
            if (rawLink) twhNumericId = rawLink;
          }
        }
        const nameLabel = $tr.find('span').filter((___, sp) => /^name$/i.test($(sp).text().trim())).first();
        if (nameLabel.length) {
          const nextEl = nameLabel.nextAll('div, span').first();
          rowName = (nextEl.length ? nextEl.text() : '')
            || nameLabel.parent().text().replace(/^Name\s*/i, '');
          rowName = rowName.replace(/\s+/g, ' ').trim();
        }
      });
      byFieldName.set(fieldName, { fieldName, prefix, twhNumericId, name: rowName, attending: '' });
    }
    const entry = byFieldName.get(fieldName);
    if ($el.is(':checked') || $el.attr('checked') !== undefined) {
      const val = String($el.val() || '').trim().toUpperCase();
      if (val === 'Y' || val === 'N' || val === '?') {
        entry.attending = val;
      }
    }
  });
  return Array.from(byFieldName.values()).filter((r) => r.name);
}

function parseTwhEventFormParticipationMap(html) {
  const map = new Map();
  if (!html) return map;
  const $ = cheerio.load(html);
  const rows = indexTwhEventParticipationRows($, $('form#easyform'));
  for (const row of rows) {
    if (!row.attending) continue;
    for (const v of getNameVariations(row.name)) {
      if (!map.has(v)) map.set(v, row.attending);
    }
  }
  return map;
}

function resolveAuthorizedFamilyMembers(user = {}, rosterSummary = null) {
  const myName = String(user?.name || user?.displayName || '').trim();
  const isAdult = Boolean(user?.isAdult);
  const crossRef = rosterSummary?.crossRef || { adultToScouts: new Map(), scoutToParents: new Map() };

  const selfRoster = resolveRosterMemberByIdentity(rosterSummary, {
    twhMemberId: user?.twhMemberId,
    memberId: user?.memberId,
    userId: user?.userId,
    name: myName,
  });
  const selfCanon = selfRoster?.name || myName;
  const family = [];
  const seenIds = new Set();
  const seenNameKeys = new Set();

  const addMember = (candidateRef, role, memberIsAdult, isSelf) => {
    const refObj = typeof candidateRef === 'string'
      ? (isCanonicalMemberIdString(candidateRef) ? { memberId: candidateRef } : { name: candidateRef })
      : (candidateRef || {});
    const rosterRec = resolveRosterMemberByIdentity(rosterSummary, refObj);
    const canonName = String(rosterRec?.name || refObj.name || refObj.displayName || '').trim();
    const memberId = rosterRec?.memberId || refObj.memberId || buildCanonicalMemberId(rosterRec || { ...refObj, name: canonName });
    const twhMemberId = rosterRec?.twhMemberId || refObj.twhMemberId || null;
    const userId = rosterRec?.userId || refObj.userId || null;
    if (!canonName && !twhMemberId && !memberId) return;

    const dedupId = twhMemberId || memberId;
    const vars = canonName ? getNameVariations(canonName) : [];
    if (dedupId && seenIds.has(dedupId)) return;
    if (!dedupId && vars.some((v) => seenNameKeys.has(v))) return;
    if (dedupId) seenIds.add(dedupId);
    vars.forEach((v) => seenNameKeys.add(v));

    family.push({
      memberId: memberId || null,
      twhMemberId,
      userId,
      name: canonName,
      displayName: rosterRec?.displayName || toDisplayName(canonName),
      compact: formatCompactDisplayName(canonName),
      role,
      isAdult: Boolean(memberIsAdult),
      isSelf: Boolean(isSelf),
    });
  };

  if (selfRoster || selfCanon || user?.twhMemberId || user?.memberId) {
    addMember({
      memberId: selfRoster?.memberId || user?.memberId,
      twhMemberId: selfRoster?.twhMemberId || user?.twhMemberId,
      userId: selfRoster?.userId || user?.userId,
      name: selfCanon,
    }, 'You', isAdult, true);
  }

  if (isAdult && (selfCanon || selfRoster)) {
    const scouts = [];
    const linked = Array.isArray(user?.relatedScouts) ? user.relatedScouts : [];
    linked.forEach((sc) => {
      if (sc) scouts.push(sc);
    });
    if (selfCanon) {
      for (const v of getNameVariations(selfCanon)) {
        const list = crossRef.adultToScouts?.get(v);
        if (Array.isArray(list)) {
          list.forEach((sc) => { if (sc) scouts.push(sc); });
        }
      }
    }

    // Collect household co-parents linked to the same scouts before listing scouts
    for (const sc of scouts) {
      const scObj = typeof sc === 'string' ? { name: sc } : sc;
      const sRoster = resolveRosterMemberByIdentity(rosterSummary, scObj);
      const sKey = sRoster?.name || scObj?.name || '';
      if (!sKey) continue;
      for (const sv of getNameVariations(sKey)) {
        const parents = crossRef.scoutToParents?.get(sv);
        if (Array.isArray(parents)) {
          parents.forEach((p) => {
            if (p && !matchesMemberIdentity(p, selfRoster || { ...user, name: selfCanon })) {
              addMember(p, 'Parent', true, false);
            }
          });
        }
      }
    }

    for (const sc of scouts) {
      addMember(sc, 'Scout', false, false);
    }
  }

  return family;
}

function applyFamilyAttendanceToEasyFormHtml(html, updates = []) {
  const $ = cheerio.load(html);
  const form = $('form#easyform');
  if (!form.length) {
    throw new Error('TroopWebHost event sign-up form was not found.');
  }

  const rows = indexTwhEventParticipationRows($, form);
  const overrideByField = new Map();
  const updatedMembers = [];

  for (const upd of updates) {
    const reqName = String(upd?.memberName || '').trim();
    const reqNumericId = extractNumericTwhMemberId(upd);
    const att = String(upd?.attending || '').trim().toUpperCase();
    if ((!reqName && !reqNumericId) || !['Y', 'N', '?'].includes(att)) {
      throw new Error(`Invalid attendance update for "${reqName || reqNumericId || 'member'}".`);
    }
    const matched = (reqNumericId
      ? rows.find((r) => r.twhNumericId && r.twhNumericId === reqNumericId)
      : null)
      || (reqName ? rows.find((r) => areExactSamePersonName(r.name, reqName)) : null);
    if (!matched) {
      throw new Error(`Member "${reqName || reqNumericId}" was not found in the TroopWebHost event sign-up table.`);
    }
    overrideByField.set(matched.fieldName, att);
    updatedMembers.push({
      twhNumericId: matched.twhNumericId || reqNumericId || null,
      memberName: matched.name,
      attending: att,
      fieldName: matched.fieldName,
    });
  }

  const payload = {};
  form.find('input, select, textarea').each((_, el) => {
    const $el = $(el);
    const name = $el.attr('name');
    if (!name || $el.is(':disabled')) return;
    const type = ($el.attr('type') || el.tagName).toLowerCase();

    if (overrideByField.has(name) && type !== 'hidden') {
      payload[name] = overrideByField.get(name);
      return;
    }

    if (type === 'radio') {
      if ($el.attr('checked') !== undefined) {
        payload[name] = $el.val() || '';
      }
    } else if (type === 'checkbox') {
      if ($el.attr('checked') !== undefined) {
        payload[name] = $el.val() || 'Y';
      }
    } else if (type === 'submit' || type === 'button') {
      // omit
    } else {
      payload[name] = $el.val() || '';
    }
  });

  const saveExitBtn = form.find('input[name="save exit"], button[name="save exit"]').first();
  payload.Selected_Action = saveExitBtn.length ? 'save exit' : 'save';
  payload.Selected_Button_ID = saveExitBtn.attr('id') || 'BUTTON36';

  return {
    actionPath: form.attr('action') || '/FormDetail.aspx',
    payload,
    updatedMembers,
  };
}

function buildEventMySummary({
  carpool = {},
  eventState = null,
  warmedHtml = null,
  warmedFetchedAt = null,
  participationMapOverride = null,
  user = {},
  rosterSummary = null,
  appSettings = DEFAULT_APP_SETTINGS,
} = {}) {
  const family = resolveAuthorizedFamilyMembers(user, rosterSummary);
  let participationMap = warmedHtml ? parseTwhEventFormParticipationMap(warmedHtml) : null;
  if (!participationMap && participationMapOverride) {
    if (participationMapOverride instanceof Map) {
      participationMap = participationMapOverride;
    } else if (typeof participationMapOverride === 'object') {
      participationMap = new Map(Object.entries(participationMapOverride));
    }
  }
  const drivers = Array.isArray(carpool?.drivers) ? carpool.drivers : [];
  const adults = Array.isArray(carpool?.adults) ? carpool.adults : [];
  const scouts = Array.isArray(carpool?.scouts) ? carpool.scouts : [];
  const nameMap = carpool?.nameMap || {};

  const myEmail = String(user?.verifiedEmail || user?.email || '').trim().toLowerCase();
  const findMemberRow = (list, targetRef, fallbackEmail = '') => list.find((r) => (
    matchesMemberIdentity(r, targetRef)
    || (fallbackEmail && String(r.email || '').trim().toLowerCase() === fallbackEmail)
  )) || null;

  const myDriver = findMemberRow(drivers, user, myEmail);
  const myAdult = findMemberRow(adults, user, myEmail);
  const mySidecar = findDriverSidecar(eventState, user);

  const { myCar, isDriving } = buildCanonicalMyCarSummary({
    myDriver,
    myAdult,
    mySidecar,
    eventMeta: carpool?.meta,
    nameMap,
    defaultDepartureLocation: appSettings?.defaultDepartureLocation || DEFAULT_APP_SETTINGS.defaultDepartureLocation,
  });

  const savedFamAtt = (eventState?.familyAttendance && typeof eventState.familyAttendance === 'object')
    ? eventState.familyAttendance
    : {};

  const myFamily = family.map((m) => {
    let attending = '';
    const storedEntry = findFamilyAttendanceEntry(savedFamAtt, m);
    const storedAtt = ['Y', 'N', '?'].includes(storedEntry?.attending) ? storedEntry.attending : '';
    const storedMs = storedEntry?.updatedAt ? Date.parse(storedEntry.updatedAt) : NaN;
    const isStoredNewerThanWarmup = Boolean(
      storedAtt
      && Number.isFinite(storedMs)
      && (!Number.isFinite(warmedFetchedAt) || storedMs > warmedFetchedAt),
    );

    if (isStoredNewerThanWarmup) {
      attending = storedAtt;
    } else if (participationMap && m.name) {
      for (const v of getNameVariations(m.name)) {
        if (participationMap.has(v)) {
          attending = participationMap.get(v);
          break;
        }
      }
    }
    const scoutRow = !m.isAdult ? findMemberRow(scouts, m) : null;
    const drvRow = m.isAdult ? findMemberRow(drivers, m) : null;
    const adultRow = m.isAdult ? findMemberRow(adults, m) : null;

    if (!attending) {
      if (drvRow?.attending === 'N' || adultRow?.attending === 'N' || scoutRow?.attending === 'N') {
        attending = 'N';
      } else if (drvRow || adultRow || scoutRow) {
        attending = 'Y';
      } else {
        attending = storedAtt || '?';
      }
    }

    let assignedDriverTo = '';
    let assignedDriverFrom = '';
    if (scoutRow) {
      const rawTo = scoutRow.assignedDriverTo
        || ((!scoutRow.rideDirection || scoutRow.rideDirection === 'Both' || scoutRow.rideDirection === 'To') ? scoutRow.assignedDriver : '');
      const rawFrom = scoutRow.assignedDriverFrom
        || ((!scoutRow.rideDirection || scoutRow.rideDirection === 'Both' || scoutRow.rideDirection === 'From') ? scoutRow.assignedDriver : '');
      assignedDriverTo = rawTo ? formatCompactDisplayName(rawTo, nameMap) : '';
      assignedDriverFrom = rawFrom ? formatCompactDisplayName(rawFrom, nameMap) : '';
    }

    const rawTravel = !m.isAdult ? findScoutTravelEntry(eventState?.scoutTravel, m) : null;
    const travelPlan = !m.isAdult
      ? (scoutRow?.travelPlan || buildDefaultTravelPlanView(rawTravel))
      : null;
    const pendingSeatRequests = !m.isAdult
      ? getPendingSeatRequestsForScout(eventState?.seatRequests, m, assignedDriverTo, assignedDriverFrom)
      : [];

    return {
      ...m,
      attending,
      assignedDriverTo,
      assignedDriverFrom,
      ...(travelPlan ? { travelPlan, pendingSeatRequests } : {}),
    };
  });

  const myPendingSeatRequests = getPendingSeatRequestsForDriver(eventState?.seatRequests, user).map((reqItem) => {
    const reqRoster = reqItem.requestedByUserId && rosterSummary
      ? resolveRosterMemberByIdentity(rosterSummary, { userId: reqItem.requestedByUserId })
      : null;
    return {
      ...reqItem,
      requestedByPhone: reqItem.requestedByPhone || cleanAndDedupePhones(reqRoster?.cellPhone || reqRoster?.phone || reqRoster?.homePhone || ''),
      requestedByEmail: reqItem.requestedByEmail || reqRoster?.email || '',
    };
  });

  return {
    isSignedUp: Boolean(isDriving || myFamily.some((m) => m.attending === 'Y')),
    isDriving,
    myCar,
    myFamily,
    myPendingSeatRequests,
  };
}

app.get('/api/events/:id/carpool', requireAppAuth, async (req, res) => {
  const eventId = req.params.id;
  const forceAll = req.query.forceAll === 'true';
  const forceRefresh = req.query.forceRefresh === 'true' || forceAll;

  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }

  try {
    getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  try {
    if (!cache.rosterSummary) {
      await hydrateRosterFromStorage().catch(() => null);
    }
    const includeDetails = req.query.includeDetails !== '0' && req.query.includeDetails !== 'false';
    const canSeeGroupComp = Boolean(req.user?.capabilities?.canCoordinate || req.user?.capabilities?.canAdmin);
    const skipTraining = !includeDetails && !canSeeGroupComp;
    const [settings, eventState, appSettings] = await Promise.all([
      readEventSettings(),
      storage.getEventState(eventId).catch(() => null),
      getAppSettings().catch(() => DEFAULT_APP_SETTINGS),
    ]);
    const evKey = String(eventId);
    const cachedCarpool = await fetchEventCarpoolDetails({
      eventId,
      forceRefresh,
      forceAll,
      skipTraining,
      includeDetails,
      prefetchedEventState: eventState,
      prefetchedAppSettings: appSettings,
    });
    // Always re-apply fresh JSON sidecar (logistics, scoutTravel, seatRequests) onto cached TWH CSVs
    const carpoolScouts = Array.isArray(cachedCarpool.scouts) ? cachedCarpool.scouts.map((s) => ({ ...s })) : [];
    const totalSeatsOffered = (cachedCarpool.drivers || [])
      .filter((d) => d.attending === 'Y' && Number(d.seats) > 0)
      .reduce((sum, d) => sum + Math.max(0, Number(d.seats) - 1), 0);
    const freshCap = applyScoutTravelAndComputeStats({
      scouts: carpoolScouts,
      drivers: cachedCarpool.drivers || [],
      eventState,
      rosterSummary: cache.rosterSummary,
      totalSeatsOffered,
      adultRidersCount: cachedCarpool.stats?.adultRidersCount || 0,
    });
    const freshLogistics = normalizeEventLogistics(eventState?.logistics || {}, appSettings.defaultGasCostPerMile);
    const carpool = {
      ...cachedCarpool,
      logistics: freshLogistics,
      scouts: carpoolScouts,
      scoutTravel: eventState?.scoutTravel || {},
      seatRequests: normalizeSeatRequestsList(eventState?.seatRequests),
      stats: {
        ...(cachedCarpool.stats || {}),
        totalAttendingScouts: freshCap.totalAttendingScouts,
        assignedScoutsCount: freshCap.assignedScoutsCount,
        unassignedScoutsCount: freshCap.unassignedScoutsCount,
        ownRideScoutsCount: freshCap.ownRideScoutsCount,
        totalAttendees: freshCap.totalAttendingScouts + (cachedCarpool.stats?.totalAttendingAdults || 0),
        seatBalance: freshCap.seatBalance,
      },
    };
    const setting = settings[evKey] || null;
    const cachedEv = (Array.isArray(cache.events) ? cache.events : []).find((e) => String(e.id) === evKey);
    const isCarpoolHeuristic = cachedEv
      ? Boolean(cachedEv.isCarpoolCandidate)
      : (carpool.meta && typeof carpool.meta.isCarpoolCandidate === 'boolean' ? carpool.meta.isCarpoolCandidate : true);
    const carpoolOverride = typeof setting?.carpoolEnabled === 'boolean' ? setting.carpoolEnabled : null;
    const isCarpoolCandidate = carpoolOverride !== null ? carpoolOverride : isCarpoolHeuristic;
    const warmedEntry = cachedEventForms.get(evKey);
    let fallbackPart = cache.participationByEventId.get(evKey) || null;
    if (!warmedEntry && !fallbackPart && !isTestEnvironment && (storage.mode === 'fs' || storage.mode === 'hybrid')) {
      const diskPart = await storage.getCache(`event-participation-${evKey}`).catch(() => null);
      if (diskPart && diskPart.map && typeof diskPart.map === 'object') {
        fallbackPart = diskPart;
        cache.participationByEventId.set(evKey, diskPart);
      }
    }
    if (!warmedEntry && !isTestEnvironment) {
      getWarmedEventForm(evKey, false).catch(() => {});
    }
    const effectiveFetchedAt = warmedEntry?.fetchedAt ?? (fallbackPart?.fetchedAt ?? null);
    const mySummary = buildEventMySummary({
      carpool,
      eventState,
      warmedHtml: warmedEntry?.html || null,
      warmedFetchedAt: effectiveFetchedAt,
      participationMapOverride: !warmedEntry ? fallbackPart?.map || null : null,
      user: req.user,
      rosterSummary: cache.rosterSummary,
      appSettings,
    });
    const responseCarpool = sanitizeCarpoolForViewer(carpool, req.user);
    const canCoordForSignup = Boolean(
      req.user?.capabilities?.canCoordinate
      || req.user?.capabilities?.canAdmin
      || req.user?.canCoordinate
      || req.user?.isSiteAdmin,
    );
    const signupWindow = evaluateEventSignupWindow(carpool.twhDetails || null, {
      isCoordinator: canCoordForSignup,
      eventStartDate: carpool.meta?.start || '',
      eventEndDate: carpool.meta?.end || '',
    });

    return res.status(200).json({
      ...responseCarpool,
      mySummary,
      signupWindow,
      defaultDepartureLocation: appSettings.defaultDepartureLocation || DEFAULT_APP_SETTINGS.defaultDepartureLocation,
      sidecar: eventState || { eventId: String(eventId), drivers: {} },
      carpoolStatus: {
        isCarpoolHeuristic,
        carpoolOverride,
        isCarpoolCandidate,
      },
    });
  } catch (error) {
    console.error(`[Carpool ${eventId}] Error:`, error?.message || error);
    return res.status(500).json({ error: error.message || 'Failed to retrieve event carpool details.' });
  }
});

app.get('/api/events/:id/carpool.xlsx', requireAppAuth, async (req, res) => {
  const eventId = req.params.id;
  const forceRefresh = req.query.forceRefresh === 'true';

  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }

  try {
    getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  try {
    const carpool = await fetchEventCarpoolDetails({ eventId, forceRefresh });
    let rosterSummary = null;
    try {
      const rosterData = await getRosterData(false);
      rosterSummary = rosterData.summary;
    } catch {
      // Best-effort roster lookup
    }

    const workbook = await buildCarpoolWorkbook(carpool, rosterSummary);

    const safeTitle = (carpool.meta?.title || 'event').replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="carpool_${eventId}_${safeTitle}.xlsx"`);

    await workbook.xlsx.write(res);
    res.end();
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to generate carpool spreadsheet.' });
  }
});

app.post('/api/events/:id/carpool.xlsx', requireAppAuth, async (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }

  try {
    getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  try {
    const carpool = await fetchEventCarpoolDetails({ eventId, forceRefresh: false });
    let rosterSummary = null;
    try {
      const rosterData = await getRosterData(false);
      rosterSummary = rosterData.summary;
    } catch {
      // Best-effort roster lookup
    }

    const customState = req.body || null;
    const workbook = await buildCarpoolWorkbook(carpool, rosterSummary, customState);

    const safeTitle = (carpool.meta?.title || 'event').replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="carpool_${eventId}_${safeTitle}.xlsx"`);

    await workbook.xlsx.write(res);
    res.end();
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to generate carpool spreadsheet.' });
  }
});

app.get('/api/events/:id/tabular.xlsx', requireAppAuth, async (req, res) => {
  const eventId = req.params.id;
  const forceRefresh = req.query.forceRefresh === 'true';

  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }

  try {
    getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  try {
    const carpool = await fetchEventCarpoolDetails({ eventId, forceRefresh });
    let rosterSummary = null;
    try {
      const rosterData = await getRosterData(false);
      rosterSummary = rosterData.summary;
    } catch {
      // Best-effort roster lookup
    }

    const columns = req.query.columns ? req.query.columns.split(',').map(c => c.trim()).filter(Boolean) : null;
    const splitTripLegs = req.query.splitTripLegs !== 'false';
    const includeOpenSeats = req.query.includeOpenSeats !== 'false';
    const includeUnassigned = req.query.includeUnassigned !== 'false';

    const workbook = await buildTabularWorkbook(carpool, rosterSummary, null, {
      columns,
      splitTripLegs,
      includeOpenSeats,
      includeUnassigned,
    });

    const safeTitle = (carpool.meta?.title || 'event').replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="carpool_tabular_${eventId}_${safeTitle}.xlsx"`);

    await workbook.xlsx.write(res);
    res.end();
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to generate tabular carpool spreadsheet.' });
  }
});

app.post('/api/events/:id/tabular.xlsx', requireAppAuth, async (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }

  try {
    getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  try {
    const carpool = await fetchEventCarpoolDetails({ eventId, forceRefresh: false });
    let rosterSummary = null;
    try {
      const rosterData = await getRosterData(false);
      rosterSummary = rosterData.summary;
    } catch {
      // Best-effort roster lookup
    }

    const { customState, columns, splitTripLegs, includeOpenSeats, includeUnassigned } = req.body || {};

    const workbook = await buildTabularWorkbook(carpool, rosterSummary, customState, {
      columns,
      splitTripLegs: splitTripLegs !== false,
      includeOpenSeats: includeOpenSeats !== false,
      includeUnassigned: includeUnassigned !== false,
    });

    const safeTitle = (carpool.meta?.title || 'event').replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="carpool_tabular_${eventId}_${safeTitle}.xlsx"`);

    await workbook.xlsx.write(res);
    res.end();
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to generate tabular carpool spreadsheet.' });
  }
});

function normalizeCommentForComparison(c) {
  if (!c || typeof c !== 'string') return '';
  return c
    .trim()
    .replace(/\s+/g, ' ')                          // collapse multiple whitespace
    .replace(/\.{2,}/g, '.')                       // collapse .. to .
    .replace(/\b([A-Za-z]+ [A-Z])\.(?=[,\s]|$)/g, '$1') // normalize initial period (Iris K. -> Iris K)
    .replace(/[.,;:]+$/, '')                       // strip trailing punctuation
    .replace(/\b(both|to|from)\b/gi, (m) => m.toUpperCase()) // normalize trip leg casing
    .trim();
}

function areCommentsFunctionallyEquivalent(c1, c2) {
  if (!c1 && !c2) return true;
  if (!c1 || !c2) return false;
  return normalizeCommentForComparison(c1).toLowerCase() === normalizeCommentForComparison(c2).toLowerCase();
}

const cachedEventForms = new Map(); // eventId -> { eventId, html, actionUrl, signupDetailUrl, fetchedAt, durationMs }
const activeWarmupPromises = new Map(); // eventId -> Promise

async function getWarmedEventForm(eventId, forceFresh = false) {
  if (!cachedAppSettings) await getAppSettings().catch(() => null);
  const normId = String(eventId);
  const cached = cachedEventForms.get(normId);
  const now = Date.now();
  if (!forceFresh && cached && (now - cached.fetchedAt < EVENT_FORM_TTL_MS)) {
    return { form: cached, fromCache: true, ageMs: now - cached.fetchedAt };
  }

  if (activeWarmupPromises.has(normId)) {
    const form = await activeWarmupPromises.get(normId);
    return { form, fromCache: false, ageMs: 0 };
  }

  const warmupPromise = (async () => {
    try {
      const config = getTroopWebHostConfig();
      let session = await authenticateTroopWebHost(config);
      let { client, rootUrl, loginUrl } = session;

      let signupDetailUrl = new URL(
        `/FormDetail.aspx?Menu_Item_ID=45926&Form_ID=3707&FK=0&ID=${eventId}&Stack=2`,
        loginUrl,
      ).toString();

      const t0 = Date.now();
      let getRes = await client.get(signupDetailUrl, {
        headers: { Referer: `${rootUrl}/Index.htm` },
        timeout: { request: 25000 },
      });

      let $ = cheerio.load(getRes.body);
      let form = $('form#easyform');

      // If easyform is missing (e.g. session expired on TWH), refresh session and retry once
      if (form.length === 0) {
        invalidateTwhSession();
        session = await authenticateTroopWebHost(config, true);
        client = session.client;
        rootUrl = session.rootUrl;
        loginUrl = session.loginUrl;

        signupDetailUrl = new URL(
          `/FormDetail.aspx?Menu_Item_ID=45926&Form_ID=3707&FK=0&ID=${eventId}&Stack=2`,
          loginUrl,
        ).toString();

        getRes = await client.get(signupDetailUrl, {
          headers: { Referer: `${rootUrl}/Index.htm` },
          timeout: { request: 25000 },
        });
        $ = cheerio.load(getRes.body);
        form = $('form#easyform');
      }

      if (form.length === 0) {
        throw new Error('TroopWebHost event sign-up form was not found.');
      }

      const actionUrl = new URL(form.attr('action') || '/FormDetail.aspx', signupDetailUrl).toString();

      const warmed = {
        eventId: normId,
        html: getRes.body,
        actionUrl,
        signupDetailUrl,
        fetchedAt: Date.now(),
        durationMs: Date.now() - t0,
      };

      cachedEventForms.set(normId, warmed);
      try {
        const partMap = parseTwhEventFormParticipationMap(warmed.html);
        const partBundle = {
          eventId: normId,
          fetchedAt: warmed.fetchedAt,
          map: Object.fromEntries(partMap.entries()),
        };
        cache.participationByEventId.set(normId, partBundle);
        if (!isTestEnvironment && (storage.mode === 'fs' || storage.mode === 'hybrid')) {
          storage.setCache(`event-participation-${normId}`, partBundle).catch(() => {});
        }
      } catch {
        // Non-blocking participation cache update
      }
      console.log(`[TWH Warmup] Event ${eventId} form pre-warmed in ${warmed.durationMs}ms`);
      return warmed;
    } finally {
      activeWarmupPromises.delete(normId);
    }
  })();

  activeWarmupPromises.set(normId, warmupPromise);
  const form = await warmupPromise;
  return { form, fromCache: false, ageMs: 0 };
}

async function updateEventDriverInTWH({
  eventId,
  driverName,
  updatedComment,
  passengerSeats,
  drivingToFrom,
  isDriver,
  attending,
  baselineComment,
  force = false,
}) {
  const tSaveStart = Date.now();
  const config = getTroopWebHostConfig();
  let session = await authenticateTroopWebHost(config);
  let { client } = session;

  const { form: warmedForm, fromCache, ageMs } = await getWarmedEventForm(eventId, Boolean(force && !cachedEventForms.has(String(eventId))));
  const getDuration = fromCache ? 0 : (warmedForm.durationMs || 0);

  let $ = cheerio.load(warmedForm.html);
  let form = $('form#easyform');
  const actionUrl = warmedForm.actionUrl;
  const signupDetailUrl = warmedForm.signupDetailUrl;

  function normName(n) {
    return (n || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  let targetPrefix = null;
  let targetAttendingInputName = null;
  let currentLiveComment = '';
  let foundMemberName = '';

  $('tr').each((_, tr) => {
    const $tr = $(tr);
    let rowName = '';
    $tr.find('span').each((_, span) => {
      if ($(span).text().trim().toLowerCase() === 'name') {
        const nextDiv = $(span).nextAll('div').first();
        if (nextDiv.length > 0) {
          rowName = nextDiv.text().trim();
        }
      }
    });

    if (
      rowName
      && (normName(rowName) === normName(driverName)
        || areExactSamePersonName(rowName, driverName)
        || rowName.includes(driverName))
    ) {
      foundMemberName = rowName;
      $tr.find('input').each((_, inp) => {
        const name = $(inp).attr('name') || '';
        const match = name.match(/^(CB\d+ROW\d+)DATA/);
        if (match) {
          targetPrefix = match[1];
        }
      });
      // Detect Participation / Attending input dynamically if present on the row
      if (targetPrefix && $tr.find(`input[name="${targetPrefix}DATA73080"]`).length > 0) {
        targetAttendingInputName = `${targetPrefix}DATA73080`;
      } else {
        $tr.find('span').each((_, span) => {
          const lbl = $(span).text().trim().toLowerCase();
          if (lbl === 'participation' || lbl === 'attending' || lbl === 'signed up' || lbl === 'sign up' || lbl === 'going') {
            const inp = $(span).closest('td').find('input, select').first();
            const n = inp.attr('name');
            if (n && n.startsWith(targetPrefix || 'CB')) {
              targetAttendingInputName = n;
            }
          }
        });
      }
      if (targetPrefix) {
        currentLiveComment = $tr.find(`input[name="${targetPrefix}DATA73079"]`).val() || '';
      }
    }
  });

  if (!targetPrefix) {
    throw new Error(`Driver "${driverName}" was not found in the TroopWebHost event sign-up table.`);
  }

  // Dirty / Conflict check (uses functional equivalence: ignores whitespace, initial periods, casing, trailing punctuation)
  const isLiveMatchingProposed = areCommentsFunctionallyEquivalent(currentLiveComment, updatedComment);
  const isLiveMatchingBaseline = areCommentsFunctionallyEquivalent(currentLiveComment, baselineComment);

  if (!force && baselineComment !== undefined && !isLiveMatchingProposed && !isLiveMatchingBaseline) {
    return {
      conflict: true,
      driverName: foundMemberName,
      liveComment: currentLiveComment,
      proposedComment: updatedComment,
      message: `Conflict detected: ${foundMemberName}'s comment in TWH is "${currentLiveComment}", which differs from your baseline "${baselineComment}".`,
    };
  }

  const commentInputName = `${targetPrefix}DATA73079`;
  const seatsInputName = `${targetPrefix}DATA159284`;
  const directionInputName = `${targetPrefix}DATA159283`;
  const driverCheckboxName = `${targetPrefix}DATA73081`;

  const payload = {};

  form.find('input, select, textarea').each((_, el) => {
    const $el = $(el);
    const name = $el.attr('name');
    if (!name || $el.is(':disabled')) return;

    const type = ($el.attr('type') || el.tagName).toLowerCase();

    // Overrides for target driver
    if (targetAttendingInputName && name === targetAttendingInputName && attending !== undefined) {
      const rawAtt = String(attending).trim().toUpperCase();
      const normAtt = (attending === true || rawAtt === 'Y' || rawAtt === 'YES')
        ? 'Y'
        : (rawAtt === '?' || rawAtt === 'UNKNOWN' ? '?' : 'N');
      if (type === 'checkbox') {
        payload[name] = normAtt === 'Y' ? ($el.val() || 'Y') : '';
      } else {
        payload[name] = normAtt;
      }
      return;
    }
    if (name === commentInputName) {
      if (updatedComment !== undefined) {
        payload[name] = updatedComment;
        return;
      }
    }
    if (name === seatsInputName) {
      if (passengerSeats !== undefined) {
        const pSeats = parseInt(passengerSeats, 10) || 0;
        const wantDriver = isDriver !== undefined ? Boolean(isDriver) : (pSeats > 0);
        payload[name] = wantDriver ? String(pSeats + 1) : '0';
        return;
      }
    }
    if (name === directionInputName) {
      if (drivingToFrom !== undefined) {
        payload[name] = toTwhDrivingDirection(drivingToFrom);
        return;
      }
    }
    if (name === driverCheckboxName) {
      if (isDriver !== undefined || passengerSeats !== undefined) {
        const pSeats = passengerSeats !== undefined ? (parseInt(passengerSeats, 10) || 0) : 1;
        const wantDriver = isDriver !== undefined ? Boolean(isDriver) : (pSeats > 0);
        payload[name] = wantDriver ? 'Y' : '';
        return;
      }
    }

    if (type === 'radio') {
      if ($el.attr('checked') !== undefined) {
        payload[name] = $el.val() || '';
      }
    } else if (type === 'checkbox') {
      if ($el.attr('checked') !== undefined) {
        payload[name] = $el.val() || 'Y';
      }
    } else if (type === 'submit' || type === 'button') {
      // omit
    } else {
      payload[name] = $el.val() || '';
    }
  });

  payload.Selected_Action = 'save exit';
  payload.Selected_Button_ID = 'BUTTON36';

  const tPostStart = Date.now();
  const postRes = await client.post(actionUrl, {
    form: payload,
    followRedirect: false,
    headers: { Referer: signupDetailUrl },
    timeout: { request: 25000 },
  });
  const postDuration = Date.now() - tPostStart;
  const totalDuration = Date.now() - tSaveStart;

  const isRedirect = postRes.statusCode === 302 || Boolean(postRes.headers?.location);
  const isInitError = (postRes.body && typeof postRes.body === 'string' && postRes.body.includes('Initialization Error'));

  if (!isRedirect || isInitError) {
    cachedEventForms.delete(String(eventId));
    invalidateTwhSession();

    // Auto-recovery: if we used a cached form and TWH rejected it, retry fresh once
    if (fromCache) {
      console.log(`[TWH Save] Form submission with cached form failed (HTTP ${postRes.statusCode}), retrying fresh...`);
      return updateEventDriverInTWH({
        eventId,
        driverName,
        updatedComment,
        passengerSeats,
        drivingToFrom,
        isDriver,
        attending,
        baselineComment,
        force: true,
      });
    }

    const detail = isInitError
      ? 'TroopWebHost rejected the update with an "Initialization Error" (comment exceeds 100-character limit or session timed out).'
      : `TroopWebHost did not save the changes (returned HTTP ${postRes.statusCode}).`;
    throw new Error(`Failed to update driver in TroopWebHost: ${detail}`);
  }

  cache.carpoolByEventId.delete(String(eventId));
  // Invalidate old cached form and immediately pre-warm in the background with fresh state
  cachedEventForms.delete(String(eventId));
  getWarmedEventForm(eventId, true).catch(() => {});

  console.log(`[TWH Save] Event ${eventId} driver "${foundMemberName || driverName}": Form GET took ${getDuration}ms (cached: ${fromCache}), POST save took ${postDuration}ms (total: ${totalDuration}ms)`);

  return {
    success: true,
    conflict: false,
    driverName: foundMemberName,
    updatedComment,
    passengerSeats,
    drivingToFrom,
    statusCode: postRes.statusCode,
  };
}

async function updateFamilyAttendanceInTWH({ eventId, updates = [], force = false }) {
  const config = getTroopWebHostConfig();
  const session = await authenticateTroopWebHost(config);
  const { client } = session;

  const { form: warmedForm, fromCache } = await getWarmedEventForm(
    eventId,
    Boolean(force || !cachedEventForms.has(String(eventId))),
  );
  const prepared = applyFamilyAttendanceToEasyFormHtml(warmedForm.html, updates);
  const actionUrl = new URL(prepared.actionPath || '/FormDetail.aspx', warmedForm.signupDetailUrl).toString();

  const postRes = await client.post(actionUrl, {
    form: prepared.payload,
    followRedirect: false,
    headers: { Referer: warmedForm.signupDetailUrl },
    timeout: { request: 25000 },
  });

  const isRedirect = postRes.statusCode === 302 || Boolean(postRes.headers?.location);
  const isInitError = (postRes.body && typeof postRes.body === 'string' && postRes.body.includes('Initialization Error'));

  if (!isRedirect || isInitError) {
    cachedEventForms.delete(String(eventId));
    invalidateTwhSession();
    if (fromCache && !force) {
      return updateFamilyAttendanceInTWH({ eventId, updates, force: true });
    }
    const detail = isInitError
      ? 'TroopWebHost rejected the attendance update with an "Initialization Error".'
      : `TroopWebHost did not save the attendance changes (HTTP ${postRes.statusCode}).`;
    throw new Error(detail);
  }

  cache.carpoolByEventId.delete(String(eventId));
  cachedEventForms.delete(String(eventId));
  getWarmedEventForm(eventId, true).catch(() => {});
  return {
    updated: prepared.updatedMembers,
  };
}

/**
 * Normalize driver name into a canonical lookup key across "Last, First" and "First Last" formats.
 */
function normalizeAuditDriverKey(name) {
  const disp = toDisplayName(String(name || '').trim());
  return normalizeFullName(disp || name);
}

/**
 * Normalize TroopWebHost and in-app driving direction aliases onto a single vocabulary.
 */
function normalizeAuditDrivingDirection(val) {
  const s = String(val || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'both' || s === 'to and from' || s === 'to/from' || s === 'round trip' || s === 'roundtrip') return 'Both';
  if (s === 'to' || s === 'to only' || s === 'outbound') return 'To Only';
  if (s === 'from' || s === 'from only' || s === 'return') return 'From Only';
  if (s === 'not driving' || s === 'none' || s === 'no' || s === 'not') return 'Not Driving';
  return String(val || '').trim();
}

/**
 * Convert TroopWebHost total seatbelts (includes driver seat) to passenger seats.
 */
function normalizeTwhTotalSeatsToPassengerSeats(rawSeats, drivingToFrom = '') {
  if (rawSeats === null || rawSeats === undefined || rawSeats === '') return null;
  const n = Number(rawSeats);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (normalizeAuditDrivingDirection(drivingToFrom) === 'Not Driving') return 0;
  return Math.max(0, Math.round(n) - 1);
}

function normalizeAuditComment(comment) {
  return String(comment || '').trim().replace(/\s+/g, ' ');
}

function formatAuditSeatText(passengerSeats) {
  const n = Number(passengerSeats);
  if (!Number.isFinite(n) || n <= 0) return '0 passenger seats';
  return `${n} passenger seat${n === 1 ? '' : 's'}`;
}

function normalizeSnapshotDriversMap(driversObj = {}) {
  const map = new Map();
  for (const [driverName, rawState] of Object.entries(driversObj || {})) {
    const cleanName = String(driverName || '').trim();
    if (!cleanName || !rawState || typeof rawState !== 'object') continue;
    const key = normalizeAuditDriverKey(cleanName);
    const drivingToFrom = normalizeAuditDrivingDirection(rawState.drivingToFrom);
    const passengerSeats = normalizeTwhTotalSeatsToPassengerSeats(rawState.seats, drivingToFrom);
    const attending = String(rawState.attending || '').trim().toUpperCase();
    const comment = String(rawState.comment || '').trim();
    map.set(key, {
      key,
      driverName: cleanName,
      displayName: toDisplayName(cleanName) || cleanName,
      comment,
      commentNorm: normalizeAuditComment(comment),
      passengerSeats,
      drivingToFrom,
      attending,
    });
  }
  return map;
}

/**
 * Diff two normalized driver state Maps (effective prior state vs latest TWH snapshot).
 * Eliminates phantom seat (+1 driver seatbelt) and direction ('Both' vs 'To and From') noise.
 */
function diffNormalizedDriverStates(prevMap = new Map(), nextMap = new Map()) {
  const added = [];
  const removed = [];
  const updated = [];
  const details = [];

  for (const [key, next] of nextMap.entries()) {
    const prev = prevMap.get(key);
    if (!prev) {
      const capParts = [];
      if (next.drivingToFrom) capParts.push(next.drivingToFrom);
      if (next.passengerSeats !== null) capParts.push(formatAuditSeatText(next.passengerSeats));
      if (next.attending === 'N') capParts.push('Not Attending');
      const capLabel = capParts.length ? ` (${capParts.join(', ')})` : '';
      const text = `Added driver ${next.displayName}${capLabel}`;
      const item = {
        kind: 'added',
        driverKey: key,
        driverName: next.driverName,
        displayName: next.displayName,
        drivingToFrom: next.drivingToFrom,
        passengerSeats: next.passengerSeats,
        comment: next.comment,
        attending: next.attending,
        text,
      };
      added.push(item);
      details.push(item);
      continue;
    }

    const fieldChanges = [];
    if (prev.attending && next.attending && prev.attending !== next.attending) {
      fieldChanges.push({
        field: 'attending',
        from: prev.attending,
        to: next.attending,
      });
    }
    if (prev.drivingToFrom !== next.drivingToFrom && (prev.drivingToFrom || next.drivingToFrom)) {
      fieldChanges.push({
        field: 'drivingToFrom',
        from: prev.drivingToFrom || 'None',
        to: next.drivingToFrom || 'None',
      });
    }
    if (
      prev.passengerSeats !== null &&
      next.passengerSeats !== null &&
      prev.passengerSeats !== next.passengerSeats
    ) {
      fieldChanges.push({
        field: 'seats',
        from: prev.passengerSeats,
        to: next.passengerSeats,
      });
    }
    if (prev.commentNorm !== next.commentNorm) {
      fieldChanges.push({
        field: 'comment',
        from: prev.comment,
        to: next.comment,
      });
    }

    if (fieldChanges.length > 0) {
      const descParts = fieldChanges.map((fc) => {
        if (fc.field === 'seats') return `seats (${fc.from} → ${fc.to})`;
        if (fc.field === 'drivingToFrom') return `driving (${fc.from} → ${fc.to})`;
        if (fc.field === 'attending') return `attending (${fc.from} → ${fc.to})`;
        if (fc.field === 'comment') return 'driver comment';
        return fc.field;
      });
      const text = `Updated ${descParts.join(', ')} for ${next.displayName}`;
      const item = {
        kind: 'updated',
        driverKey: key,
        driverName: next.driverName,
        displayName: next.displayName,
        changes: fieldChanges,
        text,
      };
      updated.push(item);
      details.push(item);
    }
  }

  for (const [key, prev] of prevMap.entries()) {
    if (nextMap.has(key)) continue;
    // Skip drivers whose prior app state already explicitly marked them Not Driving with 0 seats & no comment
    if (prev.drivingToFrom === 'Not Driving' && !(prev.passengerSeats > 0) && !prev.comment) {
      continue;
    }
    const text = `Removed driver ${prev.displayName}`;
    const item = {
      kind: 'removed',
      driverKey: key,
      driverName: prev.driverName,
      displayName: prev.displayName,
      before: {
        drivingToFrom: prev.drivingToFrom,
        passengerSeats: prev.passengerSeats,
        comment: prev.comment,
      },
      text,
    };
    removed.push(item);
    details.push(item);
  }

  const hasChanges = details.length > 0;
  let summary = '';
  if (hasChanges) {
    if (details.length <= 2) {
      summary = details.map((d) => d.text).join('; ');
    } else {
      const counts = [];
      if (added.length) counts.push(`${added.length} added`);
      if (updated.length) counts.push(`${updated.length} updated`);
      if (removed.length) counts.push(`${removed.length} removed`);
      summary = `${counts.join(', ')} on TroopWebHost`;
    }
  } else {
    summary = `Verified TroopWebHost state (${nextMap.size} driver${nextMap.size === 1 ? '' : 's'}, no net changes)`;
  }

  return {
    hasChanges,
    totalDrivers: nextMap.size,
    added,
    removed,
    updated,
    details,
    summary,
  };
}

function formatNormalizedFieldDiffSummary(changes = []) {
  return changes.map((c) => {
    if (c.field === 'comment') return c.action === 'cleared' ? 'cleared driver comment' : 'updated driver comment';
    if (c.field === 'seats') return `changed seats (${c.from ?? '?'} → ${c.to})`;
    if (c.field === 'drivingToFrom') return `changed driving (${c.from || '?'} → ${c.to})`;
    if (c.field === 'attending') return `changed attending (${c.from || '?'} → ${c.to})`;
    return `updated ${c.field}`;
  });
}

/**
 * Normalize and enrich raw JSONL event audit entries chronologically.
 * - Reconstructs effective normalized driver state (passenger seats + normalized directions).
 * - Replaces legacy missing baselines ("before: null") with effective state where known.
 * - Classifies TWH state_snapshot entries as baseline, app_sync (unchanged), or external_twh_change with field diffs.
 */
function enrichEventAuditTimeline(rawEntries = []) {
  const effectiveDrivers = new Map();
  let hasBaselineSnapshot = false;
  const enriched = [];

  for (const rawEntry of Array.isArray(rawEntries) ? rawEntries : []) {
    if (!rawEntry || typeof rawEntry !== 'object') continue;

    if (rawEntry.entryType === 'state_snapshot') {
      const snapDrivers = normalizeSnapshotDriversMap(rawEntry.drivers || {});

      if (!hasBaselineSnapshot) {
        hasBaselineSnapshot = true;
        for (const [key, st] of snapDrivers.entries()) {
          effectiveDrivers.set(key, st);
        }
        const driverList = Array.from(snapDrivers.values()).map((st) => ({
          kind: 'baseline',
          driverKey: st.key,
          driverName: st.driverName,
          displayName: st.displayName,
          drivingToFrom: st.drivingToFrom,
          passengerSeats: st.passengerSeats,
          comment: st.comment,
          attending: st.attending,
          text: `${st.displayName}: ${st.drivingToFrom || 'Driver'}, ${formatAuditSeatText(st.passengerSeats)}`,
        }));
        enriched.push({
          ...rawEntry,
          sourceBucket: 'troopwebhost',
          where: 'TroopWebHost',
          sourceLabel: 'TroopWebHost',
          actorLabel: 'TroopWebHost Baseline',
          effectiveReason: rawEntry.reason || 'baseline',
          isBaseline: true,
          isUnchanged: true,
          summary: `Captured initial TroopWebHost baseline (${snapDrivers.size} driver${snapDrivers.size === 1 ? '' : 's'})`,
          diff: {
            hasChanges: false,
            totalDrivers: snapDrivers.size,
            added: [],
            removed: [],
            updated: [],
            details: driverList,
            summary: `Baseline snapshot (${snapDrivers.size} driver${snapDrivers.size === 1 ? '' : 's'})`,
          },
        });
        continue;
      }

      const diff = diffNormalizedDriverStates(effectiveDrivers, snapDrivers);
      // TWH snapshot becomes the ground truth baseline for subsequent events
      effectiveDrivers.clear();
      for (const [key, st] of snapDrivers.entries()) {
        effectiveDrivers.set(key, st);
      }

      const isExternal = diff.hasChanges;
      const effectiveReason = isExternal
        ? 'external_twh_change'
        : (rawEntry.reason === 'manual_checkpoint' ? 'manual_checkpoint' : 'app_sync');

      enriched.push({
        ...rawEntry,
        sourceBucket: 'troopwebhost',
        where: 'TroopWebHost',
        sourceLabel: 'TroopWebHost',
        actorLabel: isExternal ? 'Changed on TroopWebHost' : 'TroopWebHost Sync',
        effectiveReason,
        isBaseline: false,
        isUnchanged: !isExternal,
        summary: diff.summary,
        diff,
      });
      continue;
    }

    if (rawEntry.entryType === 'change') {
      const driverName = rawEntry.driver?.name || '';
      const driverDisplay = rawEntry.driver?.displayName || toDisplayName(driverName) || 'Driver';
      const drvKey = normalizeAuditDriverKey(driverName || driverDisplay);
      const prev = drvKey ? effectiveDrivers.get(drvKey) || null : null;

      const beforeSnap = rawEntry.snapshot?.before || {};
      const afterSnap = rawEntry.snapshot?.after || {};
      const rawChanges = Array.isArray(rawEntry.changes) ? rawEntry.changes : [];
      const seenFields = new Set();
      const normalizedChanges = [];

      for (const c of rawChanges) {
        if (!c || !c.field || seenFields.has(c.field)) continue;
        seenFields.add(c.field);

        if (c.field === 'comment') {
          const rawFrom = c.from !== undefined && c.from !== null
            ? String(c.from)
            : (beforeSnap.comment !== undefined && beforeSnap.comment !== null
              ? String(beforeSnap.comment)
              : (prev ? prev.comment : null));
          const toVal = String(c.to ?? c.after ?? afterSnap.comment ?? '').trim();
          const fromVal = rawFrom !== null ? rawFrom.trim() : null;
          if (fromVal !== null && normalizeAuditComment(fromVal) === normalizeAuditComment(toVal)) {
            continue;
          }
          normalizedChanges.push({
            field: 'comment',
            action: fromVal ? (toVal ? 'updated' : 'cleared') : 'set',
            from: fromVal,
            to: toVal,
          });
        } else if (c.field === 'seats') {
          const rawTo = c.to ?? c.after ?? afterSnap.seats;
          const toNum = rawTo !== undefined && rawTo !== null && rawTo !== '' ? Number(rawTo) : null;
          const rawFrom = c.from ?? c.before ?? beforeSnap.seats;
          const fromNum = rawFrom !== undefined && rawFrom !== null && rawFrom !== ''
            ? Number(rawFrom)
            : (prev && prev.passengerSeats !== null ? prev.passengerSeats : null);
          if (
            fromNum !== null &&
            toNum !== null &&
            Number.isFinite(fromNum) &&
            Number.isFinite(toNum) &&
            fromNum === toNum
          ) {
            continue;
          }
          normalizedChanges.push({
            field: 'seats',
            action: 'updated',
            from: Number.isFinite(fromNum) ? fromNum : null,
            to: Number.isFinite(toNum) ? toNum : toNum,
          });
        } else if (c.field === 'drivingToFrom') {
          const toDir = normalizeAuditDrivingDirection(c.to ?? c.after ?? afterSnap.drivingToFrom ?? '');
          const rawFrom = c.from ?? c.before ?? beforeSnap.drivingToFrom ?? null;
          const fromDir = rawFrom !== null && rawFrom !== undefined && String(rawFrom).trim() !== ''
            ? normalizeAuditDrivingDirection(rawFrom)
            : (prev && prev.drivingToFrom ? prev.drivingToFrom : null);
          if (fromDir && toDir && fromDir === toDir) {
            continue;
          }
          normalizedChanges.push({
            field: 'drivingToFrom',
            action: 'updated',
            from: fromDir,
            to: toDir,
          });
        } else if (c.field === 'attending') {
          const toAtt = String(c.to ?? c.after ?? afterSnap.attending ?? '').trim().toUpperCase();
          const rawFrom = c.from ?? c.before ?? beforeSnap.attending ?? null;
          const fromAtt = rawFrom !== null && rawFrom !== undefined && String(rawFrom).trim() !== ''
            ? String(rawFrom).trim().toUpperCase()
            : (prev && prev.attending ? prev.attending : null);
          if (fromAtt && toAtt && fromAtt === toAtt) {
            continue;
          }
          normalizedChanges.push({
            field: 'attending',
            action: 'updated',
            from: fromAtt,
            to: toAtt,
          });
        }
      }

      if (drvKey && (normalizedChanges.length > 0 || !prev)) {
        const nextComment = afterSnap.comment !== undefined && afterSnap.comment !== null
          ? String(afterSnap.comment).trim()
          : (prev ? prev.comment : '');
        const nextSeats = afterSnap.seats !== undefined && afterSnap.seats !== null && Number.isFinite(Number(afterSnap.seats))
          ? Number(afterSnap.seats)
          : (prev ? prev.passengerSeats : null);
        const nextDriving = afterSnap.drivingToFrom
          ? normalizeAuditDrivingDirection(afterSnap.drivingToFrom)
          : (prev ? prev.drivingToFrom : '');
        const nextAttending = afterSnap.attending
          ? String(afterSnap.attending).trim().toUpperCase()
          : (prev ? prev.attending : '');

        if (nextComment || nextSeats !== null || nextDriving || nextAttending) {
          effectiveDrivers.set(drvKey, {
            key: drvKey,
            driverName: prev?.driverName || driverName || driverDisplay,
            displayName: driverDisplay,
            comment: nextComment,
            commentNorm: normalizeAuditComment(nextComment),
            passengerSeats: nextSeats,
            drivingToFrom: nextDriving,
            attending: nextAttending,
          });
        }
      }

      const actorDisplay =
        rawEntry.actor?.displayName ||
        (rawEntry.actor?.name ? toDisplayName(rawEntry.actor.name) : '') ||
        rawEntry.actor?.userId ||
        'Coordinator';
      const rawSrc = rawEntry.actor?.source || rawEntry.source || 'coordinator';
      const isDriverPortal = rawSrc === 'driver_self_service';
      const where = isDriverPortal ? 'App · Driver Portal' : 'App · Coordinator';
      const isNoOp = rawChanges.length > 0 && normalizedChanges.length === 0;
      const parts = formatNormalizedFieldDiffSummary(normalizedChanges);
      const summary = parts.length > 0
        ? `${actorDisplay} ${parts.join(', ')} for ${driverDisplay}`
        : `${actorDisplay} saved ${driverDisplay} (no changes)`;

      enriched.push({
        ...rawEntry,
        sourceBucket: 'app',
        where,
        sourceLabel: isDriverPortal ? 'Driver Portal' : 'Coordinator App',
        actorLabel: actorDisplay,
        isBaseline: false,
        isNoOp,
        isUnchanged: isNoOp,
        normalizedChanges,
        summary,
      });
      continue;
    }

    if (
      rawEntry.entryType === 'attendance'
      || rawEntry.entryType === 'logistics'
      || rawEntry.entryType === 'scout_travel'
      || rawEntry.entryType === 'seat_request'
    ) {
      const actorDisplay =
        rawEntry.actor?.displayName ||
        (rawEntry.actor?.name ? toDisplayName(rawEntry.actor.name) : '') ||
        rawEntry.actor?.userId ||
        (rawEntry.entryType === 'logistics' ? 'Coordinator' : 'Member');
      let where = 'App · Carpool Page';
      let sourceLabel = 'Attendance';
      if (rawEntry.entryType === 'logistics') {
        where = 'App · Coordinator';
        sourceLabel = 'Logistics';
      } else if (rawEntry.entryType === 'scout_travel') {
        where = 'App · Carpool Page';
        sourceLabel = 'Travel Plan';
      } else if (rawEntry.entryType === 'seat_request') {
        where = (rawEntry.action === 'created' || rawEntry.action === 'cancelled')
          ? 'App · Carpool Page'
          : 'App · Driver Portal';
        sourceLabel = 'Seat Request';
      }
      enriched.push({
        ...rawEntry,
        sourceBucket: 'app',
        where,
        sourceLabel,
        actorLabel: actorDisplay,
        isBaseline: false,
        isUnchanged: false,
      });
      continue;
    }

    const fallbackActor = rawEntry.actor?.displayName || rawEntry.actor?.name || rawEntry.actor?.userId || 'System';
    enriched.push({
      ...rawEntry,
      sourceBucket: 'app',
      where: 'App',
      sourceLabel: 'App',
      actorLabel: fallbackActor,
      isBaseline: false,
      isUnchanged: false,
    });
  }

  return enriched;
}

/**
 * Build a structured timestamped "change" audit entry cleanly separating
 * discrete field-level changes (for UI activity feeds & notifications)
 * from full raw before/after snapshots (for forensic history / rollback).
 */
function buildDriverAuditChangeEntry({
  eventId,
  actor = {},
  driverId = null,
  driverName,
  before = {},
  after = {},
  source = 'coordinator',
}) {
  const actorObj = {
    userId: actor.userId || actor.role || 'coordinator',
    name: actor.name || 'Coordinator',
    displayName: actor.displayName || (actor.name ? toDisplayName(actor.name) : 'Coordinator'),
    source,
  };
  const driverObj = {
    ...(driverId ? { driverId } : {}),
    name: driverName,
    displayName: toDisplayName(driverName),
  };

  const changes = [];
  const beforeComment = before.comment !== undefined ? String(before.comment ?? '') : null;
  const afterComment = after.comment !== undefined ? String(after.comment ?? '') : null;
  if (afterComment !== null && normalizeAuditComment(beforeComment ?? '') !== normalizeAuditComment(afterComment)) {
    changes.push({
      field: 'comment',
      action: beforeComment ? (afterComment ? 'updated' : 'cleared') : 'set',
      from: beforeComment,
      to: afterComment,
    });
  }

  const beforeSeats = before.seats !== undefined && before.seats !== null && before.seats !== '' ? Number(before.seats) : null;
  const afterSeats = after.seats !== undefined && after.seats !== null && after.seats !== '' ? Number(after.seats) : null;
  if (afterSeats !== null && Number.isFinite(afterSeats) && beforeSeats !== afterSeats) {
    changes.push({
      field: 'seats',
      action: 'updated',
      from: Number.isFinite(beforeSeats) ? beforeSeats : null,
      to: afterSeats,
    });
  }

  const beforeDir = before.drivingToFrom !== undefined && before.drivingToFrom !== null && String(before.drivingToFrom).trim() !== ''
    ? normalizeAuditDrivingDirection(before.drivingToFrom)
    : null;
  const afterDir = after.drivingToFrom !== undefined && after.drivingToFrom !== null && String(after.drivingToFrom).trim() !== ''
    ? normalizeAuditDrivingDirection(after.drivingToFrom)
    : null;
  if (afterDir !== null && beforeDir !== afterDir) {
    changes.push({
      field: 'drivingToFrom',
      action: 'updated',
      from: beforeDir,
      to: afterDir,
    });
  }

  const beforeAtt = before.attending !== undefined && before.attending !== null && String(before.attending).trim() !== ''
    ? String(before.attending).trim().toUpperCase()
    : null;
  const afterAtt = after.attending !== undefined && after.attending !== null && String(after.attending).trim() !== ''
    ? String(after.attending).trim().toUpperCase()
    : null;
  if (afterAtt !== null && beforeAtt !== afterAtt) {
    changes.push({
      field: 'attending',
      action: 'updated',
      from: beforeAtt,
      to: afterAtt,
    });
  }

  const summaryParts = formatNormalizedFieldDiffSummary(changes);

  const summary = summaryParts.length > 0
    ? `${actorObj.displayName} ${summaryParts.join(', ')} for ${driverObj.displayName}`
    : `${actorObj.displayName} saved ${driverObj.displayName}`;

  return {
    entryType: 'change',
    eventId: String(eventId),
    timestamp: new Date().toISOString(),
    actor: actorObj,
    driver: driverObj,
    changes,
    summary,
    snapshot: {
      before: {
        comment: beforeComment,
        seats: beforeSeats,
        drivingToFrom: beforeDir,
        attending: beforeAtt,
      },
      after: {
        comment: afterComment,
        seats: afterSeats,
        drivingToFrom: afterDir,
        attending: afterAtt,
      },
    },
  };
}

const lastEventSnapshotSig = new Map();

/**
 * Record a timestamped "state_snapshot" entry in audit/audit-event-<eventId>.jsonl
 * whenever an event's TWH driver state is first observed or changes externally.
 */
async function maybeRecordEventStateSnapshot(eventId, drivers, reason = null, targetStorage = storage) {
  if (!eventId || !Array.isArray(drivers) || drivers.length === 0) return null;
  if (targetStorage.mode === 'memory') return null;

  const driversMap = {};
  const sigParts = [];
  for (const d of drivers) {
    if (!d || !d.name) continue;
    const entry = {
      comment: d.comment || '',
      seats: d.seats || 0,
      drivingToFrom: d.drivingToFrom || '',
      attending: d.attending || '',
    };
    driversMap[d.name] = entry;
    sigParts.push(`${d.name}|${entry.attending}|${entry.drivingToFrom}|${entry.seats}|${entry.comment}`);
  }
  sigParts.sort();
  const signature = crypto.createHash('sha256').update(sigParts.join('\n')).digest('hex').slice(0, 16);

  const evKey = String(eventId);
  const allExisting = await targetStorage.getAuditEntries(evKey);
  const existingSnaps = allExisting.filter((e) => e.entryType === 'state_snapshot' && e.stateSignature);
  let prevSig = lastEventSnapshotSig.get(evKey) || null;
  if (!prevSig && existingSnaps.length > 0) {
    prevSig = existingSnaps[existingSnaps.length - 1].stateSignature;
    lastEventSnapshotSig.set(evKey, prevSig);
  }

  if (prevSig === signature && reason !== 'manual_checkpoint') {
    return null;
  }

  let diff = null;
  let summary = null;
  let effectiveReason = reason || (prevSig ? 'external_twh_change' : 'baseline');

  if (prevSig || existingSnaps.length > 0) {
    const candidate = {
      entryType: 'state_snapshot',
      reason: reason || null,
      stateSignature: signature,
      driverCount: Object.keys(driversMap).length,
      drivers: driversMap,
    };
    const enriched = enrichEventAuditTimeline([...allExisting, candidate]);
    const latest = enriched[enriched.length - 1];
    if (latest && latest.entryType === 'state_snapshot') {
      diff = latest.diff || null;
      summary = latest.summary || null;
      if (!reason) {
        effectiveReason = latest.diff?.hasChanges ? 'external_twh_change' : 'app_sync';
      }
    }
  }

  lastEventSnapshotSig.set(evKey, signature);

  const res = await targetStorage.appendAuditEntry(evKey, {
    entryType: 'state_snapshot',
    reason: effectiveReason,
    stateSignature: signature,
    driverCount: Object.keys(driversMap).length,
    ...(summary ? { summary } : {}),
    ...(diff ? { diff } : {}),
    drivers: driversMap,
  });
  return res.entry;
}

app.post('/api/events/:id/driver-update', requireCoordinatorAuth, async (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }

  const {
    driverId,
    driverName: rawDriverName,
    updatedComment,
    passengerSeats,
    drivingToFrom,
    isDriver,
    baselineComment,
    baselineSeats,
    baselineDrivingToFrom,
    force,
  } = req.body || {};

  let driverName = String(rawDriverName || '').trim();
  const requestedDriverId = String(driverId || '').trim();
  if (requestedDriverId) {
    if (!cache.rosterSummary) {
      await hydrateRosterFromStorage().catch(() => null);
    }
    const rosterDrv = resolveRosterMemberByIdentity(cache.rosterSummary, requestedDriverId);
    if (rosterDrv?.name) {
      driverName = rosterDrv.name;
    }
  }

  if (!driverName) {
    return res.status(400).json({ error: 'driverId or driverName is required.' });
  }

  if (updatedComment && typeof updatedComment === 'string' && updatedComment.length > 100) {
    return res.status(400).json({
      error: `Comment length (${updatedComment.length} characters) exceeds TroopWebHost's 100-character maximum limit. Please trim the comment.`,
    });
  }

  try {
    getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  try {
    const result = await updateEventDriverInTWH({
      eventId,
      driverName,
      updatedComment,
      passengerSeats,
      drivingToFrom,
      isDriver,
      baselineComment,
      force: Boolean(force),
    });

    if (result.conflict) {
      return res.status(409).json(result);
    }

    // Derive baseline seats/direction from request or cached carpool state so diffs avoid "? -> N"
    const cachedDrivers = cache.carpoolByEventId.get(String(eventId))?.data?.drivers || [];
    const targetDrvName = result.driverName || driverName;
    const targetDrvKey = normalizeAuditDriverKey(targetDrvName);
    const cachedDrv = cachedDrivers.find((d) =>
      (requestedDriverId && (d.twhMemberId === requestedDriverId || d.memberId === requestedDriverId)) ||
      (targetDrvKey && normalizeAuditDriverKey(d.name) === targetDrvKey),
    ) || null;
    const beforeSeats = baselineSeats !== undefined && baselineSeats !== null && baselineSeats !== ''
      ? Number(baselineSeats)
      : (cachedDrv ? normalizeTwhTotalSeatsToPassengerSeats(cachedDrv.seats, cachedDrv.drivingToFrom) : undefined);
    const beforeDrivingToFrom = baselineDrivingToFrom !== undefined && baselineDrivingToFrom !== null && String(baselineDrivingToFrom).trim() !== ''
      ? baselineDrivingToFrom
      : (cachedDrv ? cachedDrv.drivingToFrom : undefined);

    // Record structured audit entry (best-effort, non-blocking to response)
    const auditEntry = buildDriverAuditChangeEntry({
      eventId,
      actor: req.user || req.coordinator || {},
      driverId: requestedDriverId || cachedDrv?.twhMemberId || cachedDrv?.memberId || null,
      driverName: targetDrvName,
      before: {
        comment: baselineComment !== undefined ? baselineComment : cachedDrv?.comment,
        seats: beforeSeats,
        drivingToFrom: beforeDrivingToFrom,
      },
      after: {
        comment: updatedComment,
        seats: passengerSeats !== undefined ? passengerSeats : undefined,
        drivingToFrom,
      },
      source: 'coordinator',
    });
    storage.appendAuditEntry(eventId, auditEntry).catch((err) => {
      console.warn('[Audit] Failed to append driver-update audit entry:', err.message);
    });

    // Best-effort ride_assignment / rider_moved dispatch when coordinator comment changes riders
    try {
      const beforeRiders = cachedDrv
        ? [...(cachedDrv.claimedScoutsTo || []), ...(cachedDrv.claimedScoutsFrom || [])].map((r) => (typeof r === 'string' ? r : (r?.originalName || r?.name || ''))).filter(Boolean)
        : [];
      const afterMeta = cache.rosterSummary && updatedComment
        ? parseDriverComments(
          [{ name: targetDrvName, attending: 'Y', seats: passengerSeats ?? 0, drivingToFrom: drivingToFrom || 'Both', comment: updatedComment }],
          [],
          [],
          Array.from(new Set(cache.rosterSummary.membersByName.values())),
        )
        : null;
      const afterDrv = afterMeta?.enrichedDrivers?.[0];
      const afterRiders = afterDrv
        ? [...(afterDrv.claimedScoutsTo || []), ...(afterDrv.claimedScoutsFrom || [])].map((r) => (typeof r === 'string' ? r : (r?.originalName || r?.name || ''))).filter(Boolean)
        : [];
      if (beforeRiders.length || afterRiders.length) {
        const evMeta = Array.isArray(cache.events) ? cache.events.find((e) => String(e.id) === String(eventId)) : null;
        notifyRiderAssignmentDiff({
          eventId,
          eventTitle: evMeta?.title || `Event #${eventId}`,
          eventStartDate: evMeta?.start || null,
          driverName: targetDrvName,
          beforeRiders,
          afterRiders,
          actor: req.user || req.coordinator || {},
          req,
        }).catch(() => {});
      }
    } catch {}

    return res.json(result);
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to update driver in TroopWebHost.' });
  }
});

// ============================================================
// Milestone 3: Driver Self-Service Helpers & Endpoint
// ============================================================

function formatShortRiderLabel(fullName, useInitial = false) {
  const raw = String(fullName || '').trim();
  if (!raw) return '';
  let first = '';
  let last = '';
  if (raw.includes(',')) {
    const [l, f] = raw.split(',').map((s) => s.trim());
    first = (f || '').split(/\s+/)[0] || '';
    last = l || '';
  } else {
    const parts = raw.split(/\s+/);
    first = parts[0] || '';
    last = parts.length > 1 ? parts[parts.length - 1] : '';
  }
  if (!first) return raw;
  if (!last) return first;
  return useInitial ? `${first} ${last[0]}.` : `${first} ${last}`;
}

function formatDriverSelfServiceComment({
  toRiders = [],
  fromRiders = [],
  toSeats,
  fromSeats,
  drivingToFrom = 'To and From',
  shortNote = '',
} = {}) {
  const cleanNote = String(shortNote || '').replace(/\s+/g, ' ').trim();
  const dir = String(drivingToFrom || 'To and From').trim();
  if (/not\s+driving/i.test(dir)) {
    return cleanNote.slice(0, 100);
  }

  const normList = (arr) => Array.from(new Set(
    (Array.isArray(arr) ? arr : [])
      .map((s) => String(s || '').trim())
      .filter(Boolean),
  ));

  const toList = normList(toRiders);
  const fromList = normList(fromRiders);
  const isToOnly = /^to(\s*only)?$/i.test(dir);
  const isFromOnly = /^from(\s*only)?$/i.test(dir);

  const hasSplitSeats = !isToOnly && !isFromOnly
    && toSeats !== undefined && fromSeats !== undefined
    && Number(toSeats) !== Number(fromSeats);

  const sameLegs = !isToOnly && !isFromOnly && !hasSplitSeats
    && toList.length === fromList.length
    && toList.every((n, i) => areExactSamePersonName(n, fromList[i]));

  function buildBody(useInitial) {
    const fmt = (list) => list.map((n) => formatShortRiderLabel(n, useInitial)).filter(Boolean).join(', ');
    if (isToOnly) return fmt(toList);
    if (isFromOnly) return fmt(fromList);
    if (sameLegs) return fmt(toList);

    if (hasSplitSeats) {
      const toPart = `TO (${Number(toSeats)}): ${fmt(toList) || 'Open'}.`;
      const fromPart = `FROM (${Number(fromSeats)}): ${fmt(fromList) || 'Open'}.`;
      return `${toPart} ${fromPart}`;
    }

    const parts = [];
    if (toList.length > 0) parts.push(`TO: ${fmt(toList)}`);
    if (fromList.length > 0) parts.push(`FROM: ${fmt(fromList)}`);
    return parts.join(' | ');
  }

  let body = buildBody(false);
  if (body.length > 100 || (cleanNote && `${body} ${cleanNote}`.length > 100)) {
    body = buildBody(true);
  }

  if (cleanNote) {
    const sep = body.endsWith('.') ? ' ' : ' - ';
    const combined = body ? `${body}${sep}${cleanNote}` : cleanNote;
    if (combined.length <= 100) return combined;
    if (body.length <= 96) {
      const avail = 100 - body.length - sep.length;
      return avail > 3 ? `${body}${sep}${cleanNote.slice(0, avail)}` : body;
    }
  }

  return body.slice(0, 100).trim();
}

function detectDriverRiderConflicts({
  driverId = '',
  driverName = '',
  toRiders = [],
  fromRiders = [],
  existingDrivers = [],
} = {}) {
  const conflicts = [];
  const seen = new Set();
  const selfRef = {
    memberId: driverId,
    twhMemberId: /^(adult|scout):\d+$/i.test(String(driverId || '').trim()) ? String(driverId).trim().toLowerCase() : '',
    name: driverName,
  };

  const checkLeg = (requestedList, legKeys, legLabel) => {
    for (const rider of (Array.isArray(requestedList) ? requestedList : [])) {
      const rRef = normalizeMemberRef(rider);
      const cleanRider = rRef.name || rRef.memberId;
      if (!cleanRider) continue;
      for (const drv of (Array.isArray(existingDrivers) ? existingDrivers : [])) {
        if (!drv || (!drv.name && !drv.memberId && !drv.twhMemberId)) continue;
        if (matchesMemberIdentity(drv, selfRef)) continue;
        const legAssigned = legKeys.flatMap((k) => (Array.isArray(drv[k]) ? drv[k] : []));
        const match = legAssigned.find((assigned) => {
          if (!assigned) return false;
          if (typeof assigned === 'object') {
            return matchesMemberIdentity(assigned, rRef);
          }
          const assignedName = String(assigned || '').trim();
          return Boolean(assignedName && rRef.name && areExactSamePersonName(assignedName, rRef.name));
        });
        if (match) {
          const dedupId = (rRef.twhMemberId || rRef.memberId || cleanRider).toLowerCase();
          const drvDedupId = (drv.twhMemberId || drv.memberId || drv.name || '').toLowerCase();
          const key = `${dedupId}|${legLabel}|${drvDedupId}`;
          if (!seen.has(key)) {
            seen.add(key);
            conflicts.push({
              riderId: rRef.twhMemberId || rRef.memberId || null,
              riderName: rRef.name || cleanRider,
              leg: legLabel,
              previousDriverId: drv.twhMemberId || drv.memberId || null,
              previousDriver: drv.name || '',
            });
          }
        }
      }
    }
  };

  checkLeg(toRiders, ['claimedRidersTo', 'claimedScoutsTo', 'assignedScoutsTo'], 'TO');
  checkLeg(fromRiders, ['claimedRidersFrom', 'claimedScoutsFrom', 'assignedScoutsFrom'], 'FROM');
  return conflicts;
}

app.post('/api/events/:id/my-driver-update', requireDriverAuth, async (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }

  if (!cache.rosterSummary) {
    await hydrateRosterFromStorage().catch(() => null);
  }
  const user = req.user || {};
  const rawUserName = String(user.name || user.displayName || '').trim();
  const selfRoster = resolveRosterMemberByIdentity(cache.rosterSummary, {
    twhMemberId: user.twhMemberId,
    memberId: user.memberId,
    userId: user.userId,
    name: rawUserName,
  });
  const userName = selfRoster?.name || rawUserName;
  const selfTwhId = selfRoster?.twhMemberId || user.twhMemberId || '';
  const selfUserId = selfRoster?.userId || user.userId || '';
  const selfDriverId = selfTwhId
    || selfRoster?.memberId
    || user.memberId
    || (selfUserId ? `user:${selfUserId.toLowerCase()}` : '')
    || normalizeFullName(userName);

  if (!userName && !selfDriverId) {
    return res.status(403).json({ error: 'Authenticated user profile is missing a member identity.' });
  }

  const body = req.body || {};
  const requestedDriverId = String(body.driverId || '').trim();
  if (!requestedDriverId && body.driverName !== undefined) {
    return res.status(400).json({
      error: 'driverName is no longer supported; omit driverId or pass your own driverId.',
    });
  }

  // Strictly enforce self-scoping: drivers may ONLY edit their own carpool entry
  if (requestedDriverId) {
    const matchesSelf = Boolean(
      (selfTwhId && requestedDriverId.toLowerCase() === selfTwhId.toLowerCase())
      || (selfDriverId && requestedDriverId === selfDriverId)
      || (user.twhMemberId && requestedDriverId.toLowerCase() === String(user.twhMemberId).toLowerCase())
      || (user.memberId && requestedDriverId === user.memberId)
      || (selfUserId && requestedDriverId.toLowerCase() === `user:${selfUserId.toLowerCase()}`),
    );
    if (!matchesSelf) {
      return res.status(403).json({
        error: `Self-service updates are scoped strictly to your own account (${selfDriverId}). You cannot modify ${requestedDriverId}.`,
      });
    }
  }

  const {
    attending = 'Y',
    drivingToFrom = 'To and From',
    passengerSeats = 0,
    toSeats,
    fromSeats,
    toRiders = [],
    fromRiders = [],
    toRiderIds = [],
    fromRiderIds = [],
    departureToTime = '',
    departureToPlace = '',
    departureFromTime = '',
    departureFromPlace = '',
    cargoNotes = '',
    extendedNotes = '',
    shortNote = '',
    baselineComment,
    confirmReassignment = false,
  } = body;

  const isNotDriving = /not\s+driving/i.test(String(drivingToFrom || ''));
  const isToOnly = /^to(\s*only)?$/i.test(String(drivingToFrom || '').trim());
  const isFromOnly = /^from(\s*only)?$/i.test(String(drivingToFrom || '').trim());
  const clampSeats = (v) => Math.max(0, Math.min(15, parseInt(v, 10) || 0));

  const fallbackSeats = isNotDriving ? 0 : clampSeats(passengerSeats);
  const normalizedToSeats = (isNotDriving || isFromOnly)
    ? 0
    : (toSeats !== undefined ? clampSeats(toSeats) : fallbackSeats);
  const normalizedFromSeats = (isNotDriving || isToOnly)
    ? 0
    : (fromSeats !== undefined ? clampSeats(fromSeats) : fallbackSeats);
  const normalizedSeats = isNotDriving ? 0 : Math.max(normalizedToSeats, normalizedFromSeats);

  const resolveRiderList = (rawIds, rawNames) => {
    if (isNotDriving) return { ids: [], names: [], refs: [] };
    const ids = [];
    const names = [];
    const refs = [];
    const seenIds = new Set();
    const seenNames = new Set();

    const pushItem = (rec, fallbackId, fallbackName) => {
      const rId = rec?.twhMemberId || rec?.memberId || fallbackId || '';
      const rName = rec?.name || fallbackName || '';
      if (!rId && !rName) return;
      const nameKey = rName ? normalizeFullName(rName) : '';
      if (rId && seenIds.has(rId)) return;
      if (!rId && nameKey && seenNames.has(nameKey)) return;
      if (nameKey && seenNames.has(nameKey)) return;
      if (rId) seenIds.add(rId);
      if (nameKey) seenNames.add(nameKey);
      if (rId) ids.push(rId);
      if (rName) names.push(rName);
      refs.push({
        memberId: rId || null,
        twhMemberId: rec?.twhMemberId || (/^(adult|scout):\d+$/i.test(rId) ? rId.toLowerCase() : null),
        name: rName,
      });
    };

    for (const rawId of (Array.isArray(rawIds) ? rawIds : [])) {
      const cleanId = String(rawId || '').trim();
      if (!cleanId) continue;
      const rec = resolveRosterMemberByIdentity(cache.rosterSummary, cleanId);
      pushItem(rec, cleanId, rec?.name || '');
    }
    for (const rawNm of (Array.isArray(rawNames) ? rawNames : [])) {
      const cleanNm = String(rawNm || '').trim();
      if (!cleanNm) continue;
      const rec = isCanonicalMemberIdString(cleanNm)
        ? resolveRosterMemberByIdentity(cache.rosterSummary, cleanNm)
        : resolveRosterMemberByIdentity(cache.rosterSummary, { name: cleanNm });
      pushItem(rec, isCanonicalMemberIdString(cleanNm) ? cleanNm : '', isCanonicalMemberIdString(cleanNm) ? (rec?.name || '') : cleanNm);
    }
    return { ids, names, refs };
  };

  const resolvedTo = resolveRiderList(toRiderIds, toRiders);
  const resolvedFrom = resolveRiderList(fromRiderIds, fromRiders);
  const cleanToRiders = resolvedTo.names;
  const cleanFromRiders = resolvedFrom.names;

  const updatedComment = formatDriverSelfServiceComment({
    toRiders: cleanToRiders,
    fromRiders: cleanFromRiders,
    toSeats: normalizedToSeats,
    fromSeats: normalizedFromSeats,
    drivingToFrom,
    shortNote,
  });

  if (updatedComment.length > 100) {
    return res.status(400).json({
      error: `Generated TWH comment (${updatedComment.length} chars) exceeds the 100-character limit.`,
    });
  }

  try {
    getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  try {
    // Load current carpool state to check for rider reassignment conflicts
    let carpool = null;
    try {
      carpool = await fetchEventCarpoolDetails({ eventId, forceRefresh: false });
    } catch {
      carpool = null;
    }

    const existingDrivers = carpool?.drivers || [];
    const conflicts = detectDriverRiderConflicts({
      driverId: selfDriverId,
      driverName: userName,
      toRiders: resolvedTo.refs.length ? resolvedTo.refs : cleanToRiders,
      fromRiders: resolvedFrom.refs.length ? resolvedFrom.refs : cleanFromRiders,
      existingDrivers,
    });

    if (conflicts.length > 0 && !confirmReassignment) {
      return res.status(409).json({
        conflict: true,
        requiresConfirmation: true,
        conflicts,
        message: `Reassignment confirmation required: ${conflicts.length} selected scout(s) are already assigned to another driver.`,
      });
    }

    // Write compact summary & driving fields to TroopWebHost (supports both existing & newly-registering drivers)
    const twhResult = await updateEventDriverInTWH({
      eventId,
      driverName: userName,
      updatedComment,
      passengerSeats: normalizedSeats,
      drivingToFrom: isNotDriving ? '' : toTwhDrivingDirection(drivingToFrom),
      isDriver: !isNotDriving,
      attending,
      baselineComment,
      force: true,
    });

    const canonicalDriverName = twhResult.driverName || userName;
    const canonicalDriverKey = selfTwhId || selfDriverId || normalizeFullName(canonicalDriverName);

    // Persist rich ID-keyed per-leg sidecar details in storage.js -> events/event-<id>-state.json
    const prevState = (await storage.getEventState(eventId).catch(() => null)) || { eventId: String(eventId), drivers: {} };
    const driversSidecar = { ...(prevState.drivers || {}) };
    const existingSidecarKey = findDriverSidecarKey(prevState, {
      twhMemberId: selfTwhId,
      memberId: selfDriverId,
      userId: selfUserId,
      name: canonicalDriverName,
    });
    const prevDriverSidecar = existingSidecarKey ? driversSidecar[existingSidecarKey] : null;
    if (existingSidecarKey && existingSidecarKey !== canonicalDriverKey) {
      delete driversSidecar[existingSidecarKey];
    }
    const nextDriverSidecar = {
      driverId: canonicalDriverKey,
      twhMemberId: selfTwhId || prevDriverSidecar?.twhMemberId || null,
      userId: selfUserId || prevDriverSidecar?.userId || null,
      driverName: canonicalDriverName,
      attending: String(attending).toUpperCase() === 'N' ? 'N' : 'Y',
      drivingToFrom: isNotDriving ? 'Not Driving' : drivingToFrom,
      passengerSeats: normalizedSeats,
      toSeats: normalizedToSeats,
      fromSeats: normalizedFromSeats,
      toRiderIds: resolvedTo.ids,
      fromRiderIds: resolvedFrom.ids,
      toRiders: cleanToRiders,
      fromRiders: cleanFromRiders,
      departureToTime: String(departureToTime || '').trim().slice(0, 120),
      departureToPlace: String(departureToPlace || '').trim().slice(0, 160),
      departureFromTime: String(departureFromTime || '').trim().slice(0, 120),
      departureFromPlace: String(departureFromPlace || '').trim().slice(0, 160),
      cargoNotes: String(cargoNotes || '').trim().slice(0, 300),
      extendedNotes: String(extendedNotes || '').trim().slice(0, 600),
      shortNote: String(shortNote || '').trim().slice(0, 100),
      twhComment: updatedComment,
      conflicts,
      updatedAt: new Date().toISOString(),
      updatedBy: {
        userId: selfUserId || user.userId || null,
        memberId: canonicalDriverKey,
        name: userName,
        role: user.primaryRole?.label || 'Driver',
      },
    };
    driversSidecar[canonicalDriverKey] = nextDriverSidecar;

    const nextState = {
      ...prevState,
      eventId: String(eventId),
      updatedAt: nextDriverSidecar.updatedAt,
      drivers: driversSidecar,
    };
    await storage.saveEventState(eventId, nextState);
    cache.carpoolByEventId.delete(String(eventId));

    // Dispatch conflict notification via unified dispatchNotification() (non-blocking if email fails)
    let notification = null;
    const evMetaForNotify = Array.isArray(cache.events) ? cache.events.find((e) => String(e.id) === String(eventId)) : null;
    const evTitleForNotify = carpool?.meta?.title || evMetaForNotify?.title || `Event #${eventId}`;
    const evStartForNotify = carpool?.meta?.start || evMetaForNotify?.start || null;
    if (conflicts.length > 0) {
      const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
      const appBaseUrl = getRequestBaseUrl(req, appSettings).replace(/\/$/, '');
      const coordLink = appBaseUrl ? `${appBaseUrl}/coordinator.html?id=${encodeURIComponent(eventId)}` : `/coordinator.html?id=${encodeURIComponent(eventId)}`;
      const conflictLines = conflicts.map((c) => `• ${c.scoutName} (${c.legs?.join(' & ') || 'Both'}) — already claimed by ${c.otherDriverName}`);
      const coordEmails = Array.from(new Set(
        String(appSettings.coordinatorNotifyEmails || '')
          .split(/[,;\s]+/)
          .map((e) => e.trim())
          .filter((e) => e.includes('@')),
      ));
      const targets = coordEmails.length > 0 ? coordEmails : [''];
      const outcomes = [];
      for (const email of targets) {
        const resOut = await dispatchNotification({
          type: 'driver_conflict',
          eventId: String(eventId),
          eventStartDate: evStartForNotify,
          recipient: {
            email,
            isCoordinatorOrAdmin: true,
            displayName: 'Coordinator',
          },
          title: `⚠️ Carpool Conflict: ${evTitleForNotify}`,
          body: `${toDisplayName(canonicalDriverName)} updated their carpool and claimed scout(s) already assigned to another driver:\n${conflictLines.join('\n')}`,
          customHtml: `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;line-height:1.5;max-width:560px;"><h2 style="color:#b91c1c;margin:0 0 10px;">⚠️ Carpool Reassignment Conflict</h2><p><strong>${escapeHtml(toDisplayName(canonicalDriverName))}</strong> updated their carpool for <strong>${escapeHtml(evTitleForNotify)}</strong> and claimed scout(s) already assigned to another driver:</p><ul>${conflicts.map((c) => `<li><strong>${escapeHtml(c.scoutName)}</strong> (${escapeHtml((c.legs || []).join(' & ') || 'Both')}) — already claimed by ${escapeHtml(c.otherDriverName)}</li>`).join('')}</ul><p><a href="${escapeHtml(coordLink)}" style="display:inline-block;padding:8px 14px;background:#2563eb;color:#fff;text-decoration:none;border-radius:8px;font-weight:700;">Review in Coordinator View &rarr;</a></p></div>`,
          url: `/coordinator.html?id=${encodeURIComponent(eventId)}`,
          tag: `driver-conflict:${eventId}:${canonicalDriverKey}`,
          threadKey: `event-${eventId}`,
          threadTopic: `${getAppBranding(appSettings).displayName} — ${evTitleForNotify}`,
          skipCooldown: true,
          req,
        }).catch(() => null);
        if (resOut) outcomes.push(resOut);
      }
      notification = outcomes.find((o) => o?.email?.delivered)?.email
        || outcomes[0]?.email
        || { delivered: false, skippedReason: 'No coordinator email configured or filtered by policy.', outcomes };
    }

    // Best-effort ride_assignment / rider_moved dispatch for scout rider changes
    const prevSelfCarpoolDrv = existingDrivers.find((d) =>
      (selfTwhId && d.twhMemberId === selfTwhId) ||
      (selfDriverId && (d.memberId === selfDriverId || d.twhMemberId === selfDriverId)) ||
      (normalizeAuditDriverKey(canonicalDriverName) && normalizeAuditDriverKey(d.name) === normalizeAuditDriverKey(canonicalDriverName)),
    ) || null;
    const beforeSelfRiders = prevDriverSidecar
      ? [...(prevDriverSidecar.toRiders || []), ...(prevDriverSidecar.fromRiders || [])]
      : (prevSelfCarpoolDrv ? [...(prevSelfCarpoolDrv.claimedScoutsTo || []), ...(prevSelfCarpoolDrv.claimedScoutsFrom || [])].map((r) => (typeof r === 'string' ? r : (r?.originalName || r?.name || ''))).filter(Boolean) : []);
    const afterSelfRiders = isNotDriving ? [] : [...cleanToRiders, ...cleanFromRiders];
    if (beforeSelfRiders.length || afterSelfRiders.length) {
      notifyRiderAssignmentDiff({
        eventId,
        eventTitle: evTitleForNotify,
        eventStartDate: evStartForNotify,
        driverName: canonicalDriverName,
        beforeRiders: beforeSelfRiders,
        afterRiders: afterSelfRiders,
        actor: user,
        req,
      }).catch(() => {});
    }

    // Append structured, actor-attributed change entry to audit/audit-event-<id>.jsonl
    const selfDrvKey = normalizeAuditDriverKey(canonicalDriverName);
    const prevCarpoolDriver = !prevDriverSidecar
      ? existingDrivers.find((d) =>
        (selfTwhId && d.twhMemberId === selfTwhId) ||
        (selfDriverId && (d.memberId === selfDriverId || d.twhMemberId === selfDriverId)) ||
        (selfDrvKey && normalizeAuditDriverKey(d.name) === selfDrvKey),
      ) || null
      : null;

    const knownEventTitle = resolveKnownEventTitle(eventId);
    const auditEntry = buildDriverAuditChangeEntry({
      eventId,
      ...(knownEventTitle ? { eventTitle: knownEventTitle } : {}),
      actor: user,
      driverId: canonicalDriverKey,
      driverName: canonicalDriverName,
      before: {
        comment: baselineComment !== undefined
          ? baselineComment
          : (prevDriverSidecar?.twhComment ?? prevCarpoolDriver?.comment ?? ''),
        seats: prevDriverSidecar
          ? prevDriverSidecar.passengerSeats
          : (prevCarpoolDriver ? normalizeTwhTotalSeatsToPassengerSeats(prevCarpoolDriver.seats, prevCarpoolDriver.drivingToFrom) : undefined),
        drivingToFrom: prevDriverSidecar
          ? prevDriverSidecar.drivingToFrom
          : prevCarpoolDriver?.drivingToFrom,
      },
      after: {
        comment: updatedComment,
        seats: normalizedSeats,
        drivingToFrom: isNotDriving ? 'Not Driving' : drivingToFrom,
      },
      source: 'driver_self_service',
    });
    if (conflicts.length > 0) {
      auditEntry.conflicts = conflicts;
      auditEntry.notification = notification;
    }
    if (knownEventTitle && !auditEntry.eventTitle) auditEntry.eventTitle = knownEventTitle;
    storage.appendAuditEntry(eventId, auditEntry).catch((err) => {
      console.warn('[Audit] Failed to append driver self-service audit entry:', err.message);
    });

    return res.json({
      success: true,
      driverId: canonicalDriverKey,
      driverName: canonicalDriverName,
      updatedComment,
      passengerSeats: normalizedSeats,
      drivingToFrom: nextDriverSidecar.drivingToFrom,
      conflicts,
      notification,
      sidecar: nextDriverSidecar,
      twh: twhResult,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to save driver self-service update.' });
  }
});

app.post('/api/events/:id/family-attendance', requireUserAuth, async (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }

  const rawUpdates = Array.isArray(req.body?.updates) ? req.body.updates : [];
  if (rawUpdates.length === 0) {
    return res.status(400).json({ error: 'At least one attendance update is required.' });
  }

  try {
    const isCoord = Boolean(
      req.user?.capabilities?.canCoordinate
      || req.user?.capabilities?.canAdmin
      || req.user?.canCoordinate
      || req.user?.isSiteAdmin,
    );
    const twhDetails = await fetchEventTwhDetails({ eventId, forceRefresh: false }).catch(() => null);
    const knownEvMeta = (Array.isArray(cache.events) ? cache.events.find((e) => String(e.id) === String(eventId)) : null)
      || cache.carpoolByEventId?.get(String(eventId))?.data?.meta
      || null;
    const signupWindow = evaluateEventSignupWindow(twhDetails, {
      isCoordinator: isCoord,
      eventStartDate: knownEvMeta?.start || '',
      eventEndDate: knownEvMeta?.end || '',
    });
    if (!signupWindow.canEditAttendance) {
      return res.status(403).json({
        error: signupWindow.message || 'Attendance updates are closed for this event.',
        code: signupWindow.isPastDeadline
          ? 'SIGNUP_DEADLINE_PASSED'
          : (signupWindow.isPastEvent ? 'EVENT_ENDED' : 'SIGNUP_NOT_OPEN'),
        signupWindow,
      });
    }

    if (!cache.rosterSummary) {
      await hydrateRosterFromStorage().catch(() => null);
    }
    const family = resolveAuthorizedFamilyMembers(req.user || {}, cache.rosterSummary);
    const canonicalUpdates = [];
    for (const item of rawUpdates) {
      const reqId = String(item?.memberId || '').trim();
      const att = String(item?.attending || '').trim().toUpperCase();
      if (!reqId || !['Y', 'N', '?'].includes(att)) {
        return res.status(400).json({ error: 'Each update requires memberId and attending ("Y", "N", or "?").' });
      }
      const reqIdLower = reqId.toLowerCase();
      const authorizedMember = family.find((m) => (
        (m.twhMemberId && reqIdLower === m.twhMemberId.toLowerCase())
        || (m.memberId && (reqId === m.memberId || (isCanonicalMemberIdString(m.memberId) && reqIdLower === m.memberId.toLowerCase())))
        || (m.userId && reqIdLower === `user:${m.userId.toLowerCase()}`)
      ));
      if (!authorizedMember) {
        return res.status(403).json({
          error: `Forbidden: Member "${reqId}" is not part of your authorized household.`,
        });
      }
      const canonicalId = authorizedMember.twhMemberId || authorizedMember.memberId || buildCanonicalMemberId(authorizedMember);
      canonicalUpdates.push({
        memberId: canonicalId,
        twhMemberId: authorizedMember.twhMemberId || null,
        memberName: authorizedMember.name,
        attending: att,
      });
    }

    getTroopWebHostConfig();
    const twhRes = await updateFamilyAttendanceInTWH({ eventId, updates: canonicalUpdates });

    const prevState = (await storage.getEventState(eventId).catch(() => null)) || { eventId: String(eventId), drivers: {} };
    const nextFamilyAtt = { ...(prevState.familyAttendance || {}) };
    const nowIso = new Date().toISOString();
    for (const u of canonicalUpdates) {
      const oldKey = findFamilyAttendanceKey(nextFamilyAtt, {
        memberId: u.memberId,
        twhMemberId: u.twhMemberId,
        name: u.memberName,
      });
      if (oldKey && oldKey !== u.memberId) {
        delete nextFamilyAtt[oldKey];
      }
      const legacyNameKey = normalizeFullName(u.memberName);
      if (legacyNameKey && legacyNameKey !== u.memberId) {
        delete nextFamilyAtt[legacyNameKey];
      }
      nextFamilyAtt[u.memberId] = {
        memberId: u.memberId,
        twhMemberId: u.twhMemberId || null,
        name: u.memberName,
        attending: u.attending,
        updatedAt: nowIso,
      };
    }
    await storage.saveEventState(eventId, {
      ...prevState,
      eventId: String(eventId),
      updatedAt: nowIso,
      familyAttendance: nextFamilyAtt,
    });
    // Patch cached Form 3707 participation map & avoid invalidating Y-only CSV cache unless someone became Y or was already in CSV
    const evKey = String(eventId);
    const cachedPart = cache.participationByEventId.get(evKey);
    if (cachedPart && cachedPart.map && typeof cachedPart.map === 'object') {
      cachedPart.fetchedAt = Date.now();
      for (const u of canonicalUpdates) {
        for (const v of getNameVariations(u.memberName)) {
          cachedPart.map[v] = u.attending;
        }
      }
      if (!isTestEnvironment && (storage.mode === 'fs' || storage.mode === 'hybrid')) {
        storage.setCache(`event-participation-${evKey}`, cachedPart).catch(() => {});
      }
    }
    const existingCachedCarpool = cache.carpoolByEventId.get(evKey)?.data || null;
    const touchesCsvRows = Boolean(
      existingCachedCarpool
      && canonicalUpdates.some((u) => (
        u.attending === 'Y'
        || [...(existingCachedCarpool.drivers || []), ...(existingCachedCarpool.adults || []), ...(existingCachedCarpool.scouts || [])]
          .some((row) => matchesMemberIdentity(row, { memberId: u.memberId, twhMemberId: u.twhMemberId, name: u.memberName }))
      )),
    );
    if (touchesCsvRows) {
      cache.carpoolByEventId.delete(evKey);
    }

    const user = req.user || {};
    const actorDisplay = user.displayName || user.name || 'Member';
    const attText = canonicalUpdates.map((u) => `${toDisplayName(u.memberName)}: ${u.attending}`).join(', ');
    const famEvTitle = resolveKnownEventTitle(eventId);
    await storage.appendAuditEntry(eventId, {
      eventId: String(eventId),
      ...(famEvTitle ? { eventTitle: famEvTitle } : {}),
      entryType: 'attendance',
      action: 'family_attendance_update',
      timestamp: nowIso,
      ...(signupWindow.coordinatorOverride ? { coordinatorOverride: true } : {}),
      actor: {
        userId: user.userId || null,
        displayName: actorDisplay,
        authMethod: user.authMethod || 'session',
      },
      updates: canonicalUpdates,
      summary: `${actorDisplay} updated family attendance (${attText})${signupWindow.coordinatorOverride ? ' [coordinator override]' : ''}`,
    }).catch(() => {});

    return res.status(200).json({
      ok: true,
      eventId: String(eventId),
      updated: canonicalUpdates,
      signupWindow,
      twh: twhRes,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to update family attendance.' });
  }
});

// Save a scout's travel plan ("own_ride" vs "needs_ride" per leg) in event state JSON
app.post('/api/events/:id/scout-travel', requireUserAuth, async (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }

  const reqMemberId = String(req.body?.memberId || '').trim();
  const rawDefaultPlan = normalizeLegTravelPlan(req.body?.plan);
  const toPlan = normalizeLegTravelPlan(req.body?.toPlan) || rawDefaultPlan;
  const fromPlan = normalizeLegTravelPlan(req.body?.fromPlan) || rawDefaultPlan;
  const note = String(req.body?.note || '').trim().slice(0, 240);

  if (!reqMemberId) {
    return res.status(400).json({ error: 'memberId is required.' });
  }
  if (!toPlan || !fromPlan) {
    return res.status(400).json({ error: 'Valid toPlan and fromPlan ("own_ride" or "needs_ride") are required.' });
  }

  try {
    if (!cache.rosterSummary) {
      await hydrateRosterFromStorage().catch(() => null);
    }
    const user = req.user || {};
    const isCoord = Boolean(user.capabilities?.canCoordinate || user.capabilities?.canAdmin);
    let authorizedMember = null;
    if (isCoord) {
      authorizedMember = resolveRosterMemberByIdentity(cache.rosterSummary, reqMemberId);
    } else {
      const family = resolveAuthorizedFamilyMembers(user, cache.rosterSummary);
      const reqIdLower = reqMemberId.toLowerCase();
      authorizedMember = family.find((m) => (
        (m.twhMemberId && reqIdLower === m.twhMemberId.toLowerCase())
        || (m.memberId && (reqMemberId === m.memberId || (isCanonicalMemberIdString(m.memberId) && reqIdLower === m.memberId.toLowerCase())))
        || (m.userId && reqIdLower === `user:${m.userId.toLowerCase()}`)
      ));
      if (!authorizedMember) {
        return res.status(403).json({
          error: `Forbidden: Member "${reqMemberId}" is not part of your authorized household.`,
        });
      }
    }
    if (!authorizedMember) {
      return res.status(404).json({ error: `Scout "${reqMemberId}" was not found.` });
    }
    if (authorizedMember.isAdult) {
      return res.status(400).json({ error: 'Scout travel plans apply only to scouts.' });
    }

    const canonicalId = authorizedMember.twhMemberId || authorizedMember.memberId || buildCanonicalMemberId(authorizedMember) || reqMemberId;
    const prevState = (await storage.getEventState(eventId).catch(() => null)) || { eventId: String(eventId), drivers: {} };
    const nextScoutTravel = { ...(prevState.scoutTravel || {}) };
    const oldKey = findScoutTravelKey(nextScoutTravel, {
      memberId: canonicalId,
      twhMemberId: authorizedMember.twhMemberId,
      name: authorizedMember.name,
    });
    if (oldKey && oldKey !== canonicalId) {
      delete nextScoutTravel[oldKey];
    }
    const legacyNameKey = normalizeFullName(authorizedMember.name);
    if (legacyNameKey && legacyNameKey !== canonicalId) {
      delete nextScoutTravel[legacyNameKey];
    }

    const nowIso = new Date().toISOString();
    const actorDisplay = user.displayName || user.name || 'Member';
    const entry = {
      memberId: canonicalId,
      twhMemberId: authorizedMember.twhMemberId || null,
      name: authorizedMember.name,
      toPlan,
      fromPlan,
      note,
      updatedAt: nowIso,
      updatedBy: {
        userId: user.userId || null,
        name: actorDisplay,
      },
    };
    nextScoutTravel[canonicalId] = entry;

    await storage.saveEventState(eventId, {
      ...prevState,
      eventId: String(eventId),
      updatedAt: nowIso,
      scoutTravel: nextScoutTravel,
    });

    const scoutDisplay = authorizedMember.displayName || toDisplayName(authorizedMember.name) || 'Scout';
    const planDesc = toPlan === fromPlan
      ? (toPlan === 'own_ride' ? 'Own ride (both ways)' : 'Needs carpool (both ways)')
      : `TO: ${toPlan === 'own_ride' ? 'Own ride' : 'Needs ride'}, FROM: ${fromPlan === 'own_ride' ? 'Own ride' : 'Needs ride'}`;
    const travelEvTitle = resolveKnownEventTitle(eventId);
    await storage.appendAuditEntry(eventId, {
      eventId: String(eventId),
      ...(travelEvTitle ? { eventTitle: travelEvTitle } : {}),
      entryType: 'scout_travel',
      action: 'scout_travel_update',
      timestamp: nowIso,
      actor: {
        userId: user.userId || null,
        displayName: actorDisplay,
        authMethod: user.authMethod || 'session',
      },
      scout: {
        memberId: canonicalId,
        name: authorizedMember.name,
        displayName: scoutDisplay,
      },
      toPlan,
      fromPlan,
      note,
      summary: `${actorDisplay} set travel plan for ${scoutDisplay}: ${planDesc}`,
    }).catch(() => {});

    return res.status(200).json({
      ok: true,
      eventId: String(eventId),
      travelPlan: buildDefaultTravelPlanView(entry),
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to save scout travel plan.' });
  }
});

// Create or update a parent's seat request for an open-seat driver
app.post('/api/events/:id/seat-requests', requireUserAuth, async (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }

  const reqScoutId = String(req.body?.scoutMemberId || req.body?.memberId || '').trim();
  const reqDriverId = String(req.body?.driverId || '').trim();
  const legs = Array.from(new Set(
    (Array.isArray(req.body?.legs) ? req.body.legs : ['TO', 'FROM'])
      .map((l) => String(l || '').trim().toUpperCase())
      .filter((l) => l === 'TO' || l === 'FROM'),
  ));
  const note = String(req.body?.note || '').trim().slice(0, 240);

  if (!reqScoutId || !reqDriverId || legs.length === 0) {
    return res.status(400).json({ error: 'scoutMemberId, driverId, and at least one leg ("TO" or "FROM") are required.' });
  }

  try {
    if (!cache.rosterSummary) {
      await hydrateRosterFromStorage().catch(() => null);
    }
    const user = req.user || {};
    const isCoord = Boolean(user.capabilities?.canCoordinate || user.capabilities?.canAdmin);

    let scoutMember = null;
    if (isCoord) {
      scoutMember = resolveRosterMemberByIdentity(cache.rosterSummary, reqScoutId);
    } else {
      const family = resolveAuthorizedFamilyMembers(user, cache.rosterSummary);
      const reqIdLower = reqScoutId.toLowerCase();
      scoutMember = family.find((m) => (
        (m.twhMemberId && reqIdLower === m.twhMemberId.toLowerCase())
        || (m.memberId && (reqScoutId === m.memberId || (isCanonicalMemberIdString(m.memberId) && reqIdLower === m.memberId.toLowerCase())))
        || (m.userId && reqIdLower === `user:${m.userId.toLowerCase()}`)
      ));
      if (!scoutMember) {
        return res.status(403).json({
          error: `Forbidden: Member "${reqScoutId}" is not part of your authorized household.`,
        });
      }
    }
    if (!scoutMember) {
      return res.status(404).json({ error: `Scout "${reqScoutId}" was not found.` });
    }

    const prevState = (await storage.getEventState(eventId).catch(() => null)) || { eventId: String(eventId), drivers: {} };
    const cachedCarpool = cache.carpoolByEventId.get(String(eventId))?.data || null;
    const cachedDriver = (cachedCarpool?.drivers || []).find((d) => matchesMemberIdentity(d, reqDriverId)) || null;
    const driverRoster = resolveRosterMemberByIdentity(cache.rosterSummary, cachedDriver || reqDriverId);
    const sidecarDriverKey = findDriverSidecarKey(prevState, cachedDriver || driverRoster || reqDriverId);
    const sidecarDriver = sidecarDriverKey ? prevState.drivers?.[sidecarDriverKey] : null;

    if (!driverRoster && !cachedDriver && !sidecarDriver) {
      return res.status(404).json({ error: `Driver "${reqDriverId}" was not found.` });
    }

    const driverCanonicalKey =
      driverRoster?.twhMemberId
      || cachedDriver?.twhMemberId
      || sidecarDriver?.twhMemberId
      || driverRoster?.memberId
      || cachedDriver?.memberId
      || sidecarDriverKey
      || reqDriverId;
    const driverName = driverRoster?.name || cachedDriver?.name || sidecarDriver?.driverName || reqDriverId;
    const driverDisplay = driverRoster?.displayName || toDisplayName(driverName);

    const scoutCanonicalId = scoutMember.twhMemberId || scoutMember.memberId || buildCanonicalMemberId(scoutMember) || reqScoutId;
    const scoutDisplay = scoutMember.displayName || toDisplayName(scoutMember.name);
    const actorRoster = resolveRosterMemberByIdentity(cache.rosterSummary, user) || user;
    const actorDisplay = user.displayName || toDisplayName(user.name) || 'Parent';
    const actorPhone = cleanAndDedupePhones(actorRoster?.cellPhone || actorRoster?.phone || actorRoster?.homePhone || '').split(' / ')[0].trim();
    const actorEmail = String(user.verifiedEmail || actorRoster?.email || '').trim();

    const nowIso = new Date().toISOString();
    const requests = normalizeSeatRequestsList(prevState.seatRequests);
    let existing = requests.find((r) => (
      r.status === 'pending'
      && matchesMemberIdentity({ memberId: r.scoutMemberId, twhMemberId: r.scoutTwhMemberId, name: r.scoutName }, {
        memberId: scoutCanonicalId,
        twhMemberId: scoutMember.twhMemberId,
        name: scoutMember.name,
      })
      && matchesMemberIdentity({ memberId: r.driverId || r.driverKey, twhMemberId: r.driverTwhMemberId, name: r.driverName }, {
        memberId: driverCanonicalKey,
        twhMemberId: driverRoster?.twhMemberId || cachedDriver?.twhMemberId,
        name: driverName,
      })
    ));

    if (existing) {
      existing.legs = legs;
      existing.note = note;
      existing.updatedAt = nowIso;
    } else {
      existing = {
        id: `req_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        scoutMemberId: scoutCanonicalId,
        scoutTwhMemberId: scoutMember.twhMemberId || null,
        scoutName: scoutMember.name,
        requestedByUserId: user.userId || null,
        requestedByName: actorDisplay,
        requestedByPhone: actorPhone,
        requestedByEmail: actorEmail,
        driverKey: driverCanonicalKey,
        driverId: driverRoster?.memberId || cachedDriver?.memberId || driverCanonicalKey,
        driverTwhMemberId: driverRoster?.twhMemberId || cachedDriver?.twhMemberId || null,
        driverName,
        legs,
        note,
        status: 'pending',
        createdAt: nowIso,
        updatedAt: nowIso,
        resolvedAt: null,
        resolvedBy: null,
        responseNote: '',
      };
      requests.push(existing);
    }

    const nextScoutTravel = { ...(prevState.scoutTravel || {}) };
    if (!findScoutTravelEntry(nextScoutTravel, { memberId: scoutCanonicalId, twhMemberId: scoutMember.twhMemberId, name: scoutMember.name })) {
      nextScoutTravel[scoutCanonicalId] = {
        memberId: scoutCanonicalId,
        twhMemberId: scoutMember.twhMemberId || null,
        name: scoutMember.name,
        toPlan: 'needs_ride',
        fromPlan: 'needs_ride',
        note: '',
        updatedAt: nowIso,
        updatedBy: { userId: user.userId || null, name: actorDisplay },
      };
    }

    await storage.saveEventState(eventId, {
      ...prevState,
      eventId: String(eventId),
      updatedAt: nowIso,
      scoutTravel: nextScoutTravel,
      seatRequests: requests,
    });

    const legsLabel = legs.join(' & ');
    const reqCreateEvTitle = resolveKnownEventTitle(eventId);
    await storage.appendAuditEntry(eventId, {
      eventId: String(eventId),
      ...(reqCreateEvTitle ? { eventTitle: reqCreateEvTitle } : {}),
      entryType: 'seat_request',
      action: 'created',
      timestamp: nowIso,
      actor: {
        userId: user.userId || null,
        displayName: actorDisplay,
      },
      scout: {
        memberId: scoutCanonicalId,
        name: scoutMember.name,
        displayName: scoutDisplay,
      },
      driver: {
        driverId: driverCanonicalKey,
        name: driverName,
        displayName: driverDisplay,
      },
      legs,
      note,
      summary: `${actorDisplay} requested seat for ${scoutDisplay} (${legsLabel}) with ${driverDisplay}`,
    }).catch(() => {});

    // Unified dispatch (Web Push + Email via policy, rollout scope, dev guard, quiet hours, unsubscribe)
    let notification = null;
    const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
    const branding = getAppBranding(appSettings);
    const evMetaForReq = Array.isArray(cache.events) ? cache.events.find((e) => String(e.id) === String(eventId)) : null;
    const evTitle = cachedCarpool?.meta?.title || evMetaForReq?.title || `Event #${eventId}`;
    const evStartForReq = cachedCarpool?.meta?.start || evMetaForReq?.start || null;
    const driverEmails = Array.from(new Set(
      [driverRoster?.email, driverRoster?.email2, cachedDriver?.email]
        .map((e) => String(e || '').trim())
        .filter((e) => e.includes('@')),
    ));
    const appBaseUrl = getRequestBaseUrl(req, appSettings).replace(/\/$/, '');
    const driverPortalUrl = `${appBaseUrl}/driver.html?id=${encodeURIComponent(eventId)}`;
    const carpoolUrl = `${appBaseUrl}/carpool.html?id=${encodeURIComponent(eventId)}`;
    const contactLine = [actorPhone ? `Phone: ${actorPhone}` : '', actorEmail ? `Email: ${actorEmail}` : ''].filter(Boolean).join(' • ');
    const textLines = [
      `Hi ${driverDisplay},`,
      '',
      `${actorDisplay} requested a carpool seat for ${scoutDisplay} on ${evTitle} (${legsLabel}).`,
      ...(note ? [`Note: ${note}`] : []),
      ...(contactLine ? [`Parent contact: ${contactLine}`] : []),
      '',
      `Accept or decline in one tap: ${driverPortalUrl}`,
      `Or view the full Event Carpool page: ${carpoolUrl}`,
    ];
    const reqHtml = `
      <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;line-height:1.5;">
        <h2 style="margin:0 0 10px;font-size:1.05rem;">🙋 Carpool Seat Request — ${escapeHtml(evTitle)}</h2>
        <p><strong>${escapeHtml(actorDisplay)}</strong> requested a seat for <strong>${escapeHtml(scoutDisplay)}</strong> (<strong>${escapeHtml(legsLabel)}</strong>).</p>
        ${note ? `<p style="background:#f8fafc;border-left:3px solid #2563eb;padding:8px 10px;"><strong>Note:</strong> ${escapeHtml(note)}</p>` : ''}
        ${contactLine ? `<p style="font-size:0.9rem;color:#475569;">${escapeHtml(contactLine)}</p>` : ''}
        <p style="margin-top:14px;">
          <a href="${escapeHtml(driverPortalUrl)}" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;padding:9px 14px;border-radius:8px;font-weight:700;">Review &amp; Accept in My Car &rarr;</a>
        </p>
      </div>
    `.trim();
    const primaryDriverEmail = driverEmails[0] || '';
    const dispatchOut = await dispatchNotification({
      type: 'seat_request',
      eventId: String(eventId),
      eventStartDate: evStartForReq,
      recipient: {
        memberId: driverRoster?.memberId || driverCanonicalKey,
        twhMemberId: driverRoster?.twhMemberId || '',
        userId: driverRoster?.userId || '',
        name: driverName,
        displayName: driverDisplay,
        email: primaryDriverEmail,
      },
      title: `Seat Request: ${scoutDisplay}`,
      body: `${actorDisplay} requested a ${legsLabel} seat for ${evTitle}.`,
      customText: textLines.join('\n'),
      customHtml: reqHtml,
      url: `/driver.html?id=${encodeURIComponent(eventId)}`,
      tag: `seat-req:${existing.id}`,
      threadKey: `event-${eventId}`,
      threadTopic: `${branding.displayName} — ${evTitle}`,
      skipCooldown: true,
      req,
    }).catch(() => null);
    notification = dispatchOut?.email || null;
    // Also copy secondary driver email address if present
    for (const extraEmail of driverEmails.slice(1)) {
      dispatchNotification({
        type: 'seat_request',
        eventId: String(eventId),
        eventStartDate: evStartForReq,
        recipient: {
          memberId: driverRoster?.memberId || driverCanonicalKey,
          name: driverName,
          displayName: driverDisplay,
          email: extraEmail,
        },
        title: `Seat Request: ${scoutDisplay}`,
        body: `${actorDisplay} requested a ${legsLabel} seat for ${evTitle}.`,
        customText: textLines.join('\n'),
        customHtml: reqHtml,
        url: `/driver.html?id=${encodeURIComponent(eventId)}`,
        tag: `seat-req:${existing.id}`,
        threadKey: `event-${eventId}`,
        threadTopic: `${branding.displayName} — ${evTitle}`,
        skipCooldown: true,
        suppressPush: true,
        req,
      }).catch(() => null);
    }

    return res.status(200).json({
      ok: true,
      eventId: String(eventId),
      request: existing,
      notification,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to submit seat request.' });
  }
});

// Resolve (accept, decline, or cancel) a pending carpool seat request
app.post('/api/events/:id/seat-requests/:reqId/resolve', requireUserAuth, async (req, res) => {
  const eventId = req.params.id;
  const reqId = String(req.params.reqId || '').trim();
  const action = String(req.body?.action || '').trim().toLowerCase();
  const responseNote = String(req.body?.responseNote || '').trim().slice(0, 240);

  if (!eventId || !/^\d+$/.test(eventId) || !reqId) {
    return res.status(400).json({ error: 'Valid numeric event ID and request ID are required.' });
  }
  if (!['accept', 'decline', 'cancel'].includes(action)) {
    return res.status(400).json({ error: 'action must be "accept", "decline", or "cancel".' });
  }

  try {
    if (!cache.rosterSummary) {
      await hydrateRosterFromStorage().catch(() => null);
    }
    const user = req.user || {};
    const isCoord = Boolean(user.capabilities?.canCoordinate || user.capabilities?.canAdmin);

    const prevState = (await storage.getEventState(eventId).catch(() => null)) || { eventId: String(eventId), drivers: {} };
    const requests = normalizeSeatRequestsList(prevState.seatRequests);
    const reqIndex = requests.findIndex((r) => r.id === reqId);
    if (reqIndex === -1) {
      return res.status(404).json({ error: 'Seat request not found.' });
    }
    const reqObj = requests[reqIndex];
    if (reqObj.status !== 'pending') {
      return res.status(409).json({ error: `Seat request was already ${reqObj.status}.`, request: reqObj });
    }

    const family = resolveAuthorizedFamilyMembers(user, cache.rosterSummary);
    const isRequesterFamily = Boolean(
      (user.userId && reqObj.requestedByUserId && user.userId === reqObj.requestedByUserId)
      || family.some((m) => matchesMemberIdentity(m, {
        memberId: reqObj.scoutMemberId,
        twhMemberId: reqObj.scoutTwhMemberId,
        name: reqObj.scoutName,
      })),
    );
    const isDriverOwner = matchesMemberIdentity(user, {
      memberId: reqObj.driverId || reqObj.driverKey,
      twhMemberId: reqObj.driverTwhMemberId,
      name: reqObj.driverName,
    });

    if (action === 'cancel' && !isRequesterFamily && !isCoord) {
      return res.status(403).json({ error: 'Forbidden: Only the requesting household or a coordinator may cancel this request.' });
    }
    if ((action === 'accept' || action === 'decline') && !isDriverOwner && !isCoord) {
      return res.status(403).json({ error: 'Forbidden: Only the target driver or a coordinator may accept or decline this request.' });
    }

    const nowIso = new Date().toISOString();
    const actorDisplay = user.displayName || toDisplayName(user.name) || 'Member';
    const scoutDisplay = toDisplayName(reqObj.scoutName) || 'Scout';
    const driverDisplay = toDisplayName(reqObj.driverName) || 'Driver';
    const legsLabel = (reqObj.legs || []).join(' & ');

    let twhResult = null;
    const driversSidecar = { ...(prevState.drivers || {}) };

    if (action === 'accept') {
      let carpool = cache.carpoolByEventId.get(String(eventId))?.data || null;
      if (!carpool) {
        try {
          carpool = await fetchEventCarpoolDetails({ eventId, forceRefresh: false });
        } catch {
          carpool = null;
        }
      }
      const targetDriverRef = {
        memberId: reqObj.driverId || reqObj.driverKey,
        twhMemberId: reqObj.driverTwhMemberId,
        name: reqObj.driverName,
      };
      const existingSidecarKey = findDriverSidecarKey(prevState, targetDriverRef);
      const prevDrvSidecar = existingSidecarKey ? driversSidecar[existingSidecarKey] : null;
      const carpoolDrv = (carpool?.drivers || []).find((d) => matchesMemberIdentity(d, targetDriverRef)) || null;
      const driverRoster = resolveRosterMemberByIdentity(cache.rosterSummary, targetDriverRef);

      const canonicalDriverName = prevDrvSidecar?.driverName || carpoolDrv?.name || driverRoster?.name || reqObj.driverName;
      const canonicalDriverKey =
        driverRoster?.twhMemberId
        || carpoolDrv?.twhMemberId
        || prevDrvSidecar?.twhMemberId
        || driverRoster?.memberId
        || carpoolDrv?.memberId
        || existingSidecarKey
        || normalizeFullName(canonicalDriverName);

      const collectExistingRiders = (sideIds, sideNames, claimedItems) => {
        const list = [];
        const seen = new Set();
        const addR = (ref) => {
          const rec = resolveRosterMemberByIdentity(cache.rosterSummary, ref);
          const nm = rec?.name || (typeof ref === 'string' && !isCanonicalMemberIdString(ref) ? ref : ref?.name) || '';
          const id = rec?.twhMemberId || rec?.memberId || (typeof ref === 'object' ? (ref.twhMemberId || ref.memberId) : (isCanonicalMemberIdString(ref) ? ref : null));
          const key = id || normalizeFullName(nm);
          if (!key || seen.has(key) || !nm) return;
          seen.add(key);
          list.push({ id: id || null, name: nm });
        };
        if (Array.isArray(sideIds) && sideIds.length) sideIds.forEach(addR);
        if (Array.isArray(sideNames) && sideNames.length) sideNames.forEach((n) => addR({ name: n }));
        if (!sideIds?.length && !sideNames?.length && Array.isArray(claimedItems)) {
          claimedItems.forEach((c) => addR(typeof c === 'string' ? { name: c } : { memberId: c?.memberId, twhMemberId: c?.twhMemberId, name: c?.originalName || c?.name || '' }));
        }
        return list;
      };

      const toList = collectExistingRiders(prevDrvSidecar?.toRiderIds, prevDrvSidecar?.toRiders, carpoolDrv?.claimedRidersTo || carpoolDrv?.claimedScoutsTo);
      const fromList = collectExistingRiders(prevDrvSidecar?.fromRiderIds, prevDrvSidecar?.fromRiders, carpoolDrv?.claimedRidersFrom || carpoolDrv?.claimedScoutsFrom);
      const scoutRoster = resolveRosterMemberByIdentity(cache.rosterSummary, {
        memberId: reqObj.scoutMemberId,
        twhMemberId: reqObj.scoutTwhMemberId,
        name: reqObj.scoutName,
      });
      const scoutRefToAdd = {
        id: scoutRoster?.twhMemberId || scoutRoster?.memberId || reqObj.scoutTwhMemberId || reqObj.scoutMemberId || null,
        name: scoutRoster?.name || reqObj.scoutName,
      };
      const addIfMissing = (arr) => {
        const already = arr.some((item) => matchesMemberIdentity({ memberId: item.id, name: item.name }, {
          memberId: scoutRefToAdd.id,
          twhMemberId: reqObj.scoutTwhMemberId,
          name: scoutRefToAdd.name,
        }));
        if (!already && scoutRefToAdd.name) arr.push(scoutRefToAdd);
      };
      if (reqObj.legs.includes('TO')) addIfMissing(toList);
      if (reqObj.legs.includes('FROM')) addIfMissing(fromList);

      const fallbackPassengerSeats = prevDrvSidecar?.passengerSeats !== undefined
        ? Number(prevDrvSidecar.passengerSeats) || 0
        : (carpoolDrv?.seats > 0 ? Math.max(0, Number(carpoolDrv.seats) - 1) : 0);
      let nextToSeats = prevDrvSidecar?.toSeats !== undefined ? Number(prevDrvSidecar.toSeats) || 0 : fallbackPassengerSeats;
      let nextFromSeats = prevDrvSidecar?.fromSeats !== undefined ? Number(prevDrvSidecar.fromSeats) || 0 : fallbackPassengerSeats;
      if (reqObj.legs.includes('TO') && nextToSeats < toList.length) nextToSeats = toList.length;
      if (reqObj.legs.includes('FROM') && nextFromSeats < fromList.length) nextFromSeats = fromList.length;
      const nextMaxSeats = Math.max(nextToSeats, nextFromSeats);

      let nextDirection = prevDrvSidecar?.drivingToFrom || carpoolDrv?.drivingToFrom || 'To and From';
      const normDir = normalizeAuditDrivingDirection(nextDirection);
      if (normDir === 'To Only' && reqObj.legs.includes('FROM')) nextDirection = 'To and From';
      else if (normDir === 'From Only' && reqObj.legs.includes('TO')) nextDirection = 'To and From';
      else if (normDir === 'Not Driving' || !normDir) {
        if (reqObj.legs.includes('TO') && reqObj.legs.includes('FROM')) nextDirection = 'To and From';
        else if (reqObj.legs.includes('TO')) nextDirection = 'To Only';
        else nextDirection = 'From Only';
      }

      const shortNote = String(prevDrvSidecar?.shortNote || '').trim();
      const updatedComment = formatDriverSelfServiceComment({
        toRiders: toList.map((r) => r.name),
        fromRiders: fromList.map((r) => r.name),
        toSeats: nextToSeats,
        fromSeats: nextFromSeats,
        drivingToFrom: nextDirection,
        shortNote,
      });

      if (updatedComment.length > 100) {
        return res.status(400).json({
          error: `Adding ${scoutDisplay} would generate a ${updatedComment.length}-character comment (TroopWebHost max is 100). Open Manage My Car or Coordinator to shorten the note.`,
        });
      }

      getTroopWebHostConfig();
      twhResult = await updateEventDriverInTWH({
        eventId,
        driverName: canonicalDriverName,
        updatedComment,
        passengerSeats: nextMaxSeats,
        drivingToFrom: toTwhDrivingDirection(nextDirection),
        isDriver: true,
        attending: 'Y',
        baselineComment: prevDrvSidecar?.twhComment ?? carpoolDrv?.comment,
        force: true,
      });

      if (existingSidecarKey && existingSidecarKey !== canonicalDriverKey) {
        delete driversSidecar[existingSidecarKey];
      }
      driversSidecar[canonicalDriverKey] = {
        ...(prevDrvSidecar || {}),
        driverId: canonicalDriverKey,
        twhMemberId: driverRoster?.twhMemberId || carpoolDrv?.twhMemberId || prevDrvSidecar?.twhMemberId || null,
        userId: driverRoster?.userId || carpoolDrv?.userId || prevDrvSidecar?.userId || null,
        driverName: canonicalDriverName,
        attending: 'Y',
        drivingToFrom: nextDirection,
        passengerSeats: nextMaxSeats,
        toSeats: nextToSeats,
        fromSeats: nextFromSeats,
        toRiderIds: toList.map((r) => r.id).filter(Boolean),
        fromRiderIds: fromList.map((r) => r.id).filter(Boolean),
        toRiders: toList.map((r) => r.name),
        fromRiders: fromList.map((r) => r.name),
        twhComment: updatedComment,
        updatedAt: nowIso,
        updatedBy: {
          userId: user.userId || null,
          memberId: canonicalDriverKey,
          name: actorDisplay,
          role: user.primaryRole?.label || 'Driver',
        },
      };

      const changeAudit = buildDriverAuditChangeEntry({
        eventId,
        actor: user,
        driverId: canonicalDriverKey,
        driverName: canonicalDriverName,
        before: {
          comment: prevDrvSidecar?.twhComment ?? carpoolDrv?.comment ?? '',
          seats: fallbackPassengerSeats,
          drivingToFrom: prevDrvSidecar?.drivingToFrom ?? carpoolDrv?.drivingToFrom,
        },
        after: {
          comment: updatedComment,
          seats: nextMaxSeats,
          drivingToFrom: nextDirection,
        },
        source: isDriverOwner ? 'driver_self_service' : 'coordinator',
      });
      storage.appendAuditEntry(eventId, changeAudit).catch(() => {});
    }

    requests[reqIndex] = {
      ...reqObj,
      status: action === 'cancel' ? 'cancelled' : (action === 'decline' ? 'declined' : 'accepted'),
      resolvedAt: nowIso,
      updatedAt: nowIso,
      resolvedBy: { userId: user.userId || null, name: actorDisplay },
      responseNote,
    };

    await storage.saveEventState(eventId, {
      ...prevState,
      eventId: String(eventId),
      updatedAt: nowIso,
      drivers: driversSidecar,
      seatRequests: requests,
    });
    if (action === 'accept') {
      cache.carpoolByEventId.delete(String(eventId));
    }

    const reqResolveEvTitle = resolveKnownEventTitle(eventId);
    await storage.appendAuditEntry(eventId, {
      eventId: String(eventId),
      ...(reqResolveEvTitle ? { eventTitle: reqResolveEvTitle } : {}),
      entryType: 'seat_request',
      action: action === 'cancel' ? 'cancelled' : (action === 'decline' ? 'declined' : 'accepted'),
      timestamp: nowIso,
      actor: {
        userId: user.userId || null,
        displayName: actorDisplay,
      },
      scout: {
        memberId: reqObj.scoutMemberId,
        name: reqObj.scoutName,
        displayName: scoutDisplay,
      },
      driver: {
        driverId: reqObj.driverKey,
        name: reqObj.driverName,
        displayName: driverDisplay,
      },
      legs: reqObj.legs,
      responseNote,
      summary: action === 'cancel'
        ? `${actorDisplay} cancelled seat request for ${scoutDisplay} with ${driverDisplay}`
        : `${actorDisplay} ${action === 'accept' ? 'accepted' : 'declined'} seat request for ${scoutDisplay} (${legsLabel})`,
    }).catch(() => {});

    // Best-effort unified notification to requester on accept or decline
    if (action === 'accept' || action === 'decline') {
      const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
      const branding = getAppBranding(appSettings);
      const evMetaRes = Array.isArray(cache.events) ? cache.events.find((e) => String(e.id) === String(eventId)) : null;
      const evTitle = evMetaRes?.title || reqResolveEvTitle || `Event #${eventId}`;
      const appBaseUrl = getRequestBaseUrl(req, appSettings).replace(/\/$/, '');
      const carpoolUrl = `${appBaseUrl}/carpool.html?id=${encodeURIComponent(eventId)}`;
      const verb = action === 'accept' ? 'accepted' : 'declined';
      const customText = [
        `${driverDisplay} ${verb} your carpool seat request for ${scoutDisplay} (${legsLabel}) on ${evTitle}.`,
        ...(responseNote ? [`Note: ${responseNote}`] : []),
        '',
        `View Event Carpool: ${carpoolUrl}`,
      ].join('\n');
      const customHtml = `
        <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;line-height:1.5;">
          <p><strong>${escapeHtml(driverDisplay)}</strong> ${verb} your carpool seat request for <strong>${escapeHtml(scoutDisplay)}</strong> (${escapeHtml(legsLabel)}) on <strong>${escapeHtml(evTitle)}</strong>.</p>
          ${responseNote ? `<p><strong>Note:</strong> ${escapeHtml(responseNote)}</p>` : ''}
          <p><a href="${escapeHtml(carpoolUrl)}">View Event Carpool &rarr;</a></p>
        </div>
      `.trim();
      dispatchNotification({
        type: action === 'accept' ? 'ride_assignment' : 'seat_request',
        eventId: String(eventId),
        eventStartDate: evMetaRes?.start || null,
        recipient: {
          memberId: reqObj.requestedByMemberId || '',
          userId: reqObj.requestedByUserId || '',
          name: reqObj.requestedByName || '',
          displayName: reqObj.requestedByName || '',
          email: reqObj.requestedByEmail || '',
        },
        title: action === 'accept' ? `Ride Confirmed: ${scoutDisplay}` : `Seat Request Declined: ${scoutDisplay}`,
        body: action === 'accept'
          ? `${driverDisplay} accepted ${scoutDisplay} (${legsLabel}) for ${evTitle}.`
          : `${driverDisplay} declined the seat request for ${scoutDisplay} (${legsLabel}).`,
        customText,
        customHtml,
        url: `/carpool.html?id=${encodeURIComponent(eventId)}`,
        tag: `seat-req-res:${reqObj.id}`,
        threadKey: `event-${eventId}`,
        threadTopic: `${branding.displayName} — ${evTitle}`,
        skipCooldown: true,
        req,
      }).catch(() => {});
    }

    return res.status(200).json({
      ok: true,
      eventId: String(eventId),
      request: requests[reqIndex],
      ...(twhResult ? { twh: twhResult } : {}),
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to resolve seat request.' });
  }
});

// ============================================================
// Event Signup Deadline Parsing & Audit Log Title Enrichment
// ============================================================

const DEFAULT_TROOP_TIMEZONE = 'America/Los_Angeles';

function getZonedYmd(date, timeZone = DEFAULT_TROOP_TIMEZONE) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
  } catch {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
}

function zonedLocalToEpochMs(year, month1, day, hour = 0, minute = 0, second = 0, timeZone = DEFAULT_TROOP_TIMEZONE) {
  const approxUtc = Date.UTC(year, month1 - 1, day, hour, minute, second);
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(new Date(approxUtc));
    const map = {};
    for (const p of parts) map[p.type] = p.value;
    const hVal = Number(map.hour) === 24 ? 0 : Number(map.hour);
    const tzAsUtc = Date.UTC(
      Number(map.year),
      Number(map.month) - 1,
      Number(map.day),
      hVal,
      Number(map.minute),
      Number(map.second),
    );
    const offsetMs = tzAsUtc - approxUtc;
    return approxUtc - offsetMs;
  } catch {
    return approxUtc;
  }
}

function parseTwhSignupDate(raw, { timeZone = DEFAULT_TROOP_TIMEZONE } = {}) {
  const s = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!s) return null;

  const isoMatch = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?$/i);
  if (isoMatch) {
    const y = parseInt(isoMatch[1], 10);
    const m = parseInt(isoMatch[2], 10);
    const d = parseInt(isoMatch[3], 10);
    if (m < 1 || m > 12 || d < 1 || d > 31) return null;
    const hasTime = isoMatch[4] !== undefined;
    let hh = hasTime ? parseInt(isoMatch[4], 10) : 0;
    const mm = hasTime ? parseInt(isoMatch[5], 10) : 0;
    const ss = hasTime && isoMatch[6] ? parseInt(isoMatch[6], 10) : 0;
    const ap = (isoMatch[7] || '').toUpperCase();
    if (ap === 'PM' && hh < 12) hh += 12;
    if (ap === 'AM' && hh === 12) hh = 0;
    const ymd = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    return {
      raw: s,
      ymd,
      hasTime,
      epochMs: hasTime ? zonedLocalToEpochMs(y, m, d, hh, mm, ss, timeZone) : null,
    };
  }

  const slashMatch = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?:\s+(?:at\s+)?(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?$/i);
  if (slashMatch) {
    const m = parseInt(slashMatch[1], 10);
    const d = parseInt(slashMatch[2], 10);
    let y = parseInt(slashMatch[3], 10);
    if (y < 100) y += y < 70 ? 2000 : 1900;
    if (m < 1 || m > 12 || d < 1 || d > 31) return null;
    const hasTime = slashMatch[4] !== undefined;
    let hh = hasTime ? parseInt(slashMatch[4], 10) : 0;
    const mm = hasTime ? parseInt(slashMatch[5], 10) : 0;
    const ss = hasTime && slashMatch[6] ? parseInt(slashMatch[6], 10) : 0;
    const ap = (slashMatch[7] || '').toUpperCase();
    if (ap === 'PM' && hh < 12) hh += 12;
    if (ap === 'AM' && hh === 12) hh = 0;
    const ymd = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    return {
      raw: s,
      ymd,
      hasTime,
      epochMs: hasTime ? zonedLocalToEpochMs(y, m, d, hh, mm, ss, timeZone) : null,
    };
  }

  const parsedMs = Date.parse(s);
  if (!Number.isFinite(parsedMs)) return null;
  const parsedDate = new Date(parsedMs);
  const hasTime = /\d{1,2}:\d{2}/.test(s);
  return {
    raw: s,
    ymd: getZonedYmd(parsedDate, timeZone),
    hasTime,
    epochMs: hasTime ? parsedMs : null,
  };
}

function evaluateEventSignupWindow(
  twhDetails,
  { now = new Date(), isCoordinator = false, timeZone = DEFAULT_TROOP_TIMEZONE, eventStartDate = '', eventEndDate = '' } = {},
) {
  const signupStartDate = String(twhDetails?.signupStartDate || '').trim();
  const signupDeadline = String(twhDetails?.signupDeadline || '').trim();
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowYmd = getZonedYmd(nowDate, timeZone);
  const nowMs = nowDate.getTime();

  const startParsed = parseTwhSignupDate(signupStartDate, { timeZone });
  const deadlineParsed = parseTwhSignupDate(signupDeadline, { timeZone });
  const evEndParsed = parseTwhSignupDate(eventEndDate || eventStartDate, { timeZone });

  let isBeforeStart = false;
  if (startParsed) {
    isBeforeStart = startParsed.hasTime && startParsed.epochMs !== null
      ? nowMs < startParsed.epochMs
      : nowYmd < startParsed.ymd;
  }

  let isPastDeadline = false;
  if (deadlineParsed) {
    isPastDeadline = deadlineParsed.hasTime && deadlineParsed.epochMs !== null
      ? nowMs > deadlineParsed.epochMs
      : nowYmd > deadlineParsed.ymd;
  }

  let isPastEvent = false;
  if (evEndParsed) {
    isPastEvent = evEndParsed.hasTime && evEndParsed.epochMs !== null
      ? nowMs > evEndParsed.epochMs
      : nowYmd > evEndParsed.ymd;
  }

  const isClosed = Boolean(isPastDeadline || isBeforeStart || isPastEvent);
  const canEditAttendance = Boolean(!isClosed || isCoordinator);
  const coordinatorOverride = Boolean(isClosed && isCoordinator);

  let status = 'no_deadline';
  let message = '';
  if (isPastDeadline) {
    status = 'past_deadline';
    message = isCoordinator
      ? `Sign-up deadline (${signupDeadline}) has passed. Coordinator override is enabled.`
      : `Sign-up deadline (${signupDeadline}) has passed. Contact a coordinator to change attendance.`;
  } else if (isPastEvent) {
    status = 'event_ended';
    const endedLabel = String(eventEndDate || eventStartDate || '').trim();
    message = isCoordinator
      ? `This event has ended${endedLabel ? ` (${endedLabel})` : ''}. Coordinator override is enabled.`
      : `This event has ended${endedLabel ? ` (${endedLabel})` : ''}. Attendance can no longer be changed.`;
  } else if (isBeforeStart) {
    status = 'before_start';
    message = isCoordinator
      ? `Sign-ups do not open until ${signupStartDate}. Coordinator override is enabled.`
      : `Sign-ups open on ${signupStartDate}. Contact a coordinator if you need help early.`;
  } else if (deadlineParsed) {
    status = 'open';
    message = `Sign-up deadline: ${signupDeadline}`;
  }

  return {
    signupStartDate,
    signupDeadline,
    isBeforeStart,
    isPastDeadline,
    isPastEvent,
    isClosed,
    canEditAttendance,
    coordinatorOverride,
    status,
    message,
  };
}

function resolveKnownEventTitle(eventId) {
  const key = String(eventId || '').trim();
  if (!key || !/^\d+$/.test(key)) return '';
  if (Array.isArray(cache.events)) {
    const ev = cache.events.find((e) => String(e.id) === key);
    if (ev?.title) return String(ev.title).trim();
  }
  const cachedCarpool = cache.carpoolByEventId?.get(key)?.data;
  if (cachedCarpool?.meta?.title) return String(cachedCarpool.meta.title).trim();
  return '';
}

const SYSTEM_AUDIT_TITLES = {
  settings: 'App Settings & Configuration',
  'event-settings': 'Event Overrides & Pins',
  'member-profiles': 'Member Profiles & Booster Plans',
};

async function enrichAuditFilesWithTitles(auditFiles = [], { upcomingEvents = [], eventSettings = {} } = {}) {
  const list = Array.isArray(auditFiles) ? auditFiles : [];
  const upcomingById = new Map();
  for (const ev of (Array.isArray(upcomingEvents) ? upcomingEvents : [])) {
    if (ev?.id !== undefined && ev?.id !== null) {
      upcomingById.set(String(ev.id), ev);
    }
  }

  const enriched = await Promise.all(list.map(async (f) => {
    const filePath = String(f?.path || '');
    const baseName = path.basename(filePath);
    const evMatch = baseName.match(/^audit-event-(\d+)\.jsonl$/);
    if (evMatch) {
      const evId = evMatch[1];
      const up = upcomingById.get(evId) || null;
      let eventTitle = String(
        up?.title
        || eventSettings?.[evId]?.pinnedTitle
        || resolveKnownEventTitle(evId)
        || '',
      ).trim();
      const eventDate = String(up?.start || '').trim();

      if (!eventTitle) {
        try {
          const st = await storage.getEventState(evId);
          eventTitle = String(st?.meta?.title || st?.title || '').trim();
        } catch {
          // Optional fallback
        }
      }
      if (!eventTitle) {
        try {
          const raw = await storage.readText(filePath);
          const lines = String(raw || '').split('\n').map((l) => l.trim()).filter(Boolean);
          for (let i = lines.length - 1; i >= Math.max(0, lines.length - 20); i -= 1) {
            try {
              const obj = JSON.parse(lines[i]);
              const candidate = String(obj?.eventTitle || obj?.meta?.title || obj?.snapshot?.title || '').trim();
              if (candidate) {
                eventTitle = candidate;
                break;
              }
            } catch {
              // Skip malformed line
            }
          }
        } catch {
          // Optional fallback
        }
      }

      return {
        ...f,
        kind: 'event',
        eventId: evId,
        eventTitle: eventTitle || null,
        eventDate: eventDate || null,
        label: eventTitle ? `${eventTitle} (Event #${evId})` : `Event #${evId}`,
      };
    }

    const sysMatch = baseName.match(/^audit-event-([a-zA-Z0-9._-]+)\.jsonl$/);
    const slug = sysMatch ? sysMatch[1] : baseName.replace(/\.jsonl$/, '');
    const sysTitle = SYSTEM_AUDIT_TITLES[slug]
      || slug.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

    return {
      ...f,
      kind: 'system',
      eventId: null,
      eventTitle: sysTitle,
      eventDate: null,
      label: sysTitle,
    };
  }));

  enriched.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'event' ? -1 : 1;
    if (a.kind === 'event' && b.kind === 'event') {
      return Number(b.eventId || 0) - Number(a.eventId || 0);
    }
    return String(a.label || a.path).localeCompare(String(b.label || b.path));
  });

  return enriched;
}

// ============================================================
// Tools & Settings Console (Role-Scoped Coordinator & Admin)
// ============================================================

app.get('/api/admin/overview', requireCoordinatorAuth, async (req, res) => {
  try {
    const isSiteAdmin = Boolean(req.user?.capabilities?.canAdmin);
    const [
      cacheFiles,
      eventFiles,
      auditFiles,
      configFiles,
      usersFiles,
      eventSettings,
      runtimeCfg,
      secretsStatus,
      faqsList,
      jobsState,
    ] = await Promise.all([
      isSiteAdmin ? storage.listFiles('cache') : Promise.resolve([]),
      storage.listFiles('events'),
      storage.listFiles('audit'),
      isSiteAdmin ? storage.listFiles('config') : Promise.resolve([]),
      isSiteAdmin ? storage.listFiles('users') : Promise.resolve([]),
      readEventSettings(),
      isSiteAdmin ? refreshRuntimeConfig() : Promise.resolve({ settings: await getAppSettings() }),
      isSiteAdmin ? secretsVault.getPublicStatus() : Promise.resolve(null),
      readFaqs().catch(() => DEFAULT_FAQS),
      readJobsState().catch(() => ({ lastSweepAt: null, sentKeys: {}, history: [] })),
    ]);
    const appSettings = runtimeCfg.settings || DEFAULT_APP_SETTINGS;
    const branding = getAppBranding(appSettings);

    if (!cache.rosterSummary) {
      await hydrateRosterFromStorage().catch(() => null);
    }

    const summary = cache.rosterSummary;
    const uniqueMembers = Array.isArray(summary?.members)
      ? summary.members
      : (summary?.membersByName instanceof Map
        ? Array.from(new Set(summary.membersByName.values()))
        : []);
    const roleCounts = { admin: 0, coordinator: 0, driver: 0, viewer: 0 };
    let missingPhone = 0;
    let missingEmail = 0;
    let linkedTwhUsers = 0;
    const missingContactMembers = [];

    for (const m of uniqueMembers) {
      const roleKey = m.isAdult ? 'adult' : 'scout';
      const nameLower = String(m.name || '').toLowerCase();
      const rawSecUser = summary?.security?.usersByRoleName?.get(`${roleKey}:${nameLower}`)
        || summary?.security?.usersByName?.get(nameLower)
        || null;
      const secUser = (rawSecUser && Boolean(rawSecUser.isAdult) === Boolean(m.isAdult)) ? rawSecUser : null;
      const caps = secUser
        ? resolveUserCapabilities(secUser, summary?.security)
        : { canView: true, canDrive: false, canCoordinate: false, canAdmin: false };
      const roleInfo = getPrimaryRoleInfo(caps);
      if (roleInfo.key === 'admin') roleCounts.admin += 1;
      else if (roleInfo.key === 'coordinator') roleCounts.coordinator += 1;
      else if (roleInfo.key === 'driver') roleCounts.driver += 1;
      else roleCounts.viewer += 1;

      const phones = extract10DigitPhones(m.cellPhone, m.homePhone, m.workPhone, m.phone);
      const emails = Array.from(new Set(
        [m.email, m.email2]
          .filter(Boolean)
          .flatMap((v) => String(v).split(/[,;\s]+/))
          .map((e) => e.trim().toLowerCase())
          .filter((e) => e && e.includes('@')),
      ));
      const isMissingPhone = phones.length === 0;
      const isMissingEmail = emails.length === 0;

      if (isMissingPhone) missingPhone += 1;
      if (isMissingEmail) missingEmail += 1;
      if (secUser) linkedTwhUsers += 1;

      if (isMissingEmail || isMissingPhone) {
        missingContactMembers.push({
          memberId: m.memberId || null,
          twhMemberId: m.twhMemberId || null,
          name: m.name,
          displayName: m.displayName || toDisplayName(m.name),
          isAdult: Boolean(m.isAdult),
          patrol: m.patrol || '',
          leadership: m.leadership || '',
          missingEmail: isMissingEmail,
          missingPhone: isMissingPhone,
          hasTwhLogin: Boolean(secUser),
        });
      }
    }
    missingContactMembers.sort((a, b) => String(a.displayName || '').localeCompare(String(b.displayName || '')));

    const upcomingEvents = Array.isArray(cache.events) ? cache.events : [];
    const upcomingIds = new Set(upcomingEvents.map((e) => String(e.id)));
    const upcomingById = new Map(upcomingEvents.map((e) => [String(e.id), e]));
    const enrichedAuditFiles = await enrichAuditFilesWithTitles(auditFiles, { upcomingEvents, eventSettings });
    const settingsEntries = Object.entries(eventSettings || {}).map(([id, cfg]) => ({
      eventId: id,
      carpoolEnabled: cfg?.carpoolEnabled,
      pinned: Boolean(cfg?.pinned),
      pinnedTitle: cfg?.pinnedTitle || '',
      updatedAt: cfg?.updatedAt || null,
      updatedBy: cfg?.updatedBy || null,
      isPastOrMissing: upcomingIds.size > 0 && !upcomingIds.has(String(id)),
    }));
    const pinnedEvents = settingsEntries
      .filter((e) => e.pinned)
      .map((e) => ({
        eventId: e.eventId,
        title: e.pinnedTitle || upcomingById.get(e.eventId)?.title || `Event #${e.eventId}`,
        start: upcomingById.get(e.eventId)?.start || '',
        pinnedAt: eventSettings[e.eventId]?.pinnedAt || e.updatedAt || null,
      }));

    // Load brief logistics summary for events with saved state files
    const eventLogisticsById = {};
    await Promise.all(
      (eventFiles || [])
        .map((f) => String(f.path || '').match(/^events\/event-(\d+)-state\.json$/)?.[1])
        .filter(Boolean)
        .slice(0, 40)
        .map(async (evId) => {
          try {
            const st = await storage.getEventState(evId);
            if (st?.logistics) {
              eventLogisticsById[evId] = normalizeEventLogistics(st.logistics, appSettings.defaultGasCostPerMile);
            }
          } catch {
            // Skip unreadable sidecar
          }
        }),
    );

    const payload = {
      isSiteAdmin,
      branding,
      docsBaseUrl: getDocsBaseUrl(),
      files: isSiteAdmin
        ? { cache: cacheFiles, events: eventFiles, audit: enrichedAuditFiles, config: configFiles, users: usersFiles }
        : { audit: enrichedAuditFiles },
      auditFilesCount: enrichedAuditFiles.length,
      pinnedEvents,
      eventLogisticsById,
      faqsCount: Array.isArray(faqsList) ? faqsList.length : 0,
      remindersSummary: {
        autoEnabled: Boolean(appSettings.enableAutoReminderEmails),
        lastSweepAt: jobsState.lastSweepAt || null,
        sentKeysCount: Object.keys(jobsState.sentKeys || {}).length,
      },
      appSettings: isSiteAdmin
        ? appSettings
        : {
          organizationName: appSettings.organizationName,
          appName: appSettings.appName,
          annualMedFormDeadline: appSettings.annualMedFormDeadline,
          defaultGasCostPerMile: appSettings.defaultGasCostPerMile,
          defaultDepartureLocation: appSettings.defaultDepartureLocation,
          eventHorizonDays: appSettings.eventHorizonDays,
          pastEventGraceDays: appSettings.pastEventGraceDays,
        },
      rosterCache: {
        hasInMemorySummary: Boolean(summary),
        cachedAt: cache.rosterTimestamp ? new Date(cache.rosterTimestamp).toISOString() : null,
        ageMs: cache.rosterTimestamp ? (Date.now() - cache.rosterTimestamp) : null,
        ttlMs: cache.rosterTtlMs,
        totalMembers: uniqueMembers.length || summary?.totalMembers || 0,
        scoutsCount: summary?.scoutsCount || 0,
        adultsCount: summary?.adultsCount || 0,
        linkedTwhUsers,
        missingPhone,
        missingEmail,
        roleCounts,
        securityUsersCount: summary?.security?.usersByUserId?.size || 0,
        securityTasksCount: summary?.security?.rolesByTask?.size || 0,
        missingContactMembers,
      },
      caches: {
        eventsCachedAt: cache.eventsTimestamp ? new Date(cache.eventsTimestamp).toISOString() : null,
        rosterCachedAt: cache.rosterTimestamp ? new Date(cache.rosterTimestamp).toISOString() : null,
        adultTrainingCachedAt: cache.adultTrainingTimestamp ? new Date(cache.adultTrainingTimestamp).toISOString() : null,
        warmedFormsCount: cachedEventForms.size,
      },
      eventSettings: {
        totalOverrides: settingsEntries.filter((e) => typeof e.carpoolEnabled === 'boolean').length,
        prunableCount: settingsEntries.filter((e) => e.isPastOrMissing && !e.pinned).length,
        entries: settingsEntries,
      },
    };

    if (isSiteAdmin) {
      payload.isProduction = isProductionRuntime();
      payload.storage = storage.getStatus();
      payload.hostEnvSummary = buildHostEnvSummary();
      payload.secretsStatus = secretsStatus;
      payload.notifications = notifier.getStatus(appSettings.coordinatorNotifyEmails);
    }

    return res.json(payload);
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to load console overview.' });
  }
});

app.get('/api/admin/audit', requireCoordinatorAuth, async (req, res) => {
  try {
    const [rawAuditFiles, eventSettings] = await Promise.all([
      storage.listFiles('audit'),
      readEventSettings().catch(() => ({})),
    ]);
    const upcomingEvents = Array.isArray(cache.events) ? cache.events : [];
    const auditFiles = await enrichAuditFilesWithTitles(rawAuditFiles, { upcomingEvents, eventSettings });
    const requestedFile = req.query.file ? String(req.query.file).trim() : '';
    const entryType = req.query.entryType ? String(req.query.entryType).trim() : '';
    const query = req.query.q ? String(req.query.q).trim().toLowerCase() : '';
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit || '100', 10) || 100));

    let selectedFile = requestedFile;
    if (!selectedFile && auditFiles.length > 0) {
      selectedFile = auditFiles[0].path;
    }

    if (selectedFile && !/^audit\/[a-zA-Z0-9._-]+\.jsonl$/.test(selectedFile)) {
      return res.status(400).json({ error: 'Invalid audit file path.' });
    }

    const selectedFileMeta = auditFiles.find((f) => f.path === selectedFile) || null;
    const raw = selectedFile ? await storage.readText(selectedFile) : '';

    if (req.query.download === '1' && selectedFile) {
      const filename = path.basename(selectedFile);
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.send(raw || '');
    }

    let entries = (raw || '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        try {
          const parsed = JSON.parse(l);
          if (parsed && typeof parsed === 'object' && !parsed.eventTitle && selectedFileMeta?.eventTitle) {
            parsed.eventTitle = selectedFileMeta.eventTitle;
          }
          return parsed;
        } catch {
          return null;
        }
      })
      .filter(Boolean);

    if (entryType) {
      entries = entries.filter((e) => e.entryType === entryType);
    }
    if (query) {
      entries = entries.filter((e) => JSON.stringify(e).toLowerCase().includes(query));
    }

    entries = entries.slice(-limit).reverse();

    return res.json({
      files: auditFiles,
      selectedFile: selectedFile || null,
      selectedFileMeta,
      count: entries.length,
      entries,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to read admin audit logs.' });
  }
});

app.post('/api/admin/event-settings/prune', requireCoordinatorAuth, async (req, res) => {
  try {
    let upcomingEvents = Array.isArray(cache.events) ? cache.events : [];
    if (upcomingEvents.length === 0) {
      try {
        const fetched = await fetchUpcomingEvents({ forceRefresh: false });
        upcomingEvents = Array.isArray(fetched) ? fetched : [];
      } catch {
        upcomingEvents = [];
      }
    }

    if (upcomingEvents.length === 0) {
      return res.status(400).json({
        error: 'Cannot prune event settings until upcoming events have been loaded.',
      });
    }

    const upcomingIds = new Set(upcomingEvents.map((e) => String(e.id)));
    const current = await readEventSettings();
    const kept = {};
    const prunedIds = [];

    for (const [id, cfg] of Object.entries(current || {})) {
      if (upcomingIds.has(String(id)) || cfg?.pinned) {
        kept[id] = cfg;
      } else {
        prunedIds.push(id);
      }
    }

    if (prunedIds.length > 0) {
      await storage.writeJson(EVENT_SETTINGS_PATH, kept);
      const actor = req.user || {};
      await storage.appendAuditEntry('event-settings', {
        timestamp: new Date().toISOString(),
        entryType: 'prune',
        actor: {
          userId: actor.userId || 'admin',
          name: actor.name || 'Site Admin',
          role: actor.primaryRole?.label || 'Site Admin',
        },
        prunedEventIds: prunedIds,
        remainingCount: Object.keys(kept).length,
      }).catch(() => {});
    }

    return res.json({
      ok: true,
      prunedCount: prunedIds.length,
      prunedEventIds: prunedIds,
      remainingCount: Object.keys(kept).length,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to prune past event settings.' });
  }
});

app.get('/api/admin/settings', requireAdminAuth, async (req, res) => {
  try {
    const { settings } = await refreshRuntimeConfig();
    const secretsStatus = await secretsVault.getPublicStatus();
    return res.json({
      settings,
      defaults: DEFAULT_APP_SETTINGS,
      isProduction: isProductionRuntime(),
      storage: storage.getStatus(),
      docsBaseUrl: getDocsBaseUrl(),
      hostEnvSummary: buildHostEnvSummary(),
      secretsStatus,
      emailStatus: notifier.getStatus(settings.coordinatorNotifyEmails),
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to load app settings.' });
  }
});

app.post('/api/admin/settings', requireAdminAuth, async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const patch = body.reset === true ? DEFAULT_APP_SETTINGS : (body.settings || body);
    const settings = await saveAppSettings(patch, req.user);

    const hasSecretOps = (body.secrets && typeof body.secrets === 'object' && Object.keys(body.secrets).length > 0)
      || (Array.isArray(body.clearSecrets) && body.clearSecrets.length > 0);
    if (hasSecretOps) {
      const result = await secretsVault.saveSecrets(body.secrets || {}, {
        clearKeys: Array.isArray(body.clearSecrets) ? body.clearSecrets : [],
        actor: req.user,
      });
      if (result.updatedKeys.length > 0 || result.clearedKeys.length > 0) {
        if (result.updatedKeys.includes('twhPassword') || result.clearedKeys.includes('twhPassword')) {
          invalidateTwhSession();
        }
        const actor = req.user || {};
        const actorName = actor.displayName || actor.name || 'Site Admin';
        await storage.appendAuditEntry('event-settings', {
          eventId: 'app-settings',
          entryType: 'setting',
          action: 'app_secrets_update',
          timestamp: new Date().toISOString(),
          actor: {
            userId: actor.userId || null,
            displayName: actorName,
            authMethod: actor.authMethod || 'session',
          },
          updatedSecrets: result.updatedKeys,
          clearedSecrets: result.clearedKeys,
          summary: `${actorName} updated encrypted secrets (${[
            result.updatedKeys.length ? `updated: ${result.updatedKeys.join(', ')}` : '',
            result.clearedKeys.length ? `cleared: ${result.clearedKeys.join(', ')}` : '',
          ].filter(Boolean).join('; ')})`,
        }).catch(() => {});
      }
    }

    const refreshed = await refreshRuntimeConfig({ forceRefresh: true });
    const secretsStatus = await secretsVault.getPublicStatus();
    return res.json({
      ok: true,
      settings: refreshed.settings,
      defaults: DEFAULT_APP_SETTINGS,
      docsBaseUrl: getDocsBaseUrl(),
      hostEnvSummary: buildHostEnvSummary(),
      secretsStatus,
      emailStatus: notifier.getStatus(refreshed.settings.coordinatorNotifyEmails),
    });
  } catch (error) {
    const status = /APP_SECRETS_MASTER_KEY/i.test(error.message || '') ? 400 : 500;
    return res.status(status).json({ error: error.message || 'Failed to save app settings.' });
  }
});

app.post('/api/admin/twh/test', requireAdminAuth, async (_req, res) => {
  try {
    await refreshRuntimeConfig({ forceRefresh: true });
    const cfg = getTroopWebHostConfig();
    const sess = await authenticateTroopWebHost(cfg, true, false);
    if (!sess || !sess.isLoggedIn) {
      return res.status(400).json({ ok: false, error: 'TroopWebHost login failed with current credentials.' });
    }
    return res.json({ ok: true, troopUrl: cfg.troopUrl, username: cfg.username });
  } catch (error) {
    return res.status(400).json({ ok: false, error: error.message || 'TroopWebHost connection test failed.' });
  }
});

app.post('/api/admin/email/test', requireAdminAuth, async (_req, res) => {
  try {
    await refreshRuntimeConfig({ forceRefresh: true });
    const result = await notifier.verifyConnection();
    return res.status(result.ok ? 200 : 400).json(result);
  } catch (error) {
    return res.status(500).json({ ok: false, error: error.message || 'Unable to test email connection.' });
  }
});

app.post('/api/admin/notifications/test', requireAdminAuth, async (req, res) => {
  try {
    const to = req.body?.to || undefined;
    const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
    const brandName = getAppBranding(appSettings).displayName;
    const brandEsc = brandName.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const status = notifier.getStatus(appSettings.coordinatorNotifyEmails);
    const recipients = to || (status.coordinatorRecipients?.length ? status.coordinatorRecipients : undefined);
    const result = await notifier.sendEmail({
      to: recipients || process.env.NOTIFY_COORDINATOR_EMAILS || '',
      subject: `[${brandName}] Test Email Notification`,
      text: `This is a test notification from ${brandName} Admin Console (provider: ${status.provider}).`,
      html: `<p>This is a <strong>test notification</strong> from ${brandEsc} Admin Console (provider: <code>${status.provider}</code>).</p>`,
      threadKey: 'general',
      threadTopic: `${brandName} Notifications`,
    });
    return res.json({ ok: result.delivered, status: notifier.getStatus(appSettings.coordinatorNotifyEmails), result });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to send test notification.' });
  }
});

app.post('/api/admin/caches/refresh', requireAdminAuth, async (req, res) => {
  try {
    cache.events = null;
    cache.eventsTimestamp = 0;
    cache.adultTrainingMap = null;
    cache.adultTrainingTimestamp = 0;
    cache.carpoolByEventId.clear();
    cache.eventDetailsByEventId.clear();
    cache.locationById.clear();
    cache.eventDocumentsList = null;
    cache.eventDocumentsTimestamp = 0;
    cache.twhMemberIdMap = null;
    cache.twhMemberIdMapTimestamp = 0;
    cache.twhMemberIdRolesLoaded.clear();
    cache.twhMemberIdItemsByKey.clear();
    cache.profileFormWarmupByKey.clear();
    cachedEventForms.clear();
    invalidateTwhSession();

    const cleared = ['events', 'adultTraining', 'carpool', 'eventDetails', 'eventFormWarmup', 'memberIds', 'twhSession'];
    const refreshed = { roster: null, events: null, adultTraining: null };

    if (req.body?.reload !== false) {
      let hasTwh = false;
      try {
        getTroopWebHostConfig();
        hasTwh = true;
      } catch {
        hasTwh = false;
      }
      if (hasTwh) {
        const [rosterRes, eventsRes, trainingRes] = await Promise.allSettled([
          getRosterData(true),
          fetchUpcomingEvents({ forceRefresh: true }),
          getAdultTrainingData(true),
        ]);
        refreshed.roster = rosterRes.status === 'fulfilled'
          ? { ok: true, count: rosterRes.value?.summary?.totalMembers || 0 }
          : { ok: false, error: rosterRes.reason?.message || 'Roster refresh failed' };
        refreshed.events = eventsRes.status === 'fulfilled'
          ? { ok: true, count: Array.isArray(eventsRes.value) ? eventsRes.value.length : 0 }
          : { ok: false, error: eventsRes.reason?.message || 'Events refresh failed' };
        refreshed.adultTraining = trainingRes.status === 'fulfilled'
          ? { ok: true, count: trainingRes.value instanceof Map ? trainingRes.value.size : 0 }
          : { ok: false, error: trainingRes.reason?.message || 'Adult training refresh failed' };
      }
    }

    return res.json({
      ok: true,
      cleared,
      refreshed,
      caches: {
        eventsCachedAt: cache.eventsTimestamp ? new Date(cache.eventsTimestamp).toISOString() : null,
        rosterCachedAt: cache.rosterTimestamp ? new Date(cache.rosterTimestamp).toISOString() : null,
        adultTrainingCachedAt: cache.adultTrainingTimestamp ? new Date(cache.adultTrainingTimestamp).toISOString() : null,
        warmedFormsCount: cachedEventForms.size,
      },
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to clear and refresh caches.' });
  }
});

// Storage & Backup Sync Endpoints (Site Admin ONLY)
app.get('/api/storage/status', requireAdminAuth, (req, res) => {
  return res.json({
    storage: storage.getStatus(),
    rosterCache: {
      hasInMemorySummary: Boolean(cache.rosterSummary),
      cachedAt: cache.rosterTimestamp ? new Date(cache.rosterTimestamp).toISOString() : null,
      ttlMs: cache.rosterTtlMs,
      securityUsersCount: cache.rosterSummary?.security?.usersByUserId?.size || 0,
      securityTasksCount: cache.rosterSummary?.security?.rolesByTask?.size || 0,
    },
  });
});

app.post('/api/storage/pull', requireAdminAuth, async (req, res) => {
  try {
    const paths = Array.isArray(req.body?.paths) ? req.body.paths : null;
    const result = await storage.pullFromGithub(paths);
    if (result.configLocalOnly) {
      return res.status(403).json(result);
    }
    if (!result.ok) {
      return res.status(400).json(result);
    }
    return res.json(result);
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to pull snapshot from GitHub.' });
  }
});

app.post('/api/storage/push', requireAdminAuth, async (req, res) => {
  const { path: relPath, force, message } = req.body || {};
  if (!relPath) {
    return res.status(400).json({ error: 'path is required.' });
  }
  try {
    const result = await storage.pushToGithub(relPath, { force: Boolean(force), message });
    if (result.configLocalOnly) {
      return res.status(403).json(result);
    }
    if (result.conflict) {
      return res.status(409).json(result);
    }
    if (!result.ok) {
      return res.status(400).json(result);
    }
    return res.json(result);
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to push file to GitHub.' });
  }
});

// ============================================================
// Member Home, Notifications, Self-Service Profile, FAQs, Pinning, Logistics & Reminders (v0.3.1-alpha)
// ============================================================

function resolveAdultTrainingInfo(trainingMap, memberName) {
  if (!(trainingMap instanceof Map) || !memberName) return null;
  const direct = trainingMap.get(String(memberName).trim().toLowerCase());
  if (direct) return direct;
  for (const v of getNameVariations(memberName)) {
    const hit = trainingMap.get(String(v).toLowerCase());
    if (hit) return hit;
  }
  for (const val of trainingMap.values()) {
    if (val?.name && areExactSamePersonName(val.name, memberName)) {
      return val;
    }
  }
  return null;
}

function buildDueReminders({
  rosterSummary = null,
  adultTrainingMap = null,
  appSettings = DEFAULT_APP_SETTINGS,
  jobsState = { sentKeys: {} },
  nowDate = new Date(),
} = {}) {
  const uniqueMembers = Array.isArray(rosterSummary?.members)
    ? rosterSummary.members
    : (rosterSummary?.membersByName instanceof Map
      ? Array.from(new Set(rosterSummary.membersByName.values()))
      : []);
  const crossRef = rosterSummary?.crossRef || { scoutToParents: new Map() };
  const trainingMap = adultTrainingMap instanceof Map ? adultTrainingMap : new Map();
  const sentKeys = (jobsState && jobsState.sentKeys && typeof jobsState.sentKeys === 'object') ? jobsState.sentKeys : {};
  const dedupeMs = clampIntSetting(appSettings?.notifComplianceCooldownDays, DEFAULT_APP_SETTINGS.notifComplianceCooldownDays, 1, 90) * 86400000;
  const nowMs = nowDate.getTime();
  const dueReminders = [];
  let skippedRecentlySentCount = 0;

  for (const m of uniqueMembers) {
    if (!m || !m.name) continue;
    const tInfo = m.isAdult ? resolveAdultTrainingInfo(trainingMap, m.name) : null;
    const comp = evaluateMemberCompliance(m, {
      adultTrainingInfo: tInfo,
      targetDate: nowDate,
      annualMedFormDeadline: appSettings.annualMedFormDeadline,
    });

    // Resolve recipient emails: member's own emails, or for Scouts also parent emails via crossRef
    const recipEmails = new Set();
    for (const rawE of [m.email, m.email2]) {
      for (const e of String(rawE || '').split(/[,;\s]+/)) {
        const clean = e.trim().toLowerCase();
        if (clean && clean.includes('@')) recipEmails.add(clean);
      }
    }
    if (!m.isAdult && crossRef?.scoutToParents instanceof Map) {
      for (const sv of getNameVariations(m.name)) {
        const parents = crossRef.scoutToParents.get(sv);
        if (Array.isArray(parents)) {
          for (const p of parents) {
            for (const e of String(p.email || '').split(/[,;\s]+/)) {
              const clean = e.trim().toLowerCase();
              if (clean && clean.includes('@')) recipEmails.add(clean);
            }
          }
          break;
        }
      }
    }
    if (recipEmails.size === 0) continue;

    const reasons = [];
    if (comp.medical.partA.status === 'expired' || comp.medical.partB.status === 'expired' || comp.medical.partA.status === 'missing' || comp.medical.partB.status === 'missing') {
      reasons.push({ category: 'med_forms', label: comp.medical.partA.status === 'expired' || comp.medical.partB.status === 'expired' ? 'Medical Forms Parts A & B expired' : 'Medical Forms Parts A & B missing' });
    } else if (comp.medical.annualMedDeadlineDue) {
      reasons.push({ category: 'med_forms', label: `Annual Medical Form renewal due (${comp.medical.annualMedDeadlineLabel})` });
    }
    if (comp.bsa.status === 'expired' || comp.bsa.status === 'expiring_soon') {
      reasons.push({ category: 'bsa_reg', label: comp.bsa.status === 'expired' ? `BSA registration expired (${comp.bsa.expiresAt})` : `BSA registration expiring soon (${comp.bsa.expiresAt})` });
    }
    if (m.isAdult && comp.training && comp.training.overall !== 'current') {
      const gaps = ['syt', 'ab506', 'liveScan']
        .filter((k) => comp.training[k].status === 'expired' || comp.training[k].status === 'missing')
        .map((k) => (k === 'syt' ? 'SYT' : k === 'ab506' ? 'AB-506' : 'Live Scan'));
      if (gaps.length > 0) {
        reasons.push({ category: 'adult_training', label: `Adult training needed: ${gaps.join(', ')}` });
      }
    }
    if (reasons.length === 0) continue;

    const cats = reasons.map((r) => r.category).sort().join('+');
    const memberIdKey = m.twhMemberId || m.memberId || buildCanonicalMemberId(m);
    const key = `rem:${cats}:${memberIdKey}`;
    const legacyKey = `rem:${cats}:${normalizeFullName(m.name)}`;
    const prevSent = sentKeys[key] || sentKeys[legacyKey];
    const prevTs = prevSent?.sentAt ? Date.parse(prevSent.sentAt) : (typeof prevSent === 'string' ? Date.parse(prevSent) : 0);
    if (prevTs && nowMs - prevTs < dedupeMs) {
      skippedRecentlySentCount += 1;
      continue;
    }

    dueReminders.push({
      key,
      memberId: memberIdKey,
      twhMemberId: m.twhMemberId || null,
      memberName: m.name,
      displayName: m.displayName || toDisplayName(m.name),
      isAdult: Boolean(m.isAdult),
      recipients: Array.from(recipEmails),
      reasons,
      summary: reasons.map((r) => r.label).join('; '),
    });
  }

  return { dueReminders, skippedRecentlySentCount };
}

async function runReminderSweep({ source = 'manual', keys = null, dryRun = false, actor = null, req = null } = {}) {
  const [appSettings, jobsState] = await Promise.all([
    getAppSettings().catch(() => DEFAULT_APP_SETTINGS),
    readJobsState(),
  ]);
  const branding = getAppBranding(appSettings);

  if (!cache.rosterSummary) {
    await hydrateRosterFromStorage().catch(() => null);
  }
  const hasTrainingInCache = cache.adultTrainingMap instanceof Map && cache.adultTrainingMap.size > 0;
  const isTrainingFresh = hasTrainingInCache && (Date.now() - cache.adultTrainingTimestamp < cache.adultTrainingTtlMs);
  if (!isTrainingFresh) {
    try {
      getTroopWebHostConfig();
      await getAdultTrainingData(false);
    } catch {
      // Best-effort offline/test safety
    }
  }
  const summary = cache.rosterSummary;
  const trainingMap = cache.adultTrainingMap || new Map();

  const { dueReminders, skippedRecentlySentCount } = buildDueReminders({
    rosterSummary: summary,
    adultTrainingMap: trainingMap,
    appSettings,
    jobsState,
  });

  const targetList = Array.isArray(keys) && keys.length > 0
    ? dueReminders.filter((r) => keys.includes(r.key))
    : dueReminders;

  const emailStatus = notifier.getStatus(appSettings.coordinatorNotifyEmails);
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      autoEnabled: Boolean(appSettings.enableAutoReminderEmails),
      emailEnabled: Boolean(emailStatus.emailEnabled),
      provider: emailStatus.provider,
      lastSweepAt: jobsState.lastSweepAt || null,
      dueCount: targetList.length,
      skippedRecentlySentCount,
      dueReminders: targetList,
      history: jobsState.history || [],
    };
  }

  const baseUrl = getRequestBaseUrl(req, appSettings);
  const homeLink = baseUrl ? `${baseUrl}/` : '/';
  const nowIso = new Date().toISOString();
  let sentCount = 0;
  let failedCount = 0;
  const errors = [];

  for (const rem of targetList) {
    const bulletLines = rem.reasons.map((r) => `  - ${r.label}`).join('\n');
    const htmlBullets = rem.reasons.map((r) => `<li>${escapeHtml(r.label)}</li>`).join('');
    const customText = [
      `Hello,`,
      '',
      `The following troop compliance items for ${rem.displayName} need attention:`,
      bulletLines,
      '',
      `View your Compliance Hub and update details on ${branding.displayName}: ${homeLink}`,
    ].join('\n');
    const customHtml = `
      <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;line-height:1.5;max-width:520px;">
        <h2 style="margin:0 0 10px;color:#1e3a8a;">${escapeHtml(branding.displayName)} — Compliance Reminder</h2>
        <p style="margin:0 0 10px;">The following compliance items for <strong>${escapeHtml(rem.displayName)}</strong> need attention:</p>
        <ul>${htmlBullets}</ul>
        ${baseUrl ? `<p style="margin-top:14px;"><a href="${escapeHtml(homeLink)}">Open Compliance Hub &rarr;</a></p>` : ''}
      </div>
    `.trim();
    const recipList = Array.from(new Set(
      (Array.isArray(rem.recipients) ? rem.recipients : [rem.recipients])
        .map((e) => String(e || '').trim())
        .filter(Boolean),
    ));
    let anyDelivered = false;
    let lastSendRes = null;
    let anySkippedRollout = false;
    for (let idx = 0; idx < recipList.length; idx++) {
      const out = await dispatchNotification({
        type: 'compliance',
        recipient: {
          memberId: rem.memberId || '',
          name: rem.memberName || '',
          displayName: rem.displayName || rem.memberName || '',
          email: recipList[idx],
          bypassRollout: source === 'manual',
        },
        title: `Compliance Update Needed for ${rem.displayName}`,
        body: bulletLines,
        customText,
        customHtml,
        url: '/',
        threadKey: 'general',
        threadTopic: `${branding.displayName} Compliance Reminders`,
        forceEmail: true,
        suppressPush: idx > 0,
        skipCooldown: true,
        skipQuietHours: source === 'manual',
        req,
      });
      if (out?.email) lastSendRes = out.email;
      if (out?.email?.delivered) anyDelivered = true;
      if (out?.skippedRollout) anySkippedRollout = true;
    }
    if (anyDelivered) {
      sentCount += 1;
      jobsState.sentKeys[rem.key] = {
        sentAt: nowIso,
        memberName: rem.memberName,
        recipients: recipList,
        summary: rem.summary,
      };
    } else {
      failedCount += 1;
      if (lastSendRes?.error || lastSendRes?.skippedReason) {
        errors.push(`${rem.displayName}: ${lastSendRes.error || lastSendRes.skippedReason}`);
      } else if (anySkippedRollout) {
        errors.push(`${rem.displayName}: Skipped by notification rollout audience.`);
      }
    }
  }

  jobsState.lastSweepAt = nowIso;
  jobsState.lastRunSource = source;
  jobsState.history = [
    ...(Array.isArray(jobsState.history) ? jobsState.history : []),
    {
      at: nowIso,
      source,
      actor: actor?.displayName || actor?.name || (source === 'opportunistic' ? 'Auto-Sweeper' : 'Coordinator'),
      attempted: targetList.length,
      sent: sentCount,
      failed: failedCount,
    },
  ].slice(-30);
  await saveJobsState(jobsState);

  if (sentCount > 0 || source === 'manual') {
    const actorName = actor?.displayName || actor?.name || (source === 'opportunistic' ? 'Auto-Sweeper' : 'Coordinator');
    storage.appendAuditEntry('event-settings', {
      eventId: 'reminders',
      entryType: 'reminder',
      action: 'compliance_reminder_sweep',
      timestamp: nowIso,
      actor: {
        userId: actor?.userId || null,
        displayName: actorName,
        authMethod: actor?.authMethod || source,
      },
      sentCount,
      failedCount,
      attemptedCount: targetList.length,
      summary: `${actorName} ran ${source} reminder sweep: sent ${sentCount} of ${targetList.length} due reminder(s)`,
    }).catch(() => {});
  }

  return {
    ok: true,
    dryRun: false,
    sentCount,
    failedCount,
    attemptedCount: targetList.length,
    errors,
    lastSweepAt: jobsState.lastSweepAt,
  };
}

app.get('/api/home', requireUserAuth, async (req, res) => {
  try {
    const [appSettings, profilesDoc, faqs, eventSettings, sidecarIds] = await Promise.all([
      getAppSettings().catch(() => DEFAULT_APP_SETTINGS),
      readMemberProfiles().catch(() => ({ members: {} })),
      readFaqs().catch(() => DEFAULT_FAQS),
      readEventSettings().catch(() => ({})),
      storage.listEventStateIds().catch(() => new Set()),
    ]);
    const branding = getAppBranding(appSettings);

    if (!cache.rosterSummary) {
      await hydrateRosterFromStorage().catch(() => null);
      if (!cache.rosterSummary) {
        try {
          getTroopWebHostConfig();
          await getRosterData(false);
        } catch {
          // Best-effort offline/test safety
        }
      }
    }
    const hasTrainingInCache = cache.adultTrainingMap instanceof Map && cache.adultTrainingMap.size > 0;
    const isTrainingFresh = hasTrainingInCache && (Date.now() - cache.adultTrainingTimestamp < cache.adultTrainingTtlMs);
    // Warm adult training non-blocking (matching /api/events) so /api/home never stalls behind a live TWH CSV fetch
    if (!isTrainingFresh && !isTestEnvironment) {
      try {
        getTroopWebHostConfig();
        getAdultTrainingData(false).catch(() => {});
      } catch {
        // Best-effort offline/test safety
      }
    }
    const rosterSummary = cache.rosterSummary;
    const rosterDataLoaded = Boolean(rosterSummary);
    const trainingDataLoaded = Boolean(cache.adultTrainingMap instanceof Map && cache.adultTrainingMap.size > 0);
    const membersByName = rosterSummary?.membersByName || new Map();
    const trainingMap = trainingDataLoaded ? cache.adultTrainingMap : new Map();
    const crossRef = rosterSummary?.crossRef || { adultToScouts: new Map(), scoutToParents: new Map() };

    const user = req.user || {};
    const myName = String(user.name || user.displayName || '').trim();
    const isAdult = Boolean(user.isAdult);
    const resolvedSelfRoster = resolveRosterMemberByIdentity(rosterSummary, {
      memberId: user.memberId,
      twhMemberId: user.twhMemberId,
      userId: user.userId,
      name: myName,
    });
    const selfRoster = resolvedSelfRoster || {
      memberId: user.memberId || buildCanonicalMemberId({ userId: user.userId, name: myName }),
      twhMemberId: user.twhMemberId || null,
      userId: user.userId || null,
      name: myName,
      displayName: user.displayName || myName,
      isAdult,
      email: user.verifiedEmail || '',
    };
    const selfFromRoster = Boolean(resolvedSelfRoster);
    const selfProfile = getMemberProfileEntry(profilesDoc, {
      memberId: selfRoster.memberId,
      twhMemberId: selfRoster.twhMemberId,
      userId: selfRoster.userId || user.userId,
      name: selfRoster.name || myName,
    });

    const familyRecords = [];
    const buildMemberView = (mInfo, isSelf, fromRoster = true) => {
      const mId = mInfo.memberId || buildCanonicalMemberId(mInfo) || null;
      const mProf = isSelf
        ? selfProfile
        : getMemberProfileEntry(profilesDoc, {
          memberId: mId,
          twhMemberId: mInfo.twhMemberId,
          userId: mInfo.userId,
          name: mInfo.name,
        });
      const tInfo = (mInfo.isAdult && trainingDataLoaded) ? resolveAdultTrainingInfo(trainingMap, mInfo.name) : null;
      const compliance = evaluateMemberCompliance(
        { ...mInfo, boosterStatus: mProf.boosterStatus || '' },
        {
          adultTrainingInfo: tInfo,
          trainingDataLoaded,
          targetDate: new Date(),
          annualMedFormDeadline: appSettings.annualMedFormDeadline,
        },
      );
      return {
        memberId: mId,
        twhMemberId: mInfo.twhMemberId || null,
        userId: mInfo.userId || null,
        name: mInfo.name,
        displayName: mInfo.displayName || toDisplayName(mInfo.name),
        isAdult: Boolean(mInfo.isAdult),
        isSelf,
        dataLoaded: { roster: Boolean(fromRoster), training: trainingDataLoaded },
        patrol: mInfo.patrol || '',
        rank: mInfo.rank || '',
        age: mInfo.age || '',
        leadership: mInfo.leadership || '',
        contact: {
          cellPhone: mInfo.cellPhone || '',
          homePhone: mInfo.homePhone || '',
          workPhone: mInfo.workPhone || '',
          phone: mInfo.phone || '',
          email: mInfo.email || '',
          email2: mInfo.email2 || '',
          address: mInfo.address || '',
          mailingAddress: mInfo.mailingAddress || '',
          city: mInfo.city || '',
          vehicle: mInfo.vehicle || '',
          seatBelts: mInfo.seatBelts || 0,
          licensePlate: mInfo.licensePlate || '',
          allergies: mInfo.allergies || '',
          dietary: mInfo.dietary || '',
          emergencyContact1: mInfo.emergencyContact1 || '',
          emergencyContact1Phone: mInfo.emergencyContact1Phone || '',
          emergencyContact2: mInfo.emergencyContact2 || '',
          emergencyContact2Phone: mInfo.emergencyContact2Phone || '',
        },
        profile: {
          venmoShareConsent: Boolean(mProf.venmoShareConsent),
          venmoHandle: mProf.venmoShareConsent ? mProf.venmoHandle : '',
          boosterStatus: mProf.boosterStatus || '',
        },
        compliance,
      };
    };

    familyRecords.push(buildMemberView({ ...selfRoster, isAdult }, true, selfFromRoster));

    const scoutCanonicalSet = new Set();
    const scoutIdsSet = new Set();
    if (!isAdult && myName) {
      const ck = getCanonicalPersonKey(myName);
      if (ck) scoutCanonicalSet.add(ck);
      if (selfRoster.twhMemberId) scoutIdsSet.add(selfRoster.twhMemberId);
      if (selfRoster.memberId) scoutIdsSet.add(selfRoster.memberId);
    }
    if (isAdult) {
      const linked = Array.isArray(user.relatedScouts) ? user.relatedScouts : [];
      const fromCrossRef = [];
      for (const v of getNameVariations(selfRoster.name || myName)) {
        const list = crossRef.adultToScouts?.get(v);
        if (Array.isArray(list) && list.length > 0) {
          fromCrossRef.push(...list);
          break;
        }
      }
      const combinedScouts = [...linked, ...fromCrossRef];
      const seenScoutIds = new Set();
      const seenScoutKeys = new Set();
      for (const sc of combinedScouts) {
        const scObj = typeof sc === 'string' ? { name: sc } : (sc || {});
        const sName = scObj.name || scObj.displayName || '';
        const resolvedScoutRoster = resolveRosterMemberByIdentity(rosterSummary, scObj);
        const sRoster = resolvedScoutRoster || {
          memberId: scObj.memberId || buildCanonicalMemberId(scObj) || null,
          twhMemberId: scObj.twhMemberId || null,
          userId: scObj.userId || null,
          name: sName,
          displayName: scObj.displayName || toDisplayName(sName),
          isAdult: false,
          patrol: scObj.patrol || '',
          rank: scObj.rank || '',
          age: scObj.age || '',
          phone: scObj.phone || '',
          email: scObj.email || '',
        };
        const dedupId = sRoster.twhMemberId || sRoster.memberId || '';
        const canonKey = getCanonicalPersonKey(sRoster.name || sName);
        if ((dedupId && seenScoutIds.has(dedupId)) || (!dedupId && canonKey && seenScoutKeys.has(canonKey)) || (!dedupId && !canonKey)) {
          continue;
        }
        if (dedupId) seenScoutIds.add(dedupId);
        if (canonKey) {
          seenScoutKeys.add(canonKey);
          scoutCanonicalSet.add(canonKey);
        }
        if (sRoster.twhMemberId) scoutIdsSet.add(sRoster.twhMemberId);
        if (sRoster.memberId) scoutIdsSet.add(sRoster.memberId);
        familyRecords.push(buildMemberView({ ...sRoster, isAdult: false }, false, Boolean(resolvedScoutRoster)));
      }
    }

    // Build events + primary event spotlight + Tier 1/2 notifications
    let upcomingEvents = Array.isArray(cache.events) ? cache.events : [];
    if (upcomingEvents.length === 0) {
      try {
        getTroopWebHostConfig();
        upcomingEvents = await fetchUpcomingEvents({ days: appSettings.eventHorizonDays, pastEventGraceDays: appSettings.pastEventGraceDays });
      } catch {
        upcomingEvents = [];
      }
    }
    const enrichedEvents = enrichEventsWithCarpoolSettings(upcomingEvents, eventSettings);
    const carpoolEvents = enrichedEvents.filter((ev) => Boolean(ev.isCarpoolCandidate));

    // Read any existing sidecars/cached carpool for upcoming carpool events (non-blocking)
    const stateByEventId = new Map();
    await Promise.all(
      carpoolEvents
        .filter((ev) => sidecarIds.has(String(ev.id)))
        .map(async (ev) => {
          const st = await storage.getEventState(ev.id).catch(() => null);
          if (st) stateByEventId.set(String(ev.id), st);
        }),
    );

    let hasTwhConfig = false;
    try {
      getTroopWebHostConfig();
      hasTwhConfig = true;
    } catch {}
    let coldHydrateCount = 0;

    const appSettingsNotifPolicies = appSettings.notifTypePolicies || DEFAULT_APP_SETTINGS.notifTypePolicies;
    const complianceInAppOk = evaluateNotificationEligibility({ type: 'compliance', rule: appSettingsNotifPolicies.compliance, appSettings, channel: 'inApp' }).eligible;
    const announcementInAppOk = evaluateNotificationEligibility({ type: 'announcement', rule: appSettingsNotifPolicies.announcement, appSettings, channel: 'inApp' }).eligible;
    const notifications = [];
    // Tier 1 (Sticky / Non-dismissable compliance & missing contact notifications)
    // Only emit gaps when the authoritative upstream source (roster / adult training) has actively loaded.
    for (const member of familyRecords) {
      if (!complianceInAppOk) continue;
      const comp = member.compliance;
      const hasRoster = Boolean(member.dataLoaded?.roster);
      const hasTraining = Boolean(member.dataLoaded?.training);
      const who = member.isSelf ? 'Your' : `${member.displayName}'s`;
      const mIdKey = member.twhMemberId || member.memberId || normalizeFullName(member.name);
      if (hasRoster && (comp.bsa.status === 'expired' || comp.bsa.status === 'missing')) {
        notifications.push({
          id: `comp:bsa:${mIdKey}`,
          memberId: mIdKey,
          tier: 1,
          dismissable: false,
          severity: 'danger',
          category: 'BSA Registration',
          memberName: member.displayName,
          title: comp.bsa.status === 'expired'
            ? `${who} BSA registration expired${comp.bsa.expiresAt ? ` (${comp.bsa.expiresAt})` : ''}`
            : `${who} BSA registration date is missing`,
          detail: 'Required for all outings and carpools.',
          actionLabel: 'Read more',
          actionHref: '#complianceSection',
        });
      }
      if (hasRoster && (comp.medical.partA.status === 'expired' || comp.medical.partB.status === 'expired' || comp.medical.partA.status === 'missing' || comp.medical.partB.status === 'missing')) {
        const expDate = comp.medical.partA.expiresAt || comp.medical.partB.expiresAt;
        notifications.push({
          id: `comp:med:${mIdKey}`,
          memberId: mIdKey,
          tier: 1,
          dismissable: false,
          severity: 'danger',
          category: 'Medical Forms',
          memberName: member.displayName,
          title: (comp.medical.partA.status === 'expired' || comp.medical.partB.status === 'expired')
            ? `${who} Medical Forms A & B expired${expDate ? ` (${expDate})` : ''}`
            : `${who} Medical Forms A & B are missing`,
          detail: 'Must be valid through the end of every attended event.',
          actionLabel: 'Read more',
          actionHref: '/faq.html#annual-medical-forms',
        });
      } else if (hasRoster && comp.medical.annualMedDeadlineDue) {
        notifications.push({
          id: `comp:med-deadline:${mIdKey}`,
          memberId: mIdKey,
          tier: 1,
          dismissable: false,
          severity: 'warning',
          category: 'Medical Deadline',
          memberName: member.displayName,
          title: `${who} annual Medical Forms renewal is due by ${comp.medical.annualMedDeadlineLabel}`,
          detail: 'Submit updated Parts A & B before the deadline.',
          actionLabel: 'Read more',
          actionHref: '/faq.html#annual-medical-forms',
        });
      }
      if (member.isAdult && comp.training) {
        for (const [tk, label] of [['syt', 'SYT (Safeguarding Youth)'], ['ab506', 'CA AB-506 Training'], ['liveScan', 'DOJ Live Scan']]) {
          if (tk === 'syt' && !hasRoster && !hasTraining) continue;
          if ((tk === 'ab506' || tk === 'liveScan') && !hasTraining) continue;
          const item = comp.training[tk];
          if (item && (item.status === 'expired' || item.status === 'missing')) {
            notifications.push({
              id: `comp:${tk}:${mIdKey}`,
              memberId: mIdKey,
              tier: 1,
              dismissable: false,
              severity: 'danger',
              category: 'Adult Safety',
              memberName: member.displayName,
              title: `${who} ${label} is ${item.status}${item.expiresAt ? ` (${item.expiresAt})` : ''}`,
              detail: 'Required for all adult leaders and carpool drivers.',
              actionLabel: 'Read more',
              actionHref: '/faq.html#adult-driver-training',
            });
          }
        }
      }
      if (hasRoster && (comp.contact.missingPhone || comp.contact.missingEmail)) {
        const missingList = [comp.contact.missingPhone ? 'phone number' : '', comp.contact.missingEmail ? 'email' : ''].filter(Boolean);
        const missingParts = missingList.join(' & ');
        const missingVerb = missingList.length > 1 ? 'are' : 'is';
        notifications.push({
          id: `comp:contact:${mIdKey}`,
          memberId: mIdKey,
          tier: 1,
          dismissable: false,
          severity: 'warning',
          category: 'Contact Info',
          memberName: member.displayName,
          title: `${who} ${missingParts} ${missingVerb} missing on troop roster`,
          detail: 'Add emergency contact details in your profile.',
          actionLabel: isAdult ? 'Update profile' : 'View profile',
          actionHref: '#profileSection',
        });
      }
    }

    // Non-dismissable troop announcement for California Child Seat Belt Law (AB 435)
    if (announcementInAppOk) {
      const annRule = resolveNotificationRule('announcement', appSettings);
      notifications.push({
        id: 'announce:ca-ab-435',
        tier: 1,
        type: 'announcement',
        dismissable: Boolean(annRule.inApp?.dismissable),
        severity: 'announcement',
        category: 'Announcement',
        title: '🚗 California Child Seat Belt Law (AB 435)',
        detail: 'Starting Jan 1, 2027, scouts ages 8–15 must pass the 5-Step Fit Test or use a booster seat.',
        actionLabel: 'Review 5-Step Guide',
        actionHref: '/seatbelt-law.html',
      });
    }

    // Tier 2 (Dismissable, Audited): Immediate Venmo prompt when Scout rides in an opted-in driver's car
    const dismissedMap = selfProfile.dismissedNotifications || {};
    let drivingFirstEvent = null;
    let signedUpFirstEvent = null;

    for (const ev of carpoolEvents) {
      const evId = String(ev.id);
      const cachedCarpool = cache.carpoolByEventId.get(evId)?.data || null;
      const sidecarState = stateByEventId.get(evId) || null;
      const evLogistics = normalizeEventLogistics(
        sidecarState?.logistics || cachedCarpool?.logistics || {},
        appSettings.defaultGasCostPerMile,
      );

      // Check driver/signed-up priority for primaryEvent spotlight
      const mySidecar = findDriverSidecar(sidecarState, selfRoster);
      const myCachedDriver = cachedCarpool?.drivers?.find((d) => matchesMemberIdentity(d, selfRoster)) || null;
      const isDrivingEv = Boolean(
        mySidecar
          ? (
            !/^not\s*driving$/i.test(mySidecar.drivingToFrom || '')
            && String(mySidecar.attending || '').toUpperCase() !== 'N'
            && Number(mySidecar.passengerSeats) > 0
          )
          : (myCachedDriver && Number(myCachedDriver.seats) > 0 && myCachedDriver.attending === 'Y'),
      );
      if (isDrivingEv && !drivingFirstEvent) {
        drivingFirstEvent = { ...ev, isDriving: true, isSignedUp: true, logistics: evLogistics };
      }

      // Check scout assignments across cached carpool drivers + ID-keyed/legacy sidecar drivers
      const candidateDrivers = [];
      const assignedScoutKeys = new Set();
      const mergeRiderArrays = (baseArr, extraArr) => {
        const out = [...(Array.isArray(baseArr) ? baseArr : [])];
        for (const item of (Array.isArray(extraArr) ? extraArr : [])) {
          if (!item) continue;
          const dup = out.some((x) => (
            matchesMemberIdentity(x, item)
            || (x?.name && item?.name && areExactSamePersonName(x.name, item.name))
          ));
          if (!dup) out.push(item);
        }
        return out;
      };
      const normalizeCachedRiders = (driverObj, primaryKey, fallbackKey) => {
        const rawCombined = [
          ...(Array.isArray(driverObj?.[primaryKey]) ? driverObj[primaryKey] : []),
          ...(Array.isArray(driverObj?.[fallbackKey]) ? driverObj[fallbackKey] : []),
        ];
        const converted = rawCombined
          .filter((r) => !(typeof r === 'object' && r?.type && r.type !== 'scout'))
          .map((r) => (typeof r === 'string'
            ? { name: r }
            : {
              memberId: r?.memberId || null,
              twhMemberId: r?.twhMemberId || null,
              name: r?.originalName || r?.name || '',
            }))
          .filter((r) => Boolean(r.memberId || r.twhMemberId || r.name));
        return mergeRiderArrays([], converted);
      };
      if (Array.isArray(cachedCarpool?.drivers)) {
        for (const d of cachedCarpool.drivers) {
          candidateDrivers.push({
            memberId: d.memberId || null,
            twhMemberId: d.twhMemberId || null,
            userId: d.userId || null,
            name: d.name,
            phone: cleanAndDedupePhones(d.cellPhone || d.phone || ''),
            toRiders: normalizeCachedRiders(d, 'claimedRidersTo', 'claimedScoutsTo'),
            fromRiders: normalizeCachedRiders(d, 'claimedRidersFrom', 'claimedScoutsFrom'),
          });
        }
      }
      if (sidecarState?.drivers && typeof sidecarState.drivers === 'object') {
        for (const [dKey, dSide] of Object.entries(sidecarState.drivers)) {
          if (!dSide || typeof dSide !== 'object') continue;
          const isSideNotDriving = String(dSide.attending || '').toUpperCase() === 'N'
            || /^not\s*driving$/i.test(String(dSide.drivingToFrom || '').trim());
          const sideDriverId = dSide.twhMemberId || dSide.driverId || (isCanonicalMemberIdString(dKey) ? dKey : '');
          const sideRosterDrv = sideDriverId ? resolveRosterMemberByIdentity(rosterSummary, sideDriverId) : null;
          const sideDriverName = dSide.driverName || sideRosterDrv?.name || (!isCanonicalMemberIdString(dKey) ? dKey : '');
          const sideDriverRef = {
            memberId: sideDriverId || sideRosterDrv?.memberId || null,
            twhMemberId: dSide.twhMemberId || sideRosterDrv?.twhMemberId || null,
            userId: dSide.userId || dSide.updatedBy?.userId || sideRosterDrv?.userId || null,
            name: sideDriverName,
          };
          const collectSideRiders = (idArr, nameArr) => {
            const out = [];
            const seenR = new Set();
            for (const rid of (Array.isArray(idArr) ? idArr : [])) {
              const rRec = resolveRosterMemberByIdentity(rosterSummary, rid);
              const keyR = rRec?.twhMemberId || rRec?.memberId || rid;
              if (!keyR || seenR.has(keyR)) continue;
              seenR.add(keyR);
              out.push({ memberId: rRec?.memberId || rid, twhMemberId: rRec?.twhMemberId || (/^(adult|scout):\d+$/i.test(String(rid)) ? String(rid).toLowerCase() : null), name: rRec?.name || '' });
            }
            for (const rNm of (Array.isArray(nameArr) ? nameArr : [])) {
              const rRec = resolveRosterMemberByIdentity(rosterSummary, { name: rNm });
              const keyR = rRec?.twhMemberId || rRec?.memberId || normalizeFullName(rNm);
              if (!keyR || seenR.has(keyR)) continue;
              seenR.add(keyR);
              out.push({ memberId: rRec?.memberId || null, twhMemberId: rRec?.twhMemberId || null, name: rRec?.name || rNm });
            }
            return out;
          };
          const existingCand = candidateDrivers.find((x) => matchesMemberIdentity(x, sideDriverRef));
          if (existingCand) {
            if (isSideNotDriving) {
              existingCand.toRiders = [];
              existingCand.fromRiders = [];
            } else {
              existingCand.toRiders = mergeRiderArrays(
                existingCand.toRiders,
                collectSideRiders(dSide.toRiderIds, dSide.toRiders),
              );
              existingCand.fromRiders = mergeRiderArrays(
                existingCand.fromRiders,
                collectSideRiders(dSide.fromRiderIds, dSide.fromRiders),
              );
            }
            continue;
          }
          if (isSideNotDriving) continue;
          candidateDrivers.push({
            memberId: sideDriverRef.memberId,
            twhMemberId: sideDriverRef.twhMemberId,
            userId: sideDriverRef.userId,
            name: sideDriverName,
            phone: '',
            toRiders: collectSideRiders(dSide.toRiderIds, dSide.toRiders),
            fromRiders: collectSideRiders(dSide.fromRiderIds, dSide.fromRiders),
          });
        }
      }

      for (const drv of candidateDrivers) {
        const rosterDrv = resolveRosterMemberByIdentity(rosterSummary, {
          memberId: drv.memberId,
          twhMemberId: drv.twhMemberId,
          userId: drv.userId,
          name: drv.name,
        });
        const resolvedDrvName = rosterDrv?.name || drv.name || '';
        const drvProf = getMemberProfileEntry(profilesDoc, {
          memberId: rosterDrv?.memberId || drv.memberId,
          twhMemberId: rosterDrv?.twhMemberId || drv.twhMemberId,
          userId: rosterDrv?.userId || drv.userId,
          name: resolvedDrvName,
        });
        const driverPhone = cleanAndDedupePhones(
          drv.phone || rosterDrv?.cellPhone || rosterDrv?.phone || rosterDrv?.homePhone || '',
        ).split(' / ')[0].trim();
        const drvIdKey = rosterDrv?.twhMemberId || rosterDrv?.memberId || drv.twhMemberId || drv.memberId || normalizeFullName(resolvedDrvName);
        const isSelfDriver = matchesMemberIdentity(selfRoster, rosterDrv || drv);
        const allRiders = [...(drv.toRiders || []), ...(drv.fromRiders || [])].filter(Boolean);
        for (const rItem of allRiders) {
          const rName = typeof rItem === 'string' ? rItem : (rItem?.originalName || rItem?.name || '');
          const riderRoster = resolveRosterMemberByIdentity(rosterSummary, rItem);
          const resolvedRName = riderRoster?.name || rName;
          const rCanonKey = getCanonicalPersonKey(resolvedRName);
          const matchesId = Boolean(
            (riderRoster?.twhMemberId && scoutIdsSet.has(riderRoster.twhMemberId))
            || (riderRoster?.memberId && scoutIdsSet.has(riderRoster.memberId))
            || (typeof rItem === 'object' && rItem?.twhMemberId && scoutIdsSet.has(rItem.twhMemberId))
            || (typeof rItem === 'object' && rItem?.memberId && scoutIdsSet.has(rItem.memberId)),
          );
          if (!matchesId && (!rCanonKey || !scoutCanonicalSet.has(rCanonKey))) continue;
          if (!signedUpFirstEvent) {
            signedUpFirstEvent = { ...ev, isDriving: false, isSignedUp: true, logistics: evLogistics };
          }
          const scoutRec = familyRecords.find((f) => matchesMemberIdentity(f, riderRoster || rItem));
          const rIdKey = scoutRec?.twhMemberId || scoutRec?.memberId || riderRoster?.twhMemberId || riderRoster?.memberId || normalizeFullName(scoutRec?.name || resolvedRName);
          for (const k of [rIdKey, scoutRec?.twhMemberId, scoutRec?.memberId, riderRoster?.twhMemberId, riderRoster?.memberId, rCanonKey, scoutRec?.name ? getCanonicalPersonKey(scoutRec.name) : '']) {
            if (k) assignedScoutKeys.add(String(k).toLowerCase());
          }
          if (isSelfDriver) continue;
          const hasVenmo = Boolean(drvProf.venmoShareConsent && drvProf.venmoHandle);
          const notifTypeKey = hasVenmo ? 'venmo' : 'ride_assignment';
          const rideRule = resolveNotificationRule(notifTypeKey, appSettings);
          const rideElig = evaluateNotificationEligibility({
            type: notifTypeKey,
            rule: rideRule,
            appSettings,
            eventStartDate: ev.start || null,
            eventEndDate: ev.end || ev.start || null,
            signupDeadlineDate: ev.signupDeadline || null,
            channel: 'inApp',
          });
          if (!rideElig.eligible) continue;
          const notifKey = hasVenmo ? `venmo:${evId}:${drvIdKey}:${rIdKey}` : `ride:${evId}:${drvIdKey}:${rIdKey}`;
          const legacyDrvKey = normalizeFullName(resolvedDrvName);
          const legacyRiderKey = normalizeFullName(scoutRec ? scoutRec.name : resolvedRName);
          const legacyNotifKey = (legacyDrvKey && legacyRiderKey)
            ? (hasVenmo ? `venmo:${evId}:${legacyDrvKey}:${legacyRiderKey}` : `ride:${evId}:${legacyDrvKey}:${legacyRiderKey}`)
            : '';
          if (dismissedMap[notifKey] || (legacyNotifKey && dismissedMap[legacyNotifKey])) continue;
          if (notifications.some((n) => n.id === notifKey)) continue;
          const drvDisplay = toDisplayName(resolvedDrvName);
          const scoutDisplay = scoutRec ? scoutRec.displayName : toDisplayName(resolvedRName);
          const cleanHandle = hasVenmo ? drvProf.venmoHandle.replace(/^@/, '') : '';
          const riderMatchRef = scoutRec || riderRoster || rItem;
          const legs = [];
          if ((drv.toRiders || []).some((x) => matchesMemberIdentity(x, riderMatchRef) || (rCanonKey && getCanonicalPersonKey(typeof x === 'string' ? x : (x?.originalName || x?.name || '')) === rCanonKey))) legs.push('TO');
          if ((drv.fromRiders || []).some((x) => matchesMemberIdentity(x, riderMatchRef) || (rCanonKey && getCanonicalPersonKey(typeof x === 'string' ? x : (x?.originalName || x?.name || '')) === rCanonKey))) legs.push('FROM');
          const detailParts = [];
          if (driverPhone) detailParts.push(`Phone: ${driverPhone}`);
          if (hasVenmo) {
            detailParts.push(`Driver Venmo for gas share: ${drvProf.venmoHandle}`);
            if (evLogistics.computedGasCost) {
              detailParts.push(`Est. round-trip vehicle gas ~$${evLogistics.computedGasCost.toFixed(2)}`);
            }
          }
          notifications.push({
            id: notifKey,
            tier: 2,
            dismissable: rideRule.inApp?.dismissable !== false,
            type: hasVenmo ? 'venmo' : 'ride',
            severity: 'info',
            category: hasVenmo ? 'Gas Share' : 'Carpool Ride',
            eventId: evId,
            eventTitle: ev.title,
            driverId: drvIdKey,
            driverName: drvDisplay,
            driverPhone,
            scoutId: rIdKey,
            scoutName: scoutDisplay,
            venmoHandle: hasVenmo ? drvProf.venmoHandle : '',
            venmoUrl: hasVenmo ? `https://venmo.com/u/${encodeURIComponent(cleanHandle)}` : '',
            estimatedGasCost: evLogistics.computedGasCost,
            title: `${scoutDisplay} is riding with ${drvDisplay} (${legs.join(' & ')}): ${ev.title}`,
            detail: detailParts.length ? `${detailParts.join(' • ')}.` : '',
          });
        }
      }

      // Prompt non-driving / unanswered attending scouts to specify Own Ride vs Needs Carpool
      const cachedForm = cachedEventForms.get(evId);
      const cachedPartObj = !cachedForm ? cache.participationByEventId.get(evId) : null;
      const cachedParticipation = cachedForm?.html
        ? parseTwhEventFormParticipationMap(cachedForm.html)
        : (cachedPartObj?.map ? new Map(Object.entries(cachedPartObj.map)) : null);
      const formFetchedAt = cachedForm?.fetchedAt ?? (cachedPartObj?.fetchedAt ?? null);
      let hydratedCarpoolForEv = cachedCarpool;
      let hydrationAttemptedForEv = Boolean(cachedCarpool);
      for (const scoutRec of familyRecords.filter((f) => !f.isAdult)) {
        const sCanonical = scoutRec.twhMemberId || scoutRec.memberId || normalizeFullName(scoutRec.name);
        const sCanonKey = getCanonicalPersonKey(scoutRec.name);
        if (!sCanonical) continue;
        if (
          assignedScoutKeys.has(String(sCanonical).toLowerCase())
          || (scoutRec.twhMemberId && assignedScoutKeys.has(String(scoutRec.twhMemberId).toLowerCase()))
          || (scoutRec.memberId && assignedScoutKeys.has(String(scoutRec.memberId).toLowerCase()))
          || (sCanonKey && assignedScoutKeys.has(String(sCanonKey).toLowerCase()))
        ) {
          continue;
        }

        const famAttEntry = findFamilyAttendanceEntry(sidecarState?.familyAttendance, scoutRec);
        const famAttVal = ['Y', 'N', '?'].includes(famAttEntry?.attending) ? famAttEntry.attending : '';
        const famAttMs = famAttEntry?.updatedAt ? Date.parse(famAttEntry.updatedAt) : NaN;
        let formAttVal = '';
        if (cachedParticipation && scoutRec.name) {
          for (const v of getNameVariations(scoutRec.name)) {
            if (cachedParticipation.has(v)) {
              formAttVal = cachedParticipation.get(v);
              break;
            }
          }
        }
        const scoutRow = (hydratedCarpoolForEv?.scouts || []).find((cs) => matchesMemberIdentity(cs, scoutRec)) || null;
        let resolvedAtt = '';
        if (famAttVal && Number.isFinite(famAttMs) && (!Number.isFinite(formFetchedAt) || famAttMs > formFetchedAt)) {
          resolvedAtt = famAttVal;
        } else if (formAttVal) {
          resolvedAtt = formAttVal;
        } else if (scoutRow) {
          resolvedAtt = scoutRow.attending === 'N' ? 'N' : 'Y';
        } else {
          resolvedAtt = famAttVal || '?';
        }
        if (resolvedAtt !== 'Y') continue;

        const existingTravel = findScoutTravelEntry(sidecarState?.scoutTravel, scoutRec);
        if (existingTravel && (normalizeLegTravelPlan(existingTravel.toPlan) || normalizeLegTravelPlan(existingTravel.fromPlan))) {
          continue;
        }

        if (!hydratedCarpoolForEv && hasTwhConfig && !isTestEnvironment) {
          // Cold server cache: never block /api/home on TWH scraping. Warm in background and
          // suppress speculative travel_plan alerts until real carpool data is available.
          if (!hydrationAttemptedForEv && coldHydrateCount < 3) {
            hydrationAttemptedForEv = true;
            coldHydrateCount += 1;
            fetchEventCarpoolDetails({
              eventId: evId,
              forceRefresh: false,
              skipTraining: true,
              includeDetails: false,
              prefetchedEventState: sidecarState,
              prefetchedAppSettings: appSettings,
            }).catch(() => null);
          }
          continue;
        }

        const travelPlanRule = resolveNotificationRule('travel_plan', appSettings);
        const travelPlanElig = evaluateNotificationEligibility({
          type: 'travel_plan',
          rule: travelPlanRule,
          appSettings,
          eventStartDate: ev.start || null,
          eventEndDate: ev.end || ev.start || null,
          signupDeadlineDate: ev.signupDeadline || null,
          channel: 'inApp',
        });
        if (!travelPlanElig.eligible) continue;

        notifications.push({
          id: `travel-plan:${evId}:${sCanonical}`,
          tier: 2,
          dismissable: Boolean(travelPlanRule.inApp?.dismissable),
          type: 'travel_plan',
          severity: 'warning',
          category: 'Travel Plan',
          eventId: evId,
          eventTitle: ev.title,
          scoutMemberId: sCanonical,
          scoutName: scoutRec.displayName,
          title: `🎒 Travel plan needed for ${scoutRec.displayName} (${ev.title})`,
          detail: `Let coordinators know if ${scoutRec.displayName} needs carpool or has their own ride.`,
          actionLabel: 'Set travel plan',
          actionHref: `/carpool.html?id=${encodeURIComponent(evId)}&travelFor=${encodeURIComponent(sCanonical)}`,
        });
      }

      // Notify driver about pending seat requests awaiting confirmation
      const seatReqRule = resolveNotificationRule('seat_request', appSettings);
      const seatReqElig = evaluateNotificationEligibility({
        type: 'seat_request',
        rule: seatReqRule,
        appSettings,
        eventStartDate: ev.start || null,
        eventEndDate: ev.end || ev.start || null,
        signupDeadlineDate: ev.signupDeadline || null,
        channel: 'inApp',
      });
      const pendingDriverReqs = seatReqElig.eligible ? getPendingSeatRequestsForDriver(sidecarState?.seatRequests, selfRoster) : [];
      for (const reqItem of pendingDriverReqs) {
        const sDisp = toDisplayName(reqItem.scoutName) || 'Scout';
        const rDisp = reqItem.requestedByName || 'Parent';
        const legsText = (reqItem.legs || []).join(' & ') || 'TO & FROM';
        notifications.push({
          id: `seat-req:${evId}:${reqItem.id}`,
          tier: 2,
          dismissable: Boolean(seatReqRule.inApp?.dismissable),
          type: 'seat_request',
          severity: 'info',
          category: 'Seat Request',
          eventId: evId,
          eventTitle: ev.title,
          requestId: reqItem.id,
          title: `🔔 Seat request for ${sDisp} (${ev.title})`,
          detail: `${rDisp} requested ${legsText}${reqItem.note ? ` — "${reqItem.note}"` : ''}.`,
          actionLabel: 'Review in My Car',
          actionHref: `/driver.html?id=${encodeURIComponent(evId)}`,
        });
      }
    }

    let primaryEvent = drivingFirstEvent || signedUpFirstEvent || (carpoolEvents[0]
      ? {
        ...carpoolEvents[0],
        isDriving: false,
        isSignedUp: false,
        logistics: normalizeEventLogistics(stateByEventId.get(String(carpoolEvents[0].id))?.logistics || {}, appSettings.defaultGasCostPerMile),
      }
      : null);

    if (primaryEvent && stateByEventId.has(String(primaryEvent.id))) {
      const sc = findDriverSidecar(stateByEventId.get(String(primaryEvent.id)), selfRoster);
      if (sc) {
        const { myCar } = buildCanonicalMyCarSummary({
          myDriver: null,
          myAdult: null,
          mySidecar: sc,
          eventMeta: primaryEvent,
          nameMap: {},
          defaultDepartureLocation: appSettings.defaultDepartureLocation,
        });
        primaryEvent = { ...primaryEvent, myCar };
      }
    }

    if (!isTestEnvironment && primaryEvent?.id) {
      try {
        getTroopWebHostConfig();
        const evKey = String(primaryEvent.id);
        const existing = cache.carpoolByEventId.get(evKey);
        const isFresh = Boolean(existing?.timestamp && cache.carpoolTtlMs > 0 && Date.now() - existing.timestamp < cache.carpoolTtlMs);
        if (!isFresh) {
          const canSeeComp = Boolean(req.user?.capabilities?.canCoordinate || req.user?.capabilities?.canAdmin);
          fetchEventCarpoolDetails({
            eventId: evKey,
            forceRefresh: false,
            skipTraining: !canSeeComp,
            includeDetails: false,
          }).catch(() => {});
        }
      } catch {
        // Ignore when TWH credentials are unconfigured
      }
    }

    const pinnedFaqs = (faqs || []).filter((f) => f.pinned).slice(0, 4);

    return res.json({
      branding,
      member: familyRecords[0],
      canSelfEdit: isAdult,
      familyCompliance: familyRecords,
      notifications,
      primaryEvent,
      pinnedFaqs,
      eventsCount: carpoolEvents.length,
      allEventsCount: enrichedEvents.length,
      annualMedFormDeadline: appSettings.annualMedFormDeadline || '',
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to load member home overview.' });
  }
});

app.post('/api/notifications/dismiss', requireUserAuth, async (req, res) => {
  try {
    const key = String(req.body?.key || '').trim();
    const summary = String(req.body?.summary || '').trim().slice(0, 240);
    if (!key) {
      return res.status(400).json({ error: 'Notification key is required.' });
    }
    if (!key.startsWith('venmo:') && !key.startsWith('ride:')) {
      return res.status(400).json({
        error: 'Sticky compliance alerts and announcements cannot be dismissed — compliance clears automatically once resolved in TroopWebHost.',
      });
    }

    if (!cache.rosterSummary) {
      await hydrateRosterFromStorage().catch(() => null);
    }
    const actorName = String(req.user?.name || req.user?.displayName || '').trim();
    const selfRoster = resolveRosterMemberByIdentity(cache.rosterSummary, {
      memberId: req.user?.memberId,
      twhMemberId: req.user?.twhMemberId,
      userId: req.user?.userId,
      name: actorName,
    });
    const nowIso = new Date().toISOString();
    const updated = await updateMemberProfileEntry({
      memberId: selfRoster?.memberId || req.user?.memberId || '',
      twhMemberId: selfRoster?.twhMemberId || req.user?.twhMemberId || '',
      userId: selfRoster?.userId || req.user?.userId || '',
      memberName: selfRoster?.name || actorName,
      patch: {
        dismissedNotifications: {
          [key]: {
            dismissedAt: nowIso,
            actorName: req.user?.displayName || actorName,
            actorUserId: req.user?.userId || null,
            summary,
          },
        },
      },
      actor: req.user,
    });

    storage.appendAuditEntry('member-profiles', {
      eventId: 'member-profiles',
      entryType: 'notification_dismiss',
      action: 'dismiss_notification',
      timestamp: nowIso,
      actor: {
        userId: req.user?.userId || null,
        displayName: req.user?.displayName || actorName,
        authMethod: req.user?.authMethod || 'session',
      },
      notificationKey: key,
      summary: `${req.user?.displayName || actorName} marked / dismissed Venmo prompt (${key})${summary ? `: ${summary}` : ''}`,
    }).catch(() => {});

    return res.json({
      ok: true,
      key,
      dismissedAt: nowIso,
      dismissedCount: Object.keys(updated.dismissedNotifications || {}).length,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to dismiss notification.' });
  }
});

function resolveAuthorizedProfileTarget(user = {}, body = {}, rosterSummary = null) {
  const myName = String(user.name || user.displayName || '').trim();
  const isAdult = Boolean(user.isAdult);
  const selfRoster = resolveRosterMemberByIdentity(rosterSummary, {
    memberId: user.memberId,
    twhMemberId: user.twhMemberId,
    userId: user.userId,
    name: myName,
  });
  const selfCanonicalName = selfRoster?.name || myName;
  const selfTwhId = selfRoster?.twhMemberId || user.twhMemberId || '';
  const selfMemberId = selfRoster?.memberId || user.memberId || buildCanonicalMemberId({ userId: user.userId, name: selfCanonicalName });
  const selfUserId = selfRoster?.userId || user.userId || '';
  const selfNumericId = selfRoster?.twhNumericId || (selfTwhId.match(/^(?:adult|scout):(\d+)$/)?.[1] || '');

  const reqId = String(body?.targetMemberId || '').trim();
  const legacyName = String(body?.targetMemberName || '').trim();
  if (!reqId && legacyName) {
    return {
      authorized: false,
      statusCode: 400,
      error: 'targetMemberName is no longer supported; pass targetMemberId.',
    };
  }

  const reqIdLower = reqId.toLowerCase();
  const matchesSelfById = Boolean(reqId && (
    (selfTwhId && reqIdLower === selfTwhId.toLowerCase())
    || (selfMemberId && (reqId === selfMemberId || (isCanonicalMemberIdString(selfMemberId) && reqIdLower === selfMemberId.toLowerCase())))
    || (selfUserId && reqIdLower === `user:${selfUserId.toLowerCase()}`)
  ));
  if (!reqId || matchesSelfById) {
    return {
      authorized: true,
      isTargetSelf: true,
      targetIsAdult: isAdult,
      memberId: selfMemberId,
      twhMemberId: selfTwhId || null,
      twhNumericId: selfNumericId || null,
      userId: selfUserId || null,
      name: selfCanonicalName,
      displayName: selfRoster?.displayName || user.displayName || toDisplayName(selfCanonicalName),
    };
  }

  if (!isAdult) {
    return { authorized: false, statusCode: 403, error: 'Forbidden: You may only edit your own profile.' };
  }

  const linked = Array.isArray(user.relatedScouts) ? [...user.relatedScouts] : [];
  const crossRef = rosterSummary?.crossRef;
  if (crossRef?.adultToScouts && selfCanonicalName) {
    for (const v of getNameVariations(selfCanonicalName)) {
      const list = crossRef.adultToScouts.get(v);
      if (Array.isArray(list)) linked.push(...list);
    }
  }

  let matchedScout = null;
  for (const sc of linked) {
    if (!sc) continue;
    const scObj = typeof sc === 'string' ? { name: sc } : sc;
    const scRoster = resolveRosterMemberByIdentity(rosterSummary, {
      twhMemberId: scObj.twhMemberId,
      memberId: scObj.memberId,
      userId: scObj.userId,
      name: scObj.name || scObj.displayName || '',
    }) || scObj;
    const scTwhId = scRoster.twhMemberId || scObj.twhMemberId || '';
    const scMemberId = scRoster.memberId || scObj.memberId || buildCanonicalMemberId(scRoster);
    const scUserId = scRoster.userId || scObj.userId || '';
    const scName = scRoster.name || scObj.name || scObj.displayName || '';

    if (
      (scTwhId && reqIdLower === scTwhId.toLowerCase())
      || (scMemberId && (reqId === scMemberId || (isCanonicalMemberIdString(scMemberId) && reqIdLower === scMemberId.toLowerCase())))
      || (scUserId && reqIdLower === `user:${scUserId.toLowerCase()}`)
    ) {
      matchedScout = { scRoster, scTwhId, scMemberId, scUserId, scName };
      break;
    }
  }

  if (!matchedScout) {
    return { authorized: false, statusCode: 403, error: 'Forbidden: Target member is not your linked scout.' };
  }
  const scoutNumericId = matchedScout.scRoster?.twhNumericId || (matchedScout.scTwhId.match(/^scout:(\d+)$/)?.[1] || '');
  return {
    authorized: true,
    isTargetSelf: false,
    targetIsAdult: false,
    memberId: matchedScout.scMemberId,
    twhMemberId: matchedScout.scTwhId || null,
    twhNumericId: scoutNumericId || null,
    userId: matchedScout.scUserId || null,
    name: matchedScout.scName,
    displayName: matchedScout.scRoster?.displayName || toDisplayName(matchedScout.scName),
  };
}

// Lightweight household scouts endpoint (no TWH training/event scrapes — fast for Seat Belt Law page)
app.get('/api/me/scouts', requireUserAuth, async (req, res) => {
  try {
    if (!cache.rosterSummary) {
      await hydrateRosterFromStorage().catch(() => null);
    }
    const profilesDoc = await readMemberProfiles().catch(() => ({ members: {}, updatedAt: null }));
    const family = resolveAuthorizedFamilyMembers(req.user || {}, cache.rosterSummary);
    const scouts = family
      .filter((m) => !m.isAdult)
      .map((m) => {
        const mId = m.memberId || buildCanonicalMemberId(m) || null;
        const prof = getMemberProfileEntry(profilesDoc, {
          memberId: mId,
          twhMemberId: m.twhMemberId,
          userId: m.userId,
          name: m.name,
        });
        return {
          memberId: mId,
          twhMemberId: m.twhMemberId || null,
          name: m.name,
          displayName: m.displayName || toDisplayName(m.name),
          age: m.age || '',
          grade: m.grade || '',
          patrol: m.patrol || '',
          profile: {
            boosterStatus: prof.boosterStatus || '',
          },
        };
      });

    return res.json({
      canSelfEdit: Boolean(req.user?.isAdult),
      scouts,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to load linked scouts.' });
  }
});

app.post('/api/me/profile', requireUserAuth, async (req, res) => {
  try {
    const user = req.user || {};
    const myName = String(user.name || user.displayName || '').trim();
    const isAdult = Boolean(user.isAdult);
    const body = (req.body && typeof req.body === 'object') ? req.body : {};

    if (!cache.rosterSummary) {
      await hydrateRosterFromStorage().catch(() => null);
    }
    const target = resolveAuthorizedProfileTarget(user, body, cache.rosterSummary);
    if (!target.authorized) {
      return res.status(target.statusCode || 403).json({ error: target.error });
    }
    const { isTargetSelf, targetIsAdult } = target;
    const resolvedTargetName = target.name;

    // Validate all inputs and permissions before performing ANY write
    const profilePatch = {};
    if (body.venmoShareConsent !== undefined) {
      if (!isTargetSelf || !isAdult) {
        return res.status(403).json({ error: 'Venmo reimbursement sharing applies only to adult driver profiles.' });
      }
      profilePatch.venmoShareConsent = Boolean(body.venmoShareConsent);
      profilePatch.venmoHandle = profilePatch.venmoShareConsent ? String(body.venmoHandle || '').trim() : '';
    } else if (body.venmoHandle !== undefined && isTargetSelf && isAdult) {
      profilePatch.venmoHandle = String(body.venmoHandle || '').trim();
    }
    if (body.boosterStatus !== undefined) {
      if (targetIsAdult) {
        return res.status(400).json({ error: 'CA AB 435 booster status applies to scout profiles.' });
      }
      profilePatch.boosterStatus = String(body.boosterStatus || '').trim();
    }

    const twhUpdates = (body.twhUpdates && typeof body.twhUpdates === 'object' && !Array.isArray(body.twhUpdates))
      ? body.twhUpdates
      : null;
    if (twhUpdates && Object.keys(twhUpdates).length > 0) {
      if (!isAdult) {
        return res.status(403).json({ error: 'Scouts cannot edit TroopWebHost records directly. Ask a parent/guardian.' });
      }
      if (twhUpdates.email !== undefined || twhUpdates.email2 !== undefined) {
        return res.status(400).json({
          error: 'Email addresses cannot be edited directly. Use "Request Email Change" to notify a coordinator.',
        });
      }
    }

    // Execute external TroopWebHost update FIRST so failed TWH writes never leave partial profile saves
    let twhResult = null;
    if (twhUpdates && Object.keys(twhUpdates).length > 0) {
      twhResult = await updateMemberProfileInTWH({
        memberName: resolvedTargetName,
        isAdult: targetIsAdult,
        twhNumericId: target.twhNumericId,
        twhMemberId: target.twhMemberId,
        updates: twhUpdates,
      });
    }

    let savedProfile = null;
    let profileChanged = false;
    if (Object.keys(profilePatch).length > 0) {
      const targetRef = {
        memberId: target.memberId,
        twhMemberId: target.twhMemberId,
        userId: target.userId,
        name: resolvedTargetName,
      };
      const profilesBefore = await readMemberProfiles().catch(() => ({ members: {} }));
      const prevKey = findMemberProfileKey(profilesBefore, targetRef);
      const prevUpdatedAt = prevKey ? profilesBefore.members[prevKey]?.updatedAt : null;
      savedProfile = await updateMemberProfileEntry({
        memberId: target.memberId,
        twhMemberId: target.twhMemberId,
        userId: target.userId,
        memberName: resolvedTargetName,
        patch: profilePatch,
        actor: user,
      });
      profileChanged = !prevKey || Boolean(savedProfile?.updatedAt && savedProfile.updatedAt !== prevUpdatedAt);
    }

    if ((twhResult && twhResult.changedFields?.length > 0) || profileChanged) {
      if (twhResult && twhResult.changedFields?.length > 0) {
        cache.carpoolByEventId.clear();
      } else if (savedProfile) {
        for (const entry of cache.carpoolByEventId.values()) {
          const data = entry?.data;
          if (!data) continue;
          if (Array.isArray(data.drivers)) {
            for (const d of data.drivers) {
              if (matchesMemberIdentity(d, target)) {
                d.venmoShareConsent = savedProfile.venmoShareConsent;
                d.venmoHandle = savedProfile.venmoShareConsent ? savedProfile.venmoHandle : '';
              }
            }
          }
          if (Array.isArray(data.scouts)) {
            for (const s of data.scouts) {
              if (matchesMemberIdentity(s, target)) {
                s.boosterStatus = savedProfile.boosterStatus || '';
              }
            }
          }
        }
      }
      const actorDisplay = user.displayName || myName;
      const details = [];
      if (twhResult?.changedFields?.length) details.push(`TWH fields: ${twhResult.changedFields.join(', ')}`);
      if (profileChanged && profilePatch.venmoShareConsent !== undefined) details.push(`Venmo consent: ${profilePatch.venmoShareConsent ? 'opted in' : 'opted out'}`);
      if (profileChanged && profilePatch.boosterStatus !== undefined) details.push(`Booster: ${profilePatch.boosterStatus || 'unset'}`);
      storage.appendAuditEntry('member-profiles', {
        eventId: 'member-profiles',
        entryType: 'profile',
        action: 'member_profile_update',
        timestamp: new Date().toISOString(),
        actor: {
          userId: user.userId || null,
          displayName: actorDisplay,
          authMethod: user.authMethod || 'session',
        },
        targetMember: resolvedTargetName,
        targetMemberId: target.twhMemberId || target.memberId || null,
        changedFields: twhResult?.changedFields || [],
        summary: `${actorDisplay} updated profile for ${toDisplayName(resolvedTargetName)} (${details.join('; ') || 'updated'})`,
      }).catch(() => {});
    }

    return res.json({
      ok: true,
      targetMember: resolvedTargetName,
      targetMemberId: target.twhMemberId || target.memberId || null,
      profile: savedProfile,
      twh: twhResult,
    });
  } catch (error) {
    const status = Number.isInteger(error?.statusCode)
      ? error.statusCode
      : (/Email addresses cannot/i.test(error.message || '') ? 400 : 500);
    return res.status(status).json({ error: error.message || 'Failed to update profile.' });
  }
});

app.post('/api/me/profile/warmup', requireUserAuth, async (req, res) => {
  try {
    const user = req.user || {};
    if (!user.isAdult) {
      return res.json({ ok: true, skipped: true, reason: 'not_adult' });
    }
    if (!cache.rosterSummary) {
      await hydrateRosterFromStorage().catch(() => null);
    }
    const target = resolveAuthorizedProfileTarget(user, req.body || {}, cache.rosterSummary);
    if (!target.authorized) {
      return res.status(target.statusCode || 403).json({ error: target.error });
    }

    try {
      getTroopWebHostConfig();
    } catch {
      return res.json({ ok: true, skipped: true, reason: 'twh_unconfigured' });
    }

    const result = await warmMemberProfileEditForm({
      memberName: target.name,
      isAdult: target.targetIsAdult,
      twhNumericId: target.twhNumericId,
    });
    return res.json({ ok: true, ...result });
  } catch (error) {
    console.warn('[Profile Warmup] Non-fatal warmup warning:', error?.message || error);
    return res.json({ ok: false, warmed: false, error: error?.message || 'Warmup failed' });
  }
});

app.post('/api/me/email-change-request', requireUserAuth, async (req, res) => {
  try {
    const user = req.user || {};
    const myName = String(user.name || user.displayName || '').trim();
    const requestedEmail = String(req.body?.requestedEmail || '').trim().toLowerCase();
    const reason = String(req.body?.reason || '').trim().slice(0, 400);

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(requestedEmail)) {
      return res.status(400).json({ error: 'A valid new email address is required.' });
    }

    if (!cache.rosterSummary) {
      await hydrateRosterFromStorage().catch(() => null);
    }
    const target = resolveAuthorizedProfileTarget(user, req.body || {}, cache.rosterSummary);
    if (!target.authorized) {
      return res.status(target.statusCode || 403).json({
        error: target.statusCode === 400 ? target.error : 'Forbidden: Target member must be yourself or your linked scout.',
      });
    }
    const targetMemberName = target.name || myName;
    const targetMemberId = target.twhMemberId || target.memberId || null;

    const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
    const branding = getAppBranding(appSettings);
    const status = notifier.getStatus(appSettings.coordinatorNotifyEmails);
    const recipients = status.coordinatorRecipients?.length ? status.coordinatorRecipients : parseEmailList(process.env.NOTIFY_COORDINATOR_EMAILS || '');
    const ownerEmail = appSettings.notifyOwnerOnAdminEmails ? getOwnerEmail() : '';
    const allRecips = Array.from(new Set([...recipients, ...(ownerEmail ? [ownerEmail] : [])]));

    const actorDisplay = user.displayName || myName;
    const targetDisplay = toDisplayName(targetMemberName);
    const nowIso = new Date().toISOString();

    let sendRes = { delivered: false, provider: 'in-app' };
    if (allRecips.length > 0) {
      sendRes = await notifier.sendEmail({
        to: allRecips,
        subject: `[${branding.displayName}] Email Change Request: ${targetDisplay}`,
        text: [
          `${actorDisplay} requested an email address update in TroopWebHost for ${targetDisplay}.`,
          '',
          `Requested New Email: ${requestedEmail}`,
          reason ? `Notes: ${reason}` : '',
          '',
          `Submitted at ${nowIso}`,
        ].filter(Boolean).join('\n'),
        html: `
          <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;line-height:1.5;">
            <h2 style="margin:0 0 10px;color:#1e3a8a;">✉️ Email Change Request</h2>
            <p><strong>${escapeHtml(actorDisplay)}</strong> requested a TroopWebHost email update for <strong>${escapeHtml(targetDisplay)}</strong>.</p>
            <p><strong>Requested Email:</strong> <code>${escapeHtml(requestedEmail)}</code></p>
            ${reason ? `<p><strong>Notes:</strong> ${escapeHtml(reason)}</p>` : ''}
          </div>
        `.trim(),
        threadKey: 'general',
        threadTopic: `${branding.displayName} Admin Requests`,
      });
    }

    await storage.appendAuditEntry('member-profiles', {
      eventId: 'member-profiles',
      entryType: 'email_change_request',
      action: 'email_change_request',
      timestamp: nowIso,
      actor: {
        userId: user.userId || null,
        displayName: actorDisplay,
        authMethod: user.authMethod || 'session',
      },
      targetMember: targetMemberName,
      targetMemberId,
      requestedEmail,
      reason,
      emailDelivered: Boolean(sendRes?.delivered),
      summary: `${actorDisplay} requested email change for ${targetDisplay} -> ${requestedEmail}`,
    });

    return res.json({
      ok: true,
      emailDelivered: Boolean(sendRes?.delivered),
      targetMember: targetDisplay,
      targetMemberId,
      requestedEmail,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to submit email change request.' });
  }
});

app.get('/api/faqs', requireAppAuth, async (_req, res) => {
  try {
    const faqs = await readFaqs();
    const categories = Array.from(new Set(faqs.map((f) => f.category || 'General')));
    return res.json({ faqs, categories });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to load FAQs.' });
  }
});

app.post('/api/faqs', requireCoordinatorAuth, async (req, res) => {
  try {
    const action = String(req.body?.action || 'upsert').toLowerCase();
    const current = await readFaqs();
    const nowIso = new Date().toISOString();
    const actor = req.user || {};
    const actorMeta = {
      userId: actor.userId || null,
      displayName: actor.displayName || actor.name || 'Coordinator',
    };
    let nextList = [...current];
    let summaryMsg = '';

    if (action === 'reset') {
      nextList = DEFAULT_FAQS.map((f) => ({ ...f }));
      summaryMsg = `${actorMeta.displayName} reset FAQs to defaults`;
    } else if (action === 'delete') {
      const slug = sanitizeFaqSlug(req.body?.slug || '');
      nextList = current.filter((f) => f.slug !== slug);
      summaryMsg = `${actorMeta.displayName} deleted FAQ "${slug}"`;
    } else if (action === 'reorder') {
      const order = Array.isArray(req.body?.order) ? req.body.order.map(String) : [];
      const bySlug = new Map(current.map((f) => [f.slug, f]));
      const reordered = [];
      for (const s of order) {
        if (bySlug.has(s)) {
          reordered.push(bySlug.get(s));
          bySlug.delete(s);
        }
      }
      for (const rest of bySlug.values()) reordered.push(rest);
      nextList = reordered;
      summaryMsg = `${actorMeta.displayName} reordered FAQs`;
    } else {
      const incoming = req.body?.faq || req.body || {};
      const title = String(incoming.title || '').trim();
      const bodyText = String(incoming.body || '').trim();
      if (!title || !bodyText) {
        return res.status(400).json({ error: 'FAQ title and body are required.' });
      }
      const slug = sanitizeFaqSlug(incoming.slug || '', title);
      const originalSlug = incoming.originalSlug ? sanitizeFaqSlug(incoming.originalSlug) : slug;
      const item = {
        slug,
        title: title.slice(0, 180),
        body: bodyText.slice(0, 4000),
        category: String(incoming.category || 'General').trim().slice(0, 60) || 'General',
        audience: ['All', 'Parents', 'Adults', 'Scouts'].includes(incoming.audience) ? incoming.audience : 'All',
        pinned: Boolean(incoming.pinned),
        updatedAt: nowIso,
        updatedBy: actorMeta,
      };
      const idx = nextList.findIndex((f) => f.slug === originalSlug || f.slug === slug);
      if (idx >= 0) {
        nextList[idx] = item;
        summaryMsg = `${actorMeta.displayName} updated FAQ "${item.title}" (#${item.slug})`;
      } else {
        nextList.push(item);
        summaryMsg = `${actorMeta.displayName} added FAQ "${item.title}" (#${item.slug})`;
      }
    }

    const saved = await saveFaqs(nextList, actor);
    storage.appendAuditEntry('event-settings', {
      eventId: 'faqs',
      entryType: 'setting',
      action: `faq_${action}`,
      timestamp: nowIso,
      actor: actorMeta,
      summary: summaryMsg,
    }).catch(() => {});

    return res.json({ ok: true, faqs: saved });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to update FAQs.' });
  }
});

app.post('/api/events/:id/pin', requireCoordinatorAuth, async (req, res) => {
  const eventId = String(req.params.id || '').trim();
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }
  const pinned = Boolean(req.body?.pinned);
  const customTitle = String(req.body?.title || '').trim().slice(0, 140);

  try {
    const settings = await readEventSettings();
    const prev = settings[eventId] || {};
    const nowIso = new Date().toISOString();
    const actor = {
      userId: req.user?.userId || null,
      displayName: req.user?.displayName || req.user?.name || 'Coordinator',
      authMethod: req.user?.authMethod || 'session',
    };

    const cachedEv = (Array.isArray(cache.events) ? cache.events : []).find((e) => String(e.id) === eventId);
    const nextTitle = customTitle || prev.pinnedTitle || cachedEv?.title || '';

    if (!pinned && typeof prev.carpoolEnabled !== 'boolean') {
      delete settings[eventId];
    } else {
      settings[eventId] = {
        ...prev,
        pinned,
        pinnedTitle: pinned ? nextTitle : '',
        pinnedAt: pinned ? nowIso : null,
        pinnedBy: pinned ? actor : null,
        updatedAt: nowIso,
        updatedBy: actor,
      };
    }

    await storage.writeJson(
      EVENT_SETTINGS_PATH,
      settings,
      `events: ${pinned ? 'pin' : 'unpin'} event ${eventId} by ${actor.displayName}`,
    );

    storage.appendAuditEntry('event-settings', {
      eventId,
      entryType: 'setting',
      action: 'event_pin_toggle',
      timestamp: nowIso,
      actor,
      pinned,
      summary: `${actor.displayName} ${pinned ? 'pinned' : 'unpinned'} event #${eventId}${nextTitle ? ` (${nextTitle})` : ''}`,
    }).catch(() => {});

    const upcomingById = new Map((Array.isArray(cache.events) ? cache.events : []).map((ev) => [String(ev.id), ev]));
    const pinnedEvents = Object.entries(settings)
      .filter(([, val]) => Boolean(val?.pinned))
      .map(([id, val]) => ({
        eventId: id,
        title: val.pinnedTitle || upcomingById.get(id)?.title || `Event #${id}`,
        start: upcomingById.get(id)?.start || '',
        pinnedAt: val.pinnedAt || val.updatedAt || null,
      }));

    return res.json({ ok: true, eventId, pinned, pinnedTitle: pinned ? nextTitle : '', pinnedEvents });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to update pinned event status.' });
  }
});

app.post('/api/events/:id/logistics', requireCoordinatorAuth, async (req, res) => {
  const eventId = String(req.params.id || '').trim();
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }
  try {
    const [appSettings, prevState] = await Promise.all([
      getAppSettings().catch(() => DEFAULT_APP_SETTINGS),
      storage.getEventState(eventId).catch(() => ({ eventId, drivers: {} })),
    ]);
    const nowIso = new Date().toISOString();
    const actor = {
      userId: req.user?.userId || null,
      displayName: req.user?.displayName || req.user?.name || 'Coordinator',
      authMethod: req.user?.authMethod || 'session',
    };

    const nextLogistics = normalizeEventLogistics(
      {
        ...(req.body || {}),
        updatedAt: nowIso,
        updatedBy: actor,
      },
      appSettings.defaultGasCostPerMile,
    );

    const nextState = {
      ...(prevState || { eventId, drivers: {} }),
      eventId,
      logistics: nextLogistics,
      updatedAt: nowIso,
    };
    await storage.saveEventState(eventId, nextState);
    cache.carpoolByEventId.delete(String(eventId));

    const parts = [];
    if (nextLogistics.expectedMiles !== null) parts.push(`${nextLogistics.expectedMiles} mi`);
    if (nextLogistics.computedGasCost !== null) parts.push(`~$${nextLogistics.computedGasCost.toFixed(2)} gas`);
    if (nextLogistics.gearRequirements.length) parts.push(`Gear: ${nextLogistics.gearRequirements.join(', ')}`);
    if (nextLogistics.driverDeadline) parts.push(`Driver deadline: ${nextLogistics.driverDeadline}`);
    if (nextLogistics.minExtraSeats !== null) parts.push(`Min extra seats: ${nextLogistics.minExtraSeats}`);

    storage.appendAuditEntry(eventId, {
      eventId,
      entryType: 'logistics',
      action: 'event_logistics_update',
      timestamp: nowIso,
      actor,
      logistics: nextLogistics,
      summary: `${actor.displayName} updated event #${eventId} logistics (${parts.join(' • ') || 'cleared'})`,
    }).catch(() => {});

    // Best-effort logistics_change notification to event drivers & coordinators when meaningful fields change
    try {
      const prevLog = prevState?.logistics || {};
      const changedFields = [];
      if (String(prevLog.expectedMiles ?? '') !== String(nextLogistics.expectedMiles ?? '')) changedFields.push('mileage');
      if (JSON.stringify(prevLog.gearRequirements || []) !== JSON.stringify(nextLogistics.gearRequirements || [])) changedFields.push('gear');
      if (String(prevLog.driverDeadline || '') !== String(nextLogistics.driverDeadline || '')) changedFields.push('driver deadline');
      if (String(prevLog.minExtraSeats ?? '') !== String(nextLogistics.minExtraSeats ?? '')) changedFields.push('seat target');
      if (String(prevLog.notes || '').trim() !== String(nextLogistics.notes || '').trim()) changedFields.push('notes');
      if (changedFields.length > 0) {
        const evMetaLog = Array.isArray(cache.events) ? cache.events.find((e) => String(e.id) === String(eventId)) : null;
        const evTitleLog = evMetaLog?.title || `Event #${eventId}`;
        const recipients = new Map();
        for (const em of String(appSettings.coordinatorNotifyEmails || '').split(/[,;\s]+/).map((s) => s.trim()).filter((s) => s.includes('@'))) {
          recipients.set(em.toLowerCase(), { email: em, isCoordinatorOrAdmin: true, displayName: 'Coordinator' });
        }
        const summaryObj = cache.rosterSummary;
        for (const dSide of Object.values(nextState.drivers || {})) {
          if (!dSide || /not\s*driving/i.test(dSide.drivingToFrom || '')) continue;
          const rRec = resolveRosterMemberByIdentity(summaryObj, { memberId: dSide.driverId, twhMemberId: dSide.twhMemberId, userId: dSide.userId, name: dSide.driverName });
          const rEmail = String(rRec?.email || '').trim();
          const rKey = (rRec?.memberId || rEmail || dSide.driverId || '').toLowerCase();
          if (rKey && !recipients.has(rKey)) {
            recipients.set(rKey, {
              memberId: rRec?.memberId || dSide.driverId || '',
              twhMemberId: rRec?.twhMemberId || dSide.twhMemberId || '',
              userId: rRec?.userId || dSide.userId || '',
              name: rRec?.name || dSide.driverName || '',
              displayName: rRec?.displayName || toDisplayName(dSide.driverName || ''),
              email: rEmail,
            });
          }
        }
        for (const recip of recipients.values()) {
          dispatchNotification({
            type: 'logistics_change',
            eventId,
            eventStartDate: evMetaLog?.start || null,
            recipient: recip,
            title: `Logistics Updated: ${evTitleLog}`,
            body: `${actor.displayName} updated ${changedFields.join(', ')}${parts.length ? ` (${parts.join(' • ')})` : ''}.`,
            url: `/carpool.html?id=${encodeURIComponent(eventId)}`,
            tag: `logistics:${eventId}`,
            req,
          }).catch(() => {});
        }
      }
    } catch {}

    return res.json({ ok: true, eventId, logistics: nextLogistics });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to save event logistics.' });
  }
});

app.get('/api/reminders/preview', requireCoordinatorAuth, async (req, res) => {
  try {
    const preview = await runReminderSweep({ source: 'preview', dryRun: true, req });
    return res.json(preview);
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to preview compliance reminders.' });
  }
});

app.post('/api/reminders/send', requireCoordinatorAuth, async (req, res) => {
  try {
    const dryRun = req.body?.dryRun === true;
    const keys = Array.isArray(req.body?.keys) ? req.body.keys : null;
    const result = await runReminderSweep({
      source: 'manual',
      keys,
      dryRun,
      actor: req.user,
      req,
    });
    return res.json(result);
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to send compliance reminders.' });
  }
});

app.get('/api/events/:id/audit', requireCoordinatorAuth, async (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }
  try {
    const rawEntries = await storage.getAuditEntries(eventId);
    const fullTimeline = enrichEventAuditTimeline(rawEntries);
    const effectiveEntries = fullTimeline.filter((e) => !e.isUnchanged);
    const latestEffective = effectiveEntries.length > 0 ? effectiveEntries[effectiveEntries.length - 1] : null;
    const lastEdit = latestEffective
      ? {
          timestamp: latestEffective.timestamp || null,
          summary: latestEffective.summary || '',
          actorLabel: latestEffective.actorLabel || '',
          where: latestEffective.where || '',
          sourceBucket: latestEffective.sourceBucket || 'app',
          entryType: latestEffective.entryType || 'change',
          effectiveReason: latestEffective.effectiveReason || null,
        }
      : null;

    let filtered = fullTimeline;
    if (req.query.entryType) {
      const t = String(req.query.entryType).trim();
      filtered = filtered.filter((e) => e.entryType === t);
    }
    if (req.query.driverName) {
      const targetKey = normalizeAuditDriverKey(req.query.driverName);
      filtered = filtered.filter((e) => {
        if (e.driver?.name && normalizeAuditDriverKey(e.driver.name) === targetKey) return true;
        if (Array.isArray(e.diff?.details) && e.diff.details.some((d) => d.driverKey === targetKey)) return true;
        return false;
      });
    }
    if (req.query.actorUserId) {
      const uid = String(req.query.actorUserId).trim().toLowerCase();
      filtered = filtered.filter((e) => String(e.actor?.userId || '').trim().toLowerCase() === uid);
    }
    if (req.query.limit) {
      const lim = parseInt(req.query.limit, 10);
      if (Number.isFinite(lim) && lim > 0 && filtered.length > lim) {
        filtered = filtered.slice(-lim);
      }
    }

    return res.json({
      eventId,
      auditFile: storage.getAuditPath(eventId),
      count: filtered.length,
      totalCount: fullTimeline.length,
      effectiveChangeCount: effectiveEntries.length,
      unchangedCount: fullTimeline.length - effectiveEntries.length,
      lastEdit,
      entries: filtered,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to read event audit log.' });
  }
});

app.post('/api/events/:id/warmup', requireCoordinatorAuth, async (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }

  try {
    getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  try {
    const force = Boolean(req.query.force === 'true' || req.body?.force);
    const { form, fromCache, ageMs } = await getWarmedEventForm(eventId, force);
    return res.json({
      success: true,
      eventId,
      fromCache,
      ageMs,
      cachedAt: form.fetchedAt,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to warm up event form.' });
  }
});

app.get('/api/events/:id/twh-status', requireAppAuth, async (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).json({ error: 'Valid numeric event ID is required.' });
  }

  try {
    getTroopWebHostConfig();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  try {
    // Refresh only the 3 fast live event CSVs (skip HTML/Docs/Location scrapes, and skip Training 46029 when cold).
    // When Training is already warm in RAM, keep hasTraining:true so a follow-up GET /carpool reuses the 3 CSVs with 0ms hit.
    const hasFreshTraining = cache.adultTrainingMap instanceof Map
      && cache.adultTrainingMap.size > 0
      && (Date.now() - cache.adultTrainingTimestamp < cache.adultTrainingTtlMs);
    const carpool = await fetchEventCarpoolDetails({
      eventId,
      forceRefresh: true,
      skipTraining: !hasFreshTraining,
      includeDetails: false,
    });
    const signature = (carpool.drivers || [])
      .map((d) => `${d.name}:${d.seats}:${d.drivingToFrom}:${d.comment}`)
      .join('|');

    return res.json({
      eventId,
      driverCount: carpool.drivers?.length || 0,
      scoutCount: carpool.scouts?.length || 0,
      totalSeatsOffered: carpool.stats?.totalSeatsOffered || 0,
      signature,
      timestamp: Date.now(),
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Failed to fetch event status.' });
  }
});

// Friendly redirect routes
app.get('/carpool/:id', (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).send('Invalid event ID');
  }
  return res.redirect(`/carpool.html?id=${encodeURIComponent(eventId)}`);
});

app.get('/coordinator/:id', (req, res) => {
  const eventId = req.params.id;
  if (!eventId || !/^\d+$/.test(eventId)) {
    return res.status(400).send('Invalid event ID');
  }
  return res.redirect(`/coordinator.html?id=${encodeURIComponent(eventId)}`);
});

app.get('/unsubscribe', (req, res) => {
  const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
  return res.redirect(302, `/unsubscribe.html${qs}`);
});

app.get('/notifications', (_req, res) => res.redirect(302, '/notifications.html'));

// ============================================================
// PWA Web Push (VAPID), Unsubscribe/Resubscribe, Compliance Footer,
// Notification Audit Log & Unified Policy-Driven Dispatcher
// ============================================================
const PUSH_SUBSCRIPTIONS_PATH = 'users/push-subscriptions.json';
const VAPID_KEYS_PATH = 'config/vapid-keys.json';
const DIGEST_QUEUE_PATH = 'notifications/digest-queue.json';
const DISPATCH_LEDGER_PATH = 'notifications/dispatch-ledger.json';
const NOTIF_AUDIT_KEY = 'notifications';

function parseHhMmToMinutes(hhmm, fallbackMinutes = 0) {
  const m = String(hhmm || '').trim().match(/^(\d{2}):(\d{2})$/);
  if (!m) return fallbackMinutes;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return fallbackMinutes;
  return h * 60 + min;
}

function getZonedHourMinute(date = new Date(), timeZone = DEFAULT_TROOP_TIMEZONE) {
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

function isWithinQuietHoursPT(appSettings = DEFAULT_APP_SETTINGS, nowDate = new Date()) {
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

function resolveNotificationRule(type, appSettings = DEFAULT_APP_SETTINGS) {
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

function evaluateNotificationEligibility({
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
  const payload = {
    entries: (doc?.entries && typeof doc.entries === 'object') ? doc.entries : {},
    lastSweepAt: doc?.lastSweepAt || null,
    lastDigestAt: doc?.lastDigestAt || null,
    lastDigestDatePT: doc?.lastDigestDatePT || null,
    lastSweepSummary: doc?.lastSweepSummary || null,
    updatedAt: new Date().toISOString(),
  };
  // Trim very old entries (>180 days) to keep storage compact
  const cutoffMs = Date.now() - 180 * 86400000;
  for (const [k, v] of Object.entries(payload.entries)) {
    const ts = v?.lastSentAt ? Date.parse(v.lastSentAt) : 0;
    if (ts && ts < cutoffMs) delete payload.entries[k];
  }
  await storage.writeJson(DISPATCH_LEDGER_PATH, payload);
  return payload;
}

function canSendWithCooldown(ledger, key, { isNearTerm = false, appSettings = DEFAULT_APP_SETTINGS, nowMs = Date.now() } = {}) {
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

function recordLedgerDispatch(ledger, key, nowIso = new Date().toISOString()) {
  if (!ledger || !key) return;
  if (!ledger.entries || typeof ledger.entries !== 'object') ledger.entries = {};
  const prev = ledger.entries[key];
  ledger.entries[key] = {
    lastSentAt: nowIso,
    count: Number(prev?.count || 0) + 1,
  };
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

function hashPushEndpoint(endpoint) {
  return crypto.createHash('sha256').update(String(endpoint || '')).digest('hex').slice(0, 24);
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
  try {
    const saved = await storage.readJson(VAPID_KEYS_PATH);
    if (saved && saved.publicKey && saved.privateKey) {
      cachedVapidKeys = { publicKey: saved.publicKey, privateKey: saved.privateKey };
      return cachedVapidKeys;
    }
  } catch {}
  const generated = webpush.generateVAPIDKeys();
  cachedVapidKeys = generated;
  await storage.writeJson(VAPID_KEYS_PATH, { ...generated, createdAt: new Date().toISOString() }).catch(() => {});
  return generated;
}

function buildVapidSubject(appSettings) {
  const coordList = String(appSettings?.coordinatorNotifyEmails || '').split(/[,;\s]+/).find((e) => e.includes('@'));
  if (coordList) return `mailto:${coordList}`;
  const pubUrl = String(appSettings?.publicBaseUrl || '').trim();
  if (/^https:\/\//i.test(pubUrl)) return pubUrl;
  return 'mailto:admin@troop402.org';
}

function buildComplianceFooterForMember(displayName, compliance) {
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

function buildUnsubscribeHeadersAndFooter({ memberId = '', email = '', displayName = '', req = null, appSettings = DEFAULT_APP_SETTINGS } = {}) {
  const token = createUnsubscribeToken({ memberId, email, displayName });
  const baseUrl = getRequestBaseUrl(req, appSettings) || 'https://app.troop402.org';
  const unsubUrl = `${baseUrl.replace(/\/$/, '')}/unsubscribe.html?token=${encodeURIComponent(token)}`;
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
    const doc = await storage.readJson(DIGEST_QUEUE_PATH).catch(() => null);
    const items = Array.isArray(doc?.items) ? doc.items : [];
    items.push({ ...item, queuedAt: new Date().toISOString() });
    await storage.writeJson(DIGEST_QUEUE_PATH, { items: items.slice(-500), updatedAt: new Date().toISOString() });
  } catch {}
}

function parseNotifAllowlistEntries(raw) {
  return String(raw || '')
    .split(/[,;\s\n]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function applyDevEmailGuard({ to, subject, text, html, threadKey }) {
  if (isProductionRuntime()) return null;
  if (threadKey === 'otp') return null; // Never break sign-in OTP codes in dev
  const settings = cachedAppSettings || DEFAULT_APP_SETTINGS;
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
        url: `/carpool.html?id=${encodeURIComponent(eventId)}`,
        tag: `${type}:${eventId}:${sRec?.twhMemberId || sRec?.memberId || normKey(scoutRaw)}`,
        skipCooldown: true,
        req,
      }).catch(() => {});
    }
  };

  for (const s of added) await notifyForScout(s, 'ride_assignment', 'added to');
  for (const s of removed) await notifyForScout(s, 'rider_moved', 'removed from');
}

function resolveDigestSectionForType(type) {
  if (['travel_plan', 'signup_deadline', 'departure_day'].includes(type)) return 'events';
  if (['carpool_shortfall', 'ride_assignment', 'rider_moved', 'driver_conflict', 'seat_request', 'logistics_change'].includes(type)) return 'driving';
  if (type === 'compliance') return 'compliance';
  return 'updates';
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
  const [digestDoc, profilesDoc, ledger] = await Promise.all([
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
                { dedupeId: `shortfall:${evId}`, type: 'carpool_shortfall', section: 'driving', eventId: evId, title: `Carpool Shortfall: ${evTitle}`, body: itemSummary, url: `/coordinator.html?id=${encodeURIComponent(evId)}` },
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
                    { dedupeId: `travel:${evId}:${sName}`, type: 'travel_plan', section: 'events', eventId: evId, title: `Travel Plan Needed: ${sDisp} (${evTitle})`, body: `Let coordinators know if ${sDisp} needs a carpool seat or has their own ride.${logisticsSuffix}`, url: `/carpool.html?id=${encodeURIComponent(evId)}` },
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
              { dedupeId: `depart:${evId}:${drv.name}`, type: 'departure_day', section: 'events', eventId: evId, title: `Departure Heads-Up: ${evTitle}`, body: `Event departs soon. Check your carpool roster in the app.`, url: `/driver.html?id=${encodeURIComponent(evId)}` },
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
              { dedupeId: `deadline:${evId}`, type: 'signup_deadline', section: 'events', eventId: evId, title: `Sign-Up Deadline Approaching: ${evTitle}`, body: `TWH sign-up closes ${evDeadline}.`, url: `/carpool.html?id=${encodeURIComponent(evId)}` },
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

// Public 1-click Unsubscribe (GET link / RFC 8058 POST) & immediate Undo
app.get('/api/notifications/unsubscribe', async (req, res) => {
  const token = String(req.query.token || '').trim();
  const payload = verifyUnsubscribeToken(token);
  if (!payload) {
    return res.status(400).json({ error: 'Invalid or corrupted unsubscribe link.' });
  }
  const targetId = payload.memberId || payload.email;
  await updateMemberProfileEntry({
    memberId: targetId,
    memberName: payload.displayName || '',
    patch: {
      notificationPrefs: {
        emailOptOut: true,
        emailUnsubscribedAt: new Date().toISOString(),
        emailUnsubscribedReason: '1-click email link',
        email: payload.email || null,
      },
    },
    actor: { displayName: payload.displayName || payload.email || targetId },
  });
  await appendNotificationAudit({
    action: 'email_unsubscribe',
    source: 'email_link',
    target: { memberId: payload.memberId || null, email: payload.email || null, displayName: payload.displayName || null },
    summary: `${payload.displayName || payload.email || targetId} unsubscribed from non-security emails via email link`,
  });
  return res.json({ ok: true, emailOptOut: true, displayName: payload.displayName || '', email: payload.email || '' });
});

app.post('/api/notifications/unsubscribe', async (req, res) => {
  const token = String(req.body?.token || req.query.token || '').trim();
  const action = String(req.body?.action || 'unsubscribe').toLowerCase() === 'resubscribe' ? 'resubscribe' : 'unsubscribe';
  const payload = verifyUnsubscribeToken(token);
  if (!payload) {
    return res.status(400).json({ error: 'Invalid or corrupted unsubscribe token.' });
  }
  const targetId = payload.memberId || payload.email;
  const optOut = action !== 'resubscribe';
  await updateMemberProfileEntry({
    memberId: targetId,
    memberName: payload.displayName || '',
    patch: {
      notificationPrefs: {
        emailOptOut: optOut,
        emailUnsubscribedAt: optOut ? new Date().toISOString() : null,
        emailUnsubscribedReason: optOut ? '1-click unsubscribe (POST)' : null,
        email: payload.email || null,
      },
    },
    actor: { displayName: payload.displayName || payload.email || targetId },
  });
  await appendNotificationAudit({
    action: optOut ? 'email_unsubscribe' : 'email_resubscribe_undo',
    source: optOut ? 'rfc8058_one_click' : 'undo_button',
    target: { memberId: payload.memberId || null, email: payload.email || null, displayName: payload.displayName || null },
    summary: optOut
      ? `${payload.displayName || payload.email || targetId} unsubscribed (one-click)`
      : `${payload.displayName || payload.email || targetId} resubscribed via Undo`,
  });
  return res.json({ ok: true, emailOptOut: optOut });
});

// Self-service notification preferences
app.get('/api/notifications/preferences', requireUserAuth, async (req, res) => {
  try {
    const user = req.user || {};
    const [profilesDoc, subDoc, appSettings] = await Promise.all([
      readMemberProfiles().catch(() => ({ members: {} })),
      readPushSubscriptions(),
      getAppSettings().catch(() => DEFAULT_APP_SETTINGS),
    ]);
    const memberKey = user.twhMemberId || user.memberId || user.userId || user.name;
    const profile = getMemberProfileEntry(profilesDoc, {
      memberId: user.memberId || memberKey,
      twhMemberId: user.twhMemberId,
      userId: user.userId,
      name: user.name,
    });
    const np = profile?.notificationPrefs || {};
    const devices = subDoc.items
      .filter((s) => (user.userId && String(s.userId || '').toLowerCase() === String(user.userId).toLowerCase()) || (memberKey && String(s.memberId || '') === String(memberKey)))
      .map((s) => ({ id: s.id, deviceLabel: s.deviceLabel || 'Browser', createdAt: s.createdAt, lastSeenAt: s.lastSeenAt }));
    return res.json({
      emailOptOut: Boolean(np.emailOptOut),
      emailUnsubscribedAt: np.emailUnsubscribedAt || null,
      emailUnsubscribedReason: np.emailUnsubscribedReason || null,
      smsConsent: np.smsConsent || { optedIn: false, optedInAt: null, source: null },
      devices,
      policy: {
        promptCooldownDays: appSettings.notifPromptCooldownDays,
        nearTermDays: appSettings.notifNearTermDays,
        digestCadence: appSettings.notifDigestCadence,
        adoptionPreset: appSettings.notifAdoptionPreset,
      },
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to load notification preferences.' });
  }
});

app.post('/api/notifications/preferences', requireUserAuth, async (req, res) => {
  try {
    const user = req.user || {};
    const memberKey = user.twhMemberId || user.memberId || user.userId || user.name;
    const emailOptOut = Boolean(req.body?.emailOptOut);
    await updateMemberProfileEntry({
      memberId: memberKey,
      twhMemberId: user.twhMemberId,
      userId: user.userId,
      memberName: user.name,
      patch: {
        notificationPrefs: {
          emailOptOut,
          emailUnsubscribedAt: emailOptOut ? new Date().toISOString() : null,
          emailUnsubscribedReason: emailOptOut ? 'self-service toggle' : null,
        },
      },
      actor: { userId: user.userId || null, displayName: user.displayName || user.name || 'Member' },
    });
    await appendNotificationAudit({
      action: emailOptOut ? 'email_unsubscribe' : 'email_resubscribe',
      source: 'self_service',
      actor: { userId: user.userId || null, displayName: user.displayName || user.name || 'Member' },
      target: { memberId: memberKey || null, displayName: user.displayName || user.name || null },
      summary: `${user.displayName || user.name || memberKey} ${emailOptOut ? 'opted out of' : 'opted back into'} non-security emails`,
    });
    return res.json({ ok: true, emailOptOut });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to save notification preferences.' });
  }
});

// VAPID Web Push endpoints
app.get('/api/notifications/vapid-public-key', requireUserAuth, async (_req, res) => {
  try {
    const keys = await getOrCreateVapidKeys();
    return res.json({ publicKey: keys.publicKey });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to load VAPID public key.' });
  }
});

app.post('/api/notifications/push-subscription', requireUserAuth, async (req, res) => {
  try {
    const user = req.user || {};
    const sub = req.body?.subscription || req.body;
    if (!sub || !sub.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) {
      return res.status(400).json({ error: 'Valid push subscription object is required.' });
    }
    const id = hashPushEndpoint(sub.endpoint);
    const nowIso = new Date().toISOString();
    const deviceLabel = String(req.body?.deviceLabel || req.headers['user-agent'] || 'Browser').slice(0, 80);
    const doc = await readPushSubscriptions();
    const filtered = doc.items.filter((x) => x.id !== id);
    filtered.push({
      id,
      userId: user.userId || null,
      memberId: user.twhMemberId || user.memberId || user.userId || null,
      endpoint: sub.endpoint,
      keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
      deviceLabel,
      createdAt: nowIso,
      lastSeenAt: nowIso,
    });
    await writePushSubscriptions({ items: filtered });
    return res.json({ ok: true, id, deviceCount: filtered.filter((x) => x.userId === (user.userId || null)).length });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to save push subscription.' });
  }
});

app.delete('/api/notifications/push-subscription', requireUserAuth, async (req, res) => {
  try {
    const endpoint = String(req.body?.endpoint || '').trim();
    const id = String(req.body?.id || (endpoint ? hashPushEndpoint(endpoint) : '')).trim();
    if (!id) return res.status(400).json({ error: 'Subscription id or endpoint is required.' });
    const doc = await readPushSubscriptions();
    const next = doc.items.filter((x) => x.id !== id);
    await writePushSubscriptions({ items: next });
    return res.json({ ok: true, removed: doc.items.length - next.length });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to remove push subscription.' });
  }
});

app.post('/api/notifications/test', requireUserAuth, async (req, res) => {
  try {
    const user = req.user || {};
    const result = await sendWebPushToUser({
      memberId: user.twhMemberId || user.memberId || user.userId || '',
      userId: user.userId || '',
      title: '🔔 Troop Data Test Alert',
      body: 'Push notifications are working on this device!',
      url: '/notifications.html',
      tag: 'troop-test-alert',
      renotify: true,
    });
    return res.json({ ok: true, ...result });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to send test alert.' });
  }
});

// Coordinator & Site Admin Unsubscribed Members Review + Audited Override
app.get('/api/admin/notifications/unsubscribed', requireCoordinatorAuth, async (_req, res) => {
  try {
    const profilesDoc = await readMemberProfiles().catch(() => ({ members: {} }));
    const unsubscribed = Object.entries(profilesDoc.members || {})
      .filter(([, entry]) => Boolean(entry?.notificationPrefs?.emailOptOut))
      .map(([key, entry]) => ({
        memberId: key,
        displayName: entry.displayName || entry.name || key,
        email: entry.email || null,
        emailUnsubscribedAt: entry.notificationPrefs?.emailUnsubscribedAt || null,
        emailUnsubscribedReason: entry.notificationPrefs?.emailUnsubscribedReason || 'unknown',
      }));
    let auditEntries = [];
    try {
      const raw = await storage.readText(`audit/audit-event-${NOTIF_AUDIT_KEY}.jsonl`);
      if (raw) {
        auditEntries = raw.split(/\r?\n/).filter(Boolean).slice(-50).reverse().map((line) => {
          try { return JSON.parse(line); } catch { return null; }
        }).filter(Boolean);
      }
    } catch {}
    return res.json({ ok: true, count: unsubscribed.length, unsubscribed, auditEntries });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to load unsubscribed members.' });
  }
});

app.post('/api/admin/notifications/override-optout', requireCoordinatorAuth, async (req, res) => {
  try {
    const actor = req.user || {};
    const memberId = String(req.body?.memberId || '').trim();
    if (!memberId) return res.status(400).json({ error: 'memberId is required.' });
    const emailOptOut = Boolean(req.body?.emailOptOut);
    const note = String(req.body?.note || '').trim().slice(0, 200);
    await updateMemberProfileEntry({
      memberId,
      patch: {
        notificationPrefs: {
          emailOptOut,
          emailUnsubscribedAt: emailOptOut ? new Date().toISOString() : null,
          emailUnsubscribedReason: emailOptOut ? (note || 'coordinator override') : null,
        },
      },
      actor: { userId: actor.userId || null, displayName: actor.displayName || actor.name || 'Coordinator' },
    });
    await appendNotificationAudit({
      action: emailOptOut ? 'coord_override_optout' : 'coord_override_resubscribe',
      source: 'admin_panel',
      actor: { userId: actor.userId || null, displayName: actor.displayName || actor.name || 'Coordinator' },
      target: { memberId },
      note: note || null,
      summary: `${actor.displayName || actor.name || 'Coordinator'} ${emailOptOut ? 'opted out' : 're-enabled emails for'} ${memberId}${note ? ` (${note})` : ''}`,
    });
    return res.json({ ok: true, memberId, emailOptOut });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to override email preference.' });
  }
});

// Dry-run Preview of currently due / queued notifications under current policy (never sends)
app.get('/api/admin/notifications/preview', requireCoordinatorAuth, async (_req, res) => {
  try {
    const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
    const preview = await buildNotificationPreviewData(appSettings);
    return res.json({ ok: true, ...preview });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to build notifications preview.' });
  }
});

// Admin/Coordinator manual trigger: test notification to self (matches preview) OR early digest flush
app.post('/api/admin/notifications/trigger', requireCoordinatorAuth, async (req, res) => {
  try {
    const actor = req.user || {};
    const mode = String(req.body?.mode || 'test_self').trim().toLowerCase();
    const appSettings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);

    if (mode === 'test_self') {
      const targetEmail = String(actor.verifiedEmail || actor.email || '').trim();
      const preview = await buildNotificationPreviewData(appSettings);
      const previewItems = (preview.items || []).slice(0, 8).map((it) => ({
        type: it.type,
        section: resolveDigestSectionForType(it.type),
        eventId: it.eventId,
        title: it.eventTitle,
        body: it.summary,
        url: it.type === 'carpool_shortfall' ? `/coordinator.html?id=${encodeURIComponent(it.eventId)}` : `/carpool.html?id=${encodeURIComponent(it.eventId)}`,
      }));
      const rMember = resolveRosterMemberByIdentity(cache.rosterSummary, {
        twhMemberId: actor.twhMemberId,
        memberId: actor.memberId,
        userId: actor.userId,
        name: actor.name,
      });
      const selfComp = rMember
        ? evaluateMemberCompliance(rMember, {
          adultTrainingInfo: rMember.isAdult ? resolveAdultTrainingInfo(cache.adultTrainingMap || new Map(), rMember.name) : null,
          targetDate: new Date(),
          annualMedFormDeadline: appSettings.annualMedFormDeadline,
        })
        : null;
      const recipientObj = {
        memberId: actor.twhMemberId || actor.memberId || actor.userId || '',
        twhMemberId: actor.twhMemberId || '',
        userId: actor.userId || '',
        name: actor.name || '',
        displayName: actor.displayName || actor.name || 'Admin',
        email: targetEmail,
        isAdmin: Boolean(actor.capabilities?.canAdmin || actor.isOwner),
        isCoordinatorOrAdmin: true,
        bypassRollout: true,
      };
      const digestPreview = buildUnifiedDigestEmail({
        recipient: recipientObj,
        items: previewItems,
        compliance: selfComp,
        appSettings,
        req,
      });
      const title = previewItems.length > 0
        ? `Preview: ${preview.dueCount} Due Troop Alert${preview.dueCount === 1 ? '' : 's'}`
        : 'Admin Test Notification';
      const body = previewItems.length > 0
        ? previewItems.map((it) => `• ${it.title}: ${it.body}`).join('\n')
        : `No upcoming cached alerts currently qualify. Push & email test from Tools & Settings (Digest time: ${appSettings.notifDigestTime || '05:00'} PT).`;
      const outcome = await dispatchNotification({
        type: 'ride_assignment',
        recipient: recipientObj,
        title,
        body,
        customHtml: digestPreview.html,
        customText: digestPreview.text,
        url: '/notifications.html',
        tag: `admin-test:${actor.userId || 'self'}`,
        skipCooldown: true,
        skipQuietHours: true,
        forceEmail: true,
        req,
      });
      await appendNotificationAudit({
        action: 'admin_test_notification',
        source: 'admin_panel',
        actor: { userId: actor.userId || null, displayName: actor.displayName || actor.name || 'Coordinator' },
        summary: `${actor.displayName || actor.name || 'Admin'} sent a test notification to self (${previewItems.length ? `${preview.dueCount} preview item(s)` : 'sample test'}; push: ${outcome.push?.sent || 0} sent${outcome.push?.failed ? `, ${outcome.push.failed} failed` : ''}, email: ${Boolean(outcome.email?.delivered)})`,
      });
      return res.json({ ok: true, mode: 'test_self', matchedPreviewCount: preview.dueCount, title, outcome });
    }

    if (mode === 'early_digest') {
      const result = await runNotificationSweep({
        source: 'admin_early_digest',
        dryRun: false,
        forceEarlyDigest: true,
        actor,
        req,
      });
      return res.json({
        ok: true,
        mode: 'early_digest',
        sentCount: result.sentCount,
        itemCount: result.itemCount,
        pushesSent: result.pushesSent,
        message: result.sentCount === 0 ? 'No eligible queued or due digest items matched your current rollout audience and cooldowns.' : undefined,
      });
    }

    return res.status(400).json({ error: 'Invalid mode. Use test_self or early_digest.' });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to trigger notification.' });
  }
});

export {
  app,
  storage,
  notifier,
  secretsVault,
  evaluatePhase1EnvChecks,
  getSetupState,
  refreshRuntimeConfig,
  resetAuthRateLimits,
  formatDriverSelfServiceComment,
  detectDriverRiderConflicts,
  authenticateTroopWebHost,
  invalidateTwhSession,
  downloadRosterExport,
  parseCsv,
  computeRosterSummary,
  computeSecurityMaps,
  resolveUserCapabilities,
  buildDriverAuditChangeEntry,
  maybeRecordEventStateSnapshot,
  enrichEventAuditTimeline,
  diffNormalizedDriverStates,
  normalizeAuditDrivingDirection,
  normalizeTwhTotalSeatsToPassengerSeats,
  parseDriverComments,
  getRosterData,
  getAdultTrainingData,
  fetchUpcomingEvents,
  fetchEventCarpoolDetails,
  updateEventDriverInTWH,
  firstMatches,
  NICKNAMES,
  buildTabularWorkbook,
  createSignedToken,
  verifySignedToken,
  requireRole,
  normalizeCommentForComparison,
  areCommentsFunctionallyEquivalent,
  buildNameDictionary,
  getWarmedEventForm,
  cachedEventForms,
  EVENT_FORM_TTL_MS,
  cleanAndDedupePhones,
  areExactSamePersonName,
  buildCanonicalMyCarSummary,
  parsePlannedParticipationCsv,
  fetchEventSectionCsvWithStatus,
  getAppSettings,
  saveAppSettings,
  resetAppSettingsCache,
  getAppBranding,
  isProductionRuntime,
  normalizeHostValue,
  parseSubdomainRedirectRules,
  resolveCanonicalRedirect,
  evaluateMemberCompliance,
  parseTwhSignupDate,
  evaluateEventSignupWindow,
  extractTwhDetailPairs,
  parseMemberPhotosFromHtml,
  enrichAuditFilesWithTitles,
  DEFAULT_FAQS,
  normalizeEventLogistics,
  normalizeVenmoHandle,
  buildDueReminders,
  readFaqs,
  readMemberProfiles,
  getMemberProfileEntry,
  updateMemberProfileEntry,
  applyScoutTravelAndComputeStats,
  buildDefaultTravelPlanView,
  findScoutTravelEntry,
  getPendingSeatRequestsForScout,
  getPendingSeatRequestsForDriver,
  getTwhMemberIdMap,
  buildCanonicalMemberId,
  attachTwhMemberIdsToRosterSummary,
  resolveRosterMemberByIdentity,
  findDriverSidecar,
  findDriverSidecarKey,
  findFamilyAttendanceEntry,
  matchesMemberIdentity,
  resolveCanonicalStorageId,
  applyEasyFormOnLoadRules,
  buildEasyFormSubmitOptions,
  extractTwhFormValidationError,
  parseFormListMemberLinks,
  sanitizeCarpoolForViewer,
  resolveAuthorizedFamilyMembers,
  parseTwhEventFormParticipationMap,
  applyFamilyAttendanceToEasyFormHtml,
  buildEventMySummary,
  DEFAULT_APP_SETTINGS,
  normalizeAppSettings,
  createUnsubscribeToken,
  verifyUnsubscribeToken,
  buildComplianceFooterForMember,
  buildUnsubscribeHeadersAndFooter,
  evaluateNotificationEligibility,
  isWithinQuietHoursPT,
  canSendWithCooldown,
  buildUnifiedDigestEmail,
  runNotificationSweep,
  dispatchNotification,
  cache,
};

const isMainModule = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isMainModule) {
  refreshRuntimeConfig().catch((err) => {
    console.warn('[Config] Initial runtime config load warning:', err?.message || err);
  });
  const HOST = process.env.HOST || '0.0.0.0';
  const httpServer = app.listen(PORT, HOST, () => {
    console.log(`Server listening on http://${HOST}:${PORT} (storage mode: ${storage.mode})`);
  });

  const handleShutdown = (signal) => {
    console.log(`[Server] Received ${signal}, shutting down cleanly...`);
    httpServer.close(() => {
      process.exit(0);
    });
    const timer = setTimeout(() => process.exit(0), 10_000);
    if (typeof timer.unref === 'function') timer.unref();
  };
  process.on('SIGTERM', () => handleShutdown('SIGTERM'));
  process.on('SIGINT', () => handleShutdown('SIGINT'));
}
