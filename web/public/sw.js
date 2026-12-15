// App-shell cache only. WebSocket traffic and anything outside the shell are never cached.
const CACHE = 'cvp-remote-shell-v1';
const SHELL = ['./', './index.html', './app.js', './app.css', './manifest.webmanifest', './icon.svg'];
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/v1/') || url.pathname === '/healthz') return;
  // Network first so a new deployment is picked up; the cache keeps the shell usable offline.
  event.respondWith(fetch(event.request).then((response) => {
    if (response.ok && SHELL.some((p) => url.pathname.endsWith(p.replace('./', '/')) || url.pathname === '/')) {
      const copy = response.clone();
      caches.open(CACHE).then((cache) => cache.put(event.request, copy));
    }
    return response;
  }).catch(() => caches.match(event.request).then((hit) => hit || caches.match('./index.html'))));
});
