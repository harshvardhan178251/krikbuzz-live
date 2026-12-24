import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';

// Fresh database so the suite is repeatable.
process.env.LLM_PROVIDER = 'mock';
process.env.LLM_KEY = ''; // deterministic tests regardless of .env
process.env.DB_PATH = './data/contract-test.db';
process.env.JWT_SECRET = 'contract-test-secret-please-change-me';
const root = path.resolve(process.cwd(), '..', '..');
for (const suffix of ['', '-wal', '-shm']) {
  fs.rmSync(path.join(root, 'data', `contract-test.db${suffix}`), { force: true });
}

const { buildServer } = await import('../src/server.ts');

const app = await buildServer({ logger: false });
await app.listen({ port: 0, host: '127.0.0.1' });
const port = app.server.address().port;
const base = `http://127.0.0.1:${port}`;
const wsBase = `ws://127.0.0.1:${port}/ws`;

let fanToken, fan, adminToken;
let lastSeqBeforeReplay = 0;

async function request(method, urlPath, body, token) {
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, body: data };
}

function openWs(query = '') {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}?${query}`);
    const messages = [];
    ws.on('message', (raw) => { try { messages.push(JSON.parse(String(raw))); } catch {} });
    ws.on('error', reject);
    ws.on('open', () => resolve({ ws, messages }));
  });
}

async function waitUntil(predicate, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = predicate();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Timed out waiting for condition');
}

function waitForSocket(client) {
  return new Promise((resolve, reject) => {
    if (client.ws.readyState === 1) return resolve();
    client.ws.once('open', resolve);
    client.ws.once('error', reject);
  });
}

/* -------------------------------------------------------------------------- */
test('GET /api/health', async () => {
  const res = await request('GET', '/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { status: 'ok' });
});

test('auth: signup, duplicate, login and roles', async () => {
  const email = `fan-${Date.now()}@example.com`;
  const signup = await request('POST', '/api/auth/signup', { email, password: 'secret123', name: 'Test Fan' });
  assert.equal(signup.status, 201);
  assert.ok(signup.body.token);
  assert.equal(signup.body.user.role, 'fan');
  assert.equal(signup.body.user.email, email);
  assert.ok(!('password_hash' in signup.body.user));
  fanToken = signup.body.token;
  fan = signup.body.user;

  const dup = await request('POST', '/api/auth/signup', { email, password: 'secret123', name: 'Other' });
  assert.equal(dup.status, 409);

  const badLogin = await request('POST', '/api/auth/login', { email, password: 'wrong' });
  assert.equal(badLogin.status, 401);
  const login = await request('POST', '/api/auth/login', { email, password: 'secret123' });
  assert.equal(login.status, 200);
  assert.ok(login.body.token);

  const admin = await request('POST', '/api/auth/login', {
    email: 'admin@krikbuzz.local', password: 'admin123',
  });
  assert.equal(admin.status, 200);
  assert.equal(admin.body.user.role, 'admin');
  adminToken = admin.body.token;

  const me = await request('GET', '/api/auth/me', null, fanToken);
  assert.equal(me.status, 200);
  assert.equal(me.body.user.id, fan.id);
});

test('matches and balls: sequenced feed and replay by seq', async () => {
  const matches = await request('GET', '/api/matches');
  assert.equal(matches.status, 200);
  const demo = matches.body.matches.find((m) => m.id === 'demo');
  assert.ok(demo, 'demo match exists');

  const all = await request('GET', '/api/matches/demo/balls?since=0');
  assert.equal(all.status, 200);
  assert.ok(Array.isArray(all.body.balls));
  for (let i = 1; i < all.body.balls.length; i++) {
    assert.ok(all.body.balls[i].seq > all.body.balls[i - 1].seq, 'seq strictly increasing');
  }
  lastSeqBeforeReplay = all.body.balls.at(-1)?.seq ?? 0;

  const none = await request('GET', `/api/matches/demo/balls?since=${lastSeqBeforeReplay}`);
  assert.equal(none.status, 200);
  assert.equal(none.body.balls.length, 0, 'no balls after the latest seq');
});

test('admin-only simulation is enforced on the server', async () => {
  const anon = await request('POST', '/api/matches/demo/simulate', {});
  assert.equal(anon.status, 401);
  const asFan = await request('POST', '/api/matches/demo/simulate', {}, fanToken);
  assert.equal(asFan.status, 403);
  const asAdmin = await request('POST', '/api/matches/demo/simulate', { runs: 1 }, adminToken);
  assert.equal(asAdmin.status, 200);
  assert.equal(asAdmin.body.ball.type, 'ball');
  assert.ok(Number.isInteger(asAdmin.body.ball.seq));

  // The ball event was committed with the ball and dispatched from the outbox.
  const stats = await request('GET', '/api/stats');
  assert.equal(stats.body.outboxPending, 0, 'outbox is drained');
});

test('WebSocket: replay missed balls in order, then deliver live balls', async () => {
  // Recapture the checkpoint after earlier tests, then create three known missed balls.
  const current = await request('GET', '/api/matches/demo/balls?since=0');
  lastSeqBeforeReplay = current.body.balls.at(-1)?.seq ?? 0;
  for (let i = 0; i < 3; i++) await request('POST', '/api/matches/demo/simulate', { runs: i }, adminToken);

  const client = await openWs(`matchId=demo&since=${lastSeqBeforeReplay}`);
  const replayDone = await waitUntil(() => client.messages.find((m) => m.type === 'replay_complete'));
  assert.equal(replayDone.caughtUp, true);
  assert.equal(replayDone.count, 3);

  const replayed = client.messages.filter((m) => m.type === 'ball');
  assert.equal(replayed.length, 3, 'exactly the missed balls replayed');
  assert.deepEqual(replayed.map((b) => b.seq), [lastSeqBeforeReplay + 1, lastSeqBeforeReplay + 2, lastSeqBeforeReplay + 3]);
  const replayMessages = client.messages.filter((m) => m.type === 'ball' || m.type === 'replay_complete');
  const replayIndex = replayMessages.findIndex((m) => m.type === 'replay_complete');
  assert.ok(replayMessages.slice(0, replayIndex).every((m) => m.type === 'ball'), 'every missed ball precedes replay_complete');

  // Live fan-out after catch-up.
  const live = await request('POST', '/api/matches/demo/simulate', { runs: 2 }, adminToken);
  await waitUntil(() => client.messages.some((m) => m.type === 'ball' && m.seq === live.body.ball.seq));
  const ballMessages = client.messages.filter((m) => m.type === 'ball').map((m) => m.seq);
  assert.equal(new Set(ballMessages).size, ballMessages.length, 'no duplicate seqs');

  // A stale checkpoint from a reset database must not freeze a client out.
  const future = await openWs('matchId=demo&since=999999');
  await waitUntil(() => future.messages.some((m) => m.type === 'replay_complete'));
  const next = await request('POST', '/api/matches/demo/simulate', { runs: 1 }, adminToken);
  await waitUntil(() => future.messages.some((m) => m.type === 'ball' && m.seq === next.body.ball.seq));
  future.ws.close();
  client.ws.close();
});

test('WebSocket: 50 clients all receive a ball within one second', async () => {
  const before = await request('GET', '/api/matches/demo/balls?since=0');
  const since = before.body.balls.at(-1).seq;
  const clients = await Promise.all(Array.from({ length: 50 }, () => openWs(`matchId=demo&since=${since}`)));
  await Promise.all(clients.map((c) => waitUntil(() => c.messages.some((m) => m.type === 'replay_complete'))));

  const ball = await request('POST', '/api/matches/demo/simulate', { runs: 4 }, adminToken);
  const start = Date.now();
  await Promise.all(clients.map((c) =>
    waitUntil(() => c.messages.some((m) => m.type === 'ball' && m.seq === ball.body.ball.seq), 2000)
  ));
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 1000, `fan-out took ${elapsed}ms for 50 clients`);
  clients.forEach((c) => c.ws.close());
});

test('predictions: one per fan per over, locking and scoring', async () => {
  const stateRes = await request('GET', '/api/matches/demo/predictions', null, fanToken);
  const state = stateRes.body.state;
  const openOver = state.openOver;

  const created = await request('POST', '/api/matches/demo/predictions', {
    innings: state.innings, over: openOver, bucket: '6-10',
  }, fanToken);
  assert.equal(created.status, 201);
  assert.equal(created.body.prediction.bucket, '6-10');

  const duplicate = await request('POST', '/api/matches/demo/predictions', {
    innings: state.innings, over: openOver, bucket: '0-5',
  }, fanToken);
  assert.equal(duplicate.status, 409, 'no double predictions');

  // Bowl legal balls until that over has started, then it must be locked.
  let current = await request('GET', '/api/matches/demo/predictions', null, fanToken);
  for (let i = 0; i < 8 && current.body.state.openOver === openOver && !current.body.state.locked; i++) {
    await request('POST', '/api/matches/demo/simulate', { runs: 1 }, adminToken);
    current = await request('GET', '/api/matches/demo/predictions', null, fanToken);
  }
  const started = current.body.state.startedOver;
  const lockedAttempt = await request('POST', '/api/matches/demo/predictions', {
    innings: state.innings, over: started, bucket: '0-5',
  }, fanToken);
  assert.equal(lockedAttempt.status, 409, 'started over is locked');

  // Finish the predicted over so picks are scored exactly once.
  for (let i = 0; i < 20; i++) {
    const s = (await request('GET', '/api/matches/demo/predictions', null, fanToken)).body.state;
    // openOver advances as soon as the next over *starts*; completedOvers is
    // the signal that the predicted over has actually finished and been scored.
    if (s.innings !== state.innings || s.completedOvers >= openOver) break;
    await request('POST', '/api/matches/demo/simulate', { runs: 1 }, adminToken);
  }
  const settled = await request('GET', `/api/matches/demo/predictions/${openOver}?innings=${state.innings}`);
  assert.equal(settled.status, 200);
  const minePick = settled.body.predictions.find((p) => p.userId === fan.id);
  assert.ok(minePick, 'prediction exists for that over');
  assert.notEqual(minePick.points, null, 'prediction has been scored');
  const { scorePrediction } = await import('../src/scorecard.ts');
  assert.equal(minePick.points, scorePrediction(settled.body.actualRuns, minePick.bucket));

  const board = await request('GET', '/api/matches/demo/leaderboard');
  const mine = board.body.leaderboard.find((r) => r.userId === fan.id);
  assert.ok(mine, 'fan appears on the leaderboard');
  assert.equal(mine.points, minePick.points, 'leaderboard reflects the scored prediction');
});

test('chat: rate limit, AI moderation (422) and realtime broadcast', async () => {
  const email = `chat-${Date.now()}@example.com`;
  const signup = await request('POST', '/api/auth/signup', { email, password: 'secret123', name: 'Chatter' });
  const token = signup.body.token;

  const client = await openWs('matchId=demo&since=999999');
  await waitForSocket(client);
  await waitUntil(() => client.messages.some((m) => m.type === 'replay_complete'));

  for (let i = 0; i < 5; i++) {
    const res = await request('POST', '/api/matches/demo/chat', { text: `Go India ${i}!` }, token);
    assert.equal(res.status, 201);
  }
  const limited = await request('POST', '/api/matches/demo/chat', { text: 'One more' }, token);
  assert.equal(limited.status, 429, 'sixth message in 10s is rate limited');

  const other = await request('POST', '/api/auth/signup', {
    email: `abuse-${Date.now()}@example.com`, password: 'secret123', name: 'Other Fan',
  });
  const abuse = await request('POST', '/api/matches/demo/chat', { text: 'You are an idiot' }, other.body.token);
  assert.equal(abuse.status, 422, 'abusive message is blocked');

  const chatMessages = await request('GET', '/api/matches/demo/chat');
  assert.ok(chatMessages.body.messages.length >= 5);
  assert.ok(!chatMessages.body.messages.some((m) => m.text === 'You are an idiot'), 'blocked chat is not stored');

  await waitUntil(() => client.messages.some((m) => m.type === 'chat' && m.text === 'Go India 0!'));
  client.ws.close();
});

test('ask the match: grounded answers and refusal', async () => {
  const top = await request('POST', '/api/matches/demo/ask', { question: 'Who is the top scorer?' });
  assert.equal(top.status, 200);
  assert.match(top.body.answer, /top scorer/i);

  const facts = await request('GET', '/api/matches/demo/scoreboard');
  const numbers = facts.body.scoreboard.runs;
  const score = await request('POST', '/api/matches/demo/ask', { question: 'What is the score?' });
  assert.match(score.body.answer, new RegExp(String(numbers)));

  const unknown = await request('POST', '/api/matches/demo/ask', { question: 'What is the weather in Delhi tomorrow?' });
  assert.equal(unknown.status, 200);
  assert.match(unknown.body.answer, /don't have that data/i);
});

test('predictions lock on the first delivery even when it is an extra', async () => {
  const before = (await request('GET', '/api/matches/demo/predictions')).body.state;
  const targetOver = before.openOver;
  const wide = await request('POST', '/api/matches/demo/simulate', { extra: 'wide', runs: 1 }, adminToken);
  assert.equal(wide.status, 200);
  assert.equal(wide.body.ball.isLegal, false);

  const after = (await request('GET', '/api/matches/demo/predictions')).body.state;
  assert.equal(after.locked, true, 'a wide locks the over');
  assert.ok(after.openOver > targetOver, 'the next over is now the only open window');

  const late = await request('POST', '/api/matches/demo/predictions', {
    innings: after.innings, over: targetOver, bucket: '0-5',
  }, fanToken);
  assert.equal(late.status, 409, 'cannot predict an over that already had an extra');
});

test('over settlement is idempotent', async () => {
  const { settleOver } = await import('../src/db.ts');
  const first = await settleOver('demo', 1, 99, 1, 7);
  assert.equal(first, true);
  const second = await settleOver('demo', 1, 99, 1, 99);
  assert.equal(second, false, 'a second settlement is a no-op');
});

test('snapshot and paginated balls endpoints', async () => {
  const snap = await request('GET', '/api/matches/demo/snapshot');
  assert.equal(snap.status, 200);
  assert.ok(snap.body.snapshot.match);
  assert.ok(Array.isArray(snap.body.snapshot.recentBalls));
  const paged = await request('GET', '/api/matches/demo/balls?since=0&limit=3');
  assert.equal(paged.body.balls.length, 3);
});

test('web client is served from the same origin', async () => {
  const html = await fetch(`${base}/`);
  assert.equal(html.status, 200);
  assert.match(await html.text(), /Krikbuzz Live/);
  const js = await fetch(`${base}/app.js`);
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /javascript/);
});

test.after(async () => { await app.close(); });
