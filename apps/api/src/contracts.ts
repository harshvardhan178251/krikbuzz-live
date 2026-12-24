import { z } from 'zod';

export const BUCKETS = ['0-5', '6-10', '11+'] as const;
export type Bucket = (typeof BUCKETS)[number];

export const signupSchema = z.object({
  email: z.string().trim().email().max(200),
  password: z.string().min(6).max(200),
  name: z.string().trim().min(1).max(80),
});

export const loginSchema = z.object({
  email: z.string().trim().email().max(200),
  password: z.string().min(1).max(200),
});

export const predictionSchema = z.object({
  innings: z.coerce.number().int().min(1).max(2),
  over: z.coerce.number().int().min(1).max(100),
  bucket: z.enum(BUCKETS),
});

export const chatSchema = z.object({
  text: z.string().trim().min(1).max(500),
});

export const askSchema = z.object({
  question: z.string().trim().min(1).max(400),
});

export const simulateSchema = z.object({
  runs: z.coerce.number().int().min(0).max(12).optional(),
  batterRuns: z.coerce.number().int().min(0).max(6).optional(),
  wicket: z.boolean().optional(),
  wicketType: z.enum([
    'caught', 'bowled', 'lbw', 'run out', 'stumped', 'hit wicket',
    'retired out', 'obstructing the field',
  ]).optional(),
  extra: z.enum(['wide', 'noball', 'bye', 'legbye', 'penalty', 'overthrow']).optional(),
}).default({});

export type PublicUser = {
  id: string;
  email: string;
  name: string;
  role: 'fan' | 'admin';
  createdAt: number;
};

export type BallMessage = {
  type: 'ball';
  seq: number;
  id: string;
  matchId: string;
  cycle: number;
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
  isDelivery: boolean;
  isWicket: boolean;
  wicketType: string | null;
  bowlerWicket: boolean;
  bowlerRuns: number;
  shot: { x: number; y: number } | null;
  pitch: { x: number; y: number } | null;
  commentary: string | null;
  createdAt: number;
  scoreboard: Scoreboard;
};

export type Scoreboard = {
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: string;
  innings: number;
  lastSeq: number;
};
