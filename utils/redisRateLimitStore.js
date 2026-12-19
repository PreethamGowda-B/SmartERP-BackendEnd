'use strict';

/**
 * utils/redisRateLimitStore.js
 *
 * Lightweight, dependency-free Redis-backed Store for express-rate-limit.
 * Shares counters across all cluster workers and instances when Redis is ready.
 * Falls back to a bounded per-process Map if Redis is temporarily unavailable
 * so auth/OTP/reset endpoints never fail open.
 */
const ATOMIC_INCR_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  return {current, tonumber(ARGV[1])}
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {current, ttl}
`;

class RedisRateLimitStore {
  /**
   * @param {Object} options
   * @param {object} options.redisClient - ioredis client instance
   * @param {string} [options.prefix='rl:'] - Redis key prefix
   * @param {number} [options.maxLocalKeys=10000] - Bound for fallback map
   */
  constructor({ redisClient, prefix = 'rl:', maxLocalKeys = 10000 } = {}) {
    this.redisClient = redisClient;
    this.prefix = prefix;
    this.maxLocalKeys = maxLocalKeys;
    this.windowMs = 15 * 60 * 1000;
    this.localFallback = new Map();
  }

  init(options) {
    if (options && Number.isFinite(options.windowMs) && options.windowMs > 0) {
      this.windowMs = options.windowMs;
    }
  }

  _key(key) {
    return `${this.prefix}${key}`;
  }

  _incrementLocal(fullKey) {
    const now = Date.now();
    const existing = this.localFallback.get(fullKey);
    if (!existing || existing.resetAt <= now) {
      if (this.localFallback.size >= this.maxLocalKeys) {
        for (const [k, v] of this.localFallback) {
          if (v.resetAt <= now) this.localFallback.delete(k);
        }
        if (this.localFallback.size >= this.maxLocalKeys) {
          const oldestKey = this.localFallback.keys().next().value;
          if (oldestKey !== undefined) this.localFallback.delete(oldestKey);
        }
      }
      const resetAt = now + this.windowMs;
      this.localFallback.set(fullKey, { totalHits: 1, resetAt });
      return { totalHits: 1, resetTime: new Date(resetAt) };
    }
    existing.totalHits += 1;
    return { totalHits: existing.totalHits, resetTime: new Date(existing.resetAt) };
  }

  async increment(key) {
    const fullKey = this._key(key);
    const client = this.redisClient;
    if (client && client.status === 'ready') {
      try {
        if (typeof client.eval === 'function') {
          const result = await client.eval(ATOMIC_INCR_SCRIPT, 1, fullKey, String(this.windowMs));
          const totalHits = Number(result?.[0] || 1);
          const ttlMs = Number(result?.[1] || this.windowMs);
          return {
            totalHits,
            resetTime: new Date(Date.now() + Math.max(1000, ttlMs)),
          };
        }
        const totalHits = await client.incr(fullKey);
        let ttlMs = -1;
        if (totalHits === 1) {
          await client.pexpire(fullKey, this.windowMs);
          ttlMs = this.windowMs;
        } else {
          ttlMs = await client.pttl(fullKey);
          if (ttlMs < 0) {
            await client.pexpire(fullKey, this.windowMs);
            ttlMs = this.windowMs;
          }
        }
        return {
          totalHits,
          resetTime: new Date(Date.now() + Math.max(1000, ttlMs)),
        };
      } catch (_) {
        // Redis transient failure: fall through to bounded in-memory throttle
      }
    }
    return this._incrementLocal(fullKey);
  }

  async decrement(key) {
    const fullKey = this._key(key);
    const client = this.redisClient;
    if (client && client.status === 'ready') {
      try {
        await client.decr(fullKey);
        return;
      } catch (_) {}
    }
    const existing = this.localFallback.get(fullKey);
    if (existing && existing.totalHits > 0) {
      existing.totalHits -= 1;
    }
  }

  async resetKey(key) {
    const fullKey = this._key(key);
    const client = this.redisClient;
    if (client && client.status === 'ready') {
      try {
        await client.del(fullKey);
      } catch (_) {}
    }
    this.localFallback.delete(fullKey);
  }
}

module.exports = { RedisRateLimitStore };
