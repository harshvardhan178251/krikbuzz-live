import { config } from './config.js';
import { bus } from './bus.js';
import { getMatch, getAllBalls, buildFacts } from './db.js';
import { computeHighlights } from './analytics.js';
import {
  extractFeatures, winProbabilityV2, momentumV2, detectCriticalMoments,
  computePlayerImpact, computeMatchups, simulateWhatIf, type FeatureVector,
} from './intelligence.js';
import type { StructuredMatchState } from './commentary.js';
import { getHistoricalMatchups } from './historical.js';
import { generateMatchAlerts } from './notifications.js';

export type IntelligenceSnapshot = {
  asOfSeq: number;
  cycle: number;
  innings: number;
  target: number | null;
  status: string;
  result: string | null;
  teamA: string;
  teamB: string;
  features: FeatureVector;
  winProbability: ReturnType<typeof winProbabilityV2>;
  momentum: ReturnType<typeof momentumV2>;
  highlights: ReturnType<typeof computeHighlights>;
  criticalMoments: ReturnType<typeof detectCriticalMoments>;
  playerImpact: ReturnType<typeof computePlayerImpact>;
  matchups: ReturnType<typeof computeMatchups>;
  commentaryContext: StructuredMatchState;
  derived: Record<string, any>;
};

let cache: IntelligenceSnapshot | null = null;

/** One unified intelligence computation per ball — cached and broadcast once. */
export async function refreshIntelligence(matchId: string): Promise<IntelligenceSnapshot | null> {
  const match = await getMatch(matchId);
  if (!match) return null;
  const [balls, facts, historical] = await Promise.all([
    getAllBalls(matchId), buildFacts(matchId), getHistoricalMatchups(),
  ]);
  if (!facts) return null;
  const cycle = Number(match.cycle);
  const innings = Number(match.current_innings);
  const maxBalls = config.inningsBalls;
  const target = match.target === null || match.target === undefined ? null : Number(match.target);
  const lastSeq = balls.at(-1)?.seq ?? 0;
  const features = extractFeatures(balls, innings, cycle, target, maxBalls);
  const winProbability = winProbabilityV2(features, match.team_a, match.team_b, lastSeq);
  const momentum = momentumV2(balls, features, lastSeq);
  const highlights = computeHighlights(balls.filter((b) => b.cycle === cycle), facts.match.teamA);
  const criticalMoments = detectCriticalMoments(balls, cycle, match.team_a, match.team_b, maxBalls);
  const playerImpact = computePlayerImpact(balls, cycle, maxBalls);
  const matchups = computeMatchups(balls, cycle, historical);

  const headline = features.requiredRuns !== null && features.ballsRemaining <= 12 && features.requiredRuns <= 30
    ? `${facts.match.teamA === winProbability.batting ? facts.match.teamA : facts.match.teamB} needs ${features.requiredRuns} from ${features.ballsRemaining} balls with ${features.wicketsRemaining} wickets remaining.`
    : momentum.score >= 25 || momentum.score <= -25
      ? `${momentum.label} — recent run rate ${momentum.recentRunRate}.`
      : null;

  const commentaryContext: StructuredMatchState = {
    innings, target,
    requiredRuns: features.requiredRuns,
    requiredRunRate: features.requiredRunRate,
    currentRunRate: features.currentRunRate,
    ballsRemaining: features.ballsRemaining,
    wicketsRemaining: features.wicketsRemaining,
    winProbability: { teamA: winProbability.teamA, teamB: winProbability.teamB, model: winProbability.model },
    momentum: { score: momentum.score, label: momentum.label, recentRunRate: momentum.recentRunRate },
    phase: features.legalBalls <= 12 ? 'powerplay' : features.legalBalls >= maxBalls - 12 ? 'death' : 'middle',
    headline,
  };

  const scenario = simulateWhatIf(features, match.team_a, match.team_b, lastSeq, {
    runs: 0, wickets: 2, balls: 0, label: 'What if two wickets fall?',
  });

  const derived = {
    ballsRemaining: features.ballsRemaining,
    requiredRuns: features.requiredRuns,
    requiredRunRate: features.requiredRunRate,
    currentRunRate: features.currentRunRate,
    winProbability: { teamA: winProbability.teamA, teamB: winProbability.teamB, model: winProbability.model },
    momentum: { score: momentum.score, label: momentum.label, recentRunRate: momentum.recentRunRate },
    batters: facts.topScorers.map((s) => ({
      ...s, strikeRate: s.ballsFaced > 0 ? Number(((s.runs / s.ballsFaced) * 100).toFixed(2)) : 0,
    })),
    bowlers: facts.bowlers.map((b) => ({
      ...b, economy: features.legalBalls > 0 ? Number((b.runsConceded / (features.legalBalls / 6)).toFixed(2)) : 0,
    })),
    scenario: { twoWicketsLost: { teamA: scenario.projected.teamA, teamB: scenario.projected.teamB, forBatting: scenario.projected.forBatting } },
    pressureIndex: features.pressureIndex,
    phaseSplits: Object.fromEntries(playerImpact.map((p) => [p.name, p.phaseSplits])),
    features,
  };

  const snapshot: IntelligenceSnapshot = {
    asOfSeq: lastSeq, cycle, innings, target,
    status: match.status, result: match.result ?? null,
    teamA: match.team_a, teamB: match.team_b,
    features, winProbability, momentum, highlights, criticalMoments,
    playerImpact, matchups, commentaryContext, derived,
  };
  const previous = cache;
  cache = snapshot;
  // Real-time alerts generated once per ball from the same intelligence pass.
  void generateMatchAlerts(matchId, balls.at(-1), previous, snapshot).catch((err) =>
    console.warn('[notifications]', (err as Error).message)
  );

  // Broadcast the unified snapshot plus legacy lightweight events.
  bus.publish(matchId, 'intelligence', {
    asOfSeq: lastSeq, cycle, innings, target, status: match.status, result: match.result ?? null,
    winProbability, momentum, criticalMoments, playerImpact, commentaryContext,
  });
  bus.publish(matchId, 'win_probability', winProbability);
  bus.publish(matchId, 'momentum', momentum);
  bus.publish(matchId, 'highlights', { asOfSeq: lastSeq, highlights });
  return snapshot;
}

export function getIntelligence(): IntelligenceSnapshot | null { return cache; }
export async function ensureIntelligence(matchId: string) { return cache ?? refreshIntelligence(matchId); }

/** What-if exploration for fans (always labelled hypothetical). */
export function exploreWhatIf(
  matchId: string, scenario: { runs?: number; wickets?: number; balls?: number; label?: string }
) {
  const snap = cache;
  if (!snap) return null;
  return simulateWhatIf(snap.features, snap.teamA, snap.teamB, snap.asOfSeq, scenario);
}
