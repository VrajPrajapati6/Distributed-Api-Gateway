import { EventEmitter } from 'node:events';
import type { RedisClientOptions } from 'redis';
import { describe, expect, it } from 'vitest';
import type { RedisConfig } from '../../src/config/types.js';
import { RedisClientManager, type RedisRawClient } from '../../src/infra/redis.js';
import { StructuredLogger } from '../../src/utils/logger.js';

function createFakeRedisClient(behavior?: { failConnect?: boolean; failPing?: boolean }): {
  client: RedisRawClient & EventEmitter;
  store: Map<string, { value: string; ttl?: number }>;
  closedCalls: () => number;
  destroyedCalls: () => number;
  evalCalls: Array<{ script: string; keys?: string[]; arguments?: string[] }>;
} {
  const emitter = new EventEmitter();
  const store = new Map<string, { value: string; ttl?: number }>();
  const evalCalls: Array<{ script: string; keys?: string[]; arguments?: string[] }> = [];
  let isOpen = false;
  let isReady = false;
  let closed = 0;
  let destroyed = 0;

  const client = Object.assign(emitter, {
    isOpen: false,
    isReady: false,
    async connect() {
      if (behavior?.failConnect) {
        client.isOpen = true;
        emitter.emit('error', new Error('ECONNREFUSED'));
        throw new Error('ECONNREFUSED');
      }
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
      destroyed += 1;
      client.isOpen = false;
      client.isReady = false;
      emitter.emit('end');
    },
    async get(key: string) {
      return store.get(key)?.value ?? null;
    },
    async set(key: string, value: string, options?: { expiration?: { type: 'EX'; value: number } }) {
      store.set(key, { value, ttl: options?.expiration?.value });
      return 'OK';
    },
    async del(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys];
      let removed = 0;
      for (const k of list) if (store.delete(k)) removed += 1;
      return removed;
    },
    async exists(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys];
      return list.filter((k) => store.has(k)).length;
    },
    async expire(key: string, seconds: number) {
      const existing = store.get(key);
      if (!existing) return 0;
      existing.ttl = seconds;
      return 1;
    },
    async ttl(key: string) {
      const existing = store.get(key);
      if (!existing) return -2;
      return existing.ttl ?? -1;
    },
    async ping() {
      if (behavior?.failPing) throw new Error('PING_TIMEOUT');
      return 'PONG';
    },
    async eval(script: string, options?: { keys?: string[]; arguments?: string[] }) {
      evalCalls.push({ script, ...options });
      return 1;
    },
  }) as unknown as RedisRawClient & EventEmitter;

  return { client, store, closedCalls: () => closed, destroyedCalls: () => destroyed, evalCalls };
}

describe('RedisClientManager', () => {
  const logger = new StructuredLogger('silent');

  it('does not connect when disabled and rejects commands explicitly without in-memory fallback', async () => {
    let factoryCalls = 0;
    const manager = new RedisClientManager(
      () => ({ enabled: false }),
      logger,
      () => {
        factoryCalls += 1;
        return createFakeRedisClient().client;
      }
    );

    expect(await manager.connect()).toBe(false);
    expect(factoryCalls).toBe(0);
    expect(manager.getStatus()).toEqual({ enabled: false, status: 'disabled', connected: false });
    await expect(manager.get('k')).rejects.toThrow(/Redis is disabled/);
    await expect(manager.set('k', 'v')).rejects.toThrow(/Redis is disabled/);
  });

  it('connects, executes GET/SET/DELETE/EXISTS/EXPIRE/TTL/PING/EVAL, and disconnects gracefully', async () => {
    const fake = createFakeRedisClient();
    const manager = new RedisClientManager(
      () => ({ enabled: true, url: 'redis://localhost:6379' }),
      logger,
      () => fake.client
    );

    expect(await manager.connect()).toBe(true);
    expect(manager.getStatus()).toEqual({ enabled: true, status: 'connected', connected: true });
    expect(await manager.ping()).toBe('PONG');
    expect((await manager.checkHealth()).ping).toBe('PONG');

    await manager.set('session:1', 'alice', 30);
    expect(await manager.exists('session:1')).toBe(true);
    expect(await manager.get('session:1')).toBe('alice');
    expect(await manager.ttl('session:1')).toBe(30);
    expect(await manager.expire('session:1', 60)).toBe(true);
    expect(await manager.ttl('session:1')).toBe(60);
    expect(await manager.delete('session:1')).toBe(1);
    expect(await manager.exists('session:1')).toBe(false);
    expect(await manager.ttl('session:1')).toBe(-2);

    const evalRes = await manager.eval<number>('return 1', ['bucket:1'], [10, 5]);
    expect(evalRes).toBe(1);
    expect(fake.evalCalls[0]).toEqual({ script: 'return 1', keys: ['bucket:1'], arguments: ['10', '5'] });

    await manager.disconnect();
    expect(fake.closedCalls()).toBe(1);
    expect(manager.getStatus().connected).toBe(false);
  });

  it('handles connection failures, bounded reconnection strategy, and ping failure status safely', async () => {
    let capturedOpts: RedisClientOptions | undefined;
    const failed = createFakeRedisClient({ failConnect: true });
    const cfg: RedisConfig = {
      enabled: true,
      url: 'redis://localhost:6379',
      maxReconnectAttempts: 3,
      reconnectBaseDelayMs: 100,
    };

    const failMgr = new RedisClientManager(() => cfg, logger, (opts) => {
      capturedOpts = opts;
      return failed.client;
    });

    expect(await failMgr.connect()).toBe(false);
    expect(failMgr.getStatus().status).toBe('disconnected');
    expect(failMgr.getStatus().lastError).toContain('ECONNREFUSED');
    expect(failed.destroyedCalls()).toBe(1);

    // Verify bounded exponential reconnect strategy stops after maxReconnectAttempts (3)
    const strat = capturedOpts?.socket && 'reconnectStrategy' in capturedOpts.socket
      ? capturedOpts.socket.reconnectStrategy
      : undefined;
    expect(typeof strat).toBe('function');
    if (typeof strat === 'function') {
      expect(strat(0, new Error('retry'))).toBe(100);
      expect(strat(1, new Error('retry'))).toBe(200);
      expect(strat(2, new Error('retry'))).toBe(400);
      expect(strat(3, new Error('retry'))).toBe(false);
    }

    // Reconnecting & ping-failure visibility when open client drops
    const dropping = createFakeRedisClient({ failPing: true });
    const dropMgr = new RedisClientManager(() => cfg, logger, () => dropping.client);
    expect(await dropMgr.connect()).toBe(true);
    dropping.client.emit('reconnecting');
    expect(dropMgr.getStatus().status).toBe('reconnecting');
    dropping.client.emit('ready');
    const health = await dropMgr.checkHealth();
    expect(health.connected).toBe(false);
    expect(health.status).toBe('disconnected');
    expect(health.lastError).toContain('PING_TIMEOUT');
    await dropMgr.disconnect();
  });

  it('uses a dedicated Pub/Sub subscriber, re-subscribes on reconnect, and closes cleanly on disconnect', async () => {
    const channelBus = new Map<string, Set<(msg: string, ch: string) => void>>();
    const duplicateClients: Array<RedisRawClient & EventEmitter & { unsubscribed: number; closed: number }> = [];

    const mainEmitter = new EventEmitter();
    const mainClient = Object.assign(mainEmitter, {
      isOpen: false,
      isReady: false,
      async connect() {
        mainClient.isOpen = true;
        mainClient.isReady = true;
        mainEmitter.emit('ready');
        return mainClient;
      },
      async close() {
        mainClient.isOpen = false;
        mainClient.isReady = false;
      },
      destroy() {
        mainClient.isOpen = false;
        mainClient.isReady = false;
      },
      duplicate() {
        const subEmitter = new EventEmitter();
        const sub = Object.assign(subEmitter, {
          isOpen: false,
          isReady: false,
          unsubscribed: 0,
          closed: 0,
          async connect() {
            sub.isOpen = true;
            sub.isReady = true;
            subEmitter.emit('ready');
            return sub;
          },
          async subscribe(channel: string, listener: (msg: string, ch: string) => void) {
            let set = channelBus.get(channel);
            if (!set) {
              set = new Set();
              channelBus.set(channel, set);
            }
            set.add(listener);
          },
          async unsubscribe() {
            sub.unsubscribed += 1;
            channelBus.clear();
          },
          async close() {
            sub.closed += 1;
            sub.isOpen = false;
            sub.isReady = false;
          },
          destroy() {
            sub.isOpen = false;
            sub.isReady = false;
          },
          async get() { return null; },
          async set() { return 'OK'; },
          async del() { return 0; },
          async exists() { return 0; },
          async expire() { return 0; },
          async ttl() { return -2; },
          async ping() { return 'PONG'; },
          async eval() { return 0; },
        });
        duplicateClients.push(sub as unknown as RedisRawClient & EventEmitter & { unsubscribed: number; closed: number });
        return sub as unknown as RedisRawClient;
      },
      async publish(channel: string, msg: string) {
        const set = channelBus.get(channel);
        if (!set) return 0;
        for (const fn of set) fn(msg, channel);
        return set.size;
      },
      async get() { return null; },
      async set() { return 'OK'; },
      async del() { return 0; },
      async exists() { return 0; },
      async expire() { return 0; },
      async ttl() { return -2; },
      async ping() { return 'PONG'; },
      async eval() { return 0; },
    }) as unknown as RedisRawClient;

    const mgr = new RedisClientManager(
      () => ({ enabled: true, url: 'redis://localhost:6379' }),
      logger,
      () => mainClient
    );

    const received: string[] = [];
    await mgr.subscribe('chan:1', (msg) => received.push(msg));
    expect(await mgr.connect()).toBe(true);
    expect(duplicateClients).toHaveLength(1);

    await mgr.publish('chan:1', 'hello');
    expect(received).toEqual(['hello']);

    // Simulate subscriber reconnect -> drops old server subscriptions and re-subscribes cleanly
    const sub = duplicateClients[0]!;
    channelBus.clear();
    sub.emit('reconnecting');
    sub.emit('ready');
    await Promise.resolve();
    await mgr.publish('chan:1', 'after-reconnect');
    expect(received).toEqual(['hello', 'after-reconnect']);

    await mgr.disconnect();
    expect(sub.unsubscribed).toBe(1);
    expect(sub.closed).toBe(1);
  });
});
