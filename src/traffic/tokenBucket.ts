import { createHash } from 'node:crypto';
import type { RateLimitConfig, RateLimitStrategy } from '../config/types.js';
import type { RequestContext } from '../core/context.js';
import { ServiceUnavailableError } from '../core/errors.js';
import { withRedisTimeout, type RedisClientManager } from '../infra/redis.js';

interface Bucket {
  tokens: number;
  lastRefillMs: number;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  readonly retryAfterSeconds: number;
}

export interface TokenBucketOptions {
  nowMs?: () => number;
  maxBuckets?: number;
  idleTtlMs?: number;
}

/** Synchronous in-memory Token Bucket with lazy monotonic refill and Map LRU cleanup. */
export class TokenBucketLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly nowMs: () => number;
  private readonly maxBuckets: number;
  private readonly idleTtlMs: number;

  constructor(options: TokenBucketOptions = {}) {
    this.nowMs = options.nowMs ?? (() => performance.now());
    this.maxBuckets = options.maxBuckets ?? 10_000;
    this.idleTtlMs = options.idleTtlMs ?? 300_000;
  }

  consume(key: string, rule: Pick<RateLimitConfig, 'capacity' | 'refillRate'>): RateLimitDecision {
    const now = this.nowMs();
    this.prune(now);

    const existing = this.buckets.get(key);
    const bucket: Bucket = existing
      ? {
          tokens: Math.min(rule.capacity, existing.tokens + (Math.max(0, now - existing.lastRefillMs) / 1000) * rule.refillRate),
          lastRefillMs: now,
        }
      : { tokens: rule.capacity, lastRefillMs: now };

    // Delete + re-insert keeps active keys at the Map tail so oldest entries stay at the head.
    this.buckets.delete(key);
    this.buckets.set(key, bucket);
    if (this.buckets.size > this.maxBuckets) {
      const oldest = this.buckets.keys().next().value;
      if (oldest !== undefined) this.buckets.delete(oldest);
    }

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { allowed: true, limit: rule.capacity, remaining: Math.floor(bucket.tokens), retryAfterSeconds: 0 };
    }

    const retryAfterSeconds = Math.max(1, Math.ceil((1 - bucket.tokens) / rule.refillRate));
    return { allowed: false, limit: rule.capacity, remaining: 0, retryAfterSeconds };
  }

  size(): number {
    return this.buckets.size;
  }

  clear(): void {
    this.buckets.clear();
  }

  private prune(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.lastRefillMs < this.idleTtlMs) break;
      this.buckets.delete(key);
    }
  }
}

export function buildRateLimitKey(ctx: RequestContext, strategy: RateLimitStrategy, scopePrefix: string): string {
  if (strategy === 'route') return `${scopePrefix}:route:${ctx.route?.config.id ?? ctx.url.pathname}`;
  if (strategy === 'tenant' && ctx.identity?.tenantId) return `${scopePrefix}:tenant:${ctx.identity.tenantId}`;
  if (strategy === 'apiKey' && ctx.identity?.scheme === 'apiKey') return `${scopePrefix}:apikey:${ctx.identity.subject}`;
  return `${scopePrefix}:ip:${ctx.clientIp}`;
}

export function buildRedisRateLimitKey(ctx: RequestContext, strategy: RateLimitStrategy, scopePrefix: string): string {
  const baseKey = buildRateLimitKey(ctx, strategy, scopePrefix);
  const digest = createHash('sha256').update(baseKey).digest('hex');
  return `rl:${strategy}:${digest}`;
}

/**
 * Atomic Redis Token Bucket Lua script using Redis server TIME so multiple gateways
 * share identical refill and consumption semantics with zero cross-host clock skew.
 */
export const TOKEN_BUCKET_LUA = `
local capacity = tonumber(ARGV[1])
local refill_rate = tonumber(ARGV[2])
local idle_ttl_ms = tonumber(ARGV[3])

local t = redis.call('TIME')
local now_ms = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local vals = redis.call('HMGET', KEYS[1], 'tokens', 'last_refill_ms')
local tokens = tonumber(vals[1])
local last_refill_ms = tonumber(vals[2])

if not tokens or not last_refill_ms then
  tokens = capacity
  last_refill_ms = now_ms
else
  local elapsed_ms = math.max(0, now_ms - last_refill_ms)
  tokens = math.min(capacity, tokens + (elapsed_ms / 1000.0) * refill_rate)
  last_refill_ms = now_ms
end

local allowed = 0
local remaining = 0
local retry_after_sec = 0

if tokens >= 1 then
  allowed = 1
  tokens = tokens - 1
  remaining = math.floor(tokens)
else
  retry_after_sec = math.max(1, math.ceil((1 - tokens) / refill_rate))
end

redis.call('HSET', KEYS[1], 'tokens', string.format('%.6f', tokens), 'last_refill_ms', tostring(last_refill_ms))
redis.call('PEXPIRE', KEYS[1], idle_ttl_ms)

return { allowed, remaining, retry_after_sec }
`.trim();

const DEFAULT_REDIS_RL_TIMEOUT_MS = 1_000;

/** Distributed Token Bucket backed by a single atomic Redis Lua EVAL per decision. */
export class RedisTokenBucketLimiter {
  constructor(private readonly redis: Pick<RedisClientManager, 'eval'>) {}

  async consume(
    redisKey: string,
    rule: Pick<RateLimitConfig, 'capacity' | 'refillRate' | 'redisTimeoutMs'>,
    timeoutOverrideMs?: number
  ): Promise<RateLimitDecision> {
    const idleTtlMs = Math.max(60_000, Math.ceil((rule.capacity / rule.refillRate) * 1_000) * 2);
    const timeoutMs = rule.redisTimeoutMs ?? timeoutOverrideMs ?? DEFAULT_REDIS_RL_TIMEOUT_MS;

    let reply: unknown;
    try {
      reply = await withRedisTimeout(
        this.redis.eval(TOKEN_BUCKET_LUA, [redisKey], [rule.capacity, rule.refillRate, idleTtlMs]),
        timeoutMs,
        'Distributed rate limit Redis check timed out'
      );
    } catch (err) {
      if (err instanceof ServiceUnavailableError) throw err;
      throw new ServiceUnavailableError('Distributed rate limit check failed', {
        key: redisKey,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    if (!Array.isArray(reply) || reply.length < 3) {
      throw new ServiceUnavailableError('Unexpected reply from Redis rate limit script');
    }

    const allowed = Number(reply[0]) === 1;
    const remaining = Math.max(0, Number(reply[1]));
    const retryAfterSeconds = allowed ? 0 : Math.max(1, Number(reply[2]));
    return { allowed, limit: rule.capacity, remaining, retryAfterSeconds };
  }
}
