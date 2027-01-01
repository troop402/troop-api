import { DEFAULT_APP_SETTINGS, clampFloatSetting } from '../config/settings.js';
import {
  areExactSamePersonName,
  formatCompactDisplayName,
  isCanonicalMemberIdString,
  isTwhMemberIdString,
  matchesMemberIdentity,
  normalizeFullName,
  normalizeMemberRef,
  resolveRosterMemberByIdentity,
  toDisplayName,
} from './identity.js';

/**
 * Normalize TroopWebHost and in-app driving direction aliases onto a single vocabulary.
 */
export function normalizeAuditDrivingDirection(val) {
  const s = String(val || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'both' || s === 'to and from' || s === 'to/from' || s === 'round trip' || s === 'roundtrip') return 'Both';
  if (s === 'to' || s === 'to only' || s === 'outbound') return 'To Only';
  if (s === 'from' || s === 'from only' || s === 'return') return 'From Only';
  if (s === 'not driving' || s === 'none' || s === 'no' || s === 'not') return 'Not Driving';
  return String(val || '').trim();
}

export function toTwhDrivingDirection(val) {
  const s = String(val || '').trim();
  if (!s || /^not\s*driving$/i.test(s)) return '';
  if (/^to(\s*only)?$/i.test(s)) return 'To';
  if (/^from(\s*only)?$/i.test(s)) return 'From';
  if (/^(both|to\s*(and|&|\/)\s*from)$/i.test(s)) return 'Both';
  return s;
}

export function getDrivingLegFlags(val) {
  const s = String(val || '').trim();
  if (/^not\s*driving$/i.test(s)) return { drivesTo: false, drivesFrom: false };
  if (/^to(\s*only)?$/i.test(s)) return { drivesTo: true, drivesFrom: false };
  if (/^from(\s*only)?$/i.test(s)) return { drivesTo: false, drivesFrom: true };
  return { drivesTo: true, drivesFrom: true };
}

/**
 * Convert TroopWebHost total seatbelts (includes driver seat) to passenger seats.
 */
export function normalizeTwhTotalSeatsToPassengerSeats(rawSeats, drivingToFrom = '') {
  if (rawSeats === null || rawSeats === undefined || rawSeats === '') return null;
  const n = Number(rawSeats);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (normalizeAuditDrivingDirection(drivingToFrom) === 'Not Driving') return 0;
  return Math.max(0, Math.round(n) - 1);
}

export function normalizeEventLogistics(raw = {}, defaultGasCostPerMile = DEFAULT_APP_SETTINGS.defaultGasCostPerMile) {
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

export function findDriverSidecarKey(eventState, identity) {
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

export function findDriverSidecar(eventState, identity) {
  const key = findDriverSidecarKey(eventState, identity);
  return key && eventState?.drivers ? eventState.drivers[key] : null;
}

export function findMemberMapKey(memberMap, member) {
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

export function findFamilyAttendanceKey(savedFamAtt, member) {
  return findMemberMapKey(savedFamAtt, member);
}

export function findFamilyAttendanceEntry(savedFamAtt, member) {
  const key = findMemberMapKey(savedFamAtt, member);
  return key && savedFamAtt ? savedFamAtt[key] : null;
}

export function findScoutTravelKey(scoutTravelMap, member) {
  return findMemberMapKey(scoutTravelMap, member);
}

export function findScoutTravelEntry(scoutTravelMap, member) {
  const key = findMemberMapKey(scoutTravelMap, member);
  return key && scoutTravelMap ? scoutTravelMap[key] : null;
}

export function normalizeLegTravelPlan(v) {
  const clean = String(v || '').trim().toLowerCase();
  if (clean === 'own_ride' || clean === 'own') return 'own_ride';
  if (clean === 'needs_ride' || clean === 'needs') return 'needs_ride';
  return '';
}

export function buildDefaultTravelPlanView(rawEntry = null) {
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

export function normalizeSeatRequestsList(rawList) {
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

export function getPendingSeatRequestsForScout(seatRequests, scoutRef, assignedToDriver = '', assignedFromDriver = '') {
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

export function getPendingSeatRequestsForDriver(seatRequests, driverRef) {
  const list = normalizeSeatRequestsList(seatRequests);
  return list.filter((r) => r.status === 'pending' && matchesMemberIdentity({
    memberId: r.driverId || r.driverKey,
    twhMemberId: r.driverTwhMemberId,
    name: r.driverName,
  }, driverRef));
}

export function applyScoutTravelAndComputeStats({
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

/**
 * Overlay canonical app-owned driver records (`schemaVersion: 2, source: 'app'`, or all
 * sidecar records when `twhCommentImportEnabled === false`) onto the carpool graph.
 *
 * When `twhCommentImportEnabled === true`, live TWH comments remain untouched for drivers
 * without a canonical app record, while canonical app records take precedence and surface
 * a non-blocking `twhExternalDrift` indicator when TWH text differs from `lastProjectedComment`.
 */
export function mergeCanonicalDriverStateIntoCarpool({
  drivers = [],
  scouts = [],
  adults = [],
  eventState = null,
  rosterSummary = null,
  nameMap = {},
  twhCommentImportEnabled = true,
  areCommentsFunctionallyEquivalent = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase(),
} = {}) {
  const sidecarDrivers = (eventState?.drivers && typeof eventState.drivers === 'object')
    ? eventState.drivers
    : {};
  const entries = Object.entries(sidecarDrivers).filter(([, rec]) => rec && typeof rec === 'object');

  const isAppCanonical = (rec) => rec.source === 'app' || !twhCommentImportEnabled;

  // Build mutable shallow copies of drivers
  const nextDrivers = drivers.map((d) => ({ ...d }));
  let anyCanonicalApplied = false;

  const unwrapRiderName = (r) => (typeof r === 'string' ? r : (r?.originalName || r?.name || r?.matchedName || '')).trim();
  const buildRiderObj = (rawId, rawName, idx) => {
    const cleanId = String(rawId || '').trim();
    const cleanName = String(rawName || '').trim();
    const rosterRec = rosterSummary
      ? (cleanId ? resolveRosterMemberByIdentity(rosterSummary, cleanId) : null)
        || (cleanName ? resolveRosterMemberByIdentity(rosterSummary, { name: cleanName }) : null)
      : null;
    const finalName = rosterRec?.name || cleanName || cleanId;
    const finalId = rosterRec?.twhMemberId || rosterRec?.memberId || (isTwhMemberIdString(cleanId) ? cleanId.toLowerCase() : (cleanId || null));
    const isAdult = rosterRec ? Boolean(rosterRec.isAdult) : Boolean(cleanId && /^adult:/i.test(cleanId));
    return {
      memberId: finalId,
      twhMemberId: rosterRec?.twhMemberId || (isTwhMemberIdString(cleanId) ? cleanId.toLowerCase() : null),
      name: finalName,
      originalName: finalName,
      matchedName: finalName,
      displayName: toDisplayName(finalName),
      compactName: formatCompactDisplayName(finalName, nameMap),
      isAdult,
      source: 'app',
      index: idx,
    };
  };

  const resolveLegRiders = (idsArr, namesArr) => {
    const ids = Array.isArray(idsArr) ? idsArr : [];
    const names = Array.isArray(namesArr) ? namesArr : [];
    const len = Math.max(ids.length, names.length);
    const out = [];
    const seen = new Set();
    for (let i = 0; i < len; i += 1) {
      const obj = buildRiderObj(ids[i] || '', names[i] || '', i);
      const dedupKey = (obj.twhMemberId || obj.memberId || normalizeFullName(obj.name)).toLowerCase();
      if (!dedupKey || seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      out.push(obj);
    }
    return out;
  };

  for (const [sidecarKey, rec] of entries) {
    if (!isAppCanonical(rec)) continue;
    anyCanonicalApplied = true;

    const identityRef = {
      twhMemberId: rec.twhMemberId || (isTwhMemberIdString(sidecarKey) ? sidecarKey.toLowerCase() : ''),
      memberId: rec.driverId || sidecarKey,
      userId: rec.userId || '',
      name: rec.driverName || (!isCanonicalMemberIdString(sidecarKey) ? sidecarKey : ''),
    };

    let idx = nextDrivers.findIndex((d) => matchesMemberIdentity(d, identityRef));
    let target;
    if (idx >= 0) {
      target = { ...nextDrivers[idx] };
    } else {
      const rosterRec = rosterSummary ? resolveRosterMemberByIdentity(rosterSummary, identityRef) : null;
      target = {
        memberId: rosterRec?.memberId || rec.driverId || sidecarKey || null,
        twhMemberId: rosterRec?.twhMemberId || rec.twhMemberId || (isTwhMemberIdString(sidecarKey) ? sidecarKey.toLowerCase() : null),
        userId: rosterRec?.userId || rec.userId || null,
        name: rosterRec?.name || rec.driverName || sidecarKey,
        attending: rec.attending === 'N' ? 'N' : 'Y',
        drivingToFrom: rec.drivingToFrom || 'To and From',
        seats: 0,
        comment: rec.twhComment || '',
        phone: rosterRec?.phone || '',
        cellPhone: rosterRec?.cellPhone || '',
        homePhone: rosterRec?.homePhone || '',
        workPhone: rosterRec?.workPhone || '',
        email: rosterRec?.email || '',
        email2: rosterRec?.email2 || '',
        registeredVehicle: rosterRec?.vehicle || '',
        leadership: rosterRec?.leadership || '',
        licensePlate: rosterRec?.licensePlate || '',
        driverLicense: rosterRec?.driverLicense || '',
        sytStatus: rosterRec?.sytStatus || 'None',
        stateTraining: rosterRec?.stateTraining || 'None',
        bsaRegistered: rosterRec?.registered || 'No',
        isCompliant: false,
        relatedScouts: [],
      };
      idx = nextDrivers.length;
      nextDrivers.push(target);
    }

    const rawTwhComment = String(target.comment || '').trim();
    const expectedComment = String(rec.twhProjection?.lastProjectedComment ?? rec.twhComment ?? '').trim();
    if (
      twhCommentImportEnabled
      && rawTwhComment
      && !areCommentsFunctionallyEquivalent(rawTwhComment, expectedComment)
    ) {
      target.twhExternalDrift = {
        detected: true,
        twhComment: rawTwhComment,
        lastProjectedComment: expectedComment,
      };
    } else if (target.twhExternalDrift) {
      delete target.twhExternalDrift;
    }

    const rawDir = String(rec.drivingToFrom || target.drivingToFrom || 'To and From').trim();
    const isNotDriving = /not\s+driving/i.test(rawDir);
    const isToOnly = /^to(\s*only)?$/i.test(rawDir);
    const isFromOnly = /^from(\s*only)?$/i.test(rawDir);
    const canonicalDir = isNotDriving
      ? 'Not Driving'
      : (isToOnly ? 'To Only' : (isFromOnly ? 'From Only' : 'To and From'));

    const toSeats = (isNotDriving || isFromOnly)
      ? 0
      : (Number.isFinite(Number(rec.toSeats)) ? Math.max(0, Number(rec.toSeats)) : Math.max(0, Number(rec.passengerSeats) || 0));
    const fromSeats = (isNotDriving || isToOnly)
      ? 0
      : (Number.isFinite(Number(rec.fromSeats)) ? Math.max(0, Number(rec.fromSeats)) : Math.max(0, Number(rec.passengerSeats) || 0));
    const maxPassSeats = isNotDriving ? 0 : Math.max(toSeats, fromSeats);
    const attending = rec.attending === 'N' ? 'N' : 'Y';

    const claimedRidersTo = (isNotDriving || isFromOnly) ? [] : resolveLegRiders(rec.toRiderIds, rec.toRiders);
    const claimedRidersFrom = (isNotDriving || isToOnly) ? [] : resolveLegRiders(rec.fromRiderIds, rec.fromRiders);
    const claimedScoutsTo = claimedRidersTo.filter((r) => !r.isAdult);
    const claimedScoutsFrom = claimedRidersFrom.filter((r) => !r.isAdult);
    const claimedAdultsTo = claimedRidersTo.filter((r) => r.isAdult);
    const claimedAdultsFrom = claimedRidersFrom.filter((r) => r.isAdult);

    const openSeatsTo = (attending === 'Y' && !isNotDriving && !isFromOnly)
      ? Math.max(0, toSeats - claimedRidersTo.length)
      : 0;
    const openSeatsFrom = (attending === 'Y' && !isNotDriving && !isToOnly)
      ? Math.max(0, fromSeats - claimedRidersFrom.length)
      : 0;

    target.source = 'app';
    target.schemaVersion = rec.schemaVersion || 2;
    target.memberId = target.memberId || rec.driverId || sidecarKey || null;
    target.twhMemberId = target.twhMemberId || rec.twhMemberId || (isTwhMemberIdString(sidecarKey) ? sidecarKey.toLowerCase() : null);
    target.attending = attending;
    target.drivingToFrom = canonicalDir;
    target.passengerSeats = maxPassSeats;
    target.seats = isNotDriving ? 0 : maxPassSeats + 1;
    target.toSeats = toSeats;
    target.fromSeats = fromSeats;
    target.openSeatsTo = openSeatsTo;
    target.openSeatsFrom = openSeatsFrom;
    target.openSeats = isToOnly
      ? openSeatsTo
      : (isFromOnly ? openSeatsFrom : Math.min(openSeatsTo, openSeatsFrom));
    target.claimedRidersTo = claimedRidersTo;
    target.claimedRidersFrom = claimedRidersFrom;
    target.claimedScoutsTo = claimedScoutsTo;
    target.claimedScoutsFrom = claimedScoutsFrom;
    target.assignedScoutsTo = claimedScoutsTo.map((r) => r.name);
    target.assignedScoutsFrom = claimedScoutsFrom.map((r) => r.name);
    target.claimedAdultsTo = claimedAdultsTo;
    target.claimedAdultsFrom = claimedAdultsFrom;
    target.departureToTime = rec.departureToTime || '';
    target.departureToPlace = rec.departureToPlace || '';
    target.departureFromTime = rec.departureFromTime || '';
    target.departureFromPlace = rec.departureFromPlace || '';
    target.cargoNotes = rec.cargoNotes || '';
    target.extendedNotes = rec.extendedNotes || '';
    target.shortNote = rec.shortNote || '';
    target.cleanNote = rec.extendedNotes || rec.shortNote || '';
    target.twhProjection = rec.twhProjection || null;
    target.clarificationNeeded = false;
    target.clarificationReasons = [];
    if (rec.updatedAt) target.updatedAt = rec.updatedAt;
    if (rec.updatedBy) target.updatedBy = rec.updatedBy;

    nextDrivers[idx] = target;
  }

  // If no canonical app records were merged and comment import is enabled, keep parser output verbatim.
  if (!anyCanonicalApplied && twhCommentImportEnabled) {
    return null;
  }

  // Recompute scout assignments, duplicate rider claims, and carpool totals consistently
  const scoutToDrivers = new Map();
  const scoutFromDrivers = new Map();
  const riderToClaims = new Map();
  const riderFromClaims = new Map();
  const adultRiderKeys = new Set();

  const matchScoutRecord = (rider) => {
    const rName = unwrapRiderName(rider);
    return scouts.find((s) => matchesMemberIdentity(s, typeof rider === 'object' ? rider : { name: rName }));
  };

  for (const d of nextDrivers) {
    if (d.attending === 'N' || /not\s+driving/i.test(String(d.drivingToFrom || ''))) continue;
    const toList = Array.isArray(d.claimedRidersTo) && d.claimedRidersTo.length
      ? d.claimedRidersTo
      : (Array.isArray(d.claimedScoutsTo) ? d.claimedScoutsTo : []);
    const fromList = Array.isArray(d.claimedRidersFrom) && d.claimedRidersFrom.length
      ? d.claimedRidersFrom
      : (Array.isArray(d.claimedScoutsFrom) ? d.claimedScoutsFrom : []);

    for (const r of toList) {
      const rName = unwrapRiderName(r);
      const rKey = normalizeFullName(rName);
      if (!rKey) continue;
      if (r?.isAdult) {
        adultRiderKeys.add(rKey);
        continue;
      }
      if (!riderToClaims.has(rKey)) riderToClaims.set(rKey, { name: rName, drivers: [] });
      const entry = riderToClaims.get(rKey);
      if (!entry.drivers.includes(d.name)) entry.drivers.push(d.name);

      const sRec = matchScoutRecord(r);
      if (sRec) {
        const list = scoutToDrivers.get(sRec.name) || [];
        if (!list.includes(d.name)) list.push(d.name);
        scoutToDrivers.set(sRec.name, list);
      }
    }

    for (const r of fromList) {
      const rName = unwrapRiderName(r);
      const rKey = normalizeFullName(rName);
      if (!rKey) continue;
      if (r?.isAdult) {
        adultRiderKeys.add(rKey);
        continue;
      }
      if (!riderFromClaims.has(rKey)) riderFromClaims.set(rKey, { name: rName, drivers: [] });
      const entry = riderFromClaims.get(rKey);
      if (!entry.drivers.includes(d.name)) entry.drivers.push(d.name);

      const sRec = matchScoutRecord(r);
      if (sRec) {
        const list = scoutFromDrivers.get(sRec.name) || [];
        if (!list.includes(d.name)) list.push(d.name);
        scoutFromDrivers.set(sRec.name, list);
      }
    }
  }

  const duplicateRiderClaims = [];
  for (const [k, info] of riderToClaims.entries()) {
    if (info.drivers.length > 1) {
      duplicateRiderClaims.push({ name: info.name, leg: 'TO', drivers: info.drivers });
    }
  }
  for (const [k, info] of riderFromClaims.entries()) {
    if (info.drivers.length > 1) {
      duplicateRiderClaims.push({ name: info.name, leg: 'FROM', drivers: info.drivers });
    }
  }

  let assignedScoutsCount = 0;
  const nextScouts = scouts.map((s) => {
    const toDrvs = scoutToDrivers.get(s.name) || [];
    const fromDrvs = scoutFromDrivers.get(s.name) || [];
    const assignedDriverTo = toDrvs[0] || '';
    const assignedDriverFrom = fromDrvs[0] || '';
    let rideDirection = '';
    if (assignedDriverTo && assignedDriverFrom) {
      rideDirection = assignedDriverTo === assignedDriverFrom ? 'Both' : 'Split';
    } else if (assignedDriverTo) {
      rideDirection = 'To';
    } else if (assignedDriverFrom) {
      rideDirection = 'From';
    }
    const assignedDriver = assignedDriverTo || assignedDriverFrom || '';
    const isDuplicate = toDrvs.length > 1 || fromDrvs.length > 1;
    if (s.attending !== 'N' && (assignedDriverTo || assignedDriverFrom)) {
      assignedScoutsCount += 1;
    }
    return {
      ...s,
      assignedDriver,
      assignedDriverTo,
      assignedDriverFrom,
      rideDirection,
      rideStatus: assignedDriver ? 'Assigned' : 'Unassigned',
      isDuplicate,
      duplicateDriversTo: toDrvs.length > 1 ? toDrvs : [],
      duplicateDriversFrom: fromDrvs.length > 1 ? fromDrvs : [],
    };
  });

  const totalSeatsOffered = nextDrivers.reduce((sum, d) => {
    if (d.attending !== 'Y' || /not\s+driving/i.test(String(d.drivingToFrom || ''))) return sum;
    const cap = Number(d.seats) || 0;
    return cap > 0 ? sum + Math.max(0, cap - 1) : sum;
  }, 0);

  const totalOpenSeats = nextDrivers
    .filter((d) => d.attending === 'Y' && !/not\s+driving/i.test(String(d.drivingToFrom || '')))
    .reduce((sum, d) => sum + (Number(d.openSeats) || 0), 0);

  const clarificationsNeeded = nextDrivers
    .filter((d) => d.clarificationNeeded)
    .map((d) => ({
      driver: d.name,
      reasons: d.clarificationReasons || [],
      comment: d.comment || '',
    }));

  return {
    drivers: nextDrivers,
    scouts: nextScouts,
    totalSeatsOffered,
    totalOpenSeats,
    adultRidersCount: adultRiderKeys.size,
    assignedScoutsCount,
    clarificationsNeeded,
    duplicateRiderClaims,
  };
}

export function buildCanonicalMyCarSummary({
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
  const preferSidecar = mySidecar?.source === 'app' || myDriver?.source === 'app';

  const toRidersSource = isNotDriving || isFromOnly
    ? []
    : (preferSidecar && Array.isArray(mySidecar?.toRiders)
      ? mySidecar.toRiders
      : (myDriver?.claimedRidersTo || myDriver?.claimedScoutsTo || myDriver?.assignedScoutsTo || mySidecar?.toRiders || []));
  const fromRidersSource = isNotDriving || isToOnly
    ? []
    : (preferSidecar && Array.isArray(mySidecar?.fromRiders)
      ? mySidecar.fromRiders
      : (myDriver?.claimedRidersFrom || myDriver?.claimedScoutsFrom || myDriver?.assignedScoutsFrom || mySidecar?.fromRiders || []));

  const toRidersRaw = toRidersSource.map(unwrapRiderName).filter(Boolean);
  const fromRidersRaw = fromRidersSource.map(unwrapRiderName).filter(Boolean);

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

export function detectDriverRiderConflicts({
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
    twhMemberId: isTwhMemberIdString(driverId) ? String(driverId).trim().toLowerCase() : '',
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

/**
 * Strip group-wide compliance fields from an event carpool payload unless the viewer is a Coordinator or Site Admin.
 * Own-family records remain intact so Parents/Drivers see their own warnings in Family Spotlight.
 */
export function sanitizeCarpoolForViewer(carpool, user) {
  const canViewGroupCompliance = Boolean(user?.capabilities?.canCoordinate || user?.capabilities?.canAdmin);
  if (canViewGroupCompliance || !carpool || typeof carpool !== 'object') {
    return { ...carpool, canViewGroupCompliance };
  }

  const myName = String(user?.name || user?.displayName || '').trim();
  const myEmail = String(user?.verifiedEmail || user?.email || '').trim().toLowerCase();
  const linked = Array.isArray(user?.relatedScouts) ? user.relatedScouts : [];
  const isFamilyPerson = (name, relatedAdults) => {
    if (myName && areExactSamePersonName(name, myName)) return true;
    if (linked.some((sc) => areExactSamePersonName(typeof sc === 'string' ? sc : (sc?.name || sc?.displayName || ''), name))) {
      return true;
    }
    if (Array.isArray(relatedAdults)) {
      return relatedAdults.some((p) => (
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
      allergies: _alg,
      dietary: _diet,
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
      allergies: _alg,
      dietary: _diet,
      ...rest
    } = a;
    return rest;
  };
  const sanitizeScout = (s) => {
    if (isFamilyPerson(s.name, s.relatedAdults)) return s;
    const {
      eventCompliance: _ec,
      permissionGiven: _perm,
      medicalNeeded: _medNeed,
      medicalPartA: _medA,
      medicalPartB: _medB,
      medicalPartC: _medC,
      bsaRegistered: _bsa,
      bsaRegistrationEnds: _bsaEnd,
      allergies: _alg,
      dietary: _diet,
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
    roster: Array.isArray(carpool.roster) ? carpool.roster.map((m) => (m?.isAdult ? sanitizeAdult(m) : m)) : carpool.roster,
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
