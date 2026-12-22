/* Runs the progressive load test against BASE_URL (local or hosted) and writes
   a reproducible performance report with environment metadata.
   Usage: BASE_URL=https://your-host npm run benchmark                         */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const STAGES = process.env.STAGES || '50,100,200';
const DURATION_LABEL = process.env.TEST_DURATION || 'single-ball burst per stage';
const NETWORK = process.env.NETWORK_CONDITIONS || (BASE.includes('localhost') || BASE.includes('127.0.0.1')
  ? 'local loopback (no WAN latency)' : 'remote hosted URL (WAN)');

let raw;
try {
  raw = execFileSync(process.execPath, ['scripts/load-test.mjs'], {
    cwd: process.cwd(),
    env: { ...process.env, BASE_URL: BASE, STAGES },
    encoding: 'utf8',
  });
} catch (err) {
  console.error(err.stdout || err.message);
  process.exit(1);
}
// Strip npm header lines if invoked via npm, keep from first '{'.
const json = JSON.parse(raw.slice(raw.indexOf('{')));

const table = [
  '| Clients | p50 ms | p95 ms | p99 ms | Max ms | Wall ms | Heap MiB | RSS MiB | Slow closed | SLA |',
  '|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|',
  ...json.stages.map((s) =>
    `| ${s.clients} | ${s.p50Ms} | ${s.p95Ms} | ${s.p99Ms} | ${s.maxMs} | ${s.wallMs} | ${s.serverHeapMiB} | ${s.serverRssMiB} | ${s.slowClientsClosed} | ${s.sla} |`
  ),
].join('\n');

const md = `# Performance benchmark report

Generated: ${new Date().toISOString()}

## Test environment

- Target: **${BASE}**
- Network: ${NETWORK}
- Test duration / shape: ${DURATION_LABEL}
- Client: Node ${process.version} on ${os.platform()} ${os.release()} (${os.arch()})
- Report generated from \`npm run benchmark\` (\`scripts/benchmark-report.mjs\`)

## Fan-out latency (one ball broadcast to every connected WebSocket client)

${table}

## Interpretation and caveats

- These numbers measure **one ball's fan-out after the ball is committed**, not end-to-end WAN delivery from a fan's device, and not sustained throughput over hours.
- The 100,000-fan figure in \`SYSTEM_DESIGN.md\` is an **architectural capacity target derived from a resource model**, not a measured result. Do not present it as a benchmark.
- To validate the hosted link, run \`BASE_URL=https://<your-host> STAGES=50,100,200 npm run benchmark\` from a machine outside the server's network and attach the generated report.
- Sustained load, reconnect storms and LLM cost under real traffic still require production monitoring via \`GET /api/stats\`.
`;

fs.mkdirSync(path.join(process.cwd(), 'docs'), { recursive: true });
const out = path.join(process.cwd(), 'docs', 'PERFORMANCE_REPORT.md');
fs.writeFileSync(out, md);
console.log(md);
console.log(`\nSaved to ${out}`);
