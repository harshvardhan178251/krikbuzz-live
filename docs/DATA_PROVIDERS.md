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

## Wiring a provider

Set `DATA_MODE=external`, `DATA_PROVIDER_URL=<base>` and `DATA_PROVIDER_KEY=<key>` in `.env` (gitignored). `fetchExternalDelivery()` calls `GET <base>/matches/:id/latest-delivery` and maps the response via `mapExternalDelivery()` in `src/dataProvider.ts`. Adapt that mapper to the chosen provider's schema, including player names, extras, wicket types and any genuine tracking coordinates.

The transactional outbox, sequence allocation, WebSocket replay and all analytics work unchanged on external deliveries because everything consumes the same `balls` table.
