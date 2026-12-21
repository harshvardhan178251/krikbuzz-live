import type { FastifyInstance } from 'fastify';
import { bus, type Envelope } from './bus.js';
import { userFromToken, tokenFromAnywhere } from './auth.js';
import {
  getMatch, matchSummary, getBallsSince, getAllBalls, getLeaderboard,
} from './db.js';
import { DEMO_MATCH_ID } from './config.js';
import type { BallMessage } from './contracts.js';

function send(ws: any, payload: unknown) {
  if (!ws || ws.readyState !== 1) return;
  try { ws.send(JSON.stringify(payload)); } catch { /* socket closing */ }
}

export async function registerWebSocket(app: FastifyInstance) {
  app.get('/ws', { websocket: true }, (socketArg: any, req: any) => {
    // @fastify/websocket v11 passes the WebSocket directly; older versions wrap it in `.socket`.
    const ws = socketArg?.socket ?? socketArg;
    let url: URL;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      ws.close(4400, 'Bad request');
      return;
    }

    const matchId = url.searchParams.get('matchId') || DEMO_MATCH_ID;
    const rawSince = url.searchParams.get('since');
    const token = tokenFromAnywhere(req as any, url);
    const user = userFromToken(token);

    if (token && !user) {
      send(ws, { type: 'error', error: 'Invalid token' });
      ws.close(4401, 'Invalid token');
      return;
    }
    if (!getMatch(matchId)) {
      send(ws, { type: 'error', error: 'Match not found' });
      ws.close(4404, 'Match not found');
      return;
    }

    const all = getAllBalls(matchId);
    const latestSeq = all.length ? all[all.length - 1].seq : 0;
    const requested = rawSince !== null && Number.isFinite(Number(rawSince)) ? Number(rawSince) : null;
    // A stale/foreign checkpoint (e.g. localStorage from a reset database)
    // must not freeze the client out of all future live balls.
    const since = requested === null ? null : Math.max(-1, Math.min(requested, latestSeq));
    const baseline = since === null ? Math.max(-1, latestSeq - 100) : since;
    const missed: BallMessage[] = since === null
      ? all.filter((b) => b.seq > baseline)
      : getBallsSince(matchId, Number.isFinite(since) ? since : -1);

    // Register BEFORE replaying so no live ball can slip between the snapshot and "going live".
    let buffering = true;
    const pending: Envelope[] = [];
    const unsubscribe = bus.subscribe(matchId, (envelope) => {
      if (buffering) pending.push(envelope);
      else dispatch(envelope);
    });

    const replayed = new Set<number>();
    let lastSentSeq = baseline;

    function dispatch(envelope: Envelope) {
      if (envelope.type === 'ball') {
        const ball = envelope.payload as BallMessage;
        if (ball.seq <= lastSentSeq) return; // dedup: replay already delivered it
        lastSentSeq = ball.seq;
        send(ws, ball);
        return;
      }
      send(ws, { type: envelope.type, ...envelope.payload });
    }

    // 1) Replay every missed ball, strictly in ascending seq order.
    for (const ball of missed) {
      send(ws, ball);
      replayed.add(ball.seq);
      lastSentSeq = ball.seq;
    }

    // 2) Tell the client it is caught up, before any live ball is delivered.
    send(ws, {
      type: 'replay_complete',
      matchId,
      since: since ?? baseline,
      lastSeq: latestSeq,
      count: missed.length,
      caughtUp: true,
    });

    // 3) Snapshot gives a fresh client an immediate scoreboard + standings.
    send(ws, {
      type: 'snapshot',
      match: matchSummary(getMatch(matchId)),
      leaderboard: getLeaderboard(matchId).slice(0, 20),
      you: user ? { id: user.id, name: user.name } : null,
    });

    // 4) Flush live balls buffered during replay, dropping anything already replayed.
    buffering = false;
    pending.sort((a, b) => {
      if (a.type === 'ball' && b.type === 'ball') return a.payload.seq - b.payload.seq;
      return a.ts - b.ts;
    });
    for (const envelope of pending) {
      if (envelope.type === 'ball' && replayed.has(envelope.payload.seq)) continue;
      dispatch(envelope);
    }

    // Heartbeat keeps proxies from dropping idle connections.
    let alive = true;
    ws.on('pong', () => { alive = true; });
    const heartbeat = setInterval(() => {
      if (!alive) { ws.terminate(); return; }
      alive = false;
      try { ws.ping(); } catch { ws.terminate(); }
    }, 25_000);
    heartbeat.unref?.();

    ws.on('close', () => {
      unsubscribe();
      clearInterval(heartbeat);
    });
    ws.on('error', () => {
      unsubscribe();
      clearInterval(heartbeat);
    });

    // Inbound messages are intentionally ignored: this is a server-push channel.
    ws.on('message', () => {});
  });
}
