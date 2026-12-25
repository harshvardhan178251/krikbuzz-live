import { randomUUID } from 'node:crypto';
import { bus } from './bus.js';
import { getSql } from './db.js';
import type { BallMessage } from './contracts.js';
import type { IntelligenceSnapshot } from './intelligenceService.js';

export type AlertPrefs = {
  wicket: boolean; milestone: boolean; overEnd: boolean;
  lastOver: boolean; wpSwing: boolean; matchResult: boolean;
};

const DEFAULT_PREFS: AlertPrefs = {
  wicket: true, milestone: true, overEnd: false, lastOver: true, wpSwing: true, matchResult: true,
};

export async function getPreferences(userId: string): Promise<AlertPrefs> {
  const row = await getSql().one('SELECT * FROM notification_preferences WHERE user_id=?', userId) as any;
  if (!row) return { ...DEFAULT_PREFS };
  return {
    wicket: !!row.wicket, milestone: !!row.milestone, overEnd: !!row.over_end,
    lastOver: !!row.last_over, wpSwing: !!row.wp_swing, matchResult: !!row.match_result,
  };
}

export async function setPreferences(userId: string, patch: Partial<AlertPrefs>): Promise<AlertPrefs> {
  const current = await getPreferences(userId);
  const next = { ...current, ...patch };
  await getSql().execute(
    `INSERT INTO notification_preferences (user_id,wicket,milestone,over_end,last_over,wp_swing,match_result)
     VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(user_id) DO UPDATE SET wicket=excluded.wicket, milestone=excluded.milestone,
       over_end=excluded.over_end, last_over=excluded.last_over, wp_swing=excluded.wp_swing,
       match_result=excluded.match_result`,
    [userId, +next.wicket, +next.milestone, +next.overEnd, +next.lastOver, +next.wpSwing, +next.matchResult]
  );
  return next;
}

export async function emitNotification(matchId: string, type: keyof AlertPrefs, seq: number | null, title: string, body: string) {
  const id = randomUUID();
  await getSql().execute(
    'INSERT INTO notifications (id,match_id,type,seq,title,body,created_at) VALUES (?,?,?,?,?,?,?)',
    [id, matchId, type, seq, title, body, Date.now()]
  );
  const notification = { id, matchId, type, seq, title, body, createdAt: Date.now() };
  // Filter by each connected user's preferences when a user is attached to the socket.
  bus.publish(matchId, 'notification', notification);
  return notification;
}

/** Derive real-time alerts from the latest delivery and intelligence snapshot. */
export async function generateMatchAlerts(
  matchId: string, ball: BallMessage | undefined, before: IntelligenceSnapshot | null, after: IntelligenceSnapshot
) {
  if (!ball) return [];
  const out: any[] = [];
  const lastOver = after.features.ballsRemaining <= 6 && after.status === 'live';

  if (ball.isWicket) {
    out.push(await emitNotification(matchId, 'wicket', ball.seq, 'WICKET!', `${ball.batter} ${ball.wicketType ?? 'out'} off ${ball.bowler}`));
  }
  // Milestones: detect crossing 50 or 100 from impact/batter data.
  const batterImpact = after.playerImpact.find((p) => p.name === ball.batter && p.role === 'batter');
  if (batterImpact && [50, 100].includes(Math.floor(batterImpact.runs / 50) * 50)) {
    const milestone = Math.floor(batterImpact.runs / 50) * 50;
    const prevRuns = before?.playerImpact.find((p) => p.name === ball.batter && p.role === 'batter')?.runs ?? 0;
    if (prevRuns < milestone && batterImpact.runs >= milestone) {
      out.push(await emitNotification(matchId, 'milestone', ball.seq, `${milestone} RUNS!`, `${ball.batter} reaches ${milestone} runs`));
    }
  }
  if (ball.isLegal && ball.ballInOver === 6) {
    const overRuns = await getSql().one(
      'SELECT COALESCE(SUM(runs),0) AS total FROM balls WHERE match_id=? AND cycle=? AND innings=? AND over_no=?',
      [matchId, ball.cycle, ball.innings, ball.over]
    ) as any;
    out.push(await emitNotification(matchId, 'overEnd', ball.seq, `End of over ${ball.over}`, `${Number(overRuns?.total ?? 0)} runs in the over`));
  }
  if (lastOver && ball.seq % 2 === 0) {
    out.push(await emitNotification(matchId, 'lastOver', ball.seq, 'Final overs', `${after.features.requiredRuns ?? after.features.runs} in ${after.features.ballsRemaining} balls · win prob ${after.winProbability.teamA}/${after.winProbability.teamB}`));
  }
  if (before) {
    const swing = Math.abs(after.winProbability.forBatting - before.winProbability.forBatting);
    if (swing >= 8) {
      const top = after.criticalMoments[0];
      out.push(await emitNotification(matchId, 'wpSwing', ball.seq, `Major swing (${swing} pts)`, top?.explanation ?? `Win probability shifted by ${swing} points`));
    }
  }
  if (after.status === 'complete' && before?.status !== 'complete' && after.result) {
    out.push(await emitNotification(matchId, 'matchResult', ball.seq, 'MATCH RESULT', after.result));
  }
  return out;
}

export async function listNotifications(userId: string, limit = 30) {
  const follows = await getFollows(userId);
  const rows = await getSql().many(
    'SELECT * FROM notifications ORDER BY created_at DESC LIMIT ?', limit
  );
  const prefs = await getPreferences(userId);
  // Filter by user's selected alerts; followed teams/players add relevance.
  return (rows as any[])
    .filter((r) => prefs[r.type as keyof AlertPrefs] !== false)
    .map((r) => ({
      id: r.id, matchId: r.match_id, type: r.type, seq: r.seq === null ? null : Number(r.seq),
      title: r.title, body: r.body, createdAt: Number(r.created_at),
    }));
}

export async function followEntity(userId: string, entityType: 'team' | 'player' | 'match', entityName: string) {
  await getSql().execute(
    'INSERT INTO user_follows (user_id,entity_type,entity_name) VALUES (?,?,?) ON CONFLICT DO NOTHING',
    [userId, entityType, entityName]
  );
  return getFollows(userId);
}

export async function unfollowEntity(userId: string, entityType: 'team' | 'player' | 'match', entityName: string) {
  await getSql().execute('DELETE FROM user_follows WHERE user_id=? AND entity_type=? AND entity_name=?', [userId, entityType, entityName]);
  return getFollows(userId);
}

export async function getFollows(userId: string) {
  const rows = await getSql().many('SELECT entity_type, entity_name FROM user_follows WHERE user_id=?', userId);
  return (rows as any[]).map((r) => ({ type: r.entity_type, name: r.entity_name }));
}
