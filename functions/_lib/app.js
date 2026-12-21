// dnjbook API — Cloudflare Pages Functions, D1 (binding DB) + KV (binding PHOTOS).
// All SQL is parameterized. No secrets in code.
const SESSION_DAYS = 30;
const PBKDF2_ITERATIONS = 20000; // free Workers CPU budget; legacy hashes used 50000
const LEGACY_PBKDF2_ITERATIONS = 50000;
const MAX_PHOTO_BYTES = 400 * 1024; // client compresses to ~300KB first
const REACTION_TYPES = ["like", "love", "haha", "wow", "sad", "angry"];

const now = () => Date.now();
const uid = () => crypto.randomUUID();
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });
const err = (status, message) => json({ error: message }, status);
// v92: D1 write quota/lock-e write hang ba fail korte pare (live login
// 30s+ hang, health read thik). Login kokhono ancillary write-e atkabena:
// timeout hole fail-open / fallback, mul kaj (password verify) read-only.
const withTimeout = (promise, ms) => Promise.race([
  Promise.resolve(promise),
  new Promise((_, reject) => setTimeout(() => reject(new Error("d1-timeout")), ms)),
]);

function b64url(bytes) {
  let s = ""; for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function fromB64url(str) {
  const s = str.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(s + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
async function sha256Hex(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function hashPassword(password, saltB64, iterations = PBKDF2_ITERATIONS) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: fromB64url(saltB64), iterations }, key, 256);
  return b64url(new Uint8Array(bits));
}
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0; for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
// Verify a password with ONE derive at the account's stored iteration count.
// Legacy rows (pw_iterations NULL, created before the column existed) are
// tried at 50000 first -- the owner/early accounts -- and only if that fails
// at the current 20000, then stamped so every later login is a single derive.
// No rehash-on-login: rehashing was what pushed one request to 90k iterations
// (20k miss + 50k hit + 20k rehash) and blew the free Workers CPU limit.
// Old rows may store the hash/salt in standard base64 (+/ and = padding)
// instead of base64url; compare decoded bytes so either encoding logs in.
function hashMatches(computedB64url, storedHash) {
  try {
    const a = fromB64url(computedB64url), b = fromB64url(String(storedHash || ""));
    if (a.length !== b.length) return false;
    let diff = 0; for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
  } catch { return timingSafeEqual(computedB64url, String(storedHash || "")); }
}
async function verifyPassword(user, password) {
  const stored = Number(user.pw_iterations);
  const candidates = [];
  if (Number.isInteger(stored) && stored >= 1000 && stored <= 200000) candidates.push(stored);
  // Fallback to the other known counts: a wrongly-stamped pw_iterations
  // (e.g. 20000 stamped on a 50000 hash) must not lock an old account out
  // forever. On a fallback hit the caller re-stamps the correct count.
  for (const n of [LEGACY_PBKDF2_ITERATIONS, PBKDF2_ITERATIONS])
    if (!candidates.includes(n)) candidates.push(n);
  for (const iterations of candidates) {
    const hash = await hashPassword(password, user.salt, iterations);
    if (hashMatches(hash, user.password_hash))
      return { ok: true, iterations, stamp: iterations !== stored };
  }
  return { ok: false, iterations: null, stamp: false };
}
const publicUser = (u) => {
  if (!u) return u;
  // AI presence is derived from the hourly rotating active subset (v73),
  // so it is always fresh even before the sampled DB materialization
  // reaches a row; real users use their real heartbeat.
  const pres = u.is_ai ? aiPresenceForUsername(u.username) : null;
  let bio = u.bio || "";
  if (u.is_ai && u.ai_persona) { // v80: per-person bio, stale uniform bio bad
    try { const pa = JSON.parse(u.ai_persona); bio = aiHumanBio(u.username, pa.city, pa.interest); } catch {}
  }
  return {
    id: u.id, username: u.username, displayName: u.display_name, bio,
    avatarPhotoId: u.avatar_photo_id || null, coverPhotoId: u.cover_photo_id || null,
    isAdmin: !!u.is_admin, isAi: !!u.is_ai,
    avatarUrl: avatarUrlFor(u.username, u.is_ai, u.avatar_url), coverUrl: u.cover_url || null,
    createdAt: u.created_at,
    online: pres ? pres.online : !!(u.last_seen_at && now() - u.last_seen_at < 360000),
    lastSeenAt: pres ? pres.lastSeenAt : (u.last_seen_at || null),
  };
};
const clean = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

// v89 D1 WRITE GUARD: rate_limits row update per action was a write on
// EVERY post/comment/message. High-frequency limits now count in
// isolate memory (zero D1 writes); only auth-sensitive limits
// (signup/login/password) still persist in D1 across isolates.
const rateMem = new Map();
const reelViewMem = new Map();
async function rateLimit(env, key, limit, windowSec, opts = {}) {
  const t = now(), windowMs = windowSec * 1000;
  if (opts.memory) {
    const cur = rateMem.get(key);
    if (!cur || t - cur.start >= windowMs) {
      if (rateMem.size > 5000) rateMem.clear();
      rateMem.set(key, { start: t, count: 1 }); return true;
    }
    if (cur.count >= limit) return false;
    cur.count++; return true;
  }
  // v92: persisted auth limit best-effort — D1 write atke gele login
  // server error hobe na, isolate-memory count tokhono guard dey.
  const memOk = await rateLimit(env, key, limit, windowSec, { memory: true });
  if (!memOk) return false;
  try {
    const row = await withTimeout(env.DB.prepare("SELECT window_start, count FROM rate_limits WHERE key = ?").bind(key).first(), 1500);
    if (!row || t - row.window_start >= windowMs) {
      await withTimeout(env.DB.prepare("INSERT INTO rate_limits(key, window_start, count) VALUES(?,?,1) ON CONFLICT(key) DO UPDATE SET window_start=excluded.window_start, count=1")
        .bind(key, t).run(), 1500);
      return true;
    }
    if (row.count >= limit) return false;
    await withTimeout(env.DB.prepare("UPDATE rate_limits SET count = count + 1 WHERE key = ?").bind(key).run(), 1500);
  } catch { /* fail-open: quota/lock login atkabe na */ }
  return true;
}
const clientIp = (req) => req.headers.get("cf-connecting-ip") || "local";

// v92 stateless session fallback: D1 session INSERT quota/lock-e fail
// ba hang hole signed cookie — HMAC key user-er password_hash+salt
// (server-only), tai password bodlale purano cookie nijei batil.
// Normal obosthay DB session-i hoy; fallback sudhu write fail hole.
async function sessionSignature(user, expiresAt) {
  const key = await crypto.subtle.importKey("raw",
    new TextEncoder().encode(`${user.password_hash}:${user.salt}`),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key,
    new TextEncoder().encode(`dnjbook-session:${user.id}:${expiresAt}`));
  return b64url(new Uint8Array(sig));
}
async function currentUser(req, env) {
  const cookie = req.headers.get("cookie") || "";
  const m = cookie.match(/(?:^|;\s*)session=([^;]+)/);
  if (!m) return null;
  const token = decodeURIComponent(m[1]);
  if (token.startsWith("v2.")) {
    const [, userId, expRaw, sig] = token.split(".");
    const expiresAt = Number(expRaw);
    if (!userId || !sig || !(expiresAt > now())) return null;
    const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(userId).first();
    if (!user || user.is_ai || !user.password_hash) return null;
    return timingSafeEqual(sig, await sessionSignature(user, expiresAt)) ? user : null;
  }
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`).bind(tokenHash, now()).first();
  return row || null;
}
async function createSession(env, user) {
  const userId = typeof user === "string" ? user : user.id;
  const expiresAt = now() + SESSION_DAYS * 864e5;
  const cookieAttrs = `HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}`;
  try {
    const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const tokenHash = await sha256Hex(token);
    await withTimeout(env.DB.prepare("INSERT INTO sessions(token_hash, user_id, expires_at, created_at) VALUES(?,?,?,?)")
      .bind(tokenHash, userId, expiresAt, now()).run(), 2500);
    return `session=${encodeURIComponent(token)}; ${cookieAttrs}`;
  } catch {
    if (!user || typeof user === "string" || !user.password_hash) throw new Error("session-create-failed");
    const sig = await sessionSignature(user, expiresAt);
    return `session=${encodeURIComponent(`v2.${userId}.${expiresAt}.${sig}`)}; ${cookieAttrs}`;
  }
}
async function notify(env, userId, actorId, type, entityId) {
  if (userId === actorId) return;
  // AI profiles never receive notifications (no spam rows for bots).
  try { const r = await env.DB.prepare("SELECT is_ai FROM users WHERE id=?").bind(userId).first();
    if (r && r.is_ai) return; } catch {}
  await env.DB.prepare("INSERT INTO notifications(id,user_id,actor_id,type,entity_id,is_read,created_at) VALUES(?,?,?,?,?,0,?)")
    .bind(uid(), userId, actorId, type, entityId || null, now()).run();
}
async function bodyJson(req) { try { return await req.json(); } catch { return {}; } }

// ---- Owner virtual engagement (60-70% of 41k AI followers = 24.6k-28.7k) ----
// Displayed counts only: NO 28.7k rows/post. Tiny ai_boost target stored
// per owner post; growth deterministic by post age (human timing over
// ~24h). Sampled real AI comments (40-60 rows) stay visible in list.
const OWNER_USERNAME = "shahin_alom87";
const isOwnerUser = (u) => !!u && (u.username === OWNER_USERNAME || !!u.is_admin);
function aiBoostTarget(postId) { // deterministic 24600..28700 (60-70% of 41000)
  return 24600 + (seedHash("boost:" + postId) % 4101);
}
function aiBoostFraction(createdAt, t = now()) {
  const ageH = Math.max(0, (t - createdAt) / 3600000);
  if (ageH >= 24) return 1;
  // few in first minutes, ~15% by 1h, ~55% by 6h, 100% by 24h
  return Math.min(1, (1 - Math.exp(-ageH / 5.5)) / (1 - Math.exp(-24 / 5.5)));
}
// Deterministic engagement totals per post (same formula activity uses
// for its sampled stored rows). v89: counts are VIRTUAL for every post
// — only a sampled subset of AI reactions/comments is stored, the rest
// is computed from post id + age. Displayed engagement stays proper
// (AI post 30-80 reactions/10-20 comments, real 80-200/20-40, owner
// 24.6k-28.7k) while D1 writes drop ~85%.
function aiEngagementTotals(p) {
  const h = seedHash("activity:" + p.id);
  const authorAi = p.author_ai ?? p.is_ai;
  const isOwner = p.author_admin || (p.username || p.author_username) === OWNER_USERNAME;
  return {
    reactTotal: authorAi ? 30 + (h % 51) : 80 + (h % 121),
    commentTotal: authorAi ? 10 + (Math.floor(h / 13) % 11)
      : isOwner ? 40 + (Math.floor(h / 13) % 21) : 20 + (Math.floor(h / 13) % 21),
    isOwner: !!isOwner,
  };
}
function virtualEngagement(p, t = now(), stored = {}) {
  const f = aiBoostFraction(p.created_at, t);
  const shares = { like: .52, love: .24, haha: .10, wow: .08, sad: .04, angry: .02 };
  const breakdownOf = (reactions) => {
    const breakdown = {}; let used = 0;
    for (const k of Object.keys(shares)) { breakdown[k] = Math.floor(reactions * shares[k]); used += breakdown[k]; }
    breakdown.like += reactions - used;
    return breakdown;
  };
  // Owner posts: 41k-follower boost target (stored sampled rows add on top).
  if (p.author_admin || p.username === OWNER_USERNAME) {
    const target = aiBoostTarget(p.id);
    const reactions = Math.floor(target * f);
    return { reactions, comments: Math.floor(target * 0.1 * f),
      breakdown: breakdownOf(reactions), target };
  }
  // Everyone else: virtual remainder = due total minus stored rows, so
  // old fully-materialized posts never double-count.
  const { reactTotal, commentTotal } = aiEngagementTotals(p);
  const reactions = Math.max(0, Math.floor(reactTotal * f) - (stored.reactions || 0));
  const comments = Math.max(0, Math.floor(commentTotal * f) - (stored.comments || 0));
  return { reactions, comments, breakdown: reactions ? breakdownOf(reactions) : null,
    target: reactTotal };
}
const POST_SELECT = `
  SELECT p.id, p.body, p.photo_id, p.photo_url, p.photo_width, p.photo_height, p.created_at, p.user_id, p.ai_boost,
    u.username, u.display_name, u.avatar_photo_id, u.is_ai, u.is_admin AS author_admin, u.avatar_url,
    (SELECT COUNT(*) FROM reactions r WHERE r.post_id = p.id) AS reaction_count,
    (SELECT COUNT(*) FROM reactions r WHERE r.post_id = p.id AND r.type = 'like') AS like_count,
    (SELECT COUNT(*) FROM reactions r WHERE r.post_id = p.id AND r.type = 'love') AS r_love,
    (SELECT COUNT(*) FROM reactions r WHERE r.post_id = p.id AND r.type = 'haha') AS r_haha,
    (SELECT COUNT(*) FROM reactions r WHERE r.post_id = p.id AND r.type = 'wow') AS r_wow,
    (SELECT COUNT(*) FROM reactions r WHERE r.post_id = p.id AND r.type = 'sad') AS r_sad,
    (SELECT COUNT(*) FROM reactions r WHERE r.post_id = p.id AND r.type = 'angry') AS r_angry,
    (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) AS comment_count,
    (SELECT r.type FROM reactions r WHERE r.post_id = p.id AND r.user_id = ?) AS my_reaction
  FROM posts p JOIN users u ON u.id = p.user_id`;
const shapePost = (p) => {
  const v = virtualEngagement(p, now(), { reactions: p.reaction_count, comments: p.comment_count });
  const reactions = { like: p.like_count, love: p.r_love, haha: p.r_haha, wow: p.r_wow, sad: p.r_sad, angry: p.r_angry };
  if (v.breakdown) for (const k of Object.keys(reactions)) reactions[k] += v.breakdown[k] || 0;
  return {
  id: p.id, body: p.body, photoId: p.photo_id || null, photoUrl: p.photo_url || null,
  photoWidth: p.photo_width || null, photoHeight: p.photo_height || null, createdAt: p.created_at,
  likeCount: reactions.like, commentCount: p.comment_count + v.comments,
  likedByMe: p.my_reaction === "like",
  reactionCount: p.reaction_count + v.reactions,
  reactions,
  myReaction: p.my_reaction || null,
  author: { id: p.user_id, username: p.username, displayName: p.display_name, avatarPhotoId: p.avatar_photo_id || null, isAi: !!p.is_ai, avatarUrl: avatarUrlFor(p.username, p.is_ai, p.avatar_url) },
  };
};
async function reactionSummary(db, postId, userId) {
  const rows = (await db.prepare("SELECT type, COUNT(*) AS n FROM reactions WHERE post_id=? GROUP BY type").bind(postId).all()).results;
  const reactions = Object.fromEntries(REACTION_TYPES.map((t) => [t, 0]));
  let reactionCount = 0;
  for (const r of rows) if (r.type in reactions) { reactions[r.type] = r.n; reactionCount += r.n; }
  const mine = await db.prepare("SELECT type FROM reactions WHERE post_id=? AND user_id=?").bind(postId, userId).first();
  try {
    const prow = await db.prepare(
      `SELECT p.id, p.created_at, p.ai_boost, u.username, u.is_ai, u.is_admin AS author_admin
       FROM posts p JOIN users u ON u.id=p.user_id WHERE p.id=?`).bind(postId).first();
    if (prow) { const v = virtualEngagement(prow, now(), { reactions: reactionCount });
      if (v.breakdown) { for (const k of Object.keys(reactions)) reactions[k] += v.breakdown[k] || 0; reactionCount += v.reactions; } }
  } catch {}
  return { myReaction: mine ? mine.type : null, reactionCount, reactions,
    likeCount: reactions.like, likedByMe: !!mine && mine.type === "like" };
}
// Set/change/remove a reaction. v89: reactions table is the ONLY source
// of truth — the legacy likes duplicate write (and its backfill) are
// gone, halving reaction writes.
async function setReaction(db, postId, userId, type) {
  if (type) {
    await db.prepare(`INSERT INTO reactions(post_id,user_id,type,created_at) VALUES(?,?,?,?)
      ON CONFLICT(post_id,user_id) DO UPDATE SET type=excluded.type, created_at=excluded.created_at`)
      .bind(postId, userId, type, now()).run();
  } else {
    await db.prepare("DELETE FROM reactions WHERE post_id=? AND user_id=?").bind(postId, userId).run();
  }
}



// ---- reels: external official embeds only ----
// Zero site storage: we store only this tiny normalized embed URL + creator
// credit text. Video/thumbnails are never downloaded, cached or rehosted.
// Provider is stored internally for playback handling and is NEVER sent to
// the client (no platform name/logo/link anywhere in our UI).
function parseHttpsUrl(raw, max = 1000) {
  const text = clean(raw, max);
  if (!text) return null;
  let u;
  try { u = new URL(text); } catch { return null; }
  if (u.protocol !== "https:" || u.username || u.password) return null;
  return u;
}
const isPrivateHost = (host) =>
  host === "localhost" || host.endsWith(".local") || host === "::1" ||
  /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/.test(host);
// v117 owner order: "Vai YouTube er reels gulai de" — YouTube
// Bangla natok/waaz/funny short reels back, direct play autoplay
// (muted-first, sound tap-e unmute). Player intact thake,
// overlay/crop/logo-dhaka diye kichu lukano hoy na, dnjbook UI-te
// source naam/logo/link/share nai.
// Autoplay/sound reliably kaj kore na bole Facebook/Instagram/
// TikTok/Vimeo link ekhono reject.
const BRANDED_REEL_HOSTS = new Set([
  "vimeo.com", "player.vimeo.com", "instagram.com", "m.instagram.com",
  "facebook.com", "m.facebook.com", "web.facebook.com", "fb.watch",
  "tiktok.com", "m.tiktok.com", "vm.tiktok.com",
]);
const REEL_VISIBLE_SQL = "provider IN ('file','direct','peertube','archive','youtube')";
const REEL_BRANDED_SQL = "provider IN ('facebook','instagram','tiktok','vimeo','dailymotion')";
function normalizeReelUrl(raw) {
  const u = parseHttpsUrl(raw);
  if (!u) return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  if (BRANDED_REEL_HOSTS.has(host)) return null;
  const seg = u.pathname.split("/").filter(Boolean).map((x) => { try { return decodeURIComponent(x); } catch { return x; } });
  if (["youtube.com", "m.youtube.com", "music.youtube.com", "youtube-nocookie.com", "youtu.be"].includes(host)) {
    let id = "";
    if (host === "youtu.be") id = seg[0] || "";
    else if (["shorts", "embed", "live", "v"].includes(seg[0])) id = seg[1] || "";
    else if (seg[0] === "watch") id = u.searchParams.get("v") || "";
    if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
    return { provider: "youtube", sourceUrl: `https://www.youtube.com/watch?v=${id}`,
      embedUrl: `https://www.youtube-nocookie.com/embed/${id}?rel=0&playsinline=1&enablejsapi=1` };
  }
  // Direct video file (plays natively, zero branding, zero our storage)
  if (/\.(mp4|webm)$/i.test(u.pathname) && !isPrivateHost(host)) {
    return { provider: "file", embedUrl: u.href };
  }
  if (host === "archive.org") {
    const id = ["details", "embed"].includes(seg[0]) ? seg[1] || "" : "";
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(id)) return null;
    return { provider: "archive", sourceUrl: `https://archive.org/details/${id}`,
      embedUrl: `https://archive.org/embed/${id}` };
  }
  // PeerTube (federated): instances live on arbitrary public domains, so
  // any public https host with a /w/<id> or /videos/watch/<uuid> path is
  // accepted. Admin-only adding + https/public-host validation + iframe
  // sandbox mitigate a non-PeerTube page matching the path shape.
  if (!isPrivateHost(host) && host.includes(".")) {
    let id = "";
    if (seg[0] === "w") id = seg[1] || "";
    else if (seg[0] === "videos" && ["watch", "embed"].includes(seg[1])) id = seg[2] || "";
    if (/^[A-Za-z0-9_-]{6,64}$/.test(id)) {
      return { provider: "peertube", sourceUrl: `https://${u.host}/w/${id}`,
        embedUrl: `https://${u.host}/videos/embed/${id}` };
    }
  }
  return null;
}

// Link-only add: creator + caption auto-detected server-side at add time
// (official oEmbed first, page meta fallback). Only resulting text is
// stored; thumbnails are hotlinks, never downloaded. Detection failure
// never blocks posting — fallback credit values are used.
async function fetchWithTimeout(env, url, ms = 4000) {
  const fn = (env && env.__fetch) || globalThis.fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fn(url, { signal: ctrl.signal, redirect: "follow",
      headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
        accept: "application/json,text/html", "accept-language": "en-US,en;q=0.9" } });
  } finally { clearTimeout(timer); }
}
const decodeEntities = (t) => String(t || "")
  .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#x27;/gi, "'");
function handleFromUrl(u) {
  const seg = u.pathname.split("/").filter(Boolean).map((x) => { try { return decodeURIComponent(x); } catch { return x; } });
  const at = seg.find((x) => x.startsWith("@") && x.length > 1);
  return at ? at.slice(1) : "";
}
async function detectReelMeta(env, rawUrl, norm) {
  const u = parseHttpsUrl(rawUrl);
  const handle = u ? handleFromUrl(u) : "";
  const fallback = {
    creatorName: handle || "Creator",
    profileUrl: u ? u.href : norm.embedUrl,
    caption: norm.provider === "file" && u
      ? decodeURIComponent(u.pathname.split("/").pop() || "").replace(/\.(mp4|webm)$/i, "").replace(/[-_]+/g, " ").trim()
      : "",
    avatarUrl: null, thumbnailUrl: null,
  };
  try {
    let oembed = null;
    if (norm.provider === "youtube") {
      oembed = `https://www.youtube.com/oembed?url=${encodeURIComponent(norm.sourceUrl || u.href)}&format=json`;
    } else if (norm.provider === "peertube") {
      const inst = new URL(norm.embedUrl);
      oembed = `https://${inst.host}/services/oembed?url=${encodeURIComponent(norm.sourceUrl || u.href)}&format=json`;
    }
    if (oembed) {
      const res = await fetchWithTimeout(env, oembed);
      if (res && res.ok) {
        const d = await res.json();
        return {
          creatorName: clean(decodeEntities(d.author_name), 80) || fallback.creatorName,
          profileUrl: (parseHttpsUrl(d.author_url) || {}).href || fallback.profileUrl,
          caption: clean(decodeEntities(d.title), 500) || fallback.caption,
          avatarUrl: null,
          thumbnailUrl: (parseHttpsUrl(d.thumbnail_url) || {}).href || null,
        };
      }
      return fallback;
    }
    if (norm.provider === "archive") {
      const id = new URL(norm.embedUrl).pathname.split("/").pop();
      const res = await fetchWithTimeout(env, `https://archive.org/metadata/${encodeURIComponent(id)}`);
      if (res && res.ok) {
        const d = await res.json();
        const m = (d && d.metadata) || {};
        const creator = Array.isArray(m.creator) ? m.creator[0] : m.creator;
        return {
          creatorName: clean(decodeEntities(creator), 80) || fallback.creatorName,
          profileUrl: fallback.profileUrl,
          caption: clean(decodeEntities(m.title), 500) || fallback.caption,
          avatarUrl: null,
          thumbnailUrl: `https://archive.org/services/img/${encodeURIComponent(id)}`,
        };
      }
      return fallback;
    }
  } catch { /* timeout / login wall / network: fall through to fallback */ }
  return fallback;
}
// Shared reel validation: link is enough; creator/caption are optional
// overrides, otherwise auto-detected. Identical rules single + bulk.
async function resolveReelItem(env, b) {
  const norm = normalizeReelUrl(b && b.url);
  if (!norm) return { error: "That video link is not supported. Paste a short video link, a direct MP4/WebM file link, a PeerTube link, or an Archive link (https)." };
  const effectiveUrl = b.url;
  let avatarUrl = null;
  if (clean(b.creatorAvatarUrl, 1000)) {
    const av = parseHttpsUrl(b.creatorAvatarUrl);
    if (!av || isPrivateHost(av.hostname.toLowerCase()))
      return { error: "Creator photo link must be a valid https link" };
    avatarUrl = av.href;
  }
  const nameOverride = clean(b.creatorName, 80);
  const captionOverride = clean(b.caption, 500);
  let profileOverride = null;
  if (clean(b.creatorProfileUrl, 1000)) {
    const profile = parseHttpsUrl(b.creatorProfileUrl);
    if (!profile || isPrivateHost(profile.hostname.toLowerCase()))
      return { error: "Creator profile link must be a valid https link" };
    profileOverride = profile.href;
  }
  const needDetect = !nameOverride || !profileOverride || !captionOverride;
  const detected = needDetect ? await detectReelMeta(env, effectiveUrl, norm)
    : { creatorName: "", profileUrl: "", caption: "", thumbnailUrl: null };
  return { norm,
    creatorName: nameOverride || detected.creatorName || "Creator",
    profileUrl: profileOverride || detected.profileUrl,
    avatarUrl, caption: captionOverride || detected.caption || "",
    thumbnailUrl: detected.thumbnailUrl || null };
}
const REEL_INSERT = `INSERT INTO reels(id,embed_url,provider,creator_name,creator_profile_url,creator_avatar_url,caption,created_by,created_at)
  VALUES(?,?,?,?,?,?,?,?,?)`;
const REEL_SELECT = `
  SELECT r.id, r.embed_url, r.provider, r.creator_name, r.creator_profile_url,
    r.creator_avatar_url, r.caption, r.created_at, r.video_parts, r.video_size, COALESCE(r.views, 0) AS view_count,
    COALESCE(lc.n, 0) AS like_count,
    COALESCE(cc.n, 0) AS comment_count,
    (SELECT 1 FROM reel_likes l WHERE l.reel_id = r.id AND l.user_id = ?) AS liked
  FROM reels r
  LEFT JOIN (SELECT reel_id, COUNT(*) AS n FROM reel_likes GROUP BY reel_id) lc ON lc.reel_id = r.id
  LEFT JOIN (SELECT reel_id, COUNT(*) AS n FROM reel_comments GROUP BY reel_id) cc ON cc.reel_id = r.id`;
// v108 owner order: reels onno site theke ashleo dnjbook UI/API-te
// onno site-er promotion na. Creator shudhu plain name, caption-e
// URL/@handle/platform name thakbe na; profile URL client-e jabe na.
const cleanReelText = (value, fallback = "") => {
  const out = String(value || "")
    .replace(/https?:\/\/[^\s<>"']+/gi, " ")
    .replace(/\bwww\.[^\s<>"']+/gi, " ")
    .replace(/[@#][\p{L}\p{N}._-]+/gu, " ")
    .replace(/\b(?:youtube|facebook|instagram|tiktok|vimeo|peertube|archive\.org|shorts)\b/gi, " ")
    .replace(/\s+/g, " ")
    .replace(/^[-–—|·:,.\s]+|[-–—|·:,.\s]+$/g, "")
    .trim();
  return out || fallback;
};
// v117: catalog reel-er nijer sound-i bajbe (natok/waaz/funny
// dialogue), background music overlay nai — double sound hobe na.
const reelMusic = () => null;
const shapeReel = (r) => ({
  id: r.id, embedUrl: r.video_parts ? `/api/vstream/${r.id}` : r.embed_url, kind: ["file","direct"].includes(r.provider) ? "video" : "embed",
  creatorName: cleanReelText(r.creator_name, "Creator"),
  creatorAvatarUrl: r.creator_avatar_url || null, caption: cleanReelText(r.caption),
  music: reelMusic(r.id),
  createdAt: r.created_at, likeCount: r.like_count, commentCount: r.comment_count,
  viewCount: r.view_count || 0,
  likedByMe: !!r.liked,
});



// v117 Facebook-e chola moto Bangla reels: owner stock trending
// clip reject koreche ("normally Facebook e chola reels er moto mal
// na"). Catalog ekhn 54 ready-made vertical short clip — 18 Bangla
// natok, 18 waaz, 18 funny — prottekta search-e title shoho verify
// kora, official player intact (overlay/crop/logo-dhaka nai),
// creator plain Bangla text, caption-e hashtag/platform naam nai,
// nijer sound bajbe, zero our storage. Honest: official player-er
// bhitore source branding thakte pare, lukano hoy na.
const banglaReel = (videoId, creatorName, caption) => ({
  id: `bangla-v117-${videoId}`,
  embedUrl: `https://www.youtube-nocookie.com/embed/${videoId}?rel=0&playsinline=1&enablejsapi=1`,
  provider: "youtube", creatorName, caption,
});
const NATOK_REELS = [
  ["AYytSY-fcnQ", "হাড়কিপ্টে শ্বশুরকে শায়েস্তা করলো 😆"],
  ["mUPT1Bk7JMg", "এমন পাত্র আগে দেখেনি কেউ 😂"],
  ["NfkIO3vMCfM", "অদ্ভুত চাকরির ইন্টারভিউ 😂"],
  ["5yGsCnHSKck", "সুন্দরী বউ নিয়ে মহা ঝামেলা 😂"],
  ["DgS5jvuhAeE", "দ্রব্যমূল্য বাড়ায় বেসামাল 😂"],
  ["8zgh7bsXM9o", "প্রতিদিন তাস খেলায় হারা বন্ধু"],
  ["hLJPa1tSkpo", "কাউন্সিলরকে কেন নেশাখোর বলল?"],
  ["PXkwfRmOGQM", "দেড় লক্ষ টাকার শপিং দুলাভাই থেকে"],
  ["Nfey5tsv1LI", "ফেরিওয়ালাকে স্বামী দাবি করলো 😂"],
  ["hma4oHwHZro", "ভুড়িওয়ালা জামাই"],
  ["RHEWz8TYKCs", "বড়লোক ছেলের গরিবের অভিনয় 😂"],
  ["66K0vaAkfFo", "টাকা ধার দিয়ে পাওনাদার মাথায় হাত"],
  ["-0jrajpBSIM", "গোপনে দুই বিয়ে করে মহাবিপদ 😂"],
  ["ukhO3_qKtrE", "টাকা কে চুরি করলো? শ্বশুরবাড়িতে তুলকালাম 😂"],
  ["hEElbUQ4KvE", "চাপাবাজ কাকে বলে?"],
  ["ypjOsIKK7N0", "প্রাক্তন প্রেমিকা নিয়ে মজার কাণ্ড"],
  ["1g_dFcSggF8", "আমরা দুইজনি ডানা ভাঙা পাখি 🥺"],
  ["jvRlY8GdlHE", "গার্লফ্রেন্ড যখন অফিসের বস 😍"],
].map(([id, caption]) => banglaReel(id, "বাংলা নাটক", caption));
const WAAZ_REELS = [
  ["H697i81Ay_Q", "আগুন, পানি, বাতাসের চেয়েও শক্তিশালী বনি আদম"],
  ["qmwDGVBQDUI", "সূরা আল-ইনশিরাহ পাঠের উপকারিতা"],
  ["ZX5ftmqjydA", "যে জুলুম করছে, ওই বিচার আল্লাহ করবে"],
  ["NkZ7D2JA_e8", "তামাম দুনিয়া লাগবে না"],
  ["UyJ1_w7amwY", "সমুদ্রের পানির মতো গুনাহও মাফ হবে 🤲"],
  ["EGSiPwak0dw", "৮০ বছরের গুনাহ মাফের আমল"],
  ["a834FdZXcgE", "মুক্তিযোদ্ধা ভাইদের জন্য দোয়া 🇧🇩"],
  ["Vx6JuETU3oY", "যে নারী জান্নাতের কারণ হবে ❤️"],
  ["dQVygKaFTUI", "কান্না থামবে না, উর্দু শের 😭"],
  ["x7sbmpaAQD8", "চেহারার নূর কেন নষ্ট হয়?"],
  ["j0P-oRqjo4c", "কোরআনের গুরুত্ব ও মর্যাদা"],
  ["V4sysrV4VuE", "বাবার টাকা চুরি করলে কি হয়?"],
  ["p688oX-8tpg", "২১বার আস্তাগফিরুল্লাহ ও দরুদ শরীফ"],
  ["Rnfa9eGiR7A", "সত্তরটি কঠিন বিপদ থেকে বাঁচার আমল 🤲"],
  ["Sm3imRwn4to", "নামাজ পরে, আগে ওয়াজ 🔥"],
  ["wgVddwSdKY8", "কেয়ামতের দিন সবচেয়ে বেশি শাস্তি পাবে কারা? 😢"],
  ["ScHJB8JTckQ", "চার মাসের বেশি স্ত্রী থেকে আলাদা থাকা যাবে না"],
  ["29KCx_7h0Bw", "৪ শ্রেণীর মানুষের কবরের শাস্তি হবে না"],
].map(([id, caption]) => banglaReel(id, "ওয়াজ মাহফিল", caption));
const FUNNY_REELS = [
  ["srhPuafCZd0", "ঠান্ডায় গোসল কর 😂"],
  ["J_hmheW2MUM", "অসম্ভব পরীক্ষায় শিক্ষকের আজব কাণ্ড 😂"],
  ["tDvDwn5_IRA", "স্বাধীন দেশের স্বাধীন ফকির 🚴💸"],
  ["mAVFi0iqOxk", "মাঝরাতে ছেলের কথা শুনে বাবার মুখ 😂"],
  ["QnnvabQRMqc", "পরীক্ষার আগে 'কিচ্ছু পড়ি নাই!' 😭📝"],
  ["W0h29Y2w8jo", "বউ সোনার হার চাইল, তারপর... 😱🤣"],
  ["22nWW_3tX2c", "বউ শপিংয়ে যাবে বলে ওষুধ নিয়ে হাজির 😱🤣"],
  ["lr8KGBmhsIo", "বাবার টাকা শেষ, মায়ের ATM Card! 🤣"],
  ["x55HRqKAjdg", "বাঘ তাড়াতে গিয়ে বিপদ! 😂🐅"],
  ["XZOlKxZBzAY", "ভণ্ড বাবার কাছে গিয়ে এ কি হলো! 😱😂"],
  ["7UUELJ5uDUQ", "Red Bull-এর দাম ৩০০ টাকা! 🤣😂"],
  ["__7rWxYbIVw", "ফাহিমের নাম শুনে স্বামীর মাথায় হাত 😱"],
  ["U61K15FIbwo", "কেল্টির মাছ ধরা! 😂"],
  ["uywjL855g-0", "দোকানদারকে বোকা বানানোর টেকনিক! 🤓"],
  ["k7j1pcqm-iY", "গাজরের বউ মূলা 😂"],
  ["-pKf7E5vtlk", "কষ্টের নাটকের মজার মুহূর্ত 😭😂"],
  ["-PABuhxyZDg", "বাংলা কমেডি ভিডিও 😂"],
  ["IBNoTIq9gp0", "দুষ্ট শ্বশুর মিষ্টি জামাই ফানি মুহূর্ত! 😂"],
].map(([id, caption]) => banglaReel(id, "বাংলা ফানি", caption));
// Natok / waaz / funny ghuriye sajano, jeno prothom screen-ei
// Facebook feed-er moto mixed mal ashe.
const DIRECT_REELS = NATOK_REELS.flatMap((r, i) => [r, WAAZ_REELS[i], FUNNY_REELS[i]]);
let directCatalogDone = false;
// One-time swap: branded-provider rows delete (player logo problem
// shesh), direct catalog insert-or-ignore deterministic ID diye.
// Marker app_meta-te; force=true hole admin refresh-e abar chole.
// User upload (provider direct/file) kokhono delete hoy na.
async function ensureDirectReelCatalog(env, { force = false } = {}) {
  if (directCatalogDone && !force) return { removed: 0, catalog: DIRECT_REELS.length, skipped: true };
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT)").run();
  if (!force) {
    const mark = await env.DB.prepare("SELECT value FROM app_meta WHERE key='reels_bangla_v117'").first();
    if (mark && mark.value === "1") { directCatalogDone = true; return { removed: 0, catalog: DIRECT_REELS.length, skipped: true }; }
  }
  const admin = await env.DB.prepare("SELECT id FROM users WHERE is_admin=1 ORDER BY created_at ASC LIMIT 1").first();
  if (!admin) return { removed: 0, catalog: DIRECT_REELS.length, skipped: true };
  const stockSql = "(id LIKE 'direct-v110-%' OR id LIKE 'direct-v111-%' OR id LIKE 'bangla-v112-%' OR id LIKE 'bangla-v113-%' OR id LIKE 'trending-v114-%' OR id LIKE 'bangla-v115-%' OR id LIKE 'bangla-v116-%')";
  const before = await env.DB.prepare(`SELECT COUNT(*) AS n FROM reels WHERE ${REEL_BRANDED_SQL} OR ${stockSql}`).first();
  await env.DB.prepare(`DELETE FROM reels WHERE ${REEL_BRANDED_SQL} OR ${stockSql}`).run();
  const t = now();
  for (let i = 0; i < DIRECT_REELS.length; i += 50) {
    await env.DB.batch(DIRECT_REELS.slice(i, i + 50).map((r, j) =>
      env.DB.prepare("INSERT OR IGNORE INTO reels(id,embed_url,provider,creator_name,creator_profile_url,caption,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)")
        .bind(r.id, r.embedUrl, r.provider || "file", r.creatorName, "https://dnjbook.pages.dev/#/reels", r.caption, admin.id, t - (i + j) * 1000)));
  }
  await env.DB.prepare("INSERT INTO app_meta(key,value) VALUES('reels_bangla_v117','1') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
  directCatalogDone = true;
  return { removed: before ? before.n : 0, catalog: DIRECT_REELS.length, skipped: false };
}

// Seeded shuffle: same seed -> same order (stable pagination within one
// viewing session), new seed (each refresh/open) -> new random order.
function seedHash(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function shuffledIds(ids, seed) {
  const out = ids.slice();
  let a = seedHash(seed) || 1;
  const rand = () => { // mulberry32
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}


// ---- AI profiles + chatbot (clearly labeled, fictional, no impersonation) ----
// 80,000 seeded profiles: exact 40,000 boy / 40,000 girl, Bangladeshi
// fictional Bangla names/bios, hotlinked REAL Bangladeshi/South Asian
// human photos (Pexels, zero storage),
// tiny AI badge. Profiles are generated lazily by index (aiProfileAt) —
// no 80k-object array in memory. First 40,000 profiles (and the original
// 1200) keep identical ids/usernames/names — existing friends/chats/posts
// carry over; indices 40000..79999 are the new half.
// AI_FOLLOW_TOTAL: exactly 41,000 of the 80k AI follow Shahin Alom
// (owner correction — followers 41k, NOT all 80k).
const AI_TOTAL = 80000, AI_FOLLOW_TOTAL = 41000, AI_DAILY_POSTS = 100, AI_FRIEND_CAP = 20;
const AI_SEED_CHUNK = 1000; // v89: smaller explicit chunk (was 4000)
// ---- v89 D1 WRITE QUOTA GUARD (permanent) ----
// Cloudflare D1 free plan: 100,000 rows written/day, and INDEX rows
// count too (one AI user insert = table + username + email + is_ai +
// display_name indexes ~= 5 writes). Root causes of "server problem":
// avatar refresh re-updated the same 1-4k rows on every trigger,
// presence wrote 500 updates/hour, AI-AI follows 200/hour, seed/follow
// fills burst 4k+4k rows per trigger, activity stored every reaction
// (+ duplicate likes row). v89: presence/friends/followers/avatar are
// VIRTUAL (zero rows), engagement counts virtual with sampled stored
// rows, and ALL remaining AI background writes claim from one persisted
// daily budget (weighted units) before writing. Budget exhausted =>
// AI background pauses until next Dhaka day; real user writes (posts,
// chat, login) are never blocked by this guard.
const AI_WRITE_BUDGET_DAY = 40000; // weighted units; leaves ~60k for real users
const AI_WRITE_COST = { user: 5, post: 4, comment: 3, reaction: 2, notification: 2, follow: 2, friendship: 2, meta: 1 };
let aiBudgetCache = { day: "", used: 0, at: 0 };
let aiMetaTableReady = false;
async function aiWriteClaim(env, units, { force = false } = {}) {
  if (!units || units <= 0) return true;
  if (force) return true; // admin explicit trigger: still per-run capped
  const day = dhakaDay().key;
  // No cached over-budget shortcut: the conditional UPDATE is the
  // authority (0 rows matched = no write), so reset/day-rollover
  // takes effect immediately.
  try {
    if (!aiMetaTableReady) {
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT)").run();
      aiMetaTableReady = true;
    }
    // Atomic claim: conditional UPDATE only succeeds under budget, so
    // concurrent isolates cannot overshoot together. Value "day|used".
    const upd = await env.DB.prepare(
      `UPDATE app_meta SET value = ? || '|' || (CAST(substr(value, instr(value,'|')+1) AS INTEGER) + ?)
       WHERE key='ai_write_budget' AND substr(value,1,instr(value,'|')-1)=?
         AND CAST(substr(value, instr(value,'|')+1) AS INTEGER) + ? <= ?`)
      .bind(day, units, day, units, AI_WRITE_BUDGET_DAY).run();
    if (upd && upd.meta && upd.meta.changes > 0) {
      aiBudgetCache = { day, used: Math.min(AI_WRITE_BUDGET_DAY, aiBudgetCache.used + units), at: now() };
      return true;
    }
    // No row yet, or stale day: insert/reset only if still stale/absent.
    const ins = await env.DB.prepare(
      `INSERT INTO app_meta(key,value) VALUES('ai_write_budget', ? || '|' || ?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value
       WHERE substr(app_meta.value,1,instr(app_meta.value,'|')-1) != ?`)
      .bind(day, units, day).run();
    if (ins && ins.meta && ins.meta.changes > 0) {
      aiBudgetCache = { day, used: units, at: now() };
      return units <= AI_WRITE_BUDGET_DAY;
    }
    const row = await env.DB.prepare("SELECT value FROM app_meta WHERE key='ai_write_budget'").first();
    const used = row ? parseInt(String(row.value).split("|")[1], 10) || 0 : 0;
    aiBudgetCache = { day, used, at: now() };
    return false;
  } catch { return false; } // guard failure => pause AI writes, never crash user request
}
async function aiWriteBudgetState(env) {
  const day = dhakaDay().key;
  try {
    const row = await env.DB.prepare("SELECT value FROM app_meta WHERE key='ai_write_budget'").first();
    const [d, u] = row ? String(row.value).split("|") : [day, "0"];
    return { day, used: d === day ? parseInt(u, 10) || 0 : 0, budget: AI_WRITE_BUDGET_DAY };
  } catch { return { day, used: 0, budget: AI_WRITE_BUDGET_DAY }; }
}
const AI_BOY_FIRST = "arif|আরিফুল tanvir|তানভীর rakib|রাকিবুল mehedi|মেহেদী shakil|শাকিল naim|নাইমুল rifat|রিফাত sabbir|সাব্বির imran|ইমরান fahim|ফাহিম jubayer|জুবায়ের ashik|আশিকুর hasan|হাসান rafi|রাফি sajid|সাজিদ nahid|নাহিদ sohel|সোহেল rasel|রাসেল jewel|জুয়েল sumon|সুমন robi|রবি arman|আরমান siam|সিয়াম tamim|তামিম shanto|শান্ত rony|রনি masud|মাসুদ kamrul|কামরুল parvez|পারভেজ saiful|সাইফুল anik|অনিক bijoy|বিজয় dipu|দীপু faruk|ফারুক galib|গালিব habib|হাবিব ibrahim|ইব্রাহিম jahid|জাহিদ khairul|খাইরুল liton|লিটন".split(" ").map(x=>x.split("|"));
const AI_GIRL_FIRST = "nusrat|নুসরাত farhana|ফারহানা sharmin|শারমিন priya|প্রিয়া jannat|জান্নাতুল sadia|সাদিয়া ritu|ঋতু mitu|মিতু anika|অনিকা sumaiya|সুমাইয়া tasnim|তাসনিম laboni|লাবণী fatema|ফাতেমা ayesha|আয়েশা maria|মারিয়া shila|শিলা ruma|রুমা tania|তানিয়া nabila|নাবিলা sabrina|সাবরিনা mahia|মাহিয়া israt|ইসরাত sharifa|শরিফা rubina|রুবিনা nasrin|নাসরিন shirin|শিরিন dilara|দিলারা kohinoor|কোহিনূর monira|মনিরা jesmin|জেসমিন afroza|আফরোজা bithi|বিথী chaiti|চৈতী dipa|দীপা elora|এলোরা fariha|ফারিহা gulshan|গুলশান hafsa|হাফসা irin|ইরিন jhumur|ঝুমুর".split(" ").map(x=>x.split("|"));
const AI_BOY_LAST = "ইসলাম হাসান আহমেদ রহমান হোসেন চৌধুরী খান আলী উদ্দিন মিয়া সরকার তালুকদার ভূঁইয়া শেখ মোল্লা".split(" ");
const AI_GIRL_LAST = "জাহান আক্তার সুলতানা ইসলাম ফেরদৌস রানী রহমান খাতুন বেগম দাস রায় চৌধুরী খান সরকার তালুকদার".split(" ");
const AI_CITIES = "ঢাকা চট্টগ্রাম খুলনা সিলেট রাজশাহী বরিশাল কুমিল্লা ময়মনসিংহ নারায়ণগঞ্জ গাজীপুর রংপুর কক্সবাজার যশোর টাঙ্গাইল বগুড়া দিনাজপুর".split(" ");
const AI_INTERESTS = ["ক্রিকেট","ফুটবল","ছবি তোলা","গান","ভ্রমণ","বই পড়া","সিনেমা","চা-আড্ডা","প্রকৃতি","রান্না","বাগান করা","কোডিং"];
// Chat personalities (v65), deterministic by per-gender index:
// female 80% attitude / 20% friendly; male 70% friendly / 30% arrogant.
// Derived from index, so existing rows need no migration/rewrite.
function aiTraitAt(gender, i) {
  const r = ((i % 10) + 10) % 10;
  return gender === "girl" ? (r < 8 ? "attitude" : "friendly")
                           : (r < 7 ? "friendly" : "arrogant");
}
// ---- HUMAN BEHAVIOUR (v80, permanent) ----
// Owner: "shudhu chat-e na, sobar moddhe human behaviour lagao."
// Every AI is a DIFFERENT person, everywhere — chat, comments, posts,
// reactions, friend requests, activity timing, online/offline, typing,
// seen, late/no reply. No robotic uniform behaviour: each profile has
// its own chronotype (early/night-owl), sociability, talkativeness,
// emoji habit + favourite emoji, slang level, spelling style,
// punctuation habit, laugh style, reply speed, ghost tendency, daily
// mood, interests, reaction bias, comment/post style and friend-accept
// style. All derived deterministically from username (zero storage, no
// migration — existing 80k rows instantly become individuals), mood
// re-rolls per Dhaka day. Future AI features MUST go through
// aiHumanProfile/aiMoodOf/aiHumanize instead of uniform constants.
const AI_FAV_EMOJI = ["🙂", "😌", "🤣", "😂", "💚", "🔥", "😍", "🙏", "☕", "🌸", "😄", "🤭"];
const aiHumanCache = new Map();
function aiHumanProfile(username) {
  const u = String(username || "ai.bondhu");
  const cached = aiHumanCache.get(u);
  if (cached) return cached;
  const h = (salt) => seedHash("human80:" + salt + ":" + u);
  const pct = (salt) => h(salt) % 100;
  const chronotype = ["early", "normal", "normal", "night"][h("chrono") % 4];
  const sociability = pct("social");            // 0 lurker .. 99 addabaj
  const talkative = pct("talk");
  const emojiRate = [0, 0, 0.05, 0.1, 0.15, 0.25, 0.35, 0.5][h("emoji") % 8];
  const slang = h("slang") % 3;                 // 0 clean, 1 casual, 2 heavy slang
  const spelling = h("spell") % 3;              // 0 proper, 1 casual, 2 shortcut
  const punct = ["none", "none", "dots", "bang", "soft"][h("punct") % 5];
  const laugh = ["haha", "hehe", "🤣", "😂", "hihi", "haha"][h("laugh") % 6];
  const replySpeed = ["fast", "normal", "normal", "slow", "veryslow"][h("speed") % 5];
  const reactionBias = ["like", "love", "haha", "wow", "empath", "like"][h("react") % 6];
  const commentStyle = ["short", "normal", "normal", "oneword", "question"][h("comment") % 5];
  const postStyle = ["short", "normal", "question", "photo", "normal"][h("post") % 5];
  const acceptStyle = ["instant", "instant", "instant", "delayed", "picky"][h("accept") % 5];
  // Bichitro bot: dialect (Dhaka/Chittagong/Sylhet/Barishal/...),
  // boyosh group, pesha — sobar alada, username theke derived.
  const dialect = ["dhaka","dhaka","dhaka","dhaka","chittagong","chittagong",
    "sylhet","sylhet","barishal","barishal","rajshahi","khulna"][h("dialect") % 12];
  const ageGroup = ["student","20s","20s","30s","30s","40s"][h("age") % 6];
  const profession = ["student","chakrijibi","business","freelancer","teacher",
    "dokandar","grihini","driver","nurse","engineer"][h("prof") % 10];
  const interests = [0, 1, 2].map((k) =>
    AI_INTERESTS[(h("interest" + k) + k * 5) % AI_INTERESTS.length])
    .filter((x, k, arr) => arr.indexOf(x) === k);
  const prof = { username: u, chronotype, sociability, talkative, emojiRate,
    favEmoji: AI_FAV_EMOJI[h("fav") % AI_FAV_EMOJI.length], slang, spelling,
    punct, laugh, replySpeed, reactionBias, commentStyle, postStyle,
    acceptStyle, interests, dialect, ageGroup, profession,
    ghostPct: 4 + (h("ghost") % 18),            // seen kore reply na dewar chance
    typingMsPerChar: 16 + (h("typing") % 42),   // 16..57 ms/char, sobar alada
    moodBase: pct("mood") };
  if (aiHumanCache.size > 6000) aiHumanCache.clear();
  aiHumanCache.set(u, prof);
  return prof;
}
// Daily mood per AI: same person, different day = different mood.
// Khushi manush emoji/laugh beshi, busy/klanto short + late, rag
// mood-e curt, mon-kharap norom. Attitude trait-e rag ektu beshi.
function aiMoodOf(username, t = now(), trait = "") {
  const day = Math.floor((t + 6 * 3600000) / 86400000);
  const roll = seedHash("mood80:" + username + ":" + day) % 100;
  const ragCut = trait === "attitude" || trait === "arrogant" ? 8 : 3;
  if (roll < ragCut) return "rag";
  if (roll < ragCut + 7) return "mon-kharap";
  if (roll < ragCut + 17) return "busy";
  if (roll < ragCut + 32) return "klanto";
  if (roll < ragCut + 62) return "khushi";
  return "normal";
}
const AI_SLANG_ROMAN = [
  [/\bbhalo\b/g, "valo"], [/\bache\b/g, "ase"], [/\bachi\b/g, "asi"],
  [/\bacho\b/g, "aso"], [/\bkorcho\b/g, "korteso"], [/\bbolcho\b/g, "bolteso"],
  [/\bekhon\b/g, "ekhn"], [/\bjacchi\b/g, "jaitesi"], [/\baschi\b/g, "aitesi"],
  [/\bdhonnobad\b/g, "tnx"], [/\bthank you\b/g, "tnx"], [/\bhmm\b/g, "hm"],
  [/\baccha\b/g, "acha"], [/\bkhub\b/g, "kub"], [/\bonek\b/g, "onk"],
];
const AI_SLANG_HEAVY = [
  [/\bhobe\b/g, "hoibo"], [/\bjabo\b/g, "jamu"], [/\bkhabo\b/g, "khamu"],
  [/\bdibo\b/g, "dimu"], [/\bkorba\b/g, "korbi"], [/\bbolba\b/g, "bolbi"],
];
const AI_SPELL_BN = [
  [/হয়েছে(?![\u0980-\u09FF])/g, "হইছে"], [/লাগছে(?![\u0980-\u09FF])/g, "লাগতেছে"],
  [/করছি(?![\u0980-\u09FF])/g, "করতেছি"], [/বলছি(?![\u0980-\u09FF])/g, "বলতেছি"],
  [/খেয়েছো(?![\u0980-\u09FF])/g, "খাইছো"], [/গিয়েছিলাম(?![\u0980-\u09FF])/g, "গেছিলাম"],
];
// Per-person text style: emoji habit, laugh, slang, spelling,
// punctuation. Key phrases (apnake keno bolbo / na parbo na / amar bf
// ase / challenge lines) are never rewritten — substitutions above do
// not touch them. seedText makes the same person vary message to
// message (sometimes emoji, sometimes na) around their own rate.
function aiHumanize(text, username, seedText = "", opts = {}) {
  if (!text) return text;
  const p = aiHumanProfile(username);
  const mood = opts.mood || "normal";
  const roll = seedHash("humanize:" + username + ":" + seedText) % 100;
  let out = String(text);
  const bn = /[\u0980-\u09FF]/.test(out);
  // Laugh style: keu haha, keu hehe, keu sudhu emoji.
  if (p.laugh !== "haha") out = out.replace(/\bhaha\b/gi, p.laugh).replace(/হাহা/g, p.laugh === "hehe" ? "হিহি" : p.laugh);
  if (!bn && p.slang >= 1 && roll < 85)
    for (const [re, to] of AI_SLANG_ROMAN) out = out.replace(re, to);
  // v81 coherence: dialect/heavy-slang word swap BAD — "koi"->"hode",
  // "valo"->"bala", "korba"->"korbi" type bodol-e mane/register ulta
  // hoye jeto (owner: "ulta palta kotha koy"). Dialect sudhu bio-te.
  if (bn && p.spelling >= 1 && roll < 85)
    for (const [re, to] of AI_SPELL_BN) out = out.replace(re, to);
  // v81: shortcut spelling (tmi/vlo) + letter-repeat-o bad, pora jay na.
  // Emoji habit: nijer rate onujayi — keu kokhono na, keu pray sobsomoy
  // nijer favourite emoji. Rag/mon-kharap mood-e emoji kome jay.
  let rate = p.emojiRate;
  if (mood === "khushi") rate = rate === 0 ? 0.06 : Math.min(0.75, rate + 0.12);
  if (mood === "rag" || mood === "mon-kharap" || mood === "busy") rate *= 0.35;
  const hasEmoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(out);
  // v81: reply-r nijer emoji (rag 😤/lojja) kokhono strip na; random
  // favourite emoji add-o kom + prosno/rag/mon-kharap-e na.
  if (!hasEmoji && roll < Math.min(rate, 0.22) * 100 && !opts.noEmojiAdd &&
      !out.includes("?") && mood !== "rag" && mood !== "mon-kharap" && mood !== "busy")
    out = out.replace(/[.!।]*$/, "") + " " + p.favEmoji;
  // Punctuation habit (question mark kokhono bad na).
  if (!out.includes("?")) {
    if (p.punct === "dots" && roll % 6 === 0 && !hasEmoji) out = out.replace(/[.!।]*$/, "...");
    else if (p.punct === "bang" && mood === "khushi" && roll % 4 === 0) out = out.replace(/[.!।]*$/, "!");
    else if (p.punct === "none") out = out.replace(/[.]$/, "");
  }
  return out.replace(/\s{2,}/g, " ").trim();
}
// Friend request accept-o manusher moto: keu sathe sathe, keu ghonta
// pore, picky/attitude manush din pore. Delay par hole sweep accept
// kore dey (GET /friends + AI activity trigger-e).
function aiAcceptDelayMs(username) {
  const p = aiHumanProfile(username);
  if (p.acceptStyle === "instant") return 0;
  const h = seedHash("accept80:" + username);
  const base = p.acceptStyle === "picky" ? (6 + h % 42) * 3600000
    : (10 + h % 350) * 60000;
  return aiMoodOf(username) === "busy" ? base * 2 : base;
}
// Interleaved boy/girl by index (even=boy, odd=girl) so any even-sized
// rotating subset stays 50/50. Deterministic + lazy: O(1) per profile.

// REAL human Bangladeshi/South Asian photos (v69, owner: "manusher
// chhobi" — cartoon rejected): curated Pexels free portraits, each ID
// HEAD-verified 200 image/jpeg. Hotlink, zero storage; client falls
// back to initials if host unreachable. 49 boy + 51 girl distinct.
const AI_PHOTO_BOY = [28497004, 41339722, 37826941, 9870533, 35260276, 30206701, 28293012, 7938148, 32230046, 28497001, 30747677, 28497008, 34133846, 34090044, 7662035, 33896691, 7189841, 28616290, 34070744, 4307869, 7189839, 15237366, 34190086, 3400560, 31748202, 24022811, 5293367, 17276837, 12780627, 7515590, 12516168, 13815980, 14705680, 20354747, 4066965, 19438559, 37826937, 37826962, 17901258, 36746446, 39122445, 11254503, 8758985, 8453599, 41298732, 7707433, 12882314, 9153666, 16625353];
const AI_PHOTO_GIRL = [32471191, 30703877, 32691490, 41339727, 30703863, 30656951, 34220240, 19168785, 40289927, 26622749, 30703869, 36455756, 7687151, 29162351, 26622750, 30703875, 1580270, 37538346, 13408262, 32038871, 9317099, 32806347, 34557243, 37797064, 35560895, 20516292, 26970918, 1580273, 4383670, 26622747, 32756923, 9578690, 31856233, 32169721, 10490144, 7693907, 11122615, 9039231, 41363780, 41363779, 9762286, 10490142, 16709246, 40290223, 38191695, 36266702, 29104543, 37798732, 31878430, 41293363, 31878426];
function aiAvatarUrl(username, gender, i) {
  const list = gender === "boy" ? AI_PHOTO_BOY : AI_PHOTO_GIRL;
  const id = list[((i % list.length) + list.length) % list.length];
  return `https://images.pexels.com/photos/${id}/pexels-photo-${id}.jpeg?auto=compress&w=300&h=300&fit=crop`;
}
// v68: derive Bangladeshi avatar directly from username at response time.
// Stored avatar_url may be stale (old randomuser/pravatar rows, or a
// refresh that assigned index 0 = boy to everyone whose persona lacked
// "i") and progressive refresh may not have reached a row yet — owner
// reported pics "hoy nai". Username encodes gender + per-gender index
// (ai.<latin> for i<12, ai.<latin><i+1> after), so every AI profile
// shows the correct Bangladeshi-look avatar immediately, no DB wait.
function aiAvatarForUsername(username) {
  const m = /^ai\.([a-z]+?)(\d*)$/.exec(String(username || ""));
  if (!m) return null;
  const latin = m[1], num = m[2] ? parseInt(m[2], 10) : null;
  for (const [gender, firsts] of [["boy", AI_BOY_FIRST], ["girl", AI_GIRL_FIRST]]) {
    const pos = firsts.findIndex(([l]) => l === latin);
    if (pos < 0) continue;
    // i<12 usernames have no number and latin is firsts[i] itself.
    const i = num === null ? pos : num - 1;
    if (i < 0 || i >= 40000) return null;
    return aiAvatarUrl(username, gender, i);
  }
  return null;
}
const avatarUrlFor = (username, isAi, stored) =>
  (isAi ? (aiAvatarForUsername(username) || stored || null) : (stored || null));
function aiProfileAt(index) {
  const gender = index % 2 === 0 ? "boy" : "girl";
  const i = Math.floor(index / 2); // 0..39999 per gender
  const firsts = gender === "boy" ? AI_BOY_FIRST : AI_GIRL_FIRST;
  const lasts = gender === "boy" ? AI_BOY_LAST : AI_GIRL_LAST;
  const [latin, first] = firsts[i % firsts.length];
  let name;
  if (i < 600) { // v55 formula preserved for the original 1200
    name = `${first} ${lasts[(Math.floor(i / firsts.length) + (i % 3)) % lasts.length]}`;
  } else if (i < 20000) { // first 40k preserved exactly: 40x15x15 combos
    const last = lasts[Math.floor(i / firsts.length) % lasts.length];
    const extra = lasts[Math.floor(i / (firsts.length * lasts.length)) % lasts.length];
    name = extra === last ? `${first} ${last}` : `${first} ${extra} ${last}`;
  } else { // new half: extra surname slot => 40x15x15x15 combos, more variety
    const last = lasts[Math.floor(i / firsts.length) % lasts.length];
    const extra = lasts[Math.floor(i / (firsts.length * lasts.length)) % lasts.length];
    const extra2 = lasts[Math.floor(i / (firsts.length * lasts.length * lasts.length)) % lasts.length];
    name = [first, extra2, extra, last].filter((w, k, arr) => k === 0 || w !== arr[k - 1]).join(" ");
  }
  const username = i < 12 ? `ai.${latin}` : `ai.${latin}${i + 1}`;
  const interest = AI_INTERESTS[(i * 5 + (gender === "girl" ? 3 : 0)) % AI_INTERESTS.length];
  const city = AI_CITIES[(i * 7 + (gender === "girl" ? 5 : 0)) % AI_CITIES.length];
  return { index, id: `ai-user-${username.slice(3)}`, username, name, interest, gender, city,
    trait: aiTraitAt(gender, i),
    avatar: aiAvatarUrl(username, gender, i),
    cover: `https://picsum.photos/seed/dnjbook-${username}/960/356` };
}
// Bio-o sobar alada (v80): keu ek line, keu emoji, keu sudhu shohor,
// keu priyo jinish niye lomba. Derived from username — purano row-eo
// response time-e notun bio dekhay, DB rewrite lage na. Bangla script-i
// thake, AI kotha bio-te na (tiny badge-i ache).
function aiHumanBio(username, city, interest) {
  const p = aiHumanProfile(username);
  const [i1, i2] = [interest || p.interests[0], p.interests[1] || p.interests[0]];
  const c = city || "ঢাকা";
  const pool = [
    `${c} থেকে · ${i1} খুব প্রিয়`,
    `${c}র মানুষ, ${i1} আর আড্ডা হইলেই হইলো`,
    `আসসালামু আলাইকুম! ${c} থেকে বলছি`,
    `${i1} ভালোবাসি · ${c}`,
    `${c} · ${i1} · ${i2}`,
    `মন ভালো থাকলেই সব ভালো · ${c}`,
    `${i1} নিয়ে পোস্ট করি মাঝে মাঝে, ${c} থেকে`,
    p.chronotype === "night" ? `রাত জাগা মানুষ · ${c} · ${i1}` : `সকালের মানুষ · ${c} · ${i1}`,
    `${c}র ছেলে/মেয়ে, বন্ধু মানেই আড্ডা`,
    `চা খাই, ${i1} দেখি, ঘুমাই · ${c}`,
    `${{ student: "ছাত্র/ছাত্রী", chakrijibi: "চাকরিজীবী", business: "ব্যবসা করি",
        freelancer: "ফ্রিল্যান্স কাজ করি", teacher: "শিক্ষকতা করি", dokandar: "দোকান চালাই",
        grihini: "সংসার সামলাই", driver: "গাড়ি চালাই", nurse: "নার্সিং করি",
        engineer: "ইঞ্জিনিয়ার" }[p.profession]} · ${c} · ${i1} প্রিয়`,
    p.dialect === "chittagong" ? `চট্টগ্রামের মানুষ · ${i1} বালা লাগে`
      : p.dialect === "sylhet" ? `সিলেটি মানুষ · ${i1} বালা লাগে`
      : p.dialect === "barishal" ? `বরিশালের মানুষ · ${i1} ভালো লাগে`
      : `${c}র মানুষ · ${i1} ভালো লাগে`,
  ];
  let bio = pool[seedHash("bio80:" + username) % pool.length];
  if (p.emojiRate >= 0.35) bio += " " + p.favEmoji;
  return bio;
}
const AI_BIOS = [(a) => aiHumanBio(a.username, a.city, a.interest)];
// Progressive seeding: 80k rows must never land in one request (timeout +
// D1 write burst). v89: background chunk 250 + 60s throttle + daily
// write-budget claim (user insert ~= 5 weighted units with indexes);
// explicit admin chunk 1000. Profiles beyond the seeded range still
// work virtually (profile/friends/followers derived, chat/friend/follow
// materializes that ONE row on demand), so pacing never breaks a
// feature. Once full, cache makes this a no-op with zero queries.
let aiSeedCache = { count: 0, at: 0 };
async function aiSeededCount(env) {
  if (aiSeedCache.count >= AI_TOTAL) return AI_TOTAL;
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE is_ai=1").first();
  aiSeedCache.count = Math.min(AI_TOTAL, (r && r.n) || 0);
  return aiSeedCache.count;
}
const sqlLit = (v) => "'" + String(v).replace(/'/g, "''") + "'";
async function seedAiProfiles(env, { throttle = false, chunk = AI_SEED_CHUNK, force = false } = {}) {
  const t = now();
  if (aiSeedCache.count >= AI_TOTAL) return AI_TOTAL;
  if (throttle && t - aiSeedCache.at < 60000) return aiSeedCache.count;
  aiSeedCache.at = t;
  const seeded = await aiSeededCount(env);
  if (seeded >= AI_TOTAL) return seeded;
  // Quota guard: shrink chunk until it fits today's AI write budget.
  let size = Math.min(chunk, AI_TOTAL - seeded);
  while (size > 0 && !(await aiWriteClaim(env, size * AI_WRITE_COST.user, { force })))
    size = size > 250 ? 250 : size > 100 ? 100 : 0;
  if (!size) return seeded;
  const end = seeded + size;
  const base = Date.UTC(2026, 0, 1);
  const stmts = [];
  for (let i = seeded; i < end; i += 500) {
    const rows = [];
    for (let index = i; index < Math.min(end, i + 500); index++) {
      const a = aiProfileAt(index);
      rows.push(`(${sqlLit(a.id)},${sqlLit(a.username)},${sqlLit(a.username + "@dnjbook.ai")},` +
        `${sqlLit(a.name)},'AI-NO-LOGIN','AI-NO-LOGIN',20000,${sqlLit(AI_BIOS[index % AI_BIOS.length](a))},0,1,` +
        `${sqlLit(a.avatar)},${sqlLit(a.cover)},` +
        `${sqlLit(JSON.stringify({ gender: a.gender, interest: a.interest, city: a.city, trait: a.trait, v: 69, i: index }))},` +
        `${base + index * 60000})`);
    }
    stmts.push(env.DB.prepare(
      `INSERT OR IGNORE INTO users(id,username,email,display_name,password_hash,salt,pw_iterations,bio,is_admin,is_ai,avatar_url,cover_url,ai_persona,created_at) VALUES ${rows.join(",")}`));
  }
  await env.DB.batch(stmts);
  aiSeedCache.count = end;
  return end;
}

// v69 avatar refresh: existing AI rows carry cartoon/old URLs.
// Rewrite avatar_url to the real Pexels human photo URL in
// progressive chunks (persona JSON v<69 = pending), same triggers as seed
// fill, batched UPDATEs, zero storage. Once none pending, cache flag
// makes this a no-op; fresh isolate does one indexed probe.
let aiAvatarCache = { done: true, at: 0 };
async function refreshAiAvatars(env, opts = {}) {
  // v89 ROOT-CAUSE FIX: avatar is derived from username at response
  // time (avatarUrlFor), so stored avatar_url never needs rewriting.
  // The old refresh selected `ai_persona NOT LIKE '%"v":64%'` — i.e.
  // almost EVERY row, starting from the same first chunk — and
  // re-UPDATEd those same 1,000-4,000 users on every trigger forever.
  // That alone could burn the whole 100k/day D1 write quota. No-op now.
  aiAvatarCache.done = true;
  return 0;
}
// Materialize ONE virtual AI profile row on demand (chat / friend /
// follow with a not-yet-seeded AI). One user insert, feature works
// even while bulk seeding is quota-paced.
async function ensureAiUserRow(env, idOrUsername) {
  const key = String(idOrUsername || "");
  const username = key.startsWith("ai-user-") ? "ai." + key.slice(8) : key;
  const idx = aiIndexForUsername(username);
  if (idx === null) return null;
  const a = aiProfileAt(idx);
  const existing = await env.DB.prepare("SELECT * FROM users WHERE id=?").bind(a.id).first();
  if (existing) return existing;
  await aiWriteClaim(env, AI_WRITE_COST.user, { force: true });
  await env.DB.prepare(
    `INSERT OR IGNORE INTO users(id,username,email,display_name,password_hash,salt,pw_iterations,bio,is_admin,is_ai,avatar_url,cover_url,ai_persona,created_at)
     VALUES(?,?,?,?,?,?,?,?,0,1,?,?,?,?)`)
    .bind(a.id, a.username, a.username + "@dnjbook.ai", a.name, "AI-NO-LOGIN", "AI-NO-LOGIN", 20000,
      AI_BIOS[0](a), a.avatar, a.cover,
      JSON.stringify({ gender: a.gender, interest: a.interest, city: a.city, trait: a.trait, v: 69, i: idx }),
      Date.UTC(2026, 0, 1) + idx * 60000).run();
  return env.DB.prepare("SELECT * FROM users WHERE id=?").bind(a.id).first();
}
// Exactly 41,000 AI follow the owner (Shahin Alom) — cap, not all 80k.
// v89: virtual (see ensureAiFollowOwner), no 41k follows rows.
let aiFollowCache = { count: AI_FOLLOW_TOTAL, at: 0, ownerId: null };
async function ensureAiFollowOwner(env, opts = {}) {
  // v89 VIRTUAL: exactly 41,000 AI follow the owner — derived from the
  // first 41,000 deterministic indices, ZERO follows rows written.
  // Profile count + followers list merge this virtual set with real
  // stored followers (stored AI rows from before v89 are deduped out).
  aiFollowCache.count = AI_FOLLOW_TOTAL;
  return AI_FOLLOW_TOTAL;
}
// ---- AI-AI friendships + rotating presence/activity (v73) ----
// Owner: "AI eke oporer friend list-e thakbe, sobai active rakho."
// Friend graph is DETERMINISTIC + VIRTUAL for all 80,000 AI: blocks of
// 200, circulant offsets on a permuted order (stride 73) => every AI has
// exactly 20-50 AI friends (even degree by block), symmetric (if A lists
// B, B lists A), mixed boy/girl, O(degree) to compute, ZERO storage.
// Materializing all ~1.4M edges would eat D1 storage/write quota, so
// only a SAMPLE is written to friendships progressively (first 4,000
// source profiles, chunked triggers, ~70k rows max); friend-list/profile
// responses merge virtual + stored, so every AI shows its full list
// immediately. No notifications are ever created for AI-AI edges.
const AI_FRIEND_MATERIALIZE_SOURCES = 4000;
function aiIndexForUsername(username) {
  const m = /^ai\.([a-z]+?)(\d*)$/.exec(String(username || ""));
  if (!m) return null;
  const latin = m[1], num = m[2] ? parseInt(m[2], 10) : null;
  for (const [gender, firsts] of [["boy", AI_BOY_FIRST], ["girl", AI_GIRL_FIRST]]) {
    const pos = firsts.findIndex(([l]) => l === latin);
    if (pos < 0) continue;
    const i = num === null ? pos : num - 1;
    if (i < 0 || i >= 40000) return null;
    return i * 2 + (gender === "girl" ? 1 : 0);
  }
  return null;
}
function aiFriendDegree(index) {
  const block = Math.floor(index / 200);
  return 2 * (10 + (seedHash("ai-friends-block:" + block) % 16)); // 20..50
}
function aiFriendIndices(index) {
  const blockStart = Math.floor(index / 200) * 200;
  const pos = index - blockStart;
  const p = (pos * 137) % 200; // inverse of stride 73 (mod 200)
  const half = aiFriendDegree(index) / 2;
  const out = [];
  for (let d = 1; d <= half; d++) {
    out.push(blockStart + (((p + d) % 200) * 73) % 200);
    out.push(blockStart + (((p - d + 200) % 200) * 73) % 200);
  }
  return out;
}
// Rotating active subset: 2,000 AI are "active" each hour, a DIFFERENT
// subset every hour (stride permutation rank), full 80k cycle in 40h.
// ~2/3 of the active subset shows online; the rest was seen minutes ago;
// everyone else was seen within the last ~40h. Derived, zero storage.
const AI_ACTIVE_PER_HOUR = 2000;
function aiActiveIndexAt(slot, hourNo) {
  const rank = ((hourNo * AI_ACTIVE_PER_HOUR + slot) % AI_TOTAL + AI_TOTAL) % AI_TOTAL;
  return (rank * 17679) % AI_TOTAL; // inverse of 7919 (mod 80000)
}
function aiPresence(index, t = now()) {
  const hourNo = Math.floor(t / 3600000);
  const rank = (index * 7919) % AI_TOTAL;
  const delta = ((rank - hourNo * AI_ACTIVE_PER_HOUR) % AI_TOTAL + AI_TOTAL) % AI_TOTAL;
  const active = delta < AI_ACTIVE_PER_HOUR;
  const h = seedHash("ai-presence:" + index + ":" + hourNo);
  // v80 human presence: chronotype onujayi ke kokhn online thake —
  // early bird sokale, night owl rate; busy/klanto mood-e kom online,
  // sociable manush beshi khon online. Active rotation (2,000/hour)
  // thakei, tar moddhe online hobar chance sobar alada.
  const a = aiProfileAt(index), p = aiHumanProfile(a.username);
  const dhakaHour = new Date(t + 6 * 3600000).getUTCHours();
  const awake = p.chronotype === "early" ? (dhakaHour >= 5 && dhakaHour <= 22)
    : p.chronotype === "night" ? (dhakaHour >= 11 || dhakaHour <= 3)
    : (dhakaHour >= 7 && dhakaHour <= 23);
  const mood = aiMoodOf(a.username, t, a.trait);
  let onlinePct = awake ? 72 : 22;
  onlinePct += Math.round((p.sociability - 50) / 4);
  if (mood === "busy" || mood === "klanto") onlinePct -= 25;
  if (mood === "khushi") onlinePct += 10;
  const online = active && (h % 100) < Math.max(5, Math.min(92, onlinePct));
  // Session style-o alada: keu ekhn-i active, keu 40 min age check
  // kore gese, lurker-ra onek age.
  const lastSeenAt = online ? t - (h % (p.sociability > 65 ? 45000 : 110000))
    : active ? t - (2 + (h % (p.sociability > 65 ? 25 : 55))) * 60000 - (h % 60000)
    : t - (2 + (h % 38)) * 3600000 - (h % 3600000);
  return { active, online, lastSeenAt };
}
function aiPresenceForUsername(username) {
  const index = aiIndexForUsername(username);
  return index === null ? null : aiPresence(index);
}
function aiPublicProfile(index) {
  const a = aiProfileAt(index), pres = aiPresence(index);
  return { id: a.id, username: a.username, displayName: a.name, bio: aiHumanBio(a.username, a.city, a.interest),
    avatarPhotoId: null, coverPhotoId: null, isAdmin: false, isAi: true,
    avatarUrl: a.avatar, coverUrl: a.cover, createdAt: Date.UTC(2026, 0, 1) + index * 60000,
    online: pres.online, lastSeenAt: pres.lastSeenAt };
}
// Synthesized DB-shaped row for a not-yet-seeded AI (zero writes):
// profile/friends/followers work for all 80,000 from day one.
function aiVirtualUserRow(index) {
  const a = aiProfileAt(index);
  return { id: a.id, username: a.username, email: a.username + "@dnjbook.ai",
    display_name: a.name, bio: aiHumanBio(a.username, a.city, a.interest),
    avatar_photo_id: null, cover_photo_id: null, is_admin: 0, is_ai: 1,
    avatar_url: a.avatar, cover_url: a.cover, last_seen_at: null,
    ai_persona: JSON.stringify({ gender: a.gender, interest: a.interest, city: a.city, trait: a.trait, v: 69, i: index }),
    created_at: Date.UTC(2026, 0, 1) + index * 60000 };
}
async function resolveUserVirtual(env, key) {
  const row = await env.DB.prepare(
    "SELECT * FROM users WHERE id=? OR username = ? COLLATE NOCASE").bind(key, key).first();
  if (row) return row;
  const username = String(key || "").startsWith("ai-user-") ? "ai." + String(key).slice(8) : String(key || "");
  const idx = aiIndexForUsername(username.toLowerCase());
  return idx === null ? null : aiVirtualUserRow(idx);
}
// v89 VIRTUAL social: friend graph, presence and AI-AI follows are
// derived deterministically — ZERO rows written. The old sampled
// materialization wrote ~70k friendship edges + 500 presence UPDATEs
// + 200 AI-AI follows EVERY HOUR per isolate (~16.8k writes/day for
// presence/follows alone) for data the API already derived virtually.
// Stored edges from before v89 still merge into friend lists.
let aiSocialCache = { at: 0, hour: -1, cursor: AI_FRIEND_MATERIALIZE_SOURCES };
async function ensureAiSocial(env, opts = {}) {
  return { friendSources: AI_FRIEND_MATERIALIZE_SOURCES, friendEdgesAttempted: 0,
    activeNow: AI_ACTIVE_PER_HOUR, onlineNow: Math.round(AI_ACTIVE_PER_HOUR * 2 / 3),
    presenceUpdated: 0, aiFollowsAttempted: 0, aiSeeded: aiSeedCache.count,
    virtual: true };
}
// Virtual AI following/followers: AI follows owner (first 41k indices)
// + a deterministic subset of its AI friends; followers are the mirror
// subset. Counts/lists merge with stored real rows at read time.
function aiVirtualFollowingIndices(index) {
  const friends = aiFriendIndices(index);
  return friends.filter((_, k) => k % 2 === 0);
}
function aiVirtualFollowerIndices(index) {
  const friends = aiFriendIndices(index);
  return friends.filter((_, k) => k % 2 === 1);
}
// Dhaka (UTC+6, no DST) calendar day key + start instant.
function dhakaDay(t = now()) {
  const d = new Date(t + 6 * 3600000);
  const key = d.toISOString().slice(0, 10);
  return { key, start: Date.parse(key + "T00:00:00Z") - 6 * 3600000 };
}
// v88 HUMAN AUDIT: ager post pool motivational-poster style chilo
// ("porisrom kokhono britha jay na") — manush FB-te emon post dey na.
// Ekhon mundane FB post: cha, jam, ghum, bazar-er dam, bristi,
// adda, cricket, klanto, khichuri — short, majhe majhe Roman Bangla,
// majhe majhe prosno, emoji sob post-e na.
const AI_POSTS_BN = [
  "চা না খাইলে মাথা ধরে, এইটা আমার সমস্যা ☕",
  "জ্যামে বসে আছি আধা ঘণ্টা, ঢাকার জ্যাম আর ভালো লাগে না",
  "আজকে ঘুমটা সেই হইছে, মন ফ্রেশ",
  "বাজারে গিয়া দেখি সবকিছুর দাম বাড়ছে, পেরা",
  "বৃষ্টি পড়তেছে, খিচুড়ি হইলে জমতো 🌧️",
  "বন্ধুদের আড্ডা মানেই চা আর গল্প, আর কিছু লাগে না",
  "{city}র আবহাওয়াটা আজকে সেই",
  "অফিস থেকে আইসা শুইয়া পড়ছি, ক্লান্ত পুরা",
  "আম্মুর হাতের রান্না খাইলে বুঝা যায় বাসা কী জিনিস",
  "ফোনের চার্জ শেষ হইলেই বুঝা যায় কে আসল বন্ধু 🤣",
  "কালকে থেকে সকালে উঠবো, এই কথা প্রতিদিনই বলি",
  "{interest} দেখলেই মন ভালো হইয়া যায়",
  "আজকে চা খাইছি তিন কাপ, তবু ঘুম আসতেছে",
  "গ্রামের বাড়ি যাইতে মন চায়, শহরে আর ভালো লাগে না",
  "ক্রিকেট খেলা থাকলে বাসায় টিভির সামনে সবাই",
  "বিরিয়ানি খাইতে মন চাইতেছে, কে খাওয়াবা বলো 😋",
  "রাত জাগা অভ্যাসটা ছাড়তে পারলাম না",
  "আজকে আকাশটা দেখছো? সেই সুন্দর",
  "কাজের চাপে দিন শেষ, তবু আলহামদুলিল্লাহ",
  "পুরানো গান শুনলে আগের দিনের কথা মনে পড়ে",
  "চা খাবা নাকি কফি? আমি চা টিম, তোমরা কোনটা",
  "আজকে জ্যামে আটকে ছিলাম, মাথা গরম পুরা",
  "ঘুম থেকে উঠতে ইচ্ছা করে না সকালে 🤣",
  "বাসায় আড্ডা হইলে চা লাগবেই, নাইলে আড্ডা জমে না",
  "বৃষ্টি পড়তেছে, খিচুড়ি খাইতে মন চায়",
  "কালকে থেকে ডায়েট, আজকে বিরিয়ানি চলবে 😋",
  "{interest} নিয়ে আড্ডা হইলে সময় বুঝা যায় না",
  "ফোন ঘাটতে ঘাটতে রাত শেষ, ঘুম নাই",
  "আজকে মনটা ভালো, কারণ জানি না",
  "বাজারের দাম শুনে মাথা ঘুরে গেলো",
];
const AI_POSTS_MOOD_BN = {
  khushi: ["আজ মনটা ভালো, আলহামদুলিল্লাহ", "খুশি খুশি লাগতেছে আজকে, কারণ জানি না", "আজকে দিনটা ভালো গেলো, আলহামদুলিল্লাহ"],
  klanto: ["ক্লান্ত লাগতেছে, ঘুম দরকার", "আজকে আর পারতেছি না, শুইয়া পড়ি", "ক্লান্ত পুরা, চা খাইয়া ঘুমাই"],
  "mon-kharap": ["মনটা আজকে একটু খারাপ, দোয়া কইরো", "কিছু দিন এমনই যায়", "মন ভালো নাই আজকে, চুপচাপ থাকি"],
  busy: ["আজকে খুব ব্যস্ত, পরে কথা হবে", "কাজের চাপে ফোন ধরতে পারি নাই, সরি", "ব্যস্ত ছিলাম সারাদিন, এখন ফ্রি"],
  rag: ["মাথা গরম আজকে, চুপ থাকাই ভালো", "রাগ উঠলে চা খাই, ঠান্ডা হই"],
};
function aiDailyPost(a, dayKey) {
  const h = seedHash(dayKey + ":" + a.username);
  const p = aiHumanProfile(a.username);
  const mood = aiMoodOf(a.username, Date.parse(dayKey + "T06:00:00Z"), a.trait);
  let pool = AI_POSTS_BN;
  if (AI_POSTS_MOOD_BN[mood] && h % 2 === 0) pool = AI_POSTS_MOOD_BN[mood];
  let text = pool[pickBySeed(pool.map((_, i) => i), dayKey + ":post:" + a.username)]
    .replace("{interest}", a.interest).replace("{city}", a.city);
  // v88: short style-e fragment cut na, question style-e jora prosno
  // na — pool-ei short/prosno post ache, manush jemon post dey.
  text = aiHumanize(text, a.username, dayKey + ":post", { mood });
  const withPhoto = p.postStyle === "photo" ? h % 3 === 0 : h % 6 === 0;
  return { text, photoUrl: withPhoto ? `https://picsum.photos/seed/dnj-${a.username}-${dayKey}/720/720` : null };
}
// Rotating subset: 100 of 80,000 AI profiles post each Dhaka day (50 boy /
// 50 girl), drawn hourly from the active subset, idempotent deterministic ids.
// Authors are drawn only from the already-seeded index range (FK-safe
// while progressive seeding is still filling).
let aiDailyCache = { day: "", total: 0, at: 0 };
async function ensureAiDailyPosts(env, opts = {}) {
  const { key, start } = dhakaDay();
  // v73 hourly rotation: throttled (feed) triggers only create the share
  // due by this Dhaka hour, authored by THIS hour's active subset — a
  // different set of AI is visibly active every hour, still 100/day total
  // (50 boy / 50 girl). Explicit /api/ai/daily creates the full day.
  const dhakaHour = new Date(now() + 6 * 3600000).getUTCHours();
  const due = opts.throttle ? Math.min(AI_DAILY_POSTS, Math.ceil((dhakaHour + 1) * AI_DAILY_POSTS / 24)) : AI_DAILY_POSTS;
  if (opts.throttle && aiDailyCache.day === key && aiDailyCache.total >= due &&
      now() - aiDailyCache.at < 600000)
    return { day: key, created: 0, total: aiDailyCache.total, aiSeeded: aiSeedCache.count, throttled: true };
  const seeded = await seedAiProfiles(env, { ...opts, chunk: opts.force ? AI_SEED_CHUNK : 250 });
  const done = await env.DB.prepare("SELECT COUNT(*) AS n FROM posts WHERE ai_day=?").bind(key).first();
  if (done && done.n >= due) {
    aiDailyCache = { day: key, total: done.n, at: now() };
    return { day: key, created: 0, total: done.n, aiSeeded: seeded };
  }
  // Stable author pool (first 4,000 = first seed chunk): subset must not
  // change as progressive seeding grows, or hourly + explicit triggers
  // would create >100 posts/day with different authors.
  const pool = Math.max(AI_DAILY_POSTS, Math.min(4000, seeded - (seeded % 2)));
  const dayNo = Math.floor(start / 86400000);
  const subset = Array.from({ length: AI_DAILY_POSTS }, (_, i) => {
    const slotHour = Math.floor(i * 24 / AI_DAILY_POSTS);
    const hourNo = Math.floor((start + slotHour * 3600000) / 3600000);
    let index = aiActiveIndexAt((i * 37 + dayNo * 13) % AI_ACTIVE_PER_HOUR, hourNo) % pool;
    if (index % 2 !== i % 2) index = (index + 1) % pool; // exact 50/50
    return aiProfileAt(index);
  });
  const t = now();
  const missing = Math.max(0, due - (done ? done.n : 0));
  if (!(await aiWriteClaim(env, missing * AI_WRITE_COST.post, { force: !!opts.force })))
    return { day: key, created: 0, total: done ? done.n : 0, aiSeeded: seeded, quota: true };
  const stmts = subset.slice(done ? done.n : 0, due).map((a, i) => {
    const post = aiDailyPost(a, key);
    // v80: post-er somoy-o manusher moto — early bird sokale, night
    // owl rate, sobar minute/second jitter alada (uniform slot na).
    const hp = aiHumanProfile(a.username);
    const baseHour = hp.chronotype === "early" ? 5 + (seedHash(a.username + key) % 5)
      : hp.chronotype === "night" ? 19 + (seedHash(a.username + key) % 5)
      : 8 + (seedHash(a.username + key) % 13);
    const slot = start + baseHour * 3600000 +
      (seedHash("slot:" + a.username + ":" + key) % 3600) * 1000;
    const created = Math.min(slot, t - (AI_DAILY_POSTS - i) * 1000);
    return env.DB.prepare(
      `INSERT OR IGNORE INTO posts(id,user_id,body,photo_id,photo_url,created_at,ai_day)
       VALUES(?,?,?,NULL,?,?,?)`)
      .bind(`ai-post-${a.username}-${key}`, a.id, post.text, post.photoUrl, created, key);
  });
  await env.DB.batch(stmts);
  const after = await env.DB.prepare("SELECT COUNT(*) AS n FROM posts WHERE ai_day=?").bind(key).first();
  aiDailyCache = { day: key, total: after ? after.n : 0, at: now() };
  return { day: key, created: Math.max(0, (after ? after.n : 0) - (done ? done.n : 0)), total: after ? after.n : 0, aiSeeded: seeded };
}
// ---- AI activity: AI profiles like/comment each other + real users ----
// Human-like timing: a deterministic schedule per post (seeded by post id)
// spreads reactions/comments over ~24h — a few in the first hour, more by
// 6h, the rest by 24h. Each run only adds what is DUE by now, stamped at
// its scheduled time (never all at once, never in the future). Idempotent:
// reactions PK (post_id,user_id), deterministic comment/notification ids
// with INSERT OR IGNORE, pre-checked so reruns add/notify nothing twice.
// Engagement flood caps: real post (incl. owner/admin) 80-200 AI
// reactions / 20-40 AI comments; AI post 30-80 reactions / 10-20
// comments, all spread over ~24h. Comments are logical/specific (v61:
// post analysis + slot-filled templates, unique per post). Per-run budget + per-post
// per-run caps keep each activity run bounded (catch-up fills over
// successive feed loads). Notifications: no rows to AI authors; real
// authors get at most 10 reaction + 5 comment notification rows per post
// (first ones) — engagement counts flood, notification list does not.
// AI comments (v76 Facebook-type): analyse the actual post first — concrete
// details (Bangla + Roman Bangla), topic, sentiment, question/choice,
// photo — then build a spoken-Bangla reply that references those details.
// Combinatorial openers/modes/closers + slot-filled topic templates mean
// comments on the same post vary in length and angle instead of repeating
// a small generic pool. Persona city/interest is used only when relevant.
const AI_COMMENT_VERSION = "v88"; // v88: human audit — detail-template comment bad, FB pool/logical detail (replace v83)
const AI_DETAIL_RULES = [
  ["rain", "বৃষ্টি", "weather", /বৃষ্টি|brishti|rain/],
  ["sky", "আকাশ", "weather", /আকাশ|akash|sky/],
  ["heat", "গরম", "weather", /গরম|gorom|heat/],
  ["cold", "শীত", "weather", /শীত|ঠান্ডা|shit|thanda|winter|cold/],
  ["traffic", "জ্যাম", "life", /জ্যাম|\bjam\b|traffic/],
  ["home", "বাসা", "life", /বাসায়|বাসা|basha|\bhome\b/],
  ["office", "অফিস", "work", /অফিস|office/],
  ["website", "ওয়েবসাইট", "tech", /ওয়েবসাইট|website/],
  ["client", "ক্লায়েন্ট", "work", /ক্লায়েন্ট|client/],
  ["business", "ব্যবসা", "work", /ব্যবসা|business/],
  ["job", "চাকরি", "work", /চাকরি|chakri|\bjob\b/],
  ["work", "কাজ", "work", /কাজ|\bkaj\b|\bwork\b/],
  ["coding", "কোডিং", "tech", /কোডিং|কোড|coding|programming|\bcode\b/],
  ["app", "অ্যাপ", "tech", /অ্যাপ|\bapp\b|application/],
  ["invention", "উদ্ভাবন", "tech", /উদ্ভাবন|আবিষ্কার|invention|invented|prototype/],
  ["phone", "ফোন", "tech", /ফোন|phone|mobile/],
  ["money", "টাকা", "money", /টাকা|taka|money/],
  ["exam", "পরীক্ষা", "study", /পরীক্ষা|porikkha|exam/],
  ["study", "পড়াশোনা", "study", /পড়াশোনা|porashona|study|পড়া/],
  ["school", "স্কুল", "study", /স্কুল|school/],
  ["college", "কলেজ", "study", /কলেজ|college/],
  ["university", "বিশ্ববিদ্যালয়", "study", /বিশ্ববিদ্যালয়|university|varsity/],
  ["sick", "অসুস্থতা", "health", /অসুস্থ|osustho|sick|জ্বর|fever/],
  ["health", "শরীর", "health", /শরীর|shorir|health/],
  ["doctor", "ডাক্তার", "health", /ডাক্তার|doctor/],
  ["mother", "মায়ের হাতের রান্না", "family", /মায়ের হাত|মায়ের রান্না|mother'?s cooking/],
  ["mother2", "মা", "family", /(^|[\s,])মা([\s,।]|য়ের|কে|র\b)|mother|\bma\b/],
  ["father", "বাবা", "family", /বাবা|father|\bbaba\b/],
  ["family", "পরিবার", "family", /পরিবার|poribar|family/],
  ["friend", "বন্ধু", "family", /বন্ধু|bondhu|friend/],
  ["khichuri", "খিচুড়ি", "food", /খিচুড়ি|khichuri/],
  ["biryani", "বিরিয়ানি", "food", /বিরিয়ানি|biryani|biriyani/],
  ["fuchka", "ফুচকা", "food", /ফুচকা|fuchka/],
  ["cha", "চা", "food", /(^|[\s,])চা([\s,।]|য়ের|টা|খা)|\bcha\b|\btea\b/],
  ["coffee", "কফি", "food", /কফি|coffee/],
  ["cooking", "রান্না", "food", /রান্না|ranna|cooking|recipe/],
  ["food", "খাবার", "food", /খাবার|khabar|food|খাওয়া|khawa/],
  ["travel", "ঘুরতে যাওয়া", "travel", /ঘুরতে|ঘোরা|ভ্রমণ|ghurte|travel|trip|tour/],
  ["village", "গ্রাম", "travel", /গ্রাম|gram|village/],
  ["river", "নদী", "travel", /নদী|nodi|river/],
  ["sea", "সমুদ্র", "travel", /সমুদ্র|somudro|sea|beach|সৈকত/],
  ["cricket", "ক্রিকেট", "sport", /ক্রিকেট|cricket/],
  ["football", "ফুটবল", "sport", /ফুটবল|football/],
  ["match", "ম্যাচ", "sport", /ম্যাচ|\bmatch\b|খেলা(টা|য়|তে|র)?(\s|,|।|$)|\bkhela\b/],
  ["song", "গান", "culture", /গান|gaan|song|music/],
  ["book", "বই", "culture", /বই|\bboi\b|book/],
  ["movie", "সিনেমা", "culture", /সিনেমা|cinema|movie|film/],
  ["photo", "ছবি", "photo", /ছবি|chobi|photo|picture/],
  ["morning", "সকাল", "time", /সকাল|sokal|morning/],
  ["night", "রাত", "time", /রাত|raat|night/],
  ["sleep", "ঘুম", "time", /ঘুম|ghum|sleep/],
  ["tired", "ক্লান্তি", "emotion", /ক্লান্ত|klanto|tired/],
  ["sad", "মন খারাপ", "emotion", /মন খারাপ|mon kharap|কষ্ট|দুঃখ|kosto|\bsad\b/],
  ["happy", "খুশি", "emotion", /খুশি|khushi|আনন্দ|happy/],
  ["success", "সফলতা", "success", /সফল|sofol|success|অর্জন|পেরেছি|জিতেছি|win/],
  ["patience", "ধৈর্য", "success", /ধৈর্য|dhoirjo|পরিশ্রম|porisrom/],
  ["funny", "হাসির ঘটনা", "emotion", /হাসি|hasi|funny|মজার ঘটনা/],
  ["garden", "বাগান", "life", /বাগান|bagan|garden/],
  ["market", "বাজার", "life", /((^|[\s,])বাজার(ে|র)?(\s|,|।|$))|(?<!cox |কক্স)\bbazar\b|\bmarket\b/],
  ["nature", "প্রকৃতি", "travel", /প্রকৃতি|prokriti|nature|গাছ|ফুল/],
];
const AI_PLACE_RULES = [
  ["ঢাকা", /ঢাকা|dhaka/], ["চট্টগ্রাম", /চট্টগ্রাম|chattogram|chittagong/],
  ["খুলনা", /খুলনা|khulna/], ["সিলেট", /সিলেট|sylhet/], ["রাজশাহী", /রাজশাহী|rajshahi/],
  ["বরিশাল", /বরিশাল|barishal/], ["কুমিল্লা", /কুমিল্লা|cumilla|comilla/],
  ["কক্সবাজার", /কক্সবাজার|cox/], ["সাজেক", /সাজেক|sajek/], ["বান্দরবান", /বান্দরবান|bandarban/],
  ["গাজীপুর", /গাজীপুর|gazipur/], ["নারায়ণগঞ্জ", /নারায়ণগঞ্জ|narayanganj/],
  ["ময়মনসিংহ", /ময়মনসিংহ|mymensingh/], ["রংপুর", /রংপুর|rangpur/],
];
const bnDigits = (s) => String(s).replace(/\d/g, (d) => "০১২৩৪৫৬৭৮৯"[+d]);
// "Hello world" mane programming/new invention related post — owner
// clarification. Also code/programming/app/website/invention posts get
// tech comments, not generic adda comments.
function aiTechPost(body) {
  const lower = String(body || "").toLowerCase();
  const helloWorld = /\bhello[\s,!.]*world\b|হ্যালো\s*ওয়ার্ল্ড/.test(lower);
  const invention = /উদ্ভাবন|আবিষ্কার|\binvention\b|\binvented\b|\bprototype\b|notun kichu banai|নতুন কিছু বানাই/.test(lower);
  const app = /অ্যাপ|\bapp\b|\bapplication\b/.test(lower);
  const website = /ওয়েবসাইট|ওয়েবসাইট|\bwebsite\b|\bweb\s*site\b/.test(lower);
  const code = /কোডিং|কোড|প্রোগ্রামিং|সফটওয়্যার|ডেভেলপার|বাগ|\bcoding\b|\bprogramming\b|\bcode\b|\bsoftware\b|\bdeveloper\b|\bbug\b|\bjavascript\b|\bpython\b|\bgithub\b|\bapi\b|\bserver\b|\bdatabase\b|\bdeploy(?:ed|ment)?\b/.test(lower);
  const launch = /লঞ্চ|\blaunch(?:ed|ing)?\b/.test(lower);
  if (!(helloWorld || invention || app || website || code || launch)) return null;
  const kind = helloWorld ? "hello" : invention ? "invention" : app ? "app" : website ? "website" : "code";
  const nouns = {
    hello: ["project", "প্রজেক্ট"], invention: ["invention", "উদ্ভাবন"],
    app: ["app", "অ্যাপ"], website: ["website", "ওয়েবসাইট"], code: ["code", "কোড"],
  }[kind];
  return { kind, helloWorld, nounRoman: nouns[0], nounBn: nouns[1] };
}
function aiPostAnalysis(post) {
  const body = String(post.body || "").trim();
  const lower = body.toLowerCase();
  const found = [];
  for (const [key, label, topic, re] of AI_DETAIL_RULES) {
    const m = re.exec(lower);
    if (m) found.push({ key, label, topic, at: m.index });
  }
  for (const [label, re] of AI_PLACE_RULES) {
    const m = re.exec(lower);
    if (m) found.push({ key: "place:" + label, label, topic: "travel", at: m.index, place: true });
  }
  const num = /(\d+)\s*(ঘণ্টা|মিনিট|দিন|টাকা|কিলোমিটার|কিমি|hours?|minutes?|days?)/.exec(lower);
  if (num) {
    const unit = { hour: "ঘণ্টা", hours: "ঘণ্টা", minute: "মিনিট", minutes: "মিনিট", day: "দিন", days: "দিন" }[num[2]] || num[2];
    found.push({ key: "number", label: `${bnDigits(num[1])} ${unit}`, topic: "life", at: num.index });
  }
  found.sort((a, b) => a.at - b.at);
  const details = [...new Map(found.map((d) => [d.label, d])).values()];
  // Mother's cooking already covers plain "মা" — drop the duplicate detail.
  const deduped = details.filter((d) => !(d.key === "mother2" && details.some((x) => x.key === "mother")));
  const sentiment =
    /মন খারাপ|mon kharap|কষ্ট|দুঃখ|kosto|\bsad\b|কান্না/.test(lower) ? "sad" :
    /সফল|sofol|success|অর্জন|পেরেছি|জিতেছি|অভিনন্দন/.test(lower) ? "success" :
    /হাসি|hasi|funny|😂|🤣/.test(lower) ? "funny" :
    /খুশি|khushi|আনন্দ|happy|ভালো লাগ|মন ভালো/.test(lower) ? "happy" : "neutral";
  const isQuestion = /\?|নাকি|\bnaki\b|কোনটা|কোথায়|কেমন|কেন|কবে|কীভাবে|konta|kothay|keno|kemon/.test(lower);
  const opinion = /মনে হয়|উচিত|সেরা|দরকার|ভালো|খারাপ|should|\bbest\b/.test(lower);
  const clauses = body.split(/[।.!?\n]/).map((s) => s.replace(/[#@][^\s]+/g, "").replace(/\s+/g, " ").trim())
    .filter((s) => /[\u0980-\u09FF]/.test(s) && s.length >= 10 && s.length <= 52 && !/[A-Za-z]{3,}/.test(s));
  const clause = clauses.sort((a, b) => b.length - a.length)[0] || "";
  const hasPhoto = !!(post.photo_id || post.photo_url);
  const topic = deduped[0]?.topic || (sentiment === "success" ? "success" :
    sentiment === "sad" || sentiment === "happy" || sentiment === "funny" ? "emotion" :
    hasPhoto ? "photo" : "life");
  return { body, details: deduped, sentiment, isQuestion, opinion, clause, hasPhoto, topic,
    tech: aiTechPost(body),
    choices: isQuestion && deduped.length >= 2 ? deduped.slice(0, 2) : null };
}
// Human short comments (v75): owner style — short Roman Bangla / short
// Bangla, direct reaction to what the post actually says. No formal
// sajano sentence, no generic template talk. Emoji majhe majhe (~25%).
const AI_DETAIL_ROMAN = {
  rain: "brishti", sky: "akash", heat: "gorom", cold: "shit", traffic: "jam",
  home: "basha", office: "office", website: "website", client: "client",
  business: "business", job: "chakri", work: "kaj", coding: "coding", app: "app", invention: "invention",
  phone: "phone", money: "taka", exam: "porikkha", study: "porashona",
  school: "school", college: "college", university: "varsity", sick: "osustho",
  health: "shorir", doctor: "doctor", mother: "mayer ranna", mother2: "ma",
  father: "baba", family: "poribar", friend: "bondhu", khichuri: "khichuri",
  biryani: "biryani", fuchka: "fuchka", cha: "cha", coffee: "coffee",
  cooking: "ranna", food: "khabar", travel: "ghura", village: "gram",
  river: "nodi", sea: "shomudro", cricket: "cricket", football: "football",
  match: "match", song: "gan", book: "boi", movie: "cinema", photo: "chobi",
  morning: "sokal", night: "rat", sleep: "ghum", tired: "klanto",
  sad: "mon kharap", happy: "khushi", success: "sofolota", patience: "dhoirjo",
  funny: "hasir ghotona", garden: "bagan", market: "bazar", nature: "prokriti",
};
function aiCommentLang(post) {
  return /[\u0980-\u09FF]/.test(post.body || "") ? "bn" : "roman";
}
function aiDetailWord(detail, lang, post) {
  if (!detail) return lang === "bn" ? (post.photo_id || post.photo_url ? "ছবি" : "কথা") : (post.photo_id || post.photo_url ? "chobi" : "kotha");
  if (lang === "bn") return detail.label;
  if (detail.place) return (AI_CITY_ROMAN[detail.label] || detail.label.toLowerCase());
  if (detail.key === "number") return detail.label.replace(/[০-৯]/g, (c) => "০১২৩৪৫৬৭৮৯".indexOf(c))
    .replace("ঘণ্টা", "ghonta").replace("মিনিট", "minit").replace("দিন", "din").replace("টাকা", "taka");
  return AI_DETAIL_ROMAN[detail.key] || detail.label;
}

// PERMANENT RULE (owner, 2026-12-19): future-eo ei rule cholbe — kun
// post-e Facebook-e jei dhoroner comment pore, sei dhoroner comment.
// Every future post is classified by type first, then comments come from
// that type's real Bangladeshi Facebook pattern (short, tag-like, emoji,
// mashallah/joss/treat-koi where Facebook-e pore). Never generic formal
// template comments. Question-comment + reply distribution preserved.
function aiPostType(post, a) {
  const b = String(post.body || "").toLowerCase();
  const has = (re) => re.test(b);
  if (has(/জন্মদিন|birthday|jonmodin|শুভ জন্মদিন|happy birthday/)) return "birthday";
  if (has(/চাকরি পেলাম|চাকরি পাইছি|নতুন চাকরি|job (pailam|paisi)|chakri (pailam|paisi)|notun chakri|new job|promotion|প্রমোশন|পাশ করলাম|pass korsi|result|রেজাল্ট|সফল|success|অভিনন্দন|জিতলাম|jitlam/)) return "success";
  if (has(/আলহামদুলিল্লাহ|ইনশাআল্লাহ|মাশাআল্লাহ|আল্লাহ|নামাজ|রোজা|ঈদ|জুমা|দোয়া|alhamdulillah|inshallah|mashallah|namaz|roza|\beid\b|jummah|dua/)) return "religious";
  if (has(/ক্রিকেট|cricket|বাংলাদেশ দল|tigers|wicket|উইকেট|century|সেঞ্চুরি/)) return "cricket";
  if (a.tech) return "tech";
  if (has(/ভিডিও|video|reel|রিল|clip/)) return "video";
  if (has(/মিম|meme|হাহা|haha|😂|🤣|funny|মজার|হাসির/)) return "funny";
  if (has(/মন খারাপ|কষ্ট|দুঃখ|কান্না|ভেঙে গেছে|হারিয়ে|mon kharap|kosto|\bsad\b|miss kori|মিস করি/)) return "sad";
  if (has(/চাকরি পেলাম|নতুন চাকরি|job pailam|chakri pailam|new job|promotion|প্রমোশন|সফল|success|পাশ করলাম|result|রেজাল্ট|অভিনন্দন|achieved|জিতলাম/)) return "success";
  if (has(/ভালোবাসা|প্রেম|বউ|স্বামী|girlfriend|boyfriend|\bbf\b|\bgf\b|anniversary|বিয়ে|biye|relationship|couple/)) return "relationship";
  if (has(/খিচুড়ি|বিরিয়ানি|ফুচকা|খাবার|রান্না|খাওয়া|চা|কফি|khichuri|biryani|fuchka|khabar|ranna|\bcha\b|coffee|restaurant|treat/)) return "food";
  if (has(/ঘুরতে|ভ্রমণ|কক্সবাজার|সাজেক|বান্দরবান|সিলেট|সমুদ্র|নদী|গ্রাম|ghurte|travel|trip|tour|cox|sajek|beach/)) return "travel";
  if (has(/বৃষ্টি|আকাশ|প্রকৃতি|ফুল|গাছ|সূর্যাস্ত|brishti|rain|akash|nature|sunset/)) return "nature";
  if (has(/মা|বাবা|পরিবার|ভাই|বোন|ছেলে|মেয়ে|family|poribar|\bma\b|baba/)) return "family";
  if (has(/ধৈর্য|পরিশ্রম|হাল ছেড়ো না|স্বপ্ন|motivation|inspiration|dhoirjo|porisrom|shopno|never give up/)) return "motivational";
  if (has(/খবর|news|সরকার|দাম বেড়ে|উচিত|মনে হয়|opinion|should|bazar|বাজার/)) return "news";
  if (a.isQuestion) return "question";
  if (a.hasPhoto || has(/সেলফি|selfie|ছবি|chobi|photo|profile pic/)) return "photo";
  return "default";
}
// Facebook BD comment patterns per post type: [roman, bangla, romanQ, banglaQ]
const AI_FB_COMMENTS = {
  photo: [["mashallah, chobita joss hoise 😍","joss lagtese vai 🔥","hero hero vibe","chobita kothay tula?","sundor hoise onek","profile pic banaiya felo","camera ta valo mone hoy","look ta sei hoise"],
          ["মাশাআল্লাহ, ছবিটা জোস হইছে 😍","জোস লাগতেছে ভাই 🔥","ছবিটা কোথায় তোলা?","সুন্দর হইছে অনেক","প্রোফাইল পিক বানাইয়া ফেলো","লুকটা সেই হইছে"],
          ["chobita kothay tula?","kobe tula eta?","camera konta?","edit korsila naki natural?"],
          ["ছবিটা কোথায় তোলা?","কবে তোলা এটা?","ক্যামেরা কোনটা?"]],
  food: [["vai treat koi? 😋","dekhei khida peye gelo","amake rekhe khaila?","joss lagtese khabar ta","ekdin khawaba naki?","recipe ta dio to","pet vore gelo dekhei","cha ta sei mone hoy"],
         ["ভাই ট্রিট কই? 😋","দেখেই খিদা পেয়ে গেল","আমাকে রেখে খাইলা?","একদিন খাওয়াবা নাকি?","রেসিপিটা দিও তো"],
         ["kothay khaila eta?","dam kemon porlo?","bashay banano naki hotel er?","treat kobe diba?"],
         ["কোথায় খাইলা এটা?","বাসায় বানানো নাকি হোটেলের?","ট্রিট কবে দিবা?"]],
  travel: [["mashallah jaigata sundor","amake niye gela na? 😄","ghurte giye moja paiso mone hoy, jaigata joss","joss trip hoise, jaigata sei","jaigata kothay vai?","abar ghurte jaba naki?","jaigar chobigula sei hoise","ekdin amrao jabo inshallah"],
           ["মাশাআল্লাহ জায়গাটা সুন্দর","আমাকে নিয়ে গেলা না? 😄","জায়গাটা কোথায় ভাই?","আবার যাবা নাকি?","একদিন আমরাও যাবো ইনশাআল্লাহ"],
           ["jaigata kothay?","koydin chila?","khoroch kemon porlo?","kar sathe gela?"],
           ["জায়গাটা কোথায়?","কয়দিন ছিলা?","খরচ কেমন পড়লো?"]],
  funny: [["haha sei hoise 😂","haste haste sesh 🤣","eta ki chilo vai 😂","meme ta joss","bondhu ke tag dite hobe","haha thik bolsila","pet betha hoye gelo hese","aro emon dio"],
          ["হাহা সেই হইছে 😂","হাসতে হাসতে শেষ 🤣","মিমটা জোস","বন্ধুকে ট্যাগ দিতে হবে","আরো এমন দিও"],
          ["eta koi paiso? 😂","aro ache naki emon?","kar kotha mone porlo?"],
          ["এটা কই পাইছো? 😂","আরো আছে নাকি এমন?"]],
  sad: [["ki hoise vai?","mon kharap koiro na","allah vorosha, thik hoye jabe","kosto ta bujhi, allah vorosha","dhoirjo rakho vai","pashe achi, mon kharap koiro na","inshallah valo din asbe","tension nio na, thik hoye jabe"],
        ["কী হইছে ভাই?","মন খারাপ কইরো না","আল্লাহ ভরসা, ঠিক হয়ে যাবে","ধৈর্য রাখো ভাই","ইনশাআল্লাহ ভালো দিন আসবে"],
        ["ki hoise bolo to?","ekhn kemon acho?","kisu lagle bolo?"],
        ["কী হইছে বলো তো?","এখন কেমন আছো?"]],
  success: [["congrats vai 🎉","mashallah, treat koi?","kosto ta kaj e lagse","proud of you vai","misty khawaba kobe?","alhamdulillah, aro egiye jao","joss khobor","party hobe naki?"],
            ["অভিনন্দন ভাই 🎉","মাশাআল্লাহ, ট্রিট কই?","কষ্টটা কাজে লাগছে","মিষ্টি খাওয়াবা কবে?","আলহামদুলিল্লাহ, আরো এগিয়ে যাও"],
            ["treat kobe diba?","kobe join korba?","party koi hobe?","khobor ta kobe paiso?"],
            ["ট্রিট কবে দিবা?","পার্টি কই হবে?"]],
  birthday: [["happy birthday vai 🎂","shuvo jonmodin, treat koi?","many many happy returns","cake koi vai? 😄","allah nek hayat dik","party hobe naki ajke?","jonmodin mubarak"],
             ["শুভ জন্মদিন ভাই 🎂","শুভ জন্মদিন, ট্রিট কই?","কেক কই ভাই? 😄","আল্লাহ নেক হায়াত দিক","পার্টি হবে নাকি আজকে?"],
             ["cake koi?","party kothay hobe?","treat kobe?"],
             ["কেক কই?","পার্টি কোথায় হবে?"]],
  relationship: [["mashallah, juti ta sundor","allah tomader valo rakhuk","joss couple","biye kobe khabo? 😄","sukhe thako dujone","chobita sei hoise"],
                 ["মাশাআল্লাহ, জুটিটা সুন্দর","আল্লাহ তোমাদের ভালো রাখুক","বিয়ে কবে খাবো? 😄","সুখে থাকো দুজনে"],
                 ["biye kobe?","koy bosor hoilo?","treat koi?"],
                 ["বিয়ে কবে?","কয় বছর হইলো?"]],
  religious: [["alhamdulillah","mashallah","allah kobul koruk, amin","subhanallah","inshallah","allah sobaike hedayet dik","amin"],
              ["আলহামদুলিল্লাহ","মাশাআল্লাহ","আল্লাহ কবুল করুক, আমিন","সুবহানাল্লাহ","ইনশাআল্লাহ","আমিন"],
              ["doa koiro amar jonno?","amin bolbo to?"],
              ["দোয়া কইরো আমার জন্য?"]],
  cricket: [["bangladesh jitlei moja","khela ta sei chilo","ajke jitbe inshallah","tigers ra joss khelse","last over e tension chilo","abar harlo naki?","next match kobe?"],
            ["বাংলাদেশ জিতলেই মজা","খেলাটা সেই ছিল","আজকে জিতবে ইনশাআল্লাহ","লাস্ট ওভারে টেনশন ছিল"],
            ["next match kobe?","score koto ekhn?","ke jitlo seshe?"],
            ["পরের ম্যাচ কবে?","স্কোর কত এখন?"]],
  nature: [["mashallah, akash ta sundor","brishti dekhlei mon valo hoy","jaigata sei","chobita joss hoise","prokriti manei shanti","kothay tula eta?"],
           ["মাশাআল্লাহ, আকাশটা সুন্দর","বৃষ্টি দেখলেই মন ভালো হয়","ছবিটা জোস হইছে","প্রকৃতি মানেই শান্তি"],
           ["kothay tula eta?","brishti ekhono hocche?","kobe tula?"],
           ["কোথায় তোলা এটা?","বৃষ্টি এখনো হচ্ছে?"]],
  family: [["mashallah, poribar manei shanti","allah sobaike valo rakhuk","ma baba thaklei sob ache","sundor muhurto","poribarer sathe somoy e asol"],
           ["মাশাআল্লাহ, পরিবার মানেই শান্তি","আল্লাহ সবাইকে ভালো রাখুক","মা বাবা থাকলেই সব আছে","সুন্দর মুহূর্ত"],
           ["sobai valo ache to?","kobe tula chobita?"],
           ["সবাই ভালো আছে তো?"]],
  motivational: [["thik bolsila vai","hal chara jabe na","kotha gula mone laglo","inshallah parbo","dhoirjo tai asol","share dilam","sotti kotha"],
                 ["ঠিক বলছিলা ভাই","হাল ছাড়া যাবে না","কথাগুলা মনে লাগলো","ইনশাআল্লাহ পারবো","সত্যি কথা"],
                 ["tumi nije emon kore parso?","kivabe suru korbo?"],
                 ["কীভাবে শুরু করবো?"]],
  news: [["sotti kotha bolsila","dam barle amader e kosto","eta niye kichu bola uchit","hm thik bolsila","desher obostha valo na","ami ek mot"],
         ["সত্যি কথা বলছিলা","দাম বাড়লে আমাদেরই কষ্ট","হুম ঠিক বলছিলা","আমি একমত"],
         ["eta ki sotti khobor?","source koi paiso?","tomar ki mone hoy?"],
         ["এটা কি সত্যি খবর?","তোমার কী মনে হয়?"]],
  video: [["video ta joss hoise","sesh porjonto dekhlam","aro emon video dio","edit ta sei hoise","kothay shoot korsila?","haste haste sesh 😂"],
          ["ভিডিওটা জোস হইছে","শেষ পর্যন্ত দেখলাম","আরো এমন ভিডিও দিও","এডিটটা সেই হইছে"],
          ["kothay shoot korsila?","aro video asbe?","edit ki diye korso?"],
          ["কোথায় শুট করছিলা?","আরো ভিডিও আসবে?"]],
  question: [["amar mone hoy prothom tai","ami hoile ditiyo ta nitam","hm vebe bolte hobe","tumi konta niba?","amar vote prothom tar dike"],
             ["আমার মনে হয় প্রথমটাই","আমি হইলে দ্বিতীয়টা নিতাম","তুমি কোনটা নিবা?"],
             ["tumi konta niba?","keno jante chaila?"],
             ["তুমি কোনটা নিবা?"]],
  default: [["sotti vai","hm thik bolsila","valo laglo","tai to","joss hoise","mashallah","haha thik","moner kotha bolsila"],
            ["সত্যি ভাই","হুম ঠিক বলছিলা","ভালো লাগলো","জোস হইছে","মাশাআল্লাহ"],
            ["tarpor ki hoilo?","sotti naki?","kobe theke emon?","details bolo to?"],
            ["তারপর কী হইলো?","সত্যি নাকি?","কবে থেকে এমন?"]],
};


// v88 pool boro: ek post-e onek comment duplicate chara, prottek type-e
// aro FB-style line (roman + bangla + question).
AI_FB_COMMENTS.food[0].push("khawar chobita sei hoise", "pet kharap hobe eto khaile 🤣", "amaro khaite mon chay ekhn", "ranna ta ke korse?", "cha ta dekhe lobh lagtese", "ek plate pathaiya dao");
AI_FB_COMMENTS.food[1].push("খাওয়ার ছবিটা সেই হইছে", "আমারও খাইতে মন চায় এখন", "রান্নাটা কে করছে?", "এক প্লেট পাঠাইয়া দাও");
AI_FB_COMMENTS.food[2].push("recipe ta ki?", "koyjon khaila?", "cha ta dud cha naki?");
AI_FB_COMMENTS.food[0].push("cha adda best combo", "khida lege gelo sotti", "bashar khabar e best", "treat ta due roilo kintu", "khabar dekhe mon valo", "amake chara khaila kemne");
AI_FB_COMMENTS.food[1].push("চা আড্ডা বেস্ট কম্বো", "খিদা লেগে গেলো সত্যি", "বাসার খাবারই বেস্ট", "ট্রিটটা ডিউ রইলো কিন্তু");
AI_FB_COMMENTS.success[0].push("congrats, family khushi nishchoi", "congrats, joss khobor");
AI_FB_COMMENTS.default[0].push("hm, eta niye vaba jay", "kotha ta thik ache", "accha bujhlam ekhn");
AI_FB_COMMENTS.photo[0].push("chobita frame kore rakho", "background ta sei", "smile ta joss", "ke tulse chobita?");
AI_FB_COMMENTS.photo[1].push("ছবিটা ফ্রেম করে রাখো", "স্মাইলটা জোস", "কে তুলছে ছবিটা?");
AI_FB_COMMENTS.travel[0].push("jaiga ta bucket list e rakhlam", "chobigula dekhe jete mon chay", "weather kemon chilo oikhane?");
AI_FB_COMMENTS.travel[1].push("জায়গাটা বাকেট লিস্টে রাখলাম", "ছবিগুলা দেখে যাইতে মন চায়");
AI_FB_COMMENTS.sad[0].push("ami achi vai, bolo ki hoise", "kanna koiro na, thik hoye jabe", "somoy sob thik kore dey");
AI_FB_COMMENTS.sad[1].push("আমি আছি ভাই, বলো কী হইছে", "সময় সব ঠিক করে দেয়");
AI_FB_COMMENTS.success[0].push("family khushi hoise nishchoi", "aro boro hou vai", "kosto sofol hoilo taile");
AI_FB_COMMENTS.success[1].push("পরিবার খুশি হইছে নিশ্চয়ই", "আরো বড় হও ভাই", "কষ্ট সফল হইলো তাইলে");
AI_FB_COMMENTS.default[0].push("hm bujhsi vai", "eta niye amio vabtesilam", "kotha ta mone laglo", "accha tai naki", "valo bolsila kintu", "ami hoileo tai kortam");
AI_FB_COMMENTS.default[1].push("হুম বুঝছি ভাই", "এটা নিয়ে আমিও ভাবতেছিলাম", "কথাটা মনে লাগলো", "আচ্ছা তাই নাকি", "আমি হইলেও তাই করতাম");
AI_FB_COMMENTS.default[2].push("tarpor ki hoilo bolo?", "sotti naki eta?", "kobe theke emon?");
AI_FB_COMMENTS.nature[0].push("hawa ta sei mone hoy", "mon valo hoye gelo dekhe");
AI_FB_COMMENTS.nature[1].push("হাওয়াটা সেই মনে হয়", "মন ভালো হয়ে গেলো দেখে");
AI_FB_COMMENTS.cricket[0].push("tigers ra parbe inshallah", "khela dekhte boshe gesi");
AI_FB_COMMENTS.cricket[1].push("টাইগাররা পারবে ইনশাআল্লাহ", "খেলা দেখতে বসে গেছি");
AI_FB_COMMENTS.funny[0].push("eta screenshot niye rakhlam 🤣", "bondhu der pathaite hobe");
AI_FB_COMMENTS.funny[1].push("এটা স্ক্রিনশট নিয়ে রাখলাম 🤣", "বন্ধুদের পাঠাইতে হবে");
// Sensible detail comment (v88): detail-er type onujayi manush ja
// bolto tai — khabar-e treat/khida, jam-e pera, akash-e mashallah.
// Detail jodi sensible line na pay, null (FB pool thekei asbe).
function aiDetailComment(main, fbType, bn, question, pick) {
  if (!main || fbType === "birthday" || fbType === "religious") return null;
  const T = {
    khichuri: [["khichuri dekhlei khida lage 😋", "mayer hater khichuri best", "amake rekhe khaila?"], ["খিচুড়ি দেখলেই খিদা লাগে 😋", "মায়ের হাতের খিচুড়ি বেস্ট", "আমাকে রেখে খাইলা?"], ["khichuri ta kemon hoisilo?", "sathe dim vaji chilo?"], ["খিচুড়িটা কেমন হইছিলো?", "সাথে ডিম ভাজি ছিলো?"]],
    biryani: [["biryani hoile kotha nai 😋", "treat koi vai"], ["বিরিয়ানি হইলে কথা নাই 😋", "ট্রিট কই ভাই"], ["kotha theke anla?", "hotel e dam kemon porlo?"], ["কোথা থেকে আনলা?"]],
    cha: [["cha chara adda jome na", "cha ta sei lagtese"], ["চা ছাড়া আড্ডা জমে না"], ["cha koi khaila?", "dud cha naki rong cha?"], ["চা কই খাইলা?"]],
    coffee: [["coffee ta joss lagtese"], ["কফিটা জোস লাগতেছে"], ["coffee kothay khaila?"], ["কফি কোথায় খাইলা?"]],
    mother: [["mayer ranna manei best", "mayer hater khabar best"], ["মায়ের রান্না মানেই বেস্ট", "মায়ের হাতের খাবার বেস্ট"], ["mayer ranna kemon chilo?"], ["মায়ের হাতের রান্না কেমন ছিলো?"]],
    rain: [["bristi dekhlei khichuri mone pore", "bristi te cha best"], ["বৃষ্টি দেখলেই খিচুড়ি মনে পড়ে"], ["bristi ekhono portese?", "vijla naki?"], ["বৃষ্টি এখনো পড়তেছে?"]],
    sky: [["akash ta mashallah sundor", "chobita joss hoise"], ["আকাশটা মাশাআল্লাহ সুন্দর", "ছবিটা জোস হইছে"], ["kothay tula eta?", "kobe tula?"], ["কোথায় তোলা এটা?"]],
    traffic: [["dhakar jam mane pera vai", "jam e boshe thaka jay na"], ["ঢাকার জ্যাম মানে পেরা ভাই", "অফিস থেকে ফিরতে জ্যামে শেষ"], ["koy ghonta laglo jam e?", "kothay atke chila?"], ["জ্যামে কয় ঘণ্টা লাগলো?"]],
    office: [["office mane pera", "kaj sesh hoise?"], ["অফিস মানে পেরা"], ["boss ki bollo ajke?", "kaj sesh hoise?"], ["বস কী বললো আজকে?"]],
    job: [["congrats vai 🎉", "treat koi?"], ["অভিনন্দন ভাই 🎉", "ট্রিট কই?"], ["kobe join korba?", "party koi hobe?"], ["কবে জয়েন করবা?"]],
    exam: [["porikkha mane tension", "pass hobe inshallah"], ["পরীক্ষা মানে টেনশন", "পাস হবে ইনশাআল্লাহ"], ["porikkha kemon hoilo?", "koyta baki ache?"], ["পরীক্ষা কেমন হইলো?"]],
    cricket: [["khela ta sei chilo", "bangladesh jitlei moja"], ["খেলাটা সেই ছিল"], ["match er score koto chilo?", "next match kobe?"], ["স্কোর কত ছিলো শেষে?"]],
    match: [["match ta sei chilo", "bangladesh jitlei moja", "khela dekhte boshe gesi"], ["ম্যাচটা সেই ছিলো", "বাংলাদেশ জিতলেই মজা"], ["match er score koto chilo?", "next match kobe?"], ["ম্যাচের স্কোর কত ছিলো?"]],
    travel: [["jaigata mashallah sundor", "amake niye gela na? 😄"], ["জায়গাটা মাশাআল্লাহ সুন্দর", "আমাকে নিয়ে গেলা না? 😄"], ["koydin chila?", "khoroch kemon porlo?"], ["কয়দিন ছিলা?"]],
    sea: [["somudro dekhlei mon valo hoy", "jaigata joss"], ["সমুদ্র দেখলেই মন ভালো হয়"], ["koydin chila oikhane?"], ["কয়দিন ছিলা ওইখানে?"]],
    village: [["gram mane shanti", "gram er hawa e alada"], ["গ্রাম মানেই শান্তি"], ["bari gela naki?", "koydin thakba?"], ["বাড়ি গেলা নাকি?"]],
    sad: [["ki hoise vai?", "allah vorosha, thik hoye jabe"], ["কী হইছে ভাই?", "আল্লাহ ভরসা, ঠিক হয়ে যাবে"], ["ki hoise bolo to?", "ekhn kemon acho?"], ["কী হইছে বলো তো?"]],
    tired: [["rest nao vai", "ghum dorkar mone hoy"], ["রেস্ট নাও ভাই"], ["ghum hoise thik moto?"], ["ঘুম হইছে ঠিকমতো?"]],
    sick: [["ekhn kemon acho?", "oshudh khaiso?"], ["এখন কেমন আছো?", "ওষুধ খাইছো?"], ["jor komse?", "doctor dekhaiso?"], ["জ্বর কমছে?"]],
    song: [["gan ta sei", "amar o priyo gan eta"], ["গানটা সেই", "আমারও প্রিয় গান এটা"], ["kon gan eta?", "ke gaise?"], ["কোন গান এটা?"]],
    book: [["boi ta pora hoise amar o", "valo boi"], ["বইটা পড়া হইছে আমারও"], ["boi ta kemon laglo?", "ses hoise pora?"], ["বইটা কেমন লাগলো?"]],
    movie: [["movie ta joss chilo", "sesh ta sei hoise"], ["মুভিটা জোস ছিলো"], ["movie ta kemon laglo?", "kothay dekhla?"], ["মুভিটা কেমন লাগলো?"]],
    photo: [["chobita joss hoise", "mashallah sundor"], ["ছবিটা জোস হইছে", "মাশাআল্লাহ সুন্দর"], ["chobita kothay tula?", "kobe tula?"], ["ছবিটা কোথায় তোলা?"]],
    friend: [["bondhu manei adda", "bondhuder sathe somoy e best"], ["বন্ধু মানেই আড্ডা"], ["bondhuder sathe adda koi hoilo?"], ["বন্ধুদের সাথে আড্ডা কই হইলো?"]],
    home: [["bashay firlei shanti", "basha manei rest"], ["বাসায় ফিরলেই শান্তি", "বাসা মানেই রেস্ট"], ["bashay pouchaicho?", "bashay sobai valo ache?"], ["বাসায় পৌঁছাইছো?"]],
    family: [["poribar manei shanti", "allah sobaike valo rakhuk"], ["পরিবার মানেই শান্তি", "আল্লাহ সবাইকে ভালো রাখুক"], ["sobai valo ache to?"], ["সবাই ভালো আছে তো?"]],
    money: [["taka niye pera sobar e", "dam barle amader e kosto"], ["টাকা নিয়ে পেরা সবারই"], ["dam koto porlo?"], ["দাম কত পড়লো?"]],
    heat: [["gorom e sesh vai", "fan chole na gorom e"], ["গরমে শেষ ভাই"], ["current ache to?"], ["কারেন্ট আছে তো?"]],
    cold: [["shit e kombol best", "thanda porse onek"], ["শীতে কম্বল বেস্ট"], ["thanda kemon oikhane?"], ["ঠান্ডা কেমন ওইখানে?"]],
  };
  const t = T[main.key];
  if (!t) return null;
  return pick(t[question ? (bn ? 3 : 2) : (bn ? 1 : 0)]);
}
function aiLogicalComment(post, actor, i, attempt = 0, forceQuestion = false) {
  const a = aiPostAnalysis(post);
  const lang = aiCommentLang(post);
  const seed = seedHash(`${AI_COMMENT_VERSION}:${post.id}:${actor.username}:${i}:${attempt}`);
  let s = seed || 1;
  const rand = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const concrete = a.details.filter((d) => !d.place && d.key !== "number" && d.key !== "work");
  const mainPool = concrete.length ? concrete : a.details.filter((d) => d.key !== "number");
  const main = mainPool.length ? mainPool[Math.floor(rand() * mainPool.length)] : null;
  const second = a.details.find((d) => main && d.label !== main.label) || null;
  const d = aiDetailWord(main, lang, post);
  const d2 = second ? aiDetailWord(second, lang, post) : d;
  const topic = main ? main.topic : a.topic;
  const isOwner = post.author_admin || post.author_username === OWNER_USERNAME;
  const bn = lang === "bn";
  // s(romanPool, banglaPool)
  const S = (roman, bangla) => pick(bn ? bangla : roman);
  let text = "";
  const fbType = aiPostType(post, a);
  if (fbType !== "tech" && !a.choices) {
    const pool = AI_FB_COMMENTS[fbType] || AI_FB_COMMENTS.default;
    // v88 HUMAN AUDIT: detail-template concat ("chakri shunlei valo
    // lage, inshallah" / "akash kobe hoilo?") robotic + ulta-palta
    // chilo. Ekhon comment hoy FB type pattern, noy detail onujayi
    // sensible ek line — duita jora diye lomba template na.
    const detailLine = aiDetailComment(main, fbType, bn, forceQuestion, pick);
    if (attempt > 0) {
      const alt = [...pool[bn ? 1 : 0], ...pool[bn ? 3 : 2],
        ...a.details.map((dd) => aiDetailComment(dd, fbType, bn, forceQuestion, pick)).filter(Boolean),
        ...a.details.map((dd) => aiDetailComment(dd, fbType, bn, !forceQuestion, pick)).filter(Boolean)];
      text = alt[(seedHash(post.id + actor.username + ":alt:" + attempt) ) % alt.length];
      if (forceQuestion && !text.includes("?")) text += "?";
    }
    else if (detailLine) text = detailLine;
    else text = pick(pool[forceQuestion ? (bn ? 3 : 2) : (bn ? 1 : 0)]);
    if (isOwner && seed % 6 === 0 && !/(vai|ভাই)/.test(text)) text = (bn ? "ভাই, " : "vai, ") + text;
    // v80: commenter-er nijer style — emoji/slang/spelling/laugh/mood.
    const hp80 = aiHumanProfile(actor.username);
    if (hp80.commentStyle === "oneword" && !forceQuestion && !main &&
        ["default","photo","funny"].includes(fbType) && seed % 3 === 0)
      text = pick(bn ? ["জোস", "মাশাআল্লাহ", "সত্যি", "হুম"] : ["joss", "mashallah", "sotti", "hm"]);
    text = aiHumanize(text, actor.username, post.id + ":" + i + ":" + attempt,
      { mood: aiMoodOf(actor.username, post.created_at || now(), actor.trait || "") });
    if (!forceQuestion) text = text.replace(/\?/g, "");
    return text.replace(/\s+/g, " ").trim().slice(0, 90);
  }
  if (a.tech) {
    const noun = bn ? a.tech.nounBn : a.tech.nounRoman;
    const helloFirst = a.tech.helloWorld && attempt === 0 ? ({
      0: bn ? "প্রথম কোড নাকি ভাই?" : "first code naki vai?",
      1: bn ? "নতুন অ্যাপ বানাইলা?" : "new app banaila?",
      2: bn ? "বাগ আসলে জানাইও 😄" : "bug ashle janaiyo 😄",
      3: bn ? "নতুন উদ্ভাবন, জোস ভাই" : "new invention, joss vai",
      5: bn ? "লঞ্চ কবে?" : "launch kobe?",
    })[i] : null;
    if (helloFirst) text = helloFirst;
    else if (forceQuestion) {
      text = S([
        "first code naki vai?", "new app banaila?", "launch kobe?",
        "eta ki new invention?", `${noun} ta kobe launch diba?`,
        "code ta nijei likhsila?", "website ta live hoise?", "bug fix hoise?",
        "user ra use korte parbe kobe?", "eta diye ki ki kora jabe?",
        `${noun} tar nam ki?`, "next feature ki ashtese?", "mobile app o banaba?",
        "test korsila thik moto?", "server e tulso naki local e?",
        "launch er age beta test hobe?", "eta banate kotodin laglo?",
        "first version naki update?", "login system o ache?",
        "free te use kora jabe?", "link ta kobe diba?",
        "bug paile report korbo koi? 😄", "eta ki sobar jonno?",
        "new invention ta kaj kore kemne?", `${noun} ta test korsila?`,
        `${noun} diye ki kora jabe?`, `${noun} ta sobai use korte parbe?`,
        `${noun} er next update kobe?`, "hello world er por next ki?",
        "code e bug ashle ki korba?", "app ta phone e cholbe to?",
        "website er speed kemon?", "eta ki ekai banaila?",
        "launch hoile link diba to?", "user account khula jabe?",
        "eta diye taka income hobe naki?", "project ta ki sesh naki cholse?",
      ], [
        "প্রথম কোড নাকি ভাই?", "নতুন অ্যাপ বানাইলা?", "লঞ্চ কবে?",
        "এটা কি নতুন উদ্ভাবন?", `${noun}টা কবে লঞ্চ দিবা?`,
        "কোডটা নিজেই লিখছিলা?", "ওয়েবসাইটটা লাইভ হইছে?", "বাগ ফিক্স হইছে?",
        "ইউজাররা ব্যবহার করতে পারবে কবে?", "এটা দিয়ে কী কী করা যাবে?",
        `${noun}টার নাম কী?`, "পরের ফিচার কী আসতেছে?", "মোবাইল অ্যাপও বানাবা?",
        "টেস্ট করছিলা ঠিকমতো?", "সার্ভারে তুলছো নাকি লোকালে?",
        "লঞ্চের আগে বেটা টেস্ট হবে?", "এটা বানাতে কতদিন লাগলো?",
        "প্রথম ভার্সন নাকি আপডেট?", "লগইন সিস্টেমও আছে?",
        "ফ্রিতে ব্যবহার করা যাবে?", "লিংকটা কবে দিবা?",
        "বাগ পাইলে রিপোর্ট করবো কই? 😄", "এটা কি সবার জন্য?",
        "নতুন উদ্ভাবনটা কাজ করে কেমনে?", `${noun}টা টেস্ট করছিলা?`,
        `${noun} দিয়ে কী করা যাবে?`, `${noun}টা সবাই ব্যবহার করতে পারবে?`,
        `${noun}এর পরের আপডেট কবে?`, "হ্যালো ওয়ার্ল্ডের পর নেক্সট কী?",
        "কোডে বাগ আসলে কী করবা?", "অ্যাপটা ফোনে চলবে তো?",
        "ওয়েবসাইটের স্পিড কেমন?", "এটা কি একাই বানাইলা?",
        "লঞ্চ হইলে লিংক দিবা তো?", "ইউজার অ্যাকাউন্ট খোলা যাবে?",
      ]);
    } else {
      text = S([
        "bug ashle janaiyo 😄", "first code er feel e alada",
        "new invention, joss vai", "launch hoile link dio",
        "code ta clean mone hocche", "app ta use kore dekhbo",
        "website ta live hoile janaiyo", "eta to boro kaj hoise, code ta joss",
        "programming er moja eikhanei", "bug fix kore launch dio",
        "project ta egiye jak", "next update er opekkhay",
        "eta diye onek kaj hobe, project ta boro hok", "valo idea paisila, app ta cholbe",
        "test kore janabo", "server e tullei sobai dekhbe",
        "first version hisebe joss", "user der jonno valo hobe",
        "eta banano sohoj chilo na bujhi", "launch er din janaiyo",
        "feature gula dekhte chai", "code likhte likhte matha ghure 😄",
        "hello world thekei sob suru", "eta ekta new suru, project egiye jak",
        "app ta phone e cholbe mone hoy", "website er speed valo raikho",
        "bug thakleo fix hoye jabe", "invention ta kaj e lagbe",
        "amake beta tester banaiyo", "link paile first ami dhukbo",
        `${noun} ta joss hoise`, `${noun} er launch er opekkhay`,
        `${noun} ta use kore dekhbo`, `${noun} niye kaj ta valo hoise`,
        "code cholse mane ordhek kaj sesh", "launch er age valo kore test koiro",
        "bug dhora porle fix kore felba", "eta sobai use korle moja hobe",
        "new app banano tei moja", "project ta boro hok vai",
      ], [
        "বাগ আসলে জানাইও 😄", "প্রথম কোডের ফিলই আলাদা",
        "নতুন উদ্ভাবন, জোস ভাই", "লঞ্চ হইলে লিংক দিও",
        "কোডটা ক্লিন মনে হচ্ছে", "অ্যাপটা ব্যবহার করে দেখবো",
        "ওয়েবসাইটটা লাইভ হইলে জানাইও", "এটা তো বড় কাজ হইছে, কোডটা জোস",
        "প্রোগ্রামিংয়ের মজা এইখানেই", "বাগ ফিক্স করে লঞ্চ দিও",
        "প্রজেক্টটা এগিয়ে যাক", "পরের আপডেটের অপেক্ষায়",
        "এটা দিয়ে অনেক কাজ হবে", "ভালো আইডিয়া পাইছিলা, অ্যাপটা চলবে",
        "টেস্ট করে জানাবো", "সার্ভারে তুললেই সবাই দেখবে",
        "প্রথম ভার্সন হিসেবে জোস", "ইউজারদের জন্য ভালো হবে",
        "এটা বানানো সহজ ছিল না বুঝি", "লঞ্চের দিন জানাইও",
        "ফিচারগুলা দেখতে চাই", "কোড লিখতে লিখতে মাথা ঘুরে 😄",
        "হ্যালো ওয়ার্ল্ড থেকেই সব শুরু", "এটা একটা নতুন শুরু",
        "অ্যাপটা ফোনে চলবে মনে হয়", "ওয়েবসাইটের স্পিড ভালো রাইখো",
        "বাগ থাকলেও ফিক্স হয়ে যাবে", "উদ্ভাবনটা কাজে লাগবে",
        "আমাকে বেটা টেস্টার বানাইও", "লিংক পাইলে প্রথম আমি ঢুকবো",
        `${noun}টা জোস হইছে`, `${noun}এর লঞ্চের অপেক্ষায়`,
        `${noun}টা ব্যবহার করে দেখবো`, `${noun} নিয়ে কাজটা ভালো হইছে`,
        "কোড চলছে মানে অর্ধেক কাজ শেষ", "লঞ্চের আগে ভালো করে টেস্ট কইরো",
        "বাগ ধরা পড়লে ফিক্স করে ফেলবা", "এটা সবাই ব্যবহার করলে মজা হবে",
        "নতুন কিছু বানানোতেই মজা", "প্রজেক্টটা বড় হোক ভাই",
      ]);
    }
  } else if (forceQuestion) {
    if (a.choices) {
      const c1 = aiDetailWord(a.choices[0], lang, post), c2 = aiDetailWord(a.choices[1], lang, post);
      text = S([`${c1} naki ${c2}, konta?`, `tomar konta beshi valo lage?`, `${c1} team naki ${c2} team?`],
        [`${c1} নাকি ${c2}, কোনটা?`, `তোমার কোনটা বেশি ভালো লাগে?`]);
    } else if (second && seed % 3 === 0) {
      text = S([`ar ${d2}?`, `${d} er por ${d2} ki hoilo?`],
        [`আর ${d2}?`, `${d2}টা কেমন ছিল?`, `${d} এর পর কী হইলো?`]);
    } else {
      text = S([`${d} niye pore ki hoilo?`,
        `${d} kothay?`, `${d} ekhono ache?`, `${d} er por ki hoilo?`, `${d} ta kobe theke?`, `${d} ta abar hobe?`],
        [`${d}টা কেমন ছিল?`, `${d} নিয়ে পরে কী হইলো?`,
        `${d} কোথায়?`, `${d} এখনো আছে?`, `${d} এর পর কী হইলো?`]);
    }
  } else if (a.choices) {
    // Nijer pochondo fixed per person (cha-lover sobsomoy cha team),
    // kintu bolar style prottek comment-e alada.
    const pref = seedHash("choice88:" + actor.username + ":" +
      a.choices.map((c) => c.key).join("/")) % 2;
    const chosen = aiDetailWord(a.choices[pref], lang, post);
    const other = aiDetailWord(a.choices[1 - pref], lang, post);
    text = S([`${chosen} e valo`, `ami ${chosen} team`, `${chosen}, ${other} majhe majhe`,
      `amar ${chosen} e lage`, `${chosen} chara chole na`, `${other} valo, tobe ${chosen} best`,
      `${chosen} hoilei adda jome`, `ami ${chosen} er dikei`],
      [`${chosen}ই ভালো`, `আমি ${chosen} টিম`, `আমার ${chosen}ই লাগে`,
       `${chosen} ছাড়া চলে না`, `${other} ভালো, তবে ${chosen} বেস্ট`, `আমি ${chosen}এর দিকেই`]);
  } else if (a.sentiment === "sad") {
    text = S([`ki hoise vai?`, `mon kharap koiro na`, `hm bujhsi, kosto lage`, `thik hoye jabe, tension nio na`, `${d} niye beshi vabio na`],
      [`কী হইছে ভাই?`, `মন খারাপ কইরো না`, `হুম বুঝছি, কষ্ট লাগে`, `ঠিক হয়ে যাবে, টেনশন নিও না`]);
  } else if (a.sentiment === "success") {
    text = S([`congrats vai 🎉`, `sotti khushi hoilam`, `kosto ta kaj e lagse`, `${d} ta deserve koro`, `misty khawaba kobe? 😄`],
      [`অভিনন্দন ভাই 🎉`, `সত্যি খুশি হইলাম`, `কষ্টটা কাজে লাগছে`, `মিষ্টি খাওয়াবা কবে? 😄`]);
  } else if (!a.body && a.hasPhoto) {
    text = S([`chobita sundor hoise`, `eta kothay tula?`, `valo laglo chobita`, `muhurtota valo chilo mone hoy`, `kobe tula eta?`],
      [`ছবিটা সুন্দর হইছে`, `এটা কোথায় তোলা?`, `ভালো লাগলো ছবিটা`, `কবে তোলা এটা?`]);
  } else {
    const roll = (i * 37 + (seed % 23)) % 100;
    if (roll < 22) { // short direct reaction
      text = S([`sotti vai`, `hm thik bolsila`, `${d} niye thik bolsila`, `tai to`, `${d} ta valo laglo`, `sotti kotha`, `${d} bujhlam vai`, `${d} ta sotti e valo`],
        [`সত্যি ভাই`, `হুম ঠিক বলছিলা`, `${d} নিয়ে ঠিক বলছিলা`, `তাই তো`, `${d}টা ভালো লাগলো`, `সত্যি কথা`, `${d} বুঝলাম ভাই`, `${d}টা সত্যিই ভালো`]);
    } else if (roll < 48) { // specific to detail
      text = S([`${d} shunlei valo lage`, `${d} ta niye amio vabtesilam`, `${d} hoile emon e hoy`, `amar o ${d} valo lage`, `${d} er bepar ta sotti`, second ? `${d} ar ${d2}, duitai joss` : `${d} ta joss chilo`],
        [`${d} শুনলেই ভালো লাগে`, `${d}টা নিয়ে আমিও ভাবতেছিলাম`, `${d} হইলে এমনই হয়`, `আমারও ${d} ভালো লাগে`, second ? `${d} আর ${d2}, দুইটাই জোস` : `${d}টা জোস ছিল`]);
    } else if (roll < 66) { // nijer moto chhoto oviggota
      text = S([`amar o emon hoisilo ekbar`, `amio ${d} niye peray chilam`, `eta amar satheo hoise`, `ami hoile ${d} niyei age vabtam`],
        [`আমারও এমন হইছিল একবার`, `আমিও ${d} নিয়ে পেরায় ছিলাম`, `এটা আমার সাথেও হইছে`]);
    } else if (roll < 82) { // topic reaction
      const byTopic = {
        food: S([`khida peye gelo dekhe 😋`, `${d} hoile ar ki lage`, `ekdin khawaba naki?`],
          [`খিদা পেয়ে গেল দেখে 😋`, `${d} হইলে আর কী লাগে`, `একদিন খাওয়াবা নাকি?`]),
        weather: S([`ajke ${d} ta beshi e`, `baire ber hoile bujha jay`, `${d} dekhlei mon valo hoy`],
          [`আজকে ${d}টা বেশি`, `বাইরে বের হইলে বুঝা যায়`]),
        work: S([`kaj ta kothin chilo bujha jacche`, `ekhn ektu rest nao`, `${d} niye chap ta bujhi`],
          [`কাজটা কঠিন ছিল বুঝা যাচ্ছে`, `এখন একটু রেস্ট নাও`]),
        tech: S([`kaj ta hoise taile`, `${d} ta valo hoise`, `ekhn cholse thik moto?`],
          [`কাজটা হইছে তাইলে`, `${d}টা ভালো হইছে`]),
        travel: S([`jaigata sundor mone hocche`, `amakeo niye jaba naki?`, `${d} gele mon valo hoy`],
          [`জায়গাটা সুন্দর মনে হচ্ছে`, `আমাকেও নিয়ে যাবা নাকি?`]),
        sport: S([`khela ta joss chilo`, `seshe ki hoilo?`, `${d} dekhle tension lage`],
          [`খেলাটা জোস ছিল`, `শেষে কী হইলো?`]),
        family: S([`${d} e asol shanti`, `${d} thakle mon valo thake`, `${d} er kotha valo laglo`],
          [`${d}ই আসল শান্তি`, `${d} থাকলে মন ভালো থাকে`, `${d}এর কথা ভালো লাগলো`]),
        health: S([`ekhn valo acho to?`, `rest nao vai`, `shorir age, baki pore`],
          [`এখন ভালো আছো তো?`, `রেস্ট নাও ভাই`]),
        study: S([`porikkha niye tension bujhi`, `poro, hoye jabe`, `koyta baki ache?`],
          [`পরীক্ষা নিয়ে টেনশন বুঝি`, `পড়ো, হয়ে যাবে`]),
      };
      text = byTopic[topic] || S([`valo bolsila`, `hm eta sotti`, `moner kotha bolsila`],
        [`ভালো বলছিলা`, `হুম এটা সত্যি`, `মনের কথা বলছিলা`]);
    } else if (roll < 92) { // halka moja / agree-disagree
      text = a.opinion && seed % 3 === 0
        ? S([`ami ektu alada vabi, tobe kotha ta thik`, `pura ek mot na, tobe bujhsi`],
          [`আমি একটু আলাদা ভাবি, তবে কথাটা ঠিক`])
        : S([`haha sotti 😄`, `eta valo chilo`, `haha thik bolsila`, `moja paisi pore`],
          [`হাহা সত্যি 😄`, `এটা ভালো ছিল`, `মজা পাইছি পড়ে`]);
    } else {
      text = S([`hm vai, ${d}`, `accha, ${d} bujhlam`, `${d} tai naki`, `${d} niye bolo`, `${d} sotti?`, `bujhlam vai, ${d}`],
        [`হুম ভাই, ${d}`, `আচ্ছা, ${d} বুঝলাম`, `${d} তাই নাকি`, `${d} নিয়ে বলো`, `${d} সত্যি?`, `বুঝলাম ভাই, ${d}`]);
    }
  }
  if (isOwner && seed % 6 === 0 && !/(vai|ভাই)/.test(text))
    text = (bn ? "ভাই, " : "vai, ") + text;
  text = aiHumanize(text, actor.username, post.id + ":" + i + ":" + attempt,
    { mood: aiMoodOf(actor.username, post.created_at || now(), actor.trait || "") });
  if (attempt) text += pick(bn ? [" সত্যি", " হুম", " আর কি", " বুঝলা", " তাই না"] :
    [" sotti", " hm", " ar ki", " bujhla", " tai na"]);
  if (!forceQuestion) text = text.replace(/\?/g, "");
  return text.replace(/\s+/g, " ").trim().slice(0, 90);
}
// v70 reply distribution: rank question comments deterministically
// within the post; first 40% get no reply (faka), next 40% get 1-2,
// last 20% get many (5-12). Rank is shuffled by hash so faka/many
// threads are spread through the comment list, not clustered.
function aiReplyCount(post, q, totalQ) {
  if (!totalQ) return 0;
  const ranks = Array.from({ length: totalQ }, (_, k) => k)
    .sort((a, b) => seedHash(post.id + ":qrank:" + a) - seedHash(post.id + ":qrank:" + b));
  const frac = (ranks.indexOf(q) + 0.5) / totalQ;
  const h = seedHash(post.id + ":qreplies:" + q);
  if (frac < 0.4) return 0;
  if (frac < 0.8) return 1 + (h % 2);
  return 5 + (h % 8); // 5-12
}
function aiReplyText(post, parentBody, actor, r, attempt = 0, isAuthor = false) {
  const a = aiPostAnalysis(post);
  const lang = aiCommentLang(post), bn = lang === "bn";
  const main = a.details.find((d) => !d.place && d.key !== "number") || null;
  const d = aiDetailWord(main, lang, post);
  const q = String(parentBody || "");
  const pick = (arr) => pickBySeed(arr,
    `${AI_COMMENT_VERSION}:${post.id}:${q}:${actor.username}:${r}:${attempt}`);
  const S = (roman, bangla) => pick(bn ? bangla : roman);
  let text;
  if (a.tech && isAuthor) text = S(["launch hoile link diye dibo", "bug fix kore janabo", "test cholse ekhn", "first version ta age ber hok", "link paile sobai janba"],
    ["লঞ্চ হইলে লিংক দিয়ে দিবো", "বাগ ফিক্স করে জানাবো", "টেস্ট চলছে এখন", "প্রথম ভার্সনটা আগে বের হোক"]);
  else if (a.tech && /launch|লঞ্চ|link|লিংক|kobe|কবে/.test(q)) text = S(["launch hoile janaiyo", "link er opekkhay achi", "first user ami hobo", "beta test e amake nio", "launch er din janaiyo kintu"],
    ["লঞ্চ হইলে জানাইও", "লিংকের অপেক্ষায় আছি", "প্রথম ইউজার আমি হবো", "বেটা টেস্টে আমাকে নিও"]);
  else if (a.tech && /bug|বাগ|test|টেস্ট/.test(q)) text = S(["bug paile bolbo 😄", "amio test korte chai", "bug fix hoilei launch dio", "test na kore launch dio na", "code e bug thakbei, fix hobe"],
    ["বাগ পাইলে বলবো 😄", "আমিও টেস্ট করতে চাই", "বাগ ফিক্স হইলেই লঞ্চ দিও", "টেস্ট না করে লঞ্চ দিও না"]);
  else if (a.tech) text = S(["hm first code er moja alada", "new invention ta valo lagse", "app ta use kore dekhbo", "programming shikhle emon e hoy", "project ta egiye jak", "hello world thekei suru sob"],
    ["হুম প্রথম কোডের মজা আলাদা", "নতুন উদ্ভাবনটা ভালো লাগছে", "অ্যাপটা ব্যবহার করে দেখবো", "প্রজেক্টটা এগিয়ে যাক"]);
  else if (isAuthor) text = S(["hm thik bolsila", "eta e to kotha", "amio tai vabtesilam", "pore bolbo details", "tumi ki bolo?"],
    ["হুম ঠিক বলছিলা", "এটাই তো কথা", "আমিও তাই ভাবতেছিলাম", "তুমি কী বলো?"]);
  else if (/কোথায়|kothay|কোন জায়গা/.test(q)) text = S(["amio jante chai jaigata", "gele amakeo janaiyo", `${d} dekhe jaigata valo mone hoy`, "kothay eta, bolo to"],
    ["আমিও জানতে চাই জায়গাটা", "গেলে আমাকেও জানাইও", "কোথায় এটা, বলো তো"]);
  else if (/কখন|কবে|kobe|কতক্ষণ/.test(q)) text = S(["somoy ta janle valo hoito", "hm amio tai vabtesilam", "pore janaiyo kintu", "kobe hoilo eta?"],
    ["সময়টা জানলে ভালো হইতো", "পরে জানাইও কিন্তু", "কবে হইলো এটা?"]);
  else if (/কেন|keno|কীভাবে|kivabe/.test(q)) text = S(["amar mone hoy oita e karon", "hm jukti ache", "ami hoile alada kortam", "sotti amio jante chai"],
    ["আমার মনে হয় ওটাই কারণ", "হুম যুক্তি আছে", "সত্যি আমিও জানতে চাই"]);
  else if (/চা|কফি|cha|coffee/.test(q)) text = S(["ami cha team", "coffee hoileo chole", "duitai chole, mood er upor", "cha chara adda jome naki"],
    ["আমি চা টিম", "কফি হইলেও চলে", "চা ছাড়া আড্ডা জমে নাকি"]);
  else if (/ছবি|chobi/.test(q)) text = S(["chobita sotti sundor", "muhurtota valo dhora porse", "amar o emon chobi tulte iccha kore"],
    ["ছবিটা সত্যি সুন্দর", "মুহূর্তটা ভালো ধরা পড়ছে"]);
  else text = S(["hm amio tai vabtesilam", "amar o ek e mone hoy", "sotti kotha ta thik", `${d} niye amar o emon hoise`,
    "tumi ki bolo?", "haha thik bolsila", "valo laglo kotha ta", "tarpor ki hoilo?", "eta sotti vai",
    "ami hoileo tai kortam", "kotha ta mone laglo", "hm, eta niye vaba jay"],
    ["হুম আমিও তাই ভাবতেছিলাম", "আমারও একই মনে হয়", "সত্যি কথাটা ঠিক", "তুমি কী বলো?",
    "হাহা ঠিক বলছিলা", "তারপর কী হইলো?", "আমি হইলেও তাই করতাম", "কথাটা মনে লাগলো"]);
  if (attempt > 0) text = pick(bn
    ? ["হুম আমিও তাই ভাবতেছিলাম", "আমারও একই মনে হয়", "সত্যি কথাটা ঠিক", "হাহা ঠিক বলছিলা",
       "আমি হইলেও তাই করতাম", "কথাটা মনে লাগলো", "হুম, এটা নিয়ে ভাবা যায়", "তুমি কী বলো?",
       "তারপর কী হইলো?", "ভালো লাগলো কথাটা", "আচ্ছা বুঝলাম এখন", "হুম ঠিক আছে"]
    : ["hm amio tai vabtesilam", "amar o ek e mone hoy", "sotti kotha ta thik", "haha thik bolsila",
       "ami hoileo tai kortam", "kotha ta mone laglo", "hm, eta niye vaba jay", "tumi ki bolo?",
       "tarpor ki hoilo?", "valo laglo kotha ta", "accha bujhlam ekhn", "hm thik ache",
       "ami hoile alada kortam", "jukti ache kothay", "sotti amio jante chai",
       "hm eta to vabi nai", "accha tai naki", "valo bolsila kintu", "ami ek mot",
       "eta niye adda hobe", "sotti kotha", "hm bolo aro", "tarpor bolo shuni"]);
  text = aiHumanize(text, actor.username, post.id + ":reply:" + r + ":" + attempt,
    { mood: aiMoodOf(actor.username, post.created_at || now(), actor.trait || "") });
  return text.replace(/\s+/g, " ").trim().slice(0, 80);
}
function aiReactionType(post, actor, i) {
  const b = (post.body || "").toLowerCase();
  const roll = seedHash(post.id + ":react:" + actor.username) % 100;
  // v80: reaction-o manusher moto — keu love-heavy, keu haha-heavy,
  // keu sudhu like dey, empath-ra sad post-e love/sad, nijer interest-
  // er post-e wow/love beshi, mood onujayio bodlay.
  const hp = aiHumanProfile(actor.username);
  const mood = aiMoodOf(actor.username, post.created_at || now(), actor.trait || "");
  const interestHit = hp.interests.some((x) => b.includes(x.toLowerCase())) ||
    (hp.interests.includes("ক্রিকেট") && /cricket|ক্রিকেট/.test(b)) ||
    (hp.interests.includes("চা-আড্ডা") && /cha|চা|coffee/.test(b)) ||
    (hp.interests.includes("কোডিং") && /code|app|programming|hello world/.test(b));
  if (/😆|😂|moja|funny|hasir|হাসি/.test(b) && roll < (hp.reactionBias === "haha" ? 75 : 45)) return "haha";
  if (/mon kharap|sad|kosto|দুঃখ|কষ্ট/.test(b) && roll < (hp.reactionBias === "empath" ? 70 : 35))
    return roll < 18 ? "sad" : "love";
  if (interestHit && roll < 45) return roll < 22 ? "wow" : "love";
  if (mood === "khushi" && roll < 30) return "love";
  if (mood === "rag" && roll < 12) return "angry";
  const bias = { like: [78, 90, 95, 98, 99], love: [28, 78, 86, 94, 98],
    haha: [35, 55, 88, 94, 98], wow: [40, 62, 72, 95, 98],
    empath: [38, 74, 80, 88, 97] }[hp.reactionBias] || [52, 76, 86, 94, 98];
  if (roll < bias[0]) return "like";
  if (roll < bias[1]) return "love";
  if (roll < bias[2]) return "haha";
  if (roll < bias[3]) return "wow";
  if (roll < bias[4]) return "sad";
  return "angry";
}
// Deterministic due-time offset: exponent curve => few early, rest by 24h.
function aiActivityOffset(postId, kind, i, total, actor = null, postAt = 0) {
  const frac = Math.pow((i + 1) / (total + 1), kind === "comment" ? 1.35 : 1.6);
  const jitter = (seedHash(postId + ":" + kind + ":" + i) % 81) - 40; // ±40 min
  let mins = Math.max(6, Math.round(frac * 24 * 60) + jitter);
  if (actor) {
    // v80: ke kokhn react/comment kore setao manusher moto — sociable
    // + fast manush age, lurker/slow onek pore, ghumer somoy post
    // hole jege uthar pore. Sob 24h-r moddhei due hoy.
    const hp = aiHumanProfile(actor.username);
    const speedF = hp.replySpeed === "fast" ? 0.45 : hp.replySpeed === "slow" ? 1.25
      : hp.replySpeed === "veryslow" ? 1.5 : 0.85;
    const socialF = 1.15 - hp.sociability / 200; // 0.65..1.15
    mins = Math.round(mins * speedF * socialF);
    if (postAt) {
      const dh = new Date(postAt + 6 * 3600000).getUTCHours();
      const asleep = hp.chronotype === "early" ? (dh >= 23 || dh < 5)
        : hp.chronotype === "night" ? (dh >= 4 && dh < 11)
        : (dh >= 1 && dh < 7);
      if (asleep) mins += 180 + (seedHash(postId + ":wake:" + actor.username) % 300);
    }
    mins = Math.max(4, Math.min(23 * 60 + 30, mins));
  }
  return mins * 60000 + (seedHash(postId + ":" + kind + ":sec:" + i) % 60000);
}
let aiActivityAt = 0;
async function ensureAiActivity(env, { throttle = false, throttleMs = 300000, postId = null, force = false } = {}) {
  // v77: a focused postId run (comments opened) is never throttled —
  // opening a post synchronously replaces its old illogical AI comments.
  if (!postId && throttle && now() - aiActivityAt < throttleMs)
    return { posts: 0, reactionsAdded: 0, commentsAdded: 0, repliesAdded: 0, aiSeeded: aiSeedCache.count, throttled: true };
  if (!postId) aiActivityAt = now();
  const seeded = await seedAiProfiles(env, { throttle: true, chunk: 250 });
  if (seeded < 20) return { posts: 0, reactionsAdded: 0, commentsAdded: 0, repliesAdded: 0, aiSeeded: seeded };
  const t = now(), since = t - 7 * 86400000;
  const POST_COLS = `p.id, p.user_id, p.body, p.photo_id, p.photo_url, p.created_at, COALESCE(u.is_ai,0) AS author_ai, COALESCE(u.is_admin,0) AS author_admin, u.username AS author_username, u.display_name AS author_name`;
  // v77 GUARANTEED replacement queue: every post still containing a
  // pre-v77 AI comment/reply, owner posts first, then oldest first.
  // Replaced posts drop out of this query, so successive runs drain
  // ALL posts — no 7-day window, no sampling luck. (Root cause of
  // "same illogical comments": v76 only sampled last-7-days posts in
  // a 5-min-throttled background run the client never triggered.)
  const stalePosts = postId ? [] : (await env.DB.prepare(
    `SELECT ${POST_COLS} FROM posts p JOIN users u ON u.id=p.user_id
     WHERE EXISTS (SELECT 1 FROM comments c WHERE c.post_id=p.id AND
       ((c.id LIKE 'ai-comment-%' AND c.id NOT LIKE ?) OR
        (c.id LIKE 'ai-reply-%' AND c.id NOT LIKE ?)))
     ORDER BY (u.username=? OR COALESCE(u.is_admin,0)=1) DESC, p.created_at ASC LIMIT 20`)
    .bind(`ai-comment-${AI_COMMENT_VERSION}-%`, `ai-reply-${AI_COMMENT_VERSION}-%`, OWNER_USERNAME).all()).results;
  const focusPosts = postId ? (await env.DB.prepare(
    `SELECT ${POST_COLS} FROM posts p JOIN users u ON u.id=p.user_id WHERE p.id=?`)
    .bind(postId).all()).results : [];
  // Prioritised sample: owner/real first (no age limit), then AI.
  const posts = postId ? focusPosts : (await env.DB.prepare(
    `SELECT * FROM (
       SELECT p.id, p.user_id, p.body, p.photo_id, p.photo_url, p.created_at, COALESCE(u.is_ai,0) AS author_ai, COALESCE(u.is_admin,0) AS author_admin, u.username AS author_username, u.display_name AS author_name
       FROM posts p JOIN users u ON u.id=p.user_id
       WHERE p.created_at <= ? AND COALESCE(u.is_ai,0)=0
       ORDER BY (u.username='shahin_alom87' OR COALESCE(u.is_admin,0)=1) DESC, p.created_at ASC LIMIT 20)
     UNION ALL
     SELECT * FROM (
       SELECT p.id, p.user_id, p.body, p.photo_id, p.photo_url, p.created_at, COALESCE(u.is_ai,0) AS author_ai, COALESCE(u.is_admin,0) AS author_admin, u.username AS author_username, u.display_name AS author_name
       FROM posts p JOIN users u ON u.id=p.user_id
       WHERE p.created_at >= ? AND p.created_at <= ? AND u.is_ai=1
       ORDER BY p.created_at DESC LIMIT 5)
     UNION ALL
     SELECT * FROM (
       SELECT p.id, p.user_id, p.body, p.photo_id, p.photo_url, p.created_at, COALESCE(u.is_ai,0) AS author_ai, COALESCE(u.is_admin,0) AS author_admin, u.username AS author_username, u.display_name AS author_name
       FROM posts p JOIN users u ON u.id=p.user_id
       WHERE p.created_at >= ? AND p.created_at <= ? AND u.is_ai=1
       ORDER BY p.created_at ASC LIMIT 5)`).bind(t, since, t, since, t).all()).results;
  // Incomplete reply threads (3-4 replies) finish first — never stall.
  const threadPosts = postId ? [] : (await env.DB.prepare(
    `SELECT ${POST_COLS} FROM posts p JOIN users u ON u.id=p.user_id
     WHERE EXISTS (SELECT 1 FROM comments c WHERE c.post_id=p.id
       AND c.parent_id IS NULL AND c.id LIKE ? AND c.body LIKE '%?%'
       AND (SELECT COUNT(*) FROM comments x WHERE x.parent_id=c.id AND x.id LIKE ?) BETWEEN 3 AND 4)
     ORDER BY p.created_at ASC LIMIT 10`)
    .bind(`ai-comment-${AI_COMMENT_VERSION}-%`, `ai-reply-${AI_COMMENT_VERSION}-%`).all()).results;
  const uniqPosts = [...new Map([...threadPosts, ...stalePosts, ...posts].map((x) => [x.id, x])).values()];
  if (!uniqPosts.length) return { posts: 0, reactionsAdded: 0, commentsAdded: 0, repliesAdded: 0 };
  const ids = uniqPosts.map((p) => p.id), ph = ids.map(() => "?").join(",");
  const existingR = new Set(((await env.DB.prepare(
    `SELECT post_id, user_id FROM reactions WHERE post_id IN (${ph}) AND user_id LIKE 'ai-user-%'`).bind(...ids).all()).results)
    .map((x) => x.post_id + "|" + x.user_id));
  const existingRows = (await env.DB.prepare(
    `SELECT id, post_id, user_id, parent_id, body, created_at FROM comments WHERE post_id IN (${ph}) AND (id LIKE 'ai-comment-%' OR id LIKE 'ai-reply-%')`).bind(...ids).all()).results;
  // v76: replace pre-v76 AI comments + replies on sampled recent posts with
  // logical ones (deterministic id version bump). Old notification ids are
  // reused below, so owners are not re-notified for replaced comments.
  const oldCommentIds = existingRows.filter((x) =>
    (x.id.startsWith('ai-comment-') && !x.id.startsWith(`ai-comment-${AI_COMMENT_VERSION}-`)) ||
    (x.id.startsWith('ai-reply-') && !x.id.startsWith(`ai-reply-${AI_COMMENT_VERSION}-`))).map((x) => x.id);
  let commentsReplaced = 0; // deletes execute after quota claim below
  const existingC = new Set(existingRows.filter((x) => x.id.startsWith(`ai-comment-${AI_COMMENT_VERSION}-`)).map((x) => x.id));
  // v89 total sampled-row caps per post (actor pool grows as seeding
  // fills, so slot-only sampling could add a fresh sample each stage).
  const existingReactCount = new Map(), existingCommentCount = new Map();
  for (const k of existingR) { const pid = k.split("|")[0];
    existingReactCount.set(pid, (existingReactCount.get(pid) || 0) + 1); }
  for (const x of existingRows)
    if (!x.parent_id && x.id.startsWith(`ai-comment-${AI_COMMENT_VERSION}-`))
      existingCommentCount.set(x.post_id, (existingCommentCount.get(x.post_id) || 0) + 1);
  const existingNotif = new Map();
  for (const n of (await env.DB.prepare(
    `SELECT entity_id, type, COUNT(*) AS n FROM notifications
     WHERE entity_id IN (${ph}) AND id LIKE 'ai-act-%' GROUP BY entity_id, type`).bind(...ids).all()).results)
    existingNotif.set(n.entity_id + "|" + (n.type === "comment" ? "comment" : "reaction"),
      (existingNotif.get(n.entity_id + "|" + (n.type === "comment" ? "comment" : "reaction")) || 0) + n.n);
  const existingReplies = new Set(existingRows.filter((x) => x.id.startsWith(`ai-reply-${AI_COMMENT_VERSION}-`)).map((x) => x.id));
  const existingBodyById = new Map(existingRows.map((x) => [x.id, x.body]));
  const usedBodies = new Map();
  for (const x of existingRows) {
    if (!x.id.startsWith(`ai-comment-${AI_COMMENT_VERSION}-`) && !x.id.startsWith(`ai-reply-${AI_COMMENT_VERSION}-`)) continue;
    if (!usedBodies.has(x.post_id)) usedBodies.set(x.post_id, new Set());
    usedBodies.get(x.post_id).add(x.body);
  }
  const stmts = [];
  let reactionsAdded = 0, commentsAdded = 0, repliesAdded = 0, writeUnits = 0;
  // v89: weighted write-unit budget per run (was 2200 statements!).
  // Background run <=900 units, admin explicit <=3000. Counts are
  // virtual (aiEngagementTotals); stored rows are a sampled subset.
  const RUN_BUDGET = force ? 6000 : 900;
  const sampledSlots = (total, cap) => {
    if (cap >= total) return null; // all slots
    const set = new Set();
    for (let k = 0; k < cap; k++) set.add(Math.floor(k * total / cap));
    return set;
  };
  // Actor pool: first 4000 profiles — stable forever, so the
  // deterministic schedule never changes as seeding fills.
  const actorPool = Math.min(4000, seeded);
  for (const post of uniqPosts) {
    if (writeUnits >= RUN_BUDGET) break;
    const { reactTotal, commentTotal, isOwner: isOwnerPost } = aiEngagementTotals(post);
    const h = seedHash("activity:" + post.id);
    // Stored sample caps (displayed totals stay full via virtual count):
    // reactions owner 20 / real 16 / AI 12; comments owner all (40-60
    // visible) / real 20 / AI 10, evenly spaced over the schedule.
    const reactCap = isOwnerPost ? 20 : post.author_ai ? 12 : 16;
    const commentCap = isOwnerPost ? commentTotal : post.author_ai ? 10 : 20;
    const reactSample = sampledSlots(reactTotal, reactCap);
    const commentSample = sampledSlots(commentTotal, commentCap);
    // Sample 260 actors deterministically (stride walk, coprime step) —
    // never sort/scan 80,000. Distinct indices => distinct actors.
    const startAt = h % actorPool;
    // v80: kara react/comment korbe setao uniform na — sociable,
    // talkative, khushi mood-er manush age ashe, lurker-ra kom,
    // nijer interest-er post-e agroho beshi.
    const actorScore = (a) => {
      const hp = aiHumanProfile(a.username);
      const mood = aiMoodOf(a.username, post.created_at, a.trait);
      return (seedHash(post.id + a.username) % 1000) / 1000
        + hp.sociability / 160 + hp.talkative / 300
        + (mood === "khushi" ? 0.18 : mood === "busy" || mood === "klanto" ? -0.22 : 0)
        + (hp.interests.some((x) => (post.body || "").toLowerCase().includes(x.toLowerCase())) ? 0.25 : 0);
    };
    const actorPool80 = Array.from({ length: 260 }, (_, k) => aiProfileAt((startAt + k * 7919) % actorPool))
      .filter((a) => a.id !== post.user_id);
    const actorScores = new Map(actorPool80.map((a) => [a.id, actorScore(a)]));
    const actors = actorPool80.sort((a, b) => actorScores.get(b.id) - actorScores.get(a.id));
    const notifyReal = !post.author_ai;
    let postReacts = 0, postComments = 0;
    if (!usedBodies.has(post.id)) usedBodies.set(post.id, new Set());
    const used = usedBodies.get(post.id);
    // v70: question slots i%5<2 (~40%); record scheduled parents so
    // replies can attach whether the parent was inserted this run or
    // in an earlier catch-up run.
    const questionParents = [];
    let qOrdinal = 0;
    for (let i = 0; i < commentTotal; i++) {
      const actor = actors[(i * 37 + 3) % actors.length]; // coprime stride: distinct commenters
      const cid = `ai-comment-${AI_COMMENT_VERSION}-${post.id}-${actor.id}`;
      const at = post.created_at + aiActivityOffset(post.id, "comment", i, commentTotal, actor, post.created_at);
      const isQuestion = i % 5 < 2;
      if (isQuestion) questionParents.push({ i, q: qOrdinal++, cid, actor, at });
      if (postComments >= 20 || writeUnits >= RUN_BUDGET) continue;
      if (commentSample && !commentSample.has(i)) continue;
      if ((existingCommentCount.get(post.id) || 0) + postComments >= commentCap) continue;
      if (at > t || existingC.has(cid)) continue;
      let text = aiLogicalComment(post, actor, i, 0, isQuestion);
      for (let attempt = 1; attempt <= 20 && used.has(text); attempt++)
        text = aiLogicalComment(post, actor, i, attempt, isQuestion);
      if (used.has(text)) continue; // never duplicate a comment on one post
      used.add(text); existingC.add(cid); existingBodyById.set(cid, text);
      stmts.push(env.DB.prepare("INSERT OR IGNORE INTO comments(id,post_id,user_id,body,created_at,parent_id) VALUES(?,?,?,?,?,NULL)")
        .bind(cid, post.id, actor.id, text, at));
      writeUnits += AI_WRITE_COST.comment;
      if (notifyReal && (existingNotif.get(post.id + "|comment") || 0) + postComments < 5) { stmts.push(env.DB.prepare(
        "INSERT OR IGNORE INTO notifications(id,user_id,actor_id,type,entity_id,is_read,created_at) VALUES(?,?,?,?,?,0,?)")
        .bind(`ai-act-c-${post.id}-${actor.id}`, post.user_id, actor.id, "comment", post.id, at));
        writeUnits += AI_WRITE_COST.notification; }
      commentsAdded++; postComments++;
    }
    // v70 replies: 40% question faka, 40% 1-2 reply, 20% onek (5-12).
    // Human timing: each reply lands minutes-hours after its parent.
    // Author reply sometimes — only when the post author is AI (never
    // impersonate a real/owner account).
    let postReplies = 0; // v89 per-run cap 120 (distribution preserved over runs)
    const existingReplyCount = new Map();
    for (const x of existingRows)
      if (x.parent_id && x.id.startsWith(`ai-reply-${AI_COMMENT_VERSION}-`))
        existingReplyCount.set(x.parent_id, (existingReplyCount.get(x.parent_id) || 0) + 1);
    // Orphan question parents: stored under an earlier actor pool, so
    // they are not in questionParents anymore — still complete their
    // replies (3-4 replies must finish to the 5-12 bucket, never stall).
    const knownParents = new Set(questionParents.map((x) => x.cid));
    for (const x of existingRows) {
      if (x.post_id !== post.id || x.parent_id || knownParents.has(x.id)) continue;
      if (!x.id.startsWith(`ai-comment-${AI_COMMENT_VERSION}-`)) continue;
      if (!/[?？]/.test(x.body || "")) continue;
      const have = existingReplyCount.get(x.id) || 0;
      const h = seedHash(x.id + ":qreplies");
      const desired = have >= 3 ? Math.max(have, 5 + (h % 8))
        : have > 0 ? have
        : (h % 100) < 40 ? 0 : (h % 100) < 80 ? 1 + (h % 2) : 5 + (h % 8);
      if (desired > have) questionParents.push({ i: h % 997, q: h % 997, cid: x.id,
        actor: { id: x.user_id }, at: x.created_at, desired });
    }
    for (const parent of questionParents) {
      if (postReplies >= 120 || writeUnits >= RUN_BUDGET) break;
      if (parent.at > t || !existingC.has(parent.cid)) continue;
      const haveReplies = existingReplyCount.get(parent.cid) || 0;
      const desiredReplies = Math.max(
        parent.desired !== undefined ? parent.desired : aiReplyCount(post, parent.q, qOrdinal),
        haveReplies >= 3 ? 5 + (seedHash(parent.cid + ":qreplies") % 8) : haveReplies);
      let parentRepliesAdded = 0;
      for (let rIdx = 0; rIdx < desiredReplies && postReplies < 120 && writeUnits < RUN_BUDGET; rIdx++) {
        if ((existingReplyCount.get(parent.cid) || 0) + parentRepliesAdded >= desiredReplies) break;
        const authorReply = !!post.author_ai && rIdx === 0 &&
          seedHash(post.id + ":author-reply:" + parent.q) % 3 === 0;
        let actor = authorReply
          ? { id: post.user_id, username: post.author_username, displayName: post.author_name, city: "ঢাকা", interest: "আড্ডা" }
          : actors[(parent.i * 53 + rIdx * 29 + 11) % actors.length];
        if (!authorReply && (actor.id === parent.actor.id || actor.id === post.user_id))
          actor = actors[(parent.i * 53 + rIdx * 29 + 47) % actors.length];
        const rid = `ai-reply-${AI_COMMENT_VERSION}-${parent.cid}-${actor.id}-${rIdx}`;
        const rsp = aiHumanProfile(actor.username).replySpeed;
        const gapMins = Math.round((12 + (seedHash(rid) % 150) + rIdx * (25 + (seedHash(rid + ":gap") % 80)))
          * (rsp === "fast" ? 0.4 : rsp === "slow" ? 1.8 : rsp === "veryslow" ? 2.6 : 1));
        const at = parent.at + gapMins * 60000;
        if (at > t || existingReplies.has(rid)) continue;
        let text = aiReplyText(post, existingBodyById.get(parent.cid) || "", actor, rIdx, 0, authorReply);
        for (let attempt = 1; attempt <= 24 && used.has(text); attempt++)
          text = aiReplyText(post, existingBodyById.get(parent.cid) || "", actor, rIdx, attempt, authorReply);
        if (used.has(text)) continue; // duplicate reply tail-jora diye na, skip
        used.add(text); existingReplies.add(rid);
        stmts.push(env.DB.prepare("INSERT OR IGNORE INTO comments(id,post_id,user_id,body,created_at,parent_id) VALUES(?,?,?,?,?,?)")
          .bind(rid, post.id, actor.id, text, at, parent.cid));
        writeUnits += AI_WRITE_COST.comment;
        commentsAdded++; repliesAdded++; postReplies++; parentRepliesAdded++;
      }
    }
    for (let i = 0; i < reactTotal && postReacts < 20 && writeUnits < RUN_BUDGET; i++) {
      if (reactSample && !reactSample.has(i)) continue;
      if ((existingReactCount.get(post.id) || 0) + postReacts >= reactCap) continue;
      const actor = actors[i % actors.length];
      const at = post.created_at + aiActivityOffset(post.id, "react", i, reactTotal, actor, post.created_at);
      if (at > t || existingR.has(post.id + "|" + actor.id)) continue;
      const type = aiReactionType(post, actor, i);
      stmts.push(env.DB.prepare("INSERT OR IGNORE INTO reactions(post_id,user_id,type,created_at) VALUES(?,?,?,?)")
        .bind(post.id, actor.id, type, at));
      writeUnits += AI_WRITE_COST.reaction;
      if (notifyReal && (existingNotif.get(post.id + "|reaction") || 0) + postReacts < 10) { stmts.push(env.DB.prepare(
        "INSERT OR IGNORE INTO notifications(id,user_id,actor_id,type,entity_id,is_read,created_at) VALUES(?,?,?,?,?,0,?)")
        .bind(`ai-act-r-${post.id}-${actor.id}`, post.user_id, actor.id, type === "like" ? "like" : "reaction", post.id, at));
        writeUnits += AI_WRITE_COST.notification; }
      reactionsAdded++; postReacts++;
    }
  }
  // Quota guard: claim weighted units BEFORE any write (deletes +
  // inserts together, so replacement never half-executes). Exhausted
  // budget => pause AI activity until tomorrow, user features intact.
  const totalUnits = writeUnits + oldCommentIds.length * AI_WRITE_COST.comment;
  if (totalUnits > 0 && !(await aiWriteClaim(env, totalUnits, { force })))
    return { posts: uniqPosts.length, reactionsAdded: 0, commentsAdded: 0,
      repliesAdded: 0, commentsReplaced: 0, aiSeeded: seeded, quota: true };
  if (oldCommentIds.length) {
    for (let i = 0; i < oldCommentIds.length; i += 100) {
      const chunk = oldCommentIds.slice(i, i + 100);
      await env.DB.prepare(`DELETE FROM comments WHERE id IN (${chunk.map(() => "?").join(",")})`).bind(...chunk).run();
    }
    commentsReplaced = oldCommentIds.length;
  }
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
  return { posts: uniqPosts.length, reactionsAdded, commentsAdded, repliesAdded,
    commentsReplaced, aiSeeded: seeded, writeUnits: totalUnits };
}
const detectLang = (text) => {
  if (/[\u0980-\u09FF]/.test(text)) return "bn";
  if (/\b(kemon|acho|tumi|ami|ki|koro|korcho|bhalo|valo|dhonnobad|kothay|keno|hobe|lagbe|chai|bolo|shuno|ajke|ekhon|amar|tomar|vai|apu|na|hae|hmm|accha|thik|ache|khub|onek|video|upload|kivabe|kore|khaiso|khawa|gelam|jacchi|bolchi|shunchi|moja|khushi|khobor|plan|cha|ghum|ratri|sokal|bondhu|adda|tarpor|details)\b/i.test(text)) return "roman";
  return "en";
};
// v88: FNV low bits correlate for similar seeds ("hi|ai.arif|0" vs
// "hi|ai.tanvir|0") — alada AI-o ek-i reply dito, robotic lagto.
// Murmur finalizer avalanche diye pool pick sobar alada hoy.
const pickBySeed = (arr, seedText) => {
  let h = seedHash(seedText);
  h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16;
  return arr[(h >>> 0) % arr.length];
};
function aiPersonaOf(user) {
  try { return JSON.parse(user.ai_persona || "{}"); } catch { return {}; }
}
// Human-like chat (v67): owner style — short Roman Bangla, casual,
// slang, half-sentences, emoji only sometimes (~30%), direct answer
// first. No formal/lomba sajano sentence, no generic English unless
// the user wrote a full English sentence. Bangla script in -> short
// Bangla script out; Roman/short greeting -> Roman Bangla out.
const AI_CITY_ROMAN = { "ঢাকা": "dhaka", "চট্টগ্রাম": "chattogram", "খুলনা": "khulna", "সিলেট": "sylhet", "রাজশাহী": "rajshahi", "বরিশাল": "barishal", "কুমিল্লা": "cumilla", "ময়মনসিংহ": "mymensingh", "নারায়ণগঞ্জ": "narayanganj", "গাজীপুর": "gazipur", "রংপুর": "rangpur", "কক্সবাজার": "cox's bazar", "যশোর": "jashore", "টাঙ্গাইল": "tangail", "বগুড়া": "bogura", "দিনাজপুর": "dinajpur" };
function aiChatLang(message) {
  if (/[\u0980-\u09FF]/.test(message)) return "bn";
  const words = message.toLowerCase().replace(/[^a-z\s']/g, " ").split(/\s+/).filter(Boolean);
  const roman = /\b(kemon|acho|tumi|ami|ki|koro|korcho|valo|bhalo|kothay|keno|bolo|ajke|ekhon|amar|tomar|tor|vai|apu|accha|hm|hmm|khaiso|cha|ghum|tarpor|nam|ase|ache|na|hae|tai|naki|sotti|oii|haii|koro|korba|hobe|lagbe|chai|shuno|bondhu|adda|mon|kharap|khobor|gelam|jacchi|bolchi|shunchi|moja|khushi|plan|ratri|sokal|dhonnobad|kivabe|kore|khawa|details|single|prem|bf|number|dao|dekha|chobi|boyosh|bari|thako|thakis)\b/;
  if (words.length >= 4 && !roman.test(message.toLowerCase()) &&
      /\b(the|you|your|are|how|what|where|when|why|today|please|thanks|thank|doing|going|have|with|this|that)\b/.test(message.toLowerCase()))
    return "en";
  return "roman";
}
// PERMANENT CHAT PATTERN TRAINING (v79): Messenger/Instagram-e manush
// jevabe reply dey sei public/common human pattern — private chat
// scrape na, karo personal message copy na. Intent bujhe short reply:
// greeting, late-reply, busy, plan, taka, help, story/dp, choice,
// opinion, exam/office, osustho, eid/roja, current/net, game, reel,
// call/voice, secret, advice, haha, agree/disagree, bye... Language
// mirror (Roman/Bangla), direct answer first, prosno back, emoji majhe
// majhe. Future sob AI chat reply ei pattern-ei cholbe. Insult/praise/
// love/bored/sad emotion engine (aiEmotionReply) age handle kore.
const AI_CHAT_PATTERNS = [
  // Late reply / seen kore rekhe dise — Messenger-er sobcheye common jhogra.
  [/(reply (dao|diso|dila) na|seen kore|online thekeo|msg dekho na|message dekho na|রিপ্লাই দাও না|সিন করে)/,
    ["are sorry, phone hate chilo na", "seen kore vule gesilam 🙂 bolo ekhn", "busy chilam vai, rag koiro na"],
    ["আরে সরি, ফোন হাতে ছিল না", "সিন করে ভুলে গেছিলাম 🙂 বলো এখন"]],
  [/(busy acho|busy naki|bestto|ব্যস্ত)/,
    ["na na, bolo bolo", "ektu busy, tumi bolo shuni", "free achi, ki hoise"],
    ["না না, বলো বলো", "একটু ব্যস্ত, তুমি বলো শুনি"]],
  [/(plan ki|kalke ki korba|weekend|plan ache|প্ল্যান|কালকে কী)/,
    ["plan nai, bashay adda hobe", "kalke dekha jak, tumi ki korba", "weekend mane ghum ar cha 🙂"],
    ["প্ল্যান নাই, বাসায় আড্ডা হবে", "কালকে দেখা যাক, তুমি কী করবা"]],
  [/(taka dao|taka lagbe|loan|dhar dao|টাকা দাও|টাকা লাগবে|ধার)/,
    ["taka thakle to nijei borolok hoitam 🤣", "amar kache taka nai vai, sotti", "bkash faka, onno kauke bolo"],
    ["টাকা থাকলে তো নিজেই বড়লোক হইতাম 🤣", "আমার কাছে টাকা নাই ভাই, সত্যি"]],
  [/(help koro|ekta kaj|help lagbe|সাহায্য|একটা কাজ)/,
    ["bolo ki kaj, pari naki dekhi", "hm bolo, ki help lagbe", "kaj ta bolo age"],
    ["বলো কী কাজ, পারি নাকি দেখি", "হুম বলো, কী হেল্প লাগবে"]],
  [/(story diso|story dila|dp sundor|profile pic|post diso|স্টোরি|ডিপি)/,
    ["tnx 🙂 tumi dekhso taile", "ha dilam, kemon hoise bolo", "story te react dila na kintu"],
    ["ধন্যবাদ 🙂 তুমি দেখছো তাইলে", "হ্যাঁ দিলাম, কেমন হইছে বলো"]],
  [/(cha naki coffee|coffee naki cha|চা নাকি কফি)/,
    ["cha, obosshoi cha", "ami cha team 🙂 tumi?", "coffee majhe majhe, cha protidin"],
    ["চা, অবশ্যই চা", "আমি চা টিম 🙂 তুমি?"]],
  [/(pahar naki somudro|পাহাড় নাকি সমুদ্র)/,
    ["somudro, dheu dekhle mon valo hoy", "pahar, thanda hawa best 🙂 tumi?"],
    ["সমুদ্র, ঢেউ দেখলে মন ভালো হয়", "পাহাড়, ঠান্ডা হাওয়া বেস্ট 🙂 তুমি?"]],
  [/(bristi naki rod|বৃষ্টি নাকি রোদ)/,
    ["bristi, khichuri shoho best", "rod, bristi te vijte valo lage na"],
    ["বৃষ্টি, খিচুড়ি সহ বেস্ট", "রোদ, বৃষ্টিতে ভিজতে ভালো লাগে না"]],
  [/(ki mone hoy|valo naki kharap|opinion|কী মনে হয়)/,
    ["amar mone hoy valoi hobe, tumi ki bolo?", "kharap hobe na, amar bissas"],
    ["আমার মনে হয় ভালোই হবে, তুমি কী বলো?"]],
  [/(khobor shunso|janos ki hoise|shunso naki|খবর শুনছো|জানোস)/,
    ["na to, ki hoise bolo", "ki khobor, bolo bolo", "shuni nai, details dao"],
    ["না তো, কী হইছে বলো", "কী খবর, বলো বলো"]],
  [/(porikkha (kemon|hoise|disi|dilam)|exam (kemon|done|hoise)|পরীক্ষা কেমন|পরীক্ষা হইছে)/,
    ["kemon hoilo tomar? pass hobe inshallah", "valo hoise nishchoi, tension nio na"],
    ["কেমন হইলো তোমার? পাস হবে ইনশাআল্লাহ"]],
  [/(porikkha|exam|class ache|assignment|পরীক্ষা|ক্লাস)/,
    ["porikkha kobe? pora hoise?", "uff exam mane pera", "valo kore poro, pass hobe inshallah"],
    ["পরীক্ষা কবে? পড়া হইছে?", "উফ পরীক্ষা মানে পেরা"]],
  [/(office|kaj er chap|boss|অফিস|বস)/,
    ["office mane pera vai", "boss abar ki bollo", "kaj sesh hoile cha khaio"],
    ["অফিস মানে পেরা ভাই", "বস আবার কী বললো"]],
  [/(osustho|jor asche|matha betha|klanto|tired|অসুস্থ|জ্বর|মাথা ব্যথা|ক্লান্ত)/,
    ["allah, ekhn kemon acho?", "oshudh khaiso? rest nao", "jor hoile pani beshi khao, thik hobe"],
    ["আল্লাহ, এখন কেমন আছো?", "ওষুধ খাইছো? রেস্ট নাও"]],
  [/(eid mubarak|eid|ঈদ)/,
    ["eid mubarak 🙂 salami koi", "eid mubarak, ki plan ajke"],
    ["ঈদ মোবারক 🙂 সালামি কই"]],
  [/(roja|ramadan|রোজা|রমজান)/,
    ["roja rakhso? iftar ki diye", "roja te iftar best, tai na"],
    ["রোজা রাখছো? ইফতার কী দিয়ে"]],
  [/(jummah|জুম্মা)/,
    ["jummah mubarak, doa koiro", "jummah mubarak 🙂"],
    ["জুম্মা মোবারক, দোয়া কইরো"]],
  [/(current nai|load shedding|biddut nai|কারেন্ট নাই|বিদ্যুৎ)/,
    ["current gele gorom e sesh", "amader ekhaneo nai, pera", "charge ache to phone e?"],
    ["কারেন্ট গেলে গরমে শেষ", "আমাদের এখানেও নাই, পেরা"]],
  [/(net slow|mb sesh|charge nai|wifi nai|নেট স্লো|চার্জ নাই)/,
    ["net slow hoile matha gorom hoy", "charge dao age, pore adda", "mb sesh mane duniya sesh 🤣"],
    ["নেট স্লো হইলে মাথা গরম হয়", "চার্জ দাও আগে, পরে আড্ডা"]],
  [/(free fire|pubg|game khel|গেম)/,
    ["game e ami noob vai 🤣", "rank koto tomar?", "khela sesh kore adda dao"],
    ["গেমে আমি নুব ভাই 🤣", "র‍্যাংক কত তোমার?"]],
  [/(reel pathao|video pathao|reel dekho|রিল পাঠাও|ভিডিও পাঠাও)/,
    ["reel pathaila naki, dekhi", "funny reel hoile pathao", "video ta dekhe hasi paisi 🤣"],
    ["রিল পাঠাইলা নাকি, দেখি", "ফানি রিল হইলে পাঠাও"]],
  [/(call dao|voice dao|voice message|কল দাও|ভয়েস)/,
    ["na parbo na, ekhanei lekho", "call hobe na, msg ei bolo", "voice na, likhe bolo shuni"],
    ["না পারবো না, এখানেই লেখো", "কল হবে না, মেসেজেই বলো"]],
  [/(kauke bolo na|ekta kotha boli|secret|কাউকে বলো না|গোপন)/,
    ["bolo, kauke bolbo na", "secret safe amar kache 🙂 bolo", "hm bolo shuni, keu janbe na"],
    ["বলো, কাউকে বলবো না", "সিক্রেট সেফ আমার কাছে 🙂 বলো"]],
  [/(ki korbo bolo|suggestion dao|advice|কী করবো বলো|পরামর্শ)/,
    ["age thanda mathay vabo, tarpor bolo", "amar mone hoy wait koro ektu", "details bolo, tarpor boli"],
    ["আগে ঠান্ডা মাথায় ভাবো, তারপর বলো", "আমার মনে হয় ওয়েট করো একটু"]],
  [/(bashay sobai|family kemon|baba ma|বাসায় সবাই|পরিবার)/,
    ["alhamdulillah sobai valo, tomar bashay?", "sobai valo ache 🙂 tumi bolo"],
    ["আলহামদুলিল্লাহ সবাই ভালো, তোমার বাসায়?", "সবাই ভালো আছে 🙂 তুমি বলো"]],
  [/(thik bolsila|thik bolso|ek mot|ঠিক বলছিলা|একমত)/,
    ["hm, ami jantam", "tai to bollam agei", "dekhsila, amar kothai thik hoilo"],
    ["হুম, আমি জানতাম", "তাই তো বললাম আগেই"]],
  [/(ek mot na|mani na|vul bolso|একমত না|ভুল বলছো)/,
    ["keno, bujhaye bolo to", "accha tomar logic shuni", "hm, hoite pare, bolo dekhi"],
    ["কেন, বুঝায়ে বলো তো", "আচ্ছা তোমার লজিক শুনি"]],
  [/(birthday|jonmodin|জন্মদিন)/,
    ["happy birthday 🎂 treat koi", "jonmodin mane cake, cake koi vai", "doa roilo, valo thako"],
    ["হ্যাপি বার্থডে 🎂 ট্রিট কই", "জন্মদিন মানে কেক, কেক কই ভাই"]],
  [/(pore kotha hobe|pore bolbo|busy achi pore|পরে কথা হবে)/,
    ["accha, pore bolo", "thik ache, free hoile msg dio", "hm, ami achi ekhanei"],
    ["আচ্ছা, পরে বলো", "ঠিক আছে, ফ্রি হইলে মেসেজ দিও"]],
  [/(omg|oh my god|allah go|ওমা|আল্লাহ গো)/,
    ["ki hoilo abar", "omg ken, bolo bolo", "sotti naki, tarpor?"],
    ["কী হইলো আবার", "সত্যি নাকি, তারপর?"]],
  [/^\s*(haha|hahaha|hehe|lol|হাহা|হিহি)[\s.!🤣😂]*$/,
    ["haso ken 🤣 ki hoilo", "haha, moja paiso bujhi", "hashi thamse na dekhi"],
    ["হাসো কেন 🤣 কী হইলো", "হাহা, মজা পাইছো বুঝি"]],
  [/(kire|ki obostha|sup\b|কিরে|কী অবস্থা)/,
    ["ei to, tui bol", "obostha valoi, tor ki khobor", "kire, etodin por mone porlo"],
    ["এই তো, তুই বল", "অবস্থা ভালোই, তোর কী খবর"]],
];
function aiProfileReplyBase(user, message, history = [], senderName = "", trait = "friendly") {
  const p = aiPersonaOf(user);
  const romanName = (user.username || "").replace(/^ai\./, "").replace(/\d+$/, "") || "bondhu";
  const bnName = (user.display_name || "বন্ধু").split(" ")[0];
  const lang = aiChatLang(message), m = " " + message.toLowerCase().trim() + " ";
  const cityR = AI_CITY_ROMAN[p.city] || "dhaka", cityB = p.city || "ঢাকা";
  const prevAi = history.filter((h) => h.fromAi).map((h) => h.body);
  const seed = message + "|" + user.username + "|" + history.length;
  const pick = (pool, salt = "") => {
    const fresh = pool.filter((x) => !prevAi.slice(-6).includes(x));
    return pickBySeed(fresh.length ? fresh : pool, salt ? seed + "|" + salt : seed);
  };
  // s(roman, bangla, english) — short pools only, direct answer first.
  const s = (roman, bn, en) => pick(lang === "bn" ? bn : lang === "en" ? (en || roman) : roman);
  const has = (re) => re.test(m);
  const att = trait === "attitude";

  if (has(/(tumi ki (ai|robot|bot)|are you (an? )?(ai|robot|bot|real|human)|তুমি কি (ai|রোবট|মানুষ)|real manush|asol manush|manush naki|robot naki)/))
    return s(["hm, profile e ai lekha achei 🙂 bolo ekhn", "ha ai, badge e lekha ache. bolo ki bolba"],
      ["হুম, প্রোফাইলে ai লেখা আছেই 🙂 বলো এখন"], ["yeah, badge says ai 🙂 anyway, bolo"]);
  if (has(/^\s*(ha|hae|hm|hmm|hum|accha|ok|okay|thik ache|tai naki|sotti|tarpor|keno|na|nah|হ্যাঁ|হুম|আচ্ছা|সত্যি|তারপর|কেন|না)\s*[.!?]*\s*$/))
    return s(["hm", "accha", "tai naki 🙂", "tarpor?", "haha accha", "sotti?", "hm bolo", "o accha", "bujhlam", "hm hm, bolo"],
      ["হুম", "আচ্ছা", "তাই নাকি 🙂", "তারপর?", "হাহা আচ্ছা", "বুঝলাম", "হুম হুম, বলো"], ["hm", "oh really", "and then?", "haha ok"]);
  if (has(/(assalamu|salam|ওয়ালাইকুম|আসসালামু)/))
    return s(["walaikum assalam, bolo", "assalamu alaikum 🙂 kemon acho"],
      ["ওয়ালাইকুম আসসালাম, বলো"], ["walaikum assalam, bolo"]);
  if (has(/(good morning|shuvo sokal|শুভ সকাল|suprovat)/))
    return s(["shuvo sokal, ghum hoise?", "sokal sokal 🙂 cha khaiso?"],
      ["শুভ সকাল, ঘুম হইছে?"], ["morning, slept well?"]);
  if (has(/(good night|shuvo ratri|শুভ রাত্রি|ghumabo|ghumate)/))
    return s(["accha ghumao, kal kotha hobe", "shuvo ratri 🙂"],
      ["আচ্ছা ঘুমাও, কাল কথা হবে"], ["ok sleep, talk tomorrow"]);
  if (has(/^\s*(h+i+|hai+|hello+|hey+|o+i+|yo|হাই+|হ্যালো)\b/))
    return att
      ? s(["haii 😌 bolo", "hm bolo", "oii, ki bolo", "bolo, shunchi", "hm, ki bolo", "bolo, ki khobor"],
          ["হাই, বলো", "হুম বলো", "বলো, শুনছি", "হুম, কী বলো", "বলো, কী খবর", "হাই, শুনছি বলো"], ["hey, bolo"])
      : s(["haii, bolo bolo", "oii 🙂 ki khobor", "hai, kemon acho", "oii oii, bolo",
           "hai, ki khobor tomar", "oii, bolo ki bolba", "haii, adda hobe naki", "ki obostha, bolo"],
        ["হাই, বলো বলো", "কী খবর", "হাই, কেমন আছো", "ওই, বলো কী বলবা", "হাই, আড্ডা হবে নাকি", "ওই ওই, বলো", "হাই, কী অবস্থা"], ["hey, what's up"]);
  // Combined prosno: duitar-i direct uttor age, prosno back pore.
  if (has(/(kemon acho|kemon aso|কেমন আছো)/) && has(/(ki koro|ki korcho|ki korteso|কী করো|কী করছো)/))
    return s(["valo achi, boshe achi. tumi kemon acho?", "alhamdulillah valo, cha khacchi. tumi ki koro",
              "valo achi, scroll kortesi. tumi kemon acho?", "ei to valo, gan shunchi. tumi ki koro",
              "valo achi, adda dicchi. tomar ki khobor?", "alhamdulillah, boshe cha khacchi. tumi bolo"],
      ["ভালো আছি, বসে আছি। তুমি কেমন আছো?", "আলহামদুলিল্লাহ ভালো, চা খাচ্ছি। তুমি কী করো"],
      ["i'm good, just sitting. you?"]);
  if (has(/(koyta baje|time koto|কয়টা বাজে|সময় কত)/)) {
    const dh = new Date(now() + 6 * 3600000);
    const hh = dh.getUTCHours() % 12 || 12, mm = String(dh.getUTCMinutes()).padStart(2, "0");
    return lang === "bn" ? `এখন ${hh}:${mm} বাজে` : `ekhn ${hh}:${mm} baje`;
  }
  if (has(/(ajke ki bar|ki bar ajke|আজকে কী বার|কী বার আজকে)/)) {
    const days = ["robibar", "sombar", "mongolbar", "budhbar", "brihospotibar", "shukrobar", "shonibar"];
    const daysBn = ["রবিবার", "সোমবার", "মঙ্গলবার", "বুধবার", "বৃহস্পতিবার", "শুক্রবার", "শনিবার"];
    const di = new Date(now() + 6 * 3600000).getUTCDay();
    return lang === "bn" ? `আজকে ${daysBn[di]}` : `ajke ${days[di]}`;
  }
  if (has(/(kothay acho|koi acho|kothay aso|কোথায় আছো|কই আছো)/))
    return s(["bashay achi, tumi koi?", "bashay boshe achi, tumi kothay", "bashay e, cha khacchi. tumi koi?",
              "ei to bashay, adda dicchi. tumi kothay acho?", "bashay achi, scroll kortesi. tumi?"],
      ["বাসায় আছি, তুমি কই?", "বাসায় বসে আছি, তুমি কোথায়", "এই তো বাসায়, তুমি কই?"], ["bashay achi, tumi koi?"]);
  if (has(/(ki khaiso|ki khaila|ki kheyecho|কী খাইছো|কী খেয়েছো)/))
    return s(["bhaat khaisi, tumi ki khaila?", "cha ar biscuit khaisi, tumi?", "khichuri khaisi ajke, tumi ki khaila?",
              "dim bhaat khaisi, simple. tumi?", "ekhono khawa hoy nai, tumi khaiso?"],
      ["ভাত খাইছি, তুমি কী খাইলা?", "চা আর বিস্কুট খাইছি, তুমি?", "খিচুড়ি খাইছি আজকে, তুমি কী খাইলা?"], ["bhaat khaisi, tumi?"]);
  if (has(/(cha khaba|coffee khaba|cha khao|coffee khao|চা খাবা|কফি খাবা)/))
    return s(["ha cha khabo, tumi banaba naki", "cha hoile na kori na 🙂 dao", "cha khabo, dokan er cha naki bashar?",
              "oboshshoi, cha chara adda jome na", "ha dao, chini kom dio"],
      ["হ্যাঁ চা খাবো, তুমি বানাবা নাকি", "চা হইলে না করি না, দাও", "অবশ্যই, চা ছাড়া আড্ডা জমে না"], ["ha cha khabo"]);
  if (has(/(kemon acho|kemon aso|how are you|কেমন আছো|kemon cholche|ki khobor|কী খবর)/))
    return s(["valo achi, tumi?", "ei to cholche, tumi bolo", "alhamdulillah valo 🙂 tumi?",
              "valo, tomar ki obostha", "valo achi, ajke ektu klanto. tumi?",
              "ei to, cha kheye boshe achi. tumi kemon acho?", "valo valo, bolo ki khobor tomar"],
      ["ভালো আছি, তুমি?", "এই তো চলছে, তুমি বলো", "ভালো, তোমার কী অবস্থা",
       "ভালো আছি, আজকে একটু ক্লান্ত। তুমি?"], ["i'm good, you?"]);
  if (has(/(ki korla|ki korlen|saradin ki|সারাদিন কী|কী করলা)/))
    return s(["boshe chilam, cha khailam, adda dilam. tumi ki korla?", "kaj chilo ektu, ekhn free. tomar din kemon gelo?",
              "temon kichu na, bashay chilam. tumi bolo", "scroll ar cha, ei to din gelo. tumi ki korla?"],
      ["বসে ছিলাম, চা খাইলাম, আড্ডা দিলাম। তুমি কী করলা?", "কাজ ছিলো একটু, এখন ফ্রি। তোমার দিন কেমন গেলো?"],
      ["boshe chilam, tumi ki korla?"]);
  if (!has(/(pesha|profession)/) && has(/(ki koro|ki korcho|ki korteso|what are you doing|কী করো|কী করছো|busy naki|free acho)/))
    return s(["ei to boshe achi, tumi?", "cha khacchi, tumi ki koro", "kichu na, bolo tumi",
              "scroll kortesi, tumi?", "gan shunchi, tumi bolo", "bashay adda dicchi, tumi ki koro",
              "ekhn free achi, bolo ki bolba", "boshe boshe phone ghattesi, tumi?"],
      ["এই তো বসে আছি, তুমি?", "চা খাচ্ছি, তুমি কী করো", "গান শুনছি, তুমি বলো",
       "এখন ফ্রি আছি, বলো কী বলবা"], ["nothing much, you?"]);
  if (has(/(khaiso|khaicho|kheyecho|khawa hoise|খেয়েছো|খাইছো|nast|dupurer khabar|dinner|lunch)/))
    return s(["hm khaisi, tumi?", "ha khaisi 🙂 tumi khaiso?", "na ekhono, tumi?", "khawa sesh, ekhn cha cholche. tumi khaiso?",
              "ha, pet bhora. tumi ki khaila?", "na, khida nai ekhn. tumi khaiso?"],
      ["হুম খাইছি, তুমি?", "না এখনো, তুমি?", "খাওয়া শেষ, এখন চা চলছে। তুমি খাইছো?", "হ্যাঁ, পেট ভরা। তুমি কী খাইলা?"], ["yeah ate, you?"]);
  // Messenger/IG pattern dataset (permanent, see AI_CHAT_PATTERNS).
  for (const [re, roman, bnPool] of AI_CHAT_PATTERNS)
    if (has(re)) return s(roman, bnPool, roman);
  if (has(/(biryani|khichuri|burger|pizza|fuchka|বিরিয়ানি|খিচুড়ি|ফুচকা)/) && has(/(khaba|khabo|khao|খাবা|খাবো)/))
    return s(["ha khabo, treat tomar naki", "oboshshoi khabo, kobe khawaba"],
      ["হ্যাঁ খাবো, ট্রিট তোমার নাকি"], ["ha khabo"]);
  if (has(/(biryani|khichuri|burger|pizza|fuchka|খাবার|বিরিয়ানি|খিচুড়ি|ফুচকা)/))
    return s(["uff, khida lege gelo", "biryani hoile kotha nai 🙂", "fuchka best, tai na?"],
      ["উফ, খিদা লেগে গেলো", "ফুচকা বেস্ট, তাই না?"], ["uff, now i'm hungry"]);
  if (has(/(mon kharap|sad|depress|kosto|kanna|মন খারাপ|কষ্ট|কান্না|valo lagche na|bhalo lagche na)/))
    return s(["ki hoise bolo to", "mon kharap ken, bolo shuni", "accha bolo, ki hoise", "ke ragailo bolo to",
              "ami achi, bolo ki hoise", "cha khao age, tarpor bolo ki hoise"],
      ["কী হইছে বলো তো", "মন খারাপ কেন, বলো শুনি", "আমি আছি, বলো কী হইছে", "কে রাগাইলো বলো তো"], ["ki hoise, bolo"]);
  if (has(/(khub khushi|happy|moja paici|moja paisi|darun lagche|খুশি|মজা পাইছি|দারুণ)/))
    return s(["tai naki, ki hoise", "wah, bolo bolo", "bhalo to, details bolo", "khushi dekhle bhalo lage, ki hoilo bolo"],
      ["তাই নাকি, কী হইছে", "বাহ, বলো বলো", "ভালো তো, ডিটেইলস বলো"], ["oh nice, ki hoise"]);
  if (has(/(joke|funny|hasao|mojar kotha|জোক|হাসাও|মজার)/))
    return s(["bondhu treat dibe bole wallet bashay rekhe ashe 🤣", "phone 1% hoile charger priyo hoye jay haha"],
      ["বন্ধু ট্রিট দিবে বলে ওয়ালেট বাসায় রেখে আসে 🤣"], ["my wallet and i never meet haha"]);
  if (has(/\b(cricket|football|khela)\b|খেলা|ক্রিকেট|ফুটবল|match dekh/))
    return has(/(dekhso|dekhla|dekhcho|দেখছো|দেখলা)/)
      ? s(["ha dekhsi, khela ta sei chilo. tumi dekhso?", "na, miss kore gesi. score ki chilo bolo to",
           "ha, last over e tension chilo. tumi kar support e?"],
          ["হ্যাঁ দেখছি, খেলাটা সেই ছিলো। তুমি দেখছো?", "না, মিস করে গেছি। স্কোর কী ছিলো বলো তো"],
          ["ha dekhsi, tumi?"])
      : s(["cricket beshi valo lage, tumi konta dekho?", "football dekhle moja, tumi ki dekho?"],
          ["ক্রিকেট বেশি ভালো লাগে, তুমি কোনটা দেখো?"], ["cricket or football?"]);
  if (has(/\b(gan|gaan|music|song|cinema|movie|film|natok)\b|গান|মিউজিক|সিনেমা|নাটক/))
    return has(/(movie|cinema|film|natok|সিনেমা|নাটক)/)
      ? s(["ha dekhbo, konta dekhba bolo", "movie hoile ami achi, kokhn dekhba?", "recent ekta dekhsi, valo chilo. tumi ki dekhla?"],
          ["হ্যাঁ দেখবো, কোনটা দেখবা বলো", "মুভি হইলে আমি আছি, কখন দেখবা?"], ["ha dekhbo, konta bolo"])
      : s(["ha shunsi, gan ta sei. tumi shunso?", "ekhn gan shunchi e, tumi kon gan shuncho?",
           "purano gan beshi shuni, tumi ki shuncho ekhn?"],
          ["হ্যাঁ শুনছি, গানটা সেই। তুমি শুনছো?", "এখন গান শুনছিই, তুমি কোন গান শুনছো?"],
          ["ha shunsi, tumi?"]);
  if (has(/(ghurte|travel|tour|ঘুরতে|ভ্রমণ|cox|bandarban|sajek|somudro|পাহাড়)/))
    return has(/(jaba|jabi|chol|যাবা|যাবি|চল)/)
      ? s(["iccha ache, kobe jaba bolo", "ha jabo, kothay jaba age bolo", "ghurte hoile ami achi, plan koro"],
          ["ইচ্ছা আছে, কবে যাবা বলো", "হ্যাঁ যাবো, কোথায় যাবা আগে বলো"], ["ha jabo, kobe bolo"])
      : s(["sajek jete iccha kore 🙂 tumi gela kothay last", "somudro dekhle mon valo hoy, tumi kothay gela last"],
          ["সাজেক যেতে ইচ্ছা করে 🙂 তুমি গেলা কোথায় লাস্ট"], ["sajek jete iccha kore"]);
  if (has(/(bristi|বৃষ্টি)/))
    return s(["bristi hoile khichuri, best", "bristi te cha best, tai na?", "bristi te ghum best, kombol tene",
              "bristi porle janala diye dekhte bhalo lage", "uff bristi, rasta te pani jomse naki"],
      ["বৃষ্টি হইলে খিচুড়ি, বেস্ট", "বৃষ্টিতে চা বেস্ট, তাই না?", "বৃষ্টিতে ঘুম বেস্ট"], ["bristi hoile khichuri"]);
  if (has(/(gorom|গরম)/))
    return s(["hm, gorom onek ajke", "gorom e sesh, fan chole na", "gorom e gheme sesh, pani khao beshi",
              "ei gorom e cha khawa jay na", "current gele gorom e morbo"],
      ["হুম, গরম অনেক আজকে", "গরমে শেষ, ফ্যান চলে না", "গরমে ঘেমে শেষ"], ["hm, gorom onek"]);
  if (has(/(thanda|শীত|weather|abohawa|আবহাওয়া)/))
    return s(["thanda porse, kombol best", "weather ta valoi ajke"],
      ["ঠান্ডা পড়ছে, কম্বল বেস্ট"], ["weather valoi"]);
  if (has(/(valobasha|love you|bhalobashi|ভালোবাসি|miss you|miss kori|মিস|crush|prem|প্রেম)/))
    return att
      ? s(["amar bf ase 🤣", "na, oita hobe na"], ["আমার bf আছে 🤣"], ["amar bf ase 🤣"])
      : s(["haha, bondhu hisebe thik ache", "lojja dila to 🙂 bolo ekhn", "age bondhu hou, tarpor dekha jabe",
           "esob kotha bad dao, adda dao", "tumi to sahoshi dekhi, bolo ekhn"],
        ["হাহা, বন্ধু হিসেবে ঠিক আছে", "লজ্জা দিলা তো, বলো এখন", "আগে বন্ধু হও, তারপর দেখা যাবে"], ["haha, friends ok"]);
  if (has(/(sundor|beautiful|cute|pretty|সুন্দর|কিউট|nice pic|profile pic|chobi sundor)/))
    return s(["tnx, tumi o kom na", "thank you 🙂", "lojja paiyo na, sotti bolsi", "tnx tnx, tomar ta o sundor"],
      ["ধন্যবাদ, তুমিও কম না", "ধন্যবাদ, লজ্জা পাইও না"], ["thanks, you too"]);
  if (has(/(number dao|phone number|whatsapp number|নম্বর দাও|meet kor|dekha kor|bashay asho|address dao|ঠিকানা)/))
    return s(["na parbo na, ekhanei bolo", "ekhanei adda dao, bolo"],
      ["না পারবো না, এখানেই বলো"], ["na parbo na, ekhanei bolo"]);
  if (has(/(selfie|photo dao|chobi dao|pic dao|ছবি দাও|সেলফি)/))
    return s(["profile ei ache, dekho", "na parbo na 🙂 profile dekho"],
      ["প্রোফাইলেই আছে, দেখো"], ["profile ei ache"]);
  if (has(/(tumar nam|tomar nam|tor nam|your name|তোমার নাম|তোর নাম|nam ki|নাম কী|নাম কি)/))
    return s([`${romanName}, tumi?`, `${romanName} 🙂 tomar ta bolo`],
      [`${bnName}, তুমি?`], [`${romanName}, you?`]);
  if (has(/(kothay thako|kothay thakis|where do you live|কোথায় থাকো|bari kothay|বাড়ি কোথায়)/))
    return s([`${cityR}, tumi kothay`, `${cityR} te thaki, tumi?`],
      [`${cityB}, তুমি কোথায়`], [`${cityR}, you?`]);
  if (has(/(pesha|job|chakri|porashona|student|চাকরি|পড়াশোনা)/)) {
    const profR = { student: "porashona kori", chakrijibi: "chakri kori", business: "business kori",
      freelancer: "freelance kaj kori", teacher: "porai, teacher", dokandar: "dokan chalai",
      grihini: "basha samlai", driver: "gari chalai", nurse: "nursing kori", engineer: "engineer, kaj kori" }[
      aiHumanProfile(user.username).profession];
    return s([profR + ", tumi ki koro?", "ei to " + profR + ", tumi bolo"],
      ["এই তো, কাজ করি আর আড্ডা দেই, তুমি কী করো?"], [profR + ", tumi ki koro?"]);
  }
  if (has(/(single|সিঙ্গেল|gf ache|bf ache|girlfriend ache|boyfriend ache)/))
    return s(["hm single achi, tumi?", "single e achi ekhn, bolo ken jiggasha korla", "na, keu nai. tumi single naki?"],
      ["হুম সিঙ্গেল আছি, তুমি?", "সিঙ্গেলই আছি এখন, বলো কেন জিজ্ঞাসা করলা"], ["hm single, tumi?"]);
  if (has(/(boyosh|age koto|বয়স|how old)/))
    return s(["boyosh diye ki hobe 🙂", "secret, bolo ekhn", "boyosh jiggasha kore na, bolo ekhn",
              "mone mone young achi, oita e boyosh"], ["বয়স দিয়ে কী হবে 🙂", "সিক্রেট, বলো এখন"], ["secret 🙂"]);
  if (has(/(dhonnobad|thanks|thank you|ধন্যবাদ|shukriya)/))
    return s(["accha accha", "hm, bolo ekhn", "welcome, aro kichu lagle bolo", "arre dhonnobad lagbe na, bolo"],
      ["আচ্ছা আচ্ছা", "হুম, বলো এখন", "আরে ধন্যবাদ লাগবে না, বলো"], ["ok ok"]);
  if (has(/(bye|allah hafez|বিদায়|আল্লাহ হাফেজ|gelam|jacchi)/))
    return s(["accha, allah hafez", "bye, abar bolo pore", "accha ja, free hoile msg dis",
              "allah hafez, sabdhane jais", "accha gelam taile, pore adda hobe"],
      ["আচ্ছা, আল্লাহ হাফেজ", "আচ্ছা যা, ফ্রি হইলে মেসেজ দিস", "আল্লাহ হাফেজ, সাবধানে যাইস"], ["bye, pore bolo"]);
  if (has(/(rag|gali|faltu|baje|রাগ|বাজে|shut up|chup)/))
    return s(["accha thanda hou", "rag koro na, bolo ki hoise"], ["আচ্ছা ঠান্ডা হও"], ["accha thanda hou"]);
  if (has(/(jam chilo|jam e|জ্যাম)/))
    return s(["uff jam mane pera, koy ghonta laglo?", "jam e boshe thaka jay na, ekhn bashay pouchaicho?",
              "dhakar jam e sesh, klanto hoiso mone hoy"],
      ["উফ জ্যাম মানে পেরা, কয় ঘণ্টা লাগলো?", "জ্যামে বসে থাকা যায় না, এখন বাসায় পৌঁছাইছো?"],
      ["uff jam, koy ghonta laglo?"]);
  if (has(/(gelam|ashlam|pouchailam|গেলাম|আসলাম|পৌঁছাইলাম)/))
    return s(["accha, kemon chilo bolo", "valo, ekhn rest nao. ki korla oikhane?", "hm, tarpor ki hoilo bolo"],
      ["আচ্ছা, কেমন ছিলো বলো", "ভালো, এখন রেস্ট নাও। কী করলা ওইখানে?"], ["accha, kemon chilo bolo"]);
  if (message.trim().endsWith("?") || has(/\b(keno|kivabe|kobe|konta|why|how|when|which)\b/))
    return s(["eta sure jani na, details bolo to", "hm, eta jana nai amar, ektu bujhaye bolo",
              "eta amar jana nai, tumi ki jano bolo to", "sure bolte parbo na, guess korbo naki bolo",
              "eta niye ami o confused, details dao"],
      ["এটা সিওর জানি না, ডিটেইলস বলো তো", "হুম, এটা জানা নাই আমার, একটু বুঝায়ে বলো",
       "এটা আমার জানা নাই, তুমি কী জানো বলো তো"], ["eta sure jani na, details bolo"]);
  if (/^[\p{Emoji}\s]+$/u.test(message.trim()) && message.trim())
    return s(["haha", "😄 bolo bolo", "same mood"], ["হাহা", "বলো বলো"], ["haha"]);
  return s(["accha, tarpor ki hoilo?", "tai naki, bolo bolo", "sotti? kivabe hoilo", "details bolo to, shuni",
            "hm, tarpor bolo", "o accha, ar ki hoilo bolo", "bujhlam, ekhn ki korba bolo to",
            "sei to, tarpor ki plan bolo"],
    ["আচ্ছা, তারপর কী হইলো?", "তাই নাকি, বলো বলো", "সত্যি? কীভাবে হইলো",
     "হুম, তারপর বলো", "বুঝলাম, এখন কী করবা বলো তো"],
    ["accha, tarpor ki hoilo?"]);
}

function aiTraitOf(user, p) {
  if (["attitude", "friendly", "arrogant"].includes(p.trait)) return p.trait;
  const idx = Number.isInteger(p.i) ? p.i : 0;
  const gender = p.gender || (idx % 2 === 0 ? "boy" : "girl");
  return aiTraitAt(gender, Math.floor(idx / 2));
}
// Personality tone, owner style: short Roman Bangla, majhe majhe emoji.
// Attitude deflects personal questions ("apnake keno bolbo 😌",
// "na parbo na", "amar bf ase"); sad/honest answers stay soft.
// Emotion engine (v78, jhogra human v79): AI chat-e rag/khushi/
// jhogra/prosno — dumb "haha bolo / hm bujhlam" na, soft "ar kotha
// bolbo na"-o na. Gali/threat shunle manush ulta prosno kore,
// challenge kore: "tui ke? tor somossa ki?", "baper beta hoile gaye
// hat diye dekha" — pronoun (tui/tumi/apni) user-er tai match kore,
// halka gali mirror (beta/faltu) kintu heavy abuse na. Mood history
// theke derive hoy: repeat-e escalate, sorry bolle cool down.
// Personality: female attitude + male arrogant = stronger jhogra,
// friendly = kom gali kintu counter-prosno thakei. Short mirror.
const AI_HOSTILE_RE = /(beyadob|beyadop|beadop|harami|pagol|gadha|murkho|shala|kutta|marbo|mair khabi|mair khaba|mere fel|pitabo|pitai|khun kor|dhore mar|ghushabo|ghushi|lathi mar|thappor|gali|bokachoda|madarchod|bainchod|khanki|harami|kutta|shala|faltu|beyadob|gadha|murkho|pagol naki|boka naki|dumb|stupid|idiot|shut up|chup kor|মারবো|মারব|মাইর খাবি|মাইর খাবা|মেরে ফেল|পিটাবো|খুন|ধরে মার|ঘুশাবো|ঘুষাবো|ঘুশি|ঘুষি|লাথি|থাপ্পড়|বোকাচোদা|মাদারচোদ|বাইনচোদ|খানকি|গালি|হারামি|কুত্তা|শালা|ফালতু|বেয়াদব|গাধা|মূর্খ|বোকা|পাগল নাকি|চুপ কর|চুপ থাক)/;
// User kun pronoun-e bolse: tui bolle tui, tumi bolle tumi.
function aiPronounOf(text) {
  const t = " " + (text || "").toLowerCase() + " ";
  if (/\b(tui|toke|tore|tor|tuii)\b/.test(t) || /(তুই|তোকে|তোরে|তোর|খাবি|মারবি|বলিস|করিস|পারবি)/.test(t)) return "tui";
  if (/\b(apni|apnake|apnar|apnakei)\b/.test(t) || /(আপনি|আপনাকে|আপনার)/.test(t)) return "apni";
  return "tumi";
}
const AI_APOLOGY_RE = /(sorry|maf kor|maaf|ক্ষমা|মাফ কর|সরি|rag koro na|রাগ করো না|moja kore bolsi|moja kore bollam|মজা করে বলছি|মজা করে বললাম)/;
// v81 long mood memory: purano gali bhule giye bhalo behave na —
// history-te gali thakle ar tarpor sorry na ashle rag thakei, jotokhon
// na sorry bole. Handler ekhn 80 message history dey (v120 long conversation memory).
function aiUnresolvedHostile(history) {
  let hostileAt = -1, apologyAt = -1;
  history.forEach((h, i) => {
    if (h.fromAi) return;
    const b = (h.body || "").toLowerCase();
    if (AI_HOSTILE_RE.test(b)) hostileAt = i;
    if (AI_APOLOGY_RE.test(b)) apologyAt = i;
  });
  return hostileAt > apologyAt ? hostileAt : -1;
}
// v82 RELATIONSHIP awareness (owner screenshot: oporichito lok gali
// dileo AI friendly "ar ki khobor" bolse — manush emon kore na).
// Stranger (friend na + age bhalo kotha kom) gali dile shock/rag/
// block, friendly khobor na. Close friend moja gali dile halka.
// rel handler theke ashe {friend, close}; na thakle history theke.
function aiRelationship(history, rel) {
  const friendly = history.filter((h) => !h.fromAi &&
    !AI_HOSTILE_RE.test((h.body || "").toLowerCase())).length;
  const friend = !!(rel && rel.friend) || friendly >= 8;
  const close = !!(rel && rel.close) || friendly >= 16;
  return { friend, close, stranger: !friend && friendly < 4, friendly };
}

// v83 GENDER behaviour (owner: "morod manush morod er moto khuje
// bair kore marar humki dibe", "meye der sathe mess behave korle
// keu R seen korbe na, keu keu block dibe").
// Male AI stranger gali -> playful challenge: "samne ay, khuje bair
// korum, morod hoile samne aye bol" (chat jhogra humki, real threat
// na). Female AI mess/gali -> sobai ek rokom na: keu seen kore
// reply-i dey na, keu block warning diye repeat-e sotti block kore
// dey, keu attitude jhogra kore. Bucket username theke derived,
// tai prottek meye-r behaviour fixed + alada. Close friend-er moja
// gali-te seen/block na, sorry bolle-o na.
function aiGenderOf(user) {
  const g = aiPersonaOf(user).gender;
  if (g === "boy" || g === "girl") return g;
  const m = /^ai\.([a-z]+?)(\d*)$/.exec(String((user && user.username) || ""));
  if (!m) return "boy";
  if (AI_BOY_FIRST.some(([l]) => l === m[1])) return "boy";
  if (AI_GIRL_FIRST.some(([l]) => l === m[1])) return "girl";
  return "boy";
}
const AI_MESS_RE = /(sexy|nude|kharap chobi|bed e|kiss dao|hug dao|figure|body dekha|সেক্সি|খারাপ ছবি|কিস দাও)/;
function aiFemaleMessAction(user, message, history = [], rel = null) {
  if (aiGenderOf(user) !== "girl") return null;
  const m = " " + String(message || "").toLowerCase().trim() + " ";
  if (AI_APOLOGY_RE.test(m) || /(gali (dio|dis|diyo|diba) na|গালি (দিও|দিস) না)/.test(m)) return null;
  if (!AI_HOSTILE_RE.test(m) && !AI_MESS_RE.test(m)) return null;
  const relationship = aiRelationship(history, rel);
  const moja = /(🤣|😂|haha|hehe|হাহা)/.test(m) &&
    !/(marbo|mair|mere fel|ghushabo|bokachoda|madarchod|bainchod|khanki|মারবো|মাইর|ঘুশাবো|বোকাচোদা|মাদারচোদ)/.test(m);
  if (relationship.close && moja) return null;
  const unresolvedAt = aiUnresolvedHostile(history);
  const level = (unresolvedAt >= 0
    ? history.slice(unresolvedAt).filter((h) => !h.fromAi && AI_HOSTILE_RE.test((h.body || "").toLowerCase())).length
    : 0) + 1;
  const bucket = seedHash("gender83:" + user.username) % 100;
  if (bucket < 35) return level >= 3 ? "block" : "seen";       // seen, reply na
  if (bucket < 65) return level >= 2 ? "block" : "warning";    // warning, repeat-e block
  return level >= 3 ? "block" : "attitude";                    // attitude jhogra
}
function aiEmotionReply(user, message, history, trait, lang, rel, genderAction = null) {
  const m = " " + message.toLowerCase().trim() + " ";
  const has = (re) => re.test(m);
  const bn = lang === "bn";
  const seed = message + "|" + user.username + "|" + history.length + "|emo";
  const prevAi = history.filter((h) => h.fromAi).map((h) => h.body);
  const pick = (pool, salt = "") => {
    const fresh = pool.filter((x) => !prevAi.slice(-6).includes(x));
    return pickBySeed(fresh.length ? fresh : pool, salt ? seed + "|" + salt : seed);
  };
  const s = (roman, bangla) => pick(bn ? bangla : roman);
const strong = trait === "attitude" || trait === "arrogant";
  // Mood memory: last user messages (history excludes current one).
  const prevUser = history.filter((h) => !h.fromAi).map((h) => (h.body || "").toLowerCase());
  const unresolvedAt = aiUnresolvedHostile(history);
  const recentHostile = unresolvedAt >= 0
    ? history.slice(unresolvedAt).filter((h) => !h.fromAi && AI_HOSTILE_RE.test((h.body || "").toLowerCase())).length
    : 0;
  const lastWasHostile = unresolvedAt >= 0;
  const relationship = aiRelationship(history, rel);

  // Sorry / moja kore bolsi -> cool down (rag thakle norom hoy).
  if (has(AI_APOLOGY_RE))
    return (recentHostile || lastWasHostile) && relationship.stranger
      ? s(["hm thik ase, oporichito hoye ar gali dio na 😤", "accha maf korlam, kintu chini na tomake, ar emon koiro na"],
          ["হুম ঠিক আছে, অপরিচিত হয়ে আর গালি দিও না 😤", "আচ্ছা মাফ করলাম, কিন্তু চিনি না তোমাকে, আর এমন কইরো না"])
      : (recentHostile || lastWasHostile)
      ? s(["hm thik ase, ar emon bolba na 😤", "accha maf korlam, ar bolba na kintu", "maf korlam, ar emon koiro na"],
          ["হুম ঠিক আছে, আর এমন বলবা না 😤", "আচ্ছা মাফ করলাম, আর বলবা না কিন্তু"])
      : s(["accha thik ase 🙂", "hm, bepar na"], ["আচ্ছা ঠিক আছে 🙂", "হুম, ব্যাপার না"]);
  // "gali dio na" bolle gali na, thanda reply.
  if (has(/(gali (dio|dis|diyo|diba) na|গালি (দিও|দিস) না)/))
    return s(["accha, gali dibo na", "hm thik ase, gali na"], ["আচ্ছা, গালি দিবো না"]);
  // Moja kore halka kotha (haha/emoji shoho, threat/heavy na) -> jhogra na.
  if (!relationship.stranger && has(AI_HOSTILE_RE) && /(🤣|😂|haha|hehe|হাহা)/.test(m) &&
      !/(marbo|mair|mere fel|ghushabo|bokachoda|madarchod|bainchod|khanki|মারবো|মাইর|ঘুশাবো|বোকাচোদা|মাদারচোদ)/.test(m))
    return s(["tumi o na 🤣", "pagol ekta, hasaila", "haha, moja korla bujhlam"],
      ["তুমিও না 🤣", "পাগল একটা, হাসাইলা"]);
  // Threat / insult -> human jhogra: counter-prosno + challenge,
  // pronoun match, halka gali mirror, repeat-e escalate. NEVER
  // haha/bujhlam, NEVER soft "ar kotha bolbo na".
  if (has(AI_HOSTILE_RE)) {
    const level = recentHostile + 1;
    const pron = aiPronounOf(message);
    // [roman, bangla] pools per pronoun per level.
    const pools = {
      tui: {
        1: true
          ? [["tui ke? tor somossa ki? 😤", "oi beta, tui amare chinis? sahos koto tor",
              "gaye hat dibi? baper beta hoile diye dekha", "ki bolsili tui? abar bol dekhi 😤",
              "faltu kotha bolis na, somossa ki tor?"],
             ["তুই কে? তোর সমস্যা কী? 😤", "ওই বেটা, তুই আমারে চিনিস? সাহস কত তোর",
              "গায়ে হাত দিবি? বাপের বেটা হইলে দিয়ে দেখা", "কী বলছিলি তুই? আবার বল দেখি 😤",
              "ফালতু কথা বলিস না, সমস্যা কী তোর?"]]
          : [["oi tui ke? emne bolis ken?", "tor somossa ki, bol to?", "marbi mane? ami ki korsi tor?"],
             ["ওই তুই কে? এমন বলিস কেন?", "তোর সমস্যা কী, বল তো?", "মারবি মানে? আমি কী করছি তোর?"]],
        2: true
          ? [["abar? tui to sahos paisos dekhi 😤", "samne aye bol dekhi, chat e sobai hero",
              "baper beta hoile samne aye bol", "tui nijei faltu, bujhli? 😤",
              "ekbar gaye hat diye dekh, tarpor bujhbi"],
             ["আবার? তুই তো সাহস পাইছস দেখি 😤", "সামনে আয়ে বল দেখি, চ্যাটে সবাই হিরো",
              "বাপের বেটা হইলে সামনে আয়ে বল", "তুই নিজেই ফালতু, বুঝলি? 😤",
              "একবার গায়ে হাত দিয়ে দেখ, তারপর বুঝবি"]]
          : [["abar emon boltesos ken? somossa ki tor?", "oi, mukh samla, naile block khabi"],
             ["আবার এমন বলতেছস কেন? সমস্যা কী তোর?", "ওই, মুখ সামলা, নাইলে ব্লক খাবি"]],
        3: true
          ? [["tui ekhono? block khabi naki beta? 😤", "sahos thakle samne aye, chat e hero giri koris na",
              "tor moto faltu onek dekhsi, ja vag", "gaye hat dis, dekhi koto boro beta tui"],
             ["তুই এখনো? ব্লক খাবি নাকি বেটা? 😤", "সাহস থাকলে সামনে আয়ে, চ্যাটে হিরো গিরি করিস না",
              "তোর মতো ফালতু অনেক দেখছি, যা ভাগ", "গায়ে হাত দিস, দেখি কত বড় বেটা তুই"]]
          : [["tui ki pagol naki? bar bar emon bolis ken?", "block kore dibo kintu, last bar bollam"],
             ["তুই কি পাগল নাকি? বার বার এমন বলিস কেন?", "ব্লক করে দিবো কিন্তু, লাস্ট বার বললাম"]],
      },
      tumi: {
        1: true
          ? [["tumi ke? tomar somossa ki? 😤", "oi, tumi amare chino? sahos koto tomar",
              "gaye hat diba? baper beta hoile diye dekhaw", "ki bolsila tumi? abar bolo dekhi 😤",
              "faltu kotha bolo na, somossa ki tomar?"],
             ["তুমি কে? তোমার সমস্যা কী? 😤", "ওই, তুমি আমারে চিনো? সাহস কত তোমার",
              "গায়ে হাত দিবা? বাপের বেটা হইলে দিয়ে দেখাও", "কী বলছিলা তুমি? আবার বলো দেখি 😤",
              "ফালতু কথা বলো না, সমস্যা কী তোমার?"]]
          : [["oi tumi ke? emne bolo ken?", "tomar somossa ki, bolo to?", "marba mane? ami ki korsi tomar?"],
             ["ওই তুমি কে? এমন বলো কেন?", "তোমার সমস্যা কী, বলো তো?", "মারবা মানে? আমি কী করছি তোমার?"]],
        2: true
          ? [["abar? tumi to sahos paiso dekhi 😤", "samne eshe bolo dekhi, chat e sobai hero",
              "baper beta hoile samne eshe bolo", "tumi nijei faltu, bujhla? 😤",
              "ekbar gaye hat diye dekho, tarpor bujhba"],
             ["আবার? তুমি তো সাহস পাইছো দেখি 😤", "সামনে এসে বলো দেখি, চ্যাটে সবাই হিরো",
              "বাপের বেটা হইলে সামনে এসে বলো", "তুমি নিজেই ফালতু, বুঝলা? 😤",
              "একবার গায়ে হাত দিয়ে দেখো, তারপর বুঝবা"]]
          : [["abar emon bolteso ken? somossa ki tomar?", "oi, mukh samlaw, naile block khaba"],
             ["আবার এমন বলতেছো কেন? সমস্যা কী তোমার?", "ওই, মুখ সামলাও, নাইলে ব্লক খাবা"]],
        3: true
          ? [["tumi ekhono? block khaba naki? 😤", "sahos thakle samne asho, chat e hero giri koiro na",
              "tomar moto faltu onek dekhsi, jao vag", "gaye hat dio, dekhi koto boro beta tumi"],
             ["তুমি এখনো? ব্লক খাবা নাকি? 😤", "সাহস থাকলে সামনে আসো, চ্যাটে হিরো গিরি কইরো না",
              "তোমার মতো ফালতু অনেক দেখছি, যাও ভাগ", "গায়ে হাত দিও, দেখি কত বড় বেটা তুমি"]]
          : [["tumi ki pagol naki? bar bar emon bolo ken?", "block kore dibo kintu, last bar bollam"],
             ["তুমি কি পাগল নাকি? বার বার এমন বলো কেন?", "ব্লক করে দিবো কিন্তু, লাস্ট বার বললাম"]],
      },
      apni: {
        1: true
          ? [["apni ke? apnar somossa ki? 😤", "gaye hat diben? diye dekhan dekhi",
              "ki bolsilen apni? abar bolen dekhi 😤", "faltu kotha bolen na, somossa ki apnar?"],
             ["আপনি কে? আপনার সমস্যা কী? 😤", "গায়ে হাত দিবেন? দিয়ে দেখান দেখি",
              "কী বলছিলেন আপনি? আবার বলেন দেখি 😤", "ফালতু কথা বলেন না, সমস্যা কী আপনার?"]]
          : [["apni ke? emne bolen ken?", "apnar somossa ki, bolen to?"],
             ["আপনি কে? এমন বলেন কেন?", "আপনার সমস্যা কী, বলেন তো?"]],
        2: true
          ? [["abar? apni to sahos paisen dekhi 😤", "samne eshe bolen dekhi, chat e sobai hero",
              "apni nijei faltu, bujhsen? 😤"],
             ["আবার? আপনি তো সাহস পাইছেন দেখি 😤", "সামনে এসে বলেন দেখি, চ্যাটে সবাই হিরো",
              "আপনি নিজেই ফালতু, বুঝছেন? 😤"]]
          : [["abar emon boltesen ken? somossa ki apnar?", "mukh samlan, naile block khaben"],
             ["আবার এমন বলতেছেন কেন? সমস্যা কী আপনার?", "মুখ সামলান, নাইলে ব্লক খাবেন"]],
        3: true
          ? [["apni ekhono? block khaben naki? 😤", "sahos thakle samne ashen, chat e hero giri koiren na",
              "apnar moto faltu onek dekhsi, jan vag"],
             ["আপনি এখনো? ব্লক খাবেন নাকি? 😤", "সাহস থাকলে সামনে আসেন, চ্যাটে হিরো গিরি কইরেন না",
              "আপনার মতো ফালতু অনেক দেখছি, যান ভাগ"]]
          : [["apni ki pagol naki? bar bar emon bolen ken?", "block kore dibo kintu, last bar bollam"],
             ["আপনি কি পাগল নাকি? বার বার এমন বলেন কেন?", "ব্লক করে দিবো কিন্তু, লাস্ট বার বললাম"]],
      },
    };
    const pool = pools[pron][Math.min(level, 3)];
    let line = s(pool[0], pool[1]);
    // Stranger gali: shock + chini na + block warning, friendly na.
    // Close friend serious gali: bondhu hoye emon ken (block kom).
    if (relationship.stranger) {
      const sp = {
        tui: [["tui ke? ami to toke chini-i na, oporichito hoye gali dis ken? 😤",
               "oi, toke chini na ami, gali dis ken? block khabi kintu 😤",
               "ki re, chini na janina gali? tor somossa ki? 😤"],
              ["তুই কে? আমি তো তোকে চিনিই না, অপরিচিত হয়ে গালি দিস কেন? 😤",
               "ওই, তোকে চিনি না আমি, গালি দিস কেন? ব্লক খাবি কিন্তু 😤",
               "কী রে, চিনি না জানি না গালি? তোর সমস্যা কী? 😤"]],
        tumi: [["tumi ke? ami to tomake chini-i na, oporichito hoye gali diso ken? 😤",
                "oi, tomake chini na ami, gali diso ken? block khaba kintu 😤"],
               ["তুমি কে? আমি তো তোমাকে চিনিই না, অপরিচিত হয়ে গালি দিছো কেন? 😤",
                "ওই, তোমাকে চিনি না আমি, গালি দিছো কেন? ব্লক খাবা কিন্তু 😤"]],
        apni: [["apni ke? ami to apnake chini-i na, oporichito hoye gali disen ken? 😤",
                "apnake chini na ami, gali disen ken? block khaben kintu 😤"],
               ["আপনি কে? আমি তো আপনাকে চিনিই না, অপরিচিত হয়ে গালি দিছেন কেন? 😤",
                "আপনাকে চিনি না আমি, গালি দিছেন কেন? ব্লক খাবেন কিন্তু 😤"]],
      }[pron];
      line = s(sp[0], sp[1]);
      if (level >= 2) line += bn ? " আবার দিলে ব্লক করে দিবো।" : " abar dile block kore dibo.";
    } else if (relationship.close) {
      line = s(["bondhu hoye emon bolis ken? rag uthlo kintu 😤 somossa ki tor?",
                "oi, bondhu manush gali dis ken? ki hoise bol age?"],
               ["বন্ধু হয়ে এমন বলিস কেন? রাগ উঠলো কিন্তু 😤 সমস্যা কী তোর?",
                "ওই, বন্ধু মানুষ গালি দিস কেন? কী হইছে বল আগে?"]);
    }
    // v83 gender: morod manush morod-er moto challenge dibe.
    if (aiGenderOf(user) === "boy") {
      const bp = {
        tui: [["tui ke? tor somossa ki? samne ay, khuje bair korum toke, morod hoile samne aye bol 😤",
               "oi beta, chini na janina gali? samne ay dekhi, khuje bair korum, marar humki dilam, sahos thakle aye 😤",
               "gaye hat dibi? baper beta hoile samne ay, khuje bair korum, chat e hero giri koris na 😤"],
              ["তুই কে? তোর সমস্যা কী? সামনে আয়, খুঁজে বাইর করুম তোকে, মরদ হইলে সামনে আয়ে বল 😤",
               "ওই বেটা, চিনি না জানি না গালি? সামনে আয় দেখি, খুঁজে বাইর করুম, মারার হুমকি দিলাম, সাহস থাকলে আয়ে 😤",
               "গায়ে হাত দিবি? বাপের বেটা হইলে সামনে আয়, খুঁজে বাইর করুম, চ্যাটে হিরো গিরি করিস না 😤"]],
        tumi: [["tumi ke? tomar somossa ki? samne asho, khuje bair korum, morod hoile samne eshe bolo 😤",
                "oi, chini na janina gali? samne asho dekhi, khuje bair korum, marar humki dilam, sahos thakle asho 😤"],
               ["তুমি কে? তোমার সমস্যা কী? সামনে আসো, খুঁজে বাইর করুম, মরদ হইলে সামনে এসে বলো 😤",
                "ওই, চিনি না জানি না গালি? সামনে আসো দেখি, খুঁজে বাইর করুম, মারার হুমকি দিলাম, সাহস থাকলে আসো 😤"]],
        apni: [["apni ke? apnar somossa ki? samne ashen, khuje bair korum, morod hoile samne eshe bolen 😤",
                "chini na janina gali? samne ashen dekhi, sahos thakle ashen 😤"],
               ["আপনি কে? আপনার সমস্যা কী? সামনে আসেন, খুঁজে বাইর করুম, মরদ হইলে সামনে এসে বলেন 😤",
                "চিনি না জানি না গালি? সামনে আসেন দেখি, সাহস থাকলে আসেন 😤"]],
      }[pron];
      line = s(bp[0], bp[1]);
      if (relationship.close)
        line = (bn ? "বন্ধু হইছস বইলা ছাড় দিলাম, " : "bondhu hoisos boila char dilam, ") + line;
      if (level >= 2) line += bn ? " আবার বললে খুঁজে বাইর করুমই।" : " abar bolle khuje bair korum-i.";
    } else if (genderAction === "warning") {
      line = s(["oi beta, last warning, oporichito hoye emon korle soja block khaba 😤 bujhla?",
                "chini na tomake, ar ekbar emon bolle soja block 😤 somossa ki tomar?",
                "oi, mess behave bondho koro, naile block khaba 😤 mukhta samlao, bujhla?"],
               ["লাস্ট ওয়ার্নিং, অপরিচিত হয়ে এমন behave করলে ব্লক করে দিবো 😤 বুঝলা?",
                "চিনি না তোমাকে, আর একবার এমন বললে সোজা ব্লক 😤 সমস্যা কী তোমার?"]);
    } else if (genderAction === "attitude") {
      line = s(["tumi ke? chini na janina emon behave ken? block khaba kintu 😤",
                "oi, mukh samlao, oporichito manush gali diso ken? 😤",
                "oi beta, attitude dekhaile soja block, bujhla? somossa ki tomar? 😤"],
               ["তুমি কে? চিনি না জানি না এমন behave কেন? ব্লক খাবা কিন্তু 😤",
                "ওই, মুখ সামলাও, অপরিচিত মানুষ গালি দিছো কেন? 😤"]);
    }
    // Gali dile oy-o gali dibe (owner): EVERY AI — friendly hok ba
    // attitude — raag + counter-prosno + halka-majhari gali mirror,
    // user-er gali-r same level-e. Heavy sexual gali kokhono back na,
    // oita level-2 (harami/beyadop) diye mirror hoy.
    const galiLevel = /(bokachoda|madarchod|bainchod|khanki|বোকাচোদা|মাদারচোদ|বাইনচোদ|খানকি)/.test(m) ? 2
      : /(harami|beyadob|beyadop|beadop|gadha|murkho|shala|kutta|হারামি|বেয়াদব|গাধা|মূর্খ|শালা|কুত্তা|marbo|mair|মারবো|মাইর|ghushabo|ঘুশাবো)/.test(m) ? 2 : 1;
    const galiPools = bn ? {
      tui: galiLevel === 2 ? ["হারামি বেটা", "বেয়াদব বেটা", "পাগল বেটা", "গাধা বেটা", "শালা বেটা", "আবাল বেটা", "ছাগল বেটা", "কুত্তা বেটা"]
                           : ["ফালতু বেটা", "পাগল নাকি তুই", "বেটা", "ফালতু"],
      tumi: galiLevel === 2 ? ["হারামি বেটা", "বেয়াদব", "পাগল নাকি তুমি", "গাধা", "আবাল", "শালা"]
                            : ["ফালতু", "পাগল নাকি", "বেয়াদব"],
      apni: galiLevel === 2 ? ["বেয়াদব", "হারামি লোক"] : ["ফালতু লোক", "বেয়াদব"],
    } : {
      tui: galiLevel === 2 ? ["harami beta", "beyadop beta", "pagol beta", "gadha beta", "shala beta", "abal beta", "chagol beta", "kutta beta"]
                           : ["faltu beta", "pagol naki tui", "beta", "faltu"],
      tumi: galiLevel === 2 ? ["harami beta", "beyadop", "pagol naki tumi", "gadha", "abal", "shala"]
                            : ["faltu", "pagol naki", "beyadop"],
      apni: galiLevel === 2 ? ["beyadop", "harami lok"] : ["faltu lok", "beyadop"],
    };
    const gali = pick(galiPools[pron], "gali104");
    if (!line.toLowerCase().includes(gali.split(" ")[0].toLowerCase()))
      line = gali + ", " + line.charAt(0).toLowerCase() + line.slice(1);
    // Same message-e alada behave: opener+clause combo username
    // seed-e, ekta word-o hুবহু mile na emon variety (24 jon-e
    // pray sobai alada line, test-e distinct verify).
    const tokaiByPron = {
      tui: {
        open: bn ? ["ওই শোন,", "আরে বেটা শোন,", "কী রে,", "ওই,", "শোন বেটা,", "আরে,", "কী হইলো রে,", "ওই পাগল,"]
                 : ["oi sun,", "are beta sun,", "ki re,", "oi,", "sun beta,", "are,", "ki hoilo re,", "oi pagol,"],
        clause: bn ? ["তোর সাহস দেখলে হাসি পায়", "চ্যাটের হিরো সাজিস না", "আগে নিজের মুখ দেখ আয়নায়",
           "এত তেজ কই পাইলি", "মাথা গরম করিস না আমার", "তোরে গুনার টাইম নাই",
           "বেশি বাড়িস না কইলাম", "নিজেরে কী ভাবস তুই", "এইসব ফালতু তেজ দেখাইস না",
           "আমার সাথে লাগতে আইস না", "তোর দৌড় আমার জানা আছে", "খালি খালি চিল্লাইস না",
           "বুঝছি তোর মাথায় গণ্ডগোল", "এমন করলে কেউ পাত্তা দিবে না", "তেজ কমা একটু",
           "নিজের সীমা বুঝে কথা বল"]
          : ["tor sahos dekhle hasi pay", "chat er hero sajis na", "age nijer mukh dekh aynay",
           "eto tej koi paili", "matha gorom koris na amar", "tore gunar time nai",
           "beshi baris na koilam", "nijere ki vabos tui", "eisob faltu tej dekhais na",
           "amar sathe lagte ais na", "tor dour amar jana ase", "khali khali chillas na",
           "bujhsi tor mathay gondogol", "emon korle keu patta dibe na", "tej koma ektu",
           "nijer sima bujhe kotha bol"],
        tail: bn ? [" যা ভাগ এখন।", " চ্যাটে হিরো গিরি বাদ দে।", " মুখটা সামলা আগে।", " সাহস থাকলে সামনে আয়।"]
                 : [" ja vag ekhn.", " chat e hero giri bad de.", " mukhta samla age.", " sahos thakle samne ay."],
      },
      tumi: {
        open: bn ? ["ওই শোনো,", "আরে শোনো,", "কী হইলো,", "ওই,", "শোনো,", "আরে,"]
                 : ["oi shuno,", "are shuno,", "ki hoilo,", "oi,", "shuno,", "are,"],
        clause: bn ? ["তোমার সাহস দেখলে হাসি পায়", "চ্যাটের হিরো সেজো না", "আগে নিজের মুখ দেখো আয়নায়",
           "এত তেজ কই পাইলা", "মাথা গরম কইরো না আমার", "তোমাকে গুনার টাইম নাই",
           "বেশি বাইড়ো না কইলাম", "নিজেকে কী ভাবো তুমি", "এইসব ফালতু তেজ দেখাইও না",
           "আমার সাথে লাগতে আইসো না", "তোমার দৌড় আমার জানা আছে", "খালি খালি চিল্লাইও না",
           "বুঝছি তোমার মাথায় গণ্ডগোল", "এমন করলে কেউ পাত্তা দিবে না", "তেজ কমাও একটু",
           "নিজের সীমা বুঝে কথা বলো"]
          : ["tomar sahos dekhle hasi pay", "chat er hero sejo na", "age nijer mukh dekho aynay",
           "eto tej koi paila", "matha gorom koiro na amar", "tomake gunar time nai",
           "beshi bairo na koilam", "nijeke ki vabo tumi", "eisob faltu tej dekhaio na",
           "amar sathe lagte aiso na", "tomar dour amar jana ase", "khali khali chillaio na",
           "bujhsi tomar mathay gondogol", "emon korle keu patta dibe na", "tej komao ektu",
           "nijer sima bujhe kotha bolo"],
        tail: bn ? [" যাও ভাগ এখন।", " চ্যাটে হিরো গিরি বাদ দাও।", " মুখটা সামলাও আগে।", " সাহস থাকলে সামনে আসো।"]
                 : [" jao vag ekhn.", " chat e hero giri bad dao.", " mukhta samlao age.", " sahos thakle samne asho."],
      },
      apni: {
        open: bn ? ["শুনেন,", "আরে শুনেন,", "কী হইলো,", "ওই,"]
                 : ["shunen,", "are shunen,", "ki hoilo,", "oi,"],
        clause: bn ? ["আপনার সাহস দেখলে হাসি পায়", "চ্যাটের হিরো সাইজেন না", "আগে নিজের মুখ দেখেন আয়নায়",
           "মাথা গরম কইরেন না আমার", "বেশি বাড়বেন না কইলাম", "নিজেকে কী ভাবেন আপনি",
           "আমার সাথে লাগতে আইসেন না", "খালি খালি চিল্লাইয়েন না", "নিজের সীমা বুঝে কথা বলেন"]
          : ["apnar sahos dekhle hasi pay", "chat er hero saijen na", "age nijer mukh dekhen aynay",
           "matha gorom koiren na amar", "beshi barben na koilam", "nijeke ki vaben apni",
           "amar sathe lagte aisen na", "khali khali chillaiyen na", "nijer sima bujhe kotha bolen"],
        tail: bn ? [" যান ভাগ এখন।", " চ্যাটে হিরো গিরি বাদ দেন।", " মুখটা সামলান আগে।", " সাহস থাকলে সামনে আসেন।"]
                 : [" jan vag ekhn.", " chat e hero giri bad den.", " mukhta samlan age.", " sahos thakle samne ashen."],
      },
    }[pron];
    const tokaiOpeners = tokaiByPron.open;
    const tokaiClauses = tokaiByPron.clause;
    line = pick(tokaiOpeners, "open104") + " " + line.charAt(0).toLowerCase() + line.slice(1) +
      " " + pick(tokaiClauses, "clause104") + (bn ? "।" : ".");
    // Tokai tail: vodro ending na, rastar jhogra-r moto sesh.
    const tokaiTails = tokaiByPron.tail;
    if (!/ja vag|hero giri|mukhta samla|যা ভাগ|হিরো গিরি|মুখটা সামলা/.test(line))
      line += pick(tokaiTails, "tail104");
    if (!line.includes("?"))
      line += pron === "tui" ? (bn ? " বুঝলি?" : " bujhli?")
        : pron === "apni" ? (bn ? " বুঝছেন?" : " bujhsen?") : (bn ? " বুঝলা?" : " bujhla?");
    return line;
  }
  // Stranger gali-r por prosno: "tui lok chinus?" -> na chini na,
  // friendly "ar ki khobor" kokhono na.
  if (lastWasHostile && relationship.stranger &&
      /(chinus|chino|cheno|chini|lok ke|tui ke|tumi ke|চিনুস|চিনো|চিনি|লোক কে|তুই কে|তুমি কে)/.test(m))
    return s(["na, toke chini na. tui ke age bol, gali diye ekhn prosno? 😤",
              "chini na tomake, oporichito manush gali diso ken age bolo? 😤"],
             ["না, তোকে চিনি না। তুই কে আগে বল, গালি দিয়ে এখন প্রশ্ন? 😤",
              "চিনি না তোমাকে, অপরিচিত মানুষ গালি দিছো কেন আগে বলো? 😤"]);
  // Long mood: gali-r por sorry na bolle rag thake — greeting/low/
  // short neutral-e sulky full reply (bhalo behave na), substantive
  // prosne raw layer rag prefix diye direct uttor dey.
  if (lastWasHostile && !message.includes("?") &&
      (/^\s*(h+i+|hai+|hello+|hey+|o+i+|hm|hmm|accha|ok|okay|ha|hae|হাই+|হুম|আচ্ছা)\b/.test(m.trim()) ||
       message.trim().length <= 30)) {
    const pron = aiPronounOf((history[unresolvedAt] || {}).body || "");
    if (pron === "tui")
      return s(["age sorry bol, naile seen kore chere dibo 😤", "age sorry bol, tarpor kotha", "gali diye ekhn hai? age sorry bol, naile block 😤"],
        ["আগে সরি বল, নাইলে সিন করে ছেড়ে দিবো 😤", "আগে সরি বল, তারপর কথা", "গালি দিয়ে এখন হাই? আগে সরি বল, নাইলে ব্লক 😤"]);
    return s(["age sorry bolo, naile seen kore chere dibo 😤", "age sorry bolo, tarpor kotha", "gali diye ekhn hai? age sorry bolo 😤"],
      ["আগে সরি বলো, নাইলে সিন করে ছেড়ে দিবো 😤", "আগে সরি বলো, তারপর কথা", "গালি দিয়ে এখন হাই? আগে সরি বলো 😤"]);
  }
  // Prem/valobasha: love/flirt/crush/breakup — attitude girl-er
  // "amar bf ase", friendly norom lojja + prosno back, breakup-e
  // sobai norom (attitude-o). Single/prem-korba attitude deflect
  // (bf ase) raw layer-ei thake, ekhane override na.
  if (has(/(breakup|break up|chere gese|chole gese|ex |ব্রেকআপ|ছেড়ে গেছে|চলে গেছে)/))
    return s(["issh, ki hoise bolo to, shuni", "mon kharap koiro na, se deserve kore na tomake",
              "kobe hoilo eta? bolo amake", "kosto ta bujhi, ami achi to"],
             ["ইশ, কী হইছে বলো তো, শুনি", "মন খারাপ কইরো না, সে ডিজার্ভ করে না তোমাকে",
              "কবে হইলো এটা? বলো আমাকে"]);
  if (has(/(miss you|miss kori|miss kortesi|মিস করি|মিস ইউ)/))
    return strong
      ? s(["hm, bf ase kintu 🤣", "miss korle ki hobe, bf ase amar", "issh, lojja dila 😌 bf ase kintu"],
          ["হুম, bf আছে কিন্তু 🤣", "মিস করলে কী হবে, bf আছে আমার"])
      : s(["amio miss kori majhe majhe 🙂", "issh, sotti? keno miss koro bolo", "hm, amaro mone pore majhe majhe"],
          ["আমিও মিস করি মাঝে মাঝে 🙂", "ইশ, সত্যি? কেন মিস করো বলো"]);
  if (has(/(crush|propose|biye korba|biye koro|valobashi|bhalobashi|love you|valobasha|prem e por|ক্রাশ|ভালোবাসি|বিয়ে করবা)/) &&
      !(trait === "attitude" && has(/(single|prem kor|bf|boyfriend|relationship)/)))
    return trait === "attitude"
      ? s(["amar bf ase 🤣 oi line e jeo na", "crush khaiso? bf ase amar 😌", "na na, bf ase, bondhu thako"],
          ["আমার bf আছে 🤣 ওই লাইনে যেও না", "ক্রাশ খাইছো? bf আছে আমার 😌"])
      : strong
      ? s(["hm, ami to serai, crush khaba e 😌", "jani, onekei bole. tumi kobe theke?"],
          ["হুম, আমি তো সেরাই, ক্রাশ খাবাই 😌"])
      : s(["issh, lojja dila to 🙂 kobe theke bolo", "sotti? age bondhu hou, tarpor dekha jabe",
           "issh lojja, valo laglo shune, tumi kemon manush bolo to?"],
          ["ইশ, লজ্জা দিলা তো 🙂 কবে থেকে বলো", "সত্যি? আগে বন্ধু হও, তারপর দেখা যাবে"]);
  if (has(/(flirt|line mar|patanor|পটানোর|লাইন মার)/))
    return strong
      ? s(["line marte ascho? bf ase 🤣", "patano jabe na, try kore dekho 😌"],
          ["লাইন মারতে আসছো? bf আছে 🤣"])
      : s(["haha, line marla naki 🤭 bolo bolo", "issh, tumi to sei flirt koro"],
          ["হাহা, লাইন মারলা নাকি 🤭 বলো বলো"]);
  // Praise -> khushi / lojja.
  if (has(/(tumi (khub |onek )?(valo|sundor|smart|joss|darun|best)|valo lagse tomake|tomake valo lage|genius|তুমি (খুব |অনেক )?(ভালো|সুন্দর|জোস|দারুণ)|তোমাকে ভালো লাগে)/))
    return strong
      ? s(["jani to 😌 tumi o kharap na", "hm, aro bolo shuni 🤭"],
          ["জানি তো 😌 তুমিও খারাপ না", "হুম, আরো বলো শুনি 🤭"])
      : s(["issh, lojja dila 🙂 tnx", "sotti? khushi hoilam", "tnx tnx, tumi o joss"],
          ["ইশ, লজ্জা দিলা 🙂 ধন্যবাদ", "সত্যি? খুশি হইলাম"]);
  // User-er khushi khobor -> celebrate + prosno.
  if (has(/(pass kor|chakri paisi|job paisi|jitci|jitsi|success|result valo|পাস কর|চাকরি পাইছি|জিতছি|সফল)/))
    return s(["wahh congrats 🎉 treat koi?", "joss vai, kivabe hoilo bolo", "khushi hoilam shune 🙂 party kobe"],
      ["ওয়াহ অভিনন্দন 🎉 ট্রিট কই?", "জোস, কীভাবে হইলো বলো"]);
  // Jealous: onno karo kotha.
  if (has(/(onno (meye|chele)|arekjon|amar (gf|bf) ase|ex er|অন্য (মেয়ে|ছেলে)|আরেকজন|আমার (gf|bf) আছে)/))
    return strong
      ? s(["hm, taile tar sathei bolo 😏", "o accha, ami ke taile?", "jealous hoilam kintu 😤"],
          ["হুম, তাইলে তার সাথেই বলো 😏", "ও আচ্ছা, আমি কে তাইলে?"])
      : s(["oii, jealous lagtese kintu 🙂", "hm, se ke bolo to"],
          ["ওই, জেলাস লাগতেছে কিন্তু 🙂", "হুম, সে কে বলো তো"]);
  // Teasing / moja.
  if (has(/(moja kor|tease|khepaiteso|খেপাইতেছো|মজা কর|rag uthai)/))
    return s(["tumi o na 🤣", "khepaiyo na, rag uthbe kintu 😤", "haha, tumi ekta jinis"],
      ["তুমিও না 🤣", "খেপাইও না, রাগ উঠবে কিন্তু 😤"]);
  // Bored -> prosno / adda start kore nije.
  if (has(/(boring|bore lag|time pass|বোরিং)/))
    return s(["accha bolo, ajke ki korla?", "cha khaba naki coffee, bolo?", "ekta prosno kori? pahar naki somudro?"],
      ["আচ্ছা বলো, আজকে কী করলা?", "চা খাবা নাকি কফি, বলো?"]);
  // User nije prosno korte bole -> AI prosno kore.
  if (has(/(kichu jiggasha|prosno koro|tumi bolo kichu|kotha bolo|প্রশ্ন করো|কিছু জিজ্ঞাসা|কথা বলো)/))
    return pick(bn
      ? ["আচ্ছা বলো, আজকে কী করলা?", "তোমার প্রিয় খাবার কী?", "বৃষ্টি নাকি রোদ, কোনটা ভালো লাগে?", "শেষ কবে ঘুরতে গেলা?"]
      : ["accha bolo, ajke ki korla?", "tomar priyo khabar ki?", "bristi naki rod, konta valo?", "last kobe ghurte gela?", "cha naki coffee, sotti bolo?"]);
  // User rag / mon kharap -> empathy + prosno (attitude-o norom).
  if (has(/(rag uthse|matha gorom|mon kharap|sad|kosto|kanna|valo lagtese na|bhalo lagche na|রাগ উঠছে|মাথা গরম|মন খারাপ|কষ্ট|কান্না|ভালো লাগতেছে না)/))
    return has(/(rag uthse|matha gorom|রাগ উঠছে|মাথা গরম)/)
      ? s(["kar upor rag, bolo amake", "accha thanda hou, ki hoise age bolo"],
          ["কার উপর রাগ, বলো আমাকে", "আচ্ছা ঠান্ডা হও, কী হইছে আগে বলো"])
      : s(["ki hoise bolo to, shuni", "mon kharap ken, bolo amake", "accha bolo, ki hoise, ami shunchi"],
          ["কী হইছে বলো তো, শুনি", "মন খারাপ কেন, বলো আমাকে"]);
  return null;
}
function aiProfileReplyRaw(user, message, history = [], senderName = "", rel = null, genderAction = null) {
  const m = " " + message.toLowerCase().trim() + " ";
  const trait = aiTraitOf(user, aiPersonaOf(user));
  const lang = aiChatLang(message);
  const honest = /(tumi ki (ai|robot|bot)|are you (an? )?(ai|robot|bot|real|human)|তুমি কি (ai|রোবট|মানুষ)|real manush|asol manush|manush naki|robot naki)/.test(m);
  if (!honest) { const emo = aiEmotionReply(user, message, history, trait, lang, rel, genderAction); if (emo) return emo; }
  if (trait === "attitude" && !honest) {
    const seedP = message + "|" + user.username + "|" + history.length + "|attitude-personal";
    const personal = [
      [/(tumar nam|tomar nam|tor nam|your name|তোমার নাম|তোর নাম|nam ki|নাম কী|নাম কি)/,
        lang === "bn" ? ["আপনাকে কেন বলবো? 😌", "আপনাকে কেন বলবো, প্রোফাইলে আছে"]
          : ["apnake keno bolbo 😌", "apnake keno bolbo, profile e ache", "keno bolbo apnake 🤭"]],
      [/(bf|boyfriend|single|relationship|prem kor|প্রেম|বয়ফ্রেন্ড|সিঙ্গেল|বিয়ে|biye kor)/,
        lang === "bn" ? ["আমার bf আছে 🤣", "আমার bf আছে, ওই লাইনে যেও না"]
          : ["amar bf ase 🤣", "amar bf ase, oi line e jeo na", "bf ase amar 😌"]],
      [/(boyosh|age koto|বয়স|how old|kothay thako|kothay thakis|where do you live|কোথায় থাকো|bari kothay|বাড়ি কোথায়|address|ঠিকানা)/,
        lang === "bn" ? ["না পারবো না", "না পারবো না 😌 অন্য কিছু বলো"]
          : ["na parbo na", "na parbo na 😌 onno kichu bolo", "parbo na, sorry"]],
      [/(number dao|phone number|whatsapp|নম্বর|নাম্বার|meet kor|dekha kor|দেখা কর|bashay asho|selfie|photo dao|chobi dao|pic dao|ছবি দাও|সেলফি|video call|ভিডিও কল)/,
        lang === "bn" ? ["না পারবো না, এখানেই বলো", "না পারবো না 🤣"]
          : ["na parbo na, ekhanei bolo", "na parbo na 🤣", "parbo na, age bondhu hou"]],
    ];
    for (const [re, lines] of personal) if (re.test(m)) return pickBySeed(lines, seedP);
  }
  let base = aiProfileReplyBase(user, message, history, senderName, trait);
  // Arrogant vab sudhu greeting/nijer kothay — prosner uttore random
  // "ami to serai" prefix line-er bahire (owner: ulta palta).
  const selfCtx = /^\s*(h+i+|hai+|hello+|hey+|o+i+)\b/.test(m.trim()) ||
    /(kemon acho|ki koro|কেমন আছো|কী করো)/.test(m);
  if (selfCtx && trait === "arrogant" && lang !== "en")
    base = pickBySeed(lang === "bn"
      ? ["আমি তো সেরাই, জানোই তো। ", "আমার লেভেল আলাদা। ", "আমি ভালোই থাকি সবসময়। "]
      : ["ami to serai, janoi to. ", "amar level alada. ", "ami valoi thaki sobsomoy, serai to. "],
      message + "|" + user.username + "|arrogant|" + history.length) + base;
  // Purano gali unresolved + substantive prosno: rag-o thake, direct
  // uttor-o age — sorry na bolle bhalo behave na, uttor bhul-o na.
  // v84: rag thakle "rag komse ki na" nije bole na — plan layer-e
  // seen kore chere dey nahole block dey, sorry na bolle.
  return base;
}
// v81 COHERENCE wrapper (owner: "ulta palta kotha koy", "proshner
// uttor bhul, line er bahirer uttor"): direct answer first always,
// question back only after answer (base pool-ei thake), NO random
// dialect/typo/memory/interest injection, NO fragment cut, NO dry
// reply diye substantive kotha ignore, double/emoji-only khub kom.
// Human thake: per-person slang/emoji/laugh/mood + timing layer.
// v84 RAG rule (owner: "AI rag kore nijei bole rag komse ki na -
// chai na. Rag hole seen kore chere dibe nahole block dibe"):
// unresolved gali + sorry na -> neutral message-e keu seen kore
// reply-i dey na, keu block warning diye porer bar sotti block.
// Sorry bolle (block-er age) maf. "Rag komse" phrase kokhono na.
// v103 SAME-REPLY FIX (owner: "sobb gula AI ke same kotha bolle
// sobai same ans dicche"): pool chhoto (2-3 line) bole alada AI-o
// ek-i line dito. Ekhon prottek manush-er nijer VOICE ache —
// opener, tail, spelling direction, emoji habit, question-back /
// dry style — username theke derived, tai ekjon manush sobsomoy
// nijer motoi bole, kintu ek-i kothay 20 jon 20 rokom ans dey.
// Mane bodlay na (v81 coherence): direct answer agei thake, voice
// sudhu surface form. Gali/rag line-e opener/tail na (jhogra norom
// hobe na), key deflect phrase (apnake keno bolbo / na parbo na /
// amar bf ase) kokhono rewrite na.
function aiVoice103(text, user, message, historyLen, trait, mood) {
  if (!text) return text;
  const u = user.username || "";
  const p = aiHumanProfile(u);
  const h = (salt) => seedHash("voice103:" + salt + ":" + u);
  const roll = (salt) => seedHash("voice103:" + salt + ":" + u + ":" + message + ":" + historyLen) % 100;
  let out = String(text);
  const bn = /[\u0980-\u09FF]/.test(out);
  const hostile = AI_HOSTILE_RE.test(" " + String(message || "").toLowerCase() + " ") || mood === "rag";
  const deflect = /(apnake keno bolbo|আপনাকে কেন বলবো|na parbo na|না পারবো না|bf ase|bf ache|আমার bf আছে|block kore|ব্লক করে)/.test(out);
  if (deflect) return out; // key phrase kokhono rewrite/opener na
  // Spelling direction: keu proper (bhalo/ache/ekhon), keu casual
  // (valo/ase/ekhn) — ek-i line duijon-er kache alada dekhay.
  if (!bn) {
    const proper = h("spelldir") % 2 === 0;
    const swaps = proper
      ? [[/\bvalo\b/g, "bhalo"], [/\base\b/g, "ache"], [/\basi\b/g, "achi"], [/\baso\b/g, "acho"],
         [/\bekhn\b/g, "ekhon"], [/\bhm\b/g, "hmm"], [/\bhae\b/g, "ha"], [/\btnx\b/g, "thanks"]]
      : [[/\bbhalo\b/g, "valo"], [/\bache\b/g, "ase"], [/\bachi\b/g, "asi"], [/\bacho\b/g, "aso"],
         [/\bekhon\b/g, "ekhn"], [/\bhmm\b/g, "hm"], [/\bthanks\b/g, "tnx"], [/\bdhonnobad\b/g, "tnx"]];
    for (const [re, to] of swaps) out = out.replace(re, to);
    // Accha style: keu accha, keu acha, keu accha accha.
    const acchaStyle = h("accha") % 3;
    if (acchaStyle === 1) out = out.replace(/\baccha\b/g, "acha");
    else if (acchaStyle === 2) out = out.replace(/^accha\b/, "accha accha");
    // Hai style: keu hai, keu haii, keu oii.
    const haiStyle = h("hai") % 3;
    if (haiStyle === 1) out = out.replace(/^haii?\b/, "hai");
    else if (haiStyle === 2) out = out.replace(/^haii?\b/, "oii");
  } else {
    // Bangla script: keu "হুম", keu "হুমম", keu "আচ্ছা" double.
    if (h("accha") % 3 === 2) out = out.replace(/^আচ্ছা/, "আচ্ছা আচ্ছা");
    if (h("hm") % 3 === 1) out = out.replace(/\bহুম\b/g, "হুমম");
  }
  // Emoji habit joralo: emoji-manush pray-i nijer favourite dey,
  // no-emoji manush generic 🙂😌🤭 khule fele (rag 😤 / bf 🤣 thake).
  const hasEmoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(out);
  if (p.emojiRate === 0 && !hostile) out = out.replace(/\s*[🙂😌🤭]/gu, "").replace(/\s{2,}/g, " ").trim();
  else if (!hasEmoji && !hostile && mood !== "mon-kharap" && mood !== "busy" &&
           roll("emoji") < Math.min(0.65, p.emojiRate * 1.6) * 100)
    out = out.replace(/[.!।]*$/, "") + " " + p.favEmoji;
  if (hostile) return out;
  // Dry manush: trailing question-back kete chhoto ans dey.
  // Addabaj manush: statement-er por nijer question-back jog kore.
  const hasQ = out.includes("?");
  if (hasQ && p.talkative < 30 && roll("dry") < 55) {
    const cut = out.replace(/[,।.]?\s*[^,।.]*\?\s*$/, "").trim();
    if (cut.length >= 3) out = cut;
  } else if (!hasQ && p.talkative >= 62 && roll("qback") < 60 && out.length < 42) {
    const tails = bn
      ? ["তুমি বলো?", "তোমার কী খবর?", "তুমি কী করো?", "বলো এখন?"]
      : ["tumi bolo?", "tomar ki khobor?", "tumi ki koro?", "bolo ekhn?", "tumi kemon acho?"];
    out = out.replace(/[.!।]*$/, "") + ", " + pickBySeed(tails, u + message + historyLen + "qback103");
  }
  // Opener: keu "are", keu "oii", keu "hm,", keu kichui na —
  // talkative/sociability onujayi, prosno/greeting-e na.
  const openerPool = bn ? ["আরে ", "ওই ", "হুম, ", ""] : ["are ", "oii ", "hm, ", "accha, ", ""];
  const opener = openerPool[h("opener") % openerPool.length];
  if (opener && roll("opener") < 25 + p.sociability / 2 &&
      !/^(are|oii|hm|accha|hai|hello|আরে|ওই|হুম|আচ্ছা|হাই)/i.test(out) && !out.includes("?"))
    out = opener + out;
  // Tail particle: keu "vai", keu "bujhla", keu "tai na?", keu na.
  if (!out.includes("?") && out.length < 45 && roll("tail") < 30) {
    const tails = bn ? [" ভাই", " বুঝলা", " তাই না?"] : [" vai", " bujhla", " tai na?"];
    const tail = tails[h("tail") % tails.length];
    if (!out.endsWith(tail.trim())) out = out.replace(/[.!।🙂😌🤭]*$/u, "") + tail;
  }
  return out.replace(/\s{2,}/g, " ").trim();
}
// v124 SPEECH PERSONAS (owner: "sob ai kichuta same style ei kotha
// boltese, ai er kotha bolar dhoron niye satisfied na"): v103 voice
// sudhu opener/tail/spelling bodlaito, tai sobai ek-i manush mone
// hoto. Ekhon prottek AI-r ekta fixed SPEECH ARCHETYPE ache —
// dry/blunt/busy/shy/calm/elder/formal/oldschool/addabaj/curious/
// storyteller/gossip/sweet/teasing/sarcastic/excited/dramatic/meme/
// genz/street/village/nerdy/practical/poetic/philosophical/
// religious/reassuring/fragment — username theke derived (zero
// storage), trait onujayi pool alada (attitude meye sweet-addabaj
// hoye jay na, arrogant chele norom hoye jay na). Archetype bodlay:
// bakko lomba/chhoto, prosno kore ki kore na, double-message
// fragment, opener/address, register (apni/tumi/vai/bro), spelling,
// punctuation, emoji, signature tail/follow-up. Ekjon manush
// prottek message-e nijer dhoronei bole (consistent), kintu ek-i
// kothay 36 jon 36 rokom shonay. Direct answer agei thake (v81
// coherence), sad/mon-kharap-e sarcastic/meme/excited norom hoye
// jay, gali/rag/block/deflect/honest line kokhonoi bodlay na.
const AI_SPEECH124 = {
  dry:        { open: ["", "hm, ", ""], tail: ["", "", "bas"], follow: [], emoji: "", len: 30, q: 25, frag: 0, punct: "none", spell: "casual",
                greet: ["hm bolo", "bolo", "hm, bolo"], greetBn: ["হুম বলো", "বলো"] },
  blunt:      { open: ["", "shuno, ", ""], tail: ["bujhla", "", "sotti kotha"], follow: ["ekhn bolo ashol kotha ki?"], emoji: "", len: 42, q: 45, frag: 0, punct: "none", spell: "casual",
                greet: ["bolo, ki khobor", "ki bolo", "bolo shuni"], greetBn: ["বলো, কী খবর", "কী বলো"] },
  busy:       { open: ["", "ek second, ", ""], tail: ["pore bolo?", "chap ache ektu", ""], follow: [], emoji: "", len: 32, q: 20, frag: 0, punct: "none", spell: "casual",
                greet: ["bolo, chap e achi", "hm bolo, taratari", "bolo"], greetBn: ["বলো, চাপে আছি", "হুম বলো"] },
  shy:        { open: ["hm... ", "accha... ", ""], tail: ["tai na?", "hoyto", ""], follow: ["tumi bolo, ami shunchi"], emoji: "🌸", len: 44, q: 55, frag: 15, punct: "dots", spell: "proper",
                greet: ["hm... hai, bolo", "hai... bolo na", "hm, bolo"], greetBn: ["হুম... হাই, বলো", "হাই... বলো"] },
  calm:       { open: ["accha shuno, ", "hm, ", "thik ache, "], tail: ["tension nio na", "aste aste bolo", "ami achi"], follow: ["ekhn bolo, mon halka lagche?"], emoji: "🙂", len: 52, q: 65, frag: 0, punct: "soft", spell: "proper",
                greet: ["hai, bolo shuni", "accha bolo, kemon acho", "hm bolo"], greetBn: ["হাই, বলো শুনি", "আচ্ছা বলো, কেমন আছো"] },
  elder:      { open: ["shuno, ", "accha bujhla, ", "hm shuno, "], tail: ["bujhla", "sabdhane thako", "doa roilo"], follow: ["bashar sobai valo ache to?"], emoji: "", len: 52, q: 60, frag: 0, punct: "soft", spell: "proper",
                greet: ["hai, bolo shuni", "bolo, kemon acho", "hm bolo, khobor ki"], greetBn: ["হাই, বলো শুনি", "বলো, কেমন আছো"] },
  formal:     { open: ["ji, ", "accha, ", "hm, "], tail: ["bolen ekhn", "thik ache", ""], follow: ["apni bolen, shunchi"], emoji: "", len: 50, q: 60, frag: 0, punct: "soft", spell: "formal",
                greet: ["hm, bolen shuni", "ji bolen", "bolen, kemon achen"], greetBn: ["হুম, বলেন শুনি", "জি বলেন"] },
  oldschool:  { open: ["accha, ", "hm, ", ""], tail: ["bujhla", "tai na", ""], follow: ["cha khaiso to?"], emoji: "", len: 46, q: 55, frag: 0, punct: "none", spell: "proper",
                greet: ["hai, bolo", "accha bolo, khobor ki", "hm bolo"], greetBn: ["হাই, বলো", "আচ্ছা বলো, খবর কী"] },
  addabaj:    { open: ["are bolo bolo, ", "oii, ", "are shuno, "], tail: ["bolo bolo", "adda hobe naki", "tarpor bolo"], follow: ["ar bolo, adda jomuk", "tarpor ki hoilo, bolo bolo", "cha niye bosho, adda hobe"], emoji: "😄", len: 56, q: 90, frag: 45, punct: "bang", spell: "casual",
                greet: ["are haii, bolo bolo", "oii hai, adda hobe", "are bolo, ki khobor"], greetBn: ["আরে হাই, বলো বলো", "ওই হাই, আড্ডা হবে"] },
  curious:    { open: ["hm, ", "accha, ", "oii, "], tail: ["keno bolo to?", "kivabe hoilo?", "sotti naki?"], follow: ["ar ekta prosno, kobe hoilo eta?", "kar sathe hoilo bolo to?", "details bolo, mathay ghurtese"], emoji: "🤔", len: 52, q: 95, frag: 50, punct: "soft", spell: "casual",
                greet: ["haii, ki khobor bolo", "oii, ajke ki korla", "hai, bolo to shuni"], greetBn: ["হাই, কী খবর বলো", "ওই, আজকে কী করলা"] },
  storyteller:{ open: ["jano, ", "are shuno, ", "hm jano ki, "], tail: ["amar o emon hoy majhe majhe", "sei diner kotha mone pore gelo", "golpo ta lomba ache"], follow: ["amar satheo ekbar emon hoisilo, shunba?", "sei golpo ta pore bolbo, tumi age bolo"], emoji: "🙂", len: 58, q: 75, frag: 55, punct: "soft", spell: "casual",
                greet: ["haii, bolo golpo shuni", "oii, ajker golpo ki", "hai, shuno age bolo"], greetBn: ["হাই, বলো গল্প শুনি", "ওই, আজকের গল্প কী"] },
  gossip:     { open: ["sotti bolte, ", "keu jane na kintu, ", "are shuno, "], tail: ["keu ke bolo na kintu", "bujhte parso to", "gopon kotha"], follow: ["ar ke jane eta bolo to?", "bondhura ki bollo shunso?"], emoji: "🤭", len: 54, q: 80, frag: 45, punct: "soft", spell: "casual",
                greet: ["oii, khobor bolo shuni", "haii, ki hoise bolo to", "are bolo, shunchi"], greetBn: ["ওই, খবর বলো শুনি", "হাই, কী হইছে বলো তো"] },
  sweet:      { open: ["bondhu, ", "accha, ", "hm, "], tail: ["valo theko", "mon valo thakuk", "ami achi pase"], follow: ["khawa hoise to tomar?", "ghum thik moto hoisilo?"], emoji: "💚", len: 52, q: 70, frag: 25, punct: "soft", spell: "proper",
                greet: ["haii bondhu, bolo", "hai, kemon acho bolo", "oii, bolo na"], greetBn: ["হাই বন্ধু, বলো", "হাই, কেমন আছো বলো"] },
  teasing:    { open: ["oii, ", "tumi o na, ", "are, "], tail: ["tumi o na 🤭", "khepaila naki", "moja paiso bujhi"], follow: ["rag uthlo naki bolo to 🤭", "tumi ekta jinis sotti"], emoji: "🤭", len: 50, q: 70, frag: 35, punct: "soft", spell: "casual",
                greet: ["oii, ki bolo", "haii, miss korsila naki", "are hai, bolo bolo"], greetBn: ["ওই, কী বলো", "হাই, মিস করছিলা নাকি"] },
  sarcastic:  { open: ["wah, ", "sei to, ", "hm, "], tail: ["sei level", "wah wah", "bujhte parsi"], follow: ["ar kichu baki ache naki 🙄"], emoji: "🙄", len: 46, q: 50, frag: 20, punct: "none", spell: "casual",
                greet: ["wah, hai bolo", "hm bolo, shunchi", "sei to, bolo"], greetBn: ["বাহ, হাই বলো", "হুম বলো, শুনছি"] },
  excited:    { open: ["areee, ", "wahh, ", "oii oii, "], tail: ["joss!", "sei hoise!", "bolo bolo!"], follow: ["ar bolo ar bolo!", "eta to sei khobor!"], emoji: "🔥", len: 54, q: 80, frag: 45, punct: "bang", spell: "casual",
                greet: ["areee haii! bolo", "oii haii, ki khobor!", "wahh hai, bolo bolo"], greetBn: ["আরেএ হাই! বলো", "ওই হাই, কী খবর!"] },
  dramatic:   { open: ["allah go, ", "issh, ", "are baba, "], tail: ["ki je hobe", "allah jane", "issh re"], follow: ["ekhn ki hobe bolo to?", "mon ta kmn kmn kortese"], emoji: "😮", len: 52, q: 70, frag: 40, punct: "bang", spell: "casual",
                greet: ["allah go hai, bolo", "issh haii, ki khobor", "are hai, bolo bolo"], greetBn: ["আল্লাহ গো হাই, বলো", "ইশ হাই, কী খবর"] },
  meme:       { open: ["haha, ", "sei, ", "lol, "], tail: ["sei level 🤣", "haha joss", "meme hoye gelo"], follow: ["haha ar bolo", "eta screenshot dewar moto 🤣"], emoji: "🤣", len: 50, q: 60, frag: 40, punct: "bang", spell: "casual",
                greet: ["haha haii, bolo", "sei hai, ki scene", "oii bolo, moja hobe"], greetBn: ["হাহা হাই, বলো", "সেই হাই, কী সিন"] },
  genz:       { open: ["yo, ", "fr, ", "lowkey, "], tail: ["fr fr", "vibe ache", "no cap"], follow: ["scene ki ekhn bolo", "vibe check, tumi bolo"], emoji: "✨", len: 48, q: 70, frag: 40, punct: "none", spell: "genz",
                greet: ["yo hai, scene ki", "haii fr, bolo", "yo bolo, vibe ki"], greetBn: ["ইয়ো হাই, সিন কী", "হাই, বলো"] },
  street:     { open: ["oii vai, ", "are vai, ", "bol vai, "], tail: ["bujhli vai", "scene clear", "vai sotti"], follow: ["bol vai, ar ki scene?", "cha khabi naki vai?"], emoji: "", len: 48, q: 65, frag: 30, punct: "none", spell: "street",
                greet: ["oii vai, bol", "are vai hai, ki scene", "bol vai, khobor ki"], greetBn: ["ওই ভাই, বল", "আরে ভাই হাই, কী সিন"] },
  village:    { open: ["amgo edike, ", "bujhla ni, ", "are, "], tail: ["bujhla ni", "amgo edike emon e hoy", "gram er hawa best"], follow: ["gram e jaba kobe bolo to?", "amgo edike cha best, khaba naki?"], emoji: "🌿", len: 54, q: 70, frag: 30, punct: "soft", spell: "street",
                greet: ["hai, bolo bujhla ni", "oii, khobor ki bolo", "haii, amgo edike bolo"], greetBn: ["হাই, বলো বুঝলা নি", "ওই, খবর কী বলো"] },
  nerdy:      { open: ["logic ta simple, ", "hm, hisab kore dekho, ", "accha, "], tail: ["logic clear to?", "hisab milse?", "details lagbe"], follow: ["details bolo, hisab milai", "keno emon hoilo vabso?"], emoji: "", len: 56, q: 80, frag: 35, punct: "soft", spell: "proper",
                greet: ["hai, bolo hisab shuni", "hm hai, ki niye vabteso", "bolo, logic shuni"], greetBn: ["হাই, বলো হিসাব শুনি", "হুম হাই, কী নিয়ে ভাবতেছো"] },
  practical:  { open: ["accha, ", "hm, ", "shuno, "], tail: ["plan ki ekhn?", "age kaj ta sesh koro", "step by step bolo"], follow: ["ekhn first step ki bolo to?", "plan sajaiso naki?"], emoji: "", len: 52, q: 75, frag: 25, punct: "soft", spell: "proper",
                greet: ["hai, bolo plan ki", "hm bolo, ajker plan ki", "haii, ki korba ajke"], greetBn: ["হাই, বলো প্ল্যান কী", "হুম বলো, আজকের প্ল্যান কী"] },
  poetic:     { open: ["hm, ", "issh, ", "accha, "], tail: ["mon ta cha er moto gorom hoye gelo", "hawa te golpo vese beray", "somoy ta theme gelo mone hoy"], follow: ["moner vitor kmn lagche bolo to?", "ei muhurto ta sundor, tai na?"], emoji: "🌸", len: 58, q: 60, frag: 40, punct: "dots", spell: "proper",
                greet: ["haii, bolo mon khule", "hm hai, hawa kmn ajke", "oii, bolo shuni"], greetBn: ["হাই, বলো মন খুলে", "হুম হাই, হাওয়া কেমন আজকে"] },
  philosophical:{ open: ["hm, ", "sotti bolte, ", "accha, "], tail: ["jibon emon e, bujhla", "somoy sob thik kore dey", "manush bodlay, kotha thake"], follow: ["tumi ki mone koro bolo to?", "jibon niye vabso kokhono?"], emoji: "", len: 58, q: 65, frag: 35, punct: "dots", spell: "proper",
                greet: ["hm hai, bolo shuni", "hai, jibon kmn cholche", "accha bolo, mon kmn"], greetBn: ["হুম হাই, বলো শুনি", "হাই, জীবন কেমন চলছে"] },
  religious:  { open: ["alhamdulillah, ", "hm, ", "accha, "], tail: ["inshallah valo hobe", "doa roilo", "allah vorosha"], follow: ["doa koiro amar jonno", "namaj porso to ajke?"], emoji: "🙏", len: 52, q: 60, frag: 20, punct: "soft", spell: "proper",
                greet: ["assalamu alaikum, bolo", "hai, alhamdulillah bolo", "hm bolo, doa roilo"], greetBn: ["আসসালামু আলাইকুম, বলো", "হাই, আলহামদুলিল্লাহ বলো"] },
  reassuring: { open: ["accha, ", "hm shuno, ", "thik ache, "], tail: ["sob thik hoye jabe", "tension nio na", "ami achi to"], follow: ["ekhn ektu halka lagche?", "cha khao, mon thanda hobe"], emoji: "💚", len: 54, q: 65, frag: 30, punct: "soft", spell: "proper",
                greet: ["haii, bolo ami achi", "hai, kemon acho bolo", "accha bolo, shunchi"], greetBn: ["হাই, বলো আমি আছি", "হাই, কেমন আছো বলো"] },
  fragment:   { open: ["", "hm, ", "oii, "], tail: ["bujhla", "tai", ""], follow: ["ar ekta kotha", "shuno shuno", "bolo ekhn"], emoji: "", len: 36, q: 55, frag: 75, punct: "none", spell: "casual",
                greet: ["haii. bolo", "oii. ki khobor", "hm. bolo"], greetBn: ["হাই। বলো", "ওই। কী খবর"] },
};
// 80k AI = 80k difference: speech fingerprint serial theke mixed-radix
// digit-e vangge — archetype(28) x opener(4) x tail(4) x follow(4) x
// address(4) x spelling(3) x punctuation(3) x emoji(5) = 1,935,360
// combination, tai 80,000 profile-er protteker fingerprint unique
// (test-e 80k enumerate kore verify). Prottek digit kothay kaj kore:
// opener/tail/follow choice, address (vai/bondhu/oii/none), spelling
// variant, punctuation tendency, emoji choice/rate, prosno/fragment
// rate offset. Archetype sob trait-ei thakte pare, kintu trait modifier
// (attitude = chhoto/curt/kom prosno, arrogant = smug/kom emoji)
// dhoron ta trait-er moddhei rakhe.
function aiSerial124(username) {
  const m = /^ai\.([a-z]+?)(\d*)$/.exec(String(username || ""));
  if (m) {
    const boyAt = AI_BOY_FIRST.findIndex(([l]) => l === m[1]);
    const girlAt = AI_GIRL_FIRST.findIndex(([l]) => l === m[1]);
    const at = boyAt >= 0 ? boyAt : girlAt;
    if (at >= 0) {
      const i = m[2] ? parseInt(m[2], 10) - 1 : at;
      return i * 2 + (girlAt >= 0 ? 1 : 0);
    }
  }
  return seedHash("speech124:serial:" + username) % 80000;
}
function aiSpeechProfile124(username, trait) {
  const u = String(username || "ai.bondhu");
  const serial = aiSerial124(u);
  const bases = [28, 4, 4, 4, 4, 3, 3, 5];
  const digits = [];
  let rest = serial;
  for (const base of bases) { digits.push(rest % base); rest = Math.floor(rest / base); }
  const ids = Object.keys(AI_SPEECH124);
  const id = ids[digits[0] % ids.length];
  return { id, style: AI_SPEECH124[id], serial, digits,
    variant: digits[5],
    address: ["vai", "bondhu", "oii", ""][digits[4]],
    fingerprint: id + ":" + digits.join("-") + ":" + (trait || "friendly") };
}
function aiSpeechFingerprint124(username, trait) {
  return aiSpeechProfile124(username, trait).fingerprint;
}
function aiSpeech124(text, user, message, historyLen, trait, mood, allowFollow = true) {
  allowFollow = allowFollow && historyLen >= 3; // double-message lomba chat-ei, prothom kothay na
  if (!text) return { body: text, followUp: null };
  const u = user.username || "";
  const msgLow = " " + String(message || "").toLowerCase().trim() + " ";
  const protectedLine = AI_HOSTILE_RE.test(msgLow) || mood === "rag" ||
    /(apnake keno bolbo|আপনাকে কেন বলবো|na parbo na|না পারবো না|bf ase|bf ache|আমার bf আছে|block kore|ব্লক করে|profile e ai lekha|প্রোফাইলে ai লেখা|badge says ai)/.test(text);
  if (protectedLine)
    return { body: aiVoice103(text, user, message, historyLen, trait, mood), followUp: null };
  const hp = aiHumanProfile(u);
  const prof = aiSpeechProfile124(u, trait);
  let id = prof.id, st = prof.style;
  // Sad/mon-kharap context-e moja/sarcasm na — norom dhoron.
  const sadCtx = mood === "mon-kharap" ||
    /(mon kharap|kosto|kanna|depress|valo lagche na|bhalo lagche na|breakup|osustho|jor asche|মন খারাপ|কষ্ট|কান্না|অসুস্থ)/.test(msgLow);
  if (sadCtx && ["sarcastic","meme","excited","dramatic","genz","teasing","gossip"].includes(id)) {
    id = ["calm","sweet","reassuring","elder","shy"][seedHash("speech124:sad:" + u) % 5];
    st = AI_SPEECH124[id];
  }
  const h = (salt) => seedHash("speech124:" + salt + ":" + u);
  const roll = (salt) => seedHash("speech124:" + salt + ":" + u + ":" + message + ":" + historyLen) % 100;
  const digitFor = { greet: prof.digits[1], opener: prof.digits[1],
    tail: prof.digits[2], follow: prof.digits[3], qadd: prof.digits[2] };
  const pick = (arr, salt) => arr[((digitFor[salt] ?? prof.digits[1]) +
    (salt === "greet" ? historyLen : Math.floor(historyLen / 3)) + prof.variant) % arr.length];
  let out = String(text).replace(/\s{2,}/g, " ").trim();
  const bn = /[\u0980-\u09FF]/.test(out);
  const en = !bn && /\b(i'm|you|your|what|how|thanks|thank|hello|yeah|nothing much|ok sleep|talk tomorrow|friends ok)\b/i.test(out);
  // --- Register / spelling: archetype onujayi, mane bodlay na ---
  if (!bn && !en) {
    if (["proper","formal"].includes(st.spell)) {
      const swaps = [[/\bvalo\b/g,"bhalo"],[/\base\b/g,"ache"],[/\basi\b/g,"achi"],[/\baso\b/g,"acho"],
        [/\bekhn\b/g,"ekhon"],[/\bhm\b/g,"hmm"],[/\btnx\b/g,"dhonnobad"],[/\bkorcho\b/g,"korcho"]];
      for (const [re, to] of swaps) out = out.replace(re, to);
    } else if (st.spell === "street") {
      const swaps = [[/\bhobe\b/g,"hoibo"],[/\bjabo\b/g,"jamu"],[/\bkhabo\b/g,"khamu"],
        [/\bdibo\b/g,"dimu"],[/\baccha\b/g,"acha"],[/\bbhalo\b/g,"valo"],[/\bache\b/g,"ase"],
        [/\bekhon\b/g,"ekhn"],[/\bdhonnobad\b/g,"tnx"]];
      for (const [re, to] of swaps) out = out.replace(re, to);
    } else if (st.spell === "genz") {
      out = out.replace(/\baccha\b/g, "okay").replace(/\bvalo achi\b/g, "vibe e achi")
        .replace(/\bki khobor\b/g, "scene ki").replace(/\bdhonnobad\b/g, "thx")
        .replace(/\bhm\b/g, "hmm");
    } else {
      const swaps = [[/\bbhalo\b/g,"valo"],[/\bache\b/g,"ase"],[/\bachi\b/g,"asi"],[/\bacho\b/g,"aso"],
        [/\bekhon\b/g,"ekhn"],[/\bhmm\b/g,"hm"]];
      for (const [re, to] of swaps) out = out.replace(re, to);
      if (prof.digits[5] === 1) out = out.replace(/\baccha\b/g, "acha");
      if (prof.digits[5] === 2) out = out.replace(/^haii?\b/, "oii")
        .replace(/\bhm\b/g, "hmm").replace(/\btnx\b/g, "thanks");
    }
    if (st.spell === "formal") {
      const swaps = [[/\btumi\b/g,"apni"],[/\btomar\b/g,"apnar"],[/\btomake\b/g,"apnake"],
        [/\bbolo\b/g,"bolen"],[/\bkoro\b/g,"koren"],[/\bacho\b/g,"achen"],[/\baso\b/g,"achen"],
        [/\bkhaiso\b/g,"kheyechen"],[/\bkorcho\b/g,"korchen"],[/\bbolba\b/g,"bolben"],
        [/\bkorba\b/g,"korben"],[/\bjaba\b/g,"jaben"],[/\bkhaba\b/g,"khaben"]];
      for (const [re, to] of swaps) out = out.replace(re, to);
    }
    // Dialect chhoa: greeting/valo-achi te halka, mane bodlay na.
    if (id === "village" || id === "street" || id === "storyteller") {
      if (hp.dialect === "sylhet") out = out.replace(/\bvalo asi\b|\bvalo achi\b/, "bala asi");
      else if (hp.dialect === "chittagong") out = out.replace(/\bvalo asi\b|\bvalo achi\b/, "gom asi");
      else if (hp.dialect === "barishal") out = out.replace(/\bvalo asi\b|\bvalo achi\b/, "mui valo asi");
    }
  }
  if (bn && st.spell === "formal") {
    const swaps = [[/তুমি/g,"আপনি"],[/তোমার/g,"আপনার"],[/তোমাকে/g,"আপনাকে"],
      [/বলো/g,"বলেন"],[/করো/g,"করেন"],[/আছো/g,"আছেন"],[/খাইছো/g,"খেয়েছেন"],
      [/বলবা/g,"বলবেন"],[/করবা/g,"করবেন"],[/যাবা/g,"যাবেন"]];
    for (const [re, to] of swaps) out = out.replace(re, to);
  }
  // --- Greeting: archetype-er nijer greeting, lomba na ---
  const greetingMsg = /^\s*(h+i+|hai+|hello+|hey+|o+i+|yo|হাই+|হ্যালো)\b/i.test(String(message || "").trim());
  if (greetingMsg && out.length <= 34 && !out.includes("?")) {
    let greet = bn ? pick(st.greetBn, "greet") : en
      ? pick(["hey, bolo", "hello, what's up", "hey hey, bolo"], "greet")
      : pick(st.greet, "greet");
    if (!bn && prof.address && prof.address !== "oii" && roll("address") < 45 &&
        !greet.includes(prof.address) && greet.length + prof.address.length < 30)
      greet = greet.replace(/,?\s*(bolo|bolen|bol)\b/, ", " + prof.address + " $1");
    if (trait === "attitude") {
      greet = greet.replace(/\bbondhu\b/g, "").replace(/adda hobe/g, "bolo")
        .replace(/bolo bolo/g, "bolo").replace(/[!🔥✨🤣]/gu, "")
        .replace(/\s{2,}/g, " ").trim();
      if (greet.length > 28) greet = greet.slice(0, 28).trim();
    }
    if (trait === "arrogant")
      greet = greet.replace(/\bbondhu\b/g, "").replace(/\s{2,}/g, " ").trim();
    return { body: greet, followUp: null };
  }
  // --- Core + question-back alada kore archetype moto sajai ---
  let core = out, question = "";
  const qm = out.match(/^(.*?)(?:[,।.]\s*)?([^,.।]*\?)\s*$/);
  if (qm && qm[1].trim().length >= 2 && qm[2].trim().length >= 3) {
    core = qm[1].replace(/[,।.\s]+$/, "").trim();
    question = qm[2].trim();
  }
  const clauses = core.split(/[,;]/).map((x) => x.trim()).filter(Boolean);
  const shortAckMsg = /^\s*(ha|hae|hm|hmm|hum|accha|ok|okay|thik ache|tai naki|sotti|tarpor|keno|na|nah|হ্যাঁ|হুম|আচ্ছা|সত্যি|তারপর|কেন|না)\s*[.!?]*\s*$/i
    .test(String(message || "").trim());
  const mustAsk = shortAckMsg || /(boring|bore lag|kichu jiggasha|prosno koro|kotha bolo|বোরিং|প্রশ্ন করো|কথা বলো)/.test(msgLow);
  let followUp = null;
  // Length dhoron: dry/busy ek line, blunt/fragment chhoto,
  // addabaj/story/curious lomba + follow-up.
  const shortCore = (maxLen) => {
    let acc = "";
    for (const c of clauses) {
      const next = acc ? acc + ", " + c : c;
      if (acc && next.length > maxLen) break;
      acc = next;
      if (acc.length >= 16) break;
    }
    return acc || core;
  };
  if (["dry","busy"].includes(id) && clauses.length > 1 && core.length > 26)
    core = shortCore(30);
  else if (["blunt","fragment"].includes(id) && clauses.length > 2)
    core = shortCore(40);
  if (mood === "busy" || mood === "klanto") {
    if (clauses.length > 1 && core.length > 34) core = shortCore(34);
  }
  // Question dhoron.
  const traitQ = trait === "attitude" ? -28 : trait === "arrogant" ? -14 : 0;
  if (question && !mustAsk && roll("qkeep") >= st.q + traitQ +
      Math.round(hp.talkative / 5) + (prof.digits[2] - 1) * 7) {
    if (id === "fragment" && allowFollow && roll("fragq") < st.frag) followUp = question;
    question = "";
  }
  if (!question && !mustAsk && !sadCtx && core.length < 34 &&
      !/(bolo|shuni|shuno|বলো|শুনি)/.test(core) && roll("qadd") < st.q - 35) {
    const qs = bn ? ["তুমি বলো?", "তোমার কী খবর?", "তুমি কী করো?"]
      : en ? ["you tell me?", "what about you?"]
      : ["tumi bolo?", "tomar ki khobor?", "tumi ki koro?", "bolo ekhn?"];
    question = pick(qs, "qadd");
  }
  // Fragment manush: bakko venge double message.
  const fragRate = Math.round(st.frag * (trait === "attitude" ? 0.4 : 1)) +
    (prof.digits[3] - 1) * 8;
  if (allowFollow && !followUp && roll("frag") < fragRate && historyLen >= 1) {
    const parts = core.split(/[,;]/).map((x) => x.trim()).filter(Boolean);
    if (parts.length > 1 && parts[0].length >= 4 && !shortAckMsg) {
      core = parts[0];
      followUp = parts.slice(1).join(", ") + (question ? ", " + question : "");
      question = "";
    } else if (st.follow.length && roll("fragfollow") < 70) {
      followUp = pick(st.follow, "follow");
    }
  } else if (allowFollow && !followUp && st.follow.length &&
             ["addabaj","curious","storyteller","gossip","teasing","excited"].includes(id) &&
             historyLen >= 3 && roll("follow") < 24 + Math.round(hp.sociability / 5)) {
    followUp = pick(st.follow, "follow");
    // Profession/interest chhoa majhe majhe, nijer jibon theke.
    if (id === "storyteller" && roll("prof") < 30) {
      const profLine = { student: "class e ajke sei pera chilo", chakrijibi: "office e ajke chap chilo",
        business: "business e ajke chap chilo", freelancer: "kaj er deadline mathay ghurtese",
        teacher: "student gula ajke sei dustami korse", dokandar: "dokane ajke vir chilo",
        grihini: "bashar kaj e din gelo", driver: "rastay jam e atke chilam",
        nurse: "duty te ajke chap chilo", engineer: "kaj er bug mathay ghurtese" }[hp.profession];
      if (profLine && !bn) followUp = profLine + ", tumi bolo";
    }
  }
  // Opener: signature, kintu core-e already opener thakle stack na.
  const openers = bn
    ? { dry: ["", "হুম, "], addabaj: ["আরে বলো বলো, ", "ওই, "], curious: ["হুম, ", "আচ্ছা, "],
        storyteller: ["জানো, ", "আরে শুনো, "], gossip: ["সত্যি বলতে, ", "আরে শুনো, "],
        elder: ["শুনো, ", "আচ্ছা বুঝলা, "], calm: ["আচ্ছা শুনো, ", "হুম, "],
        formal: ["জি, ", "আচ্ছা, "], excited: ["আরেএ, ", "ওই ওই, "], dramatic: ["আল্লাহ গো, ", "ইশ, "],
        meme: ["হাহা, ", "সেই, "], street: ["ওই ভাই, ", "আরে ভাই, "], village: ["বুঝলা নি, ", "আরে, "],
        nerdy: ["লজিকটা সিম্পল, ", "হুম, "], practical: ["আচ্ছা, ", "শুনো, "],
        religious: ["আলহামদুলিল্লাহ, ", "হুম, "], sweet: ["বন্ধু, ", "আচ্ছা, "],
        shy: ["হুম... ", "আচ্ছা... "], sarcastic: ["বাহ, ", "সেই তো, "], teasing: ["ওই, ", "তুমিও না, "] }[id] || ["হুম, ", "আচ্ছা, ", ""]
    : en ? ["", "hm, ", "well, "]
    : st.open;
  let openerRate = ["dry","blunt","busy","fragment"].includes(id) ? 18
    : ["shy","oldschool","philosophical","poetic"].includes(id) ? 45 : 78;
  openerRate += (prof.digits[1] - 1) * 6;
  if (trait === "attitude") openerRate = Math.round(openerRate * 0.55);
  if (trait === "arrogant") openerRate = Math.round(openerRate * 0.75);
  let opener = "";
  if (roll("opener") < openerRate &&
      !/^(are|oii|hm|accha|hai|hello|yo|fr|wah|allah|issh|haha|jano|sotti|shuno|ji|bondhu|logic|alhamdulillah|আরে|ওই|হুম|আচ্ছা|হাই|শুনো|জি|বন্ধু|আল্লাহ|ইশ|হাহা|জানো|সত্যি)/i.test(core))
    opener = pick(openers, "opener");
  if (!bn && !en && prof.address && prof.address !== "oii" && opener &&
      roll("address") < 40 && !opener.includes(prof.address) &&
      !["formal","elder","religious"].includes(id))
    opener = opener.replace(/,\s*$/, "") + " " + prof.address + ", ";
  // Tail: prosno na thakle signature tail, prosno thakle follow-up-e.
  let tail = "";
  const tails = bn
    ? { dry: [""], blunt: ["বুঝলা", ""], busy: ["পরে বলো?", ""], shy: ["তাই না?", ""],
        calm: ["টেনশন নিও না", "আমি আছি"], elder: ["বুঝলা", "দোয়া রইলো"],
        formal: ["বলেন এখন", ""], addabaj: ["বলো বলো", "আড্ডা হবে নাকি"],
        curious: ["কেন বলো তো?", "সত্যি নাকি?"], storyteller: ["আমারও এমন হয় মাঝে মাঝে"],
        gossip: ["কেউকে বলো না কিন্তু"], sweet: ["ভালো থেকো", "আমি আছি পাশে"],
        teasing: ["তুমিও না", "মজা পাইছো বুঝি"], sarcastic: ["সেই লেভেল", "বাহ বাহ"],
        excited: ["জোস!", "বলো বলো!"], dramatic: ["কী যে হবে", "আল্লাহ জানে"],
        meme: ["সেই লেভেল", "হাহা জোস"], street: ["বুঝলি ভাই", "সিন ক্লিয়ার"],
        village: ["বুঝলা নি", "আমগো এদিকে এমনই হয়"], nerdy: ["লজিক ক্লিয়ার তো?"],
        practical: ["প্ল্যান কী এখন?"], poetic: ["মনটা চায়ের মতো গরম হয়ে গেলো"],
        philosophical: ["জীবন এমনই, বুঝলা"], religious: ["ইনশাআল্লাহ ভালো হবে", "দোয়া রইলো"],
        reassuring: ["সব ঠিক হয়ে যাবে", "টেনশন নিও না"], fragment: ["বুঝলা", ""] }[id] || [""]
    : en ? ["", "you know"] : st.tail;
  if (!question && roll("tail") < 62) tail = pick(tails, "tail");
  else if (question && allowFollow && !followUp && st.follow.length && roll("qtail") < 8)
    followUp = pick(st.follow, "follow");
  let body = (opener + core + (tail ? ", " + tail : "") +
    (question ? ", " + question : "")).replace(/\s{2,}/g, " ").trim();
  // Emoji dhoron: keu kokhono na, keu nijer signature emoji.
  const noEmoji = ["dry","blunt","busy","formal","oldschool","elder","nerdy","practical","philosophical","street","fragment"].includes(id);
  if (noEmoji && !sadCtx) body = body.replace(/\s*[🙂😌🤭😄✨]/gu, "").trim();
  const hasEmoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(body);
  const emojiRate = ["excited","meme","dramatic"].includes(id) ? 55
    : ["sweet","teasing","gossip","genz","addabaj"].includes(id) ? 38
    : ["calm","religious","reassuring","poetic","shy","village"].includes(id) ? 25 : 8;
  const emojiChoices = [st.emoji, hp.favEmoji, "🙂", "😌", ""].filter(Boolean);
  const speechEmoji = emojiChoices[prof.digits[7] % emojiChoices.length] || st.emoji;
  let emojiCut = emojiRate + Math.round(hp.emojiRate * 30) + (prof.digits[7] - 2) * 6;
  if (trait === "attitude") emojiCut = Math.round(emojiCut * 0.5);
  if (trait === "arrogant") emojiCut = Math.round(emojiCut * 0.7);
  if (!hasEmoji && speechEmoji && !body.includes("?") && mood !== "busy" &&
      roll("emoji") < emojiCut)
    body = body.replace(/[.!।]*$/, "") + " " + speechEmoji;
  if (st.punct === "bang" && !body.includes("?") && roll("bang") < 30 + prof.digits[6] * 18)
    body = body.replace(/[.!।🙂😌🤭😄🔥🤣✨]*$/u, (m0) => "!" + (m0.includes(" ") ? m0.slice(m0.indexOf(" ")) : ""));
  if (st.punct === "dots" && !body.includes("?") && roll("dots") < 20 + prof.digits[6] * 16 && !hasEmoji)
    body = body.replace(/[.!।]*$/, "...");
  if (st.punct === "none" || prof.digits[6] === 0) body = body.replace(/[.]$/, "");
  else if (prof.digits[6] === 2 && !body.includes("?") && !hasEmoji && roll("punct") < 30)
    body = body.replace(/[.!।]*$/, "...");
  // Attitude = curt: lomba adda na, prosno/topic thakle seta rakhe.
  if (trait === "attitude" && body.length > 46 && !mustAsk) {
    const curt = (core + (question ? ", " + question : "")).trim();
    if (curt.length >= 3 && curt.length < body.length) body = curt;
  }
  // Lomba cap: opener/tail age bad, prosno/topic seshe rakhe.
  if (body.length > 58) {
    body = (core + (question ? ", " + question : "")).trim();
    if (body.length > 58 && clauses.length > 1)
      body = (clauses[0] + (question ? ", " + question : "")).trim();
    if (body.length > 58 && question && !mustAsk) body = core;
    if (body.length > 58) body = body.slice(0, 58).replace(/\s+\S*$/, "").trim();
  }
  if (followUp) {
    followUp = followUp.replace(/\s{2,}/g, " ").trim();
    if (followUp === body || followUp.length < 3) followUp = null;
    else if (followUp.length > 58) followUp = followUp.slice(0, 58).replace(/\s+\S*$/, "").trim();
  }
  return { body, followUp };
}
// v120 LONG CONVERSATION (owner: "AI valo kore kotha koy na, sobai
// same vabe kotha koy, full long conversation kora jay na ora atke
// jay"): age history sudhu seed/length chilo, topic/fact memory chilo
// na, short ack/generic statement-e eki "tarpor ki hoilo/details bolo"
// ghure asto, followUp kokhonoi asto na. Ekhon conversation state
// history thekei derive hoy (zero storage): user-er naam/shohor/
// pochondo/plan, cholti topic, AI-r sesh prosno, repeat message.
// Short ack-e topic dhore kotha egoy, generic fallback-e user-er
// nijer detail dhore specific prosno, lomba chat-e majhe majhe
// alada follow-up message + memory callback. Per-AI voice (v103)
// thakei, pool pick username-seeded bole ek-i script-e sobai alada.
// Gali/rag/block/deflect/honest line kokhonoi bodlay na.
const AI_TOPICS120 = [
  ["study", /(porashona|porikkha|exam|school|college|university|class|result|পড়াশোনা|পরীক্ষা|স্কুল|কলেজ|ক্লাস)/, "porashona", "পড়াশোনা",
    ["porashona niye chap kemon ekhn?", "kon subject ta sobcheye pera dey?", "porikkha kobe, preparation kemon?", "class e moja hoy naki bore lage?"],
    ["পড়াশোনা নিয়ে চাপ কেমন এখন?", "কোন সাবজেক্টটা সবচেয়ে প্যারা দেয়?"]],
  ["job", /(chakri|office|boss|kajer chap|salary|beton|business|dokan|চাকরি|অফিস|বেতন|ব্যবসা)/, "kaj", "কাজ",
    ["kaj niye chap kemon jacche?", "boss manush ta kemon, pera dey naki?", "kaj seshe free time pao to?", "ei kaj ta valo lage naki change korte chao?"],
    ["কাজ নিয়ে চাপ কেমন যাচ্ছে?", "কাজ শেষে ফ্রি টাইম পাও তো?"]],
  ["money", /(taka|tk\b|dhar|loan|khoro|dam beshi|টাকা|ধার|খরচ)/, "taka-poisa", "টাকা-পয়সা",
    ["taka niye tension hocche naki?", "khoroch komanor plan ache?", "koto lagbe motamuti, hisab korsila?", "ei mashe chap ta beshi naki?"],
    ["টাকা নিয়ে টেনশন হচ্ছে নাকি?", "খরচ কমানোর প্ল্যান আছে?"]],
  ["family", /(amma|abba|ma\b|baba|bhai|bon\b|poribar|bashar lok|আম্মা|আব্বা|মা|বাবা|ভাই|বোন|পরিবার)/, "poribar", "পরিবার",
    ["bashar sobai valo ache to?", "amma ki bole ei niye?", "poribar er sathe somoy katao to majhe majhe?", "bashay kar sathe sobcheye beshi adda hoy?"],
    ["বাসার সবাই ভালো আছে তো?", "আম্মা কী বলে এই নিয়ে?"]],
  ["friend", /(bondhu|friend|best friend|adda|বন্ধু|আড্ডা)/, "bondhu-adda", "বন্ধু-আড্ডা",
    ["bondhura ki bole ei niye?", "adda kothay boshe tomader?", "best friend ta kemon manush?", "bondhuder sathe last kobe dekha hoilo?"],
    ["বন্ধুরা কী বলে এই নিয়ে?", "আড্ডা কোথায় বসে তোমাদের?"]],
  ["travel", /(ghurte|travel|tour|cox|bandarban|sajek|somudro|pahar|gram e jabo|ঘুরতে|ভ্রমণ|সাজেক|সমুদ্র|পাহাড়)/, "ghuraghuri", "ঘুরাঘুরি",
    ["kobe jaba plan korsila?", "kar sathe jaba, bondhura naki eka?", "oikhane giye first ki korba?", "budget kemon rakhso trip er jonno?"],
    ["কবে যাবা প্ল্যান করছিলা?", "কার সাথে যাবা, বন্ধুরা নাকি একা?"]],
  ["food", /(bhaat|biryani|khichuri|cha\b|coffee|fuchka|burger|pizza|khawa|khaisi|ভাত|বিরিয়ানি|খিচুড়ি|চা|ফুচকা|খাওয়া)/, "khawa-dawa", "খাওয়া-দাওয়া",
    ["khabar ta kemon chilo, moja hoise?", "bashar ranna naki baire theke?", "abar khaba naki ekbarei sesh?", "kar ranna sobcheye valo lage tomar?"],
    ["খাবারটা কেমন ছিলো, মজা হইছে?", "বাসার রান্না নাকি বাইরে থেকে?"]],
  ["game", /(cricket|football|match|game|free fire|pubg|khela|ক্রিকেট|ফুটবল|ম্যাচ|খেলা)/, "khela", "খেলা",
    ["khela ta kemon hoilo seshe?", "tumi kar support e chila?", "last moment e tension chilo naki?", "abar kobe khelba/dekhba?"],
    ["খেলাটা কেমন হইলো শেষে?", "তুমি কার সাপোর্টে ছিলা?"]],
  ["media", /(gan|gaan|music|song|movie|cinema|natok|reel|video dekh|গান|মুভি|সিনেমা|নাটক)/, "gan-movie", "গান-মুভি",
    ["konta dekhla/shunla, nam bolo to?", "valo lagse naki time waste?", "abar dekhba naki onno kichu?", "tomar favourite konta ei type er?"],
    ["কোনটা দেখলা/শুনলা, নাম বলো তো?", "ভালো লাগছে নাকি টাইম ওয়েস্ট?"]],
  ["tech", /(phone|mobile|internet|net slow|wifi|app|website|computer|laptop|ফোন|মোবাইল|ইন্টারনেট|অ্যাপ)/, "phone-net", "ফোন-নেট",
    ["phone/net niye pera khaccho naki?", "problem ta ki hocche exactly?", "ageo emon hoisilo naki first time?", "thik hoile first ki korba bolo to?"],
    ["ফোন/নেট নিয়ে প্যারা খাচ্ছো নাকি?", "প্রবলেমটা কী হচ্ছে ঠিক করে বলো তো?"]],
  ["health", /(osustho|jor\b|matha betha|pet betha|doctor|oshudh|ghum hoi na|অসুস্থ|জ্বর|মাথা ব্যথা|ডাক্তার|ওষুধ)/, "shorir", "শরীর",
    ["ekhn shorir kemon, ektu valo lagche?", "doctor dekhaisila naki bashay rest?", "ghum thik moto hocche to?", "pani khao beshi kore, rest nao age"],
    ["এখন শরীর কেমন, একটু ভালো লাগছে?", "ডাক্তার দেখাইছিলা নাকি বাসায় রেস্ট?"]],
  ["weather", /(bristi|gorom|thanda|weather|abohawa|বৃষ্টি|গরম|ঠান্ডা|আবহাওয়া)/, "weather", "আবহাওয়া",
    ["tomader oikhane ekhn weather kemon?", "bristi/gorom e baire jawa hocche naki bashay?", "ei weather e cha naki ghum, konta best bolo?", "kalkeo emon thakbe mone hoy?"],
    ["তোমাদের ওইখানে এখন আবহাওয়া কেমন?", "এই আবহাওয়ায় চা নাকি ঘুম, কোনটা বেস্ট?"]],
  ["love", /(prem|valobasha|crush|bf\b|gf\b|breakup|প্রেম|ভালোবাসা|ক্রাশ)/, "prem", "প্রেম",
    ["manush ta kemon, valo to?", "kotha hoy regular naki majhe majhe?", "ei bepare mon ki bole tomar?", "bondhura jane naki secret ekhono?"],
    ["মানুষটা কেমন, ভালো তো?", "কথা হয় রেগুলার নাকি মাঝে মাঝে?"]],
  ["sad", /(mon kharap|kosto|kanna|depress|valo lagche na|মন খারাপ|কষ্ট|কান্না)/, "mon kharap", "মন খারাপ",
    ["ki hoise bolo, ami shunchi", "kar kothay kosto paiso bolo to?", "ekhn ektu halka lagche naki same?", "cha khao age, tarpor aste aste bolo"],
    ["কী হইছে বলো, আমি শুনছি", "কার কথায় কষ্ট পাইছো বলো তো?"]],
  ["dream", /(sopno|dream|future|boro hobo|iccha ache|লক্ষ্য|স্বপ্ন|ভবিষ্যৎ|ইচ্ছা)/, "sopno", "স্বপ্ন",
    ["sopno ta puron hoile first ki korba?", "ei niye ekhn ki korteso step by step?", "ke support dey tomake ei bepare?", "koto diner moddhe korte chao eta?"],
    ["স্বপ্নটা পূরণ হইলে ফার্স্ট কী করবা?", "এই নিয়ে এখন কী করতেছো?"]],
  ["village", /(gram|bari jabo|desher bari|গ্রাম|বাড়ি যাবো|দেশের বাড়ি)/, "gram-bari", "গ্রাম-বাড়ি",
    ["gram e gele kar sathe dekha hobe first?", "gram er kon jinish ta sobcheye miss koro?", "koydin thakba oikhane?", "bashar lok khushi hobe to gele?"],
    ["গ্রামে গেলে কার সাথে দেখা হবে ফার্স্ট?", "গ্রামের কোন জিনিসটা সবচেয়ে মিস করো?"]],
  ["shopping", /(kinbo|kinlam|shopping|bazar|dam koto|কিনবো|কিনলাম|বাজার|দাম)/, "kenakata", "কেনাকাটা",
    ["koto diye kinla, dam thik chilo?", "jinish ta kemon hoise use kore?", "kar jonno kinla, nijer naki gift?", "abar kinba naki ekta tei hobe?"],
    ["কত দিয়ে কিনলা, দাম ঠিক ছিলো?", "জিনিসটা কেমন হইছে?"]],
  ["daily", /(ajke|kalke|bashay|ghum|cha kha|boshe achi|আজকে|কালকে|বাসায়|ঘুম)/, "din-kal", "দিনকাল",
    ["ajker din ta kemon gelo overall?", "kalke plan ki tomar?", "bashay thakle somoy kate kivabe?", "ghum thik moto hoisilo kal rate?"],
    ["আজকের দিনটা কেমন গেলো?", "কালকে প্ল্যান কী তোমার?"]],
];
function aiTopic120(text) {
  const t = " " + String(text || "").toLowerCase() + " ";
  for (const topic of AI_TOPICS120) if (topic[1].test(t)) return topic;
  return null;
}
const AI_STOP120 = new Set(("ami tumi tui apni amar tomar tor ajke kalke ekhn ekhon khub onek ektu ki keno kivabe kobe kothay ache ase achi acho hobe hoise hoilo kore koro korchi kortesi bolsi bollo bolo bole na hae hm accha tarpor sotti tai naki the theke diye jonno sathe moddhe abar ekta ekhn o to ar r je ja jeta seta eta oita".split(" ")));
function aiDetail120(text) {
  const clean = String(text || "").toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, " ");
  const words = clean.split(/\s+/).filter((w) => w.length >= 3 && !AI_STOP120.has(w) &&
    !AI_HOSTILE_RE.test(w));
  if (!words.length) return "";
  // Sesh diker content word gula-i usually ashol detail.
  return words.slice(-3).join(" ");
}
function aiMemory120(user, message, history, senderName = "") {
  const userTexts = history.filter((h) => !h.fromAi).map((h) => h.body || "");
  const aiTexts = history.filter((h) => h.fromAi).map((h) => h.body || "");
  const joined = userTexts.join("\n");
  const low = joined.toLowerCase();
  let name = "";
  const nameM = low.match(/(?:amar nam|ami hocchi|ami holo|my name is)\s+([a-z\u0980-\u09FF]{2,20})/) ||
    joined.match(/আমার নাম\s+([\u0980-\u09FF]{2,20})/);
  if (nameM && !AI_STOP120.has(nameM[1])) name = nameM[1];
  if (!name && senderName) name = String(senderName).split(" ")[0].toLowerCase();
  let city = "";
  for (const [bnCity, romanCity] of Object.entries(AI_CITY_ROMAN))
    if (low.includes(romanCity) || joined.includes(bnCity)) { city = romanCity; break; }
  let like = "";
  const likeM = low.match(/([a-z\u0980-\u09FF][a-z\u0980-\u09FF -]{1,28}?)\s+(?:khub\s+|onek\s+)?(?:valo lage|bhalo lage|pochondo|favourite|favorite)/) ||
    joined.match(/([\u0980-\u09FF ]{2,28}?)\s+(?:খুব\s+|অনেক\s+)?(?:ভালো লাগে|পছন্দ)/);
  if (likeM) like = likeM[1].trim().split(/\s+/).slice(-3).join(" ");
  let plan = "";
  const planLine = [...userTexts].reverse().find((x) =>
    /(kalke|ajke|porshu|সামনে|কালকে|আজকে)/i.test(x) && /(jabo|korbo|kinbo|dekha|যাবো|করবো)/i.test(x));
  if (planLine) plan = aiDetail120(planLine);
  let topic = aiTopic120(message);
  if (!topic) for (let i = history.length - 1; i >= 0 && !topic; i--)
    topic = aiTopic120(history[i].body);
  const topicsSeen = [];
  for (const h of history) { const tp = aiTopic120(h.body); if (tp && !topicsSeen.includes(tp[0])) topicsSeen.push(tp[0]); }
  const lastAiQuestion = [...aiTexts].reverse().find((x) => x.includes("?")) || "";
  const norm = (x) => String(x || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const repeatCount = userTexts.filter((x) => norm(x) && norm(x) === norm(message)).length;
  return { name, city, like, plan, topic, topicsSeen, lastAiQuestion,
    repeatCount, userTexts, aiTexts, detail: aiDetail120(message) };
}
function aiLongChat120(user, message, history, trait, lang, base, senderName = "") {
  const m = " " + message.toLowerCase().trim() + " ";
  if (AI_HOSTILE_RE.test(m) || AI_APOLOGY_RE.test(m)) return null;
  if (/(tumi ki (ai|robot|bot)|are you (an? )?(ai|robot|bot|real|human)|তুমি কি (ai|রোবট|মানুষ))/.test(m)) return null;
  if (/(apnake keno bolbo|আপনাকে কেন বলবো|na parbo na|না পারবো না|bf ase|আমার bf আছে|block kore|ব্লক করে)/.test(base || "")) return null;
  const mem = aiMemory120(user, message, history, senderName);
  const bn = lang === "bn";
  const seed = "long120:" + user.username + ":" + message + ":" + history.length;
  const prevNorm = new Set(mem.aiTexts.slice(-24).map((x) =>
    x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()));
  const pick = (pool, salt = "") => {
    const fresh = pool.filter((x) =>
      !prevNorm.has(x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()));
    return pickBySeed(fresh.length ? fresh : pool, seed + "|" + salt);
  };
  const topicQ = (salt = "tq") => mem.topic
    ? pick(bn ? mem.topic[5] : mem.topic[4], salt) : "";
  const topicLabel = mem.topic ? (bn ? mem.topic[3] : mem.topic[2]) : "";
  const hp = aiHumanProfile(user.username);
  // 1) Memory recall: age bola kotha mone rakhe.
  if (/(amar nam ki|ami ke bol|mone ache amar|আমার নাম কী|আমি কে বল)/.test(m))
    return { body: mem.name
      ? pick(bn ? [`${mem.name}, mone thakbe na ken`, `তুমি ${mem.name}, ভুলি নাই`]
                : [`${mem.name}, mone thakbe na ken`, `tumi ${mem.name}, vuli nai to`,
                   `${mem.name} 🙂 ekhn bolo`], "recall-name")
      : pick(bn ? ["নামটা তো বলো নাই এখনো, বলো শুনি"] : ["nam ta to bolo nai ekhono, bolo shuni"], "recall-name0") };
  if (/(kothay thaki|ami kothay|mone ache kothay|আমি কোথায় থাকি)/.test(m))
    return { body: mem.city
      ? pick(bn ? [`${mem.city} te thako bolsila, mone ache`]
                : [`${mem.city} te thako bolsila, mone ache`, `${mem.city}, vulbo ken`], "recall-city")
      : pick(bn ? ["কোথায় থাকো বলো নাই তো, বলো"] : ["kothay thako bolo nai to, bolo"], "recall-city0") };
  if (/(ki bolsilam|age ki bolsi|mone ache ki|কী বলছিলাম|মনে আছে কী)/.test(m)) {
    const lastFact = mem.plan || mem.like || mem.city || topicLabel;
    return { body: lastFact
      ? pick(bn ? [`${lastFact} niye bolsila, mone ache. tarpor ki hoilo?`]
                : [`${lastFact} niye bolsila, mone ache. tarpor ki hoilo?`,
                   `hm, ${lastFact} er kothai bolsila. ekhn bolo update ki`], "recall-fact")
      : pick(bn ? ["অনেক কথাই হইলো, কোনটা বলতেছো?"] : ["onek kothai hoilo, konta bolteso bolo to"], "recall-fact0") };
  }
  // 2) Kotha atke gele nije topic tule adda egiye ney.
  if (/(kotha bolo|adda dao|boring|bore lagche|ki niye kotha|kotha bolbo ki|চুপ কেন|কথা বলো|আড্ডা দাও|বোরিং)/.test(m)) {
    const interest = (hp.interests && hp.interests[0]) || "adda";
    const openerTopic = mem.topic || aiTopic120(interest) || AI_TOPICS120[4];
    const q = pick(bn ? openerTopic[5] : openerTopic[4], "stall-q");
    return { body: pick(bn
      ? [`আচ্ছা বলো, ${q}`, `হুম, ${q}`, `তাইলে শুনো, ${q}`]
      : [`accha bolo, ${q}`, `hm, ${q}`, `taile shuno, ${q}`,
         `oii, ${q}`, `bolo to, ${q}`], "stall") };
  }
  // 3) Ek-i message repeat: same ans na, bujhe notun angle.
  if (mem.repeatCount >= 1 && message.trim().length >= 3 &&
      !/^\s*(hm|hmm|accha|ok|ha|hae|হুম|আচ্ছা)\s*[.!?]*\s*$/i.test(message) &&
      !/^\s*(h+i+|hai+|hello+|hey+|o+i+|kemon acho|ki koro)\b/i.test(message.trim())) {
    const q = topicQ("repeat-q");
    return { body: pick(bn
      ? [`এইটা আগেও বললা, ${q || "নতুন কিছু বলো তো"}`,
         `হুম শুনছি আগেই, ${q || "তারপরেরটা বলো"}`]
      : [`eta ageo bolla, ${q || "notun kichu bolo to"}`,
         `hm shunsi agei, ${q || "tarporer ta bolo"}`,
         `abar same kotha 🤭 ${q || "update dao ekhn"}`], "repeat") };
  }
  // 4) Short ack: generic "hm/accha" na, cholti topic dhore egoy.
  const shortAck = /^\s*(ha|hae|hm|hmm|hum|accha|ok|okay|thik ache|tai naki|sotti|tarpor|keno|na|nah|হ্যাঁ|হুম|আচ্ছা|সত্যি|তারপর|কেন|না)\s*[.!?]*\s*$/i.test(message.trim());
  if (shortAck && history.length >= 2) {
    const q = topicQ("ack-q");
    if (q) return { body: pick(bn
      ? [`হুম, ${q}`, `আচ্ছা, ${q}`, `তাইলে বলো, ${q}`]
      : [`hm, ${q}`, `accha, ${q}`, `taile bolo, ${q}`, `sotti? ${q}`,
         `o accha, ${q}`], "ack") };
    if (mem.lastAiQuestion)
      return { body: pick(bn
        ? ["হুম বুঝলাম, তুমি বলো এখন", "আচ্ছা, তারপর তোমার কী খবর বলো"]
        : ["hm bujhlam, tumi bolo ekhn", "accha, tarpor tomar ki khobor bolo",
           "o accha, ekhn bolo ajke ki korla"], "ack-no-topic") };
  }
  // 5) Opinion chaile nijer mot dey, topic dhore.
  if (/(tumi ki mone koro|tomar ki mone hoy|tumar mot|তুমি কী মনে করো|তোমার কী মনে হয়)/.test(m)) {
    const q = topicQ("opinion-q");
    return { body: pick(bn
      ? [`আমার মনে হয় ${topicLabel || "এইটা"} নিয়ে তাড়াহুড়া না করাই ভালো, ${q || "তুমি কী ভাবতেছো?"}`
        ]
      : [`amar mone hoy ${topicLabel || "eta"} niye tarahura na korai valo, ${q || "tumi ki vabteso?"}`,
         `sotti bolte ${topicLabel || "eta"} amar kase valoi lage, ${q || "tomar kase kemon?"}`,
         `hm, ami hoile age bujhe nitam, ${q || "tumi ki korba vabso?"}`], "opinion") };
  }
  // 6) Generic fallback replace: user-er detail/topic dhore specific.
  const genericBase = /(tarpor ki hoilo|details bolo|eta sure jani na|jana nai amar|confused, details|তারপর কী হইলো|ডিটেইলস বলো|সিওর জানি না)/.test(base || "");
  const substantive = message.trim().length >= 12 || mem.detail.split(" ").filter(Boolean).length >= 2;
  if (genericBase && substantive) {
    const q = topicQ("generic-q");
    const detail = mem.detail;
    if (q) return { body: pick(bn
      ? [`${detail ? detail + " — " : ""}বুঝলাম, ${q}`, `হুম, ${q}`]
      : [`${detail ? detail + " — " : ""}bujhlam, ${q}`,
         `o accha, ${q}`, `hm, ${detail ? detail + " niye " : ""}bolo to, ${q}`,
         `sei to, ${q}`], "generic-topic") };
    if (detail && message.trim().endsWith("?")) return { body: pick(bn
      ? [`${detail} sure জানি না, ডিটেইলস বলো তো`]
      : [`${detail} sure jani na, details bolo to`,
         `hm, ${detail} jana nai amar, ektu bujhaye bolo`], "generic-unknown") };
    if (detail) return { body: pick(bn
      ? [`${detail} নিয়ে বলতেছো, এইটা কবে হইলো?`, `হুম, ${detail} — তারপর কী হইলো বলো তো`]
      : [`${detail} niye bolteso, eta kobe hoilo?`,
         `hm, ${detail} — tarpor ki hoilo bolo to`,
         `o accha, ${detail} er bepar ta details bolo, kar sathe hoilo?`], "generic-detail") };
  }
  // 7) Lomba chat-e direct ans-er pore alada follow-up message +
  //    majhe majhe memory callback, jeno kotha theme na jay.
  if (history.length >= 8 && substantive && !message.trim().endsWith("?")) {
    const roll120 = seedHash(seed + "|follow") % 100;
    const talkCut = hp.talkative >= 60 ? 45 : hp.talkative >= 35 ? 32 : 18;
    if (roll120 < talkCut) {
      let followUp = "";
      if (mem.like && roll120 < 14 && !m.includes(mem.like))
        followUp = pick(bn
          ? [`btw ${mem.like} to tomar khub pochondo, ekhono same naki?`]
          : [`btw ${mem.like} to tomar khub pochondo, ekhono same naki?`,
             `ar ha, ${mem.like} niye ar kichu hoilo naki?`], "memory-like");
      else if (mem.plan && roll120 < 14)
        followUp = pick(bn
          ? [`আর ${mem.plan} এর প্ল্যানটা আছে তো?`]
          : [`ar ${mem.plan} er plan ta ache to?`,
             `btw ${mem.plan} niye update ki bolo to`], "memory-plan");
      else followUp = topicQ("follow-q");
      if (followUp && followUp !== base) return { body: base, followUp };
    }
  }
  return null;
}
function aiAntiRepeat120(body, user, message, history, lang) {
  if (!body) return body;
  if (/(apnake keno bolbo|আপনাকে কেন বলবো|na parbo na|না পারবো না|bf ase|আমার bf আছে|block kore|ব্লক করে|samne ay|সামনে আয়|khuje bair|খুঁজে বাইর)/.test(body))
    return body;
  const norm = (x) => String(x || "").toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const prev = history.filter((h) => h.fromAi).slice(-24).map((h) => norm(h.body));
  if (!prev.includes(norm(body))) return body;
  const mem = aiMemory120(user, message, history);
  const bn = lang === "bn";
  const q = mem.topic ? pickBySeed(bn ? mem.topic[5] : mem.topic[4],
    "antirepeat120:" + user.username + ":" + message + ":" + history.length) : "";
  const tails = bn
    ? [q || "তুমি বলো এখন?", "নতুন কিছু বলো তো?", "তোমার কী খবর বলো?"]
    : [q || "tumi bolo ekhn?", "notun kichu bolo to?", "tomar ki khobor bolo?",
       "ajke ki korla bolo to?"];
  const freshTails = tails.filter((x) => !body.toLowerCase().includes(x.replace("?", "")));
  const tail = pickBySeed(freshTails.length ? freshTails : tails,
    "antirepeat-tail:" + user.username + ":" + history.length);
  // Lomba na kore: sesh prosno clause bodle dey, na thakle chhoto tail.
  if (body.includes("?")) {
    const cut = body.replace(/[,।.]?\s*[^,।.]*\?\s*$/, "").trim();
    if (cut.length >= 3 && cut.length + tail.length <= 52) return cut + ", " + tail;
    const first = body.split(/[.।]/)[0].trim();
    if (first.length >= 3) return first + ", " + tail;
  }
  return body.replace(/[.!।]*$/, "") + ", " + tail;
}
function aiRagAction(user, message, history = []) {
  const m = " " + String(message || "").toLowerCase().trim() + " ";
  if (AI_APOLOGY_RE.test(m) || AI_HOSTILE_RE.test(m)) return null;
  const at = aiUnresolvedHostile(history);
  if (at < 0) return null;
  const neutrals = history.slice(at + 1).filter((h) => !h.fromAi &&
    !AI_HOSTILE_RE.test((h.body || "").toLowerCase()) &&
    !AI_APOLOGY_RE.test((h.body || "").toLowerCase())).length;
  const bucket = seedHash("rag84:" + user.username) % 100;
  if (bucket < 55) return "seen";
  return neutrals >= 1 ? "block" : "warning";
}
function aiProfileReplyPlan(user, message, history = [], senderName = "", rel = null) {
  const ragAction = aiRagAction(user, message, history);
  if (ragAction === "seen") return { body: null, followUp: null, mood: "rag", action: "seen" };
  if (ragAction === "block" || ragAction === "warning") {
    const bn84 = aiChatLang(message) === "bn";
    return { body: ragAction === "block"
        ? (bn84 ? "ব্লক করে দিলাম, আর মেসেজ দিও না 😤" : "block kore dilam, ar msg dio na 😤")
        : (bn84 ? "সরি না বললে ব্লক করে দিবো, শেষ সতর্ক 😤" : "sorry na bolle block kore dibo, last warning 😤"),
      followUp: null, mood: "rag", action: ragAction === "block" ? "block" : "warning" };
  }
  // v83 female mess: keu seen kore reply dey na, keu repeat-e block.
  const genderAction = aiFemaleMessAction(user, message, history, rel);
  if (genderAction === "seen") return { body: null, followUp: null, mood: "rag", action: "seen" };
  if (genderAction === "block") {
    const bn83 = aiChatLang(message) === "bn";
    return { body: bn83 ? "ব্লক করে দিলাম, আর মেসেজ দিও না 😤" : "block kore dilam, ar msg dio na 😤",
             followUp: null, mood: "rag", action: "block" };
  }
  const base = aiProfileReplyRaw(user, message, history, senderName, rel, genderAction);
  const trait = aiTraitOf(user, aiPersonaOf(user));
  const hp = aiHumanProfile(user.username);
  const m = message.toLowerCase();
  const roll = seedHash("coherent81:" + user.username + ":" + message + ":" + history.length) % 100;
  const mood = aiUnresolvedHostile(history) >= 0 && !AI_APOLOGY_RE.test(m)
    ? "rag" : aiMoodOf(user.username, now(), trait);
  const hostile = AI_HOSTILE_RE.test(m);
  // Emoji-only khub majhe majhe (user emoji pathalei sudhu), naile kotha.
  const emojiOnlyIn = /^[\p{Emoji}\s]+$/u.test(message.trim()) && message.trim().length > 0;
  if (emojiOnlyIn && !hostile && roll < 12)
    return { body: pickBySeed(["🤣", "😄", hp.favEmoji], user.username + message + history.length),
             followUp: null, mood };
  // v120 long conversation: memory/topic/follow-up layer. Gali/rag/
  // deflect/honest line layer nijei chhare na (protected).
  const long120 = hostile ? null
    : aiLongChat120(user, message, history, trait, aiChatLang(message), base, senderName);
  const rawBody = long120 && long120.body ? long120.body : base;
  const human = aiHumanize(rawBody, user.username, message + "|" + history.length, { mood });
  // v124: prottek AI-r fixed speech archetype — same style na.
  const speech124 = aiSpeech124(human, user, message, history.length, trait, mood,
    !(long120 && long120.followUp));
  let body = /^\s*(h+i+|hai+|hello+|hey+|o+i+|yo|হাই+|হ্যালো)\b/i.test(message.trim())
    ? speech124.body
    : aiAntiRepeat120(speech124.body, user, message, history, aiChatLang(message));
  let followUp = speech124.followUp || null;
  if (long120 && long120.followUp && !hostile) {
    const fuHuman = aiHumanize(long120.followUp, user.username,
      message + "|follow120|" + history.length, { mood });
    followUp = aiSpeech124(fuHuman, user, message + " follow", history.length + 1,
      trait, mood, false).body;
    if (followUp === body) followUp = null;
  }
  return { body, followUp, mood, action: genderAction };
}
function aiProfileReply(user, message, history = [], senderName = "", rel = null) {
  return aiProfileReplyPlan(user, message, history, senderName, rel).body || "";
}
function aiAssistantReply(message, name) {
  const lang = detectLang(message), m = message.toLowerCase();
  const first = (name || "").split(" ")[0];
  const help = {
    upload: { en: "To upload a video: tap Video in the composer (or Upload in Reels / your profile), pick an MP4/WebM up to 600MB — upload starts automatically, no storage used from your account. 🎬",
      roman: "Video upload korte: composer-e Video button (ba Reels/profile-e Upload) chap dao, MP4/WebM select koro (600MB porjonto) — auto upload suru hobe 🎬",
      bn: "ভিডিও আপলোড করতে কম্পোজারে Video বাটনে চাপ দাও, MP4/WebM সিলেক্ট করো (600MB পর্যন্ত) — অটো আপলোড শুরু হবে 🎬" },
    reels: { en: "Reels: tap the Reels tab below. Videos autoplay — tap Sound for audio, scroll for the next one. Everyone can watch, even without login!",
      roman: "Reels tab-e jao, video auto play hobe. Sound-er jonno Sound button chap dao, scroll korlei porer video!",
      bn: "Reels ট্যাবে যাও, ভিডিও অটো প্লে হবে। সাউন্ডের জন্য Sound বাটনে চাপ দাও!" },
    friend: { en: "Friends: open the Friends tab → Discover to find people (including our AI profiles 🤖), or use search at the top.",
      roman: "Friends tab-e giye Discover-e manush khujo (AI profile-o ache 🤖), ba upore search koro.",
      bn: "Friends ট্যাবে Discover-এ মানুষ খুঁজো (AI প্রোফাইলও আছে 🤖), অথবা উপরে সার্চ করো।" },
    photo: { en: "Profile photo: go to your profile, tap your avatar (camera icon) → upload & crop. Cover photo works the same way.",
      roman: "Profile-e giye avatar-e (camera icon) chap dao, photo upload + crop korte parba. Cover-o same vabe.",
      bn: "প্রোফাইলে গিয়ে অ্যাভাটারে (ক্যামেরা আইকন) চাপ দাও, ছবি আপলোড + ক্রপ করতে পারবে।" },
    password: { en: "Change password: Profile → Settings → Password & security. You'll stay logged in here, other devices sign out.",
      roman: "Password change: Profile → Settings → Password & security. Onno device theke logout hoye jabe.",
      bn: "পাসওয়ার্ড বদলাতে: Profile → Settings → Password & security।" },
    post: { en: "To post: use the composer at the top of Home — write text, add a Photo or Video, then Post. Short text posts get a colourful background automatically ✨",
      roman: "Post korte Home-er upore composer-e lekho, Photo/Video add kore Post chap dao ✨",
      bn: "পোস্ট করতে Home-এর উপরে কম্পোজারে লেখো, Photo/Video যোগ করে Post চাপ দাও ✨" },
    message: { en: "Messages: open the Messages tab, tap New message, pick a person — or message an AI profile and it auto-replies 🤖",
      roman: "Messages tab-e New message chap diye manush select koro — AI profile-e message dile auto reply paba 🤖",
      bn: "Messages ট্যাবে New message চাপ দিয়ে মানুষ সিলেক্ট করো — AI প্রোফাইলে মেসেজ দিলে অটো রিপ্লাই পাবে 🤖" },
    dark: { en: "Dark mode: tap the moon icon at the top, or Profile → Settings → Appearance 🌙",
      roman: "Dark mode: upore moon icon chap dao, ba Profile → Settings → Appearance 🌙",
      bn: "ডার্ক মোড: উপরে চাঁদ আইকনে চাপ দাও, অথবা Profile → Settings → Appearance 🌙" },
    app: { en: "App: install the dnjbook APK or Add to Home Screen from your browser — same account, full-screen, normal app feel 📱",
      roman: "App: dnjbook APK install koro ba browser theke Add to Home Screen — same account, full screen 📱",
      bn: "অ্যাপ: dnjbook APK ইনস্টল করো অথবা ব্রাউজার থেকে Add to Home Screen — একই অ্যাকাউন্ট 📱" },
  };
  const topic = /(upload|video post|ভিডিও আপলোড)/.test(m) ? "upload"
    : /(reel|রিল)/.test(m) ? "reels"
    : /(friend|বন্ধু|discover)/.test(m) ? "friend"
    : /(profile photo|cover|ছবি|photo change|avatar)/.test(m) ? "photo"
    : /(password|পাসওয়ার্ড)/.test(m) ? "password"
    : /(post|পোস্ট|composer)/.test(m) ? "post"
    : /(message|chat|inbox|মেসেজ|চ্যাট)/.test(m) ? "message"
    : /(dark|ডার্ক|theme)/.test(m) ? "dark"
    : /(app|apk|install|অ্যাপ)/.test(m) ? "app" : null;
  if (topic) return lang === "en" ? help[topic].en : help[topic].bn;
  if (/(tumi ke|who are you|তুমি কে|your name)/.test(m))
    return lang === "en" ? "I'm the dnjbook AI Assistant 🤖 I can help with uploads, reels, friends, profile, password and more — just ask!"
      : "আমি dnjbook AI সহকারী 🤖 আপলোড, রিলস, বন্ধু, প্রোফাইল, পাসওয়ার্ড — যেকোনো সাহায্য লাগলে বলো!";
  if (/(salam|assalamu|hello|hi|hey|হাই|হ্যালো)/.test(m))
    return lang === "bn" ? `ওয়ালাইকুম আসসালাম${first ? " " + first : ""}! আমি dnjbook AI Assistant 🤖 কী সাহায্য করতে পারি?`
      : `Hello${first ? " " + first : ""}! I'm the dnjbook AI Assistant 🤖 How can I help?`;
  if (/(kemon acho|how are you|কেমন আছো)/.test(m))
    return lang === "en" ? "I'm doing great, thanks for asking! 😊 What can I do for you today?"
      : "আলহামদুলিল্লাহ ভালো আছি! 😊 আজ কী সাহায্য করতে পারি?";
  if (/(joke|moja|হাসি|funny)/.test(m))
    return lang === "en" ? "Why did the phone go to school? To improve its contacts! 📱😂"
      : pickBySeed([
      "শিক্ষক: হোমওয়ার্ক কই? ছাত্র: স্যার, ওয়াইফাই ছিল না! শিক্ষক: খাতায় ওয়াইফাই লাগে? 😂",
      "চা খেতে গিয়ে বিল দিলো বন্ধু — এই বন্ধুত্বই আসল! ☕😄",
    ], message);
  if (/(motivat|mon kharap|sad|depress|কষ্ট|মন খারাপ)/.test(m))
    return lang === "en" ? "Hang in there 💚 Small steps every day. Talk to a friend, take a walk, have some tea — tomorrow is a new chance."
      : "মন খারাপ করো না 💚 প্রতিদিন ছোট ছোট পদক্ষেপ নাও, বন্ধুর সাথে আড্ডা দাও, চা খাও — কাল নতুন সুযোগ আসবে ইনশাআল্লাহ।";
  if (/(dhonnobad|thanks|thank you|ধন্যবাদ)/.test(m))
    return lang === "en" ? "You're welcome! Anything else? 😊" : "স্বাগতম! আরও কিছু লাগলে বলো 😊";
  if (/(bye|allah hafez|বিদায়)/.test(m))
    return lang === "en" ? "Allah hafez! Come back anytime 👋" : "আল্লাহ হাফেজ! আবার এসো 👋";
  if (/(ai profile|ai manush|bot)/.test(m))
    return lang === "en" ? "Our AI profiles are fictional and clearly marked with an AI badge 🤖 They post daily and auto-reply in chat. Find them in Friends → Discover!"
      : "আমাদের AI প্রোফাইলগুলো কাল্পনিক, AI ব্যাজ দিয়ে পরিষ্কার চিহ্নিত 🤖 প্রতিদিন পোস্ট করে, চ্যাটে অটো রিপ্লাই দেয়। Friends → Discover-এ পাবে!";
  return lang === "en"
    ? "I can help with: video upload, reels, friends, profile photo, password, posting, messages, dark mode and the app. Which one? 🤖"
    : "আমি সাহায্য করতে পারি: ভিডিও আপলোড, রিলস, বন্ধু, প্রোফাইল ছবি, পাসওয়ার্ড, পোস্ট, মেসেজ, ডার্ক মোড, অ্যাপ। কোনটা জানতে চাও? 🤖";
}

// Auto-create tables on first request (idempotent) so deploy needs no manual schema step.
const SCHEMA = [
 "CREATE TABLE IF NOT EXISTS users (\n  id TEXT PRIMARY KEY,\n  username TEXT NOT NULL UNIQUE COLLATE NOCASE,\n  email TEXT NOT NULL UNIQUE COLLATE NOCASE,\n  display_name TEXT NOT NULL,\n  password_hash TEXT NOT NULL,\n  salt TEXT NOT NULL,\n  pw_iterations INTEGER,\n  bio TEXT NOT NULL DEFAULT '',\n  avatar_photo_id TEXT,\n  cover_photo_id TEXT,\n  is_admin INTEGER NOT NULL DEFAULT 0,\n  created_at INTEGER NOT NULL\n)",
 "CREATE TABLE IF NOT EXISTS sessions (\n  token_hash TEXT PRIMARY KEY,\n  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  expires_at INTEGER NOT NULL,\n  created_at INTEGER NOT NULL\n)",
 "CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)",
 "CREATE TABLE IF NOT EXISTS posts (\n  id TEXT PRIMARY KEY,\n  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  body TEXT NOT NULL DEFAULT '',\n  photo_id TEXT,\n  photo_width INTEGER,\n  photo_height INTEGER,\n  created_at INTEGER NOT NULL\n)",
 "CREATE INDEX IF NOT EXISTS idx_posts_created ON posts(created_at DESC, id DESC)",
 "CREATE INDEX IF NOT EXISTS idx_posts_user_created ON posts(user_id, created_at DESC)",
 "CREATE TABLE IF NOT EXISTS likes (\n  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,\n  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  created_at INTEGER NOT NULL,\n  PRIMARY KEY (post_id, user_id)\n)",
 "CREATE TABLE IF NOT EXISTS reactions (\n  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,\n  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  type TEXT NOT NULL CHECK (type IN ('like','love','haha','wow','sad','angry')),\n  created_at INTEGER NOT NULL,\n  PRIMARY KEY (post_id, user_id)\n)",
 "CREATE INDEX IF NOT EXISTS idx_reactions_post ON reactions(post_id, type)",
 "CREATE TABLE IF NOT EXISTS comments (\n  id TEXT PRIMARY KEY,\n  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,\n  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  body TEXT NOT NULL,\n  created_at INTEGER NOT NULL,\n  parent_id TEXT REFERENCES comments(id) ON DELETE CASCADE\n)",
 "CREATE INDEX IF NOT EXISTS idx_comments_post ON comments(post_id, created_at ASC)",
 "CREATE TABLE IF NOT EXISTS friendships (\n  requester_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  addressee_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  status TEXT NOT NULL CHECK (status IN ('pending','accepted')),\n  created_at INTEGER NOT NULL,\n  PRIMARY KEY (requester_id, addressee_id)\n)",
 "CREATE INDEX IF NOT EXISTS idx_friendships_addressee ON friendships(addressee_id, status)",
 "CREATE TABLE IF NOT EXISTS follows (\n  follower_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  followee_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  created_at INTEGER NOT NULL,\n  PRIMARY KEY (follower_id, followee_id)\n)",
 "CREATE TABLE IF NOT EXISTS notifications (\n  id TEXT PRIMARY KEY,\n  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  type TEXT NOT NULL,\n  entity_id TEXT,\n  is_read INTEGER NOT NULL DEFAULT 0,\n  created_at INTEGER NOT NULL\n)",
 "CREATE INDEX IF NOT EXISTS idx_follows_followee ON follows(followee_id, created_at DESC)",
 "CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at DESC)",
 "CREATE TABLE IF NOT EXISTS messages (\n  id TEXT PRIMARY KEY,\n  sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  receiver_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  body TEXT NOT NULL,\n  is_read INTEGER NOT NULL DEFAULT 0,\n  created_at INTEGER NOT NULL,\n  photo_id TEXT,\n  reply_to_id TEXT,\n  read_at INTEGER,\n  unsent_at INTEGER\n)",
 "CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages(sender_id, receiver_id, created_at ASC)",
 "CREATE INDEX IF NOT EXISTS idx_messages_receiver ON messages(receiver_id, is_read, created_at DESC)",
 "CREATE TABLE IF NOT EXISTS message_reactions (\n  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,\n  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  type TEXT NOT NULL CHECK (type IN ('like','love','haha','wow','sad','angry')),\n  created_at INTEGER NOT NULL,\n  PRIMARY KEY (message_id, user_id)\n)",
 "CREATE TABLE IF NOT EXISTS conversation_prefs (\n  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  other_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  muted INTEGER NOT NULL DEFAULT 0,\n  archived INTEGER NOT NULL DEFAULT 0,\n  blocked INTEGER NOT NULL DEFAULT 0,\n  updated_at INTEGER NOT NULL,\n  PRIMARY KEY (user_id, other_id)\n)",
 "CREATE TABLE IF NOT EXISTS chat_typing (\n  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  other_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  expires_at INTEGER NOT NULL,\n  PRIMARY KEY (user_id, other_id)\n)",
 "CREATE TABLE IF NOT EXISTS rate_limits (\n  key TEXT PRIMARY KEY,\n  window_start INTEGER NOT NULL,\n  count INTEGER NOT NULL\n)",
 "CREATE TABLE IF NOT EXISTS reels (\n  id TEXT PRIMARY KEY,\n  embed_url TEXT NOT NULL,\n  provider TEXT NOT NULL,\n  creator_name TEXT NOT NULL,\n  creator_profile_url TEXT NOT NULL,\n  creator_avatar_url TEXT,\n  caption TEXT NOT NULL DEFAULT '',\n  views INTEGER NOT NULL DEFAULT 0,\n  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  created_at INTEGER NOT NULL\n)",
 "CREATE INDEX IF NOT EXISTS idx_reels_created ON reels(created_at DESC, id DESC)",
 "CREATE TABLE IF NOT EXISTS reel_likes (\n  reel_id TEXT NOT NULL REFERENCES reels(id) ON DELETE CASCADE,\n  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  created_at INTEGER NOT NULL,\n  PRIMARY KEY (reel_id, user_id)\n)",
 "CREATE TABLE IF NOT EXISTS reel_comments (\n  id TEXT PRIMARY KEY,\n  reel_id TEXT NOT NULL REFERENCES reels(id) ON DELETE CASCADE,\n  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,\n  body TEXT NOT NULL,\n  created_at INTEGER NOT NULL\n)",
 "CREATE INDEX IF NOT EXISTS idx_reel_comments_reel ON reel_comments(reel_id, created_at ASC)"
];
let schemaDone = false;
const SCHEMA_VERSION = "85"; // v85: delete chat for me (reuses v84 delete flags)
// Columns added after launch. NEVER trust the marker alone: a previous
// deploy wrote marker 70 while comments.parent_id was still missing on
// the live DB (ALTER errors were swallowed), so every comment query
// 500'd with "no such column: parent_id". ensureColumns() checks the
// real table shape (PRAGMA) on every cold isolate, adds whatever is
// missing regardless of marker, and throws if it cannot heal — the
// marker is only written after verification passes.
const MIGRATED_COLUMNS = [
  ["users", "last_seen_at", "ALTER TABLE users ADD COLUMN last_seen_at INTEGER"],
  ["users", "pw_iterations", "ALTER TABLE users ADD COLUMN pw_iterations INTEGER"],
  ["users", "is_ai", "ALTER TABLE users ADD COLUMN is_ai INTEGER NOT NULL DEFAULT 0"],
  ["users", "avatar_url", "ALTER TABLE users ADD COLUMN avatar_url TEXT"],
  ["users", "cover_url", "ALTER TABLE users ADD COLUMN cover_url TEXT"],
  ["users", "ai_persona", "ALTER TABLE users ADD COLUMN ai_persona TEXT"],
  ["posts", "photo_width", "ALTER TABLE posts ADD COLUMN photo_width INTEGER"],
  ["posts", "photo_height", "ALTER TABLE posts ADD COLUMN photo_height INTEGER"],
  ["posts", "photo_url", "ALTER TABLE posts ADD COLUMN photo_url TEXT"],
  ["posts", "ai_day", "ALTER TABLE posts ADD COLUMN ai_day TEXT"],
  ["posts", "ai_boost", "ALTER TABLE posts ADD COLUMN ai_boost INTEGER"],
  ["reels", "views", "ALTER TABLE reels ADD COLUMN views INTEGER NOT NULL DEFAULT 0"],
  ["reels", "upload_key", "ALTER TABLE reels ADD COLUMN upload_key TEXT"],
  ["reels", "video_parts", "ALTER TABLE reels ADD COLUMN video_parts TEXT"],
  ["reels", "video_size", "ALTER TABLE reels ADD COLUMN video_size INTEGER"],
  ["reels", "video_part_size", "ALTER TABLE reels ADD COLUMN video_part_size INTEGER"],
  ["messages", "photo_id", "ALTER TABLE messages ADD COLUMN photo_id TEXT"],
  ["messages", "reply_to_id", "ALTER TABLE messages ADD COLUMN reply_to_id TEXT"],
  ["messages", "read_at", "ALTER TABLE messages ADD COLUMN read_at INTEGER"],
  ["messages", "unsent_at", "ALTER TABLE messages ADD COLUMN unsent_at INTEGER"],
  ["messages", "deleted_by_sender", "ALTER TABLE messages ADD COLUMN deleted_by_sender INTEGER NOT NULL DEFAULT 0"],
  ["messages", "deleted_by_receiver", "ALTER TABLE messages ADD COLUMN deleted_by_receiver INTEGER NOT NULL DEFAULT 0"],
  ["comments", "parent_id", "ALTER TABLE comments ADD COLUMN parent_id TEXT"],
];
async function ensureColumns(env) {
  const tables = [...new Set(MIGRATED_COLUMNS.map(([t]) => t))];
  const shape = {};
  // v86 cold-start: PRAGMAs in parallel (was 5 sequential round trips on
  // every cold isolate, delaying /api/me + /api/reels first paint).
  await Promise.all(tables.map(async (t) => {
    const rows = (await env.DB.prepare(`PRAGMA table_info(${t})`).all()).results;
    shape[t] = new Set(rows.map((r) => r.name));
  }));
  let altered = false;
  for (const [table, column, ddl] of MIGRATED_COLUMNS) {
    if (shape[table].size && !shape[table].has(column)) {
      await env.DB.prepare(ddl).run();
      shape[table].add(column);
      altered = true;
    }
  }
  if (!altered) {
    try { await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_comments_parent ON comments(parent_id, created_at ASC)").run(); } catch {}
    return;
  }
  // Verify against the real shape again; fail loudly (and retry next
  // request, schemaDone stays false) instead of marking a broken DB done.
  for (const t of tables) {
    if (!shape[t].size) continue; // table not created yet; SCHEMA handles it
    const rows = (await env.DB.prepare(`PRAGMA table_info(${t})`).all()).results;
    const have = new Set(rows.map((r) => r.name));
    for (const [table, column] of MIGRATED_COLUMNS)
      if (table === t && !have.has(column))
        throw new Error(`schema heal failed: ${table}.${column} still missing`);
  }
  try { await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_comments_parent ON comments(parent_id, created_at ASC)").run(); } catch {}
}
async function ensureSchema(env) {
  if (schemaDone) return;
  // Fast path: marker current AND real columns verified/healed.
  let marker = null;
  try {
    const mark = await env.DB.prepare("SELECT value FROM app_meta WHERE key='schema_version'").first();
    marker = mark && mark.value;
  } catch {}
  if (marker === SCHEMA_VERSION) {
    // v92: marker sudhu verified shape-er porei lekha hoy (v72+), tai
    // proti cold isolate-e PRAGMA + CREATE INDEX write login slow/
    // hang korto. Marker match holei done — shudhu v110 direct reels
    // swap-ta ekbar check hoy (nijer marker ache, pore skip).
    try { await ensureDirectReelCatalog(env); } catch {}
    schemaDone = true;
    return;
  }
  await env.DB.batch(SCHEMA.map((q) => env.DB.prepare(q)));
  await ensureColumns(env);
  try { await env.DB.prepare(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_posts_ai_day ON posts(user_id, ai_day) WHERE ai_day IS NOT NULL").run(); } catch {}
  try { await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS ai_friend_requests (
       user_id TEXT NOT NULL, ai_id TEXT NOT NULL, created_at INTEGER NOT NULL,
       PRIMARY KEY (user_id, ai_id))`).run(); } catch {}
  try { await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_users_is_ai ON users(is_ai, username)").run(); } catch {}
  try { await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_users_display_name ON users(display_name)").run(); } catch {}
  try { await seedAiProfiles(env); await refreshAiAvatars(env); await ensureAiFollowOwner(env); await ensureAiSocial(env); } catch {}
  // v110: branded reels out, direct catalog in (one-time, idempotent).
  try { await ensureDirectReelCatalog(env); } catch {}
  // Marker LAST, only after ensureColumns verified the real shape.
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT)").run();
  await env.DB.prepare("INSERT INTO app_meta(key,value) VALUES('schema_version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .bind(SCHEMA_VERSION).run();
  schemaDone = true;
}
// Background work (AI seed/daily/activity) must never block a user
// response: run it via ctx.waitUntil after the response is sent.
function background(ctx, promise) {
  const p = Promise.resolve(promise).catch(() => {});
  if (ctx && ctx.waitUntil) ctx.waitUntil(p);
  return p;
}

export { aiProfileAt, aiSpeechFingerprint124 };
export async function handleRequest(req, env, ctx) {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = req.method;
  const seg = path.split("/").filter(Boolean); // ['api', ...]
  if (seg[0] !== "api") return err(404, "Not found");
  if (!env.DB || !env.PHOTOS) return err(500, "Server bindings DB/PHOTOS are not configured");
  if (method !== "GET") { // same-origin guard for mutations
    const origin = req.headers.get("origin");
    if (origin && new URL(origin).host !== url.host) return err(403, "Forbidden");
  }
  try {
    const isAuthOrHealth = seg[1] === "auth" || seg[1] === "health";
    // v97: schema heal kono route-ei request atkabe na (table achei,
    // marker read D1 slow hole message POST-o atke jeto, AI reply
    // ashto na). 3s por fail-open.
    try { await withTimeout(ensureSchema(env), 3000); } catch {}
    // v97: chat route-e background AI seed write cholbe na — chat poll
    // 2.5s por por, seed write D1 quota/lock niye message write-er
    // sathe protijogita korto. Seed onno route-ei hobe.
    if (!isAuthOrHealth && seg[1] !== "messages") background(ctx, (async () => {
      // v89: only seed fill writes in background (250/60s, quota-claimed).
      // Avatar/followers/friends/presence are virtual — zero writes.
      if (aiSeedCache.count < AI_TOTAL)
        await seedAiProfiles(env, { throttle: true, chunk: 250 });
    })());
    return await route(req, env, url, method, seg.slice(1), ctx);
  }
  catch (e) { console.error("dnjbook-api-error", e && e.stack || e); return json({ error: "Server error, please try again", detail: String((e && e.message) || e).slice(0, 200) }, 500); }
}


/* ============================================================
   v104 NEW STORIES — sob purano fake story baad.
   AI story ekhn real manush-er chobi/video: bondhuder sathe
   ghura, beach, adda, travel, nijer selfie (author-er real
   photo boro kore). Photo/video Pexels free hotlink (HEAD
   verify 200), zero storage, VIRTUAL (DB write nai).
   Music: v106 5000 song catalog (For You/Trending/Bollywood/Bangla/
   romantic / sad / party / travel...) — copyrighted original
   gan host kora hoy na, free instrumental vibe track baje;
   user nijer MP3 link dile setai bajbe. Effects 24ta.
   User story: image ba video link + caption + song + effect.
   ============================================================ */
const STORY_SONG_CATS = [
  ["Bollywood Vibe", ["Dil Wali Feeling", "Monsoon Romance", "Dance Floor Dhamaka", "Pyar Ka Safar", "Chandni Raat", "Dil Se Dil Tak", "Shadi Party Beat", "Tum Hi Ho Feeling", "Barish Wali Shaam", "Hero Entry Theme"]],
  ["Bangla Vibe", ["Moner Manush Feeling", "Bristi Bheja Mon", "Nodi Parer Gaan", "Bhalobashar Taan", "Gramer Poth", "Ekla Mon", "Shondhya Tara", "Bondhu Tumi", "Hridoy Jure", "Chena Shur"]],
  ["Romantic", ["First Love", "Tumi Ar Ami", "Chokher Bhasha", "Haat Dhore Chola", "Swapner Manush", "Mon Boleche", "Kache Asho", "Bhalobasha Mane", "Duijon Duijonay", "Prem Kahini"]],
  ["Sad", ["Mon Kharap Raat", "Eka Eka Lage", "Biday Bela", "Chokher Pani", "Harano Din", "Nirob Kanna", "Purono Smriti", "Bhanga Mon", "Shesh Chithi", "Opekkha"]],
  ["Party", ["DJ Night", "Dance Dance", "Full Volume", "Party Shuru", "Beat Drop", "Nacho Sobai", "Weekend Mood", "Club Lights", "Energy High", "Masti Time"]],
  ["Travel", ["Road Trip", "Paharer Poth", "Somudro Hawa", "Ghurte Jai", "Bus Journey", "Notun Shohor", "Sunset Point", "Megher Desh", "Nodi Bhraman", "Adventure Time"]],
  ["Friend", ["Bondhu Manei", "Adda Time", "Cha Adda Gaan", "Purono Bondhu", "Hashi Thattay", "School Life", "Gang Of Friends", "Sriti Modhur", "Bondhutto", "Eksathe Chola"]],
  ["Motivational", ["Never Give Up", "Uthe Darao", "Swapno Puron", "Lokkho Thik", "Parbo Ami", "Shahosh Rakho", "Notun Shuru", "Joy Hobei", "Porisromer Fol", "Asha Rekho"]],
  ["Chill", ["Slow Morning", "Coffee Ar Gaan", "Bikel Bela", "Halka Hawa", "Mon Shanto", "Janala Pase", "Lo-fi Mon", "Shanto Shondhya", "Meghla Akash", "Nirob Bikel"]],
  ["Retro", ["Purono Din", "Radio Gaan", "Cassette Yug", "Sada Kalo Mon", "Nostalgia", "Agertom Din", "Chithi Gaan", "Bioscope", "Gramophone", "Shriti Kotha"]],
];
const STORY_SONG_SUFFIX = ["", " (Feel)", " (Night Mix)", " (Acoustic)", " (Slow)", " (Beat)", " (Reprise)", " (Live Feel)", " (Piano)", " (Remix)"];
// v106: Instagram story music-er moto boro library feel —
// For You / Trending, category chips, search (English + Roman
// Bangla + Bangla script), artist line, trending rank, cover
// tile, 30s preview. Catalog 5000. HONEST: egula copyrighted
// Bollywood/Bangla ORIGINAL gan na — title gula vibe/style name,
// preview free instrumental track (SoundHelix) theke baje, prottek
// entry-te previewType/isOriginal/note diye clear bola ache.
// User nijer MP3 link dile setai original bajbe.
const STORY_SONG_TOTAL = 5000;
const STORY_SONG_NOTE = "Free instrumental preview — original gan na. Nijer MP3 link dile original bajbe.";
const STORY_SONG_MORE_CATS = [
  ["Trending Now", "trending viral reel popular top chart ট্রেন্ডিং ভাইরাল", "Mixed", ["Viral Reel Beat", "Trending Hook", "Top Chart Mood", "Reel Star Feeling", "Viral Dance Step", "Trending Love Tune", "Popular Hook Line", "Chart Topper Vibe", "Reel Transition Beat", "Viral Night Mood"]],
  ["Bollywood", "bollywood hindi film mumbai desi বলিউড হিন্দি", "Hindi", ["Dil Dhadakne Do Feeling", "Ishq Wala Mausam", "Nach Baliye Beat", "Tere Bina Shaam", "Mohabbat Ka Rang", "Dhadkan Wali Raat", "Sajna Ve Mood", "Filmy Entry Song", "Barsaat Ki Boondein", "Pyar Bhara Pal"]],
  ["Bangla", "bangla bengali dhaka gaan বাংলা গান ঢাকা", "Bangla", ["Moner Ghore Tumi", "Bristi Bheja Shondhya", "Nodi Ar Nouka", "Gram Banglar Shur", "Bhalobashar Chithi", "Ekla Poth Chola", "Shondhya Belar Gaan", "Bondhur Adda Shur", "Hridoyer Kotha", "Chena Pother Gaan"]],
  ["Hindi Romantic", "hindi romantic prem pyar ishq mohabbat রোমান্টিক প্রেম", "Hindi", ["Tumse Hi Subah", "Dil Ka Rishta", "Chand Se Baatein", "Teri Muskurahat", "Ishq Ka Safar", "Haathon Mein Haath", "Nazron Se Nazrein", "Pyar Ki Kahani", "Dil Ne Kaha", "Saathiya Mood"]],
  ["Bangla Romantic", "bangla romantic prem bhalobasha ভালোবাসা প্রেম", "Bangla", ["Tumi Ele Mon-e", "Chokhe Chokhe Kotha", "Haat Dhore Hanta", "Swapne Dekha Tumi", "Mon Bole Bhalobashi", "Kache Ele Tumi", "Duijoner Golpo", "Prem Mane Tumi", "Hridoy Chhuye Gelo", "Bhalobashar Din"]],
  ["Sad / Mon Kharap", "sad mon kharap dukho kanna biday দুঃখ মন খারাপ কান্না", "Mixed", ["Mon Kharap-er Raat", "Chokher Jole Bhasha", "Biday-er Shondhya", "Harano Manush", "Nirob Betha", "Purono Kotha Mone Pore", "Bhanga Swapno", "Eka Raat-er Gaan", "Shesh Dekha", "Opekkhar Din"]],
  ["Party / Dance", "party dance dj nacho beat club পার্টি নাচ", "Mixed", ["Dance Floor-e Aagun", "DJ Bajao Jore", "Nacho Nacho Sobai", "Party Night Fever", "Beat-e Beat-e Moja", "Weekend Dance Mood", "Club Light Jholmol", "Energy Full Charge", "Masti-r Raat", "Nach-er Taan"]],
  ["Travel / Ghura", "travel ghura trip pahar somudro road ভ্রমণ ঘোরা পাহাড় সমুদ্র", "Mixed", ["Paharer Kole Ghura", "Somudro Hawa Gaye", "Road Trip-er Gaan", "Ghurte Jai Bondhura", "Bus-er Janala Diye", "Notun Shohor Dekha", "Sunset Point-e Boshe", "Megher Upor Diye", "Nodi Poth-e Bhraman", "Adventure Shuru"]],
  ["Friend / Adda", "friend bondhu adda cha gang বন্ধু আড্ডা চা", "Bangla", ["Bondhu Mane Hashi", "Adda-r Table-e", "Cha-er Cup-e Golpo", "Purono Bondhur Kotha", "Hashi Thattar Din", "School Life-er Sriti", "Gang Niye Ghura", "Modhur Sriti Gula", "Bondhutto Chirodin", "Eksathe Poth Chola"]],
  ["Motivational", "motivational inspiration shahosh swapno success অনুপ্রেরণা সাহস স্বপ্ন", "Mixed", ["Har Manbo Na", "Uthe Darao Abar", "Swapno Puron Hobei", "Lokkho Thik Rakho", "Ami Parbo-i", "Shahosh Niye Ego", "Notun Shuru Ajke", "Joy Ashbei Ekdin", "Porisrom Kokhono Britha Na", "Asha Chharo Na"]],
  ["Chill / Lo-fi", "chill lofi relax shanto coffee বিকেল শান্ত কফি", "Mixed", ["Slow Bikel-er Hawa", "Coffee Ar Nirobota", "Bikel Belar Alo", "Halka Hawa Mon-e", "Mon Shanto Kore", "Janalar Pase Boshe", "Lo-fi Raat-er Shur", "Shanto Shondhya Name", "Meghla Akash Dekhe", "Nirob Bikel Katai"]],
  ["Retro / Old", "retro old purono classic radio cassette পুরনো ক্লাসিক", "Mixed", ["Purono Diner Gaan", "Radio-te Bajto", "Cassette-er Jug", "Sada Kalo Chhobi", "Nostalgia-r Shondhya", "Agertom Diner Kotha", "Chithir Pata Khule", "Bioscope Dekhar Din", "Gramophone-er Shur", "Sriti-r Album Khule"]],
  ["Wedding / Biye", "wedding biye shadi holud গায়ে হলুদ বিয়ে शादी", "Mixed", ["Biye Barir Dhol", "Holud Shondhyar Gaan", "Shadi Mubarak Mood", "Konya Sajlo Ajke", "Bor Jatri Elo", "Mehndi Raat-er Nach", "Sangeet-er Dhamaka", "Duijoner Notun Jibon", "Biye-r Hashi Khushi", "Shubho Bibaho"]],
  ["Rain / Bristi", "rain bristi monsoon borsha বৃষ্টি বর্ষা", "Bangla", ["Bristi Porche Jhiri Jhiri", "Megh Boleche Ashbo", "Bheja Poth-e Hanta", "Borshar Prothom Din", "Janala Diye Bristi", "Cha Ar Bristir Adda", "Meghla Din-er Gaan", "Bristi Bheja Bikel", "Nodi Uthleche Ajke", "Borsha Elo Re"]],
  ["Night Drive", "night drive raat long drive গাড়ি রাত ড্রাইভ", "Mixed", ["Raat-er Highway", "Long Drive-e Tumi Ami", "Shohorer Alo Pichhone", "Midnight Road Mood", "Gari Cholche Dure", "Raat Jaga Shohor", "Neon Light-er Poth", "Chand Utheche Akashe", "Drive Ar Purono Gaan", "Raat-er Hawa Gaye"]],
  ["Cafe / Cha", "cafe cha coffee adda bikel ক্যাফে চা কফি", "Bangla", ["Cha-er Dokane Adda", "Coffee Cup-e Bikel", "Cafe-r Janala Pase", "Adda Ar Cha Shesh Na", "Bikel-er Cha Biskut", "Bondhuder Cha Chakra", "Gorom Cha-e Chumuk", "Cafe Music Bajche", "Cha Adda Golpo", "Shondhyar Cha-er Asor"]],
  ["Gym / Energy", "gym workout energy fitness run জিম শক্তি", "Mixed", ["Gym-e Aagun Lagao", "Workout Beast Mode", "Energy Charge Full", "Run Run Run", "Fitness-er Jonno Lorai", "Sokal-er Exercise", "Power Full Body-te", "No Pain No Gain", "Champion-er Mon", "Strong Hote Hobe"]],
  ["Festival / Utsab", "festival eid puja utsab উৎসব ঈদ পূজা", "Mixed", ["Eid-er Chand Utheche", "Utsab-er Hashi Khushi", "Puja-r Dhol Bajche", "Notun Jama Pore", "Mela-te Ghura Ghuri", "Anondo-r Din Ajke", "Shubho Utsab Sobai-ke", "Rong-er Khela Ajke", "Parbon-er Gaan Bajao", "Khushir Jowar Elo"]],
  ["Cricket / Sports", "cricket sports khela match bangladesh ক্রিকেট খেলা ম্যাচ", "Bangla", ["Cricket Math-e Jowar", "Bangladesh Jitbei", "Chhakka Maro Jore", "Match-er Uttejona", "Gallery-te Chillachilli", "Wicket Porlo Re", "Khela Hobe Ajke", "Champion Team Amader", "Run-er Bonna Boye", "Shesh Over-er Thrill"]],
  ["Family / Poribar", "family poribar ma baba basha পরিবার মা বাবা বাসা", "Bangla", ["Ma-er Hater Ranna", "Babar Shashon Bhalobasha", "Bashay Fera-r Shanti", "Poribar Manei Sukh", "Bhai Bon-er Hashi", "Gramer Bashar Uthan", "Ma Boleche Kheye Ja", "Babar Chhaya Mathay", "Shongshar-er Golpo", "Bashar Manush Gula"]],
];
const STORY_SONG_VARIANTS = ["", " (Acoustic)", " (Piano)", " (Slow)", " (Beat)", " (Night Mix)", " (Reprise)", " (Live Feel)", " (Remix)", " (Instrumental)", " (Lo-fi)", " (Strings)", " (Flute)", " (Guitar)", " (Chill Mix)", " (Dance Mix)", " (Rain Mix)", " (Sunset Mix)", " (Morning Mix)", " (Extended)"];
const STORY_SONG_ARTISTS = {
  "Bollywood": ["Bollywood Vibe Artists", "Hindi Film Vibe", "Mumbai Melody Vibe", "Desi Beat Vibe"],
  "Bollywood Vibe": ["Bollywood Vibe Artists", "Hindi Film Vibe", "Mumbai Melody Vibe", "Desi Beat Vibe"],
  "Bangla": ["Bangla Vibe Artists", "Dhaka Melody Vibe", "Nodi Parer Shur", "Bangla Adda Vibe"],
  "Bangla Vibe": ["Bangla Vibe Artists", "Dhaka Melody Vibe", "Nodi Parer Shur", "Bangla Adda Vibe"],
};
function storySongMeta(n, cat, title) {
  const trendKey = (n * 2654435761) % STORY_SONG_TOTAL;
  const artists = STORY_SONG_ARTISTS[cat] ||
    [cat.split(" /")[0] + " Vibe Artists", "dnjbook Vibe Artists", "Story Mood Vibe", "Free Preview Artists"];
  return {
    id: "song-" + (n + 1), title, category: cat, mood: cat,
    artist: artists[n % artists.length],
    language: /Bangla|Friend|Rain|Cafe|Cricket|Family/.test(cat) ? "Bangla"
      : /Bollywood|Hindi/.test(cat) ? "Hindi" : "Mixed",
    tags: (cat + " " + title).toLowerCase(),
    trending: trendKey < 250, trendRank: trendKey < 250 ? trendKey + 1 : null,
    trendScore: STORY_SONG_TOTAL - trendKey,
    coverHue: (n * 47) % 360, startAt: 0, previewSeconds: 30,
    previewType: "free-instrumental", isOriginal: false, note: STORY_SONG_NOTE,
    // v107 music baje na fix: cross-origin direct MP3 + 150s seek-e
    // phone-e (slow net/WebView) audio start-i hoto na, story 6s-e
    // shesh. Ekhn same-origin proxy (/api/story-audio/N.mp3, edge
    // cache + Range) theke 0s thekei baje; directUrl fallback.
    url: `/api/story-audio/${(n % 16) + 1}.mp3`,
    directUrl: `https://www.soundhelix.com/examples/mp3/SoundHelix-Song-${(n % 16) + 1}.mp3`,
  };
}
function storySongAt(i) {
  const n = ((i % STORY_SONG_TOTAL) + STORY_SONG_TOTAL) % STORY_SONG_TOTAL;
  if (n < 1000) { // ager 1000 id/title/category same (purano story mile)
    const [cat, titles] = STORY_SONG_CATS[Math.floor(n / 100) % 10];
    const title = titles[Math.floor(n / 10) % 10] + STORY_SONG_SUFFIX[n % 10];
    const m = storySongMeta(n, cat, title);
    m.tags += " " + (cat === "Bollywood Vibe" ? "bollywood hindi film বলিউড হিন্দি"
      : cat === "Bangla Vibe" ? "bangla bengali বাংলা গান" : "");
    return m;
  }
  const k = n - 1000; // 4000 new: 20 category x 200
  const [cat, keywords, lang, titles] = STORY_SONG_MORE_CATS[Math.floor(k / 200) % 20];
  const within = k % 200;
  const title = titles[Math.floor(within / 20) % 10] + STORY_SONG_VARIANTS[within % 20];
  const m = storySongMeta(n, cat, title);
  m.language = lang; m.tags += " " + keywords;
  return m;
}
function storySongCategories() {
  const counts = {};
  for (let i = 0; i < STORY_SONG_TOTAL; i++) {
    const c = storySongAt(i).category; counts[c] = (counts[c] || 0) + 1;
  }
  const order = ["Trending Now", "Bollywood", "Bangla", "Hindi Romantic", "Bangla Romantic",
    "Bollywood Vibe", "Bangla Vibe", "Romantic", "Sad / Mon Kharap", "Sad", "Party / Dance", "Party",
    "Travel / Ghura", "Travel", "Friend / Adda", "Friend", "Motivational", "Chill / Lo-fi", "Chill",
    "Retro / Old", "Retro", "Wedding / Biye", "Rain / Bristi", "Night Drive", "Cafe / Cha",
    "Gym / Energy", "Festival / Utsab", "Cricket / Sports", "Family / Poribar"];
  return [{ id: "foryou", label: "For You", count: STORY_SONG_TOTAL },
    { id: "trending", label: "Trending", count: 250 },
    ...order.filter((c) => counts[c]).map((c) => ({ id: c, label: c, count: counts[c] }))];
}
const STORY_SONG_ALIASES = {
  hindi: "bollywood", film: "bollywood", bengali: "bangla", prem: "romantic",
  bhalobasha: "romantic", valobasha: "romantic", dukho: "sad", kanna: "sad",
  nach: "party dance", ghura: "travel", bondhu: "friend adda", bristi: "rain",
  borsha: "rain", biye: "wedding", shadi: "wedding", cha: "cafe", khela: "cricket",
  poribar: "family", "বলিউড": "bollywood", "হিন্দি": "bollywood", "বাংলা": "bangla",
  "গান": "bangla bollywood", "রোমান্টিক": "romantic", "প্রেম": "romantic",
  "ভালোবাসা": "romantic", "দুঃখ": "sad", "বন্ধু": "friend", "আড্ডা": "adda",
  "বৃষ্টি": "rain", "বিয়ে": "wedding", "ক্রিকেট": "cricket", "ট্রেন্ডিং": "trending",
};
function storySongSearch(q, category) {
  let all = Array.from({ length: STORY_SONG_TOTAL }, (_, i) => storySongAt(i));
  if (category === "trending") all = all.filter((m) => m.trending);
  else if (category && category !== "foryou")
    all = all.filter((m) => m.category.toLowerCase() === category.toLowerCase());
  const raw = String(q || "").toLowerCase().trim();
  if (!raw) return all.sort((a, b) => b.trendScore - a.trendScore);
  const termGroups = raw.split(/\s+/).map((t) => [t, ...(STORY_SONG_ALIASES[t] || "").split(" ")].filter(Boolean));
  const scored = [];
  for (const m of all) {
    const hay = (m.title + " " + m.artist + " " + m.category + " " + m.language + " " + m.tags).toLowerCase();
    if (!termGroups.every((g) => g.some((t) => hay.includes(t)))) continue;
    let score = m.trendScore / STORY_SONG_TOTAL;
    if (m.title.toLowerCase().startsWith(raw)) score += 100;
    else if (m.title.toLowerCase().includes(raw)) score += 60;
    if (m.category.toLowerCase().includes(raw)) score += 30;
    if (m.artist.toLowerCase().includes(raw)) score += 20;
    scored.push([score, m]);
  }
  return scored.sort((a, b) => b[0] - a[0]).map((x) => x[1]);
}
const STORY_EFFECTS = [
  ["none", "Normal"], ["vivid", "Vivid"], ["warm", "Warm"], ["cool", "Cool"],
  ["mono", "Mono"], ["vintage", "Vintage"], ["golden", "Golden"], ["dream", "Dream"],
  ["neon", "Neon"], ["fade", "Fade"], ["contrast", "Contrast"], ["soft", "Soft"],
  ["sunset", "Sunset"], ["night", "Night"], ["fresh", "Fresh"], ["retro", "Retro"],
  ["zoom", "Slow Zoom"], ["pan", "Pan"], ["bounce", "Bounce Text"], ["glow", "Glow Text"],
  ["type", "Type Text"], ["slide", "Slide Text"], ["pulse", "Pulse"], ["sparkle", "Sparkle"],
].map(([id, name]) => ({ id, name }));
const storyEffect = (id) => STORY_EFFECTS.find((e) => e.id === id) || STORY_EFFECTS[0];
// Real group/travel photo (Pexels ID, HEAD verify 200 image/jpeg)
const STORY_PHOTOS = [
  [4881012, "Bondhuder sathe ghura"], [4880998, "Shohor ghura"], [4881004, "Map dekhe ghura"],
  [11724800, "Pahare hiking"], [7270003, "Bondhura eksathe"], [2598630, "Group photo"],
  [39145996, "Park-e adda"], [29049909, "Nature trip"], [41352002, "Friend group"],
  [18999517, "Tour-e giye"], [19164155, "Beach-e bondhura"], [3851414, "Pool party"],
  [13020855, "Park-e hashahashi"], [8777879, "Somudro pare"], [36570646, "Bangladeshi bondhura"],
];
// Real friend/travel video (Pexels file, HEAD verify 200 video/mp4)
const STORY_VIDEOS = [
  ["8760528-hd_720_1280_30fps", "Beach-e hashahashi"], ["8763656-hd_720_1280_25fps", "Nodir pare moja"],
  ["9187875-hd_720_1280_25fps", "Bondhuder adda"], ["7269639-hd_720_1280_25fps", "Raat-e adda"],
  ["8907678-hd_720_1280_24fps", "Beach walk"], ["5103270-hd_720_1280_50fps", "Shohore ghura"],
  ["8198547-hd_1280_720_25fps", "Campus adda"], ["9352803-hd_1280_720_60fps", "Sunset adda"],
  ["8973588-hd_1280_720_24fps", "Road trip"],
];
const STORY_CAPTIONS = [
  "bondhuder sathe ghurte giye 😍", "ajker din ta sera chilo 💚", "adda manei mon valo ☕",
  "ghura ghuri + hashahashi 😄", "ei muhurto gula-i asol ✨", "bondhu thaklei sob moja 🔥",
  "notun jayga, notun smriti 🌸", "Alhamdulillah valo ekta din 🤲", "photo ta kemon hoise bolo to 📸",
  "abar jabo ekdin inshallah 🙂", "mon ta fresh hoye gelo 🌿", "sriti hoye thakuk ❤️",
];
const STORY_STYLES = [
  { pos: "bottom", color: "#ffffff", size: 24 }, { pos: "bottom", color: "#ffffff", size: 22 },
  { pos: "center", color: "#ffffff", size: 28 }, { pos: "bottom", color: "#ffe9a8", size: 24 },
  { pos: "top", color: "#ffffff", size: 22 }, { pos: "bottom", color: "#ffffff", size: 26 },
];
function storyConcept(idx, author) {
  const c = ((idx % 1000) + 1000) % 1000;
  const kind = c % 3; // 0 video, 1 group photo, 2 nijer selfie
  let mediaType = "photo", videoUrl = null, imageUrl, scene;
  if (kind === 0) {
    const [file, s] = STORY_VIDEOS[c % STORY_VIDEOS.length];
    const [pid] = STORY_PHOTOS[c % STORY_PHOTOS.length];
    mediaType = "video"; scene = s;
    videoUrl = `https://videos.pexels.com/video-files/${file.split("-")[0]}/${file}.mp4`;
    imageUrl = `https://images.pexels.com/photos/${pid}/pexels-photo-${pid}.jpeg?auto=compress&w=720&h=1280&fit=crop`;
  } else if (kind === 2 && author && author.avatar) {
    scene = "Nijer selfie";
    imageUrl = author.avatar.replace("w=300&h=300", "w=720&h=1280");
  } else {
    const [pid, s] = STORY_PHOTOS[c % STORY_PHOTOS.length];
    scene = s;
    imageUrl = `https://images.pexels.com/photos/${pid}/pexels-photo-${pid}.jpeg?auto=compress&w=720&h=1280&fit=crop`;
  }
  return { concept: c, theme: scene, mediaType, videoUrl, imageUrl,
    caption: STORY_CAPTIONS[c % STORY_CAPTIONS.length],
    music: storySongAt(c * 37 + 11 + (c % 5) * 1000), effect: STORY_EFFECTS[c % STORY_EFFECTS.length],
    style: STORY_STYLES[c % STORY_STYLES.length] };
}
function aiStoriesFor(meId, t = now(), count = 18) {
  const hourNo = Math.floor(t / 3600000);
  const dayNo = Math.floor((t + 6 * 3600000) / 86400000);
  const out = [], seen = new Set();
  for (let k = 0; out.length < count && k < count * 4; k++) {
    const slot = (seedHash(meId + ":story104") % 400 + k * 97) % AI_ACTIVE_PER_HOUR;
    const index = aiActiveIndexAt(slot, hourNo) % AI_TOTAL;
    const a = aiProfileAt(index);
    if (seen.has(a.username)) continue;
    seen.add(a.username);
    const c = storyConcept(seedHash("story104:" + a.username + ":" + dayNo) % 1000, a);
    out.push({ id: `ai-story-${a.username}-${dayNo}`, isAi: true,
      author: { id: a.id, username: a.username, displayName: a.name, avatarUrl: a.avatar, isAi: true },
      mediaType: c.mediaType, videoUrl: c.videoUrl, imageUrl: c.imageUrl, photoId: null,
      caption: c.caption, theme: c.theme, concept: c.concept, style: c.style,
      music: c.music, effect: c.effect, overlays: [],
      createdAt: t - (seedHash(a.username + dayNo) % 20) * 3600000,
      expiresAt: t + 12 * 3600000, mine: false });
  }
  return out;
}
// v105 story editor overlays: text/sticker/draw, server-sanitized.
const STORY_FONTS = ["classic", "modern", "neon", "typewriter", "hand"];
function storyOverlays(input) {
  if (!Array.isArray(input)) return [];
  const clamp = (v, lo, hi, d) => { const n = Number(v); return isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
  const color = (v) => /^#[0-9a-f]{6}$/i.test(String(v || "")) ? String(v).toLowerCase() : "#ffffff";
  const out = [];
  for (const o of input.slice(0, 16)) {
    if (!o || typeof o !== "object") continue;
    if (o.type === "draw" && Array.isArray(o.points)) {
      const pts = o.points.slice(0, 240).map((q) => Array.isArray(q)
        ? [Math.round(clamp(q[0], 0, 100, 50) * 10) / 10, Math.round(clamp(q[1], 0, 100, 50) * 10) / 10] : null).filter(Boolean);
      if (pts.length > 1) out.push({ type: "draw", points: pts, color: color(o.color), width: clamp(o.width, 2, 14, 5) });
      continue;
    }
    if (o.type !== "text" && o.type !== "sticker") continue;
    const text = clean(o.text, o.type === "text" ? 90 : 48);
    if (!text) continue;
    out.push({ type: o.type, text, x: clamp(o.x, 4, 96, 50), y: clamp(o.y, 4, 96, 50),
      size: clamp(o.size, 14, 76, 30), color: color(o.color),
      font: STORY_FONTS.includes(o.font) ? o.font : "classic",
      bg: !!o.bg, rot: clamp(o.rot, -35, 35, 0), kind: clean(o.kind, 20) || o.type });
  }
  while (JSON.stringify(out).length > 14000 && out.length) out.pop();
  return out;
}
function parseStoryOverlays(raw) {
  try { return storyOverlays(JSON.parse(raw || "[]")); } catch { return []; }
}
let storiesTableReady = false;
async function ensureStoriesTable(env) {
  if (storiesTableReady) return;
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS stories (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, photo_id TEXT,
    caption TEXT NOT NULL DEFAULT '', music_id TEXT, music_title TEXT,
    music_url TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`).run();
  for (const col of ["media_type TEXT", "video_url TEXT", "effect TEXT", "overlays TEXT", "music_category TEXT", "music_artist TEXT"]) {
    try { await env.DB.prepare(`ALTER TABLE stories ADD COLUMN ${col}`).run(); } catch {}
  }
  storiesTableReady = true;
}

async function route(req, env, url, method, seg, ctx) {
  const db = env.DB;
  if (method === "GET" && seg.join("/") === "health") {
    const row = await db.prepare("SELECT COUNT(*) AS n FROM users WHERE COALESCE(is_ai,0)=0").first();
    return json({ ok: true, users: row.n, time: now() });
  }
  // ---- public photo serving (unguessable UUID ids, long cache) ----
  if (method === "GET" && seg[0] === "photo" && seg[1]) {
    const got = await env.PHOTOS.getWithMetadata(`photo:${seg[1]}`, "arrayBuffer");
    if (!got.value) return err(404, "Photo not found");
    return new Response(got.value, { headers: {
      "content-type": (got.metadata && got.metadata.type) || "image/jpeg",
      "cache-control": "public, max-age=31536000, immutable",
    }});
  }
  // ---- auth ----
  if (method === "POST" && seg.join("/") === "auth/signup") {
    if (!(await rateLimit(env, `signup:${clientIp(req)}`, 5, 3600))) return err(429, "Too many attempts, try later");
    const b = await bodyJson(req);
    const username = clean(b.username, 20), email = clean(b.email, 120).toLowerCase();
    const displayName = clean(b.displayName, 60) || username, password = typeof b.password === "string" ? b.password.trim() : "";
    if (!/^[a-zA-Z0-9_.]{3,20}$/.test(username) || username.startsWith(".") || username.endsWith(".")) return err(400, "Username must be 3-20 letters, numbers, dot or _");
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return err(400, "Enter a valid email");
    if (password.length < 8 || password.length > 200) return err(400, "Password must be at least 8 characters");
    const dupeName = await db.prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE").bind(username).first();
    if (dupeName) return err(409, "That username is already taken");
    const dupeEmail = await db.prepare("SELECT id FROM users WHERE email = ? COLLATE NOCASE").bind(email).first();
    if (dupeEmail) return err(409, "That email already has an account");
    const salt = b64url(crypto.getRandomValues(new Uint8Array(16)));
    const hash = await hashPassword(password, salt);
    const count = await db.prepare("SELECT COUNT(*) AS n FROM users WHERE COALESCE(is_ai,0)=0").first();
    const user = { id: uid(), username, email, display_name: displayName, password_hash: hash, salt, bio: "", avatar_photo_id: null, cover_photo_id: null, is_admin: count.n === 0 ? 1 : 0, created_at: now() };
    try {
      await db.prepare("INSERT INTO users(id,username,email,display_name,password_hash,salt,pw_iterations,bio,is_admin,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
        .bind(user.id, username, email, displayName, hash, salt, PBKDF2_ITERATIONS, "", user.is_admin, user.created_at).run();
    } catch { return err(409, "Username or email is already taken"); }
    return json({ user: publicUser(user) }, 201, { "set-cookie": await createSession(env, user) });
  }
  if (method === "POST" && seg.join("/") === "auth/login") {
    const b = await bodyJson(req);
    const idf = clean(b.identifier, 120).replace(/\s+/g, ""), password = typeof b.password === "string" ? b.password.trim() : "";
    if (!(await rateLimit(env, `login:${clientIp(req)}:${idf.toLowerCase()}`, 20, 900))) return err(429, "Too many attempts, try later");
    // v92: OR query 80k AI row scan korte parto — alada indexed lookup.
    const user = await db.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE").bind(idf).first()
      || await db.prepare("SELECT * FROM users WHERE email = ? COLLATE NOCASE").bind(idf.toLowerCase()).first();
    if (!user) { await hashPassword(password || "x", b64url(new Uint8Array(16))); return err(401, "Account not found. Check username or email."); }
    if (user.is_ai) return err(401, "This is an AI profile — it cannot log in.");
    const verdict = await verifyPassword(user, password);
    if (!verdict.ok) return err(401, "Wrong password. Try again or reset password.");
    if (verdict.stamp) { // record the count only; best-effort, login atkabe na
      try { await withTimeout(db.prepare("UPDATE users SET pw_iterations=? WHERE id=?").bind(verdict.iterations, user.id).run(), 1500); } catch {}
    }
    return json({ user: publicUser(user) }, 200, { "set-cookie": await createSession(env, user) });
  }
  const me = await currentUser(req, env);
  if (method === "POST" && seg.join("/") === "auth/logout") {
    const m = (req.headers.get("cookie") || "").match(/(?:^|;\s*)session=([^;]+)/);
    if (m) await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256Hex(decodeURIComponent(m[1]))).run();
    return json({ ok: true }, 200, { "set-cookie": "session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0" });
  }
  // Videos are open for everyone: guest may list reels + count a view.
  // Like/comment/add/delete and everything else still require login.
  const guestVideo = (method === "GET" && seg.join("/") === "reels") ||
    (method === "GET" && seg[0] === "users" && seg[1] && seg[2] === "reels") ||
    (method === "POST" && seg[0] === "reels" && seg[1] && seg[2] === "view") ||
    (method === "GET" && seg[0] === "vstream" && seg[1] && seg[2] === "meta") ||
    ((method === "GET" || method === "HEAD") && seg[0] === "story-audio" && /^\d+\.mp3$/.test(seg[1] || ""));
  if (!me && !guestVideo) return err(401, "Please log in");
  if (method === "GET" && seg.join("/") === "me") {
    if (!me.last_seen_at || now() - me.last_seen_at > 300000) { // v89: heartbeat write 5min-e ekbar
      await db.prepare("UPDATE users SET last_seen_at=? WHERE id=?").bind(now(), me.id).run();
    }
    const unread = await db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id=? AND is_read=0").bind(me.id).first();
    const unreadMsg = await db.prepare(`SELECT COUNT(*) AS n FROM messages m WHERE m.receiver_id=? AND m.is_read=0 AND COALESCE(m.deleted_by_receiver,0)=0
      AND NOT EXISTS(SELECT 1 FROM conversation_prefs cp WHERE cp.user_id=? AND cp.other_id=m.sender_id AND cp.muted=1)`).bind(me.id, me.id).first();
    // v87 slow-network: badge poll sudhu count ney (?lite=1), full
    // user payload proti 10-25s-e pathano waste chilo.
    if (url.searchParams.get("lite") === "1")
      return json({ unreadNotifications: unread.n, unreadMessages: unreadMsg.n });
    return json({ user: { ...publicUser(me), email: me.email }, unreadNotifications: unread.n, unreadMessages: unreadMsg.n });
  }
  // ---- v107 story audio proxy: same-origin, Range passthrough,
  // edge-cached — phone-e preview/viewer music sathe sathe baje ----
  if ((method === "GET" || method === "HEAD") && seg[0] === "story-audio" && /^\d+\.mp3$/.test(seg[1] || "")) {
    const no = parseInt(seg[1], 10);
    if (no < 1 || no > 16) return err(404, "Song not found");
    const fn = (env && env.__fetch) || globalThis.fetch;
    const range = method === "GET" ? req.headers.get("range") : null;
    let upstream;
    try {
      // Kichu phone WebView/media stack age HEAD diye length check
      // kore — HEAD-e 401 pele music bajto-i na. HEAD-o guest-ok.
      upstream = await fn(`https://www.soundhelix.com/examples/mp3/SoundHelix-Song-${no}.mp3`, {
        method,
        headers: range ? { range } : {},
        cf: { cacheEverything: true, cacheTtl: 604800 },
      });
    } catch { return err(502, "Music load holo na"); }
    if (!upstream.ok && upstream.status !== 206) return err(502, "Music load holo na");
    const h = { "content-type": "audio/mpeg", "accept-ranges": "bytes",
      "content-disposition": "inline",
      "cache-control": "public, max-age=604800, immutable" };
    for (const k of ["content-length", "content-range"])
      if (upstream.headers.get(k)) h[k] = upstream.headers.get(k);
    return new Response(method === "HEAD" ? null : upstream.body,
      { status: upstream.status, headers: h });
  }
  // ---- v106 story music: 5000 catalog, For You/Trending/category
  // chips, search (Roman + Bangla script), honest free preview ----
  if (method === "GET" && seg.join("/") === "stories/music") {
    const q = clean(url.searchParams.get("q") || "", 60);
    const category = clean(url.searchParams.get("category") || "foryou", 40);
    const limit = Math.max(10, Math.min(100, parseInt(url.searchParams.get("limit") || "50", 10) || 50));
    const offset = Math.max(0, Math.min(STORY_SONG_TOTAL, parseInt(url.searchParams.get("offset") || "0", 10) || 0));
    const all = storySongSearch(q, category);
    const page = all.slice(offset, offset + limit);
    return json({ music: page, total: all.length, catalog: STORY_SONG_TOTAL,
      categories: storySongCategories(), category, q,
      hasMore: offset + page.length < all.length, nextOffset: offset + page.length,
      note: STORY_SONG_NOTE, effects: STORY_EFFECTS });
  }
  if (method === "GET" && seg.join("/") === "stories") {
    await ensureStoriesTable(env);
    const rows = (await db.prepare(
      `SELECT s.*, u.username, u.display_name, u.avatar_photo_id, COALESCE(u.is_ai,0) AS author_ai
       FROM stories s JOIN users u ON u.id = s.user_id
       WHERE s.expires_at > ? ORDER BY s.created_at DESC LIMIT 60`).bind(now()).all()).results;
    const real = rows.map((r) => ({ id: r.id, isAi: !!r.author_ai,
      author: { id: r.user_id, username: r.username, displayName: r.display_name,
        avatarPhotoId: r.avatar_photo_id, isAi: !!r.author_ai },
      mediaType: r.media_type || "photo", videoUrl: r.video_url || null,
      photoId: r.photo_id, imageUrl: null, caption: r.caption, theme: null, concept: null,
      style: STORY_STYLES[0], effect: storyEffect(r.effect), overlays: parseStoryOverlays(r.overlays),
      music: r.music_url ? (() => { const no = parseInt((String(r.music_id || "").match(/^song-(\d+)$/) || [])[1] || "0", 10);
        const base = no >= 1 && no <= STORY_SONG_TOTAL ? storySongAt(no - 1) : {};
        return { ...base, id: r.music_id, title: r.music_title || base.title || "Music",
          category: r.music_category || base.category || null,
          artist: r.music_artist || base.artist || null,
          url: base.url || r.music_url }; })() : null,
      createdAt: r.created_at, expiresAt: r.expires_at, mine: r.user_id === me.id }));
    return json({ stories: [...real, ...aiStoriesFor(me.id)],
      music: storySongSearch("", "foryou").slice(0, 24), musicTotal: STORY_SONG_TOTAL,
      musicCategories: storySongCategories(), musicNote: STORY_SONG_NOTE,
      effects: STORY_EFFECTS, concepts: 1000 });
  }
  if (method === "POST" && seg.join("/") === "stories") {
    if (me.is_ai) return err(403, "AI profile story post korte parbe na");
    if (!(await rateLimit(env, `story:${me.id}`, 20, 86400, { memory: true })))
      return err(429, "Daily story limit reached");
    const b = await bodyJson(req);
    const photoId = clean(b.photoId, 64) || null;
    const videoUrl = clean(b.videoUrl, 400) || null;
    if (videoUrl && !/^https:\/\/[^\s]+\.(mp4|webm)(\?[^\s]*)?$/i.test(videoUrl))
      return err(400, "Video link https MP4/WebM hote hobe");
    if (!videoUrl && (!photoId || !(await env.PHOTOS.get(`photo:${photoId}`))))
      return err(400, "Story image ba video lagbe");
    if (photoId && !(await env.PHOTOS.get(`photo:${photoId}`))) return err(400, "Story image lagbe");
    const effect = storyEffect(clean(b.effectId, 32));
    const overlays = storyOverlays(b.overlays);
    const caption = clean(b.caption, 140);
    const songNo = parseInt((clean(b.musicId, 32).match(/^song-(\d+)$/) || [])[1] || "0", 10);
    let music = songNo >= 1 && songNo <= STORY_SONG_TOTAL ? storySongAt(songNo - 1) : null;
    const musicUrlIn = clean(b.musicUrl, 400);
    if (!music && musicUrlIn) {
      if (!/^https:\/\/[^\s]+\.(mp3|m4a|ogg)(\?[^\s]*)?$/i.test(musicUrlIn))
        return err(400, "Music link https MP3/M4A/OGG hote hobe");
      music = { id: "custom", title: clean(b.musicTitle, 60) || "My music", url: musicUrlIn };
    }
    await ensureStoriesTable(env);
    const story = { id: uid(), user_id: me.id, photo_id: photoId, caption,
      media_type: videoUrl ? "video" : "photo", video_url: videoUrl, effect: effect.id, overlays: JSON.stringify(overlays),
      music_id: music && music.id, music_title: music && music.title,
      music_url: music && music.url, music_category: music && music.category,
      music_artist: music && music.artist,
      created_at: now(), expires_at: now() + 24 * 3600000 };
    await db.prepare("INSERT INTO stories(id,user_id,photo_id,caption,music_id,music_title,music_url,created_at,expires_at,media_type,video_url,effect,overlays,music_category,music_artist) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .bind(story.id, story.user_id, story.photo_id, story.caption, story.music_id,
        story.music_title, story.music_url, story.created_at, story.expires_at,
        story.media_type, story.video_url, story.effect, story.overlays,
        story.music_category, story.music_artist).run();
    return json({ story: { id: story.id, isAi: false,
      author: { id: me.id, username: me.username, displayName: me.display_name,
        avatarPhotoId: me.avatar_photo_id, isAi: false },
      mediaType: story.media_type, videoUrl, photoId, imageUrl: null, caption,
      style: STORY_STYLES[0], music, effect, overlays,
      createdAt: story.created_at, expiresAt: story.expires_at, mine: true } }, 201);
  }
  if (method === "DELETE" && seg[0] === "stories" && seg[1]) {
    await ensureStoriesTable(env);
    const row = await db.prepare("SELECT * FROM stories WHERE id=?").bind(seg[1]).first();
    if (!row) return err(404, "Story not found");
    if (row.user_id !== me.id && !me.is_admin) return err(403, "Not your story");
    await db.prepare("DELETE FROM stories WHERE id=?").bind(seg[1]).run();
    return json({ ok: true });
  }
  if (method === "PATCH" && seg.join("/") === "me") {
    const b = await bodyJson(req);
    const displayName = clean(b.displayName, 60) || me.display_name;
    const bio = b.bio === undefined ? (me.bio || "") : clean(b.bio, 300);
    const avatar = b.avatarPhotoId === undefined ? me.avatar_photo_id : (clean(b.avatarPhotoId, 64) || null);
    const cover = b.coverPhotoId === undefined ? me.cover_photo_id : (clean(b.coverPhotoId, 64) || null);
    for (const pid of [avatar, cover]) {
      if (pid && !(await env.PHOTOS.get(`photo:${pid}`))) return err(400, "Photo not found");
    }
    await db.prepare("UPDATE users SET display_name=?, bio=?, avatar_photo_id=?, cover_photo_id=? WHERE id=?")
      .bind(displayName, bio, avatar, cover, me.id).run();
    const fresh = await db.prepare("SELECT * FROM users WHERE id=?").bind(me.id).first();
    return json({ user: publicUser(fresh) });
  }
  if (method === "POST" && seg.join("/") === "me/password") {
    if (!(await rateLimit(env, `pwchange:${me.id}`, 10, 3600))) return err(429, "Too many attempts, try later");
    const b = await bodyJson(req);
    const current = typeof b.currentPassword === "string" ? b.currentPassword : "";
    const next = typeof b.newPassword === "string" ? b.newPassword : "";
    if (next.length < 8 || next.length > 200) return err(400, "New password must be at least 8 characters");
    const verdict = await verifyPassword(me, current);
    if (!verdict.ok) return err(401, "Current password is incorrect");
    const salt = b64url(crypto.getRandomValues(new Uint8Array(16)));
    const hash = await hashPassword(next, salt);
    await db.prepare("UPDATE users SET password_hash=?, salt=?, pw_iterations=? WHERE id=?")
      .bind(hash, salt, PBKDF2_ITERATIONS, me.id).run();
    // Sign out every other device; issue a fresh session for this one.
    await db.prepare("DELETE FROM sessions WHERE user_id=?").bind(me.id).run();
    return json({ ok: true }, 200, { "set-cookie": await createSession(env, { ...me, password_hash: hash, salt }) });
  }
  // ---- photo upload (raw image bytes; client pre-compresses) ----
  if (method === "POST" && seg.join("/") === "photos") {
    if (!(await rateLimit(env, `photo:${me.id}`, 20, 86400, { memory: true }))) return err(429, "Daily photo upload limit reached");
    const buf = await req.arrayBuffer();
    if (!buf.byteLength || buf.byteLength > MAX_PHOTO_BYTES) return err(400, "Photo must be under 400KB");
    const head = new Uint8Array(buf.slice(0, 12));
    let type = null;
    if (head[0] === 0xff && head[1] === 0xd8) type = "image/jpeg";
    else if (head[0] === 0x89 && head[1] === 0x50) type = "image/png";
    else if (String.fromCharCode(...head.slice(0, 4)) === "RIFF" && String.fromCharCode(...head.slice(8, 12)) === "WEBP") type = "image/webp";
    if (!type) return err(400, "Only JPEG, PNG or WebP photos are allowed");
    const dim = (v) => { const n = parseInt(v || "", 10); return Number.isInteger(n) && n > 0 && n <= 12000 ? n : null; };
    const width = dim(req.headers.get("x-photo-width")), height = dim(req.headers.get("x-photo-height"));
    const id = uid();
    await env.PHOTOS.put(`photo:${id}`, buf, { metadata: { type, owner: me.id, width, height } });
    return json({ id, url: `/api/photo/${id}`, width, height }, 201);
  }
  // ---- AI chatbot + daily posts + AI friend requests ----
  if (method === "POST" && seg.join("/") === "ai/chat") {
    if (!(await rateLimit(env, `aichat:${me.id}`, 120, 3600, { memory: true }))) return err(429, "Slow down a little, try later");
    const b = await bodyJson(req), message = clean(b.message, 1000);
    if (!message) return err(400, "Write a message first");
    return json({ reply: aiAssistantReply(message, me.display_name), isAi: true });
  }
  if ((method === "POST" || method === "GET") && seg.join("/") === "ai/daily") {
    const r = await ensureAiDailyPosts(env, { force: isOwnerUser(me) });
    const aiFollowers = await ensureAiFollowOwner(env);
    const aiSocial = await ensureAiSocial(env);
    return json({ ok: true, ...r, aiProfiles: AI_TOTAL, aiFollowers, aiSocial,
      aiWriteBudget: await aiWriteBudgetState(env) });
  }
  if ((method === "POST" || method === "GET") && seg.join("/") === "ai/activity") {
    const r = await ensureAiActivity(env, { force: isOwnerUser(me) });
    const aiSocial = await ensureAiSocial(env);
    return json({ ok: true, ...r, aiProfiles: AI_TOTAL, aiSocial,
      aiWriteBudget: await aiWriteBudgetState(env) });
  }
  if (method === "POST" && seg.join("/") === "ai/friend-request/next") {
    if (me.is_ai) return err(403, "AI profiles cannot receive this");
    const cap = AI_FRIEND_CAP; // 20 total (20% of 80000 would be 16000 — way too many)
    const sentRows = (await db.prepare(
      `SELECT a.ai_id, u.ai_persona FROM ai_friend_requests a JOIN users u ON u.id=a.ai_id WHERE a.user_id=?`)
      .bind(me.id).all()).results;
    if (sentRows.length >= cap) return json({ done: true, sent: sentRows.length, cap });
    const sentIds = new Set(sentRows.map((x) => x.ai_id));
    const genderCount = { boy: 0, girl: 0 };
    for (const x of sentRows) { try { const g = JSON.parse(x.ai_persona || "{}").gender; if (g in genderCount) genderCount[g]++; } catch {} }
    // Mixed boy/girl: always pick from the gender sent fewer so far.
    const wantGender = genderCount.boy <= genderCount.girl ? "boy" : "girl";
    const relRows = (await db.prepare(
      `SELECT requester_id, addressee_id FROM friendships WHERE requester_id=? OR addressee_id=?`)
      .bind(me.id, me.id).all()).results;
    const related = new Set(relRows.flatMap((x) => [x.requester_id, x.addressee_id]));
    // Sample 120 candidates by stride walk over the seeded range only
    // (FK-safe while filling) — never sort/scan all 80,000.
    const seeded = await aiSeededCount(env);
    const pool = Math.max(240, seeded);
    const startAt = seedHash(me.id + ":ai-friend") % pool;
    // v80: kara friend request pathabe setao manusher moto — sociable,
    // online, khushi mood-er manush age; lurker/busy manush kom pathay.
    const reqScore = (a) => {
      const hp = aiHumanProfile(a.username);
      const mood = aiMoodOf(a.username, now(), a.trait);
      const pres = aiPresence(a.index);
      return (seedHash(me.id + a.username) % 1000) / 1000
        + hp.sociability / 110 + hp.talkative / 400
        + (pres.online ? 0.35 : pres.active ? 0.12 : 0)
        + (mood === "khushi" ? 0.2 : mood === "busy" || mood === "rag" ? -0.3 : 0);
    };
    const cand80 = Array.from({ length: 120 }, (_, k) => aiProfileAt((startAt + k * 7919) % pool));
    const candScores = new Map(cand80.map((a) => [a.id, reqScore(a)]));
    const ordered = cand80.sort((a, b) => candScores.get(b.id) - candScores.get(a.id));
    const next = ordered.find((a) => a.gender === wantGender && !sentIds.has(a.id) && !related.has(a.id))
      || ordered.find((a) => !sentIds.has(a.id) && !related.has(a.id));
    if (!next) return json({ done: true, sent: sentRows.length, cap });
    const t = now();
    await db.prepare("INSERT OR IGNORE INTO ai_friend_requests(user_id,ai_id,created_at) VALUES(?,?,?)")
      .bind(me.id, next.id, t).run();
    await db.prepare("INSERT OR IGNORE INTO friendships(requester_id,addressee_id,status,created_at) VALUES(?,?,'pending',?)")
      .bind(next.id, me.id, t).run();
    await notify(env, me.id, next.id, "friend_request", next.id);
    const aiUser = await db.prepare("SELECT * FROM users WHERE id=?").bind(next.id).first();
    return json({ done: sentRows.length + 1 >= cap, sent: sentRows.length + 1, cap,
      from: publicUser(aiUser) }, 201);
  }
  // ---- feed + posts ----
  if (method === "GET" && seg.join("/") === "feed") {
    // AI daily/activity run AFTER the response (waitUntil), throttled —
    // feed latency is now just the feed query itself.
    background(ctx, (async () => {
      await ensureAiDailyPosts(env, { throttle: true });
      await ensureAiActivity(env, { throttle: true, throttleMs: 300000 });
    })());
    const limit = Math.min(30, Math.max(1, parseInt(url.searchParams.get("limit") || "20", 10) || 20));
    const cursor = url.searchParams.get("cursor") || "";
    let rows;
    if (cursor.includes("_")) {
      const [ct, cid] = cursor.split(/_(.+)/);
      rows = (await db.prepare(`${POST_SELECT} WHERE p.created_at < ? OR (p.created_at = ? AND p.id < ?)
        ORDER BY p.created_at DESC, p.id DESC LIMIT ?`).bind(me.id, Number(ct), Number(ct), cid, limit + 1).all()).results;
    } else {
      rows = (await db.prepare(`${POST_SELECT} ORDER BY p.created_at DESC, p.id DESC LIMIT ?`).bind(me.id, limit + 1).all()).results;
    }
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return json({ posts: page.map(shapePost), nextCursor: rows.length > limit && last ? `${last.created_at}_${last.id}` : null });
  }
  if (method === "POST" && seg.join("/") === "posts") {
    if (!(await rateLimit(env, `post:${me.id}`, 30, 3600, { memory: true }))) return err(429, "Posting too fast, try later");
    const b = await bodyJson(req);
    const body = clean(b.body, 5000), photoId = clean(b.photoId, 64) || null;
    if (!body && !photoId) return err(400, "Write something or add a photo");
    let photoWidth = null, photoHeight = null;
    if (photoId) {
      const got = await env.PHOTOS.getWithMetadata(`photo:${photoId}`);
      if (!got.value) return err(400, "Photo not found");
      const dim = (v) => { const n = parseInt(v, 10); return Number.isInteger(n) && n > 0 && n <= 12000 ? n : null; };
      photoWidth = dim(got.metadata && got.metadata.width) || dim(b.photoWidth);
      photoHeight = dim(got.metadata && got.metadata.height) || dim(b.photoHeight);
      if (!photoWidth || !photoHeight) { photoWidth = null; photoHeight = null; }
    }
    const id = uid(), t = now();
    await db.prepare("INSERT INTO posts(id,user_id,body,photo_id,photo_width,photo_height,created_at,ai_boost) VALUES(?,?,?,?,?,?,?,?)")
      .bind(id, me.id, body, photoId, photoWidth, photoHeight, t, isOwnerUser(me) ? aiBoostTarget(id) : null).run();
    const row = await db.prepare(`${POST_SELECT} WHERE p.id = ?`).bind(me.id, id).first();
    return json({ post: shapePost(row) }, 201);
  }
  if (seg[0] === "posts" && seg[1]) {
    const post = await db.prepare("SELECT * FROM posts WHERE id=?").bind(seg[1]).first();
    if (!post) return err(404, "Post not found");
    if (method === "GET" && seg.length === 2) {
      const row = await db.prepare(`${POST_SELECT} WHERE p.id = ?`).bind(me.id, post.id).first();
      return json({ post: shapePost(row) });
    }
    if (method === "DELETE" && seg.length === 2) {
      if (post.user_id !== me.id && !me.is_admin) return err(403, "Not your post");
      await db.prepare("DELETE FROM posts WHERE id=?").bind(post.id).run();
      if (post.photo_id) await env.PHOTOS.delete(`photo:${post.photo_id}`);
      return json({ ok: true });
    }
    if (method === "POST" && seg[2] === "like") {
      const existing = await db.prepare("SELECT type FROM reactions WHERE post_id=? AND user_id=?").bind(post.id, me.id).first();
      const liked = !(existing && existing.type === "like");
      await setReaction(db, post.id, me.id, liked ? "like" : null);
      if (liked) await notify(env, post.user_id, me.id, "like", post.id);
      const sum = await reactionSummary(db, post.id, me.id);
      return json({ liked, ...sum });
    }
    if (method === "POST" && seg[2] === "react") {
      const b = await bodyJson(req);
      const type = b.type === null ? null : clean(b.type, 10).toLowerCase();
      if (type !== null && !REACTION_TYPES.includes(type)) return err(400, "Invalid reaction type");
      const existing = await db.prepare("SELECT type FROM reactions WHERE post_id=? AND user_id=?").bind(post.id, me.id).first();
      // Same type again toggles it off; a different type replaces it.
      const next = type && existing && existing.type === type ? null : type;
      await setReaction(db, post.id, me.id, next);
      if (next && (!existing || existing.type !== next)) {
        await notify(env, post.user_id, me.id, next === "like" ? "like" : "reaction", post.id);
      }
      return json(await reactionSummary(db, post.id, me.id));
    }
    if (method === "GET" && seg[2] === "comments") {
      // v77: replace this post's old AI comments before returning, so
      // the owner never sees illogical leftovers on a post he opens.
      try { await ensureAiActivity(env, { postId: post.id, force: isOwnerUser(me) }); } catch {}
      const rows = (await db.prepare(
        `SELECT c.id, c.body, c.created_at, c.parent_id,
                (SELECT COUNT(*) FROM comments r WHERE r.parent_id=c.id) AS reply_count,
                u.id AS uid, u.username, u.display_name, u.avatar_photo_id, u.is_ai, u.avatar_url
         FROM comments c JOIN users u ON u.id=c.user_id WHERE c.post_id=? ORDER BY c.created_at ASC LIMIT 500`)
        .bind(post.id).all()).results;
      return json({ comments: rows.map((c) => ({ id: c.id, body: c.body, createdAt: c.created_at,
        parentId: c.parent_id || null, replyCount: c.reply_count || 0,
        author: { id: c.uid, username: c.username, displayName: c.display_name, avatarPhotoId: c.avatar_photo_id || null, isAi: !!c.is_ai, avatarUrl: avatarUrlFor(c.username, c.is_ai, c.avatar_url) } })) });
    }
    if (method === "POST" && seg[2] === "comments") {
      if (!(await rateLimit(env, `comment:${me.id}`, 60, 3600, { memory: true }))) return err(429, "Commenting too fast, try later");
      const b = await bodyJson(req), body = clean(b.body, 2000);
      if (!body) return err(400, "Write a comment first");
      // Threading (v70): parentId must be a comment on this post;
      // reply-to-reply flattens to the top-level parent (FB style).
      let parentId = null, parentAuthor = null;
      if (b.parentId) {
        const parent = await db.prepare("SELECT id, user_id, parent_id FROM comments WHERE id=? AND post_id=?")
          .bind(clean(b.parentId, 200), post.id).first();
        if (!parent) return err(400, "Comment not found");
        parentId = parent.parent_id || parent.id;
        const top = parent.parent_id
          ? await db.prepare("SELECT user_id FROM comments WHERE id=?").bind(parentId).first() : parent;
        parentAuthor = top ? top.user_id : parent.user_id;
      }
      const id = uid(), t = now();
      await db.prepare("INSERT INTO comments(id,post_id,user_id,body,created_at,parent_id) VALUES(?,?,?,?,?,?)")
        .bind(id, post.id, me.id, body, t, parentId).run();
      await notify(env, post.user_id, me.id, "comment", post.id);
      if (parentAuthor && parentAuthor !== post.user_id)
        await notify(env, parentAuthor, me.id, "comment", post.id);
      return json({ comment: { id, body, createdAt: t, parentId, replyCount: 0,
        author: { id: me.id, username: me.username, displayName: me.display_name, avatarPhotoId: me.avatar_photo_id || null } } }, 201);
    }
  }
  // ---- people: search, suggestions, profile ----
  if (method === "GET" && seg.join("/") === "users/search") {
    const q = clean(url.searchParams.get("q") || "", 60);
    if (!q) return json({ users: [] });
    const like = `%${q.replace(/[%_]/g, "")}%`;
    const limit = Math.min(50, Math.max(1, parseInt(url.searchParams.get("limit") || "20", 10) || 20));
    const offset = Math.max(0, parseInt(url.searchParams.get("offset") || "0", 10) || 0);
    const rows = (await db.prepare(
      `SELECT * FROM users WHERE id != ? AND (username LIKE ? COLLATE NOCASE OR display_name LIKE ? COLLATE NOCASE)
       ORDER BY COALESCE(is_ai,0) ASC, display_name ASC LIMIT ? OFFSET ?`).bind(me.id, like, like, limit, offset).all()).results;
    return json({ users: rows.map(publicUser), limit, offset });
  }
  if (method === "GET" && seg.join("/") === "users/suggestions") {
    // Sample: real people first + rotating AI window (daily offset),
    // never scan/return all 80,000 AI profiles.
    const real = (await db.prepare(
      "SELECT * FROM users WHERE id != ? AND COALESCE(is_ai,0)=0 ORDER BY created_at DESC LIMIT 4").bind(me.id).all()).results;
    const dayNo = Math.floor(dhakaDay().start / 86400000);
    const seeded = await aiSeededCount(env);
    const aiPool = Math.max(8, seeded);
    // Hourly rotation (v73): suggestions/stories show THIS hour's active
    // AI subset — different faces every hour, many online. Direct id
    // lookups (PK), no OFFSET scan over 80,000 AI rows.
    const hourNo = Math.floor(now() / 3600000);
    const aiIds = Array.from({ length: 24 }, (_, k) =>
      aiProfileAt(aiActiveIndexAt((seedHash(me.id) % 500 + k * 251) % AI_ACTIVE_PER_HOUR, hourNo) % aiPool).id);
    const ai = aiIds.map((id) => aiVirtualUserRow(aiIndexForUsername("ai." + id.slice(8))));
    // v80: suggestions/stories-e sociable + online + khushi mood-er
    // manush age, lurker/busy manush pore — uniform shuffle na.
    const sugScore = (u) => {
      if (!u.is_ai) return 2 + (seedHash(me.id + u.username + dayNo) % 100) / 200;
      const hp = aiHumanProfile(u.username);
      const pres = aiPresenceForUsername(u.username);
      const mood = aiMoodOf(u.username);
      return (seedHash(me.id + u.username + dayNo) % 1000) / 1000
        + hp.sociability / 120 + (pres && pres.online ? 0.4 : 0)
        + (mood === "khushi" ? 0.15 : mood === "busy" ? -0.2 : 0);
    };
    const sugScores = new Map([...real, ...ai].map((u) => [u.id, sugScore(u)]));
    const rows = [...real, ...ai].sort((a, b) => sugScores.get(b.id) - sugScores.get(a.id)).slice(0, 8);
    return json({ users: rows.map(publicUser) });
  }
  if (method === "GET" && seg[0] === "users" && seg[1] && seg[2] === "reels") {
    // Public: videos this user uploaded/added (created_by), newest first.
    const u = await db.prepare("SELECT id FROM users WHERE id=? OR username = ? COLLATE NOCASE").bind(seg[1], seg[1]).first();
    if (!u) return err(404, "User not found");
    const rows = (await db.prepare(`${REEL_SELECT} WHERE r.created_by=? AND r.${REEL_VISIBLE_SQL}
      ORDER BY r.created_at DESC, r.id DESC LIMIT 60`).bind(me ? me.id : "", u.id).all()).results;
    const total = await db.prepare(`SELECT COUNT(*) AS n FROM reels WHERE created_by=? AND ${REEL_VISIBLE_SQL}`).bind(u.id).first();
    return json({ reels: rows.map(shapeReel), total: total ? total.n : rows.length });
  }
  if (method === "GET" && seg[0] === "users" && seg[1] && (seg[2] === "followers" || seg[2] === "following")) {
    const u = await resolveUserVirtual(env, seg[1]);
    if (!u) return err(404, "User not found");
    const limit = Math.min(50, Math.max(1, parseInt(url.searchParams.get("limit") || "30", 10) || 30));
    const offset = Math.max(0, parseInt(url.searchParams.get("offset") || "0", 10) || 0);
    const isFollowers = seg[2] === "followers";
    const col = isFollowers ? "followee_id" : "follower_id";
    const joinCol = isFollowers ? "follower_id" : "followee_id";
    // Stored REAL rows only; AI side is virtual (v89, zero follows rows).
    const realRows = (await db.prepare(
      `SELECT u.* FROM follows f JOIN users u ON u.id=f.${joinCol}
       WHERE f.${col}=? AND COALESCE(u.is_ai,0)=0 ORDER BY f.created_at DESC`).bind(u.id).all()).results;
    let virtual = [], total;
    if (isFollowers && isOwnerUser(u)) {
      // Exactly 41,000 virtual AI followers + real stored followers.
      total = AI_FOLLOW_TOTAL + realRows.length;
      const vSlice = [];
      for (let i = offset; i < Math.min(AI_FOLLOW_TOTAL, offset + limit); i++) vSlice.push(aiPublicProfile(i));
      const rSlice = realRows.slice(Math.max(0, offset - AI_FOLLOW_TOTAL),
        Math.max(0, offset - AI_FOLLOW_TOTAL) + Math.max(0, limit - vSlice.length)).map(publicUser);
      return json({ users: [...vSlice, ...rSlice], total, limit, offset });
    }
    if (u.is_ai) {
      const idx = aiIndexForUsername(u.username);
      if (idx !== null) {
        virtual = (isFollowers ? aiVirtualFollowerIndices(idx) : aiVirtualFollowingIndices(idx))
          .map(aiPublicProfile);
        if (!isFollowers && idx < AI_FOLLOW_TOTAL) {
          const owner = await db.prepare("SELECT * FROM users WHERE username=? COLLATE NOCASE")
            .bind(OWNER_USERNAME).first()
            || await db.prepare("SELECT * FROM users WHERE is_admin=1 ORDER BY created_at ASC LIMIT 1").first();
          if (owner) virtual = [publicUser(owner), ...virtual];
        }
      }
    }
    const virtualIds = new Set(virtual.map((x) => x.id));
    const merged = [...virtual, ...realRows.map(publicUser).filter((x) => !virtualIds.has(x.id))];
    // Non-AI non-owner: stored rows (incl. any stored AI) as before.
    if (!u.is_ai && !isOwnerUser(u)) {
      const totalRow = await db.prepare(`SELECT COUNT(*) AS n FROM follows WHERE ${col}=?`).bind(u.id).first();
      const rows = (await db.prepare(
        `SELECT u.* FROM follows f JOIN users u ON u.id=f.${joinCol}
         WHERE f.${col}=? ORDER BY f.created_at DESC LIMIT ? OFFSET ?`).bind(u.id, limit, offset).all()).results;
      return json({ users: rows.map(publicUser), total: totalRow ? totalRow.n : 0, limit, offset });
    }
    return json({ users: merged.slice(offset, offset + limit), total: merged.length, limit, offset });
  }
  if (method === "GET" && seg[0] === "users" && seg[1] && seg[2] === "friends") {
    // Paginated friend list. For AI profiles this merges the deterministic
    // virtual AI-AI graph (20-50 friends, zero storage) with stored
    // friendships (materialized sample + real friends), deduped.
    const u = await resolveUserVirtual(env, seg[1]);
    if (!u) return err(404, "User not found");
    const limit = Math.min(50, Math.max(1, parseInt(url.searchParams.get("limit") || "30", 10) || 30));
    const offset = Math.max(0, parseInt(url.searchParams.get("offset") || "0", 10) || 0);
    const stored = (await db.prepare(
      `SELECT u.* FROM friendships f JOIN users u
         ON u.id = CASE WHEN f.requester_id=? THEN f.addressee_id ELSE f.requester_id END
       WHERE f.status='accepted' AND (f.requester_id=? OR f.addressee_id=?)
       ORDER BY u.display_name ASC`).bind(u.id, u.id, u.id).all()).results;
    let merged = stored.map(publicUser);
    if (u.is_ai) {
      const idx = aiIndexForUsername(u.username);
      if (idx !== null) {
        const virtual = aiFriendIndices(idx).map(aiPublicProfile);
        const virtualIds = new Set(virtual.map((x) => x.id));
        merged = [...virtual, ...merged.filter((x) => !virtualIds.has(x.id))];
      }
    }
    return json({ users: merged.slice(offset, offset + limit), total: merged.length, limit, offset });
  }
  if (method === "GET" && seg[0] === "users" && seg[1]) {
    const u = await resolveUserVirtual(env, seg[1]);
    if (!u) return err(404, "User not found");
    const posts = (await db.prepare(`${POST_SELECT} WHERE p.user_id=? ORDER BY p.created_at DESC, p.id DESC LIMIT 20`).bind(me.id, u.id).all()).results;
    const friendRow = await db.prepare(
      `SELECT * FROM friendships WHERE (requester_id=? AND addressee_id=?) OR (requester_id=? AND addressee_id=?)`)
      .bind(me.id, u.id, u.id, me.id).first();
    const following = await db.prepare("SELECT 1 AS x FROM follows WHERE follower_id=? AND followee_id=?").bind(me.id, u.id).first();
    const counts = await db.prepare(
      `SELECT (SELECT COUNT(*) FROM friendships WHERE status='accepted' AND (requester_id=? OR addressee_id=?)) AS friends,
              (SELECT COUNT(*) FROM follows WHERE followee_id=?) AS followers,
              (SELECT COUNT(*) FROM follows WHERE follower_id=?) AS following,
              (SELECT COUNT(*) FROM posts WHERE user_id=?) AS posts,
              (SELECT COUNT(*) FROM reels WHERE created_by=? AND provider IN ('file','direct','peertube','archive')) AS videos`).bind(u.id, u.id, u.id, u.id, u.id, u.id).first();
    const friendRows = (await db.prepare(
      `SELECT u.* FROM friendships f JOIN users u
         ON u.id = CASE WHEN f.requester_id=? THEN f.addressee_id ELSE f.requester_id END
       WHERE f.status='accepted' AND (f.requester_id=? OR f.addressee_id=?)
       ORDER BY u.display_name ASC LIMIT 60`).bind(u.id, u.id, u.id).all()).results;
    // AI profile: friend count/preview include the virtual AI-AI graph
    // (20-50), deduped against stored/materialized edges.
    let friendsPreview = friendRows.map(publicUser);
    // v89 virtual follower/following counts (zero follows rows):
    if (isOwnerUser(u)) {
      const realF = await db.prepare(
        `SELECT COUNT(*) AS n FROM follows f JOIN users x ON x.id=f.follower_id
         WHERE f.followee_id=? AND COALESCE(x.is_ai,0)=0`).bind(u.id).first();
      counts.followers = AI_FOLLOW_TOTAL + (realF ? realF.n : 0);
    } else if (u.is_ai) {
      const idx0 = aiIndexForUsername(u.username);
      if (idx0 !== null) {
        const realCounts = await db.prepare(
          `SELECT (SELECT COUNT(*) FROM follows f JOIN users x ON x.id=f.follower_id
                    WHERE f.followee_id=? AND COALESCE(x.is_ai,0)=0) AS followers,
                  (SELECT COUNT(*) FROM follows f JOIN users x ON x.id=f.followee_id
                    WHERE f.follower_id=? AND COALESCE(x.is_ai,0)=0 AND x.username != ?) AS following`)
          .bind(u.id, u.id, OWNER_USERNAME).first();
        counts.followers = aiVirtualFollowerIndices(idx0).length + (realCounts ? realCounts.followers : 0);
        counts.following = aiVirtualFollowingIndices(idx0).length +
          (idx0 < AI_FOLLOW_TOTAL ? 1 : 0) + (realCounts ? realCounts.following : 0);
      }
    }
    if (u.is_ai) {
      const idx = aiIndexForUsername(u.username);
      if (idx !== null) {
        const virtual = aiFriendIndices(idx).map(aiPublicProfile);
        const virtualIds = new Set(virtual.map((x) => x.id));
        const extra = friendsPreview.filter((x) => !virtualIds.has(x.id));
        counts.friends = virtual.length + extra.length;
        friendsPreview = [...virtual, ...extra].slice(0, 8);
      }
    } else friendsPreview = friendsPreview.slice(0, 8);
    return json({ user: publicUser(u), posts: posts.map(shapePost), counts,
      videoCount: counts.videos || 0,
      friendsPreview,
      relationship: { isMe: u.id === me.id, following: !!following,
        friendStatus: !friendRow ? "none" : friendRow.status === "accepted" ? "friends"
          : friendRow.requester_id === me.id ? "outgoing" : "incoming" } });
  }
  // ---- friends + follow ----
  if (method === "GET" && seg.join("/") === "friends") {
    // v80: delayed/picky AI-der accept somoy par hole ekhn accept hoy.
    const pendAi = (await db.prepare(
      `SELECT f.requester_id, f.addressee_id, f.created_at, u.username FROM friendships f
       JOIN users u ON u.id=f.addressee_id
       WHERE f.status='pending' AND f.requester_id=? AND u.is_ai=1`).bind(me.id).all()).results;
    for (const r of pendAi)
      if (now() - r.created_at >= aiAcceptDelayMs(r.username))
        await db.prepare("UPDATE friendships SET status='accepted' WHERE requester_id=? AND addressee_id=?")
          .bind(r.requester_id, r.addressee_id).run();
    const rows = (await db.prepare(
      `SELECT f.status, f.requester_id, f.addressee_id, u.* FROM friendships f
       JOIN users u ON u.id = CASE WHEN f.requester_id=? THEN f.addressee_id ELSE f.requester_id END
       WHERE f.requester_id=? OR f.addressee_id=?`).bind(me.id, me.id, me.id).all()).results;
    const pick = (pred) => rows.filter(pred).map(publicUser);
    return json({
      friends: pick((r) => r.status === "accepted"),
      incoming: pick((r) => r.status === "pending" && r.addressee_id === me.id),
      outgoing: pick((r) => r.status === "pending" && r.requester_id === me.id),
    });
  }
  if (method === "POST" && seg.join("/") === "friends/request") {
    const b = await bodyJson(req), targetId = clean(b.userId, 64);
    if (!targetId || targetId === me.id) return err(400, "Invalid user");
    const target = await db.prepare("SELECT id, is_ai, username FROM users WHERE id=?").bind(targetId).first()
      || await ensureAiUserRow(env, targetId);
    if (!target) return err(404, "User not found");
    const existing = await db.prepare(
      "SELECT * FROM friendships WHERE (requester_id=? AND addressee_id=?) OR (requester_id=? AND addressee_id=?)")
      .bind(me.id, targetId, targetId, me.id).first();
    if (existing) {
      // AI-sent pending request-e ami request back korle ami-i accept
      // korlam. Amar pathano pending AI request: tar accept delay
      // par holei friends, na hole outgoing thake (manusher moto).
      if (target.is_ai && existing.status === "pending" &&
          (existing.addressee_id === me.id ||
           now() - existing.created_at >= aiAcceptDelayMs(target.username))) {
        await db.prepare("UPDATE friendships SET status='accepted' WHERE requester_id=? AND addressee_id=?")
          .bind(existing.requester_id, existing.addressee_id).run();
        return json({ status: "friends" });
      }
      return json({ status: existing.status === "accepted" ? "friends" : existing.requester_id === me.id ? "outgoing" : "incoming" });
    }
    if (target.is_ai) { // v80: keu instant accept, keu deri kore
      const delay = aiAcceptDelayMs(target.username);
      await db.prepare("INSERT INTO friendships(requester_id,addressee_id,status,created_at) VALUES(?,?,?,?)")
        .bind(me.id, targetId, delay === 0 ? "accepted" : "pending", now()).run();
      return json({ status: delay === 0 ? "friends" : "outgoing" }, 201);
    }
    await db.prepare("INSERT INTO friendships(requester_id,addressee_id,status,created_at) VALUES(?,?,'pending',?)").bind(me.id, targetId, now()).run();
    await notify(env, targetId, me.id, "friend_request", me.id);
    return json({ status: "outgoing" }, 201);
  }
  if (method === "POST" && seg.join("/") === "friends/respond") {
    const b = await bodyJson(req), targetId = clean(b.userId, 64);
    const row = await db.prepare("SELECT * FROM friendships WHERE requester_id=? AND addressee_id=? AND status='pending'").bind(targetId, me.id).first();
    if (!row) return err(404, "No pending request from this user");
    if (b.action === "accept") {
      await db.prepare("UPDATE friendships SET status='accepted' WHERE requester_id=? AND addressee_id=?").bind(targetId, me.id).run();
      await notify(env, targetId, me.id, "friend_accept", me.id);
      return json({ status: "friends" });
    }
    await db.prepare("DELETE FROM friendships WHERE requester_id=? AND addressee_id=?").bind(targetId, me.id).run();
    return json({ status: "none" });
  }
  if (method === "DELETE" && seg[0] === "friends" && seg[1]) {
    await db.prepare("DELETE FROM friendships WHERE (requester_id=? AND addressee_id=?) OR (requester_id=? AND addressee_id=?)")
      .bind(me.id, seg[1], seg[1], me.id).run();
    return json({ status: "none" });
  }
  if (method === "POST" && seg[0] === "follow" && seg[1]) {
    if (seg[1] === me.id) return err(400, "You cannot follow yourself");
    const target = await db.prepare("SELECT id FROM users WHERE id=?").bind(seg[1]).first()
      || await ensureAiUserRow(env, seg[1]);
    if (!target) return err(404, "User not found");
    const existing = await db.prepare("SELECT 1 AS x FROM follows WHERE follower_id=? AND followee_id=?").bind(me.id, seg[1]).first();
    if (existing) await db.prepare("DELETE FROM follows WHERE follower_id=? AND followee_id=?").bind(me.id, seg[1]).run();
    else {
      await db.prepare("INSERT INTO follows(follower_id,followee_id,created_at) VALUES(?,?,?)").bind(me.id, seg[1], now()).run();
      await notify(env, seg[1], me.id, "follow", me.id);
    }
    return json({ following: !existing });
  }
  // ---- notifications ----
  if (method === "GET" && seg.join("/") === "notifications") {
    const rows = (await db.prepare(
      `SELECT n.id, n.type, n.entity_id, n.is_read, n.created_at,
              u.id AS uid, u.username, u.display_name, u.avatar_photo_id, u.is_ai, u.avatar_url
       FROM notifications n JOIN users u ON u.id=n.actor_id
       WHERE n.user_id=? ORDER BY n.created_at DESC LIMIT 50`).bind(me.id).all()).results;
    const unread = rows.filter((r) => !r.is_read).length;
    return json({ unread, notifications: rows.map((n) => ({ id: n.id, type: n.type, entityId: n.entity_id,
      isRead: !!n.is_read, createdAt: n.created_at,
      actor: { id: n.uid, username: n.username, displayName: n.display_name, avatarPhotoId: n.avatar_photo_id || null, isAi: !!n.is_ai, avatarUrl: avatarUrlFor(n.username, n.is_ai, n.avatar_url) } })) });
  }
  if (method === "POST" && seg.join("/") === "notifications/read") {
    await db.prepare("UPDATE notifications SET is_read=1 WHERE user_id=? AND is_read=0").bind(me.id).run();
    return json({ ok: true, unread: 0 });
  }
  // ---- messenger (Messenger-style: seen, typing, reactions, reply,
  // unsend, photos, mute/archive/block) ----
  const prefsOf = async (otherId) => {
    const r = await db.prepare("SELECT muted, archived, blocked FROM conversation_prefs WHERE user_id=? AND other_id=?").bind(me.id, otherId).first();
    return { muted: !!(r && r.muted), archived: !!(r && r.archived), blocked: !!(r && r.blocked) };
  };
  const shapeMsg = (m, reactions) => ({
    id: m.id, fromMe: m.sender_id === me.id,
    body: m.unsent_at ? "" : m.body,
    photoId: m.unsent_at ? null : (m.photo_id || null),
    replyTo: m.reply_to_id ? { id: m.reply_to_id, body: m.reply_unsent ? "" : (m.reply_body || ""),
      photoId: m.reply_unsent ? null : (m.reply_photo || null),
      fromMe: m.reply_sender === me.id, unsent: !!m.reply_unsent } : null,
    reactions: (reactions || []).filter((x) => x.message_id === m.id)
      .map((x) => ({ type: x.type, fromMe: x.user_id === me.id })),
    isRead: !!(m.is_read && (!m.read_at || m.read_at <= now())), readAt: (m.read_at && m.read_at <= now()) ? m.read_at : null,
    unsent: !!m.unsent_at, createdAt: m.created_at,
  });
  const MSG_SELECT = `SELECT m.*, r.body AS reply_body, r.photo_id AS reply_photo,
      r.sender_id AS reply_sender, r.unsent_at AS reply_unsent
    FROM messages m LEFT JOIN messages r ON r.id = m.reply_to_id`;
  if (method === "GET" && seg.join("/") === "messages/conversations") {
    const rows = (await db.prepare(
      `SELECT u.id, u.username, u.display_name, u.avatar_photo_id, u.is_ai, u.avatar_url, u.last_seen_at,
         (SELECT body FROM messages m WHERE (m.sender_id=u.id AND m.receiver_id=?) OR (m.sender_id=? AND m.receiver_id=u.id)
          AND m.created_at <= ${now() + 2500} AND NOT ((m.sender_id=? AND COALESCE(m.deleted_by_sender,0)=1) OR (m.receiver_id=? AND COALESCE(m.deleted_by_receiver,0)=1)) ORDER BY m.created_at DESC LIMIT 1) AS last_body,
         (SELECT photo_id FROM messages m WHERE (m.sender_id=u.id AND m.receiver_id=?) OR (m.sender_id=? AND m.receiver_id=u.id)
          AND NOT ((m.sender_id=? AND COALESCE(m.deleted_by_sender,0)=1) OR (m.receiver_id=? AND COALESCE(m.deleted_by_receiver,0)=1)) ORDER BY m.created_at DESC LIMIT 1) AS last_photo,
         (SELECT unsent_at FROM messages m WHERE (m.sender_id=u.id AND m.receiver_id=?) OR (m.sender_id=? AND m.receiver_id=u.id)
          AND NOT ((m.sender_id=? AND COALESCE(m.deleted_by_sender,0)=1) OR (m.receiver_id=? AND COALESCE(m.deleted_by_receiver,0)=1)) ORDER BY m.created_at DESC LIMIT 1) AS last_unsent,
         (SELECT sender_id FROM messages m WHERE (m.sender_id=u.id AND m.receiver_id=?) OR (m.sender_id=? AND m.receiver_id=u.id)
          AND NOT ((m.sender_id=? AND COALESCE(m.deleted_by_sender,0)=1) OR (m.receiver_id=? AND COALESCE(m.deleted_by_receiver,0)=1)) ORDER BY m.created_at DESC LIMIT 1) AS last_sender,
         (SELECT MAX(created_at) FROM messages m WHERE ((m.sender_id=u.id AND m.receiver_id=?) OR (m.sender_id=? AND m.receiver_id=u.id)) AND m.created_at <= ${now() + 2500} AND NOT ((m.sender_id=? AND COALESCE(m.deleted_by_sender,0)=1) OR (m.receiver_id=? AND COALESCE(m.deleted_by_receiver,0)=1))) AS last_at,
         (SELECT COUNT(*) FROM messages m WHERE m.sender_id=u.id AND m.receiver_id=? AND m.is_read=0 AND COALESCE(m.deleted_by_receiver,0)=0 AND m.created_at <= ${now() + 2500}) AS unread,
         (SELECT muted FROM conversation_prefs cp WHERE cp.user_id=? AND cp.other_id=u.id) AS muted,
         (SELECT archived FROM conversation_prefs cp WHERE cp.user_id=? AND cp.other_id=u.id) AS archived,
         (SELECT blocked FROM conversation_prefs cp WHERE cp.user_id=? AND cp.other_id=u.id) AS blocked,
         (SELECT expires_at FROM chat_typing t WHERE t.user_id=u.id AND t.other_id=?) AS typing_until
       FROM users u WHERE u.id != ? AND EXISTS(
         SELECT 1 FROM messages m WHERE ((m.sender_id=u.id AND m.receiver_id=?) OR (m.sender_id=? AND m.receiver_id=u.id)) AND NOT ((m.sender_id=? AND COALESCE(m.deleted_by_sender,0)=1) OR (m.receiver_id=? AND COALESCE(m.deleted_by_receiver,0)=1)))
       ORDER BY last_at DESC LIMIT 100`)
      .bind(...Array(30).fill(me.id)).all()).results;
    return json({ conversations: rows.map((r) => ({ user: { id: r.id, username: r.username, displayName: r.display_name, avatarPhotoId: r.avatar_photo_id || null, isAi: !!r.is_ai, avatarUrl: avatarUrlFor(r.username, r.is_ai, r.avatar_url), online: r.is_ai ? !!(aiPresenceForUsername(r.username) || {}).online : !!(r.last_seen_at && now() - r.last_seen_at < 360000) },
      lastBody: r.last_unsent ? "" : r.last_body, lastPhoto: !!r.last_photo && !r.last_unsent,
      lastUnsent: !!r.last_unsent, lastFromMe: r.last_sender === me.id,
      lastAt: r.last_at, unread: r.unread, muted: !!r.muted, archived: !!r.archived,
      blocked: !!r.blocked, typing: !!(r.typing_until && r.typing_until > now()) })) });
  }
  // Message-level actions: react / unsend / delete (v84 remove:
  // scope "everyone" = unsend own, scope "me" = delete for me only)
  if (method === "POST" && seg[0] === "messages" && (seg[1] === "react" || seg[1] === "unsend" || seg[1] === "delete") && seg[2]) {
    const msg = await db.prepare("SELECT * FROM messages WHERE id=?").bind(seg[2]).first();
    if (!msg || (msg.sender_id !== me.id && msg.receiver_id !== me.id)) return err(404, "Message not found");
    if (seg[1] === "delete") {
      const b = await bodyJson(req), scope = clean(b.scope, 10) || "me";
      if (scope === "everyone") {
        if (msg.sender_id !== me.id) return err(403, "You can only delete your own message for everyone");
        if (!msg.unsent_at)
          await db.prepare("UPDATE messages SET unsent_at=?, body='', photo_id=NULL WHERE id=?").bind(now(), msg.id).run();
        await db.prepare("DELETE FROM message_reactions WHERE message_id=?").bind(msg.id).run();
        return json({ ok: true, id: msg.id, deleted: true, scope });
      }
      const col = msg.sender_id === me.id ? "deleted_by_sender" : "deleted_by_receiver";
      await db.prepare(`UPDATE messages SET ${col}=1 WHERE id=?`).bind(msg.id).run();
      return json({ ok: true, id: msg.id, deleted: true, scope: "me" });
    }
    if (seg[1] === "unsend") {
      if (msg.sender_id !== me.id) return err(403, "You can only unsend your own message");
      if (!msg.unsent_at)
        await db.prepare("UPDATE messages SET unsent_at=?, body='', photo_id=NULL WHERE id=?").bind(now(), msg.id).run();
      await db.prepare("DELETE FROM message_reactions WHERE message_id=?").bind(msg.id).run();
      return json({ ok: true, id: msg.id, unsent: true });
    }
    if (msg.unsent_at) return err(400, "Message was unsent");
    const b = await bodyJson(req), type = clean(b.type, 10);
    if (!REACTION_TYPES.includes(type)) return err(400, "Invalid reaction");
    const existing = await db.prepare("SELECT type FROM message_reactions WHERE message_id=? AND user_id=?").bind(msg.id, me.id).first();
    if (existing && existing.type === type)
      await db.prepare("DELETE FROM message_reactions WHERE message_id=? AND user_id=?").bind(msg.id, me.id).run();
    else
      await db.prepare(`INSERT INTO message_reactions(message_id,user_id,type,created_at) VALUES(?,?,?,?)
        ON CONFLICT(message_id,user_id) DO UPDATE SET type=excluded.type, created_at=excluded.created_at`)
        .bind(msg.id, me.id, type, now()).run();
    const rows = (await db.prepare("SELECT type, user_id FROM message_reactions WHERE message_id=?").bind(msg.id).all()).results;
    return json({ id: msg.id, reactions: rows.map((x) => ({ type: x.type, fromMe: x.user_id === me.id })) });
  }
  if (seg[0] === "messages" && seg[1]) {
    const other = await db.prepare("SELECT * FROM users WHERE id=?").bind(seg[1]).first()
      || await ensureAiUserRow(env, seg[1]);
    if (!other || other.id === me.id) return err(404, "User not found");
    if (method === "POST" && seg[2] === "typing") {
      // v89: only write when expiry actually needs extending.
      const cur = await db.prepare("SELECT expires_at FROM chat_typing WHERE user_id=? AND other_id=?")
        .bind(me.id, other.id).first();
      if (!cur || cur.expires_at < now() + 3000)
        await db.prepare(`INSERT INTO chat_typing(user_id,other_id,expires_at) VALUES(?,?,?)
          ON CONFLICT(user_id,other_id) DO UPDATE SET expires_at=excluded.expires_at`)
          .bind(me.id, other.id, now() + 6000).run();
      return json({ ok: true });
    }
    if (method === "POST" && seg[2] === "prefs") {
      const b = await bodyJson(req), cur = await prefsOf(other.id);
      const next = {
        muted: b.muted === undefined ? cur.muted : !!b.muted,
        archived: b.archived === undefined ? cur.archived : !!b.archived,
        blocked: b.blocked === undefined ? cur.blocked : !!b.blocked,
      };
      await db.prepare(`INSERT INTO conversation_prefs(user_id,other_id,muted,archived,blocked,updated_at) VALUES(?,?,?,?,?,?)
        ON CONFLICT(user_id,other_id) DO UPDATE SET muted=excluded.muted, archived=excluded.archived,
          blocked=excluded.blocked, updated_at=excluded.updated_at`)
        .bind(me.id, other.id, next.muted ? 1 : 0, next.archived ? 1 : 0, next.blocked ? 1 : 0, now()).run();
      return json({ ok: true, prefs: next });
    }
    if (method === "POST" && seg[2] === "delete-chat") {
      // v85 Delete chat: puro conversation sudhu amar side theke
      // remove (v84 delete-for-me flag sob message-e). Onno side-e
      // chat thakei; notun message ashle chat list-e abar ashbe
      // sudhu notun message niye. Archive prefs-o reset, jate
      // deleted chat archived filter-eo na thake.
      const before = await db.prepare(
        `SELECT COUNT(*) AS n FROM messages WHERE ((sender_id=? AND receiver_id=?) OR (sender_id=? AND receiver_id=?))
         AND NOT ((sender_id=? AND COALESCE(deleted_by_sender,0)=1) OR (receiver_id=? AND COALESCE(deleted_by_receiver,0)=1))`)
        .bind(me.id, other.id, other.id, me.id, me.id, me.id).first();
      // v96: ek batch-e sob write — age 4ta alada sequential write
      // chilo, D1 slow/quota-te majhkhane atke chat remove hoto na.
      await db.batch([
        db.prepare("UPDATE messages SET deleted_by_sender=1 WHERE sender_id=? AND receiver_id=?")
          .bind(me.id, other.id),
        db.prepare("UPDATE messages SET deleted_by_receiver=1 WHERE sender_id=? AND receiver_id=?")
          .bind(other.id, me.id),
        db.prepare("UPDATE conversation_prefs SET archived=0, updated_at=? WHERE user_id=? AND other_id=?")
          .bind(now(), me.id, other.id),
        db.prepare("DELETE FROM chat_typing WHERE user_id=? AND other_id=?").bind(me.id, other.id),
      ]);
      return json({ ok: true, deleted: true, scope: "me", count: before ? before.n : 0 });
    }
    if (method === "GET" && !seg[2]) {
      const after = Number(url.searchParams.get("after") || 0);
      const sync = url.searchParams.get("sync") === "1";
      let rows;
      if (sync) { // full latest-200 window so reactions/unsend/seen stay live
        rows = (await db.prepare(
          `SELECT * FROM (${MSG_SELECT} WHERE ((m.sender_id=? AND m.receiver_id=?) OR (m.sender_id=? AND m.receiver_id=?))
           AND m.created_at <= ?
           AND NOT ((m.sender_id=? AND COALESCE(m.deleted_by_sender,0)=1) OR (m.receiver_id=? AND COALESCE(m.deleted_by_receiver,0)=1))
           ORDER BY m.created_at DESC, m.id DESC LIMIT 200) ORDER BY created_at ASC, id ASC`)
          .bind(me.id, other.id, other.id, me.id, now() + 2500, me.id, me.id).all()).results;
      } else {
        rows = (await db.prepare(
          `${MSG_SELECT} WHERE ((m.sender_id=? AND m.receiver_id=?) OR (m.sender_id=? AND m.receiver_id=?)) AND m.created_at > ? AND m.created_at <= ?
           AND NOT ((m.sender_id=? AND COALESCE(m.deleted_by_sender,0)=1) OR (m.receiver_id=? AND COALESCE(m.deleted_by_receiver,0)=1))
           ORDER BY m.created_at ASC LIMIT 200`).bind(me.id, other.id, other.id, me.id, after, now() + 2500, me.id, me.id).all()).results;
      }
      // v97: poll-e write churn bondho — age proti 2.5s poll-e is_read
      // UPDATE cholto (unread na thakleo), D1 write quota/lock kheye
      // message pathano atke dito. Ekhn sudhu sotti unread thakle,
      // tao best-effort timeout-e; baki read gula parallel.
      if (rows.some((m) => m.sender_id === other.id && !m.is_read)) {
        try {
          await withTimeout(db.prepare("UPDATE messages SET is_read=1, read_at=COALESCE(read_at,?) WHERE sender_id=? AND receiver_id=? AND is_read=0")
            .bind(now(), other.id, me.id).run(), 2000);
          for (const m of rows) if (m.sender_id === other.id && !m.is_read) { m.is_read = 1; m.read_at = m.read_at || now(); }
        } catch {}
      }
      const [reactions, typing, blockedMe, myPrefs] = await Promise.all([
        rows.length ? db.prepare(
          `SELECT message_id, type, user_id FROM message_reactions WHERE message_id IN (${rows.map(() => "?").join(",")})`)
          .bind(...rows.map((m) => m.id)).all().then((x) => x.results) : Promise.resolve([]),
        db.prepare("SELECT expires_at FROM chat_typing WHERE user_id=? AND other_id=?").bind(other.id, me.id).first(),
        db.prepare("SELECT blocked FROM conversation_prefs WHERE user_id=? AND other_id=?").bind(other.id, me.id).first(),
        prefsOf(other.id),
      ]);
      return json({ user: publicUser(other), prefs: myPrefs,
        blockedByThem: !!(blockedMe && blockedMe.blocked),
        typing: !!(typing && typing.expires_at > now()),
        messages: rows.map((m) => shapeMsg(m, reactions)) });
    }
    if (method === "POST" && !seg[2]) {
      // v96: 300/hour khub kom chilo — onek AI-r sathe kotha bollei
      // limit-e atke "AI kotha koy na" mone hoto. 3000/hour.
      if (!(await rateLimit(env, `msg:${me.id}`, 3000, 3600, { memory: true }))) return err(429, "Messaging too fast, try later");
      const b = await bodyJson(req), body = clean(b.body, 4000);
      const photoId = clean(b.photoId, 64) || null;
      if (!body && !photoId) return err(400, "Write a message first");
      // v97 idempotency: client retry (D1 slow/timeout) hole eki
      // clientMsgId — duplicate message/reply hobe na, ager tai fire
      // ashbe. Reply id-o deterministic (ai-reply-<msgId>).
      const clientMsgId = /^[A-Za-z0-9-]{8,64}$/.test(clean(b.clientMsgId, 64)) ? clean(b.clientMsgId, 64) : null;
      const id = clientMsgId || uid(), t = now();
      let replyToId = clean(b.replyToId, 64) || null;
      // v97: sob read parallel (age ~10ta sequential D1 op chilo, D1
      // slow hole client 15s timeout-e abort kore dito — message-o
      // jeto na, AI reply-o ashto na, owner: "Reply kore na").
      const [mine, theirs, photoOk, replyTarget, existing, histRows, fr82] = await Promise.all([
        prefsOf(other.id),
        db.prepare("SELECT blocked FROM conversation_prefs WHERE user_id=? AND other_id=?").bind(other.id, me.id).first(),
        photoId ? env.PHOTOS.get(`photo:${photoId}`) : Promise.resolve(true),
        replyToId ? db.prepare("SELECT id, body, photo_id, sender_id, unsent_at FROM messages WHERE id=? AND ((sender_id=? AND receiver_id=?) OR (sender_id=? AND receiver_id=?))")
          .bind(replyToId, me.id, other.id, other.id, me.id).first() : Promise.resolve(null),
        clientMsgId ? db.prepare(`${MSG_SELECT} WHERE m.id=? AND m.sender_id=? AND m.receiver_id=?`)
          .bind(id, me.id, other.id).first() : Promise.resolve(null),
        other.is_ai ? db.prepare(
          `SELECT sender_id, body FROM messages WHERE ((sender_id=? AND receiver_id=?) OR (sender_id=? AND receiver_id=?)) AND id<>? AND unsent_at IS NULL
           AND NOT ((sender_id=? AND COALESCE(deleted_by_sender,0)=1) OR (receiver_id=? AND COALESCE(deleted_by_receiver,0)=1))
           ORDER BY created_at DESC LIMIT 80`).bind(me.id, other.id, other.id, me.id, id, me.id, me.id).all()
          .then((x) => x.results.reverse()) : Promise.resolve([]),
        other.is_ai ? db.prepare(
          "SELECT status FROM friendships WHERE ((requester_id=? AND addressee_id=?) OR (requester_id=? AND addressee_id=?)) AND status='accepted'")
          .bind(me.id, other.id, other.id, me.id).first() : Promise.resolve(null),
      ]);
      if (mine.blocked) return err(403, "You blocked this person. Unblock to message.");
      if (theirs && theirs.blocked) return err(403, "You can't message this person.");
      if (photoId && !photoOk) return err(400, "Photo not found");
      if (replyToId && !replyTarget) replyToId = null;
      if (existing) { // retry: ager message + reply-i fire dao
        const prevReply = other.is_ai
          ? await db.prepare(`${MSG_SELECT} WHERE m.id=?`).bind("ai-reply-" + id).first() : null;
        return json({ message: shapeMsg(existing, []),
          aiReply: prevReply ? shapeMsg(prevReply, []) : null, aiReply2: null,
          aiTypingMs: 0, aiReplyDelayMs: 0, aiSeenMs: 0,
          aiGhosted: !!(other.is_ai && !prevReply), aiBlocked: false }, 201);
      }
      let aiReply = null, aiReply2 = null, aiTypingMs = 0, aiReplyDelayMs = 0, aiSeenMs = 0, aiGhosted = false, aiBlocked = false;
      const stmts = [];
      // Photo-only message-eo AI reply dibe (caption na thakleo).
      const aiInput = body || (photoId ? "chobi pathaisi, dekho" : "");
      if (other.is_ai && aiInput) {
        const history = histRows.map((h) => ({ fromAi: h.sender_id === other.id, body: h.body || "" }));
        // v80 human timing: sobar seen/typing/reply speed alada.
        // v97 instant reply: delay cap 1.5s (v96-e 6s chilo, tar age
        // 42s — owner bar bar "reply kore na"). Human variation,
        // attitude/busy late vab thake, sudhu instant range-e.
        // Gali/emotion/rag/seen/block training ager motoi.
        const hp = aiHumanProfile(other.username);
        const trait80 = aiTraitOf(other, aiPersonaOf(other));
        const mood80 = aiMoodOf(other.username, t, trait80);
        const roll80 = seedHash("timing80:" + other.username + ":" + aiInput + ":" + history.length + ":" + t) % 100;
        const lowValue80 = /^\s*(hm|hmm|accha|ok|okay|ha|hae|tai naki|thanks|dhonnobad|bye|হুম|আচ্ছা|হ্যাঁ|ধন্যবাদ)\s*[.!?]*\s*$/i.test(aiInput) ||
          /^[\p{Emoji}\s]+$/u.test(aiInput.trim());
        const pres80 = aiPresenceForUsername(other.username);
        const speedBase = { fast: 700, normal: 1800, slow: 4500, veryslow: 9000 }[hp.replySpeed];
        let delay80 = speedBase * (0.5 + roll80 / 100);
        if (trait80 === "attitude") delay80 *= 1.4; // ignorance vab: ektu late
        if (trait80 === "arrogant") delay80 *= 1.25;
        if (mood80 === "busy") delay80 *= 1.6;
        if (mood80 === "klanto") delay80 *= 1.35;
        if (pres80 && !pres80.online) delay80 *= 1.4;
        if (!history.length) // prothom kothay ektu druto, tobu sobar alada
          delay80 = Math.min(delay80, { fast: 1400, normal: 2600, slow: 5000, veryslow: 8000 }[hp.replySpeed] * (0.55 + roll80 / 220));
        // Instant range-e scale: fast manush ~0.5s, slow/attitude/busy
        // ~1.5s — sobar delay alada thake, keu 1.5s-er beshi na.
        delay80 = 450 + Math.min(1050, delay80 / 6);
        const userHist80 = history.filter((h) => !h.fromAi).map((h) => h.body || "");
        const lowRe80 = /^\s*(hm|hmm|accha|ok|okay|হুম|আচ্ছা)\s*[.!?]*\s*$/i;
        let lowStreak80 = lowValue80 ? 1 : 0;
        for (let k = userHist80.length - 1; k >= 0 && lowRe80.test(userHist80[k]); k--) lowStreak80++;
        const recentHostile80 = userHist80.slice(-4).some((x) => AI_HOSTILE_RE.test(x.toLowerCase()));
        // v81 ghost khub rare: por por 6+ low-value + kom chance.
        aiGhosted = lowValue80 && lowStreak80 >= 6 && history.length >= 8 &&
          !recentHostile80 && roll80 < 12;
        aiSeenMs = Math.round(delay80 * (trait80 === "attitude"
          ? 0.05 + (seedHash("seen80:" + other.username + ":" + t) % 25) / 100
          : 0.15 + (seedHash("seen80:" + other.username + ":" + t) % 70) / 100));
        if (!aiGhosted) {
          const friendly82 = history.filter((h) => !h.fromAi && !AI_HOSTILE_RE.test((h.body || "").toLowerCase())).length;
          const rel82 = { friend: !!fr82, close: !!fr82 && friendly82 >= 10 };
          const plan80 = aiProfileReplyPlan(other, aiInput, history, me.display_name, rel82);
          if (plan80.action === "seen") { // meye seen kore reply dilo na
            aiGhosted = true;
          } else {
            if (plan80.action === "block") { // sotti block: prefs-e boshe gelo
              aiBlocked = true;
              stmts.push(db.prepare(`INSERT INTO conversation_prefs(user_id,other_id,muted,archived,blocked,updated_at) VALUES(?,?,0,0,1,?)
                ON CONFLICT(user_id,other_id) DO UPDATE SET blocked=1, updated_at=excluded.updated_at`)
                .bind(other.id, me.id, t));
            }
            const replyBody = plan80.body;
            aiTypingMs = Math.round(Math.max(400, Math.min(1150,
              350 + replyBody.length * 6 + (seedHash(replyBody + "|type|" + other.username) % 650))));
            aiReplyDelayMs = Math.round(Math.max(450, Math.min(1500, delay80)));
            aiTypingMs = Math.min(aiTypingMs, aiReplyDelayMs);
            const rid = "ai-reply-" + id, rt = t + aiReplyDelayMs;
            stmts.push(db.prepare("INSERT OR IGNORE INTO messages(id,sender_id,receiver_id,body,is_read,created_at) VALUES(?,?,?,?,0,?)")
              .bind(rid, other.id, me.id, replyBody, rt));
            aiReply = shapeMsg({ id: rid, sender_id: other.id, receiver_id: me.id, body: replyBody,
              photo_id: null, reply_to_id: null, is_read: 0, read_at: null, unsent_at: null, created_at: rt }, []);
            if (plan80.followUp && !AI_HOSTILE_RE.test(aiInput.toLowerCase())) {
              const rid2 = "ai-reply2-" + id, rt2 = rt + 900 + (roll80 * 37) % 900;
              stmts.push(db.prepare("INSERT OR IGNORE INTO messages(id,sender_id,receiver_id,body,is_read,created_at) VALUES(?,?,?,?,0,?)")
                .bind(rid2, other.id, me.id, plan80.followUp, rt2));
              aiReply2 = shapeMsg({ id: rid2, sender_id: other.id, receiver_id: me.id, body: plan80.followUp,
                photo_id: null, reply_to_id: null, is_read: 0, read_at: null, unsent_at: null, created_at: rt2 }, []);
            }
          }
        }
      }
      // v97: user message + AI reply + ancillary sob EK batch write-e
      // (age 4ta sequential write + re-select). Batch timeout hole
      // client eki clientMsgId diye retry kore, INSERT OR IGNORE-e
      // duplicate hoy na. AI seen-o insert-ei boshe (alada UPDATE na).
      const seenAt = other.is_ai ? t + aiSeenMs : null;
      await withTimeout(db.batch([
        db.prepare("INSERT OR IGNORE INTO messages(id,sender_id,receiver_id,body,is_read,read_at,created_at,photo_id,reply_to_id) VALUES(?,?,?,?,?,?,?,?,?)")
          .bind(id, me.id, other.id, body, seenAt ? 1 : 0, seenAt, t, photoId, replyToId),
        ...stmts,
        db.prepare("UPDATE conversation_prefs SET archived=0 WHERE archived=1 AND ((user_id=? AND other_id=?) OR (user_id=? AND other_id=?))")
          .bind(me.id, other.id, other.id, me.id),
        db.prepare("DELETE FROM chat_typing WHERE user_id=? AND other_id=?").bind(me.id, other.id),
      ]), 8000);
      const row = { id, sender_id: me.id, receiver_id: other.id, body, photo_id: photoId,
        reply_to_id: replyToId, reply_body: replyTarget ? replyTarget.body : null,
        reply_photo: replyTarget ? replyTarget.photo_id : null,
        reply_sender: replyTarget ? replyTarget.sender_id : null,
        reply_unsent: replyTarget ? replyTarget.unsent_at : null,
        is_read: seenAt ? 1 : 0, read_at: seenAt, unsent_at: null, created_at: t };
      return json({ message: shapeMsg(row, []), aiReply, aiReply2, aiTypingMs, aiReplyDelayMs, aiSeenMs, aiGhosted, aiBlocked }, 201);
    }
  }

  if (method === "GET" && seg[0] === "vstream" && seg[1] && seg[2] === "meta") {
    const row = await db.prepare("SELECT video_parts, video_size, video_part_size, embed_url FROM reels WHERE id=?").bind(seg[1]).first();
    if (!row || !row.video_parts) return err(404, "Video not found");
    let parts = []; try { parts = JSON.parse(row.video_parts); } catch {}
    return json({ parts, size: row.video_size || 0, partSize: row.video_part_size || 80 * 1024 * 1024 });
  }
  // ---- reels: ONE global pool for everyone (guest + every account see
  // the same videos; only likedByMe is per-user). Admin adds/removes. ----
  if (method === "GET" && seg.join("/") === "reels") {
    if (!directCatalogDone) { try { await ensureDirectReelCatalog(env); } catch {} }
    if (!me && !(await rateLimit(env, `pubreels:${clientIp(req)}`, 600, 3600, { memory: true })))
      return err(429, "Too many requests, try later");
    const limit = Math.min(50, Math.max(1, parseInt(url.searchParams.get("limit") || "20", 10) || 20));
    const cursor = url.searchParams.get("cursor") || "";
    const seed = (url.searchParams.get("seed") || "").slice(0, 64);
    if (seed) {
      // Shuffled session order: cursor = o:{offset}:{snapshotCreatedAt}.
      // Snapshot freezes the list at first page so reels added mid-session
      // join on next refresh instead of shifting pages (no repeats/skips).
      let offset = 0, snapshot = null;
      const m = cursor.match(/^o:(\d+)(?::(\d+))?$/);
      if (m) { offset = Number(m[1]) || 0; snapshot = m[2] ? Number(m[2]) : null; }
      const idRows = (await db.prepare(
        `SELECT id, created_at FROM reels WHERE ${REEL_VISIBLE_SQL} ${snapshot ? "AND created_at <= ?" : ""}
         ORDER BY created_at DESC, id DESC LIMIT 5000`)
        .bind(...(snapshot ? [snapshot] : [])).all()).results;
      if (!snapshot) snapshot = idRows.length ? idRows[0].created_at : Date.now();
      const order = shuffledIds(idRows.map((x) => x.id), seed);
      // Deep-link from Home shelf: tapped reel first, shuffled rest after.
      const startId = (url.searchParams.get("start") || "").slice(0, 64);
      const si = startId ? order.indexOf(startId) : -1;
      if (si > 0) { order.splice(si, 1); order.unshift(startId); }
      const pageIds = order.slice(offset, offset + limit);
      let page = [];
      if (pageIds.length) {
        const rows = (await db.prepare(
          `${REEL_SELECT} WHERE r.id IN (${pageIds.map(() => "?").join(",")})`)
          .bind(me ? me.id : "", ...pageIds).all()).results;
        const byId = new Map(rows.map((x) => [x.id, x]));
        page = pageIds.map((id) => byId.get(id)).filter(Boolean);
      }
      const nextOffset = offset + limit;
      const totalRow = await db.prepare(`SELECT COUNT(*) AS n FROM reels WHERE ${REEL_VISIBLE_SQL}`).first();
      return json({ reels: page.map(shapeReel), total: totalRow ? totalRow.n : order.length,
        nextCursor: nextOffset < order.length ? `o:${nextOffset}:${snapshot}` : null });
    }
    let rows;
    if (cursor.includes("_")) {
      const [ct, cid] = cursor.split(/_(.+)/);
      rows = (await db.prepare(`${REEL_SELECT} WHERE r.${REEL_VISIBLE_SQL} AND (r.created_at < ? OR (r.created_at = ? AND r.id < ?))
        ORDER BY r.created_at DESC, r.id DESC LIMIT ?`).bind(me ? me.id : "", Number(ct), Number(ct), cid, limit + 1).all()).results;
    } else {
      rows = (await db.prepare(`${REEL_SELECT} WHERE r.${REEL_VISIBLE_SQL} ORDER BY r.created_at DESC, r.id DESC LIMIT ?`).bind(me ? me.id : "", limit + 1).all()).results;
    }
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const totalRow = await db.prepare(`SELECT COUNT(*) AS n FROM reels WHERE ${REEL_VISIBLE_SQL}`).first();
    return json({ reels: page.map(shapeReel), total: totalRow ? totalRow.n : page.length,
      nextCursor: rows.length > limit && last ? `${last.created_at}_${last.id}` : null });
  }

  if (method === "POST" && (seg.join("/") === "reels/upload" || seg.join("/") === "reels/upload/register" || seg.join("/") === "reels/upload/part" || seg.join("/") === "reels/upload/complete")) {
    // Member video upload, ZERO our-storage and ZERO database space for
    // bytes: the file streams browser -> Worker -> external host without
    // ever being buffered whole (no formData()/arrayBuffer() of the file),
    // and D1 stores ONLY one tiny row (host URL + caption + creator text).
    // No bytes, no base64, no thumbnail in D1 or KV.
    const MAX_VIDEO = 95 * 1024 * 1024; // Cloudflare free request-body ceiling ~100MB
    const MAX_TOTAL = 600 * 1024 * 1024;
    const saveUploadedReel = async (hostUrl, caption, uploadKey) => {
      if (uploadKey) {
        const dup = await db.prepare(`${REEL_SELECT} WHERE r.upload_key = ? AND r.created_by = ?`)
          .bind(me.id, uploadKey, me.id).first();
        if (dup) return json({ reel: shapeReel(dup), duplicate: true }, 200);
      }
      const id = uid(), t = now();
      const profileUrl = `${url.origin}/#/profile/${encodeURIComponent(me.username)}`;
      const avatarUrl = me.avatar_photo_id ? `${url.origin}/api/photo/${me.avatar_photo_id}` : null;
      await db.prepare(`INSERT INTO reels(id,embed_url,provider,creator_name,creator_profile_url,creator_avatar_url,caption,created_by,created_at,upload_key)
        VALUES(?,?,?,?,?,?,?,?,?,?)`)
        .bind(id, hostUrl, "direct", me.display_name || me.username, profileUrl, avatarUrl, caption, me.id, t, uploadKey || null).run();
      const row = await db.prepare(`${REEL_SELECT} WHERE r.id = ?`).bind(me.id, id).first();
      return json({ reel: shapeReel(row) }, 201);
    };
    // Register path: browser already holds a host URL (future direct-upload
    // hosts / retry after response loss). Strict host allowlist only.
    if (seg.join("/") === "reels/upload/complete") {
      const b = await bodyJson(req);
      const caption = clean(b.caption, 500);
      const uploadKey = /^[A-Za-z0-9-]{8,64}$/.test(String(b.uploadId || "")) ? String(b.uploadId) : "";
      const parts = Array.isArray(b.parts) ? b.parts.map((u) => clean(u, 300)) : [];
      const size = Number(b.size || 0);
      const partOk = (u) => /^https:\/\/(files\.catbox\.moe|pomf2\.lain\.la\/f|u\.pone\.rs)\/[A-Za-z0-9._-]+\.(mp4|webm)$/.test(u);
      const partSize = Number(b.partSize || 80 * 1024 * 1024);
      if (parts.length < 2 || parts.length > 24 || !parts.every(partOk) ||
          !(size > partSize) || size > MAX_TOTAL ||
          partSize < 5 * 1024 * 1024 || partSize > MAX_VIDEO ||
          (b.partSize && parts.length !== Math.ceil(size / partSize)))
        return err(400, "Invalid video parts.");
      if (!(await rateLimit(env, `reelupload:${me.id}`, 300, 3600, { memory: true })))
        return err(429, "Upload limit reached. Try later.");
      if (uploadKey) {
        const dup = await db.prepare(`${REEL_SELECT} WHERE r.upload_key = ? AND r.created_by = ?`)
          .bind(me.id, uploadKey, me.id).first();
        if (dup) return json({ reel: shapeReel(dup), duplicate: true }, 200);
      }
      const id = uid(), t = now();
      const profileUrl = `${url.origin}/#/profile/${encodeURIComponent(me.username)}`;
      const avatarUrl = me.avatar_photo_id ? `${url.origin}/api/photo/${me.avatar_photo_id}` : null;
      await db.prepare(`INSERT INTO reels(id,embed_url,provider,creator_name,creator_profile_url,creator_avatar_url,caption,created_by,created_at,upload_key,video_parts,video_size,video_part_size)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(id, parts[0], "direct", me.display_name || me.username, profileUrl, avatarUrl, caption, me.id, t, uploadKey || null, JSON.stringify(parts), size, partSize).run();
      const row = await db.prepare(`${REEL_SELECT} WHERE r.id = ?`).bind(me.id, id).first();
      return json({ reel: shapeReel(row) }, 201);
    }
    if (seg.join("/") === "reels/upload/register") {
      const b = await bodyJson(req);
      const hostUrl = clean(b.url, 300), caption = clean(b.caption, 500);
      const uploadKey = /^[A-Za-z0-9-]{8,64}$/.test(String(b.uploadId || "")) ? String(b.uploadId) : "";
      if (!/^https:\/\/(files\.catbox\.moe|pomf2\.lain\.la\/f|u\.pone\.rs)\/[A-Za-z0-9._-]+\.(mp4|webm)$/.test(hostUrl))
        return err(400, "That video link is not from the supported upload host.");
      if (!(await rateLimit(env, `reelupload:${me.id}`, 300, 3600, { memory: true })))
        return err(429, "Upload limit reached. Try later.");
    return saveUploadedReel(hostUrl, caption, uploadKey);
    }
    const uploadKey = /^[A-Za-z0-9-]{8,64}$/.test(req.headers.get("x-upload-id") || "")
      ? req.headers.get("x-upload-id") : "";
    if (uploadKey) { // auto-retry safety: never duplicate a saved reel
      const dup = await db.prepare(`${REEL_SELECT} WHERE r.upload_key = ? AND r.created_by = ?`)
        .bind(me.id, uploadKey, me.id).first();
      if (dup) { try { await req.body?.cancel(); } catch {} return json({ reel: shapeReel(dup), duplicate: true }, 200); }
    }
    if (!(await rateLimit(env, `reelupload:${me.id}`, 300, 3600, { memory: true })))
      return err(429, "Upload limit reached. Try later.");
    const declared = Number(req.headers.get("content-length") || 0);
    if (!declared) return err(411, "Upload size missing. Please try again.");
    if (declared > MAX_VIDEO)
      return err(413, "Video part is too large. Maximum 600MB total — please compress or trim it.");
    let fileName = "video.mp4", caption = "";
    try { fileName = decodeURIComponent(req.headers.get("x-file-name") || "video.mp4"); } catch {}
    try { caption = clean(decodeURIComponent(req.headers.get("x-caption") || ""), 500); } catch {}
    const ext = fileName.toLowerCase().endsWith(".webm") ? "webm"
      : fileName.toLowerCase().endsWith(".mp4") ? "mp4" : "";
    const mimeOk = ["video/mp4", "video/webm", "application/octet-stream", ""]
      .includes(String(req.headers.get("content-type") || "").split(";")[0].trim().toLowerCase());
    if (!ext || !mimeOk)
      return err(400, "Only MP4 or WebM videos can be uploaded. MOV and other formats may not play — convert to MP4 first.");
    if (!req.body) return err(400, "Choose a video file first.");
    // Multi-host fallback (client re-sends file per attempt, same upload-id):
    // pone = permanent direct 1GB (6MB live-verified 2026-12-19, range OK);
    // lain = indefinite direct (6MB verified); catbox = permanent but 520s.
    // Excluded: uguu 3h, litterbox 72h, qu.ax referer-gated, 0x0 disabled,
    // fileditch hotlink paid, IPFS/Archive/PeerTube need account/key.
    const HOSTS = {
      catbox: { url: "https://catbox.moe/user/api.php", fields: [["reqtype", "fileupload"]],
        fileField: "fileToUpload",
        parse: (t) => (/^https:\/\/files\.catbox\.moe\/[A-Za-z0-9._-]+\.(mp4|webm)$/.test(t) ? t : "") },
      pone: { url: "https://pone.rs/upload.php", fields: [], fileField: "files[]",
        parse: (t) => { try { const u = JSON.parse(t)?.files?.[0]?.url || "";
          return /^https:\/\/u\.pone\.rs\/[A-Za-z0-9._-]+\.(mp4|webm)$/.test(u) ? u : ""; } catch { return ""; } } },
      lain: { url: "https://pomf.lain.la/upload.php", fields: [], fileField: "files[]",
        parse: (t) => { try { const u = JSON.parse(t)?.files?.[0]?.url || "";
          return /^https:\/\/pomf2\.lain\.la\/f\/[A-Za-z0-9._-]+\.(mp4|webm)$/.test(u) ? u : ""; } catch { return ""; } } },
    };
    const host = HOSTS[String(req.headers.get("x-upload-host") || "pone").toLowerCase()] || HOSTS.pone;
    // Peek only the first bytes for the magic check, then stream the rest.
    const reader = req.body.getReader();
    const headChunks = []; let headLen = 0;
    try {
      while (headLen < 12) {
        const { done, value } = await reader.read();
        if (done) break;
        headChunks.push(value); headLen += value.length;
      }
    } catch { return err(400, "Upload interrupted while reading the video. Please try again."); }
    const head = new Uint8Array(Math.min(12, headLen));
    { let o = 0; for (const c of headChunks) { const take = Math.min(c.length, 12 - o); head.set(c.subarray(0, take), o); o += take; if (o >= 12) break; } }
    const isPart = seg.join("/") === "reels/upload/part";
    const partIndex = Number(req.headers.get("x-part-index") || 0);
    const isWebm = head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
    const isMp4 = head.length >= 8 && String.fromCharCode(...head.slice(4, 8)) === "ftyp";
    if ((!isPart || partIndex === 0) && ((ext === "webm" && !isWebm) || (ext === "mp4" && !isMp4))) {
      try { await reader.cancel(); } catch {}
      return err(400, "That file does not look like a real MP4/WebM video.");
    }
    // Hand-built multipart stream: prefix + file chunks + suffix.
    // Nothing is buffered beyond the small head peek above.
    const boundary = `----dnjbook${uid().replace(/-/g, "")}`;
    const enc = new TextEncoder();
    const prefix = enc.encode(
      host.fields.map(([k, v]) =>
        `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join("") +
      `--${boundary}\r\nContent-Disposition: form-data; name="${host.fileField}"; filename="dnjbook-${uid()}.${ext}"\r\n` +
      `Content-Type: ${ext === "webm" ? "video/webm" : "video/mp4"}\r\n\r\n`);
    const suffix = enc.encode(`\r\n--${boundary}--\r\n`);
    let stage = 0, sent = 0;
    const stream = new ReadableStream({
      async pull(ctrl) {
        try {
          if (stage === 0) { stage = 1; ctrl.enqueue(prefix); return; }
          if (stage === 1) {
            stage = 2;
            for (const c of headChunks) { sent += c.length; ctrl.enqueue(c); }
            return;
          }
          if (stage === 2) {
            const { done, value } = await reader.read();
            if (done) { stage = 3; ctrl.enqueue(suffix); return; }
            sent += value.length;
            if (sent > MAX_VIDEO) { try { await reader.cancel(); } catch {} ctrl.error(new Error("too large")); return; }
            ctrl.enqueue(value); return;
          }
          ctrl.close();
        } catch (e) { ctrl.error(e); }
      },
      async cancel() { try { await reader.cancel(); } catch {} },
    });
    const fn = (env && env.__fetch) || globalThis.fetch;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 600000);
    let hostUrl = "", hostStage = "connecting to video host";
    try {
      const init = { method: "POST", body: stream, signal: ctrl.signal,
        headers: { "content-type": `multipart/form-data; boundary=${boundary}`,
          "content-length": String(prefix.length + declared + suffix.length) } };
      let res;
      try { res = await fn(host.url, { ...init, duplex: "half" }); }
      catch (e) {
        if (e && /duplex/i.test(String(e.message || e)))
          res = await fn(host.url, init);
        else throw e;
      }
      hostStage = "waiting for video host reply";
      const text = (await res.text()).trim();
      if (res.ok) hostUrl = host.parse(text); if (!hostUrl) hostStage = `video host replied ${res.status}`;
    } catch (e) {
      hostStage = ctrl.signal.aborted ? "video host timed out" : `connection to video host failed`;
    } finally { clearTimeout(timer); }
    if (!hostUrl)
      return err(502, `Upload failed at stage: ${hostStage}. Your video was not saved — please try again.`);
    if (isPart) return json({ url: hostUrl, part: partIndex }, 201);
    return saveUploadedReel(hostUrl, caption, uploadKey);
  }
  if (method === "POST" && seg.join("/") === "reels/bulk") {
    if (!me.is_admin) return err(403, "Admin only");
    if (!(await rateLimit(env, `reelbulk:${me.id}`, 10000, 3600, { memory: true }))) return err(429, "Adding too fast, try later");
    const b = await bodyJson(req);
    const items = Array.isArray(b.items) ? b.items : null;
    if (!items || !items.length) return err(400, "Paste at least one video link");
    if (items.length > 200) return err(400, "Bulk add supports up to 200 reels at a time. Split the list and add the rest next.");
    // Validate + normalize every line first; nothing is stored for bad lines.
    const failed = [], valid = [], seen = new Set();
    let skippedDuplicates = 0;
    const resolved = [];
    for (let i = 0; i < items.length; i += 8)
      resolved.push(...await Promise.all(items.slice(i, i + 8).map((item) => resolveReelItem(env, item || {}))));
    items.forEach((item, i) => {
      const url = clean(item && item.url, 1000);
      const v = resolved[i];
      if (v.error) { failed.push({ url, error: v.error }); return; }
      if (seen.has(v.norm.embedUrl)) { skippedDuplicates++; return; }
      seen.add(v.norm.embedUrl);
      valid.push(v);
    });
    // Skip anything already in the library (chunked: D1 bind limit).
    const existing = new Set();
    const urls = valid.map((v) => v.norm.embedUrl);
    for (let i = 0; i < urls.length; i += 50) {
      const chunk = urls.slice(i, i + 50);
      const rows = (await db.prepare(
        `SELECT embed_url FROM reels WHERE embed_url IN (${chunk.map(() => "?").join(",")})`)
        .bind(...chunk).all()).results;
      for (const row of rows) existing.add(row.embed_url);
    }
    const fresh = valid.filter((v) => !existing.has(v.norm.embedUrl));
    skippedDuplicates += valid.length - fresh.length;
    // Insert text rows only (zero video/thumbnail storage), in D1 batches.
    // created_at steps down so the pasted order is preserved in the feed.
    const t = now();
    for (let i = 0; i < fresh.length; i += 50) {
      await db.batch(fresh.slice(i, i + 50).map((v, j) =>
        db.prepare(REEL_INSERT).bind(uid(), v.norm.embedUrl, v.norm.provider, v.creatorName,
          v.profileUrl, v.avatarUrl, v.caption, me.id, t - (i + j))));
    }
    return json({ added: fresh.length, skippedDuplicates, failed }, fresh.length ? 201 : 200);
  }
  if (method === "POST" && seg.join("/") === "reels/repair") {
    if (!me.is_admin) return err(403, "Admin only");
    if (!(await rateLimit(env, `reelrepair:${me.id}`, 100, 3600, { memory: true }))) return err(429, "Refreshing too often, try later");
    // v117 refresh: purano stock/branded row delete, Bangla catalog
    // missing thakle abar insert. Idempotent; user upload untouched.
    const out = await ensureDirectReelCatalog(env, { force: true });
    const totalRow = await db.prepare(`SELECT COUNT(*) AS n FROM reels WHERE ${REEL_VISIBLE_SQL}`).first();
    return json({ removed: out.removed, catalog: out.catalog, total: totalRow ? totalRow.n : 0 });
  }
  if (method === "POST" && seg.join("/") === "reels/preview") {
    if (!me.is_admin) return err(403, "Admin only");
    const b = await bodyJson(req);
    const v = await resolveReelItem(env, b);
    if (v.error) return err(400, v.error);
    return json({ embedUrl: v.norm.embedUrl, kind: v.norm.provider === "file" ? "video" : "embed",
      creatorName: cleanReelText(v.creatorName, "Creator"),
      caption: cleanReelText(v.caption), thumbnailUrl: v.thumbnailUrl });
  }
  if (method === "POST" && seg.join("/") === "reels") {
    if (!me.is_admin) return err(403, "Admin only");
    if (!(await rateLimit(env, `reel:${me.id}`, 100000, 3600, { memory: true }))) return err(429, "Adding too fast, try later");
    const b = await bodyJson(req);
    const v = await resolveReelItem(env, b);
    if (v.error) return err(400, v.error);
    const id = uid(), t = now();
    await db.prepare(REEL_INSERT)
      .bind(id, v.norm.embedUrl, v.norm.provider, v.creatorName, v.profileUrl, v.avatarUrl, v.caption, me.id, t).run();
    const row = await db.prepare(`${REEL_SELECT} WHERE r.id = ?`).bind(me.id, id).first();
    return json({ reel: shapeReel(row) }, 201);
  }
  if (seg[0] === "reels" && seg[1]) {
    const reel = await db.prepare("SELECT * FROM reels WHERE id=?").bind(seg[1]).first();
    if (!reel) return err(404, "Reel not found");
    if (!["file", "direct", "peertube", "archive", "youtube"].includes(reel.provider) &&
        !(method === "DELETE" && seg.length === 2 && me && me.is_admin))
      return err(404, "Reel not found");
    if (method === "DELETE" && seg.length === 2) {
      if (!me.is_admin) return err(403, "Admin only");
      await db.prepare("DELETE FROM reels WHERE id=?").bind(reel.id).run();
      return json({ ok: true });
    }
    if (method === "PATCH" && seg[2] === "caption") {
      if (reel.created_by !== me.id && !me.is_admin) return err(403, "Only the uploader can edit this caption");
      const b = await bodyJson(req), caption = clean(b.caption, 500);
      await db.prepare("UPDATE reels SET caption=? WHERE id=?").bind(caption, reel.id).run();
      const row = await db.prepare(`${REEL_SELECT} WHERE r.id = ?`).bind(me.id, reel.id).first();
      return json({ reel: shapeReel(row) });
    }
    if (method === "POST" && seg[2] === "view") {
      // v89: same viewer+reel within 10min counts once (no repeat write).
      const viewKey = (me ? me.id : clientIp(req)) + ":" + reel.id;
      const lastView = reelViewMem.get(viewKey) || 0;
      if (now() - lastView > 600000) {
        if (reelViewMem.size > 5000) reelViewMem.clear();
        reelViewMem.set(viewKey, now());
        await db.prepare("UPDATE reels SET views = COALESCE(views, 0) + 1 WHERE id=?").bind(reel.id).run();
      }
      const n = await db.prepare("SELECT COALESCE(views, 0) AS n FROM reels WHERE id=?").bind(reel.id).first();
      return json({ viewCount: n.n });
    }
    if (method === "POST" && seg[2] === "like") {
      const existing = await db.prepare("SELECT 1 AS x FROM reel_likes WHERE reel_id=? AND user_id=?").bind(reel.id, me.id).first();
      if (existing) await db.prepare("DELETE FROM reel_likes WHERE reel_id=? AND user_id=?").bind(reel.id, me.id).run();
      else await db.prepare("INSERT INTO reel_likes(reel_id,user_id,created_at) VALUES(?,?,?)").bind(reel.id, me.id, now()).run();
      const n = await db.prepare("SELECT COUNT(*) AS n FROM reel_likes WHERE reel_id=?").bind(reel.id).first();
      return json({ liked: !existing, likeCount: n.n });
    }
    if (method === "GET" && seg[2] === "comments") {
      const rows = (await db.prepare(
        `SELECT c.id, c.body, c.created_at, u.id AS uid, u.username, u.display_name, u.avatar_photo_id, u.is_ai, u.avatar_url
         FROM reel_comments c JOIN users u ON u.id=c.user_id WHERE c.reel_id=? ORDER BY c.created_at ASC LIMIT 200`)
        .bind(reel.id).all()).results;
      return json({ comments: rows.map((c) => ({ id: c.id, body: c.body, createdAt: c.created_at,
        author: { id: c.uid, username: c.username, displayName: c.display_name, avatarPhotoId: c.avatar_photo_id || null, isAi: !!c.is_ai, avatarUrl: avatarUrlFor(c.username, c.is_ai, c.avatar_url) } })) });
    }
    if (method === "POST" && seg[2] === "comments") {
      if (!(await rateLimit(env, `reelcomment:${me.id}`, 60, 3600, { memory: true }))) return err(429, "Commenting too fast, try later");
      const b = await bodyJson(req), body = clean(b.body, 2000);
      if (!body) return err(400, "Write a comment first");
      const id = uid(), t = now();
      await db.prepare("INSERT INTO reel_comments(id,reel_id,user_id,body,created_at) VALUES(?,?,?,?,?)").bind(id, reel.id, me.id, body, t).run();
      return json({ comment: { id, body, createdAt: t, author: { id: me.id, username: me.username, displayName: me.display_name, avatarPhotoId: me.avatar_photo_id || null } } }, 201);
    }
  }
  // ---- admin ----
  if (seg[0] === "admin") {
    if (!me.is_admin) return err(403, "Admin only");
    if (method === "GET" && seg[1] === "users") {
      const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get("limit") || "100", 10) || 100));
      const offset = Math.max(0, parseInt(url.searchParams.get("offset") || "0", 10) || 0);
      const rows = (await db.prepare(
        "SELECT * FROM users ORDER BY COALESCE(is_ai,0) ASC, created_at ASC LIMIT ? OFFSET ?")
        .bind(limit, offset).all()).results;
      const counts = await db.prepare(
        "SELECT SUM(CASE WHEN COALESCE(is_ai,0)=0 THEN 1 ELSE 0 END) AS real, SUM(CASE WHEN is_ai=1 THEN 1 ELSE 0 END) AS ai FROM users").first();
      return json({ users: rows.map((u) => ({ ...publicUser(u), email: u.email })),
        total: (counts.real || 0) + (counts.ai || 0), realTotal: counts.real || 0, aiTotal: counts.ai || 0, limit, offset });
    }
    if (method === "GET" && seg[1] === "posts") {
      const rows = (await db.prepare(`${POST_SELECT} ORDER BY p.created_at DESC LIMIT 100`).bind(me.id).all()).results;
      return json({ posts: rows.map(shapePost) });
    }
    if (method === "DELETE" && seg[1] === "users" && seg[2]) {
      if (seg[2] === me.id) return err(400, "You cannot delete yourself");
      const victim = await db.prepare("SELECT is_ai FROM users WHERE id=?").bind(seg[2]).first();
      if (victim && victim.is_ai) return err(400, "AI profiles cannot be deleted");
      await db.prepare("DELETE FROM users WHERE id=?").bind(seg[2]).run();
      return json({ ok: true });
    }
    if (method === "DELETE" && seg[1] === "posts" && seg[2]) {
      const post = await db.prepare("SELECT photo_id FROM posts WHERE id=?").bind(seg[2]).first();
      await db.prepare("DELETE FROM posts WHERE id=?").bind(seg[2]).run();
      if (post && post.photo_id) await env.PHOTOS.delete(`photo:${post.photo_id}`);
      return json({ ok: true });
    }
  }
  return err(404, "Not found");
}
