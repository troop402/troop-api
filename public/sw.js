/**
 * Troop Data Service Worker — Web Push, Tag Replacement, Stale Alert Cleanup,
 * Digest Collapsing (3+) & App Icon Badging.
 * Intentionally does NOT cache API or auth responses to keep data fresh and safe.
 */
const COLLAPSE_THRESHOLD = 3;
const DIGEST_TAG = 'troop-digest';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

async function updateBadge(count) {
  try {
    if (self.navigator && typeof self.navigator.setAppBadge === 'function') {
      if (count > 0) await self.navigator.setAppBadge(count);
      else if (typeof self.navigator.clearAppBadge === 'function') await self.navigator.clearAppBadge();
    }
  } catch {}
}

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { title: 'Troop Data', body: event.data ? event.data.text() : '' };
  }

  const title = String(payload.title || 'Troop Data');
  const body = String(payload.body || '');
  const url = String(payload.url || '/');
  const tag = String(payload.tag || '');
  const renotify = Boolean(payload.renotify);
  const resolveTags = Array.isArray(payload.resolveTags) ? payload.resolveTags : [];

  event.waitUntil((async () => {
    // 1. Close any notifications explicitly resolved by this event
    if (resolveTags.length > 0) {
      const existing = await self.registration.getNotifications();
      for (const n of existing) {
        if (resolveTags.includes(n.tag)) n.close();
      }
    }

    // 2. Show new/replaced notification
    await self.registration.showNotification(title, {
      body,
      tag: tag || undefined,
      renotify: tag ? renotify : false,
      icon: payload.icon || '/icons/icon-192.png',
      badge: payload.badge || '/icons/favicon-32x32.png',
      data: { url, ts: payload.ts || Date.now() },
    });

    // 3. Collapse into a single summary digest when threshold+ distinct notifications stack up
    try {
      const collapseThreshold = Math.max(1, Number(payload.collapseThreshold) || COLLAPSE_THRESHOLD);
      const active = await self.registration.getNotifications();
      const nonDigest = active.filter((n) => n.tag !== DIGEST_TAG);
      if (nonDigest.length >= collapseThreshold) {
        const total = nonDigest.length;
        for (const n of nonDigest) n.close();
        await self.registration.showNotification(`${total} Troop updates`, {
          body: 'Tap to review your latest carpool and event alerts.',
          tag: DIGEST_TAG,
          renotify: true,
          icon: '/icons/icon-192.png',
          badge: '/icons/favicon-32x32.png',
          data: { url: '/', ts: Date.now() },
        });
        await updateBadge(total);
      } else {
        await updateBadge(active.length);
      }
    } catch {}
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = String(event.notification?.data?.url || '/');

  event.waitUntil((async () => {
    const remaining = await self.registration.getNotifications();
    await updateBadge(remaining.length);

    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      if ('focus' in client) {
        try {
          if (typeof client.navigate === 'function' && targetUrl) {
            await client.navigate(targetUrl);
          }
          return client.focus();
        } catch {}
      }
    }
    if (self.clients.openWindow) {
      return self.clients.openWindow(targetUrl);
    }
    return null;
  })());
});

self.addEventListener('message', (event) => {
  const msg = event.data || {};
  if (msg.type === 'CLEAR_TAGS' && Array.isArray(msg.tags)) {
    event.waitUntil((async () => {
      const existing = await self.registration.getNotifications();
      for (const n of existing) {
        if (msg.tags.includes(n.tag)) n.close();
      }
      const remaining = await self.registration.getNotifications();
      await updateBadge(remaining.length);
    })());
  } else if (msg.type === 'CLEAR_ALL') {
    event.waitUntil((async () => {
      const existing = await self.registration.getNotifications();
      for (const n of existing) n.close();
      await updateBadge(0);
    })());
  }
});
