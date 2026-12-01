/**
 * Shared "All Cars" slide-over / bottom-sheet drawer + clickable Person Contact Popover.
 * Used on both the Events Home page (async fetch) and the My Car wizard (instant preloaded data).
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

  let mounted = false;
  let backdropEl = null;
  let titleEl = null;
  let bodyEl = null;
  let fullLinkEl = null;
  let personPopEl = null;
  let popNameEl = null;
  let popRoleEl = null;
  let popBodyEl = null;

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

  function canonicalizeRider(nm) {
    const clean = String(nm || '').trim();
    if (!clean) return '';
    const sc = (activeData?.scouts || []).find((s) => samePerson(s.name, clean));
    if (sc) return sc.name;
    const ad = (activeData?.adults || []).find((a) => samePerson(a.name, clean));
    if (ad) return ad.name;
    const rm = (activeData?.roster || []).find((r) => samePerson(r.name, clean));
    if (rm) return rm.name;
    return clean;
  }

  function compactName(fullName) {
    if (!fullName) return '';
    const canon = canonicalizeRider(fullName);
    const nm = activeData?.nameMap?.[canon] || activeData?.nameMap?.[fullName];
    if (typeof nm === 'string' && nm.trim()) return nm.trim();
    if (nm && typeof nm === 'object') {
      const s = nm.compact || nm.short || nm.shortName || nm.display || nm.displayName || '';
      if (typeof s === 'string' && s.trim()) return s.trim();
    }
    const p = parseNameParts(canon || fullName);
    if (!p.first) return String(canon || fullName).trim();
    return p.last ? `${p.first} ${p.last[0]}.` : p.first;
  }

  function getDriverLegRiders(drv, leg) {
    if (!drv) return [];
    const raw = leg === 'FROM'
      ? (drv.claimedRidersFrom || drv.claimedScoutsFrom || drv.assignedScoutsFrom || [])
      : (drv.claimedRidersTo || drv.claimedScoutsTo || drv.assignedScoutsTo || []);
    return raw.map((s) => canonicalizeRider(typeof s === 'string' ? s : (s?.name || s?.originalName || s?.matchedName || ''))).filter(Boolean);
  }

  function getDriverPassengerSeats(drv) {
    if (!drv) return 0;
    const maxLeg = Math.max(Number(drv.toSeats) || 0, Number(drv.fromSeats) || 0);
    if (maxLeg > 0) return maxLeg;
    if (Number(drv.passengerCapacity) > 0) return Number(drv.passengerCapacity);
    if (Number(drv.seats) > 0) return Math.max(0, Number(drv.seats) - 1);
    return 0;
  }

  function closePersonPop() {
    if (!personPopEl) return;
    personPopEl.classList.remove('open');
    personPopEl.setAttribute('aria-hidden', 'true');
  }

  function closeDrawer() {
    closePersonPop();
    if (backdropEl) backdropEl.classList.remove('open');
  }

  function findPersonDetails(name, kindHint) {
    const drv = (activeData?.drivers || []).find((d) => samePerson(d.name, name));
    const sc = (activeData?.scouts || []).find((s) => samePerson(s.name, name));
    const ad = (activeData?.adults || []).find((a) => samePerson(a.name, name));

    if (kindHint === 'driver' && drv) {
      const phones = [drv.cellPhone, drv.homePhone, drv.phone].filter(Boolean);
      return {
        name: drv.name,
        role: `Driver${drv.attending === 'N' ? ' • Not Attending' : ' • Adult'}`,
        phones: Array.from(new Set(phones)),
        email: drv.email || '',
        extra: [drv.vehicle ? `🚗 ${drv.vehicle}` : '', drv.comment ? `💬 "${drv.comment}"` : ''].filter(Boolean),
      };
    }
    if (sc) {
      const phones = [sc.parentPhone, sc.cellPhone, sc.phone].filter(Boolean);
      return {
        name: sc.name,
        role: `Scout${sc.patrol ? ` • ${sc.patrol}` : ''}`,
        phones: Array.from(new Set(phones)),
        email: sc.parentEmail || sc.email || '',
        extra: [
          sc.parentNames ? `👨‍👩‍👧 Parent: ${sc.parentNames}` : '',
          sc.rideStatus === 'unassigned' ? '⚠️ Needs a ride' : (sc.assignedDriver ? `🚗 With ${sc.assignedDriver}` : ''),
        ].filter(Boolean),
      };
    }
    if (drv || ad) {
      const p = drv || ad;
      const phones = [p.cellPhone, p.homePhone, p.phone].filter(Boolean);
      return {
        name: p.name,
        role: drv ? 'Driver • Adult' : 'Adult',
        phones: Array.from(new Set(phones)),
        email: p.email || '',
        extra: p.vehicle ? [`🚗 ${p.vehicle}`] : [],
      };
    }
    return { name, role: 'Member', phones: [], email: '', extra: [] };
  }

  function openPersonPop(targetEl, name, kindHint) {
    const info = findPersonDetails(name, kindHint);
    popNameEl.textContent = info.name;
    popRoleEl.textContent = info.role;
    const lines = [];
    if (info.phones.length) {
      lines.push(info.phones.map((ph) => `<div>📞 <a href="tel:${esc(ph.replace(/[^0-9+]/g, ''))}" style="color:var(--t402-primary);text-decoration:none;font-weight:600;">${esc(ph)}</a></div>`).join(''));
    }
    if (info.email) {
      lines.push(`<div>✉️ <a href="mailto:${esc(info.email)}" style="color:var(--t402-primary);text-decoration:none;font-weight:600;word-break:break-all;">${esc(info.email)}</a></div>`);
    }
    if (!info.phones.length && !info.email) {
      lines.push('<div style="color:var(--t402-muted);font-style:italic;">No phone or email on file.</div>');
    }
    if (info.extra.length) {
      lines.push(`<div style="margin-top:0.4rem;padding-top:0.4rem;border-top:1px solid var(--t402-border);font-size:0.78rem;color:#334155;">${info.extra.map((x) => `<div>${esc(x)}</div>`).join('')}</div>`);
    }
    popBodyEl.innerHTML = lines.join('');

    const rect = targetEl.getBoundingClientRect();
    personPopEl.style.left = `${Math.max(12, Math.min(rect.left, window.innerWidth - 292))}px`;
    personPopEl.style.top = `${Math.max(12, Math.min(rect.bottom + 6, window.innerHeight - 190))}px`;
    personPopEl.classList.add('open');
    personPopEl.setAttribute('aria-hidden', 'false');
  }

  function renderRiderPillsHtml(names, openCount) {
    const pills = names.map((nm) => `<button type="button" class="t402-rider-pill" data-pop-person="${esc(nm)}" data-pop-kind="rider">${esc(compactName(nm))}</button>`);
    if (openCount > 0) pills.push(`<span class="t402-rider-pill-open">+${openCount} open</span>`);
    if (!pills.length) return '<span style="font-size:0.78rem;color:var(--t402-muted);font-style:italic;">No riders assigned</span>';
    return pills.join('');
  }

  function renderBody() {
    if (!bodyEl || !activeData) return;
    const drivers = activeData.drivers || [];
    const scouts = activeData.scouts || [];
    const me = activeUser?.name || '';
    const needsRide = scouts.filter((s) => s.attending !== 'N' && (s.rideStatus === 'unassigned' || !s.assignedDriverTo || !s.assignedDriverFrom));
    const openDrivers = drivers.filter((d) => {
      const seats = getDriverPassengerSeats(d);
      const oTo = d.openSeatsTo !== undefined ? d.openSeatsTo : Math.max(0, seats - getDriverLegRiders(d, 'TO').length);
      const oFrom = d.openSeatsFrom !== undefined ? d.openSeatsFrom : Math.max(0, seats - getDriverLegRiders(d, 'FROM').length);
      return oTo > 0 || oFrom > 0;
    });

    const filterBar = `
      <div class="t402-seg-group t402-seg-group-full" id="t402AllCarsFilterSeg" style="margin-bottom:0.85rem;">
        <button type="button" class="t402-seg-btn ${activeFilter === 'all' ? 'active' : ''}" data-pfilter="all">🚘 All (${drivers.length})</button>
        <button type="button" class="t402-seg-btn ${activeFilter === 'open' ? 'active' : ''}" data-pfilter="open">🟢 Open (${openDrivers.length})</button>
        <button type="button" class="t402-seg-btn ${activeFilter === 'needs' ? 'active' : ''}" data-pfilter="needs">⚠️ Needs Ride (${needsRide.length})</button>
      </div>
    `;

    let bodyHtml = '';
    if (activeFilter === 'needs') {
      bodyHtml = !needsRide.length
        ? '<div class="t402-banner success"><div>🎉 Every attending scout has a ride both ways!</div></div>'
        : `<div style="font-size:0.8rem;color:var(--t402-muted);margin-bottom:0.6rem;">Tap any scout for parent contact info:</div>
           <div class="t402-rider-pills">${needsRide.map((s) => {
             const tag = (!s.assignedDriverTo && !s.assignedDriverFrom) ? '' : (!s.assignedDriverTo ? ' (TO)' : ' (FROM)');
             return `<button type="button" class="t402-rider-pill" data-pop-person="${esc(s.name)}" data-pop-kind="rider">⚠️ ${esc(compactName(s.name))}${esc(tag)}</button>`;
           }).join('')}</div>`;
    } else {
      const visible = activeFilter === 'open' ? openDrivers : drivers;
      bodyHtml = !visible.length
        ? '<div style="color:var(--t402-muted);font-size:0.88rem;padding:0.75rem 0;">No cars match this filter.</div>'
        : visible.map((d) => {
          const isMe = samePerson(d.name, me);
          const toN = getDriverLegRiders(d, 'TO');
          const fromN = getDriverLegRiders(d, 'FROM');
          const seats = getDriverPassengerSeats(d);
          const openTo = d.openSeatsTo !== undefined ? d.openSeatsTo : Math.max(0, seats - toN.length);
          const openFrom = d.openSeatsFrom !== undefined ? d.openSeatsFrom : Math.max(0, seats - fromN.length);
          const dir = d.drivingToFrom || 'To and From';
          const isToOnly = /^to(\s*only)?$/i.test(dir);
          const isFromOnly = /^from(\s*only)?$/i.test(dir);
          const same = !isToOnly && !isFromOnly && toN.length === fromN.length && toN.every((n, i) => samePerson(n, fromN[i])) && openTo === openFrom;
          const icon = isToOnly ? '➡️' : (isFromOnly ? '⬅️' : '🚗');
          const cardCls = ['t402-car-card', isMe ? 'is-me' : '', !same ? 't402-car-card-split' : ''].filter(Boolean).join(' ');
          const pill = isToOnly
            ? '<span class="t402-car-seat-pill is-split">➡️ To Only</span>'
            : (isFromOnly
              ? '<span class="t402-car-seat-pill is-split">⬅️ From Only</span>'
              : (!same
                ? '<span class="t402-car-seat-pill is-split">⇄ Split</span>'
                : (openTo > 0 ? `<span class="t402-car-seat-pill has-open">${openTo} open</span>` : '<span class="t402-car-seat-pill">Full</span>')));

          return `
            <div class="${cardCls}">
              <div class="t402-car-cap" aria-hidden="true">${icon}</div>
              <div class="t402-car-main">
                <div class="t402-car-head">
                  <div class="t402-car-driver">
                    <button type="button" class="t402-person-btn" data-pop-person="${esc(d.name)}" data-pop-kind="driver">${esc(compactName(d.name))}${isMe ? ' (You)' : ''}</button>
                  </div>
                  ${pill}
                </div>
                ${same
                  ? `<div class="t402-rider-pills">${renderRiderPillsHtml(toN, openTo)}</div>`
                  : `<div class="t402-leg-rows">
                       ${!isFromOnly ? `<div class="t402-leg-row"><span class="t402-leg-tag to">TO</span><div class="t402-rider-pills">${renderRiderPillsHtml(toN, openTo)}</div></div>` : ''}
                       ${!isToOnly ? `<div class="t402-leg-row"><span class="t402-leg-tag from">FROM</span><div class="t402-rider-pills">${renderRiderPillsHtml(fromN, openFrom)}</div></div>` : ''}
                     </div>`
                }
              </div>
            </div>
          `;
        }).join('');
    }

    bodyEl.innerHTML = filterBar + bodyHtml;
    bodyEl.querySelectorAll('#t402AllCarsFilterSeg .t402-seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeFilter = btn.getAttribute('data-pfilter') || 'all';
        closePersonPop();
        renderBody();
      });
    });
    bodyEl.querySelectorAll('[data-pop-person]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openPersonPop(btn, btn.getAttribute('data-pop-person'), btn.getAttribute('data-pop-kind'));
      });
    });
  }

  function ensureMounted() {
    if (mounted) return;
    mounted = true;

    const wrap = document.createElement('div');
    wrap.innerHTML = `
      <div class="t402-drawer-backdrop" id="t402SharedAllCarsBackdrop" role="dialog" aria-modal="true" aria-labelledby="t402SharedAllCarsTitle">
        <div class="t402-drawer">
          <div class="t402-drawer-handle"></div>
          <div class="t402-drawer-header">
            <h3 class="t402-drawer-title" id="t402SharedAllCarsTitle">🚗🚗 All Cars</h3>
            <button type="button" class="t402-btn t402-btn-ghost" id="t402SharedAllCarsClose" aria-label="Close">✕</button>
          </div>
          <div class="t402-drawer-body" id="t402SharedAllCarsBody"></div>
          <div class="t402-drawer-footer">
            <a id="t402SharedAllCarsReportLink" href="/carpool.html" class="t402-btn t402-btn-secondary">Event Carpool Report ↗</a>
            <button type="button" class="t402-btn t402-btn-primary" id="t402SharedAllCarsDone">Done</button>
          </div>
        </div>
      </div>

      <div class="t402-person-pop" id="t402SharedPersonPop" role="dialog" aria-hidden="true">
        <div class="t402-person-pop-head">
          <div>
            <div class="t402-person-pop-name" id="t402SharedPopName"></div>
            <div class="t402-person-pop-role" id="t402SharedPopRole"></div>
          </div>
          <button type="button" class="t402-btn t402-btn-ghost" id="t402SharedPopClose" style="padding:0.15rem 0.45rem;" aria-label="Close">✕</button>
        </div>
        <div class="t402-person-pop-body" id="t402SharedPopBody"></div>
      </div>
    `;
    document.body.appendChild(wrap);

    backdropEl = document.getElementById('t402SharedAllCarsBackdrop');
    titleEl = document.getElementById('t402SharedAllCarsTitle');
    bodyEl = document.getElementById('t402SharedAllCarsBody');
    fullLinkEl = document.getElementById('t402SharedAllCarsReportLink');
    personPopEl = document.getElementById('t402SharedPersonPop');
    popNameEl = document.getElementById('t402SharedPopName');
    popRoleEl = document.getElementById('t402SharedPopRole');
    popBodyEl = document.getElementById('t402SharedPopBody');

    document.getElementById('t402SharedAllCarsClose')?.addEventListener('click', closeDrawer);
    document.getElementById('t402SharedAllCarsDone')?.addEventListener('click', closeDrawer);
    backdropEl.addEventListener('click', (e) => { if (e.target === backdropEl) closeDrawer(); });
    document.getElementById('t402SharedPopClose')?.addEventListener('click', closePersonPop);
    document.addEventListener('click', (e) => {
      if (personPopEl && personPopEl.classList.contains('open') && !personPopEl.contains(e.target) && !e.target.closest('[data-pop-person]')) {
        closePersonPop();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (personPopEl && personPopEl.classList.contains('open')) closePersonPop();
        else if (backdropEl && backdropEl.classList.contains('open')) closeDrawer();
      }
    });
  }

  async function open({ eventId, eventTitle, carpoolData, currentUser } = {}) {
    ensureMounted();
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
      bodyEl.innerHTML = '<div class="t402-banner danger"><div>Missing event ID.</div></div>';
      return;
    }

    const reqId = ++activeRequestId;
    bodyEl.innerHTML = `
      <div class="t402-loading-card" style="box-shadow:none;border:none;padding:1.75rem 0.5rem;">
        <div class="t402-spinner" aria-hidden="true"></div>
        <div class="t402-loading-title">Loading All Cars…</div>
        <div class="t402-loading-sub">Fetching drivers, open seats, and scout riders from TroopWebHost.</div>
      </div>
    `;
    try {
      const fetchFn = window.TroopAuth?.apiFetch || fetch;
      const res = await fetchFn(`/api/events/${encodeURIComponent(eventId)}/carpool`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (reqId !== activeRequestId) return;
      activeData = data;
      renderBody();
    } catch (err) {
      if (reqId !== activeRequestId) return;
      bodyEl.innerHTML = `<div class="t402-banner danger"><div><strong>Could not load carpool data:</strong> ${esc(err.message || err)}</div></div>`;
    }
  }

  window.TroopAllCarsDrawer = { open, close: closeDrawer };
})();
