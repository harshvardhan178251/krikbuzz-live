# Krikbuzz Live

A real-time cricket match centre: live scoreboard, ball-by-ball feed with AI commentary, over predictions and leaderboard, fan chat with AI moderation, and "Ask the match" grounded in stored data. A built-in simulator keeps an always-live demo match running forever.

Everything runs from **one Fastify process on port 3000**: REST API, WebSocket hub, and a mobile-first installable PWA. SQLite (built into Node 24) is the persistent store, so there is no database server to install. Redis is optional and only needed to scale the hub across multiple instances.

---

## Quick start

```bash
cd E:\krikbuzz-live
npm install
npm start
```

Open **http://localhost:3000**. The demo match starts bowling immediately (one ball every ~2.8s, forever).

```bash
npm test        # 23 unit + contract tests
npm run build   # TypeScript compile
npm run loadtest # 50-client fan-out SLA check (server must be running)
```

**Deployment:** see `DEPLOYMENT.md` (Docker image, Compose stack, TLS reverse proxy, env reference, backup/restore). **Design rationale and tradeoffs:** see `SYSTEM_DESIGN.md` (16 concepts with drawbacks and mitigations, 100k-fan capacity model, failure matrix).

Demo accounts:

| Role | Email | Password |
|---|---|---|
| admin | `admin@krikbuzz.local` | `admin123` |
| fan | `fan1@krikbuzz.local` | `fan123` |

Copy `.env.example` to `.env` to change the port, JWT secret, ball interval, LLM provider, or enable Redis.

---

## Architecture

```
                    ┌──────────────────────────────────────────┐
   phone browser ──► │  Fastify :3000                           │
   (PWA + SW)       │   ├─ /api/*   REST contract               │
        │           │   ├─ /ws      WebSocket hub (ws)          │
        │           │   ├─ simulator (demo, every 2.8s)         │
        │           │   └─ static PWA (index/app.js/styles.css) │
        │           └──────┬───────────────┬───────────────────┘
        │                  │               │
        │          ┌───────▼──────┐  ┌─────▼──────────────────┐
        │          │ SQLite (WAL) │  │ Redis (optional)        │
        │          │ users/balls/ │  │ pub/sub · rate limits   │
        │          │ predictions/ │  │ simulator leader lock   │
        │          │ chat         │  └────────────────────────┘
        │          └──────────────┘
        │                  ▲
        │          ┌───────┴────────┐
        └─────────► │ AI worker queue │  commentary · summaries
                   │ (off hot path)  │  provider: mock or OpenAI-compatible
                   └────────────────┘
```

**Why one process:** it removes CORS/proxy/build failure modes and makes the WebSocket fan-out path a plain in-process loop — the fastest possible way to hit the <1 s SLA. The REST handler, the simulator and the hub all share one `bus`; adding Redis turns that same `bus` into a cross-instance fan-out with no code changes in the routes.

**Why built-in SQLite:** `node:sqlite` in Node 24 gives real SQL, transactions and WAL persistence with zero native modules and no external service, so `npm start` always works. The data layer is isolated in `src/db.ts`; swapping in Postgres is a contained change (replace the query helpers, keep the same row shapes). Redis is already wired for the scale-out story.

---

## HTTP contract

All responses are JSON. Protected routes use `Authorization: Bearer <token>`.

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/api/health` | — | `{ "status": "ok" }` |
| POST | `/api/auth/signup` | — | `{email,password,name}` → `{token,user}` |
| POST | `/api/auth/login` | — | `{email,password}` → `{token,user}` |
| GET | `/api/auth/me` | fan/admin | current user |
| GET | `/api/matches` | — | all matches with live scoreboards |
| GET | `/api/matches/:id` | — | one match |
| GET | `/api/matches/:id/balls?since=<seq>&limit=<n>` | — | every ball **after** `seq`, ascending (paginated, max 2000) |
| GET | `/api/matches/:id/snapshot` | — | match, leaderboard, prediction window and recent balls in one call |
| GET | `/api/matches/:id/scoreboard` | — | runs, wickets, overs, run rate |
| POST | `/api/matches/:id/predictions` | fan | `{innings,over,bucket}` where bucket is `0-5`, `6-10`, `11+` |
| GET | `/api/matches/:id/predictions` | — | open over, lock state, my pick, completed overs |
| GET | `/api/matches/:id/predictions/:over` | — | scored picks for one over and its actual runs |
| GET | `/api/matches/:id/leaderboard` | — | ranked fans, points, correct picks |
| POST | `/api/matches/:id/chat` | fan | `{text}`, 5 per 10 s, AI moderated |
| GET | `/api/matches/:id/chat` | — | recent messages |
| POST | `/api/matches/:id/ask` | — | `{question}` → `{answer}` |
| GET | `/api/matches/:id/summary` | — | AI innings highlights |
| POST | `/api/matches/:id/simulate` | **admin** | force one ball; optional `{runs,wicket,extra}` |
| GET | `/api/stats` | — | uptime, instance id, Redis/AI status |
| WS | `/ws?matchId=<id>&since=<seq>&token=<jwt>` | optional | server-push stream |

### WebSocket message types

```jsonc
{"type":"ball","seq":17,...,"scoreboard":{...}}      // every delivery, increasing seq
{"type":"commentary","seq":17,"text":"FOUR! ..."}     // async, never blocks the ball
{"type":"replay_complete","since":12,"count":4,"lastSeq":16,"caughtUp":true}
{"type":"snapshot","match":{...},"leaderboard":[...],"you":{...}}
{"type":"chat", ...}  {"type":"leaderboard"}  {"type":"over_complete",...}
{"type":"wicket",...} {"type":"innings_end",...} {"type":"innings_summary",...}
```

---

## How the hard parts work

### 1. Reconnect replay (no missed ball, no reordering)

The client persists `lastSeq` in `localStorage`. On reconnect it opens `/ws?matchId=demo&since=<lastSeq>`. The server:

1. **Subscribes to the bus first.** The socket is registered as a listener *before* any database read, and any live ball that arrives while replay is in progress goes into a per-socket buffer.
2. **Replays** `SELECT ... WHERE seq > since ORDER BY seq ASC`, sending each ball with its `type:"ball"` and exact `seq`.
3. Sends **`replay_complete`** so the client knows the snapshot boundary.
4. **Flushes the buffer** in seq order, skipping any seq already replayed.
5. The client also dedups by `seq`, so a repeated delivery is harmless.

Because registration happens before the snapshot is taken, there is no window where a ball can be "neither replayed nor live". Balls carry `runs_after / wickets_after / legal_after` computed in the same transaction as the insert, so every replayed ball renders the exact scoreboard as it was at that instant.

Durability is handled with a **transactional outbox**: the ball event is inserted in the same transaction as the ball itself, flushed immediately, and retried every second if publishing fails. A crash between commit and publish therefore cannot lose a notification — and at-least-once delivery is safe because seq dedup makes redelivery idempotent.

### 2. Correct scorecard

`runs = SUM(runs)`, `wickets = COUNT(is_wicket)`, `legal_balls = COUNT(is_legal)`, `overs = floor(legal/6) + "." + legal%6`, `run rate = runs / (legal/6)`. Wides and no-balls add runs but **do not** consume a legal ball. Sequences come from a per-match counter updated inside the same `BEGIN IMMEDIATE` transaction as the ball insert — no gaps, no duplicates, even under concurrent `/simulate` calls.

### 3. Stopping the AI from inventing stats

Three layers:

1. **Facts first.** For Ask, deterministic SQL aggregations produce a small `facts` object (score, top scorers with their runs, bowler figures, extras, boundaries, last six balls). The model never queries the database and never sees free-form text it could embellish.
2. **Strict prompt.** "Answer using ONLY FACTS. Never invent, guess, estimate or calculate a number not present in FACTS. If FACTS cannot answer, reply *I don't have that data for this match*."
3. **Numeric post-check.** `guardAnswer()` extracts every number from the answer; if any number is not literally present in `JSON.stringify(facts)`, the answer is replaced with the refusal. No hallucinated statistic can ship.

Commentary is generated from a single ball object only (batter, bowler, runs, wicket, extra) and passes the same guard. If the LLM call fails or times out, a deterministic mock supplies the line — the feed never waits.

### 4. Predictions

The window is a pure function in `src/prediction.ts`: with `L` legal balls, `completedOvers = floor(L/6)` and an over is in progress when `L % 6 > 0`; the open over is `completedOvers + (inProgress ? 2 : 1)`. This fixes the boundary case where a completed over was incorrectly reopened. A `UNIQUE(match, user, innings, over)` constraint enforces one pick per fan per over; the API also returns 409 for a duplicate or for an over that has already started. When the sixth legal ball lands, **all** runs in the over (including extras) are summed and picks are scored **10** for the right bucket, **3** for an adjacent bucket, **0** otherwise. The leaderboard is a SQL `SUM(points)` and is pushed to clients over the socket after each settlement.

### 5. Chat

Bearer auth, Redis sliding-window rate limit of 5 messages per 10 s per user+match (429 on excess). Every message is classified before being stored or broadcast; abuse returns **422** and is never persisted. Allowed messages fan out on the same bus as balls.

### 6. AI commentary off the hot path

The simulator inserts and publishes the ball synchronously. A bounded-concurrency work queue then calls the provider, updates `balls.commentary`, and publishes a separate `commentary` message. With no `LLM_KEY`, a deterministic grounded mock runs; with a key, an OpenAI-compatible adapter (Groq / OpenRouter / Gemini-compatible endpoints) is used. At an innings end, an AI highlights summary is queued and published (G2).

---

## Scale-out (G1): two instances with Redis

```bash
docker compose up -d redis

# Terminal 1
PORT=3000 REDIS_URL=redis://127.0.0.1:6379 DB_PATH=./data/krikbuzz.db npm start

# Terminal 2
PORT=3002 REDIS_URL=redis://127.0.0.1:6379 DB_PATH=./data/krikbuzz.db npm start
```

Both instances publish each ball to `krikbuzz:match:demo`; each fans out to its own local sockets. A Redis lock elects a **single simulator leader**, so the demo match is never double-bowled. Rate limits are shared through Redis sorted sets. Put an L4 load balancer (or nginx `ip_hash` not required) in front of ports 3000/3002 — replay state lives in SQLite/Redis, so sessions are stateless.

---

## Tests

`npm test` runs 23 tests with Node's built-in test runner:

- **Unit:** bucket boundaries, 10/3/0 scoring, legal-ball overs and run rate, AI numeric guardrail, moderation rules, commentary grounding, rate limiter.
- **Contract:** health, signup/login/roles, admin-only simulate, sequenced balls and `since` replay, WebSocket replay order + live delivery, **50 clients receive one ball in <1 s**, prediction lock/duplicate/scoring, chat 429/422/realtime, grounded Ask + refusal, static PWA served.

`npm run loadtest` runs progressive stages (`STAGES=50,100,200`) against a running server and reports p50/p95/p99 delivery latency, throughput and server memory.

---

## Walkthrough answers

**Q: How does a reconnecting fan get missed balls?**
The client stores the last `seq`. On reconnect it sends `?since=<seq>`. The server subscribes to the fan-out bus *before* taking the replay snapshot and buffers live balls received during replay. It replays every ball with `seq > since` in ascending order, sends `replay_complete`, then flushes the buffered balls while skipping any seq already replayed. The client dedups too. No gap, no reorder, no double.

**Q: How do you stop the AI inventing stats?**
The model only receives a `facts` object built from SQL aggregations plus a strict "use only these facts / refuse otherwise" prompt. An answer-level numeric guard rejects any number not present in the facts and substitutes a refusal. Commentary is restricted to the fields of one ball and runs in a worker so it cannot delay the live feed.

**Q: What breaks first at 100,000 fans?**
The single Node process's connection limit — sockets, file descriptors and per-socket memory (roughly 10k–50k concurrent connections per process before pressure). Next is outbound bandwidth for fan-out, then a database connection storm on reconnect (thundering herd), then LLM cost/rate limits. The mitigations, in order: multiple instances behind a load balancer with Redis pub/sub (no sticky sessions needed), Redis/in-memory replay cache so replay never hammers the DB, per-socket backpressure and slow-consumer dropping, bounded queue concurrency for AI, and a deterministic mock fallback. The architecture here already has the first, second and fourth in place.

---

## Bonus features delivered

- Installable **PWA** with a service worker; the scorecard shell and last-known score work offline.
- **Wicket toasts** pushed over the socket.
- **Voice "Ask the match"** using the Web Speech API where supported.
- **AI innings summary** with three highlights when an innings ends (G2).

## UX & accessibility

Responsive mobile-first layout that expands to two columns on desktop; loading skeletons, empty states, error banners and toast feedback; `aria-live` scoreboard, chat and answer regions; labelled form controls, skip link, visible focus rings, keyboard-operable tabs and buttons, and `prefers-reduced-motion` support.
