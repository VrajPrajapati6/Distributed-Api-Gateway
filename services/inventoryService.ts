import { pathToFileURL } from 'node:url';
import { sendJson, startLightweightService, type RunningService } from './shared/createServiceServer.js';

export function startInventoryService(port = 4004): Promise<RunningService> {
  const stock = new Map([['sku-1', 42], ['sku-2', 15]]);

  return startLightweightService({
    name: 'inventory-service',
    port,
    routes: [
      {
        method: 'GET',
        pattern: '/inventory/stream',
        handler: async ({ query, req, res }) => {
          const chunks = Number(query.get('chunks') ?? 4);
          const intervalMs = Number(query.get('intervalMs') ?? 15);
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Transfer-Encoding': 'chunked' });
          for (let i = 0; i < chunks && !req.destroyed && !res.destroyed; i++) {
            res.write(`chunk-${i}\n`);
            await new Promise((r) => setTimeout(r, intervalMs));
          }
          res.end();
        },
      },
      {
        method: 'GET',
        pattern: /^\/inventory\/([^/]+)$/,
        handler: ({ pathname, res }) => {
          const sku = pathname.split('/')[2] ?? '';
          const quantity = stock.get(sku);
          if (quantity === undefined) return sendJson(res, 404, { service: 'inventory-service', error: 'SKU_NOT_FOUND' });
          sendJson(res, 200, { service: 'inventory-service', sku, quantity });
        },
      },
      {
        method: 'POST',
        pattern: '/inventory/reserve',
        handler: async ({ readJson, res }) => {
          const body = await readJson<{ sku?: string; quantity?: number }>();
          const sku = body.sku ?? 'sku-1';
          const qty = body.quantity ?? 1;
          const current = stock.get(sku) ?? 0;
          if (current < qty) return sendJson(res, 409, { service: 'inventory-service', error: 'INSUFFICIENT_STOCK' });
          stock.set(sku, current - qty);
          sendJson(res, 200, { service: 'inventory-service', sku, reserved: qty, remaining: current - qty });
        },
      },
    ],
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  startInventoryService(Number(process.env.PORT ?? 4004)).then((s) => console.log(`${s.name} at ${s.baseUrl}`));
}
