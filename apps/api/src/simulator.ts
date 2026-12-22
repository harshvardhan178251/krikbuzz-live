import { config, DEMO_MATCH_ID } from './config.js';
import { bus } from './bus.js';
import { enqueueCommentary, enqueueInningsSummary } from './jobs.js';
import {
  getMatch, insertBall, settleOver, getOverRunTotal, getInningsStats,
  getLegalInOver, buildFacts, saveInningsSummary, getInningsSummary,
  setCurrentInnings, getLatestBall, type BallInput,
} from './db.js';
import { bucketForRuns } from './scorecard.js';
import type { BallMessage } from './contracts.js';

const INDIA_BATTERS = ['Rohit Sharma', 'Shubman Gill', 'Virat Kohli', 'Shreyas Iyer', 'KL Rahul', 'Hardik Pandya'];
const AUS_BATTERS = ['David Warner', 'Travis Head', 'Steve Smith', 'Marnus Labuschagne', 'Glenn Maxwell', 'Mitchell Marsh'];
const AUS_BOWLERS = ['Pat Cummins', 'Mitchell Starc', 'Josh Hazlewood', 'Adam Zampa', 'Glenn Maxwell'];
const INDIA_BOWLERS = ['Jasprit Bumrah', 'Mohammed Siraj', 'Ravindra Jadeja', 'Kuldeep Yadav', 'Hardik Pandya'];

const LEASE_KEY = 'krikbuzz:sim-leader';
const EPOCH_KEY = 'krikbuzz:sim-epoch';
const LEASE_MS = 8000;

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

let lastBallAt = Date.now();
let lastBallSeq = 0;
let lastBallError = '';

/** Bowl one ball, fan it out through the outbox, and settle innings/overs. */
export async function recordBall(matchId = DEMO_MATCH_ID, force?: Forced): Promise<BallMessage> {
  const match = await getMatch(matchId);
  if (!match) throw Object.assign(new Error('Match not found'), { statusCode: 404 });

  const innings = Number(match.current_innings) || 1;
  const stats = await getInningsStats(matchId, innings);
  const over = Math.floor(stats.legal / 6) + 1;
  const ballInOver = (await getLegalInOver(matchId, innings, over)) + 1;

  const batters = innings % 2 === 1 ? INDIA_BATTERS : AUS_BATTERS;
  const bowlers = innings % 2 === 1 ? AUS_BOWLERS : INDIA_BOWLERS;
  const batter = batters[(stats.legal + ballInOver) % batters.length];
  const bowler = bowlers[(over - 1) % bowlers.length];
  const outcome = chooseOutcome(force);

  const input: BallInput = { innings, over, ballInOver, batter, bowler, ...outcome };
  const ball = await insertBall(matchId, input);
  lastBallAt = Date.now();
  lastBallSeq = ball.seq;
  lastBallError = '';

  // Commentary is generated off the hot path by the bounded AI work queue.
  enqueueCommentary(matchId, ball);

  if (ball.isWicket) {
    bus.publish(matchId, 'wicket', { seq: ball.seq, batter: ball.batter, bowler: ball.bowler });
  }

  const legalInOverNow = await getLegalInOver(matchId, innings, over);
  if (ball.isLegal && legalInOverNow >= 6) {
    const actualRuns = await getOverRunTotal(matchId, innings, over);
    const settled = await settleOver(matchId, innings, over, actualRuns);
    if (settled) {
      bus.publish(matchId, 'over_complete', { innings, over, actualRuns, bucket: bucketForRuns(actualRuns) });
      bus.publish(matchId, 'leaderboard', {});
    }
  }

  const updated = await getInningsStats(matchId, innings);
  const inningsComplete = updated.legal >= config.inningsBalls || updated.wickets >= 10;
  // Persisted marker prevents repeated innings_end events after rollover.
  if (inningsComplete && !(await getInningsSummary(matchId, innings))) {
    const facts = await buildFacts(matchId, innings);
    if (facts) {
      const summary = [
        `${facts.score.runs}/${facts.score.wickets} in ${facts.score.overs} overs`,
        facts.topScorers[0] ? `${facts.topScorers[0].batter} top-scored with ${facts.topScorers[0].runs} runs` : 'No batter scored',
        facts.bowlers[0] ? `${facts.bowlers[0].bowler} took ${facts.bowlers[0].wickets} wickets` : 'No wickets fell',
      ].join(' | ');
      await saveInningsSummary(matchId, innings, summary);
      bus.publish(matchId, 'innings_end', { innings, summary, score: facts.score });
      enqueueInningsSummary(matchId, innings, facts);
      await setCurrentInnings(matchId, innings + 1);
      bus.publish(matchId, 'innings_start', { innings: innings + 1 });
    }
  }

  return ball;
}

/* ------------------- leader leases, fencing and watchdog ------------------- */

let timer: ReturnType<typeof setInterval> | null = null;
let leaderRedis: any = null;
let leaseToken: string | null = null;
let isLeader = true;
let fencingRejections = 0;

const RENEW_LUA = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('pexpire', KEYS[1], ARGV[2])
end
if redis.call('set', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2]) then
  return 1
end
return 0
`;

async function acquireOrRenewLease(): Promise<boolean> {
  if (!leaderRedis) return true; // single-node mode
  const token = leaseToken ?? `${bus.instanceId}:${await leaderRedis.incr(EPOCH_KEY)}`;
  const result = await leaderRedis.eval(RENEW_LUA, 1, LEASE_KEY, token, String(LEASE_MS));
  if (!result) {
    if (isLeader) fencingRejections++;
    isLeader = false;
    leaseToken = null;
    return false;
  }
  leaseToken = token;
  isLeader = true;
  return true;
}

export function getSimulatorHealth() {
  const stalledMs = Date.now() - lastBallAt;
  return {
    enabled: config.simulatorEnabled,
    running: !!timer,
    isLeader,
    hasRedisLease: !!leaderRedis,
    fencingRejections,
    lastBallAt,
    lastBallSeq,
    lastError: lastBallError || null,
    stalled: config.simulatorEnabled && stalledMs > config.simIntervalMs * 4,
    stalledMs,
  };
}

export async function startSimulator() {
  if (!config.simulatorEnabled) return;
  if (timer) return;
  if (config.redisUrl) {
    try {
      const mod: any = await import('ioredis');
      const RedisClient: any = mod.default ?? mod;
      leaderRedis = new RedisClient(config.redisUrl, {
        lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 1,
      });
      await leaderRedis.connect();
    } catch (err) {
      console.warn('[sim] Redis lease unavailable, using single-node leadership:', (err as Error).message);
      leaderRedis?.disconnect();
      leaderRedis = null;
    }
  }

  await acquireOrRenewLease();
  const restored = await getLatestBall(DEMO_MATCH_ID);
  console.log(`[sim] persistent state restored at seq ${restored?.seq ?? 0}`);

  timer = setInterval(async () => {
    try {
      if (Date.now() - lastBallAt > config.simIntervalMs * 4) {
        console.warn('[sim] watchdog: no ball recently, re-acquiring lease and recovering');
      }
      const leaseOk = await acquireOrRenewLease();
      // Fencing check: only the current lease holder may bowl. If the lease
      // was lost (crash / expired lock / split brain), another instance takes over.
      if (!leaseOk) return;
      const current = leaderRedis ? await leaderRedis.get(LEASE_KEY) : leaseToken;
      if (leaderRedis && current !== leaseToken) {
        fencingRejections++;
        isLeader = false;
        leaseToken = null;
        return;
      }
      await recordBall(DEMO_MATCH_ID);
    } catch (err) {
      lastBallError = (err as Error).message;
      console.warn('[sim] tick failed:', lastBallError);
      // Watchdog: on a stalled ball, re-acquire the lease on the next tick.
      if (leaderRedis) { isLeader = false; leaseToken = null; }
    }
  }, config.simIntervalMs);
  timer.unref?.();
  console.log(`[sim] demo match live, one ball every ${config.simIntervalMs}ms`);
}

export function stopSimulator() {
  if (timer) clearInterval(timer);
  timer = null;
  if (leaseToken && leaderRedis) {
    // Only release if we still own it (atomic compare-and-delete).
    void leaderRedis.eval(
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0",
      1, LEASE_KEY, leaseToken
    ).catch(() => {});
  }
  leaderRedis?.disconnect();
  leaderRedis = null;
  leaseToken = null;
  isLeader = true;
}

/** Used by the watchdog/health check to verify state restoration after restart. */
export async function simulatorState() {
  const latest = await getLatestBall(DEMO_MATCH_ID);
  return { latestSeq: latest?.seq ?? 0, ...getSimulatorHealth() };
}
