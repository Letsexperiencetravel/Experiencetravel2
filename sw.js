// Experience Travel service worker: shows push notifications even when the app is closed.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(
  // Clear any old cached copies of the app so people always get the newest version
  caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k)))).then(() => self.clients.claim())
));
// No caching: always fetch the latest app from the network.
self.addEventListener('fetch', () => {});

self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch (e) { d = { body: event.data ? event.data.text() : '' }; }
  const title = d.title || 'Experience Travel';
  event.waitUntil(self.registration.showNotification(title, {
    body: d.body || 'Your trip was updated',
    icon: '/favicon-192.png',
    badge: '/favicon-192.png',
    tag: d.tag || 'trip-update',
    renotify: true,
    data: { url: d.url || '/' },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/';
  let token = '';
  try { token = new URL(url, self.location.origin).searchParams.get('trip') || ''; } catch (e) {}
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) {
      if ('focus' in c) {
        if (token) c.postMessage({ type: 'open-trip', token });
        return c.focus();
      }
    }
    return self.clients.openWindow(url);
  }));
});
