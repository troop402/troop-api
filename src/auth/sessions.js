import crypto from 'node:crypto';
import {
  deriveSessionSecret,
  getRawMasterKey,
  inspectEncryptedEnvVar,
} from '../../secrets-vault.js';
import {
  DEFAULT_APP_SETTINGS,
  clampIntSetting,
  getAppBranding,
  isProductionRuntime,
  getOwnerEmail,
} from '../config/settings.js';

export const SESSION_COOKIE_NAME = 'twh_session';
export const EMAIL_PICK_COOKIE_NAME = 'twh_email_pick';
export const EMAIL_OTP_COOKIE_NAME = 'twh_email_otp';
export const VIEWER_SESSION_TIMEOUT_MS = parseInt(process.env.VIEWER_SESSION_TIMEOUT_MS || '86400000', 10); // default 24 hours
export const SESSION_MAX_AGE_DAYS = process.env.SESSION_MAX_AGE_DAYS !== undefined
  ? Math.max(1, parseFloat(process.env.SESSION_MAX_AGE_DAYS) || 90)
  : 90;
export const SESSION_MAX_AGE_MS = Math.round(SESSION_MAX_AGE_DAYS * 24 * 60 * 60 * 1000);

export function isPlaintextTestEnvAllowed() {
  return (process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT))
    && process.env.FORCE_SETUP_MODE !== 'true';
}

export function parseCookies(req) {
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

export function appendSetCookie(res, cookieStr) {
  const prev = res.getHeader('Set-Cookie');
  if (!prev) {
    res.setHeader('Set-Cookie', cookieStr);
  } else if (Array.isArray(prev)) {
    res.setHeader('Set-Cookie', [...prev, cookieStr]);
  } else {
    res.setHeader('Set-Cookie', [String(prev), cookieStr]);
  }
}

export function setScopedCookie(res, name, val, maxAgeSec) {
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

export function clearScopedCookie(res, name) {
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

export function extractBearerToken(req) {
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return null;
}

export function extractSessionToken(req) {
  const cookies = parseCookies(req);
  if (cookies[SESSION_COOKIE_NAME]) {
    return cookies[SESSION_COOKIE_NAME];
  }
  return extractBearerToken(req);
}

export function checkRequirement(caps, requiredRole) {
  if (requiredRole === 'admin' || requiredRole === 'canAdmin') return Boolean(caps.canAdmin);
  if (requiredRole === 'coordinator' || requiredRole === 'canCoordinate') return Boolean(caps.canCoordinate);
  if (requiredRole === 'driver' || requiredRole === 'canDrive') return Boolean(caps.canDrive);
  return Boolean(caps.canView);
}

export function getPrimaryRoleInfo(capabilities) {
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

export function createAuthSessions({
  secretsVault,
  getCachedAppSettings,
  getCache,
  resolveUserCapabilities,
  getSetupState,
  troopAppKey = '',
}) {
  const BOOT_EPHEMERAL_SECRET = crypto.randomBytes(32).toString('hex');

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

  function getEffectiveSessionMaxAgeDays() {
    const cached = typeof getCachedAppSettings === 'function' ? getCachedAppSettings() : null;
    return clampIntSetting(cached?.sessionMaxAgeDays, SESSION_MAX_AGE_DAYS, 1, 365);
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
    const cache = typeof getCache === 'function' ? getCache() : null;
    if (payload.sessionType === 'user_session' && payload.authMethod !== 'demo' && payload.userId && cache?.rosterSummary?.security) {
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
      if (sec.usersByUserId instanceof Map && sec.usersByUserId.size > 0) {
        if (payload.isOwnerEmail === true && (!currentOwner || String(payload.email || '').toLowerCase() === currentOwner)) {
          return {
            canView: true,
            canDrive: Boolean(payload.capabilities?.canDrive),
            canCoordinate: true,
            canAdmin: true,
          };
        }
        // User was removed from the troop security map — revoke stale embedded roles immediately
        return { canView: false, canDrive: false, canCoordinate: false, canAdmin: false };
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

  function isAuthenticatedRealAdmin(req) {
    const token = extractSessionToken(req);
    if (!token) return false;
    const payload = verifySignedToken(token);
    if (!payload) return false;
    return Boolean(getRealCapabilities(payload).canAdmin);
  }

  // Role & Capability-Based Access Control Middleware (Cookie + Bearer; TROOP_APP_KEY disabled on current routes)
  function requireRole(requiredRole = 'viewer', { allowAppKey = false } = {}) {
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

      // Dormant TROOP_APP_KEY support strictly for opt-in future public endpoints (requires explicit non-empty env var)
      if (allowAppKey && (requiredRole === 'viewer' || requiredRole === 'canView')) {
        const expectedKey = String(process.env.TROOP_APP_KEY || troopAppKey || '').trim();
        const providedKey = String(req.headers['x-troop-key'] || req.query.key || '').trim();
        if (expectedKey && providedKey) {
          const keyBuf = Buffer.from(providedKey);
          const expBuf = Buffer.from(expectedKey);
          if (keyBuf.length === expBuf.length && crypto.timingSafeEqual(keyBuf, expBuf)) {
            req.user = {
              role: 'viewer',
              authMethod: 'app_key',
              capabilities: { canView: true, canDrive: false, canCoordinate: false, canAdmin: false },
              exp: null,
            };
            return next();
          }
        }
      }

      return res.status(401).json({ error: token ? 'Invalid or expired session token.' : 'Authentication token required.' });
    };
  }

  const requireViewerAuth = requireRole('viewer', { allowAppKey: false });
  const requireUserAuth = requireRole('viewer', { allowAppKey: false });
  const requireDriverAuth = requireRole('canDrive', { allowAppKey: false });
  const requireCoordinatorAuth = requireRole('coordinator', { allowAppKey: false });
  const requireAdminAuth = requireRole('canAdmin', { allowAppKey: false });

  function renderAccessDeniedHtml(requiredLabel = 'Coordinator') {
    const cached = typeof getCachedAppSettings === 'function' ? getCachedAppSettings() : null;
    const branding = getAppBranding(cached || DEFAULT_APP_SETTINGS);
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
        || p.startsWith('/images/')
        || p.startsWith('/shared/')
      ) {
        return next();
      }

      const setupState = await getSetupState();
      if (setupState.setupRequired) {
        if (p === '/setup' || p.startsWith('/api/setup/')) {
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

      if (p === '/setup') {
        const token = extractSessionToken(req);
        const payload = token ? verifySignedToken(token) : null;
        const caps = payload ? getEffectiveCapabilities(payload) : null;
        return res.redirect(302, caps?.canAdmin ? '/admin' : '/login');
      }

      // Public allowlist after setup completion: login page, auth API, setup status
      if (
        p === '/login'
        || p === '/faq'
        || p === '/seatbelt-law'
        || p === '/unsubscribe'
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

      // Friendly redirect routes (/carpool/:id, /coordinator/:id, /coordinator-mobile/:id) preserve query redirect
      if (/^\/(carpool|coordinator|coordinator-mobile)\/\d+$/.test(p)) {
        return next();
      }

      // Browser / HTML route: require valid session cookie (or Bearer token)
      const token = extractSessionToken(req);
      const payload = token ? verifySignedToken(token) : null;

      if (!payload) {
        if (token) {
          clearSessionCookie(res);
        }
        const origUrl = req.originalUrl || '/';
        // Bare unauthenticated root lands on collapsed /login front door; expired sessions or deep links auto-expand Sign In
        if (origUrl === '/' && !token) {
          return res.redirect(302, '/login');
        }
        const returnTo = encodeURIComponent(origUrl);
        return res.redirect(302, `/login?returnTo=${returnTo}`);
      }

      const caps = getEffectiveCapabilities(payload);
      req.user = { ...payload, capabilities: caps };

      // Enforce page-level capability gates (extensionless canonical routes only)
      if ((p === '/coordinator' || p === '/coordinator-mobile') && !caps.canCoordinate) {
        return res.status(403).type('html').send(renderAccessDeniedHtml('Coordinator (Maintain Events)'));
      }
      if (p === '/admin' && !(caps.canCoordinate || caps.canAdmin)) {
        return res.status(403).type('html').send(renderAccessDeniedHtml('Coordinator or Site Administrator'));
      }
      if (p === '/driver' && !caps.canDrive) {
        return res.status(403).type('html').send(renderAccessDeniedHtml('Driver'));
      }

      if (p === '/style-guide' && !caps.canAdmin) {
        return res.status(403).type('html').send(renderAccessDeniedHtml('Site Admin'));
      }

      return next();
    } catch (err) {
      return next(err);
    }
  }

  return {
    getActiveSessionSecret,
    createSignedToken,
    verifySignedToken,
    getEffectiveSessionMaxAgeDays,
    getSessionMaxAgeMs,
    setSessionCookie,
    clearSessionCookie,
    getRealCapabilities,
    getEffectiveCapabilities,
    isAuthenticatedRealAdmin,
    requireRole,
    requireViewerAuth,
    requireUserAuth,
    requireDriverAuth,
    requireCoordinatorAuth,
    requireAdminAuth,
    renderAccessDeniedHtml,
    globalPageAuthMiddleware,
  };
}
