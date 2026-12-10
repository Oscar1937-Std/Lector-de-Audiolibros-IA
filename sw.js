const CACHE = 'lector-v0.2.0';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'parsers.js', 'manifest.json', 'icon-192.png', 'icon-512.png',
  'lib/jszip.min.js', 'lib/pdf.min.mjs', 'lib/pdf.worker.min.mjs'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then(r => r || fetch(e.request)));
});
