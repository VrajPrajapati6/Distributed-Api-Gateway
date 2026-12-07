import { startInventoryService } from './inventoryService.js';
import { startNotificationService } from './notificationService.js';
import { startOrderService } from './orderService.js';
import { startPaymentService } from './paymentService.js';
import { startUserService } from './userService.js';

async function main(): Promise<void> {
  const services = await Promise.all([
    startUserService(4001),
    startOrderService(4002),
    startPaymentService(4003),
    startInventoryService(4004),
    startNotificationService(4005),
  ]);

  for (const svc of services) {
    process.stdout.write(`[${svc.name}] listening on ${svc.baseUrl}\n`);
  }

  const shutdown = async () => {
    await Promise.all(services.map((s) => s.stop()));
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  process.stderr.write(`Failed to start test services: ${err}\n`);
  process.exit(1);
});
