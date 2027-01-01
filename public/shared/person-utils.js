/**
 * Shared person/name formatting and HTML escaping utilities for Troop App frontend pages.
 */
(function (global) {
  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function normalizeName(name) {
    if (!name || typeof name !== 'string') return '';
    const trimmed = name.trim().toLowerCase();
    if (trimmed.includes(',')) {
      const [last, ...firstParts] = trimmed.split(',');
      return `${firstParts.join(' ').trim()} ${last.trim()}`.replace(/\s+/g, ' ');
    }
    return trimmed.replace(/\s+/g, ' ');
  }

  function toDisplayName(rawName) {
    if (!rawName || typeof rawName !== 'string') return '';
    const trimmed = rawName.trim();
    if (!trimmed.includes(',')) return trimmed;
    const [last, ...rest] = trimmed.split(',');
    const first = rest.join(' ').trim();
    return first ? `${first} ${last.trim()}` : last.trim();
  }

  function formatLastFirst(fullName) {
    if (!fullName || typeof fullName !== 'string') return '';
    const trimmed = fullName.trim();
    if (trimmed.includes(',')) return trimmed;
    const parts = trimmed.split(/\s+/);
    if (parts.length <= 1) return trimmed;
    if (parts.length >= 3 && /^(?:di|de|van|von|la|le|del|dos)$/i.test(parts[parts.length - 2])) {
      const last = parts.slice(parts.length - 2).join(' ');
      const first = parts.slice(0, parts.length - 2).join(' ');
      return `${last}, ${first}`;
    }
    const last = parts.pop();
    return `${last}, ${parts.join(' ')}`;
  }

  const SMS_MAX_RECIPIENTS = 20;

  function phoneDigits(raw) {
    const d = String(raw || '').replace(/[^0-9+]/g, '');
    if (d.startsWith('+')) return d;
    const only = d.replace(/\D/g, '');
    if (only.length === 11 && only.startsWith('1')) return `+${only}`;
    return only;
  }

  function phoneNormKey(raw) {
    const only = String(raw || '').replace(/\D/g, '');
    return only.length === 11 && only.startsWith('1') ? only.slice(1) : only;
  }

  function extractTypedPhones(person) {
    if (!person || typeof person !== 'object') return [];
    const seen = new Set();
    const out = [];
    const pushList = (rawVal, type, icon, label) => {
      if (!rawVal) return;
      const parts = String(rawVal).split(/\s*\/\s*|\s*,\s*|\s*;\s*/).map((p) => p.trim()).filter(Boolean);
      for (const part of parts) {
        let effType = type;
        let effIcon = icon;
        let effLabel = label;
        let clean = part;
        const prefixMatch = part.match(/^([CHWM]):\s*(.+)$/i);
        if (prefixMatch) {
          const code = prefixMatch[1].toUpperCase();
          clean = prefixMatch[2].trim();
          if (code === 'C' || code === 'M') { effType = 'cell'; effIcon = '📱'; effLabel = 'Cell'; }
          else if (code === 'H') { effType = 'home'; effIcon = '🏠'; effLabel = 'Home'; }
          else if (code === 'W') { effType = 'work'; effIcon = '💼'; effLabel = 'Work'; }
        }
        const key = phoneNormKey(clean);
        if (!key || key.length < 7 || seen.has(key)) continue;
        seen.add(key);
        out.push({ type: effType, icon: effIcon, label: effLabel, raw: clean, digits: phoneDigits(clean), key });
      }
    };
    pushList(person.cellPhone, 'cell', '📱', 'Cell');
    pushList(person.homePhone, 'home', '🏠', 'Home');
    pushList(person.workPhone, 'work', '💼', 'Work');
    pushList(person.phone, 'other', '📞', 'Phone');
    pushList(person.emergencyPhone, 'other', '🆘', 'Emergency');
    return out;
  }

  function getSmsDelimiter() {
    const ua = String(navigator?.userAgent || '');
    // iOS, iPadOS, macOS, and Samsung Messages use comma; stock Android uses semicolon
    if (/iPhone|iPad|iPod|Macintosh|SamsungBrowser|SM-/i.test(ua)) return ',';
    if (/Android/i.test(ua)) return ';';
    return ',';
  }

  function buildSmsUri(phoneList = [], body = '') {
    const unique = [];
    const seen = new Set();
    for (const raw of (Array.isArray(phoneList) ? phoneList : [phoneList])) {
      const k = phoneNormKey(raw);
      const d = phoneDigits(raw);
      if (!k || !d || seen.has(k)) continue;
      seen.add(k);
      unique.push(d);
      if (unique.length >= SMS_MAX_RECIPIENTS) break;
    }
    if (!unique.length) return '';
    const sep = getSmsDelimiter();
    const isApple = /iPhone|iPad|iPod|Macintosh/i.test(String(navigator?.userAgent || ''));
    const bodySuffix = body ? `${isApple ? '&' : '?'}body=${encodeURIComponent(body)}` : '';
    return `sms:${unique.join(sep)}${bodySuffix}`;
  }

  function getInitials(name) {
    const disp = toDisplayName(name || '') || String(name || '').trim();
    const parts = disp.split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
  }

  function renderAvatarHtml(name, photoThumbUrl, extraCls = '', photoFullUrl = '') {
    const dispName = toDisplayName(name || '') || String(name || '').trim();
    const initials = escapeHtml(getInitials(name));
    const safeCls = escapeHtml(extraCls);
    const url = String(photoThumbUrl || '').trim();
    if (url && /^https:\/\/troopwebhost\.blob\.core\.windows\.net\//i.test(url)) {
      const fullUrl = String(photoFullUrl || url.replace('/Thumbnails/', '/')).trim();
      return `<button type="button" class="troop-photo-avatar is-zoomable ${safeCls}" data-photo-zoom-url="${escapeHtml(fullUrl)}" data-photo-thumb-url="${escapeHtml(url)}" data-photo-zoom-name="${escapeHtml(dispName)}" aria-label="View larger photo of ${escapeHtml(dispName)}" title="Tap to enlarge photo"><img src="${escapeHtml(url)}" alt="" loading="lazy" decoding="async" onerror="const btn=this.closest('button');this.remove();if(btn){btn.classList.remove('is-zoomable');btn.disabled=true;btn.removeAttribute('title');}"><span>${initials}</span></button>`;
    }
    return `<span class="troop-photo-avatar ${safeCls}"><span>${initials}</span></span>`;
  }

  let photoLightboxEl = null;
  function ensurePhotoLightbox() {
    if (photoLightboxEl) return photoLightboxEl;
    const dlg = document.createElement('dialog');
    dlg.id = 'troopPhotoLightbox';
    dlg.className = 'troop-photo-lightbox';
    dlg.setAttribute('closedby', 'any');
    dlg.setAttribute('aria-labelledby', 'troopPhotoLightboxTitle');
    dlg.innerHTML = `
      <div class="troop-photo-lightbox-head">
        <span class="troop-photo-lightbox-title" id="troopPhotoLightboxTitle"></span>
        <form method="dialog" style="margin:0;">
          <button type="submit" class="troop-btn troop-btn-ghost troop-btn-sm" aria-label="Close photo">✕</button>
        </form>
      </div>
      <div class="troop-photo-lightbox-body">
        <img id="troopPhotoLightboxImg" src="" alt="">
      </div>
    `;
    if (!('closedBy' in HTMLDialogElement.prototype)) {
      const outside = (e) => {
        const r = dlg.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      let pressedOutside = false;
      dlg.addEventListener('pointerdown', (e) => { pressedOutside = outside(e); });
      dlg.addEventListener('pointerup', (e) => { if (pressedOutside && outside(e)) dlg.close(); });
    }
    document.body.appendChild(dlg);
    photoLightboxEl = dlg;
    return dlg;
  }

  function openPhotoLightbox(fullUrl, name = '', thumbUrl = '') {
    const clean = String(fullUrl || '').trim();
    if (!clean || !/^https:\/\/troopwebhost\.blob\.core\.windows\.net\//i.test(clean)) return;
    const derivedThumb = !/\/Thumbnails\//i.test(clean) ? clean.replace(/\/([^/]+)$/, '/Thumbnails/$1') : '';
    const fallbackThumb = (thumbUrl && /^https:\/\/troopwebhost\.blob\.core\.windows\.net\//i.test(thumbUrl))
      ? String(thumbUrl).trim()
      : derivedThumb;
    const dlg = ensurePhotoLightbox();
    const titleEl = dlg.querySelector('#troopPhotoLightboxTitle');
    const imgEl = dlg.querySelector('#troopPhotoLightboxImg');
    if (titleEl) titleEl.textContent = name || 'Member Photo';
    if (imgEl) {
      let triedFallback = false;
      imgEl.onerror = () => {
        if (!triedFallback && fallbackThumb && fallbackThumb !== clean) {
          triedFallback = true;
          imgEl.src = fallbackThumb;
        }
      };
      imgEl.src = clean;
      imgEl.alt = name ? `Photo of ${name}` : 'Member photo';
    }
    if (!dlg.open) dlg.showModal();
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('click', (e) => {
      const trigger = e.target.closest?.('[data-photo-zoom-url]');
      if (!trigger || trigger.disabled) return;
      e.preventDefault();
      e.stopPropagation();
      openPhotoLightbox(
        trigger.getAttribute('data-photo-zoom-url'),
        trigger.getAttribute('data-photo-zoom-name') || '',
        trigger.getAttribute('data-photo-thumb-url') || '',
      );
    });
  }

  global.TroopUtils = {
    escapeHtml,
    normalizeName,
    toDisplayName,
    formatLastFirst,
    SMS_MAX_RECIPIENTS,
    phoneDigits,
    phoneNormKey,
    extractTypedPhones,
    getSmsDelimiter,
    buildSmsUri,
    getInitials,
    renderAvatarHtml,
    openPhotoLightbox,
  };
})(window);
