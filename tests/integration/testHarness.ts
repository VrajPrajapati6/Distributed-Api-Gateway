import { validateGatewayConfig } from '../../src/config/loader.js';
import type { GatewayConfig } from '../../src/config/types.js';
import type { MiddlewareInput } from '../../src/core/middleware.js';
import { GatewayServer } from '../../src/core/server.js';
import { startInventoryService } from '../../services/inventoryService.js';
import { startNotificationService } from '../../services/notificationService.js';
import { startOrderService } from '../../services/orderService.js';
import { startPaymentService } from '../../services/paymentService.js';
import { startUserService } from '../../services/userService.js';
import type { RunningService } from '../../services/shared/createServiceServer.js';

export interface TestHarness {
  gateway: GatewayServer;
  gatewayUrl: string;
  services: Record<string, RunningService>;
  stop(): Promise<void>;
}

export async function startTestHarness(options?: {
  requestTimeoutMs?: number;
  routeStageMiddlewares?: MiddlewareInput[];
}): Promise<TestHarness> {
  const [user, order, payment, inventory, notification] = await Promise.all([
    startUserService(0),
    startOrderService(0),
    startPaymentService(0),
    startInventoryService(0),
    startNotificationService(0),
  ]);

  const config: GatewayConfig = validateGatewayConfig({
    server: {
      host: '127.0.0.1',
      port: 0,
      requestTimeoutMs: options?.requestTimeoutMs ?? 5000,
      keepAliveTimeoutMs: 60000,
      headersTimeoutMs: 60000,
      shutdownTimeoutMs: 2000,
      logLevel: 'silent',
    },
    services: {
      'user-service': {
        name: 'user-service',
        instances: [{ id: 'user-1', url: user.baseUrl }],
      },
      'order-service': {
        name: 'order-service',
        instances: [{ id: 'order-1', url: order.baseUrl }],
      },
      'payment-service': {
        name: 'payment-service',
        instances: [{ id: 'payment-1', url: payment.baseUrl }],
      },
      'inventory-service': {
        name: 'inventory-service',
        instances: [{ id: 'inventory-1', url: inventory.baseUrl }],
      },
      'notification-service': {
        name: 'notification-service',
        instances: [{ id: 'notification-1', url: notification.baseUrl }],
      },
    },
    routes: [
      { id: 'users-api', pathPrefix: '/api/users', service: 'user-service', stripPrefix: '/api' },
      { id: 'orders-api', pathPrefix: '/api/orders', service: 'order-service', stripPrefix: '/api' },
      { id: 'payments-api', pathPrefix: '/api/payments', service: 'payment-service', stripPrefix: '/api' },
      { id: 'inventory-api', pathPrefix: '/api/inventory', service: 'inventory-service', stripPrefix: '/api' },
      { id: 'notifications-api', pathPrefix: '/api/notifications', service: 'notification-service', stripPrefix: '/api' },
    ],
  });

  const gateway = new GatewayServer({
    config,
    routeStageMiddlewares: options?.routeStageMiddlewares,
  });
  const addr = await gateway.start();

  const services: Record<string, RunningService> = {
    user,
    order,
    payment,
    inventory,
    notification,
  };

  return {
    gateway,
    gatewayUrl: `http://${addr.host}:${addr.port}`,
    services,
    async stop() {
      await gateway.stop();
      await Promise.all(Object.values(services).map((s) => s.stop()));
    },
  };
}
