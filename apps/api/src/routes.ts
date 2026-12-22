import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  signupSchema, loginSchema, predictionSchema, chatSchema, askSchema, simulateSchema,
} from './contracts.js';
import {
  createUser, getUserByEmail, publicUser, listMatches, getMatch, matchSummary,
  getBallsSince, getPredictionState, insertPrediction, getPrediction,
  getLeaderboard, getOverPredictions, getOverRunTotal, insertChat, listChat,
  buildFacts, getInningsSummary, getSnapshot, getOutboxPendingCount,
} from './db.js';
import { hashPassword, verifyPassword, signToken, authenticate, requireAdmin, requestUser } from './auth.js';
import { rateLimiter } from './ratelimit.js';
import { getLlm, moderateWithPolicy } from './ai.js';
import { bus } from './bus.js';
import { recordBall, getSimulatorHealth } from './simulator.js';
import { queueStats } from './jobs.js';
import { socketStats } from './ws.js';
import { config } from './config.js';

function parse<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    const msg = result.error.issues[0]?.message ?? 'Invalid request';
    throw Object.assign(new Error(msg), { statusCode: 400 });
  }
  return result.data;
}

async function requireMatch(id: string) {
  const match = await getMatch(id);
  if (!match) throw Object.assign(new Error('Match not found'), { statusCode: 404 });
  return match;
}

export function registerRoutes(app: FastifyInstance) {
  /* -------------------------------- health -------------------------------- */
  app.get('/api/health', async () => ({ status: 'ok' }));

  /* --------------------------------- auth ---------------------------------- */
  app.post('/api/auth/signup', async (req, reply) => {
    const body = parse(signupSchema, req.body);
    const email = body.email.toLowerCase();
    if (await getUserByEmail(email)) {
      return reply.code(409).send({ error: 'An account with that email already exists' });
    }
    const user = await createUser(email, body.password, body.name, 'fan');
    return reply.code(201).send({ token: signToken(user), user: publicUser(user) });
  });

  app.post('/api/auth/login', async (req, reply) => {
    const body = parse(loginSchema, req.body);
    const user = await getUserByEmail(body.email.toLowerCase());
    if (!user || !verifyPassword(body.password, user.password_hash)) {
      return reply.code(401).send({ error: 'Invalid email or password' });
    }
    return reply.send({ token: signToken(user), user: publicUser(user) });
  });

  app.get('/api/auth/me', { preHandler: authenticate }, async (req) => {
    return { user: requestUser(req) };
  });

  /* -------------------------------- matches -------------------------------- */
  app.get('/api/matches', async () => {
    const rows = await listMatches();
    return { matches: await Promise.all(rows.map(matchSummary)) };
  });

  app.get('/api/matches/:id', async (req) => {
    const { id } = req.params as { id: string };
    return { match: await matchSummary(await requireMatch(id)) };
  });

  /** One-call initial state for the client: scoreboard, leaderboard, open over and recent balls. */
  app.get('/api/matches/:id/snapshot', async (req) => {
    const { id } = req.params as { id: string };
    await requireMatch(id);
    const snap = await getSnapshot(id);
    return { snapshot: snap };
  });

  app.get('/api/matches/:id/balls', async (req) => {
    const { id } = req.params as { id: string };
    await requireMatch(id);
    const query = req.query as { since?: string; limit?: string };
    const raw = query.since;
    const since = raw === undefined || raw === '' || !Number.isFinite(Number(raw)) ? -1 : Number(raw);
    const requestedLimit = Number(query.limit);
    const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
      ? Math.min(Math.floor(requestedLimit), 2000)
      : 2000;
    return { balls: await getBallsSince(id, since, limit) };
  });

  app.get('/api/matches/:id/scoreboard', async (req) => {
    const { id } = req.params as { id: string };
    return { scoreboard: await matchSummary(await requireMatch(id)) };
  });

  app.get('/api/config', async () => ({
    demoMatchId: 'demo',
    llm: getLlm().name,
    moderationFailurePolicy: config.llm.moderationFailurePolicy,
    rateLimit: { chatMessages: 5, windowSeconds: 10 },
  }));

  /* ------------------------------ predictions ------------------------------ */
  app.get('/api/matches/:id/predictions', async (req) => {
    const { id } = req.params as { id: string };
    await requireMatch(id);
    const user = requestUser(req as any);
    const state = await getPredictionState(id, user?.id);
    const leaderboard = await getLeaderboard(id);
    return { state, leaderboard: leaderboard.slice(0, 20), you: user ? leaderboard.find((r) => r.userId === user.id) ?? null : null };
  });

  app.post('/api/matches/:id/predictions', { preHandler: authenticate }, async (req, reply) => {
    const { id } = req.params as { id: string };
    await requireMatch(id);
    const body = parse(predictionSchema, req.body);
    const user = requestUser(req)!;
    const state = await getPredictionState(id, user.id);

    if (body.innings !== state.innings) {
      return reply.code(409).send({ error: `Predictions for innings ${body.innings} are not open` });
    }
    if (body.over !== state.openOver) {
      return reply.code(409).send({
        error: `Predictions for over ${body.over} are locked. Only over ${state.openOver} is open.`,
        openOver: state.openOver,
      });
    }
    if (await getPrediction(id, user.id, body.innings, body.over)) {
      return reply.code(409).send({ error: 'You already predicted this over' });
    }

    const prediction = await insertPrediction(id, user.id, body.innings, body.over, body.bucket);
    bus.publish(id, 'prediction', { userId: user.id, over: body.over, bucket: body.bucket });
    return reply.code(201).send({
      prediction: {
        innings: prediction.innings, over: prediction.over_no,
        bucket: prediction.bucket, points: prediction.points,
      },
    });
  });

  app.get('/api/matches/:id/predictions/:over', async (req) => {
    const { id, over } = req.params as { id: string; over: string };
    await requireMatch(id);
    const innings = Number((req.query as any).innings) || (await getPredictionState(id)).innings;
    return {
      innings,
      over: Number(over),
      actualRuns: await getOverRunTotal(id, innings, Number(over)),
      predictions: await getOverPredictions(id, innings, Number(over)),
    };
  });

  app.get('/api/matches/:id/leaderboard', async (req) => {
    const { id } = req.params as { id: string };
    await requireMatch(id);
    return { leaderboard: await getLeaderboard(id) };
  });

  /* ---------------------------------- chat --------------------------------- */
  app.get('/api/matches/:id/chat', async (req) => {
    const { id } = req.params as { id: string };
    await requireMatch(id);
    return { messages: await listChat(id) };
  });

  app.post('/api/matches/:id/chat', { preHandler: authenticate }, async (req, reply) => {
    const { id } = req.params as { id: string };
    await requireMatch(id);
    const body = parse(chatSchema, req.body);
    const user = requestUser(req)!;

    const limit = await rateLimiter.check(`${user.id}:${id}`, 5, 10_000);
    if (!limit.allowed) {
      return reply.code(429).send({
        error: 'Slow down — 5 messages per 10 seconds allowed',
        retryAfterMs: Math.ceil(limit.retryAfterMs),
      });
    }

    const moderation = await moderateWithPolicy(body.text);
    if (!moderation.allowed) {
      return reply.code(moderation.source === 'rules' ? 422 : moderation.flagged ? 503 : 422)
        .send({ error: moderation.reason ?? 'Message blocked by moderation', source: moderation.source });
    }

    const message = await insertChat(id, user.id, body.text, !!moderation.flagged);
    bus.publish(id, 'chat', message);
    return reply.code(201).send({ message });
  });

  /* ------------------------------- ask the match ---------------------------- */
  app.post('/api/matches/:id/ask', async (req) => {
    const { id } = req.params as { id: string };
    await requireMatch(id);
    const body = parse(askSchema, req.body);
    const facts = await buildFacts(id);
    if (!facts) throw Object.assign(new Error('No data available for this match'), { statusCode: 404 });
    const answer = await getLlm().ask(body.question, facts);
    return { answer };
  });

  /* -------------------------------- summaries ------------------------------ */
  app.get('/api/matches/:id/summary', async (req) => {
    const { id } = req.params as { id: string };
    await requireMatch(id);
    const innings = Number((req.query as any).innings) || 1;
    return { innings, summary: await getInningsSummary(id, innings) };
  });

  /* ------------------------- admin-only simulation -------------------------- */
  app.post('/api/matches/:id/simulate', { preHandler: requireAdmin }, async (req) => {
    const { id } = req.params as { id: string };
    await requireMatch(id);
    const force = parse(simulateSchema, req.body);
    const ball = await recordBall(id, force);
    return { ball };
  });

  /* ------------------------------- diagnostics ------------------------------ */
  app.get('/api/stats', async () => ({
    uptimeSeconds: Math.round(process.uptime()),
    instanceId: bus.instanceId,
    redis: bus.usesRedis,
    llm: getLlm().name,
    dbDriver: config.dbDriver,
    simulator: getSimulatorHealth(),
    sockets: socketStats(),
    aiQueue: queueStats(),
    outboxPending: await getOutboxPendingCount(),
    memory: Object.fromEntries(
      Object.entries(process.memoryUsage()).map(([k, v]) => [k, Math.round(v / 1024)])
    ), // KiB
  }));
}
