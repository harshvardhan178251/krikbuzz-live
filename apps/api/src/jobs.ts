import { getLlm, llmComplete, MockProvider, type CommentaryContext, REFUSAL, guardAnswer } from './ai.js';
import { saveCommentaryVariant, saveInningsSummary, type Facts } from './db.js';
import { config } from './config.js';
import { buildCommentarySystem, buildCommentaryUser, renderCommentaryFallback,
  type CommentaryLang, type CommentaryStyle, type StructuredMatchState } from './commentary.js';
import { bus } from './bus.js';
import type { BallMessage } from './contracts.js';

type Job = { task: () => Promise<void>; tries: number };

/**
 * Bounded async work queue. Commentary NEVER sits on the WebSocket hot path:
 * concurrency is capped, the queue is bounded (oldest pending job is dropped
 * under extreme load), and a deterministic mock guarantees every ball gets a line.
 */
class WorkQueue {
  private queue: Job[] = [];
  private active = 0;
  processed = 0;
  dropped = 0;
  failures = 0;
  constructor(private concurrency = 2, private maxDepth = 200) {}

  get depth() { return this.queue.length; }

  push(task: () => Promise<void>) {
    if (this.queue.length >= this.maxDepth) {
      this.queue.shift();
      this.dropped++;
    }
    this.queue.push({ task, tries: 0 });
    this.drain();
  }

  private drain() {
    while (this.active < this.concurrency && this.queue.length) {
      const job = this.queue.shift()!;
      this.active++;
      void this.run(job).finally(() => {
        this.active--;
        this.drain();
      });
    }
  }

  private async run(job: Job) {
    try {
      await job.task();
      this.processed++;
    } catch (err) {
      if (job.tries < 2) {
        job.tries++;
        this.queue.push(job);
        setTimeout(() => this.drain(), 250 * job.tries);
      } else {
        this.failures++;
        console.warn('[jobs] job failed permanently:', (err as Error).message);
      }
    }
  }
}

export const aiQueue = new WorkQueue(2, 200);
const mock = new MockProvider();

export type CommentaryJob = {
  ball: BallMessage;
  state: StructuredMatchState;
};

/**
 * Generate commentary ONCE per ball per configured language/style, cache it in
 * commentary_cache and broadcast the cached versions — never one LLM call per fan.
 */
export function enqueueCommentary(matchId: string, job: CommentaryJob) {
  const { ball, state } = job;
  const context: CommentaryContext = {
    innings: state.innings, target: state.target, requiredRuns: state.requiredRuns,
    requiredRunRate: state.requiredRunRate, ballsRemaining: state.ballsRemaining,
    wicketsRemaining: state.wicketsRemaining, phase: state.phase,
  };
  const style = (config.commentaryStyle || 'professional') as CommentaryStyle;
  for (const lang of config.commentaryLangs) {
    aiQueue.push(async () => {
      let text: string;
      try {
        const raw = await llmComplete(buildCommentarySystem(style, lang as CommentaryLang), buildCommentaryUser(ball, state));
        const guarded = guardAnswer(raw, { ball, state });
        text = guarded === REFUSAL ? renderCommentaryFallback(ball, state, style, lang as CommentaryLang) : guarded;
      } catch {
        text = renderCommentaryFallback(ball, state, style, lang as CommentaryLang);
      }
      await saveCommentaryVariant(matchId, ball.seq, lang, style, text);
    });
  }
}

export function enqueueInningsSummary(matchId: string, innings: number, facts: Facts | null) {
  aiQueue.push(async () => {
    if (!facts) return;
    let summary: string;
    try {
      summary = await getLlm().summary(facts);
    } catch {
      summary = await mock.summary(facts);
    }
    await saveInningsSummary(matchId, facts.match.cycle, innings, summary);
    bus.publish(matchId, 'innings_summary', { innings, cycle: facts.match.cycle, summary });
  });
}

export function queueStats() {
  return {
    depth: aiQueue.depth,
    processed: aiQueue.processed,
    dropped: aiQueue.dropped,
    failures: aiQueue.failures,
  };
}
