# System design: concepts, drawbacks, and how we solve them

## 1. Constraints and the SLA we designed for

| Requirement | Target | How it is enforced |
|---|---|---|
| Live ball to every fan | < 1 s for 50–1,000 clients | In-process bus publish in the same tick; measured p99 **67 ms at 1,000 clients**, 0 slow-client evictions (local loopback; see `docs/PERFORMANCE_REPORT.md`) |
| No missed ball on reconnect | 100 % replay, ordered | `since` checkpoint + subscribe-before-replay + Redis Stream/cache/SQL replay + seq dedup |
| Correct scorecard | exact to the ball | Atomic seq + per-ball running totals stored with separate batter/extra/legal/wicket fields |
| AI must not block feed | 0 ms on hot path | Transactional outbox publish, then bounded async work queue for commentary |
| AI must not invent stats | hard guardrail | SQL facts + verified analyst tools + strict prompt + numeric post-check + player–stat association check + refusal; hypotheticals labelled model-based |
| Unified intelligence | computed once per ball | Engineered features → win probability v2, momentum v2, critical moments, player impact, matchups, what-if; cached and broadcast, never per-fan inference |
| Always-on demo | ≥1 ball / 3 s forever | Fenced Redis leader lease, watchdog, persistent state restoration, auto-restart |

## 2. Architecture and one-ball data flow

```
simulator /admin simulate
        │
        ▼
withTransaction ──► seq = matches.ball_counter + 1
 (BEGIN IMMEDIATE  │ INSERT balls (runs_after, wickets_after, legal_after, batter/extra splits)
  or Postgres BEGIN) INSERT outbox(type='ball', payload=ball)
   COMMIT ►────────► flushOutbox() ──► local fan-out ──► every /ws socket (bounded queue)
        │                              ├──────────────► Redis channel ──► other instances
        │                              └──────────────► Redis Stream (durable replay)
        └──────────► enqueueCommentary() ──► LLM worker ──► UPDATE commentary ──► commentary event
```

Predictions are settled in the same tick as the sixth legal ball; settlements publish `over_complete` and `leaderboard` events. Chat takes a separate path: rate limit → moderation → insert → fan-out.

## 3. Concepts used, drawbacks, and mitigations

| # | Concept | Where it appears | Drawback if used naively | How this system solves it |
|---|---|---|---|---|
| 1 | **Sequenced event log** | `balls.seq`, per-match counter in one transaction | Gaps/duplicates under concurrent writers break replay | Transactional seq allocation with ball + outbox insert; `UNIQUE(match_id, seq)` is the backstop; SQLite/Postgres dual driver |
| 2 | **Transactional outbox** | `outbox` table, `flushOutbox()` | Publish after commit can be lost on crash → fans never see the ball | Event committed with the ball; immediate flush + 1 s retry timer; at-least-once is safe because clients dedup by seq |
| 3 | **Idempotent replay** | `?since=`, `replay_complete`, client `lastSeq` | A retried event can render twice | Every ball carries an increasing integer seq; both server and client drop `seq <= lastSeen` |
| 4 | **Subscribe-before-replay** | `ws.ts` registration order | A ball landing between the snapshot query and "going live" is lost | Register listener first, buffer live events, replay, send boundary marker, flush buffer |
| 5 | **Pub/sub + Streams fan-out** | `bus.ts`, Redis channel + capped Stream per match | Pub/Sub drops messages for disconnected subscribers; single node dies at ~10k–50k sockets | Each instance publishes once to its local clients and to a capped AOF Redis Stream; replay reads Stream → 5000-ball cache → paginated SQL; no session affinity |
| 6 | **Load balancing + stateless sessions** | shared Postgres/Redis, no in-memory session state | Sticky sessions pin fans to a dying node | All replay state is external; any instance can serve any reconnect |
| 7 | **Sliding-window rate limit** | Redis sorted sets in `ratelimit.ts` | Fixed windows allow a burst across the boundary; local limits diverge across instances | Redis-backed sliding window shared by all instances; in-process fallback for single node; separate POST-per-IP cap |
| 8 | **Bulkhead / bounded queue** | `jobs.ts` concurrency 2, max depth 200, retries | A slow LLM would stall ball delivery or exhaust memory | Commentary is isolated from the hot path with a bounded queue and a deterministic fallback |
| 9 | **Circuit breaker (degraded mode)** | LLM mock fallback + `MODERATION_FAILURE_POLICY` | Third-party outage takes down chat or commentary | Commentary falls back to a local generator; moderation runs rules first, then `rules-fallback` (flag) or `strict` (503) |
| 10 | **Guardrails / grounded generation** | SQL `facts`, `playerStats`, `guardAnswer`, `verifyStructuredFacts` | LLM invents numbers or attaches a real stat to the wrong player | Model sees only innings-scoped SQL facts; numeric + player–stat association checks refuse unsupported claims |
| 11 | **Leader leases + fencing** | Redis Lua lease `krikbuzz:sim-leader`, monotonic token | Two instances both simulate after a crash or expired lock | Only the holder of the current fencing token may bowl; verified each tick, atomically released on shutdown |
| 12 | **Backpressure / slow consumers** | Bounded per-socket queue (64), 1 MB `bufferedAmount`, heartbeat | One stalled socket blocks fan-out or accumulates unbounded memory | Over-limit consumers are closed with code 1008 and counted in `/api/stats`; dead connections are terminated after a missed pong |
| 13 | **Thundering herd protection** | Replay cache, `/snapshot`, pagination, randomized backoff | 100k reconnects stampede the database | Stream/cache serve replay without SQL; initial load is one snapshot call; client reconnect delay is jittered 0.7–1.3× |
| 14 | **Read-your-writes scoreboard** | `runs_after` stored per ball | Recomputing by scan gives different answers to different clients | Each ball snapshot is stored atomically, so replay and live agree exactly |
| 15 | **Least privilege / auth** | JWT, `requireAdmin`, optional seeded admin | Self-assigned admin or guessable public credentials | Signup always creates `fan`; admin is disabled by default in production; bcrypt hash never leaves the server |
| 16 | **Defence in depth** | CSP, body cap, POST limit, hybrid moderation, WS payload cap | A single unchecked input path compromises the app | Independent controls at transport, HTTP, domain and AI layers |

## 4. Capacity model: what actually breaks first at 100,000 fans

Assume ~2 KB per ball frame, one ball every 3 s, and ~50 KB of kernel + heap state per open socket.

- **Connections:** 100k × ~50 KB ≈ 5 GB just for socket state, plus file descriptors. A single Node process becomes unstable around 10k–50k connections. → **Fix:** 20+ instances behind an L4 balancer, no sticky sessions.
- **Fan-out bandwidth:** 100k × 2 KB / 3 s ≈ 67 MB/s egress. This is the first *network* ceiling, not CPU. → **Fix:** regional instances, CDN/edge termination, and drop/limit consumers that cannot keep up.
- **Reconnect storm:** 10 % of 100k reconnecting at once = 10k replay range scans. → **Fix:** Redis Stream + per-instance 5000-ball cache, `/snapshot` initial load, indexed `(match_id, seq)` queries, capped replay with pagination, and jittered reconnect backoff in the client.
- **AI cost:** 1 commentary + moderation per ball/event is fine at 3 s, but 100k Ask requests/min is not. → **Fix:** POST-only per-IP limit, bounded queue (depth 200), rules-first moderation, cached answers for repeated questions, mock fallback.
- **Database writes:** one insert per ball is trivially cheap; the writer is never the bottleneck. → **Fix:** PostgreSQL with a bounded pool (and optional PgBouncer / read replicas); SQLite WAL remains the single-node local default.

**First thing to break:** per-process connection/FD/memory limits — before the database and before the LLM.

## 5. Consistency model

- **Scoreboard:** strongly consistent within a ball — the snapshot is written in the same transaction as the event that carries it.
- **Fan-out:** eventually consistent, strictly ordered per match. A fan may be milliseconds behind another fan, but never sees a later ball before an earlier one.
- **Leaderboard:** eventually consistent; settled after the over completes, then pushed to all clients.
- **AI commentary:** eventually consistent and explicitly separated from the live feed; a missing commentary line never means a missing ball.

This is a deliberate CQRS-ish split: the write model is the ball/outbox tables; the read model is the per-ball snapshot plus cached leaderboard.

## 6. Failure matrix

| Failure | Effect | Recovery |
|---|---|---|
| Process crash after ball commit, before publish | Local fans miss one ball; outbox row stays unpublished | Retry timer publishes it; reconnect replay also fills the gap |
| Redis down | Loses cross-instance fan-out, Streams and shared limits | Bus degrades to in-process fan-out + 5000-ball cache; rate limiter falls back locally; replay uses SQL; simulator still runs |
| LLM timeout | No instant commentary; moderation degraded | Bounded queue retries then deterministic mock line; moderation uses rules first and applies `MODERATION_FAILURE_POLICY` |
| Client offline | UI shows last known score from localStorage | PWA service worker serves shell; WS reconnects with jittered backoff and `since` replay |
| Stale client checkpoint | Could skip all future balls | Server clamps `since` to the current last seq |
| Duplicate delivery | Extra render | seq dedup on client and server |
| Two simulators / expired lease | Duplicate balls or double scoring | Fenced Lua leader lease + per-tick token check; `settlements` PK blocks duplicate points |
| Slow consumer | Unbounded server memory | Bounded queue + `bufferedAmount` cap → close 1008, counted in `/api/stats` |
| Innings ends repeatedly | Spam of `innings_end` events | Persisted `innings_summaries` marker; innings advances once |

## 7. Tradeoffs we consciously accepted

- **SQLite locally, Postgres in production:** SQLite gives zero-infrastructure local startup while Postgres removes the single-writer ceiling under production load. Both share one portable BIGINT schema behind `sql.ts`; the cost is maintaining two SQL dialects (small, contained to one file).
- **Vanilla PWA over Next.js:** no build step, one origin, tiny attack surface. Costs: no SSR/SEO, which is irrelevant for an authenticated live match centre.
- **Mock LLM by default:** fully functional with no key and no cost. Costs: less varied commentary until a real provider is configured.
- **At-least-once events:** simpler and robust; requires idempotent consumers, which seq dedup already provides.
- **Global POST rate limit by IP:** protects expensive endpoints but can penalise NAT-heavy crowds; tune `API_RATE_LIMIT` or move the limit to the edge.

## 7b. Hackathon hardening upgrades (14-point checklist)

| # | Improvement | Implementation |
|---|---|---|
| 1 | Lock on first delivery, not first legal ball | `predictionWindow(legalBalls, deliveriesInActiveOver)` + `getDeliveryCountInOver()` in `db.ts`; a wide/no-ball flips `locked` and advances `openOver`. Unit + contract tests cover a wide as the first ball. |
| 2 | Validate player–stat associations | SQL builds `playerStats` (`{name, metric, value}`); `verifyStructuredFacts()` checks clause-level player↔number associations in addition to the global numeric guard, so "Kohli scored 42" is refused when 42 belongs to another player. |
| 3 | Postgres in production, SQLite locally | `sql.ts` provides one async `QueryClient` over `node:sqlite` and `pg` with `?`→`$n` translation and `withTransaction()`. One portable BIGINT schema; `DB_DRIVER=postgres` in `docker-compose.prod.yml`. |
| 4 | Durable fan-out for disconnected subscribers | Redis Streams (`XADD` with `seq`-derived IDs, `MAXLEN ~10000`, AOF) + bounded in-memory replay cache + SQL ball history. WS replay order: Stream → cache → paginated SQL. |
| 5 | Reconnect storm protection | Replay cache + `/snapshot` one-call initial state + `limit` pagination on `/balls` + randomized client backoff (0.7–1.3×) + capped 2000-ball replay batches with client pagination catch-up. |
| 6 | Slow-client handling | Per-socket bounded outbound queue (64), `bufferedAmount` cap (1 MB), close code 1008 for slow consumers, ping/pong heartbeat, and `slowClientsClosed` metric in `/api/stats`. |
| 7 | Idempotent over settlement | `settlements` table with `PRIMARY KEY(match_id, innings, over)` inserted inside the settlement transaction; `ON CONFLICT DO NOTHING` makes duplicate calls a no-op. |
| 8 | Leader leases + fencing | Redis Lua compare-and-renew lease with monotonic fencing token (`INCR krikbuzz:sim-epoch`); each tick verifies the lease still belongs to this token before bowling; atomic release on shutdown. |
| 9 | Hybrid moderation + failure policy | Rule-based regex always runs first, then AI classifier. `MODERATION_FAILURE_POLICY=rules-fallback` (flag & allow) or `strict` (503 fail-closed). |
| 10 | Resilient commentary | Bounded queue (depth 200, concurrency 2, 2 retries) + deterministic mock fallback; zero LLM calls on the ball hot path. |
| 11 | Explicit run distinctions | `runs`, `batter_runs`, `extra_runs`, `extra_type`, `is_legal`, `is_delivery`, `is_wicket`, `wicket_type`, `bowler_wicket`, `bowler_runs`, `shot_x/y`, `pitch_x/y` are separate persisted fields; tests verify extras never inflate legal balls or batter runs. |
| 12 | No public admin in prod | `ADMIN_SEED_ENABLED=false` by default in production; fail-fast on default `JWT_SECRET`/`ADMIN_PASSWORD`; admin password hashed with bcrypt. |
| 13 | Progressive load testing | `npm run loadtest` ramps `STAGES=50,100,200` and reports p50/p95/p99, wall time, throughput and server heap/RSS from `/api/stats`. |
| 14 | Restart recovery | Persistent seq/innings state, startup restoration log, watchdog on stalled ticks, `/api/stats` simulator health, Docker healthcheck + `restart: unless-stopped`. |

## 7c. Judge-review fixes (P0/P1)

| Priority | Issue | Resolution |
|---|---|---|
| P0 | Never-ending innings / no match result | `src/cricket.ts` + `simulatorTick()`: 10-wicket and over-limit endings, persisted `break_until`, innings break, `target`, win/loss/**Match tied**, result hold, then a new `cycle` with monotonic `seq` and cycle-scoped stats |
| P0 | Prediction submission race | `insertPredictionAtomic()` does window validation + duplicate check + insert in **one transaction**; DB unique constraint backstop |
| P0 | Replay pagination ordering | Server delivers the **complete** replay (fast paths only when contiguous to `latestSeq`, else SQL paged to exhaustion) before `replay_complete` and before flushing buffered live events; client no longer paginates after `replay_complete` |
| P0 | PostgreSQL sequence allocation | `UPDATE matches SET ball_counter = ball_counter + 1 ... RETURNING ball_counter` inside the transaction, with retry on unique/deadlock/serialization conflicts |
| P0 | Mock AI in deployment | `llmMode()` in `/api/config` distinguishes `live` vs `mock`; real provider setup documented in `docs/AI_SETUP.md`; mock retained only as fallback |
| P1 | Cache treated as durable | SQL is the source of truth; Stream/cache are validated for contiguity and gaps are filled from SQL |
| P1 | Zero-legal-ball run rate | Explicit `legal > 0` guard returns `'0.00'` |
| P1 | Inconsistent snapshot | `getSnapshot()` pins all reads to an `asOfSeq` watermark returned in both HTTP and WS snapshots |
| P1 | Moderation provider outage | Both `rules-fallback` (flag & allow) and `strict` (503) modes implemented and covered by `cricket.test.mjs` |
| P1 | Unprotected Ask endpoint | Per-user/IP `AI_ASK_RATE_LIMIT` (default 20/min) plus POST-per-IP cap |
| P1 | Cricket scoring correctness | `classifyDelivery()` handles wide, no-ball, bye, leg-bye, penalty, overthrow, run-out on no-ball, retired out; separate team vs bowler wickets and bowler runs; 12 dedicated cricket tests |
| Risk | Judge admin access | `ADMIN_BOOTSTRAP_TOKEN` + `POST /api/auth/admin-bootstrap` gives controlled admin credentials; no public admin signup |
| Risk | Performance claims | `npm run benchmark` writes environment-labelled local or hosted evidence; 100k-fan figure explicitly marked as an architectural target |

## 7d. Differentiators added (analytics, visuals, observability)

| Feature | Design | Honest caveat |
|---|---|---|
| Win probability | `resource-logistic-v2`: engineered features (recent 6/12 RR, partnership, pressure, wickets/balls left) blended with optional `apps/api/ml/model.json`; computed **once per ball**, cached and broadcast | Transparent heuristic by default, **not** a trained model on fabricated historical data; real training pipeline in `apps/api/ml/` |
| Momentum | Rolling 12-delivery RR vs innings baseline + boundaries, dots and wickets; -100…+100 score and sparkline series | Descriptive, not predictive |
| Match Analyst | SQL-derived `derived` metrics (strike rate, economy, required RR, win probability, momentum, two-wicket what-if) added to grounded facts; numeric + association guardrails still enforced | What-if is a deterministic recomputation from current stored state |
| Context-aware commentary | One commentary job per ball with ball data + match context; cached in `balls.commentary` and broadcast once to every fan | Never one LLM call per fan |
| Automatic highlights | Event-derived wickets, boundary streaks, milestones and momentum swings | Stored events only |
| Wagon wheel & pitch map | Per-delivery `shot_x/shot_y` and `pitch_x/pitch_y` stored on the ball row and rendered as SVG | Simulated coordinates for the demo feed, not real ball-tracking data |
| Prometheus `/metrics` | Counter + gauge exposition with queue depth, slow clients, outbox backlog, analytics watermark, memory | Lightweight built-in instrumentation; swap in OpenTelemetry + Grafana for multi-service production |

## 7e. Intelligence engine & realism upgrades

| Upgrade | Implementation | Honest caveat |
|---|---|---|
| Win probability v2 | Engineered features (`recent6/12 RR`, partnership, pressure index, wickets/balls remaining) blended with an optional trained model loaded from `apps/api/ml/model.json` | Still heuristic by default; `apps/api/ml/train_win_probability.py` trains/calibrates on a real historical CSV with chronological split, log loss, Brier score and calibration bins — no synthetic training data |
| Momentum v2 | Weighted 6-ball / 12-ball / innings baseline plus match situation and wickets | Descriptive, not predictive |
| Tool-based Match Analyst | `analystTools.ts` SQL/model tools provide verified answers; LLM must not contradict them; deterministic fallback when provider fails | Hypothetical answers are labelled `[Model-based scenario]` |
| Multilingual / styled commentary | `commentary_cache(match,seq,lang,style)`; one generation per ball per language, cached and broadcast; en/hi/te + professional/analytical/energetic | Fallback templates are deterministic but context-aware |
| Critical moments, impact, matchups, what-if | `intelligence.ts`: probability-swing turning points, phase-weighted impact score, batter-vs-bowler sample sizes, hypothetical scenario recalculation | What-if is deterministic model-based, not a fact |
| Two data modes | `dataMode()` in `dataProvider.ts` (`demo` / `external`); in external mode a failed provider tick is skipped, never fabricated | Real providers (Sportmonks/CricAPI/Roanuz) require licences; ball-tracking coordinates may not be included — see `docs/DATA_PROVIDERS.md` |
| Security / ops | 60 s WebSocket tickets (`POST /api/ws-ticket`), IP signup limit (10 / 10 min), stale-data banner, `npm run chaos` provider-outage test | 1 MB socket buffer cap is a guard, not a substitute for outbound bandwidth measurement |

## 7f. Provider realism, intelligence depth and validation

| Area | Implementation | Honest status |
|---|---|---|
| Sportmonks v3 adapter | `providers/sportmonks.ts` + `providerService.ts`: match/delivery ID mapping, payload-fingerprint duplicate detection, in-place score correction with running-total recomputation and audit, delayed-feed lag, outage status/backoff, source timestamps | Fully implemented and tested against a mock Sportmonks HTTP server; real feed needs `SPORTMONKS_API_KEY` |
| Intelligence depth | Phase splits, expected-vs-actual contribution, pressure index, explainable before/after turning points, historical matchups via CSV import, full scorecard, player comparison | All working from stored data; historical stats empty until licensed CSV imported |
| ML training/eval | `apps/api/ml/train_win_probability.py`, `evaluate_baseline.py`: chronological split, Brier/log loss/calibration, baseline comparison; `/api/ml/status` | No historical dataset bundled; `resource-logistic-v2` active until real `model.json` supplied |
| Analyst evaluation | 13-question dataset in `advanced.test.mjs` measuring grounded tool accuracy (11/11) and unsupported refusal (2/2) | Deterministic tool layer evaluated; live LLM uses tools as ground truth |
| Alerts & personalisation | `notifications.ts`: preferences, follow entities, event-driven alerts | Persisted and tested |
| Production testing | `production.test.mjs`: 200-client reconnect storm, outbox/seq recovery; gated Postgres and two-instance Redis tests;`scripts/latency-proxy.mjs` for WAN-like load | Gated tests require external infra; 1,000-client loopback and 500-client latency-proxy results measured |

## 8. Next order of magnitude

At ~1M concurrent fans: shard the pub/sub bus by `matchId` across regional clusters, replace SQLite with Postgres + read replicas, move replay to a Redis stream per match with a bounded retention window, push commentary through a durable external queue (Kafka/SQS), and terminate WebSocket connections at the edge so ball frames travel the shortest path to fans.
