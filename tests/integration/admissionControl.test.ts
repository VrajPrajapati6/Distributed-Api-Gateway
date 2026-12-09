import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sendJson, startLightweightService, type RunningService } from '../../services/shared/createServiceServer.js';
import { validateGatewayConfig } from '../../src/config/loader.js';
import { GatewayServer } from '../../src/core/server.js';

function startDelayableService(name: string, id: string): Promise<RunningService> {
  return startLightweightService({
    name,
    port: 0,
    routes: [
      {
        method: 'GET',
        pattern: '/work',
        handler: async ({ query, req, res }) => {
          const delayMs = Number(query.get('delayMs') ?? 0);
          if (delayMs > 0) {
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, delayMs);
              req.on('close', () => { clearTimeout(t); resolve(); });
            });
          }
          if (!req.destroyed && !res.writableEnded) {
            sendJson(res, 200, { service: name, instanceId: id });
          }
        },
      },
    ],
  });
}

describe('Admission Control & Section 2 Integration', () => {
  let svcA1: RunningService;
  let svcA2: RunningService;
  let svcB: RunningService;
  let deadUrl: string;

  beforeAll(async () => {
    [svcA1, svcA2, svcB] = await Promise.all([
      startDelayableService('alpha', 'A1'),
      startDelayableService('alpha', 'A2'),
      startDelayableService('beta', 'B1'),
    ]);
    const dead = await startDelayableService('dead', 'D1');
    deadUrl = dead.baseUrl;
    await dead.stop();
  });

  afterAll(async () => {
    await Promise.all([svcA1.stop(), svcA2.stop(), svcB.stop()]);
  });

  it('enforces gateway-wide capacity (503) while keeping /_gateway/health available and cleaning up on completion', async () => {
    const config = validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent', maxConcurrentRequests: 1, requestTimeoutMs: 2000 },
      services: {
        alpha: { name: 'alpha', instances: [{ id: 'A1', url: svcA1.baseUrl }] },
      },
      routes: [
        { id: 'alpha', pathPrefix: '/api/alpha', service: 'alpha', stripPrefix: '/api/alpha' },
      ],
    });

    const gateway = new GatewayServer({ config });
    const addr = await gateway.start();
    const base = `http://${addr.host}:${addr.port}`;

    try {
      const slow = fetch(`${base}/api/alpha/work?delayMs=120`);
      for (let i = 0; i < 20 && gateway.admissionController.getGatewayActive() === 0; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(gateway.admissionController.getGatewayActive()).toBe(1);

      const rejected = await fetch(`${base}/api/alpha/work`);
      expect(rejected.status).toBe(503);
      const err = (await rejected.json()) as { error: { code: string } };
      expect(err.error.code).toBe('SERVICE_UNAVAILABLE');

      // Health probe bypasses traffic admission
      expect((await fetch(`${base}/_gateway/health`)).status).toBe(200);

      expect((await slow).status).toBe(200);
      expect(gateway.admissionController.getGatewayActive()).toBe(0);
    } finally {
      await gateway.stop();
    }
  });

  it('enforces independent per-service limits, preserves rate/tenant/LB behavior, and releases on failures', async () => {
    const config = validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent', maxConcurrentRequests: 10, requestTimeoutMs: 250 },
      loadBalancing: 'round-robin',
      security: {
        apiKeys: [
          { key: 'key-t1', subject: 'u1', tenantId: 't1' },
          { key: 'key-t2', subject: 'u2', tenantId: 't2' },
        ],
      },
      tenants: {
        t1: { maxConcurrentRequests: 2, rateLimit: { enabled: true, capacity: 20, refillRate: 20, strategy: 'tenant' } },
        t2: { maxConcurrentRequests: 2, rateLimit: { enabled: true, capacity: 20, refillRate: 20, strategy: 'tenant' } },
      },
      services: {
        alpha: {
          name: 'alpha',
          maxConcurrentRequests: 1,
          instances: [
            { id: 'A1', url: svcA1.baseUrl },
            { id: 'A2', url: svcA2.baseUrl },
          ],
        },
        beta: {
          name: 'beta',
          maxConcurrentRequests: 2,
          instances: [{ id: 'B1', url: svcB.baseUrl }],
        },
        dead: {
          name: 'dead',
          maxConcurrentRequests: 2,
          instances: [{ id: 'D1', url: deadUrl }],
        },
      },
      routes: [
        {
          id: 'alpha-route',
          pathPrefix: '/api/alpha',
          service: 'alpha',
          stripPrefix: '/api/alpha',
          auth: { required: true, schemes: ['apiKey'] },
        },
        {
          id: 'beta-route',
          pathPrefix: '/api/beta',
          service: 'beta',
          stripPrefix: '/api/beta',
          auth: { required: true, schemes: ['apiKey'] },
        },
        {
          id: 'dead-route',
          pathPrefix: '/api/dead',
          service: 'dead',
          stripPrefix: '/api/dead',
        },
      ],
    });

    const gateway = new GatewayServer({ config });
    const addr = await gateway.start();
    const base = `http://${addr.host}:${addr.port}`;

    try {
      // 1. Hold 1 active request on alpha (limit 1) -> 2nd request to alpha gets 503 even from different tenant, while beta still gets 200
      const slowAlpha = fetch(`${base}/api/alpha/work?delayMs=120`, { headers: { 'X-API-Key': 'key-t1' } });
      for (let i = 0; i < 20 && gateway.admissionController.getServiceActive('alpha') === 0; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(gateway.admissionController.getServiceActive('alpha')).toBe(1);

      const rejectedAlpha = await fetch(`${base}/api/alpha/work`, { headers: { 'X-API-Key': 'key-t2' } });
      expect(rejectedAlpha.status).toBe(503);

      const okBeta = await fetch(`${base}/api/beta/work`, { headers: { 'X-API-Key': 'key-t2' } });
      expect(okBeta.status).toBe(200);

      const slowAlphaBody = (await (await slowAlpha).json()) as { instanceId: string };
      expect(slowAlphaBody.instanceId).toBe('A1');

      // Next request to alpha must go to A2 via Round Robin (rejected 503 did NOT advance Round Robin!)
      const nextAlpha = (await (await fetch(`${base}/api/alpha/work`, { headers: { 'X-API-Key': 'key-t1' } })).json()) as { instanceId: string };
      expect(nextAlpha.instanceId).toBe('A2');

      // 2. Capacity cleanup across 502 error, 504 timeout, and client disconnect
      expect((await fetch(`${base}/api/dead/work`)).status).toBe(502);
      expect((await fetch(`${base}/api/beta/work?delayMs=500`, { headers: { 'X-API-Key': 'key-t1' } })).status).toBe(504);
      await new Promise<void>((resolve) => {
        const req = http.get(`${base}/api/beta/work?delayMs=400`, { headers: { 'X-API-Key': 'key-t1' } });
        req.on('error', () => {});
        setTimeout(() => { req.destroy(); resolve(); }, 25);
      });
      await new Promise((r) => setTimeout(r, 50));

      expect(gateway.admissionController.getGatewayActive()).toBe(0);
      expect(gateway.admissionController.getServiceActive('alpha')).toBe(0);
      expect(gateway.admissionController.getServiceActive('beta')).toBe(0);
      expect(gateway.admissionController.getServiceActive('dead')).toBe(0);
      expect(gateway.tenantLimiter.getActiveCount('t1')).toBe(0);
      expect(gateway.tenantLimiter.getActiveCount('t2')).toBe(0);
    } finally {
      await gateway.stop();
    }
  });

  it('acquires service capacity only after routeStageMiddlewares and holds it until streamed body finishes', async () => {
    let seenServiceActiveInStage = -1;
    const streamSvc = await startLightweightService({
      name: 'stream-svc',
      port: 0,
      routes: [
        {
          method: 'GET',
          pattern: '/slow-stream',
          handler: async ({ res }) => {
            res.writeHead(200, { 'Content-Type': 'text/plain', 'Transfer-Encoding': 'chunked' });
            res.write('part-1\n');
            await new Promise((r) => setTimeout(r, 80));
            res.end('part-2\n');
          },
        },
      ],
    });

    const config = validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent', maxConcurrentRequests: 5 },
      services: {
        'stream-svc': { name: 'stream-svc', maxConcurrentRequests: 1, instances: [{ id: 's1', url: streamSvc.baseUrl }] },
      },
      routes: [{ id: 'stream', pathPrefix: '/api/slow-stream', service: 'stream-svc', stripPrefix: '/api' }],
    });

    const gateway = new GatewayServer({
      config,
      routeStageMiddlewares: [
        {
          name: 'preProxyGate',
          async handle(ctx, next) {
            seenServiceActiveInStage = gateway.admissionController.getServiceActive('stream-svc');
            if (ctx.req.headers['x-reject-stage'] === '1') {
              ctx.res.writeHead(403, { 'Content-Type': 'application/json' });
              ctx.res.end(JSON.stringify({ blocked: true }));
              return;
            }
            await next();
          },
        },
      ],
    });

    const addr = await gateway.start();
    const url = `http://${addr.host}:${addr.port}/api/slow-stream`;

    try {
      // Pre-proxy rejection must not acquire service admission capacity
      const rejected = await fetch(url, { headers: { 'x-reject-stage': '1' } });
      expect(rejected.status).toBe(403);
      expect(seenServiceActiveInStage).toBe(0);

      // During streamed body (headers already flushed, body delayed), serviceActive and activeConnections stay 1
      const streamRes = await fetch(url);
      expect(streamRes.status).toBe(200);
      expect(seenServiceActiveInStage).toBe(0);
      expect(gateway.admissionController.getServiceActive('stream-svc')).toBe(1);
      expect(gateway.registry.getService('stream-svc')!.instances[0]!.activeConnections).toBe(1);

      expect(await streamRes.text()).toBe('part-1\npart-2\n');
      expect(gateway.admissionController.getServiceActive('stream-svc')).toBe(0);
      expect(gateway.registry.getService('stream-svc')!.instances[0]!.activeConnections).toBe(0);
    } finally {
      await gateway.stop();
      await streamSvc.stop();
    }
  });
});
