const CACHE_NAME = 'calle-segura-v65';
const APP_BASE = self.registration.scope;
const appAsset = path => new URL(path, APP_BASE).href;
const APP_SHELL = [
  appAsset(''),
  appAsset('index.html'),
  appAsset('codigo.css?v=38'),
  appAsset('app.js?v=61'),
  appAsset('logo-calle-segura.png'),
  appAsset('icon-192.png'),
  appAsset('favicon-32.png'),
  appAsset('logo-mark.svg?v=2'),
  appAsset('manifest.webmanifest')
];
const API_PATH = new URL('api/', APP_BASE).pathname;

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(APP_SHELL)));
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

// Avisos push: llegan aunque la página esté cerrada o el teléfono bloqueado.
self.addEventListener('push', event => {
  let message = {};
  try { message = event.data ? event.data.json() : {}; } catch { message = { body: event.data ? event.data.text() : '' }; }
  const urgent = !!message.urgent;
  event.waitUntil(self.registration.showNotification(message.title || 'Calle Segura', {
    body: message.body || 'Hay novedades en el portal municipal.',
    tag: message.tag || 'calle-segura',
    renotify: true,
    requireInteraction: urgent,
    vibrate: urgent ? [300, 150, 300, 150, 300] : [200],
    icon: appAsset('icon-192.png'),
    badge: appAsset('logo-mark.svg?v=2'),
    data: { url: appAsset(message.url || '#/muni') }
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || appAsset('#/muni');
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(windows => {
    const open = windows.find(client => client.url.startsWith(APP_BASE));
    if (open) return open.focus().then(client => client.navigate ? client.navigate(target) : client);
    return self.clients.openWindow(target);
  }));
});

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);

  // La librería del mapa viene de unpkg: se guarda la primera vez para que el
  // formulario de reporte (y el botón "Usar mi ubicación") funcione sin señal.
  if (request.method === 'GET' && url.origin === 'https://unpkg.com' && url.pathname.startsWith('/leaflet@')) {
    event.respondWith(caches.match(request).then(cached => cached || fetch(request).then(response => {
      if (response.ok) {
        const copy = response.clone();
        caches.open(CACHE_NAME).then(cache => cache.put(request, copy));
      }
      return response;
    })));
    return;
  }

  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith(API_PATH)) return;

  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).catch(() => caches.match(appAsset('index.html'))));
    return;
  }

  event.respondWith(
    caches.match(request).then(cached => cached || fetch(request).then(response => {
      if (response.ok) {
        const copy = response.clone();
        caches.open(CACHE_NAME).then(cache => cache.put(request, copy));
      }
      return response;
    }))
  );
});
