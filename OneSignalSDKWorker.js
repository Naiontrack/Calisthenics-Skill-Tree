importScripts("https://cdn.onesignal.com/sdks/web/v16/OneSignalSDK.sw.js");

const APP_SHELL_CACHE = 'calisthenics-shell-v6';
const APP_SHELL_ASSETS = [
    './',
    './index.html',
    './manifest.json?v=3',
    './icon-512.png?v=3',
    './icon-192.png?v=3'
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(APP_SHELL_CACHE).then((cache) => {
            return Promise.all(
                APP_SHELL_ASSETS.map((asset) => cache.add(new Request(asset, { cache: 'reload' })).catch(() => {}))
            );
        }).catch(() => {})
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((keys) => {
            return Promise.all(
                keys.filter((k) => k.startsWith('calisthenics-shell-') && k !== APP_SHELL_CACHE)
                    .map((k) => caches.delete(k).catch(() => {}))
            );
        }).catch(() => {})
    );
});

self.addEventListener('fetch', (event) => {
    try {
        const req = event.request;
        if (!req || req.method !== 'GET') return;
        const url = new URL(req.url);
        if (url.origin !== self.location.origin) return;
        const p = url.pathname.toLowerCase();
        if (p.includes('onesignal') || p.includes('firebase') || p.includes('cloudinary')) return;

        // Navigazione HTML & manifest.json: Network-first (garantisce aggiornamenti immediati di icona e nome PWA su Windows/Android/iOS)
        if (req.mode === 'navigate' || p.endsWith('/') || p.endsWith('/index.html') || p.endsWith('manifest.json')) {
            event.respondWith((async () => {
                const isManifest = p.endsWith('manifest.json');
                try {
                    const fresh = await fetch(req, { cache: 'no-cache' });
                    if (fresh && fresh.ok && fresh.status === 200) {
                        const cache = await caches.open(APP_SHELL_CACHE);
                        cache.put(isManifest ? req : './index.html', fresh.clone()).catch(() => {});
                    }
                    return fresh;
                } catch (_) {
                    const cache = await caches.open(APP_SHELL_CACHE);
                    const cached = isManifest
                        ? (await cache.match(req) || await cache.match('./manifest.json?v=3'))
                        : (await cache.match('./index.html') || await cache.match('./'));
                    if (cached) return cached;
                    return new Response('Offline: apri l\'app con connessione almeno una volta per abilitare la cache locale.', {
                        status: 503,
                        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
                    });
                }
            })());
            return;
        }

        // Icone same-origin: Stale-while-revalidate
        if (p.endsWith('icon-512.png') || p.endsWith('icon-192.png')) {
            event.respondWith((async () => {
                const cache = await caches.open(APP_SHELL_CACHE);
                const cached = await cache.match(req);
                const fetchPromise = fetch(req).then((resp) => {
                    if (resp && resp.ok && resp.status === 200) {
                        cache.put(req, resp.clone()).catch(() => {});
                    }
                    return resp;
                }).catch(() => cached);
                return cached || fetchPromise;
            })());
        }
    } catch (_) {}
});

// Gestisce il click sulle notifiche locali generate dall'app (es. promemoria inattività / scadenza "Forse")
// senza interferire con le notifiche gestite nativamente da OneSignal SDK.
self.addEventListener('notificationclick', (event) => {
    try {
        const data = (event && event.notification && event.notification.data) ? event.notification.data : null;
        if (!data || data.custom) return; // Lascia gestire a OneSignal le proprie push
        if (!data.type && !data.url) return;
        event.notification.close();
        const targetUrl = data.url || './';
        event.waitUntil((async () => {
            const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
            for (const client of clientList) {
                if (client && 'focus' in client) {
                    await client.focus();
                    try {
                        client.postMessage({ action: 'notification_deep_link', data: data });
                    } catch (_) {}
                    return;
                }
            }
            if (self.clients && typeof self.clients.openWindow === 'function') {
                await self.clients.openWindow(targetUrl);
            }
        })());
    } catch (_) {}
});

// Ascolta messaggi dall'app per chiudere notifiche di chat appena aperte/lette
self.addEventListener('message', (event) => {
    if (event.data && event.data.action === 'dismiss_notification') {
        event.waitUntil(
            self.registration.getNotifications().then(notifications => {
                notifications.forEach(n => {
                    try { n.close(); } catch(e) {}
                });
            })
        );
    } else if (event.data && event.data.type === 'SKIP_WAITING') {
        self.skipWaiting();
    }
});
