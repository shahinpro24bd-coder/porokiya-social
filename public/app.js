"use strict";
const APP_VERSION = 124;
const APP_NAME = (window.APP_CONFIG && window.APP_CONFIG.APP_NAME) || "dnjbook";
const TAGLINE = (window.APP_CONFIG && window.APP_CONFIG.TAGLINE) || "";
document.title = APP_NAME;
const $app = document.getElementById("app");
let me = null, unreadN = 0, unreadM = 0, chatTimer = null, badgeTimer = null, feedTimer = null, feedCursor = null;
// v103 stability: shell ekbar build, click-e sudhu #view bodlay —
// topbar/sidebar/bottomnav prottek click-e re-render holei flash.
let shellFor = null, routeSeq = 0, currentRouteKey = "", feedObserver = null;
let suggPromise = null;
/* v87 slow-network: connection bujhe adapt — 2G/3G/save-data hole
   chhoto payload, kom poll, chhoto image; fast net-e ager motoi. */
const netConn = () => { try { return navigator.connection || {}; } catch { return {}; } };
const slowNet = () => { const c = netConn();
  return !!c.saveData || /^(slow-2g|2g|3g)$/.test(c.effectiveType || ""); };
const pollMs = (fast, slow) => (slowNet() ? slow : fast);
const pageLimit = (fast, slow) => (slowNet() ? slow : fast);

/* ---------- theme (dark mode) ---------- */
function currentTheme() { return document.documentElement.dataset.theme === "dark" ? "dark" : "light"; }
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  try { localStorage.setItem("dnjbook-theme", t); } catch {}
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = t === "dark" ? "#0b1220" : "#1877f2";
  document.querySelectorAll("[data-theme-toggle]").forEach((b) => {
    b.innerHTML = icon(t === "dark" ? "sun" : "moon");
    b.setAttribute("aria-label", t === "dark" ? "Switch to light mode" : "Switch to dark mode");
  });
  document.querySelectorAll(".switch[data-theme-switch]").forEach((s) => s.classList.toggle("on", t === "dark"));
}
function toggleTheme() { applyTheme(currentTheme() === "dark" ? "light" : "dark"); }

/* ---------- inline SVG icons ---------- */
const ICONS = {
  home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/><path d="M9.5 21v-6h5v6"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.2 3.4-5 6.5-5s5.7 1.8 6.5 5"/><path d="M16 5.2a3.5 3.5 0 0 1 0 5.9M18.5 15.4c1.6.7 2.7 2.2 3 4.6"/>',
  chat: '<path d="M21 12a8 8 0 0 1-8 8H4l2.3-2.9A8 8 0 1 1 21 12Z"/><path d="M8.5 11h.01M12 11h.01M15.5 11h.01" stroke-width="2.6"/>',
  bell: '<path d="M18 9a6 6 0 1 0-12 0c0 6-2.5 7-2.5 7h17S18 15 18 9"/><path d="M10 20a2.2 2.2 0 0 0 4 0"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4.5 21c1-4 4-6 7.5-6s6.5 2 7.5 6"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20.5 20.5-4.6-4.6"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.6 4.6l1.8 1.8M17.6 17.6l1.8 1.8M19.4 4.6l-1.8 1.8M6.4 17.6l-1.8 1.8"/>',
  moon: '<path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5Z"/>',
  settings: '<circle cx="12" cy="12" r="3.2"/><path d="M19 12a7 7 0 0 0-.1-1.2l2-1.6-2-3.4-2.4 1a7 7 0 0 0-2-1.2L14 3h-4l-.5 2.6a7 7 0 0 0-2 1.2l-2.4-1-2 3.4 2 1.6a7 7 0 0 0 0 2.4l-2 1.6 2 3.4 2.4-1a7 7 0 0 0 2 1.2L10 21h4l.5-2.6a7 7 0 0 0 2-1.2l2.4 1 2-3.4-2-1.6c.06-.4.1-.8.1-1.2Z"/>',
  shield: '<path d="M12 3 5 5.8v5.4c0 4.6 3 8 7 9.8 4-1.8 7-5.2 7-9.8V5.8Z"/><path d="m9 11.5 2.2 2.2L15.5 9.5"/>',
  logout: '<path d="M9 21H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3"/><path d="m16 17 5-5-5-5M21 12H9"/>',
  image: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><circle cx="8.5" cy="10" r="1.8"/><path d="m4 18 5-5 3.5 3.5L16 13l4 4"/>',
  like: '<path d="M7 21v-9H4v9ZM7 12l4.2-8.2c1.6 0 2.6 1.1 2.4 2.7L13 10h6.4a2 2 0 0 1 2 2.4l-1.1 6A2 2 0 0 1 18.3 20H7"/>',
  comment: '<path d="M21 12a8 8 0 0 1-8 8H4l2.3-2.9A8 8 0 1 1 21 12Z"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6.5 7l1 13h9l1-13M10 11v6M14 11v6"/>',
  back: '<path d="M19 12H5m6-7-7 7 7 7"/>',
  send: '<path d="M21 3 10.5 13.5M21 3l-6.8 18-3.7-7.5L3 9.8Z"/>',
  edit: '<path d="M16.5 4.5a2.1 2.1 0 0 1 3 3L8 19l-4 1 1-4Z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  check: '<path d="m4.5 12.5 5 5 10-11"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  calendar: '<rect x="3.5" y="5" width="17" height="16" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
  mail: '<rect x="3" y="5.5" width="18" height="13" rx="2.5"/><path d="m4 7 8 6 8-6"/>',
  dots: '<circle cx="5" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.7" fill="currentColor" stroke="none"/>',
  link: '<path d="M10.5 13.5a5 5 0 0 0 7.1 0l2.4-2.4a5 5 0 0 0-7.1-7.1l-1.4 1.4"/><path d="M13.5 10.5a5 5 0 0 0-7.1 0L4 12.9a5 5 0 0 0 7.1 7.1l1.4-1.4"/>',
  camera: '<path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1Z"/><circle cx="12" cy="13.5" r="3.6"/>',
  eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="3.2"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  rotate: '<path d="M20 12a8 8 0 1 1-2.3-5.6M20 3v4h-4"/>',
  upload: '<path d="M12 16V4m0 0 4.5 4.5M12 4 7.5 8.5"/><path d="M4 16v3.5A1.5 1.5 0 0 0 5.5 21h13A1.5 1.5 0 0 0 20 19.5V16"/>',
  play: '<rect x="3" y="4.5" width="18" height="15" rx="4.5"/><path d="m10.2 9.2 5 2.8-5 2.8Z" fill="currentColor" stroke="none"/>',
  heart: '<path d="M12 20.5S4 15.5 4 9.8A4.6 4.6 0 0 1 12 6a4.6 4.6 0 0 1 8 3.8c0 5.7-8 10.7-8 10.7Z"/>',
  clapper: '<path d="M3 9.5h18V20a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 20Z"/><path d="m3.6 5.2 16.9-2.4a1.5 1.5 0 0 1 1.7 1.2l.4 2.7-18 2.5-.4-2.7A1.5 1.5 0 0 1 3.6 5.2Z"/><path d="m7.5 4.6 2.6 4M12.5 3.9l2.6 4M17.5 3.2l2.6 4"/>',
  sound: '<path d="M4 10v4h3.5L12 18V6l-4.5 4Z"/><path d="M15.5 9.5a4 4 0 0 1 0 5M18 7a7.5 7.5 0 0 1 0 10"/>',
  mute: '<path d="M4 10v4h3.5L12 18V6l-4.5 4Z"/><path d="m16 10 5 5M21 10l-5 5"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><circle cx="12" cy="8" r="1.2" fill="currentColor" stroke="none"/>',
  spark: '<path d="M12 3l1.9 5.6L19.5 10l-5.6 1.9L12 17.5l-1.9-5.6L4.5 10l5.6-1.4Z"/><path d="M19 16.5l.8 2.2L22 19.5l-2.2.8L19 22.5l-.8-2.2L16 19.5l2.2-.8Z"/>',
};
const icon = (name) =>
  `<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ""}</svg>`;

/* ---------- Facebook-style reactions ---------- */
const REACTIONS = [
  { type: "like", emoji: "👍", label: "Like" },
  { type: "love", emoji: "❤️", label: "Love" },
  { type: "haha", emoji: "😆", label: "Haha" },
  { type: "wow", emoji: "😮", label: "Wow" },
  { type: "sad", emoji: "😢", label: "Sad" },
  { type: "angry", emoji: "😡", label: "Angry" },
];
const reactionOf = (t) => REACTIONS.find((r) => r.type === t) || null;
function reactionStatsHtml(counts, total) {
  if (!total) return "";
  const top = REACTIONS.filter((r) => counts[r.type] > 0)
    .sort((a, b) => counts[b.type] - counts[a.type]).slice(0, 3);
  return `<span class="react-stack">${top.map((r) =>
    `<span class="react-badge rb-${r.type}" title="${r.label} ${counts[r.type]}">${r.emoji}</span>`).join("")}</span><span class="react-total">${fmtCount(total)}</span>`;
}
function reactButtonHtml(myReaction) {
  const r = reactionOf(myReaction);
  return r ? `<span class="react-emoji pop">${r.emoji}</span><span>${r.label}</span>`
           : `${icon("like")}<span>Like</span>`;
}
// Busy state with spinner; returns restore function. Prevents double-submit.
function setBusy(btn, label) {
  if (!btn || btn.disabled) return null;
  const old = btn.innerHTML;
  btn.disabled = true; btn.classList.add("busy");
  if (label !== undefined) btn.innerHTML = `<span class="spinner"></span>${label ? esc(label) : ""}`;
  return () => { btn.disabled = false; btn.classList.remove("busy"); btn.innerHTML = old; };
}

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function toast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg; t.classList.add("show");
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove("show"), 3200);
}
async function api(path, opts = {}) {
  // v86 reliable boot: every API call times out (default 15s) instead of
  // hanging forever on a slow/flaky connection — a hung /api/me used to
  // leave the first screen blank and a hung reels call looked "empty".
  const { timeoutMs = 15000, ...rest } = opts;
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl && timeoutMs ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  let res;
  try {
    res = await fetch(path, { credentials: "same-origin", ...rest,
      ...(ctrl && !rest.signal ? { signal: ctrl.signal } : {}),
      headers: { ...(rest.body && typeof rest.body === "string" ? { "content-type": "application/json" } : {}), ...(rest.headers || {}) } });
  } catch (e) {
    if (e && e.name === "AbortError") throw new Error("Network slow — please try again");
    throw e;
  } finally { if (timer) clearTimeout(timer); }
  let data = {}; try { data = await res.json(); } catch {}
  if (!res.ok) throw new Error(data.error || "Something went wrong");
  return data;
}
const postJson = async (path, body, method = "POST") => {
  // v92 login fix + v96 chat remove + v97 AI reply: auth/delete/
  // message-send 3 attempt, backoff, lomba timeout — D1 write slow
  // hole message abort hoye AI reply hariye jabe na (clientMsgId
  // idempotent, retry-te duplicate na).
  const isAuth = path.startsWith("/api/auth/");
  const isDelete = path.includes("/delete-chat") || path.startsWith("/api/messages/delete/");
  const isMsgSend = /^\/api\/messages\/[^/]+$/.test(path);
  const retryable = isAuth || isDelete || isMsgSend;
  const attempts = retryable ? 3 : 1;
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await api(path, { method, body: JSON.stringify(body || {}),
        ...(retryable ? { timeoutMs: 25000 } : {}) });
    } catch (e) {
      lastErr = e;
      if (!retryable || !/Server error|Failed to fetch|NetworkError|Load failed|Network slow/i.test(e.message)) throw e;
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, 900 * (i + 1)));
    }
  }
  throw lastErr;
};
/* v87 offline queue: net na thakle post/comment/message hariye jabe na —
   localStorage-e queue, online hole auto pathiye dibe. Sudhu offline
   obosthay queue hoy (request server-e pouche response harale duplicate
   hobe na). */
const QUEUE_KEY = "dnjbook-offline-queue";
const readQueue = () => { try { return JSON.parse(localStorage.getItem(QUEUE_KEY) || "[]"); } catch { return []; } };
function queueOffline(path, body, label, silent) {
  const q = readQueue(); q.push({ path, body, label, at: Date.now() });
  try { localStorage.setItem(QUEUE_KEY, JSON.stringify(q.slice(-30))); } catch {}
  if (!silent) toast("Offline — " + label + " queue-te ase, net ashle jabe");
}
let flushingQueue = false;
async function flushOfflineQueue() {
  if (flushingQueue || !navigator.onLine) return;
  const q = readQueue(); if (!q.length) return;
  flushingQueue = true;
  const left = [];
  for (const item of q) {
    try { await postJson(item.path, item.body); }
    catch { left.push(item); }
  }
  try { localStorage.setItem(QUEUE_KEY, JSON.stringify(left)); } catch {}
  flushingQueue = false;
  if (q.length > left.length) toast("✅ Offline " + (q.length - left.length) + "ta pathano hoise");
}
window.addEventListener("online", () => { flushOfflineQueue(); refreshBadges(); });
function timeAgo(ts) {
  const s = Math.max(1, (Date.now() - ts) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return Math.floor(s / 60) + "m";
  if (s < 86400) return Math.floor(s / 3600) + "h";
  if (s < 86400 * 7) return Math.floor(s / 86400) + "d";
  return new Date(ts).toLocaleDateString();
}
const photoUrl = (id) => "/api/photo/" + encodeURIComponent(id);
const aiBadge = (u, cls = "") => (u && u.isAi)
  ? ` <span class="ai-badge${cls ? " " + cls : ""}" title="AI profile — fictional, not a real person">AI</span>` : "";
function avatarHtml(user, cls = "") {
  if (user && user.avatarPhotoId) return `<span class="avatar ${cls}"><img src="${photoUrl(user.avatarPhotoId)}" alt="" loading="lazy" decoding="async"></span>`;
  if (user && user.avatarUrl) {
    const ini = esc(((user.displayName || user.username || "?").trim()[0] || "?")).toUpperCase();
    // v87: slow net-e AI avatar 300px-er bodle 120px (avatar chhotoi dekhay)
    const src = slowNet() ? user.avatarUrl.replace(/([?&])w=\d+/, "$1w=120").replace(/([?&])h=\d+/, "$1h=120") : user.avatarUrl;
    return `<span class="avatar ${cls}"><img src="${esc(src)}" alt="" loading="lazy" decoding="async" fetchpriority="low" onerror="this.remove();this.parentNode.textContent='${ini}'"></span>`;
  }
  const name = (user && (user.displayName || user.username)) || "?";
  let h = 0; for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `<span class="avatar ${cls}" style="background:hsl(${h},55%,45%)">${esc(name.trim()[0] || "?").toUpperCase()}</span>`;
}
const profileLink = (u) => `#/profile/${encodeURIComponent(u.username)}`;
const emptyState = (ic, html) => `<div class="empty"><div class="empty-ic">${icon(ic)}</div>${html}</div>`;
const pageHead = (title, sub = "") => `<div class="page-head"><span class="eyebrow">${esc(APP_NAME)}</span><h1>${title}</h1>${sub ? `<p>${sub}</p>` : ""}</div>`;
// Segmented control sliding indicator: position the pill under the active button.
function paintSeg(scope) {
  const seg = scope.querySelector(".seg"); if (!seg) return;
  const btns = [...seg.querySelectorAll("button")];
  const i = Math.max(0, btns.findIndex((b) => b.classList.contains("active")));
  seg.style.setProperty("--seg-n", btns.length);
  seg.style.setProperty("--seg-i", i);
}
const hueOf = (u) => { let h = 0; for (const c of (u.username || u.displayName || "?")) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };

/* ---------- post presentation helpers ---------- */
function linkify(text) {
  return esc(text).replace(/https?:\/\/[^\s<]+/g, (m) => {
    const trail = m.match(/[).,!?;:]+$/)?.[0] || "";
    const url = trail ? m.slice(0, -trail.length) : m;
    return `<a class="post-link" href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>${trail}`;
  });
}
const postUrl = (id) => location.origin + location.pathname + "#/post/" + encodeURIComponent(id);
function postSkeleton() {
  return `<article class="card post post-skel" aria-hidden="true">
    <div class="post-head"><span class="skel skel-ava"></span>
      <div class="who"><div class="skel" style="height:15px;width:42%"></div>
      <div class="skel" style="height:12px;width:26%;margin-top:8px"></div></div></div>
    <div class="skel" style="height:15px;width:92%;margin-top:18px"></div>
    <div class="skel" style="height:15px;width:68%;margin-top:9px"></div>
    <div class="skel skel-photo"></div>
    <div class="skel" style="height:42px;margin-top:16px;border-radius:14px"></div></article>`;
}
function profileSkeleton() {
  return `<div class="profile-hero" aria-hidden="true"><div class="cover skel-cover"></div>
    <div class="profile-card"><div class="profile-head"><span class="skel skel-profile-ava"></span>
      <div class="grow"><div class="skel" style="height:26px;width:52%"></div>
      <div class="skel" style="height:14px;width:34%;margin-top:10px"></div>
      <div class="skel" style="height:14px;width:72%;margin-top:12px"></div></div></div>
      <div class="skel" style="height:48px;margin-top:20px;border-radius:16px"></div></div></div>
    ${postSkeleton()}`;
}


// Client-side photo compression: keep sharp (max 1920px), JPEG until <=350KB,
// preserve exact aspect ratio, report final dimensions for perfect layout.
async function uploadPhoto(file, maxDim = 1920) {
  let bmp;
  try { bmp = await createImageBitmap(file, { imageOrientation: "from-image" }); }
  catch { bmp = await createImageBitmap(file); }
  let scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
  let blob = null, width = 0, height = 0;
  for (let attempt = 0; attempt < 6; attempt++) {
    width = Math.max(1, Math.round(bmp.width * scale));
    height = Math.max(1, Math.round(bmp.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bmp, 0, 0, width, height);
    const targetKB = slowNet() ? 180 : 350; // v87 slow net-e halka photo upload
    for (const q of [0.9, 0.85, 0.8, 0.72, 0.62, 0.5, 0.4]) {
      blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", q));
      if (blob && blob.size <= targetKB * 1024) break;
    }
    if (blob && blob.size <= targetKB * 1024) break;
    scale *= 0.85; // still too big: shrink a little, never distort
  }
  if (!blob || blob.size > 400 * 1024) throw new Error("Could not process that photo");
  const data = await api("/api/photos", { method: "POST", body: blob,
    headers: { "content-type": "image/jpeg", "x-photo-width": String(width), "x-photo-height": String(height) } });
  return { id: data.id, width: data.width || width, height: data.height || height };
}


/* ============================================================
   Facebook-style profile picture + cover photo system
   camera badge -> bottom-sheet menu -> cropper -> save
   ============================================================ */
async function uploadBlob(blob) {
  const data = await api("/api/photos", { method: "POST", body: blob, headers: { "content-type": "image/jpeg" } });
  return data.id;
}
function overlayRoot() {
  let root = document.getElementById("fb-overlay-root");
  if (!root) { root = document.createElement("div"); root.id = "fb-overlay-root"; document.body.appendChild(root); }
  return root;
}
function closeOverlay() {
  const root = overlayRoot();
  root.innerHTML = "";
  document.body.classList.remove("overlay-open");
}
function openOverlay(html, cls = "") {
  const root = overlayRoot();
  root.innerHTML = `<div class="fb-backdrop ${cls}" role="dialog" aria-modal="true">${html}</div>`;
  document.body.classList.add("overlay-open");
  const bd = root.firstElementChild;
  bd.addEventListener("pointerdown", (e) => { if (e.target === bd) closeOverlay(); });
  return bd;
}
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && document.getElementById("fb-overlay-root")?.innerHTML) closeOverlay();
});

// Instantly reflect new avatar/cover everywhere on screen (no reload).
function refreshPhotoUI() {
  const swap = (sel, html) => document.querySelectorAll(sel).forEach((el) => { el.outerHTML = html; });
  swap(".top-actions a .avatar", avatarHtml(me));
  swap(".side-profile .avatar", avatarHtml(me));
  swap(".composer .post-ava .avatar", avatarHtml(me));
  swap(".comment-form .avatar", avatarHtml(me, "sm"));
  swap(".story.create .story-ava", avatarHtml(me, "story-ava"));
  const heroAva = document.querySelector(".profile-ava-wrap .avatar");
  if (heroAva) heroAva.outerHTML = avatarHtml(me, "lg");
  const cover = document.querySelector(".profile-hero .cover");
  if (cover) {
    cover.classList.toggle("has-photo", !!me.coverPhotoId);
    cover.style.backgroundImage = me.coverPhotoId ? `url(${photoUrl(me.coverPhotoId)})` : "";
  }
  const ap = document.getElementById("avatar-preview");
  if (ap) ap.innerHTML = avatarHtml(me, "lg");
  const cp = document.getElementById("cover-preview");
  if (cp) cp.style.backgroundImage = me.coverPhotoId ? `url(${photoUrl(me.coverPhotoId)})` : "";
}

async function patchMyPhoto(kind, photoId) {
  const body = { displayName: me.displayName, bio: me.bio || "" };
  body[kind === "avatar" ? "avatarPhotoId" : "coverPhotoId"] = photoId;
  const d = await api("/api/me", { method: "PATCH", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
  me = { ...me, ...d.user };
  suggPromise = null;
  refreshPhotoUI();
}

/* ---------- full-screen photo viewer ---------- */
function openPhotoViewer(photoId, caption = "") {
  if (!photoId) return;
  const bd = openOverlay(`
    <figure class="photo-viewer">
      <button type="button" class="viewer-close" aria-label="Close">${icon("x")}</button>
      <div class="viewer-stage"><img src="${photoUrl(photoId)}" alt="${esc(caption)}" draggable="false"></div>
      ${caption ? `<figcaption>${esc(caption)}</figcaption>` : ""}
      <div class="viewer-hint">Double-tap or pinch to zoom</div>
    </figure>`, "viewer-backdrop");
  const img = bd.querySelector("img"), stage = bd.querySelector(".viewer-stage");
  bd.querySelector(".viewer-close").onclick = closeOverlay;
  // Pinch / wheel / double-tap zoom with pan, clamped.
  let scale = 1, tx = 0, ty = 0;
  const pointers = new Map(); let pinchDist = 0, lastTap = 0, moved = false;
  const apply = () => {
    scale = Math.min(4, Math.max(1, scale));
    if (scale === 1) { tx = 0; ty = 0; }
    img.style.transform = `translate(${tx}px,${ty}px) scale(${scale})`;
    stage.classList.toggle("zoomed", scale > 1);
  };
  stage.addEventListener("pointerdown", (e) => {
    stage.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY }); moved = false;
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
    }
  });
  stage.addEventListener("pointermove", (e) => {
    const prev = pointers.get(e.pointerId); if (!prev) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinchDist) { scale *= d / pinchDist; moved = true; apply(); }
      pinchDist = d;
    } else if (scale > 1) {
      tx += e.clientX - prev.x; ty += e.clientY - prev.y; moved = true; apply();
    }
  });
  const release = (e) => {
    pointers.delete(e.pointerId); pinchDist = 0;
    if (!moved && e.type === "pointerup") {
      const t = Date.now();
      if (t - lastTap < 320) { scale = scale > 1 ? 1 : 2; apply(); lastTap = 0; }
      else lastTap = t;
    }
  };
  stage.addEventListener("pointerup", release);
  stage.addEventListener("pointercancel", release);
  stage.addEventListener("wheel", (e) => {
    e.preventDefault(); scale *= e.deltaY < 0 ? 1.12 : 0.89; apply();
  }, { passive: false });
  img.onclick = (e) => e.stopPropagation();
}

/* ---------- confirm dialog ---------- */
function confirmSheet(title, text, confirmLabel, onConfirm) {
  const bd = openOverlay(`
    <div class="fb-sheet confirm-sheet">
      <div class="sheet-grab" aria-hidden="true"></div>
      <h3>${esc(title)}</h3><p>${esc(text)}</p>
      <div class="confirm-actions">
        <button type="button" class="btn gray" data-cancel>Cancel</button>
        <button type="button" class="btn danger-btn" data-confirm>${esc(confirmLabel)}</button>
      </div>
    </div>`);
  bd.querySelector("[data-cancel]").onclick = closeOverlay;
  const btn = bd.querySelector("[data-confirm]");
  btn.onclick = async () => {
    const done = setBusy(btn, "Removing"); if (!done) return;
    try { await onConfirm(); closeOverlay(); }
    catch (e) { toast(e.message); done(); }
  };
}

/* ---------- FB bottom-sheet menu ---------- */
function openPhotoMenu(kind) {
  const isAvatar = kind === "avatar";
  const currentId = isAvatar ? me.avatarPhotoId : me.coverPhotoId;
  const noun = isAvatar ? "profile picture" : "cover photo";
  const bd = openOverlay(`
    <div class="fb-sheet" role="menu" aria-label="${isAvatar ? "Profile picture" : "Cover photo"} options">
      <div class="sheet-grab" aria-hidden="true"></div>
      <div class="sheet-head">
        ${isAvatar ? avatarHtml(me) : `<span class="sheet-cover-thumb" ${me.coverPhotoId ? `style="background-image:url(${photoUrl(me.coverPhotoId)})"` : ""}></span>`}
        <div><h3>${isAvatar ? "Profile picture" : "Cover photo"}</h3>
        <p>${currentId ? "Change how people see you" : `Add a ${noun} so people recognize you`}</p></div>
        <button type="button" class="iconbtn sheet-close" aria-label="Close">${icon("x")}</button>
      </div>
      <div class="sheet-items">
        ${currentId ? `<button type="button" class="sheet-item" data-act="see"><span class="sheet-ic">${icon("eye")}</span><span>See ${noun}</span></button>` : ""}
        <button type="button" class="sheet-item" data-act="upload"><span class="sheet-ic grad">${icon("upload")}</span>
          <span>${currentId ? "Choose another photo" : `Upload ${noun}`}<small>Drag, zoom and crop</small></span></button>
        ${currentId ? `<button type="button" class="sheet-item danger" data-act="remove"><span class="sheet-ic">${icon("trash")}</span><span>Remove ${noun}</span></button>` : ""}
      </div>
      <input type="file" accept="image/*" hidden data-photo-file>
    </div>`);
  bd.querySelector(".sheet-close").onclick = closeOverlay;
  const fileInput = bd.querySelector("[data-photo-file]");
  fileInput.onchange = () => { if (fileInput.files[0]) openCropper(kind, fileInput.files[0]); };
  bd.querySelectorAll("[data-act]").forEach((b) => b.onclick = () => {
    if (b.dataset.act === "see") openPhotoViewer(currentId, isAvatar ? me.displayName : me.displayName + " — cover photo");
    else if (b.dataset.act === "upload") fileInput.click();
    else if (b.dataset.act === "remove") {
      confirmSheet(`Remove ${noun}?`,
        isAvatar ? "Your profile will show your initial letter instead." : "Your profile will show the default gradient cover instead.",
        "Remove", async () => {
          await patchMyPhoto(kind, null);
          toast(isAvatar ? "Profile picture removed" : "Cover photo removed");
        });
    }
  });
}

/* ---------- cropper (drag / pinch / zoom / rotate) ---------- */
async function openCropper(kind, file) {
  if (!file.type.startsWith("image/")) return toast("Please choose an image file");
  if (file.size > 15 * 1024 * 1024) return toast("Photo is too large (max 15 MB)");
  const isAvatar = kind === "avatar";
  let bmp;
  try {
    try { bmp = await createImageBitmap(file, { imageOrientation: "from-image" }); }
    catch { bmp = await createImageBitmap(file); }
  } catch { return toast("Could not open that photo"); }
  const url = URL.createObjectURL(file);
  const bd = openOverlay(`
    <div class="cropper" role="dialog" aria-label="Crop ${isAvatar ? "profile picture" : "cover photo"}">
      <div class="cropper-head">
        <button type="button" class="iconbtn" data-cancel aria-label="Cancel">${icon("x")}</button>
        <div><h3>${isAvatar ? "Profile picture" : "Cover photo"}</h3>
        <p>Drag to reposition · pinch or slide to zoom</p></div>
        <button type="button" class="iconbtn" data-rotate aria-label="Rotate photo">${icon("rotate")}</button>
      </div>
      <div class="crop-stage ${isAvatar ? "crop-avatar" : "crop-cover"}">
        <img class="crop-img" src="${url}" alt="" draggable="false">
        <div class="crop-mask" aria-hidden="true"></div>
        <div class="crop-grid" aria-hidden="true"></div>
      </div>
      <div class="crop-controls">
        <span class="crop-zoom-label">−</span>
        <input type="range" class="crop-zoom" min="1" max="4" step="0.01" value="1" aria-label="Zoom">
        <span class="crop-zoom-label">+</span>
      </div>
      <div class="crop-actions">
        <button type="button" class="btn gray" data-cancel>Cancel</button>
        <button type="button" class="btn crop-save" data-save>${icon("check")} Save ${isAvatar ? "profile picture" : "cover photo"}</button>
      </div>
    </div>`, "cropper-backdrop");

  const stage = bd.querySelector(".crop-stage");
  const img = bd.querySelector(".crop-img");
  const zoomInput = bd.querySelector(".crop-zoom");
  let imgW = bmp.width, imgH = bmp.height;
  let zoom = 1, baseScale = 1, x = 0, y = 0;

  const stageSize = () => ({ w: stage.clientWidth, h: stage.clientHeight });
  function clamp() {
    const { w, h } = stageSize();
    const s = baseScale * zoom;
    x = Math.min(0, Math.max(w - imgW * s, x));
    y = Math.min(0, Math.max(h - imgH * s, y));
  }
  function paint() {
    clamp();
    const s = baseScale * zoom;
    img.style.width = imgW * s + "px";
    img.style.height = imgH * s + "px";
    img.style.transform = `translate(${x}px, ${y}px)`;
  }
  function fit(center = true) {
    const { w, h } = stageSize();
    baseScale = Math.max(w / imgW, h / imgH);
    zoom = 1; zoomInput.value = "1";
    const s = baseScale;
    x = center ? (w - imgW * s) / 2 : x;
    y = center ? (h - imgH * s) / 2 : y;
    paint();
  }
  function setZoom(next, cx, cy) {
    const { w, h } = stageSize();
    cx = cx ?? w / 2; cy = cy ?? h / 2;
    const oldS = baseScale * zoom;
    zoom = Math.min(4, Math.max(1, next));
    const newS = baseScale * zoom;
    // keep the image point under (cx,cy) fixed
    x = cx - (cx - x) * (newS / oldS);
    y = cy - (cy - y) * (newS / oldS);
    zoomInput.value = String(zoom);
    paint();
  }
  // wait one frame so stage has its final size
  requestAnimationFrame(() => fit());

  zoomInput.addEventListener("input", () => setZoom(Number(zoomInput.value)));
  stage.addEventListener("wheel", (e) => {
    e.preventDefault();
    const r = stage.getBoundingClientRect();
    setZoom(zoom * (e.deltaY < 0 ? 1.08 : 0.92), e.clientX - r.left, e.clientY - r.top);
  }, { passive: false });

  const pointers = new Map();
  let lastPinch = 0;
  stage.addEventListener("pointerdown", (e) => {
    stage.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    stage.classList.add("dragging");
  });
  stage.addEventListener("pointermove", (e) => {
    if (!pointers.has(e.pointerId)) return;
    const prev = pointers.get(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) {
      x += e.clientX - prev.x; y += e.clientY - prev.y; paint();
    } else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const r = stage.getBoundingClientRect();
      if (lastPinch) setZoom(zoom * (dist / lastPinch), (a.x + b.x) / 2 - r.left, (a.y + b.y) / 2 - r.top);
      lastPinch = dist;
    }
  });
  const endPointer = (e) => {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) lastPinch = 0;
    if (!pointers.size) stage.classList.remove("dragging");
  };
  stage.addEventListener("pointerup", endPointer);
  stage.addEventListener("pointercancel", endPointer);

  bd.querySelector("[data-rotate]").onclick = async () => {
    const c = document.createElement("canvas");
    c.width = imgH; c.height = imgW;
    const ctx = c.getContext("2d");
    ctx.translate(c.width / 2, c.height / 2);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(bmp, -imgW / 2, -imgH / 2);
    bmp = await createImageBitmap(c);
    imgW = bmp.width; imgH = bmp.height;
    c.toBlob((blob) => { if (blob) img.src = URL.createObjectURL(blob); }, "image/jpeg", 0.92);
    fit();
  };
  bd.querySelectorAll("[data-cancel]").forEach((b) => b.onclick = () => { URL.revokeObjectURL(url); closeOverlay(); });

  const saveBtn = bd.querySelector("[data-save]");
  saveBtn.onclick = async () => {
    const done = setBusy(saveBtn, "Saving"); if (!done) return;
    try {
      const { w, h } = stageSize();
      const s = baseScale * zoom;
      const outW = isAvatar ? 800 : 1280, outH = isAvatar ? 800 : 475;
      const canvas = document.createElement("canvas");
      canvas.width = outW; canvas.height = outH;
      canvas.getContext("2d").drawImage(bmp, -x / s, -y / s, w / s, h / s, 0, 0, outW, outH);
      let blob = null;
      for (const q of [0.9, 0.82, 0.72, 0.6, 0.48]) {
        blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", q));
        if (blob && blob.size <= 300 * 1024) break;
      }
      if (!blob) throw new Error("Could not process that photo");
      const photoId = await uploadBlob(blob);
      await patchMyPhoto(kind, photoId);
      URL.revokeObjectURL(url);
      closeOverlay();
      toast(isAvatar ? "Profile picture updated ✓" : "Cover photo updated ✓");
    } catch (e) { toast(e.message); done(); }
  };
}


/* ---------- auth ---------- */
function renderAuth(mode = "login") {
  shellFor = null; currentRouteKey = "";
  window.__dnjBooted = true; if (window.__dnjBootTimer) clearTimeout(window.__dnjBootTimer);
  stopTimers();
  const signup = mode === "signup";
  $app.innerHTML = `<div class="auth-bg"></div>
  <button class="iconbtn auth-theme" data-theme-toggle aria-label="Toggle dark mode"></button>
  <div class="authwrap">
    <div class="authbrand">
      <div class="auth-hero-glow"></div>
      <img class="authlogo" src="/logo.svg" alt="${esc(APP_NAME)}">
      <h1 class="auth-headline">Your people.<br>Your moments.<br><span>One beautiful place.</span></h1>
      <p>${esc(TAGLINE)}</p>
      <div class="auth-points">
        <span>Six reactions</span><span>Real-time chat</span><span>Dark mode</span>
      </div>
    </div>
    <div class="authcard">
      <h2>${signup ? "Create your account" : "Welcome back"}</h2>
      <p class="sub">${signup ? "Join dnjbook — it takes a minute." : "Log in to continue to dnjbook."}</p>
      <form id="authform" novalidate>
        ${signup ? `<input class="field" name="displayName" placeholder="Full name" maxlength="60" required autocomplete="name">
        <input class="field" name="username" placeholder="Username (letters, numbers, dot, _)" maxlength="20" required autocomplete="username">
        <input class="field" name="email" type="email" placeholder="Email" required autocomplete="email">` :
        `<input class="field" name="identifier" placeholder="Email or username" required autocomplete="username">`}
        <div class="pwrow"><input class="field" name="password" type="password" placeholder="Password" minlength="8" required autocomplete="${signup ? "new-password" : "current-password"}"><button type="button" id="togglePw" class="pweye" aria-label="Show password">Show</button></div>
        <div id="autherror" class="autherror" hidden></div>
        <button class="btn" type="submit">${signup ? "Create new account" : "Log in"}</button>
      </form>
      <div class="switchline">${signup ? `Already have an account? <a id="switch">Log in</a>`
        : `New here? <a id="switch">Create new account</a>`}</div>
      <button type="button" class="btn gray watch-videos" id="watch-videos">${icon("play")} Watch videos — no login needed</button>
    </div></div>`;
  applyTheme(currentTheme());
  document.querySelector("[data-theme-toggle]").onclick = toggleTheme;
  const tp=document.getElementById("togglePw"); if(tp) tp.onclick=()=>{const f=document.querySelector("[name=password]"); const show=f.type==="password"; f.type=show?"text":"password"; tp.textContent=show?"Hide":"Show";};
  document.getElementById("switch").onclick = () => renderAuth(signup ? "login" : "signup");
  document.getElementById("watch-videos").onclick = () => { location.hash = "#/reels"; route(); };
  document.getElementById("authform").onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector("button"); btn.disabled = true;
    const errBox = document.getElementById("autherror"); errBox.hidden = true;
    const btnText = btn.textContent; btn.innerHTML = `<span class="spinner"></span>${signup ? "Creating account..." : "Logging in..."}`;
    const fd = Object.fromEntries(new FormData(e.target).entries());
    try {
      const data = await postJson(signup ? "/api/auth/signup" : "/api/auth/login", fd);
      me = data.user; suggPromise = null;
      location.hash = "#/"; await route(true); refreshBadges();
      toast(signup ? `Welcome to ${APP_NAME}, ${me.displayName}!` : `Welcome back, ${me.displayName}!`);
    } catch (err) { errBox.textContent = err.message; errBox.hidden = false; btn.disabled = false; btn.textContent = btnText; }
  };
}
function stopTimers() {
  if (chatTimer) { clearInterval(chatTimer); chatTimer = null; }
  if (badgeTimer) { clearInterval(badgeTimer); badgeTimer = null; }
  if (feedTimer) { clearInterval(feedTimer); feedTimer = null; }
}

/* ---------- shell: 6 tabs ---------- */
const TABS = [
  { key: "feed", label: "Home", ic: "home", go: "#/" },
  { key: "reels", label: "Reels", ic: "play", go: "#/reels" },
  { key: "friends", label: "Friends", ic: "users", go: "#/friends" },
  { key: "messages", label: "Messages", ic: "chat", go: "#/messages", badge: "messages" },
  { key: "notifications", label: "Alerts", ic: "bell", go: "#/notifications", badge: "notifications" },
  { key: "profile", label: "Profile", ic: "user", go: null },
];
function tabBadge(t) {
  if (!t.badge) return "";
  const n = t.badge === "messages" ? unreadM : unreadN;
  return `<span class="badge" data-badge="${t.badge}" ${n ? "" : "hidden"}>${n > 99 ? "99+" : n}</span>`;
}
function shell(active) {
  window.__dnjBooted = true; if (window.__dnjBootTimer) clearTimeout(window.__dnjBootTimer);
  // v103: shell already thakle sudhu active tab + badge update —
  // pura DOM rebuild na, tai click-e flash / image reload / scroll
  // jump kichui hobe na (Facebook-er moto stable).
  if (shellFor === me.id && document.getElementById("view") &&
      document.querySelector(".bottomnav")) {
    document.querySelectorAll("[data-tab]").forEach((b) =>
      b.classList.toggle("active", b.dataset.tab === active));
    updateBadges();
    return;
  }
  shellFor = me.id;
  const tabGo = (t) => t.go || profileLink(me);
  $app.innerHTML = `<div id="route-loading" class="route-loading" hidden></div>
  <header class="topbar">
    <a class="logo" href="#/" aria-label="${esc(APP_NAME)} home"><img src="/logo-mark.svg" alt=""><span>dnj<b>book</b></span></a>
    <div class="searchbox">${icon("search")}<input id="globalsearch" placeholder="Search people" aria-label="Search people"></div>
    <div class="top-actions">
      <button class="iconbtn" data-theme-toggle aria-label="Toggle dark mode"></button>
      <a href="${profileLink(me)}" title="Your profile" aria-label="Your profile">${avatarHtml(me)}</a>
    </div>
  </header>
  <div class="layout">
    <aside class="rail left"><nav class="side-panel" aria-label="Main tabs">
      <div class="side-profile" data-go="${profileLink(me)}">${avatarHtml(me)}
        <div style="min-width:0"><div class="name">${esc(me.displayName)}</div>
        <div class="meta">@${esc(me.username)}${me.isAdmin ? " · Admin" : ""}</div></div></div>
      ${TABS.map((t) => `<button class="tab ${active === t.key ? "active" : ""}" data-tab="${t.key}" data-go="${tabGo(t)}" aria-label="${t.label}">${icon(t.ic)}${t.label}${tabBadge(t)}</button>`).join("")}
      <div class="side-sep"></div>
      <button class="tab ${active === "settings" ? "active" : ""}" data-tab="settings" data-go="#/settings">${icon("settings")}Settings</button>
      ${me.isAdmin ? `<button class="tab ${active === "admin" ? "active" : ""}" data-tab="admin" data-go="#/admin">${icon("shield")}Admin panel</button>` : ""}
      <button class="tab" id="logout">${icon("logout")}Log out</button>
    </nav></aside>
    <main class="feedcol" id="view"><div class="card"><div class="skel" style="height:22px;width:45%;margin-bottom:14px"></div><div class="skel" style="height:90px"></div></div></main>
    <aside class="rail right"><div class="rail-card"><h3>People you may know</h3>
      <div id="suggestions">${emptyState("spark", "Loading…")}</div></div></aside>
  </div>
  <nav class="bottomnav" aria-label="Main tabs">
    ${TABS.map((t) => `<button data-go="${tabGo(t)}" data-tab="${t.key}" class="${active === t.key ? "active" : ""}" aria-label="${t.label}"><span class="nav-ic">${icon(t.ic)}${tabBadge(t)}</span><span class="nav-label">${t.label}</span></button>`).join("")}
  </nav>`;
  applyTheme(currentTheme());
  document.querySelector("[data-theme-toggle]").onclick = toggleTheme;
  document.querySelectorAll("[data-go]").forEach((el) => (el.onclick = () => {
    if (location.hash === el.dataset.go) window.scrollTo({ top: 0, behavior: "smooth" });
    else location.hash = el.dataset.go;
  }));
  const lo = document.getElementById("logout");
  if (lo) lo.onclick = logout;
  document.getElementById("globalsearch").onkeydown = (e) => {
    if (e.key === "Enter" && e.target.value.trim()) location.hash = "#/search/" + encodeURIComponent(e.target.value.trim());
  };
  loadSuggestions();
  scheduleAiFriendRequests();
  triggerAiActivityOnce();
  if (!badgeTimer) badgeTimer = setInterval(() => { if (!document.hidden) refreshBadges(); }, pollMs(10000, 25000));
}
async function logout() {
  try { await postJson("/api/auth/logout"); } catch {}
  me = null; suggPromise = null; shellFor = null; currentRouteKey = ""; stopTimers(); stopAiSchedulers();
  location.hash = "#/"; renderAuth("login");
}
function updateBadges() {
  document.querySelectorAll("[data-badge]").forEach((b) => {
    const n = b.dataset.badge === "messages" ? unreadM : unreadN;
    b.textContent = n > 99 ? "99+" : n;
    b.hidden = !n;
    const btn = b.closest("button");
    if (btn) btn.setAttribute("aria-label", (b.dataset.badge === "messages" ? "Messages" : "Notifications") + (n ? `, ${n} unread` : ""));
  });
  document.title = (unreadN + unreadM > 0 ? `(${unreadN + unreadM}) ` : "") + APP_NAME;
}
async function showSystemNotification(title, body, hash) {
  try {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    const opts = { body, icon: "/icons/icon-192.png", badge: "/icons/icon-192.png",
      tag: "dnjbook-" + hash, renotify: true, data: { url: "/#" + hash } };
    const reg = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration() : null;
    if (reg && reg.showNotification) await reg.showNotification(title, opts);
    else new Notification(title, opts);
  } catch {}
}
async function refreshBadges() {
  if (!me) return;
  try {
    const d = await api("/api/me?lite=1");
    const newN = d.unreadNotifications > unreadN, newM = d.unreadMessages > unreadM;
    unreadN = d.unreadNotifications; unreadM = d.unreadMessages;
    updateBadges();
    const page = location.hash.replace(/^#\/?/, "").split("/")[0];
    if (newM && page !== "chat" && page !== "messages") { toast("New message"); showSystemNotification("dnjbook", "You have a new message", "/messages"); }
    else if (newN && page !== "notifications") {
      toast("🔔 New notification");
      let body = "You have a new notification";
      try { const nd = await api("/api/notifications"); const n = nd.notifications && nd.notifications[0];
        if (n) body = n.actor.displayName + " " + ({ like: "liked your post", reaction: "reacted to your post", comment: "commented on your post", friend_request: "sent you a friend request", friend_accept: "accepted your friend request", follow: "started following you" }[n.type] || "sent you a notification");
      } catch {}
      showSystemNotification("dnjbook", body, "/notifications");
    }
    // v84 stable inbox: kokhono full route() rerender na (flash) —
    // inbox nijer list in-place refresh kore signature bodlalei.
    if (newM && page === "messages" && window.__inboxRefresh) window.__inboxRefresh();
  } catch {}
}
function fetchSuggestions() {
  if (!suggPromise) suggPromise = api("/api/users/suggestions").then((d) => d.users).catch(() => []);
  return suggPromise;
}
async function loadSuggestions() {
  const box = document.getElementById("suggestions");
  if (!box) return;
  const users = await fetchSuggestions();
  if (!document.getElementById("suggestions")) return;
  box.innerHTML = users.length ? users.map((u) => personRow(u,
      `<button class="btn small" data-sugg-add="${u.id}">Add</button>`)).join("")
    : emptyState("users", "No other people yet.<br>Invite your friends!");
  box.querySelectorAll("[data-sugg-add]").forEach((b) => b.onclick = async () => {
    const done = setBusy(b, "Sending");
    try { await postJson("/api/friends/request", { userId: b.dataset.suggAdd });
      b.textContent = "Requested"; b.disabled = true; toast("Friend request sent"); }
    catch (e) { toast(e.message); done && done(); }
  });
}
function personCard(u, actions = "") {
  return `<div class="person-card">
    <div class="person-cover" style="background:linear-gradient(120deg,hsl(${hueOf(u)},72%,52%),hsl(${(hueOf(u) + 70) % 360},78%,48%))"></div>
    <div class="person-card-body">${avatarHtml(u, "card-ava")}
      <div class="name" onclick="location.hash='${profileLink(u)}'">${esc(u.displayName)}${aiBadge(u)}</div>
      <div class="meta">@${esc(u.username)}${u.isAi ? " · AI" : ""}</div>
      <div class="person-actions">${actions}</div></div></div>`;
}
async function openFollowList(u, kind) {
  let offset = 0; const limit = 30;
  const wrap = document.createElement("div"); wrap.className = "fb-backdrop";
  const title = kind === "followers" ? "Followers" : kind === "friends" ? "Friends" : "Following";
  wrap.innerHTML = `<div class="fb-sheet" role="dialog" aria-label="${kind}"><div class="sheet-head"><h3>${title}</h3><p data-total>Loading…</p></div><div data-list></div><div data-sentinel class="feed-sentinel" aria-hidden="true"></div><button type="button" class="btn ghost" data-close>Close</button></div>`;
  document.body.appendChild(wrap);
  const close = () => wrap.remove();
  wrap.querySelector("[data-close]").onclick = close;
  wrap.onclick = (e) => { if (e.target === wrap) close(); };
  let loading = false, done = false;
  const load = async () => {
    if (loading || done) return;
    loading = true;
    try {
      const d = await api(`/api/users/${encodeURIComponent(u.username)}/${kind}?limit=${limit}&offset=${offset}`);
      wrap.querySelector("[data-total]").textContent = `${fmtCount(d.total)} ${kind}`;
      wrap.querySelector("[data-list]").insertAdjacentHTML("beforeend",
        d.users.length ? d.users.map((x) => personRow(x)).join("") : (offset ? "" : emptyState("users", "No one yet.")));
      offset += d.users.length;
      done = offset >= d.total || !d.users.length;
    } finally { loading = false; }
  };
  // v103: sheet scroll-e auto load, Load more button nai.
  const sheet = wrap.querySelector(".fb-sheet");
  const obs = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) load().catch(() => {});
  }, { root: sheet, rootMargin: "400px 0px" });
  obs.observe(wrap.querySelector("[data-sentinel]"));
  const origClose = close;
  wrap.querySelector("[data-close]").onclick = () => { obs.disconnect(); origClose(); };
  try { await load(); } catch (e) { toast(e.message); }
}
function personRow(u, actions = "") {
  return `<div class="person"><span class="ava-wrap">${avatarHtml(u)}${u.online ? '<span class="online-dot" aria-label="Active now"></span>' : ""}</span><div class="who">
    <div class="name" onclick="location.hash='${profileLink(u)}'">${esc(u.displayName)}${aiBadge(u)}</div>
    <div class="meta">@${esc(u.username)}${u.online ? " · Active now" : u.isAi ? " · AI" : ""}</div></div>${actions}</div>`;
}

/* ---------- posts ---------- */
// Perfect post-photo framing: exact aspect-ratio box (no layout shift, no crop,
// no distortion). Tall portraits cap height and sit on a blurred fill.
function postPhotoHtml(p) {
  const w = p.photoWidth, h = p.photoHeight, hasDims = !!(w && h);
  const ratio = hasDims ? w / h : 4 / 3;
  const kind = ratio < 0.85 ? "portrait" : ratio > 1.9 ? "panorama" : ratio > 1.15 ? "landscape" : "square";
  const style = `--ar:${hasDims ? `${w} / ${h}` : "4 / 3"};--photo:url('${photoUrl(p.photoId)}')`;
  return `<div class="post-photo-wrap ${kind}" style="${style}" data-has-dims="${hasDims ? 1 : 0}"
      data-act="photo-view" data-photo-id="${p.photoId}" role="button" tabindex="0" aria-label="View photo full screen">
    <img class="post-photo" src="${photoUrl(p.photoId)}" alt="Post photo" loading="lazy" decoding="async" fetchpriority="low"
      ${hasDims ? `width="${w}" height="${h}"` : ""}></div>`;
}
document.addEventListener("load", (e) => {
  const img = e.target;
  if (!img.classList || !img.classList.contains("post-photo")) return;
  img.classList.add("loaded");
  const wrap = img.closest(".post-photo-wrap");
  // Old posts without stored dimensions: adopt the real ratio on load.
  if (wrap && wrap.dataset.hasDims !== "1" && img.naturalWidth && img.naturalHeight) {
    wrap.style.setProperty("--ar", `${img.naturalWidth} / ${img.naturalHeight}`);
    const r = img.naturalWidth / img.naturalHeight;
    wrap.className = "post-photo-wrap " + (r < 0.85 ? "portrait" : r > 1.9 ? "panorama" : r > 1.15 ? "landscape" : "square");
  }
}, true);

function postCard(p) {
  const mine = me && p.author.id === me.id;
  const counts = p.reactions || { like: p.likeCount || 0, love: 0, haha: 0, wow: 0, sad: 0, angry: 0 };
  const total = p.reactionCount ?? p.likeCount ?? 0;
  const my = p.myReaction || (p.likedByMe ? "like" : null);
  const body = (p.body || "").trim();
  // v101 status post: text-only hole boro rongin box na — clean plain
  // status text (chhoto status ektu boro, lomba status normal size).
  const textPost = !!(body && !p.photoId && !p.photoUrl);
  const statusSize = body.length <= 80 ? " status-short" : "";
  const menuItems = (mine || me.isAdmin)
    ? `<button type="button" role="menuitem" data-act="copy-link">${icon("link")}<span>Copy link</span></button>
       <button type="button" role="menuitem" class="danger-item" data-act="delete-post">${icon("trash")}<span>Delete post</span></button>`
    : `<button type="button" role="menuitem" data-act="copy-link">${icon("link")}<span>Copy link</span></button>`;
  return `<article class="card post${textPost ? " text-post" : ""}" data-post="${p.id}" data-my-reaction="${my || ""}" data-reactions='${JSON.stringify(counts)}'>
    <div class="post-head">
      <span class="post-ava" onclick="location.hash='${profileLink(p.author)}'">${avatarHtml(p.author)}</span>
      <div class="who"><div class="name" onclick="location.hash='${profileLink(p.author)}'">${esc(p.author.displayName)}${aiBadge(p.author)}</div>
      <div class="meta"><span>${timeAgo(p.createdAt)}</span><span aria-hidden="true">·</span>${icon("globe")}<span>Public</span></div></div>
      <div class="post-menu-wrap">
        <button type="button" class="iconbtn subtle post-menu-btn" data-act="post-menu" aria-haspopup="menu" aria-expanded="false" aria-label="Post options">${icon("dots")}</button>
        <div class="post-menu" role="menu" aria-label="Post options" hidden>${menuItems}</div>
      </div>
    </div>
    ${body ? `<div class="post-body${textPost ? " post-status" + statusSize : ""}">${linkify(body)}</div>` : ""}
    ${p.photoId ? postPhotoHtml(p) : p.photoUrl ? `<div class="post-photo-wrap square ai-post-photo"><img class="post-photo loaded" src="${esc(p.photoUrl)}" alt="Post photo" loading="lazy" decoding="async" fetchpriority="low" onerror="this.closest('.ai-post-photo').remove()"></div>` : ""}
    <div class="post-stats">
      <span class="stats-left" data-reactstats>${reactionStatsHtml(counts, total)}</span>
      <button type="button" class="stats-comments" data-act="comments" data-commentcount>${p.commentCount ? `${fmtCount(p.commentCount)} comment${p.commentCount > 1 ? "s" : ""}` : ""}</button>
    </div>
    <div class="post-actions">
      <div class="react-wrap">
        <div class="react-picker" role="menu" aria-label="Choose a reaction" hidden>
          ${REACTIONS.map((r, i) => `<button type="button" class="react-opt" style="--i:${i}" data-react="${r.type}" role="menuitem" aria-label="${r.label}"><span class="react-opt-emoji">${r.emoji}</span><span class="react-tip">${r.label}</span></button>`).join("")}
        </div>
        <button type="button" data-act="react" class="react-btn ${my ? "reacted r-" + my : ""}" aria-haspopup="menu" aria-label="React. Hold or hover for more reactions">${reactButtonHtml(my)}</button>
      </div>
      <button type="button" data-act="comments" aria-label="Comment">${icon("comment")}<span>Comment</span></button>
    </div>
    <section class="post-comments" aria-label="Comments">
      <div class="comment-list" hidden></div>
      <form class="comment-form">${avatarHtml(me, "sm")}
        <span class="comment-input-wrap">
          <input placeholder="Write a comment…" maxlength="2000" autocomplete="off" aria-label="Write a comment">
          <button class="comment-send" type="submit" aria-label="Send comment" hidden>${icon("send")}</button>
        </span>
      </form>
    </section>
  </article>`;
}
function closePostMenus(except) {
  document.querySelectorAll(".post-menu-wrap").forEach((w) => {
    if (w === except) return;
    const menu = w.querySelector(".post-menu");
    const btn = w.querySelector(".post-menu-btn");
    if (menu) { menu.classList.remove("open"); menu.hidden = true; }
    if (btn) btn.setAttribute("aria-expanded", "false");
  });
}
function paintReaction(card, my, counts) {
  const total = REACTIONS.reduce((n, r) => n + (counts[r.type] || 0), 0);
  card.dataset.myReaction = my || "";
  card.dataset.reactions = JSON.stringify(counts);
  card.querySelector("[data-reactstats]").innerHTML = reactionStatsHtml(counts, total);
  const btn = card.querySelector(".react-btn");
  btn.className = "react-btn" + (my ? " reacted r-" + my : "");
  btn.innerHTML = reactButtonHtml(my);
}
async function applyReaction(card, next) {
  const postId = card.dataset.post;
  const prevMy = card.dataset.myReaction || null;
  const prevCounts = JSON.parse(card.dataset.reactions || "{}");
  if (prevMy === next) next = null;
  const counts = { ...prevCounts };
  if (prevMy) counts[prevMy] = Math.max(0, (counts[prevMy] || 0) - 1);
  if (next) counts[next] = (counts[next] || 0) + 1;
  paintReaction(card, next, counts); // optimistic, instant
  closePickers();
  const seq = (card._reactSeq = (card._reactSeq || 0) + 1);
  try {
    const d = await postJson(`/api/posts/${postId}/react`, { type: next });
    if (seq === card._reactSeq && document.body.contains(card)) paintReaction(card, d.myReaction, d.reactions);
  } catch (err) {
    if (seq === card._reactSeq && document.body.contains(card)) paintReaction(card, prevMy, prevCounts); // rollback
    toast(err.message);
  }
}
/* Reaction picker: hover (desktop) / long-press (mobile), clamped on screen */
let pickerTimer = null, pickerCloseTimer = null, suppressReactClick = false;
function openPicker(wrap) {
  closePickers(wrap);
  const picker = wrap.querySelector(".react-picker");
  picker.hidden = false;
  requestAnimationFrame(() => {
    picker.classList.add("open");
    const r = picker.getBoundingClientRect();
    const shift = r.left < 8 ? 8 - r.left : r.right > innerWidth - 8 ? innerWidth - 8 - r.right : 0;
    picker.style.transform = `translateX(calc(-50% + ${shift}px))`;
  });
}
function closePickers(except) {
  document.querySelectorAll(".react-wrap").forEach((w) => {
    if (w === except) return;
    const picker = w.querySelector(".react-picker");
    picker.classList.remove("open"); picker.hidden = true; picker.style.transform = "";
  });
}
document.addEventListener("pointerover", (e) => {
  const wrap = e.target.closest(".react-wrap");
  if (wrap && matchMedia("(hover:hover)").matches) {
    clearTimeout(pickerTimer); clearTimeout(pickerCloseTimer);
    pickerTimer = setTimeout(() => openPicker(wrap), 350);
  }
});
document.addEventListener("pointerout", (e) => {
  const wrap = e.target.closest(".react-wrap");
  if (wrap && !wrap.contains(e.relatedTarget)) {
    clearTimeout(pickerTimer); clearTimeout(pickerCloseTimer);
    pickerCloseTimer = setTimeout(() => closePickers(), 450);
  }
});
let pressTimer = null;
document.addEventListener("pointerdown", (e) => {
  // Ripple on main buttons
  const rb = e.target.closest(".btn,.tab,.seg button,.bottomnav button,.iconbtn,.sendbtn");
  if (rb && !rb.disabled) {
    const rect = rb.getBoundingClientRect(), rip = document.createElement("span");
    rip.className = "ripple";
    const size = Math.max(rect.width, rect.height);
    rip.style.cssText = `width:${size}px;height:${size}px;left:${e.clientX - rect.left - size / 2}px;top:${e.clientY - rect.top - size / 2}px`;
    rb.appendChild(rip); setTimeout(() => rip.remove(), 600);
  }
  const btn = e.target.closest(".react-btn");
  if (!btn) return;
  pressTimer = setTimeout(() => {
    suppressReactClick = true;
    openPicker(btn.closest(".react-wrap"));
    if (navigator.vibrate) navigator.vibrate(10);
  }, 450);
});
["pointerup", "pointercancel", "pointermove"].forEach((ev) =>
  document.addEventListener(ev, () => clearTimeout(pressTimer), { passive: true }));
document.addEventListener("scroll", () => { closePickers(); closePostMenus(); }, { passive: true, capture: true });
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { closePickers(); closePostMenus(); }
  if ((e.key === "Enter" || e.key === " ") && e.target.classList?.contains("post-photo-wrap")) {
    e.preventDefault(); openPhotoViewer(e.target.dataset.photoId, "Post photo");
  }
});

function composerHtml(extraClass = "") {
  return `<div class="card composer ${extraClass}">
    <div class="composer-top"><span class="post-ava">${avatarHtml(me)}</span>
      <textarea id="composer-text" placeholder="What's on your mind, ${esc(me.displayName.split(" ")[0])}?" maxlength="5000" rows="1" aria-label="Write a post"></textarea></div>
    <div class="composer-preview-wrap post-photo-wrap" id="composer-preview-wrap" hidden>
      <img class="preview post-photo loaded" id="composer-preview" alt="Selected photo preview">
      <button type="button" class="preview-change" id="composer-preview-change">Change</button>
      <button type="button" class="preview-remove" id="composer-preview-remove" aria-label="Remove photo">✕</button>
    </div>
    <div class="composer-actions">
      <button type="button" class="btn ghost composer-photo-btn" id="composer-photo-btn">${icon("image")}<span>Photo</span></button>
      <button type="button" class="btn ghost composer-video-btn" id="composer-video-btn">${icon("play")}<span>Video</span></button>
      <input type="file" id="composer-photo" accept="image/*" hidden>
      <span class="composer-count" id="composer-count" aria-hidden="true"></span>
      <button type="button" class="btn composer-post-btn" id="composer-post" disabled>Post</button>
    </div></div>`;
}
function wireComposer(onPosted) {
  let photoId = null, photoDims = null, previewUrl = null;
  const text = document.getElementById("composer-text");
  const postBtn = document.getElementById("composer-post");
  const count = document.getElementById("composer-count");
  const fileInput = document.getElementById("composer-photo");
  const previewWrap = document.getElementById("composer-preview-wrap");
  const preview = document.getElementById("composer-preview");
  const sync = () => {
    text.style.height = "auto";
    text.style.height = Math.min(220, Math.max(52, text.scrollHeight)) + "px";
    text.classList.toggle("has-text", !!text.value.trim());
    postBtn.disabled = !text.value.trim() && !photoId;
    const n = text.value.length;
    count.textContent = n > 400 ? `${n} / 5000` : "";
  };
  text.addEventListener("input", sync); sync();
  document.getElementById("composer-photo-btn").onclick = () => fileInput.click();
  document.getElementById("composer-video-btn").onclick = () => openUploadReel();
  const clearPhoto = () => {
    photoId = null; photoDims = null; fileInput.value = "";
    previewWrap.hidden = true;
    previewWrap.className = "composer-preview-wrap post-photo-wrap";
    previewWrap.style.removeProperty("--ar");
    previewWrap.style.removeProperty("--photo");
    preview.onload = null;
    preview.removeAttribute("src");
    if (previewUrl) { URL.revokeObjectURL(previewUrl); previewUrl = null; }
    sync();
  };
  clearPhoto(); // never restore a stale preview after reload / bfcache
  document.getElementById("composer-preview-remove").onclick = clearPhoto;
  document.getElementById("composer-preview-change").onclick = () => fileInput.click();
  fileInput.onchange = async () => {
    const file = fileInput.files[0]; if (!file) return;
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = URL.createObjectURL(file);
    preview.onload = () => {
      // Preview uses the exact final post framing (same aspect box + cap).
      if (preview.naturalWidth && preview.naturalHeight) {
        previewWrap.style.setProperty("--ar", `${preview.naturalWidth} / ${preview.naturalHeight}`);
        previewWrap.style.setProperty("--photo", `url('${previewUrl}')`);
        const r = preview.naturalWidth / preview.naturalHeight;
        previewWrap.className = "composer-preview-wrap post-photo-wrap " +
          (r < 0.85 ? "portrait" : r > 1.9 ? "panorama" : r > 1.15 ? "landscape" : "square");
      }
    };
    preview.src = previewUrl; previewWrap.hidden = false;
    const done = setBusy(document.getElementById("composer-photo-btn"), "Uploading");
    try {
      const up = await uploadPhoto(file);
      photoId = up.id; photoDims = { width: up.width, height: up.height };
      previewWrap.style.setProperty("--ar", `${up.width} / ${up.height}`);
      toast("Photo ready");
    } catch (e) { toast(e.message); clearPhoto(); }
    finally { done && done(); sync(); }
  };
  postBtn.onclick = async () => {
    const body = text.value.trim();
    if (!body && !photoId) return toast("Write something or add a photo");
    if (!navigator.onLine && !photoId) { // v87 offline queue (text post)
      queueOffline("/api/posts", { body }, "post");
      text.value = ""; sync(); return;
    }
    const done = setBusy(postBtn, "Posting");
    if (!done) return;
    try {
      const { post } = await postJson("/api/posts", { body, photoId,
        photoWidth: photoDims?.width, photoHeight: photoDims?.height });
      text.value = ""; clearPhoto();
      onPosted(post);
    } catch (err) { toast(err.message); }
    done(); sync();
  };
}

/* ---------- post actions + comments (delegated, works for every card) ---------- */
function bumpCommentCount(card, delta) {
  const cc = card.querySelector("[data-commentcount]");
  const n = Math.max(0, (parseInt(cc.textContent) || 0) + delta);
  cc.textContent = n ? `${fmtCount(n)} comment${n > 1 ? "s" : ""}` : "";
  return n;
}
async function openComments(card, postId, focus = true) {
  const list = card.querySelector(".comment-list");
  list.hidden = false;
  list.classList.add("open");
  if (!list.dataset.loaded) { list.dataset.loaded = "1"; await loadComments(card, postId); }
  if (focus) card.querySelector(".comment-form input")?.focus({ preventScroll: true });
}
document.addEventListener("click", async (e) => {
  // v70 comment threading: Reply button + view-replies toggle.
  const replyBtn = e.target.closest("[data-reply-to]");
  if (replyBtn) {
    if (!me) { promptLogin(); return; }
    const card = replyBtn.closest("[data-post]"); if (!card) return;
    const form = card.querySelector(".comment-form");
    form.dataset.parentId = replyBtn.dataset.replyTo;
    const input = form.querySelector("input");
    input.placeholder = `Reply to ${replyBtn.dataset.replyName || "comment"}…`;
    card.querySelector(".comment-list").hidden = false;
    input.focus({ preventScroll: true });
    return;
  }
  const toggleBtn = e.target.closest("[data-toggle-replies]");
  if (toggleBtn) {
    const wrap = toggleBtn.closest(".comment-thread");
    const extra = wrap && wrap.querySelector(".comment-replies-extra");
    if (extra) {
      const open = extra.hidden;
      extra.hidden = !open;
      toggleBtn.textContent = open ? "Hide replies" : toggleBtn.dataset.label;
    }
    return;
  }
  const btn = e.target.closest("[data-act],[data-react]");
  if (!btn) { closePickers(); closePostMenus(); return; }
  if (!me) return;
  const card = btn.closest("[data-post]"); if (!card) return;
  const postId = card.dataset.post;
  const act = btn.dataset.act;
  if (act !== "post-menu") closePostMenus();
  try {
    if (btn.dataset.react) {
      await applyReaction(card, btn.dataset.react);
    } else if (act === "post-menu") {
      const wrap = btn.closest(".post-menu-wrap");
      const menu = wrap.querySelector(".post-menu");
      const willOpen = menu.hidden;
      closePostMenus();
      if (willOpen) {
        menu.hidden = false;
        requestAnimationFrame(() => menu.classList.add("open"));
        btn.setAttribute("aria-expanded", "true");
      }
    } else if (act === "react") {
      if (suppressReactClick) { suppressReactClick = false; return; }
      await applyReaction(card, "like");
    } else if (act === "delete-post") {
      if (!confirm("Delete this post?")) return;
      btn.disabled = true;
      await api(`/api/posts/${postId}`, { method: "DELETE" });
      card.classList.add("post-removing");
      setTimeout(() => card.remove(), 260);
      toast("Post deleted");
    } else if (act === "copy-link") {
      try { await navigator.clipboard.writeText(postUrl(postId)); toast("Post link copied"); }
      catch { toast(postUrl(postId)); }
    } else if (act === "photo-view") {
      openPhotoViewer(btn.dataset.photoId, "Post photo");
    } else if (act === "comments") {
      const list = card.querySelector(".comment-list");
      if (list.hidden) await openComments(card, postId);
      else card.querySelector(".comment-form input")?.focus({ preventScroll: true });
    }
  } catch (err) { toast(err.message); }
});
document.addEventListener("input", (e) => {
  if (!e.target.matches(".comment-form input")) return;
  const send = e.target.closest(".comment-form").querySelector(".comment-send");
  send.hidden = !e.target.value.trim();
});
document.addEventListener("submit", async (e) => {
  const form = e.target.closest(".comment-form");
  if (!form) return;
  e.preventDefault();
  const card = form.closest("[data-post]"); if (!card || !me) return;
  const postId = card.dataset.post;
  const input = form.querySelector("input");
  const body = input.value.trim(); if (!body) return;
  const send = form.querySelector(".comment-send");
  if (send.disabled) return;
  send.disabled = true;
  const list = card.querySelector(".comment-list");
  list.hidden = false; list.classList.add("open");
  if (!list.dataset.loaded) await loadComments(card, postId);
  list.querySelector(".comment-empty")?.remove();
  const parentId = form.dataset.parentId || null;
  const temp = document.createElement("div");
  temp.innerHTML = commentHtml({ id: "tmp", body, createdAt: Date.now(), parentId,
    author: { id: me.id, username: me.username, displayName: me.displayName, avatarPhotoId: me.avatarPhotoId } }, true);
  const tempEl = temp.firstElementChild;
  const thread = parentId && list.querySelector(`[data-thread="${parentId}"] .comment-replies`);
  if (thread) { thread.hidden = false; thread.appendChild(tempEl); }
  else list.appendChild(tempEl);
  bumpCommentCount(card, 1);
  input.value = ""; send.hidden = true;
  delete form.dataset.parentId; input.placeholder = "Write a comment…";
  if (!navigator.onLine) { // v87 offline queue (comment)
    queueOffline(`/api/posts/${postId}/comments`, { body, parentId }, "comment");
    tempEl.querySelector(".ctime").textContent = "Offline queue";
    send.disabled = false; return;
  }
  try {
    const { comment } = await postJson(`/api/posts/${postId}/comments`, { body, parentId });
    const real = document.createElement("div");
    real.innerHTML = commentHtml(comment);
    tempEl.replaceWith(real.firstElementChild);
  } catch (err) {
    tempEl.remove(); bumpCommentCount(card, -1);
    input.value = body; send.hidden = false;
    toast(err.message);
  } finally { send.disabled = false; }
});
async function loadComments(card, postId) {
  const list = card.querySelector(".comment-list");
  list.innerHTML = `<div class="comment comment-skel" aria-hidden="true"><span class="skel skel-ava sm"></span>
    <div class="skel" style="height:44px;flex:1;border-radius:18px"></div></div>`;
  try {
    const { comments } = await api(`/api/posts/${postId}/comments`);
    list.innerHTML = comments.length ? renderCommentThreads(comments)
      : `<div class="comment-empty">No comments yet. Start the conversation</div>`;
  } catch (err) {
    list.innerHTML = `<div class="comment-empty">${esc(err.message)}</div>`;
    delete list.dataset.loaded;
  }
}
const commentHtml = (c, sending = false, opts = {}) => `<div class="comment${sending ? " sending" : ""}${c.parentId ? " is-reply" : ""}" data-comment="${esc(c.id)}">
  <span class="post-ava sm" onclick="location.hash='${profileLink(c.author)}'">${avatarHtml(c.author, "sm")}</span>
  <div class="bubble"><div class="comment-top"><span class="cname" onclick="location.hash='${profileLink(c.author)}'">${esc(c.author.displayName)}${aiBadge(c.author)}</span>
  <span class="ctime">${sending ? "Sending…" : timeAgo(c.createdAt)}</span></div>
  <div class="ctext">${linkify(c.body)}</div>
  ${opts.reply === false || sending ? "" : `<div class="comment-actions"><button type="button" class="comment-reply-btn" data-reply-to="${esc(c.parentId || c.id)}" data-reply-name="${esc(c.author.displayName)}">Reply</button></div>`}
  </div></div>`;
// v70 nested threads: top-level comments with indented replies;
// many-reply threads show first 3 + "View N more replies" toggle.
function renderCommentThreads(comments) {
  const repliesByParent = new Map();
  for (const c of comments) if (c.parentId) {
    if (!repliesByParent.has(c.parentId)) repliesByParent.set(c.parentId, []);
    repliesByParent.get(c.parentId).push(c);
  }
  return comments.filter((c) => !c.parentId).map((c) => {
    const replies = repliesByParent.get(c.id) || [];
    const shown = replies.slice(0, 3), extra = replies.slice(3);
    return `<div class="comment-thread" data-thread="${esc(c.id)}">${commentHtml(c)}
      <div class="comment-replies"${replies.length ? "" : " hidden"}>
        ${shown.map((r) => commentHtml(r)).join("")}
        ${extra.length ? `<div class="comment-replies-extra" hidden>${extra.map((r) => commentHtml(r)).join("")}</div>
        <button type="button" class="view-replies-btn" data-toggle-replies data-label="View ${extra.length} more repl${extra.length === 1 ? "y" : "ies"}">View ${extra.length} more repl${extra.length === 1 ? "y" : "ies"}</button>` : ""}
      </div></div>`;
  }).join("");
}


/* ============================================================
   Reels — external official embeds, creator credit, zero storage.
   Our UI never names/links/promotes the source platform; the official
   player is shown intact (no overlay/crop over its own branding).
   Only the active/nearby reel loads its player; others unload.
   ============================================================ */
let reelsObserver = null, reelsCursor = null, reelsLoadingMore = false, reelsPreloadTimer = null, reelsPreloadTimers = [], reelsSeed = "";
// Freshness: every account + guest shares one global pool. Track the
// server total; poll lightly so newly added videos reach everyone
// without a manual refresh.
let knownReelsTotal = null, lastReelsFreshCheck = 0, reelsFreshTimer = null;
function noteReelsTotal(d) {
  if (d && typeof d.total === "number") { knownReelsTotal = d.total; lastReelsFreshCheck = Date.now(); }
}
function showNewVideosPill(newCount) {
  const pill = document.getElementById("new-videos-pill");
  if (pill) {
    pill.textContent = `${newCount} new video${newCount === 1 ? "" : "s"} — tap to watch`;
    pill.hidden = false;
    pill.onclick = () => route(true); // fresh shuffle incl. the new videos
  } else toast("New videos added");
}
async function checkForNewReels() {
  if (document.hidden) return;
  const page = location.hash.replace(/^#\/?/, "").split("/")[0] || "feed";
  if (page !== "feed" && page !== "reels" && page !== "") return;
  if (Date.now() - lastReelsFreshCheck < 30000) return; // throttle 30s
  lastReelsFreshCheck = Date.now();
  try {
    const d = await api("/api/reels?limit=1");
    if (typeof d.total !== "number") return;
    if (knownReelsTotal === null) { knownReelsTotal = d.total; return; }
    if (d.total > knownReelsTotal) {
      const newCount = d.total - knownReelsTotal;
      if (page === "reels") showNewVideosPill(newCount);
      else { toast(`${newCount} new video${newCount === 1 ? "" : "s"} added`); loadHomeReels(); }
    }
    if (page !== "reels") knownReelsTotal = d.total;
  } catch {}
}
function startReelsFreshness() {
  if (reelsFreshTimer) return;
  reelsFreshTimer = setInterval(checkForNewReels, pollMs(45000, 90000));
}
let pendingReelId = null, homeReels = [], homeReelsState = "idle", homeReelObserver = null, homeInlineIdx = 0;
const countedReelViews = new Set();
function countReelView(id) {
  if (!id || countedReelViews.has(id)) return;
  countedReelViews.add(id);
  postJson(`/api/reels/${id}/view`, {}).catch(() => {});
}
function openReel(id) {
  pendingReelId = id || null;
  if (location.hash.startsWith("#/reels")) route(true); else location.hash = "#/reels";
}
const fmtCount = (n) => n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M"
  : n >= 1e3 ? (n / 1e3).toFixed(1).replace(/\.0$/, "") + "K" : String(n || 0);
// Sound: preference persists; autoplay always starts muted until the first
// sound tap in this session (browser policy), then sound stays on.
let reelsMuted = true, reelsSoundUnlocked = false;
try { reelsMuted = localStorage.getItem("dnjbook-reels-muted") !== "0"; } catch {}
const reelsEffectiveMuted = () => reelsMuted || !reelsSoundUnlocked;
// v117 reels: catalog clip-er nijer sound-i bajbe; background music
// EKTA shared DOM audio element-e baje (story music-er moto unlock
// thake). Sound on + active catalog reel holei baje; mute/scroll/
// hidden/route-leave-e sathe sathe bondho — ekbare ekta sound.
let reelMusicAudio = null, reelMusicToken = 0;
function getReelMusicAudio() {
  if (!reelMusicAudio) {
    reelMusicAudio = document.createElement("audio");
    reelMusicAudio.id = "dnj-reel-music";
    reelMusicAudio.preload = "auto"; reelMusicAudio.loop = true;
    reelMusicAudio.setAttribute("playsinline", "");
    reelMusicAudio.hidden = true;
    document.body.appendChild(reelMusicAudio);
  }
  return reelMusicAudio;
}
function stopReelMusic() {
  reelMusicToken++;
  if (reelMusicAudio) { try { reelMusicAudio.pause(); } catch {} }
}
async function startReelMusic(card) {
  if (!card || !card.dataset.music || reelsEffectiveMuted() ||
      !card.classList.contains("active") || document.hidden) { stopReelMusic(); return false; }
  const a = getReelMusicAudio();
  const token = ++reelMusicToken;
  a.loop = true; a.muted = false; a.volume = 0.85;
  const attempt = async (url) => {
    if (!url || token !== reelMusicToken) return false;
    if (a.dataset.src !== url) {
      a.dataset.src = url;
      a.src = new URL(url, location.href).href;
      try { a.load(); } catch {}
    }
    let timer = null;
    const played = await Promise.race([
      a.play().then(() => true).catch(() => false),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), 2200); }),
    ]);
    clearTimeout(timer);
    if (!played || token !== reelMusicToken) return false;
    await new Promise((resolve) => setTimeout(resolve, 250));
    return token === reelMusicToken && !a.paused && a.readyState >= 2;
  };
  if (await attempt(card.dataset.music)) return true;
  if (token !== reelMusicToken) return false;
  if (card.dataset.musicDirect && await attempt(card.dataset.musicDirect)) return true;
  if (token !== reelMusicToken) return false;
  return attempt(card.dataset.music + "?v=124");
}
const reelUrl = () => location.origin + location.pathname + "#/reels";
function creatorAvatarHtml(r) {
  if (r.creatorAvatarUrl)
    return `<span class="avatar reel-creator-ava"><img src="${esc(r.creatorAvatarUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()"></span>`;
  let h = 0; for (const c of r.creatorName) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `<span class="avatar reel-creator-ava" style="background:hsl(${h},55%,45%)">${esc(r.creatorName.trim()[0] || "?").toUpperCase()}</span>`;
}
function reelPosterUrl(embedUrl) {
  // Instant poster hotlink, zero storage: thumbnail derived client-side.
  try {
    const u = new URL(embedUrl);
    if (u.hostname === "archive.org") {
      const id = u.pathname.split("/").filter(Boolean).pop();
      if (id) return `https://archive.org/services/img/${encodeURIComponent(id)}`;
    }
    if (u.hostname.includes("youtube")) {
      const id = u.pathname.split("/").filter(Boolean).pop();
      if (/^[A-Za-z0-9_-]{11}$/.test(id || ""))
        return `https://i.ytimg.com/vi/${id}/oardefault.jpg`; // v122: vertical poster, full screen
    }
  } catch {}
  return "";
}

// v123 play slow fix: connection/poster age thekei warm, player
// low quality-te start (buffer kom), play confirm hole quality
// aste aste bare. Official player intact, overlay/crop nai.
const warmedReelOrigins = new Set();
function warmReelOrigins(items) {
  for (const item of items || []) {
    const urls = [item && (item.embedUrl || item.dataset?.embed),
      item && reelPosterUrl(item.embedUrl || item.dataset?.embed || "")];
    for (const raw of urls) {
      try {
        const origin = new URL(raw).origin;
        if (!origin || origin === location.origin || warmedReelOrigins.has(origin)) continue;
        warmedReelOrigins.add(origin);
        const link = document.createElement("link");
        link.rel = "preconnect"; link.href = origin;
        document.head.appendChild(link);
      } catch {}
    }
  }
}
function reelStartQuality() {
  const c = netConn();
  // small=240p, medium=360p: first frame/buffer fast. Slow net-e
  // aro halka; fast net-eo high quality diye start na.
  return slowNet() || (c.downlink && c.downlink < 1.5) ? "small" : "medium";
}
function applyReelStartQuality(card, force = false) {
  if (!card || reelPlayerKind(card.dataset.embed) !== "yt" ||
      !card.querySelector("iframe")) return;
  if (card.dataset.startQuality && !force) return;
  card.dataset.startQuality = reelStartQuality();
  const q = card.dataset.startQuality;
  postToPlayer(card, JSON.stringify({ event: "command",
    func: "setPlaybackQualityRange", args: [q, "hd720"] }));
  postToPlayer(card, JSON.stringify({ event: "command",
    func: "setPlaybackQuality", args: [q] }));
}
function scheduleReelQualityUpgrade(card) {
  if (!card || slowNet() || card.dataset.qualityUpgradeScheduled) return;
  card.dataset.qualityUpgradeScheduled = "1";
  setTimeout(() => {
    if (!card.classList.contains("active") || document.hidden ||
        !card.dataset.playing || card.dataset.pausedByTap) return;
    // Play stable hole 480p-te uthbe; start-er buffer-e badha na.
    postToPlayer(card, JSON.stringify({ event: "command",
      func: "setPlaybackQualityRange", args: ["large", "hd720"] }));
    postToPlayer(card, JSON.stringify({ event: "command",
      func: "setPlaybackQuality", args: ["large"] }));
  }, 6000);
}
function warmReelPosters(cards, idx) {
  // Samner 8ta + ager 1ta poster age thekei cache-e: scroll korlei
  // full-screen poster instant, black/blank frame na. Priority low,
  // tai active video-r bandwidth khabe na.
  for (let i = Math.max(0, idx - 1); i <= Math.min(cards.length - 1, idx + 8); i++) {
    const img = cards[i].querySelector(".reel-poster");
    if (!img || img.complete) continue;
    img.loading = "eager";
    img.fetchPriority = i === idx + 1 ? "auto" : "low";
    img.decoding = "async";
  }
}
function reelCard(r, idx = 99) {
  const poster = reelPosterUrl(r.embedUrl);
  return `<article class="reel" data-reel="${r.id}" data-kind="${r.kind}" data-embed="${esc(r.embedUrl)}"${r.music && r.music.url ? ` data-music="${esc(r.music.url)}" data-music-direct="${esc(r.music.directUrl || "")}"` : ""}>
    <div class="reel-stage">
      <div class="reel-placeholder${poster ? " has-poster" : ""}" aria-hidden="true">
        ${poster ? `<img class="reel-poster" src="${esc(poster)}" alt="" loading="${idx < 6 ? "eager" : "lazy"}" fetchpriority="${idx < 2 ? "high" : "low"}" decoding="async" referrerpolicy="no-referrer" onerror="if(this.src.includes('oardefault'))this.src=this.src.replace('oardefault','hqdefault');else this.remove()">` : ""}
        <span class="reel-spinner" hidden></span>
        <span class="reel-play-ic">${icon("play")}</span>
      </div>
      <div class="reel-player"></div>
      <button type="button" class="reel-tap" data-reel-tap aria-label="Play with sound"></button>
      <span class="reel-paused-ic" hidden>${icon("play")}</span>
      <button type="button" class="reel-sound-pill" data-reel-sound-pill hidden>🔊 Sound chalaw</button>
      <div class="reel-progress" hidden><span></span></div>
      <div class="reel-rail">
        <button type="button" class="reel-act ${r.likedByMe ? "liked" : ""}" data-reel-like aria-label="Like reel">
          <span class="reel-act-ic">${icon("heart")}</span><span data-reel-likecount>${r.likeCount || ""}</span></button>
        <button type="button" class="reel-act" data-reel-comments aria-label="Comments">
          <span class="reel-act-ic">${icon("comment")}</span><span data-reel-commentcount>${r.commentCount || ""}</span></button>
        <button type="button" class="reel-act" data-reel-mute aria-label="Toggle sound">
          <span class="reel-act-ic" data-reel-mute-ic>${icon(reelsMuted ? "mute" : "sound")}</span><span>Sound</span></button>
      </div>
    </div>
  </article>`;
}
function reelSkeleton() {
  return `<article class="reel" aria-hidden="true"><div class="reel-stage skel-reel">
    <span class="reel-play-ic">${icon("play")}</span></div></article>`;
}
// Player control without naming any platform in the UI.
function reelPlayerKind(embedUrl) {
  try {
    const u = new URL(embedUrl);
    const h = u.hostname;
    if (h.includes("youtube")) return "yt";
    if (h === "archive.org" || h.endsWith(".archive.org")) return "arc";
    if (/^\/videos\/embed\//.test(u.pathname)) return "pt"; // federated instance player
  } catch {}
  return "embed";
}
function reelAutoplaySrc(r) {
  const url = new URL(r.embedUrl);
  const kind = reelPlayerKind(r.embedUrl);
  const muted = reelsEffectiveMuted();
  if (kind === "yt") {
    const id = url.pathname.split("/").filter(Boolean).pop();
    url.searchParams.set("autoplay", "1");
    url.searchParams.set("mute", muted ? "1" : "0");
    url.searchParams.set("playsinline", "1");
    url.searchParams.set("rel", "0");
    url.searchParams.set("controls", "0");
    url.searchParams.set("iv_load_policy", "3");
    url.searchParams.set("fs", "0");
    url.searchParams.set("disablekb", "1");
    url.searchParams.set("loop", "1");
    url.searchParams.set("vq", reelStartQuality()); // v123 low quality fast start
    if (id) url.searchParams.set("playlist", id);
    // v121: JS API on thaklei preloaded player reload charai play hoy.
    url.searchParams.set("enablejsapi", "1");
    url.searchParams.set("origin", location.origin);
  } else if (kind === "pt" || kind === "arc") {
    url.searchParams.set("autoplay", "1");
    url.searchParams.set("muted", muted ? "1" : "0");
  }
  return url.href;
}
function reloadReelIframe(card) {
  const f = card.querySelector("iframe");
  if (!f) { loadReelPlayer(card, true); return; }
  const spinner = card.querySelector(".reel-spinner");
  card.classList.remove("ready");
  if (spinner) spinner.hidden = true; // v121: loading spinner na, poster thake
  f.addEventListener("load", () => {
    if (!card.classList.contains("active")) return; // scrolled away: stay silent
    sendPlayCommands(card);
    revealReelWhenPlaying(card);
  }, { once: true });
  f.src = reelAutoplaySrc({ embedUrl: card.dataset.embed });
}
// Preloaded next reel: player present but guaranteed muted + paused.
// Direct files and official embeds (autoplay=0) may preload;
// anything else stays poster-only until it becomes the active reel.
function reelPreloadSrc(embedUrl) {
  const url = new URL(embedUrl);
  url.searchParams.set("autoplay", "0");
  url.searchParams.set("muted", "1");
  if (reelPlayerKind(embedUrl) === "yt") {
    // v121 ROOT FIX: age preload-e enablejsapi chilo na, tai activation-e
    // playVideo command kaj korto na ar 1.5s por iframe RELOAD hoto —
    // owner dekhto first load, tarpor abar load. Ekhn preload src
    // autoplay src-er motoi (shudhu autoplay=0), activation-e JS API
    // play diye direct play, kono reload na.
    const id = url.pathname.split("/").filter(Boolean).pop();
    url.searchParams.set("mute", "1");
    url.searchParams.set("controls", "0");
    url.searchParams.set("playsinline", "1");
    url.searchParams.set("rel", "0");
    url.searchParams.set("iv_load_policy", "3");
    url.searchParams.set("fs", "0");
    url.searchParams.set("disablekb", "1");
    url.searchParams.set("loop", "1");
    url.searchParams.set("vq", reelStartQuality()); // v123 preload-o halka quality
    if (id) url.searchParams.set("playlist", id);
    url.searchParams.set("enablejsapi", "1");
    url.searchParams.set("origin", location.origin);
  }
  return url.href;
}
// Poster tokhon-i sore jokhon video sotti play hocche (state message /
// video playing event). State na ashle fallback-e reveal, reload na.
function revealReelWhenPlaying(card) {
  const spinner = card.querySelector(".reel-spinner");
  if (spinner) spinner.hidden = true;
  setTimeout(() => {
    if (card.classList.contains("active") && !document.hidden)
      card.classList.add("ready");
  }, 4500);
}
function loadReelPlayer(card, autoplay) {
  const box = card.querySelector(".reel-player");
  if (box.firstElementChild) {
    if (autoplay) {
      const kind = reelPlayerKind(card.dataset.embed);
      const f = box.querySelector("iframe");
      // Embeds only autoplay from their URL params, so a preloaded
      // (paused) embed must reload with autoplay params on activation.
      if (f && kind === "yt" && !/autoplay=1/.test(f.src)) {
        // v121: preloaded player JS API play diye DIRECT play.
        // Reload fallback puropuri bad — oita-i chilo second load.
        delete card.dataset.playing;
        playReel(card);
        revealReelWhenPlaying(card);
      } else if (f && ["pt", "arc"].includes(kind) && !/autoplay=1/.test(f.src)) {
        reloadReelIframe(card); // eder JS API nai; ekhn preload-o hoy na
      } else playReel(card);
    }
    return;
  }
  const embedUrl = card.dataset.embed;
  // v121: shudhu direct file + JS-API player preload hoy. Baki embed
  // preload korle activation-e reload lagto (double load), tai ogula
  // poster-only thake, active hole ekbare autoplay load hoy.
  if (!autoplay && card.dataset.kind !== "video" &&
      reelPlayerKind(embedUrl) !== "yt") return;
  const spinner = card.querySelector(".reel-spinner");
  if (spinner) spinner.hidden = true; // loading part na, poster-i thake
  const ready = () => { card.classList.add("ready"); if (spinner) spinner.hidden = true; };
  if (card.dataset.kind === "video") {
    const v = document.createElement("video");
    v.src = embedUrl; v.playsInline = true; v.loop = true; v.autoplay = !!autoplay; v.setAttribute("playsinline", "");
    v.muted = true; v.volume = 1; // preload always muted; activation sets real state
    const poster = reelPosterUrl(embedUrl);
    if (poster) v.poster = poster; // v123 direct file-eo instant poster
    v.preload = "auto"; // v121: next reel age thekei buffer, direct play
    v.setAttribute("aria-label", "Reel video");
    v.addEventListener("timeupdate", () => {
      const bar = card.querySelector(".reel-progress");
      if (v.duration) { bar.hidden = false; bar.firstElementChild.style.width = (v.currentTime / v.duration * 100) + "%"; }
    });
    v.addEventListener("click", () => { v.paused ? v.play().catch(() => {}) : v.pause(); });
    v.addEventListener("pause", () => { if (card.classList.contains("active")) stopReelMusic(); });
    v.addEventListener("play", () => { if (card.classList.contains("active") && !reelsEffectiveMuted()) startReelMusic(card); });
    v.addEventListener("playing", ready, { once: true });
    box.appendChild(v);
    if (autoplay) { playReel(card); revealReelWhenPlaying(card); }
  } else {
    const f = document.createElement("iframe");
    f.src = autoplay ? reelAutoplaySrc({ embedUrl }) : reelPreloadSrc(embedUrl);
    f.title = "Reel video";
    f.loading = "eager"; // v123: lazy hole preloaded iframe scroll-er age load-i hoto na
    f.addEventListener("load", () => {
      // v121: iframe load manei video ready na — poster thake jotokkhon
      // na playing state ashe, tai player-er loading part dekha jay na.
      if (reelPlayerKind(embedUrl) !== "yt") ready();
      // Handshake so the player reports state (incl. muted) back to us.
      postToPlayer(card, JSON.stringify({ event: "listening", id: card.dataset.reel }));
      applyReelStartQuality(card, true); // v123 player ready holei low quality
      if (card.classList.contains("active")) {
        sendPlayCommands(card);
        revealReelWhenPlaying(card);
      } else {
        // Preloaded player ready + paused thakbe, sound/play na.
        postToPlayer(card, JSON.stringify({ event: "command", func: "pauseVideo", args: [] }));
      }
      // Sound-on autoplay blocked hole RELOAD na: mute command diye
      // ek-i player-e muted play, Sound pill dekhabe.
      if (!reelsEffectiveMuted() && reelPlayerKind(embedUrl) === "yt") {
        delete card.dataset.playing;
        setTimeout(() => {
          if (card.classList.contains("active") && !document.hidden && !card.dataset.playing) {
            reelsSoundUnlocked = false; // back to muted-first
            sendPlayCommands(card); syncReelSoundUI();
          }
        }, 1200);
      }
    }, { once: true });
    f.allow = "accelerometer; autoplay; encrypted-media; picture-in-picture; fullscreen";
    f.setAttribute("sandbox", "allow-scripts allow-same-origin allow-presentation");
    f.allowFullscreen = true;
    f.referrerPolicy = "strict-origin-when-cross-origin";
    box.appendChild(f);
  }
  card.classList.add("loaded");
}
function unloadReelPlayer(card) {
  const box = card.querySelector(".reel-player");
  const v = box.querySelector("video");
  if (v) { v.pause(); v.muted = true; v.removeAttribute("src"); v.load(); }
  const f = box.querySelector("iframe");
  if (f) f.removeAttribute("src"); // kill playback/audio before detaching
  box.innerHTML = "";
  // "active" is managed by setActiveReel/visibility, not here, so a hidden
  // tab can unload everything and still know which reel to resume.
  card.classList.remove("loaded", "ready", "blocked");
  delete card.dataset.playing;
  delete card.dataset.startQuality;
  delete card.dataset.qualityUpgradeScheduled;
  const spinner = card.querySelector(".reel-spinner");
  if (spinner) spinner.hidden = true;
}
// One video, one sound — guaranteed by destruction, not by pause commands
// (which can be lost before a player is ready).
// Every non-active reel's player is fully unloaded before the next starts.
function stopAllReels(except = null, keepPreloaded = null) {
  stopReelMusic();
  clearTimeout(reelsPreloadTimer);
  reelsPreloadTimers.forEach(clearTimeout); reelsPreloadTimers = [];
  const keep = new Set(Array.isArray(keepPreloaded) ? keepPreloaded : [keepPreloaded]);
  document.querySelectorAll(".reel[data-reel]").forEach((c) => {
    if (c === except) return;
    c.classList.remove("active");
    // v121: preloaded next reel (muted+paused, sound nai) destroy na —
    // age destroy hoto bole scroll-e giye abar first theke load hoto.
    if (keep.has(c) && c.querySelector(".reel-player").firstElementChild) {
      delete c.dataset.playing;
      const v = c.querySelector("video");
      if (v) { v.pause(); v.muted = true; }
      else postToPlayer(c, JSON.stringify({ event: "command", func: "pauseVideo", args: [] }));
      return;
    }
    unloadReelPlayer(c);
  });
}
function postToPlayer(card, msg) {
  const f = card.querySelector("iframe");
  if (f && f.contentWindow) f.contentWindow.postMessage(msg, "*");
}
// Player state reports (when an embed sends them) confirm playback.
window.addEventListener("message", (e) => {
  let d = e.data;
  try { if (typeof d === "string") d = JSON.parse(d); } catch { return; }
  if (!d || typeof d !== "object") return;
  const isPlaying = (d.event === "infoDelivery" && d.info && d.info.playerState === 1) ||
    (d.event === "onStateChange" && d.info === 1) ||
    d.event === "play" || d.event === "playing";
  // Home inline player playing hole tokhon-i poster sore.
  if (isPlaying) document.querySelectorAll("[data-home-reel] iframe").forEach((f) => {
    if (f.contentWindow === e.source)
      f.closest("[data-home-reel]").classList.add("playing");
  });
  const active = document.querySelector(".reel.active");
  if (!active) return;
  if (d.event === "infoDelivery" && d.info && d.info.muted === false)
    active.dataset.soundConfirmed = "1";
  if (d.event === "onReady" && active) {
    applyReelStartQuality(active, true);
    if (!active.dataset.pausedByTap) sendPlayCommands(active);
  }
  if (isPlaying) {
    active.dataset.playing = "1";
    scheduleReelQualityUpgrade(active); // v123 stable play hole quality bare
    active.classList.add("ready"); // v121: ekhn-i poster sore, direct play
    const sp = active.querySelector(".reel-spinner");
    if (sp) sp.hidden = true;
  }
  if (d.event === "volumechange" && d.data && d.data.volume > 0) active.dataset.soundConfirmed = "1";
});
function sendPlayCommands(card) {
  // Direct files are controlled natively in playReel(). Official
  // short player: JS API diye play + mute/unmute, player intact.
  if (reelPlayerKind(card.dataset.embed) !== "yt") return;
  postToPlayer(card, JSON.stringify({ event: "listening", id: card.dataset.reel }));
  applyReelStartQuality(card); // v123 play-er agei halka quality
  const cmd = (func) => postToPlayer(card, JSON.stringify({ event: "command", func, args: [] }));
  cmd(reelsEffectiveMuted() ? "mute" : "unMute");
  cmd("playVideo");
}
function playReel(card) {
  if (!card.classList.contains("active") || document.hidden) return;
  const v = card.querySelector("video");
  if (v) {
    v.muted = reelsEffectiveMuted(); v.volume = 1;
    if (reelsEffectiveMuted()) stopReelMusic();
    v.play().then(() => { card.classList.remove("blocked"); if (!reelsEffectiveMuted()) startReelMusic(card); }).catch(() => {
      // Sound-on autoplay blocked: fall back to muted play + tap-for-sound.
      if (!v.muted) { v.muted = true; v.play().catch(() => card.classList.add("blocked")); }
      else card.classList.add("blocked");
      syncReelSoundUI();
    });
    return;
  }
  sendPlayCommands(card);
  // Commands sent before the player is ready get lost; retry while active.
  [150, 400, 900, 1800].forEach((ms) => setTimeout(() => {
    if (card.classList.contains("active") && !document.hidden) sendPlayCommands(card);
  }, ms));
}
function pauseReel(card) {
  // Hard stop: unload the player entirely — the only way to guarantee
  // the previous sound is gone before the next reel starts is to
  // destroy its iframe/video element.
  unloadReelPlayer(card);
}
function syncReelSoundUI() {
  document.querySelectorAll("[data-reel-mute-ic]").forEach((el) =>
    el.innerHTML = icon(reelsEffectiveMuted() ? "mute" : "sound"));
  document.querySelectorAll(".reel[data-reel]").forEach((card) => {
    const show = card.classList.contains("active") && reelsEffectiveMuted();
    const pill = card.querySelector("[data-reel-sound-pill]");
    if (pill) pill.hidden = !show;
    const tap = card.querySelector("[data-reel-tap]");
    // Tap layer only for players we control (direct file, or embed we
    // can reload with sound-on params). Unknown embeds stay uncovered
    // so a tap reaches their player directly.
    const controllable = card.dataset.kind === "video" ||
      ["yt", "pt", "arc"].includes(reelPlayerKind(card.dataset.embed));
    // v122: tap surface hamesha active (transparent) — tap player-e
    // giye title/controls overlay tulbe na; shorts-er moto tap-e
    // sound / pause / play amader JS API diye hoy. Branding dhaka
    // hoy na, player intact thake.
    if (tap) tap.hidden = !(controllable && card.classList.contains("active"));
  });
}
function applyReelSound(card) {
  const v = card.querySelector("video");
  if (v) { playReel(card); return; }
  const kind = reelPlayerKind(card.dataset.embed);
  if (kind === "yt" && card.querySelector("iframe")) {
    // v121: sound tap-e reload/restart na — unMute command-e ek-i
    // player-e sound ashe, video jekhane chilo sekhan thekei chole.
    sendPlayCommands(card);
  } else if (["pt", "arc"].includes(kind) && card.querySelector("iframe")) {
    reloadReelIframe(card);
  } else if (card.querySelector("iframe")) {
    syncReelSoundUI();
  }
}
function setReelsMuted(muted) {
  reelsMuted = muted;
  if (!muted) reelsSoundUnlocked = true;
  try { localStorage.setItem("dnjbook-reels-muted", muted ? "1" : "0"); } catch {}
  if (muted) stopReelMusic();
  syncReelSoundUI();
  const active = document.querySelector(".reel.active");
  if (active) applyReelSound(active);
  toast(muted ? "Sound off" : "Sound on 🔊");
}
function setActiveReel(card) {
  if (card.classList.contains("active") &&
      card.querySelector(".reel-player").firstElementChild) return;
  const cards = [...document.querySelectorAll(".reel[data-reel]")];
  const idx = cards.indexOf(card);
  // FIRST destroy every other player (previous sound stops instantly),
  // THEN start this one — never two videos/sounds at the same time.
  // v123 preload more: ager 1ta + samner 3ta (slow net-e 2ta)
  // player ready thake; age next-next scroll-e destroy hoye jeto.
  const ahead = slowNet() ? 2 : 3;
  const keep = cards.slice(Math.max(0, idx - 1), idx + ahead + 1)
    .filter((c) => c !== card);
  stopAllReels(card, keep);
  delete card.dataset.pausedByTap;
  const pausedIc = card.querySelector(".reel-paused-ic");
  if (pausedIc) pausedIc.hidden = true;
  card.classList.add("active");
  countReelView(card.dataset.reel);
  warmReelOrigins(keep);
  warmReelPosters(cards, idx);
  loadReelPlayer(card, true);
  // Stagger preload: active video age bandwidth pabe, tarpor
  // next/next-next/next-next-next muted+paused ready hobe.
  const delays = slowNet() ? [350, 1200] : [180, 700, 1500];
  for (let n = 1; n <= ahead; n++) {
    const target = cards[idx + n];
    if (!target) continue;
    const timer = setTimeout(() => {
      if (card.classList.contains("active") && !document.hidden)
        loadReelPlayer(target, false);
    }, delays[n - 1]);
    reelsPreloadTimers.push(timer);
    if (n === 1) reelsPreloadTimer = timer;
  }
  // Shesh-er kachakachi gele agei next page: data/poster ready.
  if (idx >= cards.length - 7) loadMoreReels();
  syncReelSoundUI();
}
// Tab/app hidden: unload ALL players so no audio can continue in the
// background; on return, reload only the active reel.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && me) refreshBadges();
  if (document.hidden) stopHomeReels();
  const active = document.querySelector(".reel.active");
  if (!active) { if (!document.hidden) checkForNewReels(); return; }
  if (document.hidden) { stopAllReels(active); unloadReelPlayer(active); }
  else if (location.hash.startsWith("#/reels")) setActiveReel(active);
  if (!document.hidden) checkForNewReels();
});
window.addEventListener("pagehide", () => stopAllReels());
async function loadMoreReels() {
  if (!reelsCursor || reelsLoadingMore) return;
  reelsLoadingMore = true;
  try {
    const d = await api(`/api/reels?limit=${pageLimit(20, 8)}&seed=${encodeURIComponent(reelsSeed)}&cursor=${encodeURIComponent(reelsCursor)}`);
    reelsCursor = d.nextCursor;
    if (typeof d.total === "number" && knownReelsTotal !== null && d.total > knownReelsTotal)
      showNewVideosPill(d.total - knownReelsTotal);
    const feed = document.getElementById("reels-feed");
    if (feed && d.reels.length) {
      const sentinel = document.getElementById("reels-sentinel");
      warmReelOrigins(d.reels.slice(0, 4));
      const html = d.reels.map((r, i) => reelCard(r, i + 6)).join("");
      if (sentinel) sentinel.insertAdjacentHTML("beforebegin", html);
      else feed.insertAdjacentHTML("beforeend", html);
      wireReelCards(feed);
      observeReels(feed);
    }
  } catch (e) { toast(e.message); }
  reelsLoadingMore = false;
}
function observeReels(feed) {
  if (!reelsObserver) {
    reelsObserver = new IntersectionObserver((entries) => {
      for (const en of entries) {
        if (en.target.id === "reels-sentinel" && en.isIntersecting) loadMoreReels();
        else if (en.isIntersecting && en.intersectionRatio >= 0.6) setActiveReel(en.target);
      }
    }, { root: feed, threshold: [0.6] });
  }
  feed.querySelectorAll(".reel[data-reel]:not([data-observed])").forEach((c) => {
    c.dataset.observed = "1"; reelsObserver.observe(c);
  });
  const sentinel = document.getElementById("reels-sentinel");
  if (sentinel && !sentinel.dataset.observed) { sentinel.dataset.observed = "1"; reelsObserver.observe(sentinel); }
}
function wireReelCards(scope) {
  scope.querySelectorAll(".reel[data-reel]:not([data-wired])").forEach((card) => {
    card.dataset.wired = "1";
    const id = card.dataset.reel;
    card.querySelector("[data-reel-like]").onclick = async (e) => {
      if (!me) return promptLogin();
      const btn = e.currentTarget;
      const was = btn.classList.contains("liked");
      btn.classList.toggle("liked", !was);
      const countEl = card.querySelector("[data-reel-likecount]");
      countEl.textContent = Math.max(0, (parseInt(countEl.textContent) || 0) + (was ? -1 : 1)) || "";
      try {
        const d = await postJson(`/api/reels/${id}/like`);
        btn.classList.toggle("liked", d.liked);
        countEl.textContent = d.likeCount || "";
      } catch (err) { btn.classList.toggle("liked", was); toast(err.message); }
    };
    card.querySelector("[data-reel-mute]").onclick = () => setReelsMuted(!reelsMuted || !reelsSoundUnlocked ? false : true);
    const soundOn = () => { if (reelsEffectiveMuted()) setReelsMuted(false); else playReel(card); };
    card.querySelector("[data-reel-sound-pill]").onclick = soundOn;
    card.querySelector("[data-reel-tap]").onclick = () => {
      // v122 shorts tap: muted hole sound on, sound on thakle
      // pause/play toggle — player-er nijer controls overlay ashe na.
      if (reelsEffectiveMuted() || card.classList.contains("blocked")) { soundOn(); return; }
      const ic = card.querySelector(".reel-paused-ic");
      const v = card.querySelector("video");
      if (card.dataset.pausedByTap) {
        delete card.dataset.pausedByTap; if (ic) ic.hidden = true;
        playReel(card);
      } else {
        card.dataset.pausedByTap = "1"; delete card.dataset.playing;
        if (ic) ic.hidden = false;
        if (v) v.pause();
        else postToPlayer(card, JSON.stringify({ event: "command", func: "pauseVideo", args: [] }));
        stopReelMusic();
      }
    };
    card.querySelector("[data-reel-comments]").onclick = () => me ? openReelComments(card, id) : promptLogin();
  });
}
// v119: Settings Credit tab remove. Reel rail/player/home/settings-e
// credit button, credit overlay, source logo/naam/link kichui nai.
// Official player intact — overlay/crop diye branding dhaka hoy na.
async function openReelComments(card, reelId) {
  const bd = openOverlay(`
    <div class="fb-sheet reel-comments-sheet">
      <div class="sheet-grab" aria-hidden="true"></div>
      <div class="sheet-head"><div><h3>Comments</h3><p>Team comments on this reel</p></div>
        <button type="button" class="iconbtn sheet-close" aria-label="Close">${icon("x")}</button></div>
      <div class="reel-comment-list"><div class="comment-empty">Loading…</div></div>
      <form class="comment-form reel-comment-form">${avatarHtml(me, "sm")}
        <span class="comment-input-wrap">
          <input placeholder="Write a comment…" maxlength="2000" autocomplete="off" aria-label="Write a comment">
          <button class="comment-send" type="submit" aria-label="Send comment" hidden>${icon("send")}</button>
        </span>
      </form>
    </div>`);
  bd.querySelector(".sheet-close").onclick = closeOverlay;
  const list = bd.querySelector(".reel-comment-list");
  const render = (comments) => {
    list.innerHTML = comments.length ? comments.map((c) => commentHtml(c, false, { reply: false })).join("")
      : `<div class="comment-empty">No comments yet. Start the conversation</div>`;
    list.scrollTop = list.scrollHeight;
  };
  try { render((await api(`/api/reels/${reelId}/comments`)).comments); }
  catch (e) { list.innerHTML = `<div class="comment-empty">${esc(e.message)}</div>`; }
  const form = bd.querySelector(".reel-comment-form");
  const input = form.querySelector("input");
  input.addEventListener("input", () => form.querySelector(".comment-send").hidden = !input.value.trim());
  form.onsubmit = async (e) => {
    e.preventDefault();
    const body = input.value.trim(); if (!body) return;
    const send = form.querySelector(".comment-send");
    if (send.disabled) return;
    send.disabled = true;
    list.querySelector(".comment-empty")?.remove();
    const temp = document.createElement("div");
    temp.innerHTML = commentHtml({ id: "tmp", body, createdAt: Date.now(),
      author: { id: me.id, username: me.username, displayName: me.displayName, avatarPhotoId: me.avatarPhotoId } }, true);
    list.appendChild(temp.firstElementChild);
    list.scrollTop = list.scrollHeight;
    input.value = ""; send.hidden = true;
    try {
      const { comment } = await postJson(`/api/reels/${reelId}/comments`, { body });
      const real = document.createElement("div");
      real.innerHTML = commentHtml(comment, false, { reply: false });
      list.lastElementChild.replaceWith(real.firstElementChild);
      const cc = card.querySelector("[data-reel-commentcount]");
      cc.textContent = (parseInt(cc.textContent) || 0) + 1;
    } catch (err) { list.lastElementChild?.remove(); input.value = body; send.hidden = false; toast(err.message); }
    finally { send.disabled = false; }
  };
  setTimeout(() => input.focus({ preventScroll: true }), 60);
}
// Parse bulk paste: one link per line (batch creator applies), or
// "link | creator name | caption" per line (mixed creators). Purano
// 4-part line ashle majher profile-link part ignore hoy — promotion na.
function parseBulkReels(text, defaults) {
  const items = [];
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split("|").map((x) => x.trim());
    const lineCaption = parts.length >= 4 ? parts.slice(3).join(" | ") : (parts[2] || "");
    const caption = [defaults.captionPrefix, lineCaption].filter(Boolean).join(" ").slice(0, 500);
    items.push({
      url: parts[0] || "",
      creatorName: parts[1] || defaults.creatorName || "",
      caption,
    });
  }
  return items;
}

/* Member video upload — zero our-storage: the file is forwarded by the
   server to an external host; only the direct URL row is saved. Plays
   natively (kind "video"): autoplay muted, sound tap, one-sound.
   Easy flow (v48): tap Video/Upload -> pick -> upload starts by itself.
   No caption step, no Upload button. Caption defaults from the file
   name and stays editable while uploading. Interrupted uploads keep
   their upload-id + finished part URLs in localStorage for Resume. */
const UPLOAD_RESUME_KEY = "dnjbook-upload-resume";
function loadUploadResume() {
  try {
    const r = JSON.parse(localStorage.getItem(UPLOAD_RESUME_KEY) || "null");
    return r && r.uploadId && r.name && r.size ? r : null;
  } catch { return null; }
}
function cleanUploadCaption(name) {
  const base = String(name || "").replace(/\.(mp4|webm)$/i, "")
    .replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  return /^[\d\s.]+$/.test(base) ? "" : base.slice(0, 500);
}
function openUploadReel(onDone) {
  const saved = loadUploadResume();
  const bd = openOverlay(`
    <div class="fb-sheet add-reel-sheet upload-reel-sheet">
      <div class="sheet-grab" aria-hidden="true"></div>
      <div class="sheet-head"><span class="sheet-ic grad">${icon("upload")}</span>
        <div><h3>Upload video</h3><p>Pick a video — upload starts automatically. MP4/WebM, up to 600MB.</p></div>
        <button type="button" class="iconbtn sheet-close" aria-label="Close">${icon("x")}</button></div>
      <div class="upload-resume" id="upload-resume" hidden>
        <b>Unfinished upload</b>
        <span id="upload-resume-info"></span>
        <div class="upload-resume-actions">
          <button type="button" class="btn" id="upload-resume-btn">Resume upload</button>
          <button type="button" class="btn gray" id="upload-resume-discard">Discard</button>
        </div>
        <small>Tap Resume, then pick the same video — finished parts are skipped.</small>
      </div>
      <label class="upload-drop" id="upload-drop">
        <input type="file" id="upload-file" accept="video/mp4,video/webm,.mp4,.webm" hidden>
        <span class="upload-drop-ic">${icon("upload")}</span>
        <b id="upload-file-name">Choose video</b>
        <span>Tap to pick from your phone · upload starts automatically</span>
      </label>
      <video id="upload-preview" class="upload-preview" controls playsinline muted preload="metadata" hidden></video>
      <div class="upload-big-progress" id="upload-big-progress" hidden>
        <div class="upload-pct" id="upload-pct">0%</div>
        <div class="upload-progress" id="upload-progress"><span id="upload-bar"></span></div>
        <p class="upload-meta" id="upload-meta"></p>
        <p class="bulk-note" id="upload-status"></p>
      </div>
      <label class="flabel" for="upload-caption">Caption <span class="field-count">optional — edit anytime</span></label>
      <textarea class="field" id="upload-caption" maxlength="500" rows="2" placeholder="Write something about your video…"></textarea>
      <div id="upload-error" class="autherror" hidden></div>
      <div class="confirm-actions">
        <button type="button" class="btn gray" id="upload-cancel" hidden>Cancel upload</button>
        <button type="button" class="btn" id="upload-retry" hidden>Retry upload</button>
      </div>
    </div>`);
  const $ = (s) => bd.querySelector(s);
  const fileInput = $("#upload-file"), errBox = $("#upload-error"),
    preview = $("#upload-preview"), captionEl = $("#upload-caption"),
    bigProg = $("#upload-big-progress"), bar = $("#upload-bar"),
    pctEl = $("#upload-pct"), metaEl = $("#upload-meta"), status = $("#upload-status"),
    cancelBtn = $("#upload-cancel"), retryBtn = $("#upload-retry");
  const HOST_CHAIN = ["pone", "lain", "catbox", "pone"]; // fallback hosts, same upload-id
  const PART = 25 * 1024 * 1024; // smaller parts = parallel speed
  const CONCURRENCY = 3; // 3 parts at once, fastest host (pone) first
  let file = null, uploadId = "", partUrls = [], uploading = false,
    cancelled = false, currentXhrs = new Set(), objectUrl = "",
    startedAt = 0, sessionStartDone = 0, captionTouched = false;
  const showErr = (m) => { errBox.textContent = m || ""; errBox.hidden = !m; };
  const fmtMB = (n) => (n / 1048576).toFixed(n >= 104857600 ? 0 : 1) + " MB";
  const fmtEta = (s) => !isFinite(s) || s < 0 ? "" :
    s < 60 ? ` · about ${Math.max(1, Math.round(s))}s left` :
    ` · about ${Math.ceil(s / 60)} min left`;
  const saveResume = () => {
    if (!file || !uploadId) return;
    try {
      localStorage.setItem(UPLOAD_RESUME_KEY, JSON.stringify({
        uploadId, name: file.name, size: file.size,
        lastModified: file.lastModified || 0,
        caption: captionEl.value.trim(), partUrls, partSize: PART, updatedAt: Date.now(),
      }));
    } catch {}
  };
  const clearResume = () => { try { localStorage.removeItem(UPLOAD_RESUME_KEY); } catch {} };
  const doneBytes = () => partUrls.reduce((sum, u, i) =>
    sum + (u ? Math.min(PART, file.size - i * PART) : 0), 0);
  function updateProgress(done, note) {
    const total = file ? file.size : 0;
    const pct = total ? Math.min(100, Math.round(done / total * 100)) : 0;
    bigProg.hidden = false;
    pctEl.textContent = pct + "%";
    bar.style.width = pct + "%";
    const elapsed = (Date.now() - startedAt) / 1000;
    const speed = elapsed > 1 ? (done - sessionStartDone) / elapsed : 0;
    metaEl.textContent = total
      ? `${fmtMB(Math.min(done, total))} of ${fmtMB(total)}${speed > 0 ? ` · ${(speed / 1048576).toFixed(1)} MB/s` : ""}${speed > 0 && done < total ? fmtEta((total - done) / speed) : ""}`
      : "";
    if (note) status.textContent = note;
  }
  async function finish(reel, sentCaption) {
    const caption = captionEl.value.trim();
    if (caption !== sentCaption) { // edited while uploading
      try {
        const r = await api(`/api/reels/${encodeURIComponent(reel.id)}/caption`,
          { method: "PATCH", body: JSON.stringify({ caption }) });
        if (r.reel) reel = r.reel;
      } catch {}
    }
    clearResume();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    closeOverlay();
    toast("Video uploaded ✓");
    knownReelsTotal = null;
    if (typeof onDone === "function") onDone(reel); else openReel(reel.id);
  }
  function failUpload(msg) {
    uploading = false; currentXhrs.clear();
    cancelBtn.hidden = true; retryBtn.hidden = false;
    retryBtn.textContent = partUrls.some(Boolean) ? "Resume upload" : "Retry upload";
    status.textContent = "Paused — tap Retry to continue. Finished parts are saved.";
    showErr(msg);
    saveResume();
  }
  function sendChunk(blob, partIndex, hostName, onLoaded, note) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      currentXhrs.add(xhr);
      xhr.open("POST", partIndex >= 0 ? "/api/reels/upload/part" : "/api/reels/upload");
      xhr.withCredentials = true;
      xhr.timeout = 600000;
      xhr.setRequestHeader("Content-Type", file.type ||
        (file.name.toLowerCase().endsWith(".webm") ? "video/webm" : "video/mp4"));
      xhr.setRequestHeader("X-File-Name", encodeURIComponent(file.name));
      if (partIndex < 0) xhr.setRequestHeader("X-Caption", encodeURIComponent(captionEl.value.trim()));
      xhr.setRequestHeader("X-Upload-Id", uploadId);
      if (partIndex >= 0) xhr.setRequestHeader("X-Part-Index", String(partIndex));
      xhr.setRequestHeader("X-Upload-Host", hostName);
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && onLoaded) onLoaded(ev.loaded, note);
      };
      xhr.onload = () => {
        currentXhrs.delete(xhr);
        let d = {}; try { d = JSON.parse(xhr.responseText); } catch {}
        if (xhr.status >= 200 && xhr.status < 300 && (d.reel || d.url)) resolve(d);
        else reject({ status: xhr.status, message: d.error ||
          `Upload failed (server replied ${xhr.status}). Please try again.` });
      };
      xhr.onerror = () => { currentXhrs.delete(xhr); reject({ status: 0, message: "Network problem during upload. Please try again on Wi-Fi." }); }
      xhr.ontimeout = () => { currentXhrs.delete(xhr); reject({ status: 0, message: "Upload timed out. Please try again on Wi-Fi." }); }
      xhr.onabort = () => { currentXhrs.delete(xhr); reject({ status: -1, message: "Upload cancelled." }); };
      xhr.send(blob); // raw file body — server streams it, never buffers whole
    });
  }
  async function sendWithFallback(blob, partIndex, onLoaded, note) {
    const stageErrors = [];
    for (let attempt = 0; attempt < HOST_CHAIN.length; attempt++) {
      if (cancelled) throw { status: -1, message: "Upload cancelled." };
      try {
        return await sendChunk(blob, partIndex, HOST_CHAIN[attempt], onLoaded, note);
      } catch (e) {
        if (cancelled || e.status === -1) throw e;
        if (![0, 502, 503, 504].includes(e.status)) throw e;
        stageErrors.push(e.message);
        if (attempt + 1 < HOST_CHAIN.length && onLoaded)
          onLoaded(0, "Video server busy — trying another server automatically…");
      }
    }
    throw { status: 502, message: "Upload failed on all video servers: " + stageErrors.join(" | ") };
  }
  async function startUpload() {
    if (!file || uploading) return;
    uploading = true; cancelled = false;
    showErr(""); retryBtn.hidden = true; cancelBtn.hidden = false;
    startedAt = Date.now(); sessionStartDone = doneBytes();
    saveResume();
    const big = file.size > PART; // >25MB: parallel parts (much faster)
    const keepOpen = file.size > 95 * 1024 * 1024;
    updateProgress(sessionStartDone, big
      ? `Uploading video fast (${CONCURRENCY} parts at once)${keepOpen ? " — keep app open" : ""}`
      : "Uploading video…");
    try {
      if (!big) {
        const sentCaption = captionEl.value.trim();
        const d = await sendWithFallback(file, -1,
          (loaded, note) => updateProgress(loaded, note), "Uploading video…");
        updateProgress(file.size, "Done ✓");
        uploading = false;
        await finish(d.reel, sentCaption);
        return;
      }
      const totalParts = Math.ceil(file.size / PART);
      const activeLoaded = new Map(); // part idx -> bytes sent in flight
      const progressNow = (note) => updateProgress(
        doneBytes() + [...activeLoaded.values()].reduce((a, b) => a + b, 0), note);
      const queue = [];
      for (let i = 0; i < totalParts; i++) if (!partUrls[i]) queue.push(i);
      let firstError = null;
      const worker = async () => {
        while (queue.length && !cancelled && !firstError) {
          const idx = queue.shift();
          const blob = file.slice(idx * PART, Math.min(file.size, (idx + 1) * PART));
          try {
            const d = await sendWithFallback(blob, idx, (loaded, note) => {
              activeLoaded.set(idx, loaded);
              progressNow(note || `Uploading… ${partUrls.filter(Boolean).length}/${totalParts} parts done${keepOpen ? " — keep app open" : ""}`);
            }, `Uploading… ${partUrls.filter(Boolean).length}/${totalParts} parts done${keepOpen ? " — keep app open" : ""}`);
            activeLoaded.delete(idx);
            partUrls[idx] = d.url;
            saveResume(); // remember finished part URLs for resume after reload
            progressNow(`Uploading… ${partUrls.filter(Boolean).length}/${totalParts} parts done${keepOpen ? " — keep app open" : ""}`);
          } catch (e) {
            activeLoaded.delete(idx);
            if (!firstError) firstError = e;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length || 1) }, worker));
      if (cancelled) throw { status: -1, message: "Upload cancelled." };
      if (firstError) throw firstError;
      updateProgress(file.size, "All parts sent — finishing…");
      const sentCaption = captionEl.value.trim();
      const r = await api("/api/reels/upload/complete", { method: "POST",
        body: JSON.stringify({ parts: partUrls, size: file.size, caption: sentCaption, uploadId, partSize: PART }) });
      uploading = false;
      await finish(r.reel, sentCaption);
    } catch (e) {
      if (cancelled || e.status === -1) {
        uploading = false; currentXhrs.clear();
        cancelBtn.hidden = true; retryBtn.hidden = false;
        retryBtn.textContent = "Resume upload";
        status.textContent = "Cancelled — finished parts are saved. Tap Resume to continue.";
        saveResume();
        return;
      }
      failUpload(e.message || "Upload failed. Please try again.");
    }
  }
  captionEl.addEventListener("input", () => { captionTouched = true; saveResume(); });
  cancelBtn.onclick = () => {
    cancelled = true;
    if (currentXhrs.size) currentXhrs.forEach((x) => x.abort());
    else { uploading = false; cancelBtn.hidden = true; retryBtn.hidden = false; }
  };
  retryBtn.onclick = () => startUpload();
  const stopAndClose = () => {
    if (uploading) { cancelled = true; currentXhrs.forEach((x) => x.abort()); saveResume(); }
    closeOverlay();
  };
  bd.querySelector(".sheet-close").onclick = stopAndClose;
  fileInput.onchange = () => {
    const f = fileInput.files && fileInput.files[0];
    showErr("");
    if (!f) return;
    if (!/\.(mp4|webm)$/i.test(f.name)) {
      showErr("Only MP4 or WebM videos can be uploaded. MOV may not play — convert to MP4 first.");
      return;
    }
    if (f.size > 600 * 1024 * 1024) {
      showErr("Video is too large. Maximum 600MB — please compress or trim it.");
      return;
    }
    file = f;
    const resume = loadUploadResume();
    const matches = resume && resume.name === f.name && resume.size === f.size &&
      (!resume.lastModified || !f.lastModified || resume.lastModified === f.lastModified);
    if (matches && (!resume.partSize || resume.partSize === PART || !(resume.partUrls || []).some(Boolean))) {
      uploadId = resume.uploadId;
      partUrls = Array.isArray(resume.partUrls) ? resume.partUrls : [];
      if (!captionTouched && resume.caption) captionEl.value = resume.caption;
    } else {
      uploadId = crypto.randomUUID ? crypto.randomUUID() :
        "up-" + Date.now() + "-" + Math.random().toString(16).slice(2);
      partUrls = [];
    }
    if (!captionEl.value.trim()) captionEl.value = cleanUploadCaption(f.name);
    $("#upload-resume").hidden = true;
    $("#upload-file-name").textContent = `${f.name} · ${fmtMB(f.size)}`;
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = URL.createObjectURL(f);
    preview.src = objectUrl; preview.hidden = false;
    startUpload(); // one-tap: picking the video starts the upload
  };
  if (saved) {
    const totalParts = Math.ceil(saved.size / PART);
    const doneParts = (saved.partUrls || []).filter(Boolean).length;
    $("#upload-resume").hidden = false;
    $("#upload-resume-info").textContent =
      `${saved.name} · ${fmtMB(saved.size)}${totalParts > 1 ? ` · ${doneParts}/${totalParts} parts done` : ""}`;
    if (saved.caption) captionEl.value = saved.caption;
    $("#upload-resume-btn").onclick = () => fileInput.click();
    $("#upload-resume-discard").onclick = () => {
      clearResume();
      $("#upload-resume").hidden = true;
      fileInput.click();
    };
  } else {
    fileInput.click(); // tap Video/Upload -> picker opens right away
  }
}

function openAddReel() {
  const bd = openOverlay(`
    <div class="fb-sheet add-reel-sheet">
      <div class="sheet-grab" aria-hidden="true"></div>
      <div class="sheet-head"><span class="sheet-ic grad">${icon("play")}</span>
        <div><h3>Add reels</h3><p>Paste a short video link, a direct MP4/WebM file link, a PeerTube link, or an Archive link.</p></div>
        <button type="button" class="iconbtn sheet-close" aria-label="Close">${icon("x")}</button></div>
      <div class="seg add-reel-seg" style="--seg-n:2;--seg-i:0" role="tablist" aria-label="Add mode">
        <button type="button" class="active" data-reel-mode="single" role="tab" aria-selected="true">Single</button>
        <button type="button" data-reel-mode="bulk" role="tab" aria-selected="false">Bulk add</button>
      </div>
      <div class="reel-repair">
        <button type="button" class="btn gray" id="reel-repair-btn">${icon("check")} Refresh reels library</button>
        <div id="reel-repair-result" class="bulk-result" hidden></div>
      </div>
      <form id="add-reel-form" novalidate>
        <label class="flabel" for="reel-url">Paste video link</label>
        <input class="field reel-link-field" id="reel-url" name="url" type="url" placeholder="https://… just the link, that's it" required autocomplete="off">
        <div id="reel-detected" class="reel-detected" hidden></div>
        <details class="reel-credit-edit">
          <summary>Edit credit <span class="field-count">optional — auto-detected if empty</span></summary>
          <label class="flabel" for="reel-creator">Original creator name</label>
          <input class="field" id="reel-creator" name="creatorName" maxlength="80" placeholder="Auto-detected from link" autocomplete="off">
          <label class="flabel" for="reel-caption">Caption</label>
          <textarea class="field" id="reel-caption" name="caption" maxlength="500" rows="2" placeholder="Auto-detected from link"></textarea>
        </details>
        <div id="reel-preview" class="reel-preview" hidden></div>
        <div id="reel-form-error" class="autherror" hidden></div>
        <div class="confirm-actions">
          <button type="button" class="btn gray" id="reel-preview-btn">Preview</button>
          <button type="submit" class="btn" id="reel-save-btn">${icon("check")} Add reel</button>
        </div>
      </form>
      <form id="bulk-reel-form" novalidate hidden>
        <label class="flabel" for="bulk-links">Video links <span class="field-count" id="bulk-count">one per line, up to 200</span></label>
        <textarea class="field bulk-links" id="bulk-links" rows="7" autocomplete="off" spellcheck="false"
          placeholder="Paste one video link per line (up to 200)&#10;https://…&#10;https://…"></textarea>
        <p class="bulk-note">Paste short video, direct MP4/WebM, PeerTube, or Archive links — creator and caption are auto-detected where possible.
          Optional override per line: <code>link | creator name | caption</code></p>
        <label class="flabel" for="bulk-creator">Creator override <span class="field-count">optional, for all links</span></label>
        <input class="field" id="bulk-creator" maxlength="80" placeholder="Who made these videos?" autocomplete="off">
        <label class="flabel" for="bulk-caption">Caption prefix <span class="field-count">optional, added to all</span></label>
        <input class="field" id="bulk-caption" maxlength="200" placeholder="e.g. Team training" autocomplete="off">
        <div id="bulk-preview" class="bulk-preview" hidden></div>
        <div id="bulk-error" class="autherror" hidden></div>
        <div id="bulk-result" class="bulk-result" hidden></div>
        <div class="confirm-actions">
          <button type="button" class="btn gray" id="bulk-close-btn">Close</button>
          <button type="submit" class="btn" id="bulk-save-btn">${icon("check")} Add all</button>
        </div>
      </form>
    </div>`);
  bd.querySelector(".sheet-close").onclick = closeOverlay;
  const seg = bd.querySelector(".add-reel-seg");
  const singleForm = bd.querySelector("#add-reel-form");
  const bulkForm = bd.querySelector("#bulk-reel-form");
  seg.querySelectorAll("[data-reel-mode]").forEach((btn) => {
    btn.onclick = () => {
      const bulk = btn.dataset.reelMode === "bulk";
      seg.style.setProperty("--seg-i", bulk ? 1 : 0);
      seg.querySelectorAll("[data-reel-mode]").forEach((b) => {
        b.classList.toggle("active", b === btn);
        b.setAttribute("aria-selected", b === btn ? "true" : "false");
      });
      singleForm.hidden = bulk;
      bulkForm.hidden = !bulk;
    };
  });
  bd.querySelector("#reel-repair-btn").onclick = async (e) => {
    const btn = e.currentTarget;
    const done = setBusy(btn, "Refreshing library…"); if (!done) return;
    const box = bd.querySelector("#reel-repair-result");
    box.hidden = false;
    box.innerHTML = `<p class="bulk-note">Refreshing the direct reels library…</p>`;
    try {
      const d = await postJson("/api/reels/repair", {});
      box.innerHTML = `
        <div class="bulk-summary">
          <span class="bulk-stat"><b>${d.removed}</b> old removed</span>
          <span class="bulk-stat ok"><b>${d.catalog}</b> direct catalog</span>
          <span class="bulk-stat"><b>${d.total}</b> total reels</span>
        </div>`;
      if (d.removed) {
        toast("Reels library refreshed ✓");
        if (location.hash.startsWith("#/reels")) route(true);
      }
    } catch (err) {
      box.innerHTML = `<p class="bulk-note">${esc(err.message)}</p>`;
    }
    done();
  };
  const form = singleForm;
  const errBox = bd.querySelector("#reel-form-error");
  const showErr = (m) => { errBox.textContent = m; errBox.hidden = !m; };
  bd.querySelector("#reel-preview-btn").onclick = async (e) => {
    const btn = e.currentTarget;
    const url = form.url.value.trim();
    if (!url) return showErr("Paste a video link first");
    const done = setBusy(btn, "Loading"); if (!done) return;
    showErr("");
    try {
      const d = await postJson("/api/reels/preview", { url });
      const box = bd.querySelector("#reel-preview");
      box.hidden = false;
      const det = bd.querySelector("#reel-detected");
      det.hidden = false;
      det.innerHTML = `<b>${esc(d.creatorName || "Creator")}</b> · Original creator` +
        (d.caption ? `<br><span>${esc(d.caption)}</span>` : "");
      box.innerHTML = d.kind === "video"
        ? `<video src="${esc(d.embedUrl)}" controls playsinline muted preload="metadata"></video>`
        : `<iframe src="${esc(d.embedUrl)}" title="Reel preview" sandbox="allow-scripts allow-same-origin allow-presentation" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe>`;
    } catch (err) { showErr(err.message); }
    done();
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const btn = bd.querySelector("#reel-save-btn");
    const done = setBusy(btn, "Adding"); if (!done) return;
    showErr("");
    const fd = Object.fromEntries(new FormData(form).entries());
    try {
      await postJson("/api/reels", fd);
      closeOverlay();
      toast("Reel added ✓");
      if (location.hash.startsWith("#/reels")) route(true);
      else location.hash = "#/reels";
    } catch (err) { showErr(err.message); done(); }
  };
  // ---- bulk add ----
  const bulkErr = bd.querySelector("#bulk-error");
  const bulkResult = bd.querySelector("#bulk-result");
  const bulkPreview = bd.querySelector("#bulk-preview");
  const bulkCount = bd.querySelector("#bulk-count");
  const showBulkErr = (m) => { bulkErr.textContent = m; bulkErr.hidden = !m; };
  const bulkDefaults = () => ({
    creatorName: bd.querySelector("#bulk-creator").value.trim(),
    captionPrefix: bd.querySelector("#bulk-caption").value.trim(),
  });
  const refreshBulkPreview = () => {
    const items = parseBulkReels(bd.querySelector("#bulk-links").value, bulkDefaults());
    bulkCount.textContent = items.length
      ? `${items.length} link${items.length === 1 ? "" : "s"}${items.length > 200 ? " — over the 200 limit" : ""}`
      : "one per line, up to 200";
    bulkCount.classList.toggle("over", items.length > 200);
    if (!items.length) { bulkPreview.hidden = true; bulkPreview.innerHTML = ""; return; }
    bulkPreview.hidden = false;
    bulkPreview.innerHTML = `<div class="bulk-preview-head">Preview — first ${Math.min(5, items.length)} of ${items.length}</div>` +
      items.slice(0, 5).map((it) => `<div class="bulk-preview-row">
        <span class="bulk-preview-url">${esc(it.url)}</span>
        <span class="bulk-preview-creator">${esc(it.creatorName || "auto-detect")}</span></div>`).join("");
  };
  ["#bulk-links", "#bulk-creator", "#bulk-caption"].forEach((sel) =>
    bd.querySelector(sel).addEventListener("input", refreshBulkPreview));
  bd.querySelector("#bulk-close-btn").onclick = closeOverlay;
  bulkForm.onsubmit = async (e) => {
    e.preventDefault();
    const items = parseBulkReels(bd.querySelector("#bulk-links").value, bulkDefaults());
    if (!items.length) return showBulkErr("Paste at least one video link");
    if (items.length > 200) return showBulkErr(`That is ${items.length} links — bulk add takes up to 200 at a time. Split the list and add the rest next.`);
    const btn = bd.querySelector("#bulk-save-btn");
    const done = setBusy(btn, `Adding ${items.length} reels…`); if (!done) return;
    showBulkErr("");
    bulkResult.hidden = true;
    try {
      const d = await postJson("/api/reels/bulk", { items });
      bulkResult.hidden = false;
      bulkResult.innerHTML = `
        <div class="bulk-summary">
          <span class="bulk-stat ok"><b>${d.added}</b> added</span>
          <span class="bulk-stat"><b>${d.skippedDuplicates}</b> duplicates skipped</span>
          <span class="bulk-stat ${d.failed.length ? "bad" : ""}"><b>${d.failed.length}</b> failed</span>
        </div>
        ${d.failed.length ? `<div class="bulk-failed">${d.failed.map((f) =>
          `<div class="bulk-failed-row"><span class="bulk-preview-url">${esc(f.url || "(empty)")}</span>
           <span class="bulk-failed-why">${esc(f.error)}</span></div>`).join("")}</div>` : ""}
        ${d.added ? `<button type="button" class="btn bulk-view-btn" id="bulk-view-btn">View reels</button>` : ""}`;
      const viewBtn = bulkResult.querySelector("#bulk-view-btn");
      if (viewBtn) viewBtn.onclick = () => {
        closeOverlay();
        if (location.hash.startsWith("#/reels")) route(true);
        else location.hash = "#/reels";
      };
      if (d.added) toast(`${d.added} reel${d.added === 1 ? "" : "s"} added ✓`);
      if (!d.failed.length) bd.querySelector("#bulk-links").value = "";
      refreshBulkPreview();
    } catch (err) { showBulkErr(err.message); }
    done();
  };
}
/* ---------- Home videos: inline feed posts only (no shelf section) ----------
   Creator name/avatar are plain-text credit only — never a link (owner
   order: clicking creator profile must go nowhere). Inline players are
   always muted; sound lives only in the Reels tab. One inline player at
   a time, destroyed when scrolled away — sound can never mix. */
function homePosterImg(r, cls) {
  const poster = reelPosterUrl(r.embedUrl);
  const hue = hueOf({ displayName: r.creatorName });
  return `<span class="${cls}" style="background:linear-gradient(160deg,hsl(${hue},62%,42%),hsl(${(hue + 70) % 360},68%,30%))">
    ${poster ? `<img src="${esc(poster)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="if(this.src.includes('oardefault'))this.src=this.src.replace('oardefault','hqdefault');else this.remove()">` : `<span class="home-reel-initial" aria-hidden="true">${esc((r.caption || r.creatorName || "?").trim()[0] || "?").toUpperCase()}</span>`}
  </span>`;
}
function profileVideoCard(r) {
  return `<button type="button" class="home-reel-card" data-open-reel="${r.id}" aria-label="Watch reel">
    ${homePosterImg(r, "home-reel-media")}
    <span class="home-reel-shade" aria-hidden="true"></span>
    <span class="home-reel-play" aria-hidden="true">${icon("play")}</span>
    <span class="home-reel-views">${icon("play")}<span>${fmtCount(r.viewCount)}</span></span>
    <span class="home-reel-text">
      ${r.caption ? `<span class="home-reel-caption">${esc(r.caption)}</span>` : ""}
    </span>
  </button>`;
}
async function loadHomeReels() {
  // v100: newsfeed-e alada reels shelf/section nai. Video gula shudhu
  // feed-er bhitore normal post-er moto inline ashe (insertInlineReels),
  // tai ekhane kono shelf DOM render hoy na — shudhu pool load hoy.
  // v86 retry thaklo: ekta slow/failed call-e inline video hariye jabe na.
  let d = null, lastErr = null;
  for (let attempt = 0; attempt < 3 && !d; attempt++) {
    try {
      const seed = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
      d = await api(`/api/reels?limit=${pageLimit(12, 6)}&seed=${encodeURIComponent(seed)}`, { timeoutMs: 12000 });
    } catch (e) {
      lastErr = e;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
    }
  }
  if (!d) { homeReelsState = "error"; return false; }
  noteReelsTotal(d); startReelsFreshness();
  homeReels = d.reels || [];
  warmReelOrigins(homeReels.slice(0, 4)); // v123 inline play fast
  homeReelsState = homeReels.length ? "ok" : "empty";
  insertInlineReels();
  return true;
}
function homeInlineCard(r) {
  // v100: inline video = normal feed post. Header, full-width media,
  // icon action row, likes, caption — alada section/card look nai.
  return `<article class="card post home-video-post" data-home-reel="${r.id}" data-kind="${r.kind}" data-embed="${esc(r.embedUrl)}">
    <div class="post-head home-video-head">
      <span class="post-ava home-video-ava" aria-hidden="true">${icon("play")}</span>
      <div class="who"><div class="name">Reels</div>
      <div class="meta"><span>${timeAgo(r.createdAt)}</span></div></div>
      <button type="button" class="iconbtn subtle" data-open-reel="${r.id}" aria-label="Open in Reels">${icon("dots")}</button>
    </div>
    <div class="home-video-stage">
      ${homePosterImg(r, "home-video-poster")}
      <div class="home-video-player"></div>
      <button type="button" class="home-video-open" data-open-reel="${r.id}" aria-label="Watch in Reels">
        <span class="home-video-play">${icon("play")}</span>
        <span class="home-video-views">${icon("play")}${fmtCount(r.viewCount)}</span>
      </button>
    </div>
    <div class="post-actions home-video-actions">
      <button type="button" data-home-like class="${r.likedByMe ? "liked" : ""}" aria-label="Like">${icon("heart")}<span>Like</span></button>
      <button type="button" data-home-comments aria-label="Comment">${icon("comment")}<span>Comment</span></button>
    </div>
    <div class="post-stats home-video-stats">
      <span class="stats-left">${r.likeCount ? `${fmtCount(r.likeCount)} like${r.likeCount > 1 ? "s" : ""}` : ""}</span>
      <span class="stats-comments">${r.commentCount ? `${fmtCount(r.commentCount)} comment${r.commentCount > 1 ? "s" : ""}` : ""}</span>
    </div>
    ${r.caption ? `<div class="home-video-caption">${esc(r.caption)}</div>` : ""}
  </article>`;
}
function homeMutedSrc(r) {
  const url = new URL(r.embedUrl);
  const kind = reelPlayerKind(r.embedUrl);
  if (kind === "yt") {
    const id = url.pathname.split("/").filter(Boolean).pop();
    url.searchParams.set("autoplay", "1");
    url.searchParams.set("mute", "1");
    url.searchParams.set("playsinline", "1");
    url.searchParams.set("rel", "0");
    url.searchParams.set("controls", "0");
    url.searchParams.set("iv_load_policy", "3");
    url.searchParams.set("loop", "1");
    url.searchParams.set("vq", reelStartQuality()); // v123 home inline-o fast start
    if (id) url.searchParams.set("playlist", id);
    url.searchParams.set("enablejsapi", "1");
    url.searchParams.set("origin", location.origin);
  } else if (kind === "pt" || kind === "arc") {
    url.searchParams.set("autoplay", "1");
    url.searchParams.set("muted", "1");
  }
  return url.href;
}
// v121: home inline video kachakachi ashle-i preload (muted+paused),
// screen-e ashle JS API play — direct play, loading part na.
function preloadHomeReel(card) {
  if (document.hidden) return;
  const kind = reelPlayerKind(card.dataset.embed);
  if (card.dataset.kind !== "video" && kind !== "yt") return;
  const box = card.querySelector(".home-video-player");
  if (box.firstElementChild) return;
  if (card.dataset.kind === "video") {
    const v = document.createElement("video");
    v.src = card.dataset.embed; v.muted = true; v.loop = true;
    v.playsInline = true; v.preload = "auto";
    const poster = reelPosterUrl(card.dataset.embed);
    if (poster) v.poster = poster;
    v.setAttribute("playsinline", ""); v.setAttribute("aria-label", "Reel video");
    v.addEventListener("playing", () => card.classList.add("playing"));
    box.appendChild(v);
  } else {
    const f = document.createElement("iframe");
    f.src = reelPreloadSrc(card.dataset.embed);
    f.title = "Reel video"; f.loading = "eager";
    f.allow = "accelerometer; autoplay; encrypted-media; picture-in-picture; fullscreen";
    f.setAttribute("sandbox", "allow-scripts allow-same-origin allow-presentation");
    f.allowFullscreen = true;
    f.referrerPolicy = "strict-origin-when-cross-origin";
    f.addEventListener("load", () => {
      if (f.contentWindow) f.contentWindow.postMessage(
        JSON.stringify({ event: "listening", id: card.dataset.homeReel }), "*");
      applyReelStartQuality(card, true);
      if (f.contentWindow) f.contentWindow.postMessage(
        JSON.stringify({ event: "command", func: "pauseVideo", args: [] }), "*");
    }, { once: true });
    box.appendChild(f);
  }
}
function unloadHomeReel(card) {
  const box = card.querySelector(".home-video-player");
  const v = box.querySelector("video");
  if (v) { v.pause(); v.muted = true; v.removeAttribute("src"); v.load(); }
  const f = box.querySelector("iframe");
  if (f) f.removeAttribute("src");
  box.innerHTML = "";
  card.classList.remove("playing");
  delete card.dataset.activated;
  delete card.dataset.startQuality;
}
function stopHomeReels(except = null) {
  document.querySelectorAll("[data-home-reel]").forEach((c) => {
    if (c !== except) unloadHomeReel(c);
  });
}
function activateHomeReel(card) {
  if (document.hidden || card.dataset.activated) return;
  const kind = reelPlayerKind(card.dataset.embed);
  // Only players we can guarantee muted autoplay inline; others keep the
  // poster + tap-to-open-Reels (their tap plays with sound there).
  if (card.dataset.kind !== "video" && !["yt", "pt", "arc"].includes(kind)) return;
  card.dataset.activated = "1";
  stopHomeReels(card);
  const box = card.querySelector(".home-video-player");
  const preF = box.querySelector("iframe");
  const preV = box.querySelector("video");
  if (preV) {
    preV.muted = true;
    preV.play().catch(() => {});
    setTimeout(() => { if (card.dataset.activated) card.classList.add("playing"); }, 3000);
  } else if (preF && kind === "yt") {
    // Preloaded: reload na, JS API play diye direct play.
    const cmd = (func) => preF.contentWindow &&
      preF.contentWindow.postMessage(JSON.stringify({ event: "command", func, args: [] }), "*");
    const go = () => {
      if (!card.dataset.activated || document.hidden) return;
      if (preF.contentWindow) preF.contentWindow.postMessage(
        JSON.stringify({ event: "listening", id: card.dataset.homeReel }), "*");
      applyReelStartQuality(card);
      cmd("mute"); cmd("playVideo");
    };
    go(); [300, 900, 1800].forEach((ms) => setTimeout(go, ms));
    setTimeout(() => { if (card.dataset.activated) card.classList.add("playing"); }, 4500);
  } else if (!box.firstElementChild) {
    if (card.dataset.kind === "video") {
      const v = document.createElement("video");
      v.src = card.dataset.embed; v.muted = true; v.loop = true;
      v.playsInline = true; v.autoplay = true; v.preload = "auto";
      v.setAttribute("playsinline", ""); v.setAttribute("aria-label", "Reel video");
      v.addEventListener("playing", () => card.classList.add("playing"));
      box.appendChild(v);
      v.play().catch(() => {});
      setTimeout(() => { if (card.dataset.activated) card.classList.add("playing"); }, 3000);
    } else {
      const f = document.createElement("iframe");
      f.src = homeMutedSrc({ embedUrl: card.dataset.embed });
      f.title = "Reel video"; f.loading = "eager";
      f.allow = "accelerometer; autoplay; encrypted-media; picture-in-picture; fullscreen";
      f.setAttribute("sandbox", "allow-scripts allow-same-origin allow-presentation");
      f.allowFullscreen = true;
      f.referrerPolicy = "strict-origin-when-cross-origin";
      f.addEventListener("load", () => {
        if (f.contentWindow) f.contentWindow.postMessage(
          JSON.stringify({ event: "listening", id: card.dataset.homeReel }), "*");
        // Poster thake jotokkhon na playing state ashe (fallback 4.5s).
        setTimeout(() => { if (card.dataset.activated) card.classList.add("playing"); }, 4500);
      }, { once: true });
      box.appendChild(f);
      if (kind !== "yt") card.classList.add("playing");
    }
  }
  countReelView(card.dataset.homeReel);
}
function observeHomeReels() {
  if (!homeReelObserver) {
    homeReelObserver = new IntersectionObserver((entries) => {
      for (const en of entries) {
        if (en.isIntersecting && en.intersectionRatio >= 0.6) activateHomeReel(en.target);
        else if (en.isIntersecting && en.intersectionRatio >= 0.15) preloadHomeReel(en.target);
        else if (en.intersectionRatio < 0.05) unloadHomeReel(en.target);
      }
    }, { threshold: [0.05, 0.15, 0.6], rootMargin: "1200px 0px" });
  }
  document.querySelectorAll("[data-home-reel]:not([data-observed])").forEach((c) => {
    c.dataset.observed = "1"; homeReelObserver.observe(c);
  });
}
function wireHomeReel(card) {
  const id = card.dataset.homeReel;
  card.querySelectorAll("[data-open-reel]").forEach((b) =>
    b.onclick = () => openReel(id));
  const likeBtn = card.querySelector("[data-home-like]");
  likeBtn.onclick = async () => {
    if (!me) return promptLogin();
    const was = likeBtn.classList.contains("liked");
    likeBtn.classList.toggle("liked", !was);
    try {
      const d = await postJson(`/api/reels/${id}/like`, {});
      likeBtn.classList.toggle("liked", d.liked);
    } catch (e) { likeBtn.classList.toggle("liked", was); toast(e.message); }
  };
  card.querySelector("[data-home-comments]").onclick = () => me ? openReelComments(card, id) : promptLogin();
}
// Inline video post after every 4 feed posts, cycling the
// shuffled home reels. Inserted once per slot; realtime prepends and
// load-more never duplicate a slot.
function insertInlineReels() {
  const list = document.getElementById("feedlist");
  if (!list || !homeReels.length) return;
  const posts = [...list.querySelectorAll(":scope > .post")];
  while (posts.length >= (homeInlineIdx + 1) * 4) {
    const slot = homeInlineIdx;
    const anchor = posts[(slot + 1) * 4 - 1];
    if (!anchor || list.querySelector(`[data-inline-slot="${slot}"]`)) { homeInlineIdx++; continue; }
    const r = homeReels[slot % homeReels.length];
    anchor.insertAdjacentHTML("afterend", homeInlineCard(r));
    const card = anchor.nextElementSibling;
    card.dataset.inlineSlot = String(slot);
    wireHomeReel(card);
    homeInlineIdx++;
  }
  observeHomeReels();
}

/* ---------- guest videos: open for everyone, login for actions ---------- */
function promptLogin() {
  toast("Log in to like and comment");
  location.hash = "#/login";
  renderAuth("login");
}
function guestShell(active) {
  window.__dnjBooted = true; if (window.__dnjBootTimer) clearTimeout(window.__dnjBootTimer);
  if (shellFor === "guest" && document.getElementById("view")) {
    document.querySelectorAll("[data-tab]").forEach((b) =>
      b.classList.toggle("active", b.dataset.tab === active));
    return;
  }
  shellFor = "guest";
  $app.innerHTML = `<div id="route-loading" class="route-loading" hidden></div>
  <header class="topbar">
    <a class="logo" href="#/" aria-label="${esc(APP_NAME)} home"><img src="/logo-mark.svg" alt=""><span>dnj<b>book</b></span></a>
    <div class="top-actions">
      <button class="iconbtn" data-theme-toggle aria-label="Toggle dark mode"></button>
      <button class="btn small" id="guest-login">Log in</button>
    </div>
  </header>
  <div class="layout guest-layout">
    <main class="feedcol" id="view"></main>
  </div>
  <nav class="bottomnav guest-nav" aria-label="Videos">
    <button data-go="#/" data-tab="feed" class="${active === "feed" ? "active" : ""}" aria-label="Home videos"><span class="nav-ic">${icon("home")}</span><span class="nav-label">Videos</span></button>
    <button data-go="#/reels" data-tab="reels" class="${active === "reels" ? "active" : ""}" aria-label="Reels"><span class="nav-ic">${icon("play")}</span><span class="nav-label">Reels</span></button>
    <button id="guest-login-nav" aria-label="Log in"><span class="nav-ic">${icon("user")}</span><span class="nav-label">Log in</span></button>
  </nav>`;
  applyTheme(currentTheme());
  document.querySelector("[data-theme-toggle]").onclick = toggleTheme;
  document.querySelectorAll("[data-go]").forEach((el) => (el.onclick = () => (location.hash = el.dataset.go)));
  document.getElementById("guest-login").onclick = promptLogin;
  document.getElementById("guest-login-nav").onclick = promptLogin;
}
async function viewGuestHome(view) {
  homeReels = []; homeInlineIdx = 0;
  // v100: guest home-o newsfeed-er motoi — heading/shelf section nai,
  // video gula full-width inline post hishebe ashe.
  view.innerHTML = `<div id="guest-videos" class="feed-newsfeed">${postSkeleton()}${postSkeleton()}</div>`;
  const loaded = await loadHomeReels();
  const box = document.getElementById("guest-videos");
  if (!box) return;
  if (!homeReels.length) {
    // "No videos yet" ONLY when the API really returned an empty pool.
    box.innerHTML = loaded && homeReelsState === "empty"
      ? `<div class="card">${emptyState("play", "No videos yet.<br>Check back soon!")}</div>`
      : `<div class="card">${emptyState("play", "Videos load hoy nai — net slow hote pare.")}
          <button type="button" class="btn" data-retry-reels>Retry</button></div>`;
    const rb = box.querySelector("[data-retry-reels]");
    if (rb) rb.onclick = () => viewGuestHome(view);
    return;
  }
  box.innerHTML = homeReels.map(homeInlineCard).join("");
  box.querySelectorAll("[data-home-reel]").forEach(wireHomeReel);
  observeHomeReels();
}

async function viewReels(view) {
  reelsCursor = null; reelsLoadingMore = false;
  // Fresh shuffle every time Reels is opened/refreshed: same reel should
  // not come first repeatedly; pagination keeps this session's order.
  reelsSeed = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  if (reelsObserver) { reelsObserver.disconnect(); reelsObserver = null; }
  view.innerHTML = `
    <div class="reels-screen">
      <div class="reels-feed" id="reels-feed">${reelSkeleton()}</div>
      <div class="reels-head">
        <h1>Reels</h1>
        <span class="reels-head-actions">
        ${me ? `<button class="reels-add" id="upload-reel-btn" aria-label="Upload video">${icon("upload")}<span>Upload</span></button>` : ""}
        ${me && me.isAdmin ? `<button class="reels-add" id="add-reel-btn" aria-label="Add reel">${icon("plus")}<span>Add</span></button>` : ""}
        </span>
      </div>
      <button type="button" id="new-videos-pill" class="new-videos-pill" hidden></button>
    </div>`;
  const addBtn = document.getElementById("add-reel-btn");
  if (addBtn) addBtn.onclick = openAddReel;
  const upBtn = document.getElementById("upload-reel-btn");
  if (upBtn) upBtn.onclick = openUploadReel;
  const startId = pendingReelId; pendingReelId = null;
  let d;
  try {
    d = await api(`/api/reels?limit=${pageLimit(20, 8)}&seed=${encodeURIComponent(reelsSeed)}${startId ? `&start=${encodeURIComponent(startId)}` : ""}`, { timeoutMs: 12000 });
  } catch {
    await new Promise((r) => setTimeout(r, 800));
    d = await api(`/api/reels?limit=${pageLimit(20, 8)}&seed=${encodeURIComponent(reelsSeed)}${startId ? `&start=${encodeURIComponent(startId)}` : ""}`, { timeoutMs: 12000 });
  }
  noteReelsTotal(d); startReelsFreshness();
  reelsCursor = d.nextCursor;
  const feed = document.getElementById("reels-feed");
  if (!feed) return;
  if (!d.reels.length) {
    feed.innerHTML = `<div class="card reels-empty">${emptyState("play",
      me && me.isAdmin ? "No reels yet.<br>Tap <b>Add reel</b> and paste a video link — unlimited, zero storage."
                 : "No reels yet.<br>Your team admin will add videos here soon.")}
      ${me ? `<button class="btn" id="upload-reel-empty">${icon("upload")} Upload video</button>` : ""}
      ${me && me.isAdmin ? `<button class="btn" id="add-reel-empty">${icon("plus")} Add first reel</button>` : ""}</div>`;
    const b = document.getElementById("add-reel-empty");
    if (b) b.onclick = openAddReel;
    const ub = document.getElementById("upload-reel-empty");
    if (ub) ub.onclick = openUploadReel;
    return;
  }
  warmReelOrigins(d.reels.slice(0, 5)); // v123 first play-er age connection warm
  feed.innerHTML = d.reels.map(reelCard).join("") +
    (reelsCursor ? `<div id="reels-sentinel" class="reels-sentinel" aria-hidden="true"></div>` : "");
  wireReelCards(feed);
  observeReels(feed);
  const first = feed.querySelector(".reel[data-reel]");
  if (first) setActiveReel(first);
}

/* ---------- views ---------- */
async function viewSinglePost(view, postId) {
  view.innerHTML = postSkeleton();
  const { post } = await api(`/api/posts/${encodeURIComponent(postId)}`);
  view.innerHTML = `<div class="single-post-head"><button class="btn gray" onclick="location.hash='#/'">${icon("back")} Back to feed</button></div>` + postCard(post);
}

/* ============================================================
   v103 REAL STORIES — image + music.
   AI story: friend/motivational 1000 concept, prottekta alada
   chobi+lekha+music. User story: nijer chobi + caption + music
   pick/preview ba nijer MP3 link, 24 ghonta. Viewer-e music
   baje (tap gesture), 5s por auto next, ekta sound-i ekbare.
   ============================================================ */
let storyList = [], storyMusicList = [], storyMusicCategories = [], storyMusicNote = "", storyEffectList = [], storyAudio = null, storyTimer = null, storyAudioToken = 0;
// v107/v108 music baje na fix (priority): EKTA shared audio element
// DOM-e rakha + reuse hoy. Prottek story/preview-te new Audio()
// banale phone WebView/Safari autoplay block kore (gesture-unlock
// element-e thake, notun-e na). Seek nai — 0s theke same-origin
// proxy diye baje; proxy stall/fail hole direct source fallback,
// tao na hole cache-bust proxy retry. Play promise resolve manei
// sound hocche na — paused/readyState check kore confirm hoy.
function getStoryAudio() {
  if (!storyAudio) {
    storyAudio = document.createElement("audio");
    storyAudio.id = "dnj-story-audio";
    storyAudio.preload = "auto";
    storyAudio.setAttribute("playsinline", "");
    storyAudio.setAttribute("webkit-playsinline", "");
    storyAudio.hidden = true;
    document.body.appendChild(storyAudio);
  }
  return storyAudio;
}
async function playStoryMusic(music, { loop = false } = {}) {
  const a = getStoryAudio();
  const src = music && music.url;
  if (!src) return false;
  const token = ++storyAudioToken;
  a.loop = !!loop; a.muted = false; a.volume = 1;
  const attempt = async (url) => {
    if (token !== storyAudioToken) return false;
    if (a.dataset.src !== url) {
      a.dataset.src = url;
      a.src = new URL(url, location.href).href;
      try { a.load(); } catch {}
    }
    let timer = null;
    const played = await Promise.race([
      a.play().then(() => true).catch(() => false),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), 2200); }),
    ]);
    clearTimeout(timer);
    if (!played || token !== storyAudioToken) return false;
    await new Promise((resolve) => setTimeout(resolve, 300));
    return token === storyAudioToken && !a.paused && a.readyState >= 2;
  };
  if (await attempt(src)) return true;
  if (token !== storyAudioToken) return false;
  const direct = music.directUrl || "";
  if (direct && direct !== src && await attempt(direct)) return true;
  if (token !== storyAudioToken) return false;
  // Shesh chesta: proxy cache-bust (purano cached 401/error atke thakle)
  if (String(src).startsWith("/api/story-audio/"))
    return attempt(src + (src.includes("?") ? "&" : "?") + "v=111");
  return false;
}
function stopStoryMedia() {
  storyAudioToken++;
  if (storyTimer) { clearTimeout(storyTimer); storyTimer = null; }
  if (storyAudio) { try { storyAudio.pause(); } catch {} } // element rakha: unlock thake
  document.querySelectorAll(".story-viewer video").forEach((v) => { try { v.pause(); } catch {} });
}
function storyImg(st) { return st.photoId ? photoUrl(st.photoId) : st.imageUrl; }
async function loadStoriesRow() {
  try {
    const d = await api("/api/stories");
    storyList = d.stories || []; storyMusicList = d.music || []; storyMusicCategories = d.musicCategories || storyMusicCategories; storyMusicNote = d.musicNote || storyMusicNote; storyEffectList = d.effects || storyEffectList;
    const row = document.getElementById("stories");
    if (!row) return;
    row.querySelectorAll("[data-story-idx]").forEach((e) => e.remove());
    row.insertAdjacentHTML("beforeend", storyList.slice(0, 18).map((st, i) => `
      <div class="story" data-story-idx="${i}" title="${esc(st.author.displayName)}">
        <span class="story-media"><img src="${esc(storyImg(st))}" alt="" loading="lazy" decoding="async">${st.mediaType === "video" ? '<span class="story-vbadge">▶</span>' : ""}</span>
        <span class="sname">${esc(st.mine ? "Your story" : st.author.displayName.split(" ")[0])}</span></div>`).join(""));
    row.querySelectorAll("[data-story-idx]").forEach((el) =>
      el.onclick = () => openStoryViewer(Number(el.dataset.storyIdx)));
  } catch {}
}
function openStoryViewer(startIdx) {
  stopStoryMedia();
  let idx = startIdx;
  const wrap = document.createElement("div");
  wrap.className = "story-viewer";
  document.body.appendChild(wrap);
  document.body.classList.add("overlay-open");
  const close = () => { stopStoryMedia(); wrap.remove(); document.body.classList.remove("overlay-open"); };
  const show = () => {
    const st = storyList[idx];
    if (!st) return close();
    stopStoryMedia();
    const style = st.style || { pos: "bottom", color: "#fff", size: 26 };
    const dur = st.mediaType === "video" ? 15 : 6;
    wrap.innerHTML = `<div class="story-stage">
      <div class="story-progress">${storyList.slice(0, 18).map((_, i) =>
        `<span class="${i < idx ? "done" : i === idx ? "now" : ""}" style="--dur:${dur}s"></span>`).join("")}</div>
      <div class="story-head">${avatarHtml(st.author, "sm")}
        <div class="grow"><div class="story-author">${esc(st.author.displayName)}${aiBadge(st.author)}</div>
        <div class="story-theme">${esc(st.theme || "Story")}${st.music ? " · ♪ " + esc(st.music.title) : ""}</div></div>
        ${st.music ? `<button class="story-iconbtn" data-mute aria-label="Music on/off">♪</button>` : ""}
        ${st.mine ? `<button class="story-iconbtn" data-del aria-label="Delete story">${icon("trash")}</button>` : ""}
        <button class="story-iconbtn" data-close aria-label="Close">✕</button></div>
      ${st.mediaType === "video" && st.videoUrl
        ? `<video class="story-full fx-${esc((st.effect || {}).id || "none")}" src="${esc(st.videoUrl)}" poster="${esc(storyImg(st))}" autoplay muted loop playsinline></video>`
        : `<img class="story-full fx-${esc((st.effect || {}).id || "none")}" src="${esc(storyImg(st))}" alt="">`}
      ${st.music ? `<div class="story-song">♪ ${esc(st.music.title)}${st.music.artist ? " · " + esc(st.music.artist) : st.music.category ? " · " + esc(st.music.category) : ""}</div>` : ""}
      ${st.caption ? `<div class="story-caption pos-${style.pos}" style="color:${esc(style.color)};font-size:${Number(style.size) || 26}px">${esc(st.caption)}</div>` : ""}
      ${storyOverlaysHtml(st.overlays)}
      <button class="story-nav prev" data-prev aria-label="Previous story"></button>
      <button class="story-nav next" data-next aria-label="Next story"></button></div>`;
    wrap.querySelector("[data-close]").onclick = close;
    wrap.querySelector("[data-prev]").onclick = () => { idx = Math.max(0, idx - 1); show(); };
    wrap.querySelector("[data-next]").onclick = () => { idx++; show(); };
    const del = wrap.querySelector("[data-del]");
    if (del) del.onclick = async () => {
      try { await api("/api/stories/" + encodeURIComponent(st.id), { method: "DELETE" });
        storyList.splice(idx, 1); toast("Story deleted"); loadStoriesRow(); show();
      } catch (e) { toast(e.message); }
    };
    if (st.music && st.music.url) {
      const mute = wrap.querySelector("[data-mute]");
      // autoplay block hole ♪ off dekhabe — tap korlei (gesture) bajbe
      playStoryMusic(st.music, { loop: true }).then((ok) => {
        if (mute && storyList[idx] === st) mute.classList.toggle("off", !ok);
      });
      if (mute) mute.onclick = () => {
        const a = getStoryAudio();
        if (a.paused) playStoryMusic(st.music, { loop: true })
          .then((ok) => mute.classList.toggle("off", !ok));
        else { a.pause(); mute.classList.add("off"); }
      };
    }
    storyTimer = setTimeout(() => { idx++; show(); }, dur * 1000);
  };
  show();
}
/* v105 story editor: full-screen camera/editor, inspired-style
   system (interface-e onno platform-er name/icon nai). Camera live
   preview + flip + flash + tap photo / hold video, gallery, text
   mode gradient, right tool rail: text / sticker / music / effect /
   draw / link. Overlay drag kore bosano jay, viewer-e same render. */
const SE_GRADIENTS = [
  "linear-gradient(160deg,#feda75,#fa7e1e 35%,#d62976 65%,#962fbf)",
  "linear-gradient(160deg,#0095f6,#962fbf)", "linear-gradient(160deg,#0f1d38,#0095f6)",
  "linear-gradient(160deg,#ff3040,#ff7a1a)", "linear-gradient(160deg,#11998e,#38ef7d)",
  "linear-gradient(160deg,#232526,#414345)", "linear-gradient(160deg,#fc4a1a,#f7b733)",
  "linear-gradient(160deg,#8e2de2,#ff6a00)",
];
const SE_COLORS = ["#ffffff", "#000000", "#ff3040", "#ff7a1a", "#feda75", "#38ef7d", "#0095f6", "#962fbf", "#ff6ab5"];
const SE_FONTS = [["classic", "Classic"], ["modern", "Modern"], ["neon", "Neon"], ["typewriter", "Type"], ["hand", "Hand"]];
const SE_STICKERS = ["😍", "🔥", "❤️", "😂", "🥰", "✨", "🎉", "😎", "🥳", "💯", "🌸", "☕", "🎵", "📍 Dhaka", "🕐 " , "📅 ", "❓ Question", "📊 Poll", "@mention", "#hashtag", "💬 Add yours", "⭐", "🌙", "☀️"];
function storyOverlaysHtml(list) {
  return (list || []).map((o) => {
    if (o.type === "draw") return `<svg class="story-draw-view" viewBox="0 0 100 100" preserveAspectRatio="none"><polyline points="${o.points.map((q) => q[0] + "," + q[1]).join(" ")}" fill="none" stroke="${esc(o.color)}" stroke-width="${Number(o.width) / 3}" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></svg>`;
    return `<div class="story-ov font-${esc(o.font || "classic")}${o.bg ? " has-bg" : ""}${o.type === "sticker" ? " is-sticker" : ""}" style="left:${Number(o.x)}%;top:${Number(o.y)}%;color:${esc(o.color)};font-size:${Number(o.size)}px;transform:translate(-50%,-50%) rotate(${Number(o.rot) || 0}deg)">${esc(o.text)}</div>`;
  }).join("");
}
async function openCreateStory() {
  stopStoryMedia();
  if (!storyMusicList.length || !storyEffectList.length) {
    try { const d = await api("/api/stories"); storyMusicList = d.music || storyMusicList;
      storyMusicCategories = d.musicCategories || storyMusicCategories; storyMusicNote = d.musicNote || storyMusicNote;
      storyEffectList = d.effects || storyEffectList; storyList = d.stories || storyList; } catch {}
  }
  const wrap = document.createElement("div");
  wrap.className = "story-editor";
  wrap.setAttribute("role", "dialog"); wrap.setAttribute("aria-label", "Create story");
  wrap.innerHTML = `<div class="se-stage">
    <div class="se-bg" data-bg></div>
    <video class="se-media" data-cam autoplay muted playsinline hidden></video>
    <img class="se-media" data-img alt="" hidden>
    <video class="se-media" data-vid autoplay muted loop playsinline hidden></video>
    <canvas class="se-draw" data-draw></canvas>
    <div class="se-overlays" data-overlays></div>
    <div class="se-top">
      <button type="button" class="se-icon" data-close aria-label="Close">✕</button>
      <span class="se-top-mid" data-top-mid></span>
      <span class="se-top-right">
        <button type="button" class="se-icon" data-flash aria-label="Flash">⚡</button>
        <button type="button" class="se-icon" data-bg-cycle aria-label="Background" hidden>◐</button>
      </span>
    </div>
    <div class="se-rail" data-rail hidden>
      <button type="button" data-tool="text" aria-label="Text"><b>Aa</b></button>
      <button type="button" data-tool="sticker" aria-label="Stickers">☺</button>
      <button type="button" data-tool="music" aria-label="Music">♪</button>
      <button type="button" data-tool="effect" aria-label="Effects">✨</button>
      <button type="button" data-tool="draw" aria-label="Draw">✎</button>
      <button type="button" data-tool="link" aria-label="Links">🔗</button>
    </div>
    <div class="se-cam-msg" data-cam-msg hidden></div>
    <div class="se-panel" data-panel hidden></div>
    <div class="se-bottom" data-cam-bottom>
      <label class="se-gallery" aria-label="Gallery">${icon("image")}
        <input type="file" accept="image/*,video/mp4,video/webm" hidden data-file></label>
      <button type="button" class="se-shutter" data-shutter aria-label="Capture photo, hold for video"><span></span></button>
      <button type="button" class="se-icon se-flip" data-flip aria-label="Flip camera">⟳</button>
    </div>
    <div class="se-modes" data-modes>
      <button type="button" data-mode="text">CREATE</button>
      <button type="button" data-mode="camera" class="on">STORY</button>
      <label data-mode-gallery>GALLERY<input type="file" accept="image/*,video/mp4,video/webm" hidden data-file2></label>
    </div>
    <div class="se-postbar" data-postbar hidden>
      <button type="button" class="se-your" data-post>${avatarHtml(me, "sm")}<span>Your story</span></button>
      <button type="button" class="se-send" data-post2 aria-label="Post story">➤</button>
    </div>
  </div>`;
  document.body.appendChild(wrap);
  document.body.classList.add("overlay-open");
  const $ = (s) => wrap.querySelector(s);
  const stage = $(".se-stage"), bgEl = $("[data-bg]"), camEl = $("[data-cam]"),
    imgEl = $("[data-img]"), vidEl = $("[data-vid]"), drawEl = $("[data-draw]"),
    ovEl = $("[data-overlays]"), panel = $("[data-panel]"), rail = $("[data-rail]");
  let stream = null, facing = "user", flashOn = false, recorder = null, recTimer = null;
  let media = null; // {kind:'image'|'video'|'text', file, url, videoUrl}
  let overlays = [], selected = -1, effectId = "none";
  let musicId = "", musicUrl = "", bgIdx = 0, drawing = false, drawColor = "#ffffff", drawWidth = 5;
  let musicOffset = storyMusicList.length, musicQuery = "", musicCategory = "foryou", musicTotal = 0, musicHasMore = true, musicPlayingId = "", musicPreviewTimer = null;
  const close = () => { stopStoryMedia(); stopCam(); wrap.remove(); document.body.classList.remove("overlay-open"); };
  function stopCam() { if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; } }
  $("[data-close]").onclick = close;
  const setStageMedia = () => {
    bgEl.hidden = !(media && media.kind === "text");
    bgEl.style.background = SE_GRADIENTS[bgIdx % SE_GRADIENTS.length];
    imgEl.hidden = !(media && media.kind === "image");
    vidEl.hidden = !(media && media.kind === "video");
    camEl.hidden = !!media;
    if (media && media.kind === "image") imgEl.src = media.url;
    if (media && media.kind === "video") { vidEl.src = media.url; vidEl.play().catch(() => {}); }
    imgEl.className = "se-media fx-" + effectId;
    vidEl.className = "se-media fx-" + effectId;
    rail.hidden = !media;
    $("[data-postbar]").hidden = !media;
    $("[data-cam-bottom]").hidden = !!media;
    $("[data-modes]").hidden = !!media;
    $("[data-flash]").hidden = !!media;
    $("[data-bg-cycle]").hidden = !(media && media.kind === "text");
    $("[data-top-mid]").textContent = media ? "" : "";
    if (media) stopCam();
    renderOverlays();
  };
  function renderOverlays() {
    ovEl.innerHTML = overlays.map((o, i) => {
      if (o.type === "draw") return `<svg class="story-draw-view" viewBox="0 0 100 100" preserveAspectRatio="none"><polyline points="${o.points.map((q) => q[0] + "," + q[1]).join(" ")}" fill="none" stroke="${esc(o.color)}" stroke-width="${o.width / 3}" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></svg>`;
      return `<div class="story-ov se-ov font-${esc(o.font)}${o.bg ? " has-bg" : ""}${o.type === "sticker" ? " is-sticker" : ""}${i === selected ? " sel" : ""}" data-ov="${i}" style="left:${o.x}%;top:${o.y}%;color:${esc(o.color)};font-size:${o.size}px;transform:translate(-50%,-50%) rotate(${o.rot || 0}deg)">${esc(o.text)}${i === selected ? '<button type="button" class="se-ov-del" data-ov-del aria-label="Delete">✕</button>' : ""}</div>`;
    }).join("");
    ovEl.querySelectorAll("[data-ov]").forEach((el) => {
      el.addEventListener("pointerdown", (e) => {
        if (e.target.dataset.ovDel !== undefined && e.target.hasAttribute("data-ov-del")) return;
        const i = Number(el.dataset.ov); selected = i; renderOverlays();
        const r = stage.getBoundingClientRect(), o = overlays[i];
        const move = (ev) => { o.x = Math.max(4, Math.min(96, (ev.clientX - r.left) / r.width * 100));
          o.y = Math.max(4, Math.min(96, (ev.clientY - r.top) / r.height * 100));
          const n = ovEl.querySelector(`[data-ov="${i}"]`);
          if (n) { n.style.left = o.x + "%"; n.style.top = o.y + "%"; } };
        const up = () => { removeEventListener("pointermove", move); removeEventListener("pointerup", up); };
        addEventListener("pointermove", move); addEventListener("pointerup", up);
      });
    });
    const del = ovEl.querySelector("[data-ov-del]");
    if (del) del.onclick = (e) => { e.stopPropagation(); overlays.splice(selected, 1); selected = -1; renderOverlays(); };
  }
  const hidePanel = () => { panel.hidden = true; panel.innerHTML = ""; drawing = false; drawEl.classList.remove("active"); };
  const showPanel = (html) => { panel.innerHTML = html; panel.hidden = false; };
  const colorRow = (cur) => `<div class="se-colors">${SE_COLORS.map((c) =>
    `<button type="button" data-color="${c}" class="${c === cur ? "on" : ""}" style="background:${c}" aria-label="Color"></button>`).join("")}</div>`;
  function openText(editIdx) {
    const o = editIdx >= 0 ? overlays[editIdx]
      : { type: "text", text: "", x: 50, y: 42, size: 34, color: "#ffffff", font: "classic", bg: false, rot: 0 };
    showPanel(`<div class="se-panel-head"><b>Text</b><button type="button" data-done>Done</button></div>
      <textarea class="se-text-input" data-text rows="2" maxlength="90" placeholder="Type something...">${esc(o.text)}</textarea>
      <div class="se-fonts">${SE_FONTS.map(([id, n]) => `<button type="button" data-font="${id}" class="font-${id}${o.font === id ? " on" : ""}">${n}</button>`).join("")}</div>
      ${colorRow(o.color)}
      <label class="se-slider">Size <input type="range" min="16" max="72" value="${o.size}" data-size></label>
      <button type="button" class="se-chip${o.bg ? " on" : ""}" data-bg-toggle>Highlight</button>`);
    const sync = () => { o.text = panel.querySelector("[data-text]").value.trim();
      if (editIdx < 0 && o.text && !overlays.includes(o)) { overlays.push(o); selected = overlays.length - 1; }
      if (!o.text && overlays.includes(o)) { overlays.splice(overlays.indexOf(o), 1); selected = -1; }
      renderOverlays(); };
    panel.querySelector("[data-text]").oninput = sync;
    panel.querySelector("[data-size]").oninput = (e) => { o.size = Number(e.target.value); sync(); };
    panel.querySelectorAll("[data-font]").forEach((b) => b.onclick = () => { o.font = b.dataset.font;
      panel.querySelectorAll("[data-font]").forEach((x) => x.classList.toggle("on", x === b)); sync(); });
    panel.querySelectorAll("[data-color]").forEach((b) => b.onclick = () => { o.color = b.dataset.color;
      panel.querySelectorAll("[data-color]").forEach((x) => x.classList.toggle("on", x === b)); sync(); });
    panel.querySelector("[data-bg-toggle]").onclick = (e) => { o.bg = !o.bg; e.target.classList.toggle("on", o.bg); sync(); };
    panel.querySelector("[data-done]").onclick = hidePanel;
    setTimeout(() => panel.querySelector("[data-text]").focus(), 50);
  }
  function openStickers() {
    const nowD = new Date();
    const labels = SE_STICKERS.map((s) => s === "🕐 " ? "🕐 " + nowD.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
      : s === "📅 " ? "📅 " + nowD.toLocaleDateString([], { day: "numeric", month: "short" }) : s);
    showPanel(`<div class="se-panel-head"><b>Stickers</b><button type="button" data-done>Done</button></div>
      <div class="se-stickers">${labels.map((s) => `<button type="button" data-sticker="${esc(s)}">${esc(s)}</button>`).join("")}</div>`);
    panel.querySelector("[data-done]").onclick = hidePanel;
    panel.querySelectorAll("[data-sticker]").forEach((b) => b.onclick = () => {
      overlays.push({ type: "sticker", text: b.dataset.sticker, x: 50, y: 38, size: 34,
        color: "#ffffff", font: "modern", bg: true, rot: 0, kind: "sticker" });
      selected = overlays.length - 1; renderOverlays(); hidePanel();
    });
  }
  function stopMusicPreview() {
    if (musicPreviewTimer) { clearTimeout(musicPreviewTimer); musicPreviewTimer = null; }
    musicPlayingId = ""; stopStoryMedia();
  }
  function renderMusicChips() {
    const box = panel.querySelector("[data-music-cats]"); if (!box) return;
    const cats = storyMusicCategories.length ? storyMusicCategories
      : [{ id: "foryou", label: "For You" }, { id: "trending", label: "Trending" },
         { id: "Bollywood", label: "Bollywood" }, { id: "Bangla", label: "Bangla" }];
    box.innerHTML = cats.map((c) => `<button type="button" data-music-cat="${esc(c.id)}"
      class="${c.id === musicCategory ? "on" : ""}">${esc(c.label)}${c.count ? ` <small>${Number(c.count).toLocaleString()}</small>` : ""}</button>`).join("");
    box.querySelectorAll("[data-music-cat]").forEach((b) => b.onclick = () => {
      musicCategory = b.dataset.musicCat; renderMusicChips(); loadMusic(true); });
  }
  function renderMusicPanel() {
    const list = panel.querySelector("[data-music-list]"); if (!list) return;
    list.innerHTML = storyMusicList.map((m) => `<button type="button" class="story-music${m.id === musicId ? " selected" : ""}" data-music="${esc(m.id)}">
      <span class="story-music-cover" style="background:linear-gradient(135deg,hsl(${Number(m.coverHue) || 220} 85% 55%),hsl(${(Number(m.coverHue) || 220) + 60} 85% 45%))">♪</span>
      <span class="grow"><span class="story-music-title">${esc(m.title)}${m.trending ? ` <em class="story-trend">🔥 #${Number(m.trendRank) || ""}</em>` : ""}</span>
      <small>${esc(m.artist || m.category || "")} · ${esc(m.category || "")} · 0:30 preview</small></span>
      ${m.id === musicId ? '<span class="story-music-check">✓</span>' : ""}
      <span class="story-music-play" data-play="${esc(m.id)}">${musicPlayingId === m.id ? "❚❚" : "▶"}</span></button>`).join("") +
      `<button type="button" class="story-music${musicId ? "" : " selected"}" data-music=""><span class="grow">No music</span></button>` +
      (storyMusicList.length ? "" : `<div class="story-music-empty">Gaan paoa gelo na — onno naam / category try koro</div>`);
    const count = panel.querySelector("[data-music-count]");
    if (count) count.textContent = musicTotal
      ? `${storyMusicList.length.toLocaleString()} / ${musicTotal.toLocaleString()} songs` : "";
    const more = panel.querySelector("[data-music-more]");
    if (more) more.hidden = !musicHasMore;
    list.querySelectorAll("[data-music]").forEach((b) => b.onclick = () => {
      const id = b.dataset.music;
      if (!id) { musicId = ""; musicUrl = ""; stopMusicPreview(); renderMusicPanel(); return; }
      const m = storyMusicList.find((x) => x.id === id);
      const wasPlaying = musicPlayingId === id;
      musicId = id; musicUrl = "";
      if (musicPreviewTimer) { clearTimeout(musicPreviewTimer); musicPreviewTimer = null; }
      if (wasPlaying) stopStoryMedia();
      if (m && !wasPlaying) {
        musicPlayingId = id;
        playStoryMusic(m).then((ok) => {
          if (!ok && musicPlayingId === id) {
            musicPlayingId = ""; renderMusicPanel();
            toast("Music bajlo na — abar tap koro");
          }
        });
        musicPreviewTimer = setTimeout(() => { stopMusicPreview(); renderMusicPanel(); },
          (Number(m.previewSeconds) || 30) * 1000);
      }
      renderMusicPanel();
    });
  }
  async function loadMusic(reset) {
    try { const d = await api("/api/stories/music?offset=" + (reset ? 0 : musicOffset) +
        "&category=" + encodeURIComponent(musicCategory) + "&q=" + encodeURIComponent(musicQuery));
      if (reset) storyMusicList = d.music || [];
      else { const seen = new Set(storyMusicList.map((m) => m.id));
        storyMusicList = storyMusicList.concat((d.music || []).filter((m) => !seen.has(m.id))); }
      musicOffset = d.nextOffset ?? storyMusicList.length;
      musicTotal = d.total || storyMusicList.length;
      musicHasMore = !!d.hasMore;
      if (d.categories) storyMusicCategories = d.categories;
      if (d.note) storyMusicNote = d.note;
      if (d.effects) storyEffectList = d.effects;
      renderMusicChips(); renderMusicPanel();
    } catch {}
  }
  function openMusic() {
    stopCam();
    showPanel(`<div class="se-panel-head"><b>♪ Music (5000+)</b><button type="button" data-done>Done</button></div>
      <input class="field se-field" data-music-search placeholder="Search gaan, Bollywood, Bangla, prem, adda, বৃষ্টি...">
      <div class="se-music-cats" data-music-cats></div>
      <div class="se-music-note">${esc(storyMusicNote || "Free instrumental preview — original gan na. Nijer MP3 link dile original bajbe.")}</div>
      <div class="story-music-list se-music-list" data-music-list></div>
      <div class="se-music-foot"><span data-music-count></span>
      <button type="button" class="btn ghost" data-music-more>More songs</button></div>`);
    panel.querySelector("[data-done]").onclick = () => { stopMusicPreview(); hidePanel(); };
    let t = null;
    panel.querySelector("[data-music-search]").oninput = (e) => { clearTimeout(t);
      t = setTimeout(() => { musicQuery = e.target.value.trim(); loadMusic(true); }, 350); };
    panel.querySelector("[data-music-more]").onclick = () => loadMusic(false);
    renderMusicChips(); renderMusicPanel(); loadMusic(true);
  }
  function openEffects() {
    showPanel(`<div class="se-panel-head"><b>✨ Effects</b><button type="button" data-done>Done</button></div>
      <div class="se-fx-row">${storyEffectList.map((e) => `<button type="button" data-fx="${esc(e.id)}" class="${e.id === effectId ? "on" : ""}">
        <span class="se-fx-thumb fx-${esc(e.id)}" ${media && media.kind === "image" ? `style="background-image:url(${esc(media.url)})"` : `style="background:${SE_GRADIENTS[bgIdx % SE_GRADIENTS.length]}"`}></span>${esc(e.name)}</button>`).join("")}</div>`);
    panel.querySelector("[data-done]").onclick = hidePanel;
    panel.querySelectorAll("[data-fx]").forEach((b) => b.onclick = () => { effectId = b.dataset.fx;
      panel.querySelectorAll("[data-fx]").forEach((x) => x.classList.toggle("on", x === b)); setStageMedia(); });
  }
  function openDraw() {
    drawing = true; drawEl.classList.add("active");
    showPanel(`<div class="se-panel-head"><b>✎ Draw</b><button type="button" data-done>Done</button></div>
      ${colorRow(drawColor)}
      <label class="se-slider">Brush <input type="range" min="2" max="14" value="${drawWidth}" data-brush></label>
      <button type="button" class="se-chip" data-undo>Undo</button>`);
    panel.querySelector("[data-done]").onclick = hidePanel;
    panel.querySelector("[data-brush]").oninput = (e) => drawWidth = Number(e.target.value);
    panel.querySelectorAll("[data-color]").forEach((b) => b.onclick = () => { drawColor = b.dataset.color;
      panel.querySelectorAll("[data-color]").forEach((x) => x.classList.toggle("on", x === b)); });
    panel.querySelector("[data-undo]").onclick = () => {
      for (let i = overlays.length - 1; i >= 0; i--) if (overlays[i].type === "draw") { overlays.splice(i, 1); break; }
      renderOverlays();
    };
  }
  function openLink() {
    showPanel(`<div class="se-panel-head"><b>🔗 Links</b><button type="button" data-done>Done</button></div>
      <input class="field se-field" data-video-url placeholder="Video link (https://...mp4)">
      <input class="field se-field" data-music-url placeholder="Your MP3 link (https://...mp3)" value="${esc(musicUrl)}">
      <button type="button" class="btn" data-link-apply>Use link</button>`);
    panel.querySelector("[data-done]").onclick = hidePanel;
    panel.querySelector("[data-link-apply]").onclick = () => {
      const v = panel.querySelector("[data-video-url]").value.trim();
      musicUrl = panel.querySelector("[data-music-url]").value.trim();
      if (musicUrl) musicId = "";
      if (v) { media = { kind: "video", url: v, videoUrl: v }; setStageMedia(); }
      hidePanel();
    };
  }
  rail.querySelectorAll("[data-tool]").forEach((b) => b.onclick = () => {
    const t = b.dataset.tool;
    if (t === "text") openText(selected >= 0 && overlays[selected] && overlays[selected].type === "text" ? selected : -1);
    else if (t === "sticker") openStickers();
    else if (t === "music") openMusic();
    else if (t === "effect") openEffects();
    else if (t === "draw") openDraw();
    else if (t === "link") openLink();
  });
  // Draw strokes on stage
  let curStroke = null;
  drawEl.addEventListener("pointerdown", (e) => {
    if (!drawing) return;
    const r = stage.getBoundingClientRect();
    curStroke = { type: "draw", color: drawColor, width: drawWidth,
      points: [[(e.clientX - r.left) / r.width * 100, (e.clientY - r.top) / r.height * 100]] };
    overlays.push(curStroke); renderOverlays();
  });
  drawEl.addEventListener("pointermove", (e) => {
    if (!drawing || !curStroke) return;
    const r = stage.getBoundingClientRect();
    curStroke.points.push([(e.clientX - r.left) / r.width * 100, (e.clientY - r.top) / r.height * 100]);
    if (curStroke.points.length > 240) curStroke.points.shift();
    renderOverlays();
  });
  addEventListener("pointerup", () => { curStroke = null; });
  // Camera
  async function startCam() {
    const msg = $("[data-cam-msg]");
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      msg.hidden = false; msg.textContent = "Camera ei browser-e nai — Gallery ba CREATE use koro";
      bgEl.hidden = false; bgEl.style.background = SE_GRADIENTS[0]; return;
    }
    try {
      stopCam();
      // v107: preview-te mic na — mic stream thakle phone audio
      // session communication mode-e giye music preview earpiece-e
      // chole jeto / shona jeto na. Mic sudhu record-er somoy.
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: facing, width: { ideal: 720 }, height: { ideal: 1280 } }, audio: false });
      camEl.srcObject = stream; camEl.hidden = false; bgEl.hidden = true; msg.hidden = true;
      camEl.classList.toggle("mirror", facing === "user");
    } catch {
      msg.hidden = false; msg.textContent = "Camera permission dao, ba Gallery / CREATE theke story dao";
      bgEl.hidden = false; bgEl.style.background = SE_GRADIENTS[0];
    }
  }
  $("[data-flip]").onclick = () => { facing = facing === "user" ? "environment" : "user"; startCam(); };
  $("[data-flash]").onclick = async (e) => {
    flashOn = !flashOn; e.currentTarget.classList.toggle("on", flashOn);
    try { const tr = stream && stream.getVideoTracks()[0];
      if (tr) await tr.applyConstraints({ advanced: [{ torch: flashOn }] }); } catch {}
  };
  $("[data-bg-cycle]").onclick = () => { bgIdx++; setStageMedia(); };
  const capturePhoto = () => {
    if (!stream || !camEl.videoWidth) return toast("Camera ready na — Gallery use koro");
    const c = document.createElement("canvas"); c.width = 720; c.height = 1280;
    const ctx = c.getContext("2d");
    const vw = camEl.videoWidth, vh = camEl.videoHeight, target = 9 / 16;
    let sw = vw, sh = vw / target;
    if (sh > vh) { sh = vh; sw = vh * target; }
    if (facing === "user") { ctx.translate(720, 0); ctx.scale(-1, 1); }
    ctx.drawImage(camEl, (vw - sw) / 2, (vh - sh) / 2, sw, sh, 0, 0, 720, 1280);
    if (flashOn) { stage.classList.add("se-flashfx"); setTimeout(() => stage.classList.remove("se-flashfx"), 180); }
    c.toBlob((blob) => { if (!blob) return;
      const file = new File([blob], "story.jpg", { type: "image/jpeg" });
      media = { kind: "image", file, url: URL.createObjectURL(blob) }; setStageMedia();
    }, "image/jpeg", 0.92);
  };
  const shutter = $("[data-shutter]");
  let pressAt = 0, holdTimer = null;
  shutter.addEventListener("pointerdown", () => {
    pressAt = Date.now();
    holdTimer = setTimeout(async () => { // hold = video record (max 15s)
      if (!stream || typeof MediaRecorder === "undefined") return;
      const chunks = [];
      let micStream = null, recStream = stream;
      try { // voice-er jonno mic sudhu record-e, pore bondho
        micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        recStream = new MediaStream([...stream.getVideoTracks(), ...micStream.getAudioTracks()]);
      } catch {}
      try { recorder = new MediaRecorder(recStream); } catch {
        if (micStream) micStream.getTracks().forEach((t) => t.stop()); return; }
      recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      recorder.onstop = () => { clearTimeout(recTimer); shutter.classList.remove("rec");
        if (micStream) micStream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(chunks, { type: recorder.mimeType || "video/webm" });
        const ext = blob.type.includes("mp4") ? "mp4" : "webm";
        media = { kind: "video", file: new File([blob], "story." + ext, { type: blob.type }),
          url: URL.createObjectURL(blob) };
        setStageMedia();
      };
      recorder.start(); shutter.classList.add("rec");
      recTimer = setTimeout(() => recorder && recorder.state !== "inactive" && recorder.stop(), 15000);
    }, 380);
  });
  shutter.addEventListener("pointerup", () => {
    clearTimeout(holdTimer);
    if (recorder && recorder.state !== "inactive") { recorder.stop(); recorder = null; return; }
    if (Date.now() - pressAt < 380) capturePhoto();
  });
  const pickFile = (f) => {
    if (!f) return;
    if (f.type.startsWith("image/")) media = { kind: "image", file: f, url: URL.createObjectURL(f) };
    else if (/\.(mp4|webm)$/i.test(f.name) || /video\/(mp4|webm)/.test(f.type))
      media = { kind: "video", file: f, url: URL.createObjectURL(f) };
    else return toast("Image ba MP4/WebM video dao");
    hidePanel(); setStageMedia();
  };
  wrap.querySelectorAll("[data-file],[data-file2]").forEach((i) => i.onchange = () => pickFile(i.files[0]));
  wrap.querySelectorAll("[data-mode]").forEach((b) => b.onclick = () => {
    if (b.dataset.mode === "text") { media = { kind: "text" }; setStageMedia(); openText(-1); }
    else { media = null; setStageMedia(); startCam(); }
  });
  async function uploadStoryVideo(file) {
    // Zero-storage host route (part endpoint returns host URL, reel hoy na)
    for (const host of ["pone", "lain", "catbox"]) {
      try {
        const r = await fetch("/api/reels/upload/part", { method: "POST", body: file, credentials: "same-origin",
          headers: { "content-type": file.type || "video/mp4",
            "x-file-name": encodeURIComponent(file.name), "x-part-index": "0",
            "x-upload-host": host, "x-upload-id": "story-" + Date.now() } });
        const d = await r.json().catch(() => ({}));
        if (r.ok && d.url) return d.url;
      } catch {}
    }
    throw new Error("Video upload holo na — abar try koro");
  }
  async function textBgFile() {
    const c = document.createElement("canvas"); c.width = 720; c.height = 1280;
    const ctx = c.getContext("2d");
    const cols = [["#feda75", "#d62976", "#962fbf"], ["#0095f6", "#962fbf"], ["#0f1d38", "#0095f6"],
      ["#ff3040", "#ff7a1a"], ["#11998e", "#38ef7d"], ["#232526", "#414345"],
      ["#fc4a1a", "#f7b733"], ["#8e2de2", "#ff6a00"]][bgIdx % SE_GRADIENTS.length];
    const g = ctx.createLinearGradient(0, 0, 720, 1280);
    cols.forEach((col, i) => g.addColorStop(i / (cols.length - 1), col));
    ctx.fillStyle = g; ctx.fillRect(0, 0, 720, 1280);
    const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.92));
    return new File([blob], "story-text.jpg", { type: "image/jpeg" });
  }
  let posting = false;
  const doPost = async (btn) => {
    if (!media || posting) return;
    posting = true;
    const done = setBusy(btn, "");
    try {
      let photoId = null, videoUrl = "";
      if (media.kind === "image") photoId = (await uploadPhoto(media.file, 1080)).id;
      else if (media.kind === "text") photoId = (await uploadPhoto(await textBgFile(), 1080)).id;
      else if (media.videoUrl) videoUrl = media.videoUrl;
      else videoUrl = await uploadStoryVideo(media.file);
      await postJson("/api/stories", { photoId, videoUrl, effectId, caption: "",
        overlays, musicId: musicUrl ? "" : musicId, musicUrl });
      toast("Story posted ✓"); close(); loadStoriesRow();
    } catch (e) { toast(e.message); posting = false; done && done(); }
  };
  $("[data-post]").onclick = (e) => doPost(e.currentTarget);
  $("[data-post2]").onclick = (e) => doPost(e.currentTarget);
  setStageMedia(); startCam();
}

async function viewFeed(view) {
  feedCursor = null; homeReels = []; homeInlineIdx = 0;
  // Create-story card renders immediately; suggestion stories append
  // when they arrive (row must never stay hidden/empty for members).
  view.innerHTML =     `<div class="stories feed-stories" id="stories">
      <div class="story create" id="create-story" title="Create story">
        <span class="story-media">${avatarHtml(me, "story-ava")}</span>
        <span class="story-plus">${icon("plus")}</span>
        <span class="sname">Create story</span></div></div>` + composerHtml("feed-composer") +
    `<div id="feedlist" class="feed-newsfeed">${postSkeleton()}${postSkeleton()}</div>
    <div id="feed-sentinel" class="feed-sentinel" aria-hidden="true"><span class="feed-loading-dots" hidden></span></div>`;
  wireComposer((post) => {
    const list = document.getElementById("feedlist");
    if (list.querySelector(".empty")) list.innerHTML = "";
    list.insertAdjacentHTML("afterbegin", postCard(post));
  });
  // v103 real stories: AI friend/motivational image+music + user story.
  const cs = document.getElementById("create-story");
  if (cs) cs.onclick = openCreateStory;
  loadStoriesRow();
  loadHomeReels();
  // v87 cached feed: ager feed sathe sathe paint (skeleton-er bodle),
  // tarpor fresh data diye replace — slow net-eo app khali lage na.
  try {
    const cached = JSON.parse(localStorage.getItem("dnjbook-feed-cache") || "null");
    if (cached && cached.userId === me.id && cached.posts && cached.posts.length) {
      const list = document.getElementById("feedlist");
      if (list) list.innerHTML = cached.posts.map(postCard).join("");
    }
  } catch {}
  // v103 INFINITE SCROLL (owner: "scroll korte korte auto load
  // hobe, kuno load button asbe na"): sentinel screen-er kache
  // ashle-i porer page auto load, button nai. Loading guard +
  // duplicate post bad + error hole scroll-e abar retry.
  let feedLoading = false;
  const load = async () => {
    if (feedLoading) return;
    feedLoading = true;
    const dots = document.querySelector("#feed-sentinel .feed-loading-dots");
    if (dots && feedCursor) dots.hidden = false;
    try {
      const d = await api("/api/feed?limit=" + pageLimit(12, 6) + (feedCursor ? `&cursor=${encodeURIComponent(feedCursor)}` : ""));
      const list = document.getElementById("feedlist");
      if (!list) return;
      if (!feedCursor) {
        list.innerHTML = d.posts.length ? d.posts.map(postCard).join("") :
          `<div class="card">${emptyState("spark", "No posts yet.<br>Be the first to post something!")}</div>`;
        try { localStorage.setItem("dnjbook-feed-cache",
          JSON.stringify({ userId: me.id, at: Date.now(), posts: d.posts.slice(0, 12) })); } catch {}
      } else {
        const fresh = d.posts.filter((x) => !list.querySelector(`[data-post="${x.id}"]`));
        if (fresh.length) list.insertAdjacentHTML("beforeend", fresh.map(postCard).join(""));
      }
      insertInlineReels();
      feedCursor = d.nextCursor;
    } finally {
      feedLoading = false;
      const d2 = document.querySelector("#feed-sentinel .feed-loading-dots");
      if (d2) d2.hidden = true;
    }
  };
  await load();
  if (feedObserver) feedObserver.disconnect();
  feedObserver = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting) && feedCursor && !feedLoading)
      load().catch(() => {}); // error: sentinel thakbe, scroll-e retry
  }, { rootMargin: "900px 0px" });
  const sentinel = document.getElementById("feed-sentinel");
  if (sentinel) feedObserver.observe(sentinel);
  // Real-time feed: light check (5 posts) every 30s while visible.
  if (feedTimer) clearInterval(feedTimer);
  feedTimer = setInterval(async () => {
    if (document.hidden || !me) return;
    const page = location.hash.replace(/^#\/?/, "").split("/")[0];
    if (page && page !== "feed") return;
    try {
      const d = await api("/api/feed?limit=5");
      const list = document.getElementById("feedlist");
      if (!list) return;
      const fresh = d.posts.filter((p) => !list.querySelector(`[data-post="${p.id}"]`));
      if (fresh.length) {
        if (list.querySelector(".empty")) list.innerHTML = "";
        list.insertAdjacentHTML("afterbegin", fresh.map(postCard).join(""));
        toast(fresh.length === 1 ? "🆕 New post" : `🆕 ${fresh.length} new posts`);
      }
    } catch {}
  }, pollMs(30000, 60000));
}

function settingsHtml() {
  const joined = new Date(me.createdAt).toLocaleDateString(undefined, { month: "long", year: "numeric" });
  return `
  <section class="card settings-card">
    <div class="settings-head"><span class="settings-ic">${icon("user")}</span>
      <div><h3>Profile</h3><p>@${esc(me.username)}${me.email ? ` · ${esc(me.email)}` : ""} · Joined ${joined}${me.isAdmin ? " · Admin" : ""}</p></div></div>
    <form id="profile-form" class="settings-form">
      <div class="upload-row">
        <button type="button" class="upload-tile" data-photo-kind="avatar" aria-label="Change profile picture">
          <span class="upload-preview" id="avatar-preview">${avatarHtml(me, "lg")}</span>
          <span class="upload-label">${icon("camera")} Profile photo</span>
          <span class="upload-hint">Tap to change · crop included</span>
        </button>
        <button type="button" class="upload-tile wide" data-photo-kind="cover" aria-label="Change cover photo">
          <span class="upload-preview cover-preview" id="cover-preview" ${me.coverPhotoId ? `style="background-image:url(${photoUrl(me.coverPhotoId)})"` : ""}></span>
          <span class="upload-label">${icon("camera")} Cover photo</span>
          <span class="upload-hint">Tap to change · crop included</span>
        </button>
      </div>
      <label class="flabel" for="set-name">Display name</label>
      <input class="field" id="set-name" name="displayName" maxlength="60" value="${esc(me.displayName)}" required autocomplete="name">
      <label class="flabel" for="set-bio">Bio <span class="field-count" id="bio-count"></span></label>
      <textarea class="field" id="set-bio" name="bio" maxlength="300" rows="3" placeholder="Tell people about yourself">${esc(me.bio || "")}</textarea>
      <button class="btn settings-save" type="submit">${icon("check")} Save profile</button>
    </form>
  </section>
  <section class="card settings-card">
    <div class="settings-head"><span class="settings-ic">${icon("moon")}</span>
      <div><h3>Appearance</h3><p>Dark mode, easy on the eyes at night</p></div>
      <button class="switch" data-theme-switch role="switch" aria-label="Dark mode"></button></div>
  </section>
  <section class="card settings-card">
    <div class="settings-head"><span class="settings-ic">${icon("bell")}</span>
      <div><h3>Notifications</h3><p id="notif-perm-state">Get phone notifications for likes, comments, friend requests and messages</p></div></div>
    <button class="btn settings-save" type="button" id="notif-perm-btn">${icon("bell")} Turn on notifications</button>
  </section>
  <section class="card settings-card">
    <div class="settings-head"><span class="settings-ic">${icon("shield")}</span>
      <div><h3>Password &amp; security</h3><p>Changing your password signs you out on other devices</p></div></div>
    <form id="password-form" class="settings-form">
      <label class="flabel" for="pw-current">Current password</label>
      <input class="field" id="pw-current" type="password" name="currentPassword" placeholder="Current password" required autocomplete="current-password">
      <label class="flabel" for="pw-new">New password</label>
      <input class="field" id="pw-new" type="password" name="newPassword" placeholder="New password (min 8 characters)" minlength="8" required autocomplete="new-password">
      <button class="btn settings-save" type="submit">Change password</button>
    </form>
  </section>
  ${me.isAdmin ? `<section class="card settings-card"><button class="btn gray settings-wide" onclick="location.hash='#/admin'">${icon("shield")} Admin panel</button></section>` : ""}
  <section class="card settings-card"><button class="btn gray settings-wide danger-outline" id="settings-logout">${icon("logout")} Log out</button></section>`;
}
function wireSettings() {
  applyTheme(currentTheme());
  document.querySelector("[data-theme-switch]").onclick = toggleTheme;
  document.getElementById("settings-logout").onclick = logout;
  const npBtn = document.getElementById("notif-perm-btn"), npState = document.getElementById("notif-perm-state");
  const syncNotifPerm = () => {
    if (!npBtn) return;
    if (!("Notification" in window)) { npBtn.textContent = "Notifications not supported here"; npBtn.disabled = true; return; }
    if (Notification.permission === "granted") { npBtn.textContent = "✓ Notifications on"; npState.textContent = "Phone notifications are on for this device"; }
    else if (Notification.permission === "denied") { npBtn.textContent = "Notifications blocked — allow in browser/app settings"; npState.textContent = "Permission was blocked. Allow notifications for dnjbook in your phone settings."; }
    else npBtn.textContent = "Turn on notifications";
  };
  if (npBtn) { syncNotifPerm(); npBtn.onclick = async () => {
    try { const p = await Notification.requestPermission(); syncNotifPerm();
      if (p === "granted") { toast("Notifications on"); showSystemNotification("dnjbook", "Notifications are on", "/notifications"); }
    } catch { toast("Could not turn on notifications"); }
  }; }
  const bio = document.getElementById("set-bio"), bioCount = document.getElementById("bio-count");
  const syncBio = () => { bioCount.textContent = `${bio.value.length} / 300`; };
  bio.addEventListener("input", syncBio); syncBio();
  document.querySelectorAll("[data-photo-kind]").forEach((b) =>
    b.onclick = () => openPhotoMenu(b.dataset.photoKind));
  document.getElementById("profile-form").onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector("button[type=submit]");
    const done = setBusy(btn, "Saving"); if (!done) return;
    try {
      const fd = Object.fromEntries(new FormData(e.target).entries());
      const d = await api("/api/me", { method: "PATCH", body: JSON.stringify(fd), headers: { "content-type": "application/json" } });
      me = { ...me, ...d.user };
      suggPromise = null;
      toast("Profile saved ✓");
      if (location.hash === profileLink(me)) route(true);
      else location.hash = profileLink(me);
    } catch (err) { toast(err.message); done(); }
  };
  document.getElementById("password-form").onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector("button");
    const done = setBusy(btn, "Changing"); if (!done) return;
    try {
      await postJson("/api/me/password", Object.fromEntries(new FormData(e.target).entries()));
      e.target.reset(); toast("Password changed ✓");
    } catch (err) { toast(err.message); }
    done();
  };
}

async function viewProfile(view, username) {
  view.innerHTML = profileSkeleton();
  const d = await api(`/api/users/${encodeURIComponent(username)}`);
  const u = d.user, rel = d.relationship;
  const coverStyle = u.coverPhotoId ? ` style="background-image:url(${photoUrl(u.coverPhotoId)})"` : u.coverUrl ? ` style="background-image:url(${esc(u.coverUrl)})"` : "";
  const joined = u.createdAt ? new Date(u.createdAt).toLocaleDateString(undefined, { month: "long", year: "numeric" }) : "";
  let actions = "";
  if (rel.isMe) actions = `<button class="btn profile-main-btn" id="p-edit">${icon("edit")} Edit profile</button>
    <button class="btn" id="p-upload-video">${icon("upload")} Upload video</button>
    <button class="btn gray" onclick="location.hash='#/'">${icon("home")} Feed</button>`;
  else {
    if (rel.friendStatus === "none") actions += `<button class="btn profile-main-btn" id="p-friend">${icon("users")} Add friend</button>`;
    if (rel.friendStatus === "outgoing") actions += `<button class="btn gray profile-main-btn" id="p-unfriend">${icon("check")} Request sent · Cancel</button>`;
    if (rel.friendStatus === "incoming") actions += `<button class="btn profile-main-btn" id="p-accept">${icon("check")} Confirm request</button>`;
    if (rel.friendStatus === "friends") actions += `<button class="btn gray profile-main-btn" id="p-unfriend">${icon("check")} Friends</button>`;
    actions += `<button class="btn gray" onclick="location.hash='#/chat/${u.id}'">${icon("chat")} Message</button>
      <button class="btn ${rel.following ? "gray" : "follow-btn"}" id="p-follow">${rel.following ? "Following" : "Follow"}</button>`;
  }
  const friends = d.friendsPreview || [];
  const friendsStrip = friends.length ? `
    <div class="friends-strip">
      <span class="avatar-stack">${friends.slice(0, 6).map((f) =>
        `<span class="stack-ava" title="${esc(f.displayName)}" onclick="location.hash='${profileLink(f)}'">${avatarHtml(f, "sm")}</span>`).join("")}</span>
      <span class="friends-strip-text"><b>${d.counts.friends}</b> friend${d.counts.friends === 1 ? "" : "s"}${friends[0] ? ` · ${esc(friends[0].displayName.split(" ")[0])}${d.counts.friends > 1 ? ` &amp; ${d.counts.friends - 1} more` : ""}` : ""}</span>
    </div>` : "";
  const subTabs = rel.isMe ? ["posts", "videos", "about", "settings"] : ["posts", "videos", "about"];
  const subLabel = { posts: "Posts", videos: "Videos", about: "About", settings: "Settings" };
  view.innerHTML = `<div class="profile-hero profile-premium">
      <div class="cover${u.coverPhotoId || u.coverUrl ? " has-photo" : ""}"${coverStyle} ${u.coverPhotoId ? `data-cover-view role="button" aria-label="See cover photo"` : ""}><span class="cover-shade"></span>
        ${rel.isMe ? `<button type="button" class="edit-cover-btn" data-edit-cover aria-label="Edit cover photo">${icon("camera")}<span>Edit cover photo</span></button>` : ""}
      </div>
      <div class="profile-card">
        <div class="profile-head">
          <span class="profile-ava-wrap">
            <button type="button" class="profile-ava-btn" data-ava-tap aria-label="${rel.isMe ? "Profile picture options" : "See profile picture"}">${avatarHtml(u, "lg")}</button>
            ${u.online && !rel.isMe ? `<span class="online-dot profile-online" aria-label="Online now"></span>` : ""}
            ${rel.isMe ? `<button type="button" class="ava-camera" data-ava-camera aria-label="Change profile picture">${icon("camera")}</button>` : ""}
          </span>
          <div class="grow">
            <h1>${esc(u.displayName)}</h1>
            <div class="profile-handle">@${esc(u.username)}${aiBadge(u, "ai-badge-profile")}${u.online ? ` <span class="online-pill"><span class="online-pulse"></span>Online</span>` : ""}</div>
            ${u.bio ? `<p class="profile-bio">${linkify(u.bio)}</p>` : ""}
            <div class="meta-chips">
              ${joined ? `<span class="meta-chip">${icon("calendar")} Joined ${joined}</span>` : ""}
              <span class="meta-chip">${icon("globe")} Public profile</span>
              ${u.isAdmin ? `<span class="meta-chip admin-chip">${icon("shield")} Admin</span>` : ""}
            </div>
          </div>
        </div>
        <div class="stat-row" role="list" aria-label="Profile stats">
          <button type="button" class="stat" data-stat="friends"><b>${d.counts.friends}</b><span>Friends</span></button>
          <button type="button" class="stat" data-stat="followers"><b>${fmtCount(d.counts.followers)}</b><span>Followers</span></button>
          <button type="button" class="stat" data-stat="following"><b>${d.counts.following}</b><span>Following</span></button>
          <button type="button" class="stat" data-stat="posts"><b>${d.counts.posts ?? d.posts.length}</b><span>Posts</span></button>
          <button type="button" class="stat" data-stat="videos"><b>${d.videoCount ?? d.counts.videos ?? 0}</b><span>Videos</span></button>
        </div>
        ${friendsStrip}
        <div class="row profile-actions">${actions}</div>
      </div>
    </div>
    <div class="seg profile-seg profile-premium-seg" role="tablist" aria-label="Profile sections">
      ${subTabs.map((t, i) => `<button role="tab" data-sub="${t}" class="${i === 0 ? "active" : ""}" aria-selected="${i === 0}">${subLabel[t]}</button>`).join("")}
    </div>
    <div id="profile-sub"></div>`;
  const sub = document.getElementById("profile-sub");
  const photoPosts = d.posts.filter((p) => p.photoId);
  const showSub = (t) => {
    view.querySelectorAll("[data-sub]").forEach((b) => {
      b.classList.toggle("active", b.dataset.sub === t);
      b.setAttribute("aria-selected", String(b.dataset.sub === t));
    });
    paintSeg(view);
    sub.classList.remove("sub-enter"); void sub.offsetWidth; sub.classList.add("sub-enter");
    if (t === "posts") {
      sub.innerHTML = (rel.isMe ? composerHtml() : "") +
        (photoPosts.length ? `<section class="card photo-grid-card">
            <div class="photo-grid-head"><h3>Photos</h3><span class="meta">${photoPosts.length} photo${photoPosts.length === 1 ? "" : "s"}</span></div>
            <div class="photo-grid">${photoPosts.slice(0, 9).map((p) =>
              `<button type="button" class="photo-cell" data-photo-post="${p.id}" aria-label="Open photo post">
                 <img src="${photoUrl(p.photoId)}" alt="Profile photo post" loading="lazy" decoding="async" fetchpriority="low"></button>`).join("")}</div>
          </section>` : "") +
        `<div id="profileposts">${d.posts.length ? d.posts.map(postCard).join("") :
          `<div class="card">${emptyState("image", rel.isMe ? "No posts yet.<br>Share your first moment above" : "No posts yet.")}</div>`}</div>`;
      sub.querySelectorAll("[data-photo-post]").forEach((b) => b.onclick = () => {
        location.hash = "#/post/" + encodeURIComponent(b.dataset.photoPost);
      });
      if (rel.isMe) wireComposer((post) => {
        d.posts.unshift(post);
        const list = document.getElementById("profileposts");
        if (list.querySelector(".empty")) list.innerHTML = "";
        list.insertAdjacentHTML("afterbegin", postCard(post));
      });
    } else if (t === "videos") {
      sub.innerHTML = `<section class="card profile-videos-card">
        <div class="photo-grid-head"><h3>Videos</h3><span class="meta" id="profile-video-count"></span>
        ${rel.isMe ? `<button type="button" class="btn small" id="profile-upload-video">${icon("upload")} Upload video</button>` : ""}</div>
        <div id="profile-videos"><p class="meta">Loading videos…</p></div></section>`;
      const up = document.getElementById("profile-upload-video");
      if (up) up.onclick = () => openUploadReel(() => showSub("videos"));
      api(`/api/users/${encodeURIComponent(u.id)}/reels`).then((vd) => {
        const box = document.getElementById("profile-videos");
        if (!box) return;
        const reels = vd.reels || [];
        document.getElementById("profile-video-count").textContent =
          `${vd.total} video${vd.total === 1 ? "" : "s"}`;
        box.innerHTML = reels.length
          ? `<div class="profile-video-grid">${reels.map(profileVideoCard).join("")}</div>`
          : emptyState("play", rel.isMe ? "No videos yet.<br>Upload your first video" : "No videos yet.");
        box.querySelectorAll("[data-open-reel]").forEach((b) =>
          b.onclick = () => openReel(b.dataset.openReel));
      }).catch((e) => { const box = document.getElementById("profile-videos");
        if (box) box.innerHTML = `<p class="meta">${esc(e.message)}</p>`; });
    } else if (t === "about") {
      const row = (ic, label, value) => value ? `<div class="about-row"><span class="about-ic">${icon(ic)}</span>
        <div><span class="about-label">${label}</span><span class="about-value">${value}</span></div></div>` : "";
      sub.innerHTML = `<section class="card about-card"><h3>About ${esc(u.displayName.split(" ")[0])}</h3>
        ${row("user", "Bio", u.bio ? linkify(u.bio) : "")}
        ${row("spark", "Username", "@" + esc(u.username))}
        ${row("calendar", "Joined", joined ? esc(joined) : "")}
        ${row("users", "Community", `${d.counts.friends} friends · ${d.counts.followers} followers · ${d.counts.following} following`)}
        ${row("image", "Posts", `${d.posts.length} post${d.posts.length === 1 ? "" : "s"}${photoPosts.length ? ` · ${photoPosts.length} with photos` : ""}`)}
        ${rel.isMe && me.email ? row("mail", "Email (only you)", esc(me.email)) : ""}
        ${u.online ? row("globe", "Status", "Online now") : ""}
      </section>`;
    } else {
      sub.innerHTML = settingsHtml();
      wireSettings();
    }
  };
  view.querySelectorAll("[data-sub]").forEach((b) => (b.onclick = () => showSub(b.dataset.sub)));
  view.querySelectorAll("[data-stat]").forEach((b) => (b.onclick = () => {
    if (b.dataset.stat === "posts") showSub("posts");
    else if (b.dataset.stat === "videos") showSub("videos");
    else if (b.dataset.stat === "followers" || b.dataset.stat === "following" || b.dataset.stat === "friends") openFollowList(u, b.dataset.stat);
  }));
  showSub("posts");
  // Facebook-style photo actions on the hero
  const avaTap = view.querySelector("[data-ava-tap]");
  if (avaTap) avaTap.onclick = () => rel.isMe ? openPhotoMenu("avatar")
    : openPhotoViewer(u.avatarPhotoId, u.displayName);
  const avaCam = view.querySelector("[data-ava-camera]");
  if (avaCam) avaCam.onclick = (e) => { e.stopPropagation(); openPhotoMenu("avatar"); };
  const editCover = view.querySelector("[data-edit-cover]");
  if (editCover) editCover.onclick = (e) => { e.stopPropagation(); openPhotoMenu("cover"); };
  const coverEl = view.querySelector("[data-cover-view]");
  if (coverEl) coverEl.onclick = (e) => {
    if (e.target.closest("[data-edit-cover]")) return;
    openPhotoViewer((rel.isMe ? me.coverPhotoId : u.coverPhotoId), u.displayName + " — cover photo");
  };
  const pUp = document.getElementById("p-upload-video");
  if (pUp) pUp.onclick = () => openUploadReel(() => showSub("videos"));
  const edit = document.getElementById("p-edit");
  if (edit) edit.onclick = () => showSub("settings");
  const reload = () => viewProfile(view, username).catch((e) => toast(e.message));
  const on = (id, fn) => { const el = document.getElementById(id); if (el) el.onclick = () => {
    const done = setBusy(el, ""); if (!done) return;
    fn().then(reload).catch((e) => { toast(e.message); done(); });
  }; };
  on("p-friend", () => postJson("/api/friends/request", { userId: u.id }));
  on("p-accept", () => postJson("/api/friends/respond", { userId: u.id, action: "accept" }));
  on("p-unfriend", () => api(`/api/friends/${u.id}`, { method: "DELETE" }));
  on("p-follow", () => postJson(`/api/follow/${u.id}`));
}

async function viewFriends(view) {
  const d = await api("/api/friends");
  const reqCount = d.incoming.length;
  view.innerHTML = pageHead("Friends", "Requests, your people, and new faces") + `
    <div class="seg" role="tablist" aria-label="Friends sections">
      <button role="tab" data-sub="requests">Requests${reqCount ? `<span class="count">${reqCount}</span>` : ""}</button>
      <button role="tab" data-sub="friends">Friends</button>
      <button role="tab" data-sub="discover">Discover</button>
    </div>
    <div id="friends-sub"></div>`;
  const sub = document.getElementById("friends-sub");
  const listCard = (users, act, emptyHtml) => users.length
    ? `<div class="people-grid">${users.map((u) => personCard(u, act(u))).join("")}</div>`
    : `<div class="card">${emptyHtml}</div>`;
  const wireActions = () => sub.querySelectorAll("[data-fr]").forEach((b) => (b.onclick = async () => {
    const done = setBusy(b, "");
    if (!done) return;
    try {
      if (b.dataset.fr === "remove") await api(`/api/friends/${b.dataset.id}`, { method: "DELETE" });
      else if (b.dataset.fr === "request") await postJson("/api/friends/request", { userId: b.dataset.id });
      else await postJson("/api/friends/respond", { userId: b.dataset.id, action: b.dataset.fr });
      suggPromise = null;
      await viewFriends(view);
    } catch (e) { toast(e.message); done(); }
  }));
  const showSub = async (t) => {
    view.querySelectorAll("[data-sub]").forEach((b) => b.classList.toggle("active", b.dataset.sub === t));
    paintSeg(view);
    if (t === "requests") {
      sub.innerHTML =
        `<div class="card"><h3 style="margin-top:0">Friend requests (${d.incoming.length})</h3>
          ${d.incoming.length ? d.incoming.map((u) => personRow(u,
            `<button class="btn small" data-fr="accept" data-id="${u.id}">Confirm</button>
             <button class="btn small gray" data-fr="reject" data-id="${u.id}">Delete</button>`)).join("")
            : emptyState("users", "No new requests right now.")}</div>` +
        (d.outgoing.length ? `<div class="card"><h3 style="margin-top:0">Requests sent (${d.outgoing.length})</h3>
          ${d.outgoing.map((u) => personRow(u,
            `<button class="btn small gray" data-fr="remove" data-id="${u.id}">Cancel</button>`)).join("")}</div>` : "");
    } else if (t === "friends") {
      sub.innerHTML = listCard(d.friends, (u) =>
        `<button class="btn small" onclick="location.hash='#/chat/${u.id}'">Message</button>
         <button class="btn small gray" data-fr="remove" data-id="${u.id}">Remove</button>`,
        emptyState("users", "No friends yet.<br>Check the Discover tab to meet people."));
    } else {
      sub.innerHTML = `<div class="card" style="padding:16px">
        <div class="searchbox" style="flex:none;max-width:none">${icon("search")}
          <input id="discover-search" placeholder="Search people by name or username" aria-label="Search people"></div></div>
        <div class="group-label">People you may know</div>
        <div id="discover-list"><div class="card">${emptyState("spark", "Loading…")}</div></div>`;
      const input = document.getElementById("discover-search");
      input.onkeydown = (e) => {
        if (e.key === "Enter" && input.value.trim()) location.hash = "#/search/" + encodeURIComponent(input.value.trim());
      };
      const users = await fetchSuggestions();
      const box = document.getElementById("discover-list");
      if (!box) return;
      box.innerHTML = users.length ? `<div class="people-grid">${users.map((u) => personCard(u,
        `<button class="btn small" data-fr="request" data-id="${u.id}">Add friend</button>`)).join("")}</div>`
        : `<div class="card">${emptyState("spark", "No suggestions yet.<br>Invite your friends to join!")}</div>`;
    }
    wireActions();
  };
  view.querySelectorAll("[data-sub]").forEach((b) => (b.onclick = () => showSub(b.dataset.sub)));
  await showSub(reqCount ? "requests" : "friends");
}

async function viewSearch(view, q) {
  view.innerHTML = pageHead("Search", `Results for “${esc(q)}”`) +
    `<div class="card"><div id="sr">${emptyState("search", "Searching…")}</div></div>`;
  const { users } = await api(`/api/users/search?q=${encodeURIComponent(q)}`);
  document.getElementById("sr").innerHTML = users.length ? users.map((u) => personRow(u)).join("")
    : emptyState("search", `No people found for “${esc(q)}”.`);
}

async function viewNotifications(view) {
  view.innerHTML = `<div class="ntf-page"><div class="ntf-hero ntf-skel"><div class="ntf-orb">${icon("bell")}</div>
    <div class="ntf-hero-txt"><h2>Notifications</h2><p>Loading your latest activity…</p></div></div>
    <div class="ntf-card">${"<div class=\"ntf-row ntf-skel-row\"><span class=\"ntf-skel-ava\"></span><span class=\"ntf-skel-lines\"><i></i><i></i></span></div>".repeat(4)}</div></div>`;
  const d = await api("/api/notifications");
  unreadN = d.unread || 0; updateBadges();
  const text = { like: "liked your post", reaction: "reacted to your post", comment: "commented on your post", friend_request: "sent you a friend request",
    friend_accept: "accepted your friend request", follow: "started following you" };
  const nEmoji = { like: "👍", reaction: "❤️", comment: "💬", friend_request: "👥", friend_accept: "🎉", follow: "➕" };
  const nBg = { like: "linear-gradient(135deg,#1877f2,#0ea5e9)", reaction: "linear-gradient(135deg,#f33e58,#fb7185)",
    comment: "linear-gradient(135deg,#10b981,#34d399)", friend_request: "linear-gradient(135deg,#1877f2,#6366f1)",
    friend_accept: "linear-gradient(135deg,#f59e0b,#fbbf24)", follow: "linear-gradient(135deg,#8b5cf6,#6366f1)" };
  const target = (n) => (n.type === "like" || n.type === "reaction" || n.type === "comment") && n.entityId
    ? "#/post/" + encodeURIComponent(n.entityId) : profileLink(n.actor);
  let filter = "all";
  const notifRow = (n, i) => `
      <div class="notif fb-notif ntf-row ${n.isRead ? "" : "unread"}" style="--i:${Math.min(i, 12)}"
        data-notif-go="${esc(target(n))}" role="button" tabindex="0"
        aria-label="${esc(n.actor.displayName)} ${esc(text[n.type] || n.type)}${n.isRead ? "" : ", unread"}">
        <span class="notif-ava fb-notif-ava ntf-ava">${avatarHtml(n.actor)}<span class="notif-emoji fb-notif-badge ntf-badge" style="background:${nBg[n.type] || nBg.like}">${nEmoji[n.type] || "🔔"}</span></span>
        <div class="fb-notif-body ntf-body"><span class="fb-notif-text ntf-text"><b>${esc(n.actor.displayName)}</b>${aiBadge(n.actor)} ${esc(text[n.type] || n.type)}</span>
        <div class="fb-notif-time ntf-time ${n.isRead ? "" : "unread-time"}"><span class="ntf-clock">${icon("clock")}</span>${timeAgo(n.createdAt)}</div></div>
        ${n.isRead ? `<span class="ntf-chev" aria-hidden="true">›</span>` : `<span class="fb-unread-dot ntf-dot" aria-label="Unread"></span>`}</div>`;
  const groupHtml = (label, rows) => rows.length ? `
    <div class="fb-notif-group ntf-group"><span>${label}</span><span class="ntf-group-count">${rows.length}</span></div>
    <div class="fb-notif-card ntf-card">${rows.map(notifRow).join("")}</div>` : "";
  const renderList = () => {
    const list = filter === "unread" ? d.notifications.filter((n) => !n.isRead) : d.notifications;
    const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
    const today = list.filter((n) => n.createdAt >= dayStart.getTime());
    const earlier = list.filter((n) => n.createdAt < dayStart.getTime());
    const box = document.getElementById("notif-list");
    if (!box) return;
    box.innerHTML = list.length ? groupHtml("Today", today) + groupHtml("Earlier", earlier)
      : `<div class="fb-notif-card ntf-card ntf-empty">
          <div class="ntf-empty-art"><span class="ntf-empty-ring"></span><span class="ntf-empty-orb">${icon("bell")}</span>
          <span class="ntf-empty-spark s1">✦</span><span class="ntf-empty-spark s2">✦</span><span class="ntf-empty-spark s3">✦</span></div>
          <h3>${filter === "unread" ? "You're all caught up" : "No notifications yet"}</h3>
          <p>${filter === "unread" ? "No unread notifications. New likes, comments and friend requests will land here."
            : "Likes, comments and friend requests will show up here."}</p></div>`;
    box.querySelectorAll("[data-notif-go]").forEach((el) => {
      const go = () => { location.hash = el.dataset.notifGo; };
      el.onclick = go;
      el.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go(); } };
    });
  };
  const paintHead = () => {
    const sub = document.getElementById("ntf-sub"), mark = document.getElementById("notif-mark-all"),
      chipU = document.getElementById("ntf-chip-unread"), chipA = document.getElementById("ntf-chip-all");
    if (sub) sub.textContent = d.unread ? `${d.unread} unread · likes, comments & friend requests` : "You're all caught up";
    if (mark) { mark.disabled = !d.unread; mark.classList.toggle("is-done", !d.unread);
      mark.innerHTML = d.unread ? `${icon("check")}<span>Mark all read</span>` : `${icon("check")}<span>All read</span>`; }
    if (chipU) chipU.innerHTML = `Unread${d.unread ? `<span class="ntf-chip-num">${d.unread > 99 ? "99+" : d.unread}</span>` : ""}`;
    if (chipA) chipA.innerHTML = `All<span class="ntf-chip-num ghost">${d.notifications.length}</span>`;
  };
  view.innerHTML = `<div class="ntf-page">
    <div class="fb-notif-head ntf-hero">
      <div class="ntf-orb">${icon("bell")}${d.unread ? `<span class="ntf-orb-num">${d.unread > 99 ? "99+" : d.unread}</span>` : ""}</div>
      <div class="ntf-hero-txt"><h2>Notifications</h2><p id="ntf-sub"></p></div>
      <button type="button" class="fb-mark-read ntf-mark" id="notif-mark-all"></button>
    </div>
    <div class="fb-notif-chips ntf-chips" role="tablist" aria-label="Notification filter">
      <button type="button" class="fb-chip ntf-chip active" id="ntf-chip-all" data-notif-filter="all" role="tab" aria-selected="true"></button>
      <button type="button" class="fb-chip ntf-chip" id="ntf-chip-unread" data-notif-filter="unread" role="tab" aria-selected="false"></button>
    </div>
    <div id="notif-list" class="ntf-list"></div></div>`;
  paintHead(); renderList();
  view.querySelectorAll("[data-notif-filter]").forEach((b) => b.onclick = () => {
    if (filter === b.dataset.notifFilter) return;
    filter = b.dataset.notifFilter;
    view.querySelectorAll("[data-notif-filter]").forEach((x) => {
      x.classList.toggle("active", x === b); x.setAttribute("aria-selected", x === b ? "true" : "false"); });
    renderList();
  });
  const markBtn = document.getElementById("notif-mark-all");
  if (markBtn) markBtn.onclick = async () => {
    if (!d.unread) return;
    markBtn.disabled = true;
    try { await postJson("/api/notifications/read");
      d.notifications.forEach((n) => { n.isRead = true; }); d.unread = 0;
      unreadN = 0; updateBadges(); toast("All notifications marked as read");
      const orbNum = view.querySelector(".ntf-orb-num"); if (orbNum) orbNum.remove();
      paintHead(); renderList();
    } catch (e) { markBtn.disabled = false; toast(e.message); }
  };
}

/* ---------- Messenger-style inbox ---------- */
const MSG_EMOJIS = ["😀","😂","🥰","😍","😘","😎","🤔","😴","😭","😡","👍","👎","❤️","🔥","🎉","👏","🙏","💯","😅","🤣","😊","😉","😜","🥺","😱","🤩","😇","🙂","🫡","💪","🌹","☕"];
async function setChatPref(userId, patch, okMsg) {
  try { const d = await postJson(`/api/messages/${userId}/prefs`, patch); if (okMsg) toast(okMsg); return d.prefs; }
  catch (e) { toast(e.message); return null; }
}
// v85 Delete chat button: confirm age, tarpor sudhu amar side theke
// puro conversation remove. onDone list in-place update kore (flash na).
// v96 chat remove sotti kaj korbe: confirm-er sathe sathei chat
// screen theke gayeb (optimistic) + local tombstone, tai inbox/chat
// poll server slow/fail holeo chat fire ante parbe na. Server delete
// background-e retry shoho jay; fail hole offline queue-te rekhe pore
// abar pathay. Notun message (tombstone-er porer) ashle chat abar
// dekhabe — sudhu notun message niye.
const DELETED_CHATS_KEY = "dnjbook-deleted-chats";
const REMOVED_MSGS_KEY = "dnjbook-removed-msgs";
const readTombstones = (key) => {
  try { const v = JSON.parse(localStorage.getItem(key) || "{}"); return v && typeof v === "object" ? v : {}; }
  catch { return {}; }
};
function addTombstone(key, id) {
  const map = readTombstones(key);
  map[id] = Date.now();
  const cutoff = Date.now() - 30 * 864e5;
  for (const k of Object.keys(map)) if (!(map[k] > cutoff)) delete map[k];
  try { localStorage.setItem(key, JSON.stringify(map)); } catch {}
}
const chatDeletedAt = (userId) => readTombstones(DELETED_CHATS_KEY)[userId] || 0;
const msgRemoved = (msgId) => !!readTombstones(REMOVED_MSGS_KEY)[msgId];
function deleteChat(user, onDone) {
  confirmSheet(`Delete chat with ${user.displayName}?`,
    "This chat will be removed only for you. The other person will still see it.",
    "Delete chat", async () => {
      addTombstone(DELETED_CHATS_KEY, user.id);
      toast("Chat deleted");
      if (onDone) onDone();
      try { await postJson(`/api/messages/${user.id}/delete-chat`, {}); }
      catch { queueOffline(`/api/messages/${user.id}/delete-chat`, {}, "chat delete", true); }
    });
}
function convoPreview(c) {
  if (c.typing) return "typing…";
  if (c.lastUnsent) return (c.lastFromMe ? "You: " : "") + "Message unsent";
  const text = c.lastPhoto && !c.lastBody ? "📷 Photo" : (c.lastBody || "");
  return (c.lastFromMe ? "You: " : "") + text;
}

async function viewMessages(view) {
  let filter = "all", query = "", d = { conversations: [] }, loaded = false;
  // Shell first: search, chips and New message are visible immediately,
  // even while loading or with zero conversations (never a blank inbox).
  view.innerHTML = `<div class="inbox">
    <div class="inbox-head"><h1>Chats</h1>
      <button type="button" class="inbox-new-btn" id="inbox-new" aria-label="New message">${icon("edit")}<span>New message</span></button></div>
    <div class="inbox-search">${icon("search")}<input id="inbox-q" placeholder="Search Messenger" autocomplete="off" aria-label="Search chats"></div>
    <div class="inbox-chips" role="tablist">
      ${[["all","All"],["unread","Unread"],["archived","Archived"]].map(([k,l]) =>
        `<button type="button" class="inbox-chip ${k==="all"?"active":""}" data-filter="${k}">${l}</button>`).join("")}
    </div>
    <div class="inbox-list" id="inbox-list" aria-live="polite">
      <div class="inbox-loading"><span class="spinner inbox-spinner"></span>Loading chats…</div>
    </div></div>`;
  const list = document.getElementById("inbox-list");
  document.getElementById("inbox-new").onclick = openNewMessageSheet;
  let lastListSig = "";
  const renderList = () => {
    const sig = filter + "|" + query + "|" + JSON.stringify(d.conversations.map((c) =>
      [c.user.id, c.lastAt, c.lastBody, c.unread, c.typing, c.user.online, c.muted, c.archived, c.blocked]));
    if (sig === lastListSig) return; // same data = no DOM touch, no flash
    lastListSig = sig;
    const rows = d.conversations.filter((c) =>
      (filter === "archived" ? c.archived : !c.archived) &&
      (filter !== "unread" || c.unread > 0) &&
      (!query || (c.user.displayName + " @" + c.user.username).toLowerCase().includes(query)));
    list.innerHTML = rows.length ? rows.map((c) => `
      <div class="convo-row ${c.unread ? "unread" : ""}" data-chat="${c.user.id}" role="button" tabindex="0">
        <span class="ava-wrap convo-ava">${avatarHtml(c.user)}${c.user.online ? '<span class="online-dot" aria-label="Active now"></span>' : ""}</span>
        <div class="who"><div class="name">${esc(c.user.displayName)}${aiBadge(c.user)}${c.muted ? ' <span class="convo-muted" title="Muted">🔕</span>' : ""}</div>
        <div class="convo-preview ${c.typing ? "typing-text" : ""}">${esc(convoPreview(c).slice(0, 70))} · ${timeAgo(c.lastAt)}</div></div>
        ${c.unread ? `<span class="convo-unread-dot" aria-label="${c.unread} unread"></span>` : ""}
        <button type="button" class="iconbtn convo-delete-btn" data-delete-chat="${c.user.id}" aria-label="Delete chat with ${esc(c.user.displayName)}" title="Delete chat">${icon("trash")}</button>
        <button type="button" class="iconbtn convo-menu-btn" data-menu="${c.user.id}" aria-label="Chat options">${icon("dots")}</button>
      </div>`).join("")
      : `<div class="inbox-empty">${emptyState("chat", filter === "archived" ? "No archived chats."
        : filter === "unread" ? "No unread chats."
        : query ? "No chats match your search."
        : "No chats yet.<br>Start a conversation with someone.")}
        ${!query && filter === "all" ? `<button type="button" class="btn inbox-empty-btn" data-new-msg>New message</button>` : ""}</div>`;
    list.querySelectorAll("[data-chat]").forEach((el) => {
      el.onclick = (e) => { if (!e.target.closest("[data-menu],[data-delete-chat]")) location.hash = "#/chat/" + el.dataset.chat; };
      el.onkeydown = (e) => { if (e.key === "Enter" && !e.target.closest("button")) location.hash = "#/chat/" + el.dataset.chat; };
    });
    list.querySelectorAll("[data-delete-chat]").forEach((btn) => btn.onclick = (e) => {
      e.stopPropagation();
      const c = d.conversations.find((x) => x.user.id === btn.dataset.deleteChat);
      if (!c) return;
      deleteChat(c.user, () => {
        // In-place list update: row bad, badge recount, full rerender/flash na.
        d.conversations = d.conversations.filter((x) => x.user.id !== c.user.id);
        unreadM = d.conversations.reduce((a, x) => a + (x.unread || 0), 0); updateBadges();
        renderList();
      });
    });
    list.querySelectorAll("[data-menu]").forEach((btn) => btn.onclick = async (e) => {
      e.stopPropagation();
      const c = d.conversations.find((x) => x.user.id === btn.dataset.menu);
      const action = await chatOptionsSheet(c.user, c);
      if (!action) return;
      if (action === "delete") {
        deleteChat(c.user, () => {
          d.conversations = d.conversations.filter((x) => x.user.id !== c.user.id);
          unreadM = d.conversations.reduce((a, x) => a + (x.unread || 0), 0); updateBadges();
          renderList();
        });
        return;
      }
      const patch = action === "mute" ? { muted: !c.muted }
        : action === "archive" ? { archived: !c.archived }
        : { blocked: !c.blocked };
      const prefs = await setChatPref(c.user.id, patch,
        action === "mute" ? (patch.muted ? "Notifications muted 🔕" : "Notifications on 🔔")
        : action === "archive" ? (patch.archived ? "Chat archived" : "Chat unarchived")
        : (patch.blocked ? "Blocked" : "Unblocked"));
      if (prefs) { Object.assign(c, prefs); renderList(); }
    });
    list.querySelector("[data-new-msg]")?.addEventListener("click", openNewMessageSheet);
  };
  document.getElementById("inbox-q").oninput = (e) => { query = e.target.value.trim().toLowerCase(); if (loaded) renderList(); };
  view.querySelectorAll("[data-filter]").forEach((b) => b.onclick = () => {
    filter = b.dataset.filter;
    view.querySelectorAll("[data-filter]").forEach((x) => x.classList.toggle("active", x === b));
    if (loaded) renderList();
  });
  const loadConvos = async () => {
    const nd = await api("/api/messages/conversations");
    // v96: deleted chat poll-e fire ashbe na (server delete deri/fail
    // holeo); tombstone-er pore notun message ashle-i sudhu dekhabe.
    nd.conversations = nd.conversations.filter((c) => !(c.lastAt <= chatDeletedAt(c.user.id)));
    d = nd; loaded = true;
    unreadM = d.conversations.reduce((a, c) => a + (c.unread || 0), 0); updateBadges();
    if (document.getElementById("inbox-list") === list) renderList();
  };
  window.__inboxRefresh = () => { if (document.getElementById("inbox-list") === list) loadConvos().catch(() => {}); };
  if (chatTimer) clearInterval(chatTimer);
  chatTimer = setInterval(() => {
    if (!document.hidden && document.getElementById("inbox-list") === list) loadConvos().catch(() => {});
  }, pollMs(10000, 20000));
  try {
    await loadConvos();
  } catch (e) {
    if (/log in/i.test(e.message)) throw e;
    if (document.getElementById("inbox-list") === list) {
      list.innerHTML = `<div class="inbox-empty">${emptyState("chat", "Couldn't load chats.<br>Check your connection and try again.")}
        <button type="button" class="btn inbox-empty-btn" id="inbox-retry">Try again</button></div>`;
      document.getElementById("inbox-retry").onclick = () => viewMessages(view);
    }
  }
}

// New message: search people (suggestions by default), tap to open chat.
function openNewMessageSheet() {
  const root = overlayRoot();
  root.innerHTML = `<div class="fb-backdrop"><div class="fb-sheet chat-sheet new-msg-sheet" role="dialog" aria-label="New message">
    <div class="sheet-head"><div><b>New message</b><div class="meta">Choose someone to chat with</div></div></div>
    <div class="inbox-search new-msg-search">${icon("search")}
      <input id="new-msg-q" placeholder="Search people" autocomplete="off" aria-label="Search people"></div>
    <div class="new-msg-list" id="new-msg-list">
      <div class="inbox-loading"><span class="spinner inbox-spinner"></span>Loading people…</div></div>
    <button type="button" class="sheet-item" data-act="cancel">Cancel</button>
  </div></div>`;
  document.body.classList.add("overlay-open");
  const listEl = document.getElementById("new-msg-list");
  const paint = (users) => {
    listEl.innerHTML = users.length ? users.map((u) => `
      <div class="convo-row" data-new-chat="${u.id}" role="button" tabindex="0">
        <span class="ava-wrap convo-ava">${avatarHtml(u)}${u.online ? '<span class="online-dot"></span>' : ""}</span>
        <div class="who"><div class="name">${esc(u.displayName)}${aiBadge(u)}</div>
        <div class="convo-preview">${u.isAi ? "AI · auto-reply" : u.online ? "Active now" : "@" + esc(u.username)}</div></div>
      </div>`).join("")
      : `<div class="inbox-empty">${emptyState("users", "No people found.<br>Invite your friends to join!")}</div>`;
    listEl.querySelectorAll("[data-new-chat]").forEach((el) => {
      const go = () => { closeOverlay(); location.hash = "#/chat/" + el.dataset.newChat; };
      el.onclick = go;
      el.onkeydown = (e) => { if (e.key === "Enter") go(); };
    });
  };
  fetchSuggestions().then(paint).catch(() => paint([]));
  let deb = null;
  document.getElementById("new-msg-q").oninput = (e) => {
    clearTimeout(deb);
    const q = e.target.value.trim();
    deb = setTimeout(async () => {
      if (!q) { paint(await fetchSuggestions().catch(() => [])); return; }
      try { paint((await api(`/api/users/search?q=${encodeURIComponent(q)}`)).users); }
      catch { paint([]); }
    }, 250);
  };
  root.querySelector(".fb-backdrop").onclick = (e) => { if (e.target === e.currentTarget) closeOverlay(); };
  root.querySelector("[data-act=cancel]").onclick = closeOverlay;
  setTimeout(() => document.getElementById("new-msg-q")?.focus(), 60);
}

// Bottom sheet: mute / archive / block for one conversation.
function chatOptionsSheet(user, prefs) {
  return new Promise((resolve) => {
    const root = overlayRoot();
    root.innerHTML = `<div class="fb-backdrop"><div class="fb-sheet chat-sheet" role="dialog" aria-label="Chat options">
      <div class="sheet-head">${avatarHtml(user)}<div><b>${esc(user.displayName)}${aiBadge(user)}</b><div class="meta">@${esc(user.username)}</div></div></div>
      <button type="button" class="sheet-item" data-act="mute">${prefs.muted ? "🔔 Unmute notifications" : "🔕 Mute notifications"}</button>
      <button type="button" class="sheet-item" data-act="archive">${prefs.archived ? "📥 Unarchive chat" : "🗄️ Archive chat"}</button>
      <button type="button" class="sheet-item danger" data-act="block">${prefs.blocked ? "✅ Unblock" : "🚫 Block"}</button>
      <button type="button" class="sheet-item danger" data-act="delete">🗑️ Delete chat</button>
      <button type="button" class="sheet-item" data-act="cancel">Cancel</button>
    </div></div>`;
    document.body.classList.add("overlay-open");
    const done = (v) => { closeOverlay(); resolve(v); };
    root.querySelector(".fb-backdrop").onclick = (e) => { if (e.target === e.currentTarget) done(null); };
    root.querySelectorAll("[data-act]").forEach((b) => b.onclick = () =>
      done(b.dataset.act === "cancel" ? null : b.dataset.act));
  });
}

async function viewChat(view, userId) {
  view.innerHTML = `<div class="chatbox messenger">
    <div class="chat-head" id="chat-head"><div class="meta">Loading chat…</div></div>
    <div class="chat-wrap">
      <div class="chatmsgs" id="chat-msgs"></div>
      <button type="button" class="scroll-bottom-btn" id="scroll-bottom" hidden aria-label="Scroll to bottom">↓</button>
    </div>
    <div class="reply-bar" id="reply-bar" hidden></div>
    <div class="emoji-picker" id="emoji-picker" hidden>${MSG_EMOJIS.map((e) =>
      `<button type="button" data-emoji="${e}" aria-label="Insert ${e}">${e}</button>`).join("")}</div>
    <form class="chat-form" id="chat-form">
      <label class="chat-tool" aria-label="Send photo" title="Send photo">${icon("image")}
        <input type="file" id="chat-photo" accept="image/*" hidden></label>
      <div class="chat-pill">
        <input id="chat-input" placeholder="Aa" maxlength="4000" autocomplete="off" aria-label="Message">
        <button type="button" class="chat-emoji-btn" id="emoji-btn" aria-label="Emoji">😊</button>
      </div>
      <button class="chat-send" id="chat-send" type="submit" aria-label="Send like">👍</button>
    </form></div>`;
  const box = document.getElementById("chat-msgs");
  const input = document.getElementById("chat-input");
  const sendBtn = document.getElementById("chat-send");
  const scrollBtn = document.getElementById("scroll-bottom");
  refreshBadges();
  let other = null, prefs = { muted: false, archived: false, blocked: false }, blockedByThem = false;
  let messages = [], replyTo = null, first = true, typingShown = false, lastTypingSent = 0;
  const nearBottom = () => box.scrollHeight - box.scrollTop - box.clientHeight < 140;
  const toBottom = (smooth) => box.scrollTo({ top: box.scrollHeight, behavior: smooth ? "smooth" : "auto" });
  box.onscroll = () => { scrollBtn.hidden = nearBottom(); };
  scrollBtn.onclick = () => toBottom(true);

  const dayLabel = (ts) => {
    const d = new Date(ts), today = new Date(), yday = new Date(Date.now() - 864e5);
    const same = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    if (same(d, today)) return "Today " + time;
    if (same(d, yday)) return "Yesterday " + time;
    return d.toLocaleDateString([], { month: "short", day: "numeric", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" }) + " " + time;
  };
  const msgHtml = (m, prev, next) => {
    const groupedPrev = prev && prev.fromMe === m.fromMe && m.createdAt - prev.createdAt < 5 * 60000 &&
      new Date(prev.createdAt).toDateString() === new Date(m.createdAt).toDateString();
    const groupedNext = next && next.fromMe === m.fromMe && next.createdAt - m.createdAt < 5 * 60000;
    const reacts = m.reactions && m.reactions.length
      ? `<span class="msg-reacts">${[...new Set(m.reactions.map((r) => (reactionOf(r.type) || {}).emoji || ""))].join("")}${m.reactions.length > 1 ? `<small>${m.reactions.length}</small>` : ""}</span>` : "";
    const quote = m.replyTo ? `<div class="msg-quote">${m.replyTo.unsent ? "Message unsent"
      : m.replyTo.photoId && !m.replyTo.body ? "📷 Photo" : esc(m.replyTo.body.slice(0, 90))}</div>` : "";
    const inner = m.unsent ? `<span class="msg-unsent">${m.fromMe ? "You unsent a message" : "Message unsent"}</span>`
      : `${quote}${m.photoId ? `<img class="msg-photo" src="${photoUrl(m.photoId)}" alt="Photo" loading="lazy" decoding="async" data-msg-photo="${m.photoId}">` : ""}${m.body ? `<span class="msg-text">${esc(m.body)}</span>` : ""}`;
    return `<div class="msg-row ${m.fromMe ? "mine" : ""} ${groupedPrev ? "grouped" : ""}" data-msg="${m.id}">
      ${!m.fromMe ? `<span class="msg-ava">${groupedNext ? "" : avatarHtml(other)}</span>` : ""}
      <div class="msg ${m.fromMe ? "mine" : ""} ${m.unsent ? "unsent" : ""} ${m.photoId && !m.body && !m.unsent ? "photo-only" : ""}"
        title="${new Date(m.createdAt).toLocaleString()}">${inner}${reacts}</div>
      <button type="button" class="msg-act-btn" data-act-for="${m.id}" aria-label="Message options" title="Message options">⋯</button>
    </div>`;
  };
  const renderAll = (forceBottom) => {
    const wasNear = nearBottom();
    let html = "", lastDay = "";
    messages.forEach((m, i) => {
      const day = new Date(m.createdAt).toDateString();
      if (day !== lastDay) { html += `<div class="chat-date">${dayLabel(m.createdAt)}</div>`; lastDay = day; }
      html += msgHtml(m, messages[i - 1], messages[i + 1]);
    });
    const lastMine = [...messages].reverse().find((m) => m.fromMe && !m.unsent);
    if (lastMine) html += `<div class="seen-line">${lastMine.readAt
      ? "✓✓ Seen " + new Date(lastMine.readAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
      : "✓ Sent"}</div>`;
    if (typingShown) html += `<div class="msg-row"><span class="msg-ava">${avatarHtml(other)}</span>
      <div class="msg typing-bubble"><span></span><span></span><span></span></div></div>`;
    box.innerHTML = html || emptyState("chat", `Say hello to ${esc(other ? other.displayName : "")} 👋`);
    box.querySelectorAll("[data-msg-photo]").forEach((img) => img.onclick = () => openPhotoViewer(img.dataset.msgPhoto, "Chat photo"));
    box.querySelectorAll("[data-act-for]").forEach((b) => b.onclick = () => openMsgActions(b.dataset.actFor));
    box.querySelectorAll(".msg-row").forEach((row) => {
      let timer = null;
      row.addEventListener("touchstart", () => { timer = setTimeout(() => openMsgActions(row.dataset.msg), 480); }, { passive: true });
      row.addEventListener("touchend", () => clearTimeout(timer));
      row.addEventListener("touchmove", () => clearTimeout(timer), { passive: true });
      row.addEventListener("contextmenu", (e) => { e.preventDefault(); openMsgActions(row.dataset.msg); });
    });
    if (forceBottom || wasNear) toBottom(false); else scrollBtn.hidden = false;
  };
  const openMsgActions = (msgId) => {
    const m = messages.find((x) => x.id === msgId);
    if (!m) return;
    const root = overlayRoot();
    root.innerHTML = `<div class="fb-backdrop"><div class="fb-sheet chat-sheet" role="dialog" aria-label="Message options">
      <div class="msg-react-bar">${REACTIONS.map((r) =>
        `<button type="button" data-react="${r.type}" aria-label="${r.label}">${r.emoji}</button>`).join("")}</div>
      ${m.unsent ? "" : `<button type="button" class="sheet-item" data-act="reply">↩️ Reply</button>`}
      ${m.fromMe && !m.unsent ? `<button type="button" class="sheet-item danger" data-act="delete-everyone">🗑️ Remove for everyone</button>` : ""}
      <button type="button" class="sheet-item danger" data-act="delete-me">🗑️ Remove for me</button>
      <button type="button" class="sheet-item" data-act="cancel">Cancel</button>
    </div></div>`;
    document.body.classList.add("overlay-open");
    root.querySelector(".fb-backdrop").onclick = (e) => { if (e.target === e.currentTarget) closeOverlay(); };
    root.querySelectorAll("[data-react]").forEach((b) => b.onclick = async () => {
      closeOverlay();
      try {
        const d = await postJson(`/api/messages/react/${msgId}`, { type: b.dataset.react });
        m.reactions = d.reactions; renderAll(false);
      } catch (e) { toast(e.message); }
    });
    root.querySelectorAll("[data-act]").forEach((b) => b.onclick = async () => {
      const act = b.dataset.act;
      if (act === "cancel") { closeOverlay(); return; }
      if (act === "reply") { closeOverlay(); setReply(m); return; }
      if (act === "delete-me" || act === "delete-everyone") {
        const everyone = act === "delete-everyone";
        // Confirm sheet: bhul kore remove na hoy.
        root.innerHTML = `<div class="fb-backdrop"><div class="fb-sheet chat-sheet" role="dialog" aria-label="Remove message">
          <div class="sheet-head"><div><b>Remove message?</b><div class="meta">${everyone
            ? "Everyone will see that a message was removed."
            : "This message will be removed only for you."}</div></div></div>
          <button type="button" class="sheet-item danger" data-confirm="yes">🗑️ ${everyone ? "Remove for everyone" : "Remove for me"}</button>
          <button type="button" class="sheet-item" data-confirm="no">Cancel</button></div></div>`;
        root.querySelector(".fb-backdrop").onclick = (e) => { if (e.target === e.currentTarget) closeOverlay(); };
        root.querySelectorAll("[data-confirm]").forEach((c) => c.onclick = async () => {
          closeOverlay();
          if (c.dataset.confirm !== "yes") return;
          // v96: sathe sathe screen theke gayeb + tombstone (poll fire
          // ante parbe na), server remove background-e retry shoho.
          if (everyone) { m.unsent = true; m.body = ""; m.photoId = null; m.reactions = []; }
          else { addTombstone(REMOVED_MSGS_KEY, msgId); messages = messages.filter((x) => x.id !== msgId); }
          renderAll(false); toast(everyone ? "Message removed for everyone" : "Message removed");
          try { await postJson(`/api/messages/delete/${msgId}`, { scope: everyone ? "everyone" : "me" }); }
          catch { queueOffline(`/api/messages/delete/${msgId}`,
            { scope: everyone ? "everyone" : "me" }, "message remove", true); }
        });
      }
    });
  };
  const setReply = (m) => {
    replyTo = m;
    const bar = document.getElementById("reply-bar");
    bar.hidden = false;
    bar.innerHTML = `<div class="reply-bar-text">Replying to ${m.fromMe ? "yourself" : esc(other.displayName)}:
      <b>${m.photoId && !m.body ? "📷 Photo" : esc((m.body || "").slice(0, 60))}</b></div>
      <button type="button" class="iconbtn" id="reply-cancel" aria-label="Cancel reply">${icon("x")}</button>`;
    document.getElementById("reply-cancel").onclick = () => { replyTo = null; bar.hidden = true; };
    input.focus();
  };
  const paintHead = () => {
    document.getElementById("chat-head").innerHTML =
      `<button class="iconbtn" onclick="location.hash='#/messages'" aria-label="Back to chats">${icon("back")}</button>
       <span class="ava-wrap">${avatarHtml(other)}${other.online ? '<span class="online-dot"></span>' : ""}</span>
       <div class="who"><div class="name" onclick="location.hash='${profileLink(other)}'">${esc(other.displayName)}${aiBadge(other)}</div>
       <div class="meta">${other.isAi ? "AI · auto-reply" : other.online ? "Active now" : "@" + esc(other.username)}${prefs.muted ? " · 🔕 Muted" : ""}</div></div>
       <button type="button" class="iconbtn chat-delete-btn" id="chat-delete" aria-label="Delete chat" title="Delete chat">${icon("trash")}</button>
       <button type="button" class="iconbtn" id="chat-options" aria-label="Chat options">${icon("dots")}</button>`;
    document.getElementById("chat-delete").onclick = () =>
      deleteChat(other, () => { messages = []; location.hash = "#/messages"; });
    document.getElementById("chat-options").onclick = async () => {
      const action = await chatOptionsSheet(other, prefs);
      if (!action) return;
      if (action === "delete") {
        deleteChat(other, () => { messages = []; location.hash = "#/messages"; });
        return;
      }
      const patch = action === "mute" ? { muted: !prefs.muted }
        : action === "archive" ? { archived: !prefs.archived } : { blocked: !prefs.blocked };
      const next = await setChatPref(userId, patch,
        action === "mute" ? (patch.muted ? "Notifications muted 🔕" : "Notifications on 🔔")
        : action === "archive" ? (patch.archived ? "Chat archived" : "Chat unarchived")
        : (patch.blocked ? "Blocked" : "Unblocked"));
      if (next) { prefs = next; paintHead(); paintComposerState(); }
    };
  };
  const paintComposerState = () => {
    const blocked = prefs.blocked || blockedByThem;
    input.disabled = blocked;
    input.placeholder = prefs.blocked ? "You blocked this person" : blockedByThem ? "You can't message this person" : "Aa";
    sendBtn.disabled = blocked;
  };
  let lastHeadSig = "", lastMsgSig = "";
  const msgSig = (arr, typing) => JSON.stringify(arr.map((m) =>
    [m.id, m.body, m.photoId, m.unsent, m.reactions, m.replyTo && m.replyTo.id])) + "|" + typing;
  const poll = async () => {
    if (document.hidden && !first) return;
    const d = await api(`/api/messages/${userId}?sync=1`);
    other = d.user; prefs = d.prefs; blockedByThem = d.blockedByThem;
    const headSig = JSON.stringify([other.id, other.displayName, other.online, other.avatarUrl,
      other.avatarPhotoId, prefs.muted, prefs.blocked, blockedByThem]);
    // v96: remove kora message / delete kora chat-er purano history
    // poll-e fire ashbe na.
    const delAt = chatDeletedAt(userId);
    d.messages = d.messages.filter((m) => m.createdAt > delAt && !msgRemoved(m.id));
    const sig = msgSig(d.messages, d.typing);
    const changed = sig !== lastMsgSig;
    messages = d.messages; typingShown = d.typing;
    if (first) { lastHeadSig = headSig; lastMsgSig = sig; paintHead(); paintComposerState();
      first = false; updateBadges(); renderAll(true); return; }
    if (headSig !== lastHeadSig) { lastHeadSig = headSig; paintHead(); paintComposerState(); }
    if (changed) { lastMsgSig = sig; renderAll(false); }
    else { // seen tick sudhu in-place, full rerender/flash na
      const lastMine = [...messages].reverse().find((m) => m.fromMe && !m.unsent);
      const seenEl = box.querySelector(".seen-line");
      if (seenEl && lastMine) {
        const txt = lastMine.readAt
          ? "✓✓ Seen " + new Date(lastMine.readAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
          : "✓ Sent";
        if (seenEl.textContent !== txt) seenEl.textContent = txt;
      }
    }
  };
  await poll();
  chatTimer = setInterval(() => poll().catch(() => {}), pollMs(2500, 5000));
  const paintSend = () => {
    const has = input.value.trim().length > 0;
    sendBtn.innerHTML = has ? icon("send") : "👍";
    sendBtn.setAttribute("aria-label", has ? "Send" : "Send like");
    sendBtn.classList.toggle("thumb", !has);
  };
  paintSend();
  input.oninput = () => {
    paintSend();
    if (input.value.trim() && Date.now() - lastTypingSent > 3000) {
      lastTypingSent = Date.now();
      postJson(`/api/messages/${userId}/typing`, {}).catch(() => {});
    }
  };
  const picker = document.getElementById("emoji-picker");
  document.getElementById("emoji-btn").onclick = () => { picker.hidden = !picker.hidden; };
  picker.querySelectorAll("[data-emoji]").forEach((b) => b.onclick = () => {
    input.value += b.dataset.emoji; paintSend(); input.focus();
  });
  const sendMessage = async (payload, optimistic) => {
    // v97: idempotent send — retry/queue flush-e duplicate na.
    if (!payload.clientMsgId)
      payload.clientMsgId = "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    const temp = { id: "tmp-" + Date.now(), fromMe: true, body: optimistic.body || "",
      photoId: optimistic.photoId || null, replyTo: replyTo ? { id: replyTo.id, body: replyTo.body, photoId: replyTo.photoId, fromMe: replyTo.fromMe } : null,
      reactions: [], readAt: null, unsent: false, createdAt: Date.now() };
    messages.push(temp); renderAll(true);
    if (!navigator.onLine) { // v87 offline queue (message)
      queueOffline(`/api/messages/${userId}`, payload, "message");
      return;
    }
    try {
      const { message, aiReply, aiReply2, aiTypingMs, aiReplyDelayMs, aiSeenMs, aiGhosted } =
        await postJson(`/api/messages/${userId}`, payload);
      messages = messages.map((m) => m.id === temp.id ? message : m);
      renderAll(true);
      // v80 human timing: seen age/pore, typing sudhu sesh ongse,
      // late reply late-i ashe, ghost hole seen kore chup thake,
      // double-text por por ashe. Poll sync-o due holei dekhay.
      if (aiSeenMs) setTimeout(() => poll().catch(() => {}), Math.min(aiSeenMs + 300, 120000));
      if (aiGhosted) { /* seen kore reply dilo na — manusher motoi */ }
      else if (aiReply) {
        const delay = Math.min(1500, Math.max(450, aiReplyDelayMs || aiTypingMs || 900));
        const typingFor = Math.min(delay, Math.max(450, aiTypingMs || 900));
        setTimeout(() => { typingShown = true; renderAll(true); }, Math.max(0, delay - typingFor));
        setTimeout(() => { typingShown = false;
          if (!messages.some((m) => m.id === aiReply.id)) messages.push(aiReply);
          renderAll(true); poll().catch(() => {}); }, delay);
        if (aiReply2) setTimeout(() => {
          if (!messages.some((m) => m.id === aiReply2.id)) messages.push(aiReply2);
          renderAll(true); }, delay + Math.max(600, aiReply2.createdAt - aiReply.createdAt));
      }
    } catch (err) {
      // v97: server slow/error hole message hariye jabe na — screen-e
      // thakbe, queue theke auto retry hobe (eki clientMsgId), AI
      // reply poll-e eshe jabe. Blocked hole queue na, sotti error.
      if (/blocked|message this person/i.test(err.message)) {
        messages = messages.filter((m) => m.id !== temp.id); renderAll(false);
        toast(err.message); throw err;
      }
      queueOffline(`/api/messages/${userId}`, payload, "message", true);
      toast("Network slow — message queue-te ase, auto jabe");
      setTimeout(() => flushOfflineQueue().then(() => poll().catch(() => {})), 4000);
    }
  };
  document.getElementById("chat-photo").onchange = async (e) => {
    const file = e.target.files[0]; e.target.value = "";
    if (!file) return;
    toast("Sending photo…");
    try {
      const up = await uploadPhoto(file);
      const caption = input.value.trim(); input.value = ""; paintSend();
      const replyId = replyTo ? replyTo.id : undefined;
      replyTo = null; document.getElementById("reply-bar").hidden = true;
      await sendMessage({ body: caption, photoId: up.id, replyToId: replyId }, { body: caption, photoId: up.id });
    } catch (err) { if (!/blocked|message this/i.test(err.message)) toast(err.message); }
  };
  document.getElementById("chat-form").onsubmit = async (e) => {
    e.preventDefault();
    const body = input.value.trim() || "👍"; // empty = quick like thumb
    input.value = ""; paintSend(); picker.hidden = true;
    const replyId = replyTo ? replyTo.id : undefined;
    replyTo = null; document.getElementById("reply-bar").hidden = true;
    try { await sendMessage({ body, replyToId: replyId }, { body }); }
    catch { input.value = body === "👍" ? "" : body; paintSend(); }
  };
}

async function viewSettings(view) {
  view.innerHTML = pageHead("Settings", "Profile, appearance and security") + settingsHtml();
  wireSettings();
}

async function viewAdmin(view) {
  if (!me.isAdmin) { view.innerHTML = `<div class="card">${emptyState("shield", "Admin only.")}</div>`; return; }
  const [u, p] = await Promise.all([api("/api/admin/users"), api("/api/admin/posts")]);
  view.innerHTML = pageHead("Admin panel", "Users and recent posts") +
    `<div class="card"><h3 style="margin-top:0">Users (${u.users.length})</h3>
    <div style="overflow-x:auto"><table class="admin"><tr><th>User</th><th>Email</th><th>Joined</th><th></th></tr>
    ${u.users.map((x) => `<tr><td><b>${esc(x.displayName)}</b><br><span class="meta">@${esc(x.username)}${x.isAdmin ? " · admin" : ""}</span></td>
      <td>${esc(x.email)}</td><td>${new Date(x.createdAt).toLocaleDateString()}</td>
      <td>${x.id === me.id ? "" : `<button class="btn small danger" data-del-user="${x.id}">Delete</button>`}</td></tr>`).join("")}
    </table></div></div>
    <div class="card"><h3 style="margin-top:0">Recent posts (${p.posts.length})</h3>
    ${p.posts.length ? p.posts.map((x) => `<div class="person"><div class="who">
      <div><b>${esc(x.author.displayName)}</b> <span class="meta">${timeAgo(x.createdAt)}</span></div>
      <div class="meta">${esc((x.body || "(photo post)").slice(0, 120))}</div></div>
      <button class="btn small danger" data-del-post="${x.id}">Delete</button></div>`).join("")
      : emptyState("image", "No posts yet.")}</div>`;
  view.querySelectorAll("[data-del-user]").forEach((b) => (b.onclick = async () => {
    if (!confirm("Delete this user and all their content?")) return;
    const done = setBusy(b, ""); if (!done) return;
    try { await api(`/api/admin/users/${b.dataset.delUser}`, { method: "DELETE" }); await viewAdmin(view); }
    catch (e) { toast(e.message); done(); }
  }));
  view.querySelectorAll("[data-del-post]").forEach((b) => (b.onclick = async () => {
    if (!confirm("Delete this post?")) return;
    const done = setBusy(b, ""); if (!done) return;
    try { await api(`/api/admin/posts/${b.dataset.delPost}`, { method: "DELETE" }); await viewAdmin(view); }
    catch (e) { toast(e.message); done(); }
  }));
}


/* ---------- AI friend requests + daily posts ---------- */
// v77: explicit activity trigger once per session (background feed
// runs alone never reliably replaced old comments on owner posts).
let aiActivityTriggeredFor = null;
function triggerAiActivityOnce() {
  if (!me || me.isAi || aiActivityTriggeredFor === me.id) return;
  aiActivityTriggeredFor = me.id;
  postJson("/api/ai/activity", {}).catch(() => { aiActivityTriggeredFor = null; });
}
let aiFriendTimer = null, aiFriendStartedFor = null;
function stopAiSchedulers() {
  if (aiFriendTimer) { clearTimeout(aiFriendTimer); clearInterval(aiFriendTimer); aiFriendTimer = null; }
  aiFriendStartedFor = null;
}
// On login/session start: first AI friend request after 10s, then one
// every 60s, until server cap (20 AI requests total) is reached.
function scheduleAiFriendRequests() {
  if (!me || me.isAi || aiFriendStartedFor === me.id) return;
  aiFriendStartedFor = me.id;
  let firstStep = true;
  const step = async () => {
    if (!me || document.hidden && false) return;
    // v80: prothom request 10s-e, porer gula manusher moto irregular
    // gap-e (60s + random extra) — ghori dhore proti minute-e na.
    if (!firstStep) await new Promise((r) => setTimeout(r, Math.random() * 45000));
    firstStep = false;
    try {
      const d = await postJson("/api/ai/friend-request/next", {});
      if (d.from) { toast(`🤖 ${d.from.displayName} sent you a friend request`); refreshBadges(); }
      if (d.done) { stopAiSchedulers(); aiFriendStartedFor = me && me.id; return; }
    } catch { /* retry next minute */ }
    aiFriendTimer = setTimeout(step, 60000);
  };
  aiFriendTimer = setTimeout(step, 10000);
}
/* ---------- router ---------- */
// v103 STABLE ROUTER (owner: "kothaw click korle facebook er moto
// stability dhore rakhte partese na, onek flash martese"):
// 1) shell persistent (upore) 2) same tab click-e re-render na,
// scroll top 3) scroll navigation-er surutei, load seshe jump na
// 4) route token: druto click korle purano slow route notun page-er
// upor paint korte parbe na 5) skeleton-only first paint ager
// content thakle skip — purano page stable thake, upore patla
// loading bar, data ashle ekbare bodlay. Flash nai, smooth.
function routeLoading(on) {
  const bar = document.getElementById("route-loading");
  if (bar) bar.hidden = !on;
}
function guardedView(el, seq) {
  return new Proxy(el, {
    get(t, prop) {
      if (prop === "innerHTML") return t.innerHTML;
      const v = t[prop];
      if (prop === "insertAdjacentHTML")
        return (...a) => { if (seq === routeSeq) t.insertAdjacentHTML(...a); };
      return typeof v === "function" ? v.bind(t) : v;
    },
    set(t, prop, val) {
      if (prop === "innerHTML") {
        if (seq !== routeSeq) return true; // stale route paint na
        const html = String(val);
        const skeletonOnly = /skel/.test(html) &&
          !/id="stories"|reels-screen|class="inbox|chatbox|composer/.test(html);
        if (skeletonOnly && t.children.length && !t.querySelector(".skel")) {
          routeLoading(true); return true; // ager content stable thakuk
        }
        t.innerHTML = val; routeLoading(false); return true;
      }
      t[prop] = val; return true;
    },
  });
}
async function route(force) {
  const key = location.hash || "#/";
  if (!force && key === currentRouteKey && document.getElementById("view") &&
      document.getElementById("view").children.length) {
    window.scrollTo({ top: 0, behavior: "smooth" }); return;
  }
  currentRouteKey = key;
  const seq = ++routeSeq;
  // Leaving Reels (or re-entering): destroy every player first so no
  // reel audio can leak into another tab/view.
  stopStoryMedia();
  if (document.querySelector(".reel[data-reel]")) stopAllReels();
  stopHomeReels();
  if (homeReelObserver) { homeReelObserver.disconnect(); homeReelObserver = null; }
  if (reelsObserver) { reelsObserver.disconnect(); reelsObserver = null; }
  if (feedObserver) { feedObserver.disconnect(); feedObserver = null; }
  if (chatTimer) { clearInterval(chatTimer); chatTimer = null; }
  if (feedTimer) { clearInterval(feedTimer); feedTimer = null; }
  window.scrollTo(0, 0); // surutei top — load seshe jump/flash na
  const parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
  const page = parts[0] || "feed";
  if (!me) {
    try {
      let d;
      try { d = await api("/api/me", { timeoutMs: 10000 }); }
      catch (e) {
        if (!/Network slow|Failed to fetch|NetworkError|Load failed/i.test(e.message)) throw e;
        await new Promise((r) => setTimeout(r, 800));
        d = await api("/api/me", { timeoutMs: 10000 });
      }
      if (seq !== routeSeq) return;
      me = d.user; unreadN = d.unreadNotifications; unreadM = d.unreadMessages;
    } catch {
      if (seq !== routeSeq) return;
      // Videos open for everyone; everything else needs login.
      if (page === "reels" || page === "feed") {
        guestShell(page);
        const view = guardedView(document.getElementById("view"), seq);
        routeLoading(true);
        try { page === "reels" ? await viewReels(view) : await viewGuestHome(view); }
        catch (e) { if (seq === routeSeq) view.innerHTML = `<div class="card">${emptyState("play", esc(e.message))}</div>`; }
        if (seq === routeSeq) routeLoading(false);
        return;
      }
      renderAuth("login"); return;
    }
  }
  let active = { feed: "feed", reels: "reels", friends: "friends", messages: "messages", chat: "messages", notifications: "notifications" }[page] || "";
  if (page === "profile" && parts[1] && parts[1].toLowerCase() === me.username.toLowerCase()) active = "profile";
  if (page === "settings") active = "settings";
  if (page === "admin") active = "admin";
  shell(active);
  const view = guardedView(document.getElementById("view"), seq);
  routeLoading(true);
  try {
    if (page === "post" && parts[1]) await viewSinglePost(view, parts[1]);
    else if (page === "feed") await viewFeed(view);
    else if (page === "reels") await viewReels(view);
    else if (page === "profile" && parts[1]) await viewProfile(view, parts[1]);
    else if (page === "friends") await viewFriends(view);
    else if (page === "messages") await viewMessages(view);
    else if (page === "chat" && parts[1]) await viewChat(view, parts[1]);
    else if (page === "notifications") await viewNotifications(view);
    else if (page === "search" && parts[1]) await viewSearch(view, parts[1]);
    else if (page === "settings") await viewSettings(view);
    else if (page === "admin") await viewAdmin(view);
    else await viewFeed(view);
  } catch (e) {
    if (seq !== routeSeq) return;
    if (/log in/i.test(e.message)) { me = null; renderAuth("login"); return; }
    view.innerHTML = `<div class="card">${emptyState("spark", esc(e.message))}</div>`;
  }
  if (seq === routeSeq) routeLoading(false);
}
window.addEventListener("hashchange", () => route());
flushOfflineQueue(); // v87: ager offline queue thakle pathiye dao
// v86: boot splash (index.html) stays until first route paints; mark
// booted so the watchdog never shows Reload over a working app.
route().catch(() => {
  const view = document.getElementById("view") || $app;
  view.innerHTML = `<div class="card">${emptyState("spark", "App load hoy nai.")}<button class="btn" onclick="location.reload()">Reload</button></div>`;
});

/* ---------- PWA: install prompt + service worker ---------- */
let deferredInstall = null;
const isStandalone = () => window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
function showInstallBanner(html, onInstall) {
  if (isStandalone() || localStorage.getItem("install-dismissed")) return;
  document.querySelector(".install-banner")?.remove();
  const bar = document.createElement("div");
  bar.className = "install-banner";
  bar.innerHTML = `<img src="/icons/icon-192.png" alt=""><div class="grow">${html}</div>
    ${onInstall ? `<button class="btn" id="install-btn">Install App</button>` : ""}
    <button class="btn gray" id="install-close" aria-label="Dismiss">✕</button>`;
  document.body.appendChild(bar);
  bar.querySelector("#install-close").onclick = () => { localStorage.setItem("install-dismissed", "1"); bar.remove(); };
  if (onInstall) bar.querySelector("#install-btn").onclick = async () => { bar.remove(); await onInstall(); };
}
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredInstall = e;
  showInstallBanner(`<b>Install ${esc(APP_NAME)} app</b><div class="meta">Faster, full-screen, same account.</div>`, async () => {
    deferredInstall.prompt();
    await deferredInstall.userChoice;
    deferredInstall = null;
  });
});
window.addEventListener("appinstalled", () => { deferredInstall = null; toast(`${APP_NAME} app installed`); });
// iOS Safari has no install prompt: show Add to Home Screen hint.
if (/iphone|ipad|ipod/i.test(navigator.userAgent) && !isStandalone()) {
  setTimeout(() => showInstallBanner(
    `<b>Install ${esc(APP_NAME)} app</b><div class="meta">Tap Share ⬆️, then “Add to Home Screen”.</div>`, null), 2500);
}
if ("serviceWorker" in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  let swReloaded = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    // Only reload for an UPDATE (not first install), once, with a
    // sessionStorage timestamp guard so it can never loop.
    if (!hadController || swReloaded) return;
    try {
      const last = Number(sessionStorage.getItem("dnjbook-sw-reload") || 0);
      if (Date.now() - last < 15000) return;
      sessionStorage.setItem("dnjbook-sw-reload", String(Date.now()));
    } catch {}
    swReloaded = true; location.reload();
  });
  (async () => {
    try {
      // v91 force update (v95-eo thakbe): SW HTTP cache bypass + version check.
      const reg = await navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" });
      reg.addEventListener("updatefound", () => {
        const w = reg.installing;
        if (w) w.addEventListener("statechange", () => {
          if (w.state === "installed" && navigator.serviceWorker.controller)
            w.postMessage({ type: "SKIP_WAITING" });
        });
      });
      const check = () => {
        reg.update().catch(() => {});
        fetch("/version.json?ts=" + Date.now(), { cache: "no-store" })
          .then((r) => (r.ok ? r.json() : null))
          .then((d) => {
            if (d && Number(d.version) > APP_VERSION && window.__dnjForceReload)
              window.__dnjForceReload(Number(d.version));
          }).catch(() => {});
      };
      check(); // update check on load, don't wait for window load event
      document.addEventListener("visibilitychange", () => { if (!document.hidden) check(); });
      setInterval(check, 5 * 60 * 1000);
    } catch {}
  })();
}
