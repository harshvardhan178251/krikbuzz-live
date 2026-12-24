import type { BallMessage } from './contracts.js';
import { inningsTeams } from './cricket.js';

const MODEL_NAME = 'resource-logistic-v1';

export type WinProbability = {
  model: string;
  innings: number;
  batting: string;
  bowling: string;
  teamA: number; // percent, rounded
  teamB: number;
  forBatting: number;
  factors: Record<string, number | string | null>;
  asOfSeq: number;
};

function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x));
}

function clamp(n: number, min: number, max: number) {
  return Math.min(max, Math.max(min, n));
}

/**
 * Deterministic, resource-based win probability. There is NO fabricated
 * historical dataset: the model uses only live stored state (runs, wickets,
 * balls left, target) and clearly labels itself as a heuristic. Computed once
 * per ball on the server and broadcast to every fan.
 */
export function computeWinProbability(input: {
  teamA: string; teamB: string; innings: number;
  runs: number; wickets: number; legalBalls: number;
  maxBalls: number; target: number | null; lastSeq: number;
}): WinProbability {
  const { teamA, teamB, innings, runs, wickets, legalBalls, maxBalls, target, lastSeq } = input;
  const { batting, bowling } = inningsTeams(teamA, teamB, innings);
  const ballsLeft = Math.max(0, maxBalls - legalBalls);
  const wicketsLeft = Math.max(0, 10 - wickets);
  const crr = legalBalls > 0 ? runs / (legalBalls / 6) : 0;

  let forBatting: number;
  let factors: Record<string, number | string | null>;

  if (innings === 1) {
    const projected = crr * (maxBalls / 6);
    const par = maxBalls * 0.125 * 7.5; // T20-style par: ~7.5 rpo over full innings
    const wicketAdjust = (wicketsLeft - 5) * 1.4;
    forBatting = clamp(Math.round(sigmoid((projected - par + wicketAdjust) / 14) * 100), 2, 98);
    factors = {
      projectedScore: Number(projected.toFixed(1)),
      parScore: Number(par.toFixed(1)),
      currentRunRate: Number(crr.toFixed(2)),
      wicketsRemaining: wicketsLeft,
      ballsRemaining: ballsLeft,
      requiredRunRate: null,
    };
  } else if (target !== null && runs >= target) {
    forBatting = 100;
    factors = { requiredRuns: 0, ballsRemaining: ballsLeft, wicketsRemaining: wicketsLeft, requiredRunRate: null, currentRunRate: Number(crr.toFixed(2)) };
  } else if (wicketsLeft === 0 || ballsLeft === 0) {
    forBatting = 0;
    const requiredRuns = (target ?? 0) - runs;
    factors = { requiredRuns, ballsRemaining: ballsLeft, wicketsRemaining: wicketsLeft, requiredRunRate: null, currentRunRate: Number(crr.toFixed(2)) };
  } else {
    const requiredRuns = Math.max(0, (target ?? 0) - runs);
    const requiredRR = requiredRuns / (ballsLeft / 6);
    // Resource curve: wickets in hand raise achievable run rate.
    const achievableRR = 8.5 * Math.pow(wicketsLeft / 10, 0.6);
    const pressure = (ballsLeft / 6) <= 2 ? 1.35 : 1;
    forBatting = clamp(Math.round(sigmoid((achievableRR - requiredRR * pressure) / 2.4) * 100), 1, 99);
    factors = {
      requiredRuns,
      ballsRemaining: ballsLeft,
      wicketsRemaining: wicketsLeft,
      requiredRunRate: Number(requiredRR.toFixed(2)),
      currentRunRate: Number(crr.toFixed(2)),
      achievableRunRate: Number(achievableRR.toFixed(2)),
    };
  }

  const probability = batting === teamA
    ? { teamA: forBatting, teamB: 100 - forBatting }
    : { teamA: 100 - forBatting, teamB: forBatting };

  return {
    model: MODEL_NAME,
    innings, batting, bowling,
    ...probability,
    forBatting,
    factors,
    asOfSeq: lastSeq,
  };
}

export type Momentum = {
  score: number;              // -100 (bowling dominated) .. +100 (batting dominated)
  label: string;
  recentRunRate: number;
  overallRunRate: number;
  recentBalls: number;
  series: Array<{ seq: number; score: number }>;
  lastSeq: number;
};

/** Rolling momentum from the most recent 12 deliveries plus wickets/boundaries. */
export function computeMomentum(balls: BallMessage[], innings: number, cycle: number): Momentum {
  const inInnings = balls.filter((b) => b.innings === innings && b.cycle === cycle && b.isDelivery);
  const window = inInnings.slice(-12);
  const overallRuns = inInnings.reduce((s, b) => s + b.runs, 0);
  const overallLegal = inInnings.filter((b) => b.isLegal).length;
  const overallRR = overallLegal > 0 ? overallRuns / (overallLegal / 6) : 0;
  const recentRuns = window.reduce((s, b) => s + b.runs, 0);
  const recentLegal = window.filter((b) => b.isLegal).length;
  const recentRR = recentLegal > 0 ? recentRuns / (recentLegal / 6) : 0;
  const boundaries = window.filter((b) => b.batterRuns === 4 || b.batterRuns === 6).length;
  const wickets = window.filter((b) => b.isWicket).length;
  const dots = window.filter((b) => b.isLegal && b.runs === 0).length;

  // Weighted deviation from the innings baseline + event impact.
  const raw = (recentRR - overallRR) * 12 + boundaries * 7 - wickets * 22 - dots * 2;
  const score = Math.round(clamp(raw, -100, 100));
  const label = score > 25 ? 'Batting surge' : score > 8 ? 'Batting edge'
    : score < -25 ? 'Bowling strangle' : score < -8 ? 'Bowling edge' : 'Balanced';

  // Cumulative series for a compact sparkline in the UI.
  let cumulative = 0;
  const series = inInnings.slice(-30).map((b) => {
    const event = b.isWicket ? -18 : b.batterRuns === 6 ? 12 : b.batterRuns === 4 ? 8
      : b.isLegal && b.runs === 0 ? -3 : Math.min(6, b.batterRuns) - 2;
    cumulative = clamp(cumulative * 0.85 + event, -100, 100);
    return { seq: b.seq, score: Math.round(cumulative) };
  });

  return {
    score, label,
    recentRunRate: Number(recentRR.toFixed(2)),
    overallRunRate: Number(overallRR.toFixed(2)),
    recentBalls: window.length,
    series,
    lastSeq: inInnings.at(-1)?.seq ?? 0,
  };
}

export type Highlight = {
  type: 'wicket' | 'boundary_streak' | 'milestone' | 'momentum_swing' | 'result';
  seq: number;
  over: number;
  text: string;
};

/** Automatic highlights from stored delivery events (no invented facts). */
export function computeHighlights(balls: BallMessage[], teamName: string): Highlight[] {
  const out: Highlight[] = [];
  let streak = 0;
  let lastMomentum = 0;
  let batterRuns = new Map<string, number>();

  for (const b of balls) {
    if (!b.isDelivery) continue;
    if (b.isWicket) {
      out.push({ type: 'wicket', seq: b.seq, over: b.over, text: `Wicket: ${b.batter} ${b.wicketType ? `(${b.wicketType})` : ''} off ${b.bowler}.` });
      streak = 0;
    }
    if (b.batterRuns === 4 || b.batterRuns === 6) {
      streak++;
      if (streak === 2) out.push({ type: 'boundary_streak', seq: b.seq, over: b.over, text: `Two boundaries in a row — ${b.batter} is heating up.` });
    } else {
      streak = 0;
    }
    const total = (batterRuns.get(b.batter) ?? 0) + b.batterRuns;
    batterRuns.set(b.batter, total);
    if (total >= 50 && total - b.batterRuns < 50) {
      out.push({ type: 'milestone', seq: b.seq, over: b.over, text: `Half-century for ${b.batter} (${total} runs).` });
    } else if (total >= 100 && total - b.batterRuns < 100) {
      out.push({ type: 'milestone', seq: b.seq, over: b.over, text: `Century for ${b.batter} (${total} runs).` });
    }
    const momentum = b.isWicket ? -18 : b.batterRuns === 6 ? 12 : b.batterRuns === 4 ? 8 : 0;
    if (Math.abs(momentum - lastMomentum) >= 26) {
      out.push({ type: 'momentum_swing', seq: b.seq, over: b.over, text: `Momentum shift in over ${b.over} — ${teamName}.` });
    }
    if (momentum !== 0) lastMomentum = momentum;
  }
  return out.slice(-12);
}

/** Derived, SQL-computed metrics used by the Match Analyst for grounded answers. */
export function deriveAnalystMetrics(
  facts: {
    score: { runs: number; wickets: number; overs: string; legalBalls: number; runRate: string };
    match: { innings: number; target: number | null; teamA: string; teamB: string };
    topScorers: Array<{ batter: string; runs: number; ballsFaced: number }>;
    bowlers: Array<{ bowler: string; wickets: number; runsConceded: number }>;
    boundaries: { fours: number; sixes: number };
    extras: number;
  },
  maxBalls: number,
  winProb: WinProbability,
  momentum: Momentum
) {
  const ballsLeft = Math.max(0, maxBalls - facts.score.legalBalls);
  const requiredRuns = facts.match.target === null ? null : Math.max(0, facts.match.target - facts.score.runs);
  const requiredRunRate = requiredRuns !== null && ballsLeft > 0
    ? Number((requiredRuns / (ballsLeft / 6)).toFixed(2))
    : null;
  const batters = facts.topScorers.map((s) => ({
    ...s,
    strikeRate: s.ballsFaced > 0 ? Number(((s.runs / s.ballsFaced) * 100).toFixed(2)) : 0,
    boundaries: facts.boundaries.fours + facts.boundaries.sixes,
  }));
  const bowling = facts.bowlers.map((b) => ({
    ...b,
    economy: facts.score.legalBalls > 0 ? Number((b.runsConceded / (facts.score.legalBalls / 6)).toFixed(2)) : 0,
  }));
  return {
    ballsRemaining: ballsLeft,
    requiredRuns,
    requiredRunRate,
    currentRunRate: Number(facts.score.runRate),
    winProbability: { teamA: winProb.teamA, teamB: winProb.teamB, model: winProb.model },
    momentum: { score: momentum.score, label: momentum.label, recentRunRate: momentum.recentRunRate },
    batters,
    bowlers: bowling,
  };
}
