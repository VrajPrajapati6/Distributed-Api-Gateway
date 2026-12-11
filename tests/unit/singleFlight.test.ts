import { describe, expect, it } from 'vitest';
import { ClientAbortedError, GatewayTimeoutError } from '../../src/core/errors.js';
import { SingleFlightCoordinator } from '../../src/traffic/singleFlight.js';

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
