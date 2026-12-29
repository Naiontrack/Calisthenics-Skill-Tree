importScripts("https://cdn.onesignal.com/sdks/web/v16/OneSignalSDK.sw.js");

const APP_SHELL_CACHE = 'calisthenics-shell-v9';
const NOTIF_HANDOFF_DB = 'calisthenics_notif_handoff_db';
const NOTIF_HANDOFF_STORE = 'kv';
const NOTIF_HANDOFF_KEY = 'pending_click';
const APP_SHELL_ASSETS = [
    './',
    './index.html',
    './manifest.json?v=4',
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
                        ? (await cache.match(req) || await cache.match('./manifest.json?v=4'))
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
                }).catch(() => cached || new Response('', { status: 503, statusText: 'Offline' }));
                return cached || fetchPromise;
            })());
        }
    } catch (_) {}
});

function extractNotificationDeepLinkFromSW(notif) {
    const out = {};
    try {
        const data = (notif && notif.data && typeof notif.data === 'object') ? notif.data : {};
        let raw = data.additionalData || (data.custom && data.custom.a) || data.data || null;
        if (typeof raw === 'string') {
            try { raw = JSON.parse(raw); } catch (_) { raw = null; }
        }
        if (raw && typeof raw === 'object') {
            Object.assign(out, raw);
        }
        if (!out.type && data.type) {
            Object.assign(out, data);
        }
        const rawUrl = String(data.launchURL || (data.custom && data.custom.u) || data.url || '');
        if (rawUrl && rawUrl.includes('?')) {
            const q = rawUrl.split('?')[1].split('#')[0];
            const p = new URLSearchParams(q);
            if (!out.type && p.get('notifType')) out.type = p.get('notifType');
            if (!out.id && p.get('notifId')) out.id = p.get('notifId');
            if (!out.notifId && p.get('notifId')) out.notifId = p.get('notifId');
            if (!out.convId && p.get('notifConvId')) out.convId = p.get('notifConvId');
            if (!out.challengeId && p.get('notifChallengeId')) out.challengeId = p.get('notifChallengeId');
            if (!out.challengeMode && p.get('notifMode')) out.challengeMode = p.get('notifMode');
            if (!out.msgId && p.get('notifMsgId')) out.msgId = p.get('notifMsgId');
            if (!out.pollId && p.get('notifPollId')) out.pollId = p.get('notifPollId');
            if (!out.storyId && p.get('notifStoryId')) out.storyId = p.get('notifStoryId');
            if (!out.storyOwnerUid && p.get('notifStoryOwnerUid')) out.storyOwnerUid = p.get('notifStoryOwnerUid');
            if (out.openComments === undefined && p.get('notifOpenComments') === '1') out.openComments = true;
            if (!out.commentId && p.get('notifCommentId')) out.commentId = p.get('notifCommentId');
            if (!out.parentCommentId && p.get('notifParentCommentId')) out.parentCommentId = p.get('notifParentCommentId');
            if (!out.replyId && p.get('notifReplyId')) out.replyId = p.get('notifReplyId');
            if (!out.storyEvent && p.get('notifStoryEvent')) out.storyEvent = p.get('notifStoryEvent');
            if (!out.adminName && p.get('notifAdmin')) out.adminName = p.get('notifAdmin');
            if (!out.adminRole && p.get('notifAdminRole')) out.adminRole = p.get('notifAdminRole');
            if (!out.reason && p.get('notifReason')) out.reason = p.get('notifReason');
            if (!out.removedAtMs && p.get('notifRemovedAt')) out.removedAtMs = Number(p.get('notifRemovedAt')) || 0;
        }
        const ttl = String((notif && notif.title) || data.title || '');
        const bdy = String((notif && notif.body) || data.body || '');
        if (!out.type && (/storia\s+rimossa/i.test(ttl) || /rimossa\s+da\s+.+leggere\s+il\s+motivo/i.test(bdy))) {
            out.type = 'storyRemoved';
        }
    } catch (_) {}
    return out;
}

async function persistNotificationHandoff(payload) {
    try {
        if (!payload || !payload.type || typeof indexedDB === 'undefined') return;
        const db = await new Promise((resolve, reject) => {
            const req = indexedDB.open(NOTIF_HANDOFF_DB, 1);
            req.onupgradeneeded = () => {
                try {
                    if (!req.result.objectStoreNames.contains(NOTIF_HANDOFF_STORE)) {
                        req.result.createObjectStore(NOTIF_HANDOFF_STORE);
                    }
                } catch (_) {}
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        await new Promise((resolve, reject) => {
            const tx = db.transaction(NOTIF_HANDOFF_STORE, 'readwrite');
            tx.objectStore(NOTIF_HANDOFF_STORE).put({ payload: payload, savedAt: Date.now() }, NOTIF_HANDOFF_KEY);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
        try { db.close(); } catch (_) {}
    } catch (_) {}
}

async function broadcastNotificationDeepLinkToClients(payload) {
    try {
        if (!payload || !payload.type) return;
        try {
            if (typeof BroadcastChannel === 'function') {
                const bc = new BroadcastChannel('calisthenics_notif_handoff_ch');
                bc.postMessage({ action: 'notification_deep_link', data: payload });
                bc.close();
            }
        } catch (_) {}
        const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        for (const client of clientList) {
            try {
                client.postMessage({ action: 'notification_deep_link', data: payload });
            } catch (_) {}
        }
    } catch (_) {}
}

// Gestisce il click sulle notifiche:
// 1. Per push OneSignal: NON interferisce con apertura/focus finestra di OneSignalSDK.sw.js,
//    ma salva un handoff persistente in Cache API e inoltra subito il deep-link ai client aperti
//    (risolve il bug iOS PWA & Windows Chrome PWA dove openWindow/focus perde i query param!).
// 2. Per notifiche locali dell'app (promemoria inattività / scadenza "Forse"): apre/focalizza e inoltra.
self.addEventListener('notificationclick', (event) => {
    try {
        const notif = event && event.notification;
        const data = (notif && notif.data && typeof notif.data === 'object') ? notif.data : null;
        const isOneSignal = !!(data && (data.notificationId || data.additionalData || data.launchURL || data.custom));
        const extracted = extractNotificationDeepLinkFromSW(notif);

        if (isOneSignal) {
            if (extracted && extracted.type) {
                event.waitUntil((async () => {
                    await persistNotificationHandoff(extracted);
                    await broadcastNotificationDeepLinkToClients(extracted);
                    await new Promise((r) => setTimeout(r, 450));
                    await broadcastNotificationDeepLinkToClients(extracted);
                })());
            }
            return;
        }

        if (!data || (!data.type && !data.url)) return;
        event.notification.close();
        const targetUrl = data.url || './';
        const deepLinkData = (extracted && extracted.type) ? extracted : data;
        event.waitUntil((async () => {
            await persistNotificationHandoff(deepLinkData);
            const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
            for (const client of clientList) {
                if (client && 'focus' in client) {
                    if (!deepLinkData.type && data.url && 'navigate' in client) {
                        await client.navigate(targetUrl).catch(() => {});
                    }
                    await client.focus();
                    try {
                        client.postMessage({ action: 'notification_deep_link', data: deepLinkData });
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
