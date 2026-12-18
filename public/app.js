"use strict";
const APP_NAME = (window.APP_CONFIG && window.APP_CONFIG.APP_NAME) || "dnjbook";
const TAGLINE = (window.APP_CONFIG && window.APP_CONFIG.TAGLINE) || "";
document.title = APP_NAME;
const $app = document.getElementById("app");
let me = null, unreadN = 0, unreadM = 0, chatTimer = null, badgeTimer = null, feedTimer = null, feedCursor = null;
let suggPromise = null;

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
  share: '<path d="M13 5.5 20 12l-7 6.5v-4C7 14.5 4.5 17 3 20c0-6 3.5-10.5 10-11Z"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6.5 7l1 13h9l1-13M10 11v6M14 11v6"/>',
  back: '<path d="M19 12H5m6-7-7 7 7 7"/>',
  send: '<path d="M21 3 10.5 13.5M21 3l-6.8 18-3.7-7.5L3 9.8Z"/>',
  edit: '<path d="M16.5 4.5a2.1 2.1 0 0 1 3 3L8 19l-4 1 1-4Z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  check: '<path d="m4.5 12.5 5 5 10-11"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  calendar: '<rect x="3.5" y="5" width="17" height="16" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
  mail: '<rect x="3" y="5.5" width="18" height="13" rx="2.5"/><path d="m4 7 8 6 8-6"/>',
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
    `<span class="react-badge rb-${r.type}" title="${r.label} ${counts[r.type]}">${r.emoji}</span>`).join("")}</span><span class="react-total">${total}</span>`;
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
  const res = await fetch(path, { credentials: "same-origin", ...opts,
    headers: { ...(opts.body && typeof opts.body === "string" ? { "content-type": "application/json" } : {}), ...(opts.headers || {}) } });
  let data = {}; try { data = await res.json(); } catch {}
  if (!res.ok) throw new Error(data.error || "Something went wrong");
  return data;
}
const postJson = async (path, body, method = "POST") => {
  try { return await api(path, { method, body: JSON.stringify(body || {}) }); }
  catch (e) {
    if (path.startsWith("/api/auth/") && /Server error|Failed to fetch|NetworkError|Load failed/i.test(e.message)) {
      await new Promise((r) => setTimeout(r, 900));
      return api(path, { method, body: JSON.stringify(body || {}) });
    }
    throw e;
  }
};
function timeAgo(ts) {
  const s = Math.max(1, (Date.now() - ts) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return Math.floor(s / 60) + "m";
  if (s < 86400) return Math.floor(s / 3600) + "h";
  if (s < 86400 * 7) return Math.floor(s / 86400) + "d";
  return new Date(ts).toLocaleDateString();
}
const photoUrl = (id) => "/api/photo/" + encodeURIComponent(id);
function avatarHtml(user, cls = "") {
  if (user && user.avatarPhotoId) return `<span class="avatar ${cls}"><img src="${photoUrl(user.avatarPhotoId)}" alt=""></span>`;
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

// Client-side photo compression: resize + JPEG until ~300KB, then upload raw bytes.
async function uploadPhoto(file, maxDim = 1600) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bmp.width * scale); canvas.height = Math.round(bmp.height * scale);
  canvas.getContext("2d").drawImage(bmp, 0, 0, canvas.width, canvas.height);
  let blob = null;
  for (const q of [0.85, 0.75, 0.65, 0.5, 0.4]) {
    blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", q));
    if (blob && blob.size <= 300 * 1024) break;
  }
  if (!blob) throw new Error("Could not process that photo");
  const data = await api("/api/photos", { method: "POST", body: blob, headers: { "content-type": "image/jpeg" } });
  return data.id;
}

/* ---------- auth ---------- */
function renderAuth(mode = "login") {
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
        <span>👍 ❤️ 😆 Six reactions</span><span>💬 Real-time chat</span><span>🌙 Dark mode</span>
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
    </div></div>`;
  applyTheme(currentTheme());
  document.querySelector("[data-theme-toggle]").onclick = toggleTheme;
  const tp=document.getElementById("togglePw"); if(tp) tp.onclick=()=>{const f=document.querySelector("[name=password]"); const show=f.type==="password"; f.type=show?"text":"password"; tp.textContent=show?"Hide":"Show";};
  document.getElementById("switch").onclick = () => renderAuth(signup ? "login" : "signup");
  document.getElementById("authform").onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector("button"); btn.disabled = true;
    const errBox = document.getElementById("autherror"); errBox.hidden = true;
    const btnText = btn.textContent; btn.innerHTML = `<span class="spinner"></span>${signup ? "Creating account..." : "Logging in..."}`;
    const fd = Object.fromEntries(new FormData(e.target).entries());
    try {
      const data = await postJson(signup ? "/api/auth/signup" : "/api/auth/login", fd);
      me = data.user; unreadN = 0; unreadM = 0; suggPromise = null;
      location.hash = "#/"; await route();
      toast(signup ? `Welcome to ${APP_NAME}, ${me.displayName}!` : `Welcome back, ${me.displayName}!`);
    } catch (err) { errBox.textContent = err.message; errBox.hidden = false; toast(err.message); btn.disabled = false; btn.textContent = btnText; }
  };
}
function stopTimers() {
  if (chatTimer) { clearInterval(chatTimer); chatTimer = null; }
  if (badgeTimer) { clearInterval(badgeTimer); badgeTimer = null; }
  if (feedTimer) { clearInterval(feedTimer); feedTimer = null; }
}

/* ---------- shell: 5 tabs ---------- */
const TABS = [
  { key: "feed", label: "Home", ic: "home", go: "#/" },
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
  const tabGo = (t) => t.go || profileLink(me);
  $app.innerHTML = `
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
      ${TABS.map((t) => `<button class="tab ${active === t.key ? "active" : ""}" data-go="${tabGo(t)}" aria-label="${t.label}">${icon(t.ic)}${t.label}${tabBadge(t)}</button>`).join("")}
      <div class="side-sep"></div>
      <button class="tab ${active === "settings" ? "active" : ""}" data-go="#/settings">${icon("settings")}Settings</button>
      ${me.isAdmin ? `<button class="tab ${active === "admin" ? "active" : ""}" data-go="#/admin">${icon("shield")}Admin panel</button>` : ""}
      <button class="tab" id="logout">${icon("logout")}Log out</button>
    </nav></aside>
    <main class="feedcol" id="view"><div class="card"><div class="skel" style="height:22px;width:45%;margin-bottom:14px"></div><div class="skel" style="height:90px"></div></div></main>
    <aside class="rail right"><div class="rail-card"><h3>People you may know</h3>
      <div id="suggestions">${emptyState("spark", "Loading…")}</div></div></aside>
  </div>
  <nav class="bottomnav" aria-label="Main tabs">
    ${TABS.map((t) => `<button data-go="${tabGo(t)}" class="${active === t.key ? "active" : ""}" aria-label="${t.label}">${icon(t.ic)}<span>${t.label}</span>${tabBadge(t)}</button>`).join("")}
  </nav>`;
  applyTheme(currentTheme());
  document.querySelector("[data-theme-toggle]").onclick = toggleTheme;
  document.querySelectorAll("[data-go]").forEach((el) => (el.onclick = () => (location.hash = el.dataset.go)));
  const lo = document.getElementById("logout");
  if (lo) lo.onclick = logout;
  document.getElementById("globalsearch").onkeydown = (e) => {
    if (e.key === "Enter" && e.target.value.trim()) location.hash = "#/search/" + encodeURIComponent(e.target.value.trim());
  };
  loadSuggestions();
  if (!badgeTimer) badgeTimer = setInterval(refreshBadges, 10000);
}
async function logout() {
  try { await postJson("/api/auth/logout"); } catch {}
  me = null; suggPromise = null; stopTimers(); location.hash = "#/"; renderAuth("login");
}
function updateBadges() {
  document.querySelectorAll("[data-badge]").forEach((b) => {
    const n = b.dataset.badge === "messages" ? unreadM : unreadN;
    b.textContent = n > 99 ? "99+" : n;
    b.hidden = !n;
  });
  document.title = (unreadN + unreadM > 0 ? `(${unreadN + unreadM}) ` : "") + APP_NAME;
}
async function refreshBadges() {
  if (!me || document.hidden) return;
  try {
    const d = await api("/api/me");
    const newN = d.unreadNotifications > unreadN, newM = d.unreadMessages > unreadM;
    unreadN = d.unreadNotifications; unreadM = d.unreadMessages;
    updateBadges();
    const page = location.hash.replace(/^#\/?/, "").split("/")[0];
    if (newM && page !== "chat" && page !== "messages") toast("💬 New message");
    else if (newN && page !== "notifications") toast("🔔 New notification");
    if (newM && page === "messages") route();
    if (newN && page === "notifications") route();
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
      <div class="name" onclick="location.hash='${profileLink(u)}'">${esc(u.displayName)}</div>
      <div class="meta">@${esc(u.username)}</div>
      <div class="person-actions">${actions}</div></div></div>`;
}
function personRow(u, actions = "") {
  return `<div class="person">${avatarHtml(u)}<div class="who">
    <div class="name" onclick="location.hash='${profileLink(u)}'">${esc(u.displayName)}</div>
    <div class="meta">@${esc(u.username)}</div></div>${actions}</div>`;
}

/* ---------- posts ---------- */
function postCard(p) {
  const mine = me && p.author.id === me.id;
  const counts = p.reactions || { like: p.likeCount || 0, love: 0, haha: 0, wow: 0, sad: 0, angry: 0 };
  const total = p.reactionCount ?? p.likeCount ?? 0;
  const my = p.myReaction || (p.likedByMe ? "like" : null);
  return `<article class="card post" data-post="${p.id}" data-my-reaction="${my || ""}" data-reactions='${JSON.stringify(counts)}'>
    <div class="post-head">${avatarHtml(p.author)}
      <div class="who"><div class="name" onclick="location.hash='${profileLink(p.author)}'">${esc(p.author.displayName)}</div>
      <div class="meta">${timeAgo(p.createdAt)} · ${icon("globe")} Public</div></div>
      ${mine || me.isAdmin ? `<button class="iconbtn subtle" data-act="delete-post" title="Delete post" aria-label="Delete post">${icon("trash")}</button>` : ""}
    </div>
    ${p.body ? `<div class="post-body">${esc(p.body)}</div>` : ""}
    ${p.photoId ? `<img class="post-photo" src="${photoUrl(p.photoId)}" alt="Post photo" loading="lazy">` : ""}
    <div class="post-stats">
      <span class="stats-left" data-reactstats>${reactionStatsHtml(counts, total)}</span>
      <button class="stats-comments" data-act="comments" data-commentcount>${p.commentCount ? `${p.commentCount} comment${p.commentCount > 1 ? "s" : ""}` : ""}</button>
    </div>
    <div class="post-actions">
      <div class="react-wrap">
        <div class="react-picker" role="menu" aria-label="Choose a reaction" hidden>
          ${REACTIONS.map((r, i) => `<button type="button" class="react-opt" style="--i:${i}" data-react="${r.type}" role="menuitem" aria-label="${r.label}"><span class="react-opt-emoji">${r.emoji}</span><span class="react-tip">${r.label}</span></button>`).join("")}
        </div>
        <button type="button" data-act="react" class="react-btn ${my ? "reacted r-" + my : ""}" aria-haspopup="menu" aria-label="React. Hold or hover for more reactions">${reactButtonHtml(my)}</button>
      </div>
      <button type="button" data-act="comments" aria-label="Comment">${icon("comment")}<span>Comment</span></button>
      <button type="button" data-act="share" aria-label="Share">${icon("share")}<span>Share</span></button>
    </div>
    <div class="comments" hidden></div>
  </article>`;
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
document.addEventListener("scroll", () => closePickers(), { passive: true, capture: true });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closePickers(); });

function composerHtml() {
  return `<div class="card composer">
    <div class="composer-top">${avatarHtml(me)}
      <textarea id="composer-text" placeholder="What's on your mind, ${esc(me.displayName.split(" ")[0])}?" maxlength="5000" aria-label="Write a post"></textarea></div>
    <img class="preview" id="composer-preview" hidden alt="">
    <div class="composer-actions">
      <button class="btn ghost" id="composer-photo-btn">${icon("image")}Photo</button>
      <input type="file" id="composer-photo" accept="image/*" hidden>
      <button class="btn" id="composer-post" style="flex:1">Post</button>
    </div></div>`;
}
function wireComposer(onPosted) {
  let photoId = null;
  const fileInput = document.getElementById("composer-photo");
  document.getElementById("composer-photo-btn").onclick = () => fileInput.click();
  fileInput.onchange = async () => {
    const file = fileInput.files[0]; if (!file) return;
    const preview = document.getElementById("composer-preview");
    preview.src = URL.createObjectURL(file); preview.hidden = false;
    const done = setBusy(document.getElementById("composer-photo-btn"), "Uploading");
    try { photoId = await uploadPhoto(file); toast("Photo ready"); }
    catch (e) { toast(e.message); preview.hidden = true; }
    finally { done && done(); }
  };
  document.getElementById("composer-post").onclick = async (e) => {
    const body = document.getElementById("composer-text").value.trim();
    if (!body && !photoId) return toast("Write something or add a photo");
    const done = setBusy(e.target, "Posting");
    if (!done) return;
    try {
      const { post } = await postJson("/api/posts", { body, photoId });
      document.getElementById("composer-text").value = "";
      document.getElementById("composer-preview").hidden = true; photoId = null;
      onPosted(post);
    } catch (err) { toast(err.message); }
    done();
  };
}
document.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-act],[data-react]");
  if (!btn) { closePickers(); return; }
  if (!me) return;
  const card = btn.closest("[data-post]"); if (!card) return;
  const postId = card.dataset.post;
  try {
    if (btn.dataset.react) {
      await applyReaction(card, btn.dataset.react);
    } else if (btn.dataset.act === "react") {
      if (suppressReactClick) { suppressReactClick = false; return; }
      await applyReaction(card, "like");
    } else if (btn.dataset.act === "delete-post") {
      if (!confirm("Delete this post?")) return;
      btn.disabled = true;
      await api(`/api/posts/${postId}`, { method: "DELETE" });
      card.remove(); toast("Post deleted");
    } else if (btn.dataset.act === "share") {
      const url = location.origin + location.pathname + "#/";
      if (navigator.share) { try { await navigator.share({ title: APP_NAME, url }); } catch {} }
      else { await navigator.clipboard.writeText(url); toast("Link copied"); }
    } else if (btn.dataset.act === "comments") {
      const box = card.querySelector(".comments");
      box.hidden = !box.hidden;
      box.classList.toggle("open", !box.hidden);
      if (!box.hidden && !box.dataset.loaded) { box.dataset.loaded = "1"; await loadComments(card, postId); }
      if (!box.hidden) box.querySelector("input")?.focus({ preventScroll: true });
    }
  } catch (err) { toast(err.message); }
});
async function loadComments(card, postId) {
  const box = card.querySelector(".comments");
  box.innerHTML = emptyState("comment", "Loading comments…");
  try {
    const { comments } = await api(`/api/posts/${postId}/comments`);
    box.innerHTML = comments.map(commentHtml).join("") + `
      <form class="comment-form">${avatarHtml(me, "sm")}
        <input placeholder="Write a comment…" maxlength="2000" required aria-label="Write a comment">
        <button class="btn small" type="submit">Send</button></form>`;
    box.querySelector("form").onsubmit = async (e) => {
      e.preventDefault();
      const input = e.target.querySelector("input");
      const done = setBusy(e.target.querySelector("button"), "");
      if (!done) return;
      try {
        const { comment } = await postJson(`/api/posts/${postId}/comments`, { body: input.value.trim() });
        e.target.insertAdjacentHTML("beforebegin", commentHtml(comment));
        input.value = "";
        const cc = card.querySelector("[data-commentcount]");
        const n = (parseInt(cc.textContent) || 0) + 1;
        cc.textContent = `${n} comment${n > 1 ? "s" : ""}`;
      } catch (err) { toast(err.message); }
      done();
    };
  } catch (err) { box.innerHTML = emptyState("comment", esc(err.message)); }
}
const commentHtml = (c) => `<div class="comment">${avatarHtml(c.author, "sm")}
  <div class="bubble"><div class="cname">${esc(c.author.displayName)}</div>
  <div class="ctext">${esc(c.body)}</div><div class="meta">${timeAgo(c.createdAt)}</div></div></div>`;

/* ---------- views ---------- */
async function viewFeed(view) {
  feedCursor = null;
  const hr = new Date().getHours();
  const greet = hr < 12 ? "Good morning" : hr < 18 ? "Good afternoon" : "Good evening";
  view.innerHTML = `<div class="page-head feed-head"><span class="eyebrow">${esc(APP_NAME)} · Home</span>
      <h1>${greet}, ${esc(me.displayName.split(" ")[0])} 👋</h1><p>See what's new from your people</p></div>` +
    `<div class="stories" id="stories" hidden></div>` + composerHtml() +
    `<div id="feedlist"><div class="card"><div class="skel" style="height:20px;width:40%;margin-bottom:12px"></div><div class="skel" style="height:110px"></div></div></div>
    <div style="text-align:center"><button class="btn gray" id="loadmore" hidden>Load more posts</button></div>`;
  wireComposer((post) => {
    const list = document.getElementById("feedlist");
    if (list.querySelector(".empty")) list.innerHTML = "";
    list.insertAdjacentHTML("afterbegin", postCard(post));
  });
  // Stories-style row from suggestions (same cached call as the right rail).
  fetchSuggestions().then((users) => {
    const row = document.getElementById("stories");
    if (!row || !users.length) return;
    row.innerHTML = `<div class="story create" onclick="location.hash='${profileLink(me)}'" title="Your profile">
        <span class="story-media">${avatarHtml(me, "story-ava")}</span>
        <span class="story-plus">${icon("plus")}</span>
        <span class="sname">Create story</span></div>` +
      users.slice(0, 12).map((u) => `
      <div class="story" onclick="location.hash='${profileLink(u)}'" title="${esc(u.displayName)}"
        style="--sh:${hueOf(u)}">
        <span class="story-media">${u.avatarPhotoId ? `<img src="${photoUrl(u.avatarPhotoId)}" alt="">` : `<span class="story-initial">${esc(u.displayName.trim()[0] || "?").toUpperCase()}</span>`}</span>
        <span class="ring">${avatarHtml(u, "sm")}</span>
        <span class="sname">${esc(u.displayName.split(" ")[0])}</span></div>`).join("");
    row.hidden = false;
  });
  const load = async () => {
    const d = await api("/api/feed" + (feedCursor ? `?cursor=${encodeURIComponent(feedCursor)}` : ""));
    const list = document.getElementById("feedlist");
    if (!feedCursor) list.innerHTML = d.posts.length ? "" :
      `<div class="card">${emptyState("spark", "No posts yet.<br>Be the first to post something!")}</div>`;
    list.insertAdjacentHTML("beforeend", d.posts.map(postCard).join(""));
    feedCursor = d.nextCursor;
    document.getElementById("loadmore").hidden = !feedCursor;
  };
  document.getElementById("loadmore").onclick = () => load().catch((e) => toast(e.message));
  await load();
  // Real-time feed: check for new posts every 15s while on the feed and visible.
  if (feedTimer) clearInterval(feedTimer);
  feedTimer = setInterval(async () => {
    if (document.hidden || !me) return;
    const page = location.hash.replace(/^#\/?/, "").split("/")[0];
    if (page && page !== "feed") return;
    try {
      const d = await api("/api/feed");
      const list = document.getElementById("feedlist");
      if (!list) return;
      const fresh = d.posts.filter((p) => !list.querySelector(`[data-post="${p.id}"]`));
      if (fresh.length) {
        if (list.querySelector(".empty")) list.innerHTML = "";
        list.insertAdjacentHTML("afterbegin", fresh.map(postCard).join(""));
        toast(fresh.length === 1 ? "🆕 New post" : `🆕 ${fresh.length} new posts`);
      }
    } catch {}
  }, 15000);
}

function settingsHtml() {
  return `
  <div class="card"><h3 style="margin-top:0">Profile</h3>
    <div class="meta" style="margin-bottom:12px">Username @${esc(me.username)}${me.email ? ` · ${esc(me.email)}` : ""} · Member since ${new Date(me.createdAt).toLocaleDateString()}${me.isAdmin ? " · Admin" : ""}</div>
    <form id="profile-form">
      <label class="flabel">Display name</label>
      <input class="field" name="displayName" maxlength="60" value="${esc(me.displayName)}" required>
      <label class="flabel">Bio</label>
      <textarea class="field" name="bio" maxlength="300" rows="3" placeholder="Tell people about yourself">${esc(me.bio || "")}</textarea>
      <label class="flabel">Profile photo</label>
      <input class="field" type="file" id="avatar-file" accept="image/*">
      <label class="flabel">Cover photo</label>
      <input class="field" type="file" id="cover-file" accept="image/*">
      <button class="btn" type="submit">Save profile</button>
    </form></div>
  <div class="card"><h3 style="margin-top:0">Appearance</h3>
    <div class="theme-row"><div class="grow"><b>Dark mode</b><div class="meta">Easy on the eyes at night</div></div>
      <button class="switch" data-theme-switch role="switch" aria-label="Dark mode"></button></div></div>
  <div class="card"><h3 style="margin-top:0">Change password</h3>
    <form id="password-form">
      <input class="field" type="password" name="currentPassword" placeholder="Current password" required autocomplete="current-password">
      <input class="field" type="password" name="newPassword" placeholder="New password (min 8 characters)" minlength="8" required autocomplete="new-password">
      <button class="btn" type="submit">Change password</button>
      <div class="meta" style="margin-top:10px">Changing your password signs you out on other devices.</div>
    </form></div>
  ${me.isAdmin ? `<div class="card"><button class="btn gray" style="width:100%" onclick="location.hash='#/admin'">Admin panel</button></div>` : ""}
  <div class="card"><button class="btn gray" id="settings-logout" style="width:100%">Log out</button></div>`;
}
function wireSettings() {
  applyTheme(currentTheme());
  document.querySelector("[data-theme-switch]").onclick = toggleTheme;
  document.getElementById("settings-logout").onclick = logout;
  document.getElementById("profile-form").onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector("button[type=submit]");
    const done = setBusy(btn, "Saving"); if (!done) return;
    try {
      const fd = Object.fromEntries(new FormData(e.target).entries());
      const avatarFile = document.getElementById("avatar-file").files[0];
      const coverFile = document.getElementById("cover-file").files[0];
      if (avatarFile) fd.avatarPhotoId = await uploadPhoto(avatarFile, 512);
      if (coverFile) fd.coverPhotoId = await uploadPhoto(coverFile, 1600);
      const d = await api("/api/me", { method: "PATCH", body: JSON.stringify(fd), headers: { "content-type": "application/json" } });
      me = { ...me, ...d.user };
      toast("Profile saved");
      location.hash = profileLink(me);
    } catch (err) { toast(err.message); done(); }
  };
  document.getElementById("password-form").onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector("button");
    const done = setBusy(btn, "Changing"); if (!done) return;
    try {
      await postJson("/api/me/password", Object.fromEntries(new FormData(e.target).entries()));
      e.target.reset(); toast("Password changed");
    } catch (err) { toast(err.message); }
    done();
  };
}

async function viewProfile(view, username) {
  const d = await api(`/api/users/${encodeURIComponent(username)}`);
  const u = d.user, rel = d.relationship;
  const coverStyle = u.coverPhotoId ? ` style="background-image:url(${photoUrl(u.coverPhotoId)})"` : "";
  let actions = "";
  if (rel.isMe) actions = `<button class="btn" id="p-edit">${icon("edit")} Edit profile</button>`;
  else {
    if (rel.friendStatus === "none") actions += `<button class="btn" id="p-friend">Add friend</button>`;
    if (rel.friendStatus === "outgoing") actions += `<button class="btn gray" id="p-unfriend">Request sent · Cancel</button>`;
    if (rel.friendStatus === "incoming") actions += `<button class="btn" id="p-accept">Confirm request</button>`;
    if (rel.friendStatus === "friends") actions += `<button class="btn gray" id="p-unfriend">Friends · Remove</button>`;
    actions += `<button class="btn ${rel.following ? "gray" : ""}" id="p-follow">${rel.following ? "Following" : "Follow"}</button>
      <button class="btn gray" onclick="location.hash='#/chat/${u.id}'">Message</button>`;
  }
  const subTabs = rel.isMe ? ["posts", "about", "settings"] : ["posts", "about"];
  const subLabel = { posts: "Posts", about: "About", settings: "Settings" };
  view.innerHTML = `<div class="profile-hero">
      <div class="cover"${coverStyle}></div>
      <div class="profile-card">
        <div class="profile-head">${avatarHtml(u, "lg")}
          <div class="grow"><h1>${esc(u.displayName)}</h1>
            <div class="meta">@${esc(u.username)}${u.bio ? ` · ${esc(u.bio.slice(0, 60))}` : ""}</div>
            <div class="stat-row">
              <div class="stat"><b>${d.counts.friends}</b><span>Friends</span></div>
              <div class="stat"><b>${d.counts.followers}</b><span>Followers</span></div>
              <div class="stat"><b>${d.counts.following}</b><span>Following</span></div>
            </div></div>
        </div>
        <div class="row profile-actions">${actions}</div>
      </div>
    </div>
    <div class="seg" role="tablist" aria-label="Profile sections">
      ${subTabs.map((t, i) => `<button role="tab" data-sub="${t}" class="${i === 0 ? "active" : ""}">${subLabel[t]}</button>`).join("")}
    </div>
    <div id="profile-sub"></div>`;
  const sub = document.getElementById("profile-sub");
  const showSub = (t) => {
    view.querySelectorAll("[data-sub]").forEach((b) => b.classList.toggle("active", b.dataset.sub === t));
    paintSeg(view);
    if (t === "posts") {
      sub.innerHTML = (rel.isMe ? composerHtml() : "") +
        `<div id="profileposts">${d.posts.length ? d.posts.map(postCard).join("") :
          `<div class="card">${emptyState("image", "No posts yet.")}</div>`}</div>`;
      if (rel.isMe) wireComposer((post) => {
        const list = document.getElementById("profileposts");
        if (list.querySelector(".empty")) list.innerHTML = "";
        list.insertAdjacentHTML("afterbegin", postCard(post));
      });
    } else if (t === "about") {
      sub.innerHTML = `<div class="card"><h3 style="margin-top:0">About</h3>
        ${u.bio ? `<div class="about-line">${icon("user")}<span>${esc(u.bio)}</span></div>` : ""}
        <div class="about-line">${icon("globe")}<span>@${esc(u.username)} on ${esc(APP_NAME)}</span></div>
        <div class="about-line">${icon("users")}<span>${d.counts.friends} friends · ${d.counts.followers} followers · ${d.counts.following} following</span></div>
        ${u.createdAt ? `<div class="about-line">${icon("calendar")}<span>Joined ${new Date(u.createdAt).toLocaleDateString()}</span></div>` : ""}
      </div>`;
    } else {
      sub.innerHTML = settingsHtml();
      wireSettings();
    }
  };
  view.querySelectorAll("[data-sub]").forEach((b) => (b.onclick = () => showSub(b.dataset.sub)));
  showSub("posts");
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
  const d = await api("/api/notifications");
  const text = { like: "liked your post", reaction: "reacted to your post", comment: "commented on your post", friend_request: "sent you a friend request",
    friend_accept: "accepted your friend request", follow: "started following you" };
  const nEmoji = { like: "👍", reaction: "❤️", comment: "💬", friend_request: "👥", friend_accept: "🎉", follow: "➕" };
  const notifRow = (n) => `
      <div class="notif ${n.isRead ? "" : "unread"}" onclick="location.hash='${profileLink(n.actor)}'">
        <span class="notif-ava">${avatarHtml(n.actor)}<span class="notif-emoji">${nEmoji[n.type] || "🔔"}</span></span><div style="flex:1;min-width:0"><b>${esc(n.actor.displayName)}</b> ${esc(text[n.type] || n.type)}
        <div class="meta">${timeAgo(n.createdAt)} ago</div></div>${n.isRead ? "" : `<span class="dot"></span>`}</div>`;
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
  const today = d.notifications.filter((n) => n.createdAt >= dayStart.getTime());
  const earlier = d.notifications.filter((n) => n.createdAt < dayStart.getTime());
  view.innerHTML = pageHead("Notifications", "Likes, comments and friend activity") +
    (d.notifications.length
      ? (today.length ? `<div class="group-label">Today</div><div class="card list-card">${today.map(notifRow).join("")}</div>` : "") +
        (earlier.length ? `<div class="group-label">Earlier</div><div class="card list-card">${earlier.map(notifRow).join("")}</div>` : "")
      : `<div class="card">${emptyState("bell", "No notifications yet.<br>Activity on your posts will show up here.")}</div>`);
  if (d.unread) { try { await postJson("/api/notifications/read"); unreadN = 0; updateBadges(); } catch {} }
}

async function viewMessages(view) {
  const d = await api("/api/messages/conversations");
  view.innerHTML = pageHead("Messages", "Your conversations") + `<div class="card list-card">
    ${d.conversations.length ? d.conversations.map((c) => `
      <div class="person convo ${c.unread ? "unread" : ""}" onclick="location.hash='#/chat/${c.user.id}'">
        <span class="ava-wrap">${avatarHtml(c.user)}${c.user.online ? '<span class="online-dot" aria-label="Online"></span>' : ""}</span>
        <div class="who"><div class="name">${esc(c.user.displayName)}</div>
        <div class="meta convo-preview">${esc((c.lastBody || "").slice(0, 60))}</div></div>
        <div class="convo-side"><span class="meta">${timeAgo(c.lastAt)}</span>
        ${c.unread ? `<span class="badge" style="position:static;border:0">${c.unread}</span>` : ""}</div></div>`).join("")
      : emptyState("chat", "No chats yet.<br>Open someone's profile and tap Message.")}</div>`;
}

async function viewChat(view, userId) {
  view.innerHTML = `<div class="card chatbox">
    <div class="post-head chat-head" id="chat-head"><div class="meta">Loading chat…</div></div>
    <div class="chatmsgs" id="chat-msgs"></div>
    <form class="chat-form" id="chat-form"><input placeholder="Message…" maxlength="4000" required autocomplete="off" aria-label="Message">
      <button class="sendbtn" type="submit" aria-label="Send">${icon("send")}</button></form></div>`;
  const box = document.getElementById("chat-msgs");
  const seen = new Set(); let lastAt = 0, first = true;
  const render = (msgs) => {
    for (const m of msgs) {
      if (seen.has(m.id)) continue;
      seen.add(m.id); lastAt = Math.max(lastAt, m.createdAt);
      const empty = box.querySelector(".empty"); if (empty) empty.remove();
      box.insertAdjacentHTML("beforeend", `<div class="msg ${m.fromMe ? "mine" : ""}">${esc(m.body)}</div>`);
    }
    box.scrollTop = box.scrollHeight;
  };
  const poll = async () => {
    if (document.hidden && !first) return;
    const d = await api(`/api/messages/${userId}?after=${first ? 0 : Math.max(0, lastAt - 1)}`);
    if (first) {
      document.getElementById("chat-head").innerHTML =
        `<button class="iconbtn" onclick="location.hash='#/messages'" aria-label="Back to messages">${icon("back")}</button>${avatarHtml(d.user)}
         <div class="who"><div class="name" onclick="location.hash='${profileLink(d.user)}'">${esc(d.user.displayName)}</div>
         <div class="meta">@${esc(d.user.username)}</div></div>`;
      if (!d.messages.length) box.innerHTML = emptyState("chat", `Say hello to ${esc(d.user.displayName)} 👋`);
      first = false; unreadM = Math.max(0, unreadM - 1); updateBadges();
    }
    render(d.messages);
  };
  await poll();
  // Poll only while this chat is open and the tab is visible (free-tier friendly).
  chatTimer = setInterval(() => poll().catch(() => {}), 2500);
  document.getElementById("chat-form").onsubmit = async (e) => {
    e.preventDefault();
    const input = e.target.querySelector("input");
    const body = input.value.trim(); if (!body) return;
    input.value = "";
    const tempId = "tmp-" + Date.now();
    render([{ id: tempId, fromMe: true, body, createdAt: Date.now() }]); // optimistic
    const tempEl = box.lastElementChild; tempEl.classList.add("sending");
    try {
      const { message } = await postJson(`/api/messages/${userId}`, { body });
      seen.add(message.id); tempEl.classList.remove("sending");
    } catch (err) { toast(err.message); tempEl.remove(); seen.delete(tempId); input.value = body; }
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

/* ---------- router ---------- */
async function route() {
  if (chatTimer) { clearInterval(chatTimer); chatTimer = null; }
  if (feedTimer) { clearInterval(feedTimer); feedTimer = null; }
  if (!me) {
    try {
      const d = await api("/api/me");
      me = d.user; unreadN = d.unreadNotifications; unreadM = d.unreadMessages;
    } catch { renderAuth("login"); return; }
  }
  const parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
  const page = parts[0] || "feed";
  let active = { feed: "feed", friends: "friends", messages: "messages", chat: "messages", notifications: "notifications" }[page] || "";
  if (page === "profile" && parts[1] && parts[1].toLowerCase() === me.username.toLowerCase()) active = "profile";
  if (page === "settings") active = "settings";
  if (page === "admin") active = "admin";
  shell(active);
  const view = document.getElementById("view");
  view.classList.add("view-enter");
  try {
    if (page === "feed") await viewFeed(view);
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
    if (/log in/i.test(e.message)) { me = null; renderAuth("login"); return; }
    view.innerHTML = `<div class="card">${emptyState("spark", esc(e.message))}</div>`;
  }
  window.scrollTo(0, 0);
}
window.addEventListener("hashchange", route);
route();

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
  window.addEventListener("load", () => navigator.serviceWorker.register("/sw.js").catch(() => {}));
}
