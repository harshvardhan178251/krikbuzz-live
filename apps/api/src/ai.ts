import { config } from './config.js';
import type { Facts } from './db.js';
import type { BallMessage } from './contracts.js';

export type ModerationResult = { allowed: boolean; reason?: string };

export interface LlmProvider {
  readonly name: string;
  commentary(ball: BallMessage): Promise<string>;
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

/* --------------------------------- mock ----------------------------------- */

const ABUSE_PATTERNS: RegExp[] = [
  /\b(idiot|idiots|stupid|moron|morons|dumb|fool|loser|trash|garbage|bastard|bitch|shit|fuck|fucking|slut|rape|rapist)\b/i,
  /\b(kill\s+(you|him|her|them)|hurt\s+(you|him|her|them)|die\s+(in|soon)|go\s+die)\b/i,
  /\b(nazi|racist|terrorist)\b/i,
  /[💀☠]{2,}|(?:👎){3,}/,
];

export class MockProvider implements LlmProvider {
  readonly name = 'mock-deterministic';

  async commentary(ball: BallMessage): Promise<string> {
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
    return guardAnswer(line, ball);
  }

  async moderate(text: string): Promise<ModerationResult> {
    const hit = ABUSE_PATTERNS.find((re) => re.test(text));
    if (hit) return { allowed: false, reason: 'Message contains abusive language' };
    return { allowed: true };
  }

  async ask(question: string, facts: Facts): Promise<string> {
    const q = question.toLowerCase();
    const s = facts.score;
    let answer: string | null = null;

    if (/top scorer|highest score|most runs|leading run|top run/.test(q)) {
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

    return answer ? guardAnswer(answer, facts) : REFUSAL;
  }

  async summary(facts: Facts): Promise<string> {
    const top = facts.topScorers[0];
    const bowler = facts.bowlers[0];
    const highlights = [
      `${facts.match.teamA} reached ${facts.score.runs}/${facts.score.wickets} in ${facts.score.overs} overs`,
      top ? `${top.batter} top-scored with ${top.runs} runs` : 'No batter has scored yet',
      bowler ? `${bowler.bowler} took ${bowler.wickets} wickets` : 'No wickets have fallen',
    ];
    return guardAnswer(highlights.join(' | '), facts);
  }
}

/* --------------------------- openai-compatible ----------------------------- */

class OpenAiCompatibleProvider implements LlmProvider {
  readonly name = 'openai-compatible';

  private async complete(system: string, user: string): Promise<string> {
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
        max_tokens: 180,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`LLM HTTP ${response.status}`);
    const json: any = await response.json();
    return String(json?.choices?.[0]?.message?.content ?? '').trim();
  }

  async commentary(ball: BallMessage): Promise<string> {
    const line = await this.complete(
      'You are a cricket commentator. Write exactly ONE short, energetic line of commentary. ' +
      'Use ONLY the ball data provided. Never invent names, numbers, players, or events. ' +
      'Do not mention anything that is not in the data. Return only the sentence.',
      JSON.stringify(ball)
    );
    return guardAnswer(line, ball) || 'A ball goes by.';
  }

  async moderate(text: string): Promise<ModerationResult> {
    let verdict: string;
    try {
      verdict = await this.complete(
        'You are a chat moderator for a cricket app. Reply with exactly ALLOW or BLOCK. ' +
        'BLOCK only for abuse, hate speech, threats, harassment, or slurs. ' +
        'Passionate support for a team is ALLOW. Reply with the single word only.',
        JSON.stringify({ text })
      );
    } catch {
      // Fail safe: a conservative local check still blocks obvious abuse.
      return new MockProvider().moderate(text);
    }
    return /BLOCK/i.test(verdict)
      ? { allowed: false, reason: 'Message violates community guidelines' }
      : { allowed: true };
  }

  async ask(question: string, facts: Facts): Promise<string> {
    const answer = await this.complete(
      `Answer the fan's question using ONLY the FACTS JSON below. Never invent, guess, estimate, ` +
      `or calculate any number that is not explicitly present in FACTS. Be concise (one or two sentences). ` +
      `If FACTS cannot answer the question, reply exactly: ${REFUSAL}`,
      `FACTS: ${JSON.stringify(facts)}\nQUESTION: ${question}`
    );
    return guardAnswer(answer, facts);
  }

  async summary(facts: Facts): Promise<string> {
    const text = await this.complete(
      'Write exactly THREE highlights separated by " | " using ONLY the FACTS JSON. ' +
      'Never invent a number or name not present in FACTS. Be factual and concise.',
      JSON.stringify(facts)
    );
    return guardAnswer(text, facts);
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

/** Used by tests to force a deterministic provider. */
export function setLlm(p: LlmProvider) { provider = p; }
