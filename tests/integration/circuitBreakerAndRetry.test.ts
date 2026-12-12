import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { sendJson, startLightweightService, type RunningService } from '../../services/shared/createServiceServer.js';
import { validateGatewayConfig } from '../../src/config/loader.js';
import { GatewayServer } from '../../src/core/server.js';

describe('Circuit Breaker & Retry Mechanism Integration', () => {
  const stoppers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (stoppers.length > 0) {
      await stoppers.pop()!();
    }
  });

  async function startConfigurableBackend(opts: {
    id: string;
    onRequest: (req: http.IncomingMessage, res: http.ServerResponse) => void;
  }): Promise<RunningService> {
    const svc = await startLightweightService({
      name: `svc-${opts.id}`,
      port: 0,
      routes: [
        {
          method: '*',
          pattern: /.*/,
          handler: ({ req, res }) => opts.onRequest(req, res),
        },
      ],
    });
    stoppers.push(() => svc.stop());
    return svc;
  }

  it('trips open circuit on 5xx failures, isolates failing instance, ignores health check recovery, and recovers via HALF_OPEN', async () => {
    let aStatus = 500;
    let aCalls = 0;
    let bCalls = 0;

    const svcA = await startConfigurableBackend({
      id: 'A',
      onRequest: (_req, res) => {
        aCalls += 1;
        sendJson(res, aStatus, { instance: 'A', status: aStatus });
      },
    });
    const svcB = await startConfigurableBackend({
      id: 'B',
      onRequest: (_req, res) => {
        bCalls += 1;
        sendJson(res, 200, { instance: 'B' });
      },
    });

    const config = validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent', maxConcurrentRequests: 10 },
      loadBalancing: 'round-robin',
      healthCheck: { enabled: true, path: '/health', intervalMs: 30, timeoutMs: 100, failureThreshold: 3, recoveryThreshold: 1 },
      circuitBreaker: { enabled: true, failureThreshold: 2, cooldownMs: 300, halfOpenMaxProbes: 1 },
      retry: { enabled: false },
      services: {
        api: {
          name: 'api',
          maxConcurrentRequests: 5,
          instances: [
            { id: 'A', url: svcA.baseUrl },
            { id: 'B', url: svcB.baseUrl },
          ],
        },
      },
      routes: [{ id: 'work', pathPrefix: '/api/work', service: 'api', stripPrefix: '/api' }],
    });

    const gateway = new GatewayServer({ config });
    stoppers.push(() => gateway.stop());
    const addr = await gateway.start();
    const url = `http://${addr.host}:${addr.port}/api/work`;

    const [instA, instB] = gateway.registry.getService('api')!.instances;

    // 4xx client errors do NOT trip circuit breaker
    aStatus = 404;
    expect((await fetch(url)).status).toBe(404); // A
    expect((await fetch(url)).status).toBe(200); // B
    expect(gateway.circuitBreaker.getState(instA!)).toBe('CLOSED');

    // 2 consecutive 500 responses on A trip A OPEN
    aStatus = 500;
    expect((await fetch(url)).status).toBe(500); // A fail #1
    expect((await fetch(url)).status).toBe(200); // B
    expect((await fetch(url)).status).toBe(500); // A fail #2 -> trips OPEN
    expect(gateway.circuitBreaker.getState(instA!)).toBe('OPEN');

    // Wait > 2 health-check cycles (A's /health returns 200): circuit MUST remain OPEN (health checks do not close circuit)
    await new Promise((r) => setTimeout(r, 80));
    expect(gateway.circuitBreaker.getState(instA!)).toBe('OPEN');

    const aCallsWhileOpen = aCalls;
    for (let i = 0; i < 3; i++) {
      const res = await fetch(url);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { instance: string }).instance).toBe('B');
    }
    expect(aCalls).toBe(aCallsWhileOpen); // A received 0 customer requests while OPEN
    expect(bCalls).toBeGreaterThanOrEqual(5);

    // Recover A after cooldown -> HALF_OPEN probe closes circuit
    aStatus = 200;
    await new Promise((r) => setTimeout(r, 260)); // total > 300ms cooldown
    const ids = new Set<string>();
    for (let i = 0; i < 3; i++) {
      const body = (await (await fetch(url)).json()) as { instance: string };
      ids.add(body.instance);
    }
    expect(ids).toEqual(new Set(['A', 'B']));
    expect(gateway.circuitBreaker.getState(instA!)).toBe('CLOSED');
    expect(gateway.circuitBreaker.getState(instB!)).toBe('CLOSED');
    expect(instA!.activeConnections).toBe(0);
    expect(instB!.activeConnections).toBe(0);
  });

  it('retries transient 503/connection failures on safe GET without extra tenant/gateway accounting, and never retries POST or 4xx', async () => {
    let aCalls = 0;
    let bCalls = 0;

    const svcA = await startConfigurableBackend({
      id: 'A',
      onRequest: (_req, res) => {
        aCalls += 1;
        sendJson(res, 503, { instance: 'A', error: 'OVERLOADED' });
      },
    });
    const svcB = await startConfigurableBackend({
      id: 'B',
      onRequest: (req, res) => {
        bCalls += 1;
        if (req.url === '/client-err') {
          sendJson(res, 400, { instance: 'B', error: 'BAD_INPUT' });
          return;
        }
        sendJson(res, 200, { instance: 'B', method: req.method });
      },
    });

    const config = validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent', maxConcurrentRequests: 5 },
      loadBalancing: 'round-robin',
      security: {
        apiKeys: [{ key: 'k1', subject: 'u1', tenantId: 't1' }],
      },
      tenants: {
        t1: {
          maxConcurrentRequests: 1,
          rateLimit: { enabled: true, capacity: 3, refillRate: 0.01, strategy: 'tenant' },
        },
      },
      circuitBreaker: { enabled: true, failureThreshold: 2, cooldownMs: 5000, halfOpenMaxProbes: 1 },
      retry: { enabled: true, maxRetries: 1, baseDelayMs: 10, maxDelayMs: 20 },
      services: {
        api: {
          name: 'api',
          maxConcurrentRequests: 1,
          instances: [
            { id: 'A', url: svcA.baseUrl },
            { id: 'B', url: svcB.baseUrl },
          ],
        },
      },
      routes: [
        {
          id: 'api',
          pathPrefix: '/api',
          service: 'api',
          stripPrefix: '/api',
          auth: { required: true, schemes: ['apiKey'] },
        },
      ],
    });

    const gateway = new GatewayServer({ config });
    stoppers.push(() => gateway.stop());
    const addr = await gateway.start();
    const base = `http://${addr.host}:${addr.port}`;

    // 1. GET /api/ok hits A (503) -> retries onto B (200). Consumes ONLY 1 tenant rate-limit token!
    const r1 = await fetch(`${base}/api/ok`, { headers: { 'X-API-Key': 'k1' } });
    expect(r1.status).toBe(200);
    expect(r1.headers.get('ratelimit-remaining')).toBe('2');
    expect(((await r1.json()) as { instance: string }).instance).toBe('B');
    expect(aCalls).toBe(1);
    expect(bCalls).toBe(1);

    // 2. POST /api/ok hits A (503) -> must NOT retry unsafe POST; returns 503 directly and trips A OPEN (2nd failure).
    const r2 = await fetch(`${base}/api/ok`, {
      method: 'POST',
      headers: { 'X-API-Key': 'k1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ x: 1 }),
    });
    expect(r2.status).toBe(503);
    expect(r2.headers.get('ratelimit-remaining')).toBe('1');
    expect(aCalls).toBe(2);
    expect(bCalls).toBe(1);

    // 3. GET /api/client-err skips OPEN A, hits B (400) -> must NOT retry 4xx.
    const r3 = await fetch(`${base}/api/client-err`, { headers: { 'X-API-Key': 'k1' } });
    expect(r3.status).toBe(400);
    expect(r3.headers.get('ratelimit-remaining')).toBe('0');
    expect(aCalls).toBe(2);
    expect(bCalls).toBe(2);

    // All admission, tenant, and instance counters returned to 0
    expect(gateway.admissionController.getGatewayActive()).toBe(0);
    expect(gateway.admissionController.getServiceActive('api')).toBe(0);
    expect(gateway.tenantLimiter.getActiveCount('t1')).toBe(0);
    for (const inst of gateway.registry.getService('api')!.instances) {
      expect(inst.activeConnections).toBe(0);
    }
  });

  it('respects request deadline and client disconnect during retries without leaking capacity', async () => {
    let calls = 0;
    const svc = await startConfigurableBackend({
      id: 'slow503',
      onRequest: async (_req, res) => {
        calls += 1;
        await new Promise((r) => setTimeout(r, 70));
        if (!res.writableEnded) sendJson(res, 503, { ok: false });
      },
    });

    const config = validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent', requestTimeoutMs: 110, maxConcurrentRequests: 5 },
      retry: { enabled: true, maxRetries: 5, baseDelayMs: 60, maxDelayMs: 100 },
      services: {
        api: { name: 'api', maxConcurrentRequests: 2, instances: [{ id: 'A', url: svc.baseUrl }] },
      },
      routes: [{ id: 'api', pathPrefix: '/api', service: 'api', stripPrefix: '/api' }],
    });

    const gateway = new GatewayServer({ config });
    stoppers.push(() => gateway.stop());
    const addr = await gateway.start();

    // Overall 110ms deadline expires before maxRetries (5) can complete -> stops retrying and returns 504.
    const res = await fetch(`http://${addr.host}:${addr.port}/api/test`);
    expect(res.status).toBe(504);
    expect(calls).toBeGreaterThanOrEqual(1);
    expect(calls).toBeLessThanOrEqual(2);
    expect(gateway.admissionController.getGatewayActive()).toBe(0);
    expect(gateway.admissionController.getServiceActive('api')).toBe(0);
    expect(gateway.registry.getService('api')!.instances[0]!.activeConnections).toBe(0);

    // Client disconnect cancels in-flight/retry loop cleanly without leaking capacity.
    calls = 0;
    const clientAbort = new AbortController();
    setTimeout(() => clientAbort.abort(), 30);
    await expect(
      fetch(`http://${addr.host}:${addr.port}/api/test`, { signal: clientAbort.signal })
    ).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 120));
    expect(calls).toBe(1);
    expect(gateway.admissionController.getGatewayActive()).toBe(0);
    expect(gateway.admissionController.getServiceActive('api')).toBe(0);
    expect(gateway.registry.getService('api')!.instances[0]!.activeConnections).toBe(0);
  });
});
