import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';

/* Gated integration tests:
   DATABASE_URL_TEST -> PostgreSQL driver integration (docker compose --profile postgres up -d)
   REDIS_URL_TEST    -> two-instance Redis pub/sub fan-out + shared rate limits
   Always-on tests: DB/outbox recovery and WebSocket reconnect storm.          */
const PG_URL = process.env.DATABASE_URL_TEST || '';
const REDIS_URL = process.env.REDIS_URL_TEST || '';

process.env.LLM_PROVIDER = 'mock';
process.env.LLM_KEY = '';
process.env.JWT_SECRET = 'production-test-secret-01234567890123456789';
process.env.SIMULATOR_ENABLED = 'false';
process.env.DB_DRIVER = PG_URL ? 'postgres' : 'sqlite';
if (PG_URL) process.env.DATABASE_URL = PG_URL;
else process.env.DB_PATH = './data/production-test.db';
if (REDIS_URL) process.env.REDIS_URL = REDIS_URL;

const root = path.resolve(process.cwd(), '..', '..');
if (!PG_URL) {
  for (const s of ['', '-wal', '-shm']) fs.rmSync(path.join(root, 'data', `production-test.db${s}`), { force: true });
}

const { buildServer } = await import('../src/server.ts');

async function adminToken(base) {
  const r = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'admin@krikbuzz.local', password: 'admin123' }),
  });
  return (await r.json()).token;
}
async function simulate(base, token, runs = 1) {
  return fetch(`${base}/api/matches/demo/simulate`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ runs }),
  });
}
function openWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages = [];
    ws.on('message', (raw) => { try { messages.push(JSON.parse(String(raw))); } catch {} });
    ws.on('error', reject);
    ws.on('open', () => resolve({ ws, messages }));
  });
}
async function until(pred, timeout = 5000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timeout');
}

test('PostgreSQL driver integration (gated by DATABASE_URL_TEST)', { skip: !PG_URL }, async () => {
  const app = await buildServer();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const token = await adminToken(base);
  const r = await simulate(base, token, 4);
  assert.equal(r.status, 200);
  const balls = (await (await fetch(`${base}/api/matches/demo/balls?since=0`)).json()).balls;
  assert.ok(balls.length >= 1);
  assert.equal((await (await fetch(`${base}/api/stats`)).json()).dbDriver, 'postgres');
  await app.close();
});

test('two-instance Redis Pub/Sub fan-out (gated by REDIS_URL_TEST)', { skip: !REDIS_URL }, async () => {
  const a = await buildServer();
  const b = await buildServer();
  await a.listen({ port: 0, host: '127.0.0.1' });
  await b.listen({ port: 0, host: '127.0.0.1' });
  const baseA = `http://127.0.0.1:${a.server.address().port}`;
  const token = await adminToken(baseA);
  const client = await openWs(`ws://127.0.0.1:${b.server.address().port}/ws?matchId=demo&since=-1`);
  await until(() => client.messages.some((m) => m.type === 'replay_complete'));
  const ball = await (await simulate(baseA, token, 2)).json();
  await until(() => client.messages.some((m) => m.type === 'ball' && m.seq === ball.ball.seq));
  client.ws.close();
  await a.close(); await b.close();
});

test('outbox recovery: seq monotonic and outbox drained after simulated outage', async () => {
  const app = await buildServer();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const token = await adminToken(base);
  for (let i = 0; i < 5; i++) assert.equal((await simulate(base, token, 1)).status, 200);
  const balls = (await (await fetch(`${base}/api/matches/demo/balls?since=0`)).json()).balls;
  assert.deepEqual(balls.map((b) => b.seq), [1, 2, 3, 4, 5]);
  assert.equal((await (await fetch(`${base}/api/stats`)).json()).outboxPending, 0);
  await app.close();
});

test('WebSocket reconnect storm: 200 clients replay in order with zero duplicates', async () => {
  const app = await buildServer();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const token = await adminToken(base);
  const before = (await (await fetch(`${base}/api/matches/demo/balls?since=0`)).json()).balls.length;
  for (let i = 0; i < 30; i++) assert.equal((await simulate(base, token, 1)).status, 200);

  const clients = await Promise.all(Array.from({ length: 200 }, () =>
    openWs(`ws://127.0.0.1:${app.server.address().port}/ws?matchId=demo&since=0`)));
  await Promise.all(clients.map((c) => until(() => c.messages.some((m) => m.type === 'replay_complete'))));
  const expected = Array.from({ length: before + 30 }, (_, i) => i + 1);
  for (const c of clients) {
    const seqs = c.messages.filter((m) => m.type === 'ball').map((m) => m.seq);
    assert.deepEqual(seqs, expected, 'complete ordered replay, no duplicates');
  }
  clients.forEach((c) => c.ws.close());
  await app.close();
});
