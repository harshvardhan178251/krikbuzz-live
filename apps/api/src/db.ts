import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { config, DEMO_MATCH_ID } from './config.js';
import { bucketForRuns, scorePrediction } from './scorecard.js';
import { predictionWindow } from './prediction.js';
import type { BallMessage, Bucket, PublicUser, Scoreboard } from './contracts.js';

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });

export const db = new DatabaseSync(config.dbPath);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA busy_timeout = 5000;');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('fan','admin')),
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  team_a TEXT NOT NULL,
  team_b TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'live',
  ball_counter INTEGER NOT NULL DEFAULT 0,
  current_innings INTEGER NOT NULL DEFAULT 1,
  started_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS balls (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id),
  seq INTEGER NOT NULL,
  innings INTEGER NOT NULL,
  over_no INTEGER NOT NULL,
  ball_in_over INTEGER NOT NULL,
  batter TEXT NOT NULL,
  bowler TEXT NOT NULL,
  runs INTEGER NOT NULL,
  batter_runs INTEGER NOT NULL DEFAULT 0,
  extra_runs INTEGER NOT NULL DEFAULT 0,
  extra_type TEXT,
  is_legal INTEGER NOT NULL,
  is_wicket INTEGER NOT NULL,
  wicket_type TEXT,
  commentary TEXT,
  runs_after INTEGER NOT NULL,
  wickets_after INTEGER NOT NULL,
  legal_after INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(match_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_balls_match_seq ON balls(match_id, seq);
CREATE INDEX IF NOT EXISTS idx_balls_match_over ON balls(match_id, innings, over_no);

CREATE TABLE IF NOT EXISTS predictions (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  innings INTEGER NOT NULL,
  over_no INTEGER NOT NULL,
  bucket TEXT NOT NULL CHECK (bucket IN ('0-5','6-10','11+')),
  points INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(match_id, user_id, innings, over_no)
);
CREATE INDEX IF NOT EXISTS idx_pred_leaderboard ON predictions(match_id, points);

CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  text TEXT NOT NULL,
  is_flagged INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_match ON chat_messages(match_id, created_at);

CREATE TABLE IF NOT EXISTS innings_summaries (
  match_id TEXT NOT NULL REFERENCES matches(id),
  innings INTEGER NOT NULL,
  summary TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(match_id, innings)
);

-- Transactional outbox: the ball event is committed WITH the ball. A dispatch
-- failure can never lose a notification; replay/seq dedup makes redelivery safe.
CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL,
  seq INTEGER,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  published_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_outbox_unpublished ON outbox(published_at, created_at);
`);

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
  const scoreboard: Scoreboard = {
    runs: Number(row.runs_after),
    wickets: Number(row.wickets_after),
    legalBalls: Number(row.legal_after),
    overs: `${Math.floor(Number(row.legal_after) / 6)}.${Number(row.legal_after) % 6}`,
    runRate: Number(row.legal_after) > 0
      ? (Number(row.runs_after) / (Number(row.legal_after) / 6)).toFixed(2)
      : '0.00',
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

export function getUserByEmail(email: string): any | undefined {
  return db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE').get(email.toLowerCase());
}

export function getUserById(id: string): any | undefined {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
}

export function createUser(email: string, password: string, name: string, role: 'fan' | 'admin' = 'fan'): any {
  const id = randomUUID();
  const hash = bcrypt.hashSync(password, 10);
  db.prepare('INSERT INTO users (id,email,password_hash,name,role,created_at) VALUES (?,?,?,?,?,?)')
    .run(id, email.toLowerCase(), hash, name, role, Date.now());
  return getUserById(id);
}

export function listUsers(): any[] {
  return db.prepare('SELECT * FROM users ORDER BY created_at').all() as any[];
}

/* --------------------------------- matches -------------------------------- */

export function getMatch(id: string): any | undefined {
  return db.prepare('SELECT * FROM matches WHERE id = ?').get(id);
}

export function setCurrentInnings(id: string, innings: number) {
  db.prepare('UPDATE matches SET current_innings=? WHERE id=?').run(innings, id);
}

export function listMatches(): any[] {
  return db.prepare('SELECT * FROM matches ORDER BY started_at').all() as any[];
}

export function matchSummary(m: any) {
  const last = db.prepare('SELECT runs_after,wickets_after,legal_after,seq FROM balls WHERE match_id=? ORDER BY seq DESC LIMIT 1').get(m.id) as any;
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

// Injected by server.ts. Kept as a callback so db.ts never imports the bus.
let eventPublisher: (matchId: string, type: string, payload: any) => void = () => {};
export function setEventPublisher(fn: (matchId: string, type: string, payload: any) => void) {
  eventPublisher = fn;
}

/** Publish committed outbox rows. At-least-once delivery; consumers dedup by seq. */
export function flushOutbox(matchId?: string): number {
  const rows = (matchId
    ? db.prepare('SELECT * FROM outbox WHERE match_id=? AND published_at IS NULL ORDER BY created_at, rowid').all(matchId)
    : db.prepare('SELECT * FROM outbox WHERE published_at IS NULL ORDER BY created_at, rowid').all()
  ) as any[];
  let sent = 0;
  for (const row of rows) {
    try {
      eventPublisher(row.match_id, row.type, JSON.parse(row.payload));
      db.prepare('UPDATE outbox SET published_at=? WHERE id=?').run(Date.now(), row.id);
      sent++;
    } catch {
      break; // retry on the next tick
    }
  }
  return sent;
}

/** Atomically allocate a per-match sequence number, insert the ball and update running totals. */
export function insertBall(matchId: string, input: BallInput): BallMessage {
  const match = getMatch(matchId);
  if (!match) throw Object.assign(new Error('Match not found'), { statusCode: 404 });

  db.exec('BEGIN IMMEDIATE');
  let ballRow: any;
  try {
    const fresh = getMatch(matchId)!;
    const seq = Number(fresh.ball_counter) + 1;
    const prev = db.prepare(
      'SELECT runs_after,wickets_after,legal_after FROM balls WHERE match_id=? AND innings=? ORDER BY seq DESC LIMIT 1'
    ).get(matchId, input.innings) as any;
    const runsAfter = (prev ? Number(prev.runs_after) : 0) + input.runs;
    const wicketsAfter = (prev ? Number(prev.wickets_after) : 0) + (input.isWicket ? 1 : 0);
    const legalAfter = (prev ? Number(prev.legal_after) : 0) + (input.isLegal ? 1 : 0);

    const id = randomUUID();
    db.prepare(`INSERT INTO balls
      (id,match_id,seq,innings,over_no,ball_in_over,batter,bowler,runs,batter_runs,extra_runs,extra_type,
       is_legal,is_wicket,wicket_type,commentary,runs_after,wickets_after,legal_after,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,?)`)
      .run(
        id, matchId, seq, input.innings, input.over, input.ballInOver,
        input.batter, input.bowler, input.runs, input.batterRuns, input.extraRuns, input.extraType,
        input.isLegal ? 1 : 0, input.isWicket ? 1 : 0, input.wicketType,
        runsAfter, wicketsAfter, legalAfter, Date.now()
      );
    db.prepare('UPDATE matches SET ball_counter=?, current_innings=? WHERE id=?')
      .run(seq, input.innings, matchId);
    ballRow = db.prepare('SELECT * FROM balls WHERE match_id=? AND seq=?').get(matchId, seq);

    const message = toBallMessage(ballRow);
    db.prepare('INSERT INTO outbox (id,match_id,seq,type,payload,created_at) VALUES (?,?,?,?,?,?)')
      .run(randomUUID(), matchId, seq, 'ball', JSON.stringify(message), Date.now());
    db.exec('COMMIT');
    flushOutbox(matchId);
    return message;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function getBallsSince(matchId: string, since: number): BallMessage[] {
  const rows = db.prepare(
    'SELECT * FROM balls WHERE match_id=? AND seq>? ORDER BY seq ASC'
  ).all(matchId, since) as any[];
  return rows.map(toBallMessage);
}

export function getBallsForOver(matchId: string, innings: number, over: number): BallMessage[] {
  const rows = db.prepare(
    'SELECT * FROM balls WHERE match_id=? AND innings=? AND over_no=? ORDER BY seq ASC'
  ).all(matchId, innings, over) as any[];
  return rows.map(toBallMessage);
}

export function getAllBalls(matchId: string): BallMessage[] {
  const rows = db.prepare('SELECT * FROM balls WHERE match_id=? ORDER BY seq ASC').all(matchId) as any[];
  return rows.map(toBallMessage);
}

export function getLatestBall(matchId: string): BallMessage | undefined {
  const row = db.prepare('SELECT * FROM balls WHERE match_id=? ORDER BY seq DESC LIMIT 1').get(matchId) as any;
  return row ? toBallMessage(row) : undefined;
}

export function setCommentary(matchId: string, seq: number, text: string): void {
  db.prepare('UPDATE balls SET commentary=? WHERE match_id=? AND seq=?').run(text, matchId, seq);
  busPublishCommentary(matchId, seq, text);
}

// Injected by server.ts to avoid a circular import at module load time.
let commentaryPublisher: (matchId: string, seq: number, text: string) => void = () => {};
export function setCommentaryPublisher(fn: (matchId: string, seq: number, text: string) => void) {
  commentaryPublisher = fn;
}
function busPublishCommentary(matchId: string, seq: number, text: string) {
  commentaryPublisher(matchId, seq, text);
}

/* ------------------------------- predictions ------------------------------ */

export function getPrediction(matchId: string, userId: string, innings: number, over: number): any | undefined {
  return db.prepare(
    'SELECT * FROM predictions WHERE match_id=? AND user_id=? AND innings=? AND over_no=?'
  ).get(matchId, userId, innings, over);
}

export function insertPrediction(matchId: string, userId: string, innings: number, over: number, bucket: Bucket): any {
  const id = randomUUID();
  db.prepare(`INSERT INTO predictions (id,match_id,user_id,innings,over_no,bucket,points,created_at)
              VALUES (?,?,?,?,?,?,NULL,?)`).run(id, matchId, userId, innings, over, bucket, Date.now());
  return getPrediction(matchId, userId, innings, over);
}

export function settleOver(matchId: string, innings: number, over: number, actualRuns: number): void {
  const rows = db.prepare(
    'SELECT * FROM predictions WHERE match_id=? AND innings=? AND over_no=? AND points IS NULL'
  ).all(matchId, innings, over) as any[];
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of rows) {
      const points = scorePrediction(actualRuns, row.bucket as Bucket);
      db.prepare('UPDATE predictions SET points=? WHERE id=?').run(points, row.id);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function getOverRunTotal(matchId: string, innings: number, over: number): number {
  // A fan predicts "runs in the next over" — that includes wides and no-balls,
  // not just runs scored off legal deliveries.
  const row = db.prepare(
    'SELECT COALESCE(SUM(runs),0) AS total FROM balls WHERE match_id=? AND innings=? AND over_no=?'
  ).get(matchId, innings, over) as any;
  return Number(row?.total ?? 0);
}

export function getPredictionState(matchId: string, userId?: string) {
  const latest = getLatestBall(matchId);
  const innings = latest?.innings ?? Number(getMatch(matchId)?.current_innings ?? 1);
  const window = predictionWindow(latest ? latest.scoreboard.legalBalls : 0);
  const mine = userId ? getPrediction(matchId, userId, innings, window.openOver) : undefined;
  return {
    innings,
    ...window,
    myPrediction: mine ? { bucket: mine.bucket as Bucket, points: mine.points } : null,
  };
}

/** Scored predictions for one over — used by the UI and by contract tests. */
export function getOverPredictions(matchId: string, innings: number, over: number) {
  const rows = db.prepare(`
    SELECT p.bucket, p.points, u.id AS userId, u.name AS name
    FROM predictions p JOIN users u ON u.id=p.user_id
    WHERE p.match_id=? AND p.innings=? AND p.over_no=?
    ORDER BY u.name COLLATE NOCASE
  `).all(matchId, innings, over) as any[];
  return rows.map((r) => ({
    userId: r.userId, name: r.name, bucket: r.bucket as Bucket,
    points: r.points === null ? null : Number(r.points),
  }));
}

export function getLeaderboard(matchId: string): any[] {
  return db.prepare(`
    SELECT u.id AS userId, u.name AS name,
           COALESCE(SUM(CASE WHEN p.points IS NOT NULL THEN p.points ELSE 0 END),0) AS points,
           COALESCE(SUM(CASE WHEN p.points=10 THEN 1 ELSE 0 END),0) AS correct,
           COALESCE(COUNT(p.id),0) AS predictions
    FROM users u
    LEFT JOIN predictions p ON p.user_id=u.id AND p.match_id=?
    GROUP BY u.id
    ORDER BY points DESC, correct DESC, u.name COLLATE NOCASE ASC
  `).all(matchId) as any[];
}

/* ----------------------------------- chat --------------------------------- */

export function insertChat(matchId: string, userId: string, text: string, flagged = false): any {
  const id = randomUUID();
  db.prepare('INSERT INTO chat_messages (id,match_id,user_id,text,is_flagged,created_at) VALUES (?,?,?,?,?,?)')
    .run(id, matchId, userId, text, flagged ? 1 : 0, Date.now());
  return getChatById(id);
}

export function getChatById(id: string): any | undefined {
  const row = db.prepare(`
    SELECT c.*, u.name AS user_name FROM chat_messages c JOIN users u ON u.id=c.user_id WHERE c.id=?
  `).get(id) as any;
  return row ? publicChat(row) : undefined;
}

export function listChat(matchId: string, limit = 100): any[] {
  const rows = db.prepare(`
    SELECT c.*, u.name AS user_name FROM chat_messages c JOIN users u ON u.id=c.user_id
    WHERE c.match_id=? ORDER BY c.created_at DESC, c.rowid DESC LIMIT ?
  `).all(matchId, limit) as any[];
  return rows.reverse().map(publicChat);
}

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

/* -------------------------------- summaries ------------------------------- */

export function saveInningsSummary(matchId: string, innings: number, summary: string) {
  db.prepare(`INSERT INTO innings_summaries (match_id,innings,summary,created_at) VALUES (?,?,?,?)
              ON CONFLICT(match_id,innings) DO UPDATE SET summary=excluded.summary, created_at=excluded.created_at`)
    .run(matchId, innings, summary, Date.now());
}

export function getInningsSummary(matchId: string, innings: number): string | null {
  const row = db.prepare('SELECT summary FROM innings_summaries WHERE match_id=? AND innings=?').get(matchId, innings) as any;
  return row?.summary ?? null;
}

/* ---------------------------------- facts ---------------------------------- */

export function buildFacts(matchId: string, atInnings?: number) {
  const match = getMatch(matchId);
  if (!match) return null;
  const innings = atInnings ?? Number(match.current_innings);
  const all = getAllBalls(matchId);
  const inningsBalls = all.filter((b) => b.innings === innings);
  const latest = inningsBalls[inningsBalls.length - 1];
  const score = latest?.scoreboard ?? {
    runs: 0, wickets: 0, legalBalls: 0, overs: '0.0', runRate: '0.00', innings, lastSeq: 0,
  };

  // Every stat is scoped to ONE innings. Mixing innings would let the model
  // answer "top scorer" with a player from a different batting side.
  const batterRows = db.prepare(`
    SELECT batter, SUM(batter_runs) AS runs, COUNT(*) AS balls_faced
    FROM balls WHERE match_id=? AND innings=? GROUP BY batter ORDER BY runs DESC, batter ASC
  `).all(matchId, innings) as any[];

  const bowlerRows = db.prepare(`
    SELECT bowler, SUM(is_wicket) AS wickets, SUM(runs) AS runs_conceded
    FROM balls WHERE match_id=? AND innings=?
    GROUP BY bowler ORDER BY wickets DESC, runs_conceded ASC
  `).all(matchId, innings) as any[];

  const extras = db.prepare(`
    SELECT COALESCE(SUM(extra_runs),0) AS total FROM balls
    WHERE match_id=? AND innings=? AND extra_type IS NOT NULL
  `).get(matchId, innings) as any;

  const boundaries = db.prepare(`
    SELECT COALESCE(SUM(CASE WHEN runs=4 THEN 1 ELSE 0 END),0) AS fours,
           COALESCE(SUM(CASE WHEN runs=6 THEN 1 ELSE 0 END),0) AS sixes
    FROM balls WHERE match_id=? AND innings=?
  `).get(matchId, innings) as any;

  const matchTotals = db.prepare(`
    SELECT COALESCE(SUM(runs),0) AS runs, COALESCE(SUM(is_wicket),0) AS wickets
    FROM balls WHERE match_id=?
  `).get(matchId) as any;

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
    topScorers: batterRows.map((r) => ({ batter: r.batter, runs: Number(r.runs), ballsFaced: Number(r.balls_faced) })),
    bowlers: bowlerRows.map((r) => ({ bowler: r.bowler, wickets: Number(r.wickets), runsConceded: Number(r.runs_conceded) })),
    extras: Number(extras?.total ?? 0),
    boundaries: { fours: Number(boundaries?.fours ?? 0), sixes: Number(boundaries?.sixes ?? 0) },
    recentBalls: inningsBalls.slice(-6).map((b) => ({
      seq: b.seq, runs: b.runs, isWicket: b.isWicket, isLegal: b.isLegal,
      batter: b.batter, bowler: b.bowler, commentary: b.commentary,
    })),
    lastBallSeq: score.lastSeq,
  };
}

export type Facts = NonNullable<ReturnType<typeof buildFacts>>;

export function seed() {
  if (!getMatch(DEMO_MATCH_ID)) {
    db.prepare(`INSERT INTO matches (id,name,team_a,team_b,status,ball_counter,current_innings,started_at)
                VALUES (?,?,?,?,?,?,?,?)`)
      .run(DEMO_MATCH_ID, 'India vs Australia — Live Demo', 'India', 'Australia', 'live', 0, 1, Date.now());
  }
  if (!getUserByEmail(config.adminEmail)) {
    createUser(config.adminEmail, config.adminPassword, 'Match Admin', 'admin');
  }
  const demoFans = [
    ['fan1@krikbuzz.local', 'RohitFan', 'fan123'],
    ['fan2@krikbuzz.local', 'KohliFan', 'fan123'],
    ['fan3@krikbuzz.local', 'BumrahFan', 'fan123'],
    ['fan4@krikbuzz.local', 'DhoniFan', 'fan123'],
  ] as const;
  for (const [email, name, password] of demoFans) {
    if (!getUserByEmail(email)) createUser(email, password, name, 'fan');
  }
}

export function expectedOverBalls(innings: number, over: number) {
  return bucketForRuns(getOverRunTotal(DEMO_MATCH_ID, innings, over));
}

export function getInningsStats(matchId: string, innings: number) {
  const row = db.prepare(`
    SELECT COALESCE(SUM(is_legal),0) AS legal,
           COALESCE(SUM(is_wicket),0) AS wickets,
           COALESCE(SUM(runs),0) AS runs
    FROM balls WHERE match_id=? AND innings=?
  `).get(matchId, innings) as any;
  return {
    legal: Number(row?.legal ?? 0),
    wickets: Number(row?.wickets ?? 0),
    runs: Number(row?.runs ?? 0),
  };
}

export function getLegalInOver(matchId: string, innings: number, over: number): number {
  const row = db.prepare(
    'SELECT COALESCE(SUM(is_legal),0) AS legal FROM balls WHERE match_id=? AND innings=? AND over_no=?'
  ).get(matchId, innings, over) as any;
  return Number(row?.legal ?? 0);
}
