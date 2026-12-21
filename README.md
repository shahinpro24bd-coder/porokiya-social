# dnjbook — Facebook-like social media (website + installable app)

One codebase, two ways to use it:
- **Website** on Cloudflare Pages (free, no card).
- **Installable app (PWA)** from the same URL: Android/Chrome shows an **Install App**
  banner; iPhone Safari users get an "Add to Home Screen" hint. Same dynamic account,
  same session, same data on website and app — there is only one backend.
- **Android APK (direct install):** after the live URL exists, generate a signed APK/TWA
  with [PWABuilder](https://www.pwabuilder.com) (free) and share the APK file for direct
  install. Package id suggestion: `com.dnjbook.app`. TWA prep is in
  `public/.well-known/assetlinks.json` — replace the placeholder fingerprint with the
  SHA-256 fingerprint of the signing key PWABuilder gives you, then redeploy.
  Google Play Store publishing is **not** included: it needs a $25 developer account/card.

Stack: Cloudflare Pages (static frontend in `public/`, no build step) +
Pages Functions API (`functions/api/[[path]].js`) + D1 database (binding `DB`) +
KV photo storage (binding `PHOTOS`). No Supabase, no other accounts, no card.

Rename the app: change `APP_NAME` in `public/config.js` (and `name`/`short_name` in
`public/manifest.webmanifest` + `<title>` in `public/index.html` if you want the
installed-app name changed too).

## Dynamic accounts (no demo/static accounts)
- Anyone can sign up; a real account row is created in D1 with a **unique username**
  and **unique email** (clear error if either is taken, case-insensitive).
- Passwords are hashed with PBKDF2 (WebCrypto, per-user salt). Sessions are httpOnly
  cookies backed by a `sessions` table, persistent for 30 days across visits/devices
  until logout/expiry.
- Each account has its own dynamic profile (display name, username, avatar, cover, bio)
  and all posts/likes/comments/friends/follows/notifications/messages are tied to the
  logged-in account and loaded from D1 per user.
- Settings page: edit profile, change password (current password verified; other
  devices are signed out).
- **The first registered account becomes admin** — Shahin must sign up first, before
  sharing the link. Admin gets an Admin panel (user list, post list, delete user/post).
- There is no password-reset email yet (free tier, no mail service). Admin can delete a
  locked-out account so the person can re-register. Add email reset later if needed.

## Features (Phase 1)
Signup/login/logout · profile with avatar + cover + bio · feed with pagination ·
text/photo posts (photo compressed in-browser to ~300KB, stored in KV) · like/unlike ·
comments · friend request/accept/reject + friends list · follow/unfollow ·
notifications + unread badges · user search · people suggestions · 1-to-1 messenger
chat (polls every 4s only while the chat is open and the tab is visible) ·
account settings (edit profile, change password) · admin panel.
App-like mobile UI: bottom tab nav (Home, Friends, Chat, Notifications, Profile),
safe-area padding, 44px+ touch targets, no horizontal scroll.
PWA: manifest + 192/512/maskable icons, service worker caches only the app shell
(never API/auth responses), offline fallback page, install banner + iOS hint.

## Deploy checklist (Cloudflare Pages, free)
1. Create GitHub repo (suggestion: `porokiya-social`) and push this folder.
2. Cloudflare dashboard → Workers & Pages → Create → Pages → Connect to Git → pick repo.
   Build settings: **framework preset None, build command empty, build output directory `public`**,
   root directory `/` (so `functions/` is picked up).
3. Create D1 database named **`porokiya-db`** (dashboard: Storage & Databases → D1, or
   `wrangler d1 create porokiya-db`).
4. Apply schema: `wrangler d1 execute porokiya-db --remote --file=schema.sql`
   (or paste `schema.sql` into the D1 console query editor).
5. Create KV namespace (suggestion name `porokiya-photos`).
6. In the Pages project → Settings → Bindings, add for Production (and Preview):
   - D1 database binding: variable name **`DB`** → `porokiya-db`
   - KV namespace binding: variable name **`PHOTOS`** → the namespace from step 5
   Binding names must match exactly. (Alternatively fill the ids into `wrangler.toml`.)
7. Redeploy (Deployments → Retry, or push a commit) so bindings take effect.
8. Open the `*.pages.dev` URL, **sign up first as Shahin** (first account = admin),
   then test: post a photo, open a second account in a private window, like/comment,
   send a friend request and a chat message.
9. App install check on Android Chrome: open the URL → Install App banner → install →
   log in with the same account. iPhone: Safari → Share → Add to Home Screen.
10. Optional APK: pwabuilder.com → enter live URL → Android package (package id
    `com.dnjbook.app`) → download signed APK → put its signing-key SHA-256 fingerprint
    into `public/.well-known/assetlinks.json` → push/redeploy → share APK for direct install.

Local dev (optional): `npx wrangler pages dev public --d1 DB=porokiya-db --kv PHOTOS`
after creating local bindings, or just run the tests below.

## Tests
- `npm run check` — syntax-checks all JS (frontend, API, tests). `node --check public/sw.js` too.
- `npm test` — smoke test with in-memory D1/KV shims (node:sqlite): two dynamic accounts,
  duplicate username/email rejected, wrong password rejected, persistent sessions, own
  profile/data per account, edit profile, photo upload/serve, post/feed/like/comment,
  notifications, friend request+accept, follow, search, chat, admin guard,
  change password + login with new password, PWA manifest/icons/service-worker checks.

## Free-tier limits & risks (honest)
- Workers/Pages Functions: 100,000 requests/day. Chat polling is the main consumer —
  it only polls while a chat is open and visible; badge refresh is once a minute.
- KV: 1 GB photo storage (~3,300–5,000 compressed photos), **1,000 writes/day** =
  max ~1,000 photo uploads/day across all users (per-user cap: 20/day), 100k reads/day.
- D1: 500 MB per database, 5M rows read/day, 100k rows written/day — plenty for text data.
- No video/reels in Phase 1 (free storage would fill immediately).
- PBKDF2 iterations are set to 50,000 to fit the free Workers CPU budget; raise in
  `functions/_lib/app.js` if the plan is ever upgraded.
- Photos are served by unguessable UUID URL without login (standard CDN behaviour);
  anyone with the exact link can view that photo.
- Rate limits: signup 5/hour/IP, login 20/15min/IP, posts 30/hour, comments 60/hour,
  messages 300/hour, photos 20/day per account.


## Facebook comment rule (permanent)
Kun post-e Facebook-e jei dhoroner comment pore, sei dhoroner comment —
for every future post. AI comments are classified by post type first
(selfie/photo, food, travel, funny/meme, sad, success/job, birthday,
relationship, tech/hello world, question, religious, cricket, nature/rain,
family, motivational, news/opinion, video/reel), then written in that
type's real Bangladeshi Facebook pattern: short, tag-like, emoji majhe
majhe, "mashallah", "joss", "vai treat koi" where Facebook-e pore.
Question comments and the reply distribution (~40% faka, ~40% 1-2 replies,
~20% many replies) stay. Never generic formal template comments.

## Human behaviour rule (permanent, v80)

Shudhu chat-e na — **sob AI-te, sob jaygay human behaviour**. Every AI
profile is a different person: chronotype (early bird / night owl),
sociability, talkativeness, emoji habit + favourite emoji, slang level,
spelling style, punctuation habit, laugh style, reply speed, ghost
tendency (seen kore majhe majhe reply na dewa), daily mood
(khushi/busy/klanto/mon-kharap/rag/normal), interests, reaction bias,
comment/post style and friend-accept style (instant/delayed/picky).
Derived deterministically from username in `aiHumanProfile` /
`aiMoodOf` / `aiHumanize` (zero storage, no migration); mood re-rolls
per Dhaka day. Applied everywhere: chat (seen/typing/late/no-reply/
double-text), comments + replies, daily posts + post timing, reactions,
activity timing + who shows up, friend requests (who sends, who accepts
when), suggestions/stories and online/offline presence. No robotic
uniform constants for AI behaviour — future AI features must go through
the human profile/mood/humanize layer. AI badge and honest-AI answers
stay; hostile/sorry/direct-question messages are never ghosted.

## Messenger/Instagram chat pattern rule (permanent)
AI chat reply Messenger/Instagram-e manush jevabe reply dey sei pattern-e
hobe — for every future reply. Training source is public/common human
chat pattern only; private chats are never scraped and nobody's personal
messages are copied. Intent first, then that intent's short human reply:
greeting, kemon acho/ki koro, late-reply/seen, busy, plan, taka/loan,
help, story/dp compliment, cha-naki-coffee choice, opinion, khobor,
exam/office, osustho/klanto, eid/roja/jummah, current/net/charge,
game, reel, call/voice refuse, secret, advice, family, agree/disagree,
birthday, haha, bye/pore kotha, love/praise/jealous/bored/sad emotion,
and insult/threat = human jhogra (counter-prosno "tui ke? tor somossa
ki?", challenge "baper beta hoile gaye hat diye dekha", pronoun
tui/tumi/apni match, halka gali mirror, repeat-e escalate — never soft
"ar kotha bolbo na", never dumb "haha bolo / hm bujhlam"). Language
mirror (Roman Bangla / Bangla script), direct answer first, prosno back,
emoji majhe majhe, personality (female attitude / male arrogant /
friendly) on top. Dataset lives in `AI_CHAT_PATTERNS` +
`aiEmotionReply` in `functions/_lib/app.js`; new intents get added there,
same style.

## Coherence rule (permanent, v83)

## Relationship rule (permanent, v83)

AI chat relationship-aware: oporichito (stranger) lok gali dile shock/rag/block warning, friendly "ar ki khobor" kokhono na. Close friend moja gali dile halka hashi. Gali-r por sorry na bolle rag thake.

Owner: "ulta palta kotha koy", "proshner uttor bhul, line er bahirer
uttor". **Direct answer first always; question back only after the
answer.** No random dialect/typo/memory/interest injection, no
fragment-cut or dry-reply ignoring a substantive message, double-text
and emoji-only replies are rare, ghosting is rare (6+ low-value
messages in a row). Choice/topic intents answer that exact topic
(cha/coffee, pahar/somudro, eid/roja/jummah, bristi/gorom alada).
**Long mood memory:** gali history thakle rag thake sorry na bolle —
greeting-eo sulky ("gali diye ekhn hai? age sorry bolo"), substantive
prosne rag prefix + direct uttor. Human thake per-person
slang/emoji/laugh/mood/timing diye, ulta-palta diye na.

## Gender behaviour rule (permanent, v83)

Male AI-ke oporichito lok gali/threat dile morod-er moto playful
challenge: "samne ay, khuje bair korum, morod hoile samne aye bol"
(chat jhogra humki, counter-prosno + halka gali mirror shoho).
Female AI-r sathe mess behave/gali korle sobai ek rokom na: keu
seen kore reply-i dey na, keu block warning diye repeat-e sotti
block kore dey (conversation_prefs-e blocked boshe, pore ar message
jay na), keu attitude jhogra kore. Bucket prottek profile-er jonno
fixed. Close friend-er moja gali ar sorry-te seen/block na.


## Message remove + rag seen/block (v84)
- Every message row always shows a visible ⋯ button (mobile too, no hover needed); long-press/right-click also opens options. Own message: **Remove for everyone** + **Remove for me**; other's message: **Remove for me**. Both ask confirm first. Remove-for-me hides it only from your chat/list/unread; remove-for-everyone clears body/photo for both sides.
- Rag rule: AI never announces whether its anger decreased ("rag komse" phrases removed). After unresolved gali/insult without sorry, neutral messages get **seen with no reply** from some AI, or a **block warning then real block** from others. Sorry before block still gets maf.

## Delete chat (v85)
- Inbox-er prottek chat row-te sobsomoy visible 🗑️ **Delete chat** button, chat header-eo same button, ar chat options sheet-eo "Delete chat" item. Confirm sheet age ashe ("Delete chat with …?").
- Delete sudhu **amar side** theke puro conversation remove kore (onno side-e history thakei). Inbox list in-place update hoy, flash/rerender na, unread badge recount hoy.
- Notun message ashle chat list-e abar ashbe, sudhu delete-er porer message niye.

## Chat remove + AI reply (v96)
- Owner: "Chat remove hoy na" + "AI o kotha koy na". Root cause:
  delete request server write slow/hang hole (D1 quota) chat thekei
  jeto, inbox poll fire anto; AI reply delay 42s porjonto hote parto
  (veryslow+attitude+busy+offline), reply future-te pore thakto.
- Chat/message remove ekhn **optimistic + local tombstone**: confirm-er
  sathe sathei screen theke gayeb, poll server deri/fail holeo fire
  ante pare na. Server delete background-e 3 attempt retry + 25s
  timeout, fail hole offline queue-te rekhe pore pathay. Delete
  button 44px lal tint, mobile-e sposhto. Backend delete-chat ek
  batch write (age 4ta sequential).
- AI reply delay **max 6s cap** — human variation/attitude late/busy
  late thake, kintu normal kothay prottek AI reply dibei. Message
  pathanor write ek batch-e. **Gali/emotion/rag/seen/block training
  ager motoi thake** — gali dile jhogra/challenge/seen/block, dumb
  reply na.

## Reliable boot + guest videos (v86)
- First paint is never blank: `index.html` ships an inline boot splash
  (logo + spinner) inside `#app`, with a 12s watchdog that offers Reload
  if the app has not painted. `renderAuth`/`shell`/`guestShell` clear it.
- Every `api()` call times out (15s default, `/api/me` 10s + one retry) —
  a hung request used to leave the app blank forever ("app open hoy na").
- Guest reels: `loadHomeReels` retries 3x; on failure it shows
  error + Retry, and "No videos yet" appears ONLY when the API really
  returned an empty pool (a transient failure used to fake-empty it).
  Reels tab fetch also retries once.
- Service worker install is resilient (`Promise.allSettled`, one failed
  asset cannot kill the SW) and navigation falls back to the cached
  shell before `offline.html`.
- Server cold start: schema PRAGMAs run in parallel and re-verify is
  skipped when nothing was altered. Schema marker intentionally stays
  **85** so deploy does not trigger a full schema/seed pass on the
  first request.

## Slow-network performance (v87)
- Connection-aware (`navigator.connection` effectiveType/saveData):
  on 2G/3G/save-data the feed loads 6 posts (was 12), reels 8 (was 20),
  home shelf 6, badge poll 25s (was 10s), chat poll 5s (was 2.5s),
  inbox 20s, feed check 60s, reels freshness 90s. Fast net unchanged.
- Service worker runtime image cache (`dnjbook-img-v87`, capped ~250):
  `/api/photo/*` (immutable UUIDs) cache-first, cross-origin images
  (AI avatars/posters) stale-while-revalidate — repeat views download
  almost nothing. Other API stays network-only.
- Cached feed: last feed paints instantly from localStorage, then fresh
  data replaces it (no skeleton wait on slow net).
- Offline queue: text post/comment/message made while offline is queued
  in localStorage and auto-sent on `online` (only queued when already
  offline, so no duplicates from lost responses).
- Smaller payloads: badge poll uses `/api/me?lite=1` (counts only),
  AI avatars shrink to 120px and photo uploads target 180KB on slow
  net, all feed/avatar/message images lazy + `decoding=async` +
  `fetchpriority=low`. Shell preloads app.js/styles; icons/logo get
  long cache headers (Cloudflare gzip/brotli is automatic for text).

## Human audit (v88)

Owner: "human behaviour hoy nai" — deep sample audit (chat / comments /
posts) found robotic patterns, fixed: (1) seed-hash low-bit correlation
made different AI give the SAME reply — pool picks now avalanche-mixed;
(2) chat intent gaps gave generic ulta replies ("ami tomake valobashi"
-> "acha tarpor ki hoilo?") — love/single/cricket-dekhso/ghurte-jaba/
saradin/jam now direct-answer first, mon-kharap no longer assumes rag,
arrogant prefix only sometimes; (3) comments had detail-template
concat ("chakri shunlei valo lage, inshallah", "akash kobe hoilo?") —
now FB type pattern OR a sensible detail line, never both jora;
detail regex false positives fixed (khelam != khela, cox bazar !=
bazar), birthday/success type order fixed, duplicate replies skipped
instead of tail-appended, "hm bujhlam" removed from replies too;
(4) daily posts were motivational-poster style — now mundane FB posts
(cha, jam, ghum, bazar dam, bristi, adda), no fragment-cut, no
appended "tomra ki bolo?". Comment version v88 replaces old comments
everywhere (owner posts first, comments-open synchronous).

## D1 write quota guard (v89, permanent)

Owner: "SERVER PROBLEM TA PERMANENTLY FIX KORA POSSIBLE?" + "AI features
sob proper work korbe write komiyeo." Cloudflare D1 free plan allows
100,000 rows written/day and index rows count too (one AI user insert
~= 5 writes with indexes). Root causes found: avatar refresh
re-UPDATEd the same first 1,000-4,000 AI rows on every trigger forever
(`ai_persona NOT LIKE '%"v":64%'` matched almost every row; avatar is
derived from username at response time, so the rewrite was pure
waste), presence wrote 500 UPDATEs/hour, AI-AI follows 200/hour,
friendship materialization ~70k edges, owner-follow fill 41k rows,
seed bursts 4k/trigger, activity stored every reaction plus a
duplicate legacy `likes` row, and rate-limit/heartbeat/typing/view
writes on every action.

v89 fix, features unchanged: (1) VIRTUAL, zero rows — AI presence,
AI-AI friend graph, AI following/followers, exactly 41,000 owner
followers (count + paginated list merge virtual + real stored),
engagement counts for every post (deterministic totals by post id +
age; only sampled AI reactions/comments/replies are stored, owner
comments still 40-60 visible rows), not-yet-seeded AI profiles
(profile/friends/followers derived; chat/friend/follow materializes
that one row on demand). (2) QUOTA GUARD — all remaining AI
background writes (seed fill, daily posts, activity) claim weighted
units (user 5, post 4, comment 3, reaction/notification 2) from one
persisted daily budget (`AI_WRITE_BUDGET_DAY = 40000`, atomic
conditional UPDATE in `app_meta`, so concurrent isolates cannot
overshoot); exhausted budget pauses AI background until the next
Dhaka day, real user writes are never blocked. Admin explicit
daily/activity triggers bypass the claim but stay per-run capped
(6,000 units; background 900). (3) PACING — seed background
250/60s (was 1,000/10s), explicit chunk 1,000 (was 4,000), feed
activity throttle 5min (was 60s), activity sample posts 30/run.
(4) NO REPEAT WRITES — legacy `likes` duplicate gone, daily posts
insert only the missing slice, deletes+inserts claim together,
high-frequency rate limits count in isolate memory (auth limits stay
in D1), heartbeat 5min, typing writes only when extending expiry,
reel view deduped per viewer 10min, archived-reset only when
archived. Steady state estimate: ~100 daily posts + ~3.8k sampled
activity rows/day worst case, well under budget; seed fill of the
remaining 80k is quota-paced over days while virtual profiles keep
every AI feature working. Comment version stays v88 (bumping it
would re-replace every comment = write flood). Schema marker stays
85. SW/assets v89.

## Clean light UI (v90)
Mobile light navy/blue/orange image match: Home/Friends/Reels/Messages/Profile bottom nav, Alerts bell topbar-e, white cards, readable AI chip, no share button.

## Force update (v91)
Owner phone-e v90 UI cache-e atke chilo. Ekhon: SW install-e sathe sathe
skipWaiting, activate-e purano shell cache delete + clients.claim + khola
tab-e update message; registration updateViaCache:"none" (SW script HTTP
cache bypass); index-e inline version check (app.js-er age) — server
/version.json boro hole shell cache muche cache-bust reload, proti
version-e ekbar (session guard, loop na); app.js periodic/visibility
version check-o kore; shell/sw/version header no-store, navigation
fetch cache:"reload". Photo image cache (dnjbook-img-v90) iccha kore
rakha, UI update-e photo abar download hobe na. SW/assets v91.
Logged-in mobile exact image layer-o v91-e: topbar logo/search/bell,
Your Story full-photo + blue arc stories, Photo/Video/Feeling composer
(Post sudhu text/photo thakle), profile Posts/Friends/Followers stats +
Posts/Photos/Videos/Friends tabs + edge photo grid, Messages title +
Active now + unread count rows, reels orange underline/camera.

## Login never server error (v92)
D1 write quota/lock-e login hang/server error hoto (health read thik
thakleo). Ekhon: auth rate-limit write fail-open (memory guard thake),
pw_iterations stamp best-effort, session INSERT fail/hang hole signed
stateless cookie fallback (password bodlale batil), schema marker match
hole cold-isolate PRAGMA/index write nai, auth/health-e background AI
seed nai, client auth 3 attempt backoff + 25s timeout. SW/assets v92.

## Standard UI (v93)
Owner: reference image standard, ager UI cartoon. Ekhon flat white
surface, 1px thin border, chhoto radius (8-12px), gradient/shadow/
glass/spring animation nai, Inter scale (Body 14, Title 20,
Caption 12), Primary #2563eb / Navy #0f1d38 / Accent #ff7a1a.
Icon stroke 1.7, Feeling/chat emoji control-er bodle SVG icon,
avatar fallback muted navy/slate, cover/person/reel-thumb flat.
Side-by-side (reference vs actual CSS render) miliye fix: mobile
searchbox abar visible, Profile/Messages-e topbar nai (cover/title
theke shuru), Home-e stories>composer>post (reels shelf feed-er
niche), Profile-e Follow+Message+chhoto friend icon, Reels-e plain
icon rail + dark bottom bar + full creator name. SW/assets v93.

## Pixel audit UI (v94)
Owner: 100% mile na, 0.1% o alada na, color theke sob kichu.
Reference phone 390px map kore pixel fix: Inter font sotti load,
open-book logo + navy wordmark, bell red dot, stories 74x120 r14,
composer/post r16 padding16, AI chip 12px, bottom nav floating
bad diye full-bleed white bar (active blue pill), profile cover172
avatar96 ring4 name24 verified (admin) stats17 dividers buttons44
Follow userPlus icon, friend/more tool avatar row-te, tabs15,
photo grid gap4 r8, messages title28 compose+dots search44
Active56 green dot, row72 avatar56 name16 preview14 unread22,
reels title24 orange underline36 camera28 rail filled30 count13
creator40 Follow34 caption15. Colors: Primary #2563eb, Navy
#0f1d38, Accent #ff7a1a, Surface #ffffff, Border #e5eaf2,
Field #f2f4f8, Muted #64748b. SW/assets v94.

## Ager UI back (v95)
Owner: "Ager Ui back an". v90-v94 image/standard/pixel UI bad —
UI files (styles.css, app.js UI, index.html, logo) f58ba7b (v89,
UI change-er age) theke restore. Login fix (v92: auth retry x3,
stateless session) ar force update (v91: version.json, skipWaiting,
updateViaCache none, cache-bust reload) rakha hoise. SW/assets v95.

## AI reply instant (v97)
Owner v96 live-er poreo: "Reply kore na". Live diagnose: health/read
thik (0.4s) kintu write path slow (login probe 11.7s) — D1 write
quota/lock. Message POST-e ~10ta sequential D1 op (prefs, insert
batch, re-select, history, is_read UPDATE, friendship, reply INSERT,
re-select) + chat poll-e proti 2.5s is_read UPDATE churn + background
AI seed write protijogita korto; client message-send 1 attempt 15s
timeout-e abort kore message/reply hariye jeto. Fix: sob read
parallel, user message + AI reply + ancillary EK batch write,
reply delay cap 1.5s instant (fast ~0.5s, slow/attitude/busy ~1.5s,
sobar alada), typing/seen variation thake, photo-only message-eo
reply, clientMsgId idempotent (retry/queue-te duplicate na, ager
reply fire ashe), client message-send 3 attempt 25s + fail hole
queue auto-retry (message screen-e thake), poll-e is_read sudhu
sotti unread thakle, chat route-e background seed bondho, schema
heal sob route-e 3s fail-open, inbox list 100. Gali/emotion/rag/
seen/block/prem/attitude training ager motoi. SW/assets v97.

## Personal profile premium (v98)
Owner: "personal profile Ui ta premium kro". Shudhu profile page
premium polish, baki UI ager motoi: boro cover (296px) rich shade,
glass profile card overlap, avatar gradient ring boro, name 38px,
AI badge profile-e readable 10px chip, meta chip glass, 5-stat
glass row (Friends/Followers/Following/Posts/Videos ek line-e),
friends strip tint, action button 54px, profile tab gradient pill
active, photo/about/videos card radius polish. Mobile-eo compact
premium (cover 208-232, avatar 108, stat 5-col). SW/assets v98.

## Decent whole UI (v99)
Owner: "Instagram er moto decent UI chai" + "Whole UI" +
"Inspired by Instagram". Shudhu profile na, puro app-e calm
photo-first decent layer: flat white/black surface, hairline
border, shadow/glass/gradient-mesh bad, topbar + desktop sidebar
plain (active bold, pill nai), circular story ring, feed post
border-bottom diye alada, plain icon action, comment bubble chara,
profile-e chhoto cover + boro ring avatar + plain 5-stat +
underline tab + square photo grid (gap 3), people/notification/
inbox/chat/reels/auth/sheet sob eki decent system-e, mobile-e
full-width feed + plain bottom bar (icon + chhoto label, badge
thake). Interface-e onno platform-er name/icon nai, dnjbook
identity-i thake. AI badge sob jaygay readable 10px chip.
Share button/action nai (dead share handler/icon-o bad).
Profile-e AI badge ager size/style-ei (10px readable "AI" chip),
subtle pill na; duplicate badge nai, username-er pashe ekta-i.
SW/assets/version v99.

## Newsfeed photo-first (v100)
Owner: "newsfeed e reels section ta oivabe chai na, newsfeed
Instagram er moto banaw same, color combo soho". Shudhu newsfeed:
alada reels shelf/section puropuri bad (heading, horizontal card
row, See more nai; guest home-eo heading/shelf nai). Video ekhn
feed-er bhitore normal post-er moto inline ashe — proti 4 post
por por ekta, header + full-width media (4/5) + icon action row
+ likes + caption, muted autoplay ekta korei. Stories circular
gradient ring, post full-width (mobile-e photo/video edge-to-edge,
text-e 12px padding), composer slim hairline. Color combo v99-er
tai: white/black surface, #0095f6 blue, gradient ring
#feda75>#fa7e1e>#d62976>#962fbf>#4f5bd5, #ff3040 red. Interface-e
onno platform-er name/icon nai, share nai, AI badge readable.
SW/assets/version v100.

## Newsfeed status kom + clean status post (v101)
Owner: "newsfeed e status komay dew, R status dilew twitter /
facebook style e post hobe" + "Color combo Instagram same".
Stories row komano hoise: age Create story + 12ta 66px circle,
ekhn Create story + 6ta 54px circle (name 11px, plus chhoto) —
newsfeed-e post age chokhe pore. Status (text-only) post-e boro
rongin gradient box puropuri bad: clean plain text, chhoto
status (80 character porjonto) 19px medium, lomba status 15px
normal, background/box nai. Feed-e status post-er action row
Like/Comment label shoho soman vag kora, hairline diye alada.
Photo/video post ager motoi full-width. Color combo v99/v100-er
tai same: white/black surface, #0095f6 blue, gradient story
ring, #ff3040 red. Interface-e onno platform-er name/icon nai,
share nai, AI badge readable. Button color sob ek combo-te
milano: primary blue, secondary grey, ghost plain, danger/
reacted red, Photo/Video plain, Post/story-plus/comment-send
blue. SW/assets/version v101.


## AI normal text (v102)
Owner: "ai likha ta badge er moto thakbe na normally AI likha
thakbe". AI lekha ekhn badge/chip na: name/username-er pashe
normal readable "AI" text (12px, muted, semibold), background/
border/pill shape/padding kichui nai. Profile shoho sob jaygay
eki normal text, duplicate nai. SW/assets/version v102.

## v103 — AI same-reply fix + infinite scroll + stable router + real stories
- **AI same ans na:** prottek AI-r nijer voice (opener/tail/spelling/emoji/question-back/dry style, username-derived) + boro reply pool. Same kotha 24 jon ke bolle alada alada ans (test-e distinct count verify). Gali/emotion/rag/seen/block/deflect training ager motoi, key phrase rewrite na.
- **Infinite scroll:** newsfeed scroll korte korte auto load (sentinel, 900px age), kuno Load button nai — follow/friend list sheet-eo scroll-e auto load.
- **Click flash na, smooth:** shell (topbar/sidebar/bottomnav) persistent, click-e sudhu content bodlay; same tab-e re-render na; scroll navigation-er surute; route token-e purano slow page notun page-er upor paint kore na; skeleton-er bodle ager content stable + patla loading bar.
- **Real stories image+music:** AI story friend/motivational 1000 concept (25 theme × caption × image × music × style), virtual zero-write, hourly active AI der story. User nijer image + caption + music pick/preview ba nijer MP3 link diye story post korte pare, 24 ghonta, viewer-e music baje + auto next. Music free instrumental hotlink (zero storage), Bangla gan na — nijer MP3 link dile setai bajbe.

## v104 — New real stories (sob purano fake baad)
Owner: "story gula sob fake mone hocche real pictures / friends
der sathe ghurar real pic videos + bollywood / bangla songs
facebook er moto" + "Story size thik koro" + "Sob story baad new
koro" + "Story system Instagram moto 1000+ songs effects".
Purano picsum/motivational-poster story puropuri baad. AI story
ekhn real manush-er group/travel/beach/adda photo, real friend
video (video story, muted loop + song), ba author-er nijer
selfie boro kore — Pexels free hotlink HEAD-verify, virtual
zero-write. Song catalog 1000 (Bollywood Vibe / Bangla Vibe /
Romantic / Sad / Party / Travel / Friend / Motivational / Chill
/ Retro), search + More songs page kore load hoy. Copyrighted
Bollywood/Bangla original gan host kora hoy na — free
instrumental vibe track baje, user nijer MP3 link dile setai
bajbe. Effects 24ta (Vivid/Warm/Mono/Vintage/Golden/Dream/Neon/
Zoom/Pan/Pulse shoho) create-e pick + preview, viewer-e apply.
User photo ba video link (https MP4) + caption + song + effect
diye story post korte pare. Story size thik: row circle 60px,
viewer 9:16 stage center-e (phone-e full, desktop-e majhkhane
rounded), video story 15s, photo 6s progress. SW/assets v104.
- **Tokai jhogra:** gali/threat-e AI vodro na — friendly-o tokai
  style-e counter-prosno + challenge + halka-majhari gali mirror
  (harami/beyadop/shala/abal/chagol/gadha), "ja vag / chat e hero
  giri bad de / mukhta samla" tail. Heavy sexual gali back na.
  Meye seen/warning/block rule ager motoi.

## v105 — Story post system full-screen camera/editor
Owner: "story post er system ui instagram er moto koro".
Create story ekhn sheet na — full-screen 9:16 camera/editor
(interface-e onno platform-er name/icon nai): live camera preview,
flip, flash/torch, tap-e photo, hold-e video record (15s), gallery
image/MP4/WebM, CREATE text mode gradient background cycle. Media
nile right tool rail: Aa text (font/color/size/highlight), sticker
(emoji/location/time/date/question/poll/mention/hashtag), music
(1000+ search/preview), effects thumbnail strip, draw pen
(color/brush/undo), link (video/MP3). Text/sticker drag kore
bosano jay, select kore delete. Bottom-e "Your story" + send arrow.
Overlay (text/sticker/draw) server-e sanitize kore save hoy, viewer-e
same position-e render hoy. Video file zero-storage host route diye
upload hoy (reel hoy na). SW/assets/version v105.

## v106 — Story music library (5000 songs, categories, trending)
Owner: "Instagram story option e joto gaan available ase,
jeivabe ase shob dew". Story music ekhn boro library system:
catalog 1000 theke **5000**, music panel-e **For You / Trending /
Bollywood / Bangla / Hindi Romantic / Bangla Romantic / Sad /
Party / Travel / Friend-Adda / Motivational / Chill / Retro /
Wedding / Rain / Night Drive / Cafe / Gym / Festival / Cricket /
Family** shoho category chips (count shoho), search English +
Roman Bangla (prem, adda, bristi, biye) + Bangla script
(বৃষ্টি, বাংলা, বলিউড) diye kaj kore, prottek row-te cover tile,
title, artist line, category, trending hole 🔥 rank, selected
check, tap-e 30 second preview play/pause (prottek gaan alada
jayga theke shuru hoy), More songs page kore load, count dekhay.
**Honest limit:** copyrighted Bollywood/Bangla ORIGINAL gaan
host kora hoy na — title gula vibe/style name, preview free
instrumental track (SoundHelix) theke baje; panel-ei lekha ache
"Free instrumental preview — original gan na". User nijer MP3
link dile setai original bajbe. Ager 1000 song id/title/category
same rakha hoise jeno purano story mile. SW/assets/version v106.

## v107 — Story music baje na fix
Owner: "music baje na". Karon: preview/viewer cross-origin direct
MP3-te 150s porjonto seek kore bajto — slow net/phone WebView-te
audio start hotei story (6s) shesh, ar prottek story-te new
Audio() bole autoplay unlock-o thakto na; editor-e camera mic
stream music-ke communication/earpiece mode-e niye jeto. Fix:
same-origin proxy `/api/story-audio/N.mp3` (Range passthrough,
edge cache, guest-ok), seek bad (0s theke baje, directUrl
fallback), ekta shared gesture-unlocked audio element preview +
viewer duitay reuse, autoplay block hole ♪ off dekhay tap-e baje,
camera preview video-only (mic sudhu hold-record-e), SW audio
request intercept kore na. Purano story-r catalog gaan-o proxy
diye bajbe. SW/assets/version v107.

## v108 — Reels onno site promotion na + size perfect
Owner: "website er reels gulo onno kuno site thke new, but ami
kuno site er promotion kore dibo na" + "Reels size perfect".
Audit kore ja promotion chilo shorano hoise: platform
dns-prefetch nai, creator profile link field/API response nai,
creator shudhu plain name + "Original creator" (handle na),
caption-e URL/@handle/platform name/#shorts thakle server
clean kore dey, caption link hoy na, share/web-share nai,
embed iframe sandbox-e (popup/top-navigation na) — official
player intact thake, tar bhitore branding overlay/crop kore
lukano hoy na. Size: reels stage hamesha exact **9:16**
(width/height viewport diye hisab, max 480px), poster/player
`object-fit:contain` — crop/stretch na; newsfeed inline video
exact 9:16 (max 430px), profile grid 9:16, preview-o 9:16.
SW/assets/version v108.
Music priority fix-o v108-ei: DOM audio element, stall hole
direct/cache-bust fallback, preview pause-race bad, music panel-e
camera off, story-audio HEAD guest-ok.

## v109 — AI lekha choto, readable
Owner: "Ai likha ta 50% choto kore dew". AI lekha normal text-i
thake (badge/chip/background na), 12px theke **9px** — minimum
readable rekhe, weight 700 + halka letter-spacing jeno choto-teo
pora jay. Post/comment/profile/chat/notification/story sob
jaygay eki size. SW/assets/version v109.

## v110 — Reels onno website theke direct, logo/branding nai
Owner: "video gulo still YouTube theke ashtese R oder logo / sob
bujha jacche" + "Reels onno website theke ano". Reels source swap:
branded official-player provider (YouTube/Facebook/Instagram/
TikTok/Vimeo) add/preview/bulk-e reject, purano branded row
migration-e delete, tar jaygay **53 direct vertical MP4** catalog
(Mixkit 720 + Pexels 720x1280, native player — player-e kono site
logo/branding nai, zero our storage, shudhu URL row). PeerTube ar
Archive link ekhono cholbe; user upload untouched. Player intact:
overlay/crop/logo-dhaka diye kichu lukano hoy na, exact 9:16
contain thake. Honest tradeoff: pool 1100 theke choto (53 catalog
+ user upload/direct add), stock clip-e sound nao thakte pare.
SW/assets/version v110.

## v111 — Vorpur Bangla reels + reels sound/music fix
Owner: "ekhon vorpur bangla reels dhukaw" + "Reels sound/music nai
fix properly" + perfect size. Catalog 53 theke **138 direct
vertical reel**: aro **85 notun clip** (adda/nach/bhromon/khabar/
prokriti/shohor), Bangla script caption + creator naam, native
player-e kono site logo/branding nai, zero our storage. Sob notun
clip HEAD/range verify (206 video/mp4) + sob ffprobe 720x1280
exact 9:16. Sound fix: catalog stock clip silent (audio stream
nai), tai catalog reel-e **background music** baje — same-origin
`/api/story-audio/N.mp3` proxy, reel id diye deterministic track,
ekta shared DOM audio element, sound on + active reel holei baje,
mute/scroll/hidden/route-leave-e bondho, proxy fail hole direct
fallback. User upload-e music overlay na (nijer sound-i bajbe).
Honest: music free instrumental, original Bangla/Bollywood gan na.
SW/assets/version v111.

## v112 — Bangla natok + waaz reels, stock bad
Owner: "egula reels chai na, bangla natok reels / waaz etc".
Stock catalog (138 Mixkit/Pexels clip) migration-e delete, tar
jaygay **29 Archive item**: 11 Bangla natok (Biya Nosto, Rainbow,
Shortcut Bariwala, Mayar Badhon, Byomkesh, srutinatok shoho) +
18 waaz/mahfil (Hafizur, Azhari, Tareq Monoar, Abdur Razzak
shoho). Official player intact (overlay/crop/logo-dhaka na),
dnjbook UI-te source naam/logo/link/share nai, creator plain
Bangla text. Natok/waaz-er nijer sound bajbe, background music
overlay bad. Honest: egula lomba natok/mahfil item (short vertical
clip na), player-e halka archive chrome thakte pare, pool 29.
SW/assets/version v112.

## v113 — Direct natok/waaz reels, perfect size, no branding
Owner: v112 Archive embed "perfect size e ashe nai, without
branding onno site theke ashe nai". Embed player puropuri bad:
catalog ekhn **20 direct MP4** (10 Bangla natok + 10 waaz) onno
site theke native player-e chole — player-e kono site logo/
branding/link/share nai, creator plain Bangla text, nijer sound-i
bajbe, zero our storage. Sob file range-verify 206 video/mp4.
Exact 9:16 stage-e video cover fill, tai black bar/letterbox nai
(perfect size); landscape natok center-crop hoye fill hobe, karon
vertical natok/waaz clip source-e pawa jay nai — best available.
Migration purano bangla-v112 embed row delete kore, user upload
untouched. SW/assets/version v113.

## v114 — Trending readymade sized reels, purano sob remove
Owner: "egula to size kore diso, already readymade sized mal
chaisilam, trending er gula" + "egula sob remove". Landscape
natok/waaz catalog (cover-crop kore size kora) puropuri remove.
Catalog ekhn **61 trending ready-made vertical reel** (dance,
adda, party, travel, food, city night, beach, gaming,
lifestyle) — sob clip ffprobe verify **720x1280 exact 9:16**,
direct MP4 native player-e, kono site logo/branding/link/share
nai, crop/stretch/size-kora kichu nai (object-fit contain).
Background music catalog reel-e baje, user upload-e nijer
sound. Migration purano bangla-v112/v113 + direct-v110/v111 +
branded row delete kore, user upload untouched. Honest: egula
trending-style vertical clip, branded platform-er trending
video na (oigula-te logo thake). SW/assets/version v114.

## v115 — Facebook chola moto Bangla natok/waaz/funny reels
Owner: v114 stock clip "normally Facebook e chola reels er moto
mal na". Stock trending catalog puropuri remove. Catalog ekhn
**54 ready-made vertical short clip** — 18 Bangla natok, 18 waaz,
18 funny — title shoho verify kora, mixed order-e sajano.
Official player intact: overlay/crop/logo-dhaka nai; dnjbook
UI-te source naam/logo/link/share nai, creator plain Bangla
text ("বাংলা নাটক" / "ওয়াজ মাহফিল" / "বাংলা ফানি"), caption-e
hashtag/platform naam nai. Background music nai, clip-er nijer
sound-i bajbe. Migration purano trending-v114 stock + bangla-v112/
v113 + direct-v110/v111 + Facebook/Instagram/TikTok/Vimeo row
delete kore, user upload untouched. Honest: official player-er
bhitore source branding thakte pare, lukano hoy na.
SW/assets/version v115.

## v116 — YouTube remove, Dailymotion Bangla natok/waaz/funny
Owner: "Abar YouTube dhukay dila kn". YouTube puropuri bad: link
add/preview/bulk-e reject, purano youtube row migration-e delete,
list/total/detail-e ashbe na, client theke YouTube player/poster
code shorano. Reels ekhn Dailymotion theke (owner nijei oi site-er
link diyechilo, setao catalog-e ache): **29 clip** — 15 Bangla
natok, 5 waaz/gojol, 9 funny, mixed order, official player intact
(overlay/crop/logo-dhaka nai), dnjbook UI-te source naam/logo/
link/share nai, creator plain Bangla text, nijer sound bajbe,
zero our storage. Dailymotion link (video/embed/dai.ly) admin add
+ oEmbed auto-detect chalu. Honest: egula lomba natok/mahfil item,
short vertical clip na; player-er bhitore source branding thakte
pare, lukano hoy na; Bangla waaz oi site-e kom bole waaz pool
choto (5), padding kora hoy nai. SW/assets/version v116.

## v117 — YouTube Bangla reels back, direct play autoplay
Owner: "Vai YouTube er reels gulai de". Dailymotion catalog
(bangla-v116) migration-e delete, YouTube short catalog back:
**54 ready-made vertical short clip** — 18 Bangla natok, 18 waaz,
18 funny, mixed order, creator plain Bangla text, caption-e
hashtag/platform naam nai, nijer sound bajbe, zero our storage.
Direct play autoplay: active reel autoplay=1 muted-first
playsinline, sound tap-e unMute + playVideo, loop, one-video/
one-sound unload intact, home inline muted autoplay. Official
player intact (overlay/crop/logo-dhaka nai); player-er bhitore
source branding thakte pare, lukano hoy na. User upload
untouched. Credit alada tab/sheet-e (rail Credit button),
player-er upor credit overlay nai, UI-te source logo/naam/link
nai permanent. Preload next reel muted+paused; activation-e
bar bar load na, JS API play diye direct play, reload shudhu
fallback. Credit tab Settings-er vitoreo ache, AI lekha
credit tab-e + profile-e readable thakbe. SW/assets/version v117.

## v118 — Credit settings-only, rail button remove
Owner: "sob hide kore credit tab e dew" + tab Settings-er vitore.
Reel rail-er Credit button remove, credit sheet/overlay nai, home
inline + profile video card-e creator credit hide (caption thake).
Sob reel credit ekhn shudhu Settings-er Credit tab-e list akare
(creator plain text + Original creator + caption, kono source
logo/naam/link na). dnjbook UI-te source logo/naam/credit nai;
official player intact, overlay/crop diye in-player branding dhaka
hoy na. AI lekha profile-e readable-i thake (9px). SW/assets/
version v118.

## v119 — Settings Credit tab remove
Owner: "setting er cradit remove kroe de". Settings-er Credit
section/tab, reel credit list loader ar credit-list CSS puropuri
remove. Reel rail/player/home/profile-eo credit overlay/button nai;
official player intact, overlay/crop diye in-player branding dhaka
hoy na. AI lekha profile-e readable-i thake (9px). SW/assets/
version v119.

## Long conversation (v120)
Owner: "AI valo kore kotha koy na, sobai same vabe kotha koy, full
long conversation kora jay na ora atke jay". Conversation state ekhn
history thekei derive hoy (zero storage, handler 80 message history
dey): user-er naam/shohor/pochondo/plan mone rakhe ("amar nam ki"
bolle uttor dey), cholti topic (porashona/kaj/poribar/bondhu/
ghuraghuri/khawa/khela/gan-movie/phone-net/shorir/weather/prem/
mon-kharap/sopno/gram/kenakata/dinkal) dhore short ack ("hm/accha/
tarpor")-eo topic-specific prosno kore, generic "tarpor ki hoilo/
details bolo" fallback user-er nijer detail dhore bodle jay,
repeat message-e same ans na diye notun angle, kotha atke gele
("boring/kotha bolo") nije topic tule adda egoy, lomba chat-e
majhe majhe alada follow-up message + memory callback ashe.
Anti-repeat: sesh 24 reply-r ekta hubohu repeat hoy na. Per-AI voice
(v103) + username-seeded pool-e ek-i script-e sobai alada bole.
Gali/rag/block/deflect/honest line bodlay na. SW/assets/version v120.

## Direct play, double load na (v121)
Owner: "Video gulo direct play hocche na first e load hoy tarpor
abar load hoy. Loading part ta ami chai na direct play chai".
Root cause: preloaded player-er src-e enablejsapi chilo na, tai
activation-e playVideo command kaj korto na ar 1.5s por iframe
reload hoto — first load, tarpor abar load. Ekhn preload src
autoplay src-er motoi (enablejsapi + origin, shudhu autoplay=0),
activation-e JS API play diye direct play, reload fallback nai.
Sound tap-eo reload/restart na, unMute command-e sound ashe.
Next + next-next reel age thekei preload (muted+paused) ar
preloaded player scroll-e destroy hoy na. Poster video-r upor
thake jotokkhon na sotti play hoy — spinner/play-icon/loading
part dekha jay na. Home inline video-o kachakachi ashle preload,
screen-e ashle direct play. Official player intact, overlay/crop
diye branding dhaka hoy na. SW/assets/version v121.

## Shorts full screen (v122)
Owner video-te dekha gelo: poster choto majhkhane, upore-niche
boro black bar, amader Reels title/Upload/Add player-er
title-er upor, rail player-er like/share-er upor boshe overlap.
Root cause: stage exact 9:16 center kora chilo lomba phone-e
(black bar), poster 4:3 hqdefault contain (choto majhkhane).
Ekhn mobile-e stage topbar-bottomnav-er majher puro jayga
full width/height, poster vertical oardefault (fallback
hqdefault) cover full screen, direct video cover. Head-e
mobile-e "Reels" title hide, Upload/Add dan-pashe solid pill;
rail player-er niche channel/share zone-er upore; sound pill
head-er niche. Tap shorts-er moto: muted hole sound on, sound
on thakle pause/play toggle JS API diye — tap player-e giye
title/controls overlay tole na. Official player intact,
overlay/crop diye branding dhaka hoy na; landscape source
video player-er bhitore letterbox hote pare, oita source-er.
SW/assets/version v122.


## Play slow fix (v123)
Owner: "Play hocche onek slow". Root cause: preloaded iframe
loading=lazy chilo bole scroll-er age load-i hoto na, next-next
preload scroll-e destroy hoye jeto, ar player high quality-te
start kore buffer-e somoy nito. Ekhn ager 1ta + samner 3ta reel
(slow net-e 2ta) staggered preload (muted+paused, iframe eager),
samner 8ta poster + player/poster origin age thekei warm,
shesh-er kachakachi gele next page agei load. Player low
quality-te start kore (medium 360p, slow net-e small 240p;
vq param + setPlaybackQualityRange), play stable hole 6s por
large 480p-te othe. Home inline video-o 1200px age preload +
low quality fast start. Poster playing porjonto thake, official
player intact, overlay/crop diye branding dhaka hoy na.
SW/assets/version v123.

## Speech personas (v124)
Owner: "sob ai kichuta same style ei kotha boltese, ai er kotha
bolar dhoron niye satisfied na" + "80k AI 80k difference". Prottek
AI-r ekta fixed speech archetype ache (dry/blunt/busy/shy/calm/
elder/formal/oldschool/addabaj/curious/storyteller/gossip/sweet/
teasing/sarcastic/excited/dramatic/meme/genz/street/village/nerdy/
practical/poetic/philosophical/religious/reassuring/fragment) —
bakko lomba/chhoto, prosno kore ki kore na, double-message
fragment, opener/address (vai/bondhu/oii), register (apni/tumi),
spelling, punctuation, emoji, signature tail/follow-up sob
archetype onujayi bodlay. Speech fingerprint AI serial theke
mixed-radix digit-e hoy: archetype(28) x opener(4) x tail(4) x
follow(4) x address(4) x spelling(3) x punctuation(3) x emoji(5)
= 1,935,360 combination, tai 80,000 AI-r protteker fingerprint
unique (test-e 80k enumerate kore verify, archetype proti ~2857
jon). Ekjon manush prottek message-e nijer dhoronei bole
(consistent), kintu ek-i kothay sobai alada shonay. Trait modifier
thake: attitude = chhoto/curt/kom prosno, arrogant = smug/kom
emoji; sad context-e sarcastic/meme/excited norom hoye jay.
Direct answer agei thake, gali/rag/block/deflect/honest line
bodlay na. SW/assets/version v124.
