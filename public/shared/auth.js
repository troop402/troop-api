/**
 * Shared Troop 402 Global Authentication Bar, Account Menu,
 * Mobile Navigation Drawer, Background Sync Indicator & API Fetch Wrapper.
 */
(function (global) {
  let currentUser = null;
  let readyPromise = null;
  let activeSyncCount = 0;
  let syncHideTimer = null;
  let lastSyncState = { state: 'idle', message: '' };

  function escapeHtml(str) {
    if (global.TroopUtils && global.TroopUtils.escapeHtml) {
      return global.TroopUtils.escapeHtml(str);
    }
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function getPrimaryRoleBadge(user) {
    if (user?.primaryRole && user.primaryRole.label && user.primaryRole.badgeClass) {
      return { label: user.primaryRole.label, cls: user.primaryRole.badgeClass };
    }
    const caps = user?.capabilities || {};
    if (caps.canAdmin) {
      return { label: 'Site Admin', cls: 't402-role-admin' };
    }
    if (caps.canCoordinate) {
      return { label: 'Coordinator', cls: 't402-role-coordinator' };
    }
    if (caps.canDrive) {
      return { label: 'Driver', cls: 't402-role-driver' };
    }
    return { label: 'Scout', cls: 't402-role-viewer' };
  }

  function getInitials(displayName) {
    const clean = String(displayName || '').trim();
    if (!clean) return '👤';
    const parts = clean.split(/\s+/).filter(Boolean);
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }

  function redirectToLogin() {
    const current = window.location.pathname + window.location.search + window.location.hash;
    if (window.location.pathname === '/login' || window.location.pathname === '/login.html') {
      return;
    }
    window.location.href = `/login?returnTo=${encodeURIComponent(current)}`;
  }

  async function logout() {
    try {
      await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
    } catch {
      // Proceed to redirect even if network hiccups
    }
    try {
      [
        'twh_coordinator_token',
        'twh_coordinator_expires_at',
        'twh_coordinator_auth_at',
        'twh_coordinator_idle_ms',
        'twh_coordinator_max_ms',
      ].forEach((k) => {
        localStorage.removeItem(k);
        sessionStorage.removeItem(k);
      });
    } catch {}
    window.location.href = '/login';
  }

  function applySyncPillDOM() {
    const pill = document.getElementById('t402SyncStatus');
    if (!pill) return;
    const iconEl = pill.querySelector('.t402-sync-icon');
    const textEl = pill.querySelector('.t402-sync-text');
    const { state, message } = lastSyncState;

    pill.setAttribute('data-state', state || 'idle');
    pill.title = message || '';

    if (state === 'syncing') {
      if (iconEl) iconEl.textContent = '↻';
      if (textEl) textEl.textContent = message || 'Syncing…';
    } else if (state === 'updated') {
      if (iconEl) iconEl.textContent = '✨';
      if (textEl) textEl.textContent = message || 'Updated';
    } else if (state === 'fresh') {
      if (iconEl) iconEl.textContent = '✓';
      if (textEl) textEl.textContent = message || 'Up to date';
    } else if (state === 'error') {
      if (iconEl) iconEl.textContent = '⚠';
      if (textEl) textEl.textContent = message || 'Cached';
    }
  }

  function setSyncState(state, message = '', autoFadeMs = 0) {
    if (syncHideTimer) {
      clearTimeout(syncHideTimer);
      syncHideTimer = null;
    }
    lastSyncState = { state, message };
    applySyncPillDOM();

    if (autoFadeMs > 0 && (state === 'updated' || state === 'fresh')) {
      syncHideTimer = setTimeout(() => {
        const nowStr = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        lastSyncState = { state: 'fresh', message: `Synced ${nowStr}` };
        applySyncPillDOM();
      }, autoFadeMs);
    }
  }

  /**
   * Track an async background sync operation so overlapping page refreshes
   * keep the global indicator spinning until all refreshes settle.
   */
  async function trackSync(label, asyncFn) {
    activeSyncCount += 1;
    setSyncState('syncing', label || 'Syncing…');
    try {
      const result = await asyncFn();
      activeSyncCount = Math.max(0, activeSyncCount - 1);
      if (activeSyncCount === 0) {
        const changed = result && typeof result === 'object' && result.updated === true;
        setSyncState(changed ? 'updated' : 'fresh', changed ? 'Updated' : 'Up to date', 3500);
      }
      return result;
    } catch (err) {
      activeSyncCount = Math.max(0, activeSyncCount - 1);
      if (activeSyncCount === 0) {
        setSyncState('error', 'Sync issue');
      }
      throw err;
    }
  }

  function closeMenus() {
    const accountMenu = document.getElementById('t402AccountMenu');
    const accountBtn = document.getElementById('t402AccountBtn');
    const mobileNav = document.getElementById('t402MobileNav');
    const hamburgerBtn = document.getElementById('t402HamburgerBtn');
    if (accountMenu) accountMenu.classList.remove('open');
    if (accountBtn) accountBtn.setAttribute('aria-expanded', 'false');
    if (mobileNav) mobileNav.classList.remove('open');
    if (hamburgerBtn) hamburgerBtn.setAttribute('aria-expanded', 'false');
  }

  function renderAuthBar(user) {
    if (!user) return;
    if (window.location.pathname === '/login' || window.location.pathname === '/login.html') return;

    ['t402GlobalAuthBar', 't402AuthBarSpacer', 't402MobileNav'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.remove();
    });

    const badge = getPrimaryRoleBadge(user);
    const caps = user.capabilities || {};
    const path = window.location.pathname;
    const displayName = user.displayName || user.name || 'Member';
    const initials = getInitials(displayName);

    const navLinks = [
      { href: '/', label: '🏕️ Events', active: path === '/' || path === '/index.html' },
    ];
    if (caps.canAdmin) {
      navLinks.push({ href: '/admin.html', label: '⚙️ Admin', active: path === '/admin.html' || path === '/admin' });
      navLinks.push({ href: '/style-guide.html', label: '🎨 Style Guide', active: path === '/style-guide.html' });
    }

    const desktopNavHtml = navLinks
      .map((item) => `<a href="${item.href}" class="t402-nav-link ${item.active ? 'active' : ''}">${item.label}</a>`)
      .join('');

    const demoPill = user.authMethod === 'demo'
      ? `<span class="t402-role-badge t402-role-demo" title="Demo session">Demo</span>`
      : '';

    const activePreview = user.isRealAdmin ? (user.previewRole || 'admin') : null;
    const previewLabelMap = {
      coordinator: 'Coordinator',
      driver: 'Driver',
      viewer: 'Scout',
    };
    const previewBannerHtml = user.isRealAdmin && user.previewRole
      ? `<div class="t402-preview-pill" title="Previewing as ${escapeHtml(previewLabelMap[user.previewRole] || user.previewRole)}">
           <span>👁️ ${escapeHtml(previewLabelMap[user.previewRole] || user.previewRole)}</span>
           <button type="button" class="t402-preview-exit" id="t402ExitPreviewBtn">Exit</button>
         </div>`
      : '';

    const adminPreviewSectionHtml = user.isRealAdmin
      ? `<div class="t402-preview-section">
           <div class="t402-preview-label">Admin View As</div>
           <div class="t402-preview-grid">
             <button type="button" class="t402-preview-opt ${activePreview === 'admin' ? 'active' : ''}" data-preview-role="admin">Site Admin</button>
             <button type="button" class="t402-preview-opt ${activePreview === 'coordinator' ? 'active' : ''}" data-preview-role="coordinator">Coordinator</button>
             <button type="button" class="t402-preview-opt ${activePreview === 'driver' ? 'active' : ''}" data-preview-role="driver">Driver</button>
             <button type="button" class="t402-preview-opt ${activePreview === 'viewer' ? 'active' : ''}" data-preview-role="viewer">Scout</button>
           </div>
         </div>`
      : '';

    const authMethodLabel = user.authMethod === 'twh'
      ? 'TroopWebHost Login'
      : user.authMethod === 'phone'
        ? 'Phone Login'
        : user.authMethod === 'demo'
          ? 'Demo Mode'
          : 'Signed In';

    const bar = document.createElement('header');
    bar.id = 't402GlobalAuthBar';
    bar.className = 't402-auth-bar';
    bar.innerHTML = `
      <div class="t402-auth-bar-inner">
        <div class="t402-auth-left">
          <button type="button" class="t402-hamburger-btn" id="t402HamburgerBtn" aria-label="Toggle navigation" aria-expanded="false" aria-controls="t402MobileNav">☰</button>
          <a href="/" class="t402-auth-brand">🏕️ <span>Troop 402</span><span class="t402-brand-suffix"> Carpool</span></a>
          <nav class="t402-auth-nav" aria-label="Primary">${desktopNavHtml}</nav>
        </div>
        <div class="t402-auth-right">
          ${previewBannerHtml}
          <div id="t402SyncStatus" class="t402-sync-pill" data-state="idle" role="status" aria-live="polite">
            <span class="t402-sync-icon">↻</span>
            <span class="t402-sync-text">Syncing…</span>
          </div>
          <button type="button" class="t402-account-btn" id="t402AccountBtn" aria-haspopup="true" aria-expanded="false" aria-controls="t402AccountMenu" title="${escapeHtml(displayName)} (${escapeHtml(badge.label)})">
            <span class="t402-avatar ${badge.cls}">${escapeHtml(initials)}</span>
            <span class="t402-user-name">${escapeHtml(displayName)}</span>
            <span class="t402-role-badge ${badge.cls}">${escapeHtml(badge.label)}</span>
            ${demoPill}
            <span class="t402-caret" aria-hidden="true">▾</span>
          </button>
          <div class="t402-account-menu" id="t402AccountMenu" role="menu">
            <div class="t402-account-menu-head">
              <span class="t402-avatar ${badge.cls}" style="width:36px;height:36px;font-size:0.85rem;">${escapeHtml(initials)}</span>
              <div style="min-width:0;">
                <div class="t402-account-menu-name">${escapeHtml(displayName)}</div>
                <div class="t402-account-menu-sub">${escapeHtml(user.userId ? `@${user.userId}` : authMethodLabel)} • ${escapeHtml(authMethodLabel)}</div>
              </div>
            </div>
            <div class="t402-account-menu-badges">
              <span class="t402-role-badge ${badge.cls}">${escapeHtml(badge.label)}</span>
              ${demoPill}
            </div>
            ${adminPreviewSectionHtml}
            <button type="button" class="t402-logout-btn" id="t402LogoutBtn">Log Out / Switch Account</button>
          </div>
        </div>
      </div>
    `;

    const mobileNav = document.createElement('nav');
    mobileNav.id = 't402MobileNav';
    mobileNav.className = 't402-mobile-nav';
    mobileNav.setAttribute('aria-label', 'Mobile Navigation');
    mobileNav.innerHTML = desktopNavHtml;

    const spacer = document.createElement('div');
    spacer.id = 't402AuthBarSpacer';
    spacer.className = 't402-auth-spacer';

    async function switchPreviewRole(role) {
      try {
        const res = await fetch('/api/auth/preview-role', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ role }),
        });
        if (res.ok) {
          window.location.reload();
        }
      } catch (err) {
        console.warn('Preview role switch failed:', err);
      }
    }

    if (document.body) {
      document.body.insertBefore(spacer, document.body.firstChild);
      document.body.insertBefore(mobileNav, spacer);
      document.body.insertBefore(bar, mobileNav);

      const logoutBtn = document.getElementById('t402LogoutBtn');
      if (logoutBtn) logoutBtn.addEventListener('click', logout);

      const exitPreviewBtn = document.getElementById('t402ExitPreviewBtn');
      if (exitPreviewBtn) {
        exitPreviewBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          switchPreviewRole('admin');
        });
      }

      bar.querySelectorAll('[data-preview-role]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const role = btn.getAttribute('data-preview-role');
          if (role) switchPreviewRole(role);
        });
      });

      const accountBtn = document.getElementById('t402AccountBtn');
      const accountMenu = document.getElementById('t402AccountMenu');
      const hamburgerBtn = document.getElementById('t402HamburgerBtn');

      if (accountBtn && accountMenu) {
        accountBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const willOpen = !accountMenu.classList.contains('open');
          closeMenus();
          if (willOpen) {
            accountMenu.classList.add('open');
            accountBtn.setAttribute('aria-expanded', 'true');
          }
        });
      }

      if (hamburgerBtn) {
        hamburgerBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const willOpen = !mobileNav.classList.contains('open');
          closeMenus();
          if (willOpen) {
            mobileNav.classList.add('open');
            hamburgerBtn.setAttribute('aria-expanded', 'true');
          }
        });
      }

      document.addEventListener('click', (e) => {
        if (!bar.contains(e.target) && !mobileNav.contains(e.target)) {
          closeMenus();
        }
      });

      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeMenus();
      });

      applySyncPillDOM();
    }
  }

  async function fetchCurrentUser() {
    if (window.location.pathname === '/login' || window.location.pathname === '/login.html') {
      return null;
    }
    try {
      const res = await fetch('/api/auth/me', { credentials: 'same-origin' });
      if (res.status === 401) {
        redirectToLogin();
        return null;
      }
      if (!res.ok) return null;
      const data = await res.json();
      currentUser = data.user || null;
      renderAuthBar(currentUser);
      return currentUser;
    } catch {
      return null;
    }
  }

  function ready() {
    if (!readyPromise) {
      readyPromise = fetchCurrentUser();
    }
    return readyPromise;
  }

  async function apiFetch(url, options = {}) {
    const res = await fetch(url, {
      ...options,
      credentials: 'same-origin',
    });
    if (res.status === 401) {
      redirectToLogin();
      throw new Error('Authentication required.');
    }
    return res;
  }

  let tooltipListenersBound = false;
  let lastPointerType = 'mouse';

  function closeAllInfoTooltips(exceptWrap = null) {
    document.querySelectorAll('.t402-info-wrap.t402-tip-open').forEach((wrap) => {
      if (exceptWrap && wrap === exceptWrap) return;
      wrap.classList.remove('t402-tip-open', 't402-tip-pinned');
      const tip = wrap.querySelector('.t402-tooltip');
      const btn = wrap.querySelector('.t402-info-btn');
      if (tip) tip.classList.remove('open');
      if (btn) btn.setAttribute('aria-expanded', 'false');
    });
  }

  function positionInfoTooltip(wrap, tip) {
    if (!wrap || !tip) return;
    const anchor = wrap.querySelector('.t402-info-btn') || wrap;
    const rect = anchor.getBoundingClientRect();
    const wrapRect = wrap.getBoundingClientRect();
    const pad = 12;
    const vw = window.innerWidth || document.documentElement.clientWidth || 360;
    const vh = window.innerHeight || document.documentElement.clientHeight || 640;

    tip.style.left = '0px';
    tip.style.top = '0px';
    const tipRect = tip.getBoundingClientRect();
    const tipW = tipRect.width || 260;
    const tipH = tipRect.height || 64;

    // Prefer centered over trigger; clamp comfortably inside viewport
    let left = rect.left + (rect.width / 2) - (tipW / 2);
    if (left + tipW > vw - pad) left = vw - pad - tipW;
    if (left < pad) left = Math.max(pad, wrapRect.left);
    left = Math.max(pad, Math.min(left, vw - pad - tipW));

    // Prefer above trigger unless colliding with fixed auth bar (~52px)
    let top = wrapRect.top - tipH - 8;
    if (top < 64) {
      const belowTop = wrapRect.bottom + 8;
      if (belowTop + tipH <= vh - pad || wrapRect.top < vh - belowTop) {
        top = belowTop;
      } else {
        top = Math.max(pad, wrapRect.top - tipH - 8);
      }
    }

    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  }

  function initInfoTooltips(root = document) {
    if (!root || !root.querySelectorAll) return;

    if (!tooltipListenersBound) {
      tooltipListenersBound = true;
      document.addEventListener('pointerdown', (e) => {
        lastPointerType = e.pointerType || 'mouse';
        if (!e.target.closest('.t402-info-wrap') && !e.target.closest('.t402-tooltip')) {
          closeAllInfoTooltips();
        }
      }, true);
      document.addEventListener('click', (e) => {
        if (!e.target.closest('.t402-info-wrap') && !e.target.closest('.t402-tooltip')) {
          closeAllInfoTooltips();
        }
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeAllInfoTooltips();
      });
      window.addEventListener('scroll', () => {
        document.querySelectorAll('.t402-info-wrap.t402-tip-open').forEach((wrap) => {
          positionInfoTooltip(wrap, wrap.querySelector('.t402-tooltip'));
        });
      }, true);
      window.addEventListener('resize', () => {
        document.querySelectorAll('.t402-info-wrap.t402-tip-open').forEach((wrap) => {
          positionInfoTooltip(wrap, wrap.querySelector('.t402-tooltip'));
        });
      });
    }

    root.querySelectorAll('.t402-info-wrap').forEach((wrap) => {
      if (wrap.getAttribute('data-t402-tip-bound') === '1') return;
      const btn = wrap.querySelector('.t402-info-btn');
      const tip = wrap.querySelector('.t402-tooltip');
      if (!btn || !tip) return;
      wrap.setAttribute('data-t402-tip-bound', '1');

      const labelEl = wrap.querySelector('.t402-info-label');
      let closeTimer = null;

      const cancelClose = () => {
        if (closeTimer) {
          clearTimeout(closeTimer);
          closeTimer = null;
        }
      };

      const openTip = ({ pinned = false } = {}) => {
        cancelClose();
        closeAllInfoTooltips(wrap);
        wrap.classList.add('t402-tip-open');
        if (pinned) wrap.classList.add('t402-tip-pinned');
        tip.classList.add('open');
        btn.setAttribute('aria-expanded', 'true');
        positionInfoTooltip(wrap, tip);
      };

      const closeTip = () => {
        cancelClose();
        wrap.classList.remove('t402-tip-open', 't402-tip-pinned');
        tip.classList.remove('open');
        btn.setAttribute('aria-expanded', 'false');
      };

      const scheduleClose = () => {
        cancelClose();
        if (wrap.classList.contains('t402-tip-pinned')) return;
        closeTimer = setTimeout(() => {
          closeTip();
        }, 130);
      };

      wrap.addEventListener('mouseenter', () => {
        if (lastPointerType === 'touch') return;
        openTip({ pinned: wrap.classList.contains('t402-tip-pinned') });
      });
      wrap.addEventListener('mouseleave', scheduleClose);
      tip.addEventListener('mouseenter', cancelClose);
      tip.addEventListener('mouseleave', scheduleClose);

      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (wrap.classList.contains('t402-tip-open') && wrap.classList.contains('t402-tip-pinned')) {
          closeTip();
        } else {
          openTip({ pinned: true });
        }
      });

      btn.addEventListener('focus', () => {
        openTip({ pinned: wrap.classList.contains('t402-tip-pinned') });
      });
      btn.addEventListener('blur', () => {
        scheduleClose();
      });

      if (labelEl && labelEl.getAttribute('data-keep-label-click') !== '1') {
        labelEl.addEventListener('click', (e) => {
          const isTouchUI = lastPointerType === 'touch'
            || (window.matchMedia && window.matchMedia('(hover: none), (pointer: coarse)').matches);
          if (!isTouchUI) return;
          e.preventDefault();
          e.stopPropagation();
          if (wrap.classList.contains('t402-tip-open') && wrap.classList.contains('t402-tip-pinned')) {
            closeTip();
          } else {
            openTip({ pinned: true });
          }
        });
      }
    });
  }

  global.TroopAuth = {
    ready,
    getUser: () => currentUser,
    apiFetch,
    logout,
    redirectToLogin,
    setSyncState,
    trackSync,
    initInfoTooltips,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      initInfoTooltips();
      ready();
    });
  } else {
    initInfoTooltips();
    ready();
  }
})(window);
