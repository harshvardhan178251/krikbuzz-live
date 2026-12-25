import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';

process.env.LLM_PROVIDER = 'mock';
process.env.LLM_KEY = ''; // keep the deterministic test provider even when .env has a live key
process.env.DB_PATH = './data/analytics-test.db';
process.env.JWT_SECRET = 'analytics-test-secret-01234567890123456789';
process.env.INNINGS_BALLS = '12';
process.env.SIM_INTERVAL_MS = '60000';

const root = path.resolve(process.cwd(), '..', '..');
for (const s of ['', '-wal', '-shm']) fs.rmSync(path.join(root, 'data', `analytics-test.db${s}`), { force: true });

const { buildServer } = await import('../src/server.ts');
const { computeWinProbability, computeMomentum, computeHighlights } = await import('../src/analytics.ts');
const { getAllBalls, updateMatch, rawExec } = await import('../src/db.ts');

const app = await buildServer({ logger: false });
await app.listen({ port: 0, host: '127.0.0.1' });
const base = `http://127.0.0.1:${app.server.address().port}`;

async function req(method, pathname, body, token) {
  const r = await fetch(base + pathname, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, body: data };
}

const adminToken = (await req('POST', '/api/auth/login', {
  email: 'admin@krikbuzz.local', password: 'admin123',
})).body.token;

test('win probability is bounded, sums to 100 and responds to match situation', () => {
  const a = computeWinProbability({
    teamA: 'India', teamB: 'Australia', innings: 2, runs: 40, wickets: 2,
    legalBalls: 30, maxBalls: 60, target: 90, lastSeq: 1,
  });
  assert.equal(a.teamA + a.teamB, 100);
  assert.equal(a.model, 'resource-logistic-v1');
  assert.equal(a.factors.requiredRuns, 50);
  assert.equal(a.factors.requiredRunRate, 10);

  const harder = computeWinProbability({
    teamA: 'India', teamB: 'Australia', innings: 2, runs: 40, wickets: 2,
    legalBalls: 30, maxBalls: 60, target: 160, lastSeq: 1,
  });
  assert.ok(harder.forBatting < a.forBatting, 'higher target lowers batting probability');

  const won = computeWinProbability({
    teamA: 'India', teamB: 'Australia', innings: 2, runs: 90, wickets: 2,
    legalBalls: 30, maxBalls: 36, target: 90, lastSeq: 1,
  });
  assert.equal(won.forBatting, 100);
});

test('momentum and highlights respond to cricket events', () => {
  const ball = (seq, runs, isWicket = false, batterRuns = runs) => ({
    type: 'ball', seq, cycle: 1, innings: 1, over: Math.floor(seq / 6) + 1, ballInOver: 1,
    matchId: 'demo', batter: `Batter ${seq}`, bowler: 'Bowler', runs, batterRuns,
    extraRuns: runs - batterRuns, extraType: null, isLegal: true, isDelivery: true,
    isWicket, wicketType: isWicket ? 'bowled' : null, bowlerWicket: isWicket, bowlerRuns: batterRuns,
    commentary: null, createdAt: 1, scoreboard: { runs: seq * 4, wickets: 0, legalBalls: seq,
      overs: `${Math.floor(seq / 6)}.${seq % 6}`, runRate: '8.00', innings: 1, lastSeq: seq },
  });
  const positive = computeMomentum([ball(1, 4), ball(2, 6), ball(3, 4), ball(4, 1), ball(5, 4)], 1, 1);
  assert.ok(positive.score > 0);
  assert.ok(positive.series.length > 0);
  const negative = computeMomentum([ball(1, 0), ball(2, 0, true, 0), ball(3, 0), ball(4, 0, true, 0)], 1, 1);
  assert.ok(negative.score < 0);
  assert.equal(negative.label.includes('Bowling'), true);

  const highlights = computeHighlights([ball(1, 4), ball(2, 6), ball(3, 0, true, 0)], 'India');
  assert.ok(highlights.some((h) => h.type === 'boundary_streak'));
  assert.ok(highlights.some((h) => h.type === 'wicket'));
});

test('analytics endpoints and WS events update once per ball', async () => {
  const ws = await new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${app.server.address().port}/ws?matchId=demo&since=-1`);
    const messages = [];
    socket.on('message', (raw) => { try { messages.push(JSON.parse(String(raw))); } catch {} });
    socket.on('error', reject);
    socket.on('open', () => resolve({ socket, messages }));
  });

  const before = (await req('GET', '/api/matches/demo/win-probability')).body.winProbability;
  assert.equal(before.teamA + before.teamB, 100);
  const momentum = (await req('GET', '/api/matches/demo/momentum')).body.momentum;
  assert.ok(Array.isArray(momentum.series));
  const highlights = (await req('GET', '/api/matches/demo/highlights')).body;
  assert.ok(Array.isArray(highlights.highlights));

  const ball = await req('POST', '/api/matches/demo/simulate', { runs: 4 }, adminToken);
  assert.equal(ball.status, 200);
  const wpAfter = (await req('GET', '/api/matches/demo/win-probability')).body.winProbability;
  assert.equal(wpAfter.asOfSeq, ball.body.ball.seq, 'cached analytics pinned to the latest ball');

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !ws.messages.some((m) => m.type === 'win_probability' && m.asOfSeq === ball.body.ball.seq)) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(ws.messages.some((m) => m.type === 'win_probability' && m.asOfSeq === ball.body.ball.seq));
  assert.ok(ws.messages.some((m) => m.type === 'momentum'));
  assert.ok(ws.messages.some((m) => m.type === 'highlights'));
  ws.socket.close();
});

test('Match Analyst answers grounded analytical questions', async () => {
  // Build a chase scenario with a target.
  await rawExec('DELETE FROM balls');
  await rawExec('UPDATE matches SET ball_counter=0, current_innings=1, target=NULL, status=\'live\', cycle=1');
  for (let i = 0; i < 6; i++) await req('POST', '/api/matches/demo/simulate', { runs: 2 }, adminToken);
  await updateMatch('demo', { status: 'live', current_innings: 2, target: 20 });
  for (let i = 0; i < 3; i++) await req('POST', '/api/matches/demo/simulate', { runs: 1 }, adminToken);

  const cases = [
    ['What is the win probability?', /%/],
    ['What is the required run rate?', /required run rate of \d/],
    ['Which bowler has the best economy?', /best economy at/],
    ['Which batter has the highest strike rate?', /highest strike rate/],
    ['What is the momentum?', /Momentum is/],
    ['What happens if India loses two wickets?', /two extra wickets/],
  ];
  for (const [question, pattern] of cases) {
    const r = await req('POST', '/api/matches/demo/ask', { question });
    assert.equal(r.status, 200, question);
    assert.match(r.body.answer, pattern, `${question}: ${r.body.answer}`);
    assert.ok(!/don't have that data/i.test(r.body.answer), `${question} should be answered`);
  }
  // Still refuses truly unanswerable questions.
  const unknown = await req('POST', '/api/matches/demo/ask', { question: 'What is the weather in Chennai?' });
  assert.match(unknown.body.answer, /don't have that data/i);
});

test('context-aware commentary explains chase pressure', async () => {
  const ws = await new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${app.server.address().port}/ws?matchId=demo&since=-1`);
    const messages = [];
    socket.on('message', (raw) => { try { messages.push(JSON.parse(String(raw))); } catch {} });
    socket.on('error', reject);
    socket.on('open', () => resolve({ socket, messages }));
  });
  // Target 20, score 17, 3 balls left -> chase context line.
  await rawExec('DELETE FROM balls');
  await rawExec('UPDATE matches SET ball_counter=0, current_innings=2, target=20, status=\'live\'');
  for (let i = 0; i < 3; i++) await req('POST', '/api/matches/demo/simulate', { runs: 1 }, adminToken);
  const b = await req('POST', '/api/matches/demo/simulate', { runs: 0 }, adminToken);
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !ws.messages.some((m) => m.type === 'commentary' && m.seq === b.body.ball.seq)) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const line = ws.messages.find((m) => m.type === 'commentary' && m.seq === b.body.ball.seq)?.text ?? '';
  assert.match(line, /needs \d+ from \d+ balls/);
  ws.socket.close();
});

test('wagon wheel and pitch map expose stored delivery coordinates', async () => {
  const wagon = await req('GET', '/api/matches/demo/wagon-wheel');
  assert.equal(wagon.status, 200);
  assert.ok(Array.isArray(wagon.body.shots));
  assert.ok(wagon.body.shots.length > 0);
  assert.ok(wagon.body.shots.every((s) => Number.isFinite(s.x) && Number.isFinite(s.y)));
  const pitch = await req('GET', '/api/matches/demo/pitch-map');
  assert.equal(pitch.status, 200);
  assert.ok(pitch.body.deliveries.length > 0);
  assert.ok(pitch.body.deliveries.every((d) => Number.isFinite(d.x) && Number.isFinite(d.y)));
});

test('Prometheus /metrics exposes counters and gauges', async () => {
  const res = await fetch(`${base}/metrics`);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /krikbuzz_balls_recorded_total \d+/);
  assert.match(text, /krikbuzz_ws_active_clients \d+/);
  assert.match(text, /krikbuzz_analytics_as_of_seq \d+/);
});

test.after(async () => { await app.close(); });
