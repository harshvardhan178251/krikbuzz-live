import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';

process.env.LLM_PROVIDER = 'mock';
process.env.LLM_KEY = ''; // deterministic tests regardless of .env
process.env.DB_PATH = './data/cricket-test.db';
process.env.JWT_SECRET = 'cricket-test-secret-01234567890123456789';
process.env.ADMIN_SEED_ENABLED = 'true';
process.env.INNINGS_BALLS = '6';          // 1-over innings for fast lifecycle tests
process.env.INNINGS_BREAK_MS = '300';
process.env.MATCH_END_HOLD_MS = '300';
process.env.SIM_INTERVAL_MS = '60000';    // no automatic balls during deterministic tests

const root = path.resolve(process.cwd(), '..', '..');
for (const s of ['', '-wal', '-shm']) fs.rmSync(path.join(root, 'data', `cricket-test.db${s}`), { force: true });

const { buildServer } = await import('../src/server.ts');
const { classifyDelivery, matchResult } = await import('../src/cricket.ts');
const { insertBall, getMatch, updateMatch, getInningsStats, buildFacts, getOverRunTotal, getLegalInOver } = await import('../src/db.ts');
const { setLlm, getLlm, moderateWithPolicy } = await import('../src/ai.ts');
const { simulatorTick } = await import('../src/simulator.ts');
const { config } = await import('../src/config.ts');

const app = await buildServer({ logger: false });
await app.listen({ port: 0, host: '127.0.0.1' });
const base = `http://127.0.0.1:${app.server.address().port}`;
const wsBase = `ws://127.0.0.1:${app.server.address().port}/ws`;

async function req(method, pathname, body, token) {
  const r = await fetch(base + pathname, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

const adminToken = (await req('POST', '/api/auth/login', {
  email: 'admin@krikbuzz.local', password: 'admin123',
})).body.token;

async function freshFan() {
  return (await req('POST', '/api/auth/signup', {
    email: `cricket-${Math.random()}@example.com`, password: 'secret123', name: 'Cricket Fan',
  })).body.token;
}

function openWs(query) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}?${query}`);
    const messages = [];
    ws.on('message', (raw) => { try { messages.push(JSON.parse(String(raw))); } catch {} });
    ws.on('error', reject);
    ws.on('open', () => resolve({ ws, messages }));
  });
}

async function waitUntil(pred, timeout = 4000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timeout');
}

async function resetMatch() {
  await updateMatch('demo', {
    status: 'live', cycle: 1, current_innings: 1, target: null, result: null,
    first_innings_runs: null, first_innings_wickets: null, first_innings_legal: null, break_until: null,
  });
  // Clear balls/predictions/settlements for the next deterministic scenario.
  const { rawExec } = await import('../src/db.ts');
  for (const t of ['balls', 'predictions', 'settlements', 'innings_summaries', 'outbox']) {
    await rawExec(`DELETE FROM ${t}`);
  }
  await rawExec('UPDATE matches SET ball_counter=0');
}

test('classifyDelivery enforces cricket scoring rules and bowler credit', () => {
  const wide = classifyDelivery({ runs: 1, extraType: 'wide' });
  assert.equal(wide.isLegal, false);
  assert.equal(wide.batterRuns, 0);
  assert.equal(wide.bowlerRuns, 1);

  const noball = classifyDelivery({ runs: 5, batterRuns: 4, extraType: 'noball' });
  assert.equal(noball.isLegal, false);
  assert.equal(noball.runs, 5);
  assert.equal(noball.batterRuns, 4);
  assert.equal(noball.extraRuns, 1);
  assert.equal(noball.bowlerRuns, 5);

  const bye = classifyDelivery({ runs: 2, extraType: 'bye' });
  assert.equal(bye.isLegal, true);
  assert.equal(bye.batterRuns, 0);
  assert.equal(bye.bowlerRuns, 0);

  const legbye = classifyDelivery({ runs: 1, extraType: 'legbye' });
  assert.equal(legbye.isLegal, true);
  assert.equal(legbye.bowlerRuns, 0);

  const penalty = classifyDelivery({ runs: 5, extraType: 'penalty' });
  assert.equal(penalty.isDelivery, false);
  assert.equal(penalty.isLegal, false);
  assert.equal(penalty.bowlerRuns, 0);

  const overthrow = classifyDelivery({ runs: 6, batterRuns: 4, extraType: 'overthrow' });
  assert.equal(overthrow.batterRuns, 4);
  assert.equal(overthrow.extraRuns, 2);
  assert.equal(overthrow.bowlerRuns, 4); // overthrows are not charged to the bowler

  const runOutNoBall = classifyDelivery({
    runs: 1, batterRuns: 0, extraType: 'noball', wicket: true, wicketType: 'run out',
  });
  assert.equal(runOutNoBall.isWicket, true, 'run out on a no-ball is a valid dismissal');
  assert.equal(runOutNoBall.bowlerWicket, false, 'but is not credited to the bowler');
  assert.equal(runOutNoBall.isLegal, false);

  const caughtNoBall = classifyDelivery({
    runs: 1, extraType: 'noball', wicket: true, wicketType: 'caught',
  });
  assert.equal(caughtNoBall.isWicket, false, 'cannot be caught off a no-ball');

  const retired = classifyDelivery({ runs: 0, wicket: true, wicketType: 'retired out' });
  assert.equal(retired.isWicket, true);
  assert.equal(retired.bowlerWicket, false);

  const bowled = classifyDelivery({ runs: 0, wicket: true, wicketType: 'bowled' });
  assert.equal(bowled.bowlerWicket, true);
});

test('run rate with zero legal balls does not divide by zero', async () => {
  await resetMatch();
  const ball = await req('POST', '/api/matches/demo/simulate', { runs: 5, extra: 'penalty' }, adminToken);
  assert.ok([200, 201].includes(ball.status));
  assert.equal(ball.body.ball.scoreboard.runs, 5);
  assert.equal(ball.body.ball.scoreboard.legalBalls, 0);
  assert.equal(ball.body.ball.scoreboard.runRate, '0.00');
});

test('first-ball wide and no-ball lock predictions without changing legal balls', async () => {
  await resetMatch();
  const fan = await freshFan();
  const s0 = (await req('GET', '/api/matches/demo/predictions')).body.state;
  assert.equal(s0.openOver, 1);

  const wide = await req('POST', '/api/matches/demo/simulate', { runs: 1, extra: 'wide' }, adminToken);
  assert.equal(wide.body.ball.isLegal, false);
  assert.equal(wide.body.ball.scoreboard.legalBalls, 0);

  const s1 = (await req('GET', '/api/matches/demo/predictions')).body.state;
  assert.equal(s1.locked, true);
  assert.equal(s1.openOver, 2);
  const late = await req('POST', '/api/matches/demo/predictions', {
    innings: 1, over: 1, bucket: '0-5',
  }, fan);
  assert.equal(late.status, 409);

  await resetMatch();
  const nb = await req('POST', '/api/matches/demo/simulate', { runs: 1, extra: 'noball' }, adminToken);
  assert.equal(nb.body.ball.isLegal, false);
  assert.equal(nb.body.ball.scoreboard.legalBalls, 0);
  assert.equal((await req('GET', '/api/matches/demo/predictions')).body.state.openOver, 2);
});

test('six legal balls plus two wides complete the over with all runs counted', async () => {
  await resetMatch();
  const fan = await freshFan();
  assert.equal((await req('POST', '/api/matches/demo/predictions', {
    innings: 1, over: 1, bucket: '6-10',
  }, fan)).status, 201);

  await req('POST', '/api/matches/demo/simulate', { runs: 1, extra: 'wide' }, adminToken);
  await req('POST', '/api/matches/demo/simulate', { runs: 1, extra: 'wide' }, adminToken);
  for (let i = 0; i < 6; i++) {
    await req('POST', '/api/matches/demo/simulate', { runs: 1 }, adminToken);
  }
  assert.equal(await getLegalInOver('demo', 1, 1, 1), 6);
  assert.equal(await getOverRunTotal('demo', 1, 1, 1), 8); // 2 wides + 6 singles
  const picks = (await req('GET', '/api/matches/demo/predictions/1')).body;
  assert.equal(picks.actualRuns, 8);
  assert.equal(picks.predictions.find((p) => p.userId === fan.user?.id || p.bucket === '6-10').points, 10);
});

test('run out on a no-ball credits team wicket but not bowler wicket', async () => {
  await resetMatch();
  const b = await req('POST', '/api/matches/demo/simulate', {
    runs: 1, batterRuns: 0, extra: 'noball', wicket: true, wicketType: 'run out',
  }, adminToken);
  assert.ok([200, 201].includes(b.status));
  assert.equal(b.body.ball.isWicket, true);
  assert.equal(b.body.ball.bowlerWicket, false);
  assert.equal(b.body.ball.scoreboard.wickets, 1);
  assert.equal(b.body.ball.scoreboard.legalBalls, 0);
  const facts = await buildFacts('demo');
  assert.equal(facts.matchTotals.wickets, 1);
  assert.equal(facts.bowlers.reduce((s, x) => s + x.wickets, 0), 0);
});

test('boundary plus overthrow splits batter runs, extras and bowler runs', async () => {
  await resetMatch();
  const b = await req('POST', '/api/matches/demo/simulate', {
    runs: 6, batterRuns: 4, extra: 'overthrow',
  }, adminToken);
  assert.equal(b.body.ball.batterRuns, 4);
  assert.equal(b.body.ball.extraRuns, 2);
  assert.equal(b.body.ball.runs, 6);
  assert.equal(b.body.ball.bowlerRuns, 4);
  assert.equal(b.body.ball.scoreboard.runs, 6);
});

test('ten wickets end the innings immediately and block further balls', async () => {
  await resetMatch();
  config.inningsBalls = 36; // isolate wicket limit from the 1-over test default
  try {
  for (let i = 0; i < 10; i++) {
    const r = await req('POST', '/api/matches/demo/simulate', { runs: 0, wicket: true, wicketType: 'bowled' }, adminToken);
    assert.ok([200, 201].includes(r.status), `wicket ball ${i + 1}`);
  }
  const m = await getMatch('demo');
  assert.equal(m.status, 'innings_break');
  assert.equal(Number(m.target), 1); // 0 runs all out => target 1
  assert.equal(Number(m.first_innings_wickets), 10);
  assert.equal((await req('POST', '/api/matches/demo/simulate', { runs: 1 }, adminToken)).status, 409);
  assert.equal((await getInningsStats('demo', 1, 1)).wickets, 10);
  } finally { config.inningsBalls = 6; }
});

test('over limit ends innings, target chase ends match, tie is detected', async () => {
  await resetMatch();
  for (let i = 0; i < 6; i++) await req('POST', '/api/matches/demo/simulate', { runs: 2 }, adminToken);
  let m = await getMatch('demo');
  assert.equal(m.status, 'innings_break');
  assert.equal(Number(m.target), 13);

  await updateMatch('demo', { break_until: 0 }); // innings break elapsed
  await simulatorTick('demo');
  m = await getMatch('demo');
  assert.equal(m.status, 'live');
  assert.equal(Number(m.current_innings), 2);

  for (let i = 0; i < 6; i++) {
    const r = await req('POST', '/api/matches/demo/simulate', { runs: i < 5 ? 2 : 3 }, adminToken);
    if (![200, 201].includes(r.status)) break; // match ends as soon as target is reached
  }
  m = await getMatch('demo');
  assert.equal(m.status, 'complete');
  assert.match(m.result, /won by/);

  // Tie scenario: first innings 10, second innings exactly 9 with 10 wickets / over limit.
  await resetMatch();
  for (let i = 0; i < 6; i++) await req('POST', '/api/matches/demo/simulate', { runs: 1 }, adminToken);
  await updateMatch('demo', { target: 10, break_until: 0 });
  await simulatorTick('demo');
  for (let i = 0; i < 6; i++) await req('POST', '/api/matches/demo/simulate', { runs: i < 5 ? 1 : 4 }, adminToken);
  m = await getMatch('demo');
  assert.equal(m.status, 'complete');
  assert.equal(m.result, 'Match tied');
  assert.equal(matchResult(2, 10, 9, 3, 'India', 'Australia', 6, 6), 'Match tied');
});

test('concurrent prediction submissions accept only one and race with delivery safely', async () => {
  await resetMatch();
  const fan = await freshFan();
  const results = await Promise.all(Array.from({ length: 4 }, () =>
    req('POST', '/api/matches/demo/predictions', { innings: 1, over: 1, bucket: '0-5' }, fan)));
  assert.equal(results.filter((r) => r.status === 201).length, 1);
  assert.equal(results.filter((r) => r.status === 409).length, 3);

  await resetMatch();
  const fan2 = await freshFan();
  const [pred, delivery] = await Promise.all([
    req('POST', '/api/matches/demo/predictions', { innings: 1, over: 1, bucket: '6-10' }, fan2),
    req('POST', '/api/matches/demo/simulate', { runs: 0, extra: 'wide' }, adminToken),
  ]);
  assert.ok([200, 201].includes(delivery.status));
  assert.ok(pred.status === 201 || pred.status === 409, `prediction never 500s: got ${pred.status}`);
  if (pred.status === 201) {
    const picks = (await req('GET', '/api/matches/demo/predictions/1')).body.predictions;
    assert.equal(picks.length, 1, 'winning prediction is recorded exactly once');
  } else {
    assert.equal((await req('GET', '/api/matches/demo/predictions/1')).body.predictions.length, 0,
      'delivery won the race, so no late prediction is accepted');
  }
});

test('long outage replay delivers >2000 balls in order before replay_complete and live balls', async () => {
  await resetMatch();
  // Insert 2100 sequenced balls directly (no simulator side effects).
  for (let i = 0; i < 2100; i++) {
    await insertBall('demo', {
      cycle: 1, innings: 1, over: Math.floor(i / 6) + 1, ballInOver: (i % 6) + 1,
      batter: 'Batter', bowler: 'Bowler', runs: 1, batterRuns: 1, extraRuns: 0,
      extraType: null, isLegal: true, isDelivery: true, isWicket: false,
      wicketType: null, bowlerWicket: false, bowlerRuns: 1,
    });
  }
  const client = await openWs('matchId=demo&since=0');
  await waitUntil(() => client.messages.some((m) => m.type === 'replay_complete'), 10_000);
  const doneIndex = client.messages.findIndex((m) => m.type === 'replay_complete');
  const replayed = client.messages.slice(0, doneIndex).filter((m) => m.type === 'ball');
  assert.equal(replayed.length, 2100, 'complete replay, no 2000-ball truncation');
  assert.deepEqual(replayed.map((b) => b.seq), Array.from({ length: 2100 }, (_, i) => i + 1));

  const live = await req('POST', '/api/matches/demo/simulate', { runs: 4 }, adminToken);
  await waitUntil(() => client.messages.some((m) => m.type === 'ball' && m.seq === 2101));
  assert.ok(client.messages.findIndex((m) => m.type === 'ball' && m.seq === 2101) > doneIndex,
    'live ball arrives AFTER the complete replay');
  client.ws.close();
});

test('AI provider failure never stops ball delivery and falls back to grounded commentary', async () => {
  await resetMatch();
  const original = getLlm();
  const failing = {
    name: 'failing-test-provider',
    commentary: async () => { throw new Error('provider 429'); },
    moderate: async () => { throw new Error('provider timeout'); },
    ask: async () => { throw new Error('provider down'); },
    summary: async () => { throw new Error('provider down'); },
  };
  setLlm(failing);
  try {
    // Connect BEFORE simulating so the live commentary event is observed.
    const latest = (await req('GET', '/api/matches/demo/scoreboard')).body.scoreboard;
    const client = await openWs(`matchId=demo&since=${latest.lastSeq}`);
    await waitUntil(() => client.messages.some((m) => m.type === 'replay_complete'));

    const ball = await req('POST', '/api/matches/demo/simulate', { runs: 4 }, adminToken);
    assert.ok([200, 201].includes(ball.status));
    await waitUntil(() => client.messages.some((m) => m.type === 'commentary' && m.seq === ball.body.ball.seq));
    const line = client.messages.find((m) => m.type === 'commentary' && m.seq === ball.body.ball.seq).text;
    assert.match(line, /FOUR/);

    // Explicit moderation failure policies.
    const previousPolicy = config.llm.moderationFailurePolicy;
    config.llm.moderationFailurePolicy = 'rules-fallback';
    const fallback = await moderateWithPolicy('Go India!');
    assert.equal(fallback.allowed, true);
    assert.equal(fallback.source, 'rules-fallback');
    assert.equal((await moderateWithPolicy('You idiot')).allowed, false);

    config.llm.moderationFailurePolicy = 'strict';
    await assert.rejects(() => moderateWithPolicy('Go India!'), (e) => e.statusCode === 503);
    config.llm.moderationFailurePolicy = previousPolicy;
    client.ws.close();
  } finally {
    setLlm(original);
  }
});

test('ask endpoint enforces a per-user quota', async () => {
  await resetMatch();
  const fan = await freshFan();
  for (let i = 0; i < config.aiAskRateLimit; i++) {
    const r = await req('POST', '/api/matches/demo/ask', { question: 'What is the score?' }, fan);
    assert.equal(r.status, 200);
  }
  const over = await req('POST', '/api/matches/demo/ask', { question: 'What is the score?' }, fan);
  assert.equal(over.status, 429);
});

test.after(async () => { await app.close(); });
