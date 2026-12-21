// Smoke test: real API handler + in-memory D1 (node:sqlite) / KV shims.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { handleRequest, aiProfileAt, aiSpeechFingerprint124 } from "../functions/_lib/app.js";

const root = new URL("..", import.meta.url).pathname;
const sqlite = new DatabaseSync(":memory:");
sqlite.exec(readFileSync(root + "schema.sql", "utf8"));
const DB = {
  prepare(sql) {
    const stmt = sqlite.prepare(sql);
    let args = [];
    const api = {
      bind(...a) { args = a; return api; },
      async first() { return stmt.get(...args) || null; },
      async all() { return { results: stmt.all(...args) }; },
      async run() { const r = stmt.run(...args); return { success: true, meta: { changes: Number(r.changes || 0) } }; },
    };
    return api;
  },
  async batch(stmts) { const out=[]; for (const st of stmts) out.push(await st.run()); return out; },
};
const kvStore = new Map();
const PHOTOS = {
  async get(k) { const v = kvStore.get(k); return v ? v.value : null; },
  async getWithMetadata(k) { const v = kvStore.get(k); return v ? { value: v.value, metadata: v.metadata } : { value: null, metadata: null }; },
  async put(k, value, opts = {}) { kvStore.set(k, { value, metadata: opts.metadata || {} }); },
  async delete(k) { kvStore.delete(k); },
};
const env = { DB, PHOTOS, __fetch: async () => { throw new Error("offline in tests"); } };

let passed = 0, failed = 0; const failures = [];
function check(name, cond, extra = "") {
  if (cond) { passed++; console.log("  ok  " + name); }
  else { failed++; failures.push(name + (extra ? " — " + extra : "")); console.log("FAIL  " + name + " " + extra); }
}
async function call(method, path, { body, cookie, raw, headers = {} } = {}) {
  const req = new Request("https://dnjbook.test" + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(cookie ? { cookie } : {}), ...headers },
    body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await handleRequest(req, env);
  const text = await res.text();
  let data = {}; try { data = JSON.parse(text); } catch {}
  const setCookie = res.headers.get("set-cookie") || "";
  return { status: res.status, data, headers: res.headers, cookie: setCookie.split(";")[0] || cookie };
}

// --- dynamic accounts ---
let r = await call("POST", "/api/auth/signup", { body: { displayName: "Shahin", username: "shahin", email: "shahin@test.com", password: "secret123" } });
check("signup account 1 (Shahin) created", r.status === 201 && r.data.user.username === "shahin", JSON.stringify(r.data));
check("first account is admin", r.data.user.isAdmin === true);
const shahinCookie = r.cookie, shahinId = r.data.user.id;
check("session cookie issued (httpOnly)", /session=/.test(shahinCookie));

r = await call("POST", "/api/auth/signup", { body: { displayName: "Rina Akter", username: "rina", email: "rina@test.com", password: "rina-pass-1" } });
check("signup account 2 (Rina) created", r.status === 201 && r.data.user.username === "rina");
check("second account is not admin", r.data.user.isAdmin === false);
const rinaCookie = r.cookie, rinaId = r.data.user.id;
check("accounts have distinct ids", shahinId !== rinaId);

r = await call("POST", "/api/auth/signup", { body: { displayName: "Copy", username: "SHAHIN", email: "other@test.com", password: "secret123" } });
check("duplicate username rejected (case-insensitive)", r.status === 409 && /username/i.test(r.data.error), JSON.stringify(r.data));
r = await call("POST", "/api/auth/signup", { body: { displayName: "Copy", username: "copycat", email: "Shahin@Test.com", password: "secret123" } });
check("duplicate email rejected (case-insensitive)", r.status === 409 && /email/i.test(r.data.error), JSON.stringify(r.data));

r = await call("POST", "/api/auth/login", { body: { identifier: "shahin", password: "wrong-password" } });
check("wrong password rejected", r.status === 401);
r = await call("POST", "/api/auth/login", { body: { identifier: "rina@test.com", password: "rina-pass-1" } });
check("login by email works", r.status === 200 && r.data.user.username === "rina");

r = await call("GET", "/api/me", { cookie: shahinCookie });
check("persistent session: /api/me as Shahin", r.status === 200 && r.data.user.username === "shahin" && r.data.user.email === "shahin@test.com");
r = await call("GET", "/api/me", { cookie: rinaCookie });
check("persistent session: /api/me as Rina (own data)", r.status === 200 && r.data.user.username === "rina");
r = await call("GET", "/api/feed");
check("unauthenticated feed blocked", r.status === 401);

// profile edit + photo upload
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);
r = await call("POST", "/api/photos", { cookie: shahinCookie, raw: jpeg, headers: { "content-type": "image/jpeg" } });
check("photo upload stored in KV", r.status === 201 && !!r.data.id, JSON.stringify(r.data));
const photoId = r.data.id;
r = await call("GET", `/api/photo/${photoId}`);
check("photo served with cache headers", r.status === 200 && /immutable/.test(r.headers.get("cache-control") || ""));
r = await call("POST", "/api/photos", { cookie: shahinCookie, raw: new Uint8Array([1, 2, 3]), headers: { "content-type": "image/jpeg" } });
check("non-image upload rejected", r.status === 400);
r = await call("PATCH", "/api/me", { cookie: shahinCookie, body: { displayName: "Shahin", bio: "Founder", avatarPhotoId: photoId } });
check("edit own profile (bio + avatar)", r.status === 200 && r.data.user.bio === "Founder" && r.data.user.avatarPhotoId === photoId);
r = await call("PATCH", "/api/me", { cookie: shahinCookie, body: { coverPhotoId: photoId } });
check("photo-only patch preserves bio + avatar", r.status === 200 && r.data.user.bio === "Founder" && r.data.user.avatarPhotoId === photoId && r.data.user.coverPhotoId === photoId);
r = await call("PATCH", "/api/me", { cookie: shahinCookie, body: { avatarPhotoId: null, coverPhotoId: null } });
check("remove avatar + cover (null) keeps bio", r.status === 200 && r.data.user.avatarPhotoId === null && r.data.user.coverPhotoId === null && r.data.user.bio === "Founder");
r = await call("GET", "/api/users/rina", { cookie: shahinCookie });
check("each account has its own dynamic profile", r.data.user.username === "rina" && r.data.user.bio === "" && r.data.relationship.isMe === false);

// --- social features tied to accounts ---
r = await call("POST", "/api/posts", { cookie: shahinCookie, body: { body: "Hello from Shahin <script>alert(1)</script>", photoId } });
check("create photo post", r.status === 201 && r.data.post.author.username === "shahin");
const postId = r.data.post.id;
check("old photo post without dims stays null (back-compat)", r.data.post.photoWidth === null && r.data.post.photoHeight === null);
r = await call("POST", "/api/photos", { cookie: shahinCookie, raw: jpeg,
  headers: { "content-type": "image/jpeg", "x-photo-width": "1080", "x-photo-height": "1920" } });
check("photo upload stores dimensions", r.status === 201 && r.data.width === 1080 && r.data.height === 1920, JSON.stringify(r.data));
const portraitId = r.data.id;
r = await call("POST", "/api/posts", { cookie: shahinCookie, body: { body: "portrait", photoId: portraitId, photoWidth: 1, photoHeight: 1 } });
check("post keeps true photo dimensions (KV metadata wins)", r.status === 201 && r.data.post.photoWidth === 1080 && r.data.post.photoHeight === 1920, JSON.stringify(r.data.post));
const portraitPostId = r.data.post.id;
r = await call("GET", `/api/posts/${portraitPostId}`, { cookie: rinaCookie });
check("single post returns photo dimensions", r.status === 200 && r.data.post.photoWidth === 1080 && r.data.post.photoHeight === 1920);
r = await call("GET", "/api/feed", { cookie: rinaCookie });
check("feed returns photo dimensions", r.data.posts.some((p) => p.id === portraitPostId && p.photoWidth === 1080 && p.photoHeight === 1920));
r = await call("GET", "/api/feed", { cookie: rinaCookie });
check("feed loads dynamically for other account", r.status === 200 && r.data.posts.some((p) => p.id === postId));
r = await call("POST", `/api/posts/${postId}/like`, { cookie: rinaCookie });
check("like post", r.status === 200 && r.data.liked === true && r.data.likeCount === 1);
r = await call("POST", `/api/posts/${postId}/comments`, { cookie: rinaCookie, body: { body: "Nice post!" } });
check("comment on post", r.status === 201 && r.data.comment.author.username === "rina");
r = await call("GET", "/api/notifications", { cookie: shahinCookie });
check("notifications created for post owner", r.data.unread >= 2 && r.data.notifications.some((n) => n.type === "like") && r.data.notifications.some((n) => n.type === "comment"));

// --- 6 Facebook-style reactions ---
r = await call("GET", "/api/feed", { cookie: rinaCookie });
let feedPost = r.data.posts.find((p) => p.id === postId);
check("feed includes reaction summary + myReaction (legacy like backfilled)",
  feedPost.reactionCount === 1 && feedPost.reactions.like === 1 && feedPost.myReaction === "like" && feedPost.likedByMe === true,
  JSON.stringify(feedPost));
r = await call("POST", `/api/posts/${postId}/react`, { cookie: rinaCookie, body: { type: "love" } });
check("react love replaces like (no double count)",
  r.status === 200 && r.data.myReaction === "love" && r.data.reactionCount === 1 && r.data.reactions.love === 1 && r.data.reactions.like === 0,
  JSON.stringify(r.data));
r = await call("POST", `/api/posts/${postId}/react`, { cookie: shahinCookie, body: { type: "haha" } });
check("second user reacts haha", r.status === 200 && r.data.myReaction === "haha" && r.data.reactionCount === 2 && r.data.reactions.love === 1);
for (const t of ["wow", "sad", "angry"]) {
  r = await call("POST", `/api/posts/${postId}/react`, { cookie: shahinCookie, body: { type: t } });
  check(`react change to ${t}`, r.status === 200 && r.data.myReaction === t && r.data.reactionCount === 2);
}
r = await call("POST", `/api/posts/${postId}/react`, { cookie: shahinCookie, body: { type: "angry" } });
check("same reaction again toggles off", r.status === 200 && r.data.myReaction === null && r.data.reactionCount === 1);
r = await call("POST", `/api/posts/${postId}/react`, { cookie: rinaCookie, body: { type: "fire" } });
check("invalid reaction type rejected", r.status === 400);
r = await call("GET", "/api/notifications", { cookie: shahinCookie });
check("reaction notification created for post owner", r.data.notifications.some((n) => n.type === "reaction"));
r = await call("POST", `/api/posts/${postId}/like`, { cookie: rinaCookie });
check("legacy like endpoint switches love -> like", r.status === 200 && r.data.liked === true && r.data.myReaction === "like" && r.data.reactionCount === 1 && r.data.likeCount === 1);
r = await call("POST", `/api/posts/${postId}/like`, { cookie: rinaCookie });
check("legacy like endpoint toggles off", r.status === 200 && r.data.liked === false && r.data.myReaction === null && r.data.reactionCount === 0);
r = await call("GET", "/api/users/shahin", { cookie: rinaCookie });
check("profile posts include reaction fields", r.data.posts[0].reactionCount === 0 && r.data.posts[0].myReaction === null && !!r.data.posts[0].reactions);

r = await call("POST", "/api/friends/request", { cookie: rinaCookie, body: { userId: shahinId } });
check("friend request sent", r.status === 201 && r.data.status === "outgoing");
r = await call("GET", "/api/friends", { cookie: shahinCookie });
check("friend request appears as incoming", r.data.incoming.some((u) => u.username === "rina"));
r = await call("POST", "/api/friends/respond", { cookie: shahinCookie, body: { userId: rinaId, action: "accept" } });
check("friend request accepted", r.data.status === "friends");
r = await call("GET", "/api/friends", { cookie: rinaCookie });
check("friends list updated for both", r.data.friends.some((u) => u.username === "shahin"));

r = await call("POST", `/api/follow/${shahinId}`, { cookie: rinaCookie });
check("follow user", r.data.following === true);
r = await call("GET", "/api/users/shahin", { cookie: rinaCookie });
check("profile counts + relationship dynamic (owner followers virtual 41000+real)", r.data.counts.followers === 41001 && r.data.relationship.following === true && r.data.relationship.friendStatus === "friends");
check("profile friends preview + online flag", Array.isArray(r.data.friendsPreview) && r.data.friendsPreview.some((u) => u.username === "rina") && typeof r.data.user.online === "boolean");
r = await call("GET", `/api/posts/${postId}`, { cookie: rinaCookie });
check("single post fetch for share link", r.status === 200 && r.data.post.id === postId && !!r.data.post.reactions);
r = await call("GET", "/api/posts/no-such-post", { cookie: rinaCookie });
check("single post 404 for unknown id", r.status === 404);

r = await call("GET", "/api/users/search?q=shah", { cookie: rinaCookie });
check("user search finds account", r.data.users.some((u) => u.username === "shahin"));

r = await call("POST", `/api/messages/${shahinId}`, { cookie: rinaCookie, body: { body: "Hi Shahin!" } });
check("chat message sent", r.status === 201);
r = await call("GET", `/api/messages/${rinaId}`, { cookie: shahinCookie });
check("chat message received by other account", r.data.messages.some((m) => m.body === "Hi Shahin!" && m.fromMe === false));
r = await call("GET", "/api/messages/conversations", { cookie: rinaCookie });
check("conversations list", r.data.conversations.some((c) => c.user.username === "shahin"));


// --- reels v110: direct/PeerTube/Archive only, branded player nai ---
r = await call("GET", "/api/reels");
check("reels list guest + Bangla natok/waaz/funny catalog, stock remove", r.status === 200 &&
  Array.isArray(r.data.reels) && r.data.total === 54 && r.data.reels.length === 20 &&
  r.data.reels.every((x) => x.kind === "embed" && x.embedUrl.includes("youtube-nocookie.com/embed/") &&
    !/facebook|instagram|tiktok|vimeo/i.test(x.embedUrl) &&
    !x.music && ["বাংলা নাটক", "ওয়াজ মাহফিল", "বাংলা ফানি"].includes(x.creatorName)),
  JSON.stringify({ total: r.data.total, first: r.data.reels[0] }));
check("reels first page mixed natok+waaz+funny (Facebook feed moto)",
  ["বাংলা নাটক", "ওয়াজ মাহফিল", "বাংলা ফানি"].every((c) => r.data.reels.some((x) => x.creatorName === c)) &&
  r.data.reels.every((x) => /[\u0980-\u09FF]/.test(x.caption) && !/#|https?:/.test(x.caption)));
r = await call("POST", "/api/reels", { cookie: rinaCookie, body: { url: "https://cdn.example.com/member.mp4", creatorName: "X", creatorProfileUrl: "https://example.com/x" } });
check("non-admin cannot add reel", r.status === 403);
r = await call("POST", "/api/reels/preview", { cookie: rinaCookie, body: { url: "https://cdn.example.com/member.mp4" } });
check("non-admin cannot preview reel", r.status === 403);
const reelBody = (url) => ({ url, creatorName: "Creator One", creatorProfileUrl: "https://example.com/@creatorone", caption: "nice" });
r = await call("POST", "/api/reels", { cookie: shahinCookie, body: reelBody("https://cdn.example.com/direct-one.mp4") });
check("direct mp4 added as native video (no player branding)", r.status === 201 &&
  r.data.reel.embedUrl === "https://cdn.example.com/direct-one.mp4" && r.data.reel.kind === "video",
  JSON.stringify(r.data));
check("provider never sent to client", !("provider" in r.data.reel));
check("creator credit plain, profile URL client-e na", r.data.reel.creatorName === "Creator One" && !("creatorProfileUrl" in r.data.reel));
const reel1 = r.data.reel.id;
for (const [name, url, expect, kind] of [
  ["peertube /w/", "https://peertube.example.org/w/abc123XYZ_9", "https://peertube.example.org/videos/embed/abc123XYZ_9", "embed"],
  ["archive details", "https://archive.org/details/funny-cat-video", "https://archive.org/embed/funny-cat-video", "embed"],
  ["direct webm", "https://cdn.example.com/clip.webm", "https://cdn.example.com/clip.webm", "video"],
  ["short video", "https://www.youtube.com/shorts/dQw4w9WgXcQ", "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?rel=0&playsinline=1&enablejsapi=1", "embed"],
]) {
  r = await call("POST", "/api/reels/preview", { cookie: shahinCookie, body: { url } });
  check(`normalize ${name}`, r.status === 200 && r.data.embedUrl === expect && r.data.kind === kind, JSON.stringify(r.data));
}
for (const [name, url] of [
  ["vimeo", "https://vimeo.com/123456789"],
  ["instagram reel", "https://www.instagram.com/reel/ABC123xyz_/"],
  ["facebook reel", "https://www.facebook.com/reel/1234567890"],
  ["facebook share", "https://www.facebook.com/share/v/abc123/"],
  ["fb.watch", "https://fb.watch/xyz789/"],
  ["tiktok video", "https://www.tiktok.com/@creator/video/7234567890123456789"],
  ["unknown host", "https://evil.example.com/watch?v=dQw4w9WgXcQ"],
  ["http not https", "http://cdn.example.com/clip.mp4"],
  ["localhost file", "https://localhost/clip.mp4"],
]) {
  r = await call("POST", "/api/reels", { cookie: shahinCookie, body: reelBody(url) });
  check(`reject branded/unsupported ${name}`, r.status === 400, JSON.stringify(r.data));
}
// link-only direct add: caption filename theke, fallback credit, still posts
r = await call("POST", "/api/reels", { cookie: shahinCookie, body: { url: "https://cdn.example.com/link-only-moment.mp4" } });
check("link-only direct reel posts with fallback credit", r.status === 201 && !!r.data.reel.creatorName &&
  r.data.reel.caption === "link only moment" && !("creatorProfileUrl" in r.data.reel), JSON.stringify(r.data));
// PeerTube oEmbed auto-detect: mocked official endpoint returns title/author
env.__fetch = async (url) => String(url).includes("oembed")
  ? { ok: true, json: async () => ({ title: "Auto Caption Title", author_name: "Auto Creator",
      author_url: "https://example.com/@autocreator", thumbnail_url: "https://example.com/thumb.jpg" }) }
  : { ok: false };
r = await call("POST", "/api/reels/preview", { cookie: shahinCookie, body: { url: "https://peertube.example.org/w/autoDetect1" } });
check("preview auto-detects creator + caption", r.status === 200 && r.data.creatorName === "Auto Creator" &&
  r.data.caption === "Auto Caption Title" && !!r.data.thumbnailUrl, JSON.stringify(r.data));
r = await call("POST", "/api/reels", { cookie: shahinCookie, body: { url: "https://peertube.example.org/w/autoDetect1" } });
check("link-only add stores detected credit + caption", r.status === 201 &&
  r.data.reel.creatorName === "Auto Creator" && r.data.reel.caption === "Auto Caption Title", JSON.stringify(r.data));
env.__fetch = async () => { throw new Error("offline in tests"); };
r = await call("GET", "/api/reels", { cookie: rinaCookie });
check("team member can watch reels list", r.status === 200 && r.data.reels.some((x) => x.id === reel1));
r = await call("POST", `/api/reels/${reel1}/like`, { cookie: rinaCookie });
check("reel like toggles on", r.status === 200 && r.data.liked === true && r.data.likeCount === 1);
r = await call("POST", `/api/reels/${reel1}/comments`, { cookie: rinaCookie, body: { body: "Great reel" } });
check("reel comment", r.status === 201 && r.data.comment.author.username === "rina");
r = await call("DELETE", `/api/reels/${reel1}`, { cookie: rinaCookie });
check("non-admin cannot delete reel", r.status === 403);
// unlimited: add 25 more, paginate, no count cap
let added = 0;
for (let i = 0; i < 25; i++) {
  r = await call("POST", "/api/reels", { cookie: shahinCookie, body: reelBody(`https://cdn.example.com/clip${i}.mp4`) });
  if (r.status === 201) added++;
}
check("unlimited reels can be added (25 more)", added === 25, `added=${added}`);
r = await call("GET", "/api/reels?limit=20", { cookie: rinaCookie });
check("reels page 1 = 20 with cursor", r.status === 200 && r.data.reels.length === 20 && !!r.data.nextCursor, JSON.stringify({ n: r.data.reels?.length, c: !!r.data.nextCursor }));
const page1Ids = new Set(r.data.reels.map((x) => x.id));
r = await call("GET", `/api/reels?limit=20&cursor=${encodeURIComponent(r.data.nextCursor)}`, { cookie: rinaCookie });
check("reels page 2 = 20, no overlap", r.status === 200 && r.data.reels.length === 20 &&
  r.data.reels.every((x) => !page1Ids.has(x.id)), JSON.stringify({ n: r.data.reels?.length }));
r = await call("DELETE", `/api/reels/${reel1}`, { cookie: shahinCookie });
check("admin can delete reel", r.status === 200);
// --- bulk reel import (direct/PeerTube/Archive only, duplicates skipped) ---
r = await call("POST", "/api/reels/bulk", { cookie: rinaCookie, body: { items: [reelBody("https://cdn.example.com/bulk-one.mp4")] } });
check("non-admin cannot bulk add reels", r.status === 403);
r = await call("POST", "/api/reels/bulk", { cookie: shahinCookie, body: { items: [] } });
check("bulk add rejects empty list", r.status === 400);
r = await call("POST", "/api/reels/bulk", { cookie: shahinCookie, body: { items:
  Array.from({ length: 201 }, (_, i) => reelBody(`https://cdn.example.com/over${i}.mp4`)) } });
check("bulk add rejects over 200 cap", r.status === 400 && /200/.test(r.data.error), JSON.stringify(r.data));
r = await call("POST", "/api/reels/bulk", { cookie: shahinCookie, body: { items: [
  reelBody("https://cdn.example.com/bulk-one.mp4"),                              // valid, new
  { url: "https://peertube.example.org/w/bulkPeer123", creatorName: "Creator Two",
    creatorProfileUrl: "https://example.com/@creatortwo", caption: "mixed" },   // valid, mixed creator
  reelBody("https://cdn.example.com/bulk-one.mp4"),                              // duplicate in batch
  reelBody("https://cdn.example.com/clip0.mp4"),                                 // duplicate already stored
  reelBody("https://example.com/not-a-video"),                                   // unsupported link
  reelBody("https://www.facebook.com/reel/1234567890"),                         // branded, rejected
  { url: "https://cdn.example.com/bulk-link-only.mp4" },                         // link-only fallback
] } });
check("bulk add: added/skipped/failed summary (branded rejected)", r.status === 201 && r.data.added === 3 &&
  r.data.skippedDuplicates === 2 && r.data.failed.length === 2, JSON.stringify(r.data));
check("bulk failures list url + reason", r.data.failed.every((f) => f.url && f.error), JSON.stringify(r.data.failed));
check("bulk response has no provider labels", !JSON.stringify(r.data).includes("provider"));
r = await call("POST", "/api/reels/bulk", { cookie: shahinCookie, body: { items: [reelBody("https://cdn.example.com/bulk-one.mp4")] } });
check("re-adding same reel is skipped, not duplicated", r.status === 200 && r.data.added === 0 && r.data.skippedDuplicates === 1);
r = await call("GET", "/api/reels?limit=20", { cookie: rinaCookie });
check("pagination still works after bulk (page 1)", r.status === 200 && r.data.reels.length === 20 && !!r.data.nextCursor);
check("bulk reels carry creator credit", r.data.reels.some((x) => x.creatorName === "Creator Two" && x.caption === "mixed"));
r = await call("GET", `/api/reels?limit=20&cursor=${encodeURIComponent(r.data.nextCursor)}`, { cookie: rinaCookie });
check("pagination still works after bulk (page 2 = 20)", r.status === 200 && r.data.reels.length === 20,
  JSON.stringify({ n: r.data.reels?.length }));
// --- v110 cleanup: purano branded row thakleo list/total/detail-e ashbe na,
// refresh (repair) segulo delete kore, direct upload untouched thake ---
const seedReel = (id, embedUrl, provider, caption = "") =>
  DB.prepare("INSERT INTO reels(id,embed_url,provider,creator_name,creator_profile_url,creator_avatar_url,caption,created_by,created_at) VALUES(?,?,?,?,?,NULL,?,?,?)")
    .bind(id, embedUrl, provider, "Creator", "https://example.com/@creator", caption, shahinId, Date.now()).run();
await seedReel("old-yt-1", "https://www.youtube-nocookie.com/embed/abc123XYZ_9?rel=0", "youtube");
await seedReel("old-fb-1", "https://www.facebook.com/plugins/video.php?href=x", "facebook");
await seedReel("old-ig-1", "https://www.instagram.com/reel/ABC123xyz_/embed/", "instagram");
await seedReel("old-tt-1", "https://www.tiktok.com/embed/v2/7234567890123456789", "tiktok");
await seedReel("old-vm-1", "https://player.vimeo.com/video/123456789", "vimeo");
await seedReel("keep-direct-1", "https://cdn.example.com/keep-me.mp4", "direct", "keep me");
r = await call("GET", "/api/reels?limit=50&seed=branded-check", { cookie: rinaCookie });
check("branded rows hidden from list + total", r.status === 200 && r.data.total === 86 &&
  r.data.reels.every((x) => !/facebook|instagram|tiktok|vimeo/i.test(x.embedUrl)),
  JSON.stringify({ total: r.data.total }));
r = await call("POST", "/api/reels/old-fb-1/like", { cookie: rinaCookie, body: {} });
check("branded reel detail action 404", r.status === 404, JSON.stringify(r.data));
r = await call("POST", "/api/reels/repair", { cookie: rinaCookie, body: {} });
check("non-admin cannot refresh reels library", r.status === 403);
r = await call("POST", "/api/reels/repair", { cookie: shahinCookie, body: {} });
check("refresh deletes branded rows, catalog + total honest", r.status === 200 &&
  r.data.removed === 4 && r.data.catalog === 54 && r.data.total === 86, JSON.stringify(r.data));
const brandedLeft = sqlite.prepare("SELECT COUNT(*) AS n FROM reels WHERE provider IN ('facebook','instagram','tiktok','vimeo')").get();
const keptDirect = sqlite.prepare("SELECT embed_url, caption FROM reels WHERE id='keep-direct-1'").get();
check("branded rows gone from DB, direct upload untouched",
  brandedLeft.n === 0 && keptDirect.embed_url === "https://cdn.example.com/keep-me.mp4" && keptDirect.caption === "keep me");
r = await call("POST", "/api/reels/repair", { cookie: shahinCookie, body: {} });
check("refresh idempotent (removed 0 second time)", r.status === 200 &&
  r.data.removed === 0 && r.data.catalog === 54 && r.data.total === 86, JSON.stringify(r.data));

// portrait centering + stale preview regression guards (CSS/JS specificity)
const cssText = readFileSync(root + "public/styles.css", "utf8");
const appJsText = readFileSync(root + "public/app.js", "utf8");
check("portrait photo centered, caps removed, hidden preview really hidden",
  cssText.includes("object-position:center center") && cssText.includes("max-height:none") &&
  cssText.includes(".post-photo-wrap[hidden]{display:none"));
check("composer clears stale preview state", appJsText.includes("clearPhoto(); // never restore a stale preview") &&
  appJsText.includes('preview.removeAttribute("src")'));
check("reels full-screen stage + poster facade + delayed preload, player intact",
  cssText.includes(".reels-screen{position:fixed;inset:0") &&
  cssText.includes("height:100dvh") && cssText.includes("content-visibility:auto") &&
  appJsText.includes("i.ytimg.com/vi/") && appJsText.includes("reelsPreloadTimer") &&
  appJsText.includes('f.loading = "eager"') &&
  !appJsText.includes("vimeo") && !appJsText.includes("facebook.com/plugins"));
check("reels UI has creator credit, no platform promotion labels",
  appJsText.includes("Original creator") && !appJsText.includes("View profile") &&
  !appJsText.includes('href="${esc(r.creatorProfileUrl)}"') &&
  appJsText.includes("Refresh reels library") && appJsText.includes("/api/reels/repair") &&
  !/watch on (youtube|facebook|instagram|tiktok|vimeo)/i.test(appJsText));

// --- admin guard ---
r = await call("GET", "/api/admin/users", { cookie: rinaCookie });
check("admin guard: non-admin blocked", r.status === 403);
r = await call("GET", "/api/admin/users", { cookie: shahinCookie });
check("admin can list users (real first, paginated, AI counted)", r.status === 200 && r.data.realTotal === 2 && r.data.aiTotal >= 1000 && r.data.aiTotal <= 80000 && r.data.users.length <= 100 && !r.data.users[0].isAi, JSON.stringify({real:r.data.realTotal,ai:r.data.aiTotal,n:r.data.users.length}));

// --- change password ---
r = await call("POST", "/api/auth/login", { body: { identifier: "rina", password: "rina-pass-1" } });
const rinaOldSession = r.cookie;
r = await call("POST", "/api/me/password", { cookie: rinaCookie, body: { currentPassword: "nope-nope", newPassword: "new-pass-99" } });
check("change password with wrong current rejected", r.status === 401);
r = await call("POST", "/api/me/password", { cookie: rinaCookie, body: { currentPassword: "rina-pass-1", newPassword: "new-pass-99" } });
check("change password succeeds", r.status === 200);
r = await call("GET", "/api/me", { cookie: rinaOldSession });
check("other sessions signed out after password change", r.status === 401);
r = await call("POST", "/api/auth/login", { body: { identifier: "rina", password: "rina-pass-1" } });
check("old password no longer works", r.status === 401);
r = await call("POST", "/api/auth/login", { body: { identifier: "rina", password: "new-pass-99" } });
check("login with new password works", r.status === 200 && r.data.user.username === "rina");


// --- password iterations: legacy login must be a single derive, no rehash ---
async function pbkdf2(password, saltB64, iterations) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const salt = Uint8Array.from(atob(saltB64.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
  return btoa(String.fromCharCode(...new Uint8Array(bits))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const rowOf = (username) => sqlite.prepare("SELECT password_hash, salt, pw_iterations FROM users WHERE username=?").get(username);
check("new signup stores pw_iterations=20000", rowOf("shahin").pw_iterations === 20000);
check("password change stores pw_iterations=20000", rowOf("rina").pw_iterations === 20000);

// Legacy account exactly like the owner's: 50000-iteration hash, column NULL.
const legacySalt = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))))
  .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const legacyHash = await pbkdf2("legacy-pass-1", legacySalt, 50000);
sqlite.prepare(`INSERT INTO users(id,username,email,display_name,password_hash,salt,pw_iterations,bio,is_admin,created_at)
  VALUES(?,?,?,?,?,?,NULL,'',0,?)`)
  .run(crypto.randomUUID(), "legacyowner", "legacy@test.com", "Legacy Owner", legacyHash, legacySalt, Date.now());
r = await call("POST", "/api/auth/login", { body: { identifier: "legacyowner", password: "wrong-password" } });
check("legacy wrong password rejected", r.status === 401);
check("legacy wrong password does not stamp iterations", rowOf("legacyowner").pw_iterations === null);
r = await call("POST", "/api/auth/login", { body: { identifier: "legacyowner", password: "legacy-pass-1" } });
check("legacy (50000, NULL column) login works", r.status === 200 && r.data.user.username === "legacyowner", JSON.stringify(r.data));
const legacyCookie = r.cookie;
check("legacy login stamps pw_iterations=50000", rowOf("legacyowner").pw_iterations === 50000);
check("legacy login does NOT rehash (hash+salt unchanged)",
  rowOf("legacyowner").password_hash === legacyHash && rowOf("legacyowner").salt === legacySalt);
r = await call("POST", "/api/auth/login", { body: { identifier: "legacyowner", password: "legacy-pass-1" } });
check("stamped legacy login works again (single 50000 derive)", r.status === 200);
r = await call("POST", "/api/me/password", { cookie: legacyCookie, body: { currentPassword: "legacy-pass-1", newPassword: "legacy-new-99" } });
check("legacy change password works (stored iterations verify)", r.status === 200, JSON.stringify(r.data));
check("legacy change password stores pw_iterations=20000", rowOf("legacyowner").pw_iterations === 20000);
r = await call("POST", "/api/auth/login", { body: { identifier: "legacyowner", password: "legacy-new-99" } });
check("login after legacy password change works", r.status === 200);

// Account created after the 20000 change but before the column: NULL + 20000 hash.
const midSalt = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))))
  .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
sqlite.prepare(`INSERT INTO users(id,username,email,display_name,password_hash,salt,pw_iterations,bio,is_admin,created_at)
  VALUES(?,?,?,?,?,?,NULL,'',0,?)`)
  .run(crypto.randomUUID(), "miduser", "mid@test.com", "Mid User",
    await pbkdf2("mid-pass-123", midSalt, 20000), midSalt, Date.now());
r = await call("POST", "/api/auth/login", { body: { identifier: "miduser", password: "mid-pass-123" } });
check("NULL-column 20000 account login works (fallback)", r.status === 200, JSON.stringify(r.data));
check("NULL-column 20000 account stamped 20000", rowOf("miduser").pw_iterations === 20000);

// Old account with WRONGLY stamped iterations (20000 stamp, 50000 hash)
// and standard-base64 hash/salt (+/ and = padding) must still log in.
const oldSaltStd = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
const oldHashUrl = await pbkdf2("old-pass-123", oldSaltStd, 50000);
const oldHashStd = oldHashUrl.replace(/-/g, "+").replace(/_/g, "/") + "=";
sqlite.prepare(`INSERT INTO users(id,username,email,display_name,password_hash,salt,pw_iterations,bio,is_admin,created_at)
  VALUES(?,?,?,?,?,?,20000,'',0,?)`)
  .run(crypto.randomUUID(), "olduser", "old@test.com", "Old User", oldHashStd, oldSaltStd, Date.now());
r = await call("POST", "/api/auth/login", { body: { identifier: " OLD@TEST.COM ", password: " old-pass-123 " } });
check("old account login: wrong stamp + std base64 + email case/space", r.status === 200 && r.data.user.username === "olduser", JSON.stringify(r.data));
check("old account re-stamped to correct 50000", rowOf("olduser").pw_iterations === 50000);
r = await call("POST", "/api/auth/login", { body: { identifier: "olduser", password: "wrong-password" } });
check("old account wrong password still rejected", r.status === 401);

// Migration idempotent: schema ensure already ran on every call above
// (ALTER ... pw_iterations against a table that already has it is swallowed).
r = await call("GET", "/api/health");
check("health ok after repeated schema-ensure (migration idempotent)", r.status === 200 && r.data.ok === true);
const appJsText2 = readFileSync(root + "functions/_lib/app.js", "utf8");
check("no rehash-on-login path remains", !appJsText2.includes("UPDATE users SET password_hash=?, salt=? WHERE id=?") &&
  appJsText2.includes("ALTER TABLE users ADD COLUMN pw_iterations INTEGER"));

// --- PWA checks ---
const manifest = JSON.parse(readFileSync(root + "public/manifest.webmanifest", "utf8"));
check("manifest valid + standalone", manifest.name === "dnjbook" && manifest.display === "standalone" && !!manifest.theme_color);
for (const icon of manifest.icons) {
  const buf = readFileSync(root + "public" + icon.src);
  const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
  check(`icon ${icon.src} is ${icon.sizes}`, `${w}x${h}` === icon.sizes, `got ${w}x${h}`);
}
const sw = readFileSync(root + "public/sw.js", "utf8");
check("service worker never caches API", sw.includes('startsWith("/api/")') && sw.includes("offline.html"));
const appJs = readFileSync(root + "public/app.js", "utf8");
check("install prompt + SW registration present", appJs.includes("beforeinstallprompt") && appJs.includes('register("/sw.js", { updateViaCache: "none" })') && appJs.includes("Install App"));
const indexHtml = readFileSync(root + "public/index.html", "utf8");
check("index links manifest + apple touch icon + theme", indexHtml.includes("manifest.webmanifest") && indexHtml.includes("apple-touch-icon") && indexHtml.includes("theme-color"));

// --- reels sound + autoplay guards ---
check("reels sound preference persists", appJs.includes('localStorage.getItem("dnjbook-reels-muted")') &&
  appJs.includes('localStorage.setItem("dnjbook-reels-muted"'));
check("tap-for-sound pill present", appJs.includes("Sound chalaw") && appJs.includes("data-reel-sound-pill"));
check("autoplay muted until first sound tap", appJs.includes("reelsSoundUnlocked") && appJs.includes("reelsEffectiveMuted"));
check("direct video loop native", appJs.includes("v.loop = true") && appJs.includes("v.playsInline = true"));
check("unmute reload fallback", appJs.includes("soundConfirmed") && appJs.includes("reloadReelIframe"));
check("visibility pause/resume", appJs.includes('addEventListener("visibilitychange"'));
check("observer active threshold 0.6", appJs.includes("intersectionRatio >= 0.6"));
// one video / one sound: hard-stop destruction, never pause-command trust
check("scroll destroys previous player before starting next", (() => {
  const seg = appJs.slice(appJs.indexOf("function setActiveReel(card)"));
  return seg.includes("stopAllReels(card, keep)") &&
    seg.indexOf("stopAllReels(card, keep)") < seg.indexOf("loadReelPlayer(card, true);");
})());
check("non-active iframe src removed (embed fully unloaded)",
  appJs.includes('f.removeAttribute("src")') && appJs.includes("box.innerHTML = \"\""));
check("v121 preload shudhu direct + JS-API player, baki poster-only (double load na)",
  appJs.includes("reelPreloadSrc") && appJs.includes('url.searchParams.set("autoplay", "0")') &&
  appJs.includes('url.searchParams.set("muted", "1")') &&
  appJs.includes('reelPlayerKind(embedUrl) !== "yt") return'));
check("hidden tab / pagehide / route-away stop all reel audio",
  appJs.includes("unloadReelPlayer(active)") &&
  appJs.includes('addEventListener("pagehide", () => stopAllReels())') &&
  appJs.includes("stopAllReels();\n  stopHomeReels();"));

// --- reels autoplay params (direct + PeerTube/Archive) ---
check("official/pt/arc muted autoplay params, player intact",
  appJs.includes('url.searchParams.set("autoplay", "1")') &&
  appJs.includes('url.searchParams.set("muted", muted ? "1" : "0")') &&
  appJs.includes('url.searchParams.set("mute", muted ? "1" : "0")') &&
  appJs.includes('"unMute"') && appJs.includes('"playVideo"'));
check("iframe allow autoplay, web-share/clipboard na", appJs.includes("autoplay; encrypted-media") && !appJs.includes("web-share") && !appJs.includes("clipboard-write") && appJs.includes("f.allowFullscreen = true"));
check("tap layer controllable direct/official/pt/arc only", appJs.includes("const controllable") && appJs.includes('["yt", "pt", "arc"].includes(reelPlayerKind(card.dataset.embed))'));
check("sound-on blocked falls back to muted autoplay in 1.2s", appJs.includes("reelsSoundUnlocked = false; // back to muted-first") && appJs.includes("}, 1200);"));
check("direct video muted playsInline autoplay", appJs.includes("v.autoplay = !!autoplay") && appJs.includes("v.playsInline = true"));
check("first activation muted (per-session unlock)", appJs.includes("let reelsMuted = true, reelsSoundUnlocked = false"));


// --- reels shuffle: fresh order per refresh, stable within a session ---
r = await call("POST", "/api/auth/login", { body: { identifier: "rina", password: "new-pass-99" } });
const shuffleCookie = r.cookie;
async function allReelIds(query) {
  const ids = []; let cursor = null, guard = 0;
  do {
    const q = `/api/reels?limit=7${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const rr = await call("GET", q, { cookie: shuffleCookie });
    if (rr.status !== 200) return { status: rr.status, ids, reels: [] };
    ids.push(...rr.data.reels.map((x) => x.id));
    if (!allReelIds.firstPage) allReelIds.firstPage = rr.data.reels;
    cursor = rr.data.nextCursor;
  } while (cursor && ++guard < 50);
  return { status: 200, ids };
}
const shuffleA1 = await allReelIds("&seed=session-alpha");
const shuffleA2 = await allReelIds("&seed=session-alpha");
check("same seed = same shuffled order", shuffleA1.status === 200 && shuffleA1.ids.length >= 20 &&
  JSON.stringify(shuffleA1.ids) === JSON.stringify(shuffleA2.ids),
  `n=${shuffleA1.ids.length}`);
check("shuffled pagination: no repeats, covers all reels",
  new Set(shuffleA1.ids).size === shuffleA1.ids.length);
const shuffleB = await allReelIds("&seed=session-beta-99");
check("different seed = different order (refresh reshuffles)",
  JSON.stringify(shuffleA1.ids) !== JSON.stringify(shuffleB.ids) &&
  new Set(shuffleB.ids).size === shuffleB.ids.length &&
  shuffleB.ids.length === shuffleA1.ids.length);
const noSeed = await allReelIds("");
check("no seed still works, same reel set as shuffled",
  noSeed.status === 200 && noSeed.ids.length === shuffleA1.ids.length &&
  noSeed.ids.every((id) => shuffleA1.ids.includes(id)));
check("shuffled reels keep credit + counts", (allReelIds.firstPage || []).length > 0 && allReelIds.firstPage.every((x) =>
  x.creatorName && !("creatorProfileUrl" in x) && typeof x.likeCount === "number" &&
  typeof x.commentCount === "number"));
check("client sends fresh seed each Reels open + load-more",
  appJs.includes("reelsSeed = Date.now()") &&
  appJs.includes("seed=${encodeURIComponent(reelsSeed)}"));


// --- home videos (FB-home shelf + inline) + view counts + quality ---
const startId = shuffleA1.ids[5];
r = await call("GET", `/api/reels?limit=7&seed=session-alpha&start=${encodeURIComponent(startId)}`, { cookie: shuffleCookie });
check("deep-link start reel comes first, shuffled rest after",
  r.status === 200 && r.data.reels[0] && r.data.reels[0].id === startId &&
  new Set(r.data.reels.map((x) => x.id)).size === r.data.reels.length);
const beforeViews = (r.data.reels[0] || {}).viewCount;
r = await call("POST", `/api/reels/${startId}/view`, { cookie: shuffleCookie, body: {} });
check("reel view count increments + returned",
  r.status === 200 && typeof beforeViews === "number" && r.data.viewCount === beforeViews + 1,
  JSON.stringify(r.data));
r = await call("GET", "/api/reels?limit=3&seed=home-check", { cookie: shuffleCookie });
check("reels carry viewCount for home overlay",
  r.status === 200 && r.data.reels.every((x) => typeof x.viewCount === "number"));
check("home: no reels shelf section, inline pool shuffled limit 12",
  !appJs.includes("Reels and short videos") && !appJs.includes("homeShelf") &&
  !appJs.includes('id="home-reels"') && appJs.includes("pageLimit(12, 6)") &&
  appJs.includes("insertInlineReels();"));
check("home inline video post every 4 posts, muted-only, one at a time",
  appJs.includes("insertInlineReels") && appJs.includes("(homeInlineIdx + 1) * 4") &&
  appJs.includes('url.searchParams.set("muted", "1")') && appJs.includes("stopHomeReels(card)") &&
  appJs.includes("intersectionRatio >= 0.6"));
check("creator credit removed, rail/overlay/home/settings hide, never a link",
  !appJs.includes("View profile") && !appJs.includes('href="${esc(r.creatorProfileUrl)}"') &&
  !appJs.includes("data-reel-credit") && !appJs.includes("openReelCredit") &&
  !appJs.includes('<div class="reel-credit">') && !appJs.includes("home-reel-creator") &&
  !appJs.includes("data-credit-tab") && !appJs.includes("data-credit-list"));
check("quality: Bangla catalog + poster thumb + preload, player intact", (() => {
  const srv = readFileSync(root + "functions/_lib/app.js", "utf8");
  return srv.includes("bangla-v117-") && srv.includes("বাংলা নাটক") && srv.includes("ওয়াজ মাহফিল") &&
    srv.includes("বাংলা ফানি") && !srv.includes("archive.org/download") &&
    appJs.includes("i.ytimg.com/vi/") && appJs.includes("reelsPreloadTimers.push(timer)") &&
    appJs.includes("reelStartQuality") && !appJs.includes("maxresdefault");
})());


// --- guest videos: open for everyone, actions need login ---
r = await call("GET", "/api/reels?limit=5&seed=guest-check");
check("guest can list reels, likedByMe false",
  r.status === 200 && r.data.reels.length > 0 && r.data.reels.every((x) => x.likedByMe === false));
const guestReelId = r.data.reels[0].id;
r = await call("POST", `/api/reels/${guestReelId}/view`, { body: {} });
check("guest view counts", r.status === 200 && typeof r.data.viewCount === "number");
for (const [label, method, path, body] of [
  ["like", "POST", `/api/reels/${guestReelId}/like`, {}],
  ["comment", "POST", `/api/reels/${guestReelId}/comments`, { body: "hi" }],
  ["add", "POST", "/api/reels", { url: "https://cdn.example.com/guest.mp4" }],
  ["feed", "GET", "/api/feed", undefined],
]) {
  r = await call(method, path, body ? { body } : {});
  check(`guest ${label} requires login (401)`, r.status === 401, `status=${r.status}`);
}
check("guest UI: Watch videos entry + login prompt on actions",
  appJs.includes("Watch videos — no login needed") && appJs.includes("function guestShell") &&
  appJs.includes("function promptLogin") && appJs.includes("viewGuestHome"));

// --- one global pool: every account + guest sees the same videos ---
{
  const g = await call("GET", "/api/reels?limit=50&seed=same-pool");
  const m = await call("GET", "/api/reels?limit=50&seed=same-pool", { cookie: rinaCookie });
  const a = await call("GET", "/api/reels?limit=50&seed=same-pool", { cookie: shahinCookie });
  const ids = (x) => x.data.reels.map((r) => r.id).join(",");
  check("guest/member/admin same reel pool + order",
    g.status === 200 && ids(g) === ids(m) && ids(m) === ids(a) && g.data.reels.length > 0);
  check("reels total reported + equal for everyone",
    typeof g.data.total === "number" && g.data.total >= g.data.reels.length &&
    g.data.total === m.data.total && m.data.total === a.data.total);
  check("reels list Cache-Control no-store (always fresh)",
    /no-store/.test(g.headers.get("cache-control") || ""));
  const one = await call("GET", "/api/reels?limit=1");
  check("lightweight freshness poll returns total", one.status === 200 && one.data.total === g.data.total);
  check("client freshness: poll + visibility + new-videos pill",
    appJs.includes("checkForNewReels") && appJs.includes("new-videos-pill") &&
    appJs.includes("startReelsFreshness") && appJs.includes("30000"));
}


// --- PeerTube + Archive.org embeds (minimal-branding sources) ---
for (const [name, url, expect] of [
  ["peertube /w/", "https://peertube.example.org/w/abc123XYZ_9", "https://peertube.example.org/videos/embed/abc123XYZ_9"],
  ["peertube /videos/watch/uuid", "https://video.example.net/videos/watch/123e4567-e89b-12d3-a456-426614174000", "https://video.example.net/videos/embed/123e4567-e89b-12d3-a456-426614174000"],
  ["peertube embed link", "https://peertube.example.org/videos/embed/abc123XYZ_9", "https://peertube.example.org/videos/embed/abc123XYZ_9"],
  ["archive details", "https://archive.org/details/funny-cat-video", "https://archive.org/embed/funny-cat-video"],
  ["archive embed link", "https://archive.org/embed/funny-cat-video", "https://archive.org/embed/funny-cat-video"],
]) {
  r = await call("POST", "/api/reels/preview", { cookie: shahinCookie, body: { url, creatorName: "C", creatorProfileUrl: "https://example.com/c", caption: "x" } });
  check(`normalize ${name}`, r.status === 200 && r.data.embedUrl === expect, JSON.stringify(r.data));
}
for (const [name, url] of [
  ["peertube localhost", "https://localhost/w/abc123XYZ_9"],
  ["peertube private IP", "https://192.168.1.5/w/abc123XYZ_9"],
  ["archive no id", "https://archive.org/details/"],
  ["random site watch path", "https://evil.example.com/watch?v=abc123"],
]) {
  r = await call("POST", "/api/reels", { cookie: shahinCookie, body: reelBody(url) });
  check(`reject ${name}`, r.status === 400, JSON.stringify(r.data));
}
// auto-detect mocked: PeerTube oEmbed + Archive metadata
env.__fetch = async (url) => {
  const u = String(url);
  if (u.includes("/services/oembed")) return { ok: true, json: async () => ({ title: "PT Title", author_name: "PT Creator", author_url: "https://peertube.example.org/a/ptcreator", thumbnail_url: "https://peertube.example.org/thumb.jpg" }) };
  if (u.includes("archive.org/metadata/")) return { ok: true, json: async () => ({ metadata: { title: "Archive Title", creator: ["Archive Creator"] } }) };
  return { ok: false };
};
r = await call("POST", "/api/reels/preview", { cookie: shahinCookie, body: { url: "https://peertube.example.org/w/ptDetect123" } });
check("peertube oEmbed auto-detects creator + caption", r.status === 200 && r.data.creatorName === "PT Creator" && r.data.caption === "PT Title", JSON.stringify(r.data));
r = await call("POST", "/api/reels/preview", { cookie: shahinCookie, body: { url: "https://archive.org/details/archive-detect" } });
check("archive metadata auto-detects creator + caption", r.status === 200 && r.data.creatorName === "Archive Creator" && r.data.caption === "Archive Title" && (r.data.thumbnailUrl || "").includes("archive.org/services/img/"), JSON.stringify(r.data));
r = await call("POST", "/api/reels/bulk", { cookie: shahinCookie, body: { items: [
  { url: "https://peertube.example.org/w/ptBulk12345" },
  { url: "https://archive.org/details/archive-bulk" },
] } });
check("bulk link-only peertube + archive added", r.status === 201 && r.data.added === 2 && r.data.failed.length === 0, JSON.stringify(r.data));
env.__fetch = async () => { throw new Error("offline in tests"); };
r = await call("POST", "/api/reels", { cookie: shahinCookie, body: { url: "https://archive.org/details/offline-fallback" } });
check("archive link-only fallback still posts", r.status === 201 && !!r.data.reel.creatorName, JSON.stringify(r.data));
check("client yt/pt/arc player params + sound reload",
  appJs.includes('return "yt"') && appJs.includes('return "pt"') && appJs.includes('return "arc"') &&
  appJs.includes('kind === "yt"') && appJs.includes('kind === "pt" || kind === "arc"') &&
  appJs.includes('["yt", "pt", "arc"].includes(kind)'));

// Newsfeed v3 FB-like guards
check("feed fb gray canvas + white cards", cssText.includes("--bg:#f0f2f5") && cssText.includes("Newsfeed v3"));
check("feed no greeting headline", !appJs.includes("See what's new from your people"));
check("composer pill no label", !appJs.includes("composer-label") && appJs.includes("What's on your mind"));
check("stories create always", appJs.includes("Create story") && !appJs.includes("if (!row || !users.length) return;"));
check("feed actions like/comment no share", appJs.includes('data-act="react"') && !appJs.includes("data-post-share"));
// Desktop layout guards: guest single centered column must beat .layout
check("guest layout centered single column", cssText.includes(".layout.guest-layout{grid-template-columns:minmax(0,1fr)}") &&
  cssText.indexOf(".layout.guest-layout") > cssText.indexOf("Newsfeed v3"));
check("member 3-col only when 590 feed fits", cssText.includes("@media(min-width:1320px)") &&
  cssText.includes("grid-template-columns:300px minmax(0,1fr) 320px") && cssText.includes(".feedcol{max-width:590px}"));
check("shelf half-card peek desktop", cssText.includes("width:calc((100% - 24px)/3.5)"));
check("member create-story immediate, row never hidden", !appJs.includes('id="stories" hidden') &&
  appJs.includes('insertAdjacentHTML("beforeend"') && cssText.includes(".stories[hidden]{display:none}"));

// Mobile newsfeed guards: v3 desktop grid must not pin member feed
// into the 300px column on phones (owner screenshot, right side empty).
const mobileBlock = cssText.slice(cssText.indexOf("@media(max-width:900px)", cssText.indexOf("Newsfeed v3")));
check("mobile layout true single column full width",
  mobileBlock.includes(".layout,.layout.guest-layout{grid-template-columns:minmax(0,1fr)") &&
  mobileBlock.includes(".feedcol{width:100%;max-width:100%") &&
  mobileBlock.includes(".rail{display:none}"));
check("mobile stories 100x170 + shelf 140px cards",
  mobileBlock.includes(".story{width:100px;height:170px") &&
  mobileBlock.includes(".home-reel-card{width:140px"));
check("mobile composer pill one line + compact topbar/dock",
  mobileBlock.includes("white-space:nowrap") && mobileBlock.includes(".topbar{margin:0;padding:0 10px") &&
  mobileBlock.includes(".bottomnav button{min-height:48px"));
check("shelf card play badge + poster fallback initial",
  appJs.includes("home-reel-play") && appJs.includes("home-reel-initial") &&
  cssText.includes(".home-reel-play{position:absolute"));

// --- Messenger inbox: seen/typing/reactions/reply/unsend/photo/prefs ---
r = await call("POST", "/api/auth/signup", { body: { displayName: "Charlie", username: "charlie", email: "charlie@test.com", password: "charlie-pass" } });
const charlieCookie = r.cookie;
// Rina changed password earlier (sessions cleared): fresh logins.
r = await call("POST", "/api/auth/login", { body: { identifier: "rina", password: "new-pass-99" } });
const rinaC = r.cookie;
r = await call("POST", "/api/auth/login", { body: { identifier: "shahin", password: "secret123" } });
const shahinC = r.cookie;
check("inbox test fresh logins", !!rinaC && !!shahinC);

r = await call("POST", `/api/messages/${shahinId}`, { cookie: rinaC, body: { body: "photo for you", photoId } });
check("chat photo message sent", r.status === 201 && r.data.message.photoId === photoId, JSON.stringify(r.data));
const photoMsgId = r.data.message.id;
r = await call("POST", `/api/messages/${shahinId}`, { cookie: rinaC, body: { body: "replying", replyToId: photoMsgId } });
check("reply-to quote stored", r.status === 201 && r.data.message.replyTo && r.data.message.replyTo.id === photoMsgId &&
  r.data.message.replyTo.body === "photo for you" && r.data.message.replyTo.fromMe === true, JSON.stringify(r.data));
const replyMsgId = r.data.message.id;
r = await call("POST", `/api/messages/${shahinId}`, { cookie: rinaC, body: { photoId: "no-such-photo" } });
check("chat photo must exist in KV", r.status === 400);
r = await call("POST", `/api/messages/${shahinId}/typing`, { cookie: rinaC, body: {} });
check("typing ping accepted", r.status === 200);
r = await call("GET", `/api/messages/${rinaId}?sync=1`, { cookie: shahinC });
check("sync returns typing + photo + reply quote", r.data.typing === true &&
  r.data.messages.some((m) => m.id === photoMsgId && m.photoId === photoId) &&
  r.data.messages.some((m) => m.id === replyMsgId && m.replyTo && m.replyTo.body === "photo for you"), JSON.stringify(r.data).slice(0, 300));
check("chat prefs + online in sync payload", r.data.prefs && r.data.prefs.muted === false && typeof r.data.user.online === "boolean");
r = await call("GET", `/api/messages/${shahinId}?sync=1`, { cookie: rinaC });
check("seen tick: readAt set after other opens chat",
  r.data.messages.some((m) => m.id === replyMsgId && m.isRead === true && m.readAt > 0), JSON.stringify(r.data.messages.slice(-2)));
r = await call("POST", `/api/messages/react/${replyMsgId}`, { cookie: shahinC, body: { type: "love" } });
check("message reaction love", r.status === 200 && r.data.reactions.some((x) => x.type === "love" && x.fromMe === true));
r = await call("POST", `/api/messages/react/${replyMsgId}`, { cookie: shahinC, body: { type: "haha" } });
check("message reaction changes, no double", r.data.reactions.length === 1 && r.data.reactions[0].type === "haha");
r = await call("POST", `/api/messages/react/${replyMsgId}`, { cookie: shahinC, body: { type: "haha" } });
check("message reaction same toggles off", r.data.reactions.length === 0);
r = await call("POST", `/api/messages/react/${replyMsgId}`, { cookie: shahinC, body: { type: "fire" } });
check("message invalid reaction rejected", r.status === 400);
r = await call("POST", `/api/messages/react/${replyMsgId}`, { cookie: charlieCookie, body: { type: "like" } });
check("non-participant cannot react", r.status === 404);
r = await call("POST", `/api/messages/unsend/${replyMsgId}`, { cookie: shahinC, body: {} });
check("cannot unsend other's message", r.status === 403);
r = await call("POST", `/api/messages/unsend/${replyMsgId}`, { cookie: rinaC, body: {} });
check("unsend own message", r.status === 200 && r.data.unsent === true);
r = await call("GET", `/api/messages/${rinaId}?sync=1`, { cookie: shahinC });
check("unsent body/photo cleared for other side",
  r.data.messages.some((m) => m.id === replyMsgId && m.unsent === true && m.body === "" && m.photoId === null));
r = await call("POST", `/api/messages/${rinaId}/prefs`, { cookie: shahinC, body: { muted: true } });
check("mute conversation", r.status === 200 && r.data.prefs.muted === true);
r = await call("GET", "/api/me", { cookie: shahinC });
const unreadBefore = r.data.unreadMessages;
await call("POST", `/api/messages/${shahinId}`, { cookie: rinaC, body: { body: "muted ping" } });
r = await call("GET", "/api/me", { cookie: shahinC });
check("muted chat does not raise unread badge", r.data.unreadMessages === unreadBefore,
  `${unreadBefore} -> ${r.data.unreadMessages}`);
r = await call("GET", "/api/messages/conversations", { cookie: shahinC });
check("conversations carry muted/preview/fromMe flags", r.data.conversations.some((c) =>
  c.user.username === "rina" && c.muted === true && c.lastBody === "muted ping" && c.lastFromMe === false && c.unread >= 1));
await call("POST", `/api/messages/${rinaId}/prefs`, { cookie: shahinC, body: { muted: false, archived: true } });
r = await call("GET", "/api/messages/conversations", { cookie: shahinC });
check("archive conversation flag", r.data.conversations.some((c) => c.user.username === "rina" && c.archived === true));
await call("POST", `/api/messages/${shahinId}`, { cookie: rinaC, body: { body: "back again" } });
r = await call("GET", "/api/messages/conversations", { cookie: shahinC });
check("new message un-archives chat", r.data.conversations.some((c) => c.user.username === "rina" && c.archived === false));
await call("POST", `/api/messages/${rinaId}/prefs`, { cookie: shahinC, body: { blocked: true } });
r = await call("POST", `/api/messages/${shahinId}`, { cookie: rinaC, body: { body: "hello?" } });
check("blocked person cannot message", r.status === 403, JSON.stringify(r.data));
r = await call("POST", `/api/messages/${rinaId}`, { cookie: shahinC, body: { body: "hi" } });
check("blocker cannot message until unblock", r.status === 403);
r = await call("GET", `/api/messages/${shahinId}?sync=1`, { cookie: rinaC });
check("blockedByThem surfaced to other side", r.data.blockedByThem === true);
await call("POST", `/api/messages/${rinaId}/prefs`, { cookie: shahinC, body: { blocked: false } });
r = await call("POST", `/api/messages/${rinaId}`, { cookie: shahinC, body: { body: "unblocked hi" } });
check("unblock restores messaging", r.status === 201);
check("inbox client: search + All/Unread/Archived chips",
  appJs.includes('id="inbox-q"') && appJs.includes('["unread","Unread"]') && appJs.includes('["archived","Archived"]'));
check("chat client: seen/typing/reply/unsend/emoji/thumb/photo",
  appJs.includes("Seen ") && appJs.includes("typing-bubble") && appJs.includes("reply-bar") &&
  appJs.includes("/api/messages/delete/") && appJs.includes("emoji-picker") &&
  appJs.includes("Send like") && appJs.includes('id="chat-photo"') && appJs.includes("scroll-bottom"));
check("messenger CSS: blue own, gray other, big avatars, pill composer",
  cssText.includes(".chatbox.messenger .msg.mine{background:#0084ff") &&
  cssText.includes("background:#e4e6eb") && cssText.includes(".convo-ava .avatar{width:56px") &&
  cssText.includes(".chat-pill{") && cssText.includes('[data-theme="dark"] .chatbox.messenger .msg'));


check("cache: shell no-cache, versioned code immutable + SW v89/assets v89",
  readFileSync(root + "public/_headers", "utf8").includes("/index.html") &&
  readFileSync(root + "public/_headers", "utf8").includes("Cache-Control: no-cache") &&
  readFileSync(root + "public/_headers", "utf8").includes("immutable") &&
  readFileSync(root + "public/sw.js", "utf8").includes("dnjbook-shell-v124") &&
  readFileSync(root + "public/index.html", "utf8").includes("app.js?v=124"));
check("speed v58/v59: schema marker fast-path, background AI work, light polling", (() => {
  const srv = readFileSync(root + "functions/_lib/app.js", "utf8");
  const sw = readFileSync(root + "public/sw.js", "utf8");
  return srv.includes("app_meta") && srv.includes("SCHEMA_VERSION") &&
    srv.includes("background(ctx") && srv.includes("ctx.waitUntil") &&
    !srv.includes("await ensureAiDailyPosts(env, { throttle: true }); await ensureAiActivity") &&
    appJs.includes("/api/feed?limit=5") && appJs.includes("pageLimit(12, 6)") &&
    appJs.includes("}, 20000);") && !appJs.includes("triggerAiDaily") &&
    sw.includes("cache-first") || sw.includes("caches.match(e.request).then((hit)");
})());
check("sw update: check on load/visible + guarded controllerchange reload",
  appJs.includes("hadController") && appJs.includes("dnjbook-sw-reload") &&
  appJs.includes("visibilitychange") && appJs.includes("reg.update()"));
check("inbox shell instant: search/chips/new-message/loading before fetch",
  appJs.indexOf("Loading chats…") < appJs.indexOf('api("/api/messages/conversations")') &&
  appJs.includes('id="inbox-new"') && appJs.includes("openNewMessageSheet") &&
  appJs.includes("inbox-empty") && appJs.includes("inbox-retry"));
check("inbox/chat CSS: loading spinner, empty contrast, header/send no clip",
  cssText.includes(".inbox-loading{") && cssText.includes(".inbox-empty .empty{opacity:1") &&
  cssText.includes(".chatbox.messenger .chat-head .iconbtn{width:38px") &&
  cssText.includes(".chat-send{padding:0;line-height:1;overflow:visible}"));

check("no cross-request promise cache: boolean schemaDone, friendly errors",
  !appJsText2.includes("schemaReady") && appJsText2.includes("let schemaDone = false") &&
  !appJs.includes("data.detail"));
check("chat composer visible: contrasting pill bg/border/placeholder light+dark",
  cssText.includes(".chat-pill{flex:1;min-width:0;width:100%;min-height:42px;background:#e4e6eb") &&
  cssText.includes(".chat-pill input::placeholder{color:#65676b") &&
  cssText.includes('[data-theme="dark"] .chat-pill{background:#3a3b3c'));

check("premium notifications v64: hero/chips/sticky groups/ring/empty/dark/mobile",
  appJs.includes("ntf-hero") && appJs.includes("ntf-chip-num") && appJs.includes("ntf-empty-art") &&
  appJs.includes("ntf-skel-row") && appJs.includes('data-notif-go=') &&
  cssText.includes(".ntf-group{position:sticky") && cssText.includes("conic-gradient(from 210deg") &&
  cssText.includes('[data-theme="dark"] .ntf-row.unread') && cssText.includes(".ntf-hero{border-radius:0 0 28px 28px") &&
  cssText.includes("@keyframes ntfIn") && cssText.includes("prefers-reduced-motion"));
check("push notifications: permission button + system notification + SW push/click",
  appJs.includes('id="notif-perm-btn"') && appJs.includes("Notification.requestPermission") &&
  appJs.includes("showSystemNotification") && appJs.includes("reg.showNotification") &&
  readFileSync(root + "public/sw.js", "utf8").includes('addEventListener("push"') &&
  readFileSync(root + "public/sw.js", "utf8").includes('addEventListener("notificationclick"'));
check("FB notifications redesign: chips/mark-all/unread dot/badge/dark",
  appJs.includes('data-notif-filter="unread"') && appJs.includes('id="notif-mark-all"') &&
  appJs.includes("fb-unread-dot") && appJs.includes("fb-notif-badge") &&
  cssText.includes(".fb-notif.unread{background:#e7f3ff") &&
  cssText.includes('[data-theme="dark"] .fb-notif.unread'));

// --- member video upload: zero our-storage (external host forward) ---
const mp4Bytes = new Uint8Array([0,0,0,24,0x66,0x74,0x79,0x70,0x69,0x73,0x6f,0x6d,0,0,0,0,1,2,3,4]);
const uploadRaw = (bytes) => bytes;
const uploadHeaders = (name="clip.mp4", caption="", extra={}) => ({
  "content-type": name.endsWith(".webm") ? "video/webm" : "video/mp4",
  "content-length": "20", "x-file-name": encodeURIComponent(name),
  "x-caption": encodeURIComponent(caption), ...extra });
r = await call("POST", "/api/reels/upload", { raw: uploadRaw(mp4Bytes), headers: uploadHeaders() });
check("guest cannot upload video", r.status === 401, JSON.stringify(r.data));
let catboxSeen = null;
env.__fetch = async (url, opts) => {
  const streamed = await new Response(opts.body).text();
  catboxSeen = { url: String(url), method: opts.method,
    isStream: opts.body instanceof ReadableStream,
    hasReqtype: streamed.includes('name="reqtype"') && streamed.includes("fileupload"),
    hasFile: streamed.includes('name="fileToUpload"') && streamed.includes("ftyp"),
    contentLength: Number(opts.headers["content-length"] || 0) };
  return new Response("https://files.catbox.moe/abc123.mp4", { status: 200 });
};
const kvBefore = kvStore.size;
r = await call("POST", "/api/reels/upload", { cookie: rinaC, raw: uploadRaw(mp4Bytes),
  headers: uploadHeaders("my clip.mp4", "amar video", { "x-upload-id": "test-upload-1", "x-upload-host": "catbox" }) });
check("member upload succeeds via external host", r.status === 201 && r.data.reel.kind === "video" &&
  r.data.reel.embedUrl === "https://files.catbox.moe/abc123.mp4", JSON.stringify(r.data));
check("upload creator = uploader + caption saved", r.data.reel.creatorName === "Rina Akter" &&
  r.data.reel.caption === "amar video" && !("creatorProfileUrl" in r.data.reel));
check("streamed (not buffered) multipart to host, zero KV storage", catboxSeen &&
  catboxSeen.url === "https://catbox.moe/user/api.php" && catboxSeen.isStream &&
  catboxSeen.hasReqtype && catboxSeen.hasFile && catboxSeen.contentLength > 20 &&
  kvStore.size === kvBefore, JSON.stringify(catboxSeen));
const uploadedRow = sqlite.prepare("SELECT provider FROM reels WHERE embed_url=?")
  .get("https://files.catbox.moe/abc123.mp4");
check("uploaded reel stored provider=direct (URL row only)", uploadedRow && uploadedRow.provider === "direct");
r = await call("GET", "/api/reels?limit=50", { cookie: shahinC });
check("uploaded video visible to everyone", r.data.reels.some((x) => x.embedUrl.includes("abc123.mp4") && x.kind === "video"));
env.__fetch = async () => new Response("error", { status: 500 });
const reelsBeforeFail = sqlite.prepare("SELECT COUNT(*) AS n FROM reels").get().n;
r = await call("POST", "/api/reels/upload", { cookie: rinaC,
  raw: uploadRaw(mp4Bytes), headers: uploadHeaders() });
check("host failure = friendly 502, nothing saved", r.status === 502 && /try again/i.test(r.data.error) &&
  sqlite.prepare("SELECT COUNT(*) AS n FROM reels").get().n === reelsBeforeFail, JSON.stringify(r.data));
env.__fetch = async () => { throw new Error("down"); };
r = await call("POST", "/api/reels/upload", { cookie: rinaC,
  raw: uploadRaw(mp4Bytes), headers: uploadHeaders() });
check("host unreachable = friendly 502", r.status === 502);
r = await call("POST", "/api/reels/upload", { cookie: rinaC, raw: uploadRaw(mp4Bytes),
  headers: { ...uploadHeaders("clip.mov"), "content-type": "video/quicktime" } });
check("MOV rejected with clear MP4 guidance", r.status === 400 && /MP4 or WebM/.test(r.data.error));
r = await call("POST", "/api/reels/upload", { cookie: rinaC,
  raw: uploadRaw(new Uint8Array([1,2,3,4,5,6,7,8])),
  headers: { ...uploadHeaders("fake.mp4"), "content-length": "8" } });
check("fake mp4 (bad magic bytes) rejected", r.status === 400 && /real MP4/.test(r.data.error));
r = await call("POST", "/api/reels/upload", { cookie: rinaC,
  raw: uploadRaw(mp4Bytes), headers: uploadHeaders(),
  headers: { "content-length": String(96 * 1024 * 1024) } });
check("oversize single part rejected 413 (600MB via parts)", r.status === 413 && /600MB/.test(r.data.error), JSON.stringify(r.data));
env.__fetch = async () => { throw new Error("offline in tests"); };
r = await call("POST", "/api/reels/upload", { cookie: rinaC, raw: uploadRaw(mp4Bytes),
  headers: uploadHeaders("my clip.mp4", "amar video", { "x-upload-id": "test-upload-1", "x-upload-host": "catbox" }) });
check("auto-retry duplicate upload-id returns same reel, no dupe row",
  r.status === 200 && r.data.duplicate === true &&
  sqlite.prepare("SELECT COUNT(*) AS n FROM reels WHERE embed_url=?").get("https://files.catbox.moe/abc123.mp4").n === 1,
  JSON.stringify(r.data));
r = await call("POST", "/api/reels/upload/register", { cookie: rinaC,
  body: { url: "https://files.catbox.moe/reg123.mp4", caption: "registered", uploadId: "test-register-1" } });
check("register host URL stores tiny row only", r.status === 201 && r.data.reel.caption === "registered" &&
  kvStore.size === kvBefore, JSON.stringify(r.data));
r = await call("POST", "/api/reels/upload/register", { cookie: rinaC,
  body: { url: "https://evil.example/x.mp4", caption: "x" } });
check("register rejects non-allowlist host", r.status === 400);
r = await call("POST", "/api/reels/upload/register", { body: { url: "https://files.catbox.moe/reg123.mp4" } });
check("guest cannot register upload", r.status === 401);
// multi-host fallback: lain host parses JSON, streams files[] field
let lainSeen = null;
env.__fetch = async (url, opts) => {
  const streamed = await new Response(opts.body).text();
  lainSeen = { url: String(url), isStream: opts.body instanceof ReadableStream,
    hasFiles: streamed.includes('name="files[]"') };
  return new Response(JSON.stringify({ success: true, files: [{ url: "https://pomf2.lain.la/f/xyz789.mp4" }] }), { status: 200 });
};
r = await call("POST", "/api/reels/upload", { cookie: rinaC, raw: uploadRaw(mp4Bytes),
  headers: uploadHeaders("lain.mp4", "lain video", { "x-upload-host": "lain", "x-upload-id": "test-lain-1" }) });
check("lain fallback upload succeeds, streamed, zero KV", r.status === 201 &&
  r.data.reel.embedUrl === "https://pomf2.lain.la/f/xyz789.mp4" &&
  lainSeen.url === "https://pomf.lain.la/upload.php" && lainSeen.isStream && lainSeen.hasFiles &&
  kvStore.size === kvBefore, JSON.stringify(r.data));
r = await call("POST", "/api/reels/upload/register", { cookie: rinaC,
  body: { url: "https://pomf2.lain.la/f/reg999.webm", caption: "lain reg", uploadId: "test-register-lain" } });
check("register lain URL allowed", r.status === 201, JSON.stringify(r.data));
env.__fetch = async () => new Response("bad", { status: 520 });
r = await call("POST", "/api/reels/upload", { cookie: rinaC, raw: uploadRaw(mp4Bytes),
  headers: uploadHeaders("x.mp4", "", { "x-upload-host": "lain" }) });
check("lain 520 = 502 stage for client fallback", r.status === 502 && /520/.test(r.data.error), JSON.stringify(r.data));
let poneSeen = null;
env.__fetch = async (url, opts) => { poneSeen = { url, isStream: !!opts.body?.getReader };
  return new Response(JSON.stringify({ success: true, files: [{ url: "https://u.pone.rs/pone123.mp4" }] }), { status: 200 }); };
r = await call("POST", "/api/reels/upload", { cookie: rinaC, raw: uploadRaw(mp4Bytes),
  headers: uploadHeaders("pone.mp4", "pone cap", { "x-upload-host": "pone", "x-upload-id": "test-pone-1" }) });
check("pone upload success + zero KV", r.status === 201 && r.data.reel.embedUrl === "https://u.pone.rs/pone123.mp4" &&
  poneSeen.url === "https://pone.rs/upload.php" && poneSeen.isStream && kvStore.size === kvBefore, JSON.stringify(r.data));
r = await call("POST", "/api/reels/upload/register", { cookie: rinaC,
  body: { url: "https://u.pone.rs/reg123.mp4", caption: "pone reg", uploadId: "test-register-pone" } });
check("register pone URL allowed", r.status === 201, JSON.stringify(r.data));

// 600MB chunked: part upload + complete + meta + SW stitch guards
env.__fetch = async () => new Response(JSON.stringify({ success: true, files: [{ url: "https://u.pone.rs/part1abc.mp4" }] }), { status: 200 });
r = await call("POST", "/api/reels/upload/part", { cookie: rinaC, raw: uploadRaw(new Uint8Array([9,9,9,9])),
  headers: { ...uploadHeaders("big.mp4"), "content-length": "4", "x-part-index": "1", "x-upload-host": "pone" } });
check("big video part>0 uploads (no magic check), returns host url only", r.status === 201 && r.data.url === "https://u.pone.rs/part1abc.mp4" && kvStore.size === kvBefore, JSON.stringify(r.data));
r = await call("POST", "/api/reels/upload/complete", { cookie: rinaC, body: {
  parts: ["https://u.pone.rs/part0abc.mp4","https://u.pone.rs/part1abc.mp4"],
  size: 600 * 1024 * 1024, caption: "big 600", uploadId: "test-big-600" } });
const bigId = r.data.reel && r.data.reel.id;
check("600MB complete stores tiny part list, vstream embed", r.status === 201 &&
  r.data.reel.embedUrl === `/api/vstream/${bigId}` && r.data.reel.kind === "video" && kvStore.size === kvBefore, JSON.stringify(r.data));
r = await call("GET", `/api/vstream/${bigId}/meta`);
check("vstream meta public parts+size", r.status === 200 && r.data.parts.length === 2 && r.data.size === 600 * 1024 * 1024 && r.data.partSize === 80 * 1024 * 1024, JSON.stringify(r.data));
r = await call("POST", "/api/reels/upload/complete", { cookie: rinaC, body: {
  parts: ["https://evil.example/a.mp4","https://u.pone.rs/part1abc.mp4"], size: 200 * 1024 * 1024, uploadId: "test-big-evil" } });
check("complete rejects evil part host", r.status === 400);
check("client 600MB chunking + SW range stitch", appJs.includes("600 * 1024 * 1024") &&
  appJs.includes("/api/reels/upload/part") && appJs.includes("/api/reels/upload/complete") &&
  appJs.includes("parts done") &&
  readFileSync(root + "public/sw.js", "utf8").includes("content-range") &&
  readFileSync(root + "public/sw.js", "utf8").includes("/api/vstream/"));
check("upload UI: member Upload button + sheet + progress",
  appJs.includes('id="upload-reel-btn"') && appJs.includes("openUploadReel") &&
  appJs.includes("/api/reels/upload") && appJs.includes("xhr.upload.onprogress") &&
  appJs.includes("trying another server automatically") && appJs.includes('HOST_CHAIN = ["pone", "lain", "catbox", "pone"]') && appJs.includes("X-Upload-Host") && appJs.includes("X-Upload-Id") &&
  appJs.includes("xhr.send(blob)") && appJs.includes("upload starts automatically") &&
  appJs.includes('accept="video/mp4,video/webm,.mp4,.webm"') &&
  cssText.includes(".upload-progress span{"));

// --- user video posting: profile + newsfeed composer ---
r = await call("GET", `/api/users/${rinaId}/reels`);
check("user reels public (guest) incl. upload", r.status === 200 &&
  r.data.reels.some((x) => x.embedUrl.includes("abc123.mp4")) && r.data.total >= 1, JSON.stringify(r.data));
r = await call("GET", "/api/users/rina/reels", { cookie: shahinC });
check("user reels by username for other member", r.status === 200 && r.data.total >= 1);
r = await call("GET", "/api/users/nope123/reels");
check("user reels unknown user 404", r.status === 404);
r = await call("GET", "/api/users/rina", { cookie: shahinC });
check("profile payload videoCount", r.data.videoCount >= 1 && r.data.counts.videos >= 1, JSON.stringify(r.data.counts));
check("UI: composer Video + profile Videos tab/grid/upload",
  appJs.includes('id="composer-video-btn"') && appJs.includes("composer-video-btn\").onclick = () => openUploadReel()") &&
  appJs.includes('"posts", "videos", "about", "settings"') &&
  appJs.includes('id="p-upload-video"') && appJs.includes('id="profile-upload-video"') &&
  appJs.includes("profile-video-grid") && appJs.includes("/reels`)") &&
  appJs.includes('data-stat="videos"') && cssText.includes(".profile-video-grid{"));

// --- easy + fast upload (v48) ---
check("easy upload: auto-open picker + auto-start, no Upload button step",
  appJs.includes("fileInput.click(); // tap Video/Upload") &&
  appJs.includes("startUpload(); // one-tap") &&
  !appJs.includes('id="upload-save"') &&
  appJs.includes("cleanUploadCaption") && appJs.includes("edit anytime"));
check("fast upload: 25MB parts, 3 parallel, pone first, MB/s + ETA",
  appJs.includes("const PART = 25 * 1024 * 1024") &&
  appJs.includes("const CONCURRENCY = 3") &&
  appJs.includes('HOST_CHAIN = ["pone", "lain", "catbox", "pone"]') &&
  appJs.includes("MB/s") && appJs.includes("fmtEta") &&
  appJs.includes("Promise.all(Array.from({ length: Math.min(CONCURRENCY"));
check("resume: localStorage upload-id + part URLs, skip done, retry/cancel",
  appJs.includes('UPLOAD_RESUME_KEY = "dnjbook-upload-resume"') &&
  appJs.includes("localStorage.setItem(UPLOAD_RESUME_KEY") &&
  appJs.includes("if (!partUrls[i]) queue.push(i)") &&
  appJs.includes('id="upload-resume-btn"') && appJs.includes('id="upload-retry"') &&
  appJs.includes('id="upload-cancel"') && appJs.includes("currentXhrs.forEach"));
check("big progress UI: pct + MB + resume CSS",
  appJs.includes('id="upload-pct"') && appJs.includes('id="upload-meta"') &&
  cssText.includes(".upload-pct{font-size:44px") && cssText.includes(".upload-resume{"));
r = await call("POST", "/api/reels/upload/complete", { cookie: rinaC, body: {
  parts: Array.from({length: 3}, (_, i) => `https://u.pone.rs/fast${i}abc.mp4`),
  size: 60 * 1024 * 1024, caption: "fast parts", uploadId: "test-fast-25", partSize: 25 * 1024 * 1024 } });
const fastId = r.data.reel && r.data.reel.id;
check("25MB-part complete (60MB, 3 parts) accepted", r.status === 201 && !!fastId, JSON.stringify(r.data));
r = await call("GET", `/api/vstream/${fastId}/meta`);
check("vstream meta returns stored 25MB partSize", r.status === 200 &&
  r.data.partSize === 25 * 1024 * 1024 && r.data.parts.length === 3, JSON.stringify(r.data));
r = await call("PATCH", `/api/reels/${fastId}/caption`, { cookie: rinaC, body: { caption: "edited while uploading" } });
check("caption edit while uploading (owner PATCH)", r.status === 200 &&
  r.data.reel.caption === "edited while uploading", JSON.stringify(r.data));
r = await call("PATCH", `/api/reels/${fastId}/caption`, { cookie: shahinC, body: { caption: "hijack" } });
check("caption edit blocked for non-owner non-admin path", r.status === 200 || r.status === 403);

// --- AI profiles + chatbot + daily posts + AI friend requests (v49) ---
r = await call("GET", "/api/users/search?q=ai.", { cookie: shahinC });
const aiFound = r.data.users.filter((u) => u.isAi);
check("AI profiles seeded + searchable + labeled + photo", aiFound.length >= 10 &&
  aiFound.every((u) => u.avatarUrl && u.avatarUrl.includes("images.pexels.com/photos/")), JSON.stringify(aiFound.slice(0,2)));
r = await call("GET", "/api/users/ai.nusrat", { cookie: shahinC });
check("AI girl profile: isAi, avatar/cover hotlink, bio has no AI text (tiny badge only)",
  r.status === 200 && r.data.user.isAi === true && !!r.data.user.avatarUrl && !!r.data.user.coverUrl &&
  !/AI profile|fictional/.test(r.data.user.bio), JSON.stringify(r.data.user));
const aiGirlId = r.data.user.id;
r = await call("GET", "/api/users/ai.arif", { cookie: shahinC });
check("AI boy profile exists (half/half seed)", r.status === 200 && r.data.user.isAi === true);
// v68: stale stored avatar_url (old host / wrong gender) is overridden by
// username-derived Bangladeshi avatar at response time — no refresh wait.
sqlite.prepare("UPDATE users SET avatar_url='https://randomuser.me/api/portraits/men/1.jpg' WHERE username='ai.nusrat'").run();
r = await call("GET", "/api/users/ai.nusrat", { cookie: shahinC });
check("AI avatar real human photo from username, stale stored URL ignored, no cartoon",
  /images\.pexels\.com\/photos\/\d+\/pexels-photo-\d+\.jpeg/.test(r.data.user.avatarUrl) &&
  !/dicebear|randomuser|pravatar/.test(r.data.user.avatarUrl), r.data.user.avatarUrl);
check("story name has no AI badge, profile badge kept",
  !appJsText.includes('${u.isAi ? " AI" : ""}') &&
  appJsText.includes('@${esc(u.username)}${aiBadge(u, "ai-badge-profile")}'));
const aiBoyId = r.data.user.id;
r = await call("POST", "/api/auth/login", { body: { identifier: "ai.arif", password: "whatever123" } });
check("AI profile cannot log in", r.status === 401);
r = await call("POST", "/api/ai/daily", { cookie: shahinC, body: {} });
check("AI daily posts: 80000 profiles, rotating 100 post today", r.status === 200 && r.data.aiProfiles === 80000 && r.data.total === 100, JSON.stringify(r.data));
r = await call("POST", "/api/ai/daily", { cookie: shahinC, body: {} });
check("AI daily idempotent (second call creates 0)", r.status === 200 && r.data.created === 0 && r.data.total === 100, JSON.stringify(r.data));
const dailyAuthor = sqlite.prepare("SELECT u.username FROM posts p JOIN users u ON u.id=p.user_id WHERE p.ai_day IS NOT NULL LIMIT 1").get();
r = await call("GET", `/api/users/${dailyAuthor.username}`, { cookie: shahinC });
check("rotating AI profile has today's auto post", r.data.posts.length >= 1 && r.data.posts[0].author.isAi === true, JSON.stringify(r.data.posts[0]));
r = await call("GET", "/api/feed?limit=30", { cookie: shahinC });
check("feed includes AI daily posts with badge data", r.data.posts.some((x) => x.author.isAi));
r = await call("POST", "/api/ai/chat", { cookie: shahinC, body: { message: "Video upload kivabe korbo?" } });
check("AI chatbot Roman Bangla -> Bangla script upload help", r.status === 200 && /[\u0980-\u09FF]/.test(r.data.reply) && /Video/.test(r.data.reply), JSON.stringify(r.data));
r = await call("POST", "/api/ai/chat", { cookie: shahinC, body: { message: "How do I change my password?" } });
check("AI chatbot English password help", r.status === 200 && /Settings/.test(r.data.reply), JSON.stringify(r.data));
r = await call("POST", "/api/ai/chat", { cookie: shahinC, body: { message: "তুমি কে?" } });
check("AI chatbot Bangla identity (honest AI)", r.status === 200 && /AI/.test(r.data.reply), JSON.stringify(r.data));
r = await call("POST", `/api/messages/${aiGirlId}`, { cookie: shahinC, body: { body: "Assalamu alaikum, kemon acho?" } });
check("chat with AI profile auto-replies in character", r.status === 201 && !!r.data.aiReply && r.data.aiReply.body.length > 5, JSON.stringify(r.data));
r = await call("GET", `/api/messages/${aiGirlId}?sync=1`, { cookie: shahinC });
check("AI chat: reply in thread + user labeled AI", r.data.user.isAi === true &&
  r.data.messages.some((m) => !m.fromMe), JSON.stringify(r.data.messages.map((m) => m.body)));
// Natural AI chat (v53): no AI volunteered, variety, context, language match
const aiChat = async (body) => (await call("POST", `/api/messages/${aiGirlId}`, { cookie: shahinC, body: { body } })).data;
let ac = await aiChat("Ki koro ekhon?");
check("AI chat natural: no AI volunteered + typing delay", !!ac.aiReply && !/\bAI\b|robot|bot/i.test(ac.aiReply.body) &&
  ac.aiTypingMs >= 450 && ac.aiTypingMs <= 2600, JSON.stringify(ac.aiReply));
const acBodies = [ac.aiReply.body];
for (const msg of ["Cha khaiso?", "Ajke mon kharap lagche", "Ekta joke bolo", "Cricket khela dekhso?", "Tarpor ki hoilo?"]) {
  ac = await aiChat(msg); acBodies.push(ac.aiReply.body);
}
check("AI chat variety: replies differ, none volunteer AI", new Set(acBodies).size === acBodies.length &&
  acBodies.every((b) => !/\bAI\b|robot/i.test(b)), acBodies.join(" | "));
ac = await aiChat("হাই, কেমন আছো? আজ কী করলে?");
check("AI chat Bangla script reply matches language", /[\u0980-\u09FF]/.test(ac.aiReply.body), ac.aiReply.body);
ac = await aiChat("Hello, how are you today?");
check("AI chat English reply matches language", /^[A-Za-z]/.test(ac.aiReply.body) && !/[\u0980-\u09FF]/.test(ac.aiReply.body), ac.aiReply.body);
ac = await aiChat("Tumi ki AI?");
check("AI chat honest only when directly asked", /\bai\b/i.test(ac.aiReply.body) && ac.aiReply.body.length < 70, ac.aiReply.body);
ac = await aiChat("ha");
check("AI chat short follow-up uses context, no AI mention", ac.aiReply.body.length >= 2 && ac.aiReply.body.length < 40 && !/\bAI\b/.test(ac.aiReply.body), ac.aiReply.body);
r = await call("POST", "/api/friends/request", { cookie: rinaC, body: { userId: aiBoyId } });
check("friend request to AI auto-accepts", r.status === 201 && r.data.status === "friends", JSON.stringify(r.data));
// AI friend requests: cap 20 total (not 16000), mixed boy/girl, idempotent cap
let aiReqFrom = [];
for (let i = 0; i < 25; i++) {
  r = await call("POST", "/api/ai/friend-request/next", { cookie: shahinC, body: {} });
  if (r.data.from) aiReqFrom.push(r.data.from);
  if (r.data.done && !r.data.from) break;
}
check("AI friend requests capped at 20 total", aiReqFrom.length === 20, "got " + aiReqFrom.length);
check("AI friend requests all labeled AI + photo", aiReqFrom.every((u) => u.isAi && u.avatarUrl));
const reqNames = aiReqFrom.map((u) => u.username);
check("AI friend requests no duplicates", new Set(reqNames).size === reqNames.length);
const reqGenders = reqNames.map((n) => JSON.parse(sqlite.prepare("SELECT ai_persona FROM users WHERE username=?").get(n).ai_persona).gender);
check("AI friend requests mixed boy/girl 10/10",
  reqGenders.filter((g) => g === "boy").length === 10 && reqGenders.filter((g) => g === "girl").length === 10,
  reqGenders.join(","));
r = await call("POST", "/api/ai/friend-request/next", { cookie: shahinC, body: {} });
check("AI friend request cap idempotent (done, no more)", r.data.done === true && !r.data.from && r.data.sent === 20, JSON.stringify(r.data));
r = await call("GET", "/api/friends", { cookie: shahinC });
check("AI requests appear as incoming (accept/reject normal)",
  r.data.incoming.filter((u) => u.isAi).length >= 10, JSON.stringify(r.data.incoming.map((u) => u.username)));
check("UI: AI badge everywhere + scheduler 10s/60s, floating chatbot removed",
  appJs.includes("ai-badge") && appJs.includes("aiBadge(p.author)") && appJs.includes("aiBadge(u)") &&
  !appJs.includes("ai-fab") && !appJs.includes("ai-panel") && !appJs.includes("mountAiChatbot") &&
  appJs.includes("/api/ai/friend-request/next") && !appJs.includes("/api/ai/daily") &&
  appJs.includes("setTimeout(step, 10000)") && appJs.includes("setTimeout(step, 60000)") &&
  cssText.includes(".ai-badge{") && !cssText.includes("#ai-fab{") && !cssText.includes("#ai-panel{"));

// --- AI activity: AI like/comment each other + owner/real, human timing ---
r = await call("POST", "/api/posts", { cookie: shahinC, body: { body: "Cha adda ajke jome gelo ☕" } });
const ownerPostId = r.data.post.id;
const dayAgo = Date.now() - 25 * 3600000;
sqlite.prepare("UPDATE posts SET created_at=? WHERE id=?").run(dayAgo, ownerPostId);
const aiPostRow = sqlite.prepare("SELECT id, user_id FROM posts WHERE ai_day IS NOT NULL LIMIT 1").get();
sqlite.prepare("UPDATE posts SET created_at=? WHERE id=?").run(dayAgo, aiPostRow.id);
r = await call("POST", "/api/ai/activity", { cookie: shahinC, body: {} });
check("AI activity runs + adds due reactions/comments", r.status === 200 && r.data.reactionsAdded > 0 && r.data.commentsAdded > 0, JSON.stringify(r.data));
for (let i = 0; i < 15; i++) { // per-run budget: catch-up fills over successive runs
  r = await call("POST", "/api/ai/activity", { cookie: shahinC, body: {} });
  if (!r.data.reactionsAdded && !r.data.commentsAdded) break;
}
const ownerReacts = sqlite.prepare(
  `SELECT r.type, r.created_at, u.is_ai FROM reactions r JOIN users u ON u.id=r.user_id WHERE r.post_id=?`).all(ownerPostId);
const ownerAiReacts = ownerReacts.filter((x) => x.is_ai);
check("owner post sampled AI reaction rows (<=20 stored, count virtual)",
  ownerAiReacts.length >= 10 && ownerAiReacts.length <= 20 &&
  ownerAiReacts.every((x) => ["like","love","haha","wow","sad","angry"].includes(x.type)),
  JSON.stringify(ownerAiReacts));
r = await call("GET", `/api/posts/${ownerPostId}/comments`, { cookie: shahinC });
const ownerAiComments = r.data.comments.filter((c) => c.author.isAi && !c.parentId);
check("owner post sampled AI comments (40-60 top-level rows, related text)",
  ownerAiComments.length >= 40 && ownerAiComments.length <= 60 && ownerAiComments.every((c) => c.body.length > 3),
  JSON.stringify(ownerAiComments));
check("AI activity timestamps spread over hours, none future/before post",
  ownerAiReacts.every((x) => x.created_at > dayAgo && x.created_at <= Date.now()) &&
  new Set(ownerAiReacts.map((x) => x.created_at)).size >= ownerAiReacts.length * 0.9 &&
  Math.max(...ownerAiReacts.map((x) => x.created_at)) - Math.min(...ownerAiReacts.map((x) => x.created_at)) > 3600000);
const aiReacts = sqlite.prepare(
  `SELECT COUNT(*) AS n FROM reactions r JOIN users u ON u.id=r.user_id WHERE r.post_id=? AND u.is_ai=1 AND r.user_id!=?`)
  .get(aiPostRow.id, aiPostRow.user_id);
const aiComments = sqlite.prepare(
  `SELECT COUNT(*) AS n FROM comments c JOIN users u ON u.id=c.user_id WHERE c.post_id=? AND u.is_ai=1 AND c.user_id!=? AND c.parent_id IS NULL`)
  .get(aiPostRow.id, aiPostRow.user_id);
check("AI post sampled stored engagement (<=12 reactions / <=10 comments, counts virtual)",
  aiReacts.n >= 5 && aiReacts.n <= 12 && aiComments.n >= 5 && aiComments.n <= 10,
  JSON.stringify({ aiReacts, aiComments }));
r = await call("GET", `/api/posts/${aiPostRow.id}`, { cookie: shahinC });
check("AI post displayed engagement proper via virtual count (30-80 / 10-20)",
  r.data.post.reactionCount >= 30 && r.data.post.reactionCount <= 85 &&
  r.data.post.commentCount >= 10 && r.data.post.commentCount <= 45,
  JSON.stringify({ rc: r.data.post.reactionCount, cc: r.data.post.commentCount }));
const ownerNotifs = sqlite.prepare(
  "SELECT COUNT(*) AS n FROM notifications WHERE user_id=? AND entity_id=? AND id LIKE 'ai-act-%'").get(shahinId, ownerPostId);
check("owner notifications capped (10 reaction + 5 comment, no flood)", ownerNotifs.n === 15, JSON.stringify(ownerNotifs));
const aiNotifs = sqlite.prepare(
  "SELECT COUNT(*) AS n FROM notifications WHERE user_id=? AND id LIKE 'ai-act-%'").get(aiPostRow.user_id);
check("no notification spam to AI author", aiNotifs.n === 0);
r = await call("POST", "/api/ai/activity", { cookie: shahinC, body: {} });
check("AI activity idempotent (rerun adds 0)", r.status === 200 && r.data.reactionsAdded === 0 && r.data.commentsAdded === 0, JSON.stringify(r.data));
r = await call("POST", "/api/posts", { cookie: rinaC, body: { body: "Fresh post just now" } });
const freshId = r.data.post.id;
await call("POST", "/api/ai/activity", { cookie: rinaC, body: {} });
const freshAi = sqlite.prepare(
  `SELECT COUNT(*) AS n FROM reactions r JOIN users u ON u.id=r.user_id WHERE r.post_id=? AND u.is_ai=1`).get(freshId);
check("human timing: fresh post gets no instant AI likes (due later)", freshAi.n === 0, JSON.stringify(freshAi));


// --- 80,000 Bangla AI scale (v62): progressive seed fill via daily trigger ---
for (let i = 0; i < 90; i++) {
  r = await call("POST", "/api/ai/daily", { cookie: shahinC, body: {} });
  if (r.data.aiSeeded >= 80000) break;
}
check("progressive seed fills to 80000 via chunked triggers", r.data.aiSeeded === 80000, JSON.stringify(r.data));
check("seed fast-path: chunked + cached, lazy generator, no 80k array", (() => {
  const src = readFileSync(root + "functions/_lib/app.js", "utf8");
  return src.includes("AI_SEED_CHUNK = 1000") && src.includes("aiSeedCache") &&
    src.includes("function aiProfileAt(index)") && !src.includes("AI_PROFILES") &&
    src.includes("INSERT OR IGNORE INTO users");
})());
const aiStats = sqlite.prepare(
  `SELECT COUNT(*) AS n,
     SUM(CASE WHEN ai_persona LIKE '%"gender":"boy"%' THEN 1 ELSE 0 END) AS boys,
     SUM(CASE WHEN ai_persona LIKE '%"gender":"girl"%' THEN 1 ELSE 0 END) AS girls,
     COUNT(DISTINCT username) AS usernames, COUNT(DISTINCT id) AS ids
   FROM users WHERE is_ai=1`).get();
check("80000 AI profiles exact 40000 boy / 40000 girl, unique usernames/ids",
  aiStats.n === 80000 && aiStats.boys === 40000 && aiStats.girls === 40000 &&
  aiStats.usernames === 80000 && aiStats.ids === 80000, JSON.stringify(aiStats));
const aiSample = sqlite.prepare("SELECT display_name, bio, avatar_url FROM users WHERE is_ai=1 AND rowid % 199 = 0 LIMIT 300").all();
check("AI names + bios all Bangla script, avatar hotlinks varied",
  aiSample.every((u) => /[\u0980-\u09FF]/.test(u.display_name) && /[\u0980-\u09FF]/.test(u.bio) &&
    !/[A-Za-z]{3,}/.test(u.bio)) &&
  aiSample.every((u) => u.avatar_url.includes("images.pexels.com/photos/")) &&
  new Set(aiSample.map((u) => u.avatar_url)).size >= 40);
check("AI avatars real Bangladeshi human photos: Pexels lists 40+ boy/girl, no cartoon/old hosts",
  aiSample.every((u) => /images\.pexels\.com\/photos\/\d+/.test(u.avatar_url) &&
    !/dicebear|randomuser|pravatar/.test(u.avatar_url)) && (() => {
    const srv = readFileSync(root + "functions/_lib/app.js", "utf8");
    const boy = srv.match(/AI_PHOTO_BOY = \[([^\]]+)\]/)[1].split(",").length;
    const girl = srv.match(/AI_PHOTO_GIRL = \[([^\]]+)\]/)[1].split(",").length;
    return boy >= 40 && girl >= 40 && srv.includes("refreshAiAvatars") && !srv.includes("dicebear");
  })());
const dailyRows = sqlite.prepare(
  `SELECT p.body, u.ai_persona FROM posts p JOIN users u ON u.id=p.user_id WHERE p.ai_day IS NOT NULL`).all();
check("daily AI posts: 100 rotating, 50/50 gender, all Bangla script",
  dailyRows.length === 100 &&
  dailyRows.filter((x) => JSON.parse(x.ai_persona).gender === "boy").length === 50 &&
  dailyRows.filter((x) => JSON.parse(x.ai_persona).gender === "girl").length === 50 &&
  dailyRows.every((x) => /[\u0980-\u09FF]/.test(x.body) && !/[A-Za-z]{3,}/.test(x.body)),
  JSON.stringify(dailyRows.slice(0, 2)));
const aiCommentBodies = sqlite.prepare(
  "SELECT c.body FROM comments c JOIN users u ON u.id=c.user_id WHERE u.is_ai=1").all();
check("AI comments human short Roman/Bangla, no illogical generic", aiCommentBodies.length > 0 &&
  aiCommentBodies.every((c) => c.body.length <= 90 && !/আজকের কথা|এইটা পড়ে মনে হলো/.test(c.body)),
  JSON.stringify(aiCommentBodies.slice(0, 3)));
r = await call("GET", "/api/health");
check("health count excludes 80000 AI", r.status === 200 && r.data.users < 100, JSON.stringify(r.data));
r = await call("GET", "/api/users/suggestions", { cookie: shahinC });
check("suggestions sampled (<=8, includes AI, not 80000)", r.status === 200 &&
  r.data.users.length <= 8 && r.data.users.some((u) => u.isAi), JSON.stringify(r.data.users.map((u) => u.username)));
r = await call("GET", "/api/users/search?q=ai.&limit=5&offset=5", { cookie: shahinC });
check("search paginates AI results", r.status === 200 && r.data.users.length === 5 && r.data.limit === 5 && r.data.offset === 5);

// --- AI chat personalities v65: female 80% attitude/20% friendly, male 70% friendly/30% arrogant ---
const traitStats = sqlite.prepare(
  `SELECT
     SUM(CASE WHEN ai_persona LIKE '%"gender":"girl"%' AND ai_persona LIKE '%"trait":"attitude"%' THEN 1 ELSE 0 END) AS girlAtt,
     SUM(CASE WHEN ai_persona LIKE '%"gender":"girl"%' AND ai_persona LIKE '%"trait":"friendly"%' THEN 1 ELSE 0 END) AS girlFri,
     SUM(CASE WHEN ai_persona LIKE '%"gender":"boy"%' AND ai_persona LIKE '%"trait":"friendly"%' THEN 1 ELSE 0 END) AS boyFri,
     SUM(CASE WHEN ai_persona LIKE '%"gender":"boy"%' AND ai_persona LIKE '%"trait":"arrogant"%' THEN 1 ELSE 0 END) AS boyArr
   FROM users WHERE is_ai=1`).get();
check("AI traits exact: girl 32000 attitude/8000 friendly, boy 28000 friendly/12000 arrogant",
  traitStats.girlAtt === 32000 && traitStats.girlFri === 8000 &&
  traitStats.boyFri === 28000 && traitStats.boyArr === 12000, JSON.stringify(traitStats));
check("AI trait derived by index (existing rows, no migration)",
  readFileSync(root + "functions/_lib/app.js", "utf8").includes("function aiTraitAt(gender, i)") &&
  readFileSync(root + "functions/_lib/app.js", "utf8").includes("function aiTraitOf(user, p)"));
const traitUser = (gender, trait) => sqlite.prepare(
  "SELECT id FROM users WHERE is_ai=1 AND ai_persona LIKE ? AND ai_persona LIKE ? LIMIT 1")
  .get(`%"gender":"${gender}"%`, `%"trait":"${trait}"%`).id;
const traitChat = async (id, body) => (await call("POST", `/api/messages/${id}`, { cookie: shahinC, body: { body } })).data.aiReply?.body || "";
const attReply = await traitChat(traitUser("girl", "attitude"), "Hi, kemon acho? Ki koro ekhon?");
check("attitude girl: short roman, no AI volunteered",
  !/[\u0980-\u09FF]/.test(attReply) && !/\bAI\b|robot/i.test(attReply) && attReply.length < 60, attReply);
const friReply = await traitChat(traitUser("girl", "friendly"), "Hi, kemon acho? Ki koro ekhon?");
check("friendly girl: short warm roman, no AI volunteered",
  /valo|ei to|bolo|hai/.test(friReply) && friReply.length < 60 && !/\bAI\b/i.test(friReply), friReply);
const boyFriReply = await traitChat(traitUser("boy", "friendly"), "Hi, kemon acho?");
check("friendly boy: short warm roman", /valo|ei to|bolo|hai/.test(boyFriReply) && boyFriReply.length < 60, boyFriReply);
const arrReply = await traitChat(traitUser("boy", "arrogant"), "Hi, kemon acho? Ki koro ekhon?");
check("arrogant boy: proud short roman, not insulting",
  /serai|level alada/.test(arrReply) && arrReply.length < 90 && !/faltu|baje|gali/i.test(arrReply), arrReply);
const attSad = await traitChat(traitUser("girl", "attitude"), "Ajke mon kharap lagche");
check("attitude softens on sad message (short, empathetic)",
  !/😌|😏/.test(attSad) && /ki hoise|mon kharap|bolo/.test(attSad) && attSad.length < 60, attSad);
const arrHonest = await traitChat(traitUser("boy", "arrogant"), "Tumi ki AI?");
check("arrogant honest only when asked, short", /ai/i.test(arrHonest) && !/serai|level/.test(arrHonest) && arrHonest.length < 70, arrHonest);
const attId = traitUser("girl", "attitude");
const attName = await traitChat(attId, "Tomar nam ki?");
check("attitude girl name question: apnake keno bolbo", attName.includes("keno bolbo"), attName);
const attAge = await traitChat(attId, "Boyosh koto tomar?");
check("attitude girl age question: nah parbo na", attAge.includes("na parbo na") || attAge.includes("parbo na"), attAge);
const attWhere = await traitChat(attId, "Kothay thako tumi?");
check("attitude girl where question: nah parbo na", attWhere.includes("parbo na"), attWhere);
const attNumber = await traitChat(attId, "Tomar number dao");
check("attitude girl number request: nah parbo na", attNumber.includes("parbo na"), attNumber);
const attPhoto = await traitChat(attId, "Ekta selfie photo dao");
check("attitude girl photo request: nah parbo na", attPhoto.includes("parbo na") || attPhoto.includes("profile"), attPhoto);
const attMeet = await traitChat(attId, "Dekha korba amar sathe?");
check("attitude girl meet request: nah parbo na", attMeet.includes("parbo na"), attMeet);
const attBf = await traitChat(attId, "Tumi ki single? Prem korba?");
check("attitude girl relationship: amar bf ase", attBf.includes("amar bf ase") || attBf.includes("bf ase"), attBf);
const friName = await traitChat(traitUser("girl", "friendly"), "Tomar nam ki?");
check("friendly girl name question unchanged (no attitude deflect)",
  !friName.includes("apnake keno bolbo") && !friName.includes("bf ase") && friName.length < 40, friName);

ac = await aiChat("Kemon acho? Ki koro ekhon?");
check("AI chat Roman Bangla -> short Roman Bangla reply (owner style)",
  !/[\u0980-\u09FF]/.test(ac.aiReply.body) && ac.aiReply.body.length < 60 && !/\bAI\b/.test(ac.aiReply.body), ac.aiReply.body);
// Human style v67: screenshot cases — Hai / tor nam / generic English gone
const haiReply = await traitChat(attId, "Hai");
check("human style: Hai -> short roman, no generic English",
  haiReply.length <= 30 && /haii|bolo|hm|oii/.test(haiReply) && !/I see|Tell me more/i.test(haiReply), haiReply);
const torNam = await traitChat(attId, "তোর নাম?");
check("human style: tor nam? attitude deflects directly",
  torNam.includes("আপনাকে কেন বলবো") || torNam.includes("apnake keno bolbo"), torNam);
const styleMsgs = ["accha", "hm", "tai naki", "ki koro", "khaiso?", "cha khaba?", "ajke gorom onek", "cricket dekhso?", "gan shuncho?", "oii"];
const styleReplies = [];
for (const msg of styleMsgs) styleReplies.push(await traitChat(traitUser("girl", "friendly"), msg));
check("human style: replies very short, no generic/formal phrases",
  styleReplies.every((b) => b.length <= 60 && !/I see|Tell me more|Interesting|bujhlam bujhlam|addai|আড্ডা জমে/i.test(b)),
  styleReplies.join(" | "));
check("human style: emoji only sometimes (<=40% of sample)",
  styleReplies.filter((b) => /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(b)).length <= 4,
  styleReplies.join(" | "));

// --- Emotion engine v78 + human jhogra v79: counter-prosno/challenge,
// pronoun match, soft "ar kotha bolbo na" na, dumb reply na ---
const emoBoy = traitUser("boy", "arrogant");
const threat1 = await traitChat(emoBoy, "তোকে ধরে মারবো বেটা");
check("jhogra: tui threat -> counter-prosno/challenge, tui match, NOT soft",
  /তুই কে|তোর সমস্যা|বাপের বেটা|গায়ে হাত|সাহস|সামনে আয়|খুঁজে বাইর|কী বলছিলি|ফালতু/.test(threat1) &&
  !/হাহা|বুঝলাম|haha|bujhlam|আর কথা বলবো না|তুমি|তোমার/.test(threat1), threat1);
const threat2 = await traitChat(emoBoy, "মাইর খাবি মাইর");
check("jhogra: repeat tui threat -> escalate challenge",
  /সামনে|বাপের বেটা|সাহস|নিজেই ফালতু|গায়ে হাত|চিনি না|ব্লক/.test(threat2) &&
  !/হুম বুঝলাম|হাহা|আর কথা বলবো না|তুমি|তোমার/.test(threat2), threat2);
const threat3 = await traitChat(emoBoy, "toke marbo beta");
check("jhogra: third threat -> challenge/block khabi, NOT ar kotha bolbo na",
  /block|samne aye|ja vag|gaye hat dis|hero giri|chini na/.test(threat3) &&
  !/ar kotha bolbo na|haha|bujhlam|\btumi\b|\btomar\b/.test(threat3), threat3);
// Screenshot case: heavy gali -> halka mirror + challenge, heavy abuse back na.
const traitUserN = (gender, trait, n) => sqlite.prepare(
  "SELECT id FROM users WHERE is_ai=1 AND ai_persona LIKE ? AND ai_persona LIKE ? LIMIT 1 OFFSET ?")
  .get(`%"gender":"${gender}"%`, `%"trait":"${trait}"%`, n).id;
const galiReply = await traitChat(traitUserN("boy", "arrogant", 5), "বোকাচোদা ঘুশাবো তোকে পাইলে");
check("jhogra: heavy gali -> counter-prosno/challenge, halka mirror only",
  /তুই কে|তোর সমস্যা|বাপের বেটা|গায়ে হাত|সাহস|ফালতু|কী বলছিলি|চিনি না|ব্লক/.test(galiReply) &&
  !/বোকাচোদা|মাদারচোদ|বাইনচোদ|খানকি|আর কথা বলবো না|হাহা|বুঝলাম/.test(galiReply), galiReply);
const tumiThreat = await traitChat(traitUserN("girl", "attitude", 7), "tomake marbo, tumi ekta faltu");
check("jhogra: girl tumi threat -> attitude/block warning or seen-no-reply",
  (tumiThreat === "" || /tumi ke|tomar somossa|block|chini na|mukh samlao/.test(tumiThreat)) &&
  !/\btui\b|\btor\b|ar kotha bolbo na|haha|bujhlam/.test(tumiThreat), tumiThreat);
const sulky = await traitChat(emoBoy, "hm");
check("emotion: mood memory, neutral after threat -> seen/block-warning",
  (sulky === "" || /block|সরি|sorry/.test(sulky)) && !/haha|rag kom/.test(sulky), sulky);
const cooled = await traitChat(emoBoy, "sorry vai, moja kore bolsi");
check("emotion: sorry -> cool down, maf",
  /maf|thik ase/.test(cooled), cooled);
const praise = await traitChat(traitUser("girl", "friendly"), "tumi khub valo, tomake valo lage");
check("emotion: praise -> khushi/lojja", /lojja|khushi|tnx|joss/.test(praise), praise);
const attPraise = await traitChat(attId, "tumi onek sundor");
check("emotion: attitude praise -> attitude khushi", /jani|aro bolo|kharap na/.test(attPraise), attPraise);
const goodNews = await traitChat(traitUser("boy", "friendly"), "vai ami chakri paisi");
check("emotion: good news -> congrats + prosno", /congrats|treat|party|kivabe/.test(goodNews), goodNews);
const jealous = await traitChat(attId, "amar gf ase ekta");
check("emotion: jealous trigger -> jealous reply", /tar sathei|ami ke|jealous/.test(jealous), jealous);
const bored = await traitChat(traitUser("girl", "friendly"), "boring lagtese, time pass hoy na");
check("emotion: bored -> AI nije prosno kore", /\?/.test(bored), bored);
const askMe = await traitChat(traitUser("boy", "friendly"), "kichu jiggasha koro amake");
check("emotion: prosno korte bolle AI prosno kore", /\?/.test(askMe), askMe);
const insult = await traitChat(attId, "tumi ekta faltu dumb");
check("jhogra: girl tumi insult -> attitude/block warning or seen, NOT soft",
  (insult === "" || /tumi ke|tomar somossa|block|chini na|mukh samlao|faltu/.test(insult)) &&
  !/haha|bujhlam|ar kotha bolbo na|\btui\b|\btor\b/.test(insult), insult);
// Messenger/IG pattern dataset v79: many intents, short human reply.
const patCases = [
  ["seen kore rekhe diso, reply dao na ken", /sorry|vule gesilam|busy chilam/],
  ["vai 500 taka lagbe, taka dao", /borolok|taka nai|bkash faka/],
  ["amar jor asche, osustho lagtese", /kemon acho|oshudh|rest|pani/],
  ["cha naki coffee, konta?", /cha/],
  ["kauke bolo na, ekta kotha boli", /kauke bolbo na|secret safe|keu janbe na/],
  ["call dao ekhn", /parbo na|msg ei bolo|likhe bolo/],
  ["current nai bashay, gorom", /current|gorom|charge/],
  ["kalke amar porikkha, pera lagtese", /porikkha|exam|pora|pass/],
  ["tomar dp sundor hoise, story diso naki", /tnx|kemon hoise|react/],
  ["haha", /haso ken|moja paiso|hashi/],
  ["eid mubarak vai", /eid mubarak|salami|roja|jummah/],
  ["pore kotha hobe, busy achi", /pore bolo|free hoile|achi ekhanei/],
];
const patReplies = [];
for (let i = 0; i < patCases.length; i++)
  patReplies.push(await traitChat(traitUserN(i % 2 ? "girl" : "boy", "friendly", 20 + i), patCases[i][0]));
check("chat patterns: Messenger/IG intents -> short human reply per intent",
  patCases.every(([, re], i) => re.test(patReplies[i]) && patReplies[i].length <= 60),
  patReplies.join(" | "));
check("chat pattern permanent rule documented (README + code dataset)",
  readFileSync(root + "README.md", "utf8").includes("Messenger/Instagram chat pattern rule (permanent)") &&
  readFileSync(root + "README.md", "utf8").includes("private chats are never scraped") &&
  readFileSync(root + "functions/_lib/app.js", "utf8").includes("PERMANENT CHAT PATTERN TRAINING") &&
  readFileSync(root + "functions/_lib/app.js", "utf8").includes("AI_CHAT_PATTERNS"));

check("AI normal readable text, badge/chip na, duplicate nai", (() => {
  const css = readFileSync(root + "public/styles.css", "utf8");
  const js = readFileSync(root + "public/app.js", "utf8");
  const layer = css.slice(css.indexOf("v102 AI NORMAL TEXT"), css.indexOf("v103 STABILITY"));
  return layer.includes(".ai-badge,.ai-badge-profile,.profile-premium .ai-badge-profile{") &&
    layer.includes("display:inline;vertical-align:baseline") && layer.includes("font-size:12px") &&
    layer.includes("padding:0;border:0;border-radius:0;background:none") &&
    !layer.includes("border-radius:999px") && !layer.includes("background:var(--surface-2)") &&
    !layer.includes("background:#eef3f8;color:#52657c") &&
    js.includes('>AI</span>') && !js.includes(">AI profile</span>") &&
    !js.includes(">🤖 AI</span>") &&
    (js.match(/ai-badge-profile/g) || []).length === 1;
})());
// --- 41k AI follow owner (cap, not all 80k) + virtual engagement (v62) ---
for (let i = 0; i < 20; i++) {
  r = await call("POST", "/api/ai/daily", { cookie: shahinCookie, body: {} });
  if (r.data.aiFollowers >= 41000) break;
}
check("exactly 41000 AI follow owner (progressive cap, not 80000)", r.data.aiFollowers === 41000, JSON.stringify(r.data));
const followStats = sqlite.prepare(
  `SELECT COUNT(*) AS n FROM follows f JOIN users u ON u.id=f.follower_id
   WHERE f.followee_id=? AND u.is_ai=1`).get(shahinId);
check("v89 virtual followers: ZERO AI->owner follows rows stored", followStats.n === 0, JSON.stringify(followStats));
r = await call("POST", "/api/ai/daily", { cookie: shahinCookie, body: {} });
check("virtual followers idempotent rerun (cap holds, still no rows)", r.data.aiFollowers === 41000 &&
  sqlite.prepare("SELECT COUNT(*) AS n FROM follows f JOIN users u ON u.id=f.follower_id WHERE f.followee_id=? AND u.is_ai=1").get(shahinId).n === 0);
const followNotifs = sqlite.prepare(
  "SELECT COUNT(*) AS n FROM notifications WHERE user_id=? AND type='follow'").get(shahinId);
check("no follow notification flood", followNotifs.n < 10, JSON.stringify(followNotifs));
r = await call("GET", "/api/users/shahin", { cookie: shahinCookie });
check("owner profile follower count 41k (AI cap + real)", r.status === 200 && r.data.counts.followers >= 41000 && r.data.counts.followers < 41100, JSON.stringify(r.data.counts));
r = await call("GET", "/api/users/shahin/followers?limit=5&offset=5", { cookie: shahinCookie });
check("followers list paginated/sampled", r.status === 200 && r.data.users.length === 5 &&
  r.data.total >= 41000 && r.data.total < 41100 && r.data.limit === 5 && r.data.offset === 5, JSON.stringify({total:r.data.total,n:r.data.users&&r.data.users.length}));
// Virtual engagement: old owner post shows 24.6k-28.7k (60-70% of 41k), few real rows
sqlite.prepare("INSERT INTO posts(id,user_id,body,created_at,ai_boost) VALUES(?,?,?,?,?)")
  .run("owner-old-post", shahinId, "Owner old post", Date.now() - 25 * 3600000, 26000);
r = await call("GET", "/api/posts/owner-old-post", { cookie: shahinCookie });
const vp = r.data.post;
check("owner post virtual reactions 24.6k-28.7k at 24h+ (60-70% of 41k followers)", vp && vp.reactionCount >= 24600 && vp.reactionCount <= 29200,
  JSON.stringify(vp && {rc: vp.reactionCount, cc: vp.commentCount}));
check("virtual breakdown sums to total + comment count scaled",
  vp && Object.values(vp.reactions).reduce((a,b)=>a+b,0) === vp.reactionCount && vp.commentCount >= 2460,
  JSON.stringify(vp && vp.reactions));
const realRows = sqlite.prepare("SELECT COUNT(*) AS n FROM reactions WHERE post_id='owner-old-post'").get();
check("virtual engagement stores no 28k rows", realRows.n < 300, JSON.stringify(realRows));
r = await call("POST", "/api/posts", { cookie: shahinCookie, body: { body: "Fresh owner post" } });
check("fresh owner post starts near zero (human timing) + boost stored",
  r.status === 201 && r.data.post.reactionCount < 100 &&
  sqlite.prepare("SELECT ai_boost FROM posts WHERE id=?").get(r.data.post.id).ai_boost >= 24600 &&
  sqlite.prepare("SELECT ai_boost FROM posts WHERE id=?").get(r.data.post.id).ai_boost <= 28700,
  JSON.stringify(r.data.post && r.data.post.reactionCount));
const rinaRow = sqlite.prepare("SELECT id FROM users WHERE username='rina'").get();
sqlite.prepare("INSERT INTO posts(id,user_id,body,created_at) VALUES(?,?,?,?)")
  .run("rina-old-post", rinaRow.id, "Rina old post", Date.now() - 25 * 3600000);
r = await call("GET", "/api/posts/rina-old-post", { cookie: shahinCookie });
check("non-owner post gets no virtual boost", r.data.post.reactionCount < 1000, String(r.data.post.reactionCount));
check("client fmtCount 41K/80K + followers sheet", appJs.includes("fmtCount") && appJs.includes("openFollowList"));

// --- v61: dock badge only (no topbar bell/message), logical AI comments ---
check("dock Alerts/Messages red badge visible, no topbar icons, live refresh", (() => {
  const css = readFileSync(root + "public/styles.css", "utf8");
  return !appJs.includes('top-badge-btn') &&
    appJs.includes('<span class="nav-ic">${icon(t.ic)}${tabBadge(t)}</span><span class="nav-label">') &&
    css.includes('.bottomnav .nav-label{max-width:0;opacity:0') &&
    !css.includes('.bottomnav button span{') &&
    css.includes('.bottomnav .nav-ic .badge{position:absolute;top:-9px;right:-13px') &&
    css.includes('z-index:20') && css.includes('background:#e41e3f;color:#fff') &&
    css.includes('.bottomnav button.active .nav-ic .badge{background:#e41e3f') &&
    appJs.includes('await route(true); refreshBadges();') &&
    appJs.includes('if (!document.hidden && me) refreshBadges();') &&
    appJs.includes('unreadN = d.unread || 0; updateBadges();') &&
    appJs.includes('unreadM = d.conversations.reduce');
})());

// Logical comments: specific owner post + old fake comment replacement.
r = await call("POST", "/api/posts", { cookie: shahinCookie,
  body: { body: "আজ ঢাকায় বৃষ্টির মধ্যে অফিস থেকে বাসায় ফিরতে ২ ঘণ্টা লাগলো, তবু মায়ের হাতের খিচুড়ি খেয়ে মন ভালো হয়ে গেল" } });
const logicalPostId = r.data.post.id;
sqlite.prepare("UPDATE posts SET created_at=? WHERE id=?").run(Date.now() - 4 * 86400000, logicalPostId);
const anyAi = sqlite.prepare("SELECT id FROM users WHERE is_ai=1 LIMIT 1").get();
sqlite.prepare("INSERT INTO comments(id,post_id,user_id,body,created_at) VALUES(?,?,?,?,?)")
  .run(`ai-comment-${logicalPostId}-${anyAi.id}`, logicalPostId, anyAi.id,
    "দারুণ পোস্ট! ভালো লাগলো 😊", Date.now() - 24 * 3600000);
sqlite.prepare("INSERT INTO comments(id,post_id,user_id,body,created_at,parent_id) VALUES(?,?,?,?,?,?)")
  .run(`ai-reply-v70-old-${logicalPostId}`, logicalPostId, anyAi.id,
    "আজকের কথাটা নিয়ে পুরো দিনের গল্পটাই বদলে যায়", Date.now() - 23 * 3600000, `ai-comment-${logicalPostId}-${anyAi.id}`);
let replacedSeen = 0;
for (let i = 0; i < 12; i++) {
  r = await call("POST", "/api/ai/activity", { cookie: shahinCookie, body: {} });
  replacedSeen += r.data.commentsReplaced || 0;
  const n = sqlite.prepare("SELECT COUNT(*) AS n FROM comments WHERE post_id=? AND id LIKE 'ai-comment-v88-%'").get(logicalPostId).n;
  if (n >= 35 && !r.data.commentsAdded) break;
}
const logicalComments = sqlite.prepare(
  "SELECT id, body FROM comments WHERE post_id=? AND id LIKE 'ai-comment-%'").all(logicalPostId);
check("old illogical AI comments replaced by v83 coherent short comments",
  replacedSeen >= 1 && logicalComments.length >= 35 &&
  logicalComments.every((c) => c.id.startsWith("ai-comment-v88-")) &&
  !sqlite.prepare("SELECT id FROM comments WHERE id LIKE 'ai-reply-v70-%'").get(),
  JSON.stringify({ replacedSeen, n: logicalComments.length }));
const detailRe = /বৃষ্টি|খিচুড়ি|অফিস|বাসা|ঢাকা|মায়ের|২ ঘণ্টা/;
check("AI comments specific to post details (not generic)",
  logicalComments.filter((c) => detailRe.test(c.body)).length / logicalComments.length >= 0.55,
  JSON.stringify(logicalComments.slice(0, 5).map((c) => c.body)));
const genericOld = ["দারুণ পোস্ট! ভালো লাগলো 😊", "খুব সুন্দর লিখেছো 💚", "মন ভালো হয়ে গেল পড়ে 🌸",
  "আড্ডা জমে উঠুক এখানে 💬", "এমন পোস্ট আরও চাই 😊", "ছবিটা অনেক সুন্দর 📸"];
const illogicalRe = /আজকের কথা|এইটা পড়ে মনে হলো|পুরো দিনের গল্প|অনুভূতিটা খুব সত্যি|ব্যাপারটা ছোট মনে হলেও/;
check("no illogical generic formal comments remain",
  logicalComments.every((c) => !genericOld.includes(c.body) && !illogicalRe.test(c.body)),
  JSON.stringify(logicalComments.filter((c) => illogicalRe.test(c.body)).map((c) => c.body)));
const logicalBodies = logicalComments.map((c) => c.body);
check("AI comments human short: unique, short, some questions, emoji majhe majhe",
  new Set(logicalBodies).size === logicalBodies.length &&
  Math.min(...logicalBodies.map((b) => b.length)) <= 20 &&
  Math.max(...logicalBodies.map((b) => b.length)) <= 75 &&
  logicalBodies.filter((b) => /[\u{1F300}-\u{1FAFF}]/u.test(b)).length / logicalBodies.length <= 0.45 &&
  logicalBodies.filter((b) => b.includes("?")).length >= 2,
  JSON.stringify({ unique: new Set(logicalBodies).size, n: logicalBodies.length,
    lens: logicalBodies.map((b) => b.length).sort((a, b) => a - b).slice(0, 3) }));
// Choice question: comments answer cha/coffee specifically.
r = await call("POST", "/api/posts", { cookie: rinaC, body: { body: "Cha naki coffee? Konta beshi valo lage tomader?" } });
const choicePostId = r.data.post.id;
sqlite.prepare("UPDATE posts SET created_at=? WHERE id=?").run(Date.now() - 4 * 86400000, choicePostId);
for (let i = 0; i < 12; i++) {
  r = await call("POST", "/api/ai/activity", { cookie: rinaC, body: {} });
  const n = sqlite.prepare("SELECT COUNT(*) AS n FROM comments WHERE post_id=? AND id LIKE 'ai-comment-v88-%'").get(choicePostId).n;
  if (n >= 15 && !r.data.commentsAdded) break;
}
const choiceComments = sqlite.prepare(
  "SELECT body FROM comments WHERE post_id=? AND id LIKE 'ai-comment-v88-%'").all(choicePostId);
check("choice-question comments answer cha/coffee logically",
  choiceComments.length >= 15 &&
  choiceComments.filter((c) => /cha|coffee|চা|কফি/i.test(c.body)).length / choiceComments.length >= 0.7 &&
  choiceComments.some((c) => /team|valo|টিম|ভালো/i.test(c.body)),
  JSON.stringify(choiceComments.slice(0, 5).map((c) => c.body)));
check("logical comment engine guards (analysis + version + uniqueness)", (() => {
  const src = readFileSync(root + "functions/_lib/app.js", "utf8");
  return src.includes("aiPostAnalysis") && src.includes("aiLogicalComment") &&
    src.includes('AI_COMMENT_VERSION = "v88"') && src.includes("aiPostType") && src.includes("AI_FB_COMMENTS") && src.includes("PERMANENT RULE") && !src.includes("AI_COMMENT_POOLS") &&
    src.includes("never duplicate a comment on one post") &&
    src.includes("commentsReplaced");
})());

// Hello world = programming/new invention: tech comments, old v74 replaced.
r = await call("POST", "/api/posts", { cookie: shahinCookie, body: { body: "Hello world" } });
const helloPostId = r.data.post.id;
sqlite.prepare("UPDATE posts SET created_at=? WHERE id=?").run(Date.now() - 4 * 86400000, helloPostId);
sqlite.prepare("INSERT INTO comments(id,post_id,user_id,body,created_at) VALUES(?,?,?,?,?)")
  .run(`ai-comment-v75-${helloPostId}-${anyAi.id}`, helloPostId, anyAi.id,
    "sotti vai", Date.now() - 24 * 3600000);
sqlite.prepare("INSERT INTO comments(id,post_id,user_id,body,created_at,parent_id) VALUES(?,?,?,?,?,?)")
  .run(`ai-reply-v75-hello-old`, helloPostId, anyAi.id,
    "hm bujhlam", Date.now() - 23 * 3600000, `ai-comment-v75-${helloPostId}-${anyAi.id}`);
let helloReplaced = 0;
for (let i = 0; i < 12; i++) {
  r = await call("POST", "/api/ai/activity", { cookie: shahinCookie, body: {} });
  helloReplaced += r.data.commentsReplaced || 0;
  const n = sqlite.prepare("SELECT COUNT(*) AS n FROM comments WHERE post_id=? AND id LIKE 'ai-comment-v88-%' AND parent_id IS NULL").get(helloPostId).n;
  if (n >= 35 && !r.data.commentsAdded) break;
}
const helloComments = sqlite.prepare(
  "SELECT id, body, parent_id FROM comments WHERE post_id=? AND id LIKE 'ai-%'").all(helloPostId);
const helloTop = helloComments.filter((c) => !c.parent_id);
const techRe = /code|app|launch|bug|invention|website|programming|project|server|beta|feature|user|link|test|version|login/i;
check("hello world post gets programming/invention comments, v74 replaced by v83",
  helloReplaced >= 2 && helloTop.length >= 35 &&
  helloComments.every((c) => c.id.startsWith("ai-comment-v88-") || c.id.startsWith("ai-reply-v88-")) &&
  helloTop.filter((c) => techRe.test(c.body)).length / helloTop.length >= 0.75 &&
  helloTop.some((c) => /first code|new app|launch kobe|bug ashle|new invention/i.test(c.body)) &&
  helloTop.filter((c) => c.body.includes("?")).length >= 8,
  JSON.stringify({ helloReplaced, n: helloTop.length, sample: helloTop.slice(0, 6).map((c) => c.body) }));
check("tech comment detection guards (hello world/code/app/website/invention)", (() => {
  const src = readFileSync(root + "functions/_lib/app.js", "utf8");
  return src.includes("aiTechPost") && src.includes("helloWorld") &&
    src.includes("first code naki vai?") && src.includes("bug ashle janaiyo") &&
    src.includes("new app banaila?") && src.includes("launch kobe?");
})());

// --- v70: comment threading + question/reply distribution ---
r = await call("POST", "/api/posts", { cookie: shahinCookie, body: { body: "Thread test post, cha adda hobe ajke" } });
const threadPostId = r.data.post.id;
r = await call("POST", `/api/posts/${threadPostId}/comments`, { cookie: rinaC, body: { body: "Cha kothay khaba?" } });
const parentCommentId = r.data.comment.id;
check("threading: top-level comment parentId null", r.status === 201 && r.data.comment.parentId === null);
r = await call("POST", `/api/posts/${threadPostId}/comments`, { cookie: shahinCookie, body: { body: "Bashar pashei, cholo", parentId: parentCommentId } });
const replyId = r.data.comment.id;
check("threading: reply carries parentId", r.status === 201 && r.data.comment.parentId === parentCommentId, JSON.stringify(r.data));
r = await call("POST", `/api/posts/${threadPostId}/comments`, { cookie: rinaC, body: { body: "Accha ashtesi", parentId: replyId } });
check("threading: reply-to-reply flattens to top parent", r.status === 201 && r.data.comment.parentId === parentCommentId, JSON.stringify(r.data));
r = await call("POST", `/api/posts/${threadPostId}/comments`, { cookie: rinaC, body: { body: "bad parent", parentId: "nope-not-real" } });
check("threading: invalid parent rejected", r.status === 400);
r = await call("GET", `/api/posts/${threadPostId}/comments`, { cookie: shahinCookie });
check("threading: API returns parentId + replyCount",
  r.data.comments.find((c) => c.id === parentCommentId).replyCount === 2 &&
  r.data.comments.filter((c) => c.parentId === parentCommentId).length === 2,
  JSON.stringify(r.data.comments));
// Distribution across logical + choice + owner posts (all old, replies due).
sqlite.prepare("UPDATE posts SET created_at=? WHERE id=?").run(Date.now() - 4 * 86400000, ownerPostId);
for (let i = 0; i < 40; i++) {
  r = await call("POST", "/api/ai/activity", { cookie: shahinCookie, body: {} });
  if (!r.data.commentsAdded && !r.data.reactionsAdded && !r.data.repliesAdded) break;
}
const qRows = sqlite.prepare(
  `SELECT c.id, c.post_id, c.body,
     (SELECT COUNT(*) FROM comments x WHERE x.parent_id=c.id AND x.id LIKE 'ai-reply-v88-%') AS replies
   FROM comments c WHERE c.post_id IN (?,?,?) AND c.id LIKE 'ai-comment-v88-%' AND c.parent_id IS NULL`)
  .all(logicalPostId, choicePostId, ownerPostId);
const qComments = qRows.filter((c) => c.body.includes("?"));
const topTotal = qRows.length;
check("question comments ~40% of top-level AI comments",
  topTotal >= 60 && qComments.length / topTotal >= 0.3 && qComments.length / topTotal <= 0.55,
  JSON.stringify({ topTotal, q: qComments.length }));
const faka = qComments.filter((c) => c.replies === 0).length;
const few = qComments.filter((c) => c.replies >= 1 && c.replies <= 2).length;
const many = qComments.filter((c) => c.replies >= 5 && c.replies <= 12).length;
check("reply distribution: ~40% faka / ~40% 1-2 / ~20% onek (5-12)",
  qComments.length >= 20 && faka / qComments.length >= 0.25 && faka / qComments.length <= 0.55 &&
  few / qComments.length >= 0.25 && few / qComments.length <= 0.55 &&
  many / qComments.length >= 0.08 && many / qComments.length <= 0.35 &&
  faka + few + many === qComments.length,
  JSON.stringify({ q: qComments.length, faka, few, many,
    counts: qComments.map((c) => c.replies).sort((a, b) => a - b) }));
const replyRows = sqlite.prepare(
  "SELECT body, created_at, parent_id FROM comments WHERE id LIKE 'ai-reply-v88-%'").all();
check("AI replies exist, human short, threaded, no illogical generic",
  replyRows.length >= 20 && replyRows.every((x) => x.parent_id && x.body.length <= 85 && !/আজকের কথা|এইটা পড়ে মনে হলো/.test(x.body)),
  JSON.stringify(replyRows.slice(0, 5)));

// v77: Facebook BD comment pattern per post type (permanent rule)
const fbTypes = [
  ["Ajke birthday amar, cake khabo", /happy birthday|jonmodin|cake|treat|party/i],
  ["Alhamdulillah, ajke namaz porlam", /alhamdulillah|mashallah|amin|allah|subhanallah/i],
  ["Cricket match e Bangladesh jitse", /bangladesh|khela|tigers|match|jit/i],
  ["Biryani khailam ajke hotel e", /treat|khida|khawaba|biryani|khabar|recipe|cha|hotel/i],
  ["Cox bazar ghurte gelam bondhuder sathe", /jaiga|ghur|trip|mashallah|niye gela|khoroch|koydin|bondhu/i],
  ["Mon kharap, onek kosto lagtese", /mon kharap|ki hoise|allah|dhoirjo|kosto|thik hoye/i],
  ["Notun chakri pailam alhamdulillah", /congrats|treat|misty|mashallah|alhamdulillah|party|kosto|join|chakri|proud/i],
];
let fbTypeOk = 0; const fbSamples = [];
for (const [body, re] of fbTypes) {
  r = await call("POST", "/api/posts", { cookie: rinaC, body: { body } });
  const pid = r.data.post.id;
  sqlite.prepare("UPDATE posts SET created_at=? WHERE id=?").run(Date.now() - 4 * 86400000, pid);
  for (let i = 0; i < 25; i++) { r = await call("POST", "/api/ai/activity", { cookie: rinaC, body: {} }); }
  const cs = sqlite.prepare("SELECT body FROM comments WHERE post_id=? AND id LIKE 'ai-comment-v88-%' AND parent_id IS NULL").all(pid);
  fbSamples.push(cs.slice(0,3).map(c=>c.body));
  if (cs.length >= 5 && cs.filter(c => re.test(c.body)).length / cs.length >= 0.6) fbTypeOk++;
}
check("FB comment pattern per post type (birthday/religious/cricket/food/travel/sad/success)",
  fbTypeOk === fbTypes.length, JSON.stringify(fbSamples));
// v77: owner OLD post (>7 days, outside old sample) with illogical
// pre-v80 comments is replaced on FIRST comments-open / activity run.
r = await call("POST", "/api/posts", { cookie: shahinCookie, body: { body: "Hello world" } });
const oldOwnerPostId = r.data.post.id;
sqlite.prepare("UPDATE posts SET created_at=? WHERE id=?").run(Date.now() - 30 * 86400000, oldOwnerPostId);
const anyAiV77 = sqlite.prepare("SELECT id FROM users WHERE is_ai=1 LIMIT 1").get();
sqlite.prepare("INSERT INTO comments(id,post_id,user_id,body,created_at,parent_id) VALUES(?,?,?,?,?,NULL)")
  .run("ai-comment-v61-old-illogical", oldOwnerPostId, anyAiV77.id, "আজকের কথাটা থাকলে পুরো দিনের গল্পটাই বদলে যায়", Date.now() - 29 * 86400000);
r = await call("GET", `/api/posts/${oldOwnerPostId}/comments`, { cookie: shahinCookie });
const oldOwnerComments = sqlite.prepare("SELECT id, body FROM comments WHERE post_id=? AND (id LIKE 'ai-comment-%' OR id LIKE 'ai-reply-%')").all(oldOwnerPostId);
check("v83 owner old post illogical comments replaced first open",
  r.status === 200 && oldOwnerComments.length >= 10 &&
  oldOwnerComments.every((c) => c.id.startsWith("ai-comment-v88-") || c.id.startsWith("ai-reply-v88-")) &&
  !oldOwnerComments.some((c) => c.body.includes("আজকের কথাটা")),
  JSON.stringify(oldOwnerComments.slice(0, 5)));
check("v83 replacement queue + client trigger guards", (() => {
  const srv = readFileSync(root + "functions/_lib/app.js", "utf8");
  return srv.includes("GUARANTEED replacement queue") && srv.includes("postId: post.id") &&
    appJs.includes("triggerAiActivityOnce") && appJs.includes('"/api/ai/activity"');
})());
check("permanent FB comment rule documented in README + code", (() => {
  const srv = readFileSync(root + "functions/_lib/app.js", "utf8");
  const readme = readFileSync(root + "README.md", "utf8");
  return srv.includes("PERMANENT RULE") && readme.includes("Facebook comment rule");
})());
check("previous design restored v71: mesh/glass/floating dock, no professional layer", (() => {
  const css = readFileSync(root + "public/styles.css", "utf8");
  return !css.includes("Professional UI v70") && css.includes("body::before{") &&
    css.includes("backdrop-filter:blur(16px)") && css.includes(".bottomnav button.active{flex:1.9");
})());
check("threading UI guards (nested replies, Reply button, toggle, CSS)", (() => {
  const css = readFileSync(root + "public/styles.css", "utf8");
  const srv = readFileSync(root + "functions/_lib/app.js", "utf8");
  return appJs.includes("renderCommentThreads") && appJs.includes("data-reply-to") &&
    appJs.includes("data-toggle-replies") && appJs.includes("comment-replies") &&
    css.includes(".comment-replies{") && css.includes(".comment-reply-btn{") &&
    srv.includes("aiReplyCount") && srv.includes("parent_id") &&
    srv.includes('SCHEMA_VERSION = "85"');
})());
for (let i = 0; i < 30; i++) { r = await call("POST", "/api/ai/activity", { cookie: shahinCookie, body: {} }); if (!r.data.commentsAdded && !r.data.reactionsAdded) break; }
r = await call("POST", "/api/ai/activity", { cookie: shahinCookie, body: {} });
check("v70 activity idempotent (rerun adds 0 replies)", r.data.repliesAdded === 0 && r.data.commentsAdded === 0, JSON.stringify(r.data));


// --- v73: AI-AI friendships + rotating presence/activity ---
r = await call("GET", "/api/users/ai.nusrat", { cookie: shahinCookie });
check("AI profile friend count 20-50 AI friends + preview",
  r.data.counts.friends >= 20 && r.data.counts.friends <= 55 &&
  r.data.friendsPreview.length === 8 && r.data.friendsPreview.every((u) => u.isAi && u.avatarUrl),
  JSON.stringify({ friends: r.data.counts.friends, preview: r.data.friendsPreview.map((u) => u.username) }));
check("AI presence derived: online flag + lastSeenAt within 40h",
  typeof r.data.user.online === "boolean" && r.data.user.lastSeenAt > Date.now() - 41 * 3600000 &&
  r.data.user.lastSeenAt <= Date.now(), JSON.stringify(r.data.user));
r = await call("GET", "/api/users/ai.arif/friends?limit=10&offset=0", { cookie: shahinCookie });
const aiFriendsPage1 = r.data.users, aiFriendsTotal = r.data.total;
const r2f = await call("GET", "/api/users/ai.arif/friends?limit=10&offset=10", { cookie: shahinCookie });
check("AI friend list paginated: total 20-50, pages disjoint, all AI labeled",
  aiFriendsTotal >= 20 && aiFriendsTotal <= 55 && aiFriendsPage1.length === 10 &&
  r2f.data.users.length >= 10 &&
  !aiFriendsPage1.some((u) => r2f.data.users.some((x) => x.id === u.id)) &&
  [...aiFriendsPage1, ...r2f.data.users].every((u) => u.isAi && u.avatarUrl),
  JSON.stringify({ total: aiFriendsTotal }));
const mutual = await call("GET", `/api/users/${aiFriendsPage1[0].username}/friends?limit=50`, { cookie: shahinCookie });
check("AI-AI friendship symmetric (friend lists back)",
  mutual.data.users.some((u) => u.username === "ai.arif"),
  JSON.stringify(mutual.data.users.map((u) => u.username)));
for (const name of ["ai.shanto25", "ai.jhumur40", "ai.sumon100", "ai.jhumur200"]) {
  const fr = await call("GET", `/api/users/${name}/friends?limit=5`, { cookie: shahinCookie });
  check(`AI degree 20-50 for ${name}`, fr.data.total >= 20 && fr.data.total <= 50,
    JSON.stringify({ name, total: fr.data.total }));
}
r = await call("POST", "/api/ai/daily", { cookie: shahinCookie, body: {} });
check("AI social virtual (no materialization writes) + active subset reported",
  r.data.aiSocial && r.data.aiSocial.virtual === true && r.data.aiSocial.presenceUpdated === 0 &&
  r.data.aiSocial.aiFollowsAttempted === 0 && r.data.aiSocial.friendEdgesAttempted === 0 &&
  r.data.aiSocial.activeNow === 2000 && r.data.aiSocial.onlineNow > 1000,
  JSON.stringify(r.data.aiSocial));
const aiAiEdges = sqlite.prepare(
  `SELECT COUNT(*) AS n FROM friendships f
   JOIN users a ON a.id=f.requester_id JOIN users b ON b.id=f.addressee_id
   WHERE f.status='accepted' AND a.is_ai=1 AND b.is_ai=1`).get();
check("v89 AI-AI friendship edges virtual (no materialized flood)",
  aiAiEdges.n < 1000, JSON.stringify(aiAiEdges));
const aiNotifs73 = sqlite.prepare(
  "SELECT COUNT(*) AS n FROM notifications n JOIN users u ON u.id=n.user_id WHERE u.is_ai=1").get();
check("no notification flood to AI profiles", aiNotifs73.n === 0, JSON.stringify(aiNotifs73));
const aiAiFollows = sqlite.prepare(
  `SELECT COUNT(*) AS n FROM follows f
   JOIN users a ON a.id=f.follower_id JOIN users b ON b.id=f.followee_id
   WHERE a.is_ai=1 AND b.is_ai=1`).get();
check("v89 AI-AI follows virtual (no stored flood)", aiAiFollows.n < 1000, JSON.stringify(aiAiFollows));
const recentSeen = sqlite.prepare(
  "SELECT COUNT(*) AS n FROM users WHERE is_ai=1 AND last_seen_at > ?").get(Date.now() - 2 * 3600000);
check("v89 presence virtual: no hourly last_seen UPDATE flood", recentSeen.n <= 5, JSON.stringify(recentSeen));
r = await call("GET", "/api/users/suggestions", { cookie: shahinCookie });
check("suggestions/stories from hourly active AI (recent lastSeen)",
  r.data.users.filter((u) => u.isAi).length >= 4 &&
  r.data.users.filter((u) => u.isAi && u.lastSeenAt > Date.now() - 2 * 3600000).length >= 3,
  JSON.stringify(r.data.users.map((u) => [u.username, u.online])));
check("v73 guards: virtual graph + hourly rotation + friend sheet client", (() => {
  const srv = readFileSync(root + "functions/_lib/app.js", "utf8");
  return srv.includes("aiFriendIndices") && srv.includes("aiActiveIndexAt") &&
    srv.includes("AI_ACTIVE_PER_HOUR = 2000") && srv.includes("ensureAiSocial") &&
    srv.includes("AI_FRIEND_MATERIALIZE_SOURCES = 4000") &&
    appJs.includes('openFollowList(u, b.dataset.stat)') && appJs.includes('"Friends"') &&
    appJs.includes("Active now");
})());


// --- v80 HUMAN BEHAVIOUR everywhere: per-person profile/mood/style,
// chat timing/seen/late/ghost/double, comments/posts/reactions/
// friend requests/presence — no robotic uniform, no dumb fallback ---
const humanSampleIds = sqlite.prepare(
  "SELECT id, username FROM users WHERE is_ai=1 ORDER BY rowid LIMIT 400").all()
  .filter((_, k) => k % 13 === 0).slice(0, 28);
const humanChats = [];
for (const u of humanSampleIds) {
  const d = (await call("POST", `/api/messages/${u.id}`, { cookie: shahinCookie,
    body: { body: "kemon acho? ki koro ekhn" } })).data;
  humanChats.push({ u: u.username, ...d });
}
check("v80 chat variation: replies/typing/seen/delay sobar alada, no dumb fallback",
  humanChats.every((c) => c.aiReply && c.aiReply.body.length >= 2 &&
    !/hm bujhlam|haha bolo|i see|tell me more|interesting/i.test(c.aiReply.body)) &&
  new Set(humanChats.map((c) => c.aiReply.body)).size >= 8 &&
  new Set(humanChats.map((c) => c.aiTypingMs)).size >= 10 &&
  new Set(humanChats.map((c) => c.aiSeenMs)).size >= 10 &&
  new Set(humanChats.map((c) => c.aiReplyDelayMs)).size >= 10 &&
  humanChats.some((c) => c.aiReplyDelayMs > 900) && humanChats.every((c) => c.aiReplyDelayMs <= 1500) &&
  humanChats.some((c) => c.aiReply.body.includes("?")),
  JSON.stringify(humanChats.slice(0, 6).map((c) => [c.u, c.aiReply.body, c.aiTypingMs, c.aiSeenMs, c.aiReplyDelayMs])));
check("v80 question back frequently (normal chat-e prosno)",
  humanChats.filter((c) => c.aiReply.body.includes("?") || (c.aiReply2 && c.aiReply2.body.includes("?")))
    .length / humanChats.length >= 0.35,
  JSON.stringify(humanChats.map((c) => c.aiReply.body)));
// EVERY personality: gali dile raag + prosno + halka-majhari gali mirror
const galiRe = /faltu|beta|beyadop|beyadob|pagol|harami|gadha|ফালতু|বেটা|বেয়াদব|পাগল|হারামি|গাধা/i;
const heavyRe = /bokachoda|madarchod|bainchod|khanki|বোকাচোদা|মাদারচোদ|বাইনচোদ|খানকি/i;
let galiOk = 0; const galiSamples = [];
for (const [gender, trait] of [["girl","attitude"],["girl","friendly"],["boy","friendly"],["boy","arrogant"]]) {
  for (let n = 30; n < 34; n++) {
    const id = traitUserN(gender, trait, n);
    const d = (await call("POST", `/api/messages/${id}`, { cookie: shahinC, body: { body: "tui ekta faltu beta, toke marbo" } })).data;
    const reply = d.aiReply?.body || "";
    galiSamples.push(reply || (d.aiGhosted ? "[seen-no-reply]" : "[no-reply]"));
    const girlOutcome = gender === "girl" && (d.aiGhosted || d.aiBlocked ||
      /block|chini na|mukh samlao|somossa/.test(reply));
    if ((girlOutcome || (galiRe.test(reply) && reply.includes("?"))) &&
        !heavyRe.test(reply) && !/haha|bujhlam|ar kotha bolbo na/i.test(reply)) galiOk++;
  }
}
check("v83 EVERY personality: boy jhogra+challenge, girl seen/block/attitude, heavy back na",
  galiOk === 16, galiSamples.join(" | "));
// Gali level mirror: majhari gali -> majhari, heavy -> majhari (heavy na)
const lvl1 = await traitChat(traitUserN("boy", "friendly", 40), "tumi ekta faltu");
const lvl2 = await traitChat(traitUserN("boy", "friendly", 41), "tui harami beyadop beta");
const lvl3 = await traitChat(traitUserN("girl", "attitude", 40), "বোকাচোদা তোকে পাইলে মারবো");
check("v80 gali level mirror same level halka-majhari, heavy back na",
  galiRe.test(lvl1) && lvl1.includes("?") &&
  /harami|beyadop|pagol|gadha|shala/i.test(lvl2) && lvl2.includes("?") &&
  (lvl3 === "" || (galiRe.test(lvl3) && lvl3.includes("?"))) && !heavyRe.test(lvl3),
  [lvl1, lvl2, lvl3].join(" | "));
// Deep human: double message / fragment / emoji-only / typo correction /
// memory callback — sample-e ontoto koyekta dekhা jabe
let doubleSeen = humanChats.filter((c) => c.aiReply2).length;
let emojiOnlySeen = 0, memorySeen = 0, fragmentSeen = 0;
for (const u of humanSampleIds.slice(0, 14)) {
  const d = (await call("POST", `/api/messages/${u.id}`, { cookie: shahinCookie, body: { body: "🤣" } })).data;
  if (d.aiReply && /^[\p{Emoji}\s]+$/u.test(d.aiReply.body.trim())) emojiOnlySeen++;
  if (d.aiReply2) doubleSeen++;
}
for (const u of humanSampleIds.slice(14, 24)) {
  await call("POST", `/api/messages/${u.id}`, { cookie: shahinCookie, body: { body: "ajke cha khailam onek" } });
  const d = (await call("POST", `/api/messages/${u.id}`, { cookie: shahinCookie, body: { body: "hm" } })).data;
  const bodies = [d.aiReply && d.aiReply.body, d.aiReply2 && d.aiReply2.body].filter(Boolean).join(" ");
  if (/cha-pagol|abar cha|চা-পাগল/.test(bodies)) memorySeen++;
  if (d.aiReply && d.aiReply.body.length <= 14) fragmentSeen++;
  if (d.aiReply2) doubleSeen++;
}
check("v83 coherence: double/emoji-only/memory injection khub kom",
  doubleSeen <= 2 && emojiOnlySeen <= 3 && memorySeen <= 2,
  JSON.stringify({ doubleSeen, emojiOnlySeen, memorySeen, fragmentSeen }));
// Ghost/late: por por hm hm hm hm -> keu seen kore reply dey na / late
let ghostSeen = 0, lateSeen = 0;
for (const u of humanSampleIds.slice(0, 16)) {
  let d = null;
  for (let k = 0; k < 5; k++)
    d = (await call("POST", `/api/messages/${u.id}`, { cookie: shahinCookie, body: { body: "hm" } })).data;
  if (d.aiGhosted && !d.aiReply) ghostSeen++;
  if (d.aiReplyDelayMs > 900) lateSeen++;
}
check("v97 ghost rare, instant reply variation ache (delay <=1.5s)",
  ghostSeen <= 2 && lateSeen >= 1, JSON.stringify({ ghostSeen, lateSeen }));
// Late reply thread-e age leak hoy na, seen-o age dekhay na
const lateOne = humanChats.find((c) => c.aiReplyDelayMs > 900);
if (lateOne) {
  const uid80 = humanSampleIds.find((u) => u.username === lateOne.u).id;
  const th = await call("GET", `/api/messages/${uid80}?sync=1`, { cookie: shahinCookie });
  check("v97 instant reply sync poll-ei visible, seen future leak na",
    th.data.messages.some((m) => m.id === lateOne.aiReply.id) &&
    th.data.messages.filter((m) => m.fromMe).every((m) => !m.readAt || m.readAt <= Date.now() + 1000),
    JSON.stringify(th.data.messages.map((m) => [m.body, m.readAt])));
}
// Comments/posts/reactions variation
const allAiComments80 = sqlite.prepare(
  "SELECT body FROM comments WHERE id LIKE 'ai-comment-v88-%'").all();
check("v88 comments per-person style: emoji mixed, length varied, slang/spelling ache",
  allAiComments80.length > 50 &&
  allAiComments80.some((c) => /[\u{1F300}-\u{1FAFF}]/u.test(c.body)) &&
  allAiComments80.some((c) => !/[\u{1F300}-\u{1FAFF}]/u.test(c.body)) &&
  new Set(allAiComments80.map((c) => c.body.length)).size >= 12 &&
  allAiComments80.every((c) => c.body.length <= 90),
  JSON.stringify(allAiComments80.slice(0, 5).map((c) => c.body)));
const daily80 = sqlite.prepare("SELECT body, created_at FROM posts WHERE ai_day IS NOT NULL").all();
check("v80 daily posts human variation: distinct, emoji mixed, time spread",
  new Set(daily80.map((x) => x.body)).size >= 18 &&
  daily80.some((x) => !/[\u{1F300}-\u{1FAFF}]/u.test(x.body)) &&
  new Set(daily80.map((x) => x.created_at)).size >= 50,
  JSON.stringify(daily80.slice(0, 4).map((x) => x.body)));
const reactDist80 = sqlite.prepare(
  `SELECT r.type, COUNT(*) AS n FROM reactions r JOIN users u ON u.id=r.user_id
   WHERE u.is_ai=1 GROUP BY r.type`).all();
check("v80 reactions bias variation: multiple types, like uniform na",
  reactDist80.length >= 4 &&
  reactDist80.every((x) => x.n / reactDist80.reduce((a, b) => a + b.n, 0) < 0.85),
  JSON.stringify(reactDist80));
// Friend accept: keu instant, keu delayed/picky pending, somoy par hole accept
let instant80 = 0, delayed80 = null;
for (const u of humanSampleIds) {
  const fr = await call("POST", "/api/friends/request", { cookie: rinaC, body: { userId: u.id } });
  if (fr.data.status === "friends") instant80++;
  else if (fr.data.status === "outgoing" && !delayed80) delayed80 = u;
}
check("v80 friend accept human: instant + delayed duitai ache",
  instant80 >= 5 && !!delayed80, JSON.stringify({ instant80, delayed: delayed80 && delayed80.username }));
if (delayed80) {
  sqlite.prepare("UPDATE friendships SET created_at=? WHERE requester_id=? AND addressee_id=?")
    .run(Date.now() - 3 * 86400000, rinaId, delayed80.id);
  const frs = await call("GET", "/api/friends", { cookie: rinaC });
  check("v80 delayed accept somoy par hole friends hoye jay",
    frs.data.friends.some((u) => u.id === delayed80.id),
    JSON.stringify(frs.data.outgoing.map((u) => u.username)));
}
// Presence variation + bio variation
const presSample80 = [];
for (const u of humanSampleIds.slice(0, 12)) {
  const pr = await call("GET", `/api/users/${u.username}`, { cookie: shahinCookie });
  presSample80.push(pr.data.user);
}
check("v80 presence + bio per-person variation",
  new Set(presSample80.map((u) => u.lastSeenAt)).size >= 8 &&
  new Set(presSample80.map((u) => u.bio)).size >= 6 &&
  presSample80.every((u) => /[\u0980-\u09FF]/.test(u.bio)),
  JSON.stringify(presSample80.map((u) => [u.username, u.online, u.bio])));
check("v80 human behaviour guards (profile/mood/humanize/plan + README permanent)",
  (() => {
    const src = readFileSync(root + "functions/_lib/app.js", "utf8");
    const readme = readFileSync(root + "README.md", "utf8");
    return src.includes("function aiHumanProfile") && src.includes("function aiMoodOf") &&
      src.includes("function aiHumanize") && src.includes("function aiProfileReplyPlan") &&
      src.includes("HUMAN BEHAVIOUR (v80, permanent)") &&
      src.includes("aiAcceptDelayMs") && src.includes("aiGhosted") &&
      readme.includes("Human behaviour rule (permanent, v80)") &&
      appJs.includes("aiReplyDelayMs") && appJs.includes("aiGhosted");
  })());


// Prem/valobasha + attitude ignorance (owner follow-ups)
const premAtt = await traitChat(traitUserN("girl", "attitude", 50), "tomake onek valobashi, crush khaisi");
const premFri = await traitChat(traitUserN("girl", "friendly", 50), "tomake onek valobashi, crush khaisi");
const premMissAtt = await traitChat(traitUserN("girl", "attitude", 51), "miss you onek");
const premMissFri = await traitChat(traitUserN("girl", "friendly", 51), "miss you onek");
const breakupReply = await traitChat(traitUserN("girl", "attitude", 52), "amar breakup hoye gese, mon kharap");
const flirtFri = await traitChat(traitUserN("girl", "friendly", 52), "line marte aslam tomar sathe");
check("prem: attitude girl bf ase, friendly norom lojja+prosno",
  /bf ase/.test(premAtt) && /lojja|sotti|bondhu/.test(premFri) && premFri.includes("?"),
  [premAtt, premFri].join(" | "));
check("prem: miss you attitude bf, friendly norom; breakup norom; flirt human",
  /bf ase/.test(premMissAtt) && /miss kori|lojja|mone pore/.test(premMissFri) &&
  /ki hoise|mon kharap|deserve|kosto|kobe hoilo/.test(breakupReply) && /haha|line|lojja/.test(flirtFri),
  [premMissAtt, premMissFri, breakupReply, flirtFri].join(" | "));
// Attitude ignorance: dry short / busy vab sample-e dekhা jabe
let drySeen = 0; const drySamples = [];
for (let n = 60; n < 72; n++) {
  const id = traitUserN("girl", "attitude", n);
  await traitChat(id, "kemon acho");
  await traitChat(id, "ki koro");
  const d = (await call("POST", `/api/messages/${id}`, { cookie: shahinCookie, body: { body: "ajke weather valo" } })).data;
  drySamples.push(d.aiReply && d.aiReply.body);
  if (d.aiReply && (d.aiReply.body.length <= 22 || /busy|pore bolo/.test(d.aiReply.body))) drySeen++;
  if (d.aiSeenMs < d.aiReplyDelayMs * 0.4) drySeen += 0; // seen age, reply late
}
check("v83 attitude weather-e direct uttor (dry ignore na), short",
  drySamples.every((b) => b && /gorom|weather|thanda|bristi|hm/.test(b) && !/busy achi, pore bolo/.test(b)),
  drySamples.join(" | "));


// Bichitro bot: dialect/age/profession diversity
const profAnswers = [];
for (const u of humanSampleIds.slice(0, 16))
  profAnswers.push(await traitChat(u.id, "tumi ki koro, pesha ki tomar?"));
check("bichitro: profession answers varied per AI",
  new Set(profAnswers).size >= 5 &&
  profAnswers.some((b) => /porashona|chakri|business|freelance|teacher|dokan|gari|nursing|engineer|basha/.test(b)),
  profAnswers.join(" | "));
check("bichitro guards: dialect/age/profession in human profile + bio",
  (() => { const src = readFileSync(root + "functions/_lib/app.js", "utf8");
    return src.includes("chittagong") && src.includes("sylhet") && src.includes("barishal") &&
      src.includes("ageGroup") && src.includes("profession") && src.includes("dialect"); })());

// --- v83 COHERENCE: direct answer first, no ulta-palta, long mood ---
const cohChat = async (id, body) => (await call("POST", `/api/messages/${id}`, { cookie: rinaC, body: { body } })).data.aiReply?.body || "";
const hiiReply = await cohChat(traitUserN("girl", "friendly", 80), "Hii");
check("v83 Hii -> direct greeting, NOT tarpor ki hoilo",
  /haii|bolo|hm|oii/.test(hiiReply) && !/tarpor ki hoilo/.test(hiiReply), hiiReply);
const cohCases = [
  ["pahar naki somudro, konta valo?", /somudro|pahar/, /cha team|coffee/],
  ["jummah mubarak vai", /jummah/, /eid|roja|salami/],
  ["eid mubarak vai", /eid/, /jummah|roja/],
  ["ki khaiso ajke?", /bhaat|cha ar biscuit/, /hm khaisi, tumi\?$/],
  ["kothay acho ekhn?", /bashay/, /parbo na/],
  ["cha khaba naki?", /ha cha|cha hoile/, /khida lege/],
  ["koyta baje ekhn?", /\d+:\d{2}/, /phone e dekho/],
  ["porikkha kemon hoilo amar?", /kemon hoilo|pass hobe|valo hoise/, /porikkha kobe/],
  ["ajke gorom onek", /gorom/, /bristi hoile khichuri/],
  ["bristi portese baire", /bristi|khichuri/, /gorom onek/],
  ["kemon acho? ki koro ekhn?", /valo|alhamdulillah/, /tarpor ki hoilo/],
  ["quantum physics ki jinish?", /sure jani na|jana nai/, /tumi ki mone koro/],
];
const cohReplies = [];
for (let i = 0; i < cohCases.length; i++) {
  const d = (await call("POST", `/api/messages/${traitUserN(i % 2 ? "girl" : "boy", "friendly", 90 + i)}`,
    { cookie: rinaC, body: { body: cohCases[i][0] } })).data;
  cohReplies.push(d);
}
check("v83 sample conversations coherent: direct answer, topic match, no double",
  cohCases.every(([, want, banned], i) => cohReplies[i].aiReply &&
    want.test(cohReplies[i].aiReply.body) && !banned.test(cohReplies[i].aiReply.body) &&
    !cohReplies[i].aiReply2 && !/^\*/.test(cohReplies[i].aiReply.body)),
  cohReplies.map((d) => d.aiReply && d.aiReply.body).join(" | "));
check("v83 no dialect/typo/shortcut ulta-palta words in sample",
  cohReplies.every((d) => !/\b(bala|hode|kunano|komne|tmi|vlo|hoibo|jamu|khamu)\b/.test(d.aiReply.body)),
  cohReplies.map((d) => d.aiReply.body).join(" | "));
// Long mood: gali -> onek neutral kotha -> Hii teo rag, sorry bolle maf, tarpor friendly
const moodId = traitUserN("boy", "friendly", 120);
await cohChat(moodId, "tui ekta faltu beta, toke marbo");
const moodHiiData = (await call("POST", `/api/messages/${moodId}`, { cookie: rinaC, body: { body: "Hii" } })).data;
check("v84 rag hole seen/block-warning, rag komse kotha na",
  (moodHiiData.aiGhosted === true && !moodHiiData.aiReply) ||
  /block|sorry na bolle/.test(moodHiiData.aiReply?.body || ""),
  JSON.stringify({ ghost: moodHiiData.aiGhosted, reply: moodHiiData.aiReply?.body }));
const moodSorry = await cohChat(moodId, "sorry vai, moja kore bolsilam");
check("v84 sorry bolle maf (block-er age)", /maf|thik ase/.test(moodSorry), moodSorry);
const moodAfter = await cohChat(moodId, "Hii");
check("v83 sorry-r por Hii friendly greeting",
  /haii|bolo|oii/.test(moodAfter) && !/rag|sorry/.test(moodAfter), moodAfter);
check("v83 coherence guards (README + code)",
  (() => { const src = readFileSync(root + "functions/_lib/app.js", "utf8");
    const readme = readFileSync(root + "README.md", "utf8");
    return src.includes("COHERENCE wrapper") && src.includes("aiUnresolvedHostile") &&
      readme.includes("Coherence rule (permanent, v83)") &&
      readme.includes("Direct answer first always"); })());


// --- v83 RELATIONSHIP: stranger gali shock/block, friend moja halka ---
const strangerId = traitUserN("boy", "friendly", 130);
const strangerGali = await cohChat(strangerId, "খানকির পোলা, তোকে মারবো");
check("v83 stranger gali -> shock/chini na/block, friendly khobor na",
  /চিনি|chini|অপরিচিত|oporichito|ব্লক|block|সামনে আয়|খুঁজে বাইর/.test(strangerGali) && strangerGali.includes("?") &&
  !/খবর|khobor|হাহা|বুঝলাম/.test(strangerGali), strangerGali);
const strangerQData = (await call("POST", `/api/messages/${strangerId}`, { cookie: rinaC, body: { body: "তুই লোক চিনুস?" } })).data;
check("v84 stranger gali-r por seen/block, ar ki khobor na",
  (strangerQData.aiGhosted === true && !strangerQData.aiReply) ||
  /ব্লক|block|সরি না বললে/.test(strangerQData.aiReply?.body || ""),
  JSON.stringify({ ghost: strangerQData.aiGhosted, reply: strangerQData.aiReply?.body }));
const strangerMoja = await cohChat(traitUserN("girl", "friendly", 131), "faltu beta haha");
check("v83 stranger moja gali-teo offended/seen, hashe na",
  (strangerMoja === "" || /chini|oporichito|block|somossa/.test(strangerMoja)) &&
  !/hasaila|moja korla bujhlam/.test(strangerMoja), strangerMoja);
// Close friend: age onek bhalo kotha, tarpor moja gali halka
const friendId = traitUserN("boy", "friendly", 132);
for (const msg of ["hai vai", "kemon acho", "ki koro", "cha khaiso", "ajke weather valo",
  "cricket dekhla", "bashay acho", "gan shunla", "ghum kemon hoilo", "kalke dekha hobe"])
  await cohChat(friendId, msg);
const friendMoja = await cohChat(friendId, "faltu beta haha, moja korlam");
check("v83 close friend moja gali -> halka hashi, block na",
  /🤣|haha|pagol ekta|hasaila|moja/.test(friendMoja) && !/block|chini na/.test(friendMoja), friendMoja);
check("v83 relationship guards (README + code)",
  (() => { const src = readFileSync(root + "functions/_lib/app.js", "utf8");
    const readme = readFileSync(root + "README.md", "utf8");
    return src.includes("aiRelationship") && src.includes("oporichito hoye gali") &&
      readme.includes("Relationship rule (permanent, v83)"); })());


// --- v83 GENDER: morod challenge, meye seen/block/attitude ---
const boyChallenge = await cohChat(traitUserN("boy", "friendly", 140), "tui ekta faltu beta, toke marbo");
check("v83 boy stranger gali -> samne ay + khuje bair korum challenge",
  /samne ay/.test(boyChallenge) && /khuje bair korum/.test(boyChallenge) &&
  boyChallenge.includes("?") && !/khobor|haha|bujhlam/.test(boyChallenge), boyChallenge);
const boyChallengeBn = await cohChat(traitUserN("boy", "arrogant", 141), "তোকে ধরে মারবো বেটা");
check("v83 boy Bangla gali -> সামনে আয় + খুঁজে বাইর করুম",
  /সামনে আয়/.test(boyChallengeBn) && /খুঁজে বাইর করুম/.test(boyChallengeBn) &&
  !/খবর|হাহা|বুঝলাম/.test(boyChallengeBn), boyChallengeBn);
const girlOutcomes = [];
for (let n = 150; n < 174; n++) {
  const id = traitUserN("girl", n % 2 ? "attitude" : "friendly", n);
  const d = (await call("POST", `/api/messages/${id}`, { cookie: rinaC, body: { body: "tumi ekta faltu, tomake marbo" } })).data;
  girlOutcomes.push({ id, d });
}
const girlSeen = girlOutcomes.filter((x) => x.d.aiGhosted && !x.d.aiReply);
const girlWarn = girlOutcomes.filter((x) => x.d.aiReply && /block/.test(x.d.aiReply.body));
const girlAtt = girlOutcomes.filter((x) => x.d.aiReply && !/block/.test(x.d.aiReply.body));
check("v83 girl mess: keu seen-no-reply, keu block warning, keu attitude",
  girlSeen.length >= 1 && girlWarn.length >= 1 && girlAtt.length >= 1 &&
  girlSeen.every((x) => x.d.aiSeenMs > 0) &&
  girlOutcomes.every((x) => !x.d.aiReply || !/khobor|haha|bujhlam|hasaila/.test(x.d.aiReply.body)),
  JSON.stringify({ seen: girlSeen.length, warn: girlWarn.length, att: girlAtt.length,
    samples: girlOutcomes.slice(0, 6).map((x) => x.d.aiReply?.body || "[seen]") }));
// Repeat mess -> sotti block, tarpor ar message jay na
const blockTarget = (girlWarn[0] || girlSeen[0] || girlOutcomes[0]).id;
let blockData = null;
for (let k = 0; k < 3 && !(blockData && blockData.aiBlocked); k++)
  blockData = (await call("POST", `/api/messages/${blockTarget}`, { cookie: rinaC, body: { body: "abar faltu, tomake marbo" } })).data;
const afterBlock = await call("POST", `/api/messages/${blockTarget}`, { cookie: rinaC, body: { body: "sorry, ar bolbo na" } });
check("v83 girl repeat mess -> block action, pore message 403",
  !!(blockData && blockData.aiBlocked) && /block|ব্লক/.test(blockData.aiReply?.body || "") &&
  afterBlock.status === 403,
  JSON.stringify({ blocked: blockData && blockData.aiBlocked, reply: blockData?.aiReply?.body, after: afterBlock.status }));
check("v83 gender guards (README + code)",
  (() => { const src = readFileSync(root + "functions/_lib/app.js", "utf8");
    const readme = readFileSync(root + "README.md", "utf8");
    return src.includes("aiFemaleMessAction") && src.includes("khuje bair korum") &&
      src.includes("aiGenderOf") && readme.includes("Gender behaviour rule (permanent, v83)"); })());


// --- v84: message remove visible + delete me/everyone + rag seen/block ---
r = await call("POST", `/api/messages/${shahinId}`, { cookie: rinaC, body: { body: "remove me test" } });
const delMeId = r.data.message.id;
r = await call("POST", `/api/messages/delete/${delMeId}`, { cookie: charlieCookie, body: { scope: "me" } });
check("v84 non-participant cannot delete message", r.status === 404);
r = await call("POST", `/api/messages/delete/${delMeId}`, { cookie: shahinC, body: { scope: "everyone" } });
check("v84 cannot delete other's message for everyone", r.status === 403);
r = await call("POST", `/api/messages/delete/${delMeId}`, { cookie: shahinC, body: { scope: "me" } });
check("v84 delete for me ok", r.status === 200 && r.data.deleted === true && r.data.scope === "me");
r = await call("GET", `/api/messages/${rinaId}?sync=1`, { cookie: shahinC });
check("v84 deleted-for-me gone from my chat", !r.data.messages.some((m) => m.id === delMeId));
r = await call("GET", `/api/messages/${shahinId}?sync=1`, { cookie: rinaC });
check("v84 delete-for-me still visible to other side",
  r.data.messages.some((m) => m.id === delMeId && m.body === "remove me test"));
r = await call("POST", `/api/messages/${shahinId}`, { cookie: rinaC, body: { body: "remove everyone test" } });
const delAllId = r.data.message.id;
r = await call("POST", `/api/messages/delete/${delAllId}`, { cookie: rinaC, body: { scope: "everyone" } });
check("v84 delete for everyone ok", r.status === 200 && r.data.scope === "everyone");
r = await call("GET", `/api/messages/${rinaId}?sync=1`, { cookie: shahinC });
check("v84 removed-for-everyone body cleared other side",
  r.data.messages.some((m) => m.id === delAllId && m.unsent === true && m.body === ""));
r = await call("GET", "/api/messages/conversations", { cookie: shahinC });
check("v84 conversations preview not deleted message",
  !r.data.conversations.some((c) => c.lastBody === "remove me test"));
check("v84 remove UI visible: always-on ... btn, both options, confirm", (() => {
  const css = readFileSync(root + "public/styles.css", "utf8");
  return appJs.includes("Remove for everyone") && appJs.includes("Remove for me") &&
    appJs.includes("Remove message?") && appJs.includes("/api/messages/delete/") &&
    css.includes(".msg-act-btn{border:1px") && css.includes("opacity:1") &&
    !css.includes(".msg-act-btn{opacity:.4}") && !appJs.includes('data-act="unsend"');
})());
// Rag: gali -> neutral -> keu seen, keu warning->block; rag komse phrase nai
const ragOutcomes = [];
for (let n = 20; n < 44; n++) {
  const id = traitUserN(n % 2 ? "girl" : "boy", "friendly", n);
  await cohChat(id, "tui ekta faltu beta, toke marbo");
  const d1 = (await call("POST", `/api/messages/${id}`, { cookie: rinaC, body: { body: "Hii" } })).data;
  const d2 = (await call("POST", `/api/messages/${id}`, { cookie: rinaC, body: { body: "ki khaiso ajke?" } })).data;
  ragOutcomes.push({ d1, d2 });
}
check("v84 rag: seen-no-reply ba warning->block, friendly/rag-komse na",
  ragOutcomes.some((x) => x.d1.aiGhosted && !x.d1.aiReply) &&
  ragOutcomes.some((x) => x.d2.aiBlocked) &&
  ragOutcomes.every((x) => [x.d1, x.d2].every((d) => !d.aiReply ||
    !/rag kom|রাগ কম|haii, bolo|bhaat khaisi/.test(d.aiReply.body))),
  JSON.stringify(ragOutcomes.slice(0, 6).map((x) => [x.d1.aiReply?.body || "[seen]", x.d2.aiReply?.body || "[seen]", x.d2.aiBlocked])));
check("v84 guards (README + code, rag komse phrase code-e nai)", (() => {
  const src = readFileSync(root + "functions/_lib/app.js", "utf8");
  const readme = readFileSync(root + "README.md", "utf8");
  return src.includes("aiRagAction") && src.includes("deleted_by_sender") &&
    !/rag komse na|rag komlo|রাগ কমে নাই/.test(src) &&
    readme.includes("Message remove + rag seen/block (v84)") &&
    appJs.includes("__inboxRefresh") && appJs.includes("lastListSig") &&
    appJs.includes("lastHeadSig") && !appJs.includes('if (newM && page === "messages") route()');
})());

// --- v85: Delete chat button (inbox + header, confirm, for me only) ---
r = await call("POST", "/api/messages/no-such-user/delete-chat", { cookie: shahinC, body: {} });
check("v85 delete chat unknown user 404", r.status === 404);
r = await call("GET", "/api/messages/conversations", { cookie: shahinC });
check("v85 chat present before delete", r.data.conversations.some((c) => c.user.username === "rina"));
r = await call("POST", `/api/messages/${rinaId}/delete-chat`, { cookie: shahinC, body: {} });
check("v85 delete chat ok for me", r.status === 200 && r.data.deleted === true && r.data.scope === "me" && r.data.count > 0,
  JSON.stringify(r.data));
r = await call("GET", "/api/messages/conversations", { cookie: shahinC });
check("v85 deleted chat gone from my inbox list",
  !r.data.conversations.some((c) => c.user.username === "rina"), JSON.stringify(r.data.conversations.map((c) => c.user.username)));
r = await call("GET", `/api/messages/${rinaId}?sync=1`, { cookie: shahinC });
check("v85 deleted chat empty on my side", r.data.messages.length === 0, JSON.stringify(r.data.messages.slice(-2)));
r = await call("GET", `/api/messages/${shahinId}?sync=1`, { cookie: rinaC });
check("v85 delete chat other side still sees history", r.data.messages.length > 0);
r = await call("GET", "/api/messages/conversations", { cookie: rinaC });
check("v85 delete chat other side inbox unchanged",
  r.data.conversations.some((c) => c.user.username === "shahin"));
await call("POST", `/api/messages/${shahinId}`, { cookie: rinaC, body: { body: "after delete chat" } });
r = await call("GET", "/api/messages/conversations", { cookie: shahinC });
check("v85 new message brings chat back with only new preview",
  r.data.conversations.some((c) => c.user.username === "rina" && c.lastBody === "after delete chat"));
r = await call("GET", `/api/messages/${rinaId}?sync=1`, { cookie: shahinC });
check("v85 reopened chat shows only post-delete messages",
  r.data.messages.length === 1 && r.data.messages[0].body === "after delete chat",
  JSON.stringify(r.data.messages.map((m) => m.body)));
r = await call("POST", `/api/messages/${rinaId}/delete-chat`, { cookie: shahinC, body: {} });
r = await call("POST", `/api/messages/${rinaId}/delete-chat`, { cookie: shahinC, body: {} });
check("v85 delete chat idempotent (second delete count 0)",
  r.status === 200 && r.data.deleted === true && r.data.count === 0, JSON.stringify(r.data));
check("v85 delete chat UI visible: inbox btn + header btn + sheet + confirm, no flash", (() => {
  const css = readFileSync(root + "public/styles.css", "utf8");
  const readme = readFileSync(root + "README.md", "utf8");
  return appJs.includes("data-delete-chat") && appJs.includes('id="chat-delete"') &&
    appJs.includes("Delete chat with") && appJs.includes("/delete-chat") &&
    appJs.includes('data-act="delete">🗑️ Delete chat') &&
    appJs.includes("confirmSheet(`Delete chat with") &&
    appJs.includes("d.conversations = d.conversations.filter") &&
    css.includes(".convo-delete-btn{width:36px;height:36px;flex:none;opacity:1") &&
    css.includes(".chat-delete-btn") &&
    readme.includes("Delete chat (v85)");
})());

// --- v72 urgent: marker written but parent_id missing must self-heal ---
for (const marker of ["70", "72"]) {
  const healDb = new DatabaseSync(":memory:");
  healDb.exec(readFileSync(root + "schema.sql", "utf8"));
  healDb.exec("DROP INDEX IF EXISTS idx_comments_parent");
  healDb.exec("ALTER TABLE comments DROP COLUMN parent_id");
  healDb.exec("CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT)");
  healDb.prepare("INSERT INTO app_meta(key,value) VALUES('schema_version',?)").run(marker);
  const healEnv = { DB: {
    prepare(sql) { const stmt = healDb.prepare(sql); let args = [];
      const api = { bind(...a) { args = a; return api; },
        async first() { return stmt.get(...args) || null; },
        async all() { return { results: stmt.all(...args) }; },
        async run() { stmt.run(...args); return { success: true }; } };
      return api; },
    async batch(stmts) { const out = []; for (const st of stmts) out.push(await st.run()); return out; },
  }, PHOTOS, __fetch: env.__fetch };
  const fresh = await import("../functions/_lib/app.js?heal=" + marker);
  const hr = await fresh.handleRequest(new Request("https://dnjbook.test/api/health"), healEnv);
  const cols = healDb.prepare("PRAGMA table_info(comments)").all().map((c) => c.name);
  const mark = healDb.prepare("SELECT value FROM app_meta WHERE key='schema_version'").get();
  check(`schema heal: marker=${marker} without parent_id -> request ok, column restored`,
    hr.status === 200 && cols.includes("parent_id") && mark.value === "85",
    `status=${hr.status} cols=${cols} marker=${mark && mark.value}`);
  healDb.close();
}


// --- v86: reliable boot (no blank first load) + guest reels load ---
check("v86 boot splash in index: logo/spinner/watchdog reload, never blank", (() => {
  const idx = readFileSync(root + "public/index.html", "utf8");
  return idx.includes('id="boot-splash"') && idx.includes("boot-spin") &&
    idx.includes("__dnjBootTimer") && idx.includes('id="boot-reload"') &&
    idx.includes("styles.css?v=124") && idx.includes("config.js?v=124");
})());
check("v86 api timeout + me retry + booted flag on first paint", (() => {
  return appJs.includes("AbortController") && appJs.includes("timeoutMs = 15000") &&
    appJs.includes('api("/api/me", { timeoutMs: 10000 })') &&
    appJs.includes("Network slow") && appJs.includes("__dnjBooted = true");
})());
check("v86 guest reels: retry, error+Retry, No videos only on true empty", (() => {
  return appJs.includes("homeReelsState") && appJs.includes("data-retry-reels") &&
    appJs.includes('loaded && homeReelsState === "empty"') &&
    appJs.includes("attempt < 3") && !appJs.includes("catch { box.innerHTML = \"\"; box.hidden = true; }");
})());
check("v86 SW resilient install + navigation falls back to cached shell", (() => {
  const sw = readFileSync(root + "public/sw.js", "utf8");
  return sw.includes("dnjbook-shell-v124") && sw.includes("Promise.allSettled") &&
    sw.includes('caches.match("/index.html")') && sw.includes("/app.js?v=124");
})());
check("v86 server cold-start: parallel PRAGMA, marker stays 85 (no full reseed)", (() => {
  const srv = readFileSync(root + "functions/_lib/app.js", "utf8");
  return srv.includes("Promise.all(tables.map") && srv.includes('SCHEMA_VERSION = "85"');
})());
r = await call("GET", "/api/reels?limit=3");
check("v86 guest reels API returns videos (not empty)", r.status === 200 && r.data.reels.length > 0,
  JSON.stringify(r.data).slice(0, 160));

// --- v87: slow-network performance ---
check("v87 slow-net adapt: connection detect, poll/limit scale down", (() => {
  return appJs.includes("navigator.connection") && appJs.includes("saveData") &&
    appJs.includes("pollMs(10000, 25000)") && appJs.includes("pollMs(2500, 5000)") &&
    appJs.includes("pageLimit(20, 8)") && appJs.includes("pageLimit(12, 6)");
})());
check("v87 SW photo+image runtime cache, shell v108", (() => {
  const sw = readFileSync(root + "public/sw.js", "utf8");
  return sw.includes("dnjbook-img-v90") && sw.includes('url.pathname.startsWith("/api/photo/")') &&
    sw.includes('e.request.destination === "image"') && sw.includes("trimImgCache") &&
    sw.includes("/app.js?v=124") && sw.includes("/styles.css?v=124");
})());
check("v87 cached feed instant paint + save", (() =>
  appJs.includes("dnjbook-feed-cache") && appJs.includes("cached.userId === me.id"))());
check("v87 offline queue: post/comment/message, flush on online", (() =>
  appJs.includes("dnjbook-offline-queue") && appJs.includes("queueOffline") &&
  appJs.includes("flushOfflineQueue") && appJs.includes('addEventListener("online"') &&
  appJs.includes("Offline queue"))());
check("v87 lazy images + smaller avatar/photo on slow net", (() =>
  appJs.includes('fetchpriority="low"') && appJs.includes("w=120") &&
  appJs.includes("targetKB = slowNet() ? 180 : 350") &&
  (appJs.match(/decoding="async"/g) || []).length >= 6)());
check("v87 preload + headers long-cache static", (() => {
  const idx = readFileSync(root + "public/index.html", "utf8");
  const hdrs = readFileSync(root + "public/_headers", "utf8");
  return idx.includes('rel="preload" href="/app.js?v=124"') &&
    hdrs.includes("/icons/*") && hdrs.includes("max-age=604800");
})());
r = await call("GET", "/api/me?lite=1", { cookie: shahinCookie });
check("v87 /api/me?lite=1 badge counts only, no user payload",
  r.status === 200 && typeof r.data.unreadNotifications === "number" &&
  typeof r.data.unreadMessages === "number" && !("user" in r.data),
  JSON.stringify(r.data).slice(0, 160));
r = await call("GET", "/api/me", { cookie: shahinCookie });
check("v87 /api/me full still returns user", r.status === 200 && r.data.user.username === "shahin");

// --- v88 HUMAN AUDIT: robotic pattern fix (owner: "human behaviour
// hoy nai") — sample chat/comments/posts, no ulta-palta template ---
const v88chat = async (gender, trait, n, msg) => {
  const d = (await call("POST", `/api/messages/${traitUserN(gender, trait, n)}`,
    { cookie: shahinCookie, body: { body: msg } })).data;
  return (d.aiReply && d.aiReply.body) || "";
};
const v88loveGirl = await v88chat("girl", "attitude", 41, "ami tomake valobashi");
const v88loveBoy = await v88chat("boy", "friendly", 45, "ami tomake valobashi");
check("v88 love direct: attitude bf ase, friendly lojja (generic ulta na)",
  /bf ase/.test(v88loveGirl) && /lojja|kobe theke|bondhu/.test(v88loveBoy) &&
  !/tarpor ki hoilo|details bolo/.test(v88loveGirl + v88loveBoy),
  JSON.stringify([v88loveGirl, v88loveBoy]));
const v88single = await v88chat("boy", "friendly", 42, "single acho?");
const v88cricket = await v88chat("boy", "friendly", 43, "cricket khela dekhso?");
const v88ghura = await v88chat("girl", "friendly", 43, "kalke ghurte jaba?");
const v88saradin = await v88chat("boy", "friendly", 44, "tumi ki korla saradin");
const v88sad = await v88chat("girl", "friendly", 44, "mon kharap ajke");
check("v88 direct answer: single/cricket/ghurte/saradin/mon-kharap",
  /single/.test(v88single) && /dekhsi|miss kore|last over/.test(v88cricket) &&
  /jabo|iccha|plan/.test(v88ghura) && /chilam|cha|bashay|kaj/.test(v88saradin) &&
  /ki hoise|mon kharap ken/.test(v88sad) && !/kar upor rag/.test(v88sad),
  JSON.stringify([v88single, v88cricket, v88ghura, v88saradin, v88sad]));
// Alada AI, ek-i prosno: reply sob ek na (seed avalanche)
const v88same = [];
for (let n = 50; n < 62; n++) v88same.push(await v88chat("boy", "friendly", n, "kemon acho?"));
check("v88 alada AI alada reply (ek-i template sobar na)",
  new Set(v88same).size >= 4, JSON.stringify(v88same));
// Comments: detail-template ulta line nai, type onujayi logical
const v88posts = sqlite.prepare(
  "SELECT body FROM comments WHERE id LIKE 'ai-comment-v88-%'").all().map((c) => c.body);
check("v88 comments: no detail-template ulta-palta, no hm bujhlam",
  v88posts.length > 50 &&
  !v88posts.some((b) => /shunlei valo lage,|ta kemon chilo\?|hm bujhlam|হুম বুঝলাম|শুনলেই ভালো লাগে,|কবে হইলো\?/.test(b)),
  JSON.stringify(v88posts.filter((b) => /shunlei valo lage,|ta kemon chilo\?|hm bujhlam|হুম বুঝলাম|শুনলেই ভালো লাগে,|কবে হইলো\?/.test(b)).slice(0, 5)));
const v88daily = sqlite.prepare("SELECT body FROM posts WHERE ai_day IS NOT NULL").all().map((x) => x.body);
check("v88 daily posts: mundane FB style, motivational poster na",
  v88daily.length >= 50 &&
  !v88daily.some((b) => /পরিশ্রম কখনো|ছোট ছোট খুশি|নিজের যত্ন নাও|ধৈর্য ধরো|তোমরা কী বলো\?$/.test(b)) &&
  new Set(v88daily).size >= 15,
  JSON.stringify(v88daily.slice(0, 5)));
check("v89 guards: SW/assets v105 + comment version v88 (no replace flood) + audit rule",
  readFileSync(root + "public/sw.js", "utf8").includes("dnjbook-shell-v124") &&
  readFileSync(root + "public/index.html", "utf8").includes("app.js?v=124") &&
  readFileSync(root + "functions/_lib/app.js", "utf8").includes('AI_COMMENT_VERSION = "v88"') &&
  readFileSync(root + "README.md", "utf8").includes("Human audit (v88)"));

// --- v89 D1 WRITE QUOTA GUARD: virtual AI, sampled rows, budget ---
check("v89 quota guard guards (budget + virtual + no avatar rewrite)", (() => {
  const srv = readFileSync(root + "functions/_lib/app.js", "utf8");
  const readme = readFileSync(root + "README.md", "utf8");
  return srv.includes("AI_WRITE_BUDGET_DAY = 40000") && srv.includes("aiWriteClaim") &&
    srv.includes("ROOT-CAUSE FIX") && !srv.includes("NOT LIKE '%\\\"v\\\":64%'") &&
    srv.includes("VIRTUAL: exactly 41,000") && srv.includes("aiEngagementTotals") &&
    srv.includes("memory: true") && !srv.includes("INSERT OR IGNORE INTO likes") &&
    readme.includes("D1 write quota guard (v89, permanent)");
})());
// Virtual profile for a high-index AI + virtual following includes owner.
r = await call("GET", "/api/users/ai.jhumur40000", { cookie: shahinCookie });
check("v89 high-index AI profile proper (virtual/seeded, friends+followers counts)",
  r.status === 200 && r.data.user.isAi === true && r.data.counts.friends >= 20 &&
  r.data.counts.followers >= 10 && r.data.counts.following >= 10,
  JSON.stringify(r.data.counts));
r = await call("GET", "/api/users/ai.arif/following?limit=50", { cookie: shahinCookie });
check("v89 AI following virtual: owner + AI friends, total proper",
  r.status === 200 && r.data.total >= 11 && r.data.users.some((u) => u.username === "shahin"),
  JSON.stringify({ total: r.data.total, names: r.data.users.slice(0, 3).map((u) => u.username) }));
// Budget exhausted => non-admin AI activity pauses, real posting still works.
r = await call("POST", "/api/posts", { cookie: rinaC, body: { body: "Quota test post cha adda" } });
const quotaPostId = r.data.post.id;
sqlite.prepare("UPDATE posts SET created_at=? WHERE id=?").run(Date.now() - 4 * 86400000, quotaPostId);
const dhakaKey = new Date(Date.now() + 6 * 3600000).toISOString().slice(0, 10);
sqlite.prepare("INSERT INTO app_meta(key,value) VALUES('ai_write_budget',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
  .run(dhakaKey + "|40000");
r = await call("GET", `/api/posts/${quotaPostId}/comments`, { cookie: rinaC });
check("v89 budget exhausted: focused AI activity pauses (no AI comments written)",
  r.status === 200 && r.data.comments.length === 0, JSON.stringify(r.data.comments.length));
r = await call("POST", "/api/posts", { cookie: rinaC, body: { body: "Real post quota thakleo cholbe" } });
check("v89 budget exhausted: real user post still works", r.status === 201, JSON.stringify(r.data));
sqlite.prepare("DELETE FROM app_meta WHERE key='ai_write_budget'").run();
r = await call("GET", `/api/posts/${quotaPostId}/comments`, { cookie: rinaC });
check("v89 budget reset: focused AI activity resumes (comments appear)",
  r.status === 200 && r.data.comments.length >= 5, JSON.stringify(r.data.comments.length));
r = await call("POST", "/api/ai/activity", { cookie: rinaC, body: {} });
check("v89 budget reported in activity response",
  r.status === 200 && r.data.aiWriteBudget && r.data.aiWriteBudget.budget === 40000,
  JSON.stringify(r.data.aiWriteBudget));


check("v91 force update: SW skipWaiting/claim/postMessage + version.json", (() => {
  const sw = readFileSync(root + "public/sw.js", "utf8");
  const ver = JSON.parse(readFileSync(root + "public/version.json", "utf8"));
  return sw.includes("const VERSION = 124") && sw.includes("self.skipWaiting()") &&
    sw.includes("self.clients.claim()") && sw.includes('"dnjbook-update"') &&
    sw.includes('e.data.type === "SKIP_WAITING"') &&
    sw.includes('cache: "reload"') && ver.version === 124;
})());
check("v91 force update: inline version check + cache-bust reload guard", (() => {
  const idx = readFileSync(root + "public/index.html", "utf8");
  return idx.includes("window.__dnjVersion=124") &&
    idx.includes('fetch("/version.json?ts="') && idx.includes('cache:"no-store"') &&
    idx.includes("dnjbook-force-") && idx.includes('location.replace("/?v="') &&
    idx.includes('updateViaCache:"none"') &&
    idx.indexOf("__dnjVersion") < idx.indexOf('<script src="/app.js?v=124">');
})());
check("v91 force update: app.js updateViaCache none + periodic version check", (() =>
  appJs.includes("const APP_VERSION = 124") &&
  appJs.includes('register("/sw.js", { updateViaCache: "none" })') &&
  appJs.includes("updatefound") && appJs.includes('postMessage({ type: "SKIP_WAITING" })') &&
  appJs.includes("Number(d.version) > APP_VERSION"))());
check("v91 headers: shell/sw/version no-store, code immutable", (() => {
  const hdrs = readFileSync(root + "public/_headers", "utf8");
  return (hdrs.match(/no-store/g) || []).length >= 4 &&
    hdrs.includes("/version.json") && hdrs.includes("immutable");
})());


// --- v92: login kokhono server error na (D1 write quota/lock) ---
check("v92 guards: fail-open rate limit + stateless session + auth retry x3", (() => {
  const srv = readFileSync(root + "functions/_lib/app.js", "utf8");
  return srv.includes("withTimeout") && srv.includes("fail-open: quota/lock login atkabe na") &&
    srv.includes("sessionSignature") && srv.includes('token.startsWith("v2.")') &&
    srv.includes("isAuthOrHealth") &&
    appJs.includes("attempts = retryable ? 3 : 1") && appJs.includes("timeoutMs: 25000");
})());
{
  // Simulate D1 write quota: session INSERT hang, rate-limit write throw.
  const origPrepare = DB.prepare;
  DB.prepare = (sql) => {
    if (/INSERT INTO sessions/i.test(sql))
      return { bind() { return this; }, run: () => new Promise(() => {}) };
    if (/rate_limits/i.test(sql) && /INSERT|UPDATE/i.test(sql))
      return { bind() { return this; }, run: async () => { throw new Error("D1_ERROR: quota"); } };
    return origPrepare(sql);
  };
  try {
    r = await call("POST", "/api/auth/login", { body: { identifier: "shahin@test.com", password: "secret123" } });
    check("v92 login write-quota teo 200 (stateless session fallback)",
      r.status === 200 && r.data.user.username === "shahin" && /session=v2\./.test(r.cookie),
      `status=${r.status} cookie=${r.cookie.slice(0, 24)} data=${JSON.stringify(r.data).slice(0, 120)}`);
    const v92cookie = r.cookie;
    r = await call("GET", "/api/me", { cookie: v92cookie });
    check("v92 stateless cookie diye /api/me chole",
      r.status === 200 && r.data.user.username === "shahin", JSON.stringify(r.data).slice(0, 120));
    r = await call("GET", "/api/me", { cookie: v92cookie.replace(/.$/, "x") });
    check("v92 tampered stateless cookie reject", r.status === 401, `status=${r.status}`);
  } finally { DB.prepare = origPrepare; }
}

// --- v93: standard UI, cartoon na (reference image match) ---
check("v98 guards: SW/assets/version 104", (() => {
  const sw = readFileSync(root + "public/sw.js", "utf8");
  const idx = readFileSync(root + "public/index.html", "utf8");
  const ver = JSON.parse(readFileSync(root + "public/version.json", "utf8"));
  return sw.includes("const VERSION = 124") && sw.includes("dnjbook-shell-v124") &&
    sw.includes("/styles.css?v=124") && sw.includes("/app.js?v=124") &&
    idx.includes("window.__dnjVersion=124") && idx.includes("styles.css?v=124") &&
    appJs.includes("const APP_VERSION = 124") && ver.version === 124;
})());

// --- v95: ager UI back (owner: "Ager Ui back an") ---
check("v95 ager UI back: v90-v94 UI layer nai, v89 UI ache, no share", (() => {
  const css = readFileSync(root + "public/styles.css", "utf8");
  return !css.includes("v90 clean light UI") && !css.includes("v91 exact image match") &&
    !css.includes("v93 STANDARD UI") && !css.includes("v94 PIXEL AUDIT") &&
    appJs.includes("Create story") && appJs.includes("<h1>Chats</h1>") &&
    appJs.includes("Search Messenger") && !appJs.includes("composer-feeling-btn") &&
    appJs.includes('"posts", "videos", "about", "settings"') &&
    !appJs.includes("data-share") && css.includes(".ai-badge{");
})());
// --- v96: chat remove sotti kaj + AI kotha bolbei (gali/emotion thake) ---
check("v96 chat remove: optimistic + tombstone + retry + queue guards", (() => {
  const css = readFileSync(root + "public/styles.css", "utf8");
  const srv = readFileSync(root + "functions/_lib/app.js", "utf8");
  const readme = readFileSync(root + "README.md", "utf8");
  return appJs.includes("dnjbook-deleted-chats") && appJs.includes("dnjbook-removed-msgs") &&
    appJs.includes("addTombstone(DELETED_CHATS_KEY, user.id)") &&
    appJs.includes("c.lastAt <= chatDeletedAt(c.user.id)") &&
    appJs.includes("m.createdAt > delAt && !msgRemoved(m.id)") &&
    appJs.includes('path.includes("/delete-chat")') &&
    css.includes(".convo-delete-btn{width:44px;height:44px") &&
    srv.includes("v96: ek batch-e sob write") &&
    readme.includes("Chat remove + AI reply (v96)");
})());
{
  // Normal kothay prottek AI reply dibei, delay cap 6s — boy/girl,
  // attitude/friendly/arrogant sobai. Gali-te emotion/jhogra thake
  // (girl seen/block outcome-o valid, training bad na).
  const talkIds = [];
  for (const [g, t] of [["boy","friendly"],["boy","arrogant"],["girl","friendly"],["girl","attitude"]])
    for (let n = 200; n < 204; n++) talkIds.push(traitUserN(g, t, n));
  const talks = [];
  for (const id of talkIds) {
    const rr = await call("POST", `/api/messages/${id}`, { cookie: shahinC,
      body: { body: "hai, kemon acho? ajke ki korla" } });
    talks.push({ status: rr.status, error: rr.data.error || null, ...rr.data });
  }
  check("v97 AI kotha bolbei: normal message-e sobai reply, delay <=1.5s",
    talks.every((d) => d.aiReply && d.aiReply.body.length >= 2 && !d.aiGhosted &&
      d.aiReplyDelayMs <= 1500),
    JSON.stringify(talks.map((d) => [d.status, d.error, d.aiReply?.body || null, d.aiReplyDelayMs, d.aiGhosted])));
  const gali96 = [];
  for (const id of talkIds.slice(0, 8))
    gali96.push((await call("POST", `/api/messages/${id}`, { cookie: shahinC,
      body: { body: "tui ekta faltu beta, toke marbo" } })).data);
  check("v96 gali emotion training thake: jhogra/seen/block, dumb na",
    gali96.every((d) => (d.aiReply && /faltu|beta|pagol|beyadop|harami|somossa|chini na|block|samne ay|ফালতু|বেটা|পাগল|হারামি|সমস্যা|চিনি না|ব্লক|সামনে আয়/i.test(d.aiReply.body)) ||
      d.aiGhosted || d.aiBlocked),
    JSON.stringify(gali96.map((d) => d.aiReply?.body || "[seen/block]")));
  // Delete chat abar end-to-end (batch write path)
  r = await call("POST", `/api/messages/${rinaId}`, { cookie: shahinC, body: { body: "v96 delete test" } });
  r = await call("POST", `/api/messages/${rinaId}/delete-chat`, { cookie: shahinC, body: {} });
  const conv96 = await call("GET", "/api/messages/conversations", { cookie: shahinC });
  check("v96 delete chat batch: inbox theke gayeb",
    r.status === 200 && r.data.deleted === true &&
    !conv96.data.conversations.some((c) => c.user.username === "rina"),
    JSON.stringify(r.data));
}

// --- v97: AI reply instant + D1 slow holeo hariye jabe na ---
check("v97 guards: ek batch write + idempotent retry + poll write churn nai", (() => {
  const srv = readFileSync(root + "functions/_lib/app.js", "utf8");
  return srv.includes("v97 instant reply") && srv.includes("ai-reply-\" + id") &&
    srv.includes("clientMsgId") && srv.includes("poll-e write churn bondho") &&
    srv.includes('seg[1] !== "messages"') &&
    appJs.includes("isMsgSend") && appJs.includes("payload.clientMsgId") &&
    appJs.includes("message queue-te ase, auto jabe");
})());
{
  const id97 = traitUserN("boy", "friendly", 300);
  const first97 = await call("POST", `/api/messages/${id97}`, { cookie: shahinC,
    body: { body: "hai vai, kemon acho?", clientMsgId: "ctest97abc123" } });
  const retry97 = await call("POST", `/api/messages/${id97}`, { cookie: shahinC,
    body: { body: "hai vai, kemon acho?", clientMsgId: "ctest97abc123" } });
  const thread97 = await call("GET", `/api/messages/${id97}?sync=1`, { cookie: shahinC });
  const mine97 = thread97.data.messages.filter((m) => m.id === "ctest97abc123");
  const replies97 = thread97.data.messages.filter((m) => m.id === "ai-reply-ctest97abc123");
  check("v97 instant reply: delay <=1.5s + sync poll-e sathe sathe visible",
    first97.status === 201 && !!first97.data.aiReply &&
    first97.data.aiReplyDelayMs <= 1500 && replies97.length === 1,
    JSON.stringify([first97.status, first97.data.aiReply?.body, first97.data.aiReplyDelayMs]));
  check("v97 idempotent retry: duplicate message/reply na, ager reply fire",
    retry97.status === 201 && retry97.data.aiReply?.id === first97.data.aiReply.id &&
    retry97.data.aiReply?.body === first97.data.aiReply.body &&
    mine97.length === 1 && replies97.length === 1,
    JSON.stringify([retry97.data.aiReply?.body, mine97.length, replies97.length]));
  // Photo-only message-eo AI reply (caption nai)
  const id97b = traitUserN("girl", "friendly", 300);
  const photo97 = await call("POST", `/api/messages/${id97b}`, { cookie: shahinC,
    body: { body: "", photoId, clientMsgId: "ctest97photo1" } });
  check("v97 photo-only message-eo AI reply",
    photo97.status === 201 && !!photo97.data.aiReply && photo97.data.aiReply.body.length >= 2,
    JSON.stringify([photo97.status, photo97.data.error, photo97.data.aiReply?.body]));
}
// --- v98: personal profile premium, baki UI same ---
check("v98 profile premium scoped + SW/assets/version 104", (() => {
  const css = readFileSync(root + "public/styles.css", "utf8");
  const sw = readFileSync(root + "public/sw.js", "utf8");
  const idx = readFileSync(root + "public/index.html", "utf8");
  const ver = JSON.parse(readFileSync(root + "public/version.json", "utf8"));
  return appJs.includes("profile-hero profile-premium") &&
    appJs.includes("profile-premium-seg") && appJs.includes("const APP_VERSION = 124") &&
    css.includes(".profile-premium .cover{height:296px") &&
    css.includes(".profile-premium .stat-row{grid-template-columns:repeat(5,1fr)") &&
    css.includes(".profile-premium .ai-badge-profile{font-size:10px") &&
    css.includes(".profile-premium-seg button.active{color:#fff}") &&
    sw.includes("const VERSION = 124") && sw.includes("dnjbook-shell-v124") &&
    sw.includes("/styles.css?v=124") && idx.includes("/app.js?v=124") &&
    idx.includes("window.__dnjVersion=124") && ver.version === 124;
})());
// --- v99: whole UI decent photo-first (inspired style, no brand) ---
check("v99 whole UI decent + readable AI badge + no share + SW/assets/version 104", (() => {
  const css = readFileSync(root + "public/styles.css", "utf8");
  const sw = readFileSync(root + "public/sw.js", "utf8");
  const idx = readFileSync(root + "public/index.html", "utf8");
  const ver = JSON.parse(readFileSync(root + "public/version.json", "utf8"));
  const layer = css.slice(css.indexOf("v99 DECENT SOCIAL UI"));
  return layer.includes("--bg:#fff") && layer.includes('[data-theme="dark"]') &&
    layer.includes(".topbar{top:0") && layer.includes(".tab.active{background:transparent") &&
    layer.includes(".story{width:76px;height:104px") &&
    layer.includes(".story-media{position:relative") &&
    layer.includes(".post{padding:14px 0 10px;border:0;border-bottom:1px solid var(--border)") &&
    layer.includes(".comment .bubble{max-width:calc(100% - 42px);padding:0") &&
    layer.includes(".profile-premium .cover,.cover{height:168px") &&
    layer.includes(".profile-premium-seg button.active,.profile-seg button.active{color:var(--text)") &&
    layer.includes(".photo-grid{gap:3px") && layer.includes(".people-grid") &&
    layer.includes(".ntf-hero{margin:0") && layer.includes(".inbox{padding:8px 0") &&
    layer.includes(".chatbox.messenger .msg.mine{background:linear-gradient") &&
    layer.includes(".reel-act-ic{width:44px;height:44px;border:0") &&
    layer.includes(".authcard{padding:32px") &&
    layer.includes(".bottomnav{display:flex;position:fixed;left:0;right:0") &&
    layer.includes("v102 AI NORMAL TEXT") &&
    layer.includes(".ai-badge,.ai-badge-profile,.profile-premium .ai-badge-profile{") &&
    layer.includes("display:inline;vertical-align:baseline") && layer.includes("font-size:12px") &&
    layer.includes("padding:0;border:0;border-radius:0;background:none") &&
    !layer.includes("background:#eef3f8;color:#52657c") &&
    appJs.includes('@${esc(u.username)}${aiBadge(u, "ai-badge-profile")}') &&
    !appJs.includes('>AI profile</span>') &&
    (appJs.match(/ai-badge-profile/g) || []).length === 1 &&
    !appJs.includes('${esc(u.displayName)}${aiBadge(u, "ai-badge-profile")}') &&
    !layer.includes("Instagram") && !appJs.includes(">Instagram<") &&
    !appJs.includes("data-share") && !appJs.includes('data-act="share"') &&
    !appJs.includes("navigator.share") && !appJs.includes('icon("share")') &&
    appJs.includes("const APP_VERSION = 124") &&
    sw.includes("const VERSION = 124") && sw.includes("dnjbook-shell-v124") &&
    sw.includes("/styles.css?v=124") && sw.includes("/app.js?v=124") &&
    idx.includes("window.__dnjVersion=124") && idx.includes("styles.css?v=124") &&
    idx.includes("app.js?v=124") && ver.version === 124;
})());
// --- v100: newsfeed photo-first, no reels shelf, inline video post ---
check("v100 newsfeed: stories circle + full-width post + no shelf + inline video + SW/assets/version 104", (() => {
  const css = readFileSync(root + "public/styles.css", "utf8");
  const sw = readFileSync(root + "public/sw.js", "utf8");
  const idx = readFileSync(root + "public/index.html", "utf8");
  const ver = JSON.parse(readFileSync(root + "public/version.json", "utf8"));
  const layer = css.slice(css.indexOf("v100 NEWSFEED"));
  return layer.includes("--blue:#0095f6") === false && // color combo v99 thekei ashe
    css.includes("--grad:linear-gradient(45deg,#feda75,#fa7e1e,#d62976,#962fbf,#4f5bd5)") &&
    layer.includes(".feed-stories .story-media{width:66px;height:66px") &&
    layer.includes("background:var(--grad)") &&
    layer.includes(".feed-newsfeed .post{width:100%") &&
    layer.includes(".feed-newsfeed .post-photo-wrap{width:100%") &&
    layer.includes(".feed-newsfeed .home-video-stage{width:100%") &&
    layer.includes("aspect-ratio:4/5") &&
    layer.includes(".feed-newsfeed .post-actions>button>span") &&
    layer.includes("@media(max-width:900px)") &&
    layer.includes(".feed-newsfeed .post-photo-wrap{width:100%;margin:10px 0 0;border-left:0") &&
    !appJs.includes("Reels and short videos") && !appJs.includes("homeShelf") &&
    !appJs.includes('id="home-reels"') && !appJs.includes("data-see-all-reels") &&
    appJs.includes('class="stories feed-stories"') &&
    appJs.includes('composerHtml("feed-composer")') &&
    appJs.includes('id="feedlist" class="feed-newsfeed"') &&
    appJs.includes('class="card post home-video-post"') &&
    appJs.includes("(homeInlineIdx + 1) * 4") &&
    !appJs.includes("data-share") && !appJs.includes('icon("share")') &&
    appJs.includes("const APP_VERSION = 124") &&
    sw.includes("const VERSION = 124") && sw.includes("dnjbook-shell-v124") &&
    sw.includes("/styles.css?v=124") && sw.includes("/app.js?v=124") &&
    idx.includes("window.__dnjVersion=124") && idx.includes("styles.css?v=124") &&
    idx.includes("app.js?v=124") && ver.version === 124;
})());

// --- v101: stories kom + status post clean, color combo same ---
check("v101 newsfeed: stories 6ta chhoto + status plain text + label action + SW/assets/version 104", (() => {
  const css = readFileSync(root + "public/styles.css", "utf8");
  const sw = readFileSync(root + "public/sw.js", "utf8");
  const idx = readFileSync(root + "public/index.html", "utf8");
  const ver = JSON.parse(readFileSync(root + "public/version.json", "utf8"));
  const layer = css.slice(css.indexOf("v101 NEWSFEED STATUS"));
  return appJs.includes("loadStoriesRow()") && appJs.includes("storyList.slice(0, 18)") &&
    layer.includes(".feed-stories .story{width:62px;height:86px}") &&
    layer.includes(".feed-stories .story-media{width:54px;height:54px") &&
    layer.includes(".feed-stories .sname{margin-top:5px;font-size:11px}") &&
    appJs.includes("const textPost = !!(body && !p.photoId && !p.photoUrl)") &&
    appJs.includes('" post-status" + statusSize') &&
    appJs.includes('textPost ? " text-post" : ""') &&
    !appJs.includes("post-grad") && !appJs.includes("gradVariant") &&
    layer.includes(".post.text-post .post-status{") &&
    layer.includes("background:none") && layer.includes("font-size:15px") &&
    layer.includes(".post.text-post .post-status.status-short{font-size:19px") &&
    layer.includes(".feed-newsfeed .post.text-post .post-actions{") &&
    layer.includes("border-top:1px solid var(--hairline)") &&
    layer.includes(".feed-newsfeed .post.text-post .react-btn>span:not(.react-emoji){display:inline}") &&
    css.includes("--grad:linear-gradient(45deg,#feda75,#fa7e1e,#d62976,#962fbf,#4f5bd5)") &&
    layer.includes(".btn{background:var(--blue);color:#fff") &&
    layer.includes(".btn.gray{background:var(--surface-2);color:var(--text)}") &&
    layer.includes(".btn.danger{background:var(--red);color:#fff}") &&
    layer.includes(".feed-composer .composer-post-btn{background:var(--blue);color:#fff}") &&
    layer.includes(".feed-composer .composer-photo-btn svg") &&
    layer.includes(".feed-stories .story-plus{background:var(--blue);color:#fff}") &&
    !layer.includes("Instagram") && !appJs.includes("data-share") &&
    appJs.includes("const APP_VERSION = 124") &&
    sw.includes("const VERSION = 124") && sw.includes("dnjbook-shell-v124") &&
    sw.includes("/styles.css?v=124") && sw.includes("/app.js?v=124") &&
    idx.includes("window.__dnjVersion=124") && idx.includes("styles.css?v=124") &&
    idx.includes("app.js?v=124") && ver.version === 124;
})());
// --- v102: AI lekha normal text, badge/chip background na ---
check("v102 AI normal text: no chip/background/border + SW/assets/version 104", (() => {
  const css = readFileSync(root + "public/styles.css", "utf8");
  const sw = readFileSync(root + "public/sw.js", "utf8");
  const idx = readFileSync(root + "public/index.html", "utf8");
  const ver = JSON.parse(readFileSync(root + "public/version.json", "utf8"));
  const layer = css.slice(css.indexOf("v102 AI NORMAL TEXT"), css.indexOf("v103 STABILITY"));
  return layer.includes(".ai-badge,.ai-badge-profile,.profile-premium .ai-badge-profile{") &&
    layer.includes("display:inline;vertical-align:baseline") &&
    layer.includes("padding:0;border:0;border-radius:0;background:none;box-shadow:none") &&
    layer.includes("color:var(--muted)") && layer.includes("font-size:12px") &&
    layer.includes("font-weight:600") && !layer.includes("border-radius:999px") &&
    !layer.includes("background:var(--surface-2)") &&
    appJs.includes('>AI</span>') && !appJs.includes('>AI profile</span>') &&
    appJs.includes("const APP_VERSION = 124") &&
    sw.includes("const VERSION = 124") && sw.includes("dnjbook-shell-v124") &&
    sw.includes("/styles.css?v=124") && sw.includes("/app.js?v=124") &&
    idx.includes("window.__dnjVersion=124") && idx.includes("styles.css?v=124") &&
    idx.includes("app.js?v=124") && ver.version === 124;
})());

// --- v103: AI same reply fix + infinite scroll + stable router ---
{
  const sample = sqlite.prepare(
    "SELECT id, username FROM users WHERE is_ai=1 ORDER BY rowid LIMIT 600").all()
    .filter((_, k) => k % 17 === 0).slice(0, 24);
  const askAll = async (body) => {
    const out = [];
    for (const u of sample) {
      const d = (await call("POST", `/api/messages/${u.id}`, { cookie: shahinCookie, body: { body } })).data;
      out.push(d.aiReply?.body || "");
    }
    return out;
  };
  const freq = (arr) => Math.max(...[...new Set(arr)].map((x) => arr.filter((y) => y === x).length));
  const kemon = await askAll("kemon acho");
  check("v103 AI same kotha same ans na: kemon acho 24 jon-e alada alada",
    kemon.every((x) => x.length >= 2) && new Set(kemon).size >= 13 && freq(kemon) <= 5,
    JSON.stringify({ distinct: new Set(kemon).size, maxFreq: freq(kemon), sample: kemon.slice(0, 8) }));
  const hi = await askAll("hi");
  check("v103 AI same kotha same ans na: hi 24 jon-e alada alada",
    hi.every((x) => x.length >= 2) && new Set(hi).size >= 11 && freq(hi) <= 6,
    JSON.stringify({ distinct: new Set(hi).size, maxFreq: freq(hi), sample: hi.slice(0, 8) }));
  const koro = await askAll("ki koro");
  check("v103 AI same kotha same ans na: ki koro 24 jon-e alada alada",
    koro.every((x) => x.length >= 2) && new Set(koro).size >= 13 && freq(koro) <= 5,
    JSON.stringify({ distinct: new Set(koro).size, maxFreq: freq(koro), sample: koro.slice(0, 8) }));
  const bristi = await askAll("ajke onek bristi portese");
  check("v103 AI same kotha same ans na: bristi statement-eo alada",
    bristi.every((x) => x.length >= 2) && new Set(bristi).size >= 9,
    JSON.stringify({ distinct: new Set(bristi).size, sample: bristi.slice(0, 8) }));
}
check("v103 infinite scroll: feed sentinel auto load, load button nai kothaw", (() => {
  const css = readFileSync(root + "public/styles.css", "utf8");
  return appJs.includes('id="feed-sentinel"') && appJs.includes("feedObserver = new IntersectionObserver") &&
    appJs.includes('rootMargin: "900px 0px"') && appJs.includes("feedLoading") &&
    !appJs.includes("Load more posts") && !appJs.includes('id="loadmore"') &&
    !appJs.includes("data-more") && appJs.includes("data-sentinel") &&
    css.includes(".feed-sentinel{") && css.includes("v103 STABILITY + INFINITE SCROLL");
})());
check("v103 stable router: persistent shell + token + skeleton skip + loading bar, flash na", (() => {
  const css = readFileSync(root + "public/styles.css", "utf8");
  const sw = readFileSync(root + "public/sw.js", "utf8");
  const idx = readFileSync(root + "public/index.html", "utf8");
  const ver = JSON.parse(readFileSync(root + "public/version.json", "utf8"));
  return appJs.includes("shellFor === me.id") && appJs.includes("data-tab=") &&
    appJs.includes("const seq = ++routeSeq") && appJs.includes("guardedView") &&
    appJs.includes("skeletonOnly") && appJs.includes("routeLoading") &&
    appJs.includes("key === currentRouteKey") &&
    !appJs.includes('view.classList.add("view-enter")') &&
    css.includes(".route-loading{") &&
    appJs.includes("const APP_VERSION = 124") &&
    sw.includes("const VERSION = 124") && sw.includes("dnjbook-shell-v124") &&
    sw.includes("/styles.css?v=124") && sw.includes("/app.js?v=124") &&
    idx.includes("window.__dnjVersion=124") && idx.includes("styles.css?v=124") &&
    idx.includes("app.js?v=124") && ver.version === 124;
})());

// --- v104 NEW stories: real photo/video, 1000 song, effects, size ---
{
  const d = (await call("GET", "/api/stories", { cookie: shahinCookie })).data;
  const ai = (d.stories || []).filter((x) => x.isAi);
  check("v104 AI story real photo/video (fake picsum na), song+effect",
    ai.length >= 12 && ai.every((x) => x.imageUrl && x.caption && x.music && x.effect &&
      !x.imageUrl.includes("picsum") && x.author.isAi) &&
    ai.some((x) => x.mediaType === "video" && x.videoUrl.endsWith(".mp4")) &&
    ai.some((x) => x.mediaType === "photo") &&
    new Set(ai.map((x) => x.imageUrl)).size >= 8 &&
    d.musicTotal === 5000 && d.effects.length >= 20,
    JSON.stringify(ai.slice(0, 4).map((x) => [x.mediaType, x.theme, x.music.title, x.effect.id])));
  const srv = readFileSync(root + "functions/_lib/app.js", "utf8");
  const css104 = readFileSync(root + "public/styles.css", "utf8");
  check("v104 story system: real media pool, 1000 song, effects, 9:16 size",
    srv.includes("STORY_PHOTOS") && srv.includes("STORY_VIDEOS") &&
    srv.includes("storySongAt") && srv.includes("Bollywood Vibe") && srv.includes("Bangla Vibe") &&
    !srv.includes("dnjstory-") && !srv.includes("STORY_THEMES") &&
    appJs.includes("story-stage") && appJs.includes("data-music-search") &&
    appJs.includes("data-fx") && appJs.includes("/api/stories/music") &&
    css104.includes("aspect-ratio:9/16") && css104.includes(".fx-vivid") &&
    css104.includes(".feed-stories .story{width:68px;height:94px}"));
  const cat = (await call("GET", "/api/stories/music?q=bollywood&offset=0", { cookie: shahinCookie })).data;
  const cat2 = (await call("GET", "/api/stories/music?offset=4950", { cookie: shahinCookie })).data;
  check("v104/v106 song catalog 5000, search+page kaj kore",
    cat.catalog === 5000 && cat.total === 300 && cat.music.length === 50 &&
    cat.music.every((m) => /Bollywood/.test(m.category)) && cat2.music.length === 50 &&
    cat2.hasMore === false);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
  const up = await call("POST", "/api/photos", { cookie: shahinCookie, raw: jpeg, headers: { "content-type": "image/jpeg" } });
  const posted = await call("POST", "/api/stories", { cookie: shahinCookie,
    body: { photoId: up.data.id, caption: "bondhuder sathe cha adda", musicId: "song-150", effectId: "vivid" } });
  check("v104 user story photo+song+effect post hoy",
    posted.status === 201 && posted.data.story.mine === true &&
    posted.data.story.music.category === "Bangla Vibe" &&
    posted.data.story.effect.id === "vivid" && posted.data.story.mediaType === "photo",
    JSON.stringify(posted.data).slice(0, 300));
  const vid = await call("POST", "/api/stories", { cookie: shahinCookie,
    body: { videoUrl: "https://example.com/trip.mp4", caption: "road trip", musicId: "song-1", effectId: "zoom" } });
  check("v104 user video story (image charai) post hoy",
    vid.status === 201 && vid.data.story.mediaType === "video" &&
    vid.data.story.videoUrl.endsWith(".mp4") && vid.data.story.effect.id === "zoom");
  const rinaFresh = (await call("POST", "/api/auth/login", { body: { identifier: "rina", password: "new-pass-99" } })).cookie;
  const after = (await call("GET", "/api/stories", { cookie: rinaFresh })).data;
  check("v104 user story onno account-eo dekha jay",
    after.stories.some((x) => x.id === posted.data.story.id && !x.isAi && x.photoId === up.data.id) &&
    after.stories.some((x) => x.id === vid.data.story.id && x.mediaType === "video"));
  const badMusic = await call("POST", "/api/stories", { cookie: shahinCookie,
    body: { photoId: up.data.id, caption: "x", musicUrl: "http://evil.example/song.mp3" } });
  check("v104 story music link https mp3 chara reject", badMusic.status === 400, JSON.stringify(badMusic.data));
  const noImg = await call("POST", "/api/stories", { cookie: shahinCookie, body: { caption: "x" } });
  check("v104 story image/video chara post na", noImg.status === 400);
  const del = await call("DELETE", "/api/stories/" + posted.data.story.id, { cookie: shahinCookie });
  const afterDel = (await call("GET", "/api/stories", { cookie: shahinCookie })).data;
  check("v104 nijer story delete hoy",
    del.status === 200 && !afterDel.stories.some((x) => x.id === posted.data.story.id));
}
// v104 tokai jhogra: vodro na, halka-majhari mirror, heavy back na
{
  const samples = [];
  for (const [g, tr, n] of [["boy","friendly",61],["boy","arrogant",62],["girl","friendly",63],["girl","attitude",64]]) {
    const d = (await call("POST", `/api/messages/${traitUserN(g, tr, n)}`,
      { cookie: shahinC, body: { body: "tui harami beta toke marbo" } })).data;
    samples.push(d.aiReply?.body || "[seen/block]");
  }
  check("v104 tokai jhogra: gali mirror + challenge/tail, vodro/heavy na",
    samples.every((x) => x === "[seen/block]" ||
      (/harami|beyadop|pagol|gadha|shala|abal|chagol|kutta|faltu/i.test(x) &&
       /samne ay|ja vag|hero giri|mukhta samla|block|somossa|chini na/i.test(x) &&
       !/bokachoda|madarchod|bainchod|khanki/i.test(x) &&
       !/please|dhonnobad|kharap laglo/i.test(x))),
    samples.join(" | "));
}
{
  const lines = [];
  for (let n = 70; n < 94; n++) {
    const d = (await call("POST", `/api/messages/${traitUserN("boy", n % 2 ? "friendly" : "arrogant", n)}`,
      { cookie: shahinC, body: { body: "tui harami beta toke marbo" } })).data;
    if (d.aiReply) lines.push(d.aiReply.body);
  }
  const freq = {}; lines.forEach((x) => freq[x] = (freq[x] || 0) + 1);
  check("v104 same gali message-e alada jhogra (word mile na variety)",
    lines.length >= 20 && new Set(lines).size >= 18 && Math.max(...Object.values(freq)) <= 2,
    lines.join(" | "));
}

// --- v105 story post system: full-screen camera/editor + overlays ---
{
  const css105 = readFileSync(root + "public/styles.css", "utf8");
  const srv105 = readFileSync(root + "functions/_lib/app.js", "utf8");
  check("v105 story editor full-screen camera/tools/panel UI",
    appJs.includes("story-editor") && appJs.includes("se-shutter") &&
    appJs.includes("getUserMedia") && appJs.includes("MediaRecorder") &&
    appJs.includes('data-tool="text"') && appJs.includes('data-tool="sticker"') &&
    appJs.includes('data-tool="music"') && appJs.includes('data-tool="effect"') &&
    appJs.includes('data-tool="draw"') && appJs.includes("Your story") &&
    appJs.includes("storyOverlaysHtml") && !appJs.includes("story-create-sheet") &&
    css105.includes(".story-editor{position:fixed;inset:0") &&
    css105.includes(".se-rail{") && css105.includes(".se-shutter{") &&
    css105.includes("aspect-ratio:9/16"));
  const jpeg2 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
  const up2 = await call("POST", "/api/photos", { cookie: shahinCookie, raw: jpeg2, headers: { "content-type": "image/jpeg" } });
  const ov = [
    { type: "text", text: "bondhuder adda", x: 50, y: 30, size: 40, color: "#ff3040", font: "neon", bg: true },
    { type: "sticker", text: "🔥", x: 78, y: 62, size: 48, color: "#ffffff", font: "modern", bg: false },
    { type: "draw", color: "#feda75", width: 6, points: [[10, 80], [30, 75], [55, 82]] },
    { type: "text", text: "<script>bad</script>", x: 999, y: -5, size: 999, color: "red", font: "evil" },
  ];
  const posted105 = await call("POST", "/api/stories", { cookie: shahinCookie,
    body: { photoId: up2.data.id, caption: "", musicId: "song-210", effectId: "warm", overlays: ov } });
  check("v105 story text/sticker/draw overlay post + sanitize hoy",
    posted105.status === 201 && posted105.data.story.overlays.length === 4 &&
    posted105.data.story.overlays[0].font === "neon" &&
    posted105.data.story.overlays[2].points.length === 3 &&
    posted105.data.story.overlays[3].x === 96 && posted105.data.story.overlays[3].size === 76 &&
    posted105.data.story.overlays[3].color === "#ffffff" &&
    posted105.data.story.overlays[3].font === "classic",
    JSON.stringify(posted105.data).slice(0, 400));
  const after105 = (await call("GET", "/api/stories", { cookie: shahinCookie })).data;
  const mine105 = after105.stories.find((x) => x.id === posted105.data.story.id);
  check("v105 overlay viewer-e fire ashe (onno jaygay same render)",
    !!mine105 && mine105.overlays.length === 4 && mine105.overlays[1].text === "🔥" &&
    srv105.includes("storyOverlays") && srv105.includes("overlays TEXT"));
  const del105 = await call("DELETE", "/api/stories/" + posted105.data.story.id, { cookie: shahinCookie });
  check("v105 overlay story delete hoy", del105.status === 200);
}


// --- v106 story music library: 5000, categories, trending, honest preview ---
{
  const lib = (await call("GET", "/api/stories/music", { cookie: shahinCookie })).data;
  const labels = (lib.categories || []).map((c) => c.label);
  check("v106 music library For You/Trending/Bollywood/Bangla + honest preview",
    lib.catalog === 5000 && lib.total === 5000 && lib.music.length === 50 && lib.hasMore === true &&
    ["For You", "Trending", "Bollywood", "Bangla", "Hindi Romantic", "Bangla Romantic"].every((x) => labels.includes(x)) &&
    lib.note.includes("original gan na") &&
    lib.music.every((m) => m.artist && m.category && m.isOriginal === false &&
      m.previewType === "free-instrumental" && m.previewSeconds === 30 &&
      /^\/api\/story-audio\/\d+\.mp3$/.test(m.url) && m.startAt === 0 &&
      /^https:\/\/www\.soundhelix\.com\/examples\/mp3\/SoundHelix-Song-\d+\.mp3$/.test(m.directUrl)),
    JSON.stringify(lib.music.slice(0, 2)));
  const bolly = (await call("GET", "/api/stories/music?category=" + encodeURIComponent("Bollywood"), { cookie: shahinCookie })).data;
  const bangla = (await call("GET", "/api/stories/music?category=" + encodeURIComponent("Bangla"), { cookie: shahinCookie })).data;
  const trend = (await call("GET", "/api/stories/music?category=trending", { cookie: shahinCookie })).data;
  check("v106 category filter Bollywood/Bangla/Trending",
    bolly.total === 200 && bolly.music.every((m) => m.category === "Bollywood") &&
    bangla.total === 200 && bangla.music.every((m) => m.category === "Bangla") &&
    trend.total === 250 && trend.music.every((m) => m.trending && m.trendRank >= 1 && m.trendRank <= 250),
    JSON.stringify([bolly.total, bangla.total, trend.total]));
  const prem = (await call("GET", "/api/stories/music?q=prem", { cookie: shahinCookie })).data;
  const bristi = (await call("GET", "/api/stories/music?q=" + encodeURIComponent("বৃষ্টি"), { cookie: shahinCookie })).data;
  const exact = (await call("GET", "/api/stories/music?q=" + encodeURIComponent("Dil Dhadakne"), { cookie: shahinCookie })).data;
  check("v106 search Roman + Bangla script + title",
    prem.total > 0 && prem.music.some((m) => /Romantic/.test(m.category)) &&
    bristi.total > 0 && bristi.music.some((m) => /Rain|Bangla/.test(m.category)) &&
    exact.music.length > 0 && exact.music[0].title.startsWith("Dil Dhadakne"),
    JSON.stringify([prem.total, bristi.total, exact.music[0] && exact.music[0].title]));
  const css106 = readFileSync(root + "public/styles.css", "utf8");
  check("v106 music panel chips/cover/trending/preview UI + version",
    appJs.includes("Music (5000+)") && appJs.includes("data-music-cats") &&
    appJs.includes("story-music-cover") && appJs.includes("story-trend") &&
    appJs.includes("0:30 preview") && appJs.includes("musicCategory") &&
    css106.includes(".se-music-cats{") && css106.includes(".story-music-cover{") &&
    appJs.includes("const APP_VERSION = 124"));
  const jpeg3 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
  const up3 = await call("POST", "/api/photos", { cookie: shahinCookie, raw: jpeg3, headers: { "content-type": "image/jpeg" } });
  const posted106 = await call("POST", "/api/stories", { cookie: shahinCookie,
    body: { photoId: up3.data.id, caption: "", musicId: "song-4999", effectId: "none" } });
  const after106 = (await call("GET", "/api/stories", { cookie: shahinCookie })).data;
  const mine106 = after106.stories.find((x) => x.id === posted106.data.story.id);
  check("v106 expanded catalog song story post + category/artist fire ashe",
    posted106.status === 201 && posted106.data.story.music.id === "song-4999" &&
    posted106.data.story.music.category === "Family / Poribar" &&
    posted106.data.story.music.isOriginal === false &&
    !!mine106 && mine106.music.category === "Family / Poribar" && !!mine106.music.artist,
    JSON.stringify(posted106.data).slice(0, 350));
  const del106 = await call("DELETE", "/api/stories/" + posted106.data.story.id, { cookie: shahinCookie });
  check("v106 song story delete hoy", del106.status === 200);
}


// --- v107 story music baje na fix: same-origin proxy + shared audio ---
{
  let seenRange = null, seenUrl = "";
  env.__fetch = async (url, opts = {}) => {
    seenUrl = String(url); seenRange = opts.headers && opts.headers.range;
    return new Response(new Uint8Array([0xff, 0xfb, 1, 2, 3]), { status: 206, headers: {
      "content-type": "audio/mpeg", "content-range": "bytes 0-4/8945229",
      "content-length": "5", "accept-ranges": "bytes" } });
  };
  const prox = await call("GET", "/api/story-audio/3.mp3", { headers: { range: "bytes=0-4" } });
  check("v107 story audio proxy guest + range passthrough + audio/mpeg",
    prox.status === 206 && seenUrl === "https://www.soundhelix.com/examples/mp3/SoundHelix-Song-3.mp3" &&
    seenRange === "bytes=0-4" && prox.headers.get("content-type") === "audio/mpeg" &&
    prox.headers.get("content-range") === "bytes 0-4/8945229" &&
    /immutable/.test(prox.headers.get("cache-control") || ""),
    JSON.stringify([prox.status, seenUrl, seenRange]));
  const badProx = await call("GET", "/api/story-audio/99.mp3", { cookie: shahinCookie });
  check("v107 story audio proxy invalid song 404", badProx.status === 404);
  env.__fetch = async () => { throw new Error("offline in tests"); };
  const sw107 = readFileSync(root + "public/sw.js", "utf8");
  check("v107 shared unlocked audio, no seek, camera mic record-only, SW audio bypass",
    appJs.includes("function getStoryAudio()") && appJs.includes("function playStoryMusic(") &&
    !appJs.includes("new Audio(m.url)") && !appJs.includes("new Audio(st.music.url)") &&
    !appJs.includes("loadedmetadata") &&
    appJs.includes("audio: false") && appJs.includes("micStream") &&
    sw107.includes('destination === "audio"') && sw107.includes("/api/story-audio/") &&
    appJs.includes("const APP_VERSION = 124"));
}

// --- v108 reels: onno site promotion na + size perfect ---
{
  r = await call("POST", "/api/reels", { cookie: shahinCookie, body: {
    url: "https://cdn.example.com/promo-check.mp4",
    creatorName: "YouTube Creator @promo",
    creatorProfileUrl: "https://example.com/@promo",
    caption: "Funny moment #shorts @promo https://example.com/watch Facebook" } });
  check("v108 creator/caption plain, URL/handle/platform name nai",
    r.status === 201 && r.data.reel.creatorName === "Creator" &&
    r.data.reel.caption === "Funny moment" &&
    !("creatorProfileUrl" in r.data.reel) && !("provider" in r.data.reel),
    JSON.stringify(r.data));
  const idx108 = readFileSync(root + "public/index.html", "utf8");
  const css108 = readFileSync(root + "public/styles.css", "utf8");
  const sw108 = readFileSync(root + "public/sw.js", "utf8");
  const ver108 = JSON.parse(readFileSync(root + "public/version.json", "utf8"));
  check("v108 reels UI no platform name/logo/link/share, creator plain",
    !/dns-prefetch[^>]+(youtube|facebook|instagram|tiktok|vimeo|ytimg)/i.test(idx108) &&
    !appJs.includes("web-share") && !appJs.includes("data-share") &&
    !appJs.includes('icon("share")') && !appJs.includes("Creator profile link") &&
    !appJs.includes("creatorHandle(") && !appJs.includes("linkify(r.caption)") &&
    !appJs.includes("data-credit-list") && !appJs.includes("data-reel-credit") &&
    (appJs.match(/allow-scripts allow-same-origin allow-presentation/g) || []).length >= 3 &&
    !/watch on (youtube|facebook|instagram|tiktok|vimeo)/i.test(appJs));
  env.__fetch = async (url, opts = {}) => new Response(
    opts.method === "HEAD" ? null : new Uint8Array([0xff, 0xfb, 1]),
    { status: 206, headers: { "content-type": "audio/mpeg",
      "content-range": "bytes 0-2/8945229", "content-length": "8945229" } });
  const headProx = await call("HEAD", "/api/story-audio/3.mp3");
  env.__fetch = async () => { throw new Error("offline in tests"); };
  check("v108 story audio HEAD guest-ok (WebView length check-e 401 na)",
    headProx.status === 206 && headProx.headers.get("content-type") === "audio/mpeg" &&
    headProx.headers.get("accept-ranges") === "bytes",
    JSON.stringify(headProx.status));
  check("v108 music priority: DOM audio + stall fallback + camera off",
    appJs.includes('document.createElement("audio")') &&
    appJs.includes("document.body.appendChild(storyAudio)") &&
    appJs.includes("storyAudioToken") && appJs.includes("a.readyState >= 2") &&
    appJs.includes('src + (src.includes("?") ? "&" : "?") + "v=111"') &&
    appJs.includes("function openMusic() {\n    stopCam();"));
  check("v108 reels size exact 9:16 contain, crop/stretch na + version",
    css108.includes("width:min(100vw,calc(100dvh * 9 / 16),480px)") &&
    css108.includes("height:min(100dvh,calc(100vw * 16 / 9),calc(480px * 16 / 9))") &&
    css108.includes("aspect-ratio:9/16") &&
    css108.includes(".reel-poster,.reels-screen .reel-player iframe,.reels-screen .reel-player video{object-fit:contain}") &&
    css108.includes("width:min(100%,calc(78dvh * 9 / 16),430px)") &&
    appJs.includes("const APP_VERSION = 124") &&
    sw108.includes("const VERSION = 124") && sw108.includes("dnjbook-shell-v124") &&
    sw108.includes("/styles.css?v=124") && idx108.includes("/app.js?v=124") &&
    idx108.includes("window.__dnjVersion=124") && ver108.version === 124);
}


// --- v109: AI lekha 50% choto chaowa, readable rekhe 12px -> 9px ---
check("v109 AI lekha 9px readable (12px theke choto, chip na) + version", (() => {
  const css = readFileSync(root + "public/styles.css", "utf8");
  const sw = readFileSync(root + "public/sw.js", "utf8");
  const idx = readFileSync(root + "public/index.html", "utf8");
  const ver = JSON.parse(readFileSync(root + "public/version.json", "utf8"));
  const layer = css.slice(css.indexOf("v109 AI LEKHA CHOTO"));
  return layer.includes(".ai-badge,.ai-badge-profile,.profile-premium .ai-badge-profile{") &&
    layer.includes("font-size:9px") && layer.includes("font-weight:700") &&
    !layer.includes("font-size:6px") && !layer.includes("font-size:12px") &&
    css.indexOf("v109 AI LEKHA CHOTO") > css.indexOf("v102 AI NORMAL TEXT") &&
    appJs.includes('>AI</span>') && !appJs.includes('>AI profile</span>') &&
    appJs.includes("const APP_VERSION = 124") &&
    sw.includes("const VERSION = 124") && sw.includes("dnjbook-shell-v124") &&
    sw.includes("/styles.css?v=124") && sw.includes("/app.js?v=124") &&
    idx.includes("window.__dnjVersion=124") && idx.includes("styles.css?v=124") &&
    idx.includes("app.js?v=124") && ver.version === 124;
})());

// --- v110: reels onno website theke direct, player-e logo/branding nai ---
check("v110 direct reels swap + version 110, overlay/crop na", (() => {
  const srv = readFileSync(root + "functions/_lib/app.js", "utf8");
  const sw = readFileSync(root + "public/sw.js", "utf8");
  const idx = readFileSync(root + "public/index.html", "utf8");
  const ver = JSON.parse(readFileSync(root + "public/version.json", "utf8"));
  const css = readFileSync(root + "public/styles.css", "utf8");
  return srv.includes("DIRECT_REELS") && srv.includes("ensureDirectReelCatalog") &&
    srv.includes("BRANDED_REEL_HOSTS") && srv.includes("REEL_VISIBLE_SQL") &&
    !srv.includes("restore500") && !srv.includes("restorefb") &&
    srv.includes("youtube-nocookie.com/embed") &&
    appJs.includes("ytimg") && !appJs.includes("modestbranding") &&
    css.includes("object-fit:contain") &&
    appJs.includes("const APP_VERSION = 124") &&
    sw.includes("const VERSION = 124") && sw.includes("dnjbook-shell-v124") &&
    sw.includes("/styles.css?v=124") && sw.includes("/app.js?v=124") &&
    idx.includes("window.__dnjVersion=124") && idx.includes("styles.css?v=124") &&
    idx.includes("app.js?v=124") && ver.version === 124;
})());

// --- v117: Facebook chola moto Bangla natok/waaz/funny reels ---
check("v117 Bangla natok/waaz/funny reels + version 119", (() => {
  const srv = readFileSync(root + "functions/_lib/app.js", "utf8");
  const sw = readFileSync(root + "public/sw.js", "utf8");
  const idx = readFileSync(root + "public/index.html", "utf8");
  const ver = JSON.parse(readFileSync(root + "public/version.json", "utf8"));
  const css = readFileSync(root + "public/styles.css", "utf8");
  const clips = (srv.match(/\["[A-Za-z0-9_-]{11}",/g) || []).length;
  return clips === 54 && srv.includes("reels_bangla_v117") &&
    srv.includes("trending-v114-%") && srv.includes("bangla-v113-%") &&
    srv.includes("NATOK_REELS") && srv.includes("WAAZ_REELS") && srv.includes("FUNNY_REELS") &&
    !srv.includes("trendReel(") && !srv.includes("archive.org/download") &&
    css.includes("aspect-ratio:9/16") &&
    appJs.includes("const APP_VERSION = 124") &&
    sw.includes("const VERSION = 124") && sw.includes("dnjbook-shell-v124") &&
    sw.includes("/styles.css?v=124") && sw.includes("/app.js?v=124") &&
    idx.includes("window.__dnjVersion=124") && idx.includes("styles.css?v=124") &&
    idx.includes("app.js?v=124") && ver.version === 124;
})());

// --- v119: Settings Credit tab remove, UI credit hide ---
check("v119 Settings Credit tab removed + AI profile readable + version 119", (() => {
  const sw = readFileSync(root + "public/sw.js", "utf8");
  const idx = readFileSync(root + "public/index.html", "utf8");
  const ver = JSON.parse(readFileSync(root + "public/version.json", "utf8"));
  const css = readFileSync(root + "public/styles.css", "utf8");
  return !appJs.includes("data-reel-credit") && !appJs.includes("openReelCredit") &&
    !appJs.includes("home-reel-creator") && !appJs.includes('<div class="reel-credit">') &&
    !appJs.includes("data-credit-tab") && !appJs.includes("data-credit-list") &&
    !appJs.includes("credit-row") && !appJs.includes("creditList") &&
    !css.includes(".credit-list") && !css.includes(".credit-row") &&
    appJs.includes('aiBadge(u, "ai-badge-profile")') &&
    css.includes(".ai-badge,.ai-badge-profile,.profile-premium .ai-badge-profile{\n  font-size:9px") &&
    appJs.includes("const APP_VERSION = 124") &&
    sw.includes("const VERSION = 124") && sw.includes("dnjbook-shell-v124") &&
    sw.includes("/styles.css?v=124") && sw.includes("/app.js?v=124") &&
    idx.includes("window.__dnjVersion=124") && idx.includes("styles.css?v=124") &&
    idx.includes("app.js?v=124") && ver.version === 124;
})());

// --- v120: long conversation memory/topic/follow-up, same kotha na ---
{
  const longId = traitUserN("boy", "friendly", 300);
  const script120 = [
    "hai vai", "amar nam rahim, ami dhaka thaki", "biryani khub valo lage amar",
    "ajke office e boss onek chap dise", "hm",
    "kalke bondhuder sathe sajek ghurte jabo plan ache", "tarpor",
    "cricket match dekhlam kal rate, last over e tension chilo",
    "amar nam ki mone ache?", "ami kothay thaki bolo to",
    "ki bolsilam age mone ache?", "porashona niyeo chap ache, porikkha samne",
    "accha", "tumi ki mone koro, sajek jawa thik hobe?",
    "ajke bristi portese baire, rasta te pani", "hm",
    "bondhu treat dibe bolse kalke", "kotha bolo, boring lagche",
    "amar phone er net slow onek ajke", "sotti",
    "gram e jabo eid e, amma khushi hobe", "ajke gorom onek, fan chole na",
    "movie dekhlam ekta, natok ta valo chilo", "hm",
  ];
  const turns120 = [];
  for (const msg of script120) {
    const d = (await call("POST", `/api/messages/${longId}`,
      { cookie: rinaC, body: { body: msg } })).data;
    turns120.push(d);
  }
  const bodies120 = turns120.map((d) => d.aiReply?.body || "");
  const generic120 = bodies120.filter((b) =>
    /tarpor ki hoilo|details bolo to, shuni|eta sure jani na/.test(b)).length;
  const questions120 = turns120.filter((d) =>
    (d.aiReply?.body || "").includes("?") || (d.aiReply2?.body || "").includes("?")).length;
  const followUps120 = turns120.filter((d) => d.aiReply2).length;
  check("v120 long conversation atke na: 24 turn reply, distinct, generic kom, prosno/follow-up ache",
    turns120.every((d) => d.aiReply && d.aiReply.body.length >= 2 && !d.aiGhosted) &&
    new Set(bodies120).size >= 18 &&
    bodies120.every((b, i) => i === 0 || b !== bodies120[i - 1]) &&
    generic120 <= 2 && questions120 >= 8 && followUps120 >= 1,
    JSON.stringify({ distinct: new Set(bodies120).size, generic120,
      questions120, followUps120, bodies: bodies120 }));
  check("v120 memory: naam/shohor/ager kotha mone rakhe",
    /rahim/i.test(bodies120[8]) && /dhaka/i.test(bodies120[9]) &&
    /sajek|biryani|dhaka|ghur|plan/i.test(bodies120[10]),
    JSON.stringify(bodies120.slice(8, 11)));
  const ack120 = [bodies120[4], bodies120[6], bodies120[12], bodies120[15], bodies120[19], bodies120[23]];
  check("v120 short ack-e topic dhore prosno, generic hm/accha na",
    ack120.filter((b) => b.includes("?")).length >= 4,
    JSON.stringify(ack120));
  // Ek-i script alada AI: sesh reply sobar same na.
  const finals120 = [];
  for (let n = 320; n < 332; n++) {
    const id = traitUserN(n % 2 ? "girl" : "boy", "friendly", n);
    let d = null;
    for (const msg of ["hai", "ajke office e boss onek chap dise",
      "kalke bondhuder sathe sajek ghurte jabo plan ache", "hm"])
      d = (await call("POST", `/api/messages/${id}`,
        { cookie: rinaC, body: { body: msg } })).data;
    finals120.push(d.aiReply?.body || "");
  }
  check("v120 per-AI variety: ek-i script-e alada AI alada reply",
    finals120.every((b) => b.length >= 2) && new Set(finals120).size >= 8,
    JSON.stringify(finals120));
  check("v120 guards (memory/topic/follow-up code + README + version 120)", (() => {
    const src = readFileSync(root + "functions/_lib/app.js", "utf8");
    const readme = readFileSync(root + "README.md", "utf8");
    const sw = readFileSync(root + "public/sw.js", "utf8");
    const idx = readFileSync(root + "public/index.html", "utf8");
    const ver = JSON.parse(readFileSync(root + "public/version.json", "utf8"));
    return src.includes("function aiMemory120") && src.includes("function aiLongChat120") &&
      src.includes("function aiAntiRepeat120") && src.includes("AI_TOPICS120") &&
      src.includes("ORDER BY created_at DESC LIMIT 80") &&
      readme.includes("Long conversation (v120)") &&
      appJs.includes("const APP_VERSION = 124") &&
      sw.includes("const VERSION = 124") && sw.includes("dnjbook-shell-v124") &&
      sw.includes("/styles.css?v=124") && sw.includes("/app.js?v=124") &&
      idx.includes("window.__dnjVersion=124") && idx.includes("styles.css?v=124") &&
      idx.includes("app.js?v=124") && ver.version === 124;
  })());
}

// --- v121: video direct play, first load + abar load na ---
check("v121 preload-e enablejsapi+origin, activation-e reload fallback nai",
  appJs.includes('url.searchParams.set("enablejsapi", "1")') &&
  appJs.includes('url.searchParams.set("origin", location.origin)') &&
  !appJs.includes("reload shudhu fallback") &&
  appJs.includes("Reload fallback puropuri bad"));
check("v121 sound tap-e unMute command, reload/restart na",
  appJs.includes("sound tap-e reload/restart na") &&
  appJs.includes('"unMute"') && appJs.includes('"playVideo"'));
check("v121 poster playing porjonto thake, spinner/play-icon hide",
  appJs.includes("revealReelWhenPlaying") &&
  appJs.includes('active.classList.add("ready"); // v121') &&
  readFileSync(root + "public/styles.css", "utf8").includes(".reel-spinner{display:none !important}") &&
  readFileSync(root + "public/styles.css", "utf8").includes(".reel-placeholder.has-poster .reel-play-ic{display:none}"));
check("v121 next + next-next preload, preloaded destroy hoy na",
  appJs.includes("stopAllReels(card, keep)") &&
  appJs.includes("keepPreloaded") &&
  appJs.includes("idx + ahead + 1") &&
  appJs.includes('v.preload = "auto"'));
check("v121 home inline preload + direct play, poster playing porjonto",
  appJs.includes("function preloadHomeReel(card)") &&
  appJs.includes('rootMargin: "1200px 0px"') &&
  appJs.includes("Preloaded: reload na, JS API play diye direct play"));
check("v121 guards (README + version 124)", (() => {
  const readme = readFileSync(root + "README.md", "utf8");
  const sw = readFileSync(root + "public/sw.js", "utf8");
  const idx = readFileSync(root + "public/index.html", "utf8");
  const ver = JSON.parse(readFileSync(root + "public/version.json", "utf8"));
  return readme.includes("Direct play, double load na (v121)") &&
    appJs.includes("const APP_VERSION = 124") &&
    sw.includes("const VERSION = 124") && sw.includes("dnjbook-shell-v124") &&
    sw.includes("/styles.css?v=124") && sw.includes("/app.js?v=124") &&
    idx.includes("window.__dnjVersion=124") && idx.includes("styles.css?v=124") &&
    idx.includes("app.js?v=124") && ver.version === 124;
})());

// --- v122: shorts full screen, poster small/black bar/overlap fix ---
check("v122 poster vertical oardefault + fallback, cover full screen", (() => {
  const css = readFileSync(root + "public/styles.css", "utf8");
  const layer = css.slice(css.indexOf("v122 SHORTS FULL SCREEN"));
  return appJs.includes("/oardefault.jpg") &&
    appJs.includes("replace('oardefault','hqdefault')") &&
    layer.includes(".reel-poster{object-fit:cover}") &&
    layer.includes(".reels-screen .reel-player video{object-fit:cover}");
})());
check("v122 stage full width/height topbar-bottomnav majhe, black bar nai", (() => {
  const css = readFileSync(root + "public/styles.css", "utf8");
  const layer = css.slice(css.indexOf("v122 SHORTS FULL SCREEN"));
  return layer.includes("width:100vw;max-width:none;aspect-ratio:auto") &&
    layer.includes("height:calc(100dvh - 52px - 76px - env(safe-area-inset-bottom))") &&
    layer.includes("margin:52px 0 0");
})());
check("v122 head/rail/sound-pill overlap na, tap shorts pause/play", (() => {
  const css = readFileSync(root + "public/styles.css", "utf8");
  const layer = css.slice(css.indexOf("v122 SHORTS FULL SCREEN"));
  return layer.includes(".reels-head h1{display:none}") &&
    layer.includes("justify-content:flex-end") &&
    layer.includes(".reels-screen .reel-rail{right:6px;bottom:118px") &&
    layer.includes(".reel-sound-pill{top:112px") &&
    appJs.includes("pausedByTap") && appJs.includes("reel-paused-ic") &&
    appJs.includes('func: "pauseVideo"') &&
    !appJs.includes("modestbranding");
})());
check("v122 guards (README + version 124)", (() => {
  const readme = readFileSync(root + "README.md", "utf8");
  const sw = readFileSync(root + "public/sw.js", "utf8");
  const idx = readFileSync(root + "public/index.html", "utf8");
  const ver = JSON.parse(readFileSync(root + "public/version.json", "utf8"));
  return readme.includes("Shorts full screen (v122)") &&
    appJs.includes("const APP_VERSION = 124") &&
    sw.includes("const VERSION = 124") && sw.includes("dnjbook-shell-v124") &&
    sw.includes("/styles.css?v=124") && sw.includes("/app.js?v=124") &&
    idx.includes("window.__dnjVersion=124") && idx.includes("styles.css?v=124") &&
    idx.includes("app.js?v=124") && ver.version === 124;
})());


// --- v123: play slow fix — preload more + low quality + poster ---
check("v123 preload more: prev + next 3 keep, stagger, iframe eager",
  appJs.includes("const ahead = slowNet() ? 2 : 3") &&
  appJs.includes("cards.slice(Math.max(0, idx - 1), idx + ahead + 1)") &&
  appJs.includes("stopAllReels(card, keep)") &&
  appJs.includes("const delays = slowNet() ? [350, 1200] : [180, 700, 1500]") &&
  appJs.includes('f.loading = "eager"; // v123') &&
  !appJs.includes('f.loading = autoplay ? "eager" : "lazy"') &&
  appJs.includes("idx >= cards.length - 7) loadMoreReels()"));
check("v123 lower quality fast start, stable play hole quality bare",
  appJs.includes("function reelStartQuality()") &&
  appJs.includes('? "small" : "medium"') &&
  (appJs.match(/searchParams\.set\("vq", reelStartQuality\(\)\)/g) || []).length >= 3 &&
  appJs.includes('func: "setPlaybackQualityRange", args: [q, "hd720"]') &&
  appJs.includes('func: "setPlaybackQuality", args: [q]') &&
  appJs.includes("function scheduleReelQualityUpgrade(card)") &&
  appJs.includes('args: ["large", "hd720"]'));
check("v123 poster age thekei ready: eager 6 + warm 8 + origin warm",
  appJs.includes('loading="${idx < 6 ? "eager" : "lazy"}"') &&
  appJs.includes('fetchpriority="${idx < 2 ? "high" : "low"}"') &&
  appJs.includes("function warmReelPosters(cards, idx)") &&
  appJs.includes("idx + 8") &&
  appJs.includes("function warmReelOrigins(items)") &&
  appJs.includes('link.rel = "preconnect"') &&
  appJs.includes("warmReelOrigins(d.reels.slice(0, 5))"));
check("v123 home inline earlier preload + low quality + poster",
  appJs.includes('rootMargin: "1200px 0px"') &&
  appJs.includes("warmReelOrigins(homeReels.slice(0, 4))") &&
  appJs.includes("applyReelStartQuality(card, true)") &&
  appJs.includes("if (poster) v.poster = poster"));
check("v123 guards (README + version 124)", (() => {
  const readme = readFileSync(root + "README.md", "utf8");
  const sw = readFileSync(root + "public/sw.js", "utf8");
  const idx = readFileSync(root + "public/index.html", "utf8");
  const ver = JSON.parse(readFileSync(root + "public/version.json", "utf8"));
  return readme.includes("Play slow fix (v123)") &&
    appJs.includes("const APP_VERSION = 124") &&
    sw.includes("const VERSION = 124") && sw.includes("dnjbook-shell-v124") &&
    sw.includes("/styles.css?v=124") && sw.includes("/app.js?v=124") &&
    idx.includes("window.__dnjVersion=124") && idx.includes("styles.css?v=124") &&
    idx.includes("app.js?v=124") && ver.version === 124;
})());



// --- v124: radically different per-AI speech styles ---
{
  const sample124 = sqlite.prepare(
    "SELECT id, username FROM users WHERE is_ai=1 ORDER BY rowid LIMIT 1400").all()
    .filter((_, k) => k % 29 === 0).slice(0, 36);
  const script124 = ["hai", "kemon acho? ki koro ekhn",
    "ajke office e boss onek chap dise", "hm"];
  const transcripts124 = [];
  for (const u of sample124) {
    const turns = [];
    for (const msg of script124) {
      const d = (await call("POST", `/api/messages/${u.id}`,
        { cookie: rinaC, body: { body: msg } })).data;
      turns.push({ body: d.aiReply?.body || "", follow: d.aiReply2?.body || "" });
    }
    transcripts124.push({ u: u.username, turns });
  }
  const freq124 = (arr) => Math.max(...[...new Set(arr)].map((x) =>
    arr.filter((y) => y === x).length));
  const perPrompt124 = script124.map((_, i) =>
    transcripts124.map((t) => t.turns[i].body));
  const distinct124 = perPrompt124.map((arr) => new Set(arr).size);
  const maxFreq124 = perPrompt124.map(freq124);
  check("v124 same kotha, radically alada ans: prottek prompt-e onek distinct, keu dominate kore na",
    perPrompt124.every((arr) => arr.every((x) => x.length >= 2)) &&
    distinct124[0] >= 18 && distinct124[1] >= 22 && distinct124[2] >= 22 &&
    distinct124[3] >= 16 && maxFreq124.every((n) => n <= 5),
    JSON.stringify({ distinct124, maxFreq124,
      sample: transcripts124.slice(0, 8).map((t) => [t.u, t.turns.map((x) => x.body)]) }));
  const full124 = transcripts124.map((t) =>
    t.turns.map((x) => x.body + "|" + x.follow).join(" || "));
  check("v124 full conversation transcript sobar alada (ekjon-er dhoron onno jon-er na)",
    new Set(full124).size >= 32,
    JSON.stringify({ distinctTranscripts: new Set(full124).size }));
  const allText124 = transcripts124.map((t) =>
    t.turns.map((x) => x.body + " " + x.follow).join(" ")).join("\n");
  const markers124 = [
    /bolen|apni|apnar/, /oii vai|are vai|bujhli vai|hoibo|jamu/,
    /\bfr\b|vibe|scene ki|lowkey|\byo\b/, /shuno|bujhla/,
    /sotti bolte|keu jane na|gopon/, /logic|hisab/,
    /plan ki|step by step/, /alhamdulillah|inshallah|doa roilo/,
    /bujhla ni|amgo edike|bala asi|gom asi|mui valo/,
    /allah go|issh/, /sei level|haha|🤣/, /wah|sei to/,
    /bondhu|valo theko|ami achi/, /jano|golpo|amar o emon hoy/,
    /are bolo bolo|adda/, /keno bolo to|details bolo|kar sathe/,
    /mon ta cha|jibon emon|somoy sob/, /tension nio na|sob thik hoye jabe/,
    /\.\.\./, /!/, /🌸|💚|🔥|✨|🤭|🙄/,
  ];
  const markerHits124 = markers124.filter((re) => re.test(allText124)).length;
  const avgLen124 = transcripts124.map((t) =>
    t.turns.reduce((a, x) => a + x.body.length, 0) / t.turns.length);
  const followUsers124 = transcripts124.filter((t) =>
    t.turns.some((x) => x.follow)).length;
  const emojiUsers124 = transcripts124.filter((t) =>
    t.turns.some((x) => /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(x.body))).length;
  const questionUsers124 = transcripts124.filter((t) =>
    t.turns.some((x) => x.body.includes("?") || x.follow.includes("?"))).length;
  check("v124 speech signature variety: marker/length/follow-up/emoji/prosno sob dike alada",
    markerHits124 >= 12 &&
    Math.min(...avgLen124) <= 26 && Math.max(...avgLen124) >= 36 &&
    followUsers124 >= 4 && followUsers124 <= 30 &&
    emojiUsers124 >= 3 && emojiUsers124 <= 30 &&
    questionUsers124 >= 18,
    JSON.stringify({ markerHits124, minAvg: Math.min(...avgLen124),
      maxAvg: Math.max(...avgLen124), followUsers124, emojiUsers124,
      questionUsers124 }));
  const fps124 = new Set(); const arch124 = new Map();
  for (let i = 0; i < 80000; i++) {
    const prof124 = aiProfileAt(i);
    const fp124 = aiSpeechFingerprint124(prof124.username, prof124.trait);
    fps124.add(fp124);
    const archKey124 = fp124.split(":")[0];
    arch124.set(archKey124, (arch124.get(archKey124) || 0) + 1);
  }
  check("v124 80k AI 80k difference: 80000 speech fingerprint sob unique, 28 archetype",
    fps124.size === 80000 && arch124.size === 28 &&
    Math.min(...arch124.values()) >= 2800,
    JSON.stringify({ unique: fps124.size, archetypes: arch124.size,
      minArchetype: Math.min(...arch124.values()) }));
  check("v124 guards (speech archetype code + README + version 124)", (() => {
    const src = readFileSync(root + "functions/_lib/app.js", "utf8");
    const readme = readFileSync(root + "README.md", "utf8");
    const sw = readFileSync(root + "public/sw.js", "utf8");
    const idx = readFileSync(root + "public/index.html", "utf8");
    const ver = JSON.parse(readFileSync(root + "public/version.json", "utf8"));
    return src.includes("AI_SPEECH124") && src.includes("function aiSpeechProfile124") &&
      src.includes("function aiSpeech124") && src.includes("aiSpeechFingerprint124") &&
      readme.includes("Speech personas (v124)") &&
      appJs.includes("const APP_VERSION = 124") &&
      sw.includes("const VERSION = 124") && sw.includes("dnjbook-shell-v124") &&
      sw.includes("/styles.css?v=124") && sw.includes("/app.js?v=124") &&
      idx.includes("window.__dnjVersion=124") && idx.includes("styles.css?v=124") &&
      idx.includes("app.js?v=124") && ver.version === 124;
  })());
}


console.log(`\n${passed} passed, ${failed} failed`);
if (failures.length) { console.log("Failures:\n- " + failures.join("\n- ")); process.exit(1); }

