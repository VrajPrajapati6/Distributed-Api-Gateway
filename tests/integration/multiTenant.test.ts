import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sendJson, startLightweightService, type RunningService } from '../../services/shared/createServiceServer.js';
import { validateGatewayConfig } from '../../src/config/loader.js';
import { GatewayServer } from '../../src/core/server.js';
import { signJwt } from '../../src/security/auth.js';

describe('Multi-Tenant Isolation Integration', () => {
  const jwtSecret = 'tenant-test-secret';
  let backend: RunningService;
  let deadUrl: string;

  beforeAll(async () => {
    backend = await startLightweightService({
      name: 'tenant-backend',
      port: 0,
      routes: [
        {
          method: 'GET',
          pattern: '/work',
          handler: async ({ query, headers, req, res }) => {
            const delayMs = Number(query.get('delayMs') ?? 0);
            if (delayMs > 0) {
              await new Promise<void>((r) => {
                const t = setTimeout(r, delayMs);
                req.on('close', () => { clearTimeout(t); r(); });
              });
            }
            if (!req.destroyed && !res.writableEnded) {
              sendJson(res, 200, { ok: true, forwardedTenant: headers['x-tenant-id'] });
            }
          },
        },
      ],
    });

    const tempDead = await startLightweightService({ name: 'dead', port: 0, routes: [] });
    deadUrl = tempDead.baseUrl;
    await tempDead.stop();
  });

  afterAll(async () => {
    await backend.stop();
  });

  it('uses verified tenantId (ignoring spoofed headers) and isolates per-tenant rate limits', async () => {
    const config = validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent' },
      security: {
        jwt: { secret: jwtSecret },
        apiKeys: [
          { key: 'key-a', subject: 'user-a', tenantId: 'tenant-a' },
          { key: 'key-b', subject: 'user-b', tenantId: 'tenant-b' },
        ],
      },
      rateLimit: { enabled: true, capacity: 10, refillRate: 1, strategy: 'tenant' },
      tenants: {
        'tenant-a': { rateLimit: { enabled: true, capacity: 1, refillRate: 0.1, strategy: 'tenant' } },
        'tenant-b': { rateLimit: { enabled: true, capacity: 3, refillRate: 1, strategy: 'tenant' } },
      },
      services: {
        work: { name: 'work', instances: [{ id: 'w1', url: backend.baseUrl }] },
      },
      routes: [
        {
          id: 'work-route',
          pathPrefix: '/api/work',
          service: 'work',
          stripPrefix: '/api',
          auth: { required: true, requireTenant: true, schemes: ['jwt', 'apiKey'] },
        },
      ],
    });

    const gateway = new GatewayServer({ config });
    const addr = await gateway.start();
    const url = `http://${addr.host}:${addr.port}/api/work`;

    try {
      // Spoofed X-Tenant-Id header must be overwritten with verified tenant-a
      const resA1 = await fetch(url, { headers: { 'X-API-Key': 'key-a', 'X-Tenant-Id': 'tenant-evil' } });
      expect(resA1.status).toBe(200);
      expect(((await resA1.json()) as { forwardedTenant: string }).forwardedTenant).toBe('tenant-a');

      // Tenant A is now rate-limited (429), while Tenant B (JWT) succeeds with its own bucket
      const resA2 = await fetch(url, { headers: { 'X-API-Key': 'key-a' } });
      expect(resA2.status).toBe(429);

      const jwtB = signJwt({ sub: 'user-b', tenantId: 'tenant-b', exp: Math.floor(Date.now() / 1000) + 60 }, jwtSecret);
      const resB1 = await fetch(url, { headers: { Authorization: `Bearer ${jwtB}` } });
      expect(resB1.status).toBe(200);
      expect(((await resB1.json()) as { forwardedTenant: string }).forwardedTenant).toBe('tenant-b');
    } finally {
      await gateway.stop();
    }
  });

  it('enforces per-tenant concurrency limits without blocking other tenants and cleans up on errors/timeouts/disconnects', async () => {
    const config = validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent', requestTimeoutMs: 250 },
      security: {
        apiKeys: [
          { key: 'key-a', subject: 'user-a', tenantId: 'tenant-a' },
          { key: 'key-b', subject: 'user-b', tenantId: 'tenant-b' },
        ],
      },
      tenants: {
        'tenant-a': { maxConcurrentRequests: 1 },
        'tenant-b': { maxConcurrentRequests: 2 },
      },
      services: {
        work: { name: 'work', instances: [{ id: 'w1', url: backend.baseUrl }] },
        dead: { name: 'dead', instances: [{ id: 'd1', url: deadUrl }] },
      },
      routes: [
        {
          id: 'work-route',
          pathPrefix: '/api/work',
          service: 'work',
          stripPrefix: '/api',
          auth: { required: true, schemes: ['apiKey'] },
        },
        {
          id: 'dead-route',
          pathPrefix: '/api/dead',
          service: 'dead',
          stripPrefix: '/api',
          auth: { required: true, schemes: ['apiKey'] },
        },
      ],
    });

    const gateway = new GatewayServer({ config });
    const addr = await gateway.start();
    const base = `http://${addr.host}:${addr.port}`;

    try {
      // 1. Hold 1 slow request for tenant-a -> 2nd concurrent request for tenant-a gets 429, tenant-b still gets 200
      const slowA = fetch(`${base}/api/work?delayMs=120`, { headers: { 'X-API-Key': 'key-a' } });
      for (let i = 0; i < 20 && gateway.tenantLimiter.getActiveCount('tenant-a') === 0; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(gateway.tenantLimiter.getActiveCount('tenant-a')).toBe(1);

      const excessA = await fetch(`${base}/api/work`, { headers: { 'X-API-Key': 'key-a' } });
      expect(excessA.status).toBe(429);

      const okB = await fetch(`${base}/api/work`, { headers: { 'X-API-Key': 'key-b' } });
      expect(okB.status).toBe(200);

      expect((await slowA).status).toBe(200);
      expect(gateway.tenantLimiter.getActiveCount('tenant-a')).toBe(0);

      // 2. Upstream 502 error cleans up tenant count
      expect((await fetch(`${base}/api/dead/x`, { headers: { 'X-API-Key': 'key-a' } })).status).toBe(502);
      expect(gateway.tenantLimiter.getActiveCount('tenant-a')).toBe(0);

      // 3. Gateway 504 timeout cleans up tenant count
      expect((await fetch(`${base}/api/work?delayMs=500`, { headers: { 'X-API-Key': 'key-a' } })).status).toBe(504);
      expect(gateway.tenantLimiter.getActiveCount('tenant-a')).toBe(0);

      // 4. Client disconnect mid-flight cleans up tenant count
      await new Promise<void>((resolve) => {
        const req = http.get(`${base}/api/work?delayMs=300`, { headers: { 'X-API-Key': 'key-a' } });
        req.on('error', () => {});
        setTimeout(() => { req.destroy(); resolve(); }, 25);
      });
      await new Promise((r) => setTimeout(r, 50));
      expect(gateway.tenantLimiter.getActiveCount('tenant-a')).toBe(0);
    } finally {
      await gateway.stop();
    }
  });
});
