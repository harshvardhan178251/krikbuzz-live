# Krikbuzz Live

A real-time cricket match centre built to stay open through an entire match: live scoreboard, ball-by-ball feed with AI commentary, over predictions and leaderboard, fan chat with hybrid AI moderation, and "Ask the match" grounded strictly in stored data. A built-in simulator keeps an always-live demo match (`demo`) bowling forever.

One Fastify process serves the REST API, the WebSocket hub, and a mobile-first installable PWA on a single port. **Local development needs zero infrastructure** (Node 24 built-in SQLite WAL); **production uses PostgreSQL for concurrent writes plus Redis** for cross-instance pub/sub, durable ball streams, shared rate limits, and leader leases.

---

## Quick start

```bash
cd E:\krikbuzz-live
npm install
npm start
```

Open **http://localhost:3000**. The demo starts bowling within a few seconds (one ball every ~2.8 s, looping forever).

```bash
npm test          # 23 unit + contract tests
npm run build     # TypeScript compile -> apps/api/dist
npm run loadtest  # progressive 50/100/200-client fan-out + p95/p99 (server must be running)
```

**Dev accounts** (dev only — admin seeding is disabled by default in production):

| Role | Email | Password |
|---|---|---|
| admin | `admin@krikbuzz.local` | `admin123` |
| fan | `fan1@krikbuzz.local` | `fan123` |

Copy `.env.example` to `.env` to customise the port, JWT secret, LLM provider, DB driver, moderation failure policy, or enable Redis.

**Further docs:** `DEPLOYMENT.md` (Docker, Postgres, TLS proxy, backups, env reference) · `SYSTEM_DESIGN.md` (16 design concepts with drawbacks and mitigations, the 14-point hardening checklist, 100k-fan capacity model, failure matrix).

---

## Architecture

```
  phone browser (PWA + service worker)
        │  HTTPS + WSS
        ▼
  ┌───────────────────────────────────────────────────────────┐
  │ Fastify :3000  (single origin: API + WS + static web)     │
  │  ├─ /api/*         REST contract + /snapshot + /stats     │
  │  ├─ /ws            WebSocket hub: replay, backpressure    │
  │  ├─ bus            in-process fan-out + 5000-ball cache   │
  │  ├─ simulator      demo ball every 2.8s, fenced lease     │
  │  ├─ outbox         committed ball events, retried         │
  │  └─ AI work queue  bounded, concurrency 2, fallback       │
  └───────┬───────────────────────┬───────────────────────────┘
          │ async QueryClient     │ optional REDIS_URL
          ▼                       ▼
  ┌───────────────────┐   ┌──────────────────────────────────┐
  │ SQLite (local)    │   │ pub/sub  · capped ball Streams   │
  │ or PostgreSQL     │   │ rate limits · simulator lease    │
  │ users/balls/      │   └──────────────────────────────────┘
  │ predictions/      │
  │ settlements/chat/ │   ┌──────────────────────────────────┐
  │ outbox/summaries  │   │ LLM: mock (default) or any       │
  └───────────────────┘   │ OpenAI-compatible provider       │
                          └──────────────────────────────────┘
```

**One process, one port:** no frontend build step, no CORS/proxy failure modes, and the WebSocket hot path is a synchronous in-process loop. `src/sql.ts` abstracts SQLite and PostgreSQL behind one async `QueryClient` (`?` → `$n` translation and transactional wrapper), so `DB_DRIVER=postgres` changes only configuration. `src/bus.ts` adds Redis pub/sub + capped Streams when `REDIS_URL` is set, with no changes to routes.

---

## HTTP contract

All responses are JSON. Protected routes use `Authorization: Bearer <token>`; the WebSocket accepts the token via `?token=` (browsers cannot set WS headers) or cookie.

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/api/health` | — | `{ "status": "ok" }` |
| POST | `/api/auth/signup` | — | `{email,password,name}` → `{token,user}` (role always `fan`) |
| POST | `/api/auth/login` | — | `{email,password}` → `{token,user}` |
| GET | `/api/auth/me` | fan/admin | current user |
| GET | `/api/matches` | — | all matches with live scoreboards |
| GET | `/api/matches/:id` | — | one match |
| GET | `/api/matches/:id/snapshot` | — | match, leaderboard, prediction window and recent balls in one call |
| GET | `/api/matches/:id/balls?since=<seq>&limit=<n>` | — | every ball **after** `seq`, ascending (paginated, max 2000) |
| GET | `/api/matches/:id/scoreboard` | — | runs, wickets, overs, run rate |
| GET | `/api/matches/:id/predictions` | — | open over, lock state, my pick, completed overs |
| POST | `/api/matches/:id/predictions` | fan | `{innings,over,bucket}` with bucket `0-5`, `6-10`, `11+` |
| GET | `/api/matches/:id/predictions/:over` | — | scored picks for one over and its actual runs |
| GET | `/api/matches/:id/leaderboard` | — | ranked fans, points, correct picks |
| GET | `/api/matches/:id/chat` | — | recent messages |
| POST | `/api/matches/:id/chat` | fan | `{text}`, 5 per 10 s, hybrid moderation |
| POST | `/api/matches/:id/ask` | — | `{question}` → `{answer}` |
| GET | `/api/matches/:id/summary` | — | AI innings highlights |
| POST | `/api/matches/:id/simulate` | **admin** | force one ball; optional `{runs,wicket,extra}` |
| GET | `/api/config` | — | demo match id, LLM name, moderation policy, chat limits |
| GET | `/api/stats` | — | uptime, DB driver, Redis, simulator health/watchdog, sockets, AI queue, outbox, memory |
| WS | `/ws?matchId=<id>&since=<seq>&token=<jwt>` | optional | server-push stream |

### WebSocket message types

```jsonc
{"type":"ball","seq":17,...,"scoreboard":{...}}       // every delivery, increasing seq
{"type":"commentary","seq":17,"text":"FOUR! ..."}      // async, never blocks the ball
{"type":"replay_complete","since":12,"count":4,"lastSeq":16,"caughtUp":true}
{"type":"snapshot","match":{...},"leaderboard":[...],"you":{...}}
{"type":"chat", ...}  {"type":"leaderboard"}  {"type":"over_complete",...}
{"type":"prediction",...} {"type":"wicket",...}
{"type":"innings_end",...} {"type":"innings_start",...} {"type":"innings_summary",...}
```

---

## How the hard parts work

### 1. Reconnect replay (no missed ball, no reordering)

The client persists `lastSeq` in `localStorage`. On reconnect it opens `/ws?matchId=demo&since=<lastSeq>`. The server:

1. **Subscribes to the bus first** — the socket is registered *before* any replay read; live balls arriving during replay go into a per-socket buffer.
2. **Replays** in order from the first available durable source: **Redis Stream** (capped, AOF-persisted) → **in-memory 5000-ball cache** → **paginated SQL** (`WHERE seq > since ORDER BY seq ASC LIMIT 2000`).
3. Sends **`replay_complete`** as the boundary marker; if the batch hit its cap, the client fetches further pages via `/balls?since=&limit=`.
4. **Flushes the buffer** in seq order, skipping any seq already replayed. The client dedups too, so at-least-once delivery is harmless.

Balls carry `runs_after / wickets_after / legal_after` written in the same transaction as the insert, so every replayed ball renders the exact historical scoreboard.

**Transactional outbox:** the ball event is inserted in the same transaction as the ball, flushed immediately, and retried every second by a safety-net timer. A crash between commit and publish cannot lose a notification.

### 2. Correct scorecard

`runs = SUM(runs)`, `wickets = COUNT(is_wicket)`, `legal_balls = COUNT(is_legal)`, `overs = floor(legal/6) + "." + legal%6`, `run rate = runs / (legal/6)`. Wides and no-balls add runs but **do not** consume a legal ball. `runs`, `batter_runs`, `extra_runs`, `extra_type`, `is_legal`, `is_wicket` and `wicket_type` are stored separately. Sequence numbers come from `matches.ball_counter` inside the same transaction as the ball insert (`BEGIN IMMEDIATE` on SQLite, `BEGIN` on Postgres), with `UNIQUE(match_id, seq)` as the backstop.

### 3. Stopping the AI from inventing stats

Four layers:

1. **Facts first:** deterministic SQL aggregations scoped to one innings produce `facts` (score, top scorers with runs and balls faced, bowler figures, extras, boundaries, last six balls, and an explicit `playerStats` map). The model never queries the database.
2. **Strict prompt:** answer only from FACTS; never invent, guess, estimate or calculate a number not in FACTS; if FACTS cannot answer, reply *"I don't have that data for this match."*
3. **Numeric post-check:** `guardAnswer()` rejects any number not literally present in the facts.
4. **Association check:** `verifyStructuredFacts()` verifies that numbers attributed to a named player in a clause belong to *that player's* SQL-derived metrics — "Kohli scored 42" is refused when 42 belongs to Rohit, even though 42 appears in the facts.

Commentary is generated from a single ball object only and passes the same guard. On provider failure a deterministic mock supplies the line, so the feed never waits.

### 4. Predictions

`src/prediction.ts` is pure and unit-tested: with `L` legal balls, `activeOver = floor(L/6) + 1`; **the first delivery of an over (including a wide or no-ball) locks it**, so `openOver = activeOver + 1` once `deliveriesInActiveOver > 0`, otherwise `activeOver`. `UNIQUE(match,user,innings,over)` enforces one pick per fan per over; 409 is returned for duplicates or locked overs. On the sixth legal ball, **all** runs in the over (including extras) are summed and picks are scored **10** (exact), **3** (adjacent bucket), **0** (otherwise). A `settlements` primary key `(match_id, innings, over)` makes scoring idempotent under retries or concurrent processes. The leaderboard is a SQL `SUM(points)` pushed to clients after settlement.

### 5. Chat

Bearer auth, Redis sliding-window rate limit of 5 messages per 10 s per user+match (429 on excess), and **hybrid moderation**: deterministic rules always run first, then the AI classifier; abuse returns **422** and is never stored or broadcast. `MODERATION_FAILURE_POLICY=rules-fallback` flags and allows rule-clean messages when the AI is down; `strict` fails closed with 503.

### 6. AI commentary and summaries off the hot path

The ball is committed, published through the outbox and fanned out immediately. A bounded work queue (depth 200, concurrency 2, 2 retries) then calls the provider, updates `balls.commentary`, and publishes a separate `commentary` message. With no `LLM_KEY` a deterministic grounded mock runs; with a key any OpenAI-compatible endpoint (Groq, OpenRouter, Gemini-compatible) is used. At an innings end, an AI highlights summary is queued and published (G2).

### 7. Slow clients and reconnect storms

Each socket has a bounded outbound queue (64 messages) and a 1 MB `bufferedAmount` cap; consumers that fall behind are closed with code 1008 and counted in `/api/stats`. Heartbeats terminate dead sockets. On the client, reconnect backoff is randomized (0.7–1.3×) to prevent a thundering herd after a restart, and replay/cache + `/snapshot` keep reconnect load off the database.

---

## Scale-out (G1): multiple instances with Redis

```bash
docker compose up -d redis

# Terminal 1
PORT=3000 REDIS_URL=redis://127.0.0.1:6379 DB_DRIVER=postgres \
  DATABASE_URL=postgres://krikbuzz:pass@localhost:5432/krikbuzz npm start

# Terminal 2
PORT=3002 REDIS_URL=redis://127.0.0.1:6379 DB_DRIVER=postgres \
  DATABASE_URL=postgres://krikbuzz:pass@localhost:5432/krikbuzz npm start
```

Every instance publishes each ball to `krikbuzz:match:demo` and appends it to `krikbuzz:stream:match:demo`; each instance fans out to its own local sockets. **Leader leases with fencing tokens** (`krikbuzz:sim-leader` + `INCR krikbuzz:sim-epoch`, atomic Lua renew) elect exactly one simulator, so the demo is never double-bowled even after a crash or expired lock. Rate limits are shared via Redis sorted sets. No sticky sessions are needed because replay state lives in Redis/Postgres. Put an L4 load balancer or nginx in front of the instances.

Production deployment (Docker + Postgres + Redis + TLS) is in `DEPLOYMENT.md`.

---

## Tests and performance

`npm test` runs **23 tests** with Node's built-in test runner:

- **Unit:** bucket boundaries, 10/3/0 scoring, first-delivery prediction locking, legal-ball overs and run rate, numeric guardrail, player–stat association guard, rule-based moderation, commentary grounding, chat rate limiter.
- **Contract:** health, signup/login/roles, admin-only simulate, sequenced balls and `since` replay, WebSocket replay order + live delivery, **50 clients receive one ball in <1 s**, prediction lock (including a wide), duplicate prevention and exact scoring, idempotent settlement, snapshot/pagination, outbox drained, chat 429/422/realtime, grounded Ask + refusal, static PWA served.

`npm run loadtest` ramps progressive stages (`STAGES=50,100,200`) and reports p50/p95/p99 delivery latency, throughput and server memory. Measured on this machine: **p99 9 / 7 / 7 ms**, 0 slow clients closed, RSS 76 → 108 MiB.

---

## Walkthrough answers

**Q: How does a reconnecting fan get missed balls?**
The client stores its last `seq` and reconnects with `?since=<seq>`. The server subscribes to the bus *before* taking the replay snapshot and buffers live balls received during replay. It replays `seq > since` in ascending order from Redis Streams → cache → SQL, sends `replay_complete`, then flushes the buffered balls while skipping anything already replayed. Both sides dedup by `seq`. No gap, no reorder, no double.

**Q: How do you stop the AI inventing stats?**
The model only receives SQL-derived facts for one innings, plus a strict "use only these facts / refuse otherwise" prompt. A numeric post-check rejects any number not in the facts, and a clause-level association check verifies that a number attributed to a player actually belongs to that player's metrics. Commentary is restricted to one ball's fields and runs in a worker so it cannot delay the live feed.

**Q: What breaks first at 100,000 fans?**
Per-process connection/FD/memory limits (~10k–50k sockets per Node instance, ~5 GB of socket state at 100k), before the database or the LLM. Then outbound bandwidth for fan-out, then reconnect storms and LLM rate limits. Every mitigation is already implemented here: multiple stateless instances behind a load balancer with Redis pub/sub + Streams, replay cache and `/snapshot`, bounded queues with slow-client dropping, randomized client backoff, idempotent settlements, leader leases with fencing, and a deterministic AI fallback. Postgres handles the production write load. See `SYSTEM_DESIGN.md` for the full capacity model.

---

## Bonus features

- Installable **PWA** with service worker; the scorecard shell and last-known score work offline.
- **Wicket toasts** pushed over the socket.
- **Voice "Ask the match"** via the Web Speech API where supported.
- **AI innings summary** with three highlights when an innings ends (G2).

## UX & accessibility

Responsive mobile-first layout that expands to two columns on desktop; loading skeletons, empty states, error banners and toast feedback; `aria-live` scoreboard, chat and answer regions; labelled form controls, skip link, visible focus rings, keyboard-operable tabs and buttons, and `prefers-reduced-motion` support.
