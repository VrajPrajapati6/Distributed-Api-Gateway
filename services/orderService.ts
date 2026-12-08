import { pathToFileURL } from 'node:url';
import { sendJson, startLightweightService, type RunningService } from './shared/createServiceServer.js';

export function startOrderService(port = 4002): Promise<RunningService> {
  const orders = new Map([['ord-1', { id: 'ord-1', userId: '101', total: 49.99, status: 'CONFIRMED' }]]);

  return startLightweightService({
    name: 'order-service',
    port,
    routes: [
      {
        method: 'GET',
        pattern: '/orders',
        handler: ({ query, res }) => {
          const uid = query.get('userId');
          sendJson(res, 200, { service: 'order-service', orders: [...orders.values()].filter((o) => !uid || o.userId === uid) });
        },
      },
      {
        method: 'POST',
        pattern: '/orders',
        handler: async ({ readJson, headers, res }) => {
          const body = await readJson<{ id?: string; userId?: string; total?: number }>();
          const id = body.id ?? `ord-${orders.size + 1}`;
          const order = { id, userId: body.userId ?? '101', total: body.total ?? 100, status: 'CREATED' };
          orders.set(id, order);
          sendJson(res, 201, {
            service: 'order-service',
            order,
            requestId: headers['x-request-id'],
            authenticatedSubject: headers['x-auth-subject'],
            authenticatedRoles: headers['x-auth-roles'],
          });
        },
      },
      {
        method: 'GET',
        pattern: '/orders/slow',
        handler: async ({ query, req, res }) => {
          const delayMs = Number(query.get('delayMs') ?? 300);
          await new Promise<void>((r) => {
            const t = setTimeout(r, delayMs);
            req.on('close', () => { clearTimeout(t); r(); });
          });
          if (!req.destroyed && !res.writableEnded) sendJson(res, 200, { service: 'order-service', delayedMs: delayMs });
        },
      },
      {
        method: 'GET',
        pattern: /^\/orders\/([^/]+)$/,
        handler: ({ pathname, res }) => {
          const order = orders.get(pathname.split('/')[2] ?? '');
          if (!order) return sendJson(res, 404, { service: 'order-service', error: 'ORDER_NOT_FOUND' });
          sendJson(res, 200, { service: 'order-service', order });
        },
      },
    ],
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  startOrderService(Number(process.env.PORT ?? 4002)).then((s) => console.log(`${s.name} at ${s.baseUrl}`));
}
