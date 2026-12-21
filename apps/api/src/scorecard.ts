import type { Bucket, Scoreboard } from './contracts.js';
import { BUCKETS } from './contracts.js';

export function bucketForRuns(runs: number): Bucket {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

const BUCKET_INDEX: Record<Bucket, number> = { '0-5': 0, '6-10': 1, '11+': 2 };

/** 10 for the exact bucket, 3 for an adjacent bucket, 0 otherwise. */
export function scorePrediction(actualRuns: number, predicted: Bucket): number {
  const actual = bucketForRuns(actualRuns);
  const distance = Math.abs(BUCKET_INDEX[actual] - BUCKET_INDEX[predicted]);
  if (distance === 0) return 10;
  if (distance === 1) return 3;
  return 0;
}

export function formatOvers(legalBalls: number): string {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

export function runRate(runs: number, legalBalls: number): string {
  if (legalBalls <= 0) return '0.00';
  return (runs / (legalBalls / 6)).toFixed(2);
}

type BallLike = {
  runs: number;
  isLegal: boolean | number;
  isWicket: boolean | number;
  seq?: number;
  innings?: number;
};

export function computeScorecard(balls: BallLike[], innings = 1, lastSeq = 0): Scoreboard {
  let runs = 0;
  let legalBalls = 0;
  let wickets = 0;
  for (const b of balls) {
    runs += b.runs;
    if (b.isLegal) legalBalls++;
    if (b.isWicket) wickets++;
  }
  return {
    runs,
    wickets,
    legalBalls,
    overs: formatOvers(legalBalls),
    runRate: runRate(runs, legalBalls),
    innings,
    lastSeq,
  };
}

/** Bucket boundaries in a human friendly form, reused by the UI copy. */
export const BUCKET_LABELS: Record<Bucket, string> = {
  '0-5': '0–5 runs',
  '6-10': '6–10 runs',
  '11+': '11+ runs',
};

export const ALL_BUCKETS = BUCKETS;
