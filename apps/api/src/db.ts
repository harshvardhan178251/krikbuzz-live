import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { config, DEMO_MATCH_ID } from './config.js';
import { bucketForRuns, scorePrediction } from './scorecard.js';
import { predictionWindow } from './prediction.js';
import { initSql, withTransaction, type QueryClient } from './sql.js';
import type { BallMessage, Bucket, PublicUser, Scoreboard } from './contracts.js';

let q!: QueryClient;

/** Portable DDL: BIGINT avoids 32-bit overflow for epoch-ms timestamps in Postgres. */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('fan','admin')),
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  team_a TEXT NOT NULL,
  team_b TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'live',
  ball_counter BIGINT NOT NULL DEFAULT 0,
  current_innings BIGINT NOT NULL DEFAULT 1,
  started_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS balls (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id),
  seq BIGINT NOT NULL,
  innings BIGINT NOT NULL,
  over_no BIGINT NOT NULL,
  ball_in_over BIGINT NOT NULL,
  batter TEXT NOT NULL,
  bowler TEXT NOT NULL,
  runs BIGINT NOT NULL,
  batter_runs BIGINT NOT NULL DEFAULT 0,
  extra_runs BIGINT NOT NULL DEFAULT 0,
  extra_type TEXT,
  is_legal BIGINT NOT NULL,
  is_wicket BIGINT NOT NULL,
  wicket_type TEXT,
  commentary TEXT,
  runs_after BIGINT NOT NULL,
  wickets_after BIGINT NOT NULL,
  legal_after BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  UNIQUE(match_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_balls_match_seq ON balls(match_id, seq);
CREATE INDEX IF NOT EXISTS idx_balls_match_over ON balls(match_id, innings, over_no);

CREATE TABLE IF NOT EXISTS predictions (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  innings BIGINT NOT NULL,
  over_no BIGINT NOT NULL,
  bucket TEXT NOT NULL CHECK (bucket IN ('0-5','6-10','11+')),
  points BIGINT,
  created_at BIGINT NOT NULL,
  UNIQUE(match_id, user_id, innings, over_no)
);
CREATE INDEX IF NOT EXISTS idx_pred_leaderboard ON predictions(match_id, points);

CREATE TABLE IF NOT EXISTS settlements (
  match_id TEXT NOT NULL REFERENCES matches(id),
  innings BIGINT NOT NULL,
  over_no BIGINT NOT NULL,
  actual_runs BIGINT NOT NULL,
  settled_at BIGINT NOT NULL,
  PRIMARY KEY(match_id, innings, over_no)
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  text TEXT NOT NULL,
  is_flagged BIGINT NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_match ON chat_messages(match_id, created_at);

CREATE TABLE IF NOT EXISTS innings_summaries (
  match_id TEXT NOT NULL REFERENCES matches(id),
  innings BIGINT NOT NULL,
  summary TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY(match_id, innings)
);

CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL,
  seq BIGINT,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  published_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_outbox_unpublished ON outbox(published_at, created_at);
`;

export async function initDb(): Promise<void> {
  q = await initSql();
  await q.exec(SCHEMA);
}

export function publicUser(row: any): PublicUser {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    createdAt: Number(row.created_at),
  };
}

export function toBallMessage(row: any): BallMessage {
  const lastSeq = Number(row.seq);
  const legal = Number(row.legal_after);
  const runs = Number(row.runs_after);
  const scoreboard: Scoreboard = {
    runs,
    wickets: Number(row.wickets_after),
    legalBalls: legal,
    overs: `${Math.floor(legal / 6)}.${legal % 6}`,
    runRate: legal > 0 ? (runs / (legal / 6)).toFixed(2) : '0.00',
    innings: Number(row.innings),
    lastSeq,
  };
  return {
    type: 'ball',
    seq: lastSeq,
    id: row.id,
    matchId: row.match_id,
    innings: Number(row.innings),
    over: Number(row.over_no),
    ballInOver: Number(row.ball_in_over),
    batter: row.batter,
    bowler: row.bowler,
    runs: Number(row.runs),
    batterRuns: Number(row.batter_runs),
    extraRuns: Number(row.extra_runs),
    extraType: row.extra_type ?? null,
    isLegal: !!row.is_legal,
    isWicket: !!row.is_wicket,
    wicketType: row.wicket_type ?? null,
    commentary: row.commentary ?? null,
    createdAt: Number(row.created_at),
    scoreboard,
  };
}

/* ---------------------------------- users --------------------------------- */

export async function getUserByEmail(email: string): Promise<any | undefined> {
  return q.one('SELECT * FROM users WHERE email = ?', email.toLowerCase());
}

export async function getUserById(id: string): Promise<any | undefined> {
  return q.one('SELECT * FROM users WHERE id = ?', id);
}

export async function createUser(email: string, password: string, name: string, role: 'fan' | 'admin' = 'fan'): Promise<any> {
  const id = randomUUID();
  const hash = bcrypt.hashSync(password, 10);
  await q.execute(
    'INSERT INTO users (id,email,password_hash,name,role,created_at) VALUES (?,?,?,?,?,?)',
    [id, email.toLowerCase(), hash, name, role, Date.now()]
  );
  return getUserById(id);
}

export async function listUsers(): Promise<any[]> {
  return q.many('SELECT * FROM users ORDER BY created_at');
}

/* --------------------------------- matches -------------------------------- */

export async function getMatch(id: string): Promise<any | undefined> {
  return q.one('SELECT * FROM matches WHERE id = ?', id);
}

export async function listMatches(): Promise<any[]> {
  return q.many('SELECT * FROM matches ORDER BY started_at');
}

export async function setCurrentInnings(id: string, innings: number): Promise<void> {
  await q.execute('UPDATE matches SET current_innings=? WHERE id=?', [innings, id]);
}

export async function matchSummary(m: any): Promise<any> {
  const last = await q.one(
    'SELECT runs_after,wickets_after,legal_after,seq FROM balls WHERE match_id=? ORDER BY seq DESC LIMIT 1', m.id
  ) as any;
  const runs = last ? Number(last.runs_after) : 0;
  const wickets = last ? Number(last.wickets_after) : 0;
  const legal = last ? Number(last.legal_after) : 0;
  return {
    id: m.id,
    name: m.name,
    teamA: m.team_a,
    teamB: m.team_b,
    status: m.status,
    innings: Number(m.current_innings),
    runs,
    wickets,
    legalBalls: legal,
    overs: `${Math.floor(legal / 6)}.${legal % 6}`,
    runRate: legal > 0 ? (runs / (legal / 6)).toFixed(2) : '0.00',
    lastSeq: last ? Number(last.seq) : 0,
    startedAt: Number(m.started_at),
  };
}

/* ---------------------------------- balls --------------------------------- */

// Injected by server.ts so db.ts never imports the bus.
let eventPublisher: (matchId: string, type: string, payload: any) => void = () => {};
export function setEventPublisher(fn: (matchId: string, type: string, payload: any) => void) {
  eventPublisher = fn;
}
let commentaryPublisher: (matchId: string, seq: number, text: string) => void = () => {};
export function setCommentaryPublisher(fn: (matchId: string, seq: number, text: string) => void) {
  commentaryPublisher = fn;
}

/** Publish committed outbox rows. At-least-once; consumers dedup by seq. */
export async function flushOutbox(matchId?: string): Promise<number> {
  const rows = matchId
    ? await q.many('SELECT * FROM outbox WHERE match_id=? AND published_at IS NULL ORDER BY created_at, rowid', matchId)
    : await q.many('SELECT * FROM outbox WHERE published_at IS NULL ORDER BY created_at, rowid');
  let sent = 0;
  for (const row of rows) {
    try {
      eventPublisher(row.match_id, row.type, JSON.parse(row.payload));
      await q.execute('UPDATE outbox SET published_at=? WHERE id=?', [Date.now(), row.id]);
      sent++;
    } catch {
      break; // retry on the next tick
    }
  }
  return sent;
}

export type BallInput = {
  innings: number;
  over: number;
  ballInOver: number;
  batter: string;
  bowler: string;
  runs: number;
  batterRuns: number;
  extraRuns: number;
  extraType: string | null;
  isLegal: boolean;
  isWicket: boolean;
  wicketType: string | null;
};

/** Atomically allocate seq, insert ball + outbox event, update running totals. */
export async function insertBall(matchId: string, input: BallInput): Promise<BallMessage> {
  const match = await getMatch(matchId);
  if (!match) throw Object.assign(new Error('Match not found'), { statusCode: 404 });

  const message = await withTransaction(async (tx) => {
    const fresh = (await tx.one('SELECT ball_counter FROM matches WHERE id=?', matchId))!;
    const seq = Number(fresh.ball_counter) + 1;
    const prev = await tx.one(
      'SELECT runs_after,wickets_after,legal_after FROM balls WHERE match_id=? AND innings=? ORDER BY seq DESC LIMIT 1',
      [matchId, input.innings]
    );
    const runsAfter = (prev ? Number(prev.runs_after) : 0) + input.runs;
    const wicketsAfter = (prev ? Number(prev.wickets_after) : 0) + (input.isWicket ? 1 : 0);
    const legalAfter = (prev ? Number(prev.legal_after) : 0) + (input.isLegal ? 1 : 0);
    const id = randomUUID();

    await tx.execute(`INSERT INTO balls
      (id,match_id,seq,innings,over_no,ball_in_over,batter,bowler,runs,batter_runs,extra_runs,extra_type,
       is_legal,is_wicket,wicket_type,commentary,runs_after,wickets_after,legal_after,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,?)`, [
      id, matchId, seq, input.innings, input.over, input.ballInOver,
      input.batter, input.bowler, input.runs, input.batterRuns, input.extraRuns, input.extraType,
      input.isLegal ? 1 : 0, input.isWicket ? 1 : 0, input.wicketType,
      runsAfter, wicketsAfter, legalAfter, Date.now(),
    ]);
    await tx.execute('UPDATE matches SET ball_counter=?, current_innings=? WHERE id=?', [seq, input.innings, matchId]);
    const row = (await tx.one('SELECT * FROM balls WHERE match_id=? AND seq=?', [matchId, seq]))!;
    const ballMessage = toBallMessage(row);
    await tx.execute(
      'INSERT INTO outbox (id,match_id,seq,type,payload,created_at) VALUES (?,?,?,?,?,?)',
      [randomUUID(), matchId, seq, 'ball', JSON.stringify(ballMessage), Date.now()]
    );
    return ballMessage;
  });

  await flushOutbox(matchId);
  return message;
}

export async function getBallsSince(matchId: string, since: number, limit = 2000): Promise<BallMessage[]> {
  const rows = await q.many(
    'SELECT * FROM balls WHERE match_id=? AND seq>? ORDER BY seq ASC LIMIT ?',
    [matchId, since, limit]
  );
  return rows.map(toBallMessage);
}

export async function getAllBalls(matchId: string): Promise<BallMessage[]> {
  const rows = await q.many('SELECT * FROM balls WHERE match_id=? ORDER BY seq ASC', matchId);
  return rows.map(toBallMessage);
}

export async function getLatestBall(matchId: string): Promise<BallMessage | undefined> {
  const row = await q.one('SELECT * FROM balls WHERE match_id=? ORDER BY seq DESC LIMIT 1', matchId);
  return row ? toBallMessage(row) : undefined;
}

export async function setCommentary(matchId: string, seq: number, text: string): Promise<void> {
  await q.execute('UPDATE balls SET commentary=? WHERE match_id=? AND seq=?', [text, matchId, seq]);
  commentaryPublisher(matchId, seq, text);
}

/* ------------------------------- predictions ------------------------------ */

export async function getPrediction(matchId: string, userId: string, innings: number, over: number): Promise<any | undefined> {
  return q.one(
    'SELECT * FROM predictions WHERE match_id=? AND user_id=? AND innings=? AND over_no=?',
    [matchId, userId, innings, over]
  );
}

export async function insertPrediction(matchId: string, userId: string, innings: number, over: number, bucket: Bucket): Promise<any> {
  await q.execute(
    `INSERT INTO predictions (id,match_id,user_id,innings,over_no,bucket,points,created_at)
     VALUES (?,?,?,?,?,?,NULL,?)`,
    [randomUUID(), matchId, userId, innings, over, bucket, Date.now()]
  );
  return getPrediction(matchId, userId, innings, over);
}

/**
 * Idempotent settlement: the settlement row is the lock. Even two concurrent
 * processes calling settleOver for the same over can award points at most once.
 */
export async function settleOver(matchId: string, innings: number, over: number, actualRuns: number): Promise<boolean> {
  return withTransaction(async (tx) => {
    const inserted = await tx.execute(
      `INSERT INTO settlements (match_id,innings,over_no,actual_runs,settled_at)
       VALUES (?,?,?,?,?) ON CONFLICT(match_id,innings,over_no) DO NOTHING`,
      [matchId, innings, over, actualRuns, Date.now()]
    );
    if (inserted === 0) return false;
    const rows = await tx.many(
      'SELECT * FROM predictions WHERE match_id=? AND innings=? AND over_no=? AND points IS NULL',
      [matchId, innings, over]
    );
    for (const row of rows) {
      await tx.execute('UPDATE predictions SET points=? WHERE id=?', [
        scorePrediction(actualRuns, row.bucket as Bucket), row.id,
      ]);
    }
    return true;
  });
}

export async function getOverRunTotal(matchId: string, innings: number, over: number): Promise<number> {
  const row = await q.one(
    'SELECT COALESCE(SUM(runs),0) AS total FROM balls WHERE match_id=? AND innings=? AND over_no=?',
    [matchId, innings, over]
  ) as any;
  return Number(row?.total ?? 0);
}

/** Any delivery, including a wide or no-ball, counts as the start of an over. */
export async function getDeliveryCountInOver(matchId: string, innings: number, over: number): Promise<number> {
  const row = await q.one(
    'SELECT COUNT(*) AS total FROM balls WHERE match_id=? AND innings=? AND over_no=?',
    [matchId, innings, over]
  ) as any;
  return Number(row?.total ?? 0);
}

export async function getPredictionState(matchId: string, userId?: string) {
  const match = await getMatch(matchId);
  const latest = await getLatestBall(matchId);
  const innings = latest?.innings ?? Number(match?.current_innings ?? 1);
  const legalBalls = latest ? latest.scoreboard.legalBalls : 0;
  const activeOver = Math.floor(legalBalls / 6) + 1;
  const deliveriesInActiveOver = await getDeliveryCountInOver(matchId, innings, activeOver);
  const window = predictionWindow(legalBalls, deliveriesInActiveOver);
  const mine = userId ? await getPrediction(matchId, userId, innings, window.openOver) : undefined;
  return {
    innings,
    ...window,
    activeOver,
    myPrediction: mine ? { bucket: mine.bucket as Bucket, points: mine.points === null ? null : Number(mine.points) } : null,
  };
}

export async function getOverPredictions(matchId: string, innings: number, over: number) {
  const rows = await q.many(`
    SELECT p.bucket, p.points, u.id AS userId, u.name AS name
    FROM predictions p JOIN users u ON u.id=p.user_id
    WHERE p.match_id=? AND p.innings=? AND p.over_no=?
    ORDER BY u.name
  `, [matchId, innings, over]);
  return rows.map((r) => ({
    userId: r.userId, name: r.name, bucket: r.bucket as Bucket,
    points: r.points === null ? null : Number(r.points),
  }));
}

export async function getLeaderboard(matchId: string): Promise<any[]> {
  const rows = await q.many(`
    SELECT u.id AS userId, u.name AS name,
           COALESCE(SUM(CASE WHEN p.points IS NOT NULL THEN p.points ELSE 0 END),0) AS points,
           COALESCE(SUM(CASE WHEN p.points=10 THEN 1 ELSE 0 END),0) AS correct,
           COALESCE(COUNT(p.id),0) AS predictions
    FROM users u
    LEFT JOIN predictions p ON p.user_id=u.id AND p.match_id=?
    GROUP BY u.id, u.name
    ORDER BY points DESC, correct DESC, u.name ASC
  `, matchId);
  return rows.map((r) => ({
    userId: r.userId, name: r.name,
    points: Number(r.points), correct: Number(r.correct), predictions: Number(r.predictions),
  }));
}

/* ----------------------------------- chat --------------------------------- */

export function publicChat(row: any) {
  return {
    id: row.id,
    matchId: row.match_id,
    userId: row.user_id,
    userName: row.user_name,
    text: row.text,
    isFlagged: !!row.is_flagged,
    createdAt: Number(row.created_at),
  };
}

export async function insertChat(matchId: string, userId: string, text: string, flagged = false): Promise<any> {
  const id = randomUUID();
  await q.execute(
    'INSERT INTO chat_messages (id,match_id,user_id,text,is_flagged,created_at) VALUES (?,?,?,?,?,?)',
    [id, matchId, userId, text, flagged ? 1 : 0, Date.now()]
  );
  return getChatById(id);
}

export async function getChatById(id: string): Promise<any | undefined> {
  const row = await q.one(`
    SELECT c.*, u.name AS user_name FROM chat_messages c JOIN users u ON u.id=c.user_id WHERE c.id=?
  `, id);
  return row ? publicChat(row) : undefined;
}

export async function listChat(matchId: string, limit = 100): Promise<any[]> {
  const rows = await q.many(`
    SELECT c.*, u.name AS user_name FROM chat_messages c JOIN users u ON u.id=c.user_id
    WHERE c.match_id=? ORDER BY c.created_at DESC, c.rowid DESC LIMIT ?
  `, [matchId, limit]);
  return rows.reverse().map(publicChat);
}

/* -------------------------------- summaries ------------------------------- */

export async function saveInningsSummary(matchId: string, innings: number, summary: string): Promise<void> {
  await q.execute(`INSERT INTO innings_summaries (match_id,innings,summary,created_at) VALUES (?,?,?,?)
                   ON CONFLICT(match_id,innings) DO UPDATE SET summary=excluded.summary, created_at=excluded.created_at`,
    [matchId, innings, summary, Date.now()]);
}

export async function getInningsSummary(matchId: string, innings: number): Promise<string | null> {
  const row = await q.one('SELECT summary FROM innings_summaries WHERE match_id=? AND innings=?', [matchId, innings]) as any;
  return row?.summary ?? null;
}

/* ---------------------------------- facts ---------------------------------- */

/** Structured, SQL-derived facts scoped to one innings. No free-form model queries. */
export async function buildFacts(matchId: string, atInnings?: number) {
  const match = await getMatch(matchId);
  if (!match) return null;
  const innings = atInnings ?? Number(match.current_innings);
  const all = await getAllBalls(matchId);
  const inningsBalls = all.filter((b) => b.innings === innings);
  const latest = inningsBalls[inningsBalls.length - 1];
  const score = latest?.scoreboard ?? {
    runs: 0, wickets: 0, legalBalls: 0, overs: '0.0', runRate: '0.00', innings, lastSeq: 0,
  };

  const batterRows = await q.many(`
    SELECT batter, SUM(batter_runs) AS runs, COUNT(*) AS balls_faced
    FROM balls WHERE match_id=? AND innings=? GROUP BY batter ORDER BY runs DESC, batter ASC
  `, [matchId, innings]);

  const bowlerRows = await q.many(`
    SELECT bowler, SUM(is_wicket) AS wickets, SUM(runs) AS runs_conceded
    FROM balls WHERE match_id=? AND innings=?
    GROUP BY bowler ORDER BY wickets DESC, runs_conceded ASC
  `, [matchId, innings]);

  const extras = await q.one(`
    SELECT COALESCE(SUM(extra_runs),0) AS total FROM balls
    WHERE match_id=? AND innings=? AND extra_type IS NOT NULL
  `, [matchId, innings]) as any;

  const boundaries = await q.one(`
    SELECT COALESCE(SUM(CASE WHEN runs=4 THEN 1 ELSE 0 END),0) AS fours,
           COALESCE(SUM(CASE WHEN runs=6 THEN 1 ELSE 0 END),0) AS sixes
    FROM balls WHERE match_id=? AND innings=?
  `, [matchId, innings]) as any;

  const matchTotals = await q.one(`
    SELECT COALESCE(SUM(runs),0) AS runs, COALESCE(SUM(is_wicket),0) AS wickets
    FROM balls WHERE match_id=?
  `, matchId) as any;

  const topScorers = batterRows.map((r) => ({
    batter: String(r.batter), runs: Number(r.runs), ballsFaced: Number(r.balls_faced),
  }));
  const bowlers = bowlerRows.map((r) => ({
    bowler: String(r.bowler), wickets: Number(r.wickets), runsConceded: Number(r.runs_conceded),
  }));

  return {
    match: {
      name: match.name,
      teamA: match.team_a as string,
      teamB: match.team_b as string,
      status: match.status as string,
      innings,
    },
    score: {
      runs: score.runs,
      wickets: score.wickets,
      overs: score.overs,
      legalBalls: score.legalBalls,
      runRate: score.runRate,
    },
    matchTotals: {
      runs: Number(matchTotals?.runs ?? 0),
      wickets: Number(matchTotals?.wickets ?? 0),
    },
    topScorers,
    bowlers,
    // Explicit player -> metric -> value map used by the AI answer validator.
    playerStats: [
      ...topScorers.map((s) => ({ name: s.batter, metric: 'runs', value: s.runs })),
      ...topScorers.map((s) => ({ name: s.batter, metric: 'ballsFaced', value: s.ballsFaced })),
      ...bowlers.map((b) => ({ name: b.bowler, metric: 'wickets', value: b.wickets })),
      ...bowlers.map((b) => ({ name: b.bowler, metric: 'runsConceded', value: b.runsConceded })),
    ],
    extras: Number(extras?.total ?? 0),
    boundaries: { fours: Number(boundaries?.fours ?? 0), sixes: Number(boundaries?.sixes ?? 0) },
    recentBalls: inningsBalls.slice(-6).map((b) => ({
      seq: b.seq, runs: b.runs, isWicket: b.isWicket, isLegal: b.isLegal,
      batter: b.batter, bowler: b.bowler, commentary: b.commentary,
    })),
    lastBallSeq: score.lastSeq,
  };
}

export type Facts = NonNullable<Awaited<ReturnType<typeof buildFacts>>>;

/* -------------------------------- helpers --------------------------------- */

export async function getInningsStats(matchId: string, innings: number) {
  const row = await q.one(`
    SELECT COALESCE(SUM(is_legal),0) AS legal,
           COALESCE(SUM(is_wicket),0) AS wickets,
           COALESCE(SUM(runs),0) AS runs
    FROM balls WHERE match_id=? AND innings=?
  `, [matchId, innings]) as any;
  return {
    legal: Number(row?.legal ?? 0),
    wickets: Number(row?.wickets ?? 0),
    runs: Number(row?.runs ?? 0),
  };
}

export async function getLegalInOver(matchId: string, innings: number, over: number): Promise<number> {
  const row = await q.one(
    'SELECT COALESCE(SUM(is_legal),0) AS legal FROM balls WHERE match_id=? AND innings=? AND over_no=?',
    [matchId, innings, over]
  ) as any;
  return Number(row?.legal ?? 0);
}

export async function getOutboxPendingCount(): Promise<number> {
  const row = await q.one('SELECT COUNT(*) AS c FROM outbox WHERE published_at IS NULL') as any;
  return Number(row?.c ?? 0);
}

export async function getSnapshot(matchId: string) {
  const match = await getMatch(matchId);
  if (!match) return null;
  const [summary, leaderboard, prediction, recent] = await Promise.all([
    matchSummary(match),
    getLeaderboard(matchId),
    getPredictionState(matchId),
    getBallsSince(matchId, Math.max(0, Number(match.ball_counter) - 50), 1000),
  ]);
  return { match: summary, leaderboard, prediction, recentBalls: recent };
}

export async function seed(): Promise<void> {
  if (!(await getMatch(DEMO_MATCH_ID))) {
    await q.execute(`INSERT INTO matches (id,name,team_a,team_b,status,ball_counter,current_innings,started_at)
                     VALUES (?,?,?,?,?,?,?,?)`,
      [DEMO_MATCH_ID, 'India vs Australia — Live Demo', 'India', 'Australia', 'live', 0, 1, Date.now()]);
  }
  if (config.adminSeedEnabled && !(await getUserByEmail(config.adminEmail))) {
    await createUser(config.adminEmail, config.adminPassword, 'Match Admin', 'admin');
  }
  const demoFans = [
    ['fan1@krikbuzz.local', 'RohitFan', 'fan123'],
    ['fan2@krikbuzz.local', 'KohliFan', 'fan123'],
    ['fan3@krikbuzz.local', 'BumrahFan', 'fan123'],
    ['fan4@krikbuzz.local', 'DhoniFan', 'fan123'],
  ] as const;
  for (const [email, name, password] of demoFans) {
    if (!(await getUserByEmail(email))) await createUser(email, password, name, 'fan');
  }
}
