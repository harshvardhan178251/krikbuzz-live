/* Chaos test: verify graceful degradation when the LLM provider is unreachable.
   Run: node --import tsx scripts/chaos-test.mjs                                */
process.env.LLM_PROVIDER = 'openai-compatible';
process.env.LLM_KEY = 'unreachable-test-key';
process.env.LLM_BASE_URL = 'http://127.0.0.1:9/v1'; // guaranteed connection refused
process.env.LLM_TIMEOUT_MS = '1000';
process.env.DB_PATH = './data/chaos-test.db';
process.env.SIMULATOR_ENABLED = 'false';
process.env.MODERATION_FAILURE_POLICY = 'rules-fallback';

import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve(process.cwd(), '..', '..');
for (const s of ['', '-wal', '-shm']) fs.rmSync(path.join(root, 'data', `chaos-test.db${s}`), { force: true });

const { buildServer } = await import('../apps/api/src/server.ts');
const { config } = await import('../apps/api/src/config.ts');

const app = await buildServer();
await app.listen({ port: 0, host: '127.0.0.1' });
const base = `http://127.0.0.1:${app.server.address().port}`;
const req = async (m, p, b, t) => {
  const r = await fetch(base + p, {
    method: m,
    headers: { ...(b ? { 'content-type': 'application/json' } : {}), ...(t ? { authorization: `Bearer ${t}` } : {}) },
    body: b ? JSON.stringify(b) : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};

const admin = (await req('POST', '/api/auth/login', { email: 'admin@krikbuzz.local', password: 'admin123' })).body.token;
const fan = (await req('POST', '/api/auth/signup', {
  email: `chaos-${Date.now()}@example.com`, password: 'secret123', name: 'Chaos Fan',
})).body.token;

const results = {};

// 1) Ball delivery and commentary fallback
const b = await req('POST', '/api/matches/demo/simulate', { runs: 4 }, admin);
results.ballDelivered = b.status === 200;
await new Promise((r) => setTimeout(r, 300));
const balls = (await req('GET', '/api/matches/demo/balls?since=0')).body.balls;
results.fallbackCommentary = !!balls[0]?.commentary;
results.seqMonotonic = balls.every((x, i) => x.seq === i + 1);

// 2) Moderation rules-fallback policy
const okChat = await req('POST', '/api/matches/demo/chat', { text: 'Go India!' }, fan);
results.rulesFallbackAllows = okChat.status === 201 && okChat.body.message.isFlagged === true;
const abuse = await req('POST', '/api/matches/demo/chat', { text: 'You idiot' }, fan);
results.rulesBlockAbuse = abuse.status === 422;

// 3) Ask still returns grounded answer via deterministic fallback
const ask = await req('POST', '/api/matches/demo/ask', { question: 'What is the score?' });
results.askGroundedFallback = ask.status === 200 && /\d+/.test(ask.body.answer);

// 4) Strict moderation policy fails closed
config.llm.moderationFailurePolicy = 'strict';
const strict = await req('POST', '/api/matches/demo/chat', { text: 'What a match!' }, fan);
results.strictFailsClosed = strict.status === 503;

results.outboxDrained = (await req('GET', '/api/stats')).body.outboxPending === 0;
console.log(JSON.stringify(results, null, 2));
await app.close();
process.exit(Object.values(results).every(Boolean) ? 0 : 1);
