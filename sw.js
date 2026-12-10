// Network first, so the newest version always shows when online; the last copy is kept for opening without internet.
const CACHE = 'kundalik-v4';   // v4: copies are kept without the «?…» part (Ў35); v3 copies are removed
self.addEventListener('install', () => self.skipWaiting());
// older copies are removed, so an old page can never come back from the cache
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || !e.request.url.startsWith(self.location.origin)) return;
  // Ў35: one copy per file, whatever «?…» the address carries, so without internet the newest page opens and the cache does not grow
  const u = new URL(e.request.url); u.search = ''; const key = u.href;
  // К34: the page itself is checked with the site each time (a short «not changed» answer when nothing is new), so a new version shows at once
  const nav = e.request.mode === 'navigate';
  e.respondWith(
    fetch(e.request, nav ? { cache: 'no-cache' } : undefined).then(r => {
      // only good answers are kept: an error page during a site update must not be shown later without internet
      if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(key, copy)).catch(() => {}); }
      return r;
    }).catch(() => caches.match(key).then(m => m || caches.match(e.request, { ignoreSearch: true })))
  );
});

// Notifications sent by the server when a teacher marks a child.
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data.json(); } catch (_) { d = { title: 'Кундалик', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Кундалик', { body: d.body || '', icon: 'icon-192.png', badge: 'badge-96.png', data: { url: d.url || './' } }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then(list => {
    for (const c of list) if ('focus' in c) return c.focus();
    return self.clients.openWindow((e.notification.data && e.notification.data.url) || './');
  }));
});
