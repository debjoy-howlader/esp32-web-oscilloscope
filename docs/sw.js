// ESP32 Web Oscilloscope service worker: keeps a copy of the site so the scope works offline once installed.
// Strategy: answer from the cache at once, and refresh the cached copy from the network in the background
// (the next visit then shows the new version). Bump VERSION with every release so old caches are dropped.
const VERSION = 'esp32-scope-1.11.2';
const CORE = [
  './', 'index.html', 'scope.html', 'manual.html', 'fundamentals.html', 'reference.html', 'verify.html', 'tests.html',
  'css/doc.css', 'css/home.css', 'css/scope.css', 'js/dsp.js', 'js/scope.js', 'js/vdso.js', 'js/selftest.js',
  'img/shot-1.jpg', 'img/shot-2.jpg', 'img/shot-3.jpg', 'img/shot-4.jpg', 'img/shot-5.jpg', 'img/shot-6.jpg', 'img/screen-annotated.jpg', 'img/math-split.jpg', 'js/docnav.js', 'js/deck.js',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png', 'icons/favicon-32.png', 'icons/apple-touch-icon.png',
  'manifest.webmanifest',
  'vendor/esp-web-tools/cdc-acm-CgpHa-zp.js', 'vendor/esp-web-tools/ch34x-O7hnS6Rn.js', 'vendor/esp-web-tools/cp210x-CD3hAcBr.js', 'vendor/esp-web-tools/esp32-BlyKoTgy.js', 'vendor/esp-web-tools/esp32c2-Bmu-jpVE.js', 'vendor/esp-web-tools/esp32c3-81Rr-aQE.js', 'vendor/esp-web-tools/esp32c5-Bq6mXcb5.js', 'vendor/esp-web-tools/esp32c6-yQoBKrxY.js', 'vendor/esp-web-tools/esp32c61-DmDn041x.js', 'vendor/esp-web-tools/esp32h2-B8bZhHv5.js', 'vendor/esp-web-tools/esp32h4-KyNsS-mo.js', 'vendor/esp-web-tools/esp32p4-o74i42i3.js', 'vendor/esp-web-tools/esp32p4-rev1-DEdUM_9Q.js', 'vendor/esp-web-tools/esp32s2-O1Tyu6IT.js', 'vendor/esp-web-tools/esp32s3-WXxMoV8x.js', 'vendor/esp-web-tools/esp32s31-Ef8NLP2_.js', 'vendor/esp-web-tools/esp8266-DsDItw_h.js', 'vendor/esp-web-tools/ftdi-E6n0R6W9.js', 'vendor/esp-web-tools/index-rScOpSrP.js', 'vendor/esp-web-tools/install-button.js', 'vendor/esp-web-tools/install-dialog-ChRWE6GU.js', 'vendor/esp-web-tools/no-port-picked-DPUnbpty.js', 'vendor/esp-web-tools/port-3AmrEwYL.js', 'vendor/esp-web-tools/styles-BiOOVrm2.js',
  'flash/manifest.json', 'flash/esp32-dso-1.5.1.bin'
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(CORE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('esp32-scope-') && k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(caches.open(VERSION).then(async cache => {
    const hit = await cache.match(req, { ignoreSearch: true });
    const net = fetch(req).then(res => {
      if (res && res.ok && res.type === 'basic') cache.put(req, res.clone());
      return res;
    }).catch(() => hit);
    return hit || net;
  }));
});
