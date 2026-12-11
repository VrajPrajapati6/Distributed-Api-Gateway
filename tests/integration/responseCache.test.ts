import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { sendJson, startLightweightService, type RunningService } from '../../services/shared/createServiceServer.js';
import { validateGatewayConfig } from '../../src/config/loader.js';
import { GatewayServer } from '../../src/core/server.js';

describe('Response Caching, Single-Flight & SWR Integration', () => {
  const stoppers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (stoppers.length > 0) {
      await stoppers.pop()!();
    }
  });

  async function startConfigurableBackend(
    id: string,
    onRequest: (req: http.IncomingMessage, res: http.ServerResponse) => void
  ): Promise<RunningService> {
    const svc = await startLightweightService({
      name: `svc-${id}`,
      port: 0,
      routes: [
        {
          method: '*',
          pattern: /.*/,
          handler: ({ req, res }) => onRequest(req, res),
        },
      ],
    });
    stoppers.push(() => svc.stop());
    return svc;
  }

  it('serves cache hits without consuming service admission, LB cursor/EWMA, or CB while still enforcing rate limits', async () => {
    let aCalls = 0;
    let bCalls = 0;
    const svcA = await startConfigurableBackend('A', (_req, res) => {
      aCalls += 1;
      sendJson(res, 200, { instance: 'A', call: aCalls });
    });
    const svcB = await startConfigurableBackend('B', (_req, res) => {
      bCalls += 1;
      sendJson(res, 200, { instance: 'B', call: bCalls });
    });

    const config = validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent', maxConcurrentRequests: 10 },
      loadBalancing: 'round-robin',
      circuitBreaker: { enabled: true, failureThreshold: 2, cooldownMs: 5000 },
      cache: { enabled: true, maxEntries: 50, maxTotalBytes: 1024 * 1024, maxEntryBytes: 4096 },
      rateLimit: { enabled: true, capacity: 3, refillRate: 0.01, strategy: 'ip' },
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
          id: 'cached',
          pathPrefix: '/api/items',
          service: 'api',
          stripPrefix: '/api',
          cache: { enabled: true, ttlMs: 5000, scope: 'public' },
        },
      ],
    });

    const gateway = new GatewayServer({ config });
    stoppers.push(() => gateway.stop());
    const addr = await gateway.start();
    const base = `http://${addr.host}:${addr.port}`;

    // 1. Miss -> hits A; normalized query match populates cache.
    const r1 = await fetch(`${base}/api/items?b=2&a=1`);
    expect(r1.status).toBe(200);
    expect(r1.headers.get('x-cache')).toBe('MISS');
    expect(r1.headers.get('ratelimit-remaining')).toBe('2');
    expect(await r1.json()).toEqual({ instance: 'A', call: 1 });

    // 2. Hit with reordered query -> bypasses upstream A/B, CB, EWMA, and service admission!
    const instA = gateway.registry.getService('api')!.instances[0]!;
    const ewmaBefore = instA.ewmaLatencyMs;
    const r2 = await fetch(`${base}/api/items?a=1&b=2`);
    expect(r2.status).toBe(200);
    expect(r2.headers.get('x-cache')).toBe('HIT');
    expect(r2.headers.get('ratelimit-remaining')).toBe('1');
    expect(await r2.json()).toEqual({ instance: 'A', call: 1 });
    expect(aCalls).toBe(1);
    expect(bCalls).toBe(0);
    expect(instA.ewmaLatencyMs).toBe(ewmaBefore);

    // 3. POST bypasses cache (advances RR to B) and consumes 3rd token; 4th request gets 429 even though entry is cached!
    const r3 = await fetch(`${base}/api/items?a=1&b=2`, { method: 'POST', body: '{}' });
    expect(r3.status).toBe(200);
    expect(bCalls).toBe(1);

    const r4 = await fetch(`${base}/api/items?a=1&b=2`);
    expect(r4.status).toBe(429);
    expect(gateway.admissionController.getGatewayActive()).toBe(0);
    expect(gateway.admissionController.getServiceActive('api')).toBe(0);
  });

  it('enforces tenant isolation, vary headers, response bypass rules, oversized streaming, and failure non-caching', async () => {
    let calls = 0;
    const svc = await startConfigurableBackend('iso', (req, res) => {
      calls += 1;
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/secret') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'private' });
        res.end(JSON.stringify({ secret: calls }));
        return;
      }
      if (url.pathname === '/cookie') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'sid=1' });
        res.end(JSON.stringify({ cookieCall: calls }));
        return;
      }
      if (url.pathname === '/big') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.write('A'.repeat(120));
        res.write('B'.repeat(120));
        res.end();
        return;
      }
      if (url.pathname === '/drop') {
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': '100' });
        res.write('partial');
        setTimeout(() => res.socket?.destroy(), 20);
        return;
      }
      if (url.pathname === '/chunked') {
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Transfer-Encoding': 'chunked' });
        res.write('part1-');
        setTimeout(() => res.end('part2'), 20);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', Vary: 'Accept-Language' });
      res.end(JSON.stringify({ tenant: req.headers['x-tenant-id'], lang: req.headers['accept-language'], calls }));
    });

    const config = validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent' },
      cache: { enabled: true, maxEntries: 50, maxTotalBytes: 8192, maxEntryBytes: 150 },
      security: {
        apiKeys: [
          { key: 'k-a', subject: 'sub-a', tenantId: 'tenant-A', roles: ['user'] },
          { key: 'k-b', subject: 'sub-b', tenantId: 'tenant-B', roles: ['user'] },
        ],
      },
      services: {
        api: { name: 'api', instances: [{ id: '1', url: svc.baseUrl }] },
      },
      routes: [
        {
          id: 'tenant-data',
          pathPrefix: '/api/data',
          service: 'api',
          stripPrefix: '/api',
          auth: { required: true, schemes: ['apiKey'] },
          cache: { enabled: true, ttlMs: 5000, scope: 'tenant', varyHeaders: ['accept-language'] },
        },
        {
          id: 'pub',
          pathPrefix: '/pub',
          service: 'api',
          stripPrefix: '/pub',
          cache: { enabled: true, ttlMs: 5000, scope: 'public' },
        },
      ],
    });

    const gateway = new GatewayServer({ config });
    stoppers.push(() => gateway.stop());
    const addr = await gateway.start();
    const base = `http://${addr.host}:${addr.port}`;

    // Tenant A cannot share with Tenant B, even with spoofed X-Tenant-Id header
    const ta1 = await fetch(`${base}/api/data`, {
      headers: { 'X-API-Key': 'k-a', 'Accept-Language': 'en', 'X-Tenant-Id': 'tenant-B' },
    });
    expect(ta1.headers.get('x-cache')).toBe('MISS');
    expect(await ta1.json()).toEqual({ tenant: 'tenant-A', lang: 'en', calls: 1 });

    const ta2 = await fetch(`${base}/api/data`, {
      headers: { 'X-API-Key': 'k-a', 'Accept-Language': 'en' },
    });
    expect(ta2.headers.get('x-cache')).toBe('HIT');
    expect(await ta2.json()).toEqual({ tenant: 'tenant-A', lang: 'en', calls: 1 });

    const tb = await fetch(`${base}/api/data`, {
      headers: { 'X-API-Key': 'k-b', 'Accept-Language': 'en' },
    });
    expect(tb.headers.get('x-cache')).toBe('MISS');
    expect(await tb.json()).toEqual({ tenant: 'tenant-B', lang: 'en', calls: 2 });

    // Vary Accept-Language differentiates entries
    const taFr = await fetch(`${base}/api/data`, {
      headers: { 'X-API-Key': 'k-a', 'Accept-Language': 'fr' },
    });
    expect(taFr.headers.get('x-cache')).toBe('MISS');
    expect((await taFr.json() as { lang: string }).lang).toBe('fr');

    // private & Set-Cookie are not cached
    await fetch(`${base}/pub/secret`);
    const sec2 = await fetch(`${base}/pub/secret`);
    expect((await sec2.json() as { secret: number }).secret).toBe(sec2.status === 200 ? calls : -1);
    const cookieCountBefore = calls;
    await fetch(`${base}/pub/cookie`);
    await fetch(`${base}/pub/cookie`);
    expect(calls).toBe(cookieCountBefore + 2);

    // Oversized (240B > 150B maxEntryBytes) streams completely twice without caching
    const big1 = await fetch(`${base}/pub/big`);
    expect((await big1.text()).length).toBe(240);
    const big2 = await fetch(`${base}/pub/big`);
    expect((await big2.text()).length).toBe(240);
    expect(calls).toBe(cookieCountBefore + 4);

    // Premature mid-stream drop fails body delivery and is NOT cached
    const entriesBeforeDrop = gateway.responseCache.entryCount;
    const dropRes = await fetch(`${base}/pub/drop`);
    await expect(dropRes.text()).rejects.toThrow();
    expect(gateway.responseCache.entryCount).toBe(entriesBeforeDrop);

    // Chunked response caches cleanly only after full stream completion
    const ch1 = await fetch(`${base}/pub/chunked`);
    expect(await ch1.text()).toBe('part1-part2');
    expect(ch1.headers.get('x-cache')).toBe('MISS');
    const ch2 = await fetch(`${base}/pub/chunked`);
    expect(ch2.headers.get('x-cache')).toBe('HIT');
    expect(await ch2.text()).toBe('part1-part2');
  });

  it('coalesces concurrent misses via Single-Flight and handles SWR background refresh + shutdown safely', async () => {
    let version = 0;
    let upstreamCalls = 0;
    let holdSlowMs = 60;
    let failRefresh = false;

    const svc = await startConfigurableBackend('sf', async (_req, res) => {
      upstreamCalls += 1;
      await new Promise((r) => setTimeout(r, holdSlowMs));
      if (failRefresh) {
        sendJson(res, 500, { error: 'boom' });
        return;
      }
      version += 1;
      sendJson(res, 200, { version, call: upstreamCalls });
    });

    const config = validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent', shutdownTimeoutMs: 500 },
      cache: { enabled: true, maxEntries: 20, maxTotalBytes: 65536, maxEntryBytes: 4096 },
      services: {
        api: { name: 'api', maxConcurrentRequests: 2, instances: [{ id: '1', url: svc.baseUrl }] },
      },
      routes: [
        {
          id: 'swr-route',
          pathPrefix: '/api/feed',
          service: 'api',
          stripPrefix: '/api',
          cache: { enabled: true, ttlMs: 120, swrEnabled: true, staleWhileRevalidateMs: 220, scope: 'public' },
        },
      ],
    });

    const gateway = new GatewayServer({ config });
    stoppers.push(() => gateway.stop());
    const addr = await gateway.start();
    const base = `http://${addr.host}:${addr.port}`;

    // 1. 6 concurrent identical misses (one aborts early) -> only 1 upstream call, 5 receive version 1!
    const followerAbort = new AbortController();
    setTimeout(() => followerAbort.abort(), 15);
    const results = await Promise.allSettled([
      fetch(`${base}/api/feed`),
      fetch(`${base}/api/feed`, { signal: followerAbort.signal }),
      fetch(`${base}/api/feed`),
      fetch(`${base}/api/feed`),
      fetch(`${base}/api/feed`),
      fetch(`${base}/api/feed`),
    ]);

    const fulfilled = results.filter((r): r is PromiseFulfilledResult<Response> => r.status === 'fulfilled');
    expect(fulfilled.length).toBe(5);
    expect(results[1]!.status).toBe('rejected');
    expect(upstreamCalls).toBe(1);
    for (const res of fulfilled) {
      expect(await res.value.json()).toEqual({ version: 1, call: 1 });
    }
    expect(gateway.singleFlight.inFlightCount).toBe(0);
    expect(gateway.admissionController.getServiceActive('api')).toBe(0);

    // 2. Wait past fresh ttlMs (120ms), stay inside stale window -> 4 concurrent stale requests trigger only 1 refresh
    await new Promise((r) => setTimeout(r, 140));
    holdSlowMs = 40;
    const staleRes = await Promise.all([
      fetch(`${base}/api/feed`),
      fetch(`${base}/api/feed`),
      fetch(`${base}/api/feed`),
      fetch(`${base}/api/feed`),
    ]);
    for (const r of staleRes) {
      expect(r.headers.get('x-cache')).toBe('STALE');
      expect((await r.json() as { version: number }).version).toBe(1);
    }
    await new Promise((r) => setTimeout(r, 90));
    expect(upstreamCalls).toBe(2);
    expect(gateway.singleFlight.refreshCount).toBe(0);

    // Fresh entry now serves version 2
    const freshV2 = await fetch(`${base}/api/feed`);
    expect(freshV2.headers.get('x-cache')).toBe('HIT');
    expect((await freshV2.json() as { version: number }).version).toBe(2);

    // 3. Wait past fresh ttl (120ms), trigger failing SWR -> stale v2 still served until original stale deadline, then expires to miss
    await new Promise((r) => setTimeout(r, 140));
    failRefresh = true;
    holdSlowMs = 20;
    const staleDuringFail = await fetch(`${base}/api/feed`);
    expect(staleDuringFail.headers.get('x-cache')).toBe('STALE');
    expect((await staleDuringFail.json() as { version: number }).version).toBe(2);

    await new Promise((r) => setTimeout(r, 240));
    failRefresh = false;
    const expiredMiss = await fetch(`${base}/api/feed`);
    expect(expiredMiss.headers.get('x-cache')).toBe('MISS');
    expect((await expiredMiss.json() as { version: number }).version).toBe(3);

    // 4. Slow background refresh is cleanly cancelled on gateway.stop()
    await new Promise((r) => setTimeout(r, 140));
    holdSlowMs = 400;
    const trig = await fetch(`${base}/api/feed`);
    expect(trig.headers.get('x-cache')).toBe('STALE');
    expect(gateway.singleFlight.refreshCount).toBe(1);

    await gateway.stop();
    expect(gateway.singleFlight.refreshCount).toBe(0);
    expect(gateway.admissionController.getGatewayActive()).toBe(0);
    expect(gateway.admissionController.getServiceActive('api')).toBe(0);
  });
});
