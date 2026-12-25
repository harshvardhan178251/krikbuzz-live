import { config, DEMO_MATCH_ID } from './config.js';
import { bus } from './bus.js';
import { enqueueCommentary, enqueueInningsSummary } from './jobs.js';
import {
  getMatch, insertBall, settleOver, getOverRunTotal, getInningsStats,
  getLegalInOver, buildFacts, saveInningsSummary, getInningsSummary,
  updateMatch, getLatestBall, type BallInput,
} from './db.js';
import { bucketForRuns } from './scorecard.js';
import { refreshAnalytics, getCachedAnalytics } from './analyticsService.js';
import { getIntelligence } from './intelligenceService.js';
import { inc } from './metrics.js';
import { dataMode, fetchExternalDelivery } from './dataProvider.js';
import { classifyDelivery, generateCoordinates, inningsTeams, matchResult, type DeliverySpec, type ExtraType, type WicketType } from './cricket.js';
import type { BallMessage } from './contracts.js';

const INDIA_BATTERS = ['Rohit Sharma', 'Shubman Gill', 'Virat Kohli', 'Shreyas Iyer', 'KL Rahul', 'Hardik Pandya'];
const AUS_BATTERS = ['David Warner', 'Travis Head', 'Steve Smith', 'Marnus Labuschagne', 'Glenn Maxwell', 'Mitchell Marsh'];
const AUS_BOWLERS = ['Pat Cummins', 'Mitchell Starc', 'Josh Hazlewood', 'Adam Zampa', 'Glenn Maxwell'];
const INDIA_BOWLERS = ['Jasprit Bumrah', 'Mohammed Siraj', 'Ravindra Jadeja', 'Kuldeep Yadav', 'Hardik Pandya'];

const LEASE_KEY = 'krikbuzz:sim-leader';
const EPOCH_KEY = 'krikbuzz:sim-epoch';
const LEASE_MS = 8000;

export type ForcedBall = {
  runs?: number;
  batterRuns?: number;
  wicket?: boolean;
  wicketType?: WicketType;
  extra?: ExtraType;
};

function randomOutcome(): DeliverySpec {
  const r = Math.random();
  if (r < 0.02) return { runs: 1, extraType: 'wide' };
  if (r < 0.03) return { runs: 1, batterRuns: 0, extraType: 'noball' };
  if (r < 0.04) return { runs: 2, extraType: 'bye' };
  if (r < 0.045) return { runs: 1, extraType: 'legbye' };
  if (r < 0.055) return { runs: 5, extraType: 'penalty' }; // not a delivery
  if (r < 0.06) return { runs: 6, batterRuns: 4, extraType: 'overthrow' }; // boundary + 2 overthrows
  if (r < 0.09) {
    const types: WicketType[] = ['caught', 'bowled', 'lbw', 'run out', 'stumped', 'retired out'];
    return { runs: 0, wicket: true, wicketType: types[Math.floor(Math.random() * types.length)] };
  }
  if (r < 0.12) return { runs: 1, batterRuns: 0, extraType: 'noball', wicket: true, wicketType: 'run out' };
  if (r < 0.25) return { runs: 4 };
  if (r < 0.32) return { runs: 6 };
  if (r < 0.40) return { runs: 2 };
  if (r < 0.44) return { runs: 3 };
  if (r < 0.68) return { runs: 1 };
  return { runs: 0 };
}

let lastBallAt = Date.now();
let lastBallSeq = 0;
let lastBallError = '';

function inningsSummaryLine(facts: NonNullable<Awaited<ReturnType<typeof buildFacts>>>) {
  return [
    `${facts.score.runs}/${facts.score.wickets} in ${facts.score.overs} overs`,
    facts.topScorers[0] ? `${facts.topScorers[0].batter} top-scored with ${facts.topScorers[0].runs} runs` : 'No batter scored',
    facts.bowlers[0] ? `${facts.bowlers[0].bowler} took ${facts.bowlers[0].wickets} wickets` : 'No wickets fell',
  ].join(' | ');
}

/** Bowl one ball, fan it out via the outbox, and settle overs / innings / match. */
export async function recordBall(matchId = DEMO_MATCH_ID, force?: ForcedBall): Promise<BallMessage> {
  const match = await getMatch(matchId);
  if (!match) throw Object.assign(new Error('Match not found'), { statusCode: 404 });
  if (match.status !== 'live') {
    throw Object.assign(new Error(`Match is ${match.status}; wait for the next cycle`), { statusCode: 409 });
  }

  const cycle = Number(match.cycle);
  const innings = Number(match.current_innings);
  const stats = await getInningsStats(matchId, cycle, innings);
  const over = Math.floor(stats.legal / 6) + 1;
  const ballInOver = (await getLegalInOver(matchId, cycle, innings, over)) + 1;

  const { batting, bowling } = inningsTeams(match.team_a, match.team_b, innings);
  const batters = innings % 2 === 1 ? INDIA_BATTERS : AUS_BATTERS;
  const bowlers = innings % 2 === 1 ? AUS_BOWLERS : INDIA_BOWLERS;
  const batter = batters[(stats.legal + ballInOver) % batters.length];
  const bowler = bowlers[(over - 1) % bowlers.length];
  const spec: DeliverySpec = force
    ? {
        runs: force.runs ?? 0,
        batterRuns: force.batterRuns,
        extraType: force.extra,
        wicket: force.wicket,
        wicketType: force.wicketType,
      }
    : randomOutcome();
  const classified = classifyDelivery(spec);

  const coordinates = generateCoordinates(classified);
  const input: BallInput = {
    cycle, innings, over, ballInOver, batter, bowler, ...classified, ...coordinates,
  };
  const ball = await insertBall(matchId, input);
  inc('balls_recorded');
  lastBallAt = Date.now();
  lastBallSeq = ball.seq;
  lastBallError = '';

  if (ball.isWicket) {
    bus.publish(matchId, 'wicket', { seq: ball.seq, batter: ball.batter, bowler: ball.bowler,
      wicketType: ball.wicketType, bowlerWicket: input.bowlerWicket });
  }

  // Over settlement: legal balls complete an over; all runs in that over count.
  const legalInOverNow = await getLegalInOver(matchId, cycle, innings, over);
  if (ball.isLegal && legalInOverNow >= 6) {
    const actualRuns = await getOverRunTotal(matchId, cycle, innings, over);
    if (await settleOver(matchId, cycle, innings, over, actualRuns)) {
      bus.publish(matchId, 'over_complete', { innings, over, actualRuns, bucket: bucketForRuns(actualRuns) });
      bus.publish(matchId, 'leaderboard', {});
    }
  }

  const updated = await getInningsStats(matchId, cycle, innings);
  const commentaryState = getIntelligence()?.commentaryContext ?? {
    innings, target: match.target === null || match.target === undefined ? null : Number(match.target),
    requiredRuns: null, requiredRunRate: null, currentRunRate: 0,
    ballsRemaining: Math.max(0, config.inningsBalls - updated.legal),
    wicketsRemaining: Math.max(0, 10 - updated.wickets),
    winProbability: { teamA: 50, teamB: 50, model: 'unknown' },
    momentum: { score: 0, label: 'Balanced', recentRunRate: 0 },
    phase: updated.legal <= 12 ? 'powerplay' as const : updated.legal >= config.inningsBalls - 12 ? 'death' as const : 'middle' as const,
    headline: null,
  };
  enqueueCommentary(matchId, { ball, state: commentaryState });

  const facts = await buildFacts(matchId, innings, cycle);
  const overLimit = config.inningsBalls;
  const target = match.target === null || match.target === undefined ? null : Number(match.target);

  if (innings === 1 && (updated.legal >= overLimit || updated.wickets >= 10)) {
    if (facts && !(await getInningsSummary(matchId, 1, cycle))) {
      const summary = inningsSummaryLine(facts);
      await saveInningsSummary(matchId, cycle, 1, summary);
      bus.publish(matchId, 'innings_end', { innings: 1, summary, score: facts.score });
      enqueueInningsSummary(matchId, 1, facts);
    }
    await updateMatch(matchId, {
      status: 'innings_break',
      target: updated.runs + 1,
      first_innings_runs: updated.runs,
      first_innings_wickets: updated.wickets,
      first_innings_legal: updated.legal,
      break_until: Date.now() + config.inningsBreakMs,
    });
    bus.publish(matchId, 'innings_break', {
      innings: 1, target: updated.runs + 1, runs: updated.runs, wickets: updated.wickets,
      batting, bowling,
    });
  } else if (innings === 2 && (
    (target !== null && updated.runs >= target) || updated.wickets >= 10 || updated.legal >= overLimit
  )) {
    const result = matchResult(2, target, updated.runs, updated.wickets, match.team_a, match.team_b, overLimit, updated.legal);
    if (facts && !(await getInningsSummary(matchId, 2, cycle))) {
      const summary = inningsSummaryLine(facts);
      await saveInningsSummary(matchId, cycle, 2, summary);
      bus.publish(matchId, 'innings_end', { innings: 2, summary, score: facts.score });
      enqueueInningsSummary(matchId, 2, facts);
    }
    await updateMatch(matchId, { status: 'complete', result, break_until: Date.now() + config.matchEndHoldMs });
    bus.publish(matchId, 'match_end', { cycle, result, target, runs: updated.runs, wickets: updated.wickets });
  }

  // Generated once per ball, cached and broadcast to every fan (never per-fan LLM calls).
  await refreshAnalytics(matchId);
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
  if (!leaderRedis) return true;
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

/** Automatic tick: handles innings break, match result hold and next demo cycle. */
export async function simulatorTick(matchId = DEMO_MATCH_ID): Promise<void> {
  const match = await getMatch(matchId);
  if (!match) return;
  const now = Date.now();
  if (match.status === 'innings_break' && Number(match.break_until ?? 0) <= now) {
    await updateMatch(matchId, { status: 'live', current_innings: 2, break_until: null });
    bus.publish(matchId, 'innings_start', {
      innings: 2, target: Number(match.target),
      chasing: inningsTeams(match.team_a, match.team_b, 2).batting,
    });
    lastBallAt = now;
    return;
  }
  if (match.status === 'complete' && Number(match.break_until ?? 0) <= now) {
    const cycle = Number(match.cycle) + 1;
    await updateMatch(matchId, {
      cycle, status: 'live', current_innings: 1, target: null, result: null,
      first_innings_runs: null, first_innings_wickets: null, first_innings_legal: null, break_until: null,
    });
    bus.publish(matchId, 'new_cycle', { cycle, matchId });
    lastBallAt = now;
    return;
  }
  if (match.status === 'live') {
    if (dataMode() === 'external') {
      const delivery = await fetchExternalDelivery(matchId);
      if (!delivery) return; // never invent a ball in real-match mode
      await recordBall(matchId, delivery);
    } else {
      await recordBall(matchId);
    }
  }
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
  if (!config.simulatorEnabled || timer) return;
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
  const match = await getMatch(DEMO_MATCH_ID);
  console.log(`[sim] persistent state restored: cycle ${match?.cycle ?? 1}, seq ${restored?.seq ?? 0}, status ${match?.status ?? 'live'}`);

  timer = setInterval(async () => {
    try {
      if (Date.now() - lastBallAt > config.simIntervalMs * 4) {
        console.warn('[sim] watchdog: no ball recently, re-acquiring lease and recovering');
      }
      if (!(await acquireOrRenewLease())) return;
      const current = leaderRedis ? await leaderRedis.get(LEASE_KEY) : leaseToken;
      if (leaderRedis && current !== leaseToken) {
        fencingRejections++;
        isLeader = false;
        leaseToken = null;
        return;
      }
      await simulatorTick(DEMO_MATCH_ID);
    } catch (err) {
      lastBallError = (err as Error).message;
      console.warn('[sim] tick failed:', lastBallError);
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

export async function simulatorState() {
  const match = await getMatch(DEMO_MATCH_ID);
  const latest = await getLatestBall(DEMO_MATCH_ID);
  return {
    latestSeq: latest?.seq ?? 0, cycle: Number(match?.cycle ?? 1),
    status: match?.status ?? 'live', target: match?.target ?? null, result: match?.result ?? null,
    ...getSimulatorHealth(),
  };
}
