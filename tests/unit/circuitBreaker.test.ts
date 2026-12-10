import { describe, expect, it } from 'vitest';
import { ServiceUnavailableError } from '../../src/core/errors.js';
import { StaticServiceRegistry } from '../../src/core/registry.js';
import { CircuitBreaker } from '../../src/traffic/circuitBreaker.js';
import { LoadBalancer } from '../../src/traffic/loadBalancer.js';

describe('CircuitBreaker', () => {
  function setup(overrides?: { failureThreshold?: number; cooldownMs?: number; halfOpenMaxProbes?: number }) {
    let now = 1_000;
    const registry = new StaticServiceRegistry({
      orders: {
        name: 'orders',
        instances: [
          { id: 'A', url: 'http://127.0.0.1:4101' },
          { id: 'B', url: 'http://127.0.0.1:4102' },
        ],
      },
    });
    const cb = new CircuitBreaker(
      () => ({
        enabled: true,
        failureThreshold: overrides?.failureThreshold ?? 2,
        cooldownMs: overrides?.cooldownMs ?? 500,
        halfOpenMaxProbes: overrides?.halfOpenMaxProbes ?? 1,
      }),
      () => now
    );
    const [instA, instB] = registry.getService('orders')!.instances;
    return { cb, registry, instA: instA!, instB: instB!, advance: (ms: number) => { now += ms; } };
  }

  it('transitions CLOSED -> OPEN -> HALF_OPEN -> CLOSED and isolates instances independently', () => {
    const { cb, instA, instB, advance } = setup({ failureThreshold: 2, cooldownMs: 500 });

    expect(cb.getState(instA)).toBe('CLOSED');
    cb.recordFailure(instA);
    expect(cb.getState(instA)).toBe('CLOSED');

    // Success resets failure count in CLOSED
    cb.recordSuccess(instA);
    cb.recordFailure(instA);
    expect(cb.getState(instA)).toBe('CLOSED');

    // 2 consecutive failures trip A OPEN while B remains CLOSED
    cb.recordFailure(instA);
    expect(cb.getState(instA)).toBe('OPEN');
    expect(cb.canAccept(instA)).toBe(false);
    expect(cb.getState(instB)).toBe('CLOSED');
    expect(cb.canAccept(instB)).toBe(true);

    // Before cooldown expires -> still OPEN
    advance(400);
    expect(cb.getState(instA)).toBe('OPEN');
    expect(cb.canAccept(instA)).toBe(false);

    // After cooldown expires -> HALF_OPEN
    advance(100);
    expect(cb.getState(instA)).toBe('HALF_OPEN');
    expect(cb.canAccept(instA)).toBe(true);

    // Successful probe closes circuit
    expect(cb.acquire(instA)).toBe(true);
    cb.recordSuccess(instA);
    cb.releaseProbe(instA);
    expect(cb.getState(instA)).toBe('CLOSED');
  });

  it('limits concurrent HALF_OPEN probes and reopens on probe failure', () => {
    const { cb, instA, advance } = setup({ failureThreshold: 1, cooldownMs: 100, halfOpenMaxProbes: 1 });

    cb.recordFailure(instA);
    expect(cb.getState(instA)).toBe('OPEN');

    advance(100);
    expect(cb.canAccept(instA)).toBe(true);
    expect(cb.acquire(instA)).toBe(true);
    // Second concurrent probe is blocked while first is in flight
    expect(cb.canAccept(instA)).toBe(false);

    // Failed probe reopens and restarts cooldown
    cb.recordFailure(instA);
    cb.releaseProbe(instA);
    expect(cb.getState(instA)).toBe('OPEN');
    expect(cb.canAccept(instA)).toBe(false);

    advance(50);
    expect(cb.getState(instA)).toBe('OPEN');
    advance(50);
    expect(cb.getState(instA)).toBe('HALF_OPEN');
  });

  it('integrates cleanly with LoadBalancer and clears state on reload/shutdown', () => {
    const { cb, registry, instA, instB } = setup({ failureThreshold: 1, cooldownMs: 1_000 });
    const lb = new LoadBalancer(registry, () => 'round-robin', () => 0.3, cb);

    cb.recordFailure(instA); // A is OPEN
    expect(lb.selectInstance('orders').id).toBe('B');
    expect(lb.selectInstance('orders').id).toBe('B');

    cb.recordFailure(instB); // Both OPEN -> 503
    expect(() => lb.selectInstance('orders')).toThrow(ServiceUnavailableError);

    // Clear resets circuit state
    cb.clear();
    expect(cb.getState(instA)).toBe('CLOSED');
    expect(cb.getState(instB)).toBe('CLOSED');
  });
});
