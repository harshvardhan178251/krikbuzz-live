# Krikbuzz Live

A real-time cricket match centre built to stay open through an entire match: live scoreboard, ball-by-ball feed with context-aware AI commentary, a unified Cricket Intelligence Engine (win probability, momentum, critical moments, player impact, matchups, what-if), wagon wheel and pitch map, over predictions and leaderboard, fan chat with hybrid AI moderation, automatic highlights, and a tool-based "Ask the match" Match Analyst grounded strictly in stored data. A built-in simulator runs a complete demo match (`demo`) on a loop — innings break, target chase, result, then a new cycle forever.

**Current state:** live OpenRouter AI enabled (`llmMode: "live"`), **62 automated tests passing (+2 gated Postgres/Redis integration tests)**, **1,000-client fan-out at p99 67 ms** on loopback and **500 clients at p99 132 ms through a 40±20 ms one-way latency proxy**, chaos/provider-outage checks passing, production Docker/PostgreSQL/Redis deployment ready.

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
npm test          # 62 passing + 2 gated (Postgres/Redis) across 7 test suites
npm run build     # TypeScript compile -> apps/api/dist
npm run loadtest  # progressive fan-out + p50/p95/p99 (STAGES=50,100,500,1000,2000...)
npm run benchmark # loadtest + reproducible performance report with environment metadata
npm run chaos     # AI-outage degradation test (fallback commentary, moderation policies, outbox)
node scripts/latency-proxy.mjs   # optional 40±20 ms one-way WAN latency proxy on :4000
node --import tsx scripts/import-historical.mjs <licensed-deliveries.csv>
```

**Dev accounts** (dev only — admin seeding is disabled by default in production):

| Role | Email | Password |
|---|---|---|
| admin | `admin@krikbuzz.local` | `admin123` |
| fan | `fan1@krikbuzz.local` | `fan123` |

Copy `.env.example` to `.env` to customise the port, JWT secret, LLM provider, DB driver, moderation failure policy, or enable Redis. `.env` is gitignored — never commit API keys. The local `.env` is configured with **OpenRouter (live AI)** via `LLM_PROVIDER=openai-compatible`, `LLM_BASE_URL=https://openrouter.ai/api/v1` and `LLM_MODEL=openrouter/free`; confirm with `GET /api/config` → `"llmMode": "live"`. See `docs/AI_SETUP.md` for Groq/OpenRouter/Gemini setup and judge admin bootstrap.

**Further docs:** `DEPLOYMENT.md` (Docker, Postgres, TLS proxy, backups, env reference) · `SYSTEM_DESIGN.md` (design concepts, drawbacks and mitigations, capacity model, failure matrix) · `docs/AI_SETUP.md` (real LLM provider + judge admin bootstrap) · `docs/DATA_PROVIDERS.md` (demo vs licensed real-match data) · `apps/api/ml/README.md` (historical-data training & calibration) · `docs/PERFORMANCE_REPORT.md` (generated benchmark evidence).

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
  │  ├─ intelligence   once per ball: features, win prob,       │
  │  │                 momentum, impact, matchups, what-if     │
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
  │ outbox/summaries  │   │ LLM: OpenRouter live (env) or    │
  └───────────────────┘   │ grounded deterministic fallback  │
                          └──────────────────────────────────┘
```

**One process, one port:** no frontend build step, no CORS/proxy failure modes, and the WebSocket hot path is a synchronous in-process loop. `src/sql.ts` abstracts SQLite and PostgreSQL behind one async `QueryClient` (`?` → `$n` translation and transactional wrapper), so `DB_DRIVER=postgres` changes only configuration. `src/bus.ts` adds Redis pub/sub + capped Streams when `REDIS_URL` is set, with no changes to routes.

---

## HTTP contract

All responses are JSON. Protected routes use `Authorization: Bearer <token>`. For the WebSocket the client fetches a 60 s ticket from `POST /api/ws-ticket` and connects with `?ticket=`; `?token=` (JWT) and cookie remain accepted for contract compatibility.

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/api/health` | — | `{ "status": "ok" }` |
| POST | `/api/auth/signup` | — | `{email,password,name}` → `{token,user}` (role always `fan`) |
| POST | `/api/auth/login` | — | `{email,password}` → `{token,user}` |
| POST | `/api/auth/admin-bootstrap` | `ADMIN_BOOTSTRAP_TOKEN` | controlled one-time judge/admin account creation (404 when unset) |
| POST | `/api/ws-ticket` | fan/admin | short-lived 60 s WebSocket ticket (preferred over query JWT) |
| GET | `/api/auth/me` | fan/admin | current user |
| GET | `/api/matches` | — | all matches with live scoreboards |
| GET | `/api/matches/:id` | — | one match |
| GET | `/api/matches/:id/snapshot` | — | consistent match, leaderboard, prediction window and recent balls pinned to `asOfSeq` |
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
| GET | `/api/matches/:id/win-probability` | — | cached resource-based win probability + factors |
| GET | `/api/matches/:id/momentum` | — | rolling momentum score, label and sparkline series |
| GET | `/api/matches/:id/highlights` | — | automatic wickets, boundary streaks and milestones |
| GET | `/api/matches/:id/wagon-wheel` | — | batter shot coordinates |
| GET | `/api/matches/:id/pitch-map` | — | delivery landing coordinates |
| GET | `/api/matches/:id/intelligence` | — | unified engine snapshot (features, probability, momentum, impact, matchups) |
| GET | `/api/matches/:id/matchups` | — | batter vs bowler records with sample size |
| GET | `/api/matches/:id/player-impact` | — | context-aware player impact ranking |
| GET | `/api/matches/:id/critical-moments` | — | turning points by probability swing |
| POST | `/api/matches/:id/what-if` | — | `{runs,wickets,balls,label}` hypothetical scenario, explicitly labelled |
| GET | `/api/matches/:id/commentary/styles` | — | available commentary styles and languages |
| GET | `/api/matches/:id/commentary/:seq` | — | cached per-language commentary variants for a ball |
| GET | `/api/matches/:id/source` | — | provider status, source timestamp, last-updated, feed lag, duplicates/corrections count |
| GET | `/api/matches/:id/corrections` | — | audit of provider score revisions |
| GET | `/api/matches/:id/scorecard/full` | — | full batting/bowling cards, partnerships, fall of wickets, extras, over-by-over |
| POST | `/api/matches/:id/compare` | — | `{playerA,playerB}` phase splits, impact, expected contribution, head-to-head |
| GET/PUT | `/api/notifications[/preferences]` | fan/admin | alerts feed and user alert preferences |
| GET/POST/DELETE | `/api/follows` | fan/admin | follow teams, players or matches |
| GET | `/api/ml/status` | — | active win-probability model, training/evaluation status |
| GET | `/metrics` | — | Prometheus text counters and gauges |
| POST | `/api/matches/:id/simulate` | **admin** | force one ball; optional `{runs,batterRuns,wicket,wicketType,extra}` where extra is `wide\|noball\|bye\|legbye\|penalty\|overthrow` |
| GET | `/api/config` | — | demo id, LLM name and `llmMode`, `dataMode`, `winProbabilityModel`, commentary styles/languages, moderation policy, rate limits |
| GET | `/api/stats` | — | uptime, DB driver, Redis, simulator health/watchdog, sockets, AI queue, outbox, memory |
| WS | `/ws?matchId=<id>&since=<seq>&ticket=<60s-ticket>` | optional | server-push stream (`?token=` also accepted) |

### WebSocket message types

```jsonc
{"type":"ball","seq":17,...,"scoreboard":{...}}       // every delivery, increasing seq
{"type":"commentary","seq":17,"text":"FOUR! ..."}      // async, never blocks the ball
{"type":"replay_complete","since":12,"count":4,"lastSeq":16,"caughtUp":true}
{"type":"snapshot","asOfSeq":16,"match":{...},"leaderboard":[...],"you":{...}}
{"type":"chat", ...}  {"type":"leaderboard"}  {"type":"over_complete",...}
{"type":"prediction",...} {"type":"wicket",...}
{"type":"innings_end",...} {"type":"innings_break",...} {"type":"innings_start",...}
{"type":"match_end",...} {"type":"new_cycle",...} {"type":"innings_summary",...}
{"type":"intelligence",...} {"type":"win_probability",...} {"type":"momentum",...} {"type":"highlights",...}
{"type":"correction","seq":17,"before":{...},"after":{...},"explanation":"..."}
{"type":"notification","type":"wicket","title":"WICKET!","body":"..."}
```

---

## How the hard parts work

### 1. Reconnect replay (no missed ball, no reordering)

The client persists `lastSeq` in `localStorage`. On reconnect it opens `/ws?matchId=demo&since=<lastSeq>`. The server:

1. **Subscribes to the bus first** — the socket is registered *before* any replay read; live balls arriving during replay go into a per-socket buffer.
2. **Replays the complete range** in order. Redis Streams (capped, AOF-persisted) and the in-memory 5000-ball cache are fast paths used *only* when they cover the entire contiguous range from `since+1` to `latestSeq`; otherwise **SQL delivers every page until exhausted** (no 2000-ball truncation).
3. Sends **`replay_complete`** only after the full history, followed by a consistent **`snapshot`** pinned to `asOfSeq`.
4. **Flushes the buffered live events** in seq order, skipping any seq already replayed. Live events can never overtake older replay pages. The client dedups too, so at-least-once delivery is harmless.

Balls carry `runs_after / wickets_after / legal_after` written in the same transaction as the insert, so every replayed ball renders the exact historical scoreboard.

**Transactional outbox:** the ball event is inserted in the same transaction as the ball, flushed immediately, and retried every second by a safety-net timer. A crash between commit and publish cannot lose a notification.

### 2. Correct cricket scoring and match lifecycle

`runs = SUM(runs)`, `wickets = COUNT(is_wicket)`, `legal_balls = COUNT(is_legal)`, `overs = floor(legal/6) + "." + legal%6`, `run rate = runs / (legal/6)` — returning `0.00` until at least one legal ball exists (no divide-by-zero).

`src/cricket.ts` encodes the rules: wides/no-balls add runs without consuming a legal ball; byes and leg-byes are legal extras not charged to the bowler; penalty runs are not a delivery; overthrows credit the batter with the boundary while charging only those runs to the bowler; a run-out on a no-ball is a **team** wicket but **not** a bowler wicket; run-outs, retired outs and obstructing the field never count in bowler figures. Team wickets (`is_wicket`) and bowler-credited wickets (`bowler_wicket`) plus `bowler_runs` are stored on every ball.

Sequence numbers are allocated with an atomic `UPDATE matches SET ball_counter = ball_counter + 1 ... RETURNING ball_counter` inside the same transaction as the ball + outbox insert, with `UNIQUE(match_id, seq)` and retry on transient conflicts — safe for concurrent PostgreSQL writers.

**Lifecycle:** innings 1 ends at 10 wickets or the over limit (`INNINGS_BALLS`); the target is set and an innings break begins (`break_until` persisted, so restarts resume cleanly). Innings 2 ends on reaching the target, 10 wickets, or the over limit, producing a win, loss or **Match tied** result. After `MATCH_END_HOLD_MS`, a new demo cycle starts (incrementing `cycle`) while `seq` stays monotonic; all stats are cycle-scoped so replay and leaderboards remain consistent.

### 3. Stopping the AI from inventing stats

Four layers:

1. **Facts first:** deterministic SQL aggregations scoped to one innings produce `facts` (score, top scorers with runs and balls faced, bowler figures, extras, boundaries, last six balls, and an explicit `playerStats` map). The model never queries the database.
2. **Strict prompt:** answer only from FACTS; never invent, guess, estimate or calculate a number not in FACTS; if FACTS cannot answer, reply *"I don't have that data for this match."*
3. **Numeric post-check:** `guardAnswer()` rejects any number not literally present in the facts.
4. **Association check:** `verifyStructuredFacts()` verifies that numbers attributed to a named player in a clause belong to *that player's* SQL-derived metrics — "Kohli scored 42" is refused when 42 belongs to Rohit, even though 42 appears in the facts.

Commentary is generated from one ball plus match context only (never free-form stats) and passes the same guard. With a live provider configured (currently OpenRouter `openrouter/free`), the REST adapter uses `max_tokens=500` for reasoning models, retries once with jitter on HTTP 429, and falls back to a deterministic grounded provider on timeout, blank output or refusal — so the feed never waits and no endpoint 500s.

### 4. Predictions

`src/prediction.ts` is pure and unit-tested: with `L` legal balls, `activeOver = floor(L/6) + 1`; **the first delivery of an over (including a wide or no-ball) locks it**, so `openOver = activeOver + 1` once `deliveriesInActiveOver > 0`, otherwise `activeOver`. `insertPredictionAtomic()` performs the window check, duplicate check and insert inside **one database transaction**, so a prediction cannot race with the first delivery of the over; a `UNIQUE(match,cycle,user,innings,over)` constraint is the final backstop and 409 is returned for duplicates or locked overs. On the sixth legal ball, **all** runs in the over (including extras) are summed and picks are scored **10** (exact), **3** (adjacent bucket), **0** (otherwise). A `settlements` primary key `(match_id, cycle, innings, over)` makes scoring idempotent under retries or concurrent processes. The leaderboard is a SQL `SUM(points)` pushed to clients after settlement.

### 5. Chat

Bearer auth, Redis sliding-window rate limit of 5 messages per 10 s per user+match (429 on excess), and **hybrid moderation**: deterministic rules always run first, then the AI classifier; abuse returns **422** and is never stored or broadcast. Both failure modes are tested: `MODERATION_FAILURE_POLICY=rules-fallback` flags and allows rule-clean messages when the AI is down; `strict` fails closed with 503.

"Ask the match" has its own per-user/IP quota (`AI_ASK_RATE_LIMIT`, default 20/min, 429 on excess) to protect against LLM cost spikes.

### 6. AI commentary and summaries off the hot path

The ball is committed, published through the outbox and fanned out immediately. **One** commentary job is generated per ball per configured language/style (never once per fan), stored in `commentary_cache` (and `balls.commentary` for English), cached, and broadcast as `commentary` messages to everyone. A bounded work queue (depth 200, concurrency 2, 2 retries) calls the provider with ball data plus a structured match-state object (target, required runs/RR, balls/wickets left, win probability, momentum, phase) so the line explains the significance of the delivery. With no `LLM_KEY` the deterministic grounded mock runs; with a key any OpenAI-compatible REST endpoint (currently OpenRouter `openrouter/free`; also Groq, OpenRouter paid models or Gemini-compatible) is used, with graceful fallback on provider errors. At an innings end, an AI highlights summary is queued and published (G2).

### 7. Slow clients and reconnect storms

Each socket has a bounded outbound queue (64 messages) and a 1 MB `bufferedAmount` cap; consumers that fall behind are closed with code 1008 and counted in `/api/stats`. Heartbeats terminate dead sockets. On the client, reconnect backoff is randomized (0.7–1.3×) to prevent a thundering herd after a restart, and replay/cache + `/snapshot` keep reconnect load off the database.

---

### 8. Unified Cricket Intelligence Engine (computed once per ball)

`src/intelligence.ts` + `intelligenceService.ts` form one engine that extracts engineered features (`runs`, `wickets`, `balls_remaining`, `current/required RR`, recent 6/12-ball RR, partnership, pressure index) from **stored ball data only**, computes every signal **once per ball**, caches the unified snapshot and broadcasts it (`intelligence` plus lightweight `win_probability`, `momentum`, `highlights` events). No fan triggers an individual model call.

- **Win probability v2:** transparent `resource-logistic-v2` using engineered features; sums to 100 % with factors. If you supply a real historical CSV, `apps/api/ml/train_win_probability.py` trains and calibrates a logistic model on a chronological split (log loss, Brier score, calibration bins) and exports `ml/model.json`, which the engine loads and blends (60/40) as `trained-logistic-v1+blend`. No historical data is fabricated.
- **Momentum v2:** blends 6-ball, 12-ball and innings-long run rates with match situation and wickets, avoiding overreaction to one big over.
- **Critical moments:** turning points ranked by win-probability swing in stored deliveries.
- **Player impact / matchups:** context-aware impact score (phase-weighted runs, strike rate, wickets, economy, dots) and batter-vs-bowler records with sample size.
- **What-if simulator:** fan scenarios (`POST /what-if`) recalculate projected outcome and are explicitly labelled `[Model-based scenario]`.
- **Wagon wheel & pitch map:** interactive SVG from per-delivery coordinates stored on the ball row (simulated in demo mode, replaceable with licensed tracking data).

### 9. Tool-based Match Analyst

`src/analystTools.ts` routes questions to SQL/intelligence tools (`sql_player_aggregation`, `team_stats`, `sql_bowler_stats`, `ml_inference`, `scenario_model`, `momentum_analysis`, `statistical_explanation`, `player_impact`, `batter_bowler_matchup`, `scorecard`) and returns `{tool, answer, hypothetical}`. The live LLM receives the verified tool answer as grounding and must not contradict it; if unavailable, blank or over-refusing, the grounded tool answer is returned directly. Hypothetical answers are labelled as model-based, and unanswerable questions still return *"I don't have that data for this match."*

### 10. Multilingual, style-aware commentary

One bounded job per ball **per configured language/style**, cached in `commentary_cache` and broadcast — never one LLM call per fan. Set `COMMENTARY_STYLE=professional|analytical|energetic` and `COMMENTARY_LANGS=en,hi,te`; each variant passes the numeric guard or falls back to a context-aware template in that language.

### 11. Real provider adapter and two explicit data modes

`GET /api/config` → `dataMode: "demo" | "external"`, `provider`.

- **Demo mode:** built-in simulator generates complete matches **and simulated wagon-wheel/pitch-map coordinates**, clearly labelled `"Simulated demo coordinates"` in the UI.
- **External mode:** `DATA_MODE=external`, `DATA_PROVIDER_URL=https://api.sportmonks.com/v3/cricket`, `SPORTMONKS_API_KEY` — `src/providers/sportmonks.ts` implements the **Sportmonks Cricket API v3** adapter (`mapSportmonksMatch`, `mapSportmonksDelivery`). `src/providerService.ts` provides **external match-ID ↔ internal-ID mapping**, **delivery-ID → seq mapping**, **duplicate-delivery detection** by payload fingerprint, **provider correction handling** (revises the existing ball in place, recomputes subsequent running totals, audits the change and emits a `correction` event — no extra seq), **delayed-feed & outage handling** (status `ok`/`degraded`/`outage`, feed lag, last error, no fabricated balls), and **source timestamp & last-updated** indicators at `/api/matches/:id/source`. See `docs/DATA_PROVIDERS.md` for licensing and coordinate caveats.

### 12. Historical ML training and validation

`apps/api/ml/train_win_probability.py` and `evaluate_baseline.py` train on **licensed historical ball-by-ball CSV** (no synthetic training data), split chronologically by `match_id` to prevent future leakage, and report **Brier score, log loss, accuracy and calibration bins**, comparing the trained model against the `resource-logistic-v2` baseline. `/api/ml/status` reports the active model and evaluation JSON. `scripts/import-historical.mjs` imports historical CSV to populate `historical_matchups`, which are merged into batter-vs-bowler records and explicitly labelled `historical` vs `current_match`.

### 13. Advanced live alerts and personalisation

`src/notifications.ts` generates alerts from wickets, 50/100 milestones, end of overs, final-over situations, major win-probability swings and match results. Users set alert preferences (`GET/PUT /api/notifications/preferences`) and follow teams/players (`GET/POST/DELETE /api/follows`) — persisted in SQLite/Postgres.

### 14. Advanced scorecard, turning-point timeline and player comparison

`GET /api/matches/:id/scorecard/full` returns batting/bowling cards, phase splits, fall of wickets, partnerships, extras breakdown and over-by-over analysis. `GET /api/matches/:id/critical-moments` returns explainable turning points with before/after win probability and the match-situation factors behind the swing. `POST /api/matches/:id/compare` compares two players' impact, strike rate, economy, expected-vs-actual contribution, recent form and head-to-head record.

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

`npm test` runs **62 passing tests + 2 gated integration tests** across 7 suites with Node's built-in test runner (all test files pin `LLM_KEY=''` so the suite is deterministic and offline even when `.env` has a live key):

- **Unit:** bucket boundaries, 10/3/0 scoring, first-delivery prediction locking, legal-ball overs and run rate, zero-legal-ball run rate, numeric guardrail, player–stat association guard, rule-based moderation, commentary grounding, chat rate limiter.
- **Contract:** health, signup/login/roles, admin-only simulate, sequenced balls and `since` replay, WebSocket replay order + live delivery, **50 clients receive one ball in <1 s**, prediction lock (including a wide), duplicate prevention and exact scoring, idempotent settlement, snapshot/pagination, outbox drained, chat 429/422/realtime, grounded Ask + refusal, static PWA served.
- **Cricket edge cases (`cricket.test.mjs`):** first-ball wide and no-ball, 6 legal + 2 wides, run out on a no-ball, boundary + overthrow, byes/leg-byes/penalty/retired-out, team vs bowler wickets, 10-wicket and over-limit innings endings, innings break/target/win/tie/new cycle, concurrent prediction submissions and prediction-vs-delivery race, **>2000-ball replay ordering**, AI provider outage fallback, both moderation failure policies, Ask quota.
- **Analytics (`analytics.test.mjs`):** win probability bounds and situation sensitivity, momentum and highlights, cached once-per-ball WS events, grounded analyst answers, context-aware chase commentary, wagon-wheel/pitch-map coordinates, Prometheus `/metrics`.
- **Intelligence (`intelligence.test.mjs`):** engineered features, momentum v2 stability, critical moments, player impact, matchups, hypothetical what-if, structured analyst tools, unified endpoints, cached en/hi/te commentary variants, short-lived WebSocket tickets.
- **Provider (`provider.test.mjs`):** Sportmonks mapping, external ID mapping, duplicate-delivery detection, score correction with running-total recomputation, outage status, source timestamps, delayed-feed lag, recovery without fabricated balls.
- **Advanced (`advanced.test.mjs`):** phase splits, expected-vs-actual contribution, explainable turning points, historical CSV import, full scorecard, player comparison, notification preferences/alerts, follows, **Match Analyst evaluation dataset (11/11 factual, 2/2 unsupported refused)**, ML status.
- **Production (`production.test.mjs`):** outbox/seq recovery, **200-client reconnect storm** with ordered duplicate-free replay; PostgreSQL (`DATABASE_URL_TEST`) and two-instance Redis Pub/Sub (`REDIS_URL_TEST`) integration tests are gated on infrastructure availability.

`npm run loadtest` ramps progressive stages (`STAGES=50,100,500,1000,2000...`) and reports p50/p95/p99 delivery latency, throughput and server memory. Local loopback measurements (see `docs/PERFORMANCE_REPORT.md`): **1,000 clients → p99 67 ms, 0 slow clients closed, RSS 144 MiB**. `npm run benchmark` regenerates the report with OS/Node/network metadata; run `BASE_URL=https://<your-host> STAGES=50,100,500,1000 npm run benchmark` against the deployed link. `npm run chaos` verifies graceful degradation when the LLM is unreachable (ball delivery, fallback commentary, both moderation policies, grounded Ask, outbox drained). **Realistic-latency test:** `node scripts/latency-proxy.mjs` introduces configurable one-way TCP latency + per-connection jitter; `BASE_URL=http://127.0.0.1:4000 STAGES=50,100,500 npm run loadtest` measured **500 clients at p99 132 ms** through a 40±20 ms one-way proxy. **The 100,000-fan figure is an architectural capacity target, not a measured benchmark.**

---

## What has been built (complete record)

| Area | Delivered |
|---|---|
| Contract & auth | `/api/health`, signup/login (`bcrypt`, JWT), server-enforced `fan`/`admin`, admin-only `/simulate`, controlled `ADMIN_BOOTSTRAP_TOKEN` bootstrap, IP signup limit, 60 s WebSocket tickets |
| Live feed & scoring | Sequenced balls with `UPDATE ... RETURNING` atomic seq, per-ball running totals, legal-ball overs, run rate safe at zero legal balls, complete extras model (wide, no-ball, bye, leg-bye, penalty, overthrow), team vs bowler wickets, run-out on no-ball, retired out, full innings break/target/result/new-cycle lifecycle |
| Realtime | Subscribe-before-replay, buffered live events, complete replay from Redis Streams → 5000-ball cache → paginated SQL before `replay_complete`, `asOfSeq` snapshot, transactional outbox, bounded per-socket queues, slow-client eviction, jittered client reconnect |
| Predictions & chat | First-delivery (incl. extras) over locking, atomic lock+insert transaction, one pick per fan per over, 10/3/0 scoring, idempotent `settlements` PK, live leaderboard; chat rate limit 5/10 s, hybrid rules+AI moderation (422), `rules-fallback`/`strict` (503) policies |
| AI | Live OpenRouter REST adapter (`openrouter/free`) + grounded deterministic fallback, numeric + player–stat association guardrails, tool-based Match Analyst with hypothetical labelling, context-aware multilingual/styled commentary cached once per ball per language, Ask quota, innings summaries |
| Intelligence engine | Feature engineering, resource-logistic-v2 win probability (+ optional trained model), momentum v2, critical moments, context-aware player impact, batter-vs-bowler matchups, what-if simulator, automatic highlights, wagon wheel, pitch map |
| Data & training | SQLite WAL local / PostgreSQL production behind one `QueryClient`, live migration helper, optional Redis pub/sub+Streams, **Sportmonks v3 provider adapter** with ID mapping, duplicates, corrections, outage/delay handling and source timestamps, historical CSV import, Python training + baseline comparison (chronological split, log loss, Brier, calibration) |
| Intelligence extras | Phase-wise splits, expected-vs-actual contribution, pressure index, explainable turning points, historical matchups, full scorecard, player comparison centre, what-if simulator, alerts + user preferences + follows |
| Deployment & ops | Multi-stage Dockerfile, Compose stack (API + Postgres + Redis), security headers/CSP, TLS reverse-proxy guide, backups/rollback, Prometheus `/metrics`, `/api/stats` diagnostics, simulator lease/watchdog/restart recovery, `npm run chaos`, latency-proxy load testing |
| Quality | Mobile-first accessible PWA (offline scorecard, loading/empty/error states, stale-data banner, voice Ask), **62 passing tests + 2 gated integration tests across 7 suites**, 200-client reconnect storm, progressive load testing to 1,000+ clients, analyst evaluation dataset, reproducible benchmark report |

## Honest self-audit (what is real vs. what needs external credentials/data)

| Item | Problem relevance | Implemented in app? | Accuracy / data source | Test | Demonstration |
|---|---|---|---|---|---|
| Contract, auth, roles, WS replay | Core | Yes | Stored ball/seq data | Contract suite | `npm test`, live demo |
| Cricket scoring & lifecycle | Core | Yes | `src/cricket.ts` rules, cycle-scoped DB | 12 cricket tests | `/api/matches/demo/scorecard/full` |
| Unified Intelligence Engine v2 | High | Yes | Stored deliveries only | Intelligence + analytics suites | Insights tab, `/api/matches/demo/intelligence` |
| Tool-based Match Analyst + guardrails | High | Yes (live OpenRouter) | SQL-derived facts + tools | 11/11 factual, 2/2 unsupported refused | Ask tab, `/api/matches/demo/ask` |
| Multilingual styled commentary | Medium | Yes (en/hi/te cached) | Ball + structured match state | `intelligence.test.mjs` | `/api/matches/demo/commentary/styles` |
| Sportmonks external adapter | High | Yes (adapter + service) | Needs `SPORTMONKS_API_KEY` for real feed; tested against mock Sportmonks HTTP server | `provider.test.mjs` | `DATA_MODE=external`, `/api/matches/demo/source` |
| Historical ML training & validation | High | Pipeline implemented | **No historical dataset bundled** — train on licensed CSV; baseline `resource-logistic-v2` active until `model.json` supplied | `apps/api/ml/` scripts + `/api/ml/status` | `python apps/api/ml/evaluate_baseline.py --csv <licensed.csv>` |
| Wagon wheel / pitch map | Medium | Yes | **Simulated in demo mode**, explicitly labelled; replace with licensed tracking data | `analytics.test.mjs` | Insights tab |
| PostgreSQL & two-instance Redis | High | Code + gated tests ready | Needs `DATABASE_URL_TEST` / `REDIS_URL_TEST` infrastructure | `production.test.mjs` (gated) | `docker compose --profile postgres up -d` + `REDIS_URL` |
| 100,000-fan capacity | Architecture | Mitigations implemented | **Model, not measured**; measured up to 1,000 clients + latency proxy | `npm run loadtest`, `npm run benchmark` | `docs/PERFORMANCE_REPORT.md` |

**Honest gaps:** no licensed cricket API key or historical dataset is bundled (both require your credentials/data), and PostgreSQL + two-instance Redis tests are gated on infrastructure not present in this local environment. Everything else is implemented, tested and demonstrable now.

## Walkthrough answers

**Q: How does a reconnecting fan get missed balls?**
The client stores its last `seq` and reconnects with `?since=<seq>`. The server subscribes to the bus *before* taking the replay snapshot and buffers live balls received during replay. It replays `seq > since` in ascending order from Redis Streams → cache → SQL, sends `replay_complete`, then flushes the buffered balls while skipping anything already replayed. Both sides dedup by `seq`. No gap, no reorder, no double.

**Q: How do you stop the AI inventing stats?**
The model only receives SQL-derived facts for one innings plus verified tool answers, with a strict "use only these facts / refuse otherwise" prompt. A numeric post-check rejects any number not in the facts, and a clause-level association check verifies that a number attributed to a player belongs to that player's metrics. Hypothetical what-if answers are explicitly labelled model-based. Commentary is restricted to one ball plus a structured match-state object, generated once per ball per language in a worker so it cannot delay the live feed.

**Q: What breaks first at 100,000 fans?**
Per-process connection/FD/memory limits (~10k–50k sockets per Node instance, ~5 GB of socket state at 100k), before the database or the LLM. Then outbound bandwidth for fan-out, then reconnect storms and LLM rate limits. That is a **capacity model**, not a measured 100k-fan run. Every mitigation is implemented here: multiple stateless instances behind a load balancer with Redis pub/sub + Streams, replay cache and `/snapshot`, bounded queues with slow-client dropping, randomized client backoff, idempotent settlements, leader leases with fencing, and a deterministic AI fallback. Postgres handles the production write load. See `SYSTEM_DESIGN.md` for the model and `docs/PERFORMANCE_REPORT.md` for measured evidence.

---

## Before judging

1. **Real AI is active locally:** `GET /api/config` reports `"llm": "openai-compatible", "llmMode": "live"` via gitignored `.env` using OpenRouter `openrouter/free`. For a fresh deployment set `LLM_PROVIDER=openai-compatible`, `LLM_KEY`, `LLM_BASE_URL` and `LLM_MODEL` (see `docs/AI_SETUP.md`). Without a key the app reports `"mock"`; on rate limits/timeouts it falls back to grounded deterministic answers. Rotate any key shared in chat before publishing a repo.
2. **Admin access for judges:** set `ADMIN_BOOTSTRAP_TOKEN=<secret>` on the host and call `POST /api/auth/admin-bootstrap` once to issue a controlled admin token. There is no public admin registration endpoint.
3. **Hosted performance evidence:** run `BASE_URL=https://<your-host> STAGES=50,100,500,1000 npm run benchmark` and include the generated `docs/PERFORMANCE_REPORT.md`.
4. **Honest data labelling:** `/api/config` reports `dataMode: "demo"` (simulated deliveries and coordinates) and `winProbabilityModel`. For real matches configure `DATA_MODE=external` with a licensed provider (`docs/DATA_PROVIDERS.md`); supply historical CSV to `apps/api/ml/train_win_probability.py` to replace the heuristic with a calibrated trained model.

## Bonus features

- Installable **PWA** with service worker; the scorecard shell and last-known score work offline.
- **Wicket toasts** pushed over the socket.
- **Voice "Ask the match"** via the Web Speech API where supported.
- **AI innings summary** with three highlights when an innings ends (G2).
- **Win probability, momentum tracker, automatic highlights and Insights tab** (computed once per ball and broadcast).
- **Interactive wagon wheel and bowling pitch map** from stored delivery coordinates.
- **Prometheus `/metrics`** endpoint for monitoring, **multilingual (en/hi/te) & stylistic commentary**, **what-if simulator**, **critical moments**, **player impact**, **batter-vs-bowler matchups**, and short-lived WebSocket tickets.

## UX & accessibility

Responsive mobile-first layout that expands to two columns on desktop; loading skeletons, empty states, error banners, stale-data banner, offline indicator and toast feedback; `aria-live` scoreboard, chat and answer regions; labelled form controls, skip link, visible focus rings, keyboard-operable tabs and buttons, and `prefers-reduced-motion` support.
