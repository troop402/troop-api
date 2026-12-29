(function () {
  let nonEditMaxAgeMs = 2 * 24 * 60 * 60 * 1000; // 2 days fallback (overridden by config/cache-policy.json via /api/auth/me)
  let rosterMaxAgeMs = 14 * 24 * 60 * 60 * 1000;  // 14 days fallback (overridden by config/cache-policy.json via /api/auth/me)
  const SHARED_PREFIX = 'twh_event_carpool_';

  function applyPolicy(policy) {
    if (!policy || typeof policy !== 'object') return;
    const ne = Number(policy.nonEditMaxAgeMs);
    const rs = Number(policy.rosterMaxAgeMs);
    if (Number.isFinite(ne) && ne > 0) nonEditMaxAgeMs = ne;
    if (Number.isFinite(rs) && rs > 0) rosterMaxAgeMs = rs;
    if (typeof window !== 'undefined' && window.TroopEventCache) {
      window.TroopEventCache.NON_EDIT_MAX_AGE_MS = nonEditMaxAgeMs;
      window.TroopEventCache.ROSTER_MAX_AGE_MS = rosterMaxAgeMs;
    }
  }
  const LEGACY_PREFIXES = ['twh_coord_carpool_', 'twh_coord_mobile_cache_'];
  const LAST_USER_KEY_STORAGE = 'troop_last_user_key';

  function safeLocalStorage() {
    try {
      return (typeof localStorage !== 'undefined' && localStorage) ? localStorage : null;
    } catch {
      return null;
    }
  }

  function safeSessionStorage() {
    try {
      return (typeof sessionStorage !== 'undefined' && sessionStorage) ? sessionStorage : null;
    } catch {
      return null;
    }
  }

  function computeUserKey(user) {
    if (!user || typeof user !== 'object') return '';
    const uid = String(user.userId || user.memberId || user.name || '').toLowerCase();
    const role = String(user.previewRole || '');
    return uid ? `${uid}|${role}` : '';
  }

  function getUserKey(user = null) {
    if (user) return computeUserKey(user);
    try {
      const authUser = (typeof window !== 'undefined' && window.TroopAuth && typeof window.TroopAuth.getUser === 'function')
        ? window.TroopAuth.getUser()
        : null;
      const key = computeUserKey(authUser);
      if (key) return key;
    } catch {}
    const ss = safeSessionStorage();
    if (!ss) return '';
    try {
      return String(ss.getItem(LAST_USER_KEY_STORAGE) || '');
    } catch {
      return '';
    }
  }

  function getEventKey(eventId) {
    return `${SHARED_PREFIX}${String(eventId || '').trim()}`;
  }

  function cleanupLegacyEventKeys(eventId) {
    const ls = safeLocalStorage();
    if (!ls || !eventId) return;
    const idStr = String(eventId).trim();
    for (const prefix of LEGACY_PREFIXES) {
      try { ls.removeItem(`${prefix}${idStr}`); } catch {}
    }
  }

  function evictOldestEventCaches(ls, protectKey) {
    try {
      const entries = [];
      const prefixes = [SHARED_PREFIX, ...LEGACY_PREFIXES];
      for (let i = 0; i < ls.length; i += 1) {
        const k = ls.key(i);
        if (!k || k === protectKey) continue;
        if (!prefixes.some((p) => k.startsWith(p))) continue;
        let ts = 0;
        try {
          ts = Number(JSON.parse(ls.getItem(k) || '{}').savedAt) || 0;
        } catch {}
        entries.push({ key: k, savedAt: ts });
      }
      entries.sort((a, b) => a.savedAt - b.savedAt);
      for (let j = 0; j < Math.min(6, entries.length); j += 1) {
        ls.removeItem(entries[j].key);
      }
    } catch {}
  }

  function readEvent(eventId, { maxAgeMs = nonEditMaxAgeMs, requireDetails = false, user = null } = {}) {
    const ls = safeLocalStorage();
    if (!ls || !eventId) return null;
    cleanupLegacyEventKeys(eventId);
    const key = getEventKey(eventId);
    try {
      const raw = ls.getItem(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.data || !Array.isArray(parsed.data.drivers)) return null;
      const currentUserKey = getUserKey(user);
      if (currentUserKey && parsed.userKey && parsed.userKey !== currentUserKey) {
        return null;
      }
      const savedAt = Number(parsed.savedAt) || 0;
      const ageMs = savedAt > 0 ? Math.max(0, Date.now() - savedAt) : Infinity;
      const hasDetails = parsed.hasDetails !== false;
      const isExpired = (Number.isFinite(maxAgeMs) ? ageMs >= maxAgeMs : false) || (requireDetails && !hasDetails);
      return {
        data: parsed.data,
        meta: parsed.meta || parsed.data.meta || null,
        savedAt,
        etag: typeof parsed.etag === 'string' ? parsed.etag : '',
        hasDetails,
        ageMs,
        isExpired,
        userKey: parsed.userKey || '',
      };
    } catch {
      return null;
    }
  }

  function writeEvent(eventId, data, { etag = '', meta = null, savedAt = Date.now(), hasDetails = true, user = null } = {}) {
    const ls = safeLocalStorage();
    if (!ls || !eventId || !data || !Array.isArray(data.drivers)) return false;
    cleanupLegacyEventKeys(eventId);
    const key = getEventKey(eventId);
    const userKey = getUserKey(user);

    let nextData = data;
    let nextHasDetails = Boolean(hasDetails);
    let nextEtag = typeof etag === 'string' ? etag : '';

    // Never downgrade a full (hasDetails: true) entry with a lite (?includeDetails=0) payload
    if (!nextHasDetails) {
      try {
        const existingRaw = ls.getItem(key);
        if (existingRaw) {
          const existing = JSON.parse(existingRaw);
          const sameScope = !userKey || !existing?.userKey || existing.userKey === userKey;
          if (sameScope && existing?.hasDetails !== false && existing?.data?.twhDetails) {
            nextData = { ...data, twhDetails: existing.data.twhDetails };
            nextHasDetails = true;
            // Clear lite ETag so next full fetch validates cleanly against full server payload
            nextEtag = '';
          }
        }
      } catch {}
    }

    const payload = JSON.stringify({
      userKey,
      savedAt: Number(savedAt) || Date.now(),
      etag: nextEtag,
      hasDetails: nextHasDetails,
      data: nextData,
      meta: meta || nextData.meta || null,
    });

    try {
      ls.setItem(key, payload);
      return true;
    } catch (e) {
      if (e && (e.name === 'QuotaExceededError' || e.code === 22)) {
        evictOldestEventCaches(ls, key);
        try {
          ls.setItem(key, payload);
          return true;
        } catch {}
      }
      return false;
    }
  }

  function touchEvent(eventId, { savedAt = Date.now(), etag = null } = {}) {
    const ls = safeLocalStorage();
    if (!ls || !eventId) return false;
    const key = getEventKey(eventId);
    try {
      const raw = ls.getItem(key);
      if (!raw) return false;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.data) return false;
      parsed.savedAt = Number(savedAt) || Date.now();
      if (typeof etag === 'string') parsed.etag = etag;
      ls.setItem(key, JSON.stringify(parsed));
      return true;
    } catch {
      return false;
    }
  }

  function removeEvent(eventId) {
    const ls = safeLocalStorage();
    if (!ls || !eventId) return;
    try { ls.removeItem(getEventKey(eventId)); } catch {}
    cleanupLegacyEventKeys(eventId);
  }

  async function fetchEvent(eventId, { forceRefresh = false, includeDetails = true, cachedEntry = null, fetchFn = null, user = null } = {}) {
    const idStr = String(eventId || '').trim();
    if (!idStr) throw new Error('Missing event ID');

    const params = [];
    if (forceRefresh) params.push('forceRefresh=true');
    if (!includeDetails) params.push('includeDetails=0');
    const url = `/api/events/${encodeURIComponent(idStr)}/carpool${params.length ? `?${params.join('&')}` : ''}`;

    const headers = {};
    const canSendEtag = Boolean(
      !forceRefresh
      && cachedEntry
      && cachedEntry.etag
      && cachedEntry.data
      && (!includeDetails || cachedEntry.hasDetails),
    );
    if (canSendEtag) {
      headers['If-None-Match'] = cachedEntry.etag;
    }

    const doFetch = fetchFn
      || (typeof window !== 'undefined' && window.TroopAuth && typeof window.TroopAuth.apiFetch === 'function'
        ? (u, opts) => window.TroopAuth.apiFetch(u, opts)
        : (u, opts) => fetch(u, { ...opts, credentials: 'same-origin' }));

    const res = await doFetch(url, { headers });
    if (res.status === 304 && cachedEntry && cachedEntry.data) {
      const now = Date.now();
      const respEtag = res.headers?.get?.('ETag') || cachedEntry.etag;
      touchEvent(idStr, { savedAt: now, etag: respEtag });
      return {
        notModified: true,
        data: cachedEntry.data,
        meta: cachedEntry.meta || cachedEntry.data.meta || null,
        etag: respEtag,
        savedAt: now,
      };
    }

    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error(errBody?.error ? `${errBody.error} (HTTP ${res.status})` : `Server returned HTTP ${res.status}`);
    }

    const data = await res.json();
    const now = Date.now();
    const etag = res.headers?.get?.('ETag') || '';
    writeEvent(idStr, data, {
      etag,
      meta: data?.meta || null,
      savedAt: now,
      hasDetails: includeDetails,
      user,
    });
    return {
      notModified: false,
      data,
      meta: data?.meta || null,
      etag,
      savedAt: now,
    };
  }

  if (typeof window !== 'undefined') {
    window.TroopEventCache = {
      NON_EDIT_MAX_AGE_MS: nonEditMaxAgeMs,
      ROSTER_MAX_AGE_MS: rosterMaxAgeMs,
      applyPolicy,
      getUserKey,
      getEventKey,
      readEvent,
      writeEvent,
      touchEvent,
      removeEvent,
      fetchEvent,
    };
  }
})();
