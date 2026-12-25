# Real cricket data integration

Krikbuzz Live has two explicit data modes, reported by `GET /api/config` → `dataMode`:

| Mode | Behaviour |
|---|---|
| `demo` (default) | Built-in simulator generates full cricket matches (innings break, target, result, new cycle) plus simulated wagon-wheel and pitch-map coordinates. |
| `external` | `DATA_PROVIDER_URL` / `DATA_PROVIDER_KEY` supply real deliveries through `src/dataProvider.ts`. On provider failure the simulator **skips the tick** — it never fabricates a ball in real-match mode. |

## Provider evaluation checklist

Before selecting a licensed provider, verify their current free quota, delivery latency, licensing terms, and specifically whether ball-by-ball **shot-location or pitch-map coordinates** are included:

- **Sportmonks Cricket API** — comprehensive ball-by-ball; coordinates depend on plan/feed.
- **CricAPI** — ball-by-ball and match feeds; check licensing and latency.
- **Roanuz Cricket API** — live ball-by-ball; check free-tier quota and field coverage.

Do **not** assume a standard live-score API provides wagon-wheel or pitch-map data. If coordinates are absent, hide or disable those visualisations in external mode rather than inventing coordinates.

## Wiring Sportmonks (implemented adapter)

Set in `.env` (gitignored):

```
DATA_MODE=external
DATA_PROVIDER_URL=https://api.sportmonks.com/v3/cricket
SPORTMONKS_API_KEY=<your-key>
```

`src/providers/sportmonks.ts` implements `CricketDataProvider` (`/matches`, `/matches/:id/commentary`, `api_token` auth) and maps external match/delivery payloads. `src/providerService.ts` handles:

- **Match ID mapping:** `external_id_map` (`sm-100` → internal `demo`).
- **Delivery ID → seq mapping:** `provider_deliveries` keyed by `(match_id, external_delivery_id)`.
- **Duplicate detection:** payload fingerprint; identical retries are ignored and counted.
- **Corrections:** revised delivery updates the ball in place inside a transaction, recomputes `runs_after/wickets_after/legal_after` for all later balls in that innings, writes a `corrections` audit row, and broadcasts `correction` so clients replace from that seq — no extra ball or double-counted runs.
- **Delayed feed & outage:** `provider_state` tracks `provider_status` (`ok`/`degraded`/`outage`), `last_source_timestamp`, `last_updated_at`, `feed_lag_ms`, `last_error`, `duplicates_ignored`, `corrections_applied`. On outage the simulator **skips the tick** rather than fabricating deliveries.
- **Source indicator:** `GET /api/matches/:id/source`; `GET /api/matches/:id/corrections` for the audit trail.

`test/provider.test.mjs` verifies all of the above against a local mock Sportmonks HTTP server. The transactional outbox, sequence allocation, WebSocket replay and intelligence engine work unchanged because external deliveries consume the same `balls` table.
