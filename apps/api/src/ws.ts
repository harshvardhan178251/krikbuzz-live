import type { FastifyInstance } from 'fastify';
import { bus, type Envelope } from './bus.js';
import { userFromToken, userFromWsTicket, tokenFromAnywhere } from './auth.js';
import { getMatch, matchSummary, getBallsAfter, getLatestBall, getLeaderboard } from './db.js';
import { DEMO_MATCH_ID } from './config.js';
import type { BallMessage } from './contracts.js';

let activeClients = 0;
let slowClientsClosed = 0;

export function socketStats() {
  return { activeClients, slowClientsClosed };
}

const MAX_QUEUED = 64;
const MAX_BUFFERED_BYTES = 1_000_000;

export async function registerWebSocket(app: FastifyInstance) {
  app.get('/ws', { websocket: true }, async (socketArg: any, req: any) => {
    const ws = socketArg?.socket ?? socketArg;
    let url: URL;
    try { url = new URL(req.url, 'http://localhost'); }
    catch { ws.close(4400, 'Bad request'); return; }

    const matchId = url.searchParams.get('matchId') || DEMO_MATCH_ID;
    const rawSince = url.searchParams.get('since');
    const ticket = url.searchParams.get('ticket');
    const token = tokenFromAnywhere(req as any, url);
    const user = ticket ? await userFromWsTicket(ticket) : await userFromToken(token);

    if ((ticket || token) && !user) {
      try { ws.send(JSON.stringify({ type: 'error', error: 'Invalid token or ticket' })); } catch {}
      ws.close(4401, 'Invalid token');
      return;
    }
    if (!(await getMatch(matchId))) {
      try { ws.send(JSON.stringify({ type: 'error', error: 'Match not found' })); } catch {}
      ws.close(4404, 'Match not found');
      return;
    }

    const latest = await getLatestBall(matchId);
    const latestSeq = latest?.seq ?? 0;
    const requested = rawSince !== null && Number.isFinite(Number(rawSince)) ? Number(rawSince) : null;
    // A stale/foreign checkpoint must never freeze the client out of live balls.
    const since = requested === null ? null : Math.max(-1, Math.min(requested, latestSeq));
    const baseline = since === null ? Math.max(-1, latestSeq - 100) : since;

    // Subscribe BEFORE replay so no live ball can slip between snapshot and "going live".
    let buffering = true;
    const pending: Envelope[] = [];
    const unsubscribe = bus.subscribe(matchId, (envelope) => {
      if (buffering) pending.push(envelope);
      else enqueue({ type: envelope.type, ...envelope.payload });
    });

    activeClients++;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let draining = false;
    const outbound: unknown[] = [];

    function dropSlowConsumer() {
      slowClientsClosed++;
      try { ws.close(1008, 'Slow consumer'); } catch {}
      unsubscribe();
      if (heartbeat) clearInterval(heartbeat);
    }

    function enqueue(payload: unknown) {
      if (ws.readyState !== 1) return;
      if (ws.bufferedAmount > MAX_BUFFERED_BYTES || outbound.length >= MAX_QUEUED) {
        dropSlowConsumer();
        return;
      }
      outbound.push(payload);
      if (!draining) drain();
    }

    function drain() {
      draining = true;
      while (outbound.length && ws.readyState === 1 && ws.bufferedAmount < MAX_BUFFERED_BYTES) {
        const payload = outbound.shift()!;
        try { ws.send(JSON.stringify(payload)); }
        catch { dropSlowConsumer(); return; }
      }
      draining = false;
      if (outbound.length && ws.readyState === 1) setTimeout(drain, 50);
    }

    const replayed = new Set<number>();
    let lastSentSeq = baseline;

    function dispatch(envelope: Envelope) {
      if (envelope.type === 'ball') {
        const ball = envelope.payload as BallMessage;
        if (ball.seq <= lastSentSeq) return; // dedup replay/live overlap
        lastSentSeq = ball.seq;
        enqueue(ball);
        return;
      }
      enqueue({ type: envelope.type, ...envelope.payload });
    }

    try {
      // Fast paths (Stream / cache) are used ONLY when they cover the FULL
      // contiguous range from baseline+1 to latestSeq. SQL is the source of
      // truth and fills any gap — including after a process restart or a
      // capped Stream. Replay is never truncated at 2000 balls, so buffered
      // live events are released only after the complete history is delivered.
      const covers = (list: BallMessage[] | null | undefined) =>
        !!list && list.length > 0 && Number(list[0].seq) === baseline + 1 &&
        Number(list[list.length - 1].seq) === latestSeq;

      const stream = await bus.readBallStream(matchId, baseline);
      const cached = bus.cacheCovers(matchId, baseline) ? bus.cachedBallsSince(matchId, baseline) : null;
      const missed = covers(stream) ? stream! : covers(cached) ? cached! : await getBallsAfter(matchId, baseline);

      for (const ball of missed) {
        if (ball.seq <= lastSentSeq) continue;
        enqueue(ball);
        replayed.add(ball.seq);
        lastSentSeq = ball.seq;
      }
      enqueue({
        type: 'replay_complete', matchId, since: since ?? baseline,
        lastSeq: latestSeq, count: missed.length, caughtUp: true,
      });
      enqueue({
        type: 'snapshot',
        asOfSeq: latestSeq,
        match: await matchSummary((await getMatch(matchId))!),
        leaderboard: await getLeaderboard(matchId),
        you: user ? { id: user.id, name: user.name } : null,
      });

      buffering = false;
      pending.sort((a, b) => {
        if (a.type === 'ball' && b.type === 'ball') return a.payload.seq - b.payload.seq;
        return a.ts - b.ts;
      });
      for (const envelope of pending) {
        if (envelope.type === 'ball' && replayed.has(envelope.payload.seq)) continue;
        dispatch(envelope);
      }
    } catch (err) {
      console.warn('[ws] replay failed:', (err as Error).message);
      enqueue({ type: 'error', error: 'Replay failed' });
    }

    let alive = true;
    ws.on('pong', () => { alive = true; });
    heartbeat = setInterval(() => {
      if (!alive) { dropSlowConsumer(); return; }
      alive = false;
      try { ws.ping(); } catch { dropSlowConsumer(); }
    }, 25_000);
    heartbeat.unref?.();

    ws.on('close', () => {
      activeClients = Math.max(0, activeClients - 1);
      unsubscribe();
      if (heartbeat) clearInterval(heartbeat);
    });
    ws.on('error', () => {
      activeClients = Math.max(0, activeClients - 1);
      unsubscribe();
      if (heartbeat) clearInterval(heartbeat);
    });
    // Inbound messages are ignored: this is a server-push channel.
    ws.on('message', () => {});
  });
}
