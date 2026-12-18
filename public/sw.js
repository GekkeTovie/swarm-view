// Swarm view service worker: offline shell for the app, live network-only state.
const CACHE = 'swarm-view-v5';
const SHELL = [
  './',
  './index.html',
  './styles.css?v=7',
  './app.js?v=7',
  './vendor/anime.min.js?v=7',
  './vendor/three.min.js?v=7',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-192.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Live swarm state must never come from the cache.
  if (url.pathname === '/api/state' || url.pathname.startsWith('/api/')) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          const responseUrl = response && response.url ? new URL(response.url) : null;
          const isShell = response && response.ok && !response.redirected && responseUrl && responseUrl.origin === self.location.origin && (responseUrl.pathname === '/' || responseUrl.pathname === '/index.html');
          if (isShell) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put(new URL('./index.html', self.registration.scope).href, copy)).catch(() => {});
          }
          return response;
        })
        .catch(() => caches.match(new URL('./index.html', self.registration.scope).href)
          .then((cached) => cached || caches.match(new URL('./', self.registration.scope).href)))
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((response) => {
        if (response && response.ok && response.type === 'basic') {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
        }
        return response;
      });
    })
  );
});
