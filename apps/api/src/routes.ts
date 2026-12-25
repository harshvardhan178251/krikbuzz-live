import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  signupSchema, loginSchema, predictionSchema, chatSchema, askSchema, simulateSchema,
} from './contracts.js';
import {
  createUser, getUserByEmail, publicUser, listMatches, getMatch, matchSummary,
  getBallsSince, getPredictionState, insertPredictionAtomic,
  getLeaderboard, getOverPredictions, getOverRunTotal, insertChat, listChat,
  buildFacts, getInningsSummary, getSnapshot, getOutboxPendingCount, upsertAdmin, getAllBalls, getSql,
} from './db.js';
import { hashPassword, verifyPassword, signToken, signWsTicket, authenticate, requireAdmin, requestUser } from './auth.js';
import { rateLimiter } from './ratelimit.js';
import { getLlm, moderateWithPolicy, llmMode } from './ai.js';
import { bus } from './bus.js';
import { recordBall, getSimulatorHealth, simulatorState } from './simulator.js';
import { getAnalytics, ensureIntelligence, exploreWhatIf } from './analyticsService.js';
import { getIntelligence } from './intelligenceService.js';
import { getCommentaryVariants } from './db.js';
import { COMMENTARY_LANGS, COMMENTARY_STYLES } from './commentary.js';
import { dataMode } from './dataProvider.js';
import { getProviderState, getProvider } from './providerService.js';
import { getTrainedModel } from './intelligence.js';
import { fullScorecard, comparePlayers } from './scorecardFull.js';
import { getPreferences, setPreferences, listNotifications, followEntity, unfollowEntity, getFollows } from './notifications.js';
import { runAnalystTool } from './analystTools.js';
import { inc, renderMetrics } from './metrics.js';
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

  app.get('/metrics', async (_req, reply) => {
    return reply.type('text/plain; version=0.0.4').send(await renderMetrics());
  });

  /* --------------------------------- auth ---------------------------------- */
  app.post('/api/auth/signup', async (req, reply) => {
    const signupLimit = await rateLimiter.check(`signup:${req.ip}`, 10, 600_000);
    if (!signupLimit.allowed) {
      return reply.code(429).send({ error: 'Too many signups from this address — try again later' });
    }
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

  app.post('/api/ws-ticket', { preHandler: authenticate }, async (req) => {
    const user = requestUser(req)!;
    return { ticket: signWsTicket(user), expiresInSeconds: 60 };
  });

  // Controlled judge/admin bootstrap: disabled unless ADMIN_BOOTSTRAP_TOKEN is
  // configured on the host. No public admin registration endpoint exists.
  app.post('/api/auth/admin-bootstrap', async (req, reply) => {
    const body = z.object({
      bootstrapToken: z.string().min(1),
      email: z.string().trim().email().optional(),
      password: z.string().min(12).optional(),
      name: z.string().trim().min(1).max(80).optional(),
    }).safeParse(req.body);
    if (!body.success || !config.adminBootstrapToken || body.data.bootstrapToken !== config.adminBootstrapToken) {
      return reply.code(404).send({ error: 'Not found' });
    }
    const email = body.data.email || config.adminEmail;
    const password = body.data.password || `Admin-${randomUUID().replace(/-/g, '').slice(0, 16)}!`;
    const admin = await upsertAdmin(email, password, body.data.name || 'Match Admin');
    return reply.send({ token: signToken(admin), user: publicUser(admin), email, password });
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
    llmMode: llmMode(),
    dataMode: dataMode(),
    provider: getProvider()?.name ?? null,
    commentaryStyles: COMMENTARY_STYLES,
    commentaryLanguages: COMMENTARY_LANGS,
    activeCommentaryStyle: config.commentaryStyle,
    activeCommentaryLanguages: config.commentaryLangs,
    winProbabilityModel: getTrainedModel()?.name ?? 'resource-logistic-v2',
    adminSeedEnabled: config.adminSeedEnabled,
    moderationFailurePolicy: config.llm.moderationFailurePolicy,
    rateLimit: { chatMessages: 5, windowSeconds: 10, askPerMinute: config.aiAskRateLimit },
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
    // Atomic lock check + insert: a concurrent first delivery cannot race past validation.
    const result = await insertPredictionAtomic(id, user.id, body.innings, body.over, body.bucket);
    if (!result.ok) {
      return reply.code(result.status).send({ error: result.error, openOver: result.openOver });
    }
    const p = result.prediction;
    bus.publish(id, 'prediction', { userId: user.id, over: Number(p.over_no), bucket: p.bucket });
    return reply.code(201).send({
      prediction: {
        innings: Number(p.innings), over: Number(p.over_no),
        bucket: p.bucket, points: p.points,
      },
    });
  });

  app.get('/api/matches/:id/predictions/:over', async (req) => {
    const { id, over } = req.params as { id: string; over: string };
    await requireMatch(id);
    const state = await getPredictionState(id);
    const innings = Number((req.query as any).innings) || state.innings;
    return {
      innings, cycle: state.cycle, over: Number(over),
      actualRuns: await getOverRunTotal(id, state.cycle, innings, Number(over)),
      predictions: await getOverPredictions(id, state.cycle, innings, Number(over)),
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
    inc('chat_messages');
    bus.publish(id, 'chat', message);
    return reply.code(201).send({ message });
  });

  /* ------------------------------- ask the match ---------------------------- */
  app.post('/api/matches/:id/ask', async (req, reply) => {
    const { id } = req.params as { id: string };
    await requireMatch(id);
    const body = parse(askSchema, req.body);
    const user = requestUser(req as any);
    const quotaKey = `ask:${user ? `u:${user.id}` : `ip:${req.ip}`}:${id}`;
    const limit = await rateLimiter.check(quotaKey, config.aiAskRateLimit, 60_000);
    if (!limit.allowed) {
      return reply.code(429).send({
        error: 'Ask rate limit reached — please wait before asking again',
        retryAfterMs: Math.ceil(limit.retryAfterMs),
      });
    }
    const facts = await buildFacts(id);
    if (!facts) throw Object.assign(new Error('No data available for this match'), { statusCode: 404 });
    const intel = await ensureIntelligence(id);
    const tool = runAnalystTool(body.question, facts, intel);
    const enriched = {
      ...facts,
      derived: intel?.derived ?? null,
      analystTool: tool?.answer ?? null,
      hypothetical: tool?.hypothetical ?? false,
    };
    const answer = await getLlm().ask(body.question, enriched);
    inc('ask_requests');
    return {
      answer, asOfSeq: facts.lastBallSeq, model: getLlm().name,
      tool: tool?.tool ?? 'llm', hypothetical: tool?.hypothetical ?? false,
    };
  });

  /* --------------------------- analytics endpoints -------------------------- */
  app.get('/api/matches/:id/win-probability', async (req) => {
    const { id } = req.params as { id: string };
    await requireMatch(id);
    return { winProbability: (await getAnalytics(id))?.winProbability };
  });

  app.get('/api/matches/:id/momentum', async (req) => {
    const { id } = req.params as { id: string };
    await requireMatch(id);
    return { momentum: (await getAnalytics(id))?.momentum };
  });

  app.get('/api/matches/:id/wagon-wheel', async (req) => {
    const { id } = req.params as { id: string };
    const match = await requireMatch(id);
    const balls = (await getAllBalls(id)).filter((b) => b.cycle === Number(match.cycle) && b.shot);
    return {
      cycle: Number(match.cycle),
      shots: balls.map((b) => ({
        seq: b.seq, batter: b.batter, runs: b.batterRuns,
        x: b.shot!.x, y: b.shot!.y,
      })),
    };
  });

  app.get('/api/matches/:id/pitch-map', async (req) => {
    const { id } = req.params as { id: string };
    const match = await requireMatch(id);
    const balls = (await getAllBalls(id)).filter((b) => b.cycle === Number(match.cycle) && b.pitch);
    return {
      cycle: Number(match.cycle),
      deliveries: balls.map((b) => ({
        seq: b.seq, bowler: b.bowler, runs: b.runs,
        isWicket: b.isWicket, extraType: b.extraType,
        x: b.pitch!.x, y: b.pitch!.y,
      })),
    };
  });

  app.get('/api/matches/:id/highlights', async (req) => {
    const { id } = req.params as { id: string };
    await requireMatch(id);
    const a = await getAnalytics(id);
    return { asOfSeq: a?.asOfSeq ?? 0, highlights: a?.highlights ?? [] };
  });

  /* ------------------ notifications, preferences and follows ---------------- */
  app.get('/api/notifications', { preHandler: authenticate }, async (req) => {
    const user = requestUser(req)!;
    return { notifications: await listNotifications(user.id), preferences: await getPreferences(user.id) };
  });
  app.get('/api/notifications/preferences', { preHandler: authenticate }, async (req) => {
    return { preferences: await getPreferences(requestUser(req)!.id) };
  });
  app.put('/api/notifications/preferences', { preHandler: authenticate }, async (req, reply) => {
    const allowed = ['wicket', 'milestone', 'overEnd', 'lastOver', 'wpSwing', 'matchResult'] as const;
    const body = z.object(Object.fromEntries(allowed.map((k) => [k, z.boolean().optional()]))).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'Invalid preferences' });
    return { preferences: await setPreferences(requestUser(req)!.id, body.data) };
  });
  app.get('/api/follows', { preHandler: authenticate }, async (req) => {
    return { follows: await getFollows(requestUser(req)!.id) };
  });
  app.post('/api/follows', { preHandler: authenticate }, async (req, reply) => {
    const body = z.object({
      entityType: z.enum(['team', 'player', 'match']),
      entityName: z.string().trim().min(1).max(80),
    }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'Invalid follow request' });
    return { follows: await followEntity(requestUser(req)!.id, body.data.entityType, body.data.entityName) };
  });
  app.delete('/api/follows', { preHandler: authenticate }, async (req) => {
    const body = z.object({
      entityType: z.enum(['team', 'player', 'match']),
      entityName: z.string().trim().min(1).max(80),
    }).safeParse(req.body);
    if (!body.success) return { follows: await getFollows(requestUser(req)!.id) };
    return { follows: await unfollowEntity(requestUser(req)!.id, body.data.entityType, body.data.entityName) };
  });

  /* ---------------- advanced scorecard & player comparison ------------------ */
  app.get('/api/matches/:id/scorecard/full', async (req) => {
    const { id } = req.params as { id: string };
    const match = await requireMatch(id);
    return { scorecard: fullScorecard(await getAllBalls(id), Number(match.cycle), config.inningsBalls, match.team_a, match.team_b) };
  });

  app.post('/api/matches/:id/compare', async (req, reply) => {
    const { id } = req.params as { id: string };
    await requireMatch(id);
    const body = z.object({ playerA: z.string().min(1), playerB: z.string().min(1) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'Provide playerA and playerB' });
    const intel = await ensureIntelligence(id);
    const result = comparePlayers(intel?.playerImpact ?? [], intel?.matchups ?? [], body.data.playerA, body.data.playerB);
    if (!result) return reply.code(404).send({ error: 'One or both players not found in match data' });
    return result;
  });

  /* --------------------------- ML status endpoint --------------------------- */
  app.get('/api/ml/status', async () => {
    const model = getTrainedModel();
    let evaluation: any = null;
    try {
      const evalPath = path.resolve(process.cwd(), 'ml', 'evaluation.json');
      if (fs.existsSync(evalPath)) evaluation = JSON.parse(fs.readFileSync(evalPath, 'utf8'));
    } catch { /* optional */ }
    return {
      activeModel: model?.name ?? 'resource-logistic-v2',
      trainedModelLoaded: !!model,
      baselineOnly: !model,
      evaluation,
      note: model ? 'Blended 60/40 with resource-logistic-v2' : 'Transparent heuristic; train on licensed historical CSV via apps/api/ml/',
    };
  });

  /* --------------------- provider source & corrections ---------------------- */
  app.get('/api/matches/:id/source', async (req) => {
    const { id } = req.params as { id: string };
    await requireMatch(id);
    return { dataMode: dataMode(), source: await getProviderState(id) };
  });

  app.get('/api/matches/:id/corrections', async (req) => {
    const { id } = req.params as { id: string };
    await requireMatch(id);
    const rows = await getSql().many('SELECT * FROM corrections WHERE match_id=? ORDER BY created_at DESC LIMIT 50', id);
    return { corrections: rows.map((r: any) => ({
      seq: Number(r.seq), externalDeliveryId: r.external_delivery_id,
      beforeRuns: Number(r.before_runs), afterRuns: Number(r.after_runs),
      beforeWickets: Number(r.before_wickets), afterWickets: Number(r.after_wickets),
      reason: r.reason, createdAt: Number(r.created_at),
    })) };
  });

  /* ------------------- unified cricket intelligence endpoints --------------- */
  app.get('/api/matches/:id/intelligence', async (req) => {
    const { id } = req.params as { id: string };
    await requireMatch(id);
    return { intelligence: await ensureIntelligence(id) };
  });

  app.get('/api/matches/:id/matchups', async (req) => {
    const { id } = req.params as { id: string };
    await requireMatch(id);
    return { matchups: getIntelligence()?.matchups ?? (await ensureIntelligence(id))?.matchups ?? [] };
  });

  app.get('/api/matches/:id/player-impact', async (req) => {
    const { id } = req.params as { id: string };
    await requireMatch(id);
    return { playerImpact: getIntelligence()?.playerImpact ?? (await ensureIntelligence(id))?.playerImpact ?? [] };
  });

  app.get('/api/matches/:id/critical-moments', async (req) => {
    const { id } = req.params as { id: string };
    await requireMatch(id);
    return { criticalMoments: getIntelligence()?.criticalMoments ?? (await ensureIntelligence(id))?.criticalMoments ?? [] };
  });

  const whatIfSchema = z.object({
    runs: z.coerce.number().int().min(-50).max(200).optional(),
    wickets: z.coerce.number().int().min(0).max(10).optional(),
    balls: z.coerce.number().int().min(0).max(120).optional(),
    label: z.string().trim().max(120).optional(),
  });
  app.post('/api/matches/:id/what-if', async (req, reply) => {
    const { id } = req.params as { id: string };
    await requireMatch(id);
    const body = whatIfSchema.safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'Invalid scenario' });
    await ensureIntelligence(id);
    const scenario = exploreWhatIf(id, body.data);
    if (!scenario) return reply.code(503).send({ error: 'Intelligence not initialised yet' });
    inc('whatif_requests');
    return { scenario };
  });

  app.get('/api/matches/:id/commentary/styles', async () => ({
    styles: COMMENTARY_STYLES, languages: COMMENTARY_LANGS,
    activeStyle: config.commentaryStyle, activeLanguages: config.commentaryLangs,
    mode: 'once-per-ball-per-language-cached',
  }));

  app.get('/api/matches/:id/commentary/:seq', async (req) => {
    const { id, seq } = req.params as { id: string; seq: string };
    await requireMatch(id);
    return { seq: Number(seq), variants: await getCommentaryVariants(id, Number(seq)) };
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
    simulator: await simulatorState(),
    match: await matchSummary((await getMatch('demo'))!),
    sockets: socketStats(),
    aiQueue: queueStats(),
    outboxPending: await getOutboxPendingCount(),
    memory: Object.fromEntries(
      Object.entries(process.memoryUsage()).map(([k, v]) => [k, Math.round(v / 1024)])
    ), // KiB
  }));
}
