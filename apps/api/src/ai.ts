import { config } from './config.js';
import type { Facts } from './db.js';
import type { BallMessage } from './contracts.js';

export type ModerationResult = { allowed: boolean; reason?: string; source?: string; flagged?: boolean };

export type CommentaryContext = {
  innings: number;
  target: number | null;
  requiredRuns: number | null;
  requiredRunRate: number | null;
  ballsRemaining: number;
  wicketsRemaining: number;
  phase: 'powerplay' | 'middle' | 'death';
};

export interface LlmProvider {
  readonly name: string;
  commentary(ball: BallMessage, context?: CommentaryContext): Promise<string>;
  moderate(text: string): Promise<ModerationResult>;
  ask(question: string, facts: Facts): Promise<string>;
  summary(facts: Facts): Promise<string>;
}

export const REFUSAL = "I don't have that data for this match.";

/**
 * Guardrail: no number may appear in the answer unless that exact number is
 * present in the facts object we handed to the model. This makes invented
 * statistics impossible to ship, even if the model tries to hallucinate.
 */
export function guardAnswer(answer: string, facts: unknown): string {
  if (!answer || !answer.trim()) return REFUSAL;
  const allowed = new Set(JSON.stringify(facts).match(/\d+(?:\.\d+)?/g) ?? []);
  const used = answer.match(/\d+(?:\.\d+)?/g) ?? [];
  if (used.some((n) => !allowed.has(n))) return REFUSAL;
  return answer.trim();
}

/**
 * Association guardrail: a number present in the facts is not enough if it is
 * attributed to the WRONG player. Uses the SQL-derived `playerStats` map to
 * verify that every number in a clause mentioning one player belongs to that
 * player (or to explicitly contextual match-level totals).
 */
export function verifyStructuredFacts(answer: string, facts: Facts): string {
  const base = guardAnswer(answer, facts);
  if (base === REFUSAL) return REFUSAL;

  const byPlayer = new Map<string, Set<string>>();
  for (const stat of facts.playerStats ?? []) {
    const key = stat.name.toLowerCase();
    if (!byPlayer.has(key)) byPlayer.set(key, new Set());
    byPlayer.get(key)!.add(String(stat.value));
  }
  const contextual = new Set(
    (JSON.stringify({
      score: facts.score,
      matchTotals: facts.matchTotals,
      extras: facts.extras,
      boundaries: facts.boundaries,
      innings: facts.match.innings,
      derived: (facts as any).derived,
    }).match(/\d+(?:\.\d+)?/g) ?? [])
  );

  for (const clause of base.split(/(?<=[.!?])\s+|\s*\|\s*/)) {
    const lower = clause.toLowerCase();
    const mentioned = [...byPlayer.keys()].filter((name) => lower.includes(name));
    if (mentioned.length !== 1) continue;
    const allowed = new Set(byPlayer.get(mentioned[0])!);
    // Only allow match-level numbers when the clause is about match totals.
    if (/\b(score|overs?|run rate|required|total|innings|sixes?|fours?|extras?|wickets have|economy|strike rate|probability|momentum|needed|balls|chance|scenario|winning)\b/i.test(clause)) {
      for (const n of contextual) allowed.add(n);
    }
    const used = clause.match(/\d+(?:\.\d+)?/g) ?? [];
    if (used.some((n) => !allowed.has(n))) return REFUSAL;
  }
  return base;
}

/* --------------------------- hybrid moderation ---------------------------- */

const ABUSE_PATTERNS: RegExp[] = [
  /\b(idiot|idiots|stupid|moron|morons|dumb|fool|loser|trash|garbage|bastard|bitch|shit|fuck|fucking|slut|rape|rapist)\b/i,
  /\b(kill\s+(you|him|her|them)|hurt\s+(you|him|her|them)|die\s+(in|soon)|go\s+die)\b/i,
  /\b(nazi|racist|terrorist)\b/i,
  /[💀☠]{2,}|(?:👎){3,}/,
];

export function ruleModerate(text: string): ModerationResult {
  const hit = ABUSE_PATTERNS.find((re) => re.test(text));
  return hit ? { allowed: false, reason: 'Message contains abusive language', source: 'rules' } : { allowed: true, source: 'rules' };
}

export type ModerationVerdict = ModerationResult & { source: 'rules' | 'ai' | 'rules-fallback' };

/**
 * Hybrid moderation + explicit provider-failure policy:
 *  1. Rule-based check always runs first (fast, deterministic).
 *  2. AI classifier decides borderline cases.
 *  3. On AI failure: `MODERATION_FAILURE_POLICY=strict` returns 503 (fail closed);
 *     default `rules-fallback` accepts rule-clean messages and flags them.
 */
export async function moderateWithPolicy(text: string): Promise<ModerationVerdict> {
  const rules = ruleModerate(text);
  if (!rules.allowed) return rules as ModerationVerdict;
  try {
    const ai = await getLlm().moderate(text);
    return { ...ai, source: 'ai' } as ModerationVerdict;
  } catch (err) {
    console.warn('[moderation] provider failed:', (err as Error).message);
    if (config.llm.moderationFailurePolicy === 'strict') {
      throw Object.assign(new Error('Moderation service unavailable'), { statusCode: 503 });
    }
    return { allowed: true, source: 'rules-fallback', flagged: true } as ModerationVerdict;
  }
}

/* --------------------------------- mock ----------------------------------- */

export class MockProvider implements LlmProvider {
  readonly name = 'mock-deterministic';

  async commentary(ball: BallMessage, context?: CommentaryContext): Promise<string> {
    const { batter, bowler, runs, isWicket, isLegal, extraType, wicketType } = ball;
    let line: string;
    if (isWicket) {
      line = `WICKET! ${bowler} breaks the stand — ${batter} is gone${wicketType ? ` (${wicketType})` : ''}.`;
    } else if (runs >= 6) {
      line = `SIX! ${batter} launches ${bowler} over the rope — that is a maximum.`;
    } else if (runs === 4) {
      line = `FOUR! ${batter} finds the gap against ${bowler}, sublime timing.`;
    } else if (!isLegal && extraType) {
      line = `That's a ${extraType} from ${bowler} — an extra run and the ball will be re-bowled.`;
    } else if (runs === 0) {
      line = `Dot ball. ${bowler} holds it back to ${batter}, no run off the bat.`;
    } else if (runs === 1) {
      line = `${batter} works ${bowler} into the gap and picks up a single.`;
    } else if (runs === 2) {
      line = `${batter} and his partner come back for two against ${bowler}.`;
    } else {
      line = `${batter} collects ${runs} runs off ${bowler}'s delivery.`;
    }
    // Context-aware significance line, grounded only in stored match state.
    if (context) {
      if (context.innings === 2 && context.requiredRuns !== null && context.ballsRemaining <= 12 && context.requiredRuns <= 24) {
        line += ` ${context.requiredRuns} needed from ${context.ballsRemaining} balls now.`;
      } else if (context.phase === 'death' && (runs === 4 || runs === 6 || isWicket)) {
        line += ` A big moment in the death overs.`;
      }
    }
    return guardAnswer(line, { ball, context });
  }

  async moderate(text: string): Promise<ModerationResult> {
    return ruleModerate(text);
  }

  async ask(question: string, facts: Facts): Promise<string> {
    const tool = (facts as any).analystTool;
    if (typeof tool === 'string' && tool.length) return verifyStructuredFacts(tool, facts);
    const q = question.toLowerCase();
    const s = facts.score;
    const d = (facts as any).derived;
    let answer: string | null = null;

    if (/what if|loses? two wickets|lose 2 wickets|scenario/.test(q) && d?.scenario?.twoWicketsLost) {
      const sc = d.scenario.twoWicketsLost;
      answer = `With two extra wickets lost, ${facts.match.teamA}'s win probability would be ${sc.teamA}% and ${facts.match.teamB}'s ${sc.teamB}%.`;
    } else if (/win probability|chance of winning|who will win|winning chance/.test(q) && d?.winProbability) {
      const wp = d.winProbability;
      answer = `${facts.match.teamA} ${wp.teamA}% · ${facts.match.teamB} ${wp.teamB}% (${wp.model}).`;
    } else if (/required run rate|needed run rate|runs needed|runs required|target/.test(q) && d?.requiredRunRate !== undefined && d?.requiredRunRate !== null) {
      answer = `They need ${d.requiredRuns} runs from ${d.ballsRemaining} balls — a required run rate of ${d.requiredRunRate}.`;
    } else if (/momentum|dominat/.test(q) && d?.momentum) {
      answer = `Momentum is ${d.momentum.label} (score ${d.momentum.score}, recent run rate ${d.momentum.recentRunRate}).`;
    } else if (/economy|economical|best bowler/.test(q) && d?.bowlers?.length) {
      const best = [...d.bowlers].sort((a: any, b: any) => a.economy - b.economy)[0];
      answer = `${best.bowler} has the best economy at ${best.economy} runs per over, with ${best.wickets} wickets.`;
    } else if (/strike rate|performing better|compare/.test(q) && d?.batters?.length) {
      const best = [...d.batters].sort((a: any, b: any) => b.strikeRate - a.strikeRate)[0];
      answer = `${best.batter} has the highest strike rate among batters at ${best.strikeRate}, with ${best.runs} runs.`;
    } else if (/top scorer|highest score|most runs|leading run|top run/.test(q)) {
      const top = facts.topScorers[0];
      if (top) answer = `The top scorer is ${top.batter} with ${top.runs} runs from ${top.ballsFaced} balls.`;
    } else if (/run rate|\brr\b|rate of scoring/.test(q)) {
      answer = `The current run rate is ${s.runRate}.`;
    } else if (/wicket|how many out|dismiss/.test(q)) {
      answer = `${s.wickets} wicket${s.wickets === 1 ? '' : 's'} have fallen so far.`;
    } else if (/how many run|what.*score|current score|total run|\bruns\b/.test(q)) {
      answer = `The score is ${s.runs} for ${s.wickets} after ${s.overs} overs.`;
    } else if (/how many over|overs bowled|how far along/.test(q)) {
      answer = `${s.overs} overs have been bowled.`;
    } else if (/\bsix/.test(q)) {
      answer = `There have been ${facts.boundaries.sixes} sixes so far.`;
    } else if (/\bfour/.test(q)) {
      answer = `There have been ${facts.boundaries.fours} fours so far.`;
    } else if (/extra|wide|no.?ball/.test(q)) {
      answer = `${facts.extras} extra runs have been conceded.`;
    } else if (/last ball|previous ball|latest ball/.test(q)) {
      const last = facts.recentBalls[facts.recentBalls.length - 1];
      if (last) answer = `The last ball went for ${last.runs} run${last.runs === 1 ? '' : 's'}${last.isWicket ? ' and a wicket' : ''}.`;
    } else if (/who.*bowl|bowler/.test(q)) {
      const top = facts.bowlers[0];
      if (top) answer = `${top.bowler} has taken ${top.wickets} wicket${top.wickets === 1 ? '' : 's'} while conceding ${top.runsConceded} runs.`;
    } else if (/who.*bat|batter|batting/.test(q)) {
      const top = facts.topScorers[0];
      if (top) answer = `${top.batter} is the leading batter with ${top.runs} runs.`;
    } else if (/team|who.*playing|match between/.test(q)) {
      answer = `This is ${facts.match.teamA} versus ${facts.match.teamB}.`;
    }

    return answer ? verifyStructuredFacts(answer, facts) : REFUSAL;
  }

  async summary(facts: Facts): Promise<string> {
    const top = facts.topScorers[0];
    const bowler = facts.bowlers[0];
    const highlights = [
      `${facts.match.teamA} reached ${facts.score.runs}/${facts.score.wickets} in ${facts.score.overs} overs`,
      top ? `${top.batter} top-scored with ${top.runs} runs` : 'No batter has scored yet',
      bowler ? `${bowler.bowler} took ${bowler.wickets} wickets` : 'No wickets have fallen',
    ];
    return verifyStructuredFacts(highlights.join(' | '), facts);
  }
}

/* --------------------------- openai-compatible ----------------------------- */

class OpenAiCompatibleProvider implements LlmProvider {
  readonly name = 'openai-compatible';

  /** Public entry used by llmComplete; same retry/backoff policy. */
  completePublic(system: string, user: string): Promise<string> { return this.complete(system, user); }

  private async complete(system: string, user: string, attempt = 0): Promise<string> {
    const controller = new AbortSignalTimeout(config.llm.timeoutMs);
    const response = await fetch(`${config.llm.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${config.llm.key}`,
      },
      body: JSON.stringify({
        model: config.llm.model,
        temperature: 0.2,
        max_tokens: 500, // reasoning models on OpenRouter free tier need headroom
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
      signal: controller.signal,
    });
    if (response.status === 429 && attempt < 1) {
      await new Promise((r) => setTimeout(r, 400 + Math.random() * 400));
      return this.complete(system, user, attempt + 1);
    }
    if (!response.ok) throw new Error(`LLM HTTP ${response.status}`);
    const json: any = await response.json();
    return String(json?.choices?.[0]?.message?.content ?? '').trim();
  }

  async commentary(ball: BallMessage, context?: CommentaryContext): Promise<string> {
    try {
      const line = await this.complete(
        'You are a cricket commentator. Write exactly ONE short, energetic line of commentary ' +
        'that explains the significance of the delivery using ONLY the ball data and match context provided. ' +
        'Never invent names, numbers, players, or events. Return only the sentence.',
        JSON.stringify({ ball, context })
      );
      const guarded = guardAnswer(line, { ball, context });
      if (guarded !== REFUSAL) return guarded;
    } catch (err) {
      console.warn('[ai] commentary provider failed:', (err as Error).message);
    }
    return mock.commentary(ball, context);
  }

  async moderate(text: string): Promise<ModerationResult> {
    // Rules always run first; the provider handles nuance only when rules pass.
    const rules = ruleModerate(text);
    if (!rules.allowed) return rules;
    const verdict = await this.complete(
      'You are a chat moderator for a cricket app. Reply with exactly ALLOW or BLOCK. ' +
      'BLOCK only for abuse, hate speech, threats, harassment, or slurs. ' +
      'Passionate support for a team is ALLOW. Reply with the single word only.',
      JSON.stringify({ text })
    );
    // Blank/non-verdict output is treated as a provider failure so the
    // configured MODERATION_FAILURE_POLICY applies.
    if (!/ALLOW|BLOCK/i.test(verdict)) throw new Error('Moderation returned no verdict');
    return /BLOCK/i.test(verdict)
      ? { allowed: false, reason: 'Message violates community guidelines' }
      : { allowed: true };
  }

  async ask(question: string, facts: Facts): Promise<string> {
    try {
      const toolAnswer = (facts as any).analystTool;
      const groundedHint = toolAnswer
        ? `\nA verified SQL/model tool answer is available: "${toolAnswer}". Use these exact facts and numbers; do not contradict them.`
        : '';
      const answer = await this.complete(
        `You are a cricket Match Analyst. Answer using ONLY the FACTS JSON below. ` +
        `FACTS.derived contains precomputed, SQL-grounded metrics: winProbability, requiredRunRate, ` +
        `momentum, batters[].strikeRate, bowlers[].economy, ballsRemaining, and scenario.twoWicketsLost. ` +
        `Use those exact values when relevant. Never invent, guess, estimate or calculate any number ` +
        `not explicitly present in FACTS. Attribute numbers only to the player they belong to. ` +
        `Label hypothetical scenario answers as model-based, not match facts. ` +
        `Be concise (one or two sentences). If FACTS genuinely cannot answer, reply exactly: ${REFUSAL}` +
        groundedHint,
        `FACTS: ${JSON.stringify(facts)}\nQUESTION: ${question}`
      );
      const guarded = verifyStructuredFacts(answer, facts);
      if (guarded !== REFUSAL) return guarded;
    } catch (err) {
      console.warn('[ai] ask provider failed:', (err as Error).message);
    }
    // If the provider is unavailable, blank, or refuses a question the stored
    // facts CAN answer, fall back to the deterministic SQL-grounded analyst.
    return mock.ask(question, facts);
  }

  async summary(facts: Facts): Promise<string> {
    try {
      const text = await this.complete(
        'Write exactly THREE highlights separated by " | " using ONLY the FACTS JSON. ' +
        'Never invent a number or name not present in FACTS. Be factual and concise.',
        JSON.stringify(facts)
      );
      const guarded = verifyStructuredFacts(text, facts);
      if (guarded !== REFUSAL) return guarded;
    } catch (err) {
      console.warn('[ai] summary provider failed:', (err as Error).message);
    }
    return mock.summary(facts);
  }
}

/** A tiny timeout helper (AbortSignal.timeout is available in Node >= 18, but this is explicit). */
class AbortSignalTimeout {
  readonly signal: AbortSignal;
  constructor(ms: number) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    timer.unref?.();
    const clear = () => clearTimeout(timer);
    controller.signal.addEventListener('abort', clear);
    this.signal = controller.signal;
  }
}

const mock = new MockProvider();

/** Raw REST completion for specialized prompts (commentary styles/languages). */
export async function llmComplete(system: string, user: string): Promise<string> {
  if (!config.llm.key || config.llm.provider !== 'openai-compatible') {
    throw new Error('Live LLM provider not configured');
  }
  const provider = getLlm() as OpenAiCompatibleProvider;
  return provider.completePublic(system, user);
}

let provider: LlmProvider | null = null;
export function getLlm(): LlmProvider {
  if (!provider) {
    provider = config.llm.key && config.llm.provider === 'openai-compatible'
      ? new OpenAiCompatibleProvider()
      : new MockProvider();
    console.log(`[ai] provider: ${provider.name}`);
  }
  return provider;
}

/** Tells judges and operators whether a real LLM is active or the fallback mock. */
export function llmMode(): 'live' | 'mock' {
  return config.llm.key && config.llm.provider === 'openai-compatible' ? 'live' : 'mock';
}

/** Used by tests to force a deterministic provider. */
export function setLlm(p: LlmProvider) { provider = p; }
