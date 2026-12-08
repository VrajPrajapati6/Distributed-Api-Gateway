import { pathToFileURL } from 'node:url';
import { sendJson, startLightweightService, type RunningService } from './shared/createServiceServer.js';

export function startPaymentService(port = 4003): Promise<RunningService> {
  return startLightweightService({
    name: 'payment-service',
    port,
    routes: [
      {
        method: 'POST',
        pattern: '/payments/charge',
        handler: async ({ readJson, headers, res }) => {
          const body = await readJson<{ orderId?: string; amount?: number; currency?: string }>();
          sendJson(res, 200, {
            service: 'payment-service',
            transactionId: 'tx-9001',
            status: 'AUTHORIZED',
            orderId: body.orderId ?? 'ord-1',
            amount: body.amount ?? 49.99,
            currency: body.currency ?? 'USD',
            traceId: headers['x-trace-id'],
            authenticatedSubject: headers['x-auth-subject'],
            authenticatedRoles: headers['x-auth-roles'],
          });
        },
      },
      {
        method: 'GET',
        pattern: '/payments/fail',
        handler: ({ res }) => sendJson(res, 500, { service: 'payment-service', error: 'PAYMENT_PROCESSOR_FAILURE' }),
      },
      {
        method: 'GET',
        pattern: '/payments/slow',
        handler: async ({ query, req, res }) => {
          const delayMs = Number(query.get('delayMs') ?? 500);
          await new Promise<void>((r) => {
            const t = setTimeout(r, delayMs);
            req.on('close', () => { clearTimeout(t); r(); });
          });
          if (!req.destroyed && !res.writableEnded) sendJson(res, 200, { service: 'payment-service', ok: true, delayedMs: delayMs });
        },
      },
    ],
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  startPaymentService(Number(process.env.PORT ?? 4003)).then((s) => console.log(`${s.name} at ${s.baseUrl}`));
}
