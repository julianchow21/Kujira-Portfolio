/* Sectors service worker: caches the app shell so the Dock app opens offline with the last saved snapshot.
   Market data is cross-origin and never touched here. CACHE_NAME must equal "kjr-sectors-" + APP_VERSION in index.html. */
const CACHE_NAME = "kjr-sectors-0.1";
const CORE_ASSETS = [
  "./",
  "./index.html",
  "./sectors-core.js?v=0.1-1209",
  "./manifest.webmanifest",
  "../Portfolio/Worker/whale-icon.png",
];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE_NAME).then(c => c.addAll(CORE_ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith("kjr-sectors-") && k !== CACHE_NAME).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET" || new URL(req.url).origin !== self.location.origin) return;
  // Pages: network first so a new version shows on the next open, cache when offline.
  if (req.mode === "navigate") {
    e.respondWith(fetch(req).then(r => {
      const copy = r.clone();
      caches.open(CACHE_NAME).then(c => c.put("./index.html", copy));
      return r;
    }).catch(() => caches.match("./index.html")));
    return;
  }
  e.respondWith(caches.match(req).then(hit => hit || fetch(req)));
});
