// dnjbook service worker: app-shell cache only.
// API/auth/photo responses are NEVER cached — accounts and data always load live.
const CACHE = "dnjbook-shell-v42";
const SHELL = ["/", "/index.html", "/styles.css", "/app.js", "/config.js",
  "/manifest.webmanifest", "/offline.html", "/logo.svg", "/logo-mark.svg", "/icons/icon-192.png", "/icons/icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: "reload" })))).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.pathname.startsWith("/api/")) return; // network only
  if (e.request.mode === "navigate") {
    e.respondWith(fetch(e.request.url, { cache: "no-cache", credentials: "same-origin" }).catch(() => caches.match("/offline.html")));
    return;
  }
  // Network-first for code so UI removals reach every account immediately;
  // cache is only an offline fallback.
  e.respondWith(fetch(e.request, { cache: "no-cache" }).then((res) => {
    if (res.ok && url.origin === location.origin) {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(e.request, copy));
    }
    return res;
  }).catch(() => caches.match(e.request)));
});
