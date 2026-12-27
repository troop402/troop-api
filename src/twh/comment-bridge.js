/**
 * Disposable TroopWebHost (TWH) Comment Bridge
 * ---------------------------------------------------------------------------
 * Isolates all legacy TWH 100-character comment parsing and best-effort
 * writeback formatting behind app settings flags:
 *   - twhCommentImportEnabled (default: true)
 *   - twhCommentWritebackEnabled (default: true)
 *
 * When the troop retires TWH comment parsing after beta validation, this
 * entire file can be deleted. See docs/TWH_COMMENT_RETIREMENT_PLAN.md.
 */
import {
  NICKNAMES,
  areExactSamePersonName,
  getNameVariations,
  normalizeFullName,
} from "../domain/identity.js";

export { NICKNAMES };

function firstMatches(token, candidateFirst) {
  if (!token || !candidateFirst) return false;
  const t = token.toLowerCase();
  const c = candidateFirst.toLowerCase();
  if (t === c) return true;
  const n1 = NICKNAMES[t] || [];
  if (n1.includes(c)) return true;
  const n2 = NICKNAMES[c] || [];
  if (n2.includes(t)) return true;
  return false;
}


function levenshteinDistance(s1, s2) {
  if (s1 === s2) return 0;
  if (!s1.length) return s2.length;
  if (!s2.length) return s1.length;
  const d = [];
  for (let i = 0; i <= s1.length; i++) d[i] = [i];
  for (let j = 0; j <= s2.length; j++) d[0][j] = j;
  for (let i = 1; i <= s1.length; i++) {
    for (let j = 1; j <= s2.length; j++) {
      const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
      d[i][j] = Math.min(
        d[i - 1][j] + 1,
        d[i - 1][j - 1] + cost,
        d[i][j - 1] + 1
      );
    }
  }
  return d[s1.length][s2.length];
}

function isLastNameMatch(candidateStr, actualLast) {
  if (!candidateStr || !actualLast) return false;
  const cNorm = candidateStr.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const aNorm = actualLast.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cNorm || !aNorm) return false;

  // Exact match
  if (cNorm === aNorm) return true;

  // Space-collapsed match (e.g. "dipasqualucci" vs "di pasqualucci")
  const cNoSpace = cNorm.replace(/\s+/g, '');
  const aNoSpace = aNorm.replace(/\s+/g, '');
  if (cNoSpace === aNoSpace) return true;

  // Suffix/main surname word for compound surnames (e.g. "pasqualucci" or "pasqulucci" vs "di pasqualucci")
  const aWords = aNorm.split(/\s+/);
  if (aWords.length > 1) {
    const mainWord = aWords[aWords.length - 1];
    if (cNorm === mainWord) return true;
    if (mainWord.length >= 6 && levenshteinDistance(cNorm, mainWord) <= 1) return true;
  }

  // Levenshtein distance on full / no-space string (minor typos)
  const minLen = Math.min(cNoSpace.length, aNoSpace.length);
  const maxLen = Math.max(cNoSpace.length, aNoSpace.length);
  if (minLen >= 5 && Math.abs(cNoSpace.length - aNoSpace.length) <= 1) {
    const dist = levenshteinDistance(cNoSpace, aNoSpace);
    if (dist <= 1) return true;
    if (maxLen >= 10 && dist <= 2) return true;
  }

  return false;
}

/**
 * Normalizes and splits a member name into clean first name, clean surname,
 * single-character initial, and display name.
 * Handles "Last, First [Middle]" and "First [Middle] Last" (including compound surnames like De La Cruz).
 */
function parseNameComponents(nameStr) {
  if (!nameStr || typeof nameStr !== 'string') return null;
  let raw = nameStr.trim();
  if (!raw || raw.startsWith('⚠️')) return null;

  // Remove leading "Scout " or "Scouts " if present
  raw = raw.replace(/^scouts?\s*:\s*/i, '').replace(/^scouts?\s+/i, '').trim();

  let first = '';
  let last = '';
  let middle = '';

  if (raw.includes(',')) {
    const [lastPart, ...firstParts] = raw.split(',');
    last = lastPart.trim();
    const firstTokens = firstParts.join(' ').trim().split(/\s+/).filter(Boolean);
    first = firstTokens[0] || '';
    if (firstTokens.length > 1) {
      middle = firstTokens.slice(1).join(' ');
    }
  } else {
    const parts = raw.split(/\s+/).filter(Boolean);
    if (parts.length >= 3 && /^(?:di|de|van|von|la|le|del|dos)$/i.test(parts[parts.length - 2])) {
      last = parts.slice(parts.length - 2).join(' ');
      first = parts[0] || '';
      if (parts.length > 3) {
        middle = parts.slice(1, parts.length - 2).join(' ');
      }
    } else if (parts.length > 1) {
      last = parts.pop() || '';
      first = parts[0] || '';
      if (parts.length > 1) {
        middle = parts.slice(1).join(' ');
      }
    } else {
      first = parts[0] || '';
    }
  }

  // Capitalize first name token
  const cleanFirst = first ? (first[0].toUpperCase() + first.slice(1).toLowerCase()) : '';

  // Clean surname and compute single-letter surname initial (without period)
  // Compound surnames like "De La Cruz" take the first letter "D"
  let cleanLast = last.trim();
  let surnameInitial = '';
  if (cleanLast) {
    const match = cleanLast.match(/[a-zA-Z]/);
    surnameInitial = match ? match[0].toUpperCase() : cleanLast[0].toUpperCase();
  }

  const displayName = cleanLast ? `${cleanFirst} ${cleanLast}` : cleanFirst;

  return {
    raw,
    cleanFirst,
    cleanLast,
    surnameInitial,
    displayName,
    middle,
  };
}

/**
 * Builds a deterministic dictionary of member names across the troop roster/attendees.
 * Outputs:
 * - compactName: "First L" (no period in initial, compound surnames abbreviated to "D")
 * - If collision exists for `${First} ${L}`, disambiguates to Full Name "First Last"
 * - tokens: comprehensive list of name representations for clean note stripping
 */
function buildNameDictionary(persons = []) {
  const records = [];
  const seenRaw = new Set();

  for (const item of persons) {
    if (!item) continue;
    const nameStr = typeof item === 'string' ? item : (item.name || item.Participant || '');
    if (!nameStr || nameStr.startsWith('⚠️')) continue;
    const lowerKey = nameStr.toLowerCase().trim();
    if (seenRaw.has(lowerKey)) continue;
    seenRaw.add(lowerKey);

    const parsed = parseNameComponents(nameStr);
    if (!parsed || !parsed.cleanFirst) continue;

    const isAdult = typeof item === 'object' ? Boolean(item.isAdult || item.leadership) : false;
    records.push({
      originalName: nameStr.trim(),
      parsed,
      isAdult,
    });
  }

  // Collision map based on key: `${cleanFirst.toLowerCase()} ${surnameInitial.toLowerCase()}`
  const initialCollisionMap = new Map();
  for (const r of records) {
    if (!r.parsed.surnameInitial) continue;
    const key = `${r.parsed.cleanFirst.toLowerCase()} ${r.parsed.surnameInitial.toLowerCase()}`;
    const list = initialCollisionMap.get(key) || [];
    list.push(r);
    initialCollisionMap.set(key, list);
  }

  const dictionary = new Map();
  const plainObj = {};

  for (const r of records) {
    const { cleanFirst, cleanLast, surnameInitial, displayName } = r.parsed;
    const raw = r.originalName;
    let compactName = cleanFirst;

    if (surnameInitial) {
      const key = `${cleanFirst.toLowerCase()} ${surnameInitial.toLowerCase()}`;
      const group = initialCollisionMap.get(key) || [];
      // Only 2 representations:
      // Either "First L" (no period) or "First Last" (full name if collision)
      if (group.length > 1) {
        compactName = displayName;
      } else {
        compactName = `${cleanFirst} ${surnameInitial}`;
      }
    }

    // Comprehensive token set for driver comment & note stripping
    const tokens = [];
    if (displayName) tokens.push(displayName);
    if (raw && raw !== displayName) tokens.push(raw);
    if (cleanFirst && cleanLast) {
      tokens.push(`${cleanFirst} ${cleanLast}`);
      tokens.push(`${cleanLast}, ${cleanFirst}`);
      tokens.push(`${cleanLast} ${cleanFirst}`);
    }
    if (compactName && !tokens.includes(compactName)) tokens.push(compactName);
    if (surnameInitial) tokens.push(`${cleanFirst} ${surnameInitial}.`);
    if (cleanFirst && cleanFirst.length > 1 && !tokens.includes(cleanFirst)) {
      tokens.push(cleanFirst);
    }

    // Common adult nicknames
    if (cleanFirst.toLowerCase() === 'thomas') {
      tokens.push('Tom');
      tokens.push('Tom ' + cleanLast);
    }
    if (cleanFirst.toLowerCase() === 'william') {
      tokens.push('Bill', 'Will', 'Bill ' + cleanLast, 'Will ' + cleanLast);
    }
    if (cleanFirst.toLowerCase() === 'robert') {
      tokens.push('Bob', 'Rob', 'Bob ' + cleanLast, 'Rob ' + cleanLast);
    }
    if (cleanFirst.toLowerCase() === 'richard') {
      tokens.push('Rick', 'Dick', 'Rick ' + cleanLast, 'Dick ' + cleanLast);
    }
    if (cleanFirst.toLowerCase() === 'james') {
      tokens.push('Jim', 'Jim ' + cleanLast);
    }

    const uniqueTokens = Array.from(new Set(tokens.filter(Boolean))).sort((a, b) => b.length - a.length);

    const entry = {
      originalName: raw,
      displayName,
      compactName,
      first: cleanFirst,
      last: cleanLast,
      initial: surnameInitial,
      isAdult: r.isAdult,
      tokens: uniqueTokens,
    };

    dictionary.set(raw, entry);
    dictionary.set(raw.toLowerCase(), entry);
    if (displayName) dictionary.set(displayName.toLowerCase(), entry);
    if (compactName) dictionary.set(compactName.toLowerCase(), entry);

    plainObj[raw] = entry;
    plainObj[raw.toLowerCase()] = entry;
    if (displayName) plainObj[displayName.toLowerCase()] = entry;
    if (compactName) plainObj[compactName.toLowerCase()] = entry;
  }

  dictionary.toPlainObject = () => plainObj;
  return dictionary;
}

function matchAttendeesInText(text, driverFirst, driverLast, scoutEntries, adultEntries, firstNameFrequency, rosterScoutEntries = [], rosterAdultEntries = [], nameDictionary = null, driverRelatedScouts = []) {
  if (!text || typeof text !== 'string') {
    return { matchedScouts: [], matchedAdults: [], ambiguousNotes: [] };
  }

  const matchedScouts = [];
  const matchedAdults = [];
  const matchedAdultObjects = [];
  const ambiguousNotes = [];
  const checkedFirstNames = new Set();
  const checkedFirstInitials = new Set();

  // Helper to determine if a scout candidate has an official relationship connection to the driver
  function isOfficialConnectedScout(candidate) {
    if (!candidate || !driverRelatedScouts || driverRelatedScouts.length === 0) return false;
    const candOriginal = (candidate.originalName || '').toLowerCase();
    const candDisplay = (candidate.displayName || '').toLowerCase();

    for (const rel of driverRelatedScouts) {
      if (!rel) continue;
      if (typeof rel === 'string') {
        const rLow = rel.toLowerCase();
        if (rLow === candOriginal || rLow === candDisplay) return true;
        const vars = getNameVariations(rel);
        if (vars.some((v) => v.toLowerCase() === candOriginal || v.toLowerCase() === candDisplay)) return true;
      } else {
        const relName = (rel.name || rel.originalName || '').toLowerCase();
        const relDisplay = (rel.displayName || '').toLowerCase();
        if (relName && (relName === candOriginal || relName === candDisplay)) return true;
        if (relDisplay && (relDisplay === candOriginal || relDisplay === candDisplay)) return true;
        const vars = getNameVariations(rel.name || rel.originalName || rel.displayName || '');
        if (vars.some((v) => v.toLowerCase() === candOriginal || v.toLowerCase() === candDisplay)) return true;
      }
    }
    return false;
  }

  function isDriverFamilyScout(candidate) {
    if (!candidate) return false;
    // 1. Authoritative relationship cross-reference (works across different last names)
    if (isOfficialConnectedScout(candidate)) return true;
    // 2. Shared surname fallback (when official relationship data is absent)
    if (driverLast && candidate.last && candidate.last.toLowerCase() === driverLast.toLowerCase()) {
      return true;
    }
    return false;
  }

  function escapeRegExp(s) {
    return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function findTokenPosition(tok, occurrenceIndex = 0) {
    if (!tok) return 999;
    const r = new RegExp(`\\b${escapeRegExp(tok)}\\b`, 'gi');
    let m;
    let count = 0;
    while ((m = r.exec(text)) !== null) {
      if (count === occurrenceIndex) return m.index;
      count++;
    }
    return 999;
  }

  function countTokenOccurrences(str, token) {
    if (!str || !token) return 0;
    const escaped = escapeRegExp(token);
    const regex = new RegExp(`\\b${escaped}\\b`, 'gi');
    const matches = str.match(regex);
    return matches ? matches.length : 0;
  }

  const consumedCounts = new Map();

  function getConsumedCount(tok) {
    return consumedCounts.get(tok.toLowerCase()) || 0;
  }

  function recordConsumedToken(tok) {
    if (!tok) return;
    const t = tok.toLowerCase();
    consumedCounts.set(t, (consumedCounts.get(t) || 0) + 1);
  }

  function isTokenAvailable(tok) {
    if (!tok) return false;
    const t = tok.toLowerCase();
    return countTokenOccurrences(text, t) > getConsumedCount(t);
  }

  function findAdjacentFullName(firstTok, lastTarget) {
    if (!firstTok || !lastTarget || !isTokenAvailable(firstTok)) return null;
    const r = new RegExp(`\\b${escapeRegExp(firstTok)}\\b`, 'gi');
    let m;
    while ((m = r.exec(text)) !== null) {
      // 1. Check after firstTok: e.g. "Jordan De La Vega"
      const afterSlice = text.slice(m.index + m[0].length);
      const afterWordsMatch = afterSlice.match(/^\s+([a-zA-Z'-]+(?:\s+[a-zA-Z'-]+){0,2})/);
      if (afterWordsMatch) {
        const words = afterWordsMatch[1].split(/\s+/);
        for (let numWords = words.length; numWords >= 1; numWords--) {
          const candidate = words.slice(0, numWords).join(' ');
          if (isLastNameMatch(candidate, lastTarget)) {
            return {
              textIndex: m.index,
              matchedFirst: m[0],
              matchedLast: candidate,
              fullMatchText: `${m[0]} ${candidate}`,
            };
          }
        }
      }

      // 2. Check before firstTok: e.g. "De La Vega, Jordan" or "De La Vega Jordan"
      const beforeSlice = text.slice(0, m.index);
      const beforeWordsMatch = beforeSlice.match(/([a-zA-Z'-]+(?:\s+[a-zA-Z'-]+){0,2})[,\s]*$/);
      if (beforeWordsMatch) {
        const words = beforeWordsMatch[1].split(/\s+/);
        for (let numWords = 1; numWords <= words.length; numWords++) {
          const candidate = words.slice(-numWords).join(' ');
          if (isLastNameMatch(candidate, lastTarget)) {
            return {
              textIndex: m.index - candidate.length,
              matchedFirst: m[0],
              matchedLast: candidate,
              fullMatchText: `${candidate} ${m[0]}`,
            };
          }
        }
      }
    }
    return null;
  }

  // Consume self-referential driver tokens present in text so driver isn't matched as passenger
  const selfTokens = ['myself', 'me', 'i', 'self', 'driver'];
  selfTokens.forEach((tok) => {
    if (tok && isTokenAvailable(tok)) {
      recordConsumedToken(tok);
    }
  });

  // If driver wrote their own full name (e.g. "Jordan Parker"), consume those tokens
  if (driverLast && isTokenAvailable(driverLast) && isTokenAvailable(driverFirst)) {
    const adj = findAdjacentFullName(driverFirst, driverLast);
    if (adj) {
      recordConsumedToken(driverFirst);
      recordConsumedToken(driverLast);
    }
  }

  const matchedScoutOriginals = new Set();
  const matchedAdultNames = new Set();

  // -------------------------------------------------------------
  // PASS 1A: Exact Primary Full Name Matches (First + Last)
  // -------------------------------------------------------------
  for (const sc of scoutEntries) {
    if (sc.first === driverFirst && sc.last === driverLast) continue;
    if (!sc.last || !sc.first) continue;

    let adjacentMatch = null;
    if (isTokenAvailable(sc.last) && isTokenAvailable(sc.first)) {
      recordConsumedToken(sc.last);
      recordConsumedToken(sc.first);
      checkedFirstNames.add(sc.first);
      matchedScoutOriginals.add(sc.originalName);

      let idx = findTokenPosition(`${sc.first} ${sc.last}`);
      if (idx === 999) idx = findTokenPosition(`${sc.last} ${sc.first}`);
      if (idx === 999) idx = findTokenPosition(sc.first);

      matchedScouts.push({
        name: sc.displayName,
        originalName: sc.originalName,
        status: 'confirmed',
        note: 'Full name matched',
        textIndex: idx,
      });
    } else if ((adjacentMatch = findAdjacentFullName(sc.first, sc.last)) !== null) {
      recordConsumedToken(sc.first);
      adjacentMatch.matchedLast.toLowerCase().split(/\s+/).forEach((w) => recordConsumedToken(w));
      recordConsumedToken(sc.last);
      checkedFirstNames.add(sc.first);
      matchedScoutOriginals.add(sc.originalName);

      matchedScouts.push({
        name: sc.displayName,
        originalName: sc.originalName,
        status: 'confirmed',
        note: 'Full name matched',
        textIndex: adjacentMatch.textIndex,
      });
    }
  }

  // Exact Primary Full Name matches for adults
  for (const ad of adultEntries) {
    if (ad.first === driverFirst && ad.last === driverLast) continue;
    if (matchedScoutOriginals.has(ad.originalName) || matchedScouts.some((m) => m.name === ad.displayName)) continue;
    if (!ad.last || !ad.first) continue;

    let adjacentMatch = null;
    if (isTokenAvailable(ad.last) && isTokenAvailable(ad.first)) {
      recordConsumedToken(ad.last);
      recordConsumedToken(ad.first);
      matchedAdultNames.add(ad.displayName);
      matchedAdults.push(ad.displayName);

      let idx = findTokenPosition(`${ad.first} ${ad.last}`);
      if (idx === 999) idx = findTokenPosition(`${ad.last} ${ad.first}`);
      if (idx === 999) idx = findTokenPosition(ad.first);

      matchedAdultObjects.push({
        name: ad.displayName,
        textIndex: idx,
      });
    } else if ((adjacentMatch = findAdjacentFullName(ad.first, ad.last)) !== null) {
      recordConsumedToken(ad.first);
      adjacentMatch.matchedLast.toLowerCase().split(/\s+/).forEach((w) => recordConsumedToken(w));
      recordConsumedToken(ad.last);
      matchedAdultNames.add(ad.displayName);
      matchedAdults.push(ad.displayName);

      matchedAdultObjects.push({
        name: ad.displayName,
        textIndex: adjacentMatch.textIndex,
      });
    }
  }

  // -------------------------------------------------------------
  // PASS 1B: Nickname Full Name Matches (Nickname + Last)
  // -------------------------------------------------------------
  for (const sc of scoutEntries) {
    if (sc.first === driverFirst && sc.last === driverLast) continue;
    if (matchedScoutOriginals.has(sc.originalName)) continue;
    if (!sc.last) continue;

    const nickTokens = (NICKNAMES[sc.first] || []);
    let matchedNick = null;
    let adjacentMatch = null;

    if (isTokenAvailable(sc.last)) {
      matchedNick = nickTokens.find((n) => n && isTokenAvailable(n));
    }
    if (!matchedNick) {
      for (const n of nickTokens) {
        if (n && isTokenAvailable(n)) {
          const adj = findAdjacentFullName(n, sc.last);
          if (adj) {
            matchedNick = n;
            adjacentMatch = adj;
            break;
          }
        }
      }
    }

    if (matchedNick) {
      recordConsumedToken(sc.last);
      recordConsumedToken(matchedNick);
      if (adjacentMatch) {
        adjacentMatch.matchedLast.toLowerCase().split(/\s+/).forEach((w) => recordConsumedToken(w));
      }
      checkedFirstNames.add(sc.first);
      matchedScoutOriginals.add(sc.originalName);

      let idx = adjacentMatch ? adjacentMatch.textIndex : findTokenPosition(`${matchedNick} ${sc.last}`);
      if (idx === 999) idx = findTokenPosition(matchedNick);

      matchedScouts.push({
        name: sc.displayName,
        originalName: sc.originalName,
        status: 'confirmed',
        note: 'Full name matched (nickname)',
        textIndex: idx,
      });
    }
  }

  for (const ad of adultEntries) {
    if (ad.first === driverFirst && ad.last === driverLast) continue;
    if (matchedAdultNames.has(ad.displayName) || matchedScoutOriginals.has(ad.originalName) || matchedScouts.some((m) => m.name === ad.displayName)) continue;
    if (!ad.last) continue;

    const nickTokens = (NICKNAMES[ad.first] || []);
    let matchedNick = null;
    let adjacentMatch = null;

    if (isTokenAvailable(ad.last)) {
      matchedNick = nickTokens.find((n) => n && isTokenAvailable(n));
    }
    if (!matchedNick) {
      for (const n of nickTokens) {
        if (n && isTokenAvailable(n)) {
          const adj = findAdjacentFullName(n, ad.last);
          if (adj) {
            matchedNick = n;
            adjacentMatch = adj;
            break;
          }
        }
      }
    }

    if (matchedNick) {
      recordConsumedToken(ad.last);
      recordConsumedToken(matchedNick);
      if (adjacentMatch) {
        adjacentMatch.matchedLast.toLowerCase().split(/\s+/).forEach((w) => recordConsumedToken(w));
      }
      matchedAdultNames.add(ad.displayName);
      matchedAdults.push(ad.displayName);

      let idx = adjacentMatch ? adjacentMatch.textIndex : findTokenPosition(`${matchedNick} ${ad.last}`);
      if (idx === 999) idx = findTokenPosition(matchedNick);

      matchedAdultObjects.push({
        name: ad.displayName,
        textIndex: idx,
      });
    }
  }

  // After full-name passes, consume remaining driver first-name token so driver isn't matched as bare first-name passenger
  const driverFirstTokens = [driverFirst, ...(NICKNAMES[driverFirst] || [])];
  driverFirstTokens.forEach((tok) => {
    if (tok && isTokenAvailable(tok)) {
      recordConsumedToken(tok);
    }
  });

  // -------------------------------------------------------------
  // PASS 2: Primary First Name + Last Initial (e.g. "Iris K." or "Iris K")
  // -------------------------------------------------------------
  for (const sc of scoutEntries) {
    if (sc.first === driverFirst && sc.last === driverLast) continue;
    if (matchedScoutOriginals.has(sc.originalName)) continue;

    const initialPattern = sc.last ? sc.last[0] : '';
    const initialKey = initialPattern ? `${sc.first}_${initialPattern}` : '';
    if (!initialKey || checkedFirstInitials.has(initialKey)) continue;

    if (!isTokenAvailable(sc.first)) continue;
    const regex = new RegExp(`\\b${escapeRegExp(sc.first)}\\s+${initialPattern}\\.?\\b`, 'i');
    if (!regex.test(text)) continue;

    checkedFirstInitials.add(initialKey);
    checkedFirstNames.add(sc.first);
    recordConsumedToken(sc.first);

    const allWithFirst = firstNameFrequency.get(sc.first) || [];
    const matchingInitials = allWithFirst.filter((c) => c.last && c.last[0] === initialPattern);
    const idx = findTokenPosition(sc.first);

    if (matchingInitials.length === 1) {
      const singleScout = matchingInitials[0];
      if (!matchedScouts.some((m) => m.name === singleScout.displayName)) {
        matchedScoutOriginals.add(singleScout.originalName);
        matchedScouts.push({
          name: singleScout.displayName,
          originalName: singleScout.originalName,
          status: 'confirmed',
          note: 'First name and last initial matched',
          textIndex: idx,
        });
      }
    } else if (matchingInitials.length > 1) {
      const candidateNames = matchingInitials.map((c) => c.displayName);
      const displayTok = sc.first.charAt(0).toUpperCase() + sc.first.slice(1);
      const tokenLabel = `${displayTok} ${initialPattern.toUpperCase()}.`;
      const warningMsg = `Ambiguous "${tokenLabel}": matches ${candidateNames.length} attending scouts (${candidateNames.join(', ')}). Driver clarification needed.`;
      ambiguousNotes.push({
        token: tokenLabel,
        candidates: candidateNames,
        candidateScouts: matchingInitials,
        note: warningMsg,
        textIndex: idx,
      });
    }
  }

  // -------------------------------------------------------------
  // PASS 3A: Exact Primary First Name Matches
  // Prioritize the actual primary name used for the scout in TWH.
  // If a commented name exactly matches exactly one scout's primary name,
  // it MUST always be derived as that scout.
  // -------------------------------------------------------------
  for (const sc of scoutEntries) {
    if (sc.first === driverFirst && sc.last === driverLast) continue;
    if (matchedScoutOriginals.has(sc.originalName)) continue;
    if (sc.first.length <= 2 || checkedFirstNames.has(sc.first)) continue;

    if (isTokenAvailable(sc.first)) {
      checkedFirstNames.add(sc.first);
      recordConsumedToken(sc.first);
      const candidates = firstNameFrequency.get(sc.first) || [];
      const idx = findTokenPosition(sc.first);

      if (candidates.length === 1) {
        const singleScout = candidates[0];
        if (!matchedScouts.some((m) => m.name === singleScout.displayName)) {
          matchedScoutOriginals.add(singleScout.originalName);
          matchedScouts.push({
            name: singleScout.displayName,
            originalName: singleScout.originalName,
            status: 'unique_first',
            note: 'Unique first name',
            textIndex: idx,
          });
        }
      } else {
        // Collision: multiple candidates share exact primary first name
        const officialMatches = candidates.filter((c) => isOfficialConnectedScout(c));
        let familyCandidate = null;
        if (officialMatches.length === 1) {
          familyCandidate = officialMatches[0];
        } else if (officialMatches.length === 0) {
          const surnameMatches = candidates.filter((c) => driverLast && c.last && c.last.toLowerCase() === driverLast.toLowerCase());
          if (surnameMatches.length === 1) {
            familyCandidate = surnameMatches[0];
          }
        }

        if (familyCandidate) {
          if (!matchedScouts.some((m) => m.name === familyCandidate.displayName)) {
            matchedScoutOriginals.add(familyCandidate.originalName);
            matchedScouts.push({
              name: familyCandidate.displayName,
              originalName: familyCandidate.originalName,
              status: 'family_match',
              note: `Family match with driver`,
              textIndex: idx,
            });
          }
        } else {
          // Ambiguous collision
          const candidateNames = candidates.map((c) => c.displayName);
          const displayTok = sc.first.charAt(0).toUpperCase() + sc.first.slice(1);
          const warningMsg = `Ambiguous "${displayTok}": matches ${candidateNames.length} attending scouts (${candidateNames.join(', ')}). Driver clarification needed.`;
          ambiguousNotes.push({
            token: sc.first,
            candidates: candidateNames,
            candidateScouts: candidates,
            note: warningMsg,
            textIndex: idx,
          });
        }
      }
    }
  }

  // -------------------------------------------------------------
  // PASS 3B: Nickname Matches for Scouts (Fallback only when NO exact primary match exists)
  // -------------------------------------------------------------
  for (const sc of scoutEntries) {
    if (sc.first === driverFirst && sc.last === driverLast) continue;
    if (matchedScoutOriginals.has(sc.originalName)) continue;
    if (checkedFirstNames.has(sc.first)) continue;

    const nickTokens = (NICKNAMES[sc.first] || []);
    const matchedNick = nickTokens.find((tok) => tok && isTokenAvailable(tok));

    if (matchedNick) {
      checkedFirstNames.add(sc.first);
      recordConsumedToken(matchedNick);

      const allCandidates = scoutEntries.filter((c) =>
        !(c.first === driverFirst && c.last === driverLast) &&
        (c.first === matchedNick || (NICKNAMES[c.first] || []).includes(matchedNick))
      );

      const hasAlreadyMatched = allCandidates.some((c) => matchedScoutOriginals.has(c.originalName));
      const idx = findTokenPosition(matchedNick);

      if (allCandidates.length === 1 && !hasAlreadyMatched) {
        const singleScout = allCandidates[0];
        if (!matchedScouts.some((m) => m.name === singleScout.displayName)) {
          matchedScoutOriginals.add(singleScout.originalName);
          matchedScouts.push({
            name: singleScout.displayName,
            originalName: singleScout.originalName,
            status: 'unique_first',
            note: 'Unique nickname match',
            textIndex: idx,
          });
        }
      } else if (allCandidates.length > 1 && !hasAlreadyMatched) {
        const officialMatches = allCandidates.filter((c) => isOfficialConnectedScout(c));
        let familyCandidate = null;
        if (officialMatches.length === 1) {
          familyCandidate = officialMatches[0];
        } else if (officialMatches.length === 0) {
          const surnameMatches = allCandidates.filter((c) => driverLast && c.last && c.last.toLowerCase() === driverLast.toLowerCase());
          if (surnameMatches.length === 1) {
            familyCandidate = surnameMatches[0];
          }
        }

        if (familyCandidate) {
          if (!matchedScouts.some((m) => m.name === familyCandidate.displayName)) {
            matchedScoutOriginals.add(familyCandidate.originalName);
            matchedScouts.push({
              name: familyCandidate.displayName,
              originalName: familyCandidate.originalName,
              status: 'family_match',
              note: `Family match with driver (nickname)`,
              textIndex: idx,
            });
          }
        } else {
          const candidateNames = allCandidates.map((c) => c.displayName);
          const displayTok = matchedNick.charAt(0).toUpperCase() + matchedNick.slice(1);
          const warningMsg = `Ambiguous "${displayTok}": matches ${candidateNames.length} attending scouts (${candidateNames.join(', ')}). Driver clarification needed.`;
          ambiguousNotes.push({
            token: displayTok,
            candidates: candidateNames,
            candidateScouts: allCandidates,
            note: warningMsg,
            textIndex: idx,
          });
        }
      } else {
        // Token matches a scout who is already claimed—flag as ambiguous repeated mention
        const candidateNames = allCandidates.map((c) => c.displayName);
        const displayTok = matchedNick.charAt(0).toUpperCase() + matchedNick.slice(1);
        const warningMsg = `Ambiguous "${displayTok}": matches ${candidateNames.length} attending scouts (${candidateNames.join(', ')}). Driver clarification needed.`;
        ambiguousNotes.push({
          token: displayTok,
          candidates: candidateNames,
          candidateScouts: allCandidates,
          note: warningMsg,
          textIndex: idx,
        });
      }
    }
  }

  // -------------------------------------------------------------
  // PASS 4: Attending Adults by Primary Name or Nickname
  // -------------------------------------------------------------
  for (const ad of adultEntries) {
    if (ad.first === driverFirst && ad.last === driverLast) continue;
    if (matchedAdultNames.has(ad.displayName) || matchedScoutOriginals.has(ad.originalName) || matchedScouts.some((m) => m.name === ad.displayName)) continue;

    const adFirst = ad.first;
    const adLast = ad.last;
    const isFamily = adLast && adLast === driverLast;

    const possibleNames = [adFirst, ...(NICKNAMES[adFirst] || [])];
    for (const pName of possibleNames) {
      if (pName.length < 2) continue;
      if (!isTokenAvailable(pName)) continue;

      const adultCandidates = adultEntries.filter(
        (other) => !matchedAdultNames.has(other.displayName) &&
                   (other.first === adFirst || (NICKNAMES[other.first] || []).includes(pName) || firstMatches(pName, other.first)) &&
                   !(other.first === driverFirst && other.last === driverLast)
      );

      if (adultCandidates.length === 1 || isFamily) {
        matchedAdultNames.add(ad.displayName);
        matchedAdults.push(ad.displayName);
        matchedAdultObjects.push({
          name: ad.displayName,
          textIndex: findTokenPosition(pName),
        });
        recordConsumedToken(pName);
        break;
      }
    }
  }

  // -------------------------------------------------------------
  // PASS 5A: Repeated First Names (e.g. "Madison W.. Madison")
  // -------------------------------------------------------------
  for (const sc of scoutEntries) {
    if (sc.first === driverFirst && sc.last === driverLast) continue;
    if (sc.first.length <= 2) continue;

    while (isTokenAvailable(sc.first)) {
      const occIndex = getConsumedCount(sc.first);
      recordConsumedToken(sc.first);
      const candidates = scoutEntries.filter((c) =>
        c.first === sc.first ||
        (NICKNAMES[c.first] || []).includes(sc.first) ||
        (NICKNAMES[sc.first] || []).includes(c.first)
      );
      const candidateNames = candidates.map((c) => c.displayName);
      const displayTok = sc.first.charAt(0).toUpperCase() + sc.first.slice(1);
      const idx = findTokenPosition(sc.first, occIndex);
      ambiguousNotes.push({
        token: displayTok,
        candidates: candidateNames,
        candidateScouts: candidates,
        note: `Ambiguous "${displayTok}" (repeated mention): matches ${candidateNames.length} attending scout${candidateNames.length > 1 ? 's' : ''} (${candidateNames.join(', ')}). Driver clarification needed.`,
        textIndex: idx,
      });
    }
  }

  // -------------------------------------------------------------
  // PASS 5B: Unknown First Name + Attending Scout Surname (e.g. "Ren Carter")
  // -------------------------------------------------------------
  for (const sc of scoutEntries) {
    if (sc.first === driverFirst && sc.last === driverLast) continue;
    if (matchedScoutOriginals.has(sc.originalName)) continue;
    if (!sc.last || sc.last.length <= 2) continue;

    if (isTokenAvailable(sc.last)) {
      const rIdx = findTokenPosition(sc.last);
      if (rIdx !== 999) {
        const beforeSlice = text.slice(0, rIdx).trim();
        const precedingMatch = beforeSlice.match(/([a-zA-Z'-]+)[,\s]*$/);
        const precedingWord = precedingMatch ? precedingMatch[1] : '';
        const stopwords = new Set([
          'and', 'or', 'to', 'from', 'for', 'with', 'taking', 'takes', 'take',
          'driving', 'drives', 'drive', 'myself', 'me', 'i', 'self', 'driver', 'car', 'both', 'only'
        ]);

        let candidateToken = sc.last.charAt(0).toUpperCase() + sc.last.slice(1);
        let tokenIdx = rIdx;
        if (precedingWord && !stopwords.has(precedingWord.toLowerCase()) && isTokenAvailable(precedingWord)) {
          candidateToken = `${precedingWord} ${candidateToken}`;
          tokenIdx = rIdx - precedingWord.length;
          recordConsumedToken(precedingWord);
        }
        recordConsumedToken(sc.last);

        const sameLastScouts = scoutEntries.filter((c) => c.last === sc.last);
        const candidateNames = sameLastScouts.map((c) => c.displayName);
        ambiguousNotes.push({
          token: candidateToken,
          candidates: candidateNames,
          candidateScouts: sameLastScouts,
          note: `Ambiguous "${candidateToken}": surname matches ${candidateNames.length} attending scout${candidateNames.length > 1 ? 's' : ''} (${candidateNames.join(', ')}). Driver clarification needed.`,
          textIndex: tokenIdx,
        });
      }
    }
  }

  // -------------------------------------------------------------
  // PASS 6: Non-Attending Troop Roster Members (Fallback for drivers claiming roster members not registered on event)
  // E.g. Jordan Baker claiming "Chris & Alina" or Dan Miller claiming "Lucy and Madeline" (Maddy Miller)
  // -------------------------------------------------------------
  for (const sc of rosterScoutEntries) {
    if (sc.first === driverFirst && sc.last === driverLast) continue;
    if (matchedScoutOriginals.has(sc.originalName)) continue;

    const isFamily = isDriverFamilyScout(sc);
    let matched = false;
    let idx = 999;

    const firstTokens = [sc.first, ...(NICKNAMES[sc.first] || [])];
    const availableFirst = firstTokens.find((tok) => tok && isTokenAvailable(tok));

    if (isTokenAvailable(sc.last) && availableFirst) {
      matched = true;
      recordConsumedToken(sc.last);
      recordConsumedToken(availableFirst);
      idx = findTokenPosition(`${availableFirst} ${sc.last}`);
      if (idx === 999) idx = findTokenPosition(availableFirst);
    } else if (isFamily && availableFirst) {
      matched = true;
      recordConsumedToken(availableFirst);
      idx = findTokenPosition(availableFirst);
    }

    if (matched) {
      matchedScoutOriginals.add(sc.originalName);
      matchedScouts.push({
        name: sc.displayName,
        originalName: sc.originalName,
        status: 'confirmed',
        notAttending: true,
        note: 'Troop member (not registered on event)',
        textIndex: idx,
      });
    }
  }

  for (const ad of rosterAdultEntries) {
    if (ad.first === driverFirst && ad.last === driverLast) continue;
    if (matchedAdultNames.has(ad.displayName) || matchedScoutOriginals.has(ad.originalName)) continue;

    const isFamily = ad.last && ad.last === driverLast;
    let matched = false;
    let idx = 999;

    const firstTokens = [ad.first, ...(NICKNAMES[ad.first] || [])];
    const availableFirst = firstTokens.find((tok) => tok && isTokenAvailable(tok));

    if (isTokenAvailable(ad.last) && availableFirst) {
      matched = true;
      recordConsumedToken(ad.last);
      recordConsumedToken(availableFirst);
      idx = findTokenPosition(`${availableFirst} ${ad.last}`);
      if (idx === 999) idx = findTokenPosition(availableFirst);
    } else if (isFamily && availableFirst) {
      matched = true;
      recordConsumedToken(availableFirst);
      idx = findTokenPosition(availableFirst);
    }

    if (matched) {
      matchedAdultNames.add(ad.displayName);
      matchedAdults.push(ad.displayName);
      matchedAdultObjects.push({
        name: ad.displayName,
        notAttending: true,
        textIndex: idx,
      });
    }
  }

  // Sort matched attendees by textIndex to strictly preserve the original comment order
  matchedScouts.sort((a, b) => (a.textIndex ?? 999) - (b.textIndex ?? 999));
  matchedAdults.sort((a, b) => {
    const aObj = matchedAdultObjects.find((o) => o.name === a);
    const bObj = matchedAdultObjects.find((o) => o.name === b);
    return ((aObj && aObj.textIndex) ?? 999) - ((bObj && bObj.textIndex) ?? 999);
  });
  ambiguousNotes.sort((a, b) => (a.textIndex ?? 999) - (b.textIndex ?? 999));

  // Unified list of all claimed riders in comment order
  const matchedRiders = [
    ...matchedScouts.map((s) => {
      const entry = nameDictionary ? (nameDictionary.get(s.originalName) || nameDictionary.get(s.name) || nameDictionary.get((s.name || '').toLowerCase())) : null;
      return {
        name: s.name,
        originalName: s.originalName,
        type: 'scout',
        status: s.status,
        notAttending: Boolean(s.notAttending),
        textIndex: s.textIndex ?? 999,
        compactName: entry ? entry.compactName : (s.displayName || s.name),
        displayName: entry ? entry.displayName : (s.displayName || s.name),
        tokens: entry ? entry.tokens : [s.name],
      };
    }),
    ...matchedAdultObjects.map((a) => {
      const entry = nameDictionary ? (nameDictionary.get(a.name) || nameDictionary.get((a.name || '').toLowerCase())) : null;
      return {
        name: a.name,
        type: 'adult',
        notAttending: Boolean(a.notAttending),
        textIndex: a.textIndex ?? 999,
        compactName: entry ? entry.compactName : a.name,
        displayName: entry ? entry.displayName : a.name,
        tokens: entry ? entry.tokens : [a.name],
      };
    }),
    ...ambiguousNotes.map((an) => ({
      name: `⚠️ Ambiguous: "${an.token}"`,
      type: 'ambiguous',
      token: an.token,
      candidates: an.candidates,
      note: an.note,
      textIndex: an.textIndex ?? 999,
      compactName: an.token,
      displayName: an.token,
      tokens: [an.token],
    })),
  ].sort((a, b) => a.textIndex - b.textIndex);

  return { matchedScouts, matchedAdults, ambiguousNotes, matchedRiders };
}

function toTwhDrivingDirection(val) {
  const s = String(val || '').trim();
  if (!s || /^not\s*driving$/i.test(s)) return '';
  if (/^to(\s*only)?$/i.test(s)) return 'To';
  if (/^from(\s*only)?$/i.test(s)) return 'From';
  if (/^(both|to\s*(and|&|\/)\s*from)$/i.test(s)) return 'Both';
  return s;
}

function getDrivingLegFlags(val) {
  const s = String(val || '').trim();
  if (/^not\s*driving$/i.test(s)) return { drivesTo: false, drivesFrom: false };
  if (/^to(\s*only)?$/i.test(s)) return { drivesTo: true, drivesFrom: false };
  if (/^from(\s*only)?$/i.test(s)) return { drivesTo: false, drivesFrom: true };
  return { drivesTo: true, drivesFrom: true };
}

function parseDriverComments(drivers, scouts, adults, rosterMembers = [], existingNameDictionary = null) {
  const nameDictionary = existingNameDictionary || buildNameDictionary([
    ...(rosterMembers || []),
    ...(scouts || []),
    ...(adults || []),
    ...(drivers || []),
  ]);
  const scoutEntries = scouts.map((s) => {
    const parts = s.name.split(',').map((p) => p.trim());
    const first = parts.length > 1 ? parts[1].split(' ')[0] : parts[0].split(' ')[0];
    const last = parts.length > 1 ? parts[0] : '';
    const full = parts.length > 1 ? `${parts[1]} ${parts[0]}` : s.name;
    return {
      originalName: s.name,
      displayName: full,
      first: first.toLowerCase(),
      last: last.toLowerCase(),
    };
  });

  // Track first-name frequency to detect collisions
  const firstNameFrequency = new Map();
  scoutEntries.forEach((sc) => {
    const list = firstNameFrequency.get(sc.first) || [];
    list.push(sc);
    firstNameFrequency.set(sc.first, list);
  });

  const adultEntries = adults.map((a) => {
    const parts = a.name.split(',').map((p) => p.trim());
    const first = parts.length > 1 ? parts[1].split(' ')[0] : parts[0].split(' ')[0];
    const last = parts.length > 1 ? parts[0] : '';
    const full = parts.length > 1 ? `${parts[1]} ${parts[0]}` : a.name;
    return {
      originalName: a.name,
      displayName: full,
      first: first.toLowerCase(),
      last: last.toLowerCase(),
    };
  });

  const rosterScoutEntries = [];
  const rosterAdultEntries = [];
  (rosterMembers || []).forEach((m) => {
    const mName = m.name || '';
    const parts = mName.split(',').map((p) => p.trim());
    const first = parts.length > 1 ? parts[1].split(' ')[0] : parts[0].split(' ')[0];
    const last = parts.length > 1 ? parts[0] : '';
    const full = parts.length > 1 ? `${parts[1]} ${parts[0]}` : mName;
    const entry = {
      originalName: mName,
      displayName: full,
      first: first.toLowerCase(),
      last: last.toLowerCase(),
      patrol: m.patrol || '',
    };
    if (m.isAdult) {
      rosterAdultEntries.push(entry);
    } else {
      rosterScoutEntries.push(entry);
    }
  });

  const scoutRideMap = new Map();
  const scoutAmbiguousMentions = new Map();
  const claimedAdultsSet = new Set();
  const allClarifications = [];
  const scoutDriversTo = new Map();   // originalName -> array of driver names
  const scoutDriversFrom = new Map(); // originalName -> array of driver names

  const enrichedDrivers = drivers.map((d) => {
    const comment = (d.comment || '').trim();
    // TWH seats represent total seatbelts; available passenger seats is 1 less (excluding driver)
    const passengerCapacity = d.seats > 0 ? Math.max(0, d.seats - 1) : 0;

    if (!comment) {
      const isAttending = d.attending === 'Y';
      const { drivesTo, drivesFrom } = getDrivingLegFlags(d.drivingToFrom);
      const toSeats = drivesTo ? passengerCapacity : 0;
      const fromSeats = drivesFrom ? passengerCapacity : 0;
      return {
        ...d,
        claimedScouts: [],
        claimedAdults: [],
        claimedScoutsTo: [],
        claimedScoutsFrom: [],
        claimedAdultsTo: [],
        claimedAdultsFrom: [],
        toSeats,
        fromSeats,
        openSeatsTo: isAttending ? toSeats : 0,
        openSeatsFrom: isAttending ? fromSeats : 0,
        ambiguousNotes: [],
        openSeats: isAttending ? passengerCapacity : 0,
        explicitOpenNote: '',
        cleanNote: '',
      };
    }

    const dParts = d.name.split(',').map((p) => p.trim());
    const driverFirst = (dParts.length > 1 ? dParts[1].split(' ')[0] : dParts[0].split(' ')[0]).toLowerCase();
    const driverLast = (dParts.length > 1 ? dParts[0] : '').toLowerCase();
    let driverRelatedScouts = d.relatedScouts || [];
    if (driverRelatedScouts.length === 0 && rosterMembers && rosterMembers.length > 0) {
      const dVars = getNameVariations(d.name).map((v) => v.toLowerCase());
      for (const rm of rosterMembers) {
        if (!rm.isAdult && rm.parentNames) {
          const pNames = rm.parentNames.toLowerCase();
          if (dVars.some((v) => pNames.includes(v))) {
            driverRelatedScouts.push({
              name: rm.name,
              displayName: rm.displayName || rm.name,
              originalName: rm.originalName || rm.name,
            });
          }
        }
      }
    }

    // Check if the comment follows structured discrete TO/FROM/Both notation (must have colon)
    const hasDiscrete = /(?:(?:TO|FROM|Both)(?:\s*only)?(?:\s*\([^)]*\))?\s*:)/i.test(comment);

    let matchedScouts = [];
    let matchedAdults = [];
    let claimedScoutsTo = [];
    let claimedScoutsFrom = [];
    let claimedAdultsTo = [];
    let claimedAdultsFrom = [];
    let claimedRidersTo = [];
    let claimedRidersFrom = [];
    let toSeats = passengerCapacity;
    let fromSeats = passengerCapacity;
    let ambiguousNotes = [];
    let cleanNote = '';

    if (hasDiscrete) {
      // Discrete parser: Both (...): ... TO (...): ... FROM (...): ...
      let bothText = '';
      let toText = '';
      let fromText = '';

      // Check for prefix note before Both/TO/FROM (e.g. "Returning sunday evening.")
      const prefixMatch = comment.match(/^([^]*?)(?=(?:Both|TO|FROM)(?:\s*only)?(?:\s*\([^)]*\))?\s*:)/i);
      if (prefixMatch && prefixMatch[1] && prefixMatch[1].trim()) {
        cleanNote = prefixMatch[1].trim().replace(/[.,;]+$/, '').trim();
      }

      const bothBlockMatch = comment.match(/Both(?:\s*only)?(?:\s*\(([^)]*)\))?\s*:\s*([^]*?)(?=(?:TO|FROM)(?:\s*only)?(?:\s*\([^)]*\))?\s*:|$)/i);
      if (bothBlockMatch) {
        if (bothBlockMatch[1]) {
          const numMatch = bothBlockMatch[1].match(/(\d+)/);
          if (numMatch) {
            toSeats = parseInt(numMatch[1], 10);
            fromSeats = toSeats;
          }
        }
        const rawBoth = (bothBlockMatch[2] || '').trim();
        bothText = rawBoth;
        const dotSplit = rawBoth.match(/^(.*?\.)\s+([^.]*.*)$/);
        if (dotSplit) {
          const testMatch = matchAttendeesInText(dotSplit[2], driverFirst, driverLast, scoutEntries, adultEntries, firstNameFrequency, rosterScoutEntries, rosterAdultEntries, nameDictionary, driverRelatedScouts);
          if (testMatch.matchedScouts.length === 0 && testMatch.matchedAdults.length === 0 && testMatch.ambiguousNotes.length === 0) {
            if (!cleanNote) cleanNote = dotSplit[2].trim();
            else cleanNote = `${cleanNote}. ${dotSplit[2].trim()}`;
          }
        }
      }

      const fromBlockMatch = comment.match(/FROM(?:\s*only)?(?:\s*\(([^)]*)\))?\s*:\s*([^]*?)$/i);
      if (fromBlockMatch) {
        if (fromBlockMatch[1]) {
          const numMatch = fromBlockMatch[1].match(/(\d+)/);
          if (numMatch) fromSeats = parseInt(numMatch[1], 10);
        }
        const rawFrom = (fromBlockMatch[2] || '').trim();
        fromText = rawFrom;
        const dotSplit = rawFrom.match(/^(.*?\.)\s+([^.]*.*)$/);
        if (dotSplit) {
          const testMatch = matchAttendeesInText(dotSplit[2], driverFirst, driverLast, scoutEntries, adultEntries, firstNameFrequency, rosterScoutEntries, rosterAdultEntries, nameDictionary, driverRelatedScouts);
          if (testMatch.matchedScouts.length === 0 && testMatch.matchedAdults.length === 0 && testMatch.ambiguousNotes.length === 0) {
            cleanNote = cleanNote ? `${cleanNote}. ${dotSplit[2].trim()}` : dotSplit[2].trim();
          }
        }
      }

      const toBlockMatch = comment.match(/TO(?:\s*only)?(?:\s*\(([^)]*)\))?\s*:\s*([^]*?)(?=(?:FROM(?:\s*only)?(?:\s*\([^)]*\))?\s*:|$))/i);
      if (toBlockMatch) {
        if (toBlockMatch[1]) {
          const numMatch = toBlockMatch[1].match(/(\d+)/);
          if (numMatch) toSeats = parseInt(numMatch[1], 10);
        }
        const rawTo = (toBlockMatch[2] || '').trim();
        toText = rawTo;
        if (!fromBlockMatch) {
          const dotSplit = rawTo.match(/^(.*?\.)\s+([^.]*.*)$/);
          if (dotSplit) {
            const testMatch = matchAttendeesInText(dotSplit[2], driverFirst, driverLast, scoutEntries, adultEntries, firstNameFrequency, rosterScoutEntries, rosterAdultEntries, nameDictionary, driverRelatedScouts);
            if (testMatch.matchedScouts.length === 0 && testMatch.matchedAdults.length === 0 && testMatch.ambiguousNotes.length === 0) {
              cleanNote = cleanNote ? `${cleanNote}. ${dotSplit[2].trim()}` : dotSplit[2].trim();
            }
          }
        }
      }

      if (/^open\.?$/i.test(bothText.trim())) bothText = '';
      if (/^open\.?$/i.test(toText.trim())) toText = '';
      if (/^open\.?$/i.test(fromText.trim())) fromText = '';
      bothText = bothText.replace(/^taking\s+/i, '');
      toText = toText.replace(/^taking\s+/i, '');
      fromText = fromText.replace(/^taking\s+/i, '');

      const fullToText = [bothText, toText].filter(Boolean).join(', ');
      const fullFromText = [bothText, fromText].filter(Boolean).join(', ');

      const toMatch = matchAttendeesInText(fullToText, driverFirst, driverLast, scoutEntries, adultEntries, firstNameFrequency, rosterScoutEntries, rosterAdultEntries, nameDictionary, driverRelatedScouts);
      const fromMatch = matchAttendeesInText(fullFromText, driverFirst, driverLast, scoutEntries, adultEntries, firstNameFrequency, rosterScoutEntries, rosterAdultEntries, nameDictionary, driverRelatedScouts);

      claimedScoutsTo = toMatch.matchedScouts;
      claimedAdultsTo = toMatch.matchedAdults;
      claimedScoutsFrom = fromMatch.matchedScouts;
      claimedAdultsFrom = fromMatch.matchedAdults;
      claimedRidersTo = toMatch.matchedRiders || [];
      claimedRidersFrom = fromMatch.matchedRiders || [];

      // Register TO scouts in scoutRideMap
      claimedScoutsTo.forEach((sc) => {
        const cur = scoutRideMap.get(sc.originalName) || { driverNameTo: null, driverNameFrom: null, statusTo: null, statusFrom: null };
        cur.driverNameTo = d.name;
        cur.statusTo = sc.status;
        scoutRideMap.set(sc.originalName, cur);

        const list = scoutDriversTo.get(sc.originalName) || [];
        if (!list.includes(d.name)) list.push(d.name);
        scoutDriversTo.set(sc.originalName, list);
      });

      // Register FROM scouts in scoutRideMap
      claimedScoutsFrom.forEach((sc) => {
        const cur = scoutRideMap.get(sc.originalName) || { driverNameTo: null, driverNameFrom: null, statusTo: null, statusFrom: null };
        cur.driverNameFrom = d.name;
        cur.statusFrom = sc.status;
        scoutRideMap.set(sc.originalName, cur);

        const list = scoutDriversFrom.get(sc.originalName) || [];
        if (!list.includes(d.name)) list.push(d.name);
        scoutDriversFrom.set(sc.originalName, list);
      });

      // Combine matched scouts & adults for backwards-compatible arrays
      const scoutNameSet = new Set();
      [...claimedScoutsTo, ...claimedScoutsFrom].forEach((sc) => {
        if (!scoutNameSet.has(sc.name)) {
          scoutNameSet.add(sc.name);
          matchedScouts.push(sc);
        }
      });

      const adultNameSet = new Set();
      [...claimedAdultsTo, ...claimedAdultsFrom].forEach((ad) => {
        if (!adultNameSet.has(ad)) {
          adultNameSet.add(ad);
          matchedAdults.push(ad);
          claimedAdultsSet.add(ad);
        }
      });

      const seenAmbTokens = new Set();
      ambiguousNotes = [];
      [...toMatch.ambiguousNotes, ...fromMatch.ambiguousNotes].forEach((amb) => {
        if (!seenAmbTokens.has(amb.token)) {
          seenAmbTokens.add(amb.token);
          ambiguousNotes.push(amb);
        }
      });

      ambiguousNotes.forEach((amb) => {
        allClarifications.push({
          driverName: d.name,
          token: amb.token,
          candidates: amb.candidates,
          note: amb.note,
        });
        (amb.candidateScouts || []).forEach((c) => {
          const mentions = scoutAmbiguousMentions.get(c.originalName) || [];
          mentions.push(d.name);
          scoutAmbiguousMentions.set(c.originalName, mentions);
        });
      });
    } else {
      // Standard / unified parser
      const match = matchAttendeesInText(comment, driverFirst, driverLast, scoutEntries, adultEntries, firstNameFrequency, rosterScoutEntries, rosterAdultEntries, nameDictionary, driverRelatedScouts);
      matchedScouts = match.matchedScouts;
      matchedAdults = match.matchedAdults;
      ambiguousNotes = match.ambiguousNotes;

      // Extract clean note if comment starts with "Taking: ... ." or "Both (...): ... ."
      const takingMatch = comment.match(/^(?:Taking|Both(?:\s*\(\d+\))?):\s*([^.]+)\.?(.*)$/i);
      if (takingMatch) {
        cleanNote = (takingMatch[2] || '').trim();
      } else {
        // Strip matched rider names, driver name/surname, and boilerplate words to extract clean driver notes
        const riderWords = new Set();
        matchedScouts.forEach((sc) => {
          const scName = (typeof sc === 'string' ? sc : (sc.name || sc.displayName || '')).toLowerCase();
          scName.replace(/[^a-z0-9]/g, ' ').split(/\s+/).filter(Boolean).forEach((w) => {
            riderWords.add(w);
            (NICKNAMES[w] || []).forEach((n) => riderWords.add(n));
          });
          if (sc.originalName) {
            sc.originalName.toLowerCase().replace(/[^a-z0-9]/g, ' ').split(/\s+/).filter(Boolean).forEach((w) => {
              riderWords.add(w);
              (NICKNAMES[w] || []).forEach((n) => riderWords.add(n));
            });
          }
        });
        matchedAdults.forEach((ad) => {
          const adName = (typeof ad === 'string' ? ad : (ad.name || ad.displayName || '')).toLowerCase();
          adName.replace(/[^a-z0-9]/g, ' ').split(/\s+/).filter(Boolean).forEach((w) => {
            riderWords.add(w);
            (NICKNAMES[w] || []).forEach((n) => riderWords.add(n));
          });
        });

        // Add driver's own name components so driver full name or surname is never treated as a special instruction
        if (driverFirst) {
          riderWords.add(driverFirst);
          (NICKNAMES[driverFirst] || []).forEach((n) => riderWords.add(n));
        }
        if (driverLast) {
          riderWords.add(driverLast);
        }
        if (d.name) {
          d.name.toLowerCase().replace(/[^a-z0-9]/g, ' ').split(/\s+/).filter(Boolean).forEach((w) => riderWords.add(w));
        }

        const boilerplate = new Set([
          'to', 'from', 'taking', 'takes', 'take', 'driving', 'drives', 'drive', 'with', 'and', 'seats',
          'seat', 'room', 'space', 'more', 'spots', 'spot', 'both', 'ways', 'way', 'only',
          'car', 'rides', 'ride', 'riding', 'for', 'scouts', 'scout', 'open', 'myself', 'self',
          'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
          'available', 'avaliable', 'return', 'trip', 'inbound', 'outbound', 'none', 'full', 'no',
          'driver', 'me', 'i', 'mom', 'dad', 'parent', 'chaperone', 'kids', 'kid', 'son', 'sons',
          'daughter', 'daughters', 'child', 'children', 'family', 'his', 'her', 'my', 'our', 'their',
        ]);

        function isFuzzyNameMatch(word, target) {
          if (!word || !target || word.length < 4 || target.length < 4) return false;
          if (word === target) return true;
          // Levenshtein distance 1 for typo tolerance (e.g. christana vs christina)
          if (Math.abs(word.length - target.length) > 1) return false;
          let diffs = 0;
          let i = 0, j = 0;
          while (i < word.length && j < target.length) {
            if (word[i] !== target[j]) {
              diffs++;
              if (diffs > 1) return false;
              if (word.length > target.length) i++;
              else if (target.length > word.length) j++;
              else { i++; j++; }
            } else {
              i++; j++;
            }
          }
          return true;
        }

        const sentences = comment.split(/(?<=[.!?])\s+/);
        const nonRiderSentences = [];
        for (const s of sentences) {
          const sNorm = s.toLowerCase().replace(/[^a-z0-9]/g, ' ');
          const words = sNorm.split(/\s+/).filter((w) => w.length > 2);
          const meaningfulWords = words.filter((w) => {
            if (boilerplate.has(w) || riderWords.has(w)) return false;
            if (driverFirst && isFuzzyNameMatch(w, driverFirst)) return false;
            if (driverLast && isFuzzyNameMatch(w, driverLast)) return false;
            return true;
          });
          if (meaningfulWords.length > 0) {
            nonRiderSentences.push(s.trim());
          }
        }
        cleanNote = nonRiderSentences.join(' ').replace(/^[.\s,;:]+|[.\s,;:]+$/g, '').trim();
      }

      const { drivesTo, drivesFrom } = getDrivingLegFlags(d.drivingToFrom);

      const bothSeatsMatch = comment.match(/^Both\s*\((?:(\d+)(?:\s*seats?)?)?\)/i);
      const effectiveCap = (bothSeatsMatch && bothSeatsMatch[1]) ? parseInt(bothSeatsMatch[1], 10) : passengerCapacity;
      toSeats = drivesTo ? effectiveCap : 0;
      fromSeats = drivesFrom ? effectiveCap : 0;

      claimedScoutsTo = drivesTo ? matchedScouts : [];
      claimedScoutsFrom = drivesFrom ? matchedScouts : [];
      claimedAdultsTo = drivesTo ? matchedAdults : [];
      claimedAdultsFrom = drivesFrom ? matchedAdults : [];
      claimedRidersTo = drivesTo ? (match.matchedRiders || []) : [];
      claimedRidersFrom = drivesFrom ? (match.matchedRiders || []) : [];

      matchedScouts.forEach((sc) => {
        const cur = scoutRideMap.get(sc.originalName) || { driverNameTo: null, driverNameFrom: null, statusTo: null, statusFrom: null };
        if (drivesTo) {
          cur.driverNameTo = d.name;
          cur.statusTo = sc.status;
          const list = scoutDriversTo.get(sc.originalName) || [];
          if (!list.includes(d.name)) list.push(d.name);
          scoutDriversTo.set(sc.originalName, list);
        }
        if (drivesFrom) {
          cur.driverNameFrom = d.name;
          cur.statusFrom = sc.status;
          const list = scoutDriversFrom.get(sc.originalName) || [];
          if (!list.includes(d.name)) list.push(d.name);
          scoutDriversFrom.set(sc.originalName, list);
        }
        scoutRideMap.set(sc.originalName, cur);
      });

      matchedAdults.forEach((ad) => claimedAdultsSet.add(ad));

      ambiguousNotes.forEach((amb) => {
        allClarifications.push({
          driverName: d.name,
          token: amb.token,
          candidates: amb.candidates,
          note: amb.note,
        });
        (amb.candidateScouts || []).forEach((c) => {
          const mentions = scoutAmbiguousMentions.get(c.originalName) || [];
          mentions.push(d.name);
          scoutAmbiguousMentions.set(c.originalName, mentions);
        });
      });
    }

    // Explicit open seats note check
    let explicitOpen = null;
    let explicitOpenNote = '';
    const openMatch = comment.match(/(?:and\s+)?(\d+)\s+(?:more|open|spots|extra|available|avaliable)/i)
      || comment.match(/(?:room|space)\s+for\s+(\d+)/i)
      || comment.match(/(\d+)\s+open\s+seats?/i)
      || comment.match(/(\d+)\s+seats?\s+(?:open|available|avaliable)/i);
    if (openMatch) {
      explicitOpen = parseInt(openMatch[1], 10);
      explicitOpenNote = openMatch[0];
    }

    const openSeatsTo = Math.max(0, toSeats - (claimedScoutsTo.length + claimedAdultsTo.length));
    const openSeatsFrom = Math.max(0, fromSeats - (claimedScoutsFrom.length + claimedAdultsFrom.length));
    const totalFilled = matchedScouts.length + matchedAdults.length + ambiguousNotes.length;
    const openSeats = explicitOpen !== null ? explicitOpen : Math.max(0, passengerCapacity - totalFilled);

    return {
      ...d,
      claimedScouts: matchedScouts,
      claimedAdults: matchedAdults,
      claimedScoutsTo,
      claimedScoutsFrom,
      claimedAdultsTo,
      claimedAdultsFrom,
      claimedRidersTo,
      claimedRidersFrom,
      claimedRiders: [...claimedRidersTo, ...claimedRidersFrom],
      toSeats,
      fromSeats,
      openSeatsTo: d.attending === 'Y' ? openSeatsTo : 0,
      openSeatsFrom: d.attending === 'Y' ? openSeatsFrom : 0,
      ambiguousNotes,
      openSeats: d.attending === 'Y' ? openSeats : 0,
      explicitOpenNote,
      cleanNote,
    };
  });

  const duplicateClaimsMap = new Map();
  scoutDriversTo.forEach((driversList, origName) => {
    if (driversList.length > 1) {
      const cur = duplicateClaimsMap.get(origName) || { scoutName: origName, driversTo: [], driversFrom: [] };
      cur.driversTo = driversList;
      duplicateClaimsMap.set(origName, cur);
    }
  });
  scoutDriversFrom.forEach((driversList, origName) => {
    if (driversList.length > 1) {
      const cur = duplicateClaimsMap.get(origName) || { scoutName: origName, driversTo: [], driversFrom: [] };
      cur.driversFrom = driversList;
      duplicateClaimsMap.set(origName, cur);
    }
  });

  const duplicateRiderClaims = Array.from(duplicateClaimsMap.values()).map((item) => {
    const isBoth = item.driversTo.length > 1 && item.driversFrom.length > 1;
    const direction = isBoth ? 'Both' : (item.driversTo.length > 1 ? 'TO' : 'FROM');
    const allDrivers = Array.from(new Set([...item.driversTo, ...item.driversFrom]));
    return {
      scoutName: item.scoutName,
      direction,
      drivers: allDrivers,
      driversTo: item.driversTo,
      driversFrom: item.driversFrom,
    };
  });

  const baseScoutOriginalNames = new Set(scouts.map((s) => s.name));
  const nonAttendingRosterScouts = [];

  scoutRideMap.forEach((rideInfo, scName) => {
    if (!baseScoutOriginalNames.has(scName)) {
      const rosterEntry = rosterScoutEntries.find((r) => r.originalName === scName);
      nonAttendingRosterScouts.push({
        name: scName,
        patrol: rosterEntry ? rosterEntry.patrol : '',
        comment: '',
        permissionGiven: '',
        medicalNeeded: '',
        bsaRegistered: 'Current',
        attending: 'N',
      });
    }
  });

  const allScoutsForEnrichment = [...scouts, ...nonAttendingRosterScouts];

  const enrichedScouts = allScoutsForEnrichment.map((s) => {
    const rideInfo = scoutRideMap.get(s.name);
    const ambiguousDrivers = scoutAmbiguousMentions.get(s.name);
    const driversToList = scoutDriversTo.get(s.name) || [];
    const driversFromList = scoutDriversFrom.get(s.name) || [];
    const isDuplicate = driversToList.length > 1 || driversFromList.length > 1;

    let rideStatus = 'unassigned';
    let assignedDriver = null;
    let assignedDriverTo = null;
    let assignedDriverFrom = null;
    let rideDirection = 'None';
    let rideNote = s.attending === 'N' ? 'Not Attending' : '';

    if (rideInfo) {
      assignedDriverTo = driversToList.join(' and ') || rideInfo.driverNameTo;
      assignedDriverFrom = driversFromList.join(' and ') || rideInfo.driverNameFrom;

      if (assignedDriverTo && assignedDriverFrom) {
        rideDirection = 'Both';
        rideStatus = isDuplicate ? 'duplicate' : (rideInfo.statusTo || rideInfo.statusFrom || 'confirmed');
        assignedDriver = assignedDriverTo === assignedDriverFrom
          ? assignedDriverTo
          : `${assignedDriverTo} / ${assignedDriverFrom}`;
      } else if (assignedDriverTo) {
        rideDirection = 'To';
        rideStatus = isDuplicate ? 'duplicate' : (rideInfo.statusTo || 'confirmed');
        assignedDriver = assignedDriverTo;
      } else if (assignedDriverFrom) {
        rideDirection = 'From';
        rideStatus = isDuplicate ? 'duplicate' : (rideInfo.statusFrom || 'confirmed');
        assignedDriver = assignedDriverFrom;
      }
    } else if (ambiguousDrivers && ambiguousDrivers.length > 0) {
      rideStatus = 'ambiguous';
      rideNote = `Mentioned without last name by ${ambiguousDrivers.join(', ')}`;
    }

    const nameEntry = nameDictionary ? (nameDictionary.get(s.name) || nameDictionary.get((s.name || '').toLowerCase())) : null;

    return {
      ...s,
      compactName: nameEntry ? nameEntry.compactName : s.name,
      displayName: nameEntry ? nameEntry.displayName : (s.displayName || s.name),
      assignedDriver,
      assignedDriverTo,
      assignedDriverFrom,
      rideDirection,
      rideStatus,
      rideNote,
      isDuplicate,
      duplicateDriversTo: driversToList.length > 1 ? driversToList : [],
      duplicateDriversFrom: driversFromList.length > 1 ? driversFromList : [],
    };
  });

  const assignedAttendingScoutsCount = Array.from(scoutRideMap.keys()).filter((name) => baseScoutOriginalNames.has(name)).length;

  return {
    enrichedDrivers,
    enrichedScouts,
    adultRidersCount: claimedAdultsSet.size,
    assignedScoutsCount: assignedAttendingScoutsCount,
    clarificationsNeeded: allClarifications,
    duplicateRiderClaims,
    nameMap: nameDictionary ? nameDictionary.toPlainObject() : {},
    nameDictionary,
  };
}


export function normalizeCommentForComparison(c) {
  if (!c || typeof c !== "string") return "";
  return c
    .trim()
    .replace(/\s+/g, " ")
    .replace(/\.{2,}/g, ".")
    .replace(/\b([A-Za-z]+ [A-Z])\.(?=[,\s]|$)/g, "$1")
    .replace(/[.,;:]+$/, "")
    .replace(/\b(both|to|from)\b/gi, (m) => m.toUpperCase())
    .trim();
}

export function areCommentsFunctionallyEquivalent(c1, c2) {
  if (!c1 && !c2) return true;
  if (!c1 || !c2) return false;
  return normalizeCommentForComparison(c1).toLowerCase() === normalizeCommentForComparison(c2).toLowerCase();
}

export function formatShortRiderLabel(fullName, useInitial = false) {
  const raw = String(fullName || "").trim();
  if (!raw) return "";
  let first = "";
  let last = "";
  if (raw.includes(",")) {
    const [l, f] = raw.split(",").map((s) => s.trim());
    first = (f || "").split(/\s+/)[0] || "";
    last = l || "";
  } else {
    const parts = raw.split(/\s+/);
    first = parts[0] || "";
    last = parts.length > 1 ? parts[parts.length - 1] : "";
  }
  if (!first) return raw;
  if (!last) return first;
  return useInitial ? `${first} ${last[0]}.` : `${first} ${last}`;
}

function truncateAtBoundaryWithEllipsis(text, maxLen = 100) {
  const clean = String(text || "").trim();
  if (clean.length <= maxLen) return clean;
  const limit = Math.max(1, maxLen - 1);
  let cut = clean.slice(0, limit);
  // Prefer breaking cleanly after the last comma/pipe/space so we do not cut mid-word
  const sepIdx = Math.max(cut.lastIndexOf(", "), cut.lastIndexOf(" | "), cut.lastIndexOf(". "));
  if (sepIdx >= Math.floor(limit * 0.45)) {
    cut = cut.slice(0, sepIdx);
  } else {
    const spaceIdx = cut.lastIndexOf(" ");
    if (spaceIdx >= Math.floor(limit * 0.55)) {
      cut = cut.slice(0, spaceIdx);
    }
  }
  cut = cut.replace(/[,;|\s]+$/, "");
  return cut ? `${cut}…` : `${clean.slice(0, limit)}…`;
}

export function formatDriverSelfServiceComment({
  toRiders = [],
  fromRiders = [],
  toSeats,
  fromSeats,
  drivingToFrom = "To and From",
  shortNote = "",
} = {}) {
  const cleanNote = String(shortNote || "").replace(/\s+/g, " ").trim();
  const dir = String(drivingToFrom || "To and From").trim();
  if (/not\s+driving/i.test(dir)) {
    return truncateAtBoundaryWithEllipsis(cleanNote, 100);
  }

  const normList = (arr) => Array.from(new Set(
    (Array.isArray(arr) ? arr : [])
      .map((s) => String(s || "").trim())
      .filter(Boolean),
  ));

  const toList = normList(toRiders);
  const fromList = normList(fromRiders);
  const isToOnly = /^to(\s*only)?$/i.test(dir);
  const isFromOnly = /^from(\s*only)?$/i.test(dir);

  const hasSplitSeats = !isToOnly && !isFromOnly
    && toSeats !== undefined && fromSeats !== undefined
    && Number(toSeats) !== Number(fromSeats);

  const sameLegs = !isToOnly && !isFromOnly && !hasSplitSeats
    && toList.length === fromList.length
    && toList.every((n, i) => areExactSamePersonName(n, fromList[i]));

  function packList(prefix, suffix, list, useInitial, maxLen) {
    const labels = list.map((n) => formatShortRiderLabel(n, useInitial)).filter(Boolean);
    if (labels.length === 0) return "";
    const full = `${prefix}${labels.join(", ")}${suffix}`;
    if (full.length <= maxLen) return full;
    const kept = [];
    for (const lbl of labels) {
      const candidate = `${prefix}${[...kept, lbl].join(", ")}${suffix}`;
      const reserve = kept.length + 1 < labels.length ? 1 : 0; // room for "…"
      if (candidate.length + reserve <= maxLen) {
        kept.push(lbl);
      } else {
        break;
      }
    }
    if (kept.length === 0) return truncateAtBoundaryWithEllipsis(full, maxLen);
    const body = `${prefix}${kept.join(", ")}…${suffix}`;
    return body.length <= maxLen ? body : truncateAtBoundaryWithEllipsis(body, maxLen);
  }

  function buildBody(useInitial, compactTruncate = false) {
    const fmt = (list) => list.map((n) => formatShortRiderLabel(n, useInitial)).filter(Boolean).join(", ");
    if (isToOnly) return compactTruncate ? packList("", "", toList, useInitial, 100) : fmt(toList);
    if (isFromOnly) return compactTruncate ? packList("", "", fromList, useInitial, 100) : fmt(fromList);
    if (sameLegs) return compactTruncate ? packList("", "", toList, useInitial, 100) : fmt(toList);

    if (hasSplitSeats) {
      const toPart = `TO (${Number(toSeats)}): ${fmt(toList) || "Open"}.`;
      const fromPart = `FROM (${Number(fromSeats)}): ${fmt(fromList) || "Open"}.`;
      const joined = `${toPart} ${fromPart}`;
      if (!compactTruncate || joined.length <= 100) return joined;
      return truncateAtBoundaryWithEllipsis(joined, 100);
    }

    const parts = [];
    if (toList.length > 0) parts.push(`TO: ${fmt(toList)}`);
    if (fromList.length > 0) parts.push(`FROM: ${fmt(fromList)}`);
    const joined = parts.join(" | ");
    if (!compactTruncate || joined.length <= 100) return joined;
    return truncateAtBoundaryWithEllipsis(joined, 100);
  }

  let body = buildBody(false, false);
  if (body.length > 100 || (cleanNote && `${body} - ${cleanNote}`.length > 100)) {
    body = buildBody(true, false);
  }
  if (body.length > 100) {
    body = buildBody(true, true);
  }

  if (cleanNote) {
    const sep = body ? (body.endsWith(".") ? " " : " - ") : "";
    const combined = body ? `${body}${sep}${cleanNote}` : cleanNote;
    if (combined.length <= 100) return combined;
    const avail = 100 - body.length - sep.length;
    // Append a truncated note only when at least 8 chars remain; full note always lives in app state
    if (avail >= 8) {
      return `${body}${sep}${truncateAtBoundaryWithEllipsis(cleanNote, avail)}`;
    }
  }

  return truncateAtBoundaryWithEllipsis(body, 100);
}

export {
  firstMatches,
  levenshteinDistance,
  buildNameDictionary,
  matchAttendeesInText,
  parseDriverComments,
};
