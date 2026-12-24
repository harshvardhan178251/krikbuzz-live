import { getLlm, MockProvider, type CommentaryContext } from './ai.js';
import { setCommentary, saveInningsSummary, type Facts } from './db.js';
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

export function enqueueCommentary(matchId: string, ball: BallMessage, context?: CommentaryContext) {
  aiQueue.push(async () => {
    let text: string;
    try {
      text = await getLlm().commentary(ball, context);
    } catch (err) {
      console.warn('[jobs] LLM commentary failed, using deterministic fallback:', (err as Error).message);
      text = await mock.commentary(ball, context);
    }
    await setCommentary(matchId, ball.seq, text);
  });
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
