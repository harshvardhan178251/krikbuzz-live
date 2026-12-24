import { config } from './config.js';
import { bus } from './bus.js';
import { getMatch, getAllBalls, buildFacts } from './db.js';
import {
  computeWinProbability, computeMomentum, computeHighlights, deriveAnalystMetrics,
  type WinProbability, type Momentum, type Highlight,
} from './analytics.js';

export type CachedAnalytics = {
  asOfSeq: number;
  winProbability: WinProbability;
  momentum: Momentum;
  highlights: Highlight[];
  derived: ReturnType<typeof deriveAnalystMetrics> & {
    scenario?: { twoWicketsLost: { teamA: number; teamB: number; forBatting: number } };
  };
};

const cache = new Map<string, CachedAnalytics>();

/**
 * Compute analytics ONCE per ball and cache + broadcast the result to every
 * connected fan. No fan triggers a model call or an expensive recomputation.
 */
export async function refreshAnalytics(matchId: string): Promise<CachedAnalytics | null> {
  const match = await getMatch(matchId);
  if (!match) return null;
  const [balls, facts] = await Promise.all([getAllBalls(matchId), buildFacts(matchId)]);
  if (!facts) return null;

  const innings = Number(match.current_innings);
  const cycle = Number(match.cycle);
  const latest = balls.at(-1);
  const lastSeq = latest?.seq ?? 0;
  const maxBalls = config.inningsBalls;
  const winProbability = computeWinProbability({
    teamA: match.team_a, teamB: match.team_b, innings,
    runs: latest?.scoreboard.runs ?? 0,
    wickets: latest?.scoreboard.wickets ?? 0,
    legalBalls: latest?.scoreboard.legalBalls ?? 0,
    maxBalls, target: match.target === null || match.target === undefined ? null : Number(match.target),
    lastSeq,
  });
  const momentum = computeMomentum(balls, innings, cycle);
  const highlights = computeHighlights(balls.filter((b) => b.cycle === cycle), facts.match.teamA);
  const derived = deriveAnalystMetrics(facts, maxBalls, winProbability, momentum);
  // Deterministic what-if: two additional wickets from the current stored state.
  const scenario = computeWinProbability({
    teamA: match.team_a, teamB: match.team_b, innings,
    runs: latest?.scoreboard.runs ?? 0,
    wickets: (latest?.scoreboard.wickets ?? 0) + 2,
    legalBalls: latest?.scoreboard.legalBalls ?? 0,
    maxBalls, target: match.target === null || match.target === undefined ? null : Number(match.target),
    lastSeq,
  });

  const value: CachedAnalytics = {
    asOfSeq: lastSeq, winProbability, momentum, highlights,
    derived: { ...derived, scenario: { twoWicketsLost: { teamA: scenario.teamA, teamB: scenario.teamB, forBatting: scenario.forBatting } } },
  };
  cache.set(matchId, value);
  bus.publish(matchId, 'win_probability', winProbability);
  bus.publish(matchId, 'momentum', momentum);
  bus.publish(matchId, 'highlights', { asOfSeq: lastSeq, highlights });
  return value;
}

export function getCachedAnalytics(matchId: string): CachedAnalytics | undefined {
  return cache.get(matchId);
}

export async function getAnalytics(matchId: string): Promise<CachedAnalytics | null> {
  return cache.get(matchId) ?? refreshAnalytics(matchId);
}
