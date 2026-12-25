import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

process.env.LLM_PROVIDER = 'mock';
process.env.LLM_KEY = '';
process.env.DB_PATH = './data/advanced-test.db';
process.env.JWT_SECRET = 'advanced-test-secret-01234567890123456789';
process.env.INNINGS_BALLS = '36';
process.env.SIMULATOR_ENABLED = 'false';

const root = path.resolve(process.cwd(), '..', '..');
for (const s of ['', '-wal', '-shm']) fs.rmSync(path.join(root, 'data', `advanced-test.db${s}`), { force: true });

const { buildServer } = await import('../src/server.ts');
const { getAllBalls, buildFacts } = await import('../src/db.ts');
const { ensureIntelligence } = await import('../src/intelligenceService.ts');
const { runAnalystTool } = await import('../src/analystTools.ts');
const { importHistoricalDeliveries, getHistoricalMatchups } = await import('../src/historical.ts');
const { computePlayerImpact, detectCriticalMoments, phaseOf } = await import('../src/intelligence.ts');
const { fullScorecard, comparePlayers } = await import('../src/scorecardFull.js');

const app = await buildServer({ logger: false });
await app.listen({ port: 0, host: '127.0.0.1' });
const base = `http://127.0.0.1:${app.server.address().port}`;

async function req(method, pathname, body, token) {
  const r = await fetch(base + pathname, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

const adminToken = (await req('POST', '/api/auth/login', {
  email: 'admin@krikbuzz.local', password: 'admin123',
})).body.token;
const fan = (await req('POST', '/api/auth/signup', {
  email: 'adv@example.com', password: 'secret123', name: 'Adv Fan',
})).body.token;

test('phase splits, expected-vs-actual, pressure index and explainable turning points', async () => {
  // Seed a realistic chase with wickets and boundaries.
  for (let i = 0; i < 14; i++) {
    await req('POST', '/api/matches/demo/simulate',
      i === 7 ? { runs: 0, wicket: true, wicketType: 'bowled' } : { runs: i % 3 === 0 ? 4 : 1 }, adminToken);
  }
  const balls = await getAllBalls('demo');
  const impact = computePlayerImpact(balls, 1, 36);
  assert.ok(impact.length > 0);
  assert.ok(impact.every((p) => typeof p.expected === 'number' && typeof p.aboveExpected === 'number'));
  assert.ok(impact.every((p) => p.phaseSplits.powerplay && p.phaseSplits.middle && p.phaseSplits.death));
  assert.equal(phaseOf(1, 36), 'powerplay');
  assert.equal(phaseOf(6, 36), 'death');

  const intel = await ensureIntelligence('demo');
  assert.ok(typeof intel.features.pressureIndex === 'number');
  const critical = detectCriticalMoments(balls, 1, 'India', 'Australia', 36);
  if (critical.length) {
    assert.ok(critical[0].explanation.length > 20);
    assert.ok(typeof critical[0].before === 'number' && typeof critical[0].after === 'number');
    assert.equal(critical[0].impact, Math.abs(critical[0].after - critical[0].before));
  }
});

test('historical CSV import powers historical batter-vs-bowler records', async () => {
  // Small fixture strictly for verifying the import/merge pipeline (not production training data).
  const csv = [
    'match_id,date,innings,over,batter,bowler,runs,batter_runs,is_wicket,bowler_wicket,is_legal,is_delivery',
    'h1,2025-01-01,1,1,Virat Kohli,Pat Cummins,4,4,0,0,1,1',
    'h2,2025-01-02,1,2,Virat Kohli,Pat Cummins,6,6,0,0,1,1',
    'h3,2025-01-03,1,3,Virat Kohli,Pat Cummins,0,0,1,1,1,1',
  ].join('\n');
  const csvPath = path.join(root, 'data', 'historical-fixture.csv');
  fs.writeFileSync(csvPath, csv);
  const result = await importHistoricalDeliveries(csvPath, 'pipeline-fixture');
  assert.equal(result.rowsProcessed, 3);
  const hist = await getHistoricalMatchups();
  assert.equal(hist.length, 1);
  assert.equal(hist[0].batter, 'Virat Kohli');
  assert.equal(hist[0].balls, 3);
  assert.equal(hist[0].runs, 10);
  assert.equal(hist[0].average, 10);
  assert.equal(hist[0].source, 'pipeline-fixture');

  await (await import('../src/intelligenceService.ts')).refreshIntelligence('demo');
  const hTool = runAnalystTool('What are the historical stats between Virat Kohli and Pat Cummins?', await buildFacts('demo'), await ensureIntelligence('demo'));
  assert.equal(hTool.tool, 'historical_stats');
  assert.match(hTool.answer, /10 runs in 3 balls/);
});

test('advanced scorecard, player comparison and turning-point timeline', async () => {
  const sc = await req('GET', '/api/matches/demo/scorecard/full');
  assert.equal(sc.status, 200);
  assert.ok(sc.body.scorecard.innings.length >= 1);
  const inn = sc.body.scorecard.innings[0];
  assert.ok(inn.battingCard.length > 0 && inn.bowlingCard.length > 0);
  assert.ok(Array.isArray(inn.fallOfWickets));
  assert.ok(Array.isArray(inn.partnerships));
  assert.ok(Array.isArray(inn.overByOver));
  assert.ok(typeof inn.extrasBreakdown.total === 'number');

  const intel = await ensureIntelligence('demo');
  if (intel.playerImpact.length >= 2) {
    const [a, b] = intel.playerImpact;
    const cmp = await req('POST', '/api/matches/demo/compare', { playerA: a.name, playerB: b.name });
    assert.equal(cmp.status, 200);
    assert.equal(cmp.body.players.length, 2);
  }
  const cm = await req('GET', '/api/matches/demo/critical-moments');
  assert.ok(Array.isArray(cm.body.criticalMoments));
});

test('notification preferences, generated alerts and follows', async () => {
  const prefs = await req('GET', '/api/notifications/preferences', null, fan);
  assert.equal(prefs.status, 200);
  assert.equal(prefs.body.preferences.wicket, true);
  const updated = await req('PUT', '/api/notifications/preferences', { overEnd: true, wpSwing: false }, fan);
  assert.equal(updated.body.preferences.overEnd, true);
  assert.equal(updated.body.preferences.wpSwing, false);

  await req('POST', '/api/matches/demo/simulate', { runs: 0, wicket: true, wicketType: 'caught' }, adminToken);
  await new Promise((r) => setTimeout(r, 200));
  const alerts = await req('GET', '/api/notifications', null, fan);
  assert.equal(alerts.status, 200);
  assert.ok(alerts.body.notifications.some((n) => n.type === 'wicket'));
  assert.ok(!alerts.body.notifications.some((n) => n.type === 'wpSwing'), 'respects user preferences');

  const followed = await req('POST', '/api/follows', { entityType: 'team', entityName: 'India' }, fan);
  assert.ok(followed.body.follows.some((f) => f.name === 'India'));
  const unfollowed = await req('DELETE', '/api/follows', { entityType: 'team', entityName: 'India' }, fan);
  assert.equal(unfollowed.body.follows.length, 0);
});

test('AI Match Analyst evaluation dataset: factual accuracy and unsupported refusal', async () => {
  const facts = await buildFacts('demo');
  const intel = await ensureIntelligence('demo');
  const dataset = [
    ['Who is the top scorer?', 'sql_player_aggregation', false],
    ['What is the score?', 'scorecard', false],
    ['What is the win probability?', 'ml_inference', false],
    ['Which bowler has the best economy?', 'sql_bowler_stats', false],
    ['Which batter has the highest strike rate?', 'sql_batter_stats', false],
    ['What is the momentum?', 'momentum_analysis', false],
    ['Compare both teams', 'team_stats', false],
    ['Explain the match situation', 'match_situation', false],
    ['Who has the best player impact?', 'player_impact', false],
    ['Which overs changed the match?', 'momentum_analysis', false],
    ['What happens if India loses two wickets?', 'scenario_model', true],
    ['What is the weather in Delhi?', null, false],
    ['What is the price of petrol?', null, false],
  ];
  let correct = 0;
  let unsupportedRefused = 0;
  const unsupported = dataset.filter(([, tool]) => tool === null);
  for (const [question, expectedTool, hypothetical] of dataset) {
    const r = runAnalystTool(question, facts, intel);
    if (expectedTool === null) {
      if (r === null || /don't have that data/i.test(r.answer)) unsupportedRefused++;
    } else if (r && r.tool === expectedTool && r.hypothetical === hypothetical) {
      assert.ok(r.answer.length > 5);
      if (hypothetical) assert.match(r.answer, /Model-based scenario/);
      correct++;
    }
  }
  const supported = dataset.length - unsupported.length;
  const accuracy = correct / supported;
  const refusalRate = unsupportedRefused / unsupported.length;
  console.log(`[analyst eval] supported=${correct}/${supported} (${(accuracy * 100).toFixed(1)}%), unsupported_refused=${unsupportedRefused}/${unsupported.length}`);
  assert.ok(accuracy >= 0.9, 'analyst factual tool accuracy');
  assert.equal(refusalRate, 1, 'all unsupported questions refused');
});

test('ML status endpoint reports honest model state', async () => {
  const status = await req('GET', '/api/ml/status');
  assert.equal(status.status, 200);
  assert.equal(status.body.trainedModelLoaded, false);
  assert.equal(status.body.activeModel, 'resource-logistic-v2');
});

test.after(async () => {
  await app.close();
  fs.rmSync(path.join(root, 'data', 'historical-fixture.csv'), { force: true });
});
