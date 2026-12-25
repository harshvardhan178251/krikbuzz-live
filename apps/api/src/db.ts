import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { config, DEMO_MATCH_ID } from './config.js';
import { bucketForRuns, scorePrediction } from './scorecard.js';
import { predictionWindow } from './prediction.js';
import { initSql, withTransaction, activeDriver, type QueryClient } from './sql.js';
import type { BallMessage, Bucket, PublicUser, Scoreboard } from './contracts.js';
import type { ExtraType, WicketType } from './cricket.js';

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
  cycle BIGINT NOT NULL DEFAULT 1,
  target BIGINT,
  result TEXT,
  first_innings_runs BIGINT,
  first_innings_wickets BIGINT,
  first_innings_legal BIGINT,
  break_until BIGINT,
  started_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS balls (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id),
  seq BIGINT NOT NULL,
  cycle BIGINT NOT NULL DEFAULT 1,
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
  is_delivery BIGINT NOT NULL DEFAULT 1,
  is_wicket BIGINT NOT NULL,
  wicket_type TEXT,
  bowler_wicket BIGINT NOT NULL DEFAULT 0,
  bowler_runs BIGINT NOT NULL DEFAULT 0,
  shot_x BIGINT,
  shot_y BIGINT,
  pitch_x BIGINT,
  pitch_y BIGINT,
  commentary TEXT,
  runs_after BIGINT NOT NULL,
  wickets_after BIGINT NOT NULL,
  legal_after BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  UNIQUE(match_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_balls_match_seq ON balls(match_id, seq);
CREATE INDEX IF NOT EXISTS idx_balls_match_cycle ON balls(match_id, cycle, innings, over_no);

CREATE TABLE IF NOT EXISTS predictions (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id),
  cycle BIGINT NOT NULL DEFAULT 1,
  user_id TEXT NOT NULL REFERENCES users(id),
  innings BIGINT NOT NULL,
  over_no BIGINT NOT NULL,
  bucket TEXT NOT NULL CHECK (bucket IN ('0-5','6-10','11+')),
  points BIGINT,
  created_at BIGINT NOT NULL,
  UNIQUE(match_id, cycle, user_id, innings, over_no)
);
CREATE INDEX IF NOT EXISTS idx_pred_leaderboard ON predictions(match_id, cycle, points);

CREATE TABLE IF NOT EXISTS settlements (
  match_id TEXT NOT NULL REFERENCES matches(id),
  cycle BIGINT NOT NULL DEFAULT 1,
  innings BIGINT NOT NULL,
  over_no BIGINT NOT NULL,
  actual_runs BIGINT NOT NULL,
  settled_at BIGINT NOT NULL,
  PRIMARY KEY(match_id, cycle, innings, over_no)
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
  cycle BIGINT NOT NULL DEFAULT 1,
  innings BIGINT NOT NULL,
  summary TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY(match_id, cycle, innings)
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

-- Cached commentary variants: generated once per ball per language/style and
-- broadcast to all fans instead of one LLM call per viewer.
-- Licensed provider mapping, duplicate/correction tracking and feed health.
CREATE TABLE IF NOT EXISTS external_id_map (
  entity_type TEXT NOT NULL,
  external_id TEXT NOT NULL,
  internal_id TEXT NOT NULL,
  match_id TEXT,
  PRIMARY KEY(entity_type, external_id)
);
CREATE TABLE IF NOT EXISTS provider_deliveries (
  match_id TEXT NOT NULL,
  external_delivery_id TEXT NOT NULL,
  seq BIGINT NOT NULL,
  source_timestamp BIGINT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  payload_hash TEXT NOT NULL,
  applied_at BIGINT NOT NULL,
  PRIMARY KEY(match_id, external_delivery_id)
);
CREATE TABLE IF NOT EXISTS provider_state (
  match_id TEXT PRIMARY KEY,
  provider_status TEXT NOT NULL DEFAULT 'ok',
  last_source_timestamp BIGINT,
  last_updated_at BIGINT,
  last_error TEXT,
  consecutive_failures BIGINT NOT NULL DEFAULT 0,
  corrections_applied BIGINT NOT NULL DEFAULT 0,
  duplicates_ignored BIGINT NOT NULL DEFAULT 0,
  feed_lag_ms BIGINT NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS corrections (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL,
  seq BIGINT NOT NULL,
  external_delivery_id TEXT NOT NULL,
  before_runs BIGINT NOT NULL,
  after_runs BIGINT NOT NULL,
  before_wickets BIGINT NOT NULL,
  after_wickets BIGINT NOT NULL,
  reason TEXT,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS notification_preferences (
  user_id TEXT PRIMARY KEY,
  wicket BIGINT NOT NULL DEFAULT 1,
  milestone BIGINT NOT NULL DEFAULT 1,
  over_end BIGINT NOT NULL DEFAULT 0,
  last_over BIGINT NOT NULL DEFAULT 1,
  wp_swing BIGINT NOT NULL DEFAULT 1,
  match_result BIGINT NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL,
  type TEXT NOT NULL,
  seq BIGINT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS user_follows (
  user_id TEXT NOT NULL,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('team','player','match')),
  entity_name TEXT NOT NULL,
  PRIMARY KEY(user_id, entity_type, entity_name)
);

CREATE TABLE IF NOT EXISTS historical_matchups (
  batter TEXT NOT NULL,
  bowler TEXT NOT NULL,
  balls BIGINT NOT NULL,
  runs BIGINT NOT NULL,
  dismissals BIGINT NOT NULL,
  source TEXT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY(batter, bowler)
);

CREATE TABLE IF NOT EXISTS commentary_cache (
  match_id TEXT NOT NULL,
  seq BIGINT NOT NULL,
  lang TEXT NOT NULL,
  style TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY(match_id, seq, lang, style)
);
`;

/** Add columns introduced by the cricket-lifecycle upgrade to existing databases. */
async function migrate(): Promise<void> {
  const columns = async (table: string): Promise<Set<string>> => {
    if (activeDriver() === 'postgres') {
      const rows = await q.many('SELECT column_name FROM information_schema.columns WHERE table_name = ?', table);
      return new Set(rows.map((r) => String(r.column_name)));
    }
    const rows = await q.many(`PRAGMA table_info(${table})`);
    return new Set(rows.map((r) => String(r.name)));
  };
  const add = async (table: string, name: string, ddl: string) => {
    const existing = await columns(table);
    if (!existing.has(name)) await q.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
  };
  await add('matches', 'cycle', 'BIGINT NOT NULL DEFAULT 1');
  await add('matches', 'status', "TEXT NOT NULL DEFAULT 'live'");
  await add('matches', 'target', 'BIGINT');
  await add('matches', 'result', 'TEXT');
  await add('matches', 'first_innings_runs', 'BIGINT');
  await add('matches', 'first_innings_wickets', 'BIGINT');
  await add('matches', 'first_innings_legal', 'BIGINT');
  await add('matches', 'break_until', 'BIGINT');
  await add('balls', 'cycle', 'BIGINT NOT NULL DEFAULT 1');
  await add('balls', 'is_delivery', 'BIGINT NOT NULL DEFAULT 1');
  await add('balls', 'bowler_wicket', 'BIGINT NOT NULL DEFAULT 0');
  await add('balls', 'bowler_runs', 'BIGINT NOT NULL DEFAULT 0');
  await add('predictions', 'cycle', 'BIGINT NOT NULL DEFAULT 1');
  await add('settlements', 'cycle', 'BIGINT NOT NULL DEFAULT 1');
  await add('innings_summaries', 'cycle', 'BIGINT NOT NULL DEFAULT 1');
  await add('balls', 'shot_x', 'BIGINT');
  await add('balls', 'shot_y', 'BIGINT');
  await add('balls', 'pitch_x', 'BIGINT');
  await add('balls', 'pitch_y', 'BIGINT');
}

/** Diagnostic/test/provider helper for raw DML against the active driver. */
export function rawExec(statement: string): Promise<void> { return q.exec(statement); }
export function getSql(): QueryClient { return q; }

export async function initDb(): Promise<void> {
  q = await initSql();
  await q.exec(SCHEMA);
  await migrate();
}

export function publicUser(row: any): PublicUser {
  return {
    id: row.id, email: row.email, name: row.name, role: row.role,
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
    // Zero legal balls must never divide by zero.
    runRate: legal > 0 ? (runs / (legal / 6)).toFixed(2) : '0.00',
    innings: Number(row.innings),
    lastSeq,
  };
  return {
    type: 'ball', seq: lastSeq, id: row.id, matchId: row.match_id, cycle: Number(row.cycle),
    innings: Number(row.innings), over: Number(row.over_no), ballInOver: Number(row.ball_in_over),
    batter: row.batter, bowler: row.bowler,
    runs: Number(row.runs), batterRuns: Number(row.batter_runs), extraRuns: Number(row.extra_runs),
    extraType: (row.extra_type ?? null) as ExtraType,
    isLegal: !!row.is_legal, isDelivery: row.is_delivery === undefined ? true : !!row.is_delivery,
    isWicket: !!row.is_wicket,
    wicketType: (row.wicket_type ?? null) as WicketType,
    bowlerWicket: !!row.bowler_wicket, bowlerRuns: Number(row.bowler_runs ?? row.runs),
    shot: row.shot_x === null || row.shot_x === undefined ? null
      : { x: Number(row.shot_x), y: Number(row.shot_y) },
    pitch: row.pitch_x === null || row.pitch_x === undefined ? null
      : { x: Number(row.pitch_x), y: Number(row.pitch_y) },
    commentary: row.commentary ?? null, createdAt: Number(row.created_at), scoreboard,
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

/* --------------------------------- matches -------------------------------- */

export async function getMatch(id: string): Promise<any | undefined> {
  return q.one('SELECT * FROM matches WHERE id = ?', id);
}
export async function upsertAdmin(email: string, password: string, name = 'Match Admin'): Promise<any> {
  const normalized = email.toLowerCase();
  const existing = await getUserByEmail(normalized);
  const hash = bcrypt.hashSync(password, 10);
  if (existing) {
    await q.execute('UPDATE users SET password_hash=?, role=? WHERE id=?', [hash, 'admin', existing.id]);
    return getUserById(existing.id);
  }
  return createUser(normalized, password, name, 'admin');
}

export async function listMatches(): Promise<any[]> {
  return q.many('SELECT * FROM matches ORDER BY started_at');
}
export async function updateMatch(id: string, fields: Record<string, any>): Promise<void> {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  const set = keys.map((k) => `${k}=?`).join(', ');
  await q.execute(`UPDATE matches SET ${set} WHERE id=?`, [...keys.map((k) => fields[k]), id]);
}
export async function matchSummary(m: any): Promise<any> {
  const last = await q.one(
    'SELECT runs_after,wickets_after,legal_after,seq FROM balls WHERE match_id=? ORDER BY seq DESC LIMIT 1', m.id
  );
  const runs = last ? Number(last.runs_after) : 0;
  const wickets = last ? Number(last.wickets_after) : 0;
  const legal = last ? Number(last.legal_after) : 0;
  return {
    id: m.id, name: m.name, teamA: m.team_a, teamB: m.team_b,
    status: m.status, cycle: Number(m.cycle),
    innings: Number(m.current_innings),
    target: m.target === null || m.target === undefined ? null : Number(m.target),
    result: m.result ?? null,
    runs, wickets, legalBalls: legal,
    overs: `${Math.floor(legal / 6)}.${legal % 6}`,
    runRate: legal > 0 ? (runs / (legal / 6)).toFixed(2) : '0.00',
    lastSeq: last ? Number(last.seq) : 0,
    startedAt: Number(m.started_at),
  };
}

/* ---------------------------------- balls --------------------------------- */

let eventPublisher: (matchId: string, type: string, payload: any) => void = () => {};
export function setEventPublisher(fn: (matchId: string, type: string, payload: any) => void) { eventPublisher = fn; }
let commentaryPublisher: (matchId: string, seq: number, text: string, lang?: string, style?: string) => void = () => {};
export function setCommentaryPublisher(fn: (matchId: string, seq: number, text: string, lang?: string, style?: string) => void) { commentaryPublisher = fn; }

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
    } catch { break; }
  }
  return sent;
}

export type BallInput = {
  cycle: number; innings: number; over: number; ballInOver: number;
  batter: string; bowler: string;
  runs: number; batterRuns: number; extraRuns: number; extraType: ExtraType;
  isLegal: boolean; isDelivery: boolean; isWicket: boolean; wicketType: WicketType;
  bowlerWicket: boolean; bowlerRuns: number;
  shot: { x: number; y: number } | null;
  pitch: { x: number; y: number } | null;
};

/** Atomic UPDATE ... RETURNING gives distinct seqs under concurrent Postgres writers. */
export async function insertBall(matchId: string, input: BallInput): Promise<BallMessage> {
  const match = await getMatch(matchId);
  if (!match) throw Object.assign(new Error('Match not found'), { statusCode: 404 });

  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const message = await withTransaction(async (tx) => {
        // Atomic increment on the match row is safe on both SQLite and Postgres.
        const fresh = await tx.one(
          'UPDATE matches SET ball_counter = ball_counter + 1 WHERE id=? RETURNING ball_counter', matchId
        );
        if (!fresh) throw Object.assign(new Error('Match not found'), { statusCode: 404 });
        const seq = Number(fresh.ball_counter);
        const prev = await tx.one(
          'SELECT runs_after,wickets_after,legal_after FROM balls WHERE match_id=? AND cycle=? AND innings=? ORDER BY seq DESC LIMIT 1',
          [matchId, input.cycle, input.innings]
        );
        const runsAfter = (prev ? Number(prev.runs_after) : 0) + input.runs;
        const wicketsAfter = (prev ? Number(prev.wickets_after) : 0) + (input.isWicket ? 1 : 0);
        const legalAfter = (prev ? Number(prev.legal_after) : 0) + (input.isLegal ? 1 : 0);
        const id = randomUUID();

        await tx.execute(`INSERT INTO balls
          (id,match_id,seq,cycle,innings,over_no,ball_in_over,batter,bowler,runs,batter_runs,extra_runs,extra_type,
           is_legal,is_delivery,is_wicket,wicket_type,bowler_wicket,bowler_runs,shot_x,shot_y,pitch_x,pitch_y,commentary,
           runs_after,wickets_after,legal_after,created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,?)`, [
          id, matchId, seq, input.cycle, input.innings, input.over, input.ballInOver,
          input.batter, input.bowler, input.runs, input.batterRuns, input.extraRuns, input.extraType,
          input.isLegal ? 1 : 0, input.isDelivery ? 1 : 0, input.isWicket ? 1 : 0, input.wicketType,
          input.bowlerWicket ? 1 : 0, input.bowlerRuns,
          input.shot?.x ?? null, input.shot?.y ?? null, input.pitch?.x ?? null, input.pitch?.y ?? null,
          runsAfter, wicketsAfter, legalAfter, Date.now(),
        ]);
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
    } catch (err: any) {
      const msg = String(err?.message ?? '');
      if (attempt < 3 && /UNIQUE|duplicate key|SQLITE_BUSY|deadlock|serialization/i.test(msg)) {
        await new Promise((r) => setTimeout(r, 15 * (attempt + 1) + Math.random() * 10));
        continue;
      }
      throw err;
    }
  }
  throw new Error('Could not allocate a ball sequence');
}

export async function getBallsSince(matchId: string, since: number, limit = 2000): Promise<BallMessage[]> {
  const rows = await q.many('SELECT * FROM balls WHERE match_id=? AND seq>? ORDER BY seq ASC LIMIT ?', [matchId, since, limit]);
  return rows.map(toBallMessage);
}

/** Complete replay from SQL, paged until exhausted. Never truncates history. */
export async function getBallsAfter(matchId: string, since: number, pageSize = 2000): Promise<BallMessage[]> {
  const out: BallMessage[] = [];
  let cursor = since;
  for (let page = 0; page < 100; page++) {
    const batch = await getBallsSince(matchId, cursor, pageSize);
    out.push(...batch);
    if (batch.length < pageSize) break;
    cursor = batch[batch.length - 1].seq;
  }
  return out;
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

export async function saveCommentaryVariant(
  matchId: string, seq: number, lang: string, style: string, text: string
): Promise<void> {
  await q.execute(
    `INSERT INTO commentary_cache (match_id,seq,lang,style,text,created_at) VALUES (?,?,?,?,?,?)
     ON CONFLICT(match_id,seq,lang,style) DO UPDATE SET text=excluded.text`,
    [matchId, seq, lang, style, text, Date.now()]
  );
  if (lang === 'en') await q.execute('UPDATE balls SET commentary=? WHERE match_id=? AND seq=?', [text, matchId, seq]);
  commentaryPublisher(matchId, seq, text, lang, style);
}

export async function getCommentaryVariants(matchId: string, seq: number): Promise<any[]> {
  const rows = await q.many('SELECT lang, style, text FROM commentary_cache WHERE match_id=? AND seq=?', [matchId, seq]);
  return rows.map((r) => ({ lang: r.lang, style: r.style, text: r.text }));
}

/* ------------------------------- predictions ------------------------------ */

export async function getPrediction(matchId: string, userId: string, cycle: number, innings: number, over: number): Promise<any | undefined> {
  return q.one(
    'SELECT * FROM predictions WHERE match_id=? AND cycle=? AND user_id=? AND innings=? AND over_no=?',
    [matchId, cycle, userId, innings, over]
  );
}

export type PredictionResult =
  | { ok: true; prediction: any }
  | { ok: false; status: number; error: string; openOver?: number };

/**
 * Atomic lock check + insert in ONE transaction. A prediction cannot race with
 * the first delivery of the over, and a duplicate cannot slip through.
 */
export async function insertPredictionAtomic(
  matchId: string, userId: string, innings: number, over: number, bucket: Bucket
): Promise<PredictionResult> {
  try {
    return await withTransaction(async (tx) => {
      const match = (await tx.one('SELECT * FROM matches WHERE id=?', matchId))!;
      const cycle = Number(match.cycle);
      const last = await tx.one('SELECT legal_after, innings FROM balls WHERE match_id=? ORDER BY seq DESC LIMIT 1', matchId);
      const currentInnings = last ? Number(last.innings) : Number(match.current_innings);
      const legalBalls = last ? Number(last.legal_after) : 0;
      const activeOver = Math.floor(legalBalls / 6) + 1;
      const deliveries = await tx.one(
        'SELECT COUNT(*) AS total FROM balls WHERE match_id=? AND cycle=? AND innings=? AND over_no=?',
        [matchId, cycle, currentInnings, activeOver]
      );
      const window = predictionWindow(legalBalls, Number(deliveries?.total ?? 0));

      if (innings !== currentInnings) {
        return { ok: false, status: 409, error: `Predictions for innings ${innings} are not open`, openOver: window.openOver };
      }
      if (over !== window.openOver) {
        return {
          ok: false, status: 409,
          error: `Predictions for over ${over} are locked. Only over ${window.openOver} is open.`,
          openOver: window.openOver,
        };
      }
      const existing = await tx.one(
        'SELECT id FROM predictions WHERE match_id=? AND cycle=? AND user_id=? AND innings=? AND over_no=?',
        [matchId, cycle, userId, innings, over]
      );
      if (existing) return { ok: false, status: 409, error: 'You already predicted this over' };

      const id = randomUUID();
      await tx.execute(
        `INSERT INTO predictions (id,match_id,cycle,user_id,innings,over_no,bucket,points,created_at)
         VALUES (?,?,?,?,?,?,?,NULL,?)`,
        [id, matchId, cycle, userId, innings, over, bucket, Date.now()]
      );
      const row = (await tx.one('SELECT * FROM predictions WHERE id=?', id))!;
      return { ok: true, prediction: row };
    });
  } catch (err: any) {
    if (/UNIQUE|duplicate key/i.test(String(err?.message ?? ''))) {
      return { ok: false, status: 409, error: 'You already predicted this over' };
    }
    throw err;
  }
}

export async function settleOver(matchId: string, cycle: number, innings: number, over: number, actualRuns: number): Promise<boolean> {
  return withTransaction(async (tx) => {
    const inserted = await tx.execute(
      `INSERT INTO settlements (match_id,cycle,innings,over_no,actual_runs,settled_at)
       VALUES (?,?,?,?,?,?) ON CONFLICT(match_id,cycle,innings,over_no) DO NOTHING`,
      [matchId, cycle, innings, over, actualRuns, Date.now()]
    );
    if (inserted === 0) return false;
    const rows = await tx.many(
      'SELECT * FROM predictions WHERE match_id=? AND cycle=? AND innings=? AND over_no=? AND points IS NULL',
      [matchId, cycle, innings, over]
    );
    for (const row of rows) {
      await tx.execute('UPDATE predictions SET points=? WHERE id=?', [
        scorePrediction(actualRuns, row.bucket as Bucket), row.id,
      ]);
    }
    return true;
  });
}

export async function getOverRunTotal(matchId: string, cycle: number, innings: number, over: number): Promise<number> {
  const row = await q.one(
    'SELECT COALESCE(SUM(runs),0) AS total FROM balls WHERE match_id=? AND cycle=? AND innings=? AND over_no=?',
    [matchId, cycle, innings, over]
  );
  return Number(row?.total ?? 0);
}

export async function getDeliveryCountInOver(matchId: string, cycle: number, innings: number, over: number): Promise<number> {
  const row = await q.one(
    'SELECT COUNT(*) AS total FROM balls WHERE match_id=? AND cycle=? AND innings=? AND over_no=? AND is_delivery=1',
    [matchId, cycle, innings, over]
  );
  return Number(row?.total ?? 0);
}

export async function getPredictionState(matchId: string, userId?: string, asOfSeq?: number, cycleOverride?: number) {
  const match = await getMatch(matchId);
  const cycle = cycleOverride ?? Number(match?.cycle ?? 1);
  const row = asOfSeq === undefined
    ? await q.one('SELECT * FROM balls WHERE match_id=? ORDER BY seq DESC LIMIT 1', matchId)
    : await q.one('SELECT * FROM balls WHERE match_id=? AND seq<=? ORDER BY seq DESC LIMIT 1', [matchId, asOfSeq]);
  const ball = row ? toBallMessage(row) : undefined;
  const innings = ball?.innings ?? Number(match?.current_innings ?? 1);
  const legalBalls = ball ? ball.scoreboard.legalBalls : 0;
  const activeOver = Math.floor(legalBalls / 6) + 1;
  const deliveriesInActiveOver = await getDeliveryCountInOver(matchId, cycle, innings, activeOver);
  const window = predictionWindow(legalBalls, deliveriesInActiveOver);
  const mine = userId ? await getPrediction(matchId, userId, cycle, innings, window.openOver) : undefined;
  return {
    innings, cycle, ...window, activeOver,
    myPrediction: mine ? { bucket: mine.bucket as Bucket, points: mine.points === null ? null : Number(mine.points) } : null,
  };
}

export async function getOverPredictions(matchId: string, cycle: number, innings: number, over: number) {
  const rows = await q.many(`
    SELECT p.bucket, p.points, u.id AS userId, u.name AS name
    FROM predictions p JOIN users u ON u.id=p.user_id
    WHERE p.match_id=? AND p.cycle=? AND p.innings=? AND p.over_no=?
    ORDER BY u.name
  `, [matchId, cycle, innings, over]);
  return rows.map((r) => ({
    userId: r.userId, name: r.name, bucket: r.bucket as Bucket,
    points: r.points === null ? null : Number(r.points),
  }));
}

export async function getLeaderboard(matchId: string, cycle?: number): Promise<any[]> {
  const c = cycle ?? Number((await getMatch(matchId))?.cycle ?? 1);
  const rows = await q.many(`
    SELECT u.id AS userId, u.name AS name,
           COALESCE(SUM(CASE WHEN p.points IS NOT NULL THEN p.points ELSE 0 END),0) AS points,
           COALESCE(SUM(CASE WHEN p.points=10 THEN 1 ELSE 0 END),0) AS correct,
           COALESCE(COUNT(p.id),0) AS predictions
    FROM users u
    LEFT JOIN predictions p ON p.user_id=u.id AND p.match_id=? AND p.cycle=?
    GROUP BY u.id, u.name
    ORDER BY points DESC, correct DESC, u.name ASC
  `, [matchId, c]);
  return rows.map((r) => ({
    userId: r.userId, name: r.name,
    points: Number(r.points), correct: Number(r.correct), predictions: Number(r.predictions),
  }));
}

/* ----------------------------------- chat --------------------------------- */

export function publicChat(row: any) {
  return {
    id: row.id, matchId: row.match_id, userId: row.user_id, userName: row.user_name,
    text: row.text, isFlagged: !!row.is_flagged, createdAt: Number(row.created_at),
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
  const row = await q.one(`SELECT c.*, u.name AS user_name FROM chat_messages c JOIN users u ON u.id=c.user_id WHERE c.id=?`, id);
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

export async function saveInningsSummary(matchId: string, cycle: number, innings: number, summary: string): Promise<void> {
  await q.execute(`INSERT INTO innings_summaries (match_id,cycle,innings,summary,created_at) VALUES (?,?,?,?,?)
                   ON CONFLICT(match_id,cycle,innings) DO UPDATE SET summary=excluded.summary, created_at=excluded.created_at`,
    [matchId, cycle, innings, summary, Date.now()]);
}
export async function getInningsSummary(matchId: string, innings: number, cycle?: number): Promise<string | null> {
  const c = cycle ?? Number((await getMatch(matchId))?.cycle ?? 1);
  const row = await q.one('SELECT summary FROM innings_summaries WHERE match_id=? AND cycle=? AND innings=?', [matchId, c, innings]);
  return row?.summary ?? null;
}

/* ---------------------------------- facts ---------------------------------- */

/** SQL-derived facts scoped to one innings and one match cycle. */
export async function buildFacts(matchId: string, atInnings?: number, atCycle?: number) {
  const match = await getMatch(matchId);
  if (!match) return null;
  const cycle = atCycle ?? Number(match.cycle);
  const innings = atInnings ?? Number(match.current_innings);
  const cycleRows = await q.many('SELECT * FROM balls WHERE match_id=? AND cycle=? ORDER BY seq ASC', [matchId, cycle]);
  const thisInnings = (cycleRows as any[]).map(toBallMessage).filter((b) => b.innings === innings);
  const latest = thisInnings[thisInnings.length - 1];
  const score = latest?.scoreboard ?? {
    runs: 0, wickets: 0, legalBalls: 0, overs: '0.0', runRate: '0.00', innings, lastSeq: 0,
  };

  const batterRows = await q.many(`
    SELECT batter, SUM(batter_runs) AS runs, COUNT(*) AS balls_faced
    FROM balls WHERE match_id=? AND cycle=? AND innings=?
    GROUP BY batter ORDER BY runs DESC, batter ASC
  `, [matchId, cycle, innings]);

  // Bowler wickets and runs conceded use the cricket-accurate credited columns.
  const bowlerRows = await q.many(`
    SELECT bowler, SUM(bowler_wicket) AS wickets, SUM(bowler_runs) AS runs_conceded
    FROM balls WHERE match_id=? AND cycle=? AND innings=?
    GROUP BY bowler ORDER BY wickets DESC, runs_conceded ASC
  `, [matchId, cycle, innings]);

  const extras = await q.one(`
    SELECT COALESCE(SUM(extra_runs),0) AS total FROM balls
    WHERE match_id=? AND cycle=? AND innings=? AND extra_type IS NOT NULL
  `, [matchId, cycle, innings]);

  const boundaries = await q.one(`
    SELECT COALESCE(SUM(CASE WHEN batter_runs=4 THEN 1 ELSE 0 END),0) AS fours,
           COALESCE(SUM(CASE WHEN batter_runs=6 THEN 1 ELSE 0 END),0) AS sixes
    FROM balls WHERE match_id=? AND cycle=? AND innings=?
  `, [matchId, cycle, innings]);

  const matchTotals = await q.one(`
    SELECT COALESCE(SUM(runs),0) AS runs, COALESCE(SUM(is_wicket),0) AS wickets
    FROM balls WHERE match_id=? AND cycle=?
  `, [matchId, cycle]);

  const topScorers = batterRows.map((r) => ({
    batter: String(r.batter), runs: Number(r.runs), ballsFaced: Number(r.balls_faced),
  }));
  const bowlers = bowlerRows.map((r) => ({
    bowler: String(r.bowler), wickets: Number(r.wickets), runsConceded: Number(r.runs_conceded),
  }));

  return {
    match: {
      name: match.name, teamA: match.team_a as string, teamB: match.team_b as string,
      status: match.status as string, innings, cycle,
      target: match.target === null || match.target === undefined ? null : Number(match.target),
      result: match.result ?? null,
    },
    score: {
      runs: score.runs, wickets: score.wickets, overs: score.overs,
      legalBalls: score.legalBalls, runRate: score.runRate,
    },
    matchTotals: {
      runs: Number(matchTotals?.runs ?? 0), wickets: Number(matchTotals?.wickets ?? 0),
    },
    topScorers,
    bowlers,
    playerStats: [
      ...topScorers.map((s) => ({ name: s.batter, metric: 'runs', value: s.runs })),
      ...topScorers.map((s) => ({ name: s.batter, metric: 'ballsFaced', value: s.ballsFaced })),
      ...bowlers.map((b) => ({ name: b.bowler, metric: 'wickets', value: b.wickets })),
      ...bowlers.map((b) => ({ name: b.bowler, metric: 'runsConceded', value: b.runsConceded })),
    ],
    extras: Number(extras?.total ?? 0),
    boundaries: { fours: Number(boundaries?.fours ?? 0), sixes: Number(boundaries?.sixes ?? 0) },
    recentBalls: thisInnings.slice(-6).map((b) => ({
      seq: b.seq, runs: b.runs, isWicket: b.isWicket, isLegal: b.isLegal,
      batter: b.batter, bowler: b.bowler, commentary: b.commentary,
    })),
    lastBallSeq: score.lastSeq,
  };
}

export type Facts = NonNullable<Awaited<ReturnType<typeof buildFacts>>>;

/* -------------------------------- helpers --------------------------------- */

export async function getInningsStats(matchId: string, cycle: number, innings: number) {
  const row = await q.one(`
    SELECT COALESCE(SUM(is_legal),0) AS legal,
           COALESCE(SUM(is_wicket),0) AS wickets,
           COALESCE(SUM(runs),0) AS runs,
           COALESCE(SUM(bowler_wicket),0) AS bowler_wickets
    FROM balls WHERE match_id=? AND cycle=? AND innings=?
  `, [matchId, cycle, innings]);
  return {
    legal: Number(row?.legal ?? 0),
    wickets: Number(row?.wickets ?? 0),
    runs: Number(row?.runs ?? 0),
    bowlerWickets: Number(row?.bowler_wickets ?? 0),
  };
}

export async function getLegalInOver(matchId: string, cycle: number, innings: number, over: number): Promise<number> {
  const row = await q.one(
    'SELECT COALESCE(SUM(is_legal),0) AS legal FROM balls WHERE match_id=? AND cycle=? AND innings=? AND over_no=?',
    [matchId, cycle, innings, over]
  );
  return Number(row?.legal ?? 0);
}

export async function getOutboxPendingCount(): Promise<number> {
  const row = await q.one('SELECT COUNT(*) AS c FROM outbox WHERE published_at IS NULL');
  return Number(row?.c ?? 0);
}

/** Consistent snapshot pinned to a single `asOfSeq` watermark. */
export async function getSnapshot(matchId: string) {
  const match = await getMatch(matchId);
  if (!match) return null;
  const watermark = await q.one('SELECT seq FROM balls WHERE match_id=? ORDER BY seq DESC LIMIT 1', matchId);
  const asOfSeq = watermark ? Number(watermark.seq) : 0;
  const [summary, leaderboard, prediction, recentRows] = await Promise.all([
    matchSummary(match),
    getLeaderboard(matchId, Number(match.cycle)),
    getPredictionState(matchId, undefined, asOfSeq, Number(match.cycle)),
    q.many('SELECT * FROM balls WHERE match_id=? AND seq<=? ORDER BY seq DESC LIMIT 50', [matchId, asOfSeq]),
  ]);
  return {
    asOfSeq,
    match: summary,
    leaderboard,
    prediction,
    recentBalls: (recentRows as any[]).reverse().map(toBallMessage),
  };
}

export async function seed(): Promise<void> {
  if (!(await getMatch(DEMO_MATCH_ID))) {
    await q.execute(`INSERT INTO matches (id,name,team_a,team_b,status,ball_counter,current_innings,cycle,started_at)
                     VALUES (?,?,?,?,?,?,?,?,?)`,
      [DEMO_MATCH_ID, 'India vs Australia — Live Demo', 'India', 'Australia', 'live', 0, 1, 1, Date.now()]);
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
