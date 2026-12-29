/**
 * Shared toast notification helpers (`window.TroopToast`).
 * Supports:
 *  - Refresh status toast (`#refreshToast`, `#refreshToastIcon`, `#refreshToastMsg`)
 *  - Download progress pill (`#downloadToast`)
 *  - Card toast (`#troopToast`, `#troopToastTitle`, `#troopToastMsg`, `#troopToastClose`)
 *  - Cross-page pending toast via `sessionStorage.getItem('troop_toast')`
 */
(function () {
  let refreshToastTimeout = null;
  let cardToastTimer = null;
  let activeDownloadDismissHandler = null;

  function escHtml(str) {
    if (window.TroopUtils && typeof window.TroopUtils.esc === 'function') {
      return window.TroopUtils.esc(str);
    }
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showRefreshToast(msg, icon = '🔄', isSpinning = true, autoDismissMs = 0) {
    const toast = document.getElementById('refreshToast');
    const iconEl = document.getElementById('refreshToastIcon');
    const msgEl = document.getElementById('refreshToastMsg');
    if (!toast) {
      if (document.getElementById('troopToast')) {
        showCardToast(icon ? `${icon} ${msg}` : msg, '', 'warning', autoDismissMs || 3500);
      }
      return;
    }

    if (refreshToastTimeout) {
      clearTimeout(refreshToastTimeout);
      refreshToastTimeout = null;
    }

    if (iconEl) {
      iconEl.textContent = icon;
      if (isSpinning) {
        iconEl.classList.add('toast-spin');
      } else {
        iconEl.classList.remove('toast-spin');
      }
    }
    if (msgEl) msgEl.textContent = msg;
    toast.style.display = 'inline-flex';

    if (autoDismissMs > 0) {
      refreshToastTimeout = setTimeout(() => {
        toast.style.display = 'none';
      }, autoDismissMs);
    }
  }

  function hideRefreshToast() {
    if (refreshToastTimeout) {
      clearTimeout(refreshToastTimeout);
      refreshToastTimeout = null;
    }
    const toast = document.getElementById('refreshToast');
    if (toast) toast.style.display = 'none';
  }

  function dismissDownloadToast() {
    const toast = document.getElementById('downloadToast');
    if (toast) {
      toast.style.display = 'none';
      toast.classList.remove('download-toast-done');
      toast.onclick = null;
    }
    if (activeDownloadDismissHandler) {
      document.removeEventListener('click', activeDownloadDismissHandler, true);
      activeDownloadDismissHandler = null;
    }
  }

  function showDownloadToast(msg, icon = '⏳', isDone = false) {
    let toast = document.getElementById('downloadToast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'downloadToast';
      toast.className = 'download-toast';
      document.body.appendChild(toast);
    }

    if (activeDownloadDismissHandler) {
      document.removeEventListener('click', activeDownloadDismissHandler, true);
      activeDownloadDismissHandler = null;
    }

    toast.innerHTML = `
      <span class="download-toast-icon ${!isDone ? 'toast-spin' : ''}">${escHtml(icon)}</span>
      <span class="download-toast-msg">${escHtml(msg)}</span>
      ${isDone ? '<span class="download-toast-close" title="Dismiss" aria-label="Dismiss">&times;</span>' : ''}
    `;
    toast.style.display = 'inline-flex';

    if (isDone) {
      toast.classList.add('download-toast-done');
      toast.title = 'Click to dismiss';
      toast.onclick = () => dismissDownloadToast();
      activeDownloadDismissHandler = (e) => {
        if (!toast.contains(e.target)) {
          dismissDownloadToast();
        }
      };
      setTimeout(() => {
        if (activeDownloadDismissHandler) {
          document.addEventListener('click', activeDownloadDismissHandler, true);
        }
      }, 150);
    } else {
      toast.classList.remove('download-toast-done');
      toast.title = '';
      toast.onclick = null;
    }
  }

  function hideCardToast() {
    const toastEl = document.getElementById('troopToast');
    if (!toastEl) return;
    toastEl.classList.remove('open');
    toastEl.setAttribute('aria-hidden', 'true');
    if (cardToastTimer) {
      clearTimeout(cardToastTimer);
      cardToastTimer = null;
    }
  }

  function showCardToast(title, msg, tone = 'success', autoDismissMs = 5500) {
    const toastEl = document.getElementById('troopToast');
    const toastTitleEl = document.getElementById('troopToastTitle');
    const toastMsgEl = document.getElementById('troopToastMsg');
    if (!toastEl) return;

    toastEl.classList.toggle('troop-toast-warning', tone === 'warning');
    if (toastTitleEl) toastTitleEl.textContent = title || 'Updated';
    if (toastMsgEl) toastMsgEl.textContent = msg || '';
    toastEl.setAttribute('aria-hidden', 'false');
    requestAnimationFrame(() => toastEl.classList.add('open'));

    if (cardToastTimer) clearTimeout(cardToastTimer);
    if (autoDismissMs > 0) {
      cardToastTimer = setTimeout(hideCardToast, autoDismissMs);
    }
  }

  function consumePendingToast(storageKey = 'troop_toast') {
    try {
      const raw = sessionStorage.getItem(storageKey);
      if (!raw) return;
      sessionStorage.removeItem(storageKey);
      const parsed = JSON.parse(raw);
      if (parsed && (parsed.title || parsed.msg || parsed.message)) {
        const message = parsed.msg !== undefined ? parsed.msg : (parsed.message || '');
        const tone = parsed.tone || parsed.type || 'success';
        showCardToast(parsed.title || '✓ Saved', message, tone);
      }
    } catch {}
  }

  window.TroopToast = {
    showRefreshToast,
    hideRefreshToast,
    showDownloadToast,
    dismissDownloadToast,
    showCardToast,
    hideCardToast,
    consumePendingToast,
  };
})();
