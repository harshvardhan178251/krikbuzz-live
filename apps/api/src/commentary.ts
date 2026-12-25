import type { BallMessage } from './contracts.js';
import { guardAnswer, REFUSAL } from './ai.js';

export const COMMENTARY_STYLES = ['professional', 'analytical', 'energetic'] as const;
export type CommentaryStyle = (typeof COMMENTARY_STYLES)[number];
export const COMMENTARY_LANGS = ['en', 'hi', 'te'] as const;
export type CommentaryLang = (typeof COMMENTARY_LANGS)[number];

export type StructuredMatchState = {
  innings: number;
  target: number | null;
  requiredRuns: number | null;
  requiredRunRate: number | null;
  currentRunRate: number;
  ballsRemaining: number;
  wicketsRemaining: number;
  winProbability: { teamA: number; teamB: number; model: string };
  momentum: { score: number; label: string; recentRunRate: number };
  phase: 'powerplay' | 'middle' | 'death';
  headline: string | null;
};

export function buildCommentarySystem(style: CommentaryStyle, lang: CommentaryLang): string {
  const voice = style === 'analytical'
    ? 'an analytical cricket commentator who explains the tactical and numerical significance'
    : style === 'energetic'
      ? 'an energetic, vivid cricket commentator'
      : 'a professional cricket commentator';
  const language = lang === 'hi' ? 'Hindi' : lang === 'te' ? 'Telugu' : 'English';
  return `You are ${voice}. Write exactly ONE short line of ${language} commentary. ` +
    'Use ONLY the structured ball data and match state provided. Never invent names, numbers, players, or events. ' +
    'Explain the significance of the delivery in the context of the chase or innings. Return only the line.';
}

export function buildCommentaryUser(ball: BallMessage, state: StructuredMatchState): string {
  return JSON.stringify({ ball, matchState: state });
}

/** Grounded deterministic fallback templates per style and language. */
export function renderCommentaryFallback(
  ball: BallMessage, state: StructuredMatchState,
  style: CommentaryStyle = 'professional', lang: CommentaryLang = 'en'
): string {
  const { batter, bowler, runs, batterRuns, isWicket, isLegal, extraType, wicketType } = ball;
  const context = state.headline;
  let core: string;

  if (lang === 'hi') {
    core = isWicket
      ? `विकेट! ${bowler} ने ${batter} को ${wicketType || 'आउट'} किया।`
      : runs >= 6 ? `छक्का! ${batter} ने ${bowler} पर ${runs} रन बनाए।`
      : runs === 4 ? `चौका! ${batter} ने ${bowler} की गेंद पर शानदार शॉट।`
      : !isLegal && extraType ? `${extraType} — ${bowler} को अतिरिक्त रन मिला।`
      : runs === 0 ? `डॉट बॉल, ${bowler} ने ${batter} को रोका।`
      : `${batter} ने ${bowler} पर ${runs} रन।`;
  } else if (lang === 'te') {
    core = isWicket
      ? `వికెట్! ${bowler} ${batter}ని ${wicketType || 'అవుట్'} చేశాడు.`
      : runs >= 6 ? `సిక్సర్! ${batter} ${bowler}పై ${runs} పరుగులు.`
      : runs === 4 ? `ఫోర్! ${batter} అద్భుతమైన షాట్.`
      : !isLegal && extraType ? `${extraType} — ${bowler} అదనపు పరుగులు ఇచ్చాడు.`
      : runs === 0 ? `డాట్ బాల్, ${bowler} ${batter}ని కట్టడి చేశాడు.`
      : `${batter} ${bowler}పై ${runs} పరుగులు.`;
  } else {
    core = isWicket
      ? `WICKET! ${bowler} removes ${batter}${wicketType ? ` (${wicketType})` : ''}.`
      : batterRuns === 6 ? `SIX! ${batter} launches ${bowler} over the rope.`
      : batterRuns === 4 ? `FOUR! ${batter} finds the gap against ${bowler}.`
      : !isLegal && extraType ? `That's a ${extraType} from ${bowler} — ${runs} extra run${runs === 1 ? '' : 's'}.`
      : runs === 0 ? `Dot ball. ${bowler} holds it tight to ${batter}.`
      : `${batter} works ${bowler} for ${runs} run${runs === 1 ? '' : 's'}.`;
  }

  let suffix = '';
  if (context) {
    if (lang === 'hi') suffix = ` ${context}`;
    else if (lang === 'te') suffix = ` ${context}`;
    else if (style === 'analytical') suffix = ` ${context}`;
    else if (style === 'energetic') suffix = ` ${context}`;
    else suffix = ` ${context}`;
  }
  const line = core + suffix;
  const guarded = guardAnswer(line, { ball, state });
  return guarded === REFUSAL ? core : guarded;
}
