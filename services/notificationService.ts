import { pathToFileURL } from 'node:url';
import { sendJson, startLightweightService, type RunningService } from './shared/createServiceServer.js';

export function startNotificationService(port = 4005): Promise<RunningService> {
  const sent: Array<{ id: string; channel: string; recipient: string; message: string }> = [];

  return startLightweightService({
    name: 'notification-service',
    port,
    routes: [
      { method: 'GET', pattern: '/notifications', handler: ({ res }) => sendJson(res, 200, { service: 'notification-service', notifications: sent }) },
      {
        method: 'POST',
        pattern: '/notifications/send',
        handler: async ({ readJson, res }) => {
          const body = await readJson<{ channel?: string; recipient?: string; message?: string }>();
          const queued = {
            id: `notif-${sent.length + 1}`,
            channel: body.channel ?? 'email',
            recipient: body.recipient ?? 'alice@example.com',
            message: body.message ?? 'Order confirmed',
          };
          sent.push(queued);
          sendJson(res, 202, { service: 'notification-service', queued });
        },
      },
    ],
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  startNotificationService(Number(process.env.PORT ?? 4005)).then((s) => console.log(`${s.name} at ${s.baseUrl}`));
}
