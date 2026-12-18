"use strict";
const APP_NAME = (window.APP_CONFIG && window.APP_CONFIG.APP_NAME) || "dnjbook";
const TAGLINE = (window.APP_CONFIG && window.APP_CONFIG.TAGLINE) || "";
document.title = APP_NAME;
const $app = document.getElementById("app");
let me = null, unreadN = 0, unreadM = 0, chatTimer = null, badgeTimer = null, feedTimer = null, feedCursor = null;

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
const postJson = (path, body, method = "POST") => api(path, { method, body: JSON.stringify(body || {}) });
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
  $app.innerHTML = `<div class="authwrap">
    <div class="authbrand"><img class="authlogo" src="/logo.svg" alt="${esc(APP_NAME)}"><p>${esc(TAGLINE)}</p></div>
    <div class="authcard">
      <form id="authform" novalidate>
        ${signup ? `<input class="field" name="displayName" placeholder="Full name" maxlength="60" required>
        <input class="field" name="username" placeholder="Username (letters, numbers, dot, _)" maxlength="20" required>
        <input class="field" name="email" type="email" placeholder="Email" required>` :
        `<input class="field" name="identifier" placeholder="Email or username" required>`}
        <input class="field" name="password" type="password" placeholder="Password" minlength="8" required>
        <div id="autherror" class="autherror" hidden></div>
        <button class="btn" type="submit">${signup ? "Create new account" : "Log in"}</button>
      </form>
      <div class="switchline">${signup ? `Already have an account? <a id="switch">Log in</a>`
        : `New here? <a id="switch">Create new account</a>`}</div>
    </div></div>`;
  document.getElementById("switch").onclick = () => renderAuth(signup ? "login" : "signup");
  document.getElementById("authform").onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector("button"); btn.disabled = true;
    const errBox = document.getElementById("autherror"); errBox.hidden = true;
    const btnText = btn.textContent; btn.textContent = signup ? "Creating account..." : "Logging in...";
    const fd = Object.fromEntries(new FormData(e.target).entries());
    try {
      const data = await postJson(signup ? "/api/auth/signup" : "/api/auth/login", fd);
      me = data.user; unreadN = 0; unreadM = 0;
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

/* ---------- shell ---------- */
function shell(active) {
  const badge = (n) => (n > 0 ? `<span class="badge">${n > 99 ? "99+" : n}</span>` : "");
  $app.innerHTML = `
  <header class="topbar">
    <a class="logo" href="#/" aria-label="${esc(APP_NAME)} home"><img src="/logo-mark.svg" alt=""><span>dnj<b>book</b></span></a>
    <div class="searchbox"><input id="globalsearch" placeholder="Search ${esc(APP_NAME)}" aria-label="Search"></div>
    <nav class="topnav">
      <a class="iconbtn ${active === "feed" ? "active" : ""}" href="#/" title="Home">🏠</a>
      <a class="iconbtn hide-m ${active === "friends" ? "active" : ""}" href="#/friends" title="Friends">👥</a>
      <a class="iconbtn ${active === "messages" ? "active" : ""}" href="#/messages" title="Messenger">💬<span class="badge" data-badge="messages" ${unreadM?"":"hidden"}>${unreadM>99?"99+":unreadM}</span></a>
      <a class="iconbtn ${active === "notifications" ? "active" : ""}" href="#/notifications" title="Notifications">🔔<span class="badge" data-badge="notifications" ${unreadN?"":"hidden"}>${unreadN>99?"99+":unreadN}</span></a>
      <a href="${profileLink(me)}" title="Your profile">${avatarHtml(me)}</a>
    </nav>
  </header>
  <div class="layout">
    <aside class="rail left">
      <div class="menuitem" data-go="${profileLink(me)}">${avatarHtml(me, "sm")} ${esc(me.displayName)}</div>
      <div class="menuitem" data-go="#/friends"><span class="mi">👥</span> Friends</div>
      <div class="menuitem" data-go="#/messages"><span class="mi">💬</span> Messenger</div>
      <div class="menuitem" data-go="#/notifications"><span class="mi">🔔</span> Notifications</div>
      <div class="menuitem" data-go="#/settings"><span class="mi">⚙️</span> Settings</div>
      ${me.isAdmin ? `<div class="menuitem" data-go="#/admin"><span class="mi">🛡️</span> Admin panel</div>` : ""}
      <div class="menuitem" id="logout"><span class="mi">🚪</span> Log out</div>
    </aside>
    <main class="feedcol" id="view"><div class="card empty">Loading…</div></main>
    <aside class="rail right"><h3>People you may know</h3><div id="suggestions"><div class="empty">Loading…</div></div></aside>
  </div>
  <nav class="bottomnav">
    <button data-go="#/" class="${active === "feed" ? "active" : ""}">🏠</button>
    <button data-go="#/friends" class="${active === "friends" ? "active" : ""}">👥</button>
    <button data-go="#/messages" class="${active === "messages" ? "active" : ""}">💬<span class="badge" data-badge="messages" ${unreadM?"":"hidden"}>${unreadM>99?"99+":unreadM}</span></button>
    <button data-go="#/notifications" class="${active === "notifications" ? "active" : ""}">🔔<span class="badge" data-badge="notifications" ${unreadN?"":"hidden"}>${unreadN>99?"99+":unreadN}</span></button>
    <button data-go="${profileLink(me)}">👤</button>
  </nav>`;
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
  me = null; stopTimers(); location.hash = "#/"; renderAuth("login");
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
async function loadSuggestions() {
  const box = document.getElementById("suggestions");
  if (!box) return;
  try {
    const { users } = await api("/api/users/suggestions");
    box.innerHTML = users.length ? users.map(personRow).join("") : `<div class="empty">No other people yet.<br>Invite your friends!</div>`;
  } catch { box.innerHTML = ""; }
}
function personRow(u, actions = "") {
  return `<div class="person">${avatarHtml(u)}<div class="who">
    <div class="name" onclick="location.hash='${profileLink(u)}'">${esc(u.displayName)}</div>
    <div class="meta">@${esc(u.username)}</div></div>${actions}</div>`;
}

/* ---------- posts ---------- */
function postCard(p) {
  const mine = me && p.author.id === me.id;
  return `<article class="card" data-post="${p.id}">
    <div class="post-head">${avatarHtml(p.author)}
      <div class="who"><div class="name" onclick="location.hash='${profileLink(p.author)}'">${esc(p.author.displayName)}</div>
      <div class="meta">${timeAgo(p.createdAt)} · 🌐</div></div>
      ${mine || me.isAdmin ? `<button class="btn ghost" style="flex:none" data-act="delete-post" title="Delete post">🗑️</button>` : ""}
    </div>
    ${p.body ? `<div class="post-body">${esc(p.body)}</div>` : ""}
    ${p.photoId ? `<img class="post-photo" src="${photoUrl(p.photoId)}" alt="Post photo" loading="lazy">` : ""}
    <div class="post-stats"><span data-likecount>${p.likeCount ? `👍 ${p.likeCount}` : ""}</span>
      <span data-commentcount>${p.commentCount ? `${p.commentCount} comment${p.commentCount > 1 ? "s" : ""}` : ""}</span></div>
    <div class="post-actions">
      <button data-act="like" class="${p.likedByMe ? "liked" : ""}">👍 Like</button>
      <button data-act="comments">💬 Comment</button>
    </div>
    <div class="comments" hidden></div>
  </article>`;
}
function composerHtml() {
  return `<div class="card composer">
    <div class="composer-top">${avatarHtml(me)}
      <textarea id="composer-text" placeholder="What's on your mind, ${esc(me.displayName.split(" ")[0])}?" maxlength="5000"></textarea></div>
    <img class="preview" id="composer-preview" hidden alt="">
    <div class="composer-actions">
      <button class="btn ghost" id="composer-photo-btn">🖼️ Photo</button>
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
    try { photoId = await uploadPhoto(file); toast("Photo ready"); }
    catch (e) { toast(e.message); preview.hidden = true; }
  };
  document.getElementById("composer-post").onclick = async (e) => {
    const body = document.getElementById("composer-text").value.trim();
    if (!body && !photoId) return toast("Write something or add a photo");
    e.target.disabled = true;
    try {
      const { post } = await postJson("/api/posts", { body, photoId });
      document.getElementById("composer-text").value = "";
      document.getElementById("composer-preview").hidden = true; photoId = null;
      onPosted(post);
    } catch (err) { toast(err.message); }
    e.target.disabled = false;
  };
}
document.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-act]");
  if (!btn || !me) return;
  const card = btn.closest("[data-post]"); if (!card) return;
  const postId = card.dataset.post;
  try {
    if (btn.dataset.act === "like") {
      const d = await postJson(`/api/posts/${postId}/like`);
      btn.classList.toggle("liked", d.liked);
      card.querySelector("[data-likecount]").textContent = d.likeCount ? `👍 ${d.likeCount}` : "";
    } else if (btn.dataset.act === "delete-post") {
      if (!confirm("Delete this post?")) return;
      await api(`/api/posts/${postId}`, { method: "DELETE" });
      card.remove(); toast("Post deleted");
    } else if (btn.dataset.act === "comments") {
      const box = card.querySelector(".comments");
      box.hidden = !box.hidden;
      if (!box.hidden && !box.dataset.loaded) { box.dataset.loaded = "1"; await loadComments(card, postId); }
    }
  } catch (err) { toast(err.message); }
});
async function loadComments(card, postId) {
  const box = card.querySelector(".comments");
  box.innerHTML = `<div class="empty">Loading comments…</div>`;
  try {
    const { comments } = await api(`/api/posts/${postId}/comments`);
    box.innerHTML = comments.map(commentHtml).join("") + `
      <form class="comment-form">${avatarHtml(me, "sm")}
        <input placeholder="Write a comment…" maxlength="2000" required>
        <button class="btn small" type="submit">Send</button></form>`;
    box.querySelector("form").onsubmit = async (e) => {
      e.preventDefault();
      const input = e.target.querySelector("input");
      try {
        const { comment } = await postJson(`/api/posts/${postId}/comments`, { body: input.value.trim() });
        e.target.insertAdjacentHTML("beforebegin", commentHtml(comment));
        input.value = "";
        const cc = card.querySelector("[data-commentcount]");
        const n = (parseInt(cc.textContent) || 0) + 1;
        cc.textContent = `${n} comment${n > 1 ? "s" : ""}`;
      } catch (err) { toast(err.message); }
    };
  } catch (err) { box.innerHTML = `<div class="empty">${esc(err.message)}</div>`; }
}
const commentHtml = (c) => `<div class="comment">${avatarHtml(c.author, "sm")}
  <div class="bubble"><div class="cname">${esc(c.author.displayName)}</div>
  <div class="ctext">${esc(c.body)}</div><div class="meta">${timeAgo(c.createdAt)}</div></div></div>`;

/* ---------- views ---------- */
async function viewFeed(view) {
  feedCursor = null;
  view.innerHTML = composerHtml() + `<div id="feedlist"><div class="card empty">Loading feed…</div></div>
    <div style="text-align:center"><button class="btn gray" id="loadmore" hidden>Load more posts</button></div>`;
  wireComposer((post) => {
    const list = document.getElementById("feedlist");
    if (list.querySelector(".empty")) list.innerHTML = "";
    list.insertAdjacentHTML("afterbegin", postCard(post));
  });
  const load = async () => {
    const d = await api("/api/feed" + (feedCursor ? `?cursor=${encodeURIComponent(feedCursor)}` : ""));
    const list = document.getElementById("feedlist");
    if (!feedCursor) list.innerHTML = d.posts.length ? "" : `<div class="card empty">No posts yet.<br>Be the first to post something!</div>`;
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

async function viewProfile(view, username) {
  const d = await api(`/api/users/${encodeURIComponent(username)}`);
  const u = d.user, rel = d.relationship;
  const coverStyle = u.coverPhotoId ? ` style="background-image:url(${photoUrl(u.coverPhotoId)})"` : "";
  let actions = "";
  if (rel.isMe) actions = `<button class="btn" onclick="location.hash='#/settings'">✏️ Edit profile</button>`;
  else {
    if (rel.friendStatus === "none") actions += `<button class="btn" id="p-friend">➕ Add friend</button>`;
    if (rel.friendStatus === "outgoing") actions += `<button class="btn gray" id="p-unfriend">Request sent · Cancel</button>`;
    if (rel.friendStatus === "incoming") actions += `<button class="btn" id="p-accept">✅ Confirm request</button>`;
    if (rel.friendStatus === "friends") actions += `<button class="btn gray" id="p-unfriend">👥 Friends · Remove</button>`;
    actions += `<button class="btn ${rel.following ? "gray" : ""}" id="p-follow">${rel.following ? "Following" : "Follow"}</button>
      <button class="btn gray" onclick="location.hash='#/chat/${u.id}'">💬 Message</button>`;
  }
  view.innerHTML = `<div class="card">
      <div class="cover"${coverStyle}></div>
      <div class="profile-head">${avatarHtml(u, "lg")}
        <div class="grow"><h1>${esc(u.displayName)}</h1>
          <div class="meta">@${esc(u.username)} · ${d.counts.friends} friends · ${d.counts.followers} followers · ${d.counts.following} following</div>
          ${u.bio ? `<div style="margin-top:6px">${esc(u.bio)}</div>` : ""}</div>
      </div>
      <div class="row" style="margin-top:14px">${actions}</div>
    </div>
    ${rel.isMe ? composerHtml() : ""}
    <div id="profileposts">${d.posts.length ? d.posts.map(postCard).join("") : `<div class="card empty">No posts yet.</div>`}</div>`;
  if (rel.isMe) wireComposer((post) => {
    const list = document.getElementById("profileposts");
    if (list.querySelector(".empty")) list.innerHTML = "";
    list.insertAdjacentHTML("afterbegin", postCard(post));
  });
  const reload = () => viewProfile(view, username).catch((e) => toast(e.message));
  const on = (id, fn) => { const el = document.getElementById(id); if (el) el.onclick = () => fn().then(reload).catch((e) => toast(e.message)); };
  on("p-friend", () => postJson("/api/friends/request", { userId: u.id }));
  on("p-accept", () => postJson("/api/friends/respond", { userId: u.id, action: "accept" }));
  on("p-unfriend", () => api(`/api/friends/${u.id}`, { method: "DELETE" }));
  on("p-follow", () => postJson(`/api/follow/${u.id}`));
}

async function viewFriends(view) {
  const d = await api("/api/friends");
  const section = (title, users, act) => `<div class="card"><h3 style="margin-top:0">${title} (${users.length})</h3>
    ${users.length ? users.map((u) => personRow(u, act(u))).join("") : `<div class="empty">Nobody here yet.</div>`}</div>`;
  view.innerHTML =
    section("Friend requests", d.incoming, (u) => `<button class="btn small" data-fr="accept" data-id="${u.id}">Confirm</button>
      <button class="btn small gray" data-fr="reject" data-id="${u.id}">Delete</button>`) +
    section("Your friends", d.friends, (u) => `<button class="btn small gray" onclick="location.hash='#/chat/${u.id}'">💬 Message</button>
      <button class="btn small gray" data-fr="remove" data-id="${u.id}">Remove</button>`) +
    section("Requests sent", d.outgoing, (u) => `<button class="btn small gray" data-fr="remove" data-id="${u.id}">Cancel</button>`);
  view.querySelectorAll("[data-fr]").forEach((b) => (b.onclick = async () => {
    try {
      if (b.dataset.fr === "remove") await api(`/api/friends/${b.dataset.id}`, { method: "DELETE" });
      else await postJson("/api/friends/respond", { userId: b.dataset.id, action: b.dataset.fr });
      await viewFriends(view);
    } catch (e) { toast(e.message); }
  }));
}

async function viewSearch(view, q) {
  view.innerHTML = `<div class="card"><h3 style="margin-top:0">Results for “${esc(q)}”</h3><div id="sr">Searching…</div></div>`;
  const { users } = await api(`/api/users/search?q=${encodeURIComponent(q)}`);
  document.getElementById("sr").innerHTML = users.length ? users.map((u) => personRow(u)).join("")
    : `<div class="empty">No people found for “${esc(q)}”.</div>`;
}

async function viewNotifications(view) {
  const d = await api("/api/notifications");
  const text = { like: "liked your post", comment: "commented on your post", friend_request: "sent you a friend request",
    friend_accept: "accepted your friend request", follow: "started following you" };
  view.innerHTML = `<div class="card"><h3 style="margin-top:0">Notifications</h3>
    ${d.notifications.length ? d.notifications.map((n) => `
      <div class="notif ${n.isRead ? "" : "unread"}" onclick="location.hash='${profileLink(n.actor)}'">
        ${avatarHtml(n.actor)}<div style="flex:1"><b>${esc(n.actor.displayName)}</b> ${esc(text[n.type] || n.type)}
        <div class="meta">${timeAgo(n.createdAt)}</div></div>${n.isRead ? "" : `<span class="dot"></span>`}</div>`).join("")
      : `<div class="empty">No notifications yet.</div>`}</div>`;
  if (d.unread) { try { await postJson("/api/notifications/read"); unreadN = 0; updateBadges(); } catch {} }
}

async function viewMessages(view) {
  const d = await api("/api/messages/conversations");
  view.innerHTML = `<div class="card"><h3 style="margin-top:0">Chats</h3>
    ${d.conversations.length ? d.conversations.map((c) => `
      <div class="person" onclick="location.hash='#/chat/${c.user.id}'">${avatarHtml(c.user)}
        <div class="who"><div class="name">${esc(c.user.displayName)}</div>
        <div class="meta">${esc((c.lastBody || "").slice(0, 60))} · ${timeAgo(c.lastAt)}</div></div>
        ${c.unread ? `<span class="badge" style="position:static">${c.unread}</span>` : ""}</div>`).join("")
      : `<div class="empty">No chats yet.<br>Open someone's profile and tap Message.</div>`}</div>`;
}

async function viewChat(view, userId) {
  view.innerHTML = `<div class="card chatbox">
    <div class="post-head" id="chat-head"><div class="empty">Loading chat…</div></div>
    <div class="chatmsgs" id="chat-msgs"></div>
    <form class="chat-form" id="chat-form"><input placeholder="Aa" maxlength="4000" required autocomplete="off">
      <div id="autherror" class="autherror" hidden></div>
        <button class="btn" type="submit">Send</button></form></div>`;
  const box = document.getElementById("chat-msgs");
  const seen = new Set(); let lastAt = 0, first = true;
  const render = (msgs) => {
    for (const m of msgs) {
      if (seen.has(m.id)) continue;
      seen.add(m.id); lastAt = Math.max(lastAt, m.createdAt);
      box.insertAdjacentHTML("beforeend", `<div class="msg ${m.fromMe ? "mine" : ""}">${esc(m.body)}</div>`);
    }
    box.scrollTop = box.scrollHeight;
  };
  const poll = async () => {
    if (document.hidden && !first) return;
    const d = await api(`/api/messages/${userId}?after=${first ? 0 : Math.max(0, lastAt - 1)}`);
    if (first) {
      document.getElementById("chat-head").innerHTML =
        `<button class="btn ghost" style="flex:none" onclick="location.hash='#/messages'">←</button>${avatarHtml(d.user)}
         <div class="who"><div class="name" onclick="location.hash='${profileLink(d.user)}'">${esc(d.user.displayName)}</div>
         <div class="meta">@${esc(d.user.username)}</div></div>`;
      if (!d.messages.length) box.innerHTML = `<div class="empty">Say hello to ${esc(d.user.displayName)} 👋</div>`;
      first = false; unreadM = Math.max(0, unreadM - 1);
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
    try { const { message } = await postJson(`/api/messages/${userId}`, { body }); render([message]); }
    catch (err) { toast(err.message); input.value = body; }
  };
}

async function viewSettings(view) {
  view.innerHTML = `
  <div class="card"><h3 style="margin-top:0">Account settings</h3>
    <div class="meta">Username @${esc(me.username)}${me.email ? ` · ${esc(me.email)}` : ""} · Member since ${new Date(me.createdAt).toLocaleDateString()}${me.isAdmin ? " · 🛡️ Admin" : ""}</div>
    <form id="profile-form">
      <label class="flabel">Display name</label>
      <input class="field" name="displayName" maxlength="60" value="${esc(me.displayName)}" required>
      <label class="flabel">Bio</label>
      <textarea class="field" name="bio" maxlength="300" rows="3" placeholder="Tell people about yourself">${esc(me.bio || "")}</textarea>
      <label class="flabel">Profile photo</label>
      <input class="field" type="file" id="avatar-file" accept="image/*">
      <label class="flabel">Cover photo</label>
      <input class="field" type="file" id="cover-file" accept="image/*">
      <div id="autherror" class="autherror" hidden></div>
        <button class="btn" type="submit">Save profile</button>
    </form></div>
  <div class="card"><h3 style="margin-top:0">Change password</h3>
    <form id="password-form">
      <input class="field" type="password" name="currentPassword" placeholder="Current password" required>
      <input class="field" type="password" name="newPassword" placeholder="New password (min 8 characters)" minlength="8" required>
      <div id="autherror" class="autherror" hidden></div>
        <button class="btn" type="submit">Change password</button>
      <div class="meta" style="margin-top:8px">Changing your password signs you out on other devices.</div>
    </form></div>
  <div class="card"><button class="btn gray" id="settings-logout" style="width:100%">Log out</button></div>`;
  document.getElementById("settings-logout").onclick = logout;
  document.getElementById("profile-form").onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector("button[type=submit]"); btn.disabled = true;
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
    } catch (err) { toast(err.message); btn.disabled = false; }
  };
  document.getElementById("password-form").onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector("button"); btn.disabled = true;
    const errBox = document.getElementById("autherror"); errBox.hidden = true;
    const btnText = btn.textContent; btn.textContent = signup ? "Creating account..." : "Logging in...";
    try {
      await postJson("/api/me/password", Object.fromEntries(new FormData(e.target).entries()));
      e.target.reset(); toast("Password changed");
    } catch (err) { toast(err.message); }
    btn.disabled = false;
  };
}

async function viewAdmin(view) {
  if (!me.isAdmin) { view.innerHTML = `<div class="card empty">Admin only.</div>`; return; }
  const [u, p] = await Promise.all([api("/api/admin/users"), api("/api/admin/posts")]);
  view.innerHTML = `<div class="card"><h3 style="margin-top:0">Admin · Users (${u.users.length})</h3>
    <div style="overflow-x:auto"><table class="admin"><tr><th>User</th><th>Email</th><th>Joined</th><th></th></tr>
    ${u.users.map((x) => `<tr><td><b>${esc(x.displayName)}</b><br><span class="meta">@${esc(x.username)}${x.isAdmin ? " · admin" : ""}</span></td>
      <td>${esc(x.email)}</td><td>${new Date(x.createdAt).toLocaleDateString()}</td>
      <td>${x.id === me.id ? "" : `<button class="btn small danger" data-del-user="${x.id}">Delete</button>`}</td></tr>`).join("")}
    </table></div></div>
    <div class="card"><h3 style="margin-top:0">Admin · Recent posts (${p.posts.length})</h3>
    ${p.posts.length ? p.posts.map((x) => `<div class="person"><div class="who">
      <div><b>${esc(x.author.displayName)}</b> <span class="meta">${timeAgo(x.createdAt)}</span></div>
      <div class="meta">${esc((x.body || "(photo post)").slice(0, 120))}</div></div>
      <button class="btn small danger" data-del-post="${x.id}">Delete</button></div>`).join("")
      : `<div class="empty">No posts yet.</div>`}</div>`;
  view.querySelectorAll("[data-del-user]").forEach((b) => (b.onclick = async () => {
    if (!confirm("Delete this user and all their content?")) return;
    try { await api(`/api/admin/users/${b.dataset.delUser}`, { method: "DELETE" }); await viewAdmin(view); }
    catch (e) { toast(e.message); }
  }));
  view.querySelectorAll("[data-del-post]").forEach((b) => (b.onclick = async () => {
    if (!confirm("Delete this post?")) return;
    try { await api(`/api/admin/posts/${b.dataset.delPost}`, { method: "DELETE" }); await viewAdmin(view); }
    catch (e) { toast(e.message); }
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
  const active = { feed: "feed", friends: "friends", messages: "messages", chat: "messages", notifications: "notifications" }[page] || "";
  shell(active);
  const view = document.getElementById("view");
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
    view.innerHTML = `<div class="card empty">${esc(e.message)}</div>`;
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
