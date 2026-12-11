import http from 'node:http';
import { describe, expect, it } from 'vitest';
import { createRequestContext } from '../../src/core/context.js';
import { ServiceUnavailableError } from '../../src/core/errors.js';
import {
  buildRateLimitKey,
  buildRedisRateLimitKey,
  RedisTokenBucketLimiter,
  TOKEN_BUCKET_LUA,
  TokenBucketLimiter,
} from '../../src/traffic/tokenBucket.js';

function makeContext(opts: {
  remoteAddress?: string;
  headers?: http.IncomingHttpHeaders;
  routeId?: string;
  subject?: string;
  scheme?: 'jwt' | 'apiKey';
} = {}) {
  const req = new http.IncomingMessage({ remoteAddress: opts.remoteAddress ?? '10.0.0.1' } as never);
  req.method = 'GET';
  req.url = '/api/users';
  req.headers = { host: 'localhost:8080', ...(opts.headers ?? {}) };
  const res = new http.ServerResponse(req);
  const ctx = createRequestContext(req, res);
  if (opts.routeId) {
    ctx.route = {
      config: { id: opts.routeId, pathPrefix: '/api/users', service: 'user-service' },
      upstreamPath: '/users',
      params: {},
    };
  }
  if (opts.subject && opts.scheme) {
    ctx.identity = { subject: opts.subject, scheme: opts.scheme, roles: [], scopes: [] };
  }
  return ctx;
}

describe('TokenBucketLimiter', () => {
  it('allows requests while tokens exist, consumes 1 token each, and rejects when empty', () => {
    let now = 1_000;
    const limiter = new TokenBucketLimiter({ nowMs: () => now });
    const rule = { capacity: 3, refillRate: 1 };

    expect(limiter.consume('client-1', rule)).toEqual({ allowed: true, limit: 3, remaining: 2, retryAfterSeconds: 0 });
    expect(limiter.consume('client-1', rule)).toEqual({ allowed: true, limit: 3, remaining: 1, retryAfterSeconds: 0 });
    expect(limiter.consume('client-1', rule)).toEqual({ allowed: true, limit: 3, remaining: 0, retryAfterSeconds: 0 });

    const rejected = limiter.consume('client-1', rule);
    expect(rejected).toEqual({ allowed: false, limit: 3, remaining: 0, retryAfterSeconds: 1 });
  });

  it('refills tokens based on elapsed monotonic time and never exceeds capacity', () => {
    let now = 0;
    const limiter = new TokenBucketLimiter({ nowMs: () => now });
    const rule = { capacity: 5, refillRate: 2 }; // 2 tokens/sec

    // Drain 4 of 5 tokens -> 1 left
    for (let i = 0; i < 4; i++) limiter.consume('c1', rule);

    // Advance 500ms -> +1 token (total 2), consume 1 -> remaining 1
    now += 500;
    expect(limiter.consume('c1', rule)).toEqual({ allowed: true, limit: 5, remaining: 1, retryAfterSeconds: 0 });

    // Advance 60 seconds -> capped at capacity 5, consume 1 -> remaining 4
    now += 60_000;
    expect(limiter.consume('c1', rule)).toEqual({ allowed: true, limit: 5, remaining: 4, retryAfterSeconds: 0 });
  });

  it('calculates Retry-After accurately for fractional refill rates', () => {
    let now = 0;
    const limiter = new TokenBucketLimiter({ nowMs: () => now });
    const rule = { capacity: 1, refillRate: 0.5 }; // 1 token every 2 seconds

    expect(limiter.consume('c1', rule).allowed).toBe(true);
    // 0 tokens available; needs 1 token at 0.5/s => 2s
    expect(limiter.consume('c1', rule)).toEqual({ allowed: false, limit: 1, remaining: 0, retryAfterSeconds: 2 });

    // Advance 500ms => 0.25 tokens; needs 0.75 at 0.5/s => 1.5s => ceil => 2s
    now += 500;
    expect(limiter.consume('c1', rule).retryAfterSeconds).toBe(2);

    // Advance 1000ms => 0.75 tokens; needs 0.25 at 0.5/s => 0.5s => ceil => 1s
    now += 1000;
    expect(limiter.consume('c1', rule).retryAfterSeconds).toBe(1);
  });

  it('keeps independent buckets for different keys and evicts idle/overflow buckets', () => {
    let now = 0;
    const limiter = new TokenBucketLimiter({ nowMs: () => now, maxBuckets: 2, idleTtlMs: 1_000 });
    const rule = { capacity: 1, refillRate: 1 };

    expect(limiter.consume('a', rule).allowed).toBe(true);
    expect(limiter.consume('a', rule).allowed).toBe(false);
    expect(limiter.consume('b', rule).allowed).toBe(true);

    // Adding 'c' exceeds maxBuckets=2, evicting oldest ('a')
    expect(limiter.consume('c', rule).allowed).toBe(true);
    expect(limiter.size()).toBe(2);

    // Advance past idleTtlMs -> stale entries 'b' and 'c' are evicted on next consume
    now += 1_500;
    limiter.consume('d', rule);
    expect(limiter.size()).toBe(1);
  });

  it('derives bucket keys safely without trusting spoofed headers', () => {
    const spoofedIpCtx = makeContext({
      remoteAddress: '10.0.0.9',
      headers: { 'x-forwarded-for': '198.51.100.77', 'x-api-key': 'spoofed-key', 'x-tenant-id': 'spoofed-tenant' },
      routeId: 'users-api',
    });

    expect(buildRateLimitKey(spoofedIpCtx, 'ip', 'global')).toBe('global:ip:10.0.0.9');
    expect(buildRateLimitKey(spoofedIpCtx, 'apiKey', 'global')).toBe('global:ip:10.0.0.9');
    expect(buildRateLimitKey(spoofedIpCtx, 'tenant', 'global')).toBe('global:ip:10.0.0.9');
    expect(buildRateLimitKey(spoofedIpCtx, 'route', 'route:users-api')).toBe('route:users-api:route:users-api');

    const verifiedApiCtx = makeContext({
      remoteAddress: '10.0.0.9',
      routeId: 'orders-api',
      subject: 'client-1',
      scheme: 'apiKey',
    });
    verifiedApiCtx.identity = { subject: 'client-1', tenantId: 'tenant-alpha', scheme: 'apiKey', roles: [], scopes: [] };
    expect(buildRateLimitKey(verifiedApiCtx, 'apiKey', 'route:orders-api')).toBe('route:orders-api:apikey:client-1');
    expect(buildRateLimitKey(verifiedApiCtx, 'tenant', 'global')).toBe('global:tenant:tenant-alpha');
  });

  it('derives deterministic hashed Redis keys without exposing raw secrets', () => {
    const ctxA = makeContext({ headers: { 'x-api-key': 'secret-raw-token' }, routeId: 'orders-api', subject: 'sub-1', scheme: 'apiKey' });
    const ctxB = makeContext({ headers: { 'x-api-key': 'secret-raw-token' }, routeId: 'orders-api', subject: 'sub-1', scheme: 'apiKey' });

    const redisKeyA = buildRedisRateLimitKey(ctxA, 'apiKey', 'route:orders-api');
    const redisKeyB = buildRedisRateLimitKey(ctxB, 'apiKey', 'route:orders-api');
    expect(redisKeyA).toBe(redisKeyB);
    expect(redisKeyA.startsWith('rl:apiKey:')).toBe(true);
    expect(redisKeyA).not.toContain('secret-raw-token');
  });
});

describe('RedisTokenBucketLimiter', () => {
  function createAtomicSimRedis(getNowMs: () => number) {
    const buckets = new Map<string, { tokens: number; lastRefillMs: number; ttlMs: number }>();
    return {
      buckets,
      async eval(script: string, keys: string[] = [], args: Array<string | number> = []) {
        expect(script).toBe(TOKEN_BUCKET_LUA);
        const key = keys[0]!;
        const capacity = Number(args[0]);
        const refillRate = Number(args[1]);
        const ttlMs = Number(args[2]);
        const now = getNowMs();
        const prev = buckets.get(key);
        let tokens = prev
          ? Math.min(capacity, prev.tokens + (Math.max(0, now - prev.lastRefillMs) / 1000) * refillRate)
          : capacity;
        let allowed = 0;
        let remaining = 0;
        let retryAfterSec = 0;
        if (tokens >= 1) {
          allowed = 1;
          tokens -= 1;
          remaining = Math.floor(tokens);
        } else {
          retryAfterSec = Math.max(1, Math.ceil((1 - tokens) / refillRate));
        }
        buckets.set(key, { tokens, lastRefillMs: now, ttlMs });
        return [allowed, remaining, retryAfterSec];
      },
    };
  }

  it('shares atomic bucket consumption across two limiter instances and handles refill + Retry-After', async () => {
    let nowMs = 1_000;
    const sim = createAtomicSimRedis(() => nowMs);
    const limiterA = new RedisTokenBucketLimiter(sim);
    const limiterB = new RedisTokenBucketLimiter(sim);
    const rule = { capacity: 3, refillRate: 0.5 }; // 1 token per 2s

    expect(await limiterA.consume('rl:shared', rule)).toEqual({ allowed: true, limit: 3, remaining: 2, retryAfterSeconds: 0 });
    expect(await limiterB.consume('rl:shared', rule)).toEqual({ allowed: true, limit: 3, remaining: 1, retryAfterSeconds: 0 });
    expect(await limiterA.consume('rl:shared', rule)).toEqual({ allowed: true, limit: 3, remaining: 0, retryAfterSeconds: 0 });
    expect(await limiterB.consume('rl:shared', rule)).toEqual({ allowed: false, limit: 3, remaining: 0, retryAfterSeconds: 2 });

    // Advance clock 2s -> 1 token refilled cleanly across both limiters
    nowMs += 2_000;
    expect(await limiterB.consume('rl:shared', rule)).toEqual({ allowed: true, limit: 3, remaining: 0, retryAfterSeconds: 0 });
    expect(sim.buckets.get('rl:shared')?.ttlMs).toBeGreaterThanOrEqual(60_000);
  });

  it('prevents concurrent over-consumption and fails explicitly when Redis errors or times out', async () => {
    const sim = createAtomicSimRedis(() => 0);
    const limiterA = new RedisTokenBucketLimiter(sim);
    const limiterB = new RedisTokenBucketLimiter(sim);

    const results = await Promise.all([
      limiterA.consume('rl:conc', { capacity: 2, refillRate: 0.01 }),
      limiterB.consume('rl:conc', { capacity: 2, refillRate: 0.01 }),
      limiterA.consume('rl:conc', { capacity: 2, refillRate: 0.01 }),
      limiterB.consume('rl:conc', { capacity: 2, refillRate: 0.01 }),
    ]);
    expect(results.filter((r) => r.allowed)).toHaveLength(2);
    expect(results.filter((r) => !r.allowed)).toHaveLength(2);

    const broken = new RedisTokenBucketLimiter({
      async eval() {
        throw new ServiceUnavailableError('Redis client is unavailable');
      },
    });
    await expect(broken.consume('rl:x', { capacity: 5, refillRate: 1 })).rejects.toThrow(ServiceUnavailableError);

    const slow = new RedisTokenBucketLimiter({
      async eval() {
        return await new Promise(() => {});
      },
    });
    await expect(slow.consume('rl:y', { capacity: 5, refillRate: 1, redisTimeoutMs: 25 })).rejects.toThrow(/timed out/i);
  });
});
