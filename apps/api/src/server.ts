import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import { config } from './config.js';
import { bus } from './bus.js';
import { rateLimiter } from './ratelimit.js';
import { seed, setCommentaryPublisher } from './db.js';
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
  seed();
  setCommentaryPublisher((matchId, seq, text) => {
    bus.publish(matchId, 'commentary', { seq, text });
  });

  await bus.init();
  await rateLimiter.init();

  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 1024 * 1024,
    trustProxy: true,
  });

  await app.register(cors, { origin: true, credentials: true });
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });

  registerRoutes(app);
  await registerWebSocket(app);
  registerWeb(app);

  app.setErrorHandler((err, _req, reply) => {
    const status = typeof (err as any).statusCode === 'number' && (err as any).statusCode < 500
      ? (err as any).statusCode
      : 500;
    if (status >= 500) console.error('[error]', err);
    reply.code(status).send({
      error: status >= 500 ? 'Internal server error' : ((err as any).message || 'Request failed'),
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

export async function start() {
  const app = await buildServer();
  await app.listen({ port: config.port, host: config.host });
  console.log(`[krikbuzz] listening on http://${config.host}:${config.port}`);
  await startSimulator();
  return app;
}

export async function shutdown(app?: FastifyInstance) {
  stopSimulator();
  await app?.close();
}
