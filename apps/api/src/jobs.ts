import { getLlm, MockProvider } from './ai.js';
import { setCommentary, buildFacts, saveInningsSummary } from './db.js';
import { bus } from './bus.js';
import type { BallMessage } from './contracts.js';

type Job = { task: () => Promise<void>; tries: number };

/** Small in-process priority-free work queue with bounded concurrency and retries. */
class WorkQueue {
  private queue: Job[] = [];
  private active = 0;
  constructor(private concurrency = 2) {}

  push(task: () => Promise<void>) {
    this.queue.push({ task, tries: 0 });
    this.drain();
  }

  get depth() { return this.queue.length; }

  private drain() {
    while (this.active < this.concurrency && this.queue.length) {
      const job = this.queue.shift()!;
      this.active++;
      this.run(job).finally(() => {
        this.active--;
        this.drain();
      });
    }
  }

  private async run(job: Job) {
    try {
      await job.task();
    } catch (err) {
      if (job.tries < 2) {
        job.tries++;
        this.queue.push(job);
        setTimeout(() => this.drain(), 250 * job.tries);
      } else {
        console.warn('[jobs] job failed permanently:', (err as Error).message);
      }
    }
  }
}

const queue = new WorkQueue(2);
const mock = new MockProvider();

/** Commentary is generated off the WebSocket hot path: the ball is already fanned out. */
export function enqueueCommentary(matchId: string, ball: BallMessage) {
  queue.push(async () => {
    let text: string;
    try {
      text = await getLlm().commentary(ball);
    } catch {
      text = await mock.commentary(ball);
    }
    setCommentary(matchId, ball.seq, text);
  });
}

export function enqueueInningsSummary(matchId: string, innings: number) {
  queue.push(async () => {
    const facts = buildFacts(matchId);
    if (!facts) return;
    let summary: string;
    try {
      summary = await getLlm().summary(facts);
    } catch {
      summary = await mock.summary(facts);
    }
    saveInningsSummary(matchId, innings, summary);
    bus.publish(matchId, 'innings_summary', { innings, summary });
  });
}

export function queueDepth() { return queue.depth; }
