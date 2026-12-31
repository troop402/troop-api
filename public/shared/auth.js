/**
 * Shared Troop App Global Authentication Bar, Account Menu,
 * Mobile Navigation Drawer, Background Sync Indicator & API Fetch Wrapper.
 */
(function (global) {
  const OFFLINE_USER_KEY = 'troop_offline_user_v1';
  const OFFLINE_PILL_LABEL = 'Offline - Recheck 🔄';
  const SW_SHELLS_WARMED_KEY = 'troop_sw_shells_warmed_v1';
  const OFFLINE_READ_SHELLS = ['/', '/events', '/carpool', '/roster', '/faq', '/seatbelt-law'];
  const PUBLIC_OPTIONAL_AUTH_PATHS = new Set(['/faq', '/seatbelt-law']);
  let publicSignInHashBound = false;
  const PHOTO_URL_RE = /^https:\/\/troopwebhost\.blob\.core\.windows\.net\//i;

  function isPublicOptionalAuthPage() {
    return PUBLIC_OPTIONAL_AUTH_PATHS.has(window.location.pathname);
  }
  let currentUser = null;
  let currentBranding = { displayName: 'Troop App', shortName: 'Troop App', organizationName: '' };
  let currentClientConfig = { autoRefreshMinutes: 5 };
  let activeAutoRefreshCtrl = null;
  let readyPromise = null;
  let activeSyncCount = 0;
  let syncHideTimer = null;
  let lastSyncState = { state: 'idle', message: '' };
  let isOfflineMode = (typeof navigator !== 'undefined' && navigator.onLine === false);
  let activeConnectivityProbe = null;
  let connectivityToastTimer = null;
  const RECONNECT_BACKOFF_MS = [0, 1200, 2500, 4500, 8000];
  let reconnectRetryTimer = null;
  let reconnectRetryIndex = 0;
  const WARMUP_TTL_MS = 4 * 60 * 1000;
  const warmedOfflineEvents = new Map();

  // --- Pathway Breadcrumbs, Client Error Beacon & Opt-In GA4 ---
  const MAX_BREADCRUMBS = 8;
  const MAX_CLIENT_ERRORS_PER_SESSION = 10;
  const breadcrumbTrail = [];
  const pendingClientErrors = [];
  let clientErrorFlushTimer = null;
  let clientErrorsSentCount = 0;
  let analyticsInitialized = false;
  let activeGaMeasurementId = '';
  let globalErrorHooksBound = false;

  function sanitizeClientRoute(rawUrl) {
    try {
      const s = String(rawUrl || '').trim();
      if (!s) return '';
      const qIdx = s.indexOf('?');
      let pathPart = qIdx >= 0 ? s.slice(0, qIdx) : s;
      pathPart = pathPart.replace(/^https?:\/\/[^/]+/i, '').slice(0, 140);
      if (qIdx < 0) return pathPart;
      const inParams = new URLSearchParams(s.slice(qIdx + 1));
      const safe = new URLSearchParams();
      ['id', 'tab', 'view', 'filter', 'mode', 'includeDetails', 'forceRefresh'].forEach((k) => {
        if (inParams.has(k)) safe.set(k, String(inParams.get(k) || '').slice(0, 40));
      });
      const qs = safe.toString();
      return qs ? `${pathPart}?${qs}` : pathPart;
    } catch {
      return String(rawUrl || '').split('?')[0].slice(0, 140);
    }
  }

  function recordBreadcrumb(entry) {
    try {
      if (!entry || typeof entry !== 'object') return;
      const item = {
        at: new Date().toISOString(),
        kind: ['nav', 'api', 'action', 'error'].includes(String(entry.kind || '')) ? String(entry.kind) : 'action',
        target: sanitizeClientRoute(entry.target || ''),
      };
      if (entry.method) item.method = String(entry.method).toUpperCase().slice(0, 10);
      if (entry.status !== undefined && entry.status !== null) item.status = Number(entry.status);
      if (entry.durationMs !== undefined && entry.durationMs !== null) item.durationMs = Math.round(Number(entry.durationMs) || 0);
      if (entry.note) item.note = String(entry.note).slice(0, 140);
      breadcrumbTrail.push(item);
      while (breadcrumbTrail.length > MAX_BREADCRUMBS) breadcrumbTrail.shift();
    } catch {}
  }

  function initAnalyticsIfEnabled(analyticsCfg, user) {
    try {
      if (analyticsInitialized) return;
      const enabled = Boolean(analyticsCfg && analyticsCfg.enabled);
      const mid = String(analyticsCfg?.measurementId || '').trim().toUpperCase();
      if (!enabled || !/^G-[A-Z0-9]{4,24}$/.test(mid)) return;
      if (typeof document === 'undefined' || !document.head || !document.createElement) return;

      analyticsInitialized = true;
      activeGaMeasurementId = mid;
      window.dataLayer = window.dataLayer || [];
      if (typeof window.gtag !== 'function') {
        window.gtag = function gtag() { window.dataLayer.push(arguments); };
        window.gtag('js', new Date());
      }

      const staticGaId = String(window.__troopStaticGaId || '').trim().toUpperCase();
      if (staticGaId !== mid) {
        const script = document.createElement('script');
        script.async = true;
        script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(mid)}`;
        document.head.appendChild(script);
      }

      const badge = getPrimaryRoleBadge(user);
      const isStandalone = Boolean(
        (typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches)
        || (typeof navigator !== 'undefined' && navigator.standalone === true),
      );
      const safePagePath = (typeof window !== 'undefined' && window.location) ? (window.location.pathname || '/') : '/';
      const origin = (typeof window !== 'undefined' && window.location && window.location.origin) ? window.location.origin : '';
      const cfgOpts = {
        allow_google_signals: false,
        allow_ad_personalization_signals: false,
        send_page_view: true,
        page_location: `${origin}${safePagePath}`,
      };
      if (analyticsCfg.userId && typeof analyticsCfg.userId === 'string') {
        cfgOpts.user_id = analyticsCfg.userId;
      }
      window.gtag('config', mid, cfgOpts);
      window.gtag('set', 'user_properties', {
        user_role: badge.label,
        is_preview_role: user?.previewRole ? 'true' : 'false',
        app_display_mode: isStandalone ? 'standalone_pwa' : 'browser',
        preferred_view_mode: getViewModePreference(),
      });

      try {
        const pendingLoginMethod = sessionStorage.getItem('troop_pending_ga_login');
        if (pendingLoginMethod) {
          sessionStorage.removeItem('troop_pending_ga_login');
          trackEvent('login_success', { method: pendingLoginMethod });
        }
      } catch {}
    } catch {}
  }

  function trackEvent(eventName, params = {}) {
    try {
      if (!analyticsInitialized || !activeGaMeasurementId || typeof window.gtag !== 'function') return;
      const cleanName = String(eventName || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 40);
      if (!cleanName) return;
      const cleanParams = {};
      if (params && typeof params === 'object') {
        Object.keys(params).slice(0, 12).forEach((k) => {
          const val = params[k];
          if (val === undefined || val === null) return;
          if (typeof val === 'number' || typeof val === 'boolean') cleanParams[k] = val;
          else cleanParams[k] = String(val).slice(0, 100);
        });
      }
      window.gtag('event', cleanName, cleanParams);
    } catch {}
  }

  function flushClientErrors() {
    try {
      if (clientErrorFlushTimer) {
        clearTimeout(clientErrorFlushTimer);
        clientErrorFlushTimer = null;
      }
      if (pendingClientErrors.length === 0) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      const batch = pendingClientErrors.splice(0, 10);
      fetch('/api/telemetry/client-errors', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entries: batch }),
      }).catch(() => {});
    } catch {}
  }

  function reportClientError(errInfo = {}) {
    try {
      if (clientErrorsSentCount >= MAX_CLIENT_ERRORS_PER_SESSION) return;
      const rawMsg = String(errInfo.message || 'Client error').trim();
      if (!rawMsg || rawMsg === 'Script error.') return;
      const route = sanitizeClientRoute(errInfo.route || (typeof window !== 'undefined' && window.location ? `${window.location.pathname}${window.location.search || ''}` : ''));
      if (route.includes('/api/telemetry/client-errors')) return;

      clientErrorsSentCount += 1;
      const entry = {
        level: errInfo.level === 'warn' ? 'warn' : 'error',
        category: String(errInfo.category || 'client_error').slice(0, 60),
        route,
        method: errInfo.method ? String(errInfo.method).toUpperCase().slice(0, 10) : '',
        statusCode: errInfo.statusCode !== undefined && errInfo.statusCode !== null ? Number(errInfo.statusCode) : null,
        message: rawMsg.slice(0, 500),
        stack: errInfo.stack ? String(errInfo.stack).slice(0, 1200) : '',
        breadcrumbs: breadcrumbTrail.slice(-MAX_BREADCRUMBS),
      };
      pendingClientErrors.push(entry);
      trackEvent('app_error', {
        category: entry.category,
        route: String(route || '').split('?')[0].slice(0, 80),
        ...(entry.statusCode ? { status_code: entry.statusCode } : {}),
      });
      if (!clientErrorFlushTimer) {
        clientErrorFlushTimer = setTimeout(flushClientErrors, 2500);
      }
    } catch {}
  }

  function bindGlobalErrorHooks() {
    try {
      if (globalErrorHooksBound || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
      globalErrorHooksBound = true;
      recordBreadcrumb({
        kind: 'nav',
        target: `${window.location?.pathname || '/'}${window.location?.search || ''}`,
      });
      window.addEventListener('error', (ev) => {
        if (!ev) return;
        const msg = ev.message || ev.error?.message || '';
        if (!msg || msg === 'Script error.') return;
        reportClientError({
          level: 'error',
          category: 'uncaught_error',
          message: msg,
          stack: ev.error?.stack || (ev.filename ? `${ev.filename}:${ev.lineno || 0}:${ev.colno || 0}` : ''),
        });
      });
      window.addEventListener('unhandledrejection', (ev) => {
        const reason = ev?.reason;
        const msg = (reason && typeof reason === 'object' && reason.message)
          ? reason.message
          : String(reason || '');
        if (!msg || /AbortError|Authentication required/i.test(msg)) return;
        reportClientError({
          level: 'error',
          category: 'unhandled_rejection',
          message: msg,
          stack: reason?.stack || '',
        });
      });
    } catch {}
  }
  bindGlobalErrorHooks();

  function clearReconnectRetryTimer() {
    if (reconnectRetryTimer) {
      clearTimeout(reconnectRetryTimer);
      reconnectRetryTimer = null;
    }
    reconnectRetryIndex = 0;
  }

  function scheduleReconnectProbes({ reset = false } = {}) {
    if (window.location.pathname === '/login') {
      clearReconnectRetryTimer();
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      clearReconnectRetryTimer();
      return;
    }
    if (reset) clearReconnectRetryTimer();
    if (reconnectRetryTimer) return;
    if (reconnectRetryIndex >= RECONNECT_BACKOFF_MS.length) return;
    const delay = RECONNECT_BACKOFF_MS[reconnectRetryIndex];
    reconnectRetryIndex += 1;
    reconnectRetryTimer = setTimeout(async () => {
      reconnectRetryTimer = null;
      if (!isOfflineMode || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
        clearReconnectRetryTimer();
        return;
      }
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      const probe = await probeConnectivity({ timeoutMs: 3500 });
      if (probe.online) {
        clearReconnectRetryTimer();
        if (activeAutoRefreshCtrl && typeof activeAutoRefreshCtrl.trigger === 'function') {
          activeAutoRefreshCtrl.trigger();
        }
      } else if (typeof navigator === 'undefined' || navigator.onLine !== false) {
        scheduleReconnectProbes({ reset: false });
      }
    }, delay);
  }

  function prewarmOfflineEventForm(eventId) {
    const id = String(eventId || '').trim();
    if (!id || !/^\d+$/.test(id) || isOfflineMode) return;
    const lastWarmedAt = Number(warmedOfflineEvents.get(id) || 0);
    if (lastWarmedAt > 0 && (Date.now() - lastWarmedAt) < WARMUP_TTL_MS) return;
    warmedOfflineEvents.set(id, Date.now());
    // Intentionally use raw fetch (not apiFetch) so a slow/failing TWH warmup never flips the app offline.
    fetch(`/api/events/${encodeURIComponent(id)}/warmup`, {
      method: 'POST',
      credentials: 'same-origin',
    }).catch(() => {
      warmedOfflineEvents.delete(id);
    });
  }

  function showConnectivityToast(message, icon = '📡', durationMs = 2600) {
    try {
      if (document.getElementById('refreshToast') && window.TroopToast?.showRefreshToast) {
        window.TroopToast.showRefreshToast(message, icon, false, durationMs);
        return;
      }
      if (!document.body) return;
      let toast = document.getElementById('troopAuthToast');
      if (!toast) {
        toast = document.createElement('div');
        toast.id = 'troopAuthToast';
        toast.className = 'troop-auth-toast';
        toast.setAttribute('role', 'status');
        toast.setAttribute('aria-live', 'polite');
        document.body.appendChild(toast);
      }
      toast.textContent = icon ? `${icon} ${message}` : String(message || '');
      toast.style.display = 'inline-flex';
      if (connectivityToastTimer) clearTimeout(connectivityToastTimer);
      connectivityToastTimer = setTimeout(() => {
        if (toast) toast.style.display = 'none';
      }, Math.max(1200, Number(durationMs) || 2600));
    } catch {}
  }

  function escapeHtml(str) {
    if (global.TroopUtils && global.TroopUtils.escapeHtml) {
      return global.TroopUtils.escapeHtml(str);
    }
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function getPrimaryRoleBadge(user) {
    if (user?.primaryRole && user.primaryRole.label && user.primaryRole.badgeClass) {
      return { label: user.primaryRole.label, cls: user.primaryRole.badgeClass };
    }
    const caps = user?.capabilities || {};
    if (caps.canAdmin) {
      return { label: 'Site Admin', cls: 'troop-role-admin' };
    }
    if (caps.canCoordinate) {
      return { label: 'Coordinator', cls: 'troop-role-coordinator' };
    }
    if (caps.canDrive) {
      return { label: 'Driver', cls: 'troop-role-driver' };
    }
    return { label: 'Scout', cls: 'troop-role-viewer' };
  }

  function getInitials(displayName) {
    const clean = String(displayName || '').trim();
    if (!clean) return '👤';
    const parts = clean.split(/\s+/).filter(Boolean);
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }

  function redirectToLogin() {
    const current = window.location.pathname + window.location.search + window.location.hash;
    if (window.location.pathname === '/login') {
      return;
    }
    window.location.href = `/login?returnTo=${encodeURIComponent(current)}`;
  }

  function clearUserLocalCaches(options = {}) {
    const preserveOfflineQueues = Boolean(options && options.preserveOfflineQueues);
    try {
      const exactKeys = [
        'troop_home_cache',
        'twh_my_event_summaries',
        'twh_manager_events_cache',
        'troop_roster_cache_v1',
        'troop_faq_cache_v1',
        'troop_offline_saved_events_v1',
        OFFLINE_USER_KEY,
        'twh_coordinator_token',
        'twh_coordinator_expires_at',
        'twh_coordinator_auth_at',
        'twh_coordinator_idle_ms',
        'twh_coordinator_max_ms',
      ];
      exactKeys.forEach((k) => {
        localStorage.removeItem(k);
        sessionStorage.removeItem(k);
      });
      sessionStorage.removeItem('troop_last_user_key');
      sessionStorage.removeItem(SW_SHELLS_WARMED_KEY);
      sessionStorage.removeItem('troop_auto_offline_ev');
      const prefixes = [
        'twh_event_carpool_',
        'twh_coord_carpool_',
        'twh_coord_mobile_cache_',
        'twh_coord_draft_',
        'twh_coord_history_',
        ...(preserveOfflineQueues ? [] : ['troop_coord_offline_queue_']),
      ];
      const toRemove = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key && prefixes.some((p) => key.startsWith(p))) {
          toRemove.push(key);
        }
      }
      toRemove.forEach((k) => localStorage.removeItem(k));
    } catch {}
  }

  function pruneForeignOfflineQueues(user) {
    try {
      const uid = String(user?.userId || '').trim().toLowerCase();
      if (!uid) return;
      const toRemove = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (!key || !key.startsWith('troop_coord_offline_queue_')) continue;
        try {
          const parsed = JSON.parse(localStorage.getItem(key) || 'null');
          if (parsed?.userKey) {
            const ownerUid = String(parsed.userKey).split('|')[0].trim().toLowerCase();
            if (ownerUid && ownerUid !== uid) toRemove.push(key);
          }
        } catch {}
      }
      toRemove.forEach((k) => localStorage.removeItem(k));
    } catch {}
  }

  async function postToServiceWorker(msg) {
    try {
      if (typeof navigator === 'undefined' || !navigator.serviceWorker) return false;
      const sw = navigator.serviceWorker;
      if (sw.controller && typeof sw.controller.postMessage === 'function') {
        sw.controller.postMessage(msg);
        return true;
      }
      if (sw.ready && typeof sw.ready.then === 'function') {
        const reg = await Promise.race([
          sw.ready,
          new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
        ]);
        if (reg && reg.active && typeof reg.active.postMessage === 'function') {
          reg.active.postMessage(msg);
          return true;
        }
      }
    } catch {}
    return false;
  }

  async function purgeServiceWorkerCaches() {
    await postToServiceWorker({ type: 'CLEAR_OFFLINE_CACHES' });
    try {
      if (typeof caches !== 'undefined' && caches && typeof caches.keys === 'function') {
        const keys = await caches.keys();
        await Promise.all(
          keys
            .filter((k) => k.startsWith('troop-shell-') || k.startsWith('troop-photos-'))
            .map((k) => caches.delete(k)),
        );
      }
    } catch {}
  }

  async function precacheOfflineShells({ force = false } = {}) {
    try {
      if (!window.isSecureContext || typeof navigator === 'undefined' || !navigator.serviceWorker) return false;
      if (navigator.onLine === false) return false;
      const canCoord = Boolean(currentUser?.capabilities?.canCoordinate);
      const urls = canCoord ? [...OFFLINE_READ_SHELLS, '/coordinator-mobile'] : [...OFFLINE_READ_SHELLS];
      if (!force && sessionStorage.getItem(SW_SHELLS_WARMED_KEY) === '1') {
        let shellsPresent = true;
        try {
          if (typeof caches !== 'undefined' && caches && typeof caches.match === 'function') {
            const checks = [caches.match('/'), caches.match('/events')];
            if (canCoord) checks.push(caches.match('/coordinator-mobile'));
            const hits = await Promise.all(checks);
            shellsPresent = hits.every(Boolean);
          }
        } catch {
          shellsPresent = true;
        }
        if (shellsPresent) return true;
        sessionStorage.removeItem(SW_SHELLS_WARMED_KEY);
      }
      const ok = await postToServiceWorker({ type: 'PRECACHE_SHELLS', urls });
      if (ok) sessionStorage.setItem(SW_SHELLS_WARMED_KEY, '1');
      return ok;
    } catch {
      return false;
    }
  }

  async function precachePhotos(urls = []) {
    try {
      if (!window.isSecureContext || typeof navigator === 'undefined' || !navigator.serviceWorker) return false;
      if (navigator.onLine === false) return false;
      const clean = [];
      const seen = new Set();
      for (const raw of (urls || [])) {
        const u = String(raw || '').trim();
        if (!u || seen.has(u) || !PHOTO_URL_RE.test(u)) continue;
        seen.add(u);
        clean.push(u);
      }
      if (!clean.length) return false;
      return await postToServiceWorker({ type: 'PRECACHE_PHOTOS', urls: clean });
    } catch {
      return false;
    }
  }

  function setOfflineUiFlag(offline) {
    isOfflineMode = Boolean(offline);
    try {
      if (document?.documentElement?.dataset) {
        if (isOfflineMode) document.documentElement.dataset.offline = '1';
        else delete document.documentElement.dataset.offline;
      }
    } catch {}
  }

  function readOfflineUserSnapshot() {
    try {
      const raw = localStorage.getItem(OFFLINE_USER_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.user || typeof parsed.user !== 'object') return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function writeOfflineUserSnapshot(user, branding, clientConfig) {
    try {
      if (!user || typeof user !== 'object') return;
      const safeUser = {
        userId: user.userId || null,
        memberId: user.memberId || null,
        twhMemberId: user.twhMemberId || null,
        name: user.name || '',
        displayName: user.displayName || user.name || '',
        isAdult: Boolean(user.isAdult),
        roles: Array.isArray(user.roles) ? user.roles : [],
        capabilities: user.capabilities || {},
        primaryRole: user.primaryRole || null,
        isRealAdmin: Boolean(user.isRealAdmin),
        previewRole: user.previewRole || null,
        relatedScouts: Array.isArray(user.relatedScouts) ? user.relatedScouts : [],
        photoThumbUrl: PHOTO_URL_RE.test(String(user.photoThumbUrl || '')) ? user.photoThumbUrl : '',
        photoUrl: PHOTO_URL_RE.test(String(user.photoUrl || '')) ? user.photoUrl : '',
        authMethod: user.authMethod || 'twh',
      };
      localStorage.setItem(OFFLINE_USER_KEY, JSON.stringify({
        savedAt: Date.now(),
        user: safeUser,
        branding: branding || currentBranding,
        clientConfig: clientConfig || currentClientConfig,
      }));
    } catch {}
  }

  async function logout() {
    try {
      await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
    } catch {
      // Proceed to redirect even if network hiccups
    }
    clearUserLocalCaches();
    await purgeServiceWorkerCaches();
    window.location.href = '/login';
  }

  function applySyncPillDOM() {
    const pill = document.getElementById('troopSyncStatus');
    if (!pill) return;
    const iconEl = pill.querySelector('.troop-sync-icon');
    const textEl = pill.querySelector('.troop-sync-text');
    const { state, message } = lastSyncState;

    pill.setAttribute('data-state', state || 'idle');
    const isClickable = Boolean(activeAutoRefreshCtrl || isOfflineMode);
    pill.classList.toggle('clickable', isClickable);
    if (isClickable) {
      pill.setAttribute('role', 'button');
      pill.setAttribute('tabindex', '0');
      pill.title = isOfflineMode
        ? 'Offline — tap to recheck connection'
        : (message ? `${message} (Click to check for updates)` : 'Click to check for updates');
      if (pill.getAttribute('data-refresh-bound') !== '1') {
        pill.setAttribute('data-refresh-bound', '1');
        const handlePillActivate = async () => {
          if (isOfflineMode || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
            setSyncState('syncing', 'Checking signal…');
            const probe = await probeConnectivity({ timeoutMs: 4000, manualCheck: true });
            if (probe.online) {
              showConnectivityToast('Back online — checking updates', '🟢', 2200);
              if (activeAutoRefreshCtrl) activeAutoRefreshCtrl.trigger();
              else setSyncState('fresh', 'Back online', 3000);
            } else {
              setSyncState('offline', OFFLINE_PILL_LABEL);
              showConnectivityToast('Still offline — no signal yet', '📡', 2600);
            }
            return;
          }
          if (activeAutoRefreshCtrl) activeAutoRefreshCtrl.trigger();
        };
        pill.addEventListener('click', handlePillActivate);
        pill.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handlePillActivate();
          }
        });
      }
    } else {
      pill.setAttribute('role', 'status');
      pill.removeAttribute('tabindex');
      pill.title = message || '';
    }

    if (state === 'syncing') {
      if (iconEl) iconEl.textContent = '↻';
      if (textEl) textEl.textContent = message || 'Syncing…';
    } else if (state === 'updated') {
      if (iconEl) iconEl.textContent = '✨';
      if (textEl) textEl.textContent = message || 'Updated';
    } else if (state === 'fresh') {
      if (iconEl) iconEl.textContent = '✓';
      if (textEl) textEl.textContent = message || 'Up to date';
    } else if (state === 'error') {
      if (iconEl) iconEl.textContent = '⚠';
      if (textEl) textEl.textContent = message || 'Cached';
    } else if (state === 'offline') {
      if (iconEl) iconEl.textContent = '📡';
      if (textEl) textEl.textContent = (message && message !== 'Offline (Cached)') ? message : OFFLINE_PILL_LABEL;
    }
  }

  function setSyncState(state, message = '', autoFadeMs = 0) {
    if (syncHideTimer) {
      clearTimeout(syncHideTimer);
      syncHideTimer = null;
    }
    lastSyncState = { state, message };
    applySyncPillDOM();

    if (autoFadeMs > 0 && (state === 'updated' || state === 'fresh')) {
      syncHideTimer = setTimeout(() => {
        const nowStr = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        lastSyncState = { state: 'fresh', message: `Synced ${nowStr}` };
        applySyncPillDOM();
      }, autoFadeMs);
    }
  }

  /**
   * Track an async background sync operation so overlapping page refreshes
   * keep the global indicator spinning until all refreshes settle.
   */
  async function trackSync(label, asyncFn) {
    activeSyncCount += 1;
    setSyncState('syncing', label || 'Syncing…');
    try {
      const result = await asyncFn();
      activeSyncCount = Math.max(0, activeSyncCount - 1);
      const isOfflineRes = Boolean(result && typeof result === 'object' && result.offline === true);
      const failed = Boolean(result && typeof result === 'object' && result.failed === true);
      if (!failed && !isOfflineRes && activeAutoRefreshCtrl && typeof activeAutoRefreshCtrl.markFresh === 'function') {
        activeAutoRefreshCtrl.markFresh();
      }
      if (activeSyncCount === 0) {
        if (isOfflineRes || isOfflineMode || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
          setSyncState('offline', (result && result.errorMessage && result.errorMessage !== 'Offline (Cached)') ? result.errorMessage : OFFLINE_PILL_LABEL);
        } else if (failed) {
          setSyncState('error', result.errorMessage || 'Sync issue');
        } else {
          const changed = result && typeof result === 'object' && result.updated === true;
          setSyncState(changed ? 'updated' : 'fresh', changed ? 'Updated' : 'Up to date', 3500);
        }
      }
      return result;
    } catch (err) {
      activeSyncCount = Math.max(0, activeSyncCount - 1);
      if (activeSyncCount === 0) {
        if (isOfflineMode || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
          setSyncState('offline', OFFLINE_PILL_LABEL);
        } else {
          setSyncState('error', 'Sync issue');
        }
      }
      throw err;
    }
  }

  let closeDrawerFn = null;

  function closeMenus({ instant = false } = {}) {
    const accountMenu = document.getElementById('troopAccountMenu');
    const accountBtn = document.getElementById('troopAccountBtn');
    const hamburgerBtn = document.getElementById('troopHamburgerBtn');
    if (accountMenu) accountMenu.classList.remove('open');
    if (accountBtn) accountBtn.setAttribute('aria-expanded', 'false');
    if (typeof closeDrawerFn === 'function') {
      closeDrawerFn({ instant });
    } else if (hamburgerBtn) {
      hamburgerBtn.setAttribute('aria-expanded', 'false');
    }
  }

  function renderPublicAuthBar() {
    if (window.location.pathname === '/login') return;

    ['troopGlobalAuthBar', 'troopAuthBarSpacer', 'troopPendingOfflineSyncBar', 'troopMobileNav'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.remove();
    });
    closeDrawerFn = null;

    const brandName = (currentBranding && (currentBranding.organizationName || currentBranding.displayName)) || 'Troop App';
    const currentTarget = `${window.location.pathname}${window.location.search || ''}${window.location.hash || ''}`;
    const bar = document.createElement('header');
    bar.id = 'troopGlobalAuthBar';
    bar.className = 'troop-auth-bar';
    bar.innerHTML = `
      <div class="troop-auth-bar-inner">
        <div class="troop-auth-left">
          <a href="/login" class="troop-auth-brand">🦉 <span>${escapeHtml(brandName)}</span></a>
        </div>
        <div class="troop-auth-right">
          <a href="/login?returnTo=${encodeURIComponent(currentTarget)}" id="troopPublicSignInLink" class="troop-auth-login-btn">Sign In</a>
        </div>
      </div>
    `;

    const spacer = document.createElement('div');
    spacer.id = 'troopAuthBarSpacer';
    spacer.className = 'troop-auth-spacer';

    if (document.body) {
      document.body.insertBefore(spacer, document.body.firstChild);
      document.body.insertBefore(bar, spacer);
    }

    if (!publicSignInHashBound && typeof window.addEventListener === 'function') {
      publicSignInHashBound = true;
      window.addEventListener('hashchange', () => {
        const link = document.getElementById('troopPublicSignInLink');
        if (!link) return;
        const nextTarget = `${window.location.pathname}${window.location.search || ''}${window.location.hash || ''}`;
        link.href = `/login?returnTo=${encodeURIComponent(nextTarget)}`;
      });
    }
  }

  function renderAuthBar(user) {
    if (!user) return;
    if (window.location.pathname === '/login') return;

    ['troopGlobalAuthBar', 'troopAuthBarSpacer', 'troopPendingOfflineSyncBar', 'troopMobileNav'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.remove();
    });
    closeDrawerFn = null;

    const badge = getPrimaryRoleBadge(user);
    const caps = user.capabilities || {};
    const path = window.location.pathname;
    const displayName = user.displayName || user.name || 'Member';
    const initials = getInitials(displayName);
    const renderHeaderAvatar = (u, cls, sizeStyle = '') => {
      const url = String(u?.photoThumbUrl || '').trim();
      const styleAttr = sizeStyle ? ` style="${sizeStyle}"` : '';
      if (url && /^https:\/\/troopwebhost\.blob\.core\.windows\.net\//i.test(url)) {
        return `<span class="troop-avatar ${cls} has-photo"${styleAttr}><img src="${escapeHtml(url)}" alt="" decoding="async" referrerpolicy="no-referrer" onerror="this.parentElement.classList.remove('has-photo');this.remove();"><span>${escapeHtml(initials)}</span></span>`;
      }
      return `<span class="troop-avatar ${cls}"${styleAttr}><span>${escapeHtml(initials)}</span></span>`;
    };

    const navLinks = [
      { href: '/', label: '🏠 Home', active: path === '/' },
      {
        href: '/events',
        label: '📅 Events',
        active: path === '/events'
          || path === '/carpool'
          || path === '/driver'
          || path === '/coordinator'
          || path === '/coordinator-mobile',
      },
      { href: '/roster', label: '👥 Roster', active: path === '/roster' },
      { href: '/faq', label: '❓ FAQs', active: path === '/faq' },
    ];
    if (caps.canCoordinate || caps.canAdmin) {
      navLinks.push({ href: '/admin', label: '⚙️ Tools &amp; Settings', active: path === '/admin' });
    }
    if (caps.canAdmin) {
      navLinks.push({ href: '/style-guide', label: '🎨 Style Guide', active: path === '/style-guide' });
    }

    const desktopNavHtml = navLinks
      .map((item) => `<a href="${item.href}" class="troop-nav-link ${item.active ? 'active' : ''}"${item.active ? ' aria-current="page"' : ''}>${item.label}</a>`)
      .join('');
    const drawerNavHtml = desktopNavHtml;

    const demoPill = user.authMethod === 'demo'
      ? `<span class="troop-role-badge troop-role-demo" title="Demo session">Demo</span>`
      : '';

    const activePreview = user.isRealAdmin ? (user.previewRole || 'admin') : null;
    const previewLabelMap = {
      coordinator: 'Coordinator',
      driver: 'Driver',
      viewer: 'Scout',
    };
    const previewBannerHtml = user.isRealAdmin && user.previewRole
      ? `<div class="troop-preview-pill" title="Previewing as ${escapeHtml(previewLabelMap[user.previewRole] || user.previewRole)}">
           <span>👁️ ${escapeHtml(previewLabelMap[user.previewRole] || user.previewRole)}</span>
           <button type="button" class="troop-preview-exit" id="troopExitPreviewBtn">Exit</button>
         </div>`
      : '';

    const adminPreviewSectionHtml = user.isRealAdmin
      ? `<div class="troop-preview-section">
           <div class="troop-preview-label">Admin View As</div>
           <div class="troop-preview-grid">
             <button type="button" class="troop-preview-opt ${activePreview === 'admin' ? 'active' : ''}" data-preview-role="admin">Site Admin</button>
             <button type="button" class="troop-preview-opt ${activePreview === 'coordinator' ? 'active' : ''}" data-preview-role="coordinator">Coordinator</button>
             <button type="button" class="troop-preview-opt ${activePreview === 'driver' ? 'active' : ''}" data-preview-role="driver">Driver</button>
             <button type="button" class="troop-preview-opt ${activePreview === 'viewer' ? 'active' : ''}" data-preview-role="viewer">Scout</button>
           </div>
         </div>`
      : '';

    const authMethodLabel = user.authMethod === 'email_otp'
      ? 'Email Code'
      : user.authMethod === 'twh'
        ? 'TroopWebHost Login'
        : user.authMethod === 'phone'
          ? 'Phone Login'
          : user.authMethod === 'demo'
            ? 'Demo Mode'
            : 'Signed In';

    const brandName = (currentBranding && (currentBranding.organizationName || currentBranding.displayName)) || 'Troop App';
    const bar = document.createElement('header');
    bar.id = 'troopGlobalAuthBar';
    bar.className = 'troop-auth-bar';
    bar.innerHTML = `
      <div class="troop-auth-bar-inner">
        <div class="troop-auth-left">
          <button type="button" class="troop-hamburger-btn" id="troopHamburgerBtn" aria-label="Open navigation menu" aria-expanded="false" aria-controls="troopMobileNav">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" aria-hidden="true">
              <line x1="3" y1="6" x2="21" y2="6"/>
              <line x1="3" y1="12" x2="21" y2="12"/>
              <line x1="3" y1="18" x2="21" y2="18"/>
            </svg>
          </button>
          <a href="/" class="troop-auth-brand">🦉 <span>${escapeHtml(brandName)}</span></a>
          <nav class="troop-auth-nav" aria-label="Primary">${desktopNavHtml}</nav>
        </div>
        <div class="troop-auth-right">
          ${previewBannerHtml}
          <div id="troopSyncStatus" class="troop-sync-pill" data-state="idle" role="status" aria-live="polite">
            <span class="troop-sync-icon">↻</span>
            <span class="troop-sync-text">Syncing…</span>
          </div>
          <button type="button" class="troop-account-btn" id="troopAccountBtn" aria-haspopup="true" aria-expanded="false" aria-controls="troopAccountMenu" title="${escapeHtml(displayName)} (${escapeHtml(badge.label)})">
            ${renderHeaderAvatar(user, badge.cls)}
            <span class="troop-user-name">${escapeHtml(displayName)}</span>
            <span class="troop-role-badge ${badge.cls}">${escapeHtml(badge.label)}</span>
            ${demoPill}
            <span class="troop-caret" aria-hidden="true">▾</span>
          </button>
          <div class="troop-account-menu" id="troopAccountMenu" role="menu">
            <div class="troop-account-menu-head">
              ${renderHeaderAvatar(user, badge.cls, 'width:36px;height:36px;font-size:0.85rem;')}
              <div style="min-width:0;">
                <div class="troop-account-menu-name">${escapeHtml(displayName)}</div>
                <div class="troop-account-menu-sub">${escapeHtml(user.userId ? `@${user.userId} • ${authMethodLabel}` : authMethodLabel)}</div>
              </div>
            </div>
            <div class="troop-account-menu-badges">
              <span class="troop-role-badge ${badge.cls}">${escapeHtml(badge.label)}</span>
              ${demoPill}
            </div>
            ${adminPreviewSectionHtml}
            <a href="/#profileSection" class="troop-account-action-btn">👤 My Profile</a>
            <a href="/notifications" class="troop-account-action-btn">🔔 Alerts &amp; App Setup</a>
            <button type="button" class="troop-logout-btn" id="troopLogoutBtn">Log Out / Switch Account</button>
          </div>
        </div>
      </div>
    `;

    const userSubtitle = user.userId ? `@${user.userId} • ${authMethodLabel}` : authMethodLabel;
    const mobileNav = document.createElement('dialog');
    mobileNav.id = 'troopMobileNav';
    mobileNav.className = 'troop-mobile-nav troop-nav-drawer';
    mobileNav.setAttribute('aria-label', 'Navigation menu');
    mobileNav.innerHTML = `
      <div class="troop-nav-drawer-scroller">
        <nav class="troop-nav-drawer-sheet" aria-label="Primary navigation">
          <div class="troop-nav-drawer-head">
            <a href="/" class="troop-auth-brand">🦉 <span>${escapeHtml(brandName)}</span></a>
            <button type="button" class="troop-nav-drawer-close" id="troopDrawerCloseBtn" aria-label="Close navigation menu" autofocus>
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" aria-hidden="true">
                <line x1="18" y1="6" x2="6" y2="18"/>
                <line x1="6" y1="6" x2="18" y2="18"/>
              </svg>
            </button>
          </div>
          <div class="troop-nav-drawer-account">
            <button type="button" class="troop-nav-drawer-account-toggle" id="troopDrawerAccountToggle" aria-expanded="false" aria-controls="troopDrawerAccountPanel">
              ${renderHeaderAvatar(user, badge.cls)}
              <span class="troop-nav-drawer-user-meta">
                <span class="troop-nav-drawer-user-name">${escapeHtml(displayName)}</span>
                <span class="troop-nav-drawer-user-role">${escapeHtml(userSubtitle)}</span>
              </span>
              <span class="troop-nav-drawer-account-chevron" aria-hidden="true">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                  <polyline points="6 9 12 15 18 9"/>
                </svg>
              </span>
            </button>
            <div class="troop-nav-drawer-account-panel" id="troopDrawerAccountPanel" hidden>
              <div class="troop-nav-drawer-account-badges">
                <span class="troop-role-badge ${badge.cls}">${escapeHtml(badge.label)}</span>
                ${demoPill}
              </div>
              ${adminPreviewSectionHtml}
              <a href="/#profileSection" class="troop-account-action-btn">👤 My Profile</a>
              <a href="/notifications" class="troop-account-action-btn">🔔 Alerts &amp; App Setup</a>
              <button type="button" class="troop-logout-btn" id="troopDrawerLogoutBtn">Log Out / Switch Account</button>
            </div>
          </div>
          <div class="troop-nav-drawer-links">${drawerNavHtml}</div>
        </nav>
      </div>
    `;

    const spacer = document.createElement('div');
    spacer.id = 'troopAuthBarSpacer';
    spacer.className = 'troop-auth-spacer';

    async function switchPreviewRole(role) {
      try {
        const res = await fetch('/api/auth/preview-role', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ role }),
        });
        if (res.ok) {
          clearUserLocalCaches();
          window.location.reload();
        }
      } catch (err) {
        console.warn('Preview role switch failed:', err);
      }
    }

    if (document.body) {
      document.body.insertBefore(spacer, document.body.firstChild);
      document.body.insertBefore(mobileNav, spacer);
      document.body.insertBefore(bar, mobileNav);

      const logoutBtn = document.getElementById('troopLogoutBtn');
      if (logoutBtn) logoutBtn.addEventListener('click', logout);
      const drawerLogoutBtn = document.getElementById('troopDrawerLogoutBtn');
      if (drawerLogoutBtn) drawerLogoutBtn.addEventListener('click', logout);

      const exitPreviewBtn = document.getElementById('troopExitPreviewBtn');
      if (exitPreviewBtn) {
        exitPreviewBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          switchPreviewRole('admin');
        });
      }

      [bar, mobileNav].forEach((container) => {
        container.querySelectorAll('[data-preview-role]').forEach((btn) => {
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const role = btn.getAttribute('data-preview-role');
            if (role) switchPreviewRole(role);
          });
        });
      });

      const accountBtn = document.getElementById('troopAccountBtn');
      const accountMenu = document.getElementById('troopAccountMenu');
      const hamburgerBtn = document.getElementById('troopHamburgerBtn');
      const drawerScroller = mobileNav.querySelector('.troop-nav-drawer-scroller');
      const drawerSheet = mobileNav.querySelector('.troop-nav-drawer-sheet');
      const drawerCloseBtn = mobileNav.querySelector('#troopDrawerCloseBtn');
      const drawerAccountToggle = mobileNav.querySelector('#troopDrawerAccountToggle');
      const drawerAccountPanel = mobileNav.querySelector('#troopDrawerAccountPanel');

      const setDrawerAccountExpanded = (expanded) => {
        if (drawerAccountToggle) drawerAccountToggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        if (drawerAccountPanel) drawerAccountPanel.hidden = !expanded;
      };

      if (drawerAccountToggle && drawerAccountPanel) {
        drawerAccountToggle.addEventListener('click', () => {
          const isExpanded = drawerAccountToggle.getAttribute('aria-expanded') === 'true';
          setDrawerAccountExpanded(!isExpanded);
        });
      }

      let drawerCloseTimer = null;
      let drawerHasBeenVisible = false;
      const supportsScrollInitialTarget = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('scroll-initial-target', 'nearest');
      const supportsScrollTimeline = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('animation-timeline: scroll()');
      const prefersReducedMotion = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

      const finishDrawerClose = () => {
        if (drawerCloseTimer) {
          clearTimeout(drawerCloseTimer);
          drawerCloseTimer = null;
        }
        drawerHasBeenVisible = false;
        setDrawerAccountExpanded(false);
        if (mobileNav.open && typeof mobileNav.close === 'function') {
          mobileNav.close();
        }
        mobileNav.classList.remove('open');
        if (hamburgerBtn) hamburgerBtn.setAttribute('aria-expanded', 'false');
        mobileNav.style.setProperty('--drawer-backdrop', '0');
      };

      const closeNavDrawer = ({ instant = false } = {}) => {
        if (!mobileNav.open && !mobileNav.classList.contains('open')) return;
        if (drawerCloseTimer) {
          clearTimeout(drawerCloseTimer);
          drawerCloseTimer = null;
        }
        if (instant || prefersReducedMotion || !drawerScroller || typeof drawerScroller.scrollTo !== 'function') {
          finishDrawerClose();
          return;
        }
        drawerScroller.scrollTo({ left: drawerScroller.offsetWidth, behavior: 'auto' });
        drawerCloseTimer = setTimeout(() => {
          finishDrawerClose();
        }, 420);
      };
      closeDrawerFn = closeNavDrawer;

      const openNavDrawer = async ({ expandAccount = false } = {}) => {
        if (accountMenu) accountMenu.classList.remove('open');
        if (accountBtn) accountBtn.setAttribute('aria-expanded', 'false');
        if (drawerCloseTimer) {
          clearTimeout(drawerCloseTimer);
          drawerCloseTimer = null;
        }
        setDrawerAccountExpanded(Boolean(expandAccount));
        drawerHasBeenVisible = false;
        if (!mobileNav.open && typeof mobileNav.showModal === 'function') {
          mobileNav.showModal();
        }
        mobileNav.classList.add('open');
        if (hamburgerBtn) hamburgerBtn.setAttribute('aria-expanded', 'true');
        if (drawerScroller && typeof drawerScroller.scrollTo === 'function') {
          if (!supportsScrollInitialTarget && !prefersReducedMotion) {
            drawerScroller.scrollTo({ left: drawerScroller.offsetWidth, behavior: 'instant' });
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          }
          drawerScroller.scrollTo({ left: 0, behavior: 'auto' });
        }
        if (!supportsScrollTimeline) {
          mobileNav.style.setProperty('--drawer-backdrop', '1');
        }
      };

      if (!supportsScrollTimeline && drawerScroller && drawerSheet) {
        drawerScroller.addEventListener('scroll', () => {
          const w = drawerSheet.offsetWidth || 1;
          const ratio = Math.max(0, Math.min(1, 1 - drawerScroller.scrollLeft / w));
          mobileNav.style.setProperty('--drawer-backdrop', String(ratio));
        }, { passive: true });
      }

      if (typeof IntersectionObserver === 'function' && drawerSheet) {
        const visibleThreshold = 1 / Math.max(1, window.innerWidth || 360);
        const drawerObserver = new IntersectionObserver(
          (entries) => {
            const entry = entries[entries.length - 1];
            if (!entry) return;
            if (mobileNav.open && entry.intersectionRatio >= visibleThreshold) {
              drawerHasBeenVisible = true;
            }
            if (mobileNav.open && drawerHasBeenVisible && entry.intersectionRatio < visibleThreshold) {
              finishDrawerClose();
            } else if (mobileNav.open && entry.intersectionRatio === 1 && hamburgerBtn) {
              hamburgerBtn.setAttribute('aria-expanded', 'true');
            }
          },
          { root: mobileNav, threshold: [visibleThreshold, 1] },
        );
        drawerObserver.observe(drawerSheet);
      }

      mobileNav.addEventListener('close', () => {
        drawerHasBeenVisible = false;
        setDrawerAccountExpanded(false);
        mobileNav.classList.remove('open');
        if (hamburgerBtn) hamburgerBtn.setAttribute('aria-expanded', 'false');
        mobileNav.style.setProperty('--drawer-backdrop', '0');
      });

      if (drawerCloseBtn) {
        drawerCloseBtn.addEventListener('click', () => closeNavDrawer());
      }

      mobileNav.addEventListener('click', (e) => {
        if (drawerSheet && !drawerSheet.contains(e.target)) {
          closeNavDrawer();
        }
      });

      mobileNav.addEventListener('cancel', (e) => {
        if (e.cancelable) {
          e.preventDefault();
          closeNavDrawer();
        }
      });

      mobileNav.querySelectorAll('a.troop-nav-link').forEach((lnk) => {
        lnk.addEventListener('click', () => closeNavDrawer({ instant: true }));
      });

      if (typeof window.matchMedia === 'function') {
        const wideMq = window.matchMedia('(min-width: 901px)');
        const onMqChange = (ev) => {
          if (ev.matches) closeNavDrawer({ instant: true });
        };
        if (typeof wideMq.addEventListener === 'function') wideMq.addEventListener('change', onMqChange);
        else if (typeof wideMq.addListener === 'function') wideMq.addListener(onMqChange);
      }

      const mobileDrawerMq = typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 900px)') : null;

      if (accountBtn && accountMenu) {
        accountBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (mobileDrawerMq && mobileDrawerMq.matches) {
            if (mobileNav.open && drawerAccountToggle?.getAttribute('aria-expanded') === 'true') {
              closeNavDrawer();
            } else if (mobileNav.open) {
              setDrawerAccountExpanded(true);
            } else {
              openNavDrawer({ expandAccount: true });
            }
            return;
          }
          const willOpen = !accountMenu.classList.contains('open');
          closeMenus({ instant: true });
          if (willOpen) {
            accountMenu.classList.add('open');
            accountBtn.setAttribute('aria-expanded', 'true');
          }
        });
      }

      if (hamburgerBtn) {
        hamburgerBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (mobileNav.open) closeNavDrawer();
          else openNavDrawer({ expandAccount: false });
        });
      }

      document.addEventListener('click', (e) => {
        if (!bar.contains(e.target) && !mobileNav.contains(e.target)) {
          if (accountMenu) accountMenu.classList.remove('open');
          if (accountBtn) accountBtn.setAttribute('aria-expanded', 'false');
        }
      });

      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && accountMenu?.classList.contains('open')) {
          accountMenu.classList.remove('open');
          if (accountBtn) accountBtn.setAttribute('aria-expanded', 'false');
        }
      });

      applySyncPillDOM();
      renderPendingOfflineSyncBar();
    }
  }

  const OFFLINE_QUEUE_STATUS_KEY = 'troop_offline_q_status_v1';
  const OFFLINE_QUEUE_STATUS_TTL_MS = 45000;
  let offlineQueueEnginePromise = null;
  let offlineQueueStatusCache = new Map();
  let inspectingQueuePromises = new Map();
  let syncingOfflineEvents = new Map();

  function loadOfflineQueueStatusCache() {
    try {
      const raw = sessionStorage.getItem(OFFLINE_QUEUE_STATUS_KEY);
      if (!raw) return;
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object') {
        Object.entries(obj).forEach(([k, v]) => {
          if (v && typeof v === 'object') offlineQueueStatusCache.set(k, v);
        });
      }
    } catch {}
  }
  function saveOfflineQueueStatusCache() {
    try {
      const obj = {};
      offlineQueueStatusCache.forEach((v, k) => { obj[k] = v; });
      sessionStorage.setItem(OFFLINE_QUEUE_STATUS_KEY, JSON.stringify(obj));
    } catch {}
  }
  loadOfflineQueueStatusCache();

  function ensureOfflineQueueEngine() {
    if (global.TroopCoordOfflineQueue) return Promise.resolve(global.TroopCoordOfflineQueue);
    if (offlineQueueEnginePromise) return offlineQueueEnginePromise;
    offlineQueueEnginePromise = new Promise((resolve, reject) => {
      if (typeof document === 'undefined' || !document.head) {
        offlineQueueEnginePromise = null;
        reject(new Error('Document unavailable'));
        return;
      }
      const existing = document.querySelector('script[src="/shared/coord-offline-queue.js"]');
      if (existing) {
        existing.addEventListener('load', () => resolve(global.TroopCoordOfflineQueue || null), { once: true });
        existing.addEventListener('error', () => { offlineQueueEnginePromise = null; reject(new Error('Failed to load offline queue engine')); }, { once: true });
        return;
      }
      const s = document.createElement('script');
      s.src = '/shared/coord-offline-queue.js';
      s.async = true;
      s.onload = () => resolve(global.TroopCoordOfflineQueue || null);
      s.onerror = () => { offlineQueueEnginePromise = null; reject(new Error('Failed to load offline queue engine')); };
      document.head.appendChild(s);
    });
    return offlineQueueEnginePromise;
  }

  function getCurrentQueueUserKey() {
    if (!currentUser) return '';
    return `${String(currentUser.userId || '').trim().toLowerCase()}|${String(currentUser.previewRole || '')}`;
  }

  function listPendingOfflineQueuesForUser(user) {
    if (!user?.capabilities?.canCoordinate) return [];
    const uid = String(user.userId || '').trim().toLowerCase();
    const role = String(user.previewRole || '');
    const expectedKey = uid ? `${uid}|${role}` : '';
    const nowMs = Date.now();
    const out = [];
    try {
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (!key || !key.startsWith('troop_coord_offline_queue_')) continue;
        let q = null;
        try { q = JSON.parse(localStorage.getItem(key) || 'null'); } catch { q = null; }
        if (!q || typeof q !== 'object') continue;
        if (q.expiresAt && Number(q.expiresAt) > 0 && nowMs > Number(q.expiresAt)) continue;
        if (q.userKey && expectedKey && String(q.userKey) !== expectedKey) continue;
        const count = Object.keys(q.items || {}).length;
        if (count <= 0) continue;
        const eventId = String(q.eventId || key.slice('troop_coord_offline_queue_'.length)).trim();
        if (!eventId) continue;
        out.push({
          eventId,
          title: String(q.eventTitle || `Event #${eventId}`),
          count,
          updatedAt: Number(q.updatedAt || q.firstQueuedAt || 0),
        });
      }
    } catch {}
    return out;
  }

  function getCachedQueueStatus(q) {
    const entry = offlineQueueStatusCache.get(q.eventId);
    if (!entry) return null;
    if (Number(entry.updatedAt || 0) !== Number(q.updatedAt || 0)) return null;
    if (Date.now() - Number(entry.checkedAt || 0) > OFFLINE_QUEUE_STATUS_TTL_MS) return null;
    return entry;
  }

  function checkPendingOfflineQueueStatuses(queues) {
    const userKey = getCurrentQueueUserKey();
    for (const q of queues) {
      if (getCachedQueueStatus(q)) continue;
      const inflightKey = `${q.eventId}|${q.updatedAt}`;
      if (inspectingQueuePromises.has(inflightKey) || syncingOfflineEvents.has(q.eventId)) continue;
      const p = ensureOfflineQueueEngine()
        .then((eng) => {
          if (!eng || typeof eng.inspectQueueAgainstServer !== 'function') return null;
          return eng.inspectQueueAgainstServer(q.eventId, { userKey, fetchFn: apiFetch });
        })
        .then((insp) => {
          if (!insp) return;
          if (insp.status === 'empty') {
            offlineQueueStatusCache.delete(q.eventId);
          } else {
            offlineQueueStatusCache.set(q.eventId, {
              status: insp.status,
              cleanCount: Number(insp.comparison?.cleanCount || 0),
              conflictCount: Number(insp.comparison?.conflictCount || 0),
              syncedCount: Number(insp.comparison?.syncedCount || 0),
              updatedAt: q.updatedAt,
              checkedAt: Date.now(),
            });
            if (insp.status === 'clean') {
              prewarmOfflineEventForm(q.eventId);
            }
          }
          saveOfflineQueueStatusCache();
          renderPendingOfflineSyncBar();
        })
        .catch(() => {})
        .finally(() => {
          inspectingQueuePromises.delete(inflightKey);
        });
      inspectingQueuePromises.set(inflightKey, p);
    }
  }

  async function clearAlreadySyncedOfflineEvent(eventId) {
    const id = String(eventId || '').trim();
    if (!id) return;
    try {
      const eng = await ensureOfflineQueueEngine();
      eng?.clearQueue?.(id);
      offlineQueueStatusCache.delete(id);
      saveOfflineQueueStatusCache();
      showConnectivityToast('Offline queue cleared', '✅', 2500);
      renderPendingOfflineSyncBar();
    } catch {}
  }

  async function syncOfflineEventNow(eventId, { navigateOnConflict = true } = {}) {
    const id = String(eventId || '').trim();
    if (!id || syncingOfflineEvents.has(id)) return { ok: false, status: 'busy' };
    if (isOfflineMode || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
      showConnectivityToast('Reconnect to internet to sync offline edits', '📡', 3000);
      return { ok: false, status: 'offline' };
    }
    syncingOfflineEvents.set(id, { label: '⏳ Checking…' });
    renderPendingOfflineSyncBar();
    try {
      const eng = await ensureOfflineQueueEngine();
      if (!eng || typeof eng.syncCleanQueue !== 'function') {
        throw new Error('Offline sync engine unavailable');
      }
      const res = await eng.syncCleanQueue(id, {
        userKey: getCurrentQueueUserKey(),
        fetchFn: apiFetch,
        onProgress: (i, n) => {
          syncingOfflineEvents.set(id, { label: `⏳ Syncing ${i}/${n}…` });
          renderPendingOfflineSyncBar();
        },
      });
      syncingOfflineEvents.delete(id);
      offlineQueueStatusCache.delete(id);
      if (res.status === 'conflict') {
        const q = eng.readQueue?.(id, getCurrentQueueUserKey());
        offlineQueueStatusCache.set(id, {
          status: 'conflict',
          cleanCount: Number(res.comparison?.cleanCount || 0),
          conflictCount: Number(res.comparison?.conflictCount || 0),
          syncedCount: Number(res.comparison?.syncedCount || 0),
          updatedAt: Number(q?.updatedAt || q?.firstQueuedAt || 0),
          checkedAt: Date.now(),
        });
        saveOfflineQueueStatusCache();
        renderPendingOfflineSyncBar();
        showConnectivityToast('🚨 Remote conflict detected — review required', '🚨', 3500);
        if (navigateOnConflict) {
          window.location.href = `/coordinator-mobile?id=${encodeURIComponent(id)}&sync=1`;
        }
        return res;
      }
      saveOfflineQueueStatusCache();
      renderPendingOfflineSyncBar();
      if (res.status === 'synced' || res.status === 'empty') {
        if (res.syncedCount > 0) {
          trackEvent('coordinator_driver_saved', { surface: 'offline_sync', count: Number(res.syncedCount) });
        }
        const msg = res.syncedCount > 0
          ? `Synced ${res.syncedCount} offline edit${res.syncedCount === 1 ? '' : 's'}`
          : 'Offline queue cleared';
        showConnectivityToast(msg, '✅', 3500);
      } else if (res.status === 'partial_error') {
        const firstErr = (res.errors && res.errors[0]) || 'Some edits failed to sync';
        showConnectivityToast(`Sync incomplete: ${firstErr}`, '⚠️', 4200);
      }
      return res;
    } catch (err) {
      syncingOfflineEvents.delete(id);
      renderPendingOfflineSyncBar();
      showConnectivityToast(`Could not sync: ${err?.message || err}`, '⚠️', 3800);
      return { ok: false, status: 'error', errors: [String(err?.message || err)] };
    }
  }

  function renderPendingOfflineSyncBar() {
    try {
      const existing = document.getElementById('troopPendingOfflineSyncBar');
      const path = String(window.location.pathname || '');
      const skipPage = path === '/login'
        || path === '/setup'
        || path === '/unsubscribe'
        || path === '/coordinator-mobile'
        || path.startsWith('/coordinator-mobile/');
      const offline = Boolean(isOfflineMode || (typeof navigator !== 'undefined' && navigator.onLine === false));
      const queues = (!skipPage && !offline) ? listPendingOfflineQueuesForUser(currentUser) : [];
      if (!document.body || queues.length === 0) {
        if (existing) existing.remove();
        return;
      }
      const spacer = document.getElementById('troopAuthBarSpacer');
      if (!spacer) return;
      const barEl = existing || document.createElement('div');
      barEl.id = 'troopPendingOfflineSyncBar';
      barEl.setAttribute('role', 'status');
      barEl.setAttribute('aria-live', 'polite');

      if (!existing) {
        barEl.addEventListener('click', (e) => {
          const syncBtn = e.target.closest?.('[data-sync-offline-event]');
          if (syncBtn) {
            e.preventDefault();
            const evId = syncBtn.getAttribute('data-sync-offline-event');
            if (evId) syncOfflineEventNow(evId);
            return;
          }
          const clrBtn = e.target.closest?.('[data-clear-synced-event]');
          if (clrBtn) {
            e.preventDefault();
            const evId = clrBtn.getAttribute('data-clear-synced-event');
            if (evId) clearAlreadySyncedOfflineEvent(evId);
          }
        });
      }

      // Kick off background conflict inspection for uncached/expired queues
      checkPendingOfflineQueueStatuses(queues);

      if (queues.length === 1) {
        const q = queues[0];
        const enc = encodeURIComponent(q.eventId);
        const st = getCachedQueueStatus(q);
        const syncState = syncingOfflineEvents.get(q.eventId);
        const syncBtnLabel = syncState ? escapeHtml(syncState.label) : '🚀 Sync Now';
        const dis = syncState ? ' disabled' : '';

        if (st?.status === 'conflict') {
          barEl.className = 'troop-pending-sync-bar is-conflict no-print';
          barEl.innerHTML = `
            <div>🚨 <strong>Remote conflict on ${q.count} offline edit${q.count === 1 ? '' : 's'}</strong> for <strong>${escapeHtml(q.title)}</strong> — review required.</div>
            <div class="troop-pending-sync-bar-actions">
              <a href="/coordinator-mobile?id=${enc}&sync=1" class="troop-btn troop-btn-danger troop-btn-xs">⚠️ Resolve Conflicts</a>
            </div>
          `;
        } else if (st?.status === 'already_synced') {
          barEl.className = 'troop-pending-sync-bar is-clean no-print';
          barEl.innerHTML = `
            <div>✅ <strong>Local edits for ${escapeHtml(q.title)} already match the live server.</strong></div>
            <div class="troop-pending-sync-bar-actions">
              <button type="button" class="troop-btn troop-btn-secondary troop-btn-xs" data-clear-synced-event="${enc}">✓ Clear</button>
            </div>
          `;
        } else if (st?.status === 'clean') {
          prewarmOfflineEventForm(q.eventId);
          barEl.className = 'troop-pending-sync-bar is-clean no-print';
          barEl.innerHTML = `
            <div>✅ <strong>${q.count} offline edit${q.count === 1 ? '' : 's'} for ${escapeHtml(q.title)}</strong> ready to sync (no conflicts).</div>
            <div class="troop-pending-sync-bar-actions">
              <a href="/coordinator-mobile?id=${enc}&sync=1" class="troop-btn troop-btn-secondary troop-btn-xs">Review</a>
              <button type="button" class="troop-btn troop-btn-positive troop-btn-xs" data-sync-offline-event="${enc}"${dis}>${syncBtnLabel}</button>
            </div>
          `;
        } else {
          barEl.className = 'troop-pending-sync-bar no-print';
          barEl.innerHTML = `
            <div>📡 <strong>${q.count} unsynced offline edit${q.count === 1 ? '' : 's'} for ${escapeHtml(q.title)}</strong> — checking for conflicts…</div>
            <div class="troop-pending-sync-bar-actions">
              <a href="/coordinator-mobile?id=${enc}&sync=1" class="troop-btn troop-btn-secondary troop-btn-xs">Review</a>
              <button type="button" class="troop-btn troop-btn-positive troop-btn-xs" data-sync-offline-event="${enc}"${dis}>${syncBtnLabel}</button>
            </div>
          `;
        }
      } else {
        const total = queues.reduce((sum, q) => sum + q.count, 0);
        const statuses = queues.map((q) => getCachedQueueStatus(q)?.status || 'checking');
        const hasConflict = statuses.includes('conflict');
        const allClean = statuses.every((s) => s === 'clean' || s === 'already_synced');
        barEl.className = `troop-pending-sync-bar${hasConflict ? ' is-conflict' : (allClean ? ' is-clean' : '')} no-print`;
        const links = queues.slice(0, 3).map((q) => {
          const enc = encodeURIComponent(q.eventId);
          const st = getCachedQueueStatus(q);
          const syncState = syncingOfflineEvents.get(q.eventId);
          if (st?.status === 'conflict') {
            return `<a href="/coordinator-mobile?id=${enc}&sync=1" class="troop-btn troop-btn-danger troop-btn-xs">⚠️ Resolve ${escapeHtml(q.title)} (${q.count})</a>`;
          }
          if (st?.status === 'already_synced') {
            return `<button type="button" class="troop-btn troop-btn-secondary troop-btn-xs" data-clear-synced-event="${enc}">✓ Clear ${escapeHtml(q.title)}</button>`;
          }
          const lbl = syncState ? escapeHtml(syncState.label) : `🚀 Sync ${escapeHtml(q.title)} (${q.count})`;
          const dis = syncState ? ' disabled' : '';
          return `<button type="button" class="troop-btn troop-btn-positive troop-btn-xs" data-sync-offline-event="${enc}"${dis}>${lbl}</button>`;
        }).join('');
        const headline = hasConflict
          ? `🚨 <strong>Conflicts detected across ${queues.length} events (${total} unsynced edits)</strong>`
          : (allClean
            ? `✅ <strong>${total} offline edits across ${queues.length} events</strong> ready to sync (no conflicts).`
            : `📡 <strong>${total} unsynced offline edits</strong> across <strong>${queues.length} events</strong> — checking for conflicts…`);
        barEl.innerHTML = `
          <div>${headline}</div>
          <div class="troop-pending-sync-bar-actions">${links}</div>
        `;
      }

      if (!existing) {
        spacer.insertAdjacentElement('afterend', barEl);
      }
    } catch {}
  }

  function renderBootErrorBanner(message) {
    try {
      if (!document.body || window.location.pathname === '/login') return;
      if (document.getElementById('troopAuthBootError')) return;
      const el = document.createElement('div');
      el.id = 'troopAuthBootError';
      el.className = 'troop-banner danger';
      el.setAttribute('role', 'alert');
      el.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:9999;border-radius:0;margin:0;display:flex;align-items:center;justify-content:space-between;gap:0.75rem;flex-wrap:wrap;padding:0.75rem 1rem;';
      el.innerHTML = `<span><strong>Connection Error:</strong> ${escapeHtml(message || 'Unable to reach server or load saved offline session.')}</span><div style="display:flex;gap:0.45rem;align-items:center;"><button type="button" class="troop-btn troop-btn-primary troop-btn-xs" id="troopAuthBootRetryBtn">🔄 Retry</button><a href="/login" class="troop-btn troop-btn-secondary troop-btn-xs">Sign In</a></div>`;
      document.body.insertBefore(el, document.body.firstChild);
      el.querySelector('#troopAuthBootRetryBtn')?.addEventListener('click', () => window.location.reload());
    } catch {}
  }

  async function fetchCurrentUser() {
    if (window.location.pathname === '/login') {
      return null;
    }
    try {
      const res = await fetch('/api/auth/me', { credentials: 'same-origin' });
      if (res.status === 401) {
        if (isPublicOptionalAuthPage()) {
          let hadAuthState = Boolean(readOfflineUserSnapshot());
          try {
            if (!hadAuthState && sessionStorage.getItem('troop_last_user_key')) hadAuthState = true;
          } catch {}
          if (hadAuthState) {
            clearUserLocalCaches({ preserveOfflineQueues: true });
            purgeServiceWorkerCaches();
          }
          currentUser = null;
          setOfflineUiFlag(false);
          try {
            const cfgRes = await fetch('/api/auth/config', { credentials: 'same-origin' });
            if (cfgRes && cfgRes.ok) {
              const cfg = await cfgRes.json().catch(() => null);
              if (cfg?.branding && typeof cfg.branding === 'object') {
                currentBranding = cfg.branding;
                if (currentBranding.displayName && document.title) {
                  document.title = document.title
                    .replace(/Troop 402(?: Carpool)?/g, currentBranding.displayName)
                    .replace(/Troop App/g, currentBranding.displayName);
                }
              }
            }
          } catch {}
          renderPublicAuthBar();
          return null;
        }
        clearUserLocalCaches({ preserveOfflineQueues: true });
        purgeServiceWorkerCaches();
        redirectToLogin();
        return null;
      }
      if (!res.ok) {
        if (res.status >= 500) {
          throw new Error(`Auth endpoint HTTP ${res.status}`);
        }
        renderBootErrorBanner(`Unable to verify session (HTTP ${res.status}).`);
        return null;
      }
      const data = await res.json();
      setOfflineUiFlag(false);
      currentUser = data.user || null;
      pruneForeignOfflineQueues(currentUser);
      try {
        if (currentUser) {
          const uid = String(currentUser.userId || currentUser.memberId || currentUser.name || '').toLowerCase();
          const role = String(currentUser.previewRole || '');
          sessionStorage.setItem('troop_last_user_key', uid ? `${uid}|${role}` : '');
        }
      } catch {}
      if (data.clientConfig && typeof data.clientConfig === 'object') {
        const rawMins = Number(data.clientConfig.autoRefreshMinutes);
        if (Number.isFinite(rawMins)) {
          currentClientConfig.autoRefreshMinutes = Math.min(120, Math.max(0, Math.round(rawMins)));
        }
        if (data.clientConfig.cachePolicy && typeof window.TroopEventCache?.applyPolicy === 'function') {
          window.TroopEventCache.applyPolicy(data.clientConfig.cachePolicy);
        }
        if (data.clientConfig.analytics && typeof data.clientConfig.analytics === 'object') {
          currentClientConfig.analytics = data.clientConfig.analytics;
        }
      }
      if (data.branding && typeof data.branding === 'object') {
        currentBranding = data.branding;
        if (currentBranding.displayName && document.title) {
          document.title = document.title
            .replace(/Troop 402(?: Carpool)?/g, currentBranding.displayName)
            .replace(/Troop App/g, currentBranding.displayName);
        }
      }
      writeOfflineUserSnapshot(currentUser, currentBranding, currentClientConfig);
      initAnalyticsIfEnabled(currentClientConfig.analytics, currentUser);
      if (currentUser?.photoThumbUrl) precachePhotos([currentUser.photoThumbUrl]);
      precacheOfflineShells();
      renderAuthBar(currentUser);
      return currentUser;
    } catch {
      const offlineSnap = readOfflineUserSnapshot();
      if (offlineSnap?.user) {
        setOfflineUiFlag(true);
        currentUser = offlineSnap.user;
        if (offlineSnap.branding && typeof offlineSnap.branding === 'object') {
          currentBranding = offlineSnap.branding;
        }
        if (offlineSnap.clientConfig && typeof offlineSnap.clientConfig === 'object') {
          currentClientConfig = { ...currentClientConfig, ...offlineSnap.clientConfig };
          if (offlineSnap.clientConfig.cachePolicy && typeof window.TroopEventCache?.applyPolicy === 'function') {
            window.TroopEventCache.applyPolicy(offlineSnap.clientConfig.cachePolicy);
          }
        }
        try {
          const uid = String(currentUser.userId || currentUser.memberId || currentUser.name || '').toLowerCase();
          const role = String(currentUser.previewRole || '');
          sessionStorage.setItem('troop_last_user_key', uid ? `${uid}|${role}` : '');
        } catch {}
        renderAuthBar(currentUser);
        setSyncState('offline', OFFLINE_PILL_LABEL);
        return currentUser;
      }
      if (isPublicOptionalAuthPage()) {
        setOfflineUiFlag(true);
        currentUser = null;
        renderPublicAuthBar();
        return null;
      }
      renderBootErrorBanner('Unable to reach server and no offline session is saved on this device.');
      return null;
    }
  }

  function ready() {
    if (!readyPromise) {
      readyPromise = fetchCurrentUser();
    }
    return readyPromise;
  }

  function markOffline(reason = '') {
    const changed = !isOfflineMode;
    setOfflineUiFlag(true);
    setSyncState('offline', OFFLINE_PILL_LABEL);
    renderPendingOfflineSyncBar();
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      clearReconnectRetryTimer();
    } else {
      scheduleReconnectProbes({ reset: false });
    }
    if (changed) {
      try {
        if (typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent('troop:connectivity', { detail: { online: false, reason } }));
        }
      } catch {}
    }
  }

  function markOnline({ manualCheck = false } = {}) {
    clearReconnectRetryTimer();
    const changed = isOfflineMode;
    setOfflineUiFlag(false);
    const pillEl = document.getElementById('troopSyncStatus');
    if (lastSyncState.state === 'offline' || pillEl?.dataset?.state === 'offline') {
      setSyncState('fresh', 'Back online', 3000);
    }
    if (currentUser?.photoThumbUrl) syncHeaderAvatarDom();
    renderPendingOfflineSyncBar();
    if (changed || manualCheck) {
      try {
        if (typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent('troop:connectivity', { detail: { online: true, manualCheck: Boolean(manualCheck) } }));
        }
      } catch {}
    }
  }

  async function probeConnectivity({ timeoutMs = 4000, manualCheck = false } = {}) {
    if (activeConnectivityProbe) return activeConnectivityProbe;
    activeConnectivityProbe = (async () => {
      const ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch {} }, Math.max(1000, Number(timeoutMs) || 4000)) : null;
      try {
        const res = await fetch(`/api/health?_probe=${Date.now()}`, {
          method: 'GET',
          cache: 'no-store',
          credentials: 'same-origin',
          signal: ctrl ? ctrl.signal : undefined,
        });
        if (res && res.ok) {
          markOnline({ manualCheck });
          return { online: true };
        }
        markOffline('probe_non_ok');
        return { online: false };
      } catch {
        markOffline('probe_failed');
        return { online: false };
      } finally {
        if (timer) clearTimeout(timer);
        activeConnectivityProbe = null;
      }
    })();
    return activeConnectivityProbe;
  }

  async function apiFetch(url, options = {}) {
    const startMs = Date.now();
    const method = String(options?.method || 'GET').toUpperCase();
    const cleanTarget = sanitizeClientRoute(url);
    const isMutation = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
    let res;
    try {
      res = await fetch(url, {
        ...options,
        credentials: 'same-origin',
      });
    } catch (err) {
      recordBreadcrumb({ kind: 'api', method, target: cleanTarget, status: 0, durationMs: Date.now() - startMs, note: 'network_error' });
      if (isMutation && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
        reportClientError({
          level: 'error',
          category: 'api_network_failure',
          method,
          route: cleanTarget,
          statusCode: 0,
          message: err?.message || `Network error calling ${method} ${cleanTarget}`,
        });
      }
      markOffline('network_error');
      throw err;
    }
    recordBreadcrumb({ kind: 'api', method, target: cleanTarget, status: res.status, durationMs: Date.now() - startMs });
    if (res.status >= 500 && !cleanTarget.includes('/api/telemetry/client-errors')) {
      reportClientError({
        level: 'error',
        category: 'api_failure',
        method,
        route: cleanTarget,
        statusCode: res.status,
        message: `${method} ${cleanTarget} returned HTTP ${res.status}`,
      });
    }
    if (res.status === 401) {
      clearUserLocalCaches({ preserveOfflineQueues: true });
      purgeServiceWorkerCaches();
      redirectToLogin();
      throw new Error('Authentication required.');
    }
    return res;
  }

  let tooltipListenersBound = false;
  let lastPointerType = 'mouse';

  function closeAllInfoTooltips(exceptWrap = null) {
    document.querySelectorAll('.troop-info-wrap.troop-tip-open').forEach((wrap) => {
      if (exceptWrap && wrap === exceptWrap) return;
      wrap.classList.remove('troop-tip-open', 'troop-tip-pinned');
      const tip = wrap.querySelector('.troop-tooltip');
      const btn = wrap.querySelector('.troop-info-btn');
      if (tip) tip.classList.remove('open');
      if (btn) btn.setAttribute('aria-expanded', 'false');
    });
  }

  function positionInfoTooltip(wrap, tip) {
    if (!wrap || !tip) return;
    const anchor = wrap.querySelector('.troop-info-btn') || wrap;
    const rect = anchor.getBoundingClientRect();
    const wrapRect = wrap.getBoundingClientRect();
    const pad = 12;
    const vw = window.innerWidth || document.documentElement.clientWidth || 360;
    const vh = window.innerHeight || document.documentElement.clientHeight || 640;

    tip.style.left = '0px';
    tip.style.top = '0px';
    const tipRect = tip.getBoundingClientRect();
    const tipW = tipRect.width || 260;
    const tipH = tipRect.height || 64;

    // Prefer centered over trigger; clamp comfortably inside viewport
    let left = rect.left + (rect.width / 2) - (tipW / 2);
    if (left + tipW > vw - pad) left = vw - pad - tipW;
    if (left < pad) left = Math.max(pad, wrapRect.left);
    left = Math.max(pad, Math.min(left, vw - pad - tipW));

    // Prefer above trigger unless colliding with fixed auth bar (~64px)
    let top = wrapRect.top - tipH - 8;
    if (top < 64) {
      const belowTop = wrapRect.bottom + 8;
      if (belowTop + tipH <= vh - pad || wrapRect.top < vh - belowTop) {
        top = belowTop;
      } else {
        top = Math.max(pad, wrapRect.top - tipH - 8);
      }
    }

    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  }

  function initInfoTooltips(root = document) {
    if (!root || !root.querySelectorAll) return;

    if (!tooltipListenersBound) {
      tooltipListenersBound = true;
      document.addEventListener('pointerdown', (e) => {
        lastPointerType = e.pointerType || 'mouse';
        if (!e.target.closest('.troop-info-wrap') && !e.target.closest('.troop-tooltip')) {
          closeAllInfoTooltips();
        }
      }, true);
      document.addEventListener('click', (e) => {
        if (!e.target.closest('.troop-info-wrap') && !e.target.closest('.troop-tooltip')) {
          closeAllInfoTooltips();
        }
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeAllInfoTooltips();
      });
      window.addEventListener('scroll', () => {
        document.querySelectorAll('.troop-info-wrap.troop-tip-open').forEach((wrap) => {
          positionInfoTooltip(wrap, wrap.querySelector('.troop-tooltip'));
        });
      }, true);
      window.addEventListener('resize', () => {
        document.querySelectorAll('.troop-info-wrap.troop-tip-open').forEach((wrap) => {
          positionInfoTooltip(wrap, wrap.querySelector('.troop-tooltip'));
        });
      });
    }

    root.querySelectorAll('.troop-info-wrap').forEach((wrap) => {
      if (wrap.getAttribute('data-troop-tip-bound') === '1') return;
      const btn = wrap.querySelector('.troop-info-btn');
      const tip = wrap.querySelector('.troop-tooltip');
      if (!btn || !tip) return;
      wrap.setAttribute('data-troop-tip-bound', '1');

      const labelEl = wrap.querySelector('.troop-info-label');
      let closeTimer = null;

      const cancelClose = () => {
        if (closeTimer) {
          clearTimeout(closeTimer);
          closeTimer = null;
        }
      };

      const openTip = ({ pinned = false } = {}) => {
        cancelClose();
        closeAllInfoTooltips(wrap);
        wrap.classList.add('troop-tip-open');
        if (pinned) wrap.classList.add('troop-tip-pinned');
        tip.classList.add('open');
        btn.setAttribute('aria-expanded', 'true');
        positionInfoTooltip(wrap, tip);
      };

      const closeTip = () => {
        cancelClose();
        wrap.classList.remove('troop-tip-open', 'troop-tip-pinned');
        tip.classList.remove('open');
        btn.setAttribute('aria-expanded', 'false');
      };

      const scheduleClose = () => {
        cancelClose();
        if (wrap.classList.contains('troop-tip-pinned')) return;
        closeTimer = setTimeout(() => {
          closeTip();
        }, 130);
      };

      wrap.addEventListener('mouseenter', () => {
        if (lastPointerType === 'touch') return;
        openTip({ pinned: wrap.classList.contains('troop-tip-pinned') });
      });
      wrap.addEventListener('mouseleave', scheduleClose);
      tip.addEventListener('mouseenter', cancelClose);
      tip.addEventListener('mouseleave', scheduleClose);

      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (wrap.classList.contains('troop-tip-open') && wrap.classList.contains('troop-tip-pinned')) {
          closeTip();
        } else {
          openTip({ pinned: true });
        }
      });

      btn.addEventListener('focus', () => {
        openTip({ pinned: wrap.classList.contains('troop-tip-pinned') });
      });
      btn.addEventListener('blur', () => {
        scheduleClose();
      });

      if (labelEl && labelEl.getAttribute('data-keep-label-click') !== '1') {
        labelEl.addEventListener('click', (e) => {
          const isTouchUI = lastPointerType === 'touch'
            || (window.matchMedia && window.matchMedia('(hover: none), (pointer: coarse)').matches);
          if (!isTouchUI) return;
          e.preventDefault();
          e.stopPropagation();
          if (wrap.classList.contains('troop-tip-open') && wrap.classList.contains('troop-tip-pinned')) {
            closeTip();
          } else {
            openTip({ pinned: true });
          }
        });
      }
    });
  }

  function registerAutoRefresh(options = {}) {
    if (activeAutoRefreshCtrl && typeof activeAutoRefreshCtrl.cleanup === 'function') {
      activeAutoRefreshCtrl.cleanup();
      activeAutoRefreshCtrl = null;
    }

    const label = options.label || 'Checking…';
    const refresh = options.refresh;
    const isBusy = typeof options.isBusy === 'function' ? options.isBusy : null;
    const intervalCheckMs = Math.max(15000, Number(options.intervalCheckMs) || 60000);

    let lastFreshAt = Date.now();
    let lastAttemptAt = 0;
    let inFlight = false;

    const isUserInteracting = () => {
      try {
        if (document.querySelector('.troop-modal-backdrop.open')) return true;
        const el = document.activeElement;
        if (el && el !== document.body) {
          const tag = String(el.tagName || '').toUpperCase();
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable) {
            return true;
          }
        }
      } catch {}
      return false;
    };

    const triggerRefresh = async ({ reason = 'auto', force = false } = {}) => {
      if (inFlight || typeof refresh !== 'function') return false;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
      if (!force) {
        const isRecoveringError = Boolean(lastSyncState && lastSyncState.state === 'error');
        const mins = Number(currentClientConfig?.autoRefreshMinutes ?? 5);
        if (!isRecoveringError && (!Number.isFinite(mins) || mins <= 0)) return false;
        const now = Date.now();
        if (!isRecoveringError && now - lastFreshAt < mins * 60 * 1000) return false;
        if (now - lastAttemptAt < 2500) return false;
        if (isUserInteracting()) return false;
      }
      if (isBusy && isBusy()) return false;

      inFlight = true;
      lastAttemptAt = Date.now();
      try {
        const result = await trackSync(label, () => refresh({ reason, silent: !force }));
        lastFreshAt = Date.now();
        return result;
      } catch (err) {
        console.warn('[AutoRefresh] Background check failed:', err?.message || err);
        return false;
      } finally {
        inFlight = false;
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        triggerRefresh({ reason: 'visibility' });
      }
    };
    const onPageShow = (e) => {
      if (e.persisted) {
        triggerRefresh({ reason: 'pageshow' });
      }
    };
    const onFocus = () => {
      triggerRefresh({ reason: 'focus' });
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('focus', onFocus);
    const intervalId = setInterval(() => {
      if (document.visibilityState === 'visible') {
        triggerRefresh({ reason: 'interval' });
      }
    }, intervalCheckMs);

    const cleanup = () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('focus', onFocus);
      clearInterval(intervalId);
    };

    activeAutoRefreshCtrl = {
      markFresh: () => { lastFreshAt = Date.now(); },
      trigger: () => triggerRefresh({ reason: 'manual', force: true }),
      cleanup,
    };
    applySyncPillDOM();

    return {
      markFresh: activeAutoRefreshCtrl.markFresh,
      trigger: activeAutoRefreshCtrl.trigger,
    };
  }

  let deferredInstallPrompt = null;
  if (typeof window !== 'undefined') {
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredInstallPrompt = e;
      window.dispatchEvent(new CustomEvent('troop-install-available'));
    });
  }

  let swControllerListenerBound = false;
  function registerServiceWorkerSafe() {
    try {
      if (window.isSecureContext && 'serviceWorker' in navigator) {
        if (!swControllerListenerBound && typeof navigator.serviceWorker.addEventListener === 'function') {
          swControllerListenerBound = true;
          navigator.serviceWorker.addEventListener('controllerchange', () => {
            try { sessionStorage.removeItem(SW_SHELLS_WARMED_KEY); } catch {}
            precacheOfflineShells({ force: true });
          });
        }
        navigator.serviceWorker.register('/sw.js').catch(() => {});
      }
    } catch {}
  }

  function maybeShowPwaPromptToast() {
    try {
      const p = window.location.pathname || '';
      if (p === '/login' || p === '/notifications' || p === '/unsubscribe' || p === '/setup' || p === '/driver') return;
      if (!window.isSecureContext) return;
      const perm = 'Notification' in window ? Notification.permission : 'unsupported';
      if (perm === 'granted') return;
      const cooldownDays = Number(currentClientConfig?.notifPromptCooldownDays ?? 7);
      if (cooldownDays > 0) {
        const dismissedAt = Number(localStorage.getItem('troop_pwa_prompt_dismissed_at') || 0);
        if (dismissedAt && Date.now() - dismissedAt < cooldownDays * 86400000) return;
      }
      if (document.getElementById('troopPwaToast')) return;
      const toast = document.createElement('div');
      toast.id = 'troopPwaToast';
      toast.className = 'troop-pwa-toast';
      toast.setAttribute('role', 'region');
      toast.setAttribute('aria-label', 'App alerts setup');
      toast.innerHTML = `
        <span aria-hidden="true" style="font-size:1.15rem;">🔔</span>
        <div class="troop-pwa-toast-text">Get timely carpool alerts on this device.</div>
        <a href="/notifications" class="troop-btn troop-btn-primary troop-btn-xs" style="white-space:nowrap;">Show me how</a>
        <button type="button" class="troop-btn troop-btn-ghost troop-btn-xs" id="troopPwaToastClose" aria-label="Dismiss">✕</button>
      `;
      document.body.appendChild(toast);
      toast.querySelector('#troopPwaToastClose')?.addEventListener('click', () => {
        try { localStorage.setItem('troop_pwa_prompt_dismissed_at', String(Date.now())); } catch {}
        toast.remove();
      });
    } catch {}
  }

  function detectDefaultViewMode() {
    try {
      const uad = navigator && navigator.userAgentData;
      if (uad && typeof uad.mobile === 'boolean') {
        if (uad.mobile) return 'mobile';
        return (typeof window.innerWidth === 'number' && window.innerWidth > 0 && window.innerWidth < 768) ? 'mobile' : 'desktop';
      }
    } catch {}
    try {
      const ua = String(navigator?.userAgent || '');
      if (ua && !/iPad|Tablet|PlayBook|Silk/i.test(ua) && !/Macintosh/i.test(ua)) {
        if (/iPhone|iPod|Android.*Mobile|Windows Phone|IEMobile|Opera Mini|BlackBerry|BB10|CriOS|FxiOS|EdgiOS|SamsungBrowser.*Mobile|\bMobile\b/i.test(ua)) {
          return 'mobile';
        }
      }
    } catch {}
    if (typeof window.innerWidth === 'number' && window.innerWidth > 0 && window.innerWidth < 768) {
      return 'mobile';
    }
    try {
      if (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse) and (max-width: 900px)').matches) {
        return 'mobile';
      }
    } catch {}
    return 'desktop';
  }

  function setViewModePreference(mode) {
    const next = mode === 'mobile' ? 'mobile' : 'desktop';
    try {
      document.cookie = `troop_view_mode=${next}; Path=/; Max-Age=31536000; SameSite=Lax`;
    } catch {}
    try {
      localStorage.removeItem('troop_carpool_view_mode');
    } catch {}
    return next;
  }

  function getViewModePreference() {
    try {
      const qView = new URLSearchParams(window.location.search || '').get('view');
      if (qView === 'mobile' || qView === 'desktop') {
        return setViewModePreference(qView);
      }
    } catch {}
    try {
      const m = String(document.cookie || '').match(/(?:^|;\s*)troop_view_mode=(mobile|desktop)(?:\s*;|$)/i);
      if (m && m[1]) {
        return m[1].toLowerCase();
      }
    } catch {}
    return detectDefaultViewMode();
  }

  function syncHeaderAvatarDom() {
    const thumb = String(currentUser?.photoThumbUrl || '').trim();
    if (!thumb || !PHOTO_URL_RE.test(thumb)) return false;
    ['troopGlobalAuthBar', 'troopMobileNav'].forEach((rootId) => {
      const root = document.getElementById(rootId);
      if (!root) return;
      root.querySelectorAll('.troop-avatar').forEach((wrap) => {
        wrap.classList.add('has-photo');
        let img = wrap.querySelector('img');
        if (!img) {
          img = document.createElement('img');
          img.alt = '';
          img.decoding = 'async';
          img.setAttribute('referrerpolicy', 'no-referrer');
          img.addEventListener('error', () => {
            wrap.classList.remove('has-photo');
            img.remove();
          });
          wrap.insertBefore(img, wrap.firstChild);
        }
        if (img.src !== thumb) img.src = thumb;
      });
    });
    return true;
  }

  function updateUserPhoto(photoThumbUrl, photoUrl = '') {
    const thumb = String(photoThumbUrl || '').trim();
    if (!thumb || !PHOTO_URL_RE.test(thumb)) return false;
    if (!currentUser) return false;
    const full = String(photoUrl || '').trim() || thumb.replace('/Thumbnails/', '/');
    const changed = currentUser.photoThumbUrl !== thumb || currentUser.photoUrl !== full;
    currentUser.photoThumbUrl = thumb;
    currentUser.photoUrl = full;
    syncHeaderAvatarDom();
    writeOfflineUserSnapshot(currentUser, currentBranding, currentClientConfig);
    precachePhotos([thumb]);
    return changed;
  }

  try {
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('offline', () => {
        markOffline('browser_offline');
      });
      window.addEventListener('online', () => {
        if (isOfflineMode) {
          setSyncState('syncing', 'Reconnecting…');
        }
        scheduleReconnectProbes({ reset: true });
      });
      const maybeProbeReconnect = async () => {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          markOffline('navigator_offline');
          return;
        }
        if (!isOfflineMode || window.location.pathname === '/login') return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        const probe = await probeConnectivity({ timeoutMs: 3500 });
        if (probe.online && activeAutoRefreshCtrl && typeof activeAutoRefreshCtrl.trigger === 'function') {
          activeAutoRefreshCtrl.trigger();
        }
      };
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') maybeProbeReconnect();
        });
      }
      if (typeof navigator !== 'undefined' && navigator.connection && typeof navigator.connection.addEventListener === 'function') {
        navigator.connection.addEventListener('change', () => {
          if (window.location.pathname === '/login') return;
          if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            markOffline('connection_offline');
            return;
          }
          if (isOfflineMode) {
            scheduleReconnectProbes({ reset: true });
          }
        });
      }
      window.addEventListener('focus', maybeProbeReconnect);
      window.addEventListener('troop:offline-queue-changed', renderPendingOfflineSyncBar);
      window.addEventListener('troop:offline-queue-synced', renderPendingOfflineSyncBar);
      window.addEventListener('storage', (ev) => {
        if (!ev || !ev.key || ev.key.startsWith('troop_coord_offline_queue_')) {
          renderPendingOfflineSyncBar();
        }
      });
      setInterval(maybeProbeReconnect, 15000);
    }
  } catch {}

  global.TroopAuth = {
    ready,
    getUser: () => currentUser,
    isOffline: () => Boolean(isOfflineMode || (typeof navigator !== 'undefined' && navigator.onLine === false)),
    markOffline,
    markOnline,
    refreshPendingOfflineBanner: renderPendingOfflineSyncBar,
    syncOfflineEventNow,
    probeConnectivity,
    updateUserPhoto,
    precacheOfflineShells,
    precachePhotos,
    purgeServiceWorkerCaches,
    getBranding: () => currentBranding,
    getClientConfig: () => ({ ...currentClientConfig }),
    apiFetch,
    logout,
    clearUserLocalCaches,
    redirectToLogin,
    setSyncState,
    trackSync,
    registerAutoRefresh,
    getViewModePreference,
    setViewModePreference,
    initInfoTooltips,
    trackEvent,
    syncAnalyticsConfig: (analyticsCfg) => {
      if (analyticsCfg && typeof analyticsCfg === 'object') {
        currentClientConfig.analytics = analyticsCfg;
        initAnalyticsIfEnabled(analyticsCfg, currentUser);
      }
    },
    recordBreadcrumb,
    reportClientError,
    canPromptInstall: () => Boolean(deferredInstallPrompt),
    promptInstall: async () => {
      if (!deferredInstallPrompt) return false;
      deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice.catch(() => null);
      deferredInstallPrompt = null;
      if (choice?.outcome === 'accepted') {
        trackEvent('pwa_install_accepted', { page: window.location?.pathname || '/' });
      }
      return choice?.outcome === 'accepted';
    },
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      initInfoTooltips();
      registerServiceWorkerSafe();
      ready().then((u) => { if (u) maybeShowPwaPromptToast(); });
    });
  } else {
    initInfoTooltips();
    registerServiceWorkerSafe();
    ready().then((u) => { if (u) maybeShowPwaPromptToast(); });
  }
})(window);
