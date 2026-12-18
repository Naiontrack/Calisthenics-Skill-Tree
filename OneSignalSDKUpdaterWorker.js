importScripts("https://cdn.onesignal.com/sdks/web/v16/OneSignalSDK.sw.js");

// Mantenuto solo per retrocompatibilità con vecchie installazioni v15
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
