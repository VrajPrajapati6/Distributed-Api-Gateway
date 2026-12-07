import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestHarness, type TestHarness } from './testHarness.js';

describe('Concurrency & connection pool reuse', () => {
  let harness: TestHarness;

  beforeAll(async () => {
    harness = await startTestHarness({ requestTimeoutMs: 5000 });
  });

  afterAll(async () => {
    await harness.stop();
  });

  it('handles 150 concurrent mixed-service requests and reuses pooled connections', async () => {
    const totalRequests = 150;
    const tasks = Array.from({ length: totalRequests }, async (_item, index) => {
      const bucket = index % 5;
      if (bucket === 0) {
        const res = await fetch(`${harness.gatewayUrl}/api/users/101`);
        const json = (await res.json()) as { service: string };
        return { status: res.status, service: json.service, reqId: res.headers.get('x-request-id') };
      }
      if (bucket === 1) {
        const res = await fetch(`${harness.gatewayUrl}/api/orders`);
        const json = (await res.json()) as { service: string };
        return { status: res.status, service: json.service, reqId: res.headers.get('x-request-id') };
      }
      if (bucket === 2) {
        const res = await fetch(`${harness.gatewayUrl}/api/payments/charge`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderId: `ord-${index}`, amount: 10 }),
        });
        const json = (await res.json()) as { service: string };
        return { status: res.status, service: json.service, reqId: res.headers.get('x-request-id') };
      }
      if (bucket === 3) {
        const res = await fetch(`${harness.gatewayUrl}/api/inventory/sku-1`);
        const json = (await res.json()) as { service: string };
        return { status: res.status, service: json.service, reqId: res.headers.get('x-request-id') };
      }
      const res = await fetch(`${harness.gatewayUrl}/api/notifications`);
      const json = (await res.json()) as { service: string };
      return { status: res.status, service: json.service, reqId: res.headers.get('x-request-id') };
    });

    const results = await Promise.all(tasks);
    expect(results).toHaveLength(totalRequests);
    for (const r of results) {
      expect(r.status).toBe(200);
      expect(r.reqId).toBeTruthy();
    }

    // All generated correlation IDs should be distinct.
    const uniqueReqIds = new Set(results.map((r) => r.reqId));
    expect(uniqueReqIds.size).toBe(totalRequests);

    // Pooled keep-alive agents should retain free sockets for reuse.
    const poolStats = harness.gateway.agentPool.getStats();
    expect(poolStats.length).toBe(5);
    const totalFreeSockets = poolStats.reduce((sum, p) => sum + p.freeSockets, 0);
    expect(totalFreeSockets).toBeGreaterThan(0);
  });
});
