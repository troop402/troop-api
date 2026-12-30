/**
 * Shared Coordinator Mobile Offline Queue & Conflict Resolution Engine (Phase 2).
 *
 * Stores queued driver/rider/seat edits in localStorage keyed by event ID so a
 * coordinator can reorganize carpools without cell service and review/sync them
 * against live server state upon reconnect.
 *
 * Retention policy:
 *   Persist until the end of the day AFTER the event ends OR 14 days from the
 *   first queued edit — whichever comes first (24h fallback for already-past
 *   pinned test events).
 */
(function (global) {
  const QUEUE_PREFIX = 'troop_coord_offline_queue_';
  const MAX_QUEUE_AGE_MS = 14 * 24 * 60 * 60 * 1000;
  const PAST_EVENT_FALLBACK_MS = 24 * 60 * 60 * 1000;

  function getStorageKey(eventId) {
    return `${QUEUE_PREFIX}${String(eventId || '').trim()}`;
  }

  function toDisplayName(name) {
    if (global.TroopUtils && typeof global.TroopUtils.toDisplayName === 'function') {
      return global.TroopUtils.toDisplayName(name);
    }
    const raw = String(name || '').trim();
    if (!raw.includes(',')) return raw;
    const parts = raw.split(',').map((s) => s.trim());
    return parts.length >= 2 ? `${parts[1]} ${parts[0]}` : raw;
  }

  function normName(name) {
    return String(toDisplayName(name) || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  function normalizeDirCode(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s || s.includes('not')) return 'none';
    const hasTo = s.includes('to');
    const hasFrom = s.includes('from');
    if (hasTo && !hasFrom) return 'to';
    if (hasFrom && !hasTo) return 'from';
    return 'both';
  }

  function parseEventDateEndMs(rawDate) {
    const s = String(rawDate || '').trim();
    if (!s) return null;

    // ISO: YYYY-MM-DD (optionally with time)
    let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (m) {
      const y = Number(m[1]);
      const mo = Number(m[2]) - 1;
      const d = Number(m[3]);
      if (y >= 2000 && mo >= 0 && mo <= 11 && d >= 1 && d <= 31) {
        return new Date(y, mo, d + 1, 23, 59, 59, 999).getTime();
      }
    }

    // TWH: MM/DD/YY or MM/DD/YYYY (optionally followed by time)
    m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
    if (m) {
      const mo = Number(m[1]) - 1;
      const d = Number(m[2]);
      let y = Number(m[3]);
      if (y < 100) y += 2000;
      if (y >= 2000 && mo >= 0 && mo <= 11 && d >= 1 && d <= 31) {
        return new Date(y, mo, d + 1, 23, 59, 59, 999).getTime();
      }
    }

    const parsed = Date.parse(s);
    if (!Number.isNaN(parsed)) {
      const dt = new Date(parsed);
      return new Date(dt.getFullYear(), dt.getMonth(), dt.getDate() + 1, 23, 59, 59, 999).getTime();
    }
    return null;
  }

  function computeQueueExpiresAt(eventMeta, firstQueuedAtMs = Date.now()) {
    const baseMs = Number(firstQueuedAtMs) || Date.now();
    const max14 = baseMs + MAX_QUEUE_AGE_MS;
    const rawEnd = (eventMeta && typeof eventMeta === 'object')
      ? (eventMeta.end || eventMeta.start || '')
      : String(eventMeta || '');
    const dayAfterEnd = parseEventDateEndMs(rawEnd);
    if (dayAfterEnd === null || !Number.isFinite(dayAfterEnd)) {
      return max14;
    }
    if (dayAfterEnd > baseMs) {
      return Math.min(max14, dayAfterEnd);
    }
    // Already-past pinned test event: allow short 24h window for offline testing
    return Math.min(max14, baseMs + PAST_EVENT_FALLBACK_MS);
  }

  function extractRiderNamesFromField(arr) {
    if (!Array.isArray(arr)) return [];
    const seen = new Set();
    const out = [];
    for (const r of arr) {
      const nm = typeof r === 'string'
        ? r.trim()
        : String(r?.originalName || r?.name || r?.displayName || '').trim();
      if (!nm) continue;
      const key = normName(nm);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(nm);
    }
    return out;
  }

  function sortedNormList(names) {
    return extractRiderNamesFromField(names).map((n) => normName(n)).filter(Boolean).sort();
  }

  function getLegSeatsFromObj(obj, leg, dirCode) {
    if (dirCode === 'none') return 0;
    if (leg === 'TO') {
      if (dirCode === 'from') return 0;
      if (obj.toSeats !== undefined && obj.toSeats !== null) return Math.max(0, Number(obj.toSeats) || 0);
      if (obj.passengerSeats !== undefined && obj.passengerSeats !== null) return Math.max(0, Number(obj.passengerSeats) || 0);
      return Number(obj.seats) > 0 ? Math.max(0, (Number(obj.seats) || 0) - 1) : 0;
    }
    if (dirCode === 'to') return 0;
    if (obj.fromSeats !== undefined && obj.fromSeats !== null) return Math.max(0, Number(obj.fromSeats) || 0);
    if (obj.passengerSeats !== undefined && obj.passengerSeats !== null) return Math.max(0, Number(obj.passengerSeats) || 0);
    return Number(obj.seats) > 0 ? Math.max(0, (Number(obj.seats) || 0) - 1) : 0;
  }

  function normalizeDriverSnapshot(driverOrPayload, exists = true) {
    if (!exists || !driverOrPayload || typeof driverOrPayload !== 'object') {
      return {
        exists: false,
        dirCode: 'none',
        toSeats: 0,
        fromSeats: 0,
        toRiders: [],
        fromRiders: [],
        shortNote: '',
      };
    }
    const dirCode = normalizeDirCode(driverOrPayload.drivingToFrom);
    const dedupeNames = (list) => {
      const seen = new Set();
      const out = [];
      for (const n of list) {
        const k = normName(n);
        if (!k || seen.has(k)) continue;
        seen.add(k);
        out.push(n);
      }
      return out;
    };
    const toRiders = Array.isArray(driverOrPayload.toRiders)
      ? extractRiderNamesFromField(driverOrPayload.toRiders)
      : dedupeNames([
        ...extractRiderNamesFromField(driverOrPayload.claimedScoutsTo),
        ...extractRiderNamesFromField(driverOrPayload.claimedAdultsTo),
      ]);
    const fromRiders = Array.isArray(driverOrPayload.fromRiders)
      ? extractRiderNamesFromField(driverOrPayload.fromRiders)
      : dedupeNames([
        ...extractRiderNamesFromField(driverOrPayload.claimedScoutsFrom),
        ...extractRiderNamesFromField(driverOrPayload.claimedAdultsFrom),
      ]);
    const note = String(
      driverOrPayload.shortNote !== undefined
        ? driverOrPayload.shortNote
        : (driverOrPayload.cleanNote || ''),
    ).trim();

    return {
      exists: true,
      dirCode,
      toSeats: getLegSeatsFromObj(driverOrPayload, 'TO', dirCode),
      fromSeats: getLegSeatsFromObj(driverOrPayload, 'FROM', dirCode),
      toRiders,
      fromRiders,
      shortNote: note,
    };
  }

  function arraysEqual(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function snapshotsEqual(a, b) {
    const na = a && typeof a === 'object' ? a : normalizeDriverSnapshot(null, false);
    const nb = b && typeof b === 'object' ? b : normalizeDriverSnapshot(null, false);
    if (Boolean(na.exists) !== Boolean(nb.exists)) return false;
    if (!na.exists && !nb.exists) return true;
    if (na.dirCode !== nb.dirCode) return false;
    if (Number(na.toSeats) !== Number(nb.toSeats)) return false;
    if (Number(na.fromSeats) !== Number(nb.fromSeats)) return false;
    if (String(na.shortNote || '').trim() !== String(nb.shortNote || '').trim()) return false;
    if (!arraysEqual(sortedNormList(na.toRiders), sortedNormList(nb.toRiders))) return false;
    if (!arraysEqual(sortedNormList(na.fromRiders), sortedNormList(nb.fromRiders))) return false;
    return true;
  }

  function diffSnapshotFields(baseSnap, liveSnap) {
    const fields = [];
    const a = baseSnap && typeof baseSnap === 'object' ? baseSnap : normalizeDriverSnapshot(null, false);
    const b = liveSnap && typeof liveSnap === 'object' ? liveSnap : normalizeDriverSnapshot(null, false);
    if (Boolean(a.exists) !== Boolean(b.exists)) {
      fields.push(b.exists ? 'Driver Added' : 'Driver Removed');
      return fields;
    }
    if (a.dirCode !== b.dirCode) fields.push('Direction');
    if (Number(a.toSeats) !== Number(b.toSeats)) fields.push('TO Seats');
    if (Number(a.fromSeats) !== Number(b.fromSeats)) fields.push('FROM Seats');
    if (!arraysEqual(sortedNormList(a.toRiders), sortedNormList(b.toRiders))) fields.push('TO Riders');
    if (!arraysEqual(sortedNormList(a.fromRiders), sortedNormList(b.fromRiders))) fields.push('FROM Riders');
    if (String(a.shortNote || '').trim() !== String(b.shortNote || '').trim()) fields.push('Note');
    return fields;
  }

  function getDriverKey(d) {
    return String(d?.twhMemberId || d?.memberId || d?.driverId || d?.name || '').trim();
  }

  function findLiveDriver(drivers, item) {
    if (!Array.isArray(drivers) || !item) return null;
    const targetKey = String(item.driverKey || '').trim();
    const targetName = String(item.driverName || item.payload?.driverName || '').trim();
    const targetNorm = normName(targetName);
    return drivers.find((d) => {
      if (!d) return false;
      const dk = getDriverKey(d);
      if (targetKey && (dk === targetKey || d.twhMemberId === targetKey || d.memberId === targetKey)) {
        return true;
      }
      if (targetNorm && normName(d.name) === targetNorm) return true;
      return false;
    }) || null;
  }

  function readQueue(eventId, userKey = '', nowMs = Date.now()) {
    try {
      if (!eventId) return null;
      const key = getStorageKey(eventId);
      const raw = global.localStorage.getItem(key);
      if (!raw) return null;
      const q = JSON.parse(raw);
      if (!q || typeof q !== 'object' || !q.items || typeof q.items !== 'object') {
        global.localStorage.removeItem(key);
        return null;
      }
      if (q.expiresAt && Number(nowMs) >= Number(q.expiresAt)) {
        global.localStorage.removeItem(key);
        return null;
      }
      if (Object.keys(q.items).length === 0) {
        global.localStorage.removeItem(key);
        return null;
      }
      if (userKey && q.userKey && q.userKey !== userKey) {
        return null;
      }
      return q;
    } catch {
      return null;
    }
  }

  function pruneExpiredQueues(nowMs = Date.now()) {
    let pruned = 0;
    try {
      const toRemove = [];
      for (let i = 0; i < global.localStorage.length; i += 1) {
        const key = global.localStorage.key(i);
        if (!key || !key.startsWith(QUEUE_PREFIX)) continue;
        try {
          const q = JSON.parse(global.localStorage.getItem(key) || 'null');
          if (!q || typeof q !== 'object' || !q.items || Object.keys(q.items).length === 0) {
            toRemove.push(key);
          } else if (q.expiresAt && Number(nowMs) >= Number(q.expiresAt)) {
            toRemove.push(key);
          }
        } catch {
          toRemove.push(key);
        }
      }
      toRemove.forEach((k) => {
        global.localStorage.removeItem(k);
        pruned += 1;
      });
    } catch {}
    return pruned;
  }

  function listActiveQueues(userKey = '', nowMs = Date.now()) {
    pruneExpiredQueues(nowMs);
    const out = [];
    try {
      for (let i = 0; i < global.localStorage.length; i += 1) {
        const key = global.localStorage.key(i);
        if (!key || !key.startsWith(QUEUE_PREFIX)) continue;
        try {
          const q = JSON.parse(global.localStorage.getItem(key) || 'null');
          if (!q || !q.items) continue;
          if (userKey && q.userKey && q.userKey !== userKey) continue;
          const count = Object.keys(q.items).length;
          if (!count) continue;
          out.push({
            eventId: String(q.eventId || key.slice(QUEUE_PREFIX.length)),
            eventTitle: q.eventTitle || `Event #${q.eventId || ''}`,
            count,
            expiresAt: q.expiresAt || null,
            updatedAt: q.updatedAt || null,
          });
        } catch {}
      }
    } catch {}
    out.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
    return out;
  }

  function getQueueCount(eventId, userKey = '', nowMs = Date.now()) {
    const q = readQueue(eventId, userKey, nowMs);
    return q ? Object.keys(q.items).length : 0;
  }

  function notifyQueueChanged(eventId) {
    try {
      if (typeof global.dispatchEvent === 'function' && typeof global.CustomEvent === 'function') {
        global.dispatchEvent(new global.CustomEvent('troop:offline-queue-changed', {
          detail: { eventId: String(eventId || '') },
        }));
      }
    } catch {}
  }

  function upsertQueueItems(eventId, {
    userKey = '',
    eventMeta = null,
    entries = [],
    nowMs = Date.now(),
  } = {}) {
    if (!eventId || !Array.isArray(entries) || entries.length === 0) return null;
    const key = getStorageKey(eventId);
    const existing = readQueue(eventId, userKey, nowMs);
    const firstQueuedAt = existing?.firstQueuedAt ? Number(existing.firstQueuedAt) : Number(nowMs);
    const eventEnd = (eventMeta && (eventMeta.end || eventMeta.start)) || existing?.eventEnd || '';
    const q = existing ? { ...existing, items: { ...existing.items } } : {
      version: 1,
      eventId: String(eventId),
      userKey: String(userKey || ''),
      eventTitle: eventMeta?.title || `Event #${eventId}`,
      eventEnd,
      firstQueuedAt,
      updatedAt: Number(nowMs),
      expiresAt: computeQueueExpiresAt(eventMeta || { end: eventEnd }, firstQueuedAt),
      items: {},
    };
    if (eventMeta?.title) q.eventTitle = eventMeta.title;
    if (eventEnd) q.eventEnd = eventEnd;
    q.updatedAt = Number(nowMs);
    q.expiresAt = computeQueueExpiresAt(eventMeta || { end: q.eventEnd }, q.firstQueuedAt);

    for (const entry of entries) {
      if (!entry || !entry.driverKey || !entry.payload) continue;
      const dKey = String(entry.driverKey);
      const prevItem = q.items[dKey];
      // Preserve the original pre-offline baseSnapshot across repeated local edits!
      const baseSnapshot = prevItem
        ? prevItem.baseSnapshot
        : (entry.baseSnapshot || normalizeDriverSnapshot(null, false));
      const isNewDriver = prevItem ? Boolean(prevItem.isNewDriver) : Boolean(entry.isNewDriver);
      q.items[dKey] = {
        driverKey: dKey,
        driverName: entry.driverName || entry.payload.driverName || prevItem?.driverName || dKey,
        isNewDriver,
        baseSnapshot,
        payload: entry.payload,
        driverMeta: entry.driverMeta || prevItem?.driverMeta || null,
        queuedAt: Number(nowMs),
      };
    }

    try {
      global.localStorage.setItem(key, JSON.stringify(q));
    } catch {}
    notifyQueueChanged(eventId);
    return q;
  }

  function removeQueueItems(eventId, driverKeys = []) {
    if (!eventId) return null;
    const key = getStorageKey(eventId);
    const q = readQueue(eventId);
    if (!q) {
      try { global.localStorage.removeItem(key); } catch {}
      notifyQueueChanged(eventId);
      return null;
    }
    for (const dk of (driverKeys || [])) {
      delete q.items[String(dk)];
    }
    if (Object.keys(q.items).length === 0) {
      try { global.localStorage.removeItem(key); } catch {}
      notifyQueueChanged(eventId);
      return null;
    }
    q.updatedAt = Date.now();
    try {
      global.localStorage.setItem(key, JSON.stringify(q));
    } catch {}
    notifyQueueChanged(eventId);
    return q;
  }

  function clearQueue(eventId) {
    if (!eventId) return;
    try {
      global.localStorage.removeItem(getStorageKey(eventId));
    } catch {}
    notifyQueueChanged(eventId);
  }

  function compareQueueWithLiveEvent(queue, liveData) {
    const items = [];
    let cleanCount = 0;
    let conflictCount = 0;
    let syncedCount = 0;
    const liveDrivers = Array.isArray(liveData?.drivers) ? liveData.drivers : [];

    for (const item of Object.values(queue?.items || {})) {
      const liveDriver = findLiveDriver(liveDrivers, item);
      const liveSnap = normalizeDriverSnapshot(liveDriver, Boolean(liveDriver));
      const queuedSnap = normalizeDriverSnapshot(item.payload, true);
      const baseSnap = item.baseSnapshot || normalizeDriverSnapshot(null, false);

      let status = 'clean';
      let changedFields = [];
      if (snapshotsEqual(liveSnap, queuedSnap)) {
        status = 'already_synced';
        syncedCount += 1;
      } else if (snapshotsEqual(liveSnap, baseSnap)) {
        status = 'clean';
        cleanCount += 1;
      } else {
        status = 'conflict';
        conflictCount += 1;
        changedFields = diffSnapshotFields(baseSnap, liveSnap);
      }

      items.push({
        ...item,
        status,
        liveSnap,
        queuedSnap,
        changedFields,
      });
    }

    items.sort((a, b) => {
      const order = { conflict: 0, clean: 1, already_synced: 2 };
      const diff = (order[a.status] ?? 9) - (order[b.status] ?? 9);
      return diff !== 0 ? diff : String(a.driverName || '').localeCompare(String(b.driverName || ''));
    });

    return {
      items,
      cleanCount,
      conflictCount,
      syncedCount,
      totalPending: cleanCount + conflictCount,
    };
  }

  function resolveRiderRecord(name, scoutsList) {
    const targetNorm = normName(name);
    const sc = (scoutsList || []).find((s) => normName(s?.name) === targetNorm);
    if (sc) {
      return {
        name: sc.name,
        originalName: sc.name,
        twhMemberId: sc.twhMemberId || null,
        memberId: sc.memberId || null,
      };
    }
    return {
      name: String(name || '').trim(),
      originalName: String(name || '').trim(),
      twhMemberId: null,
      memberId: null,
    };
  }

  function resolveAdultRiderRecord(name, adultsList, rosterList) {
    const targetNorm = normName(name);
    const ad = (adultsList || []).find((a) => normName(a?.name) === targetNorm)
      || (rosterList || []).find((m) => m?.isAdult && normName(m?.name) === targetNorm);
    if (ad) {
      return {
        name: ad.name,
        originalName: ad.name,
        twhMemberId: ad.twhMemberId || null,
        memberId: ad.memberId || null,
      };
    }
    return {
      name: String(name || '').trim(),
      originalName: String(name || '').trim(),
      twhMemberId: null,
      memberId: null,
    };
  }

  function applyQueueToCarpoolData(baseData, queue) {
    if (!baseData || typeof baseData !== 'object') return baseData;
    const clone = JSON.parse(JSON.stringify(baseData));
    if (!queue || !queue.items || Object.keys(queue.items).length === 0) return clone;

    if (!Array.isArray(clone.drivers)) clone.drivers = [];
    if (!Array.isArray(clone.scouts)) clone.scouts = [];
    if (!Array.isArray(clone.adults)) clone.adults = [];
    if (!Array.isArray(clone.roster)) clone.roster = [];

    const scoutNormSet = new Set(clone.scouts.map((s) => normName(s?.name)).filter(Boolean));
    const adultNormSet = new Set();
    for (const a of clone.adults) {
      const k = normName(a?.name);
      if (k) adultNormSet.add(k);
    }
    for (const m of clone.roster) {
      if (!m?.isAdult) continue;
      const k = normName(m?.name);
      if (k) adultNormSet.add(k);
    }
    const isAdultRider = (name) => {
      const k = normName(name);
      return Boolean(k && adultNormSet.has(k) && !scoutNormSet.has(k));
    };
    const partitionLegRiders = (names) => {
      const scouts = [];
      const adults = [];
      const seen = new Set();
      for (const n of names) {
        const k = normName(n);
        if (!k || seen.has(k)) continue;
        seen.add(k);
        if (isAdultRider(n)) {
          adults.push(resolveAdultRiderRecord(n, clone.adults, clone.roster));
        } else {
          scouts.push(resolveRiderRecord(n, clone.scouts));
        }
      }
      return { scouts, adults, combined: [...scouts, ...adults] };
    };

    for (const item of Object.values(queue.items)) {
      const p = item.payload || {};
      const dirCode = normalizeDirCode(p.drivingToFrom);
      const wantTo = dirCode === 'both' || dirCode === 'to';
      const wantFrom = dirCode === 'both' || dirCode === 'from';
      const toCap = wantTo ? Math.max(0, Number(p.toSeats ?? p.passengerSeats) || 0) : 0;
      const fromCap = wantFrom ? Math.max(0, Number(p.fromSeats ?? p.passengerSeats) || 0) : 0;
      const passSeats = dirCode === 'none' ? 0 : Math.max(toCap, fromCap, Number(p.passengerSeats) || 0);
      const toPart = wantTo ? partitionLegRiders(extractRiderNamesFromField(p.toRiders)) : { scouts: [], adults: [], combined: [] };
      const fromPart = wantFrom ? partitionLegRiders(extractRiderNamesFromField(p.fromRiders)) : { scouts: [], adults: [], combined: [] };

      const existing = findLiveDriver(clone.drivers, item);
      if (existing) {
        existing.drivingToFrom = p.drivingToFrom || existing.drivingToFrom;
        existing.passengerSeats = passSeats;
        existing.seats = passSeats > 0 ? passSeats + 1 : 0;
        existing.toSeats = toCap;
        existing.fromSeats = fromCap;
        existing.claimedScoutsTo = toPart.scouts;
        existing.claimedAdultsTo = toPart.adults;
        existing.claimedScoutsFrom = fromPart.scouts;
        existing.claimedAdultsFrom = fromPart.adults;
        existing.claimedRidersTo = toPart.combined;
        existing.claimedRidersFrom = fromPart.combined;
        existing.cleanNote = String(p.shortNote || '').trim();
        existing.shortNote = String(p.shortNote || '').trim();
        existing._offlineQueued = true;
      } else {
        const meta = item.driverMeta || {};
        clone.drivers.push({
          memberId: meta.memberId || item.driverKey,
          twhMemberId: meta.twhMemberId || (/^(?:adult|scout):\d+$/i.test(item.driverKey) ? item.driverKey : null),
          name: item.driverName || p.driverName || item.driverKey,
          attending: p.attending || meta.attending || 'Y',
          drivingToFrom: p.drivingToFrom || 'To and From',
          passengerSeats: passSeats,
          seats: passSeats > 0 ? passSeats + 1 : 0,
          toSeats: toCap,
          fromSeats: fromCap,
          claimedScoutsTo: toPart.scouts,
          claimedScoutsFrom: fromPart.scouts,
          claimedAdultsTo: toPart.adults,
          claimedAdultsFrom: fromPart.adults,
          claimedRidersTo: toPart.combined,
          claimedRidersFrom: fromPart.combined,
          registeredVehicle: meta.registeredVehicle || meta.vehicle || '',
          sytStatus: meta.sytStatus || 'Unknown',
          stateTraining: meta.stateTraining || 'Missing',
          isCompliant: Boolean(meta.isCompliant),
          photoThumbUrl: meta.photoThumbUrl || '',
          photoUrl: meta.photoUrl || '',
          relatedScouts: Array.isArray(meta.relatedScouts) ? meta.relatedScouts : [],
          cleanNote: String(p.shortNote || '').trim(),
          shortNote: String(p.shortNote || '').trim(),
          _offlineQueued: true,
        });
      }
    }

    // Recompute scout leg assignments from updated driver list so Waitlist & Roster stay accurate offline
    const toAssigned = new Map();
    const fromAssigned = new Map();
    for (const d of clone.drivers) {
      const dc = normalizeDirCode(d.drivingToFrom);
      if (dc === 'none') continue;
      if (dc === 'both' || dc === 'to') {
        for (const r of extractRiderNamesFromField(d.claimedScoutsTo)) {
          toAssigned.set(normName(r), d.name);
        }
      }
      if (dc === 'both' || dc === 'from') {
        for (const r of extractRiderNamesFromField(d.claimedScoutsFrom)) {
          fromAssigned.set(normName(r), d.name);
        }
      }
    }

    let unassigned = 0;
    for (const s of clone.scouts) {
      const sk = normName(s.name);
      const drvTo = toAssigned.get(sk) || '';
      const drvFrom = fromAssigned.get(sk) || '';
      s.assignedDriverTo = drvTo;
      s.assignedDriverFrom = drvFrom;
      if (drvTo && drvFrom && normName(drvTo) === normName(drvFrom)) {
        s.assignedDriver = drvTo;
        s.rideDirection = 'Both';
      } else if (drvTo) {
        s.assignedDriver = drvTo;
        s.rideDirection = drvFrom ? 'Both' : 'To';
      } else if (drvFrom) {
        s.assignedDriver = drvFrom;
        s.rideDirection = 'From';
      } else {
        s.assignedDriver = '';
        s.rideDirection = '';
      }
      const tp = s.travelPlan || {};
      const hasTo = Boolean(drvTo || tp.ownRideTo);
      const hasFrom = Boolean(drvFrom || tp.ownRideFrom);
      if (s.attending !== 'N' && (!hasTo || !hasFrom)) unassigned += 1;
    }

    if (!clone.stats || typeof clone.stats !== 'object') clone.stats = {};
    clone.stats.unassignedScoutsCount = unassigned;
    return clone;
  }

  async function inspectQueueAgainstServer(eventId, { userKey = '', fetchFn = null } = {}) {
    const queue = readQueue(eventId, userKey);
    if (!queue) {
      return { status: 'empty', queue: null, liveData: null, comparison: null };
    }
    const fn = fetchFn || (global.TroopAuth && global.TroopAuth.apiFetch) || global.fetch;
    if (typeof fn !== 'function') {
      throw new Error('Fetch function unavailable');
    }
    let liveData = null;
    if (global.TroopEventCache && typeof global.TroopEventCache.fetchEvent === 'function') {
      const cachedEntry = typeof global.TroopEventCache.readEvent === 'function'
        ? global.TroopEventCache.readEvent(eventId, { maxAgeMs: Infinity })
        : null;
      const res = await global.TroopEventCache.fetchEvent(eventId, {
        forceRefresh: false,
        includeDetails: Boolean(cachedEntry && cachedEntry.hasDetails),
        cachedEntry,
        fetchFn: fn,
      });
      liveData = res && res.data ? res.data : null;
    } else {
      const res = await fn(`/api/events/${encodeURIComponent(eventId)}/carpool`, { cache: 'no-store' });
      if (!res || !res.ok) {
        const err = new Error(`HTTP ${res ? res.status : 'error'}`);
        err.status = res ? res.status : 0;
        throw err;
      }
      liveData = await res.json();
    }
    if (!liveData) {
      throw new Error('Unable to load live event state');
    }
    const comparison = compareQueueWithLiveEvent(queue, liveData);
    const status = comparison.conflictCount > 0
      ? 'conflict'
      : (comparison.syncedCount === comparison.items.length ? 'already_synced' : 'clean');
    return { status, queue, liveData, comparison };
  }

  async function syncCleanQueue(eventId, { userKey = '', fetchFn = null, onProgress = null } = {}) {
    const insp = await inspectQueueAgainstServer(eventId, { userKey, fetchFn });
    if (insp.status === 'empty') {
      return { ok: true, status: 'empty', syncedCount: 0, errors: [] };
    }
    if (insp.status === 'conflict') {
      return {
        ok: false,
        status: 'conflict',
        syncedCount: 0,
        errors: [],
        comparison: insp.comparison,
        liveData: insp.liveData,
      };
    }
    const fn = fetchFn || (global.TroopAuth && global.TroopAuth.apiFetch) || global.fetch;
    const dropKeys = [];
    const toPush = [];
    for (const item of insp.comparison.items) {
      if (item.status === 'already_synced') dropKeys.push(item.driverKey);
      else toPush.push(item);
    }
    if (dropKeys.length) {
      removeQueueItems(eventId, dropKeys);
    }
    // Push drivers who shrank/removed riders before drivers who added riders
    toPush.sort((a, b) => {
      const delta = (it) => (it.queuedSnap.toRiders.length + it.queuedSnap.fromRiders.length) - (it.liveSnap.toRiders.length + it.liveSnap.fromRiders.length);
      return delta(a) - delta(b);
    });
    let syncedCount = 0;
    const errors = [];
    for (let i = 0; i < toPush.length; i += 1) {
      const item = toPush[i];
      if (typeof onProgress === 'function') {
        try { onProgress(i + 1, toPush.length, item); } catch {}
      }
      try {
        const res = await fn(`/api/events/${encodeURIComponent(eventId)}/drivers/${encodeURIComponent(item.driverKey)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...item.payload, confirmReassignment: true }),
        });
        const data = await (res && typeof res.json === 'function' ? res.json().catch(() => ({})) : Promise.resolve({}));
        if (!res || !res.ok) {
          const msg = (data && (data.error || data.message)) || `HTTP ${res ? res.status : 'error'}`;
          throw new Error(msg);
        }
        removeQueueItems(eventId, [item.driverKey]);
        syncedCount += 1;
      } catch (err) {
        errors.push(`${toDisplayName(item.driverName)}: ${err && err.message ? err.message : err}`);
      }
    }
    if (syncedCount > 0) {
      if (global.TroopEventCache && typeof global.TroopEventCache.fetchEvent === 'function') {
        global.TroopEventCache.fetchEvent(eventId, {
          forceRefresh: false,
          includeDetails: true,
          fetchFn: fn,
        }).catch(() => {});
      }
      try {
        if (typeof global.dispatchEvent === 'function' && typeof global.CustomEvent === 'function') {
          global.dispatchEvent(new global.CustomEvent('troop:offline-queue-synced', {
            detail: { eventId: String(eventId), syncedCount, errors },
          }));
        }
      } catch {}
    }
    return {
      ok: errors.length === 0,
      status: errors.length ? 'partial_error' : 'synced',
      syncedCount,
      errors,
      comparison: insp.comparison,
    };
  }

  global.TroopCoordOfflineQueue = {
    QUEUE_PREFIX,
    MAX_QUEUE_AGE_MS,
    PAST_EVENT_FALLBACK_MS,
    getStorageKey,
    parseEventDateEndMs,
    computeQueueExpiresAt,
    normalizeDirCode,
    normalizeDriverSnapshot,
    snapshotsEqual,
    diffSnapshotFields,
    readQueue,
    pruneExpiredQueues,
    listActiveQueues,
    getQueueCount,
    upsertQueueItems,
    removeQueueItems,
    clearQueue,
    compareQueueWithLiveEvent,
    applyQueueToCarpoolData,
    inspectQueueAgainstServer,
    syncCleanQueue,
  };
})(window);
