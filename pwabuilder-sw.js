// Offline-ready App Shell Service Worker (fallback compatibile con PWABuilder)
const CACHE = 'calisthenics-offline-v5';
const OFFLINE_ASSETS = ['./', './index.html', './manifest.json', './icon-512.png?v=2', './icon-192.png?v=2'];

self.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'SKIP_WAITING') {
        self.skipWaiting();
    }
});

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE).then((cache) =>
            Promise.all(OFFLINE_ASSETS.map((u) => cache.add(u).catch(() => {})))
        ).catch(() => {})
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((keys) =>
            Promise.all(keys.filter((k) => k.startsWith('calisthenics-offline-') && k !== CACHE).map((k) => caches.delete(k)))
        ).catch(() => {})
    );
});

self.addEventListener('fetch', (event) => {
    if (event.request.mode !== 'navigate') return;
    event.respondWith((async () => {
        try {
            const networkResp = await fetch(event.request);
            if (networkResp && networkResp.ok) {
                const cache = await caches.open(CACHE);
                cache.put('./index.html', networkResp.clone()).catch(() => {});
            }
            return networkResp;
        } catch (_) {
            const cache = await caches.open(CACHE);
            return (await cache.match('./index.html')) || (await cache.match('./'));
        }
    })());
});
