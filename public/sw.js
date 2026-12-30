/**
 * Troop Data Service Worker — Web Push, Tag Replacement, Stale Alert Cleanup,
 * Digest Collapsing (3+), App Icon Badging & Phase 1 Read-Only Offline "Campout Mode".
 * Intentionally does NOT cache /api/* responses — structured troop data stays in
 * user-scoped localStorage (via TroopEventCache & page caches) to prevent double-caching.
 */
const COLLAPSE_THRESHOLD = 3;
const DIGEST_TAG = 'troop-digest';
const SHELL_CACHE = 'troop-shell-v12';
const PHOTO_CACHE = 'troop-photos-v1';
const PHOTO_ORIGIN = 'https://troopwebhost.blob.core.windows.net';
const OFFLINE_READ_ROUTES = new Set(['/', '/events', '/carpool', '/roster', '/faq', '/seatbelt-law', '/coordinator-mobile']);
const PRECACHE_STATIC_ASSETS = [
  '/shared/ui.css',
  '/shared/auth.js',
  '/shared/event-cache.js',
  '/shared/coord-offline-queue.js',
  '/shared/person-utils.js',
  '/shared/all-cars-drawer.js',
  '/shared/tabular-export.js',
  '/shared/toast.js',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/favicon-32x32.png',
  '/icons/apple-touch-icon.png',
  '/images/seatbelt-step-1.png',
  '/images/seatbelt-step-2.png',
  '/images/seatbelt-step-3.png',
  '/images/seatbelt-step-4.png',
  '/images/seatbelt-step-5.png',
];
const STATIC_PATH_RE = /^(?:\/shared\/|\/icons\/|\/images\/|\/manifest\.webmanifest$|\/favicon\.ico$|\/favicon\.svg$|\/apple-touch-icon\.png$)/;

function buildOfflineFallbackResponse(pathname = '/') {
  const safePath = String(pathname || '/').replace(/[<>&"']/g, '');
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Offline — Troop Data</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #f8fafc; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 1.25rem; box-sizing: border-box; }
    .card { max-width: 440px; width: 100%; background: #1e293b; border: 1px solid #334155; border-radius: 16px; padding: 1.5rem; box-shadow: 0 20px 40px rgba(0,0,0,0.35); }
    h1 { margin: 0 0 0.5rem; font-size: 1.25rem; }
    p { margin: 0 0 1rem; color: #cbd5e1; line-height: 1.45; font-size: 0.94rem; }
    .links { display: flex; flex-wrap: wrap; gap: 0.5rem; }
    a { display: inline-flex; align-items: center; gap: 0.3rem; padding: 0.55rem 0.9rem; border-radius: 10px; background: #2563eb; color: #fff; text-decoration: none; font-weight: 700; font-size: 0.88rem; }
    a.alt { background: #334155; color: #e2e8f0; }
    .path { font-family: monospace; color: #94a3b8; font-size: 0.82rem; }
  </style>
</head>
<body>
  <main class="card">
    <h1>📡 You&rsquo;re Offline</h1>
    <p>This page (<span class="path">${safePath}</span>) isn&rsquo;t saved for offline viewing or requires an internet connection to make changes.</p>
    <div class="links">
      <a href="/">🏠 Home</a>
      <a href="/events" class="alt">📅 Events</a>
      <a href="/roster" class="alt">👥 Roster</a>
    </div>
  </main>
</body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Troop-Offline-Fallback': '1' },
  });
}

function isCacheableShellResponse(res) {
  if (!res || !res.ok || res.type !== 'basic') return false;
  if (res.redirected) {
    try {
      const rUrl = new URL(res.url);
      if (rUrl.pathname === '/login' || rUrl.pathname === '/setup') return false;
    } catch {
      return false;
    }
  }
  const ct = String(res.headers?.get?.('content-type') || '');
  return !ct || /text\/html/i.test(ct);
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(SHELL_CACHE);
      await Promise.allSettled(
        PRECACHE_STATIC_ASSETS.map(async (assetUrl) => {
          try {
            const res = await fetch(assetUrl, { credentials: 'same-origin', cache: 'no-cache' });
            if (res && res.ok) {
              await cache.put(assetUrl, res);
            }
          } catch {}
        }),
      );
    } catch {}
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    try {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => (k.startsWith('troop-shell-') && k !== SHELL_CACHE) || (k.startsWith('troop-photos-') && k !== PHOTO_CACHE))
          .map((k) => caches.delete(k)),
      );
    } catch {}
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (!req || req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }

  // Never cache or intercept /api/* requests in the Service Worker
  if (url.origin === self.location.origin && url.pathname.startsWith('/api/')) {
    return;
  }

  // Allowlisted TroopWebHost Azure Blob member photo thumbnails: cache-first with network fallback
  if (url.origin === PHOTO_ORIGIN) {
    event.respondWith((async () => {
      try {
        const cache = await caches.open(PHOTO_CACHE);
        const cached = await cache.match(req.url, { ignoreVary: true });
        if (cached) return cached;
        const netRes = await fetch(req);
        if (netRes && (netRes.ok || netRes.type === 'opaque')) {
          cache.put(req.url, netRes.clone()).catch(() => {});
        }
        return netRes;
      } catch {
        const cache = await caches.open(PHOTO_CACHE);
        const fallback = await cache.match(req.url, { ignoreVary: true });
        if (fallback) return fallback;
        // If a full-res photo isn't cached offline, fall back to its cached /Thumbnails/ sibling
        if (!/\/Thumbnails\//i.test(url.pathname)) {
          const thumbUrl = new URL(url.pathname.replace(/\/([^/]+)$/, '/Thumbnails/$1'), url.origin).toString();
          const thumbFallback = await cache.match(thumbUrl, { ignoreVary: true });
          if (thumbFallback) return thumbFallback;
        }
        return new Response('', { status: 504 });
      }
    })());
    return;
  }

  if (url.origin !== self.location.origin) return;

  // Same-origin navigations: network-first with SHELL_CACHE fallback for read-only routes
  if (req.mode === 'navigate') {
    if (OFFLINE_READ_ROUTES.has(url.pathname)) {
      event.respondWith((async () => {
        try {
          const netRes = await fetch(req);
          if (isCacheableShellResponse(netRes)) {
            const cache = await caches.open(SHELL_CACHE);
            cache.put(new Request(url.pathname), netRes.clone()).catch(() => {});
          }
          return netRes;
        } catch {
          const cache = await caches.open(SHELL_CACHE);
          return (await cache.match(url.pathname))
            || (await cache.match(req, { ignoreSearch: true }))
            || buildOfflineFallbackResponse(url.pathname);
        }
      })());
    } else {
      event.respondWith((async () => {
        try {
          return await fetch(req);
        } catch {
          const cache = await caches.open(SHELL_CACHE);
          if (url.pathname === '/coordinator' || /^\/coordinator\/\d+$/.test(url.pathname)) {
            const mobileCoord = await cache.match('/coordinator-mobile');
            if (mobileCoord) return mobileCoord;
          }
          if (/^\/carpool\/\d+$/.test(url.pathname)) {
            const carpoolShell = await cache.match('/carpool');
            if (carpoolShell) return carpoolShell;
          }
          if (/^\/coordinator-mobile\/\d+$/.test(url.pathname)) {
            const mobileCoord = await cache.match('/coordinator-mobile');
            if (mobileCoord) return mobileCoord;
          }
          return buildOfflineFallbackResponse(url.pathname);
        }
      })());
    }
    return;
  }

  // Same-origin static assets: network-first with SHELL_CACHE fallback
  if (STATIC_PATH_RE.test(url.pathname)) {
    event.respondWith((async () => {
      try {
        const fetchReq = url.pathname.startsWith('/shared/')
          ? new Request(req, { cache: 'no-cache' })
          : req;
        const netRes = await fetch(fetchReq);
        if (netRes && netRes.ok) {
          const cache = await caches.open(SHELL_CACHE);
          cache.put(req, netRes.clone()).catch(() => {});
        }
        return netRes;
      } catch {
        const cache = await caches.open(SHELL_CACHE);
        return (await cache.match(req, { ignoreSearch: true })) || new Response('', { status: 504 });
      }
    })());
  }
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
  } else if (msg.type === 'PRECACHE_SHELLS' && Array.isArray(msg.urls)) {
    event.waitUntil((async () => {
      try {
        const cache = await caches.open(SHELL_CACHE);
        const targets = msg.urls
          .map((u) => String(u || '').trim())
          .filter((u) => OFFLINE_READ_ROUTES.has(u));
        await Promise.allSettled(
          targets.map(async (path) => {
            try {
              const res = await fetch(path, { credentials: 'same-origin', cache: 'no-cache' });
              if (isCacheableShellResponse(res)) {
                await cache.put(new Request(path), res);
              }
            } catch {}
          }),
        );
      } catch {}
    })());
  } else if (msg.type === 'PRECACHE_PHOTOS' && Array.isArray(msg.urls)) {
    event.waitUntil((async () => {
      try {
        const cache = await caches.open(PHOTO_CACHE);
        const unique = [];
        const seen = new Set();
        for (const raw of msg.urls) {
          const u = String(raw || '').trim();
          if (!u || seen.has(u)) continue;
          try {
            if (new URL(u).origin !== PHOTO_ORIGIN) continue;
          } catch {
            continue;
          }
          seen.add(u);
          unique.push(u);
          if (unique.length >= 250) break;
        }
        const batchSize = 6;
        for (let i = 0; i < unique.length; i += batchSize) {
          const slice = unique.slice(i, i + batchSize);
          await Promise.allSettled(
            slice.map(async (photoUrl) => {
              try {
                const hit = await cache.match(photoUrl, { ignoreVary: true });
                if (hit) return;
                const res = await fetch(photoUrl, { mode: 'no-cors' });
                if (res && (res.ok || res.type === 'opaque')) {
                  await cache.put(photoUrl, res);
                }
              } catch {}
            }),
          );
        }
      } catch {}
    })());
  } else if (msg.type === 'CLEAR_OFFLINE_CACHES') {
    event.waitUntil((async () => {
      try {
        const keys = await caches.keys();
        await Promise.all(
          keys
            .filter((k) => k.startsWith('troop-shell-') || k.startsWith('troop-photos-'))
            .map((k) => caches.delete(k)),
        );
      } catch {}
    })());
  }
});
