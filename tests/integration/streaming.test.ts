import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startLightweightService } from '../../services/shared/createServiceServer.js';
import { validateGatewayConfig } from '../../src/config/loader.js';
import { GatewayServer } from '../../src/core/server.js';
import { startTestHarness, type TestHarness } from './testHarness.js';

describe('Streaming & large payload forwarding', () => {
  let harness: TestHarness;

  beforeAll(async () => {
    harness = await startTestHarness();
  });

  afterAll(async () => {
    await harness.stop();
  });

  it('forwards chunked streaming responses accurately', async () => {
    const res = await fetch(`${harness.gatewayUrl}/api/inventory/stream?chunks=5&intervalMs=5`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toBe('chunk-0\nchunk-1\nchunk-2\nchunk-3\nchunk-4\n');
  });

  it('streams large request and response bodies without truncation', async () => {
    let upstreamSawAbort = false;
    const echoService = await startLightweightService({
      name: 'echo-service',
      port: 0,
      routes: [
        {
          method: 'POST',
          pattern: '/echo',
          handler: async ({ readBody, res }) => {
            const payload = await readBody();
            res.writeHead(200, {
              'Content-Type': 'application/octet-stream',
              'Content-Length': payload.length,
            });
            res.end(payload);
          },
        },
        {
          method: 'GET',
          pattern: '/echo/infinite-wait',
          handler: ({ req }) => {
            req.on('close', () => {
              upstreamSawAbort = true;
            });
          },
        },
      ],
    });

    const config = validateGatewayConfig({
      server: {
        host: '127.0.0.1',
        port: 0,
        requestTimeoutMs: 5000,
        keepAliveTimeoutMs: 60000,
        headersTimeoutMs: 60000,
        shutdownTimeoutMs: 2000,
        logLevel: 'silent',
      },
      services: {
        'echo-service': {
          name: 'echo-service',
          instances: [{ id: 'echo-1', url: echoService.baseUrl }],
        },
      },
      routes: [
        { id: 'echo-api', pathPrefix: '/echo', service: 'echo-service' },
      ],
    });

    const gateway = new GatewayServer({ config });
    const addr = await gateway.start();

    try {
      // 1 MB payload streaming check
      const largePayload = Buffer.alloc(1024 * 1024, 'x');
      const res = await fetch(`http://${addr.host}:${addr.port}/echo`, {
        method: 'POST',
        body: largePayload,
      });
      expect(res.status).toBe(200);
      const received = Buffer.from(await res.arrayBuffer());
      expect(received.equals(largePayload)).toBe(true);

      // Client abort propagation check
      await new Promise<void>((resolve) => {
        const req = http.get(`http://${addr.host}:${addr.port}/echo/infinite-wait`);
        req.on('error', () => {
          // Expected ECONNRESET on client abort
        });
        setTimeout(() => {
          req.destroy();
          resolve();
        }, 40);
      });

      await new Promise((r) => setTimeout(r, 60));
      expect(upstreamSawAbort).toBe(true);
    } finally {
      await gateway.stop();
      await echoService.stop();
    }
  });
});
