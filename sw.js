// Service worker for Buss-rally.
// - Gjør appen installerbar og lar den åpne seg uten nett (viser siste versjon av selve appen).
// - Henter alltid nyeste versjon fra nettet først, så du ikke blir sittende med en gammel versjon.
// - Sanntidsdata (Entur) og kartbilder går rett til nettet og lagres aldri her.
// Øk CACHE ved hver ny versjon (samme tall som APP_VERSION i app.js).
const CACHE = 'buss-rally-v14';
const SHELL = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
];
const LEAFLET = [
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(SHELL);
    // Leaflet fra unpkg: prøv, men ikke stopp installasjonen om det feiler.
    await Promise.all(LEAFLET.map((u) => cache.add(new Request(u, { mode: 'cors' })).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== CACHE) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const sameOrigin = url.origin === self.location.origin;
  const isLeaflet = url.hostname === 'unpkg.com' && url.pathname.startsWith('/leaflet@');
  if (!sameOrigin && !isLeaflet) return; // Entur, kartbilder osv.: rett til nettet.

  // Nett først, lagret kopi bare når du er uten nett.
  event.respondWith((async () => {
    try {
      const res = await fetch(req);
      if (res.ok) {
        const cache = await caches.open(CACHE);
        cache.put(req, res.clone());
      }
      return res;
    } catch (err) {
      const cached = await caches.match(req, { ignoreSearch: true });
      if (cached) return cached;
      if (req.mode === 'navigate') {
        const shell = await caches.match('./index.html');
        if (shell) return shell;
      }
      throw err;
    }
  })());
});

// Trykk på et varsel: åpne (eller hent fram) appen.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) { if ('focus' in c) return c.focus(); }
    return self.clients.openWindow('./');
  })());
});
