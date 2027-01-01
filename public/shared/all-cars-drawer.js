/**
 * Shared "All Cars" slide-over / bottom-sheet drawer + inline mobile renderer + hover/tap Person Contact Popover.
 * Used across Events Home, My Car wizard (drawer), and Event Carpool Mobile View (inline parity).
 */
(function () {
  if (window.TroopAllCarsDrawer) return;

  const esc = (s) => {
    if (window.TroopUtils && window.TroopUtils.escapeHtml) {
      return window.TroopUtils.escapeHtml(String(s ?? ''));
    }
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  };

  let drawerMounted = false;
  let popoverMounted = false;
  let backdropEl = null;
  let titleEl = null;
  let bodyEl = null;
  let fullLinkEl = null;
  let personPopEl = null;
  let popNameEl = null;
  let popRoleEl = null;
  let popBodyEl = null;
  let popHoverTimer = null;

  let activeData = null;
  let activeUser = null;
  let activeFilter = 'all';
  let activeRequestId = 0;

  function parseNameParts(nm) {
    const raw = String(nm || '').trim();
    if (!raw) return { first: '', last: '' };
    if (raw.includes(',')) {
      const [l, f] = raw.split(',').map((s) => s.trim());
      return { first: (f || '').split(/\s+/)[0] || '', last: l || '' };
    }
    const parts = raw.split(/\s+/);
    return { first: parts[0] || '', last: parts.length > 1 ? parts[parts.length - 1] : '' };
  }

  function samePerson(a, b) {
    if (!a || !b) return false;
    const sa = String(a).trim().toLowerCase();
    const sb = String(b).trim().toLowerCase();
    if (sa === sb) return true;
    const pa = parseNameParts(a);
    const pb = parseNameParts(b);
    return Boolean(
      pa.first && pb.first && pa.last && pb.last
      && pa.first.toLowerCase() === pb.first.toLowerCase()
      && pa.last.toLowerCase() === pb.last.toLowerCase(),
    );
  }

  function canonicalizeRider(nm, data) {
    const clean = String(nm || '').trim();
    if (!clean) return '';
    const d = data || activeData;
    const sc = (d?.scouts || []).find((s) => samePerson(s.name, clean));
    if (sc) return sc.name;
    const ad = (d?.adults || []).find((a) => samePerson(a.name, clean));
    if (ad) return ad.name;
    const rm = (d?.roster || []).find((r) => samePerson(r.name, clean));
    if (rm) return rm.name;
    return clean;
  }

  function compactName(fullName, data) {
    if (!fullName) return '';
    const d = data || activeData;
    const canon = canonicalizeRider(fullName, d);
    const nm = d?.nameMap?.[canon] || d?.nameMap?.[fullName];
    if (typeof nm === 'string' && nm.trim()) return nm.trim();
    if (nm && typeof nm === 'object') {
      const s = nm.compact || nm.short || nm.shortName || nm.display || nm.displayName || '';
      if (typeof s === 'string' && s.trim()) return s.trim();
    }
    const p = parseNameParts(canon || fullName);
    if (!p.first) return String(canon || fullName).trim();
    return p.last ? `${p.first} ${p.last[0]}.` : p.first;
  }

  function getDriverLegRiders(drv, leg, data) {
    if (!drv) return [];
    const raw = leg === 'FROM'
      ? (drv.claimedRidersFrom || drv.claimedScoutsFrom || drv.assignedScoutsFrom || [])
      : (drv.claimedRidersTo || drv.claimedScoutsTo || drv.assignedScoutsTo || []);
    return raw.map((s) => canonicalizeRider(typeof s === 'string' ? s : (s?.name || s?.originalName || s?.matchedName || ''), data)).filter(Boolean);
  }

  function getDriverPassengerSeats(drv) {
    if (!drv) return 0;
    const maxLeg = Math.max(Number(drv.toSeats) || 0, Number(drv.fromSeats) || 0);
    if (maxLeg > 0) return maxLeg;
    if (Number(drv.passengerCapacity) > 0) return Number(drv.passengerCapacity);
    if (Number(drv.seats) > 0) return Math.max(0, Number(drv.seats) - 1);
    return 0;
  }

  function canSeeGroupCompliance(data, user) {
    return Boolean(user?.capabilities?.canCoordinate || user?.capabilities?.canAdmin || user?.canCoordinate || user?.isSiteAdmin || data?.canViewGroupCompliance);
  }

  function buildComplianceWarningHtml(drv, showCompliance) {
    if (!showCompliance) return '';
    const warnings = Array.isArray(drv?.eventCompliance?.warnings) ? drv.eventCompliance.warnings : [];
    const pills = warnings.map((w) => {
      const isDanger = /expired|missing/i.test(w) && !/before event ends/i.test(w);
      const cls = isDanger ? 'troop-pill troop-pill-danger' : 'troop-pill troop-pill-warn';
      return `<span class="${cls}" style="font-size:0.71rem;" title="${esc(w)}">⚠ ${esc(w)}</span>`;
    });
    if (drv?.isCompliant === false && pills.length === 0) {
      pills.push('<span class="troop-pill troop-pill-danger" style="font-size:0.71rem;">⚠ Safety Non-Compliant</span>');
    }
    return pills.length ? `<div class="troop-car-compliance">${pills.join('')}</div>` : '';
  }

  function buildVenmoBadgeHtml(drv) {
    if (!drv?.venmoShareConsent || !drv?.venmoHandle) return '';
    const h = String(drv.venmoHandle).replace(/^@+/, '').trim();
    if (!h) return '';
    return `<a href="https://venmo.com/u/${encodeURIComponent(h)}" target="_blank" rel="noopener" class="troop-car-venmo-link" title="Driver opted in to share Venmo for gas reimbursement">💳 @${esc(h)}</a>`;
  }

  function closePersonPop() {
    if (popHoverTimer) {
      clearTimeout(popHoverTimer);
      popHoverTimer = null;
    }
    if (!personPopEl) return;
    personPopEl.classList.remove('open');
    personPopEl.setAttribute('aria-hidden', 'true');
  }

  function scheduleClosePersonPop() {
    if (popHoverTimer) clearTimeout(popHoverTimer);
    popHoverTimer = setTimeout(() => {
      closePersonPop();
    }, 180);
  }

  function closeDrawer() {
    closePersonPop();
    if (backdropEl) backdropEl.classList.remove('open');
  }

  function sameMember(a, b) {
    if (!a || !b) return false;
    const twhA = typeof a === 'object' ? String(a.twhMemberId || '').trim().toLowerCase() : '';
    const twhB = typeof b === 'object' ? String(b.twhMemberId || '').trim().toLowerCase() : '';
    if (twhA && twhB) return twhA === twhB;
    const idA = typeof a === 'object' ? String(a.twhMemberId || a.memberId || '').trim().toLowerCase() : '';
    const idB = typeof b === 'object' ? String(b.twhMemberId || b.memberId || '').trim().toLowerCase() : '';
    if (idA && idB && idA === idB) return true;
    const nameA = typeof a === 'object' ? (a.name || a.displayName || '') : String(a);
    const nameB = typeof b === 'object' ? (b.name || b.displayName || '') : String(b);
    return samePerson(nameA, nameB);
  }

  function findPersonDetails(name, kindHint, data, memberId = '') {
    const d = data || activeData;
    const utils = window.TroopUtils || {};
    const targetRef = { twhMemberId: /^(adult|scout):\d+$/i.test(memberId) ? memberId : '', memberId, name };
    const adPool = [...(d?.adults || []), ...(d?.roster || []).filter((m) => m?.isAdult)];
    const drv = (d?.drivers || []).find((x) => (memberId ? sameMember(x, targetRef) : samePerson(x.name, name)));
    const sc = (d?.scouts || []).find((s) => (memberId ? sameMember(s, targetRef) : samePerson(s.name, name)));
    const ad = adPool.find((a) => (memberId ? sameMember(a, targetRef) : samePerson(a.name, name)));
    const typedPhones = (obj) => (utils.extractTypedPhones ? utils.extractTypedPhones(obj) : []);
    const mapEcs = (list) => (Array.isArray(list) ? list : []).map((ec) => ({
      name: ec.name || 'Emergency Contact',
      displayName: ec.displayName || (utils.toDisplayName ? utils.toDisplayName(ec.name) : (ec.name || 'Emergency Contact')),
      phones: typedPhones(ec),
    }));
    const wantsAdult = kindHint === 'driver' || kindHint === 'adult' || /^adult:/i.test(String(memberId || ''));

    if (wantsAdult && (drv || ad)) {
      const p = drv || ad;
      const veh = p.registeredVehicle || p.vehicle || '';
      return {
        memberId: p.twhMemberId || p.memberId || '',
        name: p.name,
        displayName: utils.toDisplayName ? utils.toDisplayName(p.name) : p.name,
        role: drv ? `Driver${drv.attending === 'N' ? ' • Not Attending' : ' • Adult'}` : 'Adult',
        isScout: false,
        photoThumbUrl: p.photoThumbUrl || '',
        phones: typedPhones(p),
        email: p.email || '',
        relatedAdults: [],
        emergencyContacts: mapEcs(p.emergencyContacts),
        allergies: String(p.allergies || '').trim(),
        dietary: String(p.dietary || '').trim(),
        venmoHandle: (p.venmoShareConsent && p.venmoHandle) ? p.venmoHandle : '',
        extra: [veh ? `🚗 ${veh}` : '', drv?.comment ? `💬 "${drv.comment}"` : ''].filter(Boolean),
      };
    }
    if (sc) {
      const structuredRelatedAdults = Array.isArray(sc.relatedAdults) && sc.relatedAdults.length
        ? sc.relatedAdults.map((p) => ({
          memberId: p.twhMemberId || p.memberId || '',
          name: p.name,
          displayName: p.displayName || (utils.toDisplayName ? utils.toDisplayName(p.name) : p.name),
          relationship: p.relationship || 'Related',
          isEmergencyContact: Boolean(p.isEmergencyContact),
          phones: typedPhones(p),
          email: p.email || '',
          photoThumbUrl: p.photoThumbUrl || '',
        }))
        : [];
      return {
        memberId: sc.twhMemberId || sc.memberId || '',
        name: sc.name,
        displayName: utils.toDisplayName ? utils.toDisplayName(sc.name) : sc.name,
        role: `Scout${sc.patrol ? ` • ${sc.patrol}` : ''}`,
        isScout: true,
        photoThumbUrl: sc.photoThumbUrl || '',
        phones: typedPhones(sc),
        email: sc.email || '',
        relatedAdults: structuredRelatedAdults,
        emergencyContacts: mapEcs(sc.emergencyContacts),
        allergies: String(sc.allergies || '').trim(),
        dietary: String(sc.dietary || '').trim(),
        venmoHandle: '',
        extra: [
          sc.boosterStatus === 'needs_booster' ? '🪑 Booster noted (CA AB 435)' : '',
          sc.rideStatus === 'unassigned' ? '⚠️ Needs a ride' : (sc.assignedDriver ? `🚗 With ${sc.assignedDriver}` : ''),
        ].filter(Boolean),
      };
    }
    if (drv || ad) {
      const p = drv || ad;
      const veh = p.registeredVehicle || p.vehicle || '';
      return {
        memberId: p.twhMemberId || p.memberId || '',
        name: p.name,
        displayName: utils.toDisplayName ? utils.toDisplayName(p.name) : p.name,
        role: drv ? 'Driver • Adult' : 'Adult',
        isScout: false,
        photoThumbUrl: p.photoThumbUrl || '',
        phones: typedPhones(p),
        email: p.email || '',
        relatedAdults: [],
        emergencyContacts: mapEcs(p.emergencyContacts),
        allergies: String(p.allergies || '').trim(),
        dietary: String(p.dietary || '').trim(),
        venmoHandle: (p.venmoShareConsent && p.venmoHandle) ? p.venmoHandle : '',
        extra: veh ? [`🚗 ${veh}`] : [],
      };
    }
    return { memberId: '', name, displayName: name, role: 'Member', isScout: false, photoThumbUrl: '', phones: [], email: '', relatedAdults: [], emergencyContacts: [], allergies: '', dietary: '', venmoHandle: '', extra: [] };
  }

  function ensurePopoverMounted() {
    if (popoverMounted) return;
    popoverMounted = true;
    const popWrap = document.createElement('div');
    popWrap.innerHTML = `
      <div class="troop-person-pop" id="troopSharedPersonPop" role="dialog" aria-hidden="true">
        <div class="troop-person-pop-head">
          <div style="display:flex;align-items:center;gap:0.55rem;min-width:0;">
            <div id="troopSharedPopAvatar"></div>
            <div style="min-width:0;">
              <div class="troop-person-pop-name" id="troopSharedPopName"></div>
              <div class="troop-person-pop-role" id="troopSharedPopRole"></div>
            </div>
          </div>
          <button type="button" class="troop-btn troop-btn-ghost troop-btn-xs" id="troopSharedPopClose" aria-label="Close">✕</button>
        </div>
        <div class="troop-person-pop-body" id="troopSharedPopBody"></div>
      </div>
    `;
    document.body.appendChild(popWrap.firstElementChild);

    personPopEl = document.getElementById('troopSharedPersonPop');
    popNameEl = document.getElementById('troopSharedPopName');
    popRoleEl = document.getElementById('troopSharedPopRole');
    popBodyEl = document.getElementById('troopSharedPopBody');

    document.getElementById('troopSharedPopClose')?.addEventListener('click', closePersonPop);
    personPopEl?.addEventListener('mouseenter', () => {
      if (popHoverTimer) {
        clearTimeout(popHoverTimer);
        popHoverTimer = null;
      }
    });
    personPopEl?.addEventListener('mouseleave', scheduleClosePersonPop);
    document.addEventListener('click', (e) => {
      if (e.target.closest?.('#troopPhotoLightbox')) return;
      if (personPopEl && personPopEl.classList.contains('open') && !personPopEl.contains(e.target) && !e.target.closest('[data-pop-person], .person-card-trigger, [data-mycar-pop-person]')) {
        closePersonPop();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && document.getElementById('troopPhotoLightbox')?.open) return;
      if (e.key === 'Escape' && personPopEl && personPopEl.classList.contains('open')) {
        closePersonPop();
      }
    });
  }

  function renderTypedPhoneLine(ph) {
    const typeCls = ph.type === 'cell' ? 'is-cell' : 'is-other';
    const smsBtn = ph.type === 'cell'
      ? ` <a href="sms:${esc(ph.digits)}" class="troop-phone-sms-mini" title="Text ${esc(ph.raw)}">Text</a>`
      : '';
    return `<div class="troop-phone-line ${typeCls}"><span class="troop-phone-icon" aria-hidden="true">${esc(ph.icon)}</span><a href="tel:${esc(ph.digits)}" class="troop-phone-link">${esc(ph.raw)}</a><span class="troop-phone-tag">${esc(ph.label)}</span>${smsBtn}</div>`;
  }

  function openPersonPop(targetEl, name, kindHint, data, memberId = '') {
    ensurePopoverMounted();
    if (popHoverTimer) {
      clearTimeout(popHoverTimer);
      popHoverTimer = null;
    }
    const utils = window.TroopUtils || {};
    const info = findPersonDetails(name, kindHint, data, memberId);
    const avEl = document.getElementById('troopSharedPopAvatar');
    if (avEl && utils.renderAvatarHtml) {
      avEl.innerHTML = utils.renderAvatarHtml(info.displayName || info.name, info.photoThumbUrl, 'sm');
    } else if (avEl) {
      avEl.innerHTML = '';
    }
    popNameEl.textContent = info.displayName || info.name;
    popRoleEl.textContent = info.role;
    const isMeaningfulHealthVal = (v) => {
      const s = String(v || '').trim();
      return Boolean(s) && !/^(?:none|n\/a|na|no|nothing|nil|-+|none known|no known allergies|nka|nkda)\.?$/i.test(s);
    };
    const hasAllergies = isMeaningfulHealthVal(info.allergies);
    const hasDietary = isMeaningfulHealthVal(info.dietary);
    const hasMeaningfulHealth = hasAllergies || hasDietary;
    const emergencyContacts = Array.isArray(info.emergencyContacts) ? info.emergencyContacts : [];

    const lines = [];
    if (info.isScout && info.relatedAdults.length) {
      lines.push(`<div class="troop-pop-section-lbl">Related Adults</div>`);
      info.relatedAdults.forEach((p) => {
        const pLink = p.memberId
          ? `<a href="/roster?member=${encodeURIComponent(p.memberId)}" class="troop-pop-parent-name">${esc(p.displayName)}</a>`
          : `<span class="troop-pop-parent-name">${esc(p.displayName)}</span>`;
        const ecBadge = p.isEmergencyContact
          ? ' <span class="troop-ec-badge" title="Emergency Contact" aria-label="Emergency Contact">🆘</span>'
          : '';
        const pPhones = p.phones.map(renderTypedPhoneLine).join('');
        const pEmail = p.email
          ? `<div class="troop-phone-line"><span class="troop-phone-icon" aria-hidden="true">✉️</span><a href="mailto:${esc(p.email)}" class="troop-phone-link" style="word-break:break-all;">${esc(p.email)}</a></div>`
          : '';
        lines.push(`
          <div class="troop-pop-parent-block">
            <div>${pLink} <span class="troop-pop-rel">(Related)</span>${ecBadge}</div>
            ${pPhones}${pEmail}
            ${(!pPhones && !pEmail) ? '<div class="troop-pop-muted">No contact on file</div>' : ''}
          </div>
        `);
      });
    }
    if (emergencyContacts.length) {
      lines.push(`<div class="troop-pop-section-lbl" style="margin-top:0.35rem;">Emergency Contact${emergencyContacts.length > 1 ? 's' : ''}</div>`);
      emergencyContacts.forEach((ec) => {
        const ecPhones = ec.phones.map(renderTypedPhoneLine).join('');
        lines.push(`
          <div class="troop-pop-parent-block">
            <div><strong style="color:var(--troop-text);">${esc(ec.displayName)}</strong> <span class="troop-ec-badge" title="Emergency Contact" aria-label="Emergency Contact">🆘</span></div>
            ${ecPhones || '<div class="troop-pop-muted">No phone on file</div>'}
          </div>
        `);
      });
    }
    if (info.phones.length || info.email) {
      if (info.isScout) lines.push(`<div class="troop-pop-section-lbl" style="margin-top:0.35rem;">Scout Direct Contact</div>`);
      if (info.phones.length) {
        lines.push(info.phones.map(renderTypedPhoneLine).join(''));
      }
      if (info.email) {
        lines.push(`<div class="troop-phone-line"><span class="troop-phone-icon" aria-hidden="true">✉️</span><a href="mailto:${esc(info.email)}" class="troop-phone-link" style="word-break:break-all;">${esc(info.email)}</a></div>`);
      }
    }
    if (info.venmoHandle) {
      const h = String(info.venmoHandle).replace(/^@+/, '').trim();
      if (h) {
        lines.push(`<div class="troop-phone-line"><span class="troop-phone-icon" aria-hidden="true">💳</span><a href="https://venmo.com/u/${encodeURIComponent(h)}" target="_blank" rel="noopener" class="troop-phone-link">Venmo (@${esc(h)}) ↗</a></div>`);
      }
    }
    if (hasMeaningfulHealth) {
      lines.push(`<div class="troop-pop-section-lbl" style="margin-top:0.4rem;">Health &amp; Dietary</div>`);
      lines.push(`<div class="troop-pop-health">
        ${hasAllergies ? `<div class="troop-pop-health-row"><span aria-hidden="true">⚠️</span><span><strong>Allergies:</strong> ${esc(info.allergies)}</span></div>` : ''}
        ${hasDietary ? `<div class="troop-pop-health-row"><span aria-hidden="true">🍽️</span><span><strong>Dietary:</strong> ${esc(info.dietary)}</span></div>` : ''}
      </div>`);
    }
    if (!info.phones.length && !info.email && !info.relatedAdults.length && !emergencyContacts.length && !info.venmoHandle && !hasMeaningfulHealth) {
      lines.push('<div class="troop-pop-muted">No phone or email on file.</div>');
    }
    if (info.extra.length) {
      lines.push(`<div class="troop-pop-extra">${info.extra.map((x) => `<div>${esc(x)}</div>`).join('')}</div>`);
    }
    const rosterHref = info.memberId ? `/roster?member=${encodeURIComponent(info.memberId)}` : '/roster';
    lines.push(`<div class="troop-pop-footer"><a href="${rosterHref}" class="troop-pop-roster-link">📇 View in Roster →</a></div>`);
    popBodyEl.innerHTML = lines.join('');

    const rect = targetEl.getBoundingClientRect();
    const popW = Math.min(310, window.innerWidth - 24);
    personPopEl.style.left = `${Math.max(12, Math.min(rect.left, window.innerWidth - popW - 12))}px`;
    personPopEl.style.top = `${Math.max(12, rect.bottom + 6)}px`;
    personPopEl.classList.add('open');
    personPopEl.setAttribute('aria-hidden', 'false');
    // Clamp vertical position after rendering so taller popovers stay inside viewport
    const popH = personPopEl.offsetHeight || 280;
    const clampedTop = Math.max(12, Math.min(rect.bottom + 6, window.innerHeight - popH - 12));
    personPopEl.style.top = `${clampedTop}px`;
  }

  function renderRiderPillsHtml(names, openCount, data) {
    const scouts = data?.scouts || [];
    const adultsPool = [...(data?.adults || []), ...(data?.drivers || []), ...(data?.roster || []).filter((m) => m?.isAdult)];
    const pills = names.map((nm) => {
      const sc = scouts.find((s) => samePerson(s.name, nm));
      const ad = !sc ? adultsPool.find((a) => samePerson(a.name, nm)) : null;
      const bIcon = sc?.boosterStatus === 'needs_booster' ? ' 🪑' : '';
      const mId = (sc?.twhMemberId || sc?.memberId || ad?.twhMemberId || ad?.memberId || '');
      const kind = ad ? 'adult' : 'rider';
      return `<button type="button" class="troop-rider-pill" data-pop-person="${esc(nm)}" data-pop-member-id="${esc(mId)}" data-pop-kind="${kind}">${esc(compactName(nm, data))}${bIcon}</button>`;
    });
    if (openCount > 0) pills.push(`<span class="troop-rider-pill-open">+${openCount} open</span>`);
    if (!pills.length) return '<span style="font-size:0.78rem;color:var(--troop-muted);font-style:italic;">No riders assigned</span>';
    return pills.join('');
  }

  function mountAndRenderAllCars(containerEl, state) {
    if (!containerEl || !state?.data) return;
    ensurePopoverMounted();
    const utils = window.TroopUtils || {};
    const SMS_MAX = utils.SMS_MAX_RECIPIENTS || 20;
    if (!state.selectedSms) state.selectedSms = new Map(); // normKey -> { digits, raw, label }
    const selectMode = Boolean(state.selectMode);

    const { data, user } = state;
    const filterVal = state.filter || 'all';
    const drivers = data.drivers || [];
    const scouts = data.scouts || [];
    const showCompliance = canSeeGroupCompliance(data, user);

    const needsRide = scouts.filter((s) => s.attending !== 'N' && (s.rideStatus === 'unassigned' || !s.assignedDriverTo || !s.assignedDriverFrom));
    const openDrivers = drivers.filter((d) => {
      const seats = getDriverPassengerSeats(d);
      const oTo = d.openSeatsTo !== undefined ? d.openSeatsTo : Math.max(0, seats - getDriverLegRiders(d, 'TO', data).length);
      const oFrom = d.openSeatsFrom !== undefined ? d.openSeatsFrom : Math.max(0, seats - getDriverLegRiders(d, 'FROM', data).length);
      return oTo > 0 || oFrom > 0;
    });

    const toggleSmsPhone = (ph, label) => {
      if (!ph?.key) return;
      if (state.selectedSms.has(ph.key)) {
        state.selectedSms.delete(ph.key);
      } else if (state.selectedSms.size < SMS_MAX) {
        state.selectedSms.set(ph.key, { digits: ph.digits, raw: ph.raw, label });
      }
    };

    const renderSmsPhoneChecks = (person, ownerLabel) => {
      const phones = utils.extractTypedPhones ? utils.extractTypedPhones(person) : [];
      if (!phones.length) return `<span class="troop-pop-muted">No phone on file</span>`;
      const atMax = state.selectedSms.size >= SMS_MAX;
      return `<div class="troop-sms-check-group">${phones.map((ph) => {
        const checked = state.selectedSms.has(ph.key);
        const disabled = !checked && atMax;
        return `
          <label class="troop-sms-check ${ph.type === 'cell' ? 'is-cell' : 'is-other'} ${checked ? 'is-checked' : ''}">
            <input type="checkbox" data-sms-key="${esc(ph.key)}" data-sms-digits="${esc(ph.digits)}" data-sms-raw="${esc(ph.raw)}" data-sms-label="${esc(ownerLabel)}" ${checked ? 'checked' : ''} ${disabled ? 'disabled' : ''}>
            <span>${esc(ph.icon)} ${esc(ph.raw)}</span>
            <span class="troop-phone-tag">${esc(ph.label)}</span>
          </label>
        `;
      }).join('')}</div>`;
    };

    const filterBar = `
      <div class="troop-seg-group troop-seg-group-full" data-all-cars-filter style="margin-bottom:0.85rem;">
        <button type="button" class="troop-seg-btn ${filterVal === 'all' ? 'active' : ''}" data-pfilter="all">🚘 All (${drivers.length})</button>
        <button type="button" class="troop-seg-btn ${filterVal === 'open' ? 'active' : ''}" data-pfilter="open">🟢 Open (${openDrivers.length})</button>
        <button type="button" class="troop-seg-btn ${filterVal === 'needs' ? 'active' : ''}" data-pfilter="needs">⚠️ Needs Ride (${needsRide.length})</button>
      </div>
    `;
    const textGroupRowHtml = selectMode
      ? ''
      : `<div style="display:flex;justify-content:flex-start;margin-top:0.75rem;">
           <button type="button" class="troop-btn troop-btn-secondary troop-btn-sm" data-toggle-sms-mode>💬 Text Group</button>
         </div>`;

    let bodyHtml = '';
    if (selectMode) {
      if (filterVal === 'needs') {
        bodyHtml = !needsRide.length
          ? '<div class="troop-banner success"><div>🎉 Every attending scout has a ride both ways!</div></div>'
          : `<div class="troop-sms-hint">Select parent/guardian numbers (cell 📱 recommended; hard max ${SMS_MAX}).</div>
             <div class="troop-sms-list">${needsRide.map((s) => {
               const relatedAdults = Array.isArray(s.relatedAdults) ? s.relatedAdults : [];
               const sName = compactName(s.name, data);
               const pRows = relatedAdults.length
                 ? relatedAdults.map((p) => `<div class="troop-sms-parent-row"><span class="troop-sms-parent-lbl">${esc(p.displayName || p.name)} <span class="troop-pop-rel">(Related)</span></span>${renderSmsPhoneChecks(p, p.displayName || p.name)}</div>`).join('')
                 : '<span class="troop-pop-muted">No related adult phone on file</span>';
               return `<div class="troop-sms-card"><div class="troop-sms-card-title">⚠️ ${esc(sName)}</div>${pRows}</div>`;
             }).join('')}</div>`;
      } else {
        const visible = filterVal === 'open' ? openDrivers : drivers;
        bodyHtml = !visible.length
          ? '<div style="color:var(--troop-muted);font-size:0.88rem;padding:0.75rem 0;">No cars match this filter.</div>'
          : `<div class="troop-sms-hint">Select driver numbers (cell 📱 recommended; hard max ${SMS_MAX}).</div>
             <div class="troop-sms-list">${visible.map((d) => {
               const dName = compactName(d.name, data);
               return `<div class="troop-sms-card"><div class="troop-sms-card-title">🚗 ${esc(dName)}</div>${renderSmsPhoneChecks(d, dName)}</div>`;
             }).join('')}</div>`;
      }
    } else if (filterVal === 'needs') {
      bodyHtml = !needsRide.length
        ? '<div class="troop-banner success"><div>🎉 Every attending scout has a ride both ways!</div></div>'
        : `<div style="font-size:0.8rem;color:var(--troop-muted);margin-bottom:0.6rem;">Hover or tap any scout for parent contact info:</div>
           <div class="troop-rider-pills">${needsRide.map((s) => {
             const tag = (!s.assignedDriverTo && !s.assignedDriverFrom) ? '' : (!s.assignedDriverTo ? ' (TO)' : ' (FROM)');
             const bIcon = s.boosterStatus === 'needs_booster' ? ' 🪑' : '';
             const mId = s.twhMemberId || s.memberId || '';
             return `<button type="button" class="troop-rider-pill" data-pop-person="${esc(s.name)}" data-pop-member-id="${esc(mId)}" data-pop-kind="rider">⚠️ ${esc(compactName(s.name, data))}${esc(tag)}${bIcon}</button>`;
           }).join('')}</div>`;
    } else {
      const visible = filterVal === 'open' ? openDrivers : drivers;
      bodyHtml = !visible.length
        ? '<div style="color:var(--troop-muted);font-size:0.88rem;padding:0.75rem 0;">No cars match this filter.</div>'
        : visible.map((d) => {
          const isMe = sameMember(d, user);
          const toN = getDriverLegRiders(d, 'TO', data);
          const fromN = getDriverLegRiders(d, 'FROM', data);
          const seats = getDriverPassengerSeats(d);
          const openTo = d.openSeatsTo !== undefined ? d.openSeatsTo : Math.max(0, seats - toN.length);
          const openFrom = d.openSeatsFrom !== undefined ? d.openSeatsFrom : Math.max(0, seats - fromN.length);
          const dir = d.drivingToFrom || 'To and From';
          const isToOnly = /^to(\s*only)?$/i.test(dir);
          const isFromOnly = /^from(\s*only)?$/i.test(dir);
          const same = !isToOnly && !isFromOnly && toN.length === fromN.length && toN.every((n, i) => samePerson(n, fromN[i])) && openTo === openFrom;
          const icon = isToOnly ? '➡️' : (isFromOnly ? '⬅️' : '🚗');
          const cardCls = ['troop-car-card', isMe ? 'is-me' : '', !same ? 'troop-car-card-split' : ''].filter(Boolean).join(' ');
          const pill = isToOnly
            ? '<span class="troop-car-seat-pill is-split">➡️ To Only</span>'
            : (isFromOnly
              ? '<span class="troop-car-seat-pill is-split">⬅️ From Only</span>'
              : (!same
                ? '<span class="troop-car-seat-pill is-split">⇄ Split</span>'
                : (openTo > 0 ? `<span class="troop-car-seat-pill has-open">${openTo} open</span>` : '<span class="troop-car-seat-pill">Full</span>')));

          const venmoHtml = buildVenmoBadgeHtml(d);
          const veh = d.registeredVehicle || d.vehicle || '';
          const subParts = [];
          if (veh) subParts.push(`<span>🚗 ${esc(veh)}</span>`);
          const sublineHtml = subParts.length ? `<div class="troop-car-subline">${subParts.join('')}</div>` : '';
          const compHtml = buildComplianceWarningHtml(d, showCompliance);
          const drvId = d.twhMemberId || d.memberId || '';

          return `
            <div class="${cardCls}">
              <div class="troop-car-cap" aria-hidden="true">${icon}</div>
              <div class="troop-car-main">
                <div class="troop-car-head">
                  <div class="troop-car-driver">
                    <button type="button" class="troop-person-btn" data-pop-person="${esc(d.name)}" data-pop-member-id="${esc(drvId)}" data-pop-kind="driver">${esc(compactName(d.name, data))}${isMe ? ' (You)' : ''}</button>
                    ${venmoHtml}
                  </div>
                  ${pill}
                </div>
                ${sublineHtml}
                ${compHtml}
                ${same
                  ? `<div class="troop-rider-pills">${renderRiderPillsHtml(toN, openTo, data)}</div>`
                  : `<div class="troop-leg-rows">
                       ${!isFromOnly ? `<div class="troop-leg-row"><span class="troop-leg-tag to">TO</span><div class="troop-rider-pills">${renderRiderPillsHtml(toN, openTo, data)}</div></div>` : ''}
                       ${!isToOnly ? `<div class="troop-leg-row"><span class="troop-leg-tag from">FROM</span><div class="troop-rider-pills">${renderRiderPillsHtml(fromN, openFrom, data)}</div></div>` : ''}
                     </div>`
                }
              </div>
            </div>
          `;
        }).join('');
    }

    const renderCapWarningHtml = (skippedCount) => (skippedCount > 0
      ? `<div class="troop-sms-warn">⚠️ ${skippedCount} ${skippedCount === 1 ? 'person was' : 'people were'} not preselected (20-recipient limit reached).</div>`
      : '');

    const selCount = state.selectedSms.size;
    const smsNumbers = Array.from(state.selectedSms.values()).map((v) => v.digits);
    const smsHref = utils.buildSmsUri ? utils.buildSmsUri(smsNumbers) : (smsNumbers.length ? `sms:${smsNumbers.join(',')}` : '');
    const carrierWarn = selCount > 10
      ? `<div class="troop-sms-warn">Some carriers cap group MMS at 10–20 recipients.</div>`
      : '';
    const smsBarHtml = selectMode
      ? `
        <div class="troop-sms-bar" role="region" aria-label="Group text selection">
          <div class="troop-sms-bar-top">
            <span class="troop-sms-count"><strong>${selCount}</strong> / ${SMS_MAX}</span>
            ${selCount > 0
              ? `<a href="${esc(smsHref)}" class="troop-btn troop-btn-primary troop-btn-sm">💬 Text (${selCount})</a>`
              : `<button type="button" class="troop-btn troop-btn-primary troop-btn-sm" disabled>💬 Text (0)</button>`}
            <button type="button" class="troop-btn troop-btn-secondary troop-btn-sm" data-sms-copy ${selCount === 0 ? 'disabled' : ''} title="Copy selected numbers">📋</button>
            <button type="button" class="troop-btn troop-btn-ghost troop-btn-sm" data-sms-clear ${selCount === 0 ? 'disabled' : ''} title="Deselect all">Clear</button>
            <button type="button" class="troop-btn troop-btn-ghost troop-btn-sm" data-sms-cancel title="Close text selection">✕</button>
          </div>
          ${renderCapWarningHtml(state.smsSkippedCount || 0)}
          ${carrierWarn}
        </div>
      `
      : '';

    containerEl.innerHTML = filterBar + bodyHtml + textGroupRowHtml + smsBarHtml;
    containerEl.querySelectorAll('[data-all-cars-filter] .troop-seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.filter = btn.getAttribute('data-pfilter') || 'all';
        closePersonPop();
        mountAndRenderAllCars(containerEl, state);
      });
    });
    containerEl.querySelector('[data-toggle-sms-mode]')?.addEventListener('click', () => {
      state.selectMode = !selectMode;
      state.selectedSms.clear();
      state.smsSkippedCount = 0;
      if (state.selectMode && filterVal !== 'needs') {
        const visibleDrivers = filterVal === 'open' ? openDrivers : drivers;
        const candidates = [];
        for (const d of visibleDrivers) {
          if (user && sameMember(d, user)) continue;
          const phones = utils.extractTypedPhones ? utils.extractTypedPhones(d) : [];
          if (!phones.length) continue;
          candidates.push({ label: compactName(d.name, data), phones });
        }
        const selectedLabels = new Set();
        // Pass 1: all cell numbers first
        for (const c of candidates) {
          const cell = c.phones.find((p) => p.type === 'cell');
          if (!cell || !cell.key) continue;
          if (state.selectedSms.has(cell.key)) { selectedLabels.add(c.label); continue; }
          if (state.selectedSms.size >= SMS_MAX) continue;
          state.selectedSms.set(cell.key, { digits: cell.digits, raw: cell.raw, label: c.label });
          selectedLabels.add(c.label);
        }
        // Pass 2: fallback non-cell numbers only for drivers without a cell
        for (const c of candidates) {
          if (selectedLabels.has(c.label)) continue;
          if (c.phones.some((p) => p.type === 'cell')) continue;
          const fallback = c.phones[0];
          if (!fallback || !fallback.key) continue;
          if (state.selectedSms.has(fallback.key)) { selectedLabels.add(c.label); continue; }
          if (state.selectedSms.size >= SMS_MAX) continue;
          state.selectedSms.set(fallback.key, { digits: fallback.digits, raw: fallback.raw, label: c.label });
          selectedLabels.add(c.label);
        }
        state.smsSkippedCount = candidates.filter((c) => !selectedLabels.has(c.label)).length;
      }
      closePersonPop();
      mountAndRenderAllCars(containerEl, state);
    });
    containerEl.querySelector('[data-sms-clear]')?.addEventListener('click', () => {
      state.selectedSms.clear();
      state.smsSkippedCount = 0;
      mountAndRenderAllCars(containerEl, state);
    });
    containerEl.querySelector('[data-sms-cancel]')?.addEventListener('click', () => {
      state.selectMode = false;
      state.selectedSms.clear();
      state.smsSkippedCount = 0;
      mountAndRenderAllCars(containerEl, state);
    });
    containerEl.querySelector('[data-sms-copy]')?.addEventListener('click', async (e) => {
      const list = Array.from(state.selectedSms.values()).map((v) => v.raw).join(', ');
      if (!list) return;
      try {
        await navigator.clipboard.writeText(list);
        e.currentTarget.textContent = '✓';
        setTimeout(() => { if (e.currentTarget) e.currentTarget.textContent = '📋'; }, 1200);
      } catch {}
    });
    containerEl.querySelectorAll('input[data-sms-key]').forEach((cb) => {
      cb.addEventListener('change', () => {
        toggleSmsPhone({
          key: cb.getAttribute('data-sms-key'),
          digits: cb.getAttribute('data-sms-digits'),
          raw: cb.getAttribute('data-sms-raw'),
        }, cb.getAttribute('data-sms-label') || '');
        mountAndRenderAllCars(containerEl, state);
      });
    });
    containerEl.querySelectorAll('[data-pop-person]').forEach((btn) => {
      const pName = btn.getAttribute('data-pop-person');
      const pMemberId = btn.getAttribute('data-pop-member-id') || '';
      const pKind = btn.getAttribute('data-pop-kind');
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openPersonPop(btn, pName, pKind, data, pMemberId);
      });
      btn.addEventListener('mouseenter', () => {
        if (window.matchMedia && window.matchMedia('(hover: hover)').matches) {
          openPersonPop(btn, pName, pKind, data, pMemberId);
        }
      });
      btn.addEventListener('mouseleave', () => {
        if (window.matchMedia && window.matchMedia('(hover: hover)').matches) {
          scheduleClosePersonPop();
        }
      });
    });
  }

  function renderBody() {
    if (!bodyEl || !activeData) return;
    mountAndRenderAllCars(bodyEl, {
      data: activeData,
      user: activeUser,
      get filter() { return activeFilter; },
      set filter(v) { activeFilter = v; },
    });
  }

  function ensureDrawerMounted() {
    ensurePopoverMounted();
    if (drawerMounted) return;
    drawerMounted = true;

    const wrap = document.createElement('div');
    wrap.innerHTML = `
      <div class="troop-drawer-backdrop" id="troopSharedAllCarsBackdrop" role="dialog" aria-modal="true" aria-labelledby="troopSharedAllCarsTitle">
        <div class="troop-drawer">
          <div class="troop-drawer-handle"></div>
          <div class="troop-drawer-header">
            <h3 class="troop-drawer-title" id="troopSharedAllCarsTitle">🚗🚗 All Cars</h3>
            <button type="button" class="troop-btn troop-btn-ghost" id="troopSharedAllCarsClose" aria-label="Close">✕</button>
          </div>
          <div class="troop-drawer-body" id="troopSharedAllCarsBody"></div>
          <div class="troop-drawer-footer">
            <a id="troopSharedAllCarsReportLink" href="/carpool" class="troop-btn troop-btn-secondary">Event Carpool ↗</a>
            <button type="button" class="troop-btn troop-btn-primary" id="troopSharedAllCarsDone">Done</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(wrap.firstElementChild);

    backdropEl = document.getElementById('troopSharedAllCarsBackdrop');
    titleEl = document.getElementById('troopSharedAllCarsTitle');
    bodyEl = document.getElementById('troopSharedAllCarsBody');
    fullLinkEl = document.getElementById('troopSharedAllCarsReportLink');

    document.getElementById('troopSharedAllCarsClose')?.addEventListener('click', closeDrawer);
    document.getElementById('troopSharedAllCarsDone')?.addEventListener('click', closeDrawer);
    backdropEl.addEventListener('click', (e) => { if (e.target === backdropEl) closeDrawer(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && document.getElementById('troopPhotoLightbox')?.open) return;
      if (e.key === 'Escape' && (!personPopEl || !personPopEl.classList.contains('open')) && backdropEl && backdropEl.classList.contains('open')) {
        closeDrawer();
      }
    });
  }

  function renderInline(containerEl, { carpoolData, currentUser } = {}) {
    if (!containerEl || !carpoolData) return;
    const state = {
      data: carpoolData,
      user: currentUser || null,
      filter: 'all',
    };
    mountAndRenderAllCars(containerEl, state);
  }

  async function open({ eventId, eventTitle, carpoolData, currentUser } = {}) {
    ensureDrawerMounted();
    closePersonPop();
    activeFilter = 'all';
    activeUser = currentUser || null;
    titleEl.textContent = eventTitle ? `🚗🚗 All Cars — ${eventTitle}` : '🚗🚗 All Cars';
    fullLinkEl.style.display = '';
    fullLinkEl.href = eventId ? `/carpool?id=${encodeURIComponent(eventId)}` : '/carpool';
    backdropEl.classList.add('open');
    window.TroopAuth?.trackEvent?.('all_cars_opened', { source_page: window.location.pathname });

    if (carpoolData) {
      activeData = carpoolData;
      renderBody();
      return;
    }

    if (!eventId) {
      bodyEl.innerHTML = '<div class="troop-banner danger"><div>Missing event ID.</div></div>';
      return;
    }

    const reqId = ++activeRequestId;
    const eventCache = window.TroopEventCache || null;
    const cachedEntry = eventCache
      ? eventCache.readEvent(eventId, {
        maxAgeMs: eventCache.NON_EDIT_MAX_AGE_MS,
        requireDetails: false,
        user: currentUser,
      })
      : null;
    const renderedCached = Boolean(cachedEntry && !cachedEntry.isExpired && cachedEntry.data);

    if (renderedCached) {
      activeData = cachedEntry.data;
      renderBody();
    } else {
      bodyEl.innerHTML = `
        <div class="troop-loading-card" style="box-shadow:none;border:none;padding:1.75rem 0.5rem;">
          <div class="troop-spinner" aria-hidden="true"></div>
          <div class="troop-loading-title">Loading All Cars…</div>
          <div class="troop-loading-sub">Fetching drivers, open seats, and scout riders from TroopWebHost.</div>
        </div>
      `;
    }
    try {
      const fetchFn = window.TroopAuth?.apiFetch || fetch;
      const result = eventCache
        ? await eventCache.fetchEvent(eventId, {
          includeDetails: Boolean(cachedEntry?.hasDetails),
          cachedEntry,
          fetchFn,
          user: currentUser,
        })
        : await (async () => {
          const res = await fetchFn(`/api/events/${encodeURIComponent(eventId)}/carpool?includeDetails=0`);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return { notModified: false, data: await res.json() };
        })();
      if (reqId !== activeRequestId) return;
      if (!result.notModified || !renderedCached) {
        activeData = result.data;
        renderBody();
      }
    } catch (err) {
      if (reqId !== activeRequestId) return;
      if (!renderedCached) {
        bodyEl.innerHTML = `<div class="troop-banner danger"><div><strong>Could not load carpool data:</strong> ${esc(err.message || err)}</div></div>`;
      }
    }
  }

  function openSmsPicker({ title = '💬 Text Group', subtitle = '', groups = [], preselectFirstCell = true, currentUser = null } = {}) {
    ensureDrawerMounted();
    ensurePopoverMounted();
    closePersonPop();
    const utils = window.TroopUtils || {};
    const SMS_MAX = utils.SMS_MAX_RECIPIENTS || 20;
    const selectedSms = new Map();
    let skippedCount = 0;

    if (preselectFirstCell) {
      const candidates = [];
      for (const g of groups) {
        for (const row of (g.rows || [])) {
          if (currentUser && sameMember(row.person, currentUser)) continue;
          const phones = utils.extractTypedPhones ? utils.extractTypedPhones(row.person) : [];
          if (!phones.length) continue;
          candidates.push({ label: row.label || '', phones });
        }
      }
      const selectedIdx = new Set();
      // Pass 1: preselect all cell numbers first
      candidates.forEach((c, idx) => {
        const cell = c.phones.find((p) => p.type === 'cell');
        if (!cell || !cell.key) return;
        if (selectedSms.has(cell.key)) { selectedIdx.add(idx); return; }
        if (selectedSms.size >= SMS_MAX) return;
        selectedSms.set(cell.key, { digits: cell.digits, raw: cell.raw, label: c.label });
        selectedIdx.add(idx);
      });
      // Pass 2: fallback non-cell numbers for people with no cell
      candidates.forEach((c, idx) => {
        if (selectedIdx.has(idx)) return;
        if (c.phones.some((p) => p.type === 'cell')) return;
        const fallback = c.phones[0];
        if (!fallback || !fallback.key) return;
        if (selectedSms.has(fallback.key)) { selectedIdx.add(idx); return; }
        if (selectedSms.size >= SMS_MAX) return;
        selectedSms.set(fallback.key, { digits: fallback.digits, raw: fallback.raw, label: c.label });
        selectedIdx.add(idx);
      });
      skippedCount = candidates.filter((_, idx) => !selectedIdx.has(idx)).length;
    }

    titleEl.textContent = title;
    fullLinkEl.style.display = 'none';
    backdropEl.classList.add('open');

    const renderPicker = () => {
      const atMax = selectedSms.size >= SMS_MAX;
      const cardsHtml = groups.length
        ? groups.map((g) => {
            const rowsHtml = (g.rows || []).length
              ? g.rows.map((row) => {
                  const phones = utils.extractTypedPhones ? utils.extractTypedPhones(row.person) : [];
                  const checks = phones.length
                    ? `<div class="troop-sms-check-group">${phones.map((ph) => {
                        const checked = selectedSms.has(ph.key);
                        const disabled = !checked && atMax;
                        return `<label class="troop-sms-check ${ph.type === 'cell' ? 'is-cell' : 'is-other'} ${checked ? 'is-checked' : ''}">
                          <input type="checkbox" data-picker-sms-key="${esc(ph.key)}" data-picker-sms-digits="${esc(ph.digits)}" data-picker-sms-raw="${esc(ph.raw)}" data-picker-sms-label="${esc(row.label || '')}" ${checked ? 'checked' : ''} ${disabled ? 'disabled' : ''}>
                          <span>${esc(ph.icon)} ${esc(ph.raw)}</span>
                          <span class="troop-phone-tag">${esc(ph.label)}</span>
                        </label>`;
                      }).join('')}</div>`
                    : `<span class="troop-pop-muted">No phone on file</span>`;
                  return `<div class="troop-sms-parent-row"><span class="troop-sms-parent-lbl">${esc(row.label || '')}${row.sub ? ` <span class="troop-pop-rel">(${esc(row.sub)})</span>` : ''}</span>${checks}</div>`;
                }).join('')
              : `<span class="troop-pop-muted">No contact phone on file</span>`;
            return `<div class="troop-sms-card"><div class="troop-sms-card-title">${esc(g.title || '')}</div>${rowsHtml}</div>`;
          }).join('')
        : '<div class="troop-pop-muted">No riders or contacts found.</div>';

      const selCount = selectedSms.size;
      const nums = Array.from(selectedSms.values()).map((v) => v.digits);
      const smsHref = utils.buildSmsUri ? utils.buildSmsUri(nums) : (nums.length ? `sms:${nums.join(',')}` : '');
      const warn = selCount > 10 ? `<div class="troop-sms-warn">Some carriers cap group MMS at 10–20 recipients.</div>` : '';
      const capWarn = skippedCount > 0
        ? `<div class="troop-sms-warn">⚠️ ${skippedCount} ${skippedCount === 1 ? 'person was' : 'people were'} not preselected (20-recipient limit reached).</div>`
        : '';

      bodyEl.innerHTML = `
        ${subtitle ? `<div class="troop-sms-hint">${esc(subtitle)}</div>` : ''}
        <div class="troop-sms-list">${cardsHtml}</div>
        <div class="troop-sms-bar" role="region" aria-label="Group text selection">
          <div class="troop-sms-bar-top">
            <span class="troop-sms-count"><strong>${selCount}</strong> / ${SMS_MAX}</span>
            ${selCount > 0
              ? `<a href="${esc(smsHref)}" class="troop-btn troop-btn-primary troop-btn-sm">💬 Text (${selCount})</a>`
              : `<button type="button" class="troop-btn troop-btn-primary troop-btn-sm" disabled>💬 Text (0)</button>`}
            <button type="button" class="troop-btn troop-btn-secondary troop-btn-sm" data-picker-copy ${selCount === 0 ? 'disabled' : ''} title="Copy selected numbers">📋</button>
            <button type="button" class="troop-btn troop-btn-ghost troop-btn-sm" data-picker-clear ${selCount === 0 ? 'disabled' : ''} title="Deselect all">Clear</button>
            <button type="button" class="troop-btn troop-btn-ghost troop-btn-sm" data-picker-close title="Close text selection">✕</button>
          </div>
          ${capWarn}
          ${warn}
        </div>
      `;

      bodyEl.querySelectorAll('input[data-picker-sms-key]').forEach((cb) => {
        cb.addEventListener('change', () => {
          const key = cb.getAttribute('data-picker-sms-key');
          if (selectedSms.has(key)) {
            selectedSms.delete(key);
          } else if (selectedSms.size < SMS_MAX) {
            selectedSms.set(key, {
              digits: cb.getAttribute('data-picker-sms-digits'),
              raw: cb.getAttribute('data-picker-sms-raw'),
              label: cb.getAttribute('data-picker-sms-label') || '',
            });
          }
          renderPicker();
        });
      });
      bodyEl.querySelector('[data-picker-clear]')?.addEventListener('click', () => {
        selectedSms.clear();
        skippedCount = 0;
        renderPicker();
      });
      bodyEl.querySelector('[data-picker-close]')?.addEventListener('click', () => {
        fullLinkEl.style.display = '';
        closeDrawer();
      });
      bodyEl.querySelector('[data-picker-copy]')?.addEventListener('click', async (e) => {
        const list = Array.from(selectedSms.values()).map((v) => v.raw).join(', ');
        if (!list) return;
        try {
          await navigator.clipboard.writeText(list);
          e.currentTarget.textContent = '✓';
          setTimeout(() => { if (e.currentTarget) e.currentTarget.textContent = '📋'; }, 1200);
        } catch {}
      });
    };

    renderPicker();
  }

  window.TroopAllCarsDrawer = { open, close: closeDrawer, renderInline, openPersonPop, closePersonPop, openSmsPicker };
})();
