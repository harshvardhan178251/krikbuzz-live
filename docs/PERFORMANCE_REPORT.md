# Performance benchmark report

Generated: 2026-12-22T19:13:22.727Z

## Test environment

- Target: **http://localhost:3000**
- Network: local loopback (no WAN latency)
- Test duration / shape: single-ball burst per stage
- Client: Node v24.16.0 on win32 10.0.26300 (x64)
- Report generated from `npm run benchmark` (`scripts/benchmark-report.mjs`)

## Fan-out latency (one ball broadcast to every connected WebSocket client)

| Clients | p50 ms | p95 ms | p99 ms | Max ms | Wall ms | Heap MiB | RSS MiB | Slow closed | SLA |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 50 | 8 | 9 | 9 | 9 | 12 | 18 | 70 | 0 | PASS |
| 100 | 8 | 9 | 9 | 9 | 13 | 19 | 73 | 0 | PASS |
| 200 | 7 | 8 | 8 | 8 | 19 | 22 | 81 | 0 | PASS |

## Interpretation and caveats

- These numbers measure **one ball's fan-out after the ball is committed**, not end-to-end WAN delivery from a fan's device, and not sustained throughput over hours.
- The 100,000-fan figure in `SYSTEM_DESIGN.md` is an **architectural capacity target derived from a resource model**, not a measured result. Do not present it as a benchmark.
- To validate the hosted link, run `BASE_URL=https://<your-host> STAGES=50,100,200 npm run benchmark` from a machine outside the server's network and attach the generated report.
- Sustained load, reconnect storms and LLM cost under real traffic still require production monitoring via `GET /api/stats`.
