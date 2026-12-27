import { DEFAULT_APP_SETTINGS, clampIntSetting } from '../config/settings.js';
import {
  buildCanonicalMemberId,
  extract10DigitPhones,
  getNameVariations,
  normalizeFullName,
  toDisplayName,
} from './identity.js';

export const DEFAULT_TROOP_TIMEZONE = 'America/Los_Angeles';

export function evaluateStateTrainingStatus(trainingInfo) {
  if (!trainingInfo) return 'None';
  if (trainingInfo.hasAb506 && trainingInfo.hasLiveScan) {
    return 'Current';
  }
  if (trainingInfo.hasAb506 || trainingInfo.hasLiveScan) {
    return 'Incomplete';
  }
  return 'None';
}

export function parseEventDate(dateStr) {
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

export function getZonedYmd(date, timeZone = DEFAULT_TROOP_TIMEZONE) {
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

export function zonedLocalToEpochMs(year, month1, day, hour = 0, minute = 0, second = 0, timeZone = DEFAULT_TROOP_TIMEZONE) {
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

export function parseTwhSignupDate(raw, { timeZone = DEFAULT_TROOP_TIMEZONE } = {}) {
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

export function evaluateEventSignupWindow(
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

export function parseComplianceDate(raw) {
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

export function formatShortDate(dt) {
  if (!dt || isNaN(dt.getTime())) return '';
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${m}/${d}/${dt.getFullYear()}`;
}

export function computeMedFormExpiryDate(completedDate) {
  if (!completedDate || isNaN(completedDate.getTime())) return null;
  return new Date(completedDate.getFullYear() + 1, completedDate.getMonth() + 1, 0, 23, 59, 59);
}

export function evaluateExpiryStatus(expiryDate, targetDate, nowDate = new Date()) {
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

export function evaluateMemberCompliance(member = {}, opts = {}) {
  const nowDate = opts.nowDate instanceof Date ? opts.nowDate : new Date();
  const targetDate = opts.targetDate instanceof Date ? opts.targetDate : nowDate;
  const eventDurationHours = Number(opts.eventDurationHours) || 0;
  const annualMedFormDeadline = String(opts.annualMedFormDeadline || '').trim();
  const adultTrainingInfo = opts.adultTrainingInfo || null;
  const trainingDataLoaded = opts.trainingDataLoaded !== false;
  const isAdult = Boolean(member?.isAdult);

  const bsaRaw = String(member?.bsaRegistrationEnds || '').trim();
  const bsaEndsDt = parseComplianceDate(bsaRaw);
  const bsaEval = bsaEndsDt
    ? evaluateExpiryStatus(bsaEndsDt, targetDate, nowDate)
    : (String(member?.registered || '').toLowerCase() === 'yes' || member?.bsaId
      ? { status: 'current', expiredBeforeTarget: false, alreadyExpired: false, expiresBeforeTarget: false, daysRemaining: null, expiresAt: bsaRaw }
      : { status: 'missing', expiredBeforeTarget: true, alreadyExpired: false, expiresBeforeTarget: false, daysRemaining: null, expiresAt: '' });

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

  // Booster Plan (informational, non-blocking — CA AB 435, 2-state parent declaration)
  const rawBoosterStatus = String(member?.boosterStatus || member?.profile?.boosterStatus || '').trim();
  const booster = member?.isAdult
    ? null
    : {
      status: rawBoosterStatus === 'needs_booster' ? 'needs_booster' : 'unset',
      label: rawBoosterStatus === 'needs_booster' ? 'Needs Booster' : '',
    };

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

export function resolveAdultTrainingInfo(trainingMap, memberName) {
  if (!(trainingMap instanceof Map) || !memberName) return null;
  const direct = trainingMap.get(String(memberName).toLowerCase());
  if (direct) return direct;
  for (const v of getNameVariations(memberName)) {
    if (trainingMap.has(v)) return trainingMap.get(v);
  }
  return null;
}

export function buildDueReminders({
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
