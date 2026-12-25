import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

process.env.LLM_PROVIDER = 'mock';
process.env.LLM_KEY = '';
process.env.DB_PATH = './data/provider-test.db';
process.env.JWT_SECRET = 'provider-test-secret-01234567890123456789';
process.env.DATA_MODE = 'external';
process.env.SIMULATOR_ENABLED = 'false';

const root = path.resolve(process.cwd(), '..', '..');
for (const s of ['', '-wal', '-shm']) fs.rmSync(path.join(root, 'data', `provider-test.db${s}`), { force: true });

// Mock Sportmonks v3 HTTP server: supports delayed feed, outage, duplicates and corrections.
let deliveries = [];
let outage = false;
let authFailures = 0;
const mock = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (outage) { res.writeHead(503, { 'content-type': 'application/json' }); res.end('{}'); return; }
  if (url.searchParams.get('api_token') !== 'test-key') {
    authFailures++;
    res.writeHead(401, { 'content-type': 'application/json' }); res.end('{}'); return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  if (url.pathname === '/v3/cricket/matches') {
    res.end(JSON.stringify({ data: [{
      id: 'sm-100', name: 'India vs Australia (Licensed Feed)', starting_at: new Date().toISOString(),
      status: 'live', home_team: { name: 'India' }, away_team: { name: 'Australia' },
    }] }));
    return;
  }
  if (url.pathname === '/v3/cricket/matches/sm-100/commentary') {
    const after = Number(url.searchParams.get('after') ?? 0); // epoch ms
    const data = deliveries.filter((d) => Date.parse(d.updated_at) > after);
    res.end(JSON.stringify({ data }));
    return;
  }
  res.end('{}');
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockBase = `http://127.0.0.1:${mock.address().port}/v3/cricket`;

const { buildServer } = await import('../src/server.ts');
const { SportmonksProvider, mapSportmonksMatch, mapSportmonksDelivery } = await import('../src/providers/sportmonks.ts');
const { setProvider, applyExternalDelivery, mapExternalMatch, pollExternalProvider, getProviderState } = await import('../src/providerService.ts');
const { getAllBalls, getSql } = await import('../src/db.ts');

const app = await buildServer({ logger: false });
await app.listen({ port: 0, host: '127.0.0.1' });
const base = `http://127.0.0.1:${app.server.address().port}`;
setProvider(new SportmonksProvider(mockBase, 'test-key'));

test('Sportmonks mapping preserves IDs, timestamps, extras and wicket credit', () => {
  const m = mapSportmonksMatch({ id: 'sm-100', starting_at: '2026-01-01T00:00:00Z', home_team: { name: 'India' }, away_team: { name: 'Australia' } });
  assert.equal(m.externalId, 'sm-100');
  assert.equal(m.teamA, 'India');
  assert.equal(new Date(m.startTime).toISOString(), '2026-01-01T00:00:00.000Z');

  const d = mapSportmonksDelivery({
    id: 'del-1', match_id: 'sm-100', innings: 1, over: 1, ball: 1,
    batter: 'Rohit Sharma', bowler: 'Pat Cummins', runs: 4, batter_runs: 4,
    extra_type: 'overthrow', wicket: false, updated_at: '2026-01-01T00:00:05Z',
  });
  assert.equal(d.externalDeliveryId, 'del-1');
  assert.equal(d.bowlerRuns, 4);
  assert.equal(mapSportmonksDelivery({ id: 'del-x', runs: 1, updated_at: '2026-01-01T00:00:06Z' }).sourceTimestamp, Date.parse('2026-01-01T00:00:06Z'));
});

test('external match ID mapping, duplicate-delivery detection and source indicator', async () => {
  await mapExternalMatch('sm-100', 'demo', 'demo');
  const provider = new SportmonksProvider(mockBase, 'test-key');
  const liveMatches = await provider.fetchMatches();
  assert.equal(liveMatches.length, 1);
  assert.equal(liveMatches[0].externalId, 'sm-100');

  const d = {
    externalDeliveryId: 'del-1', externalMatchId: 'sm-100', innings: 1, over: 1, ballInOver: 1,
    batter: 'Rohit Sharma', bowler: 'Pat Cummins', runs: 4, batterRuns: 4,
    extraRuns: 0, extraType: null, isLegal: true, isDelivery: true, isWicket: false,
    wicketType: null, bowlerWicket: false, bowlerRuns: 4,
    sourceTimestamp: Date.now() - 2500, revision: 0,
  };
  const first = await applyExternalDelivery('demo', d);
  assert.equal(first.action, 'inserted');
  const dup = await applyExternalDelivery('demo', d);
  assert.equal(dup.action, 'duplicate');
  assert.equal(dup.seq, first.seq);

  const balls = await getAllBalls('demo');
  assert.equal(balls.length, 1, 'duplicate did not create a second ball');
  const state = await getProviderState('demo');
  assert.equal(state.duplicatesIgnored, 1);
  assert.ok(state.lastSourceTimestamp && state.lastUpdatedAt);
  assert.ok(state.feedLagMs >= 2000, 'delayed feed is reported');

  const src = (await (await fetch(`${base}/api/matches/demo/source`)).json()).source;
  assert.equal(src.status, 'ok');
  assert.ok(src.lastSourceTimestamp);
});

test('provider score correction updates existing ball and recomputes running totals', async () => {
  const before = (await getAllBalls('demo')).at(-1);
  // Provider revises delivery del-1 from 4 runs to 6 runs.
  const revised = {
    externalDeliveryId: 'del-1', externalMatchId: 'sm-100', innings: 1, over: 1, ballInOver: 1,
    batter: 'Rohit Sharma', bowler: 'Pat Cummins', runs: 6, batterRuns: 6,
    extraRuns: 0, extraType: null, isLegal: true, isDelivery: true, isWicket: false,
    wicketType: null, bowlerWicket: false, bowlerRuns: 6,
    sourceTimestamp: Date.now(), revision: 1,
  };
  const res = await applyExternalDelivery('demo', revised);
  assert.equal(res.action, 'corrected');
  assert.equal(res.seq, before.seq, 'correction does NOT allocate a new seq');

  const balls = await getAllBalls('demo');
  assert.equal(balls.length, 1);
  assert.equal(balls[0].runs, 6);
  assert.equal(balls[0].scoreboard.runs, 6);
  const corrections = (await (await fetch(`${base}/api/matches/demo/corrections`)).json()).corrections;
  assert.equal(corrections.length, 1);
  assert.equal(corrections[0].beforeRuns, 4);
  assert.equal(corrections[0].afterRuns, 6);
  assert.equal((await getProviderState('demo')).correctionsApplied, 1);
});

test('provider outage is reported and never fabricates deliveries', async () => {
  outage = true;
  const before = (await getAllBalls('demo')).length;
  const r = await pollExternalProvider('demo');
  assert.equal(r.status, 'outage');
  assert.equal((await getAllBalls('demo')).length, before);
  const state = await getProviderState('demo');
  assert.equal(state.status, 'degraded');
  assert.ok(state.lastError);
  const second = await pollExternalProvider('demo');
  assert.equal(second.status, 'outage');
  assert.equal((await getProviderState('demo')).status, 'outage');
  outage = false;

  // Recovery
  deliveries = [{
    id: 'del-2', match_id: 'sm-100', innings: 1, over: 1, ball: 2,
    batter: 'Shubman Gill', bowler: 'Pat Cummins', runs: 1, batter_runs: 1,
    updated_at: new Date(Date.now() + 3000).toISOString(), // newer than state checkpoint
  }];
  const recovered = await pollExternalProvider('demo');
  assert.equal(recovered.status, 'ok');
  assert.equal(recovered.processed, 1);
  assert.equal((await getProviderState('demo')).status, 'ok');
  const balls = await getAllBalls('demo');
  assert.equal(balls.length, before + 1);
  assert.equal(balls.at(-1).scoreboard.runs, 7);
});

test.after(async () => { await app.close(); await new Promise((r) => mock.close(r)); });
