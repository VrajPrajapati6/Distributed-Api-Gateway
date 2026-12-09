import type { RateLimitConfig, RateLimitStrategy } from '../config/types.js';
import type { RequestContext } from '../core/context.js';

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
