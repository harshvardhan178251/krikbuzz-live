import fs from 'node:fs';
import path from 'node:path';
import type { BallMessage } from './contracts.js';
import { inningsTeams } from './cricket.js';
import type { WinProbability, Momentum } from './analytics.js';

const HEURISTIC_MODEL = 'resource-logistic-v2';
const MODEL_PATH = path.resolve(process.cwd(), 'ml', 'model.json');

function sigmoid(x: number) { return 1 / (1 + Math.exp(-x)); }
function clamp(n: number, min: number, max: number) { return Math.min(max, Math.max(min, n)); }
function r2(n: number) { return Number(n.toFixed(2)); }

export type FeatureVector = {
  innings: number;
  runs: number; wickets: number; legalBalls: number;
  ballsRemaining: number; wicketsRemaining: number;
  target: number | null; requiredRuns: number | null;
  currentRunRate: number; requiredRunRate: number | null;
  recent6RunRate: number; recent12RunRate: number; recent12Wickets: number;
  partnershipRuns: number; partnershipBalls: number;
  runRateDelta: number; pressureIndex: number;
};

export function extractFeatures(
  balls: BallMessage[], innings: number, cycle: number,
  target: number | null, maxBalls: number
): FeatureVector {
  const all = balls.filter((b) => b.cycle === cycle);
  const inInnings = all.filter((b) => b.innings === innings);
  const last = inInnings.at(-1);
  const runs = last?.scoreboard.runs ?? 0;
  const wickets = last?.scoreboard.wickets ?? 0;
  const legalBalls = last?.scoreboard.legalBalls ?? 0;
  const ballsRemaining = Math.max(0, maxBalls - legalBalls);
  const wicketsRemaining = Math.max(0, 10 - wickets);
  const currentRunRate = legalBalls > 0 ? runs / (legalBalls / 6) : 0;

  const deliveries = inInnings.filter((b) => b.isDelivery);
  const last6 = deliveries.slice(-6);
  const last12 = deliveries.slice(-12);
  const rr = (list: BallMessage[]) => {
    const legal = list.filter((b) => b.isLegal).length;
    return legal > 0 ? list.reduce((s, b) => s + b.runs, 0) / (legal / 6) : 0;
  };
  const recent6RunRate = rr(last6);
  const recent12RunRate = rr(last12);
  const recent12Wickets = last12.filter((b) => b.isWicket).length;

  // Current partnership: runs since the last wicket (all balls, legal or not).
  let partnershipRuns = 0;
  let partnershipBalls = 0;
  for (let i = deliveries.length - 1; i >= 0; i--) {
    if (deliveries[i].isWicket) break;
    partnershipRuns += deliveries[i].runs;
    if (deliveries[i].isLegal) partnershipBalls++;
  }

  const requiredRuns = target === null ? null : Math.max(0, target - runs);
  const requiredRunRate = requiredRuns !== null && ballsRemaining > 0
    ? requiredRuns / (ballsRemaining / 6) : null;
  const pressureIndex = requiredRunRate !== null
    ? clamp((requiredRunRate - currentRunRate) / Math.max(currentRunRate, 4), -1, 2) : 0;

  return {
    innings, runs, wickets, legalBalls, ballsRemaining, wicketsRemaining,
    target, requiredRuns, currentRunRate: r2(currentRunRate),
    requiredRunRate: requiredRunRate === null ? null : r2(requiredRunRate),
    recent6RunRate: r2(recent6RunRate), recent12RunRate: r2(recent12RunRate), recent12Wickets,
    partnershipRuns, partnershipBalls,
    runRateDelta: r2(recent12RunRate - currentRunRate),
    pressureIndex: r2(pressureIndex),
  };
}

type TrainedModel = { name: string; intercept: number; weights: Record<string, number> };
let trainedModel: TrainedModel | null | undefined;

export function getTrainedModel(): TrainedModel | null {
  if (trainedModel !== undefined) return trainedModel;
  try {
    if (fs.existsSync(MODEL_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(MODEL_PATH, 'utf8'));
      if (typeof parsed.intercept === 'number' && parsed.weights) {
        trainedModel = { name: parsed.name || 'trained-logistic-v1', intercept: parsed.intercept, weights: parsed.weights };
        return trainedModel;
      }
    }
  } catch { /* ignore invalid model file */ }
  trainedModel = null;
  return null;
}

/** Trained-model inference against engineered features (no fabricated data). */
export function predictTrained(f: FeatureVector): number | null {
  const model = getTrainedModel();
  if (!model) return null;
  const vector: Record<string, number> = {
    wicketsRemaining: f.wicketsRemaining, ballsRemaining: f.ballsRemaining,
    currentRunRate: f.currentRunRate, requiredRunRate: f.requiredRunRate ?? 0,
    recent12RunRate: f.recent12RunRate, recent12Wickets: f.recent12Wickets,
    partnershipRuns: f.partnershipRuns, pressureIndex: f.pressureIndex,
    innings: f.innings,
  };
  let z = model.intercept;
  for (const [k, w] of Object.entries(model.weights)) z += (vector[k] ?? 0) * w;
  return clamp(Math.round(sigmoid(z) * 100), 1, 99);
}

export function winProbabilityV2(
  f: FeatureVector, teamA: string, teamB: string, lastSeq: number
): WinProbability & { features: FeatureVector; hypothetical?: boolean } {
  const { batting } = inningsTeams(teamA, teamB, f.innings);
  let base: number;
  if (f.innings === 2 && f.target !== null && f.runs >= f.target) {
    base = 100;
  } else if (f.wicketsRemaining === 0 || f.ballsRemaining === 0) {
    base = f.innings === 1
      ? clamp(Math.round((f.runs / Math.max(1, f.target ?? 100)) * 100), 1, 99)
      : 0;
  } else if (f.innings === 1) {
    const projected = f.currentRunRate * (f.legalBalls + f.ballsRemaining) / 6;
    // In innings 1 there is no target yet: use a T20-style par for the innings length.
    const par = Math.max(1, f.target ?? (f.legalBalls + f.ballsRemaining) * 0.125 * 7.5);
    const form = (f.recent12RunRate - f.currentRunRate) * 0.8;
    const partnership = Math.min(12, f.partnershipRuns * 0.25);
    base = clamp(Math.round(sigmoid((projected - par + (f.wicketsRemaining - 5) * 1.6 + form + partnership) / 14) * 100), 2, 98);
  } else {
    const requiredRR = f.requiredRunRate ?? 0;
    const achievableRR = 8.5 * Math.pow(f.wicketsRemaining / 10, 0.6);
    // Blend recent form and partnership stability into the pressure term.
    const formAdj = clamp((f.recent12RunRate - f.currentRunRate) * 0.12, -1.2, 1.2);
    const partnershipAdj = clamp(f.partnershipRuns / 40, 0, 0.8);
    const latePressure = f.ballsRemaining <= 12 ? 1.3 : 1;
    base = clamp(Math.round(sigmoid((achievableRR + formAdj + partnershipAdj - requiredRR * latePressure) / 2.4) * 100), 1, 99);
  }

  const trained = predictTrained(f);
  const forBatting = trained === null ? base : clamp(Math.round(base * 0.4 + trained * 0.6), 1, 99);
  const model = trained === null ? HEURISTIC_MODEL : `${getTrainedModel()!.name}+blend`;
  const probability = batting === teamA
    ? { teamA: forBatting, teamB: 100 - forBatting }
    : { teamA: 100 - forBatting, teamB: forBatting };

  return {
    model, innings: f.innings, batting, bowling: inningsTeams(teamA, teamB, f.innings).bowling,
    ...probability, forBatting,
    factors: {
      requiredRuns: f.requiredRuns, requiredRunRate: f.requiredRunRate,
      currentRunRate: f.currentRunRate, recent12RunRate: f.recent12RunRate,
      ballsRemaining: f.ballsRemaining, wicketsRemaining: f.wicketsRemaining,
      partnershipRuns: f.partnershipRuns, pressureIndex: f.pressureIndex,
      target: f.target,
    },
    features: f,
    asOfSeq: lastSeq,
  };
}

/** Blended short/medium/long momentum + match situation to avoid one-over overreaction. */
export function momentumV2(balls: BallMessage[], f: FeatureVector, lastSeq: number): Momentum {
  const rr = (list: BallMessage[]) => {
    const legal = list.filter((b) => b.isLegal).length;
    return legal > 0 ? list.reduce((s, b) => s + b.runs, 0) / (legal / 6) : 0;
  };
  const deliveries = balls.filter((b) => b.isDelivery && b.innings === f.innings);
  const shortDelta = rr(deliveries.slice(-6)) - f.currentRunRate;
  const mediumDelta = f.recent12RunRate - f.currentRunRate;
  const situation = f.requiredRunRate === null ? 0 : clamp((f.currentRunRate - f.requiredRunRate) * 3, -30, 30);
  const recentWickets = deliveries.slice(-12).filter((b) => b.isWicket).length;
  const raw = shortDelta * 6 + mediumDelta * 10 + situation * 0.5 - recentWickets * 12;
  const score = Math.round(clamp(raw, -100, 100));
  const label = score > 25 ? 'Batting surge' : score > 8 ? 'Batting edge'
    : score < -25 ? 'Bowling strangle' : score < -8 ? 'Bowling edge' : 'Balanced';
  let cumulative = 0;
  const series = deliveries.slice(-30).map((b) => {
    const event = b.isWicket ? -16 : b.batterRuns === 6 ? 10 : b.batterRuns === 4 ? 6
      : b.isLegal && b.runs === 0 ? -2 : Math.min(5, b.batterRuns) - 2;
    cumulative = clamp(cumulative * 0.9 + event, -100, 100);
    return { seq: b.seq, score: Math.round(cumulative) };
  });
  return {
    score, label, recentRunRate: f.recent12RunRate, overallRunRate: f.currentRunRate,
    recentBalls: Math.min(12, deliveries.length), series, lastSeq,
  };
}

export type CriticalMoment = {
  type: 'wicket' | 'boundary_burst' | 'partnership_break' | 'momentum_swing';
  seq: number; over: number; impact: number; text: string; hypothetical?: false;
};

/** Turning points detected from wickets, scoring bursts and probability swings. */
export function detectCriticalMoments(balls: BallMessage[], cycle: number, teamA: string, teamB: string, maxBalls: number): CriticalMoment[] {
  const relevant = balls.filter((b) => b.cycle === cycle && b.isDelivery);
  const out: CriticalMoment[] = [];
  for (let i = 1; i <= relevant.length; i++) {
    const slice = relevant.slice(0, i);
    const b = slice[i - 1];
    const fBefore = extractFeatures(relevant.slice(0, i - 1), b.innings, cycle, null, maxBalls);
    const fAfter = extractFeatures(slice, b.innings, cycle, null, maxBalls);
    const before = winProbabilityV2(fBefore, teamA, teamB, b.seq - 1).forBatting;
    const after = winProbabilityV2(fAfter, teamA, teamB, b.seq).forBatting;
    const impact = Math.abs(after - before);
    if (impact >= 4) {
      out.push({
        type: b.isWicket ? 'wicket' : b.batterRuns >= 4 ? 'boundary_burst' : 'momentum_swing',
        seq: b.seq, over: b.over, impact,
        text: `${b.isWicket ? 'Wicket' : `${b.batterRuns} runs`} in over ${b.over}: ${b.batter} off ${b.bowler} shifted win probability by ${impact} points.`,
      });
    }
  }
  return out.sort((a, b) => b.impact - a.impact).slice(0, 5);
}

export type PlayerImpact = {
  name: string; role: 'batter' | 'bowler';
  impact: number; runs: number; balls: number;
  wickets: number; strikeRate: number; economy: number;
  contextScore: number;
};

/** Context-aware impact: weights runs by strike rate and pressure, wickets by phase and economy. */
export function computePlayerImpact(balls: BallMessage[], cycle: number, maxBalls: number): PlayerImpact[] {
  const relevant = balls.filter((b) => b.cycle === cycle && b.innings === balls.at(-1)?.innings);
  const batters = new Map<string, { runs: number; balls: number; boundaries: number; pressureRuns: number }>();
  const bowlers = new Map<string, { runs: number; balls: number;wickets: number; dotBalls: number; keyWickets: number }>();
  const legalInInnings = relevant.filter((b) => b.isLegal).length;

  for (const b of relevant) {
    if (!b.isDelivery) continue;
    const pressure = b.over >= Math.ceil(maxBalls / 6) - 2 ? 1.4 : 1;
    const bt = batters.get(b.batter) ?? { runs: 0, balls: 0, boundaries: 0, pressureRuns: 0 };
    bt.runs += b.batterRuns;
    if (b.isLegal) bt.balls++;
    if (b.batterRuns >= 4) bt.boundaries++;
    bt.pressureRuns += b.batterRuns * pressure;
    batters.set(b.batter, bt);

    const bw = bowlers.get(b.bowler) ?? { runs: 0, balls: 0, wickets: 0, dotBalls: 0, keyWickets: 0 };
    bw.runs += b.bowlerRuns;
    if (b.isLegal) bw.balls++;
    if (b.isWicket) { bw.wickets++; if (pressure > 1) bw.keyWickets++; }
    if (b.isLegal && b.runs === 0) bw.dotBalls++;
    bowlers.set(b.bowler, bw);
  }

  const out: PlayerImpact[] = [];
  for (const [name, v] of batters) {
    const sr = v.balls > 0 ? (v.runs / v.balls) * 100 : 0;
    const contextScore = v.pressureRuns + v.boundaries * 2 + Math.max(0, sr - 100) * 0.15;
    out.push({ name, role: 'batter', impact: r2(clamp(contextScore, 0, 100)), runs: v.runs,
      balls: v.balls, wickets: 0, strikeRate: r2(sr), economy: 0, contextScore: r2(contextScore) });
  }
  const overs = legalInInnings / 6;
  for (const [name, v] of bowlers) {
    const economy = overs > 0 ? v.runs / overs : 0;
    const contextScore = v.wickets * 14 + v.keyWickets * 5 + v.dotBalls * 1.5 + Math.max(0, 8 - economy) * 2;
    out.push({ name, role: 'bowler', impact: r2(clamp(contextScore, 0, 100)), runs: 0,
      balls: v.balls, wickets: v.wickets, strikeRate: 0, economy: r2(economy), contextScore: r2(contextScore) });
  }
  return out.sort((a, b) => b.impact - a.impact);
}

export type Matchup = {
  batter: string; bowler: string; runs: number; balls: number;
  dismissals: number; strikeRate: number; sampleSize: 'small' | 'moderate';
};

export function computeMatchups(balls: BallMessage[], cycle: number): Matchup[] {
  const map = new Map<string, Matchup>();
  for (const b of balls.filter((x) => x.cycle === cycle && x.isDelivery)) {
    const key = `${b.batter}||${b.bowler}`;
    const m = map.get(key) ?? { batter: b.batter, bowler: b.bowler, runs: 0, balls: 0,
      dismissals: 0, strikeRate: 0, sampleSize: 'small' as const };
    m.runs += b.batterRuns;
    if (b.isLegal) m.balls++;
    if (b.isWicket && b.bowlerWicket) m.dismissals++;
    m.strikeRate = m.balls > 0 ? r2((m.runs / m.balls) * 100) : 0;
    m.sampleSize = m.balls >= 6 ? 'moderate' : 'small';
    map.set(key, m);
  }
  return [...map.values()].sort((a, b) => b.balls - a.balls);
}

export type WhatIfScenario = {
  label: string;
  hypothetical: true;
  projected: WinProbability & { features: FeatureVector; hypothetical?: boolean };
  delta: number;
  baseline: number;
};

/** Deterministic hypothetical recalculation from stored match state. */
export function simulateWhatIf(
  f: FeatureVector, teamA: string, teamB: string, lastSeq: number,
  scenario: { runs?: number; wickets?: number; balls?: number; label?: string }
): WhatIfScenario {
  const base = winProbabilityV2(f, teamA, teamB, lastSeq);
  const altered: FeatureVector = {
    ...f,
    runs: f.runs + (scenario.runs ?? 0),
    wickets: clamp(f.wickets + (scenario.wickets ?? 0), 0, 10),
    legalBalls: clamp(f.legalBalls + (scenario.balls ?? 0), 0, Math.max(0, f.legalBalls + f.ballsRemaining)),
    wicketsRemaining: clamp(10 - clamp(f.wickets + (scenario.wickets ?? 0), 0, 10), 0, 10),
    ballsRemaining: Math.max(0, f.ballsRemaining - (scenario.balls ?? 0)),
  };
  altered.requiredRuns = altered.target === null ? null : Math.max(0, altered.target - altered.runs);
  altered.requiredRunRate = altered.requiredRuns !== null && altered.ballsRemaining > 0
    ? r2(altered.requiredRuns / (altered.ballsRemaining / 6)) : null;
  const projected = winProbabilityV2(altered, teamA, teamB, lastSeq);
  return {
    label: scenario.label ?? `What if ${scenario.runs ?? 0} runs / ${scenario.wickets ?? 0} wickets / ${scenario.balls ?? 0} balls?`,
    hypothetical: true,
    projected,
    baseline: base.forBatting,
    delta: projected.forBatting - base.forBatting,
  };
}
