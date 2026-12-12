import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateGatewayConfig } from '../../src/config/loader.js';
import { GatewayServer } from '../../src/core/server.js';

describe('Active Health Checks & EWMA Latency Routing Integration', () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
    servers.length = 0;
  });

  async function startTestBackend(opts: { id: string; delayMs?: number; isHealthy?: () => boolean }): Promise<string> {
    const server = http.createServer((req, res) => {
      if (req.url === '/health') {
        const ok = opts.isHealthy ? opts.isHealthy() : true;
        res.writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok }));
        return;
      }
      const respond = () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: opts.id }));
      };
      if (opts.delayMs) setTimeout(respond, opts.delayMs);
      else respond();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    return `http://127.0.0.1:${addr.port}`;
  }

  it('routes around unhealthy instances and restores them automatically after recovery', async () => {
    let bHealthy = true;
    const urlA = await startTestBackend({ id: 'A' });
    const urlB = await startTestBackend({ id: 'B', isHealthy: () => bHealthy });

    const config = validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent' },
      loadBalancing: 'round-robin',
      healthCheck: {
        enabled: true,
        path: '/health',
        intervalMs: 40,
        timeoutMs: 100,
        failureThreshold: 2,
        recoveryThreshold: 2,
      },
      services: {
        api: {
          name: 'api',
          instances: [
            { id: 'A', url: urlA },
            { id: 'B', url: urlB },
          ],
        },
      },
      routes: [{ id: 'work', pathPrefix: '/api/work', service: 'api', stripPrefix: '/api' }],
    });

    const gateway = new GatewayServer({ config });
    const addr = await gateway.start();
    const url = `http://${addr.host}:${addr.port}/api/work`;

    try {
      // Flip B unhealthy -> wait for 2+ health-check intervals -> all traffic routes to A
      bHealthy = false;
      await vi.waitFor(() => {
        expect(gateway.registry.getService('api')!.instances[1]!.healthy).toBe(false);
      }, { timeout: 1_000, interval: 15 });
      for (let i = 0; i < 4; i++) {
        const body = (await (await fetch(url)).json()) as { id: string };
        expect(body.id).toBe('A');
      }

      // Restore B -> wait for 2+ recovery checks -> traffic resumes to both A and B
      bHealthy = true;
      await vi.waitFor(() => {
        expect(gateway.registry.getService('api')!.instances[1]!.healthy).toBe(true);
      }, { timeout: 1_000, interval: 15 });
      const ids = new Set<string>();
      for (let i = 0; i < 4; i++) {
        ids.add(((await (await fetch(url)).json()) as { id: string }).id);
      }
      expect(ids).toEqual(new Set(['A', 'B']));
    } finally {
      await gateway.stop();
    }
  });

  it('stops background health-check probes cleanly when GatewayServer shuts down', async () => {
    let probeCount = 0;
    const server = http.createServer((_req, res) => {
      probeCount += 1;
      res.writeHead(200);
      res.end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };

    const config = validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent' },
      healthCheck: { enabled: true, path: '/health', intervalMs: 25, timeoutMs: 50, failureThreshold: 2, recoveryThreshold: 1 },
      services: { api: { name: 'api', instances: [{ id: 'A', url: `http://127.0.0.1:${addr.port}` }] } },
      routes: [{ id: 'work', pathPrefix: '/api/work', service: 'api', stripPrefix: '/api' }],
    });

    const gateway = new GatewayServer({ config });
    await gateway.start();
    await new Promise((r) => setTimeout(r, 80));
    expect(probeCount).toBeGreaterThan(0);

    await gateway.stop();
    const countAtStop = probeCount;
    await new Promise((r) => setTimeout(r, 90));
    expect(probeCount).toBe(countAtStop);
  });

  it('measures real upstream latency via EWMA and breaks Least Connections ties toward the faster instance', async () => {
    const slowUrl = await startTestBackend({ id: 'slow', delayMs: 90 });
    const fastUrl = await startTestBackend({ id: 'fast', delayMs: 2 });

    const config = validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent' },
      loadBalancing: 'least-connections',
      ewmaAlpha: 0.5,
      services: {
        api: {
          name: 'api',
          instances: [
            { id: 'slow', url: slowUrl },
            { id: 'fast', url: fastUrl },
          ],
        },
      },
      routes: [{ id: 'work', pathPrefix: '/api/work', service: 'api', stripPrefix: '/api' }],
    });

    const gateway = new GatewayServer({ config });
    const addr = await gateway.start();
    const url = `http://${addr.host}:${addr.port}/api/work`;

    try {
      // Sequential warm-up: 1st hits slow (unmeasured=0), 2nd hits fast (unmeasured=0 < slow EWMA).
      const r1 = (await (await fetch(url)).json()) as { id: string };
      const r2 = (await (await fetch(url)).json()) as { id: string };
      expect([r1.id, r2.id]).toEqual(['slow', 'fast']);

      const [slowInst, fastInst] = gateway.registry.getService('api')!.instances;
      expect(slowInst!.ewmaLatencyMs).toBeGreaterThan(50);
      expect(fastInst!.ewmaLatencyMs).toBeLessThan(slowInst!.ewmaLatencyMs!);

      // With activeConnections tied at 0, subsequent sequential requests prefer the lower-EWMA fast instance.
      for (let i = 0; i < 4; i++) {
        const body = (await (await fetch(url)).json()) as { id: string };
        expect(body.id).toBe('fast');
      }
    } finally {
      await gateway.stop();
    }
  });

  it('marks instance unhealthy when /health probe exceeds timeoutMs', async () => {
    const server = http.createServer((_req, res) => {
      // Never respond within the 40ms probe timeout
      setTimeout(() => { if (!res.writableEnded) res.end(); }, 200).unref?.();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };

    const config = validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent' },
      healthCheck: { enabled: true, path: '/health', intervalMs: 50, timeoutMs: 40, failureThreshold: 1, recoveryThreshold: 1 },
      services: { api: { name: 'api', instances: [{ id: 'hanging', url: `http://127.0.0.1:${addr.port}` }] } },
      routes: [{ id: 'work', pathPrefix: '/api/work', service: 'api', stripPrefix: '/api' }],
    });

    const gateway = new GatewayServer({ config });
    await gateway.healthChecker.runCheckCycle();
    expect(gateway.registry.getService('api')!.instances[0]!.healthy).toBe(false);
    gateway.healthChecker.stop();
  });
});
