/*
 * Service Worker Offline-First untuk CNC Template Tracker (iPhone / iPad Safari PWA & HTTPS Web).
 * - Saat online: Network-First untuk HTML/JS/CSS agar perubahan baru dari GitHub langsung tampil sekali refresh.
 * - Saat offline / sinyal mati: langsung ambil dari Cache Storage (0ms, jalan 100% di Mode Pesawat).
 * - Melewati semua request POST / Apps Script API sehingga Delta Sync & Outbox tidak pernah ter-cache.
 */
var CACHE_NAME = 'cnc-template-tracker-pwa-v5.4.0';
var APP_SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './config.js',
  './db.js',
  './sync.js',
  './app.js',
  './manifest.webmanifest',
  './vendor/qrcode.js',
  './vendor/jsqr.js',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return cache.addAll(APP_SHELL_ASSETS);
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(
        keys.map(function (key) {
          if (key !== CACHE_NAME && key.indexOf('cnc-template-tracker-') === 0) {
            return caches.delete(key);
          }
          return Promise.resolve();
        })
      );
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener('message', function (event) {
  if (event && event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (!req || req.method !== 'GET') return;

  var url;
  try {
    url = new URL(req.url);
  } catch (e) {
    return;
  }

  // Jangan pernah intercept endpoint Google Apps Script / origin eksternal
  if (url.origin !== self.location.origin) return;

  // Network-First dengan fallback Cache instan saat offline agar update GitHub langsung tampil tanpa sangkut cache lama
  event.respondWith(
    caches.open(CACHE_NAME).then(function (cache) {
      return fetch(req).then(function (res) {
        if (res && res.status === 200 && (res.type === 'basic' || res.type === 'default')) {
          cache.put(req, res.clone());
        }
        return res;
      }).catch(function () {
        return cache.match(req, { ignoreSearch: req.mode === 'navigate' }).then(function (cached) {
          if (cached) return cached;
          if (req.mode === 'navigate') {
            return cache.match('./index.html');
          }
          throw new Error('Offline');
        });
      });
    })
  );
});
