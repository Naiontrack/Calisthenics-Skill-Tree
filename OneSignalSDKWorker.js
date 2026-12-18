importScripts("https://cdn.onesignal.com/sdks/web/v16/OneSignalSDK.sw.js");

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
    }
});
