# Deployment guide

Krikbuzz Live is a single Node service (REST + WebSocket + static PWA). Local development uses zero-infrastructure SQLite WAL; production uses PostgreSQL for concurrent writes plus Redis for pub/sub, durable streams and leader leases. The DB driver is selected by `DB_DRIVER=sqlite|postgres` and both share one portable schema.

## 1. Production build, without Docker

```bash
cd E:\krikbuzz-live
npm ci
npm run build          # TypeScript -> apps/api/dist
set JWT_SECRET=<random 32+ char string>
set ADMIN_SEED_ENABLED=false             # no public admin login on a demo deployment
# Only if ADMIN_SEED_ENABLED=true:
# set ADMIN_PASSWORD=<strong password>
set NODE_ENV=production
set DB_DRIVER=postgres
set DATABASE_URL=postgres://krikbuzz:<password>@127.0.0.1:5432/krikbuzz
set REDIS_URL=redis://127.0.0.1:6379
npm run start:prod
```

The app **refuses to start** in production with the development JWT secret, or with the default admin password when admin seeding is enabled. `GET /api/health` must return `{"status":"ok"}` before you route traffic.

## 2. Docker Compose (recommended)

```bash
set JWT_SECRET=<random 32+ char string>
set POSTGRES_PASSWORD=<strong database password>
docker compose -f docker-compose.prod.yml up -d --build
docker compose -f docker-compose.prod.yml logs -f api
```

This starts the API, PostgreSQL and Redis. The schema is created automatically on boot from the portable DDL in `src/db.ts`. Admin seeding is **disabled by default** in production (`ADMIN_SEED_ENABLED=false`), so a public demo has no guessable admin credentials; enable it only for internal controlled environments. The API runs as the unprivileged `node` user with a container healthcheck, `restart: unless-stopped`, Redis pub/sub + capped streams, and lease-based simulator leadership.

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
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | `admin@krikbuzz.local` / `admin123` | hashed, seeded only when `ADMIN_SEED_ENABLED=true` |
| `ADMIN_SEED_ENABLED` | `true` dev / `false` prod | disables public admin credentials |
| `ADMIN_BOOTSTRAP_TOKEN` | empty | enables one controlled `POST /api/auth/admin-bootstrap` for judges |
| `DB_DRIVER` | `sqlite` | `sqlite` locally, `postgres` in production |
| `DB_PATH` | `./data/krikbuzz.db` | SQLite file (local only, WAL) |
| `DATABASE_URL` / `PG_POOL_MAX` | empty / `20` | Postgres connection string and pool size |
| `MODERATION_FAILURE_POLICY` | `rules-fallback` | `strict` returns 503 when the AI moderator is unavailable |
| `REDIS_URL` | empty | enables cross-instance pub/sub, durable ball Streams, shared rate limits, fenced simulator leader leases |
| `CORS_ORIGIN` | empty | comma-separated origins; empty = same-origin only in prod |
| `API_RATE_LIMIT` | `300` | POST requests per IP per minute; GET reads are unlimited |
| `AI_ASK_RATE_LIMIT` | `20` | Ask requests per user/IP per minute |
| `COMMENTARY_STYLE` | `professional` | `professional`, `analytical` or `energetic` |
| `COMMENTARY_LANGS` | `en` | comma-separated `en,hi,te`; one cached generation per ball per language |
| `DATA_MODE` | `demo` | `demo` simulator or `external` licensed provider (`docs/DATA_PROVIDERS.md`) |
| `DATA_PROVIDER_URL` / `DATA_PROVIDER_KEY` | empty | real-match delivery feed (external mode); `SPORTMONKS_API_KEY` is also accepted |
| `DATABASE_URL_TEST` / `REDIS_URL_TEST` | empty | enable gated PostgreSQL and two-instance Redis integration tests |
| `SIMULATOR_ENABLED` / `SIM_INTERVAL_MS` | `true` / `2800` | demo ball cadence |
| `INNINGS_BALLS` | `36` | legal balls per innings (over limit) |
| `INNINGS_BREAK_MS` / `MATCH_END_HOLD_MS` | `5000` / `10000` | duration of innings break and result display before next demo cycle |
| `LLM_KEY`, `LLM_BASE_URL`, `LLM_MODEL` | empty | any OpenAI-compatible endpoint; empty = deterministic mock |
| `LLM_PROVIDER` | auto | `mock` or `openai-compatible` |
| `LLM_TIMEOUT_MS` | `9000` | commentary must never block the feed |
| `LOG_LEVEL` | `info` | `debug` enables Fastify request logging |

## 5. Persistence, backup, restore

For local SQLite, back up with the SQLite CLI so WAL frames are included:

```bash
sqlite3 data/krikbuzz.db ".backup '/backup/krikbuzz-$(date +%F).db'"
```

For production PostgreSQL, use `pg_dump -Fc` (or managed automated snapshots). Restore by stopping the API, restoring the dump, then restarting. Sequences live in `matches.ball_counter`, so replay stays consistent across restores.

## 6. Scaling horizontally

1. Run two or more API containers behind an L4 load balancer. No sticky sessions are required: replay state is in Postgres/Redis (and the per-instance cache), not in session memory.
2. Point every instance at the same `REDIS_URL`. Each ball is published once to `krikbuzz:match:<id>`, appended to a capped Stream, and fanned out by every instance to its own sockets.
3. A fenced Lua leader lease (`krikbuzz:sim-leader`, monotonic token in `krikbuzz:sim-epoch`) elects exactly one simulator; every tick verifies the token, so a crashed or expired lease cannot double-bowl.
4. Production already points every instance at the same PostgreSQL database and Redis, so multi-host scale-out needs no code changes. Tune `PG_POOL_MAX` × instances against Postgres `max_connections` (or put PgBouncer in front).

## 7. Verification and observability

- Liveness: `GET /api/health`
- Prometheus metrics: `GET /metrics` (scrape with Prometheus/Grafana)
- Runtime state: `GET /api/stats` (uptime, DB driver, Redis status, simulator lease/health/watchdog, socket and slow-client counts, AI queue depth, outbox backlog, heap/RSS memory)
- Contract, cricket, analytics, provider, advanced and production suite: `npm test` (62 passing + 2 gated)
- Gated infrastructure tests: `DATABASE_URL_TEST=... REDIS_URL_TEST=... npm test`
- Chaos/AI-outage check: `npm run chaos`
- Realistic-latency testing: `node scripts/latency-proxy.mjs` then `BASE_URL=http://127.0.0.1:4000 npm run loadtest`
- Progressive fan-out SLA: `npm run loadtest` (`STAGES=50,100,200`, reports p50/p95/p99 latency, throughput and memory)
- Container healthcheck uses `/api/health` and `restart: unless-stopped` provides automatic restart; on boot the simulator logs the restored `seq` from persistent storage.

Log lines are prefixed `[bus]`, `[ai]`, `[sim]`, `[jobs]`, `[error]` so you can see which subsystem degraded.

## 8. Security checklist

- Strong `JWT_SECRET` required in production; `ADMIN_PASSWORD` enforced when admin seeding is enabled (disabled by default in production).
- bcrypt password hashing (bcryptjs, cost 10); hashes never leave the server.
- Server-side role checks on `/simulate`; admin is seeded only when explicitly enabled, never self-assigned.
- Security headers + CSP; no inline scripts; service worker served with `no-cache`.
- Body limit, POST-per-IP rate limit, chat sliding-window limit, WebSocket payload cap, slow-client eviction.
- Hybrid (rules + AI) moderation before chat is stored or broadcast; numeric and player–stat association guardrails on AI answers.
- Run behind TLS; never expose Redis or the SQLite file publicly.
- Short-lived 60 s WebSocket tickets via `POST /api/ws-ticket` (the client uses these instead of a long-lived JWT in the URL); IP-based signup limit (10 per 10 min).
- Historical ball tables are indexed on `(match_id, cycle, seq)`; partition by `match_id`/date and move cold data to read replicas as history grows.

## 8b. Judge setup: real AI and controlled admin access

See `docs/AI_SETUP.md`. Configure `LLM_PROVIDER=openai-compatible`, `LLM_KEY` and `LLM_BASE_URL` so `/api/config` reports `"llmMode": "live"`; the deterministic mock remains the fallback. Set `ADMIN_BOOTSTRAP_TOKEN` to a host secret and issue one judge admin account via `POST /api/auth/admin-bootstrap` with `{"bootstrapToken":"...","email":"...","password":"..."}` (12+ char password). No public admin registration endpoint exists.

To produce hosted performance evidence, run `BASE_URL=https://<your-host> npm run benchmark` from outside the server network; this writes `docs/PERFORMANCE_REPORT.md` with environment metadata and p50/p95/p99 figures. The 100k-fan number is a capacity model, not a measured benchmark.

## 8c. Win probability model calibration

The default `resource-logistic-v2` model is a transparent heuristic on engineered features. To activate a genuinely trained model, provide a historical match-state CSV (no synthetic data) and run `apps/api/ml/train_win_probability.py`; it reports log loss, Brier score, accuracy and calibration bins on a chronological train/test split and writes `model.json`. Copy it to `apps/api/ml/model.json` — the engine loads it on startup, blends it with the resource model and reports `trained-logistic-v1+blend` in `/api/config`.

## 9. Rollback

Keep the previous image tag and the last database backup (`pg_dump` in production, SQLite `.backup` locally). Roll back with `docker compose -f docker-compose.prod.yml up -d --build` using the prior image, then restore the dump if a migration changed the schema. Because ball `seq` is stored, clients replay from their last seq without gaps after a rollback.
