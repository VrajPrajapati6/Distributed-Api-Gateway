import { describe, expect, it } from 'vitest';
import { StaticServiceRegistry } from '../../src/core/registry.js';
import { HealthChecker } from '../../src/traffic/healthChecker.js';
import { StructuredLogger } from '../../src/utils/logger.js';

describe('HealthChecker', () => {
  it('marks instance unhealthy after failureThreshold and recovers after recoveryThreshold', async () => {
    let healthyMode = false;
    const registry = new StaticServiceRegistry({
      svc: { name: 'svc', instances: [{ id: 'i1', url: 'http://127.0.0.1:4999' }] },
    });
    const inst = registry.getService('svc')!.instances[0]!;
    const checker = new HealthChecker(
      registry,
      () => ({ enabled: true, path: '/health', timeoutMs: 200, failureThreshold: 2, recoveryThreshold: 2 }),
      new StructuredLogger('silent'),
      async () => healthyMode
    );

    await checker.runCheckCycle();
    expect(inst.healthy).toBe(true);

    await checker.runCheckCycle();
    expect(inst.healthy).toBe(false);

    healthyMode = true;
    await checker.runCheckCycle();
    expect(inst.healthy).toBe(false);

    await checker.runCheckCycle();
    expect(inst.healthy).toBe(true);
  });

  it('skips overlapping checks while an instance probe is already in flight', async () => {
    let probeCount = 0;
    let resolveProbe!: (ok: boolean) => void;

    const registry = new StaticServiceRegistry({
      svc: { name: 'svc', instances: [{ id: 'i1', url: 'http://127.0.0.1:4999' }] },
    });
    const inst = registry.getService('svc')!.instances[0]!;
    const cfg = { enabled: true, path: '/health', timeoutMs: 100, failureThreshold: 1, recoveryThreshold: 1 };
    const checker = new HealthChecker(
      registry,
      () => cfg,
      new StructuredLogger('silent'),
      () => {
        probeCount += 1;
        return new Promise<boolean>((resolve) => { resolveProbe = resolve; });
      }
    );

    const first = checker.checkInstance(inst, '/health', cfg);
    const second = checker.checkInstance(inst, '/health', cfg);
    expect(probeCount).toBe(1);

    resolveProbe(false);
    await Promise.all([first, second]);
    expect(inst.healthy).toBe(false);
  });
});
