import { EventEmitter } from 'node:events';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { sendJson, startLightweightService } from '../../services/shared/createServiceServer.js';
import { validateGatewayConfig } from '../../src/config/loader.js';
import { GatewayServer } from '../../src/core/server.js';
import { RedisClientManager, type RedisRawClient } from '../../src/infra/redis.js';
import { StructuredLogger } from '../../src/utils/logger.js';

function createControlledRedisClient(): {
  client: RedisRawClient & EventEmitter;
  closedCount: () => number;
} {
  const emitter = new EventEmitter();
  const data = new Map<string, string>();
  let isOpen = false;
  let isReady = false;
  let closed = 0;

  const client = Object.assign(emitter, {
    isOpen: false,
    isReady: false,
    async connect() {
      client.isOpen = true;
      client.isReady = true;
      emitter.emit('ready');
      return client;
    },
    async close() {
      closed += 1;
      client.isOpen = false;
      client.isReady = false;
      emitter.emit('end');
    },
    destroy() {
      client.isOpen = false;
      client.isReady = false;
      emitter.emit('end');
    },
    async get(key: string) { return data.get(key) ?? null; },
    async set(key: string, value: string) { data.set(key, value); return 'OK'; },
    async del(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys];
      let n = 0;
      for (const k of list) if (data.delete(k)) n += 1;
      return n;
    },
    async exists(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys];
      return list.filter((k) => data.has(k)).length;
    },
    async expire() { return 1; },
    async ttl() { return -1; },
    async ping() { return 'PONG'; },
    async eval() { return 1; },
  }) as unknown as RedisRawClient & EventEmitter;

  return { client, closedCount: () => closed };
}

async function getUnusedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as net.AddressInfo;
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
    srv.on('error', reject);
  });
}

describe('Redis Infrastructure & Gateway Lifecycle Integration', () => {
  const stoppers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (stoppers.length > 0) {
      await stoppers.pop()!();
    }
  });

  it('keeps existing gateway behavior intact when Redis is disabled and exposes disabled health status', async () => {
    const svc = await startLightweightService({
      name: 'echo',
      port: 0,
      routes: [{ method: 'GET', pattern: '/hello', handler: ({ res }) => sendJson(res, 200, { ok: true }) }],
    });
    stoppers.push(() => svc.stop());

    const config = validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent' },
      redis: { enabled: false },
      services: { echo: { name: 'echo', instances: [{ id: '1', url: svc.baseUrl }] } },
      routes: [{ id: 'hello', pathPrefix: '/api/hello', service: 'echo', stripPrefix: '/api' }],
    });

    const gateway = new GatewayServer({ config });
    stoppers.push(() => gateway.stop());
    const addr = await gateway.start();
    const base = `http://${addr.host}:${addr.port}`;

    const health = await fetch(`${base}/_gateway/health`);
    expect(health.status).toBe(200);
    expect(((await health.json()) as { redis: unknown }).redis).toEqual({
      enabled: false,
      status: 'disabled',
      connected: false,
    });

    const redisHealth = await fetch(`${base}/_gateway/health/redis`);
    expect(redisHealth.status).toBe(200);

    const api = await fetch(`${base}/api/hello`);
    expect(api.status).toBe(200);
    expect(await api.json()).toEqual({ ok: true });
  });

  it('starts gateway cleanly when Redis is unreachable and exposes unavailable Redis health status', async () => {
    const deadPort = await getUnusedPort();
    const svc = await startLightweightService({
      name: 'echo',
      port: 0,
      routes: [{ method: 'GET', pattern: '/ok', handler: ({ res }) => sendJson(res, 200, { ok: true }) }],
    });
    stoppers.push(() => svc.stop());

    const config = validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent' },
      redis: {
        enabled: true,
        url: `redis://127.0.0.1:${deadPort}`,
        connectTimeoutMs: 150,
        maxReconnectAttempts: 0,
      },
      services: { echo: { name: 'echo', instances: [{ id: '1', url: svc.baseUrl }] } },
      routes: [{ id: 'ok', pathPrefix: '/api/ok', service: 'echo', stripPrefix: '/api' }],
    });

    const gateway = new GatewayServer({ config });
    stoppers.push(() => gateway.stop());
    const addr = await gateway.start();
    const base = `http://${addr.host}:${addr.port}`;

    // Gateway process remains alive (200), while /_gateway/health and /_gateway/health/redis report Redis unavailable
    const health = await fetch(`${base}/_gateway/health`);
    expect(health.status).toBe(200);
    const healthBody = (await health.json()) as { status: string; redis: { enabled: boolean; status: string; connected: boolean } };
    expect(healthBody.status).toBe('ok');
    expect(healthBody.redis.enabled).toBe(true);
    expect(healthBody.redis.connected).toBe(false);
    expect(healthBody.redis.status).toBe('disconnected');

    const redisHealth = await fetch(`${base}/_gateway/health/redis`);
    expect(redisHealth.status).toBe(503);

    const api = await fetch(`${base}/api/ok`);
    expect(api.status).toBe(200);
  });

  it('connects Redis on gateway start, checks PING via /_gateway/health/redis, and closes gracefully on stop()', async () => {
    const fake = createControlledRedisClient();
    const svc = await startLightweightService({
      name: 'echo',
      port: 0,
      routes: [{ method: 'GET', pattern: '/ok', handler: ({ res }) => sendJson(res, 200, { ok: true }) }],
    });
    stoppers.push(() => svc.stop());

    const config = validateGatewayConfig({
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent' },
      redis: { enabled: true, url: 'redis://localhost:6379' },
      services: { echo: { name: 'echo', instances: [{ id: '1', url: svc.baseUrl }] } },
      routes: [{ id: 'ok', pathPrefix: '/api/ok', service: 'echo', stripPrefix: '/api' }],
    });

    const redisMgr = new RedisClientManager(() => config.redis, new StructuredLogger('silent'), () => fake.client);
    const gateway = new GatewayServer({ config, redis: redisMgr });
    const addr = await gateway.start();
    const base = `http://${addr.host}:${addr.port}`;

    const health = await fetch(`${base}/_gateway/health`);
    expect(health.status).toBe(200);
    expect(((await health.json()) as { redis: unknown }).redis).toEqual({
      enabled: true,
      status: 'connected',
      connected: true,
    });

    const redisHealth = await fetch(`${base}/_gateway/health/redis`);
    expect(redisHealth.status).toBe(200);
    expect(((await redisHealth.json()) as { redis: { ping?: string } }).redis.ping).toBe('PONG');

    await gateway.redis.set('test:key', 'hello');
    expect(await gateway.redis.get('test:key')).toBe('hello');

    await gateway.stop();
    expect(fake.closedCount()).toBe(1);
    expect(gateway.redis.getStatus().connected).toBe(false);
  });
});
