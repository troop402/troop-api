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
    if (caps.canCoordinate) {
      navLinks.push({ href: '/manager.html', label: '📋 Manager', active: path === '/manager.html' });
    }
    if (caps.canAdmin) {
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

  global.TroopAuth = {
    ready,
    getUser: () => currentUser,
    apiFetch,
    logout,
    redirectToLogin,
    setSyncState,
    trackSync,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { ready(); });
  } else {
    ready();
  }
})(window);
