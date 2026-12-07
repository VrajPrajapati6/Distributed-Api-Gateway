import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateGatewayConfig } from '../../src/config/loader.js';
import { GatewayServer } from '../../src/core/server.js';
import { startTestHarness, type TestHarness } from './testHarness.js';

describe('Gateway failure modes and resilience', () => {
  let harness: TestHarness;

  beforeAll(async () => {
    harness = await startTestHarness({ requestTimeoutMs: 250 });
  });

  afterAll(async () => {
    await harness.stop();
  });

  it('returns 404 ROUTE_NOT_FOUND for unregistered paths', async () => {
    const res = await fetch(`${harness.gatewayUrl}/api/unknown/resource`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string; requestId: string } };
    expect(body.error.code).toBe('ROUTE_NOT_FOUND');
    expect(body.error.requestId).toBeTruthy();
  });

  it('returns 405 METHOD_NOT_ALLOWED with Allow header when method is disallowed', async () => {
    const config = validateGatewayConfig({
      server: {
        host: '127.0.0.1',
        port: 0,
        requestTimeoutMs: 2000,
        keepAliveTimeoutMs: 60000,
        headersTimeoutMs: 60000,
        shutdownTimeoutMs: 2000,
        logLevel: 'silent',
      },
      services: {
        'user-service': {
          name: 'user-service',
          instances: [{ id: 'u1', url: harness.services.user!.baseUrl }],
        },
      },
      routes: [
        {
          id: 'users-ro',
          pathPrefix: '/api/users',
          methods: ['GET'],
          service: 'user-service',
          stripPrefix: '/api',
        },
      ],
    });
    const gw = new GatewayServer({ config });
    const addr = await gw.start();

    try {
      const res = await fetch(`http://${addr.host}:${addr.port}/api/users`, {
        method: 'POST',
      });
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('GET');
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('METHOD_NOT_ALLOWED');
    } finally {
      await gw.stop();
    }
  });

  it('passes through backend 500 responses without crashing', async () => {
    const res = await fetch(`${harness.gatewayUrl}/api/payments/fail`);
    expect(res.status).toBe(500);
    const body = (await res.json()) as { service: string; error: string };
    expect(body.service).toBe('payment-service');
    expect(body.error).toBe('PAYMENT_PROCESSOR_FAILURE');
  });

  it('returns 504 GATEWAY_TIMEOUT when backend exceeds request deadline', async () => {
    const res = await fetch(`${harness.gatewayUrl}/api/payments/slow?delayMs=800`);
    expect(res.status).toBe(504);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('GATEWAY_TIMEOUT');
  });

  it('returns 502 BAD_GATEWAY when upstream service is down and keeps serving other routes', async () => {
    // Stop notification service to simulate a crashed/unreachable backend.
    await harness.services.notification!.stop();

    const downRes = await fetch(`${harness.gatewayUrl}/api/notifications`);
    expect(downRes.status).toBe(502);
    const downBody = (await downRes.json()) as { error: { code: string } };
    expect(downBody.error.code).toBe('BAD_GATEWAY');

    // Verify gateway process remains completely healthy for other backends.
    const healthyRes = await fetch(`${harness.gatewayUrl}/api/users/101`);
    expect(healthyRes.status).toBe(200);
  });
});
