import { randomUUID } from 'node:crypto';
import { config } from './config.js';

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

/**
 * Fan-out bus. Local delivery is always synchronous so a ball reaches every
 * connected fan in the same tick. When REDIS_URL is set, envelopes are also
 * published to Redis so other API instances can fan out to their own clients.
 */
class Bus {
  private listeners = new Map<string, Set<Listener>>();
  private redis: any = null;
  private connected = false;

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
          if (envelope.source === instanceId) return; // avoid echoing our own local delivery
          this.fanout(matchId, envelope);
        } catch { /* ignore malformed messages */ }
      });
      console.log('[bus] Redis pub/sub connected');
    } catch (err) {
      console.warn('[bus] Redis unavailable, running in single-instance mode:', (err as Error).message);
      this.redis?.disconnect();
      this.redis = null;
      this.connected = false;
    }
  }

  private channel(matchId: string) {
    return `krikbuzz:match:${matchId}`;
  }

  private fanout(matchId: string, envelope: Envelope) {
    const set = this.listeners.get(matchId);
    if (!set) return;
    for (const listener of set) {
      try { listener(envelope); } catch { /* a slow client must not block others */ }
    }
  }

  publish(matchId: string, type: string, payload: any) {
    const envelope: Envelope = {
      id: randomUUID(),
      source: instanceId,
      matchId,
      type,
      payload,
      ts: Date.now(),
    };
    this.fanout(matchId, envelope);
    if (this.redis && this.connected) {
      this.redis.publish(this.channel(matchId), JSON.stringify(envelope)).catch(() => {});
      // Subscribing is done once per match by `subscribe` below.
      void this.ensureSubscribed(matchId);
    }
    return envelope;
  }

  private subscribed = new Set<string>();
  private async ensureSubscribed(matchId: string) {
    if (!this.redis || !this.connected || this.subscribed.has(matchId)) return;
    this.subscribed.add(matchId);
    try { await this.redis.subscribe(this.channel(matchId)); }
    catch { this.subscribed.delete(matchId); }
  }

  subscribe(matchId: string, listener: Listener): () => void {
    let set = this.listeners.get(matchId);
    if (!set) {
      set = new Set();
      this.listeners.set(matchId, set);
    }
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
