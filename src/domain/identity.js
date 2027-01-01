export const NICKNAMES = {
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

export function normalizeFullName(name) {
  return (name || '').toLowerCase().replace(/[^a-z0-9]/g, ' ').trim().replace(/\s+/g, ' ');
}

export function toDisplayName(rawName) {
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

export function extract10DigitPhones(...values) {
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

export function cleanAndDedupePhones(...phoneInputs) {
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

export function formatCompactDisplayName(fullName, nameMap = {}) {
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

export function areExactSamePersonName(nameA, nameB) {
  if (!nameA || !nameB) return false;
  const tokensA = normalizeFullName(nameA).split(' ').filter(Boolean).sort();
  const tokensB = normalizeFullName(nameB).split(' ').filter(Boolean).sort();
  if (tokensA.length === 0 || tokensB.length === 0) return false;
  if (tokensA.length !== tokensB.length) return false;
  return tokensA.every((t, i) => t === tokensB[i]);
}

export function getNameVariations(rawName) {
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

  set.add(normalizeFullName(trimmed));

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

  for (const nick of nicknames) {
    const cleanNicks = nick.replace(/"/g, ' ').split(/\s+/).filter(Boolean);
    for (const cn of cleanNicks) {
      if (lastName) {
        addPair(lastName, cn);
      }
    }
  }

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

export function getOrderedNameLookupKeys(rawName) {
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

  add(trimmed.toLowerCase());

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

  for (const v of getNameVariations(trimmed)) {
    add(v);
  }
  return out;
}

export function buildRoleAwareNameIndex(membersByName, membersList = null) {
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

  for (const m of unique) {
    if (m?.name) put(m, String(m.name).trim().toLowerCase());
  }
  for (const m of unique) {
    if (!m?.name) continue;
    for (const v of getNameVariations(m.name)) put(m, v);
  }
  for (const m of unique) {
    if (!m?.firstName || !m?.lastName) continue;
    for (const v of getNameVariations(`${m.lastName}, ${m.firstName}`)) put(m, v);
    for (const v of getNameVariations(`${m.firstName} ${m.lastName}`)) put(m, v);
  }

  return { adults, scouts, all };
}

export function lookupMemberInRoleIndex(roleIndex, rawName, expectedIsAdult = null, fallbackMembersByName = null) {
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

export function isCanonicalMemberIdString(val) {
  return /^(adult|scout):\d+$|^user:[^\s]+$|^bsa:\d+$/i.test(String(val || '').trim());
}

export function isTwhMemberIdString(val) {
  return /^(adult|scout):\d+$/i.test(String(val || '').trim());
}

export function normalizeMemberRef(memberRef) {
  if (!memberRef) return { memberId: '', twhMemberId: '', userId: '', name: '' };
  if (typeof memberRef === 'string') {
    const s = memberRef.trim();
    if (isCanonicalMemberIdString(s)) {
      return {
        memberId: isTwhMemberIdString(s)
          ? s.toLowerCase()
          : (/^user:/i.test(s) ? `user:${s.slice(5).toLowerCase()}` : s),
        twhMemberId: isTwhMemberIdString(s) ? s.toLowerCase() : '',
        userId: /^user:/i.test(s) ? s.slice(5) : '',
        name: '',
      };
    }
    return { memberId: '', twhMemberId: '', userId: '', name: s };
  }
  const rawMemberId = String(memberRef.memberId || memberRef.driverId || memberRef.riderId || '').trim();
  const rawTwhId = String(memberRef.twhMemberId || '').trim();
  const normTwhId = isTwhMemberIdString(rawTwhId)
    ? rawTwhId.toLowerCase()
    : (isTwhMemberIdString(rawMemberId) ? rawMemberId.toLowerCase() : '');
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

export function matchesMemberIdentity(a, b) {
  if (!a || !b) return false;
  const refA = normalizeMemberRef(a);
  const refB = normalizeMemberRef(b);
  if (refA.twhMemberId && refB.twhMemberId) {
    return refA.twhMemberId === refB.twhMemberId;
  }
  if (refA.memberId && refB.memberId && isCanonicalMemberIdString(refA.memberId) && isCanonicalMemberIdString(refB.memberId)) {
    if (refA.memberId === refB.memberId) return true;
    if (isTwhMemberIdString(refA.memberId) && isTwhMemberIdString(refB.memberId)) {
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

export function buildCanonicalMemberId(member) {
  if (!member || typeof member !== 'object') return '';
  if (member.twhMemberId) return String(member.twhMemberId).trim();
  if (member.userId) return `user:${String(member.userId).trim().toLowerCase()}`;
  const bsaDigits = String(member.bsaId || '').replace(/\D/g, '');
  if (bsaDigits) return `bsa:${bsaDigits}`;
  return normalizeFullName(member.name || member.displayName || '');
}

export function resolveRosterMemberByIdentity(rosterSummary, ref, { isAdult = null } = {}) {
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

export function resolveCanonicalStorageId(ref, rosterSummary = null) {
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

function namesLooselyOverlap(ecName, adultName) {
  const ecDisp = toDisplayName(String(ecName || '').trim()).toLowerCase().replace(/[^a-z\s]/g, ' ').trim();
  const adDisp = toDisplayName(String(adultName || '').trim()).toLowerCase().replace(/[^a-z\s]/g, ' ').trim();
  const ecFirst = ecDisp.split(/\s+/).filter(Boolean)[0] || '';
  const adFirst = adDisp.split(/\s+/).filter(Boolean)[0] || '';
  if (!ecFirst || !adFirst) return false;
  if (ecFirst === adFirst) return true;
  if (ecFirst.length >= 3 && adFirst.length >= 3 && (ecFirst.startsWith(adFirst) || adFirst.startsWith(ecFirst))) {
    return true;
  }
  const ecNicks = Array.isArray(NICKNAMES[ecFirst]) ? NICKNAMES[ecFirst] : [];
  const adNicks = Array.isArray(NICKNAMES[adFirst]) ? NICKNAMES[adFirst] : [];
  return ecNicks.includes(adFirst) || adNicks.includes(ecFirst);
}

export function mergeEmergencyContactsWithRelated({
  relatedAdults = [],
  emergencyContact1 = '',
  emergencyContact1Phone = '',
  emergencyContact2 = '',
  emergencyContact2Phone = '',
} = {}) {
  const linkedAdults = (Array.isArray(relatedAdults) ? relatedAdults : []).map((p) => ({
    ...p,
    isEmergencyContact: Boolean(p?.isEmergencyContact),
  }));
  const emergencyContacts = [];
  const slots = [
    [emergencyContact1, emergencyContact1Phone, 1],
    [emergencyContact2, emergencyContact2Phone, 2],
  ];

  for (const [rawName, rawPhone, slot] of slots) {
    const ecName = String(rawName || '').trim();
    const ecPhoneClean = cleanAndDedupePhones(rawPhone || '');
    if (!ecName && !ecPhoneClean) continue;

    const ecDigits = extract10DigitPhones(ecPhoneClean);
    let target = null;

    // Pass 1: exact name match against authoritative related adults
    if (ecName) {
      target = linkedAdults.find((p) => (
        areExactSamePersonName(p.name, ecName)
        || (p.displayName && areExactSamePersonName(p.displayName, ecName))
      )) || null;
    }

    // Pass 2: 10-digit phone match with guarded name disambiguation (avoids merging unrelated relatives on shared landlines)
    if (!target && ecDigits.length > 0) {
      const phoneMatches = linkedAdults.filter((p) => {
        const allDigits = extract10DigitPhones(p.cellPhone, p.homePhone, p.workPhone, p.phone);
        return ecDigits.some((d) => allDigits.includes(d));
      });
      if (phoneMatches.length === 1) {
        const candidate = phoneMatches[0];
        const directDigits = extract10DigitPhones(candidate.cellPhone, candidate.workPhone);
        const matchedDirect = ecDigits.some((d) => directDigits.includes(d));
        if (matchedDirect || !ecName || namesLooselyOverlap(ecName, candidate.displayName || candidate.name)) {
          target = candidate;
        }
      } else if (phoneMatches.length > 1 && ecName) {
        const disambig = phoneMatches.filter((p) => namesLooselyOverlap(ecName, p.displayName || p.name));
        if (disambig.length === 1) {
          target = disambig[0];
        }
      }
    }

    if (target) {
      target.isEmergencyContact = true;
      target.emergencyContactOrder = target.emergencyContactOrder
        ? Math.min(target.emergencyContactOrder, slot)
        : slot;
      if (ecPhoneClean && ecDigits.length > 0) {
        const existingDigits = new Set(extract10DigitPhones(target.cellPhone, target.homePhone, target.workPhone, target.phone, target.emergencyPhone));
        const hasExtra = ecDigits.some((d) => !existingDigits.has(d));
        if (hasExtra) {
          target.emergencyPhone = cleanAndDedupePhones(target.emergencyPhone, ecPhoneClean);
        }
      }
      continue;
    }

    // Unmatched: keep as external emergency contact (deduped against earlier slot)
    const dupEc = emergencyContacts.find((ec) => {
      if (ecName && ec.name && areExactSamePersonName(ec.name, ecName)) return true;
      if (ecDigits.length > 0) {
        const existingEcDigits = extract10DigitPhones(ec.phone);
        if (ecDigits.some((d) => existingEcDigits.includes(d)) && (!ecName || namesLooselyOverlap(ecName, ec.displayName || ec.name))) {
          return true;
        }
      }
      return false;
    });
    if (dupEc) {
      dupEc.phone = cleanAndDedupePhones(dupEc.phone, ecPhoneClean);
    } else {
      emergencyContacts.push({
        name: ecName || 'Emergency Contact',
        displayName: ecName ? toDisplayName(ecName) : 'Emergency Contact',
        phone: ecPhoneClean,
        slot,
        isEmergencyContact: true,
      });
    }
  }

  return { relatedAdults: linkedAdults, emergencyContacts };
}
