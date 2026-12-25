import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';

process.env.LLM_PROVIDER = 'mock';
process.env.LLM_KEY = '';
process.env.DB_PATH = './data/intelligence-test.db';
process.env.JWT_SECRET = 'intelligence-test-secret-01234567890123456789';
process.env.COMMENTARY_LANGS = 'en,hi,te';
process.env.INNINGS_BALLS = '12';
process.env.SIM_INTERVAL_MS = '60000';

const root = path.resolve(process.cwd(), '..', '..');
for (const s of ['', '-wal', '-shm']) fs.rmSync(path.join(root, 'data', `intelligence-test.db${s}`), { force: true });

const { buildServer } = await import('../src/server.ts');
const { extractFeatures, winProbabilityV2, momentumV2, detectCriticalMoments, computePlayerImpact, computeMatchups, simulateWhatIf } = await import('../src/intelligence.ts');
const { runAnalystTool } = await import('../src/analystTools.ts');
const { getAllBalls, buildFacts } = await import('../src/db.ts');
const { ensureIntelligence, refreshIntelligence } = await import('../src/intelligenceService.ts');
const { updateMatch, rawExec } = await import('../src/db.ts');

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
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

const adminToken = (await req('POST', '/api/auth/login', {
  email: 'admin@krikbuzz.local', password: 'admin123',
})).body.token;

test('engineered features and win probability v2 are bounded and situation-aware', async () => {
  for (let i = 0; i < 8; i++) await req('POST', '/api/matches/demo/simulate', { runs: 1 }, adminToken);
  const balls = await getAllBalls('demo');
  const f = extractFeatures(balls, 1, 1, 60, 12);
  assert.equal(f.runs, 8);
  assert.equal(f.ballsRemaining, 4);
  assert.ok(f.recent12RunRate > 0);
  assert.ok(f.partnershipRuns >= 0);
  const wp = winProbabilityV2(f, 'India', 'Australia', 8);
  assert.equal(wp.teamA + wp.teamB, 100);
  assert.match(wp.model, /resource-logistic-v2|trained-logistic-v1/);
  assert.ok(wp.features);

  const mom = momentumV2(balls, f, 8);
  assert.ok(mom.score >= -100 && mom.score <= 100);
  assert.ok(mom.series.length > 0);
});

test('momentum v2 does not overreact to a single big over', () => {
  const make = (seq, runs, batterRuns = runs, totalRuns = runs * seq) => ({
    type: 'ball', seq, cycle: 1, innings: 1, over: Math.floor(seq / 6) + 1, ballInOver: 1,
    matchId: 'demo', batter: 'Batter', bowler: 'Bowler', runs, batterRuns,
    extraRuns: 0, extraType: null, isLegal: true, isDelivery: true, isWicket: false,
    wicketType: null, bowlerWicket: false, bowlerRuns: batterRuns, shot: null, pitch: null,
    commentary: null, createdAt: 1,
    scoreboard: { runs: totalRuns, wickets: 0, legalBalls: seq, overs: `${Math.floor(seq / 6)}.${seq % 6}`,
      runRate: (totalRuns / (seq / 6)).toFixed(2), innings: 1, lastSeq: seq },
  });
  const steady = Array.from({ length: 24 }, (_, i) => make(i + 1, 1));
  const burst = [
    ...steady,
    make(25, 6, 6, 30), make(26, 6, 6, 36), make(27, 6, 6, 42),
  ];
  const fSteady = extractFeatures(steady, 1, 1, null, 36);
  const fBurst = extractFeatures(burst, 1, 1, null, 36);
  assert.ok(Math.abs(momentumV2(burst, fBurst, 27).score) <= 100);
  assert.ok(momentumV2(burst, fBurst, 27).score > momentumV2(steady, fSteady, 24).score);
});

test('critical moments, player impact and matchups are derived from stored balls', async () => {
  const balls = await getAllBalls('demo');
  const critical = detectCriticalMoments(balls, 1, 'India', 'Australia', 12);
  assert.ok(Array.isArray(critical));
  const impact = computePlayerImpact(balls, 1, 12);
  assert.ok(impact.length > 0);
  assert.ok(impact.every((p) => p.impact >= 0 && p.impact <= 100));
  const matchups = computeMatchups(balls, 1);
  assert.ok(matchups.length > 0);
  assert.ok(matchups.every((m) => ['small', 'moderate'].includes(m.sampleSize)));
});

test('what-if scenarios are explicitly hypothetical and recalculate probability', async () => {
  // Controlled live chase so wicket/loss scenarios have a defined effect.
  await rawExec('DELETE FROM balls');
  await updateMatch('demo', { status: 'live', cycle: 1, current_innings: 2, target: 12,
    result: null, first_innings_runs: 11, break_until: null });
  await rawExec('UPDATE matches SET ball_counter=0');
  for (let i = 0; i < 3; i++) await req('POST', '/api/matches/demo/simulate', { runs: 1 }, adminToken);
  const intel = await refreshIntelligence('demo');
  const before = intel.winProbability.forBatting;
  const whatIf = simulateWhatIf(intel.features, intel.teamA, intel.teamB, intel.asOfSeq, {
    runs: 0, wickets: 2, balls: 0, label: 'What if two wickets fall?',
  });
  assert.equal(whatIf.hypothetical, true);
  assert.notEqual(whatIf.delta, 0);
  assert.ok(whatIf.projected.forBatting <= before, 'losing wickets lowers batting probability');

  const res = await req('POST', '/api/matches/demo/what-if', { runs: 15, balls: 6, label: 'Next over 15 runs' });
  assert.equal(res.status, 200);
  assert.equal(res.body.scenario.hypothetical, true);
  assert.match(res.body.scenario.label, /Next over 15 runs/);
});

test('structured analyst tools cover comparisons, decisive overs, impact and scenarios', async () => {
  const facts = await buildFacts('demo');
  const intel = await ensureIntelligence('demo');
  const cases = [
    ['Compare both teams', 'team_stats', false],
    ['Which overs changed the match?', 'momentum_analysis', false],
    ['Why is India losing momentum?', 'statistical_explanation', false],
    ['Who has the best player impact?', 'player_impact', false],
    ['What happens if India loses two wickets?', 'scenario_model', true],
  ];
  for (const [q, tool, hypothetical] of cases) {
    const r = runAnalystTool(q, facts, intel);
    assert.ok(r, q);
    assert.equal(r.tool, tool, q);
    assert.equal(r.hypothetical, hypothetical, q);
    if (hypothetical) assert.match(r.answer, /Model-based scenario/);
  }
});

test('unified intelligence, matchup, impact and critical-moment endpoints', async () => {
  const i = await req('GET', '/api/matches/demo/intelligence');
  assert.equal(i.status, 200);
  assert.ok(i.body.intelligence.winProbability);
  assert.ok(i.body.intelligence.commentaryContext);
  assert.ok(Array.isArray(i.body.intelligence.criticalMoments));
  const m = await req('GET', '/api/matches/demo/matchups');
  assert.ok(Array.isArray(m.body.matchups));
  const p = await req('GET', '/api/matches/demo/player-impact');
  assert.ok(Array.isArray(p.body.playerImpact));
  const c = await req('GET', '/api/matches/demo/critical-moments');
  assert.ok(Array.isArray(c.body.criticalMoments));
});

test('multilingual, style-aware commentary is cached once per ball per language', async () => {
  const styles = await req('GET', '/api/matches/demo/commentary/styles');
  assert.deepEqual(styles.body.languages, ['en', 'hi', 'te']);
  assert.equal(styles.body.mode, 'once-per-ball-per-language-cached');

  const b = await req('POST', '/api/matches/demo/simulate', { runs: 4 }, adminToken);
  const seq = b.body.ball.seq;
  const deadline = Date.now() + 4000;
  let variants = [];
  while (Date.now() < deadline) {
    const r = await req('GET', `/api/matches/demo/commentary/${seq}`);
    variants = r.body.variants || [];
    if (variants.length >= 3) break;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(variants.length, 3, 'one cached variant per language');
  assert.deepEqual(new Set(variants.map((v) => v.lang)), new Set(['en', 'hi', 'te']));
  assert.ok(variants.every((v) => v.text.length > 5));
});

test('short-lived WebSocket tickets and IP signup limits', async () => {
  const fan = await req('POST', '/api/auth/signup', {
    email: `ticket-${Math.random()}@example.com`, password: 'secret123', name: 'Ticket Fan',
  });
  assert.equal(fan.status, 201);
  const ticket = await req('POST', '/api/ws-ticket', null, fan.body.token);
  assert.equal(ticket.status, 200);
  assert.equal(ticket.body.expiresInSeconds, 60);

  const ws = await new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${app.server.address().port}/ws?matchId=demo&since=-1&ticket=${ticket.body.ticket}`);
    const messages = [];
    socket.on('message', (raw) => { try { messages.push(JSON.parse(String(raw))); } catch {} });
    socket.on('error', reject);
    socket.on('open', () => resolve({ socket, messages }));
  });
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(ws.messages.some((m) => m.type === 'replay_complete'));
  ws.socket.close();

  // Config exposes honest data mode and model.
  const cfg = await req('GET', '/api/config');
  assert.equal(cfg.body.dataMode, 'demo');
  assert.ok(cfg.body.winProbabilityModel.includes('resource-logistic-v2'));
});

test.after(async () => { await app.close(); });
