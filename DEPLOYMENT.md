# Deployment guide

Krikbuzz Live is a single Node service (REST + WebSocket + static PWA) with an optional Redis sidecar. There is no frontend build and no managed database to provision.

## 1. Production build, without Docker

```bash
cd E:\krikbuzz-live
npm ci
npm run build          # TypeScript -> apps/api/dist
set JWT_SECRET=<random 32+ char string>
set ADMIN_PASSWORD=<strong password>
set NODE_ENV=production
set REDIS_URL=redis://127.0.0.1:6379     # optional but recommended
npm run start:prod
```

The app **refuses to start** in production with the development JWT secret or admin password. `GET /api/health` must return `{"status":"ok"}` before you route traffic.

## 2. Docker Compose (recommended)

```bash
set JWT_SECRET=<random 32+ char string>
set ADMIN_PASSWORD=<strong password>
docker compose -f docker-compose.prod.yml up -d --build
docker compose -f docker-compose.prod.yml logs -f api
```

This starts the API and Redis, persists the SQLite database in the `krikbuzz-data` volume, and runs the API as the unprivileged `node` user with a container healthcheck. The simulator leader lock, pub/sub fan-out and rate-limit state all use Redis.

## 3. Reverse proxy (TLS + WebSocket upgrade)

Terminate TLS at nginx/Caddy/Cloudflare. WebSocket upgrade headers must be forwarded:

```nginx
server {
    listen 443 ssl http2;
    server_name live.example.com;

    ssl_certificate     /etc/letsencrypt/live/live.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/live.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 75s;   # > 25s heartbeat interval
    }
}
```

Set `CORS_ORIGIN=https://live.example.com` when the UI is served from a different origin. With the default (same origin), CORS is disabled in production.

## 4. Environment reference

| Variable | Default | Notes |
|---|---|---|
| `NODE_ENV` | — | `production` enables strict config validation |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | one port for API + WS + PWA |
| `JWT_SECRET` | dev default | **required in production**, ≥32 random chars |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | `admin@krikbuzz.local` / `admin123` | password **required in production** |
| `DB_PATH` | `./data/krikbuzz.db` | persistent SQLite file (WAL) |
| `REDIS_URL` | empty | enables cross-instance pub/sub, shared rate limits, simulator leader election |
| `CORS_ORIGIN` | empty | comma-separated origins; empty = same-origin only in prod |
| `API_RATE_LIMIT` | `300` | POST requests per IP per minute; GET reads are unlimited |
| `SIMULATOR_ENABLED` / `SIM_INTERVAL_MS` | `true` / `2800` | demo ball cadence |
| `INNINGS_BALLS` | `36` | legal balls before innings rollover |
| `LLM_KEY`, `LLM_BASE_URL`, `LLM_MODEL` | empty | any OpenAI-compatible endpoint; empty = deterministic mock |
| `LLM_PROVIDER` | auto | `mock` or `openai-compatible` |
| `LLM_TIMEOUT_MS` | `9000` | commentary must never block the feed |
| `LOG_LEVEL` | `info` | `debug` enables Fastify request logging |

## 5. Persistence, backup, restore

SQLite WAL is durable and safe for many readers + one writer. Back up with the SQLite CLI so WAL frames are included:

```bash
sqlite3 data/krikbuzz.db ".backup '/backup/krikbuzz-$(date +%F).db'"
```

Restore by stopping the service, replacing the file (and removing `*.db-wal` / `*.db-shm`), then starting again. Sequences live in `matches.ball_counter`, so replay stays consistent across restores.

## 6. Scaling horizontally

1. Run two or more API containers behind an L4 load balancer. No sticky sessions are required: replay state is in SQLite/Redis, not in process memory.
2. Point every instance at the same `REDIS_URL`. Each ball is published once to `krikbuzz:match:<id>` and fanned out by every instance to its own sockets.
3. A Redis lock (`krikbuzz:sim-leader`) elects exactly one simulator, so the demo is never double-bowled.
4. Mount a shared SQLite file only if instances are on the same host filesystem; for multi-host, migrate `src/db.ts` to Postgres and keep the Redis bus. The route/handler layer is unchanged.

## 7. Verification and observability

- Liveness: `GET /api/health`
- Runtime state: `GET /api/stats` (uptime, instance id, Redis status, LLM provider)
- Contract suite: `npm test`
- Fan-out SLA: `npm run loadtest` (50 clients, one ball, measured latency)
- Container healthcheck uses the same `/api/health` endpoint.

Log lines are prefixed `[bus]`, `[ai]`, `[sim]`, `[jobs]`, `[error]` so you can see which subsystem degraded.

## 8. Security checklist

- Strong `JWT_SECRET` and `ADMIN_PASSWORD` (enforced).
- Argon2/bcrypt password hashing (bcryptjs, cost 10).
- Server-side role checks on `/simulate`; admin is seeded, never self-assigned.
- Security headers + CSP; no inline scripts; PWA service worker cached with `no-cache`.
- Body limit, POST-per-IP rate limit, chat sliding-window limit, WebSocket payload cap.
- AI moderation before chat is stored or broadcast; AI output numeric guardrails.
- Run behind TLS; never expose Redis or the SQLite file publicly.

## 9. Rollback

Keep the previous image tag and the last SQLite backup. Roll back with `docker compose -f docker-compose.prod.yml up -d --build` using the prior image, then restore the DB file if a migration changed the schema. Because ball `seq` is stored, clients replay from their last seq without gaps after a rollback.
