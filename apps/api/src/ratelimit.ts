import { config } from './config.js';

export type RateResult = { allowed: boolean; retryAfterMs: number };

/**
 * Sliding-window limiter. Uses Redis when available so the limit is shared
 * across instances; otherwise an in-process map is enough for a single node.
 */
class RateLimiter {
  private local = new Map<string, number[]>();
  private redis: any = null;

  async init() {
    if (!config.redisUrl) return;
    try {
      const mod: any = await import('ioredis');
      const RedisClient: any = mod.default ?? mod;
      this.redis = new RedisClient(config.redisUrl, {
        lazyConnect: true,
        enableOfflineQueue: false,
        maxRetriesPerRequest: 1,
      });
      await this.redis.connect();
    } catch {
      this.redis?.disconnect();
      this.redis = null;
    }
  }

  async check(key: string, limit: number, windowMs: number): Promise<RateResult> {
    const now = Date.now();
    if (this.redis) {
      try {
        const redisKey = `krikbuzz:rl:${key}`;
        const pipeline = this.redis.multi();
        pipeline.zremrangebyscore(redisKey, 0, now - windowMs);
        pipeline.zadd(redisKey, now, `${now}-${Math.random()}`);
        pipeline.zcard(redisKey);
        pipeline.pexpire(redisKey, windowMs);
        const results = await pipeline.exec();
        const count = Number((results?.[2]?.[1] as any) ?? 0);
        if (count > limit) {
          const oldest = await this.redis.zrange(redisKey, 0, 0, 'WITHSCORES');
          const retry = oldest[1] ? Math.max(0, Number(oldest[1]) + windowMs - now) : windowMs;
          return { allowed: false, retryAfterMs: retry };
        }
        return { allowed: true, retryAfterMs: 0 };
      } catch {
        // fall through to local limiter on Redis failure
      }
    }
    const times = (this.local.get(key) ?? []).filter((t) => t > now - windowMs);
    if (times.length >= limit) {
      this.local.set(key, times);
      return { allowed: false, retryAfterMs: Math.max(0, times[0] + windowMs - now) };
    }
    times.push(now);
    this.local.set(key, times);
    if (this.local.size > 20000) {
      for (const [k, v] of this.local) if (v[v.length - 1] < now - windowMs) this.local.delete(k);
    }
    return { allowed: true, retryAfterMs: 0 };
  }
}

export const rateLimiter = new RateLimiter();
