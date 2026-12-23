const CACHE_NAME = 'visor-app-v8.42';
const urlsToCache = [
  '/',
  '/index.html',
  '/route-map-visit.png'
];
const MAX_ASSET_ENTRIES = 60;

const pruneAppCache = async (cache) => {
  try {
    const keys = await cache.keys();
    const assetKeys = keys.filter(req => new URL(req.url).pathname.startsWith('/assets/'));
    if (assetKeys.length <= MAX_ASSET_ENTRIES) return;
    const removeCount = assetKeys.length - MAX_ASSET_ENTRIES;
    await Promise.all(assetKeys.slice(0, removeCount).map(req => cache.delete(req)));
  } catch {
    // Ignore pruning errors
  }
};

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(urlsToCache))
      .catch(() => {})
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames.map((cacheName) => {
          if (cacheName !== CACHE_NAME) {
            return caches.delete(cacheName);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) {
    return;
  }

  // HTML navigations: always hit network fresh (no-store) so deploys take effect immediately
  const isNavigation = event.request.mode === 'navigate' || url.pathname === '/' || url.pathname === '/index.html';
  if (isNavigation) {
    event.respondWith(
      fetch(event.request, { cache: 'no-store' })
        .then((response) => {
          if (response && response.status === 200 && response.type === 'basic') {
            const clone = response.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone).catch(() => {}));
          }
          return response;
        })
        .catch(() => caches.match('/index.html'))
    );
    return;
  }

  // Hashed static assets: cache-first with bounded size
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        if (cached) return cached;
        return fetch(event.request).then((response) => {
          if (response && response.status === 200 && response.type === 'basic') {
            const clone = response.clone();
            caches.open(CACHE_NAME).then(cache => {
              cache.put(event.request, clone).then(() => pruneAppCache(cache)).catch(() => {});
            });
          }
          return response;
        });
      })
    );
    return;
  }

  // Other same-origin static files: network-first with cache fallback
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response && response.status === 200 && response.type === 'basic') {
          const responseToCache = response.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(event.request, responseToCache).catch(() => {});
          });
        }
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});
