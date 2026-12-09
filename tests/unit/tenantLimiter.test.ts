import { describe, expect, it } from 'vitest';
import { TenantConcurrencyLimiter } from '../../src/traffic/tenantLimiter.js';

describe('TenantConcurrencyLimiter', () => {
  it('enforces per-tenant concurrency limits independently and cleans up safely', () => {
    const limiter = new TenantConcurrencyLimiter();

    expect(limiter.tryAcquire('tenant-a', 2)).toBe(true);
    expect(limiter.tryAcquire('tenant-a', 2)).toBe(true);
    expect(limiter.tryAcquire('tenant-a', 2)).toBe(false);
    expect(limiter.getActiveCount('tenant-a')).toBe(2);

    // Tenant B remains unaffected
    expect(limiter.tryAcquire('tenant-b', 1)).toBe(true);
    expect(limiter.getActiveCount('tenant-b')).toBe(1);

    limiter.release('tenant-a');
    expect(limiter.getActiveCount('tenant-a')).toBe(1);
    expect(limiter.tryAcquire('tenant-a', 2)).toBe(true);

    // Extra releases never make active counts negative
    limiter.release('tenant-b');
    limiter.release('tenant-b');
    expect(limiter.getActiveCount('tenant-b')).toBe(0);
  });
});
