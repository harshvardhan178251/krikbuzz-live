import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import { config, isProduction } from './config.js';
import { bus } from './bus.js';
import { rateLimiter } from './ratelimit.js';
import { initDb, seed, setCommentaryPublisher, setEventPublisher, flushOutbox } from './db.js';
import { closeSql } from './sql.js';
import { vercelClient } from './vercelDb.js';
import { registerRoutes } from './routes.js';
import { registerWebSocket } from './ws.js';
import { startSimulator, stopSimulator } from './simulator.js';

export type BuildOptions = { logger?: boolean };

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendWebFile(reply: any, name: string, cache = 'public, max-age=300') {
  const file = path.join(config.webDir, name);
  if (!fs.existsSync(file)) {
    return reply.code(404).send({ error: `Missing web asset: ${name}` });
  }
  return reply
    .header('cache-control', cache)
    .type(MIME[path.extname(name)] ?? 'application/octet-stream')
    .send(fs.readFileSync(file));
}

function registerWeb(app: FastifyInstance) {
  app.get('/', async (_req, reply) => sendWebFile(reply, 'index.html', 'no-cache'));
  app.get('/index.html', async (_req, reply) => sendWebFile(reply, 'index.html', 'no-cache'));
  for (const name of ['app.js', 'styles.css', 'manifest.webmanifest', 'icon.svg', 'offline.html']) {
    app.get(`/${name}`, async (_req, reply) =>
      sendWebFile(reply, name, name === 'app.js' || name === 'styles.css' ? 'no-cache' : 'public, max-age=3600')
    );
  }
  // Service worker must never be cached, otherwise updates never reach fans.
  app.get('/sw.js', async (_req, reply) =>
    sendWebFile(reply, 'sw.js', 'no-cache, no-store, must-revalidate')
  );
  app.get('/favicon.ico', async (_req, reply) => sendWebFile(reply, 'icon.svg', 'public, max-age=3600'));
}

export async function buildServer(options: BuildOptions = {}): Promise<FastifyInstance> {
  // Use Vercel Postgres if VERCEL_POSTGRES_URL is set (serverless), otherwise SQLite
  if (process.env.VERCEL_POSTGRES_URL) {
    console.log('[db] Using Vercel Postgres');
    // Initialize Vercel Postgres - the client is already configured in vercelDb.ts
    // No explicit init needed; sql() function handles connections per query
  } else {
    await initDb();
  }
  await seed();
  setCommentaryPublisher((matchId, seq, text, lang = 'en', style = 'professional') => {
    bus.publish(matchId, 'commentary', { seq, text, lang, style });
  });
  setEventPublisher((matchId, type, payload) => bus.publish(matchId, type, payload));

  await bus.init();
  await rateLimiter.init();

  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 1024 * 1024,
    trustProxy: true,
  });

  await app.register(cors, {
    origin: config.corsOrigin ? config.corsOrigin.split(',').map((s) => s.trim()) : !isProduction,
    credentials: !!config.corsOrigin,
  });
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });

  // Cheap, generic hardening headers. CSP allows only same-origin assets and
  // same-origin (upgraded) WebSocket connections; no inline scripts.
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'SAMEORIGIN');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('content-security-policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
      "connect-src 'self' ws: wss:; manifest-src 'self'; worker-src 'self'; object-src 'none'; " +
      "base-uri 'self'; frame-ancestors 'self'");
    return payload;
  });

  // Protect expensive write/AI endpoints from a single hostile IP. Reads stay
  // unlimited so scoreboard polling and 50-client reconnect storms are not hurt.
  app.addHook('onRequest', async (req, reply) => {
    const route = req.url.split('?')[0];
    if (req.method !== 'POST' || !route.startsWith('/api/')) return;
    const result = await rateLimiter.check(`api-post:${req.ip}`, config.apiRateLimit, 60_000);
    if (!result.allowed) {
      return reply.code(429).send({
        error: 'Too many requests',
        retryAfterMs: Math.ceil(result.retryAfterMs),
      });
    }
  });

  registerRoutes(app);
  await registerWebSocket(app);
  registerWeb(app);

  app.setErrorHandler((err, _req, reply) => {
    const code = (err as any).statusCode;
    const status = typeof code === 'number' && code >= 400 && code <= 599 ? code : 500;
    if (status >= 500) console.error('[error]', err);
    reply.code(status).send({
      error: status !== 503 && status >= 500 ? 'Internal server error' : ((err as any).message || 'Request failed'),
    });
  });

  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/') || req.url.startsWith('/ws')) {
      return reply.code(404).send({ error: 'Not found' });
    }
    return sendWebFile(reply, 'index.html', 'no-cache');
  });

  return app;
}

let outboxTimer: ReturnType<typeof setInterval> | null = null;

export async function start() {
  const app = await buildServer({ logger: config.logLevel === 'debug' });
  await app.listen({ port: config.port, host: config.host });
  // Safety net: anything that failed to publish on the hot path is retried here.
  let flushing = false;
  outboxTimer = setInterval(() => {
    if (flushing) return;
    flushing = true;
    void flushOutbox().catch(() => {}).finally(() => { flushing = false; });
  }, 1000);
  outboxTimer.unref?.();
  console.log(`[krikbuzz] listening on http://${config.host}:${config.port}`);
  await startSimulator();
  return app;
}

export async function shutdown(app?: FastifyInstance) {
  if (outboxTimer) clearInterval(outboxTimer);
  outboxTimer = null;
  stopSimulator();
  try { await flushOutbox(); } catch { /* best effort on shutdown */ }
  await app?.close();
  // Only close SQLite; Vercel Postgres is managed by the platform
  if (!process.env.VERCEL_POSTGRES_URL) { await closeSql(); }
}
