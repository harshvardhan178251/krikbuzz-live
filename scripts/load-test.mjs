/* Demonstrates the realtime SLA: N clients, one ball, measure fan-out latency.
   Start the server first, then: npm run loadtest                              */
import WebSocket from 'ws';

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const WS_BASE = BASE.replace(/^http/, 'ws') + '/ws';
const CLIENTS = Number(process.env.CLIENTS || 50);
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

const health = await request('GET', '/api/health');
if (health.status !== 200) throw new Error(`Server not healthy at ${BASE}`);

const login = await request('POST', '/api/auth/login', { email: EMAIL, password: PASSWORD });
if (login.status !== 200) throw new Error('Admin login failed');
const token = login.body.token;

const balls = await request('GET', '/api/matches/demo/balls?since=0');
const since = balls.body.balls.at(-1)?.seq ?? 0;

const clients = await Promise.all(Array.from({ length: CLIENTS }, () => new Promise((resolve, reject) => {
  const ws = new WebSocket(`${WS_BASE}?matchId=demo&since=${since}`);
  const seen = [];
  ws.on('message', (raw) => { try { seen.push(JSON.parse(String(raw))); } catch {} });
  ws.on('error', reject);
  ws.on('open', () => resolve({ ws, seen }));
})));

async function until(predicate, timeout = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('timeout');
}

await Promise.all(clients.map((c) => until(() => c.seen.some((m) => m.type === 'replay_complete'))));

const ball = await request('POST', '/api/matches/demo/simulate', { runs: 4 }, token);
if (ball.status !== 200) throw new Error(`simulate failed: ${JSON.stringify(ball.body)}`);
const seq = ball.body.ball.seq;

const start = Date.now();
await Promise.all(clients.map((c) => until(() => c.seen.some((m) => m.type === 'ball' && m.seq === seq), 2000)));
const elapsed = Date.now() - start;

console.log(JSON.stringify({
  clients: CLIENTS,
  ballSeq: seq,
  fanOutMs: elapsed,
  sla: elapsed < 1000 ? 'PASS (<1s)' : 'FAIL',
  server: BASE,
}, null, 2));

clients.forEach((c) => c.ws.close());
process.exit(elapsed < 1000 ? 0 : 1);
