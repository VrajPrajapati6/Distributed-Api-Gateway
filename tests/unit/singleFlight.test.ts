import { describe, expect, it } from 'vitest';
import { ClientAbortedError, GatewayTimeoutError } from '../../src/core/errors.js';
import {
  ACQUIRE_LOCK_LUA,
  buildDistributedLockKey,
  DistributedLock,
  RELEASE_LOCK_LUA,
  SingleFlightCoordinator,
} from '../../src/traffic/singleFlight.js';

describe('SingleFlightCoordinator', () => {
  it('elects one leader, lets followers wait safely, and isolates follower abort', async () => {
    const sf = new SingleFlightCoordinator();
    const leaderAc = new AbortController();
    const follower1Ac = new AbortController();
    const follower2Ac = new AbortController();

    const leader = sf.acquireOrWait('key-1', leaderAc.signal, () => 1000);
    const f1 = sf.acquireOrWait('key-1', follower1Ac.signal, () => 1000);
    const f2 = sf.acquireOrWait('key-1', follower2Ac.signal, () => 1000);

    expect(leader.isLeader).toBe(true);
    expect(f1.isLeader).toBe(false);
    expect(f2.isLeader).toBe(false);
    expect(sf.inFlightCount).toBe(1);

    if (f1.isLeader || f2.isLeader || !leader.isLeader) throw new Error('Unexpected role');

    // Follower 1 cancels; leader and follower 2 continue normally.
    const f1Wait = f1.wait();
    const f2Wait = f2.wait();
    follower1Ac.abort(new ClientAbortedError('Follower disconnected'));
    await expect(f1Wait).rejects.toThrow(ClientAbortedError);
    expect(leaderAc.signal.aborted).toBe(false);

    leader.release();
    await expect(f2Wait).resolves.toBeUndefined();
    expect(sf.inFlightCount).toBe(0);
  });

  it('enforces follower wait deadline without disturbing the active flight', async () => {
    const sf = new SingleFlightCoordinator();
    const leader = sf.acquireOrWait('key-timeout', new AbortController().signal, () => 1000);
    const follower = sf.acquireOrWait('key-timeout', new AbortController().signal, () => 25);

    expect(leader.isLeader).toBe(true);
    expect(follower.isLeader).toBe(false);
    if (follower.isLeader || !leader.isLeader) throw new Error('Unexpected role');

    await expect(follower.wait()).rejects.toThrow(GatewayTimeoutError);
    expect(sf.inFlightCount).toBe(1);
    leader.release();
    expect(sf.inFlightCount).toBe(0);
  });

  it('deduplicates SWR background refreshes and cancels them cleanly on shutdown', async () => {
    const sf = new SingleFlightCoordinator();
    let started = 0;
    let aborted = false;

    const scheduled1 = sf.triggerBackgroundRefresh('swr-key', (signal) => new Promise((resolve) => {
      started += 1;
      signal.addEventListener('abort', () => {
        aborted = true;
        resolve();
      }, { once: true });
    }));
    const scheduled2 = sf.triggerBackgroundRefresh('swr-key', async () => {
      started += 1;
    });

    expect(scheduled1).toBe(true);
    expect(scheduled2).toBe(false);
    expect(started).toBe(1);
    expect(sf.refreshCount).toBe(1);

    await sf.shutdown(500);
    expect(aborted).toBe(true);
    expect(sf.refreshCount).toBe(0);
  });
});

describe('DistributedLock', () => {
  it('enforces mutual exclusion, unique ownership verification, TTL expiration, and safe release', async () => {
    let nowMs = 1_000;
    const locks = new Map<string, { token: string; expiresAtMs: number }>();

    const fakeRedis = {
      async eval(script: string, keys: string[] = [], args: Array<string | number> = []) {
        const key = keys[0]!;
        const current = locks.get(key);
        if (current && nowMs >= current.expiresAtMs) locks.delete(key);

        if (script === ACQUIRE_LOCK_LUA) {
          if (locks.has(key)) return 0;
          locks.set(key, { token: String(args[0]), expiresAtMs: nowMs + Number(args[1]) });
          return 1;
        }
        if (script === RELEASE_LOCK_LUA) {
          const entry = locks.get(key);
          if (entry && entry.token === String(args[0])) {
            locks.delete(key);
            return 1;
          }
          return 0;
        }
        throw new Error('Unexpected script');
      },
    };

    const lockA = new DistributedLock(fakeRedis, 500);
    const lockB = new DistributedLock(fakeRedis, 500);
    expect(buildDistributedLockKey('k:secret').startsWith('sf:')).toBe(true);

    const tokenA = await lockA.tryAcquire('cache-key-1', 100);
    expect(tokenA).toBeTruthy();
    expect(await lockB.tryAcquire('cache-key-1', 100)).toBeNull();

    // Wrong token cannot delete A's lock
    expect(await lockB.release('cache-key-1', 'wrong-token')).toBe(false);
    expect(await lockB.tryAcquire('cache-key-1', 100)).toBeNull();

    // Advance past lock TTL -> B acquires new token; late release by A cannot delete B's lock!
    nowMs += 150;
    const tokenB = await lockB.tryAcquire('cache-key-1', 100);
    expect(tokenB).toBeTruthy();
    expect(tokenB).not.toBe(tokenA);
    expect(await lockA.release('cache-key-1', tokenA!)).toBe(false);
    expect(await lockB.release('cache-key-1', tokenB!)).toBe(true);
    expect(locks.size).toBe(0);

    // Release swallows Redis errors safely, while tryAcquire surfaces unavailability
    const broken = new DistributedLock({
      async eval() { throw new Error('REDIS_DOWN'); },
    }, 50);
    await expect(broken.tryAcquire('k', 100)).rejects.toThrow(/REDIS_DOWN/);
    expect(await broken.release('k', 'tok')).toBe(false);
  });
});
