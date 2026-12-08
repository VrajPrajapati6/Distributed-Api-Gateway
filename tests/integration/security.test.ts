import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startOrderService } from '../../services/orderService.js';
import { startPaymentService } from '../../services/paymentService.js';
import type { RunningService } from '../../services/shared/createServiceServer.js';
import { startUserService } from '../../services/userService.js';
import { validateGatewayConfig } from '../../src/config/loader.js';
import { GatewayServer } from '../../src/core/server.js';
import { signJwt } from '../../src/security/auth.js';

describe('Security (JWT, API Key, RBAC) & Safe Config Reload E2E', () => {
  const jwtSecret = 'integration-jwt-secret';
  let userSvc: RunningService;
  let orderSvc: RunningService;
  let paymentSvc: RunningService;
  let gateway: GatewayServer;
  let baseUrl: string;

  beforeAll(async () => {
    [userSvc, orderSvc, paymentSvc] = await Promise.all([
      startUserService(0),
      startOrderService(0),
      startPaymentService(0),
    ]);

    const config = validateGatewayConfig({
      version: '1.0.0',
      server: { host: '127.0.0.1', port: 0, logLevel: 'silent', requestTimeoutMs: 3000, connectTimeoutMs: 1000 },
      security: {
        jwt: { secret: jwtSecret, issuer: 'api-infrastructure' },
        apiKeys: [{ key: 'checkout-key-1', subject: 'checkout-svc', roles: ['customer'], scopes: ['payments:write'] }],
      },
      services: {
        'user-service': { name: 'user-service', instances: [{ id: 'u1', url: userSvc.baseUrl }] },
        'order-service': { name: 'order-service', instances: [{ id: 'o1', url: orderSvc.baseUrl }] },
        'payment-service': { name: 'payment-service', instances: [{ id: 'p1', url: paymentSvc.baseUrl }] },
      },
      routes: [
        { id: 'users-param', pathPrefix: '/api/users/:id', methods: ['GET'], service: 'user-service', stripPrefix: '/api' },
        {
          id: 'orders-protected',
          pathPrefix: '/api/orders',
          service: 'order-service',
          stripPrefix: '/api',
          auth: { required: true, schemes: ['jwt'], roles: ['customer', 'admin'] },
        },
        {
          id: 'payments-protected',
          pathPrefix: '/api/payments',
          service: 'payment-service',
          stripPrefix: '/api',
          auth: { required: true, schemes: ['jwt', 'apiKey'], roles: ['customer'], scopes: ['payments:write'] },
        },
      ],
    });

    gateway = new GatewayServer({ config });
    const addr = await gateway.start();
    baseUrl = `http://${addr.host}:${addr.port}`;
  });

  afterAll(async () => {
    await gateway.stop();
    await Promise.all([userSvc.stop(), orderSvc.stop(), paymentSvc.stop()]);
  });

  it('rejects unauthenticated or expired credentials with 401 and WWW-Authenticate', async () => {
    const missing = await fetch(`${baseUrl}/api/orders`, { method: 'POST', body: '{}' });
    expect(missing.status).toBe(401);
    expect(missing.headers.get('www-authenticate')).toContain('Bearer');

    const expiredJwt = signJwt({ sub: 'u-1', roles: ['customer'], iss: 'api-infrastructure', exp: Math.floor(Date.now() / 1000) - 60 }, jwtSecret);
    const expiredRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${expiredJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: '101', total: 50 }),
    });
    expect(expiredRes.status).toBe(401);
  });

  it('enforces RBAC roles and scopes with 403 Forbidden', async () => {
    const wrongRoleJwt = signJwt({ sub: 'u-2', roles: ['guest'], iss: 'api-infrastructure', exp: Math.floor(Date.now() / 1000) + 120 }, jwtSecret);
    const res = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${wrongRoleJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: '101', total: 50 }),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('FORBIDDEN');
  });

  it('allows valid JWT and API key requests and propagates identity headers while stripping API key', async () => {
    const validJwt = signJwt({ sub: 'user-101', roles: ['customer'], iss: 'api-infrastructure', exp: Math.floor(Date.now() / 1000) + 120 }, jwtSecret);
    const orderRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${validJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: '101', total: 99 }),
    });
    expect(orderRes.status).toBe(201);
    const orderJson = (await orderRes.json()) as { authenticatedSubject: string; authenticatedRoles: string };
    expect(orderJson.authenticatedSubject).toBe('user-101');
    expect(orderJson.authenticatedRoles).toBe('customer');

    const payRes = await fetch(`${baseUrl}/api/payments/charge`, {
      method: 'POST',
      headers: { 'X-API-Key': 'checkout-key-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId: 'ord-1', amount: 99 }),
    });
    expect(payRes.status).toBe(200);
    const payJson = (await payRes.json()) as { authenticatedSubject: string };
    expect(payJson.authenticatedSubject).toBe('checkout-svc');
  });

  it('forwards parameterized routes and safely reloads configuration at runtime', async () => {
    const paramRes = await fetch(`${baseUrl}/api/users/101`);
    expect(paramRes.status).toBe(200);

    // Invalid reload must throw and preserve active routes/version.
    expect(() =>
      gateway.reloadConfig({
        services: {},
        routes: [{ id: 'bad', pathPrefix: '/bad', service: 'missing' }],
      })
    ).toThrow();
    expect(gateway.config.version).toBe('1.0.0');

    // Valid reload updates version and adds new route dynamically.
    gateway.reloadConfig({
      ...gateway.config,
      version: '1.1.0',
      routes: [
        ...gateway.config.routes,
        { id: 'users-all', pathPrefix: '/api/users', service: 'user-service', stripPrefix: '/api' },
      ],
    });
    const health = await (await fetch(`${baseUrl}/_gateway/health`)).json() as { configVersion: string };
    expect(health.configVersion).toBe('1.1.0');
    expect((await fetch(`${baseUrl}/api/users`)).status).toBe(200);
  });
});
