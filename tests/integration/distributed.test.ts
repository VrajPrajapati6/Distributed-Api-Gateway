import { EventEmitter } from 'node:events';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { sendJson, startLightweightService, type RunningService } from '../../services/shared/createServiceServer.js';
import { validateGatewayConfig } from '../../src/config/loader.js';
import { GatewayServer } from '../../src/core/server.js';
import { RedisClientManager, type RedisRawClient } from '../../src/infra/redis.js';
import { TOKEN_BUCKET_LUA } from '../../src/traffic/tokenBucket.js';
import { StructuredLogger } from '../../src/utils/logger.js';

interface SharedStore {
  kv: Map<string, { value: string; expiresAtMs?: number }>;
  buckets: Map<string, { tokens: number; lastRefillMs: number; expiresAtMs?: number }>;
  available: boolean;
  nowMs: () => number;
}

function createSharedSimRedis(store: SharedStore): RedisRawClient & EventEmitter {
  const emitter = new EventEmitter();
  const client = Object.assign(emitter, {
    isOpen: false,
    isReady: false,
    async connect() {
      if (!store.available) throw new Error('ECONNREFUSED');
      client.isOpen = true;
      client.isReady = true;
      emitter.emit('ready');
      return client;
    },
    async close() {
      client.isOpen = false;
      client.isReady = false;
      emitter.emit('end');
    },
    destroy() {
      client.isOpen = false;
      client.isReady = false;
      emitter.emit('end');
    },
    async get(key: string) {
      if (!store.available) throw new Error('REDIS_DOWN');
      const item = store.kv.get(key);
      if (!item) return null;
      if (item.expiresAtMs !== undefined && store.nowMs() >= item.expiresAtMs) {
        store.kv.delete(key);
        return null;
      }
      return item.value;
    },
    async set(key: string, value: string, opts?: { expiration?: { type: 'EX'; value: number } }) {
      if (!store.available) throw new Error('REDIS_DOWN');
      const ttl = opts?.expiration?.value;
      store.kv.set(key, {
        value,
        expiresAtMs: ttl !== undefined ? store.nowMs() + ttl * 1_000 : undefined,
      });
      return 'OK';
    },
    async del(keys: string | string[]) {
      if (!store.available) throw new Error('REDIS_DOWN');
      const list = Array.isArray(keys) ? keys : [keys];
      let removed = 0;
      for (const k of list) if (store.kv.delete(k) || store.buckets.delete(k)) removed += 1;
      return removed;
    },
    async exists(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys];
      return list.filter((k) => store.kv.has(k) || store.buckets.has(k)).length;
    },
    async expire() { return 1; },
    async ttl() { return -1; },
    async ping() {
      if (!store.available) throw new Error('REDIS_DOWN');
      return 'PONG';
    },
    async eval(script: string, opts?: { keys?: string[]; arguments?: string[] }) {
      if (!store.available) throw new Error('REDIS_DOWN');
      expect(script).toBe(TOKEN_BUCKET_LUA);
      const key = opts?.keys?.[0] ?? '';
      const capacity = Number(opts?.arguments?.[0]);
      const refillRate = Number(opts?.arguments?.[1]);
      const ttlMs = Number(opts?.arguments?.[2]);
      const now = store.nowMs();
      const prev = store.buckets.get(key);
      const active = prev && (prev.expiresAtMs === undefined || now < prev.expiresAtMs) ? prev : undefined;
      let tokens = active
        ? Math.min(capacity, active.tokens + (Math.max(0, now - active.lastRefillMs) / 1000) * refillRate)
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
      store.buckets.set(key, { tokens, lastRefillMs: now, expiresAtMs: now + ttlMs });
      return [allowed, remaining, retryAfterSec];
    },
  }) as unknown as RedisRawClient & EventEmitter;

  return client;
}

async function isTcpOpen(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, host);
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(250, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

const liveRedisAvailable = await isTcpOpen('127.0.0.1', 6379);

describe('Distributed Rate Limiting & Response Caching Multi-Instance Integration', () => {
  const stoppers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (stoppers.length > 0) {
      await stoppers.pop()!();
    }
  });

  async function startBackend(handler: (req: { url?: string; headers: Record<string, string | string[] | undefined> }, res: Parameters<typeof sendJson>[0]) => void): Promise<RunningService> {
    const svc = await startLightweightService({
      name: 'dist-backend',
      port: 0,
      routes: [{ method: '*', pattern: /.*/, handler: ({ req, res }) => handler(req, res) }],
    });
    stoppers.push(() => svc.stop());
    return svc;
  }

  it('shares atomic Token Bucket across Gateway A & B, handles concurrency, and fails closed with 503 on Redis outage', async () => {
    let backendCalls = 0;
    const svc = await startBackend((_req, res) => {
      backendCalls += 1;
      sendJson(res, 200, { ok: true, backendCalls });
    });

    let clock = 10_000;
    const sharedStore: SharedStore = { kv: new Map(), buckets: new Map(), available: true, nowMs: () => clock };

    const makeConfig = () => validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent' },
      redis: { enabled: true, url: 'redis://localhost:6379' },
      security: { apiKeys: [{ key: 'key-1', subject: 'sub-1', tenantId: 't1', roles: ['user'] }] },
      rateLimit: { enabled: true, capacity: 4, refillRate: 0.5, strategy: 'ip', backend: 'redis', redisTimeoutMs: 500 },
      tenants: { t1: { rateLimit: { enabled: true, capacity: 2, refillRate: 0.01, strategy: 'tenant', backend: 'redis' } } },
      services: { api: { name: 'api', instances: [{ id: '1', url: svc.baseUrl }] } },
      routes: [
        { id: 'pub', pathPrefix: '/pub', service: 'api', stripPrefix: '/pub' },
        {
          id: 'tenant-r',
          pathPrefix: '/tenant',
          service: 'api',
          stripPrefix: '/tenant',
          auth: { required: true, schemes: ['apiKey'] },
          rateLimit: { enabled: true, capacity: 2, refillRate: 0.01, strategy: 'tenant', backend: 'redis' },
        },
      ],
    });

    const cfgA = makeConfig();
    const cfgB = makeConfig();
    const logger = new StructuredLogger('silent');
    const gwA = new GatewayServer({ config: cfgA, redis: new RedisClientManager(() => cfgA.redis, logger, () => createSharedSimRedis(sharedStore)) });
    const gwB = new GatewayServer({ config: cfgB, redis: new RedisClientManager(() => cfgB.redis, logger, () => createSharedSimRedis(sharedStore)) });
    stoppers.push(() => gwA.stop(), () => gwB.stop());

    const [addrA, addrB] = await Promise.all([gwA.start(), gwB.start()]);
    const baseA = `http://${addrA.host}:${addrA.port}`;
    const baseB = `http://${addrB.host}:${addrB.port}`;

    // 8 concurrent requests split across Gateway A and Gateway B share capacity=4 strictly -> 4 allowed, 4 rejected (429)
    const burst = await Promise.all([
      fetch(`${baseA}/pub/items`),
      fetch(`${baseB}/pub/items`),
      fetch(`${baseA}/pub/items`),
      fetch(`${baseB}/pub/items`),
      fetch(`${baseA}/pub/items`),
      fetch(`${baseB}/pub/items`),
      fetch(`${baseA}/pub/items`),
      fetch(`${baseB}/pub/items`),
    ]);
    expect(burst.filter((r) => r.status === 200)).toHaveLength(4);
    const rejected = burst.filter((r) => r.status === 429);
    expect(rejected).toHaveLength(4);
    expect(rejected[0]!.headers.get('retry-after')).toBe('2');
    expect(backendCalls).toBe(4);

    // Advance 2s -> 1 token refilled cleanly across both gateways
    clock += 2_000;
    const afterRefill = await fetch(`${baseB}/pub/items`);
    expect(afterRefill.status).toBe(200);
    expect(afterRefill.headers.get('ratelimit-remaining')).toBe('0');

    // Tenant-specific limit shared across Gateway A and Gateway B (capacity 2)
    expect((await fetch(`${baseA}/tenant/x`, { headers: { 'X-API-Key': 'key-1' } })).status).toBe(200);
    expect((await fetch(`${baseB}/tenant/x`, { headers: { 'X-API-Key': 'key-1' } })).status).toBe(200);
    expect((await fetch(`${baseA}/tenant/x`, { headers: { 'X-API-Key': 'key-1' } })).status).toBe(429);

    // Redis outage -> fails closed explicitly with 503 (never falls back silently to local memory)
    sharedStore.available = false;
    const outageRes = await fetch(`${baseA}/pub/items`);
    expect(outageRes.status).toBe(503);
    expect(backendCalls).toBe(7);
  });

  it('shares cached responses across Gateway A & B, isolates tenants, handles SWR/invalidation, and bypasses safely on Redis outage', async () => {
    let calls = 0;
    let clock = 50_000;
    const svc = await startBackend((req, res) => {
      calls += 1;
      sendJson(res, 200, { call: calls, tenant: req.headers['x-tenant-id'] ?? 'public' });
    });

    const sharedStore: SharedStore = { kv: new Map(), buckets: new Map(), available: true, nowMs: () => clock };

    const makeConfig = () => validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent' },
      redis: { enabled: true, url: 'redis://localhost:6379' },
      security: {
        apiKeys: [
          { key: 'k-alpha', subject: 's1', tenantId: 'alpha', roles: ['user'] },
          { key: 'k-beta', subject: 's2', tenantId: 'beta', roles: ['user'] },
        ],
      },
      cache: { enabled: true, backend: 'redis', redisTimeoutMs: 500, maxTotalBytes: 65536, maxEntryBytes: 4096 },
      services: { api: { name: 'api', maxConcurrentRequests: 2, instances: [{ id: 'inst-1', url: svc.baseUrl }] } },
      routes: [
        {
          id: 'pub-cache',
          pathPrefix: '/pub',
          service: 'api',
          stripPrefix: '/pub',
          cache: { enabled: true, ttlMs: 500, swrEnabled: true, staleWhileRevalidateMs: 500, scope: 'public' },
        },
        {
          id: 'tenant-cache',
          pathPrefix: '/priv',
          service: 'api',
          stripPrefix: '/priv',
          auth: { required: true, schemes: ['apiKey'] },
          cache: { enabled: true, ttlMs: 5000, scope: 'tenant' },
        },
      ],
    });

    const cfgA = makeConfig();
    const cfgB = makeConfig();
    const logger = new StructuredLogger('silent');
    const gwA = new GatewayServer({ config: cfgA, redis: new RedisClientManager(() => cfgA.redis, logger, () => createSharedSimRedis(sharedStore)) });
    const gwB = new GatewayServer({ config: cfgB, redis: new RedisClientManager(() => cfgB.redis, logger, () => createSharedSimRedis(sharedStore)) });
    stoppers.push(() => gwA.stop(), () => gwB.stop());

    // Keep RedisResponseCache using shared deterministic test clock
    (gwA.redisCache as unknown as { nowEpochMs: () => number }).nowEpochMs = () => clock;
    (gwB.redisCache as unknown as { nowEpochMs: () => number }).nowEpochMs = () => clock;

    const [addrA, addrB] = await Promise.all([gwA.start(), gwB.start()]);
    const baseA = `http://${addrA.host}:${addrA.port}`;
    const baseB = `http://${addrB.host}:${addrB.port}`;

    // 1. Gateway A misses -> caches in Redis -> Gateway B hits without calling backend or incrementing activeConnections
    const rA = await fetch(`${baseA}/pub/feed`);
    expect(rA.status).toBe(200);
    expect(rA.headers.get('x-cache')).toBe('MISS');
    expect(await rA.json()).toEqual({ call: 1, tenant: 'public' });

    const rB = await fetch(`${baseB}/pub/feed`);
    expect(rB.status).toBe(200);
    expect(rB.headers.get('x-cache')).toBe('HIT');
    expect(await rB.json()).toEqual({ call: 1, tenant: 'public' });
    expect(calls).toBe(1);
    expect(gwB.admissionController.getServiceActive('api')).toBe(0);

    // 2. Tenant isolation across gateways: Tenant alpha populates via A -> Tenant beta via B misses
    const tA = await fetch(`${baseA}/priv/me`, { headers: { 'X-API-Key': 'k-alpha' } });
    expect(tA.headers.get('x-cache')).toBe('MISS');
    expect(await tA.json()).toEqual({ call: 2, tenant: 'alpha' });

    const tAFromB = await fetch(`${baseB}/priv/me`, { headers: { 'X-API-Key': 'k-alpha' } });
    expect(tAFromB.headers.get('x-cache')).toBe('HIT');
    expect(await tAFromB.json()).toEqual({ call: 2, tenant: 'alpha' });

    const tBFromB = await fetch(`${baseB}/priv/me`, { headers: { 'X-API-Key': 'k-beta' } });
    expect(tBFromB.headers.get('x-cache')).toBe('MISS');
    expect(await tBFromB.json()).toEqual({ call: 3, tenant: 'beta' });

    // 3. Advance into SWR stale window on Gateway B -> B serves STALE and refreshes Redis -> A gets fresh v4!
    clock += 600;
    const staleB = await fetch(`${baseB}/pub/feed`);
    expect(staleB.headers.get('x-cache')).toBe('STALE');
    expect(await staleB.json()).toEqual({ call: 1, tenant: 'public' });
    await new Promise((r) => setTimeout(r, 40));

    const freshA = await fetch(`${baseA}/pub/feed`);
    expect(freshA.headers.get('x-cache')).toBe('HIT');
    expect(await freshA.json()).toEqual({ call: 4, tenant: 'public' });

    // 4. Invalidation on B immediately invalidates shared Redis entry seen by A
    const pubKey = JSON.stringify(['GET', 'api', 'pub-cache', '/feed', 'public', []]);
    expect(await gwB.invalidateCache(pubKey)).toBe(true);
    const afterInvA = await fetch(`${baseA}/pub/feed`);
    expect(afterInvA.headers.get('x-cache')).toBe('MISS');
    expect(await afterInvA.json()).toEqual({ call: 5, tenant: 'public' });

    // 5. Redis outage during cache lookup logs warning & marks X-Cache: BYPASS while proxying upstream cleanly
    sharedStore.available = false;
    const bypassRes = await fetch(`${baseB}/pub/feed`);
    expect(bypassRes.status).toBe(200);
    expect(bypassRes.headers.get('x-cache')).toBe('BYPASS');
    expect(await bypassRes.json()).toEqual({ call: 6, tenant: 'public' });
  });

  it.runIf(liveRedisAvailable)('shares Redis Token Bucket and Response Cache across two gateways against live Redis server', async () => {
    let calls = 0;
    const svc = await startBackend((_req, res) => {
      calls += 1;
      sendJson(res, 200, { call: calls });
    });

    const uniqueSuffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const makeConfig = () => validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent' },
      redis: { enabled: true, url: process.env.REDIS_TEST_URL ?? 'redis://127.0.0.1:6379' },
      rateLimit: { enabled: true, capacity: 3, refillRate: 0.01, strategy: 'route', backend: 'redis' },
      cache: { enabled: true, backend: 'redis', maxTotalBytes: 65536, maxEntryBytes: 4096 },
      services: { api: { name: 'api', instances: [{ id: '1', url: svc.baseUrl }] } },
      routes: [
        {
          id: `live-dist-${uniqueSuffix}`,
          pathPrefix: '/live',
          service: 'api',
          stripPrefix: '/live',
          cache: { enabled: true, ttlMs: 5000, scope: 'public' },
        },
      ],
    });

    const gwA = new GatewayServer({ config: makeConfig() });
    const gwB = new GatewayServer({ config: makeConfig() });
    stoppers.push(() => gwA.stop(), () => gwB.stop());

    const [addrA, addrB] = await Promise.all([gwA.start(), gwB.start()]);
    const baseA = `http://${addrA.host}:${addrA.port}`;
    const baseB = `http://${addrB.host}:${addrB.port}`;

    // Cache MISS on A, then HIT on B without calling backend again, and 4th request gets 429 from shared Redis bucket!
    const r1 = await fetch(`${baseA}/live/data`);
    expect(r1.status).toBe(200);
    expect(r1.headers.get('x-cache')).toBe('MISS');
    expect(r1.headers.get('ratelimit-remaining')).toBe('2');

    const r2 = await fetch(`${baseB}/live/data`);
    expect(r2.status).toBe(200);
    expect(r2.headers.get('x-cache')).toBe('HIT');
    expect(r2.headers.get('ratelimit-remaining')).toBe('1');
    expect(calls).toBe(1);

    const r3 = await fetch(`${baseA}/live/data`);
    expect(r3.status).toBe(200);
    expect(r3.headers.get('ratelimit-remaining')).toBe('0');

    const r4 = await fetch(`${baseB}/live/data`);
    expect(r4.status).toBe(429);
  });
});
