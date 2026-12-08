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
    const targetRef = { twhMemberId: /^(adult|scout):\d+$/i.test(memberId) ? memberId : '', memberId, name };
    const drv = (d?.drivers || []).find((x) => (memberId ? sameMember(x, targetRef) : samePerson(x.name, name)));
    const sc = (d?.scouts || []).find((s) => (memberId ? sameMember(s, targetRef) : samePerson(s.name, name)));
    const ad = (d?.adults || []).find((a) => (memberId ? sameMember(a, targetRef) : samePerson(a.name, name)));

    if (kindHint === 'driver' && drv) {
      const phones = [drv.cellPhone, drv.homePhone, drv.phone].filter(Boolean);
      const veh = drv.registeredVehicle || drv.vehicle || '';
      return {
        name: drv.name,
        role: `Driver${drv.attending === 'N' ? ' • Not Attending' : ' • Adult'}`,
        phones: Array.from(new Set(phones)),
        email: drv.email || '',
        venmoHandle: (drv.venmoShareConsent && drv.venmoHandle) ? drv.venmoHandle : '',
        extra: [veh ? `🚗 ${veh}` : '', drv.comment ? `💬 "${drv.comment}"` : ''].filter(Boolean),
      };
    }
    if (sc) {
      const phones = [sc.parentPhone, sc.cellPhone, sc.phone].filter(Boolean);
      return {
        name: sc.name,
        role: `Scout${sc.patrol ? ` • ${sc.patrol}` : ''}`,
        phones: Array.from(new Set(phones)),
        email: sc.parentEmail || sc.email || '',
        venmoHandle: '',
        extra: [
          sc.boosterStatus === 'needs_booster' ? '🪑 Booster / car seat noted (CA AB 435)' : '',
          sc.parentNames ? `👨‍👩‍👧 Parent: ${sc.parentNames}` : '',
          sc.rideStatus === 'unassigned' ? '⚠️ Needs a ride' : (sc.assignedDriver ? `🚗 With ${sc.assignedDriver}` : ''),
        ].filter(Boolean),
      };
    }
    if (drv || ad) {
      const p = drv || ad;
      const phones = [p.cellPhone, p.homePhone, p.phone].filter(Boolean);
      const veh = p.registeredVehicle || p.vehicle || '';
      return {
        name: p.name,
        role: drv ? 'Driver • Adult' : 'Adult',
        phones: Array.from(new Set(phones)),
        email: p.email || '',
        venmoHandle: (p.venmoShareConsent && p.venmoHandle) ? p.venmoHandle : '',
        extra: veh ? [`🚗 ${veh}`] : [],
      };
    }
    return { name, role: 'Member', phones: [], email: '', venmoHandle: '', extra: [] };
  }

  function ensurePopoverMounted() {
    if (popoverMounted) return;
    popoverMounted = true;
    const popWrap = document.createElement('div');
    popWrap.innerHTML = `
      <div class="troop-person-pop" id="troopSharedPersonPop" role="dialog" aria-hidden="true">
        <div class="troop-person-pop-head">
          <div>
            <div class="troop-person-pop-name" id="troopSharedPopName"></div>
            <div class="troop-person-pop-role" id="troopSharedPopRole"></div>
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
      if (personPopEl && personPopEl.classList.contains('open') && !personPopEl.contains(e.target) && !e.target.closest('[data-pop-person]')) {
        closePersonPop();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && personPopEl && personPopEl.classList.contains('open')) {
        closePersonPop();
      }
    });
  }

  function openPersonPop(targetEl, name, kindHint, data, memberId = '') {
    ensurePopoverMounted();
    if (popHoverTimer) {
      clearTimeout(popHoverTimer);
      popHoverTimer = null;
    }
    const info = findPersonDetails(name, kindHint, data, memberId);
    popNameEl.textContent = info.name;
    popRoleEl.textContent = info.role;
    const lines = [];
    if (info.phones.length) {
      lines.push(info.phones.map((ph) => `<div>📞 <a href="tel:${esc(ph.replace(/[^0-9+]/g, ''))}" style="color:var(--troop-primary);text-decoration:none;font-weight:600;">${esc(ph)}</a></div>`).join(''));
    }
    if (info.email) {
      lines.push(`<div>✉️ <a href="mailto:${esc(info.email)}" style="color:var(--troop-primary);text-decoration:none;font-weight:600;word-break:break-all;">${esc(info.email)}</a></div>`);
    }
    if (info.venmoHandle) {
      const h = String(info.venmoHandle).replace(/^@+/, '').trim();
      if (h) {
        lines.push(`<div>💳 <a href="https://venmo.com/u/${encodeURIComponent(h)}" target="_blank" rel="noopener" style="color:var(--troop-primary);text-decoration:none;font-weight:700;">Venmo (@${esc(h)}) ↗</a></div>`);
      }
    }
    if (!info.phones.length && !info.email && !info.venmoHandle) {
      lines.push('<div style="color:var(--troop-muted);font-style:italic;">No phone or email on file.</div>');
    }
    if (info.extra.length) {
      lines.push(`<div style="margin-top:0.4rem;padding-top:0.4rem;border-top:1px solid var(--troop-border);font-size:0.78rem;color:#334155;">${info.extra.map((x) => `<div>${esc(x)}</div>`).join('')}</div>`);
    }
    popBodyEl.innerHTML = lines.join('');

    const rect = targetEl.getBoundingClientRect();
    personPopEl.style.left = `${Math.max(12, Math.min(rect.left, window.innerWidth - 292))}px`;
    personPopEl.style.top = `${Math.max(12, Math.min(rect.bottom + 6, window.innerHeight - 210))}px`;
    personPopEl.classList.add('open');
    personPopEl.setAttribute('aria-hidden', 'false');
  }

  function renderRiderPillsHtml(names, openCount, data) {
    const scouts = data?.scouts || [];
    const pills = names.map((nm) => {
      const sc = scouts.find((s) => samePerson(s.name, nm));
      const bIcon = sc?.boosterStatus === 'needs_booster' ? ' 🪑' : '';
      const mId = sc?.twhMemberId || sc?.memberId || '';
      return `<button type="button" class="troop-rider-pill" data-pop-person="${esc(nm)}" data-pop-member-id="${esc(mId)}" data-pop-kind="rider">${esc(compactName(nm, data))}${bIcon}</button>`;
    });
    if (openCount > 0) pills.push(`<span class="troop-rider-pill-open">+${openCount} open</span>`);
    if (!pills.length) return '<span style="font-size:0.78rem;color:var(--troop-muted);font-style:italic;">No riders assigned</span>';
    return pills.join('');
  }

  function mountAndRenderAllCars(containerEl, state) {
    if (!containerEl || !state?.data) return;
    ensurePopoverMounted();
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

    const filterBar = `
      <div class="troop-seg-group troop-seg-group-full" data-all-cars-filter style="margin-bottom:0.85rem;">
        <button type="button" class="troop-seg-btn ${filterVal === 'all' ? 'active' : ''}" data-pfilter="all">🚘 All (${drivers.length})</button>
        <button type="button" class="troop-seg-btn ${filterVal === 'open' ? 'active' : ''}" data-pfilter="open">🟢 Open (${openDrivers.length})</button>
        <button type="button" class="troop-seg-btn ${filterVal === 'needs' ? 'active' : ''}" data-pfilter="needs">⚠️ Needs Ride (${needsRide.length})</button>
      </div>
    `;

    let bodyHtml = '';
    if (filterVal === 'needs') {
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

    containerEl.innerHTML = filterBar + bodyHtml;
    containerEl.querySelectorAll('[data-all-cars-filter] .troop-seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.filter = btn.getAttribute('data-pfilter') || 'all';
        closePersonPop();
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
            <a id="troopSharedAllCarsReportLink" href="/carpool.html" class="troop-btn troop-btn-secondary">Event Carpool ↗</a>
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
    fullLinkEl.href = eventId ? `/carpool.html?id=${encodeURIComponent(eventId)}` : '/carpool.html';
    backdropEl.classList.add('open');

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
    bodyEl.innerHTML = `
      <div class="troop-loading-card" style="box-shadow:none;border:none;padding:1.75rem 0.5rem;">
        <div class="troop-spinner" aria-hidden="true"></div>
        <div class="troop-loading-title">Loading All Cars…</div>
        <div class="troop-loading-sub">Fetching drivers, open seats, and scout riders from TroopWebHost.</div>
      </div>
    `;
    try {
      const fetchFn = window.TroopAuth?.apiFetch || fetch;
      const res = await fetchFn(`/api/events/${encodeURIComponent(eventId)}/carpool?includeDetails=0`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (reqId !== activeRequestId) return;
      activeData = data;
      renderBody();
    } catch (err) {
      if (reqId !== activeRequestId) return;
      bodyEl.innerHTML = `<div class="troop-banner danger"><div><strong>Could not load carpool data:</strong> ${esc(err.message || err)}</div></div>`;
    }
  }

  window.TroopAllCarsDrawer = { open, close: closeDrawer, renderInline };
})();
