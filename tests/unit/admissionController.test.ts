import http from 'node:http';
import { describe, expect, it } from 'vitest';
import { validateGatewayConfig } from '../../src/config/loader.js';
import { createRequestContext } from '../../src/core/context.js';
import { ServiceUnavailableError } from '../../src/core/errors.js';
import { PipelineEngine } from '../../src/core/middleware.js';
import { gatewayAdmissionMiddleware, serviceAdmissionMiddleware } from '../../src/middleware/core.js';
import { AdmissionController } from '../../src/traffic/admissionController.js';

function makeContext(serviceName = 'user-service') {
  const req = new http.IncomingMessage({ remoteAddress: '127.0.0.1' } as never);
  req.method = 'GET';
  req.url = '/api/users';
  req.headers = { host: 'localhost:8080' };
  const res = new http.ServerResponse(req);
  const ctx = createRequestContext(req, res);
  ctx.route = {
    config: { id: 'users', pathPrefix: '/api/users', service: serviceName },
    upstreamPath: '/users',
    params: {},
  };
  return ctx;
}

describe('AdmissionController', () => {
  it('enforces gateway and independent per-service capacities and clamps releases at zero', () => {
    const admission = new AdmissionController();

    expect(admission.tryAcquireGateway(2)).toBe(true);
    expect(admission.tryAcquireGateway(2)).toBe(true);
    expect(admission.tryAcquireGateway(2)).toBe(false);
    expect(admission.getGatewayActive()).toBe(2);

    admission.releaseGateway();
    admission.releaseGateway();
    admission.releaseGateway(); // Extra release must never go negative
    expect(admission.getGatewayActive()).toBe(0);

    expect(admission.tryAcquireService('orders', 1)).toBe(true);
    expect(admission.tryAcquireService('orders', 1)).toBe(false);
    expect(admission.tryAcquireService('payments', 1)).toBe(true);
    expect(admission.getServiceActive('orders')).toBe(1);
    expect(admission.getServiceActive('payments')).toBe(1);

    admission.releaseService('orders');
    admission.releaseService('orders');
    expect(admission.getServiceActive('orders')).toBe(0);
    expect(admission.getServiceActive('payments')).toBe(1);
  });

  it('releases gateway and service admission slots once across completion and downstream errors', async () => {
    const admission = new AdmissionController();
    const cfg = validateGatewayConfig({
      server: { maxConcurrentRequests: 1 },
      services: {
        'user-service': { name: 'user-service', maxConcurrentRequests: 1, instances: [{ id: 'u1', url: 'http://127.0.0.1:4001' }] },
      },
      routes: [{ id: 'users', pathPrefix: '/api/users', service: 'user-service' }],
    });

    const selector = {
      getService: (name: string) => (name === 'user-service' ? { name, instances: [], preserveHostHeader: false, maxConcurrentRequests: 1 } : undefined),
      selectInstance: () => { throw new Error('unused'); },
    };

    const failingPipeline = new PipelineEngine()
      .use(gatewayAdmissionMiddleware(() => cfg, admission))
      .use(serviceAdmissionMiddleware(selector, admission))
      .use(async () => {
        expect(admission.getGatewayActive()).toBe(1);
        expect(admission.getServiceActive('user-service')).toBe(1);
        throw new Error('downstream failure');
      });

    await expect(failingPipeline.execute(makeContext())).rejects.toThrow('downstream failure');
    expect(admission.getGatewayActive()).toBe(0);
    expect(admission.getServiceActive('user-service')).toBe(0);

    // Subsequent admission works cleanly after error cleanup
    const okPipeline = new PipelineEngine()
      .use(gatewayAdmissionMiddleware(() => cfg, admission))
      .use(serviceAdmissionMiddleware(selector, admission))
      .use(async () => {
        // Attempting another acquire while active must fail with 503
        const secondPipeline = new PipelineEngine().use(gatewayAdmissionMiddleware(() => cfg, admission));
        await expect(secondPipeline.execute(makeContext())).rejects.toThrow(ServiceUnavailableError);
      });

    await okPipeline.execute(makeContext());
    expect(admission.getGatewayActive()).toBe(0);
    expect(admission.getServiceActive('user-service')).toBe(0);
  });
});
