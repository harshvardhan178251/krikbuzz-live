/* TCP proxy that adds realistic one-way latency + jitter to every WS/HTTP chunk.
   Usage: LATENCY_MS=40 JITTER_MS=20 node scripts/latency-proxy.mjs
          BASE_URL=http://127.0.0.1:4000 STAGES=50,100,500 npm run loadtest      */
import net from 'node:net';

const LISTEN = Number(process.env.PROXY_PORT || 4000);
const TARGET_PORT = Number(process.env.TARGET_PORT || 3000);
const TARGET_HOST = process.env.TARGET_HOST || '127.0.0.1';
const LATENCY = Number(process.env.LATENCY_MS || 40);
const JITTER = Number(process.env.JITTER_MS || 20);

net.createServer((client) => {
  // Per-connection latency keeps TCP chunks in order (jitter per chunk would
  // reorder frames and corrupt WebSocket streams).
  const connDelay = Math.max(0, LATENCY + (Math.random() - 0.5) * 2 * JITTER);
  const delay = () => connDelay;
  const upstream = net.connect(TARGET_PORT, TARGET_HOST);
  client.pause();
  upstream.on('connect', () => client.resume());
  client.on('error', () => upstream.destroy());
  upstream.on('error', () => client.destroy());

  const pipe = (from, to) => {
    from.on('data', (chunk) => {
      const d = delay();
      if (d <= 0) to.write(chunk);
      else setTimeout(() => { if (!to.destroyed) to.write(chunk); }, d);
    });
    from.on('end', () => setTimeout(() => to.end(), delay()));
  };
  pipe(client, upstream);
  pipe(upstream, client);
}).listen(LISTEN, '127.0.0.1', () => {
  console.log(`[latency-proxy] :${LISTEN} -> ${TARGET_HOST}:${TARGET_PORT}, one-way ${LATENCY}±${JITTER} ms`);
});
