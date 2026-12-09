import { describe, expect, it } from 'vitest';
import { ServiceUnavailableError } from '../../src/core/errors.js';
import { StaticServiceRegistry } from '../../src/core/registry.js';
import { LoadBalancer } from '../../src/traffic/loadBalancer.js';

function createRegistry(loadBalancing?: 'round-robin' | 'least-connections') {
  return new StaticServiceRegistry({
    orders: {
      name: 'orders',
      loadBalancing,
      instances: [
        { id: 'A', url: 'http://127.0.0.1:4101' },
        { id: 'B', url: 'http://127.0.0.1:4102' },
        { id: 'C', url: 'http://127.0.0.1:4103' },
      ],
    },
  });
}

describe('LoadBalancer', () => {
  describe('Round Robin', () => {
    it('distributes requests sequentially and wraps around', () => {
      const registry = createRegistry('round-robin');
      const lb = new LoadBalancer(registry);

      const order = Array.from({ length: 6 }, () => {
        const inst = lb.selectInstance('orders');
        lb.releaseInstance(inst);
        return inst.id;
      });
      expect(order).toEqual(['A', 'B', 'C', 'A', 'B', 'C']);
    });

    it('skips unhealthy instances, recovers when marked healthy, and handles single healthy instance', () => {
      const registry = createRegistry('round-robin');
      const lb = new LoadBalancer(registry);

      registry.setInstanceHealth('orders', 'B', false);
      const twoHealthy = Array.from({ length: 4 }, () => {
        const inst = lb.selectInstance('orders');
        lb.releaseInstance(inst);
        return inst.id;
      });
      expect(twoHealthy).toEqual(['A', 'C', 'A', 'C']);

      registry.setInstanceHealth('orders', 'C', false);
      const oneHealthy = Array.from({ length: 3 }, () => {
        const inst = lb.selectInstance('orders');
        lb.releaseInstance(inst);
        return inst.id;
      });
      expect(oneHealthy).toEqual(['A', 'A', 'A']);

      registry.setInstanceHealth('orders', 'B', true);
      expect(lb.selectInstance('orders').id).toBe('B');
    });

    it('safely handles instance list shrinking and throws 503 when none are healthy', () => {
      const registry = createRegistry('round-robin');
      const lb = new LoadBalancer(registry);

      // Advance cursor to C
      lb.releaseInstance(lb.selectInstance('orders')); // A
      lb.releaseInstance(lb.selectInstance('orders')); // B

      // Shrink list to 2 instances
      registry.registerService('orders', {
        name: 'orders',
        loadBalancing: 'round-robin',
        instances: [
          { id: 'A', url: 'http://127.0.0.1:4101' },
          { id: 'B', url: 'http://127.0.0.1:4102' },
        ],
      });
      expect(lb.selectInstance('orders').id).toBe('A');

      registry.setInstanceHealth('orders', 'A', false);
      registry.setInstanceHealth('orders', 'B', false);
      expect(() => lb.selectInstance('orders')).toThrow(ServiceUnavailableError);
    });
  });

  describe('Least Connections', () => {
    it('selects the healthy instance with fewest active connections and breaks ties deterministically', () => {
      const registry = createRegistry('least-connections');
      const lb = new LoadBalancer(registry);

      // Equal counts (0,0,0) -> deterministic A, B, C fan-out while held open
      const first = lb.selectInstance('orders');
      const second = lb.selectInstance('orders');
      const third = lb.selectInstance('orders');
      expect([first.id, second.id, third.id]).toEqual(['A', 'B', 'C']);
      expect(first.activeConnections).toBe(1);
      expect(second.activeConnections).toBe(1);
      expect(third.activeConnections).toBe(1);

      // Release B -> (A:1, B:0, C:1) -> next selects B
      lb.releaseInstance(second);
      expect(second.activeConnections).toBe(0);
      const fourth = lb.selectInstance('orders');
      expect(fourth.id).toBe('B');
      expect(fourth.activeConnections).toBe(1);
    });

    it('excludes unhealthy instances even with 0 connections and never goes negative on release', () => {
      const registry = createRegistry('least-connections');
      const lb = new LoadBalancer(registry);

      const a = lb.selectInstance('orders');
      expect(a.id).toBe('A');
      registry.setInstanceHealth('orders', 'B', false); // B has 0 connections but is unhealthy
      const next = lb.selectInstance('orders');
      expect(next.id).toBe('C');

      lb.releaseInstance(a);
      lb.releaseInstance(a); // Extra release must clamp at 0
      expect(a.activeConnections).toBe(0);

      registry.setInstanceHealth('orders', 'A', false);
      registry.setInstanceHealth('orders', 'C', false);
      expect(() => lb.selectInstance('orders')).toThrow(ServiceUnavailableError);
    });

    it('tracks EWMA latency and breaks activeConnections ties using lowest EWMA latency', () => {
      const registry = createRegistry('least-connections');
      const lb = new LoadBalancer(registry, () => 'least-connections', () => 0.5);
      const [instA, instB, instC] = registry.getService('orders')!.instances;

      // Initial sample sets EWMA directly; subsequent samples apply alpha=0.5
      lb.recordLatency(instA!, 100);
      expect(instA!.ewmaLatencyMs).toBe(100);
      lb.recordLatency(instA!, 40);
      expect(instA!.ewmaLatencyMs).toBe(70); // 0.5*40 + 0.5*100

      lb.recordLatency(instB!, 20);
      lb.recordLatency(instC!, 50);

      // Equal activeConnections (0,0,0) -> lowest EWMA (B: 20ms) wins
      const first = lb.selectInstance('orders');
      expect(first.id).toBe('B');
      // Next: A(0 conn, 70ms) vs C(0 conn, 50ms) -> C wins over A even though B has 1 conn
      const second = lb.selectInstance('orders');
      expect(second.id).toBe('C');

      lb.releaseInstance(first);
      lb.releaseInstance(second);

      // Equal EWMA preserves deterministic registration order (A before C)
      instC!.ewmaLatencyMs = 70;
      instB!.ewmaLatencyMs = 70;
      expect(lb.selectInstance('orders').id).toBe('A');
    });
  });
});
