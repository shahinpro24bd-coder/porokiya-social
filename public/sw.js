// dnjbook service worker: app-shell cache only.
// API/auth/photo responses are NEVER cached — accounts and data always load live.
const VERSION = 121;
const CACHE = "dnjbook-shell-v121";
const IMG_CACHE = "dnjbook-img-v90";
const SHELL = ["/", "/index.html", "/styles.css?v=121", "/app.js?v=121", "/config.js?v=121",
  "/manifest.webmanifest", "/offline.html", "/logo.svg", "/logo-mark.svg", "/icons/icon-192.png", "/icons/icon-512.png"];

self.addEventListener("install", (e) => {
  // v91 FORCE UPDATE: skipWaiting sathe sathei — purano SW phone-e boshe
  // thakbe na, notun UI porer load-ei ashbe.
  self.skipWaiting();
  // Resilient install: one failed asset must not kill the whole SW
  // (addAll is all-or-nothing — that left phones with a stale/no shell).
  e.waitUntil(caches.open(CACHE)
    .then((c) => Promise.allSettled(SHELL.map((u) => c.add(new Request(u, { cache: "reload" }))))));
});
self.addEventListener("message", (e) => {
  if (e.data && e.data.type === "SKIP_WAITING") self.skipWaiting();
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== IMG_CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim())
    // Khola tab-guloke bolo notun version ashche — purano app.js thakle
    // index-er inline listener cache-bust reload kore dibe.
    .then(() => self.clients.matchAll({ type: "window", includeUncontrolled: true }))
    .then((list) => list.forEach((c) => c.postMessage({ type: "dnjbook-update", version: VERSION }))));
});

// Big-video playback: parts live on external host (zero our storage);
// stitch byte ranges so <video> sees one 600MB file, seek included.
async function vstream(e, url) {
  const id = url.pathname.split("/")[3];
  const meta = await (await fetch(`/api/vstream/${id}/meta`)).json();
  const size = meta.size, partSize = meta.partSize, parts = meta.parts;
  const range = e.request.headers.get("range") || "";
  const m = /bytes=(\d*)-(\d*)/.exec(range);
  let start = m && m[1] ? Number(m[1]) : 0;
  let end = m && m[2] ? Number(m[2]) : size - 1;
  if (m && !m[1] && m[2]) { start = Math.max(0, size - Number(m[2])); end = size - 1; }
  end = Math.min(end, size - 1);
  const first = Math.floor(start / partSize), last = Math.floor(end / partSize);
  const stream = new ReadableStream({
    async pull(ctrl) {
      // sequential part fetch, sub-range per part
      if (this.i === undefined) this.i = first;
      if (this.i > last) { ctrl.close(); return; }
      const i = this.i++;
      const pStart = Math.max(start, i * partSize) - i * partSize;
      const pEnd = Math.min(end, (i + 1) * partSize - 1) - i * partSize;
      const res = await fetch(parts[i], { headers: { range: `bytes=${pStart}-${pEnd}` } });
      const reader = res.body.getReader();
      for (;;) { const { done, value } = await reader.read(); if (done) break; ctrl.enqueue(value); }
    },
  });
  return new Response(stream, { status: range ? 206 : 200, headers: {
    "content-type": "video/mp4", "accept-ranges": "bytes",
    "content-length": String(end - start + 1),
    ...(range ? { "content-range": `bytes ${start}-${end}/${size}` } : {}),
  }});
}
let imgTrimAt = 0;
async function trimImgCache(c) { // cap image cache ~250 entries, checked rarely
  if (Date.now() - imgTrimAt < 60000) return; imgTrimAt = Date.now();
  try { const keys = await c.keys();
    for (let i = 0; i < keys.length - 250; i++) await c.delete(keys[i]); } catch {}
}
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method === "GET" && url.pathname.startsWith("/api/vstream/") && !url.pathname.endsWith("/meta")) {
    e.respondWith(vstream(e, url)); return;
  }
  if (e.request.method !== "GET") return;
  // v87 slow-network: photos are immutable UUIDs — cache-first in the SW
  // so feed avatars/post photos never re-download on repeat views.
  if (url.origin === location.origin && url.pathname.startsWith("/api/photo/")) {
    e.respondWith(caches.open(IMG_CACHE).then(async (c) => {
      const hit = await c.match(e.request);
      if (hit) return hit;
      const res = await fetch(e.request);
      if (res.ok) { c.put(e.request, res.clone()); trimImgCache(c); }
      return res;
    }));
    return;
  }
  if (e.request.destination === "audio" || url.pathname.startsWith("/api/story-audio/")) return; // v107: music direct network, range shoho
  if (url.pathname === "/version.json") return; // version check: network only
  if (url.pathname.startsWith("/api/")) return; // other API: network only
  // v87: cross-origin images (AI avatars, posters) stale-while-revalidate.
  if (e.request.destination === "image") {
    e.respondWith(caches.open(IMG_CACHE).then(async (c) => {
      const hit = await c.match(e.request);
      const net = fetch(e.request).then((res) => {
        if (res.ok || res.type === "opaque") { c.put(e.request, res.clone()); trimImgCache(c); }
        return res;
      }).catch(() => hit);
      return hit || net;
    }));
    return;
  }
  if (e.request.mode === "navigate") {
    e.respondWith(fetch(e.request.url, { cache: "reload", credentials: "same-origin" })
      .catch(async () => (await caches.match("/index.html")) || (await caches.match("/")) || caches.match("/offline.html")));
    return;
  }
  // Versioned assets (?v=65) are immutable: cache-first, instant open.
  // A new release bumps the version in index.html, so nothing goes stale.
  if (url.origin === location.origin && /[?&]v=\d+/.test(url.search)) {
    e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
      return res;
    })));
    return;
  }
  // Unversioned: network-first, cache only as offline fallback.
  e.respondWith(fetch(e.request, { cache: "no-cache" }).then((res) => {
    if (res.ok && url.origin === location.origin) {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(e.request, copy));
    }
    return res;
  }).catch(() => caches.match(e.request)));
});

// Real push (when VAPID sender is configured) + tap handling.
self.addEventListener("push", (e) => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch { data = { body: e.data ? e.data.text() : "" }; }
  e.waitUntil(self.registration.showNotification(data.title || "dnjbook", {
    body: data.body || "You have a new notification",
    icon: "/icons/icon-192.png", badge: "/icons/icon-192.png",
    tag: data.tag || "dnjbook-push", renotify: true,
    data: { url: data.url || "/#/notifications" },
  }));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || "/#/notifications";
  e.waitUntil(clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
    for (const c of list) { if ("focus" in c) { c.navigate(url); return c.focus(); } }
    return clients.openWindow(url);
  }));
});
