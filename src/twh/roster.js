import crypto from 'node:crypto';
import { CACHE_POLICY, SECURITY_POLICY, evaluateCapabilitiesFromPolicy } from '../config/policies.js';
import { DEFAULT_APP_SETTINGS } from '../config/settings.js';
import {
  NICKNAMES,
  normalizeFullName,
  toDisplayName,
  extract10DigitPhones,
  cleanAndDedupePhones,
  areExactSamePersonName,
  getNameVariations,
  getOrderedNameLookupKeys,
  buildRoleAwareNameIndex,
  lookupMemberInRoleIndex,
  isCanonicalMemberIdString,
  isTwhMemberIdString,
  normalizeMemberRef,
  buildCanonicalMemberId,
  resolveRosterMemberByIdentity,
} from '../domain/identity.js';
import {
  evaluateStateTrainingStatus,
  parseComplianceDate,
} from '../domain/compliance.js';
import {
  parseCsv,
  getFirstAndLast,
  buildEasyFormBasePayload,
  parseOnLoadRequiredRules,
  applyEasyFormOnLoadRules,
  buildEasyFormSubmitOptions,
  extractTwhFormValidationError,
  loadCheerio,
} from './session.js';

export const ROSTER_CACHE_HARD_MAX_AGE_MS = CACHE_POLICY.server.rosterCacheHardMaxAgeMs || (14 * 24 * 60 * 60 * 1000);
export const MEMBER_DIRECTORY_TTL_MS = CACHE_POLICY.server.memberDirectoryTtlMs || CACHE_POLICY.server.memberPhotosTtlMs;
export const TWH_MEMBER_IDS_TTL_MS = CACHE_POLICY.server.twhMemberIdsTtlMs;
export const TWH_MEMBER_PHOTOS_TTL_MS = CACHE_POLICY.server.memberPhotosTtlMs;
export const PROFILE_FORM_WARMUP_TTL_MS = CACHE_POLICY.server.profileFormWarmupTtlMs;

export function computeCrossReferenceMaps(crossRef52053Buffer, crossRef52055Buffer, membersByName, membersList = null) {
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
          relationship: String(relationship || '').trim() || 'Related',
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
          relationship: String(relationship || '').trim() || 'Related',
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

/**
 * Compute authoritative TWH security maps from:
 *  - Menu_Item_ID=45973 (User Permissions Report CSV: User Name, User ID, Role, Role Description)
 *  - Menu_Item_ID=46073 (Task Role Report CSV: Authorized Task, Task Description, Role, Role Description)
 */

export function computeSecurityMaps(userPerm45973Buffer, taskRole46073Buffer, membersByName, membersList = null) {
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
    const adultRoleHints = new Set((SECURITY_POLICY.adultRoleHints || []).map((r) => String(r).toLowerCase()));
    const scoutRoleHints = new Set((SECURITY_POLICY.scoutRoleHints || []).map((r) => String(r).toLowerCase()));
    const adultFallbackRoles = new Set((SECURITY_POLICY.adultFallbackRoles || []).map((r) => String(r).toLowerCase()));

    for (const [uidKey, entry] of grouped.entries()) {
      // Link to authoritative roster member using role-aware lookup (note: Scouts can hold Site Administrator)
      const hasAdultRole = entry.roles.some((r) => adultRoleHints.has(String(r).toLowerCase()));
      const hasScoutRole = entry.roles.some((r) => scoutRoleHints.has(String(r).toLowerCase()));
      const expectedIsAdult = (hasScoutRole && !hasAdultRole)
        ? false
        : (hasAdultRole && !hasScoutRole ? true : null);
      const member = lookupMemberInRoleIndex(roleIndex, entry.rawName, expectedIsAdult, membersByName);

      const canonicalName = member?.name || entry.rawName;
      const isAdult = member
        ? Boolean(member.isAdult)
        : (hasScoutRole && !hasAdultRole
          ? false
          : entry.roles.some((r) => adultFallbackRoles.has(String(r).toLowerCase())));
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

export function resolveUserCapabilities(userRecord, securityMaps) {
  return evaluateCapabilitiesFromPolicy(userRecord, securityMaps, SECURITY_POLICY);
}

export function computeRosterSummary(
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

export function computeRosterBundleHash({
  rosterCsv = '',
  crossRef52053Csv = null,
  crossRef52055Csv = null,
  userPerm45973Csv = null,
  taskRole46073Csv = null,
} = {}) {
  return crypto
    .createHash('sha256')
    .update(String(rosterCsv || ''))
    .update('\0')
    .update(String(crossRef52053Csv || ''))
    .update('\0')
    .update(String(crossRef52055Csv || ''))
    .update('\0')
    .update(String(userPerm45973Csv || ''))
    .update('\0')
    .update(String(taskRole46073Csv || ''))
    .digest('hex');
}

export function isWithinHardCacheAge(savedAtMs, hardMaxAgeMs = ROSTER_CACHE_HARD_MAX_AGE_MS) {
  return Boolean(
    savedAtMs
    && Number.isFinite(savedAtMs)
    && (Date.now() - savedAtMs < hardMaxAgeMs),
  );
}

export function parseAdultTrainingCsv(text) {
  const rows = parseCsv(String(text || ''));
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
  return { rows, trainingMap };
}

export const TWH_MEMBER_EDIT_ALLOWLIST = {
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

export async function parseFormListMemberLinks(html, { isAdult, menuItemId, formId }) {
  const cheerio = await loadCheerio();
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

export function computeMemberPhotosHash(byKey = {}, byName = {}) {
  const sortEntries = (obj) => (
    obj && typeof obj === 'object'
      ? Object.entries(obj).sort(([a], [b]) => a.localeCompare(b))
      : []
  );
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([sortEntries(byKey), sortEntries(byName)]))
    .digest('hex');
}

export function computeMemberDirectoryHash(items = [], byKey = {}, byName = {}) {
  const sortEntries = (obj) => (
    obj && typeof obj === 'object'
      ? Object.entries(obj).sort(([a], [b]) => a.localeCompare(b))
      : []
  );
  const sortedItems = Array.isArray(items)
    ? [...items].sort((a, b) => `${a.isAdult ? 'a' : 's'}:${a.memberId}`.localeCompare(`${b.isAdult ? 'a' : 's'}:${b.memberId}`))
    : [];
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ items: sortedItems, photos: { byKey: sortEntries(byKey), byName: sortEntries(byName) } }))
    .digest('hex');
}

export async function isFormListStillPaginated(html) {
  if (!html || typeof html !== 'string') return false;
  const cheerio = await loadCheerio();
  const $ = cheerio.load(html);
  return $('a[href*="GoToSectionPageNumber"]').length > 0;
}

export function mergeDirectorySnapshotSafely({
  prevItemsMap = new Map(),
  prevPhotosByKey = new Map(),
  prevPhotosByName = new Map(),
  nextItems = [],
  nextPhotosByKey = {},
  nextPhotosByName = {},
  rolesScraped = ['adult', 'scout'],
  stillPaginatedRoles = [],
} = {}) {
  const scrapedSet = new Set((rolesScraped || ['adult', 'scout']).filter((r) => r === 'adult' || r === 'scout'));
  const paginatedSet = new Set((stillPaginatedRoles || []).filter((r) => r === 'adult' || r === 'scout'));
  const prevByKeyObj = Object.fromEntries(prevPhotosByKey instanceof Map ? prevPhotosByKey.entries() : Object.entries(prevPhotosByKey || {}));
  const prevByNameObj = Object.fromEntries(prevPhotosByName instanceof Map ? prevPhotosByName.entries() : Object.entries(prevPhotosByName || {}));
  const nextByKeyObj = nextPhotosByKey && typeof nextPhotosByKey === 'object' ? nextPhotosByKey : {};
  const nextByNameObj = nextPhotosByName && typeof nextPhotosByName === 'object' ? nextPhotosByName : {};

  const splitByRole = (obj) => {
    const adult = {};
    const scout = {};
    const other = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k.startsWith('adult:')) adult[k] = v;
      else if (k.startsWith('scout:')) scout[k] = v;
      else other[k] = v;
    }
    return { adult, scout, other };
  };

  const prevKeySplit = splitByRole(prevByKeyObj);
  const prevNameSplit = splitByRole(prevByNameObj);
  const nextKeySplit = splitByRole(nextByKeyObj);
  const nextNameSplit = splitByRole(nextByNameObj);

  const mergedByKey = {};
  const mergedByName = {};
  let anyRolePreservedPhotos = false;
  let anyRolePreservedIds = false;

  for (const r of ['adult', 'scout']) {
    if (!scrapedSet.has(r)) {
      Object.assign(mergedByKey, prevKeySplit[r]);
      Object.assign(mergedByName, prevNameSplit[r]);
      continue;
    }
    const prevCount = Math.max(Object.keys(prevKeySplit[r]).length, Object.keys(prevNameSplit[r]).length);
    const nextCount = Math.max(Object.keys(nextKeySplit[r]).length, Object.keys(nextNameSplit[r]).length);
    const preserveRolePhotos = paginatedSet.has(r)
      || nextCount === 0
      || (prevCount >= 5 && nextCount < Math.floor(prevCount * 0.75));
    if (preserveRolePhotos) {
      if (prevCount > 0) anyRolePreservedPhotos = true;
      Object.assign(mergedByKey, prevKeySplit[r], nextKeySplit[r]);
      Object.assign(mergedByName, prevNameSplit[r], nextNameSplit[r]);
    } else {
      Object.assign(mergedByKey, nextKeySplit[r]);
      Object.assign(mergedByName, nextNameSplit[r]);
    }
  }
  if (anyRolePreservedPhotos) {
    Object.assign(mergedByKey, prevKeySplit.other, nextKeySplit.other);
    Object.assign(mergedByName, prevNameSplit.other, nextNameSplit.other);
  } else {
    Object.assign(mergedByKey, nextKeySplit.other);
    Object.assign(mergedByName, nextNameSplit.other);
  }

  const prevMap = prevItemsMap instanceof Map ? prevItemsMap : new Map();
  const prevItemsByRole = { adult: [], scout: [] };
  for (const [k, item] of prevMap.entries()) {
    const rk = item?.isAdult ? 'adult' : (String(k).startsWith('adult:') ? 'adult' : 'scout');
    prevItemsByRole[rk].push(item);
  }
  const cleanNextItems = Array.isArray(nextItems) ? nextItems.filter((it) => it && it.memberId && it.name) : [];
  const nextItemsByRole = { adult: [], scout: [] };
  for (const item of cleanNextItems) {
    nextItemsByRole[item.isAdult ? 'adult' : 'scout'].push(item);
  }

  const mergedItemsMap = new Map();
  for (const r of ['adult', 'scout']) {
    if (!scrapedSet.has(r)) {
      for (const item of prevItemsByRole[r]) mergedItemsMap.set(`${r}:${item.memberId}`, item);
      continue;
    }
    const prevRoleCount = prevItemsByRole[r].length;
    const nextRoleCount = nextItemsByRole[r].length;
    const preserveRoleIds = paginatedSet.has(r)
      || nextRoleCount === 0
      || (prevRoleCount >= 10 && nextRoleCount < Math.floor(prevRoleCount * 0.7));
    if (preserveRoleIds) {
      if (prevRoleCount > 0) anyRolePreservedIds = true;
      for (const item of prevItemsByRole[r]) mergedItemsMap.set(`${r}:${item.memberId}`, item);
    }
    for (const item of nextItemsByRole[r]) mergedItemsMap.set(`${r}:${item.memberId}`, item);
  }

  return {
    byKey: mergedByKey,
    byName: mergedByName,
    items: Array.from(mergedItemsMap.values()),
    preservedPreviousPhotos: anyRolePreservedPhotos,
    preservedPreviousIds: anyRolePreservedIds,
  };
}

export async function parseMemberPhotosFromHtml(html, isAdult = true) {
  const byKey = {};
  const byName = {};
  if (!html || typeof html !== 'string') return { byKey, byName };
  const cheerio = await loadCheerio();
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

export function createTwhRoster({
  storage,
  cache,
  diagnosticsLogger = null,
  canRecordAutoServerDiag = () => false,
  isTestEnvironment = false,
  getAppSettings,
  getCachedAppSettings,
  getTroopWebHostConfig,
  getTroopWebHostRootUrl,
  authenticateTroopWebHost,
  invalidateTwhSession,
  downloadReportExport,
  downloadRosterExport,
}) {
  let activeMemberPhotosPromise = null;
  let activeMemberPhotosHydratePromise = null;
  let lastMemberPhotosHash = null;
  let activeMemberDirectoryHydratePromise = null;
  let activeMemberDirectoryRefreshPromise = null;
  let lastMemberDirectoryHash = null;
  let activeAdultTrainingHydratePromise = null;
  let lastAdultTrainingHash = null;
  const activeProfileWarmupPromises = new Map();
  let profileRosterRefreshTimer = null;
  let activeRosterPromise = null;
  let activeAdultTrainingPromise = null;
  const activeTwhMemberIdPromises = new Map();

  function isRosterCacheFresh() {
    return Boolean(cache.rosterBuffer) && Date.now() - cache.rosterTimestamp < cache.rosterTtlMs;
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

  function attachTwhMemberIdsToRosterSummary(summary) {
    if (!summary?.membersByName) {
      return summary;
    }
    const hasIdMap = cache.twhMemberIdMap instanceof Map && cache.twhMemberIdMap.size > 0;
    const hasPhotos = cache.memberPhotosByKey.size > 0 || cache.memberPhotosByName.size > 0;
    if (!hasIdMap && !hasPhotos) {
      return summary;
    }
    if (!(summary.membersById instanceof Map)) summary.membersById = new Map();
    if (!(summary.membersByUserId instanceof Map)) summary.membersByUserId = new Map();

    const allMembers = new Set(Array.isArray(summary.members) ? summary.members : []);
    for (const m of summary.membersByName.values()) {
      if (m) allMembers.add(m);
    }
    const uniqueMembers = Array.from(allMembers);
    for (const memberObj of uniqueMembers) {
      if (!memberObj || !memberObj.name) continue;
      if (hasIdMap) {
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
      if (hasPhotos) {
        const photos = resolveMemberPhotoUrls(memberObj);
        if (photos.photoThumbUrl) {
          memberObj.photoThumbUrl = photos.photoThumbUrl;
          memberObj.photoUrl = photos.photoUrl;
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
        if (m.photoThumbUrl) {
          item.photoThumbUrl = m.photoThumbUrl;
          item.photoUrl = m.photoUrl;
        }
      }
      if (!item.photoThumbUrl && hasPhotos) {
        const photos = resolveMemberPhotoUrls({
          memberId: item.memberId,
          twhMemberId: item.twhMemberId,
          twhNumericId: item.twhNumericId,
          name: item.name,
          displayName: item.displayName,
          isAdult: Boolean(isAdultTarget),
        });
        if (photos.photoThumbUrl) {
          item.photoThumbUrl = photos.photoThumbUrl;
          item.photoUrl = photos.photoUrl;
        }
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

  const attachMemberDirectoryToRosterSummary = attachTwhMemberIdsToRosterSummary;

  let lastRosterBundleHash = null;

  async function hydrateRosterFromStorage() {
    try {
      let hydratedFromLegacy = false;
      let bundle = await storage.getRosterCache('roster-bundle').catch(() => null);
      if (!bundle || !bundle.rosterCsv) {
        bundle = await storage.getCache('roster-bundle').catch(() => null);
        if (bundle && bundle.rosterCsv) hydratedFromLegacy = true;
      }
      if (!bundle || !bundle.rosterCsv) return null;
      if (bundle.cachedAt) {
        const savedAtMs = Date.parse(bundle.cachedAt);
        if (!isWithinHardCacheAge(savedAtMs)) {
          return null;
        }
      }
      const needsDir = cache.twhMemberIdRolesLoaded.size < 2
        || (cache.memberPhotosByKey.size === 0 && cache.memberPhotosByName.size === 0);
      if (needsDir) {
        await hydrateMemberDirectoryFromStorage().catch(() => false);
      }
      const rosterBuffer = Buffer.from(bundle.rosterCsv, 'utf8');
      const crossRef52053Buffer = bundle.crossRef52053Csv ? Buffer.from(bundle.crossRef52053Csv, 'utf8') : null;
      const crossRef52055Buffer = bundle.crossRef52055Csv ? Buffer.from(bundle.crossRef52055Csv, 'utf8') : null;
      const userPerm45973Buffer = bundle.userPerm45973Csv ? Buffer.from(bundle.userPerm45973Csv, 'utf8') : null;
      const taskRole46073Buffer = bundle.taskRole46073Csv ? Buffer.from(bundle.taskRole46073Csv, 'utf8') : null;
      // Do NOT seed lastRosterBundleHash from legacy cache/roster-bundle.json so the next
      // refresh writes the bundle into cache/roster/roster-bundle.json even if CSVs are unchanged.
      lastRosterBundleHash = hydratedFromLegacy
        ? null
        : (bundle.contentHash || computeRosterBundleHash(bundle));
      const summary = computeRosterSummary(
        rosterBuffer,
        crossRef52053Buffer,
        crossRef52055Buffer,
        userPerm45973Buffer,
        taskRole46073Buffer,
      );
      attachMemberDirectoryToRosterSummary(summary);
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
    if (!(getCachedAppSettings?.() || null)) await getAppSettings().catch(() => null);
    // Stale-While-Revalidate: if rosterSummary is already in RAM and forceRefresh is false,
    // return it immediately (<5ms) even if a background TWH refresh is currently in flight.
    if (!forceRefresh && cache.rosterSummary) {
      const fresh = isRosterCacheFresh();
      if (!fresh && !activeRosterPromise && !isTestEnvironment) {
        getRosterData(true).catch(() => {});
      }
      return {
        buffer: cache.rosterBuffer,
        summary: cache.rosterSummary,
        cachedAt: new Date(cache.rosterTimestamp).toISOString(),
        fresh,
      };
    }

    // Tier 1 Hydrate-First Policy: if in-memory cache is cold, hydrate instantly from cache/roster/roster-bundle.json
    // (up to 14-day hard expiry ceiling) and trigger a non-blocking background TWH refresh if older than soft TTL.
    if (!forceRefresh && !cache.rosterSummary) {
      const hydrated = await hydrateRosterFromStorage();
      if (hydrated) {
        if (!isRosterCacheFresh() && !activeRosterPromise && !isTestEnvironment) {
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
      if ((cache.twhMemberIdRolesLoaded.size < 2 || (cache.memberPhotosByKey.size === 0 && cache.memberPhotosByName.size === 0)) && !isTestEnvironment) {
        await hydrateMemberDirectoryFromStorage().catch(() => false);
      }
      attachMemberDirectoryToRosterSummary(summary);
      if (!isTestEnvironment && !isMemberDirectoryFresh() && !activeMemberDirectoryRefreshPromise) {
        refreshMemberDirectoryFromTwh({ forceRefresh: true }).catch(() => {});
      }

      cache.rosterBuffer = rosterBuffer;
      cache.crossRef52053Buffer = crossRef52053Buffer;
      cache.crossRef52055Buffer = crossRef52055Buffer;
      cache.userPerm45973Buffer = userPerm45973Buffer;
      cache.taskRole46073Buffer = taskRole46073Buffer;
      cache.rosterSummary = summary;
      cache.rosterTimestamp = Date.now();

      const cachedAtIso = new Date(cache.rosterTimestamp).toISOString();
      const rosterBundlePayload = {
        cachedAt: cachedAtIso,
        rosterCsv: rosterBuffer.toString('utf8'),
        crossRef52053Csv: crossRef52053Buffer ? crossRef52053Buffer.toString('utf8') : null,
        crossRef52055Csv: crossRef52055Buffer ? crossRef52055Buffer.toString('utf8') : null,
        userPerm45973Csv: userPerm45973Buffer ? userPerm45973Buffer.toString('utf8') : null,
        taskRole46073Csv: taskRole46073Buffer ? taskRole46073Buffer.toString('utf8') : null,
      };
      const nextBundleHash = computeRosterBundleHash(rosterBundlePayload);
      rosterBundlePayload.contentHash = nextBundleHash;

      // Content-hash gate: skip persisting unchanged roster bundles (avoids noisy 379 KB GitHub commits)
      const bundleChanged = nextBundleHash !== lastRosterBundleHash;
      if (bundleChanged) {
        lastRosterBundleHash = nextBundleHash;
        storage.setRosterCache('roster-bundle', rosterBundlePayload).catch((err) => {
          console.warn('[Storage] Failed to persist cache/roster/roster-bundle.json:', err.message);
        });
      }

      if (canRecordAutoServerDiag()) {
        diagnosticsLogger.record({
          level: 'info',
          source: 'twh',
          category: 'roster_refresh',
          message: `Refreshed troop roster from TroopWebHost (${summary?.totalMembers ?? 0} members${bundleChanged ? ', updated snapshot' : ', unchanged'}).`,
        });
      }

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

  function isAdultTrainingFresh() {
    return Boolean(
      cache.adultTrainingMap
      && cache.adultTrainingTimestamp
      && (Date.now() - cache.adultTrainingTimestamp < cache.adultTrainingTtlMs),
    );
  }

  async function hydrateAdultTrainingFromStorage() {
    if (activeAdultTrainingHydratePromise) return activeAdultTrainingHydratePromise;
    activeAdultTrainingHydratePromise = (async () => {
      try {
        const saved = await storage.getRosterCache('adult-training').catch(() => null);
        if (!saved || typeof saved !== 'object' || !saved.csvText) return false;
        const savedAtMs = saved.cachedAt ? Date.parse(saved.cachedAt) : 0;
        if (!isWithinHardCacheAge(savedAtMs)) return false;
        const { trainingMap } = parseAdultTrainingCsv(saved.csvText);
        if (trainingMap.size === 0) return false;
        cache.adultTrainingMap = trainingMap;
        cache.adultTrainingTimestamp = savedAtMs;
        lastAdultTrainingHash = saved.contentHash || crypto.createHash('sha256').update(String(saved.csvText)).digest('hex');
        return true;
      } catch {
        return false;
      } finally {
        activeAdultTrainingHydratePromise = null;
      }
    })();
    return activeAdultTrainingHydratePromise;
  }

  async function getAdultTrainingData(forceRefresh = false) {
    await getAppSettings().catch(() => null);

    if (!forceRefresh && cache.adultTrainingMap) {
      if (!isAdultTrainingFresh() && !isTestEnvironment && !activeAdultTrainingPromise) {
        getAdultTrainingData(true).catch(() => {});
      }
      return cache.adultTrainingMap;
    }

    if (!forceRefresh && !cache.adultTrainingMap) {
      const hydrated = await hydrateAdultTrainingFromStorage().catch(() => false);
      if (hydrated) {
        if (!isAdultTrainingFresh() && !isTestEnvironment && !activeAdultTrainingPromise) {
          getAdultTrainingData(true).catch(() => {});
        }
        return cache.adultTrainingMap;
      }
      if (isTestEnvironment) {
        return cache.adultTrainingMap || new Map();
      }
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
        let { rows, trainingMap } = parseAdultTrainingCsv(text);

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
          ({ rows, trainingMap } = parseAdultTrainingCsv(text));
        }

        if (trainingMap.size > 0) {
          const nowMs = Date.now();
          cache.adultTrainingMap = trainingMap;
          cache.adultTrainingTimestamp = nowMs;
          const nextHash = crypto.createHash('sha256').update(String(text)).digest('hex');
          if (nextHash !== lastAdultTrainingHash) {
            lastAdultTrainingHash = nextHash;
            storage.setRosterCache('adult-training', {
              cachedAt: new Date(nowMs).toISOString(),
              contentHash: nextHash,
              csvText: text,
            }).catch((err) => {
              console.warn('[Storage] Failed to persist cache/roster/adult-training.json:', err.message);
            });
          }
        }
        return cache.adultTrainingMap || trainingMap;
      } catch (err) {
        console.error('Failed to fetch adult training data from TWH:', err.message);
        return cache.adultTrainingMap || new Map();
      } finally {
        activeAdultTrainingPromise = null;
      }
    })();

    return activeAdultTrainingPromise;
  }

  async function fetchFormListExpandedHtml(client, loginUrl, rootUrl, { menuItemId, timeoutMs = 25000 }) {
    const listPath = `/FormList.aspx?Menu_Item_ID=${menuItemId}&Stack=0`;
    const listUrl = new URL(listPath, loginUrl).toString();

    const attemptExpand = async () => {
      const res = await client.get(listUrl, {
        headers: { Referer: `${rootUrl}/Index.htm` },
        timeout: { request: 20000 },
      });
      let bodyStr = String(res.body || '');
      const cheerio = await loadCheerio();
      const $ = cheerio.load(bodyStr);
      if (bodyStr.includes('FormLogin') || ($('table').length === 0 && !bodyStr.includes('FormList'))) {
        const err = new Error('TroopWebHost session expired while fetching member directory.');
        err.isSessionExpired = true;
        throw err;
      }

      const hasPagination = $('select[name="SelectRowsPerPage"], a[href*="GoToSectionPageNumber"]').length > 0;
      let stillPaginated = false;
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
        stillPaginated = await isFormListStillPaginated(bodyStr);
      }
      return { bodyStr, stillPaginated };
    };

    const first = await attemptExpand();
    if (!first.stillPaginated) return first.bodyStr;
    const retry = await attemptExpand();
    return retry.bodyStr.length >= first.bodyStr.length ? retry.bodyStr : first.bodyStr;
  }

  async function fetchAllFormListMembers(client, loginUrl, rootUrl, opts) {
    const bodyStr = await fetchFormListExpandedHtml(client, loginUrl, rootUrl, { menuItemId: opts.menuItemId });
    return await parseFormListMemberLinks(bodyStr, opts);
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

  function isMemberPhotosCacheFresh() {
    return Boolean(
      cache.memberPhotosTimestamp
      && (Date.now() - cache.memberPhotosTimestamp < MEMBER_DIRECTORY_TTL_MS)
      && (cache.memberPhotosByKey.size > 0 || cache.memberPhotosByName.size > 0),
    );
  }

  function isMemberDirectoryFresh() {
    const hasBothRoles = cache.twhMemberIdRolesLoaded.has('adult') && cache.twhMemberIdRolesLoaded.has('scout');
    const idsFresh = hasBothRoles
      && cache.twhMemberIdMap instanceof Map
      && cache.twhMemberIdMapTimestamp
      && (Date.now() - cache.twhMemberIdMapTimestamp < MEMBER_DIRECTORY_TTL_MS);
    return Boolean(idsFresh && isMemberPhotosCacheFresh());
  }

  function applyLegacyMemberIdsPayload(saved, { replace = false } = {}) {
    if (!saved || !Array.isArray(saved.items) || saved.items.length === 0) return false;
    const savedAtMs = saved.cachedAt ? Date.parse(saved.cachedAt) : 0;
    if (!isWithinHardCacheAge(savedAtMs)) return false;

    if (replace) {
      cache.twhMemberIdItemsByKey.clear();
      cache.twhMemberIdRolesLoaded.clear();
    }
    const storedRoles = new Set(
      Array.isArray(saved.roles)
        ? saved.roles.filter((r) => r === 'adult' || r === 'scout')
        : [],
    );
    for (const item of saved.items) {
      if (!item || !item.memberId || !item.name) continue;
      const rk = item.isAdult ? 'adult' : 'scout';
      const key = `${rk}:${item.memberId}`;
      // Merge without clobbering already-loaded in-memory roles
      if (replace || !cache.twhMemberIdRolesLoaded.has(rk) || !cache.twhMemberIdItemsByKey.has(key)) {
        cache.twhMemberIdItemsByKey.set(key, item);
      }
      if (!Array.isArray(saved.roles)) {
        storedRoles.add(rk);
      }
    }
    for (const r of storedRoles) {
      cache.twhMemberIdRolesLoaded.add(r);
    }
    if (cache.twhMemberIdItemsByKey.size === 0) return false;
    rebuildTwhMemberIdMapFromItems();
    cache.twhMemberIdMapTimestamp = Math.max(cache.twhMemberIdMapTimestamp || 0, savedAtMs);
    return true;
  }

  function applyLegacyMemberPhotosPayload(saved) {
    if (!saved || typeof saved !== 'object') return false;
    const savedAtMs = saved.cachedAt ? Date.parse(saved.cachedAt) : 0;
    if (!isWithinHardCacheAge(savedAtMs)) return false;
    const byKeyObj = (saved.byKey && typeof saved.byKey === 'object') ? saved.byKey : {};
    const byNameObj = (saved.byName && typeof saved.byName === 'object') ? saved.byName : {};
    const keyEntries = Object.entries(byKeyObj);
    const nameEntries = Object.entries(byNameObj);
    if (keyEntries.length === 0 && nameEntries.length === 0) return false;
    cache.memberPhotosByKey = new Map(keyEntries);
    cache.memberPhotosByName = new Map(nameEntries);
    cache.memberPhotosTimestamp = savedAtMs;
    lastMemberPhotosHash = saved.contentHash || computeMemberPhotosHash(byKeyObj, byNameObj);
    return true;
  }

  async function hydrateMemberDirectoryFromStorage({ replace = false } = {}) {
    if (!replace && activeMemberDirectoryHydratePromise) return activeMemberDirectoryHydratePromise;
    const run = (async () => {
      try {
        const saved = await storage.getRosterCache('member-directory').catch(() => null);
        if (saved && typeof saved === 'object') {
          const savedAtMs = saved.cachedAt ? Date.parse(saved.cachedAt) : 0;
          if (!isWithinHardCacheAge(savedAtMs)) return false;
          const loadedIds = applyLegacyMemberIdsPayload(
            { cachedAt: saved.cachedAt, roles: saved.roles, items: saved.items },
            { replace },
          );
          const photosObj = (saved.photos && typeof saved.photos === 'object') ? saved.photos : {};
          const loadedPhotos = applyLegacyMemberPhotosPayload({
            cachedAt: saved.cachedAt,
            byKey: photosObj.byKey,
            byName: photosObj.byName,
          });
          if (loadedIds || loadedPhotos) {
            lastMemberDirectoryHash = saved.contentHash || computeMemberDirectoryHash(
              saved.items || [],
              photosObj.byKey || {},
              photosObj.byName || {},
            );
            if (cache.rosterSummary) {
              attachMemberDirectoryToRosterSummary(cache.rosterSummary);
            }
            return true;
          }
          return false;
        }

        // Zero-downtime legacy fallback while migrating from cache/twh-member-{ids,photos}.json
        const [legacyIds, legacyPhotos] = await Promise.all([
          storage.getCache('twh-member-ids').catch(() => null),
          storage.getCache('twh-member-photos').catch(() => null),
        ]);
        const loadedLegacyIds = applyLegacyMemberIdsPayload(legacyIds, { replace });
        const loadedLegacyPhotos = applyLegacyMemberPhotosPayload(legacyPhotos);
        if ((loadedLegacyIds || loadedLegacyPhotos) && cache.rosterSummary) {
          attachMemberDirectoryToRosterSummary(cache.rosterSummary);
        }
        return loadedLegacyIds || loadedLegacyPhotos;
      } catch {
        return false;
      }
    })();

    if (replace) return run;
    activeMemberDirectoryHydratePromise = run.finally(() => {
      activeMemberDirectoryHydratePromise = null;
    });
    return activeMemberDirectoryHydratePromise;
  }

  async function hydrateTwhMemberIdMapFromStorage({ replace = false } = {}) {
    const prevCount = cache.twhMemberIdItemsByKey.size;
    const ok = await hydrateMemberDirectoryFromStorage({ replace });
    return Boolean(ok && (cache.twhMemberIdItemsByKey.size > 0 || prevCount > 0));
  }

  async function hydrateMemberPhotosFromStorage() {
    const ok = await hydrateMemberDirectoryFromStorage({ replace: false });
    return Boolean(ok && (cache.memberPhotosByKey.size > 0 || cache.memberPhotosByName.size > 0));
  }

  async function ensureRosterSnapshotHydrated({ includeTraining = false, backgroundRefresh = true } = {}) {
    const needRoster = !cache.rosterSummary;
    const needDir = (cache.twhMemberIdRolesLoaded.size < 2)
      || (cache.memberPhotosByKey.size === 0 && cache.memberPhotosByName.size === 0);
    const needTraining = Boolean(includeTraining && !cache.adultTrainingMap);

    if (needRoster || needDir || needTraining) {
      await Promise.all([
        needRoster ? hydrateRosterFromStorage().catch(() => null) : Promise.resolve(null),
        needDir ? hydrateMemberDirectoryFromStorage().catch(() => false) : Promise.resolve(false),
        needTraining ? hydrateAdultTrainingFromStorage().catch(() => false) : Promise.resolve(false),
      ]);
    }

    if (cache.rosterSummary) {
      attachMemberDirectoryToRosterSummary(cache.rosterSummary);
    }

    if (backgroundRefresh && !isTestEnvironment) {
      if (cache.rosterSummary && !isRosterCacheFresh() && !activeRosterPromise) {
        getRosterData(true).catch(() => {});
      }
      if (!isMemberDirectoryFresh() && !activeMemberDirectoryRefreshPromise) {
        refreshMemberDirectoryFromTwh({ forceRefresh: true }).catch(() => {});
      }
      if (includeTraining && cache.adultTrainingMap && !isAdultTrainingFresh() && !activeAdultTrainingPromise) {
        getAdultTrainingData(true).catch(() => {});
      }
    }

    return {
      hasRoster: Boolean(cache.rosterSummary),
      hasDirectory: cache.twhMemberIdItemsByKey.size > 0 || cache.memberPhotosByKey.size > 0 || cache.memberPhotosByName.size > 0,
      hasTraining: Boolean(cache.adultTrainingMap),
    };
  }

  async function ensureMemberPhotosHydrated({ backgroundRefresh = true } = {}) {
    await ensureRosterSnapshotHydrated({ includeTraining: false, backgroundRefresh });
    return cache.memberPhotosByKey.size > 0 || cache.memberPhotosByName.size > 0;
  }

  function resolveMemberPhotoUrls(member) {
    if (!member) return { photoThumbUrl: '', photoUrl: '' };
    const rolePrefix = member.isAdult ? 'adult:' : 'scout:';
    const candidateKeys = [];
    for (const rawId of [member.twhMemberId, member.memberId, member.twhNumericId]) {
      const id = String(rawId || '').trim();
      if (!id) continue;
      candidateKeys.push(id);
      if (!/^(?:adult|scout):/i.test(id)) {
        candidateKeys.push(`${rolePrefix}${id}`);
      }
    }
    let thumb = '';
    for (const k of candidateKeys) {
      const hit = cache.memberPhotosByKey.get(k);
      if (hit) { thumb = hit; break; }
    }
    if (!thumb) {
      for (const rawName of [member.name, member.displayName]) {
        if (!rawName) continue;
        for (const v of getNameVariations(rawName)) {
          const hit = cache.memberPhotosByName.get(`${rolePrefix}${v}`)
            || cache.memberPhotosByName.get(v)
            || '';
          if (hit) { thumb = hit; break; }
        }
        if (!thumb) {
          const norm = normalizeFullName(rawName);
          if (norm) {
            thumb = cache.memberPhotosByName.get(`${rolePrefix}${norm}`)
              || cache.memberPhotosByName.get(norm)
              || '';
          }
        }
        if (thumb) break;
      }
    }
    if (!thumb && member.photoThumbUrl) {
      thumb = String(member.photoThumbUrl || '').trim();
    }
    if (!thumb || !/^https:\/\/troopwebhost\.blob\.core\.windows\.net\//i.test(thumb)) {
      return { photoThumbUrl: '', photoUrl: '' };
    }
    return {
      photoThumbUrl: thumb,
      photoUrl: thumb.replace('/Thumbnails/', '/'),
    };
  }

  async function refreshMemberDirectoryFromTwh({ forceRefresh = false } = {}) {
    if (!forceRefresh && isMemberDirectoryFresh()) {
      return { byKey: cache.memberPhotosByKey, byName: cache.memberPhotosByName, idMap: cache.twhMemberIdMap };
    }
    if (!forceRefresh && !cache.memberPhotosTimestamp && !cache.twhMemberIdMapTimestamp) {
      const hydrated = await hydrateMemberDirectoryFromStorage();
      if (hydrated) {
        if (!isMemberDirectoryFresh() && !isTestEnvironment && !activeMemberDirectoryRefreshPromise) {
          refreshMemberDirectoryFromTwh({ forceRefresh: true }).catch(() => {});
        }
        return { byKey: cache.memberPhotosByKey, byName: cache.memberPhotosByName, idMap: cache.twhMemberIdMap };
      }
    }
    if (isTestEnvironment) {
      return { byKey: cache.memberPhotosByKey, byName: cache.memberPhotosByName, idMap: cache.twhMemberIdMap };
    }
    if (activeMemberDirectoryRefreshPromise) return activeMemberDirectoryRefreshPromise;

    activeMemberDirectoryRefreshPromise = (async () => {
      try {
        const config = getTroopWebHostConfig();
        // Use a dedicated disposable session (cacheSession = false) so concurrent CSV exports,
        // carpool loads, or Form 3707 warmups cannot overwrite TWH's server-side Stack=0 state.
        let session = await authenticateTroopWebHost(config, true, false);

        const expectedAdultCount = Number(cache.rosterSummary?.adultsCount || 0);
        const expectedScoutCount = Number(cache.rosterSummary?.scoutsCount || 0);
        const isRoleIncomplete = async (html, links, expectedCount) => (
          !html
          || await isFormListStillPaginated(html)
          || (expectedCount >= 20 && links.length < Math.floor(expectedCount * 0.85))
        );

        const scrapeSingleRole = async (roleOpts, expectedCount) => {
          const fetchOnce = async (sess) => {
            const html = await fetchFormListExpandedHtml(sess.client, sess.loginUrl, sess.rootUrl, { menuItemId: roleOpts.menuItemId });
            const links = html ? await parseFormListMemberLinks(html, roleOpts) : [];
            return { html, links, incomplete: await isRoleIncomplete(html, links, expectedCount) };
          };

          let first;
          try {
            first = await fetchOnce(session);
          } catch (err) {
            if (err?.isSessionExpired) {
              session = await authenticateTroopWebHost(config, true, false);
              first = await fetchOnce(session);
            } else {
              throw err;
            }
          }

          if (!first.incomplete) return first;

          // Retry incomplete role once on a fresh disposable session and keep whichever returned more members
          try {
            session = await authenticateTroopWebHost(config, true, false);
            const retry = await fetchOnce(session);
            return retry.links.length >= first.links.length ? retry : first;
          } catch {
            return first;
          }
        };

        // Sequential scrapes avoid colliding on TWH's server-side Stack=0 state across roles
        const adultRes = await scrapeSingleRole({ isAdult: true, menuItemId: 45883, formId: 127 }, expectedAdultCount);
        const scoutRes = await scrapeSingleRole({ isAdult: false, menuItemId: 45882, formId: 110 }, expectedScoutCount);

        const adultHtml = adultRes.html;
        const scoutHtml = scoutRes.html;
        const adultLinks = adultRes.links;
        const scoutLinks = scoutRes.links;

        const incompleteRoles = [];
        if (adultRes.incomplete) incompleteRoles.push('adult');
        if (scoutRes.incomplete) incompleteRoles.push('scout');

        const aMap = await parseMemberPhotosFromHtml(adultHtml, true);
        const sMap = await parseMemberPhotosFromHtml(scoutHtml, false);

        const merged = mergeDirectorySnapshotSafely({
          prevItemsMap: cache.twhMemberIdItemsByKey,
          prevPhotosByKey: cache.memberPhotosByKey,
          prevPhotosByName: cache.memberPhotosByName,
          nextItems: [...adultLinks, ...scoutLinks],
          nextPhotosByKey: { ...aMap.byKey, ...sMap.byKey },
          nextPhotosByName: { ...aMap.byName, ...sMap.byName },
          rolesScraped: ['adult', 'scout'],
          stillPaginatedRoles: incompleteRoles,
        });

        const hadPartialOrPreserved = Boolean(
          incompleteRoles.length > 0
          || merged.preservedPreviousPhotos
          || merged.preservedPreviousIds,
        );

        if (incompleteRoles.length > 0) {
          const msg = `Incomplete member directory scrape for [${incompleteRoles.join(', ')}] (got ${adultLinks.length}/${expectedAdultCount || '?'} adults, ${scoutLinks.length}/${expectedScoutCount || '?'} scouts); keeping prior entries and retrying next sweep.`;
          console.warn(`[Member Directory] ${msg}`);
          if (canRecordAutoServerDiag()) {
            diagnosticsLogger?.record?.({
              level: 'warn',
              source: 'twh',
              category: 'member_directory_incomplete',
              message: msg,
            });
          }
        }
        if (merged.preservedPreviousPhotos) {
          console.warn('[Member Directory] Partial/empty photo scrape detected; preserving existing cached photos.');
        }
        if (merged.preservedPreviousIds) {
          console.warn('[Member Directory] Partial/empty member ID scrape detected; preserving existing cached IDs.');
        }

        const nowMs = Date.now();
        cache.twhMemberIdItemsByKey.clear();
        for (const item of merged.items) {
          const rk = item.isAdult ? 'adult' : 'scout';
          cache.twhMemberIdItemsByKey.set(`${rk}:${item.memberId}`, item);
          cache.twhMemberIdRolesLoaded.add(rk);
        }
        if (merged.items.length > 0) {
          rebuildTwhMemberIdMapFromItems();
          if (!hadPartialOrPreserved) {
            cache.twhMemberIdMapTimestamp = nowMs;
          }
        }

        const photoCount = Object.keys(merged.byKey).length + Object.keys(merged.byName).length;
        if (photoCount > 0) {
          cache.memberPhotosByKey = new Map(Object.entries(merged.byKey));
          cache.memberPhotosByName = new Map(Object.entries(merged.byName));
          if (!hadPartialOrPreserved) {
            cache.memberPhotosTimestamp = nowMs;
          }
        }

        if (cache.rosterSummary) {
          attachMemberDirectoryToRosterSummary(cache.rosterSummary);
        }

        if (!hadPartialOrPreserved && (merged.items.length > 0 || photoCount > 0)) {
          const nextHash = computeMemberDirectoryHash(merged.items, merged.byKey, merged.byName);
          if (nextHash !== lastMemberDirectoryHash) {
            lastMemberDirectoryHash = nextHash;
            storage.setRosterCache('member-directory', {
              cachedAt: new Date(nowMs).toISOString(),
              contentHash: nextHash,
              roles: Array.from(cache.twhMemberIdRolesLoaded),
              items: merged.items,
              photos: {
                byKey: merged.byKey,
                byName: merged.byName,
              },
            }).catch((err) => {
              console.warn('[Storage] Failed to persist cache/roster/member-directory.json:', err.message);
            });
          }
        }
      } catch (err) {
        console.warn('[Member Directory] Refresh skipped:', err?.message || err);
      } finally {
        activeMemberDirectoryRefreshPromise = null;
      }
      return { byKey: cache.memberPhotosByKey, byName: cache.memberPhotosByName, idMap: cache.twhMemberIdMap };
    })();

    return activeMemberDirectoryRefreshPromise;
  }

  async function getMemberPhotosMap({ forceRefresh = false } = {}) {
    const res = await refreshMemberDirectoryFromTwh({ forceRefresh });
    return { byKey: res.byKey, byName: res.byName };
  }

  async function persistTwhMemberIdMapToStorage() {
    if (isTestEnvironment && process.env.ALLOW_DIRECTORY_PERSIST_IN_TEST !== 'true') return false;
    try {
      let byKey = Object.fromEntries(cache.memberPhotosByKey.entries());
      let byName = Object.fromEntries(cache.memberPhotosByName.entries());
      if (Object.keys(byKey).length === 0 && Object.keys(byName).length === 0) {
        const existing = await storage.getRosterCache('member-directory').catch(() => null);
        const existingPhotos = (existing?.photos && typeof existing.photos === 'object') ? existing.photos : {};
        if (existingPhotos.byKey && typeof existingPhotos.byKey === 'object') {
          byKey = { ...existingPhotos.byKey };
        }
        if (existingPhotos.byName && typeof existingPhotos.byName === 'object') {
          byName = { ...existingPhotos.byName };
        }
        if (Object.keys(byKey).length > 0 && cache.memberPhotosByKey.size === 0) {
          cache.memberPhotosByKey = new Map(Object.entries(byKey));
        }
        if (Object.keys(byName).length > 0 && cache.memberPhotosByName.size === 0) {
          cache.memberPhotosByName = new Map(Object.entries(byName));
        }
      }
      const items = Array.from(cache.twhMemberIdItemsByKey.values());
      const nextHash = computeMemberDirectoryHash(items, byKey, byName);
      if (nextHash === lastMemberDirectoryHash) return false;
      lastMemberDirectoryHash = nextHash;
      const payload = {
        cachedAt: new Date(cache.twhMemberIdMapTimestamp || Date.now()).toISOString(),
        contentHash: nextHash,
        roles: Array.from(cache.twhMemberIdRolesLoaded),
        items,
        photos: { byKey, byName },
      };
      await storage.setRosterCache('member-directory', payload);
      return true;
    } catch {
      // Non-blocking best-effort persistence
      return false;
    }
  }

  async function getTwhMemberIdMap(opts = false) {
    const { forceRefresh = false, role = 'all' } = typeof opts === 'boolean'
      ? { forceRefresh: opts, role: 'all' }
      : (opts || {});

    const normalizedRole = (role === 'adult' || role === 'scout') ? role : 'all';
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
      if (isFreshInMem() && hasNeededRoles(normalizedRole)) {
        return cache.twhMemberIdMap;
      }
      if (cache.twhMemberIdRolesLoaded.size < 2) {
        await hydrateTwhMemberIdMapFromStorage();
      }
      if (isFreshInMem() && hasNeededRoles(normalizedRole)) {
        return cache.twhMemberIdMap;
      }
    }

    const wantRoles = normalizedRole === 'adult'
      ? ['adult']
      : (normalizedRole === 'scout' ? ['scout'] : ['adult', 'scout']);
    const rolesToFetch = forceRefresh
      ? wantRoles
      : wantRoles.filter((rk) => !cache.twhMemberIdRolesLoaded.has(rk) || !isFreshInMem());

    if (rolesToFetch.length === 0 && cache.twhMemberIdMap instanceof Map) {
      return cache.twhMemberIdMap;
    }

    const dedupeKey = `${normalizedRole}:${forceRefresh ? 'force' : 'fill'}`;
    if (activeTwhMemberIdPromises.has(dedupeKey)) {
      return activeTwhMemberIdPromises.get(dedupeKey);
    }

    const promise = (async () => {
      // Ensure cached photos/IDs are hydrated even during forceRefresh so a cold-start ID-only
      // scrape never overwrites cache/roster/member-directory.json with empty photos.
      if (cache.memberPhotosByKey.size === 0 && cache.memberPhotosByName.size === 0) {
        await hydrateMemberDirectoryFromStorage({ replace: false }).catch(() => false);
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

      const merged = mergeDirectorySnapshotSafely({
        prevItemsMap: cache.twhMemberIdItemsByKey,
        prevPhotosByKey: cache.memberPhotosByKey,
        prevPhotosByName: cache.memberPhotosByName,
        nextItems: results.flat(),
        nextPhotosByKey: Object.fromEntries(cache.memberPhotosByKey.entries()),
        nextPhotosByName: Object.fromEntries(cache.memberPhotosByName.entries()),
        rolesScraped: rolesToFetch,
      });
      if (merged.preservedPreviousIds) {
        console.warn('[Member Directory] Partial/empty member ID scrape detected; preserving existing cached IDs.');
      }

      cache.twhMemberIdItemsByKey.clear();
      for (const item of merged.items) {
        const rk = item.isAdult ? 'adult' : 'scout';
        cache.twhMemberIdItemsByKey.set(`${rk}:${item.memberId}`, item);
      }
      for (const rk of rolesToFetch) {
        if (!merged.preservedPreviousIds || merged.items.some((it) => (it.isAdult ? 'adult' : 'scout') === rk)) {
          cache.twhMemberIdRolesLoaded.add(rk);
        }
      }

      const map = rebuildTwhMemberIdMapFromItems();
      if (merged.items.length > 0) {
        cache.twhMemberIdMapTimestamp = Date.now();
      }
      if (cache.rosterSummary) {
        attachTwhMemberIdsToRosterSummary(cache.rosterSummary);
      }
      persistTwhMemberIdMapToStorage().catch(() => {});
      return map;
    })().finally(() => {
      activeTwhMemberIdPromises.delete(dedupeKey);
    });

    activeTwhMemberIdPromises.set(dedupeKey, promise);
    return promise;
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
      const cheerio = await loadCheerio();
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
      const cheerio = await loadCheerio();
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
        ? await extractTwhFormValidationError(postBody)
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

  async function maybeRefreshStaleRosterCaches({ dryRun = false } = {}) {
    try {
      getTroopWebHostConfig();
    } catch {
      return { skipped: true, reason: 'twh_unconfigured', staleKeys: [], refreshed: [] };
    }

    await ensureRosterSnapshotHydrated({ includeTraining: true, backgroundRefresh: false }).catch(() => null);

    const rosterStale = !isRosterCacheFresh();
    const directoryStale = !isMemberDirectoryFresh();
    const trainingStale = !isAdultTrainingFresh();

    const staleKeys = [];
    if (rosterStale) staleKeys.push('roster');
    if (directoryStale) staleKeys.push('member-directory');
    if (trainingStale) staleKeys.push('adult-training');

    if (staleKeys.length === 0 || dryRun) {
      return { skipped: false, dryRun, staleKeys, refreshed: [] };
    }

    // Run sequentially so concurrent CSV/HTML requests don't collide on TWH's shared ASP.NET session state
    const tasks = [];
    if (rosterStale && !activeRosterPromise) {
      tasks.push({ key: 'roster', run: () => getRosterData(true) });
    }
    if (directoryStale && !activeMemberDirectoryRefreshPromise) {
      tasks.push({ key: 'member-directory', run: () => refreshMemberDirectoryFromTwh({ forceRefresh: true }) });
    }
    if (trainingStale && !activeAdultTrainingPromise) {
      tasks.push({ key: 'adult-training', run: () => getAdultTrainingData(true) });
    }

    const refreshed = [];
    for (const task of tasks) {
      try {
        await task.run();
        refreshed.push({ key: task.key, ok: true });
      } catch (err) {
        refreshed.push({ key: task.key, ok: false, error: err?.message || 'Refresh failed' });
      }
    }

    return { skipped: false, dryRun: false, staleKeys, refreshed };
  }

  function resetRosterContentHashes() {
    lastRosterBundleHash = null;
    lastAdultTrainingHash = null;
    lastMemberDirectoryHash = null;
    lastMemberPhotosHash = null;
  }

  function hasActiveRosterRefresh() {
    return Boolean(activeRosterPromise);
  }

  function hasActiveDirectoryRefresh() {
    return Boolean(activeMemberDirectoryRefreshPromise);
  }

  function hasActiveTrainingRefresh() {
    return Boolean(activeAdultTrainingPromise);
  }

  return {
    isRosterCacheFresh,
    fetchRosterFromTroopWebHost,
    attachTwhMemberIdsToRosterSummary,
    attachMemberDirectoryToRosterSummary,
    hydrateRosterFromStorage,
    getRosterData,
    isAdultTrainingFresh,
    hydrateAdultTrainingFromStorage,
    getAdultTrainingData,
    fetchFormListExpandedHtml,
    fetchAllFormListMembers,
    rebuildTwhMemberIdMapFromItems,
    isMemberPhotosCacheFresh,
    isMemberDirectoryFresh,
    applyLegacyMemberIdsPayload,
    applyLegacyMemberPhotosPayload,
    hydrateMemberDirectoryFromStorage,
    hydrateTwhMemberIdMapFromStorage,
    hydrateMemberPhotosFromStorage,
    ensureRosterSnapshotHydrated,
    ensureMemberPhotosHydrated,
    resolveMemberPhotoUrls,
    refreshMemberDirectoryFromTwh,
    getMemberPhotosMap,
    persistTwhMemberIdMapToStorage,
    getTwhMemberIdMap,
    lookupTwhMemberIdEntry,
    fetchMemberEditFormHtml,
    warmMemberProfileEditForm,
    updateMemberProfileInTWH,
    maybeRefreshStaleRosterCaches,
    resetRosterContentHashes,
    hasActiveRosterRefresh,
    hasActiveDirectoryRefresh,
    hasActiveTrainingRefresh,
  };
}
