import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import type { BallMessage } from './contracts.js';

export type Envelope<T = any> = {
  id: string;
  source: string;
  matchId: string;
  type: string;
  payload: T;
  ts: number;
};

type Listener = (envelope: Envelope) => void;

const instanceId = randomUUID();
const CACHE_LIMIT = 5000;
const STREAM_LIMIT = 10_000;

function streamId(seq: number) { return `${String(seq).padStart(16, '0')}-0`; }

/**
 * Fan-out bus with three durability layers:
 *  1. Synchronous in-process delivery (<1 ms to every local socket).
 *  2. Bounded in-memory replay cache so reconnect storms do not hit SQL.
 *  3. Optional Redis pub/sub for cross-instance fan-out PLUS a Redis Stream
 *     (capped, persisted with AOF) so ball events survive disconnects and
 *     restarts even when no SQL query is available.
 */
class Bus {
  private listeners = new Map<string, Set<Listener>>();
  private cache = new Map<string, Envelope[]>();
  private redis: any = null;
  private connected = false;
  private subscribed = new Set<string>();

  async init() {
    if (!config.redisUrl) return;
    try {
      const mod: any = await import('ioredis');
      const RedisClient: any = mod.default ?? mod;
      this.redis = new RedisClient(config.redisUrl, {
        lazyConnect: true,
        enableOfflineQueue: false,
        maxRetriesPerRequest: 1,
        retryStrategy: (times: number) => Math.min(times * 200, 2000),
      });
      this.redis.on('error', () => { this.connected = false; });
      await this.redis.connect();
      this.connected = true;
      this.redis.on('message', (channel: string, raw: string) => {
        const matchId = channel.replace(/^krikbuzz:match:/, '');
        try {
          const envelope = JSON.parse(raw) as Envelope;
          if (envelope.source === instanceId) return; // no local echo
          this.fanout(matchId, envelope);
        } catch { /* ignore malformed messages */ }
      });
      console.log('[bus] Redis pub/sub + streams connected');
    } catch (err) {
      console.warn('[bus] Redis unavailable, running in single-instance mode:', (err as Error).message);
      this.redis?.disconnect();
      this.redis = null;
      this.connected = false;
    }
  }

  private channel(matchId: string) { return `krikbuzz:match:${matchId}`; }
  private stream(matchId: string) { return `krikbuzz:stream:match:${matchId}`; }

  private remember(envelope: Envelope) {
    if (envelope.type !== 'ball') return;
    let list = this.cache.get(envelope.matchId);
    if (!list) { list = []; this.cache.set(envelope.matchId, list); }
    list.push(envelope);
    if (list.length > CACHE_LIMIT) list.splice(0, list.length - CACHE_LIMIT);
  }

  private fanout(matchId: string, envelope: Envelope) {
    this.remember(envelope);
    const set = this.listeners.get(matchId);
    if (!set) return;
    for (const listener of set) {
      try { listener(envelope); } catch { /* one bad listener must not block others */ }
    }
  }

  publish(matchId: string, type: string, payload: any) {
    const envelope: Envelope = {
      id: randomUUID(), source: instanceId, matchId, type, payload, ts: Date.now(),
    };
    this.fanout(matchId, envelope);
    if (this.redis && this.connected) {
      void this.redis.publish(this.channel(matchId), JSON.stringify(envelope)).catch(() => {});
      void this.ensureSubscribed(matchId);
      if (type === 'ball' && Number.isInteger(payload?.seq)) {
        void this.appendBallStream(matchId, payload.seq, payload);
      }
    }
    return envelope;
  }

  private async appendBallStream(matchId: string, seq: number, ball: BallMessage) {
    try {
      await this.redis.xadd(
        this.stream(matchId), 'MAXLEN', '~', STREAM_LIMIT,
        streamId(seq), 'seq', String(seq), 'payload', JSON.stringify(ball)
      );
    } catch { /* replay falls back to SQL/cache */ }
  }

  /** Durable replay from Redis Streams when enabled; null when unavailable. */
  async readBallStream(matchId: string, since: number, count = 10_000): Promise<BallMessage[] | null> {
    if (!this.redis || !this.connected) return null;
    try {
      const rows = await this.redis.xrange(this.stream(matchId), `(${streamId(since)}`, '+', 'COUNT', count);
      return (rows as any[]).map((r) => JSON.parse(r[1][r[1].length - 1]) as BallMessage);
    } catch {
      return null;
    }
  }

  /** True when the in-memory cache has an unbroken range covering `since`. */
  cacheCovers(matchId: string, since: number): boolean {
    const list = this.cache.get(matchId);
    if (!list || !list.length) return false;
    const firstSeq = Number((list[0].payload as BallMessage).seq);
    return since >= firstSeq - 1;
  }

  cachedBallsSince(matchId: string, since: number): BallMessage[] {
    const list = this.cache.get(matchId);
    if (!list) return [];
    return list
      .filter((e) => e.type === 'ball' && Number((e.payload as BallMessage).seq) > since)
      .map((e) => e.payload as BallMessage);
  }

  private async ensureSubscribed(matchId: string) {
    if (!this.redis || !this.connected || this.subscribed.has(matchId)) return;
    this.subscribed.add(matchId);
    try { await this.redis.subscribe(this.channel(matchId)); }
    catch { this.subscribed.delete(matchId); }
  }

  subscribe(matchId: string, listener: Listener): () => void {
    let set = this.listeners.get(matchId);
    if (!set) { set = new Set(); this.listeners.set(matchId, set); }
    set.add(listener);
    void this.ensureSubscribed(matchId);
    return () => {
      set!.delete(listener);
      if (set!.size === 0) this.listeners.delete(matchId);
    };
  }

  get instanceId() { return instanceId; }
  get usesRedis() { return this.connected; }
}

export const bus = new Bus();
