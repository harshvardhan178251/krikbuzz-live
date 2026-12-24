# AI provider setup (for judging)

Krikbuzz Live uses one `LlmProvider` adapter for context-aware commentary, "Ask the match" (Match Analyst), moderation and innings summaries. By default (no `LLM_KEY`) it runs a **deterministic grounded mock** so the app works offline. For judging, configure a real provider so `/api/config` reports `"llmMode": "live"`. Commentary, win probability, momentum and highlights are generated **once per ball**, cached and broadcast to all fans — never one model call per fan.

## Groq (recommended: fast, generous free tier)

```bash
set LLM_PROVIDER=openai-compatible
set LLM_KEY=gsk_...
set LLM_BASE_URL=https://api.groq.com/openai/v1
set LLM_MODEL=llama-3.3-70b-versatile
```

## OpenRouter

```bash
set LLM_PROVIDER=openai-compatible
set LLM_KEY=sk-or-v1-...
set LLM_BASE_URL=https://openrouter.ai/api/v1
set LLM_MODEL=openrouter/free          # free routing; or meta-llama/llama-3.3-70b-instruct
set LLM_TIMEOUT_MS=15000
```

`openrouter/free` routes to a free reasoning model; `LLM_TIMEOUT_MS=15000` and `max_tokens=500` give it headroom. On HTTP 429 the adapter retries once with jitter, then falls back to the grounded deterministic provider so no endpoint ever 500s. A live configured local `.env` is gitignored — never commit keys.

## Gemini (OpenAI-compatible endpoint)

```bash
set LLM_PROVIDER=openai-compatible
set LLM_KEY=AIza...
set LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai
set LLM_MODEL=gemini-2.0-flash
```

In `docker-compose.prod.yml`, pass `LLM_PROVIDER`, `LLM_KEY`, `LLM_BASE_URL` and `LLM_MODEL` as environment variables (already wired).

## Verify the active provider

```bash
curl http://localhost:3000/api/config
# { "llm": "openai-compatible", "llmMode": "live", ... }
```

`llmMode` is `live` only when both a key and `LLM_PROVIDER=openai-compatible` are present; otherwise it is `mock` and the deterministic fallback is used. The UI footer also displays the active provider name.

## Failure behaviour

- **Commentary:** one bounded-queue job per ball receives the ball plus match context (target, required runs, balls left, phase). On timeout/error (`LLM_TIMEOUT_MS`, default 9 s), it retries twice then writes a deterministic ball-derived line. Ball delivery is never delayed.
- **Moderation:** rules run first. If the AI provider fails, `MODERATION_FAILURE_POLICY=rules-fallback` (default) allows rule-clean messages with `isFlagged=true`; `strict` fails closed with HTTP 503. Test both policies before judging.
- **Ask / Match Analyst / summaries:** strict prompt + SQL-derived facts (including `derived` metrics: strike rate, economy, required run rate, win probability, momentum, two-wicket what-if) + numeric post-check + player–stat association check; unsupported claims return *"I don't have that data for this match."* Ask is rate-limited per user/IP (`AI_ASK_RATE_LIMIT`, default 20/min).
- **Win probability / momentum / highlights:** computed deterministically by `src/analytics.ts` from stored ball data, not by the LLM. The model is labelled `resource-logistic-v1`, not a trained ML model.

## Judge-facing admin access

Admin seeding is off by default in production. To give judges a controlled admin account without a public registration endpoint, set `ADMIN_BOOTSTRAP_TOKEN=<secret>` on the host and call once:

```bash
curl -X POST https://<host>/api/auth/admin-bootstrap \
  -H 'content-type: application/json' \
  -d '{"bootstrapToken":"<secret>","email":"judge@example.com","password":"<12+ chars>"}'
```

This returns a Bearer token plus the created/updated admin credentials. With no token configured, the endpoint returns 404.
