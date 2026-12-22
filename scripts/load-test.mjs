/* Progressive WebSocket load test with p50/p95/p99 delivery latency,
   throughput and server memory. Start the server first, then: npm run loadtest

   Env: BASE_URL, STAGES (default "50,100,200"), ADMIN_EMAIL, ADMIN_PASSWORD   */
import WebSocket from 'ws';

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const WS_BASE = BASE.replace(/^http/, 'ws') + '/ws';
const STAGES = (process.env.STAGES || '50,100,200').split(',').map((s) => Number(s.trim())).filter(Boolean);
const EMAIL = process.env.ADMIN_EMAIL || 'admin@krikbuzz.local';
const PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';

async function request(method, path, body, token) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

function openClient(query) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${WS_BASE}?${query}`);
    const client = { ws, replayDone: false, arrivals: new Map() };
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'replay_complete') client.replayDone = true;
        if (msg.type === 'ball') client.arrivals.set(msg.seq, Date.now());
      } catch { /* ignore */ }
    });
    ws.on('error', reject);
    ws.on('open', () => resolve(client));
  });
}

async function until(predicate, timeout = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('timeout waiting for condition');
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

const health = await request('GET', '/api/health');
if (health.status !== 200) throw new Error(`Server not healthy at ${BASE}`);

const login = await request('POST', '/api/auth/login', { email: EMAIL, password: PASSWORD });
if (login.status !== 200) throw new Error('Admin login failed — are admin credentials configured?');
const token = login.body.token;

const results = [];
for (const clients of STAGES) {
  const balls = await request('GET', '/api/matches/demo/balls?since=0&limit=1');
  const since = balls.body.balls.at(-1)?.seq ?? 0;

  const conn = await Promise.all(Array.from({ length: clients }, () => openClient(`matchId=demo&since=${since}`)));
  await Promise.all(conn.map((c) => until(() => c.replayDone)));

  const t0 = Date.now();
  const ball = await request('POST', '/api/matches/demo/simulate', { runs: 4 }, token);
  if (ball.status !== 200) throw new Error(`simulate failed: ${JSON.stringify(ball.body)}`);
  const seq = ball.body.ball.seq;

  await Promise.all(conn.map((c) => until(() => c.arrivals.has(seq))));
  const latencies = conn.map((c) => c.arrivals.get(seq) - t0).sort((a, b) => a - b);
  const wallMs = Date.now() - t0;
  const stats = (await request('GET', '/api/stats')).body;

  results.push({
    clients,
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    p99Ms: percentile(latencies, 99),
    maxMs: latencies.at(-1),
    wallMs,
    throughputBallsPerSec: Number((1 / Math.max(wallMs / 1000, 0.001)).toFixed(1)),
    serverHeapMiB: Math.round((stats.memory?.heapUsed ?? 0) / 1024),
    serverRssMiB: Math.round((stats.memory?.rss ?? 0) / 1024),
    slowClientsClosed: stats.sockets?.slowClientsClosed ?? 0,
    sla: latencies.at(-1) < 1000 ? 'PASS' : 'FAIL',
  });

  conn.forEach((c) => c.ws.close());
  await new Promise((r) => setTimeout(r, 120));
}

console.log(JSON.stringify({ server: BASE, stages: results }, null, 2));
process.exit(results.every((r) => r.sla === 'PASS') ? 0 : 1);
