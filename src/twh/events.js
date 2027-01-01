import crypto from 'node:crypto';
import { DEFAULT_APP_SETTINGS, clampIntSetting } from '../config/settings.js';
import { CACHE_POLICY } from '../config/policies.js';
import {
  NICKNAMES,
  normalizeFullName,
  toDisplayName,
  cleanAndDedupePhones,
  areExactSamePersonName,
  getNameVariations,
  getOrderedNameLookupKeys,
  buildRoleAwareNameIndex,
  lookupMemberInRoleIndex,
  normalizeMemberRef,
  buildCanonicalMemberId,
  resolveRosterMemberByIdentity,
  mergeEmergencyContactsWithRelated,
} from '../domain/identity.js';
import {
  evaluateStateTrainingStatus,
  parseEventDate,
  parseTwhSignupDate,
  evaluateEventSignupWindow,
  evaluateMemberCompliance,
  resolveAdultTrainingInfo,
} from '../domain/compliance.js';
import {
  toTwhDrivingDirection,
  getDrivingLegFlags,
  normalizeTwhTotalSeatsToPassengerSeats,
  normalizeEventLogistics,
  findDriverSidecarKey,
  findDriverSidecar,
  findFamilyAttendanceKey,
  findFamilyAttendanceEntry,
  normalizeSeatRequestsList,
  applyScoutTravelAndComputeStats,
  mergeCanonicalDriverStateIntoCarpool,
} from '../domain/carpool.js';
import {
  buildNameDictionary,
  parseDriverComments,
  normalizeCommentForComparison,
  areCommentsFunctionallyEquivalent,
} from './comment-bridge.js';
import {
  parseCsv,
  buildEasyFormBasePayload,
  buildEasyFormSubmitOptions,
  extractTwhFormValidationError,
  loadCheerio,
} from './session.js';

export const EVENT_DETAILS_CACHE_KEY = 'event-details';
export const EVENT_DETAILS_HARD_MAX_AGE_MS = CACHE_POLICY.server.eventDetailsHardMaxAgeMs || (14 * 24 * 60 * 60 * 1000);

export function computeEventDetailsHash(details) {
  if (!details || typeof details !== 'object') return '';
  return crypto.createHash('sha256').update(JSON.stringify(details)).digest('hex');
}

export function extractTwhDetailPairs($, scopeEl) {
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

export function parseKeywordList(raw, fallback = []) {
  const s = String(raw ?? '').trim();
  if (!s) return fallback;
  return s.split(',').map((item) => item.trim()).filter(Boolean);
}

export function filterEventsByDays(events, days, pastEventGraceDays = 3) {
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

export function normShortParticipationDate(dateStr) {
  const m = String(dateStr || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (!m) return '';
  return `${String(parseInt(m[1], 10)).padStart(2, '0')}/${String(parseInt(m[2], 10)).padStart(2, '0')}/${m[3].slice(-2)}`;
}

export function normParticipationTitle(titleStr, stripPunct = false) {
  const base = String(titleStr || '').toLowerCase().trim();
  if (!stripPunct) return base.replace(/\s+/g, ' ').trim();
  return base.replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function parsePlannedParticipationCsv(csvText, eventsList = []) {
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

export function extractNumericTwhMemberId(ref) {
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

export function indexTwhEventParticipationRows($, form) {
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

export async function parseTwhEventFormParticipationMap(html) {
  const map = new Map();
  if (!html) return map;
  const cheerio = await loadCheerio();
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

export async function applyFamilyAttendanceToEasyFormHtml(html, updates = []) {
  const cheerio = await loadCheerio();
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

export function createTwhEvents({
  storage,
  cache,
  diagnosticsLogger = null,
  canRecordAutoServerDiag = () => false,
  isTestEnvironment = false,
  getAppSettings,
  getCachedAppSettings,
  getRuntimePastEventGraceDays,
  getEventFormTtlMs,
  getTroopWebHostConfig,
  getTroopWebHostRootUrl,
  authenticateTroopWebHost,
  invalidateTwhSession,
  getRosterData,
  getAdultTrainingData,
  ensureRosterSnapshotHydrated,
  resolveMemberPhotoUrls,
  getTwhMemberIdMap,
  lookupTwhMemberIdEntry,
  readEventSettings,
  readMemberProfiles,
  getMemberProfileEntry,
  maybeRecordEventStateSnapshot,
  invalidateEventCarpoolCache,
}) {
  let activeEventsPromise = null;
  let activeParticipationPromise = null;
  const activeCarpoolPromises = new Map();
  let eventDetailsHydratedFromStorage = false;
  let activeEventDetailsHydratePromise = null;
  const activeEventDetailsRefreshPromises = new Map();
  let lastPersistedEventDetailsHash = '';
  let activePersistEventDetailsPromise = null;

  function resetEventDetailsCacheState() {
    eventDetailsHydratedFromStorage = false;
    activeEventDetailsHydratePromise = null;
    activeEventDetailsRefreshPromises.clear();
    lastPersistedEventDetailsHash = '';
  }

  async function hydrateEventDetailsCache({ force = false } = {}) {
    if (!force && eventDetailsHydratedFromStorage) return cache.eventDetailsByEventId.size;
    if (!force && activeEventDetailsHydratePromise) return activeEventDetailsHydratePromise;

    activeEventDetailsHydratePromise = (async () => {
      try {
        const stored = await storage.getCache(EVENT_DETAILS_CACHE_KEY).catch(() => null);
        const eventsMap = stored && typeof stored.events === 'object' && stored.events ? stored.events : null;
        if (eventsMap) {
          const now = Date.now();
          for (const [rawId, entry] of Object.entries(eventsMap)) {
            const evId = String(rawId || '').trim();
            if (!evId || !entry || typeof entry !== 'object' || !entry.data) continue;
            const ts = Number(entry.ts) || 0;
            if (!ts || (now - ts) >= EVENT_DETAILS_HARD_MAX_AGE_MS) continue;
            const existing = cache.eventDetailsByEventId.get(evId);
            if (!existing || (Number(existing.ts) || 0) < ts) {
              cache.eventDetailsByEventId.set(evId, {
                data: entry.data,
                ts,
                checkedAt: Number(entry.checkedAt) || ts,
                contentHash: String(entry.contentHash || computeEventDetailsHash(entry.data)),
              });
            }
          }
          if (stored.contentHash) {
            lastPersistedEventDetailsHash = String(stored.contentHash);
          }
        }
        eventDetailsHydratedFromStorage = true;
        return cache.eventDetailsByEventId.size;
      } finally {
        activeEventDetailsHydratePromise = null;
      }
    })();

    return activeEventDetailsHydratePromise;
  }

  async function persistEventDetailsCache() {
    if (activePersistEventDetailsPromise) {
      await activePersistEventDetailsPromise.catch(() => {});
    }
    if (!eventDetailsHydratedFromStorage) {
      await hydrateEventDetailsCache().catch(() => null);
    }
    const now = Date.now();
    const freshEntries = [];
    for (const [evId, entry] of cache.eventDetailsByEventId.entries()) {
      if (!entry?.data) continue;
      const ts = Number(entry.ts) || 0;
      if (!ts || (now - ts) >= EVENT_DETAILS_HARD_MAX_AGE_MS) continue;
      freshEntries.push([
        String(evId),
        {
          ts,
          contentHash: entry.contentHash || computeEventDetailsHash(entry.data),
          data: entry.data,
        },
      ]);
    }
    // Keep file compact: sort by most recently updated and retain up to 100 events, then sort by key for stable JSON
    freshEntries.sort((a, b) => b[1].ts - a[1].ts);
    const bounded = freshEntries.slice(0, 100).sort((a, b) => a[0].localeCompare(b[0]));
    if (bounded.length === 0) {
      return { written: false, skippedEmpty: true, count: 0 };
    }
    const eventsObj = Object.fromEntries(bounded);
    const aggregateHash = crypto
      .createHash('sha256')
      .update(JSON.stringify(bounded.map(([id, rec]) => [id, rec.contentHash])))
      .digest('hex');

    if (aggregateHash === lastPersistedEventDetailsHash) {
      return { written: false, skippedUnchanged: true, count: bounded.length };
    }

    const payload = {
      schemaVersion: 1,
      updatedAt: new Date(now).toISOString(),
      contentHash: aggregateHash,
      events: eventsObj,
    };

    activePersistEventDetailsPromise = (async () => {
      try {
        await storage.setCache(EVENT_DETAILS_CACHE_KEY, payload);
        lastPersistedEventDetailsHash = aggregateHash;
        return { written: true, skippedUnchanged: false, count: bounded.length };
      } finally {
        activePersistEventDetailsPromise = null;
      }
    })();

    return activePersistEventDetailsPromise;
  }

  async function fetchTwhEventDocuments(client, loginUrl, rootUrl, forceRefresh = false) {
    const TTL_MS = CACHE_POLICY.server.eventDocumentsTtlMs;
    if (!forceRefresh && Array.isArray(cache.eventDocumentsList) && Date.now() - cache.eventDocumentsTimestamp < TTL_MS) {
      return cache.eventDocumentsList;
    }
    const url = new URL('/FormList.aspx?Menu_Item_ID=45925&Stack=1', loginUrl).toString();
    const res = await client.get(url, {
      headers: { Referer: `${rootUrl}/Index.htm` },
      timeout: { request: 15000 },
    });
    const cheerio = await loadCheerio();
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
    const TTL_MS = CACHE_POLICY.server.locationTtlMs;
    const cached = cache.locationById.get(String(locId));
    if (!forceRefresh && cached && Date.now() - cached.ts < TTL_MS) {
      return cached.data;
    }
    const url = new URL(`/FormDetail.aspx?Menu_Item_ID=45922&Form_ID=180&ID=${locId}&Stack=2`, loginUrl).toString();
    const res = await client.get(url, {
      headers: { Referer: `${rootUrl}/Index.htm` },
      timeout: { request: 15000 },
    });
    const cheerio = await loadCheerio();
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

  async function refreshEventTwhDetailsLive({ eventId, forceRefresh = false, eventTitle = '' } = {}) {
    const evId = String(eventId || '').trim();
    if (!evId) return null;

    if (!forceRefresh && activeEventDetailsRefreshPromises.has(evId)) {
      return activeEventDetailsRefreshPromises.get(evId);
    }

    const run = (async () => {
      const config = getTroopWebHostConfig();
      const session = await authenticateTroopWebHost(config);
      let activeClient = session.client;
      let activeLoginUrl = session.loginUrl;
      let activeRootUrl = session.rootUrl;

      let evUrl = new URL(`/FormDetail.aspx?Menu_Item_ID=45922&Form_ID=5429&Stack=0&Application_ID=2858&ID=${evId}`, activeLoginUrl).toString();
      // Kick off independent Event Documents fetch (30m cache) in parallel with Event Detail HTML (Form_ID=5429)
      let docsPromise = fetchTwhEventDocuments(activeClient, activeLoginUrl, activeRootUrl, forceRefresh).catch(() => []);
      let evRes = await activeClient.get(evUrl, {
        headers: { Referer: `${activeRootUrl}/Index.htm` },
        timeout: { request: 15000 },
      });
      const cheerio = await loadCheerio();
      let $ = cheerio.load(evRes.body);
      let form = $('form#easyform');

      if (!form.length || String(evRes.body || '').includes('FormLogin')) {
        invalidateTwhSession();
        const freshSession = await authenticateTroopWebHost(config, true);
        activeClient = freshSession.client;
        activeLoginUrl = freshSession.loginUrl;
        activeRootUrl = freshSession.rootUrl;
        evUrl = new URL(`/FormDetail.aspx?Menu_Item_ID=45922&Form_ID=5429&Stack=0&Application_ID=2858&ID=${evId}`, activeLoginUrl).toString();
        docsPromise = fetchTwhEventDocuments(activeClient, activeLoginUrl, activeRootUrl, forceRefresh).catch(() => []);
        evRes = await activeClient.get(evUrl, {
          headers: { Referer: `${activeRootUrl}/Index.htm` },
          timeout: { request: 15000 },
        });
        $ = cheerio.load(evRes.body);
        form = $('form#easyform');
      }

      if (!form.length || String(evRes.body || '').includes('FormLogin')) {
        throw new Error('TroopWebHost event details form could not be loaded (session expired or unavailable).');
      }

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
        locationId ? fetchTwhLocationDetail(activeClient, activeLoginUrl, activeRootUrl, locationId, forceRefresh).catch(() => null) : Promise.resolve(null),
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

      const now = Date.now();
      const prev = cache.eventDetailsByEventId.get(evId);
      const prevHash = prev?.contentHash || (prev?.data ? computeEventDetailsHash(prev.data) : '');
      const nextHash = computeEventDetailsHash(details);

      cache.eventDetailsByEventId.set(evId, {
        data: details,
        ts: now,
        checkedAt: now,
        contentHash: nextHash,
      });

      // Keep any warm RAM carpool snapshot synchronized in place if details changed
      if (nextHash !== prevHash) {
        const warmCarpool = cache.carpoolByEventId.get(evId);
        if (warmCarpool?.data) {
          warmCarpool.data = { ...warmCarpool.data, twhDetails: details };
          warmCarpool.hasDetails = true;
        }
        persistEventDetailsCache().catch(() => {});
      }

      return details;
    })();

    activeEventDetailsRefreshPromises.set(evId, run);
    try {
      return await run;
    } finally {
      if (activeEventDetailsRefreshPromises.get(evId) === run) {
        activeEventDetailsRefreshPromises.delete(evId);
      }
    }
  }

  async function fetchEventTwhDetails({ eventId, forceRefresh = false, eventTitle = '', allowBackgroundRevalidate = true } = {}) {
    const evId = String(eventId || '').trim();
    if (!evId) return null;

    if (!cache.eventDetailsByEventId.has(evId) && !eventDetailsHydratedFromStorage) {
      await hydrateEventDetailsCache().catch(() => null);
    }

    const TTL_MS = CACHE_POLICY.server.eventDetailsTtlMs;
    const cached = cache.eventDetailsByEventId.get(evId);
    const now = Date.now();
    const checkedAge = cached ? (now - (cached.checkedAt || cached.ts || 0)) : Infinity;
    const hardAge = cached ? (now - (cached.ts || 0)) : Infinity;

    // 1. Fresh hit (<15m): return immediately with zero TWH requests
    if (!forceRefresh && cached?.data && checkedAge < TTL_MS) {
      return cached.data;
    }

    // 2. Stale-While-Revalidate (15m..14d): return cached immediately and quietly refresh in background
    if (!forceRefresh && cached?.data && hardAge < EVENT_DETAILS_HARD_MAX_AGE_MS) {
      if (allowBackgroundRevalidate) {
        refreshEventTwhDetailsLive({ eventId: evId, forceRefresh: false, eventTitle }).catch(() => {});
      }
      return cached.data;
    }

    // 3. Cache miss, hard-expired (>=14d), or explicit forceRefresh: await live TWH scrape
    return refreshEventTwhDetailsLive({ eventId: evId, forceRefresh, eventTitle });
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

      const cheerio = await loadCheerio();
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

  async function fetchPlannedFutureParticipation({ eventsList = [], menuItemId, forceRefresh = false } = {}) {
    const settings = await getAppSettings().catch(() => DEFAULT_APP_SETTINGS);
    const targetMenuId = clampIntSetting(menuItemId, settings.futureParticipationMenuItemId || 59976, 1, 9999999);

    if (
      !forceRefresh
      && cache.plannedParticipationCsv
      && cache.plannedParticipationMenuId === targetMenuId
      && cache.plannedParticipationTtlMs > 0
      && (Date.now() - cache.plannedParticipationTimestamp < cache.plannedParticipationTtlMs)
    ) {
      return parsePlannedParticipationCsv(cache.plannedParticipationCsv, eventsList);
    }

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
        const csvText = buf.toString('utf8');
        cache.plannedParticipationCsv = csvText;
        cache.plannedParticipationMenuId = targetMenuId;
        cache.plannedParticipationTimestamp = Date.now();
        return csvText;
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
    if (cacheValid) {
      let workingData = cachedEntry.data;
      let workingHasTraining = Boolean(cachedEntry.hasTraining);
      let workingHasDetails = Boolean(cachedEntry.hasDetails);
      let upgradedAny = false;

      if (!skipTraining && !workingHasTraining) {
        const trainingMap = await getAdultTrainingData(false).catch(() => cache.adultTrainingMap || new Map());
        const [appSettings, rosterSummaryObj] = await Promise.all([
          prefetchedAppSettings !== undefined
            ? Promise.resolve(prefetchedAppSettings)
            : getAppSettings().catch(() => DEFAULT_APP_SETTINGS),
          cache.rosterSummary ? Promise.resolve(cache.rosterSummary) : hydrateRosterFromStorage().catch(() => null),
        ]);
        const meta = workingData.meta || {};
        const eventStartDate = parseEventDate(meta.start);
        const eventEndDate = parseEventDate(meta.end || meta.start) || eventStartDate || new Date();
        const eventDurationHours = (eventStartDate && eventEndDate && eventEndDate >= eventStartDate)
          ? Math.round((eventEndDate.getTime() - eventStartDate.getTime()) / 3600000)
          : 0;
        const upgradedAdults = (workingData.adults || []).map((a) => {
          const rosterInfo = resolveRosterMemberByIdentity(rosterSummaryObj, a) || {};
          const trainingInfo = resolveAdultTrainingInfo(trainingMap, a.name);
          const stateTraining = a.stateTraining && a.stateTraining !== 'Missing' && a.stateTraining !== 'Unknown'
            ? a.stateTraining
            : evaluateStateTrainingStatus(trainingInfo);
          return {
            ...a,
            stateTraining,
            eventCompliance: evaluateMemberCompliance(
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
            ),
          };
        });
        const upgradedDrivers = (workingData.drivers || []).map((d) => {
          const rosterInfo = resolveRosterMemberByIdentity(rosterSummaryObj, d) || {};
          const trainingInfo = resolveAdultTrainingInfo(trainingMap, d.name);
          const matchingAdult = upgradedAdults.find((a) => a.name.toLowerCase() === String(d.name || '').toLowerCase());
          const stateTraining = (matchingAdult?.stateTraining && matchingAdult.stateTraining !== 'Missing')
            ? matchingAdult.stateTraining
            : (d.stateTraining && d.stateTraining !== 'Missing' ? d.stateTraining : evaluateStateTrainingStatus(trainingInfo));
          const isCompliant = String(d.sytStatus || '').toLowerCase() === 'current' && String(stateTraining || '').toLowerCase() === 'current';
          const eventCompliance = evaluateMemberCompliance(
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
          return {
            ...d,
            stateTraining,
            isCompliant,
            eventCompliance,
            isCompliantForEvent: isCompliant && !eventCompliance.trainingExpiredBeforeEnd && !eventCompliance.bsaExpiredBeforeEnd,
          };
        });
        const nonCompliantDriversCount = upgradedDrivers.filter((d) => !d.isCompliant).length;
        workingData = {
          ...workingData,
          drivers: upgradedDrivers,
          adults: upgradedAdults,
          stats: {
            ...(workingData.stats || {}),
            nonCompliantDriversCount,
          },
        };
        workingHasTraining = true;
        upgradedAny = true;
      }

      if (includeDetails && !workingHasDetails) {
        const twhDetails = await fetchEventTwhDetails({
          eventId: evKey,
          forceRefresh: false,
          eventTitle: workingData.meta?.title || knownTitle,
        }).catch(() => null);
        workingData = { ...workingData, twhDetails };
        if (workingData.meta && (!workingData.meta.title || workingData.meta.title === `Event #${evKey}`) && twhDetails?.title) {
          workingData.meta = {
            ...workingData.meta,
            title: twhDetails.title,
            eventType: (workingData.meta.eventType && workingData.meta.eventType !== 'Troop Event') ? workingData.meta.eventType : (twhDetails.eventType || workingData.meta.eventType),
            location: workingData.meta.location || twhDetails.locationLabel || '',
            start: workingData.meta.start || twhDetails.start || '',
            end: workingData.meta.end || twhDetails.end || '',
          };
        }
        workingHasDetails = true;
        upgradedAny = true;
      }

      if (upgradedAny) {
        cache.carpoolByEventId.set(evKey, {
          data: workingData,
          timestamp: cachedEntry.timestamp,
          hasTraining: workingHasTraining,
          hasDetails: workingHasDetails,
        });
      }
      return workingData;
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
      // Normal loads serve persisted cache/event-details.json via 15m soft SWR (14d hard cap) and Adult Training (46029) from cache.
      // Explicit ?forceRefresh=true refreshes live event CSVs + event details immediately; ?forceAll=true also refreshes Adult Training.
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
          ? fetchEventTwhDetails({ eventId: evKey, forceRefresh: forceRefresh || forceAll, eventTitle: knownTitle }).catch(() => null)
          : Promise.resolve(null),
        ensureRosterSnapshotHydrated({ includeTraining: !skipTraining }).catch(() => null),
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
          seatBelts: Number(rosterInfo.seatBelts) || 0,
          licensePlate: rosterInfo.licensePlate || '',
          allergies: rosterInfo.allergies || '',
          dietary: rosterInfo.dietary || '',
          emergencyContacts: mergeEmergencyContactsWithRelated({
            relatedAdults: [],
            emergencyContact1: rosterInfo.emergencyContact1,
            emergencyContact1Phone: rosterInfo.emergencyContact1Phone,
            emergencyContact2: rosterInfo.emergencyContact2,
            emergencyContact2Phone: rosterInfo.emergencyContact2Phone,
          }).emergencyContacts,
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
          allergies: rosterInfo.allergies || '',
          dietary: rosterInfo.dietary || '',
          emergencyContacts: mergeEmergencyContactsWithRelated({
            relatedAdults: [],
            emergencyContact1: rosterInfo.emergencyContact1,
            emergencyContact1Phone: rosterInfo.emergencyContact1Phone,
            emergencyContact2: rosterInfo.emergencyContact2,
            emergencyContact2Phone: rosterInfo.emergencyContact2Phone,
          }).emergencyContacts,
        };
      });

      const nameDictionary = buildNameDictionary([
        ...(rosterMembers || []),
        ...baseScouts,
        ...adults,
        ...baseDrivers,
      ]);

      const twhCommentImportEnabled = appSettings?.twhCommentImportEnabled !== false;
      let drivers;
      let scouts;
      let adultRidersCount = 0;
      let assignedScoutsCount = 0;
      let clarificationsNeeded = [];
      let duplicateRiderClaims = [];
      let nameMap = nameDictionary ? nameDictionary.toPlainObject() : {};

      if (twhCommentImportEnabled) {
        const parsed = parseDriverComments(baseDrivers, baseScouts, adults, rosterMembers, nameDictionary);
        drivers = parsed.enrichedDrivers;
        scouts = parsed.enrichedScouts;
        adultRidersCount = parsed.adultRidersCount;
        assignedScoutsCount = parsed.assignedScoutsCount;
        clarificationsNeeded = parsed.clarificationsNeeded;
        duplicateRiderClaims = parsed.duplicateRiderClaims;
        nameMap = parsed.nameMap;
      } else {
        drivers = baseDrivers.map((d) => {
          const isNotDrv = /not\s+driving/i.test(String(d.drivingToFrom || ''));
          const isToOnly = /^to(\s*only)?$/i.test(String(d.drivingToFrom || '').trim());
          const isFromOnly = /^from(\s*only)?$/i.test(String(d.drivingToFrom || '').trim());
          const passSeats = isNotDrv ? 0 : Math.max(0, (Number(d.seats) || 0) - 1);
          const toSeats = (isNotDrv || isFromOnly) ? 0 : passSeats;
          const fromSeats = (isNotDrv || isToOnly) ? 0 : passSeats;
          const openSeatsTo = d.attending === 'Y' ? toSeats : 0;
          const openSeatsFrom = d.attending === 'Y' ? fromSeats : 0;
          return {
            ...d,
            passengerSeats: passSeats,
            toSeats,
            fromSeats,
            openSeatsTo,
            openSeatsFrom,
            openSeats: isToOnly ? openSeatsTo : (isFromOnly ? openSeatsFrom : Math.min(openSeatsTo, openSeatsFrom)),
            claimedRidersTo: [],
            claimedRidersFrom: [],
            claimedScoutsTo: [],
            claimedScoutsFrom: [],
            assignedScoutsTo: [],
            assignedScoutsFrom: [],
            claimedAdultsTo: [],
            claimedAdultsFrom: [],
            clarificationNeeded: false,
            clarificationReasons: [],
            cleanNote: '',
          };
        });
        scouts = baseScouts.map((s) => {
          const nameEntry = nameDictionary ? (nameDictionary.get(s.name) || nameDictionary.get((s.name || '').toLowerCase())) : null;
          return {
            ...s,
            compactName: nameEntry ? nameEntry.compactName : s.name,
            displayName: nameEntry ? nameEntry.displayName : (s.displayName || s.name),
            assignedDriver: '',
            assignedDriverTo: '',
            assignedDriverFrom: '',
            rideDirection: '',
            rideStatus: 'Unassigned',
            rideNote: '',
            isDuplicate: false,
            duplicateDriversTo: [],
            duplicateDriversFrom: [],
          };
        });
      }

      const canonicalMerged = mergeCanonicalDriverStateIntoCarpool({
        drivers,
        scouts,
        adults,
        eventState,
        rosterSummary,
        nameMap,
        twhCommentImportEnabled,
        areCommentsFunctionallyEquivalent,
      });
      if (canonicalMerged) {
        drivers = canonicalMerged.drivers;
        scouts = canonicalMerged.scouts;
        totalSeatsOffered = canonicalMerged.totalSeatsOffered;
        adultRidersCount = canonicalMerged.adultRidersCount;
        assignedScoutsCount = canonicalMerged.assignedScoutsCount;
        clarificationsNeeded = canonicalMerged.clarificationsNeeded;
        duplicateRiderClaims = canonicalMerged.duplicateRiderClaims;
      }

      const totalAttendingScouts = scouts.filter((s) => s.attending !== 'N').length;
      const totalAttendingAdults = adults.length;
      const totalAttendees = totalAttendingScouts + totalAttendingAdults;
      const unassignedScoutsCount = Math.max(0, totalAttendingScouts - assignedScoutsCount);
      const totalOpenSeats = drivers
        .filter((d) => d.attending === 'Y' && !/not\s+driving/i.test(String(d.drivingToFrom || '')))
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
              relationship: String(p.relationship || '').trim() || 'Related',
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

        // Optimistically link TWH Emergency Contact 1/2 to authoritative related adults; keep unmatched as external ECs
        const p1 = s.emergencyContact1 || rosterInfo.emergencyContact1 || '';
        const p1Phone = cleanAndDedupePhones(s.emergencyContact1Phone || rosterInfo.emergencyContact1Phone || '');
        const p2 = s.emergencyContact2 || rosterInfo.emergencyContact2 || '';
        const p2Phone = cleanAndDedupePhones(s.emergencyContact2Phone || rosterInfo.emergencyContact2Phone || '');

        const mergedEc = mergeEmergencyContactsWithRelated({
          relatedAdults: dedupedParents,
          emergencyContact1: p1,
          emergencyContact1Phone: p1Phone,
          emergencyContact2: p2,
          emergencyContact2Phone: p2Phone,
        });

        s.emergencyContact1 = p1;
        s.emergencyContact1Phone = p1Phone;
        s.emergencyContact2 = p2;
        s.emergencyContact2Phone = p2Phone;
        s.phone = cleanAndDedupePhones(s.phone || rosterInfo.phone || rosterInfo.cellPhone || '');
        s.email = s.email || rosterInfo.email || '';
        s.rank = s.rank || rosterInfo.rank || '';
        s.age = s.age || rosterInfo.age || '';
        s.grade = s.grade || rosterInfo.grade || '';

        s.relatedAdults = mergedEc.relatedAdults;
        s.emergencyContacts = mergedEc.emergencyContacts;
        const allContactEntries = [...mergedEc.relatedAdults, ...mergedEc.emergencyContacts];
        if (allContactEntries.length > 0) {
          s.parentNames = allContactEntries.map((p) => p.displayName || toDisplayName(p.name)).join(' / ');
          s.parentPhone = cleanAndDedupePhones(...allContactEntries.map((p) => p.emergencyPhone ? `${p.phone || ''} ${p.emergencyPhone}` : p.phone));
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
        roster: (rosterMembers || []).map((m) => {
          const trainingInfo = m.isAdult ? resolveAdultTrainingInfo(adultTrainingMap, m.name) : null;
          const adultComp = m.isAdult
            ? evaluateMemberCompliance(
              { ...m, isAdult: true },
              {
                adultTrainingInfo: trainingInfo,
                targetDate: eventEndDate,
                eventDurationHours,
                annualMedFormDeadline: appSettings.annualMedFormDeadline,
              },
            )
            : null;
          const sytStatus = m.isAdult
            ? (adultComp?.training?.syt?.status === 'current'
              ? 'Current'
              : (m.sytStatus || 'Missing'))
            : undefined;
          const stateTraining = m.isAdult
            ? ((adultComp?.training?.ab506?.status === 'current' && adultComp?.training?.liveScan?.status === 'current')
              ? 'Current'
              : 'Missing')
            : undefined;
          return {
            memberId: m.memberId || null,
            twhMemberId: m.twhMemberId || null,
            name: m.name,
            isAdult: Boolean(m.isAdult),
            patrol: m.patrol || '',
            photoThumbUrl: m.photoThumbUrl || '',
            photoUrl: m.photoUrl || '',
            ...(m.isAdult ? {
              vehicle: m.vehicle || '',
              seatBelts: Number(m.seatBelts) || 0,
              leadership: m.leadership || '',
              sytStatus,
              stateTraining,
            } : {}),
          };
        }),
        nameMap: nameMap || nameDictionary.toPlainObject(),
        cachedAt: new Date().toISOString(),
      };

      cache.carpoolByEventId.set(evKey, {
        data: result,
        timestamp: Date.now(),
        hasTraining: Boolean(!skipTraining || trainingAlreadyFresh),
        hasDetails: Boolean(includeDetails),
      });
      // Only record audit state snapshot on explicit forceRefresh (avoid GitHub commits on passive GETs)
      if (forceRefresh) {
        maybeRecordEventStateSnapshot(evKey, drivers).catch(() => {});
      }
      return result;
    })();

    activeCarpoolPromises.set(inFlightKey, fetchPromise);
    try {
      return await fetchPromise;
    } finally {
      activeCarpoolPromises.delete(inFlightKey);
    }
  }

  const cachedEventForms = new Map(); // eventId -> { eventId, html, actionUrl, signupDetailUrl, fetchedAt, durationMs }
  const activeWarmupPromises = new Map(); // eventId -> Promise

  async function getWarmedEventForm(eventId, forceFresh = false) {
    if (!(getCachedAppSettings?.() || null)) await getAppSettings().catch(() => null);
    const normId = String(eventId);
    const cached = cachedEventForms.get(normId);
    const now = Date.now();
    if (!forceFresh && cached && (now - cached.fetchedAt < getEventFormTtlMs())) {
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

        const cheerio = await loadCheerio();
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
          const partMap = await parseTwhEventFormParticipationMap(warmed.html);
          // Slim cache: store only explicit Y/N entries keyed by canonical twhMemberId when known
          const slimObj = {};
          for (const [k, v] of partMap.entries()) {
            if (v !== 'Y' && v !== 'N') continue;
            const resolved = resolveRosterMemberByIdentity(cache.rosterSummary, { name: k });
            const outKey = resolved?.twhMemberId || k;
            slimObj[outKey] = v;
          }
          const sortedEntries = Object.entries(slimObj).sort(([a], [b]) => a.localeCompare(b));
          const normalizedSlim = Object.fromEntries(sortedEntries);
          const contentHash = crypto.createHash('sha256').update(JSON.stringify(normalizedSlim)).digest('hex');
          const prevPart = cache.participationByEventId.get(normId);
          const partBundle = {
            eventId: normId,
            fetchedAt: warmed.fetchedAt,
            slim: true,
            contentHash,
            map: normalizedSlim,
          };
          cache.participationByEventId.set(normId, partBundle);
          if (!isTestEnvironment && prevPart?.contentHash !== contentHash) {
            storage.setCache(`event-participation-${normId}`, partBundle).catch(() => {});
          }
        } catch {
          // Non-blocking participation cache update
        }
        console.log(`[TWH Warmup] Event ${eventId} form pre-warmed in ${warmed.durationMs}ms`);
        if (canRecordAutoServerDiag()) {
          diagnosticsLogger.record({
            level: 'info',
            source: 'twh',
            category: 'form_warmup',
            route: `/api/events/${eventId}/warmup`,
            durationMs: warmed.durationMs,
            message: `Pre-warmed TWH form for event #${eventId} (${warmed.durationMs}ms)`,
          });
        }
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

    const cheerio = await loadCheerio();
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
        diagnosticsLogger.record({
          level: 'warn',
          source: 'twh',
          category: 'twh_save_retry',
          route: `/api/events/${eventId}/driver-update`,
          statusCode: postRes.statusCode,
          message: `Cached TWH form rejected (HTTP ${postRes.statusCode}); retrying fresh.`,
        });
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
      diagnosticsLogger.record({
        level: 'error',
        source: 'twh',
        category: 'twh_save_failed',
        route: `/api/events/${eventId}/driver-update`,
        statusCode: postRes.statusCode,
        message: detail,
      });
      throw new Error(`Failed to update driver in TroopWebHost: ${detail}`);
    }

    invalidateEventCarpoolCache(eventId);
    // Invalidate old cached form and immediately pre-warm in the background with fresh state
    cachedEventForms.delete(String(eventId));
    getWarmedEventForm(eventId, true).catch(() => {});

    console.log(`[TWH Save] Event ${eventId} driver "${foundMemberName || driverName}": Form GET took ${getDuration}ms (cached: ${fromCache}), POST save took ${postDuration}ms (total: ${totalDuration}ms)`);
    if (canRecordAutoServerDiag()) {
      diagnosticsLogger.record({
        level: 'info',
        source: 'twh',
        category: 'twh_driver_saved',
        route: `/api/events/${eventId}/driver-update`,
        durationMs: totalDuration,
        message: `Saved driver "${foundMemberName || driverName}" on event #${eventId} (${totalDuration}ms, cachedForm=${fromCache})`,
      });
    }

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
    const prepared = await applyFamilyAttendanceToEasyFormHtml(warmedForm.html, updates);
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

    invalidateEventCarpoolCache(eventId);
    cachedEventForms.delete(String(eventId));
    getWarmedEventForm(eventId, true).catch(() => {});
    return {
      updated: prepared.updatedMembers,
    };
  }

  return {
    cachedEventForms,
    hydrateEventDetailsCache,
    persistEventDetailsCache,
    resetEventDetailsCacheState,
    fetchTwhEventDocuments,
    fetchTwhLocationDetail,
    fetchEventTwhDetails,
    fetchUpcomingEvents,
    fetchPlannedFutureParticipation,
    fetchEventSectionCsvWithStatus,
    fetchEventSectionCsv,
    fetchEventCarpoolDetails,
    getWarmedEventForm,
    updateEventDriverInTWH,
    updateFamilyAttendanceInTWH,
  };
}
