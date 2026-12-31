(function () {
  let nonEditMaxAgeMs = 2 * 24 * 60 * 60 * 1000; // 2 days fallback (overridden by config/cache-policy.json via /api/auth/me)
  let rosterMaxAgeMs = 14 * 24 * 60 * 60 * 1000;  // 14 days fallback (overridden by config/cache-policy.json via /api/auth/me)
  const SHARED_PREFIX = 'twh_event_carpool_';
  const SAVED_OFFLINE_KEY = 'troop_offline_saved_events_v1';
  const ROSTER_CACHE_KEY = 'troop_roster_cache_v1';
  const PHOTO_ORIGIN_RE = /^https:\/\/troopwebhost\.blob\.core\.windows\.net\//i;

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

  function readSavedOfflineEnvelope(ls) {
    if (!ls) return { userKey: '', events: {} };
    try {
      const raw = ls.getItem(SAVED_OFFLINE_KEY);
      if (!raw) return { userKey: '', events: {} };
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return { userKey: '', events: {} };
      return {
        userKey: String(parsed.userKey || ''),
        events: (parsed.events && typeof parsed.events === 'object') ? parsed.events : {},
      };
    } catch {
      return { userKey: '', events: {} };
    }
  }

  function readSavedOfflineMap(user = null) {
    const ls = safeLocalStorage();
    if (!ls) return {};
    const env = readSavedOfflineEnvelope(ls);
    const currentKey = getUserKey(user);
    if (currentKey && env.userKey && env.userKey !== currentKey) return {};
    return { ...env.events };
  }

  function writeSavedOfflineMap(map, user = null) {
    const ls = safeLocalStorage();
    if (!ls) return false;
    try {
      ls.setItem(SAVED_OFFLINE_KEY, JSON.stringify({
        userKey: getUserKey(user),
        events: (map && typeof map === 'object') ? map : {},
      }));
      return true;
    } catch {
      return false;
    }
  }

  function isSavedOffline(eventId, user = null) {
    const idStr = String(eventId || '').trim();
    if (!idStr) return null;
    const map = readSavedOfflineMap(user);
    const rec = map[idStr];
    if (!rec || typeof rec !== 'object') return null;
    return {
      saved: true,
      auto: Boolean(rec.auto),
      savedAt: Number(rec.savedAt) || 0,
      title: String(rec.title || ''),
    };
  }

  function listSavedOfflineEvents(user = null) {
    const map = readSavedOfflineMap(user);
    return Object.entries(map)
      .filter(([, rec]) => rec && typeof rec === 'object')
      .map(([eventId, rec]) => ({
        eventId,
        title: String(rec.title || `Event #${eventId}`),
        auto: Boolean(rec.auto),
        savedAt: Number(rec.savedAt) || 0,
      }))
      .sort((a, b) => b.savedAt - a.savedAt);
  }

  function markSavedOffline(eventId, { title = '', auto = false, user = null } = {}) {
    const idStr = String(eventId || '').trim();
    if (!idStr) return false;
    const map = readSavedOfflineMap(user);
    const existing = map[idStr];
    // Never downgrade an explicit manual save to an auto save
    const nextAuto = (existing && existing.auto === false) ? false : Boolean(auto);
    const nextTitle = String(title || existing?.title || '').trim();
    map[idStr] = {
      title: nextTitle,
      auto: nextAuto,
      savedAt: Date.now(),
    };
    return writeSavedOfflineMap(map, user);
  }

  function unmarkSavedOffline(eventId, user = null) {
    const idStr = String(eventId || '').trim();
    if (!idStr) return false;
    const map = readSavedOfflineMap(user);
    if (!Object.prototype.hasOwnProperty.call(map, idStr)) return true;
    delete map[idStr];
    return writeSavedOfflineMap(map, user);
  }

  function collectEventPhotoUrls(data) {
    const out = [];
    const seen = new Set();
    const push = (raw) => {
      const u = String(raw || '').trim();
      if (!u || seen.has(u) || !PHOTO_ORIGIN_RE.test(u)) return;
      seen.add(u);
      out.push(u);
    };
    const visitList = (list) => {
      if (!Array.isArray(list)) return;
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        push(item.photoThumbUrl);
        if (Array.isArray(item.relatedAdults)) {
          for (const p of item.relatedAdults) push(p?.photoThumbUrl);
        }
      }
    };
    visitList(data?.drivers);
    visitList(data?.adults);
    visitList(data?.scouts);
    return out;
  }

  async function ensureRosterCachedForOffline(user = null, { fetchFn = null } = {}) {
    const ls = safeLocalStorage();
    if (!ls) return false;
    try {
      const activeUser = user || (typeof window !== 'undefined' && window.TroopAuth?.getUser ? window.TroopAuth.getUser() : null);
      const rosterUserKey = String(activeUser?.userId || activeUser?.name || getUserKey(user).split('|')[0] || '').toLowerCase();
      const collectRosterPhotos = (data) => {
        const urls = [];
        const seen = new Set();
        const push = (raw) => {
          const u = String(raw || '').trim();
          if (!u || seen.has(u) || !PHOTO_ORIGIN_RE.test(u)) return;
          seen.add(u);
          urls.push(u);
        };
        for (const m of (data?.members || [])) {
          push(m?.photoThumbUrl);
          if (Array.isArray(m?.relatedAdults)) {
            for (const p of m.relatedAdults) push(p?.photoThumbUrl);
          }
        }
        return urls;
      };
      const raw = ls.getItem(ROSTER_CACHE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        const savedMs = parsed?.savedAt ? Date.parse(parsed.savedAt) : 0;
        const fresh = Number.isFinite(savedMs) && savedMs > 0 && (Date.now() - savedMs < rosterMaxAgeMs);
        const keyOk = !rosterUserKey || parsed?.userKey === rosterUserKey || String(parsed?.userKey || '').split('|')[0] === rosterUserKey;
        if (parsed?.data && Array.isArray(parsed.data.members) && keyOk && fresh) {
          if (parsed.userKey !== rosterUserKey && rosterUserKey) {
            parsed.userKey = rosterUserKey;
            try { ls.setItem(ROSTER_CACHE_KEY, JSON.stringify(parsed)); } catch {}
          }
          const photoUrls = collectRosterPhotos(parsed.data);
          if (photoUrls.length > 0 && typeof window !== 'undefined' && window.TroopAuth?.precachePhotos) {
            window.TroopAuth.precachePhotos(photoUrls);
          }
          return true;
        }
      }
      const doFetch = fetchFn
        || (typeof window !== 'undefined' && window.TroopAuth && typeof window.TroopAuth.apiFetch === 'function'
          ? (u, opts) => window.TroopAuth.apiFetch(u, opts)
          : (u, opts) => fetch(u, { ...opts, credentials: 'same-origin' }));
      const res = await doFetch('/api/roster', {});
      if (!res || !res.ok) return false;
      const data = await res.json();
      if (!data || !Array.isArray(data.members)) return false;
      ls.setItem(ROSTER_CACHE_KEY, JSON.stringify({
        userKey: rosterUserKey,
        savedAt: new Date().toISOString(),
        etag: res.headers?.get?.('ETag') || '',
        data,
      }));
      const photoUrls = collectRosterPhotos(data);
      if (photoUrls.length > 0 && typeof window !== 'undefined' && window.TroopAuth?.precachePhotos) {
        window.TroopAuth.precachePhotos(photoUrls);
      }
      return true;
    } catch {
      return false;
    }
  }

  function evictOldestEventCaches(ls, protectKey) {
    try {
      const protectedIds = new Set(Object.keys(readSavedOfflineEnvelope(ls).events || {}));
      const entries = [];
      const prefixes = [SHARED_PREFIX, ...LEGACY_PREFIXES];
      for (let i = 0; i < ls.length; i += 1) {
        const k = ls.key(i);
        if (!k || k === protectKey) continue;
        const matchPrefix = prefixes.find((p) => k.startsWith(p));
        if (!matchPrefix) continue;
        const evId = k.slice(matchPrefix.length);
        if (evId && protectedIds.has(evId)) continue;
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
      const savedOffline = Boolean(isSavedOffline(eventId, user));
      const offlineNow = (typeof navigator !== 'undefined' && navigator.onLine === false)
        || Boolean(typeof window !== 'undefined' && window.TroopAuth && typeof window.TroopAuth.isOffline === 'function' && window.TroopAuth.isOffline());
      const ageExpired = (savedOffline || offlineNow) ? false : (Number.isFinite(maxAgeMs) ? ageMs >= maxAgeMs : false);
      const isExpired = ageExpired || (requireDetails && !hasDetails);
      return {
        data: parsed.data,
        meta: parsed.meta || parsed.data.meta || null,
        savedAt,
        etag: typeof parsed.etag === 'string' ? parsed.etag : '',
        hasDetails,
        savedOffline,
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

  async function saveEventForOffline(eventId, { title = '', auto = false, user = null, includeRoster = true, forceRefresh = false, fetchFn = null } = {}) {
    const idStr = String(eventId || '').trim();
    if (!idStr) return { ok: false, error: 'Missing event ID' };

    const existing = readEvent(idStr, { requireDetails: true, user });
    let data = existing?.data || null;
    if (!existing || existing.isExpired || forceRefresh) {
      const fetched = await fetchEvent(idStr, {
        forceRefresh,
        includeDetails: true,
        cachedEntry: existing,
        fetchFn,
        user,
      });
      data = fetched?.data || data;
    }

    const resolvedTitle = String(title || data?.meta?.title || existing?.meta?.title || `Event #${idStr}`).trim();
    markSavedOffline(idStr, { title: resolvedTitle, auto, user });

    if (includeRoster) {
      await ensureRosterCachedForOffline(user, { fetchFn }).catch(() => false);
    }

    const photoUrls = collectEventPhotoUrls(data);
    try {
      if (typeof window !== 'undefined' && window.TroopAuth) {
        if (typeof window.TroopAuth.precacheOfflineShells === 'function') {
          window.TroopAuth.precacheOfflineShells();
        }
        if (photoUrls.length > 0 && typeof window.TroopAuth.precachePhotos === 'function') {
          window.TroopAuth.precachePhotos(photoUrls);
        }
      }
    } catch {}

    try {
      if (typeof window !== 'undefined' && window.TroopAuth?.trackEvent && !auto) {
        window.TroopAuth.trackEvent('offline_event_saved', { event_id: idStr });
      }
    } catch {}

    return { ok: true, eventId: idStr, title: resolvedTitle, photoCount: photoUrls.length };
  }

  async function refreshSavedOfflineEvents({ user = null, maxEvents = 3, minAgeMs = 10 * 60 * 1000, fetchFn = null } = {}) {
    const offlineNow = (typeof navigator !== 'undefined' && navigator.onLine === false)
      || Boolean(typeof window !== 'undefined' && window.TroopAuth && typeof window.TroopAuth.isOffline === 'function' && window.TroopAuth.isOffline());
    if (offlineNow) return { ok: true, refreshed: 0, skipped: true };

    const savedList = listSavedOfflineEvents(user).slice(0, Math.max(1, Number(maxEvents) || 3));
    let refreshed = 0;
    for (const ev of savedList) {
      const cached = readEvent(ev.eventId, { requireDetails: true, user });
      if (cached && cached.savedAt > 0 && (Date.now() - cached.savedAt < minAgeMs)) {
        continue;
      }
      try {
        const res = await fetchEvent(ev.eventId, {
          forceRefresh: false,
          includeDetails: true,
          cachedEntry: cached,
          fetchFn,
          user,
        });
        const nextTitle = res?.data?.meta?.title || ev.title || '';
        markSavedOffline(ev.eventId, { title: nextTitle, auto: ev.auto, user });
        if (!res?.notModified && res?.data) {
          const urls = collectEventPhotoUrls(res.data);
          if (urls.length > 0 && typeof window !== 'undefined' && window.TroopAuth?.precachePhotos) {
            window.TroopAuth.precachePhotos(urls);
          }
        }
        refreshed += 1;
      } catch {}
    }
    return { ok: true, refreshed, total: savedList.length };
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
      isSavedOffline,
      listSavedOfflineEvents,
      markSavedOffline,
      unmarkSavedOffline,
      collectEventPhotoUrls,
      saveEventForOffline,
      refreshSavedOfflineEvents,
    };
  }
})();
