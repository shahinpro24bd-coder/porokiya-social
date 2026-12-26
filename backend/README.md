# dnjbook backend — Go + Node + Docker

Vai, eta holo dnjbook-er **parallel core backend**: **Go (Gin) REST API + Node WebSocket realtime + MySQL**, sob Docker diye chole.

> Live site (dnjbook.pages.dev) ekhono Cloudflare Pages Functions + D1 diyei cholche. Ei backend alada — live site-e kono change hoy nai. Eta banano hoise jate Go/MySQL diye kaj kora jay.

## Architecture

| Service | Tech | Port (default) | Kaj |
|---|---|---|---|
| `go-api` | Go 1.24 + Gin | `8080` | REST API, auth, posts, comments, reactions, follow, messages, notifications |
| `node-realtime` | Node 22 + `ws` | `8081` | WebSocket push — chat message, notification, typing |
| `mysql` | MySQL 8.4 | `3307` (host) | Database, named volume `mysql-data` |

Flow: frontend → go-api (REST) → MySQL. Message/notification hole go-api → node-realtime (`POST /internal/publish`, secret header) → user-er WebSocket-e push.

Gin choose kora hoise karon eta Go-er shobcheye porichito framework — routing/middleware shohoj, Nafij vai-er jonno dhora shohoj hobe.

## Run (Nafij vai, ei command guloi)

```bash
git clone https://github.com/shahinpro24bd-coder/porokiya-social.git
cd porokiya-social
git checkout go-node-backend
cd backend
cp .env.example .env   # .env-e password gula change kore nio
docker compose up --build
```

Check:
- Go API health: http://localhost:8080/api/health
- Realtime health: http://localhost:8081/health
- MySQL: `mysql -h 127.0.0.1 -P 3307 -u dnjbook -p dnjbook`

Bondho korte: `docker compose down` (data volume-e thakbe). Data shoho muche felte: `docker compose down -v`.

Table gula go-api boot-e auto-create kore (`CREATE TABLE IF NOT EXISTS`) — alada migration chalate hobe na.

## Env vars (`.env`)

| Var | Default | Note |
|---|---|---|
| `MYSQL_ROOT_PASSWORD` | `change-me-root` | **Change kortei hobe** real deploy-e |
| `MYSQL_DATABASE` / `MYSQL_USER` / `MYSQL_PASSWORD` | `dnjbook` / `dnjbook` / `change-me-app` | App DB login |
| `MYSQL_PORT` | `3307` | Host port (local MySQL thakle conflict erate) |
| `GO_API_PORT` / `REALTIME_PORT` | `8080` / `8081` | Host ports |
| `CORS_ORIGIN` | `http://localhost:8788,https://dnjbook.pages.dev` | Comma diye ekadhik origin |
| `REALTIME_SECRET` | `change-me-realtime-secret` | go-api ↔ node-realtime shared secret, change koro |
| `SESSION_DAYS` | `30` | Login session meyad |

## API endpoints

Auth: `Authorization: Bearer <token>` header **ba** `dnj_session` cookie. Password bcrypt, session token DB-te SHA-256 hash kore rakha. Prothom signup = admin (live site-er motoi niyom).

| Method | Path | Auth | Note |
|---|---|---|---|
| GET | `/api/health` | – | `{ok, users, backend:"go"}` |
| POST | `/api/auth/signup` | – | `{username, email, displayName, password}` → `{user, token}` |
| POST | `/api/auth/login` | – | `{identifier, password}` (username ba email) |
| POST | `/api/auth/logout` | ✔ | |
| GET / PATCH | `/api/me` | ✔ | PATCH: `displayName, bio, avatarUrl, coverUrl` |
| POST | `/api/me/password` | ✔ | `{currentPassword, newPassword}` |
| GET | `/api/feed` (= `/api/posts`) | optional | `?limit=&offset=`, reaction/comment count + `myReaction` |
| POST | `/api/posts` | ✔ | `{body, photoUrl}` |
| GET / POST | `/api/posts/:id/comments` | optional / ✔ | POST: `{body, parentId?}` |
| POST | `/api/posts/:id/reactions` | ✔ | `{type}` — like/love/haha/wow/sad/angry; same type abar dile remove |
| GET | `/api/users/:username` | optional | profile + followers/following/postCount/isFollowing + posts |
| POST | `/api/users/:id/follow` | ✔ | toggle follow/unfollow |
| GET | `/api/search?q=` | optional | users + posts |
| GET | `/api/messages` | ✔ | conversation list (last message + unread) |
| GET | `/api/messages/:userId` | ✔ | history (oldest-first), incoming read mark kore |
| POST | `/api/messages` | ✔ | `{toUserId, body}` + realtime push |
| GET | `/api/notifications` | ✔ | list + unread count |
| POST | `/api/notifications/read` | ✔ | sob read mark |

Realtime WebSocket: `ws://localhost:8081/ws?userId=<id>&token=<session token>` — token go-api diye validate hoy. Events: `connected`, `message`, `notification`, `typing`, `pong` (client `{"event":"ping"}` / `{"event":"typing","toUserId":"..."}` pathate pare).

## Honest parity note — ekhono ja port hoy nai (TODO)

Eta **core backend foundation**, full parity na. Live Cloudflare backend-e ache kintu ekhane ekhono nai:

- [ ] 80k AI population (profiles, posts, comments, chat behaviour, virtual followers)
- [ ] Reels (embed pool, upload, inline video)
- [ ] Stories + story music/effects
- [ ] Photo upload/storage (live-e Cloudflare KV; ekhane shudhu `photoUrl`/`avatarUrl` link rakha jay)
- [ ] Friend requests, message reactions, typing persistence, admin panel
- [ ] Frontend wiring — `public/app.js` ekhono Cloudflare API shape-e chole; Go API-te point korte hole API base + response mapping milate hobe
- [ ] Data migration D1 → MySQL (user/post ekhon alada DB-te, live data ekhane nai)

Egula Nafij/Shahin decision onujayi step by step port korte hobe. Totodin live site Cloudflare-ei cholbe.

## Local dev (Docker chara)

```bash
# Go API (MySQL cholte hobe, env diye DB_HOST/DB_USER/DB_PASSWORD/DB_NAME dao)
cd go-api && go run .
# Realtime
cd node-realtime && npm install && npm start
```
