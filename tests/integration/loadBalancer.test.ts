import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sendJson, startLightweightService, type RunningService } from '../../services/shared/createServiceServer.js';
import { validateGatewayConfig } from '../../src/config/loader.js';
import { GatewayServer } from '../../src/core/server.js';

function startIdentifiedInstance(instanceId: string): Promise<RunningService> {
  return startLightweightService({
    name: `backend-${instanceId}`,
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
            sendJson(res, 200, { instanceId });
          }
        },
      },
      {
        method: 'GET',
        pattern: '/broken-stream',
        handler: ({ res }) => {
          res.writeHead(200, { 'Content-Type': 'text/plain', 'Transfer-Encoding': 'chunked' });
          res.write('partial');
          // Destroy socket mid-stream without res.end() to trigger proxy stream error.
          res.socket?.destroy();
        },
      },
    ],
  });
}

describe('Load Balancing Engine Integration', () => {
  let svcA: RunningService;
  let svcB: RunningService;
  let svcC: RunningService;

  beforeAll(async () => {
    [svcA, svcB, svcC] = await Promise.all([
      startIdentifiedInstance('A'),
      startIdentifiedInstance('B'),
      startIdentifiedInstance('C'),
    ]);
  });

  afterAll(async () => {
    await Promise.all([svcA.stop(), svcB.stop(), svcC.stop()]);
  });

  it('distributes requests with Round Robin, skips unhealthy instances, and returns 503 when none healthy', async () => {
    const config = validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent' },
      loadBalancing: 'round-robin',
      services: {
        workers: {
          name: 'workers',
          instances: [
            { id: 'A', url: svcA.baseUrl },
            { id: 'B', url: svcB.baseUrl },
            { id: 'C', url: svcC.baseUrl },
          ],
        },
      },
      routes: [{ id: 'work', pathPrefix: '/api/work', service: 'workers', stripPrefix: '/api' }],
    });

    const gateway = new GatewayServer({ config });
    const addr = await gateway.start();
    const url = `http://${addr.host}:${addr.port}/api/work`;

    try {
      const ids: string[] = [];
      for (let i = 0; i < 6; i++) {
        const body = (await (await fetch(url)).json()) as { instanceId: string };
        ids.push(body.instanceId);
      }
      expect(ids).toEqual(['A', 'B', 'C', 'A', 'B', 'C']);

      // Mark B unhealthy -> skips B
      gateway.registry.setInstanceHealth('workers', 'B', false);
      const afterFail: string[] = [];
      for (let i = 0; i < 4; i++) {
        const body = (await (await fetch(url)).json()) as { instanceId: string };
        afterFail.push(body.instanceId);
      }
      expect(afterFail).toEqual(['A', 'C', 'A', 'C']);

      // Mark all unhealthy -> 503 Service Unavailable
      gateway.registry.setInstanceHealth('workers', 'A', false);
      gateway.registry.setInstanceHealth('workers', 'C', false);
      expect((await fetch(url)).status).toBe(503);
    } finally {
      await gateway.stop();
    }
  });

  it('routes concurrent requests with Least Connections and switches strategies via reloadConfig', async () => {
    const config = validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent', requestTimeoutMs: 5000 },
      loadBalancing: 'least-connections',
      rateLimit: { enabled: true, capacity: 50, refillRate: 50, strategy: 'ip' },
      services: {
        workers: {
          name: 'workers',
          instances: [
            { id: 'A', url: svcA.baseUrl },
            { id: 'B', url: svcB.baseUrl },
            { id: 'C', url: svcC.baseUrl },
          ],
        },
      },
      routes: [{ id: 'work', pathPrefix: '/api/work', service: 'workers', stripPrefix: '/api' }],
    });

    const gateway = new GatewayServer({ config });
    const addr = await gateway.start();
    const base = `http://${addr.host}:${addr.port}`;

    const slowA = fetch(`${base}/api/work?delayMs=350`);
    try {
      // Wait reliably until A has accepted slowA before sending quick requests to B & C.
      const instances = gateway.registry.getService('workers')!.instances;
      await vi.waitFor(() => {
        expect(instances[0]!.activeConnections).toBe(1);
      }, { timeout: 1_000, interval: 10 });

      const [r2, r3] = await Promise.all([
        fetch(`${base}/api/work?delayMs=40`),
        fetch(`${base}/api/work?delayMs=40`),
      ]);
      const [b2, b3] = (await Promise.all([r2.json(), r3.json()])) as Array<{ instanceId: string }>;
      expect([b2.instanceId, b3.instanceId].sort()).toEqual(['B', 'C']);
      expect(r2.headers.get('ratelimit-limit')).toBe('50');

      expect((await slowA).status).toBe(200);
      for (const inst of instances) expect(inst.activeConnections).toBe(0);

      // Switch strategy dynamically via reloadConfig to round-robin
      gateway.reloadConfig({ ...gateway.config, loadBalancing: 'round-robin' });
      const rrIds = [];
      for (let i = 0; i < 3; i++) {
        rrIds.push(((await (await fetch(`${base}/api/work`)).json()) as { instanceId: string }).instanceId);
      }
      expect(rrIds).toEqual(['A', 'B', 'C']);
    } finally {
      await Promise.allSettled([slowA]);
      await gateway.stop();
    }
  });

  it('releases activeConnections cleanly on 502 failure, 504 timeout, client disconnect, and mid-stream error', async () => {
    const tempDead = await startIdentifiedInstance('DEAD');
    const deadUrl = tempDead.baseUrl;
    await tempDead.stop(); // Closed port -> immediate ECONNREFUSED (502)

    const config = validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent', requestTimeoutMs: 120 },
      loadBalancing: 'least-connections',
      services: {
        flaky: {
          name: 'flaky',
          instances: [{ id: 'A', url: svcA.baseUrl }],
        },
        dead: {
          name: 'dead',
          instances: [{ id: 'D', url: deadUrl }],
        },
      },
      routes: [
        { id: 'flaky-work', pathPrefix: '/api/work', service: 'flaky', stripPrefix: '/api' },
        { id: 'flaky-stream', pathPrefix: '/api/broken-stream', service: 'flaky', stripPrefix: '/api' },
        { id: 'dead-work', pathPrefix: '/api/dead', service: 'dead', stripPrefix: '/api' },
      ],
    });

    const gateway = new GatewayServer({ config });
    const addr = await gateway.start();
    const base = `http://${addr.host}:${addr.port}`;

    try {
      // 1. Upstream 502
      expect((await fetch(`${base}/api/dead/work`)).status).toBe(502);
      expect(gateway.registry.getService('dead')!.instances[0]!.activeConnections).toBe(0);

      // 2. Gateway 504 timeout
      expect((await fetch(`${base}/api/work?delayMs=400`)).status).toBe(504);
      expect(gateway.registry.getService('flaky')!.instances[0]!.activeConnections).toBe(0);

      // 3. Client disconnect mid-flight
      await new Promise<void>((resolve) => {
        const req = http.get(`${base}/api/work?delayMs=300`);
        req.on('error', () => {});
        setTimeout(() => { req.destroy(); resolve(); }, 30);
      });
      await new Promise((r) => setTimeout(r, 50));
      expect(gateway.registry.getService('flaky')!.instances[0]!.activeConnections).toBe(0);

      // 4. Mid-stream backend termination
      try {
        const brokenRes = await fetch(`${base}/api/broken-stream`);
        await brokenRes.text();
      } catch {
        // Expected stream termination error on client
      }
      await new Promise((r) => setTimeout(r, 30));
      expect(gateway.registry.getService('flaky')!.instances[0]!.activeConnections).toBe(0);
    } finally {
      await gateway.stop();
    }
  });
});
