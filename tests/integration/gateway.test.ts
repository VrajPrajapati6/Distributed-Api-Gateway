import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestHarness, type TestHarness } from './testHarness.js';

describe('API Gateway E2E across 5 backend services', () => {
  let harness: TestHarness;

  beforeAll(async () => {
    harness = await startTestHarness();
  });

  afterAll(async () => {
    await harness.stop();
  });

  it('serves gateway health endpoint directly without proxying', async () => {
    const res = await fetch(`${harness.gatewayUrl}/_gateway/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; service: string };
    expect(body.status).toBe('ok');
    expect(body.service).toBe('api-gateway');
    expect(res.headers.get('x-request-id')).toBeTruthy();
    expect(res.headers.get('x-trace-id')).toBeTruthy();
  });

  it('routes GET, POST, PUT, PATCH, and DELETE requests with bodies and status codes', async () => {
    // GET user
    const getRes = await fetch(`${harness.gatewayUrl}/api/users/101`, {
      headers: { 'x-custom-header': 'gateway-test', 'x-trace-id': 'trace-user-101' },
    });
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('x-trace-id')).toBe('trace-user-101');
    const getBody = (await getRes.json()) as {
      service: string;
      user: { id: string; name: string };
      receivedHeaders: Record<string, string>;
    };
    expect(getBody.service).toBe('user-service');
    expect(getBody.user.name).toBe('Alice');
    expect(getBody.receivedHeaders['x-custom-header']).toBe('gateway-test');
    expect(getBody.receivedHeaders['x-trace-id']).toBe('trace-user-101');
    expect(getBody.receivedHeaders['x-forwarded-for']).toBeTruthy();
    expect(getBody.receivedHeaders.via).toContain('api-gateway');

    // POST user (201)
    const createRes = await fetch(`${harness.gatewayUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: '200', name: 'Charlie', email: 'charlie@example.com' }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { user: { id: string; name: string } };
    expect(created.user).toEqual({
      id: '200',
      name: 'Charlie',
      email: 'charlie@example.com',
    });

    // PUT user (200)
    const putRes = await fetch(`${harness.gatewayUrl}/api/users/200`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Charles', email: 'charles@example.com' }),
    });
    expect(putRes.status).toBe(200);
    const updatedPut = (await putRes.json()) as { user: { name: string } };
    expect(updatedPut.user.name).toBe('Charles');

    // PATCH user (200)
    const patchRes = await fetch(`${harness.gatewayUrl}/api/users/200`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Chuck' }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { user: { name: string; email: string } };
    expect(patched.user.name).toBe('Chuck');
    expect(patched.user.email).toBe('charles@example.com');

    // DELETE user (204)
    const delRes = await fetch(`${harness.gatewayUrl}/api/users/200`, { method: 'DELETE' });
    expect(delRes.status).toBe(204);
    const verifyDeleted = await fetch(`${harness.gatewayUrl}/api/users/200`);
    expect(verifyDeleted.status).toBe(404);
  });

  it('forwards traffic to order, payment, inventory, and notification services', async () => {
    const orderRes = await fetch(`${harness.gatewayUrl}/api/orders?userId=101`);
    expect(orderRes.status).toBe(200);
    const orderJson = (await orderRes.json()) as { service: string; orders: unknown[] };
    expect(orderJson.service).toBe('order-service');
    expect(orderJson.orders.length).toBeGreaterThanOrEqual(1);

    const payRes = await fetch(`${harness.gatewayUrl}/api/payments/charge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId: 'ord-1', amount: 49.99, currency: 'USD' }),
    });
    expect(payRes.status).toBe(200);
    const payJson = (await payRes.json()) as { service: string; status: string };
    expect(payJson.service).toBe('payment-service');
    expect(payJson.status).toBe('AUTHORIZED');

    const invRes = await fetch(`${harness.gatewayUrl}/api/inventory/reserve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sku: 'sku-1', quantity: 2 }),
    });
    expect(invRes.status).toBe(200);
    const invJson = (await invRes.json()) as { service: string; remaining: number };
    expect(invJson.service).toBe('inventory-service');
    expect(invJson.remaining).toBe(40);

    const notifRes = await fetch(`${harness.gatewayUrl}/api/notifications/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'email', recipient: 'alice@example.com' }),
    });
    expect(notifRes.status).toBe(202);
    const notifJson = (await notifRes.json()) as { service: string; queued: { id: string } };
    expect(notifJson.service).toBe('notification-service');
    expect(notifJson.queued.id).toBe('notif-1');
  });

  it('executes custom route-stage middlewares and allows short-circuiting', async () => {
    const localHarness = await startTestHarness({
      routeStageMiddlewares: [
        {
          name: 'authStub',
          async handle(ctx, next) {
            if (ctx.req.headers['x-block-me'] === '1') {
              ctx.res.writeHead(403, { 'Content-Type': 'application/json' });
              ctx.res.end(JSON.stringify({ blocked: true, route: ctx.route?.config.id }));
              return;
            }
            await next();
          },
        },
      ],
    });

    try {
      const blocked = await fetch(`${localHarness.gatewayUrl}/api/users/101`, {
        headers: { 'x-block-me': '1' },
      });
      expect(blocked.status).toBe(403);
      const blockedBody = (await blocked.json()) as { blocked: boolean; route: string };
      expect(blockedBody).toEqual({ blocked: true, route: 'users-api' });

      const allowed = await fetch(`${localHarness.gatewayUrl}/api/users/101`);
      expect(allowed.status).toBe(200);
    } finally {
      await localHarness.stop();
    }
  });
});
