import { config, DEMO_MATCH_ID } from './config.js';
import { bus } from './bus.js';
import { enqueueCommentary, enqueueInningsSummary } from './jobs.js';
import {
  getMatch, insertBall, settleOver, getOverRunTotal, getInningsStats,
  getLegalInOver, buildFacts, saveInningsSummary, getInningsSummary,
  setCurrentInnings, type BallInput,
} from './db.js';
import { bucketForRuns } from './scorecard.js';
import type { BallMessage } from './contracts.js';

const INDIA_BATTERS = ['Rohit Sharma', 'Shubman Gill', 'Virat Kohli', 'Shreyas Iyer', 'KL Rahul', 'Hardik Pandya'];
const AUS_BATTERS = ['David Warner', 'Travis Head', 'Steve Smith', 'Marnus Labuschagne', 'Glenn Maxwell', 'Mitchell Marsh'];
const AUS_BOWLERS = ['Pat Cummins', 'Mitchell Starc', 'Josh Hazlewood', 'Adam Zampa', 'Glenn Maxwell'];
const INDIA_BOWLERS = ['Jasprit Bumrah', 'Mohammed Siraj', 'Ravindra Jadeja', 'Kuldeep Yadav', 'Hardik Pandya'];

type Forced = { runs?: number; wicket?: boolean; extra?: 'wide' | 'noball' };

type Outcome = {
  runs: number;
  batterRuns: number;
  extraRuns: number;
  extraType: string | null;
  isLegal: boolean;
  isWicket: boolean;
  wicketType: string | null;
};

function chooseOutcome(force?: Forced): Outcome {
  if (force) {
    const runs = force.runs ?? 0;
    const extraType = force.extra ?? null;
    const isLegal = !extraType;
    return {
      runs,
      batterRuns: extraType ? 0 : runs,
      extraRuns: extraType ? Math.max(1, runs) : 0,
      extraType,
      isLegal,
      isWicket: !!force.wicket && isLegal,
      wicketType: force.wicket && isLegal ? 'caught' : null,
    };
  }
  const r = Math.random();
  if (r < 0.02) return { runs: 1, batterRuns: 0, extraRuns: 1, extraType: 'wide', isLegal: false, isWicket: false, wicketType: null };
  if (r < 0.03) return { runs: 1, batterRuns: 0, extraRuns: 1, extraType: 'noball', isLegal: false, isWicket: false, wicketType: null };
  if (r < 0.065) {
    const types = ['caught', 'bowled', 'lbw', 'run out', 'stumped'];
    return { runs: 0, batterRuns: 0, extraRuns: 0, extraType: null, isLegal: true, isWicket: true, wicketType: types[Math.floor(Math.random() * types.length)] };
  }
  const runs = r < 0.22 ? 4 : r < 0.29 ? 6 : r < 0.37 ? 2 : r < 0.41 ? 3 : r < 0.66 ? 1 : 0;
  return { runs, batterRuns: runs, extraRuns: 0, extraType: null, isLegal: true, isWicket: false, wicketType: null };
}

/** Bowl one ball, fan it out, and settle predictions / innings when required. */
export function recordBall(matchId = DEMO_MATCH_ID, force?: Forced): BallMessage {
  const match = getMatch(matchId);
  if (!match) throw Object.assign(new Error('Match not found'), { statusCode: 404 });

  const innings = Number(match.current_innings) || 1;
  const stats = getInningsStats(matchId, innings);
  const over = Math.floor(stats.legal / 6) + 1;
  const ballInOver = getLegalInOver(matchId, innings, over) + 1;

  const batters = innings === 1 ? INDIA_BATTERS : AUS_BATTERS;
  const bowlers = innings === 1 ? AUS_BOWLERS : INDIA_BOWLERS;
  const batter = batters[(stats.legal + ballInOver) % batters.length];
  const bowler = bowlers[(over - 1) % bowlers.length];
  const outcome = chooseOutcome(force);

  const input: BallInput = {
    innings, over, ballInOver, batter, bowler, ...outcome,
  };
  const ball = insertBall(matchId, input);

  // 1) Live path: insertBall committed an outbox event in the SAME transaction
  //    and flushes it immediately. No AI call ever sits on this path.
  // 2) Async path: commentary is generated in a worker and published later.
  enqueueCommentary(matchId, ball);

  if (ball.isWicket) {
    bus.publish(matchId, 'wicket', { seq: ball.seq, batter: ball.batter, bowler: ball.bowler });
  }

  const legalInOverNow = getLegalInOver(matchId, innings, over);
  if (ball.isLegal && legalInOverNow >= 6) {
    const actualRuns = getOverRunTotal(matchId, innings, over);
    settleOver(matchId, innings, over, actualRuns);
    bus.publish(matchId, 'over_complete', {
      innings, over, actualRuns, bucket: bucketForRuns(actualRuns),
    });
    bus.publish(matchId, 'leaderboard', {});
  }

  const updated = getInningsStats(matchId, innings);
  const inningsComplete = updated.legal >= config.inningsBalls || updated.wickets >= 10;
  // Guard with a persisted marker: without this, EVERY ball after an innings
  // ends would re-publish "innings_end" forever.
  if (inningsComplete && !getInningsSummary(matchId, innings)) {
    const facts = buildFacts(matchId, innings);
    if (facts) {
      const summary = [
        `${facts.score.runs}/${facts.score.wickets} in ${facts.score.overs} overs`,
        facts.topScorers[0] ? `${facts.topScorers[0].batter} top-scored with ${facts.topScorers[0].runs} runs` : 'No batter scored',
        facts.bowlers[0] ? `${facts.bowlers[0].bowler} took ${facts.bowlers[0].wickets} wickets` : 'No wickets fell',
      ].join(' | ');
      saveInningsSummary(matchId, innings, summary);
      bus.publish(matchId, 'innings_end', { innings, summary, score: facts.score });
      enqueueInningsSummary(matchId, innings, facts);
      // The demo is an endless exhibition: alternate innings forever instead
      // of getting stuck in a completed innings.
      setCurrentInnings(matchId, innings + 1);
      bus.publish(matchId, 'innings_start', { innings: innings + 1 });
    }
  }

  return ball;
}

let timer: ReturnType<typeof setInterval> | null = null;
let leaderTimer: ReturnType<typeof setInterval> | null = null;
let leaderRedis: any = null;
let isLeader = true;

async function setupLeader() {
  if (!config.redisUrl) return true;
  try {
    const mod: any = await import('ioredis');
    const RedisClient: any = mod.default ?? mod;
    leaderRedis = new RedisClient(config.redisUrl, { lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 1 });
    await leaderRedis.connect();
    const id = bus.instanceId;
    const tryLock = async () => {
      const ok = await leaderRedis.set('krikbuzz:sim-leader', id, 'NX', 'PX', 8000);
      isLeader = ok === 'OK';
      if (isLeader) await leaderRedis.pexpire('krikbuzz:sim-leader', 8000);
    };
    await tryLock();
    leaderTimer = setInterval(() => { tryLock().catch(() => {}); }, 3000);
    leaderTimer.unref?.();
    return isLeader;
  } catch {
    leaderRedis?.disconnect();
    leaderRedis = null;
    return true;
  }
}

export async function startSimulator() {
  if (!config.simulatorEnabled) return;
  await setupLeader();
  if (timer) return;
  timer = setInterval(() => {
    if (!isLeader) return;
    try { recordBall(DEMO_MATCH_ID); }
    catch (err) { console.warn('[sim] ball failed:', (err as Error).message); }
  }, config.simIntervalMs);
  timer.unref?.();
  console.log(`[sim] demo match live, one ball every ${config.simIntervalMs}ms`);
}

export function stopSimulator() {
  if (timer) clearInterval(timer);
  if (leaderTimer) clearInterval(leaderTimer);
  leaderRedis?.disconnect();
  timer = null;
  leaderTimer = null;
  isLeader = true;
}
