const CACHE = 'lector-v0.3.0';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'parsers.js', 'manifest.json', 'icon-192.png', 'icon-512.png',
  'tts-worker.js', 'lib/jszip.min.js', 'lib/ort/ort.wasm.min.js', 'lib/piper/piper_phonemize.js', 'lib/pdf.min.mjs', 'lib/pdf.worker.min.mjs'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const sameOrigin = new URL(e.request.url).origin === location.origin;
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then(r => r || fetch(e.request).then(res => {
    // guarda también los archivos grandes del motor de voz la primera vez que se usan
    if (sameOrigin && res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
    return res;
  })));
});
