import http from 'node:http';
import { describe, expect, it } from 'vitest';
import { createRequestContext } from '../../src/core/context.js';
import { buildRateLimitKey, TokenBucketLimiter } from '../../src/traffic/tokenBucket.js';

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
});
