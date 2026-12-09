import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startLightweightService, sendJson, type RunningService } from '../../services/shared/createServiceServer.js';
import { validateGatewayConfig } from '../../src/config/loader.js';
import { GatewayServer } from '../../src/core/server.js';
import { TokenBucketLimiter } from '../../src/traffic/tokenBucket.js';

describe('Token Bucket Rate Limiting Integration', () => {
  let backendCalls = 0;
  let backend: RunningService;

  beforeAll(async () => {
    backend = await startLightweightService({
      name: 'counted-service',
      port: 0,
      routes: [
        {
          method: 'GET',
          pattern: /.*/,
          handler: ({ pathname, res }) => {
            backendCalls++;
            sendJson(res, 200, { ok: true, path: pathname, backendCalls });
          },
        },
      ],
    });
  });

  afterAll(async () => {
    await backend.stop();
  });

  it('enforces limits, emits RateLimit-* and Retry-After headers, refills, and blocks backend hits on 429', async () => {
    backendCalls = 0;
    let fakeNow = 10_000;
    const limiter = new TokenBucketLimiter({ nowMs: () => fakeNow });

    const config = validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent' },
      rateLimit: { enabled: true, capacity: 2, refillRate: 1, strategy: 'ip' },
      services: {
        counted: { name: 'counted', instances: [{ id: 'c1', url: backend.baseUrl }] },
      },
      routes: [
        { id: 'public-route', pathPrefix: '/api/items', service: 'counted', stripPrefix: '/api' },
      ],
    });

    const gateway = new GatewayServer({ config, rateLimiter: limiter });
    const addr = await gateway.start();
    const url = `http://${addr.host}:${addr.port}/api/items`;

    try {
      const r1 = await fetch(url);
      expect(r1.status).toBe(200);
      expect(r1.headers.get('ratelimit-limit')).toBe('2');
      expect(r1.headers.get('ratelimit-remaining')).toBe('1');

      const r2 = await fetch(url);
      expect(r2.status).toBe(200);
      expect(r2.headers.get('ratelimit-remaining')).toBe('0');

      const r3 = await fetch(url);
      expect(r3.status).toBe(429);
      expect(r3.headers.get('ratelimit-limit')).toBe('2');
      expect(r3.headers.get('ratelimit-remaining')).toBe('0');
      expect(r3.headers.get('retry-after')).toBe('1');
      const errBody = (await r3.json()) as { error: { code: string } };
      expect(errBody.error.code).toBe('RATE_LIMIT_EXCEEDED');

      // Rejected request must never reach the backend.
      expect(backendCalls).toBe(2);

      // Advance monotonic clock by 1 second -> 1 token refilled.
      fakeNow += 1_000;
      const r4 = await fetch(url);
      expect(r4.status).toBe(200);
      expect(backendCalls).toBe(3);
    } finally {
      await gateway.stop();
    }
  });

  it('isolates per-API-Key clients and enforces independent per-route limits', async () => {
    backendCalls = 0;
    let fakeNow = 0;
    const limiter = new TokenBucketLimiter({ nowMs: () => fakeNow });

    const config = validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent' },
      security: {
        apiKeys: [
          { key: 'key-alice', subject: 'alice', roles: ['user'] },
          { key: 'key-bob', subject: 'bob', roles: ['user'] },
        ],
      },
      services: {
        counted: { name: 'counted', instances: [{ id: 'c1', url: backend.baseUrl }] },
      },
      routes: [
        {
          id: 'orders-per-key',
          pathPrefix: '/api/orders',
          service: 'counted',
          stripPrefix: '/api',
          auth: { required: true, schemes: ['apiKey'] },
          rateLimit: { enabled: true, capacity: 1, refillRate: 1, strategy: 'apiKey' },
        },
        {
          id: 'reports-per-route',
          pathPrefix: '/api/reports',
          service: 'counted',
          stripPrefix: '/api',
          rateLimit: { enabled: true, capacity: 1, refillRate: 1, strategy: 'route' },
        },
      ],
    });

    const gateway = new GatewayServer({ config, rateLimiter: limiter });
    const addr = await gateway.start();
    const base = `http://${addr.host}:${addr.port}`;

    try {
      // Alice uses her 1 token on /api/orders; Alice's 2nd request is 429, while Bob still has his own bucket.
      expect((await fetch(`${base}/api/orders`, { headers: { 'X-API-Key': 'key-alice' } })).status).toBe(200);
      expect((await fetch(`${base}/api/orders`, { headers: { 'X-API-Key': 'key-alice' } })).status).toBe(429);
      expect((await fetch(`${base}/api/orders`, { headers: { 'X-API-Key': 'key-bob' } })).status).toBe(200);

      // Route-scoped bucket shares 1 token across all requests to /api/reports without affecting /api/orders.
      expect((await fetch(`${base}/api/reports`)).status).toBe(200);
      expect((await fetch(`${base}/api/reports`)).status).toBe(429);
    } finally {
      await gateway.stop();
    }
  });

  it('does not restrict traffic when rate limiting is disabled', async () => {
    backendCalls = 0;
    const config = validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent' },
      rateLimit: { enabled: false, capacity: 1, refillRate: 1, strategy: 'ip' },
      services: {
        counted: { name: 'counted', instances: [{ id: 'c1', url: backend.baseUrl }] },
      },
      routes: [
        { id: 'items', pathPrefix: '/api/items', service: 'counted', stripPrefix: '/api' },
      ],
    });

    const gateway = new GatewayServer({ config });
    const addr = await gateway.start();

    try {
      for (let i = 0; i < 4; i++) {
        const res = await fetch(`http://${addr.host}:${addr.port}/api/items`);
        expect(res.status).toBe(200);
        expect(res.headers.get('ratelimit-limit')).toBeNull();
      }
      expect(backendCalls).toBe(4);
    } finally {
      await gateway.stop();
    }
  });
});
