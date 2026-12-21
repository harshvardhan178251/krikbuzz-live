import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  signupSchema, loginSchema, predictionSchema, chatSchema, askSchema, simulateSchema,
} from './contracts.js';
import {
  createUser, getUserByEmail, publicUser, listMatches, getMatch, matchSummary,
  getBallsSince, getPredictionState, insertPrediction, getPrediction,
  getLeaderboard, getOverPredictions, getOverRunTotal, insertChat, listChat,
  buildFacts, getInningsSummary,
} from './db.js';
import { hashPassword, verifyPassword, signToken, authenticate, requireAdmin, requestUser } from './auth.js';
import { rateLimiter } from './ratelimit.js';
import { getLlm } from './ai.js';
import { bus } from './bus.js';
import { recordBall } from './simulator.js';
import { config } from './config.js';

function parse<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    const msg = result.error.issues[0]?.message ?? 'Invalid request';
    throw Object.assign(new Error(msg), { statusCode: 400 });
  }
  return result.data;
}

function requireMatch(id: string) {
  const match = getMatch(id);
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
    if (getUserByEmail(email)) {
      return reply.code(409).send({ error: 'An account with that email already exists' });
    }
    const user = createUser(email, body.password, body.name, 'fan');
    return reply.code(201).send({ token: signToken(user), user: publicUser(user) });
  });

  app.post('/api/auth/login', async (req, reply) => {
    const body = parse(loginSchema, req.body);
    const user = getUserByEmail(body.email.toLowerCase());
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
    return { matches: listMatches().map(matchSummary) };
  });

  app.get('/api/matches/:id', async (req) => {
    const { id } = req.params as { id: string };
    return { match: matchSummary(requireMatch(id)) };
  });

  app.get('/api/matches/:id/balls', async (req) => {
    const { id } = req.params as { id: string };
    requireMatch(id);
    const query = req.query as { since?: string };
    const raw = query.since;
    const since = raw === undefined || raw === '' || !Number.isFinite(Number(raw))
      ? -1
      : Number(raw);
    return { balls: getBallsSince(id, since) };
  });

  app.get('/api/matches/:id/scoreboard', async (req) => {
    const { id } = req.params as { id: string };
    return { scoreboard: matchSummary(requireMatch(id)) };
  });

  app.get('/api/config', async () => ({
    demoMatchId: 'demo',
    llm: getLlm().name,
    rateLimit: { chatMessages: 5, windowSeconds: 10 },
  }));

  /* ------------------------------ predictions ------------------------------ */
  app.get('/api/matches/:id/predictions', async (req) => {
    const { id } = req.params as { id: string };
    requireMatch(id);
    const user = requestUser(req as any);
    const state = getPredictionState(id, user?.id);
    const leaderboard = getLeaderboard(id).slice(0, 20);
    return { state, leaderboard, you: user ? leaderboard.find((r) => r.userId === user.id) ?? null : null };
  });

  app.post('/api/matches/:id/predictions', { preHandler: authenticate }, async (req, reply) => {
    const { id } = req.params as { id: string };
    requireMatch(id);
    const body = parse(predictionSchema, req.body);
    const user = requestUser(req)!;
    const state = getPredictionState(id, user.id);

    if (body.innings !== state.innings) {
      return reply.code(409).send({ error: `Predictions for innings ${body.innings} are not open` });
    }
    if (body.over !== state.openOver) {
      return reply.code(409).send({
        error: `Predictions for over ${body.over} are locked. Only over ${state.openOver} is open.`,
        openOver: state.openOver,
      });
    }
    if (getPrediction(id, user.id, body.innings, body.over)) {
      return reply.code(409).send({ error: 'You already predicted this over' });
    }

    const prediction = insertPrediction(id, user.id, body.innings, body.over, body.bucket);
    bus.publish(id, 'prediction', { userId: user.id, over: body.over, bucket: body.bucket });
    return reply.code(201).send({
      prediction: {
        innings: prediction.innings,
        over: prediction.over_no,
        bucket: prediction.bucket,
        points: prediction.points,
      },
    });
  });

  app.get('/api/matches/:id/predictions/:over', async (req) => {
    const { id, over } = req.params as { id: string; over: string };
    requireMatch(id);
    const innings = Number((req.query as any).innings) || getPredictionState(id).innings;
    return {
      innings,
      over: Number(over),
      actualRuns: getOverRunTotal(id, innings, Number(over)),
      predictions: getOverPredictions(id, innings, Number(over)),
    };
  });

  app.get('/api/matches/:id/leaderboard', async (req) => {
    const { id } = req.params as { id: string };
    requireMatch(id);
    return { leaderboard: getLeaderboard(id) };
  });

  /* ---------------------------------- chat --------------------------------- */
  app.get('/api/matches/:id/chat', async (req) => {
    const { id } = req.params as { id: string };
    requireMatch(id);
    return { messages: listChat(id) };
  });

  app.post('/api/matches/:id/chat', { preHandler: authenticate }, async (req, reply) => {
    const { id } = req.params as { id: string };
    requireMatch(id);
    const body = parse(chatSchema, req.body);
    const user = requestUser(req)!;

    const limit = await rateLimiter.check(`${user.id}:${id}`, 5, 10_000);
    if (!limit.allowed) {
      return reply.code(429).send({
        error: 'Slow down — 5 messages per 10 seconds allowed',
        retryAfterMs: Math.ceil(limit.retryAfterMs),
      });
    }

    const moderation = await getLlm().moderate(body.text);
    if (!moderation.allowed) {
      return reply.code(422).send({ error: moderation.reason ?? 'Message blocked by moderation' });
    }

    const message = insertChat(id, user.id, body.text);
    bus.publish(id, 'chat', message);
    return reply.code(201).send({ message });
  });

  /* ------------------------------- ask the match ---------------------------- */
  app.post('/api/matches/:id/ask', async (req) => {
    const { id } = req.params as { id: string };
    requireMatch(id);
    const body = parse(askSchema, req.body);
    const facts = buildFacts(id);
    if (!facts) throw Object.assign(new Error('No data available for this match'), { statusCode: 404 });
    const answer = await getLlm().ask(body.question, facts);
    return { answer };
  });

  /* -------------------------------- summaries ------------------------------ */
  app.get('/api/matches/:id/summary', async (req) => {
    const { id } = req.params as { id: string };
    requireMatch(id);
    const innings = Number((req.query as any).innings) || 1;
    return { innings, summary: getInningsSummary(id, innings) };
  });

  /* ------------------------- admin-only simulation -------------------------- */
  app.post('/api/matches/:id/simulate', { preHandler: requireAdmin }, async (req) => {
    const { id } = req.params as { id: string };
    requireMatch(id);
    const force = parse(simulateSchema, req.body);
    const ball = recordBall(id, force);
    return { ball };
  });

  /* ------------------------------- diagnostics ------------------------------ */
  app.get('/api/stats', async () => ({
    uptimeSeconds: Math.round(process.uptime()),
    instanceId: bus.instanceId,
    redis: bus.usesRedis,
    simulator: config.simulatorEnabled ? 'on' : 'off',
    llm: getLlm().name,
  }));
}
