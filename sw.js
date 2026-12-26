/* الدحيح — service worker: التطبيق والمحتوى والصورة المصغرة بيشتغلوا من غير نت */
const V = 'v6';
const SHELL = 'daheeh-shell-' + V;
const RT = 'daheeh-rt-' + V;
const SCOPE = self.registration.scope;

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(SHELL).then(c => c.addAll([SCOPE]).catch(() => {})).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(ks => Promise.all(ks.filter(k => k !== SHELL && k !== RT).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function netFirst(req, cacheName, fallbackKey) {
  return fetch(req).then(res => {
    if (res && res.ok) {
      const copy = res.clone();
      caches.open(cacheName).then(c => c.put(req, copy)).catch(() => {});
    }
    return res;
  }).catch(async () => {
    const c = await caches.open(cacheName);
    let hit = await c.match(req);
    if (!hit) hit = await c.match(req, { ignoreSearch: true });
    if (hit) return hit;
    if (fallbackKey) {
      const f = await c.match(fallbackKey);
      if (f) return f;
    }
    return new Response('', { status: 503, statusText: 'offline' });
  });
}

function cacheFirst(req, cacheName) {
  return caches.open(cacheName).then(c =>
    c.match(req).then(hit => {
      if (hit) return hit;
      return fetch(req).then(res => {
        if (res && res.ok) c.put(req, res.clone()).catch(() => {});
        return res;
      });
    })
  );
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const path = url.pathname;

  /* الرفع والسجلات واللوحة: مفيش كاش */
  if (path.includes('/api/admin/') || path.includes('/api/student/') || path.includes('/media/')) return;
  if (path.includes('/admin')) return;

  if (path.endsWith('/api/content')) { e.respondWith(netFirst(req, RT)); return; }

  /* الصور المصغرة: من الكاش الأول (بتتشاف offline) */
  if (path.includes('/doc/')) { e.respondWith(cacheFirst(req, RT)); return; }

  if (path.includes('/thumb/') || url.hostname.includes('ytimg.com') || url.hostname.includes('fonts.g')) {
    e.respondWith(cacheFirst(req, RT));
    return;
  }

  if (req.mode === 'navigate') { e.respondWith(netFirst(req, SHELL, SCOPE)); return; }

  if (url.origin === self.location.origin) { e.respondWith(cacheFirst(req, RT)); }
});
