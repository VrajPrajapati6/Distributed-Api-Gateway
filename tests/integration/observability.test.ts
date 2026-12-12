import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startLightweightService, sendJson, type RunningService } from '../../services/shared/createServiceServer.js';
import { validateGatewayConfig, type GatewayConfigInput } from '../../src/config/loader.js';
import { GatewayServer } from '../../src/core/server.js';
import { RedisClientManager } from '../../src/infra/redis.js';
import { StructuredLogger } from '../../src/utils/logger.js';

describe('Observability & Production Engineering Integration', () => {
  let failMode: 'ok' | '503' = 'ok';
  let backendHits = 0;
  let backend: RunningService;

  beforeAll(async () => {
    backend = await startLightweightService({
      name: 'obs-service',
      port: 0,
      routes: [
        {
          method: 'GET',
          pattern: /^\/items/,
          handler: ({ pathname, res }) => {
            backendHits += 1;
            if (failMode === '503') {
              sendJson(res, 503, { error: 'backend unavailable' });
              return;
            }
            sendJson(res, 200, { ok: true, path: pathname, hits: backendHits });
          },
        },
      ],
    });
  });

  afterAll(async () => {
    await backend.stop();
  });

  it('serves /metrics bypassing auth/rate-limit/cache/backend and records HTTP, LB, cache, rate-limit, CB, retry, and Redis metrics', async () => {
    failMode = 'ok';
    backendHits = 0;

    const logs: string[] = [];
    const writeSpy = (line: string) => logs.push(line);
    const originalStdoutWrite = process.stdout.write.bind(process.stdout);
    const originalStderrWrite = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((chunk: unknown) => {
      writeSpy(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => {
      writeSpy(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    const logger = new StructuredLogger('info', { component: 'api-gateway' });
    const fakeRedisClient = {
      isOpen: true,
      isReady: true,
      connect: async () => undefined,
      close: async () => undefined,
      destroy: () => undefined,
      on: function () { return this; },
      get: async () => null,
      set: async () => 'OK',
      del: async () => 1,
      exists: async () => 0,
      expire: async () => 1,
      ttl: async () => 60,
      ping: async () => 'PONG',
      eval: async () => { throw new Error('simulated redis error'); },
    };

    const configInput: GatewayConfigInput = {
      server: { host: '127.0.0.1', port: 0, logLevel: 'info' },
      security: { apiKeys: [{ key: 'super-secret-api-key', subject: 'svc-user', tenantId: 'acme' }] },
      rateLimit: { enabled: true, capacity: 2, refillRate: 0.01, strategy: 'apiKey' },
      circuitBreaker: { enabled: true, failureThreshold: 2, cooldownMs: 5_000, halfOpenMaxProbes: 1 },
      retry: { enabled: true, maxRetries: 1, baseDelayMs: 5, maxDelayMs: 10 },
      observability: { metricsEnabled: true, metricsPath: '/metrics' },
      services: {
        obs: {
          name: 'obs',
          instances: [{ id: 'obs-1', url: backend.baseUrl }],
        },
      },
      routes: [
        {
          id: 'obs-items',
          pathPrefix: '/api/items',
          service: 'obs',
          stripPrefix: '/api',
          auth: { required: true, schemes: ['apiKey'] },
          cache: { enabled: true, ttlMs: 10_000, backend: 'local', scope: 'tenant' },
        },
        {
          id: 'obs-uncached',
          pathPrefix: '/api/direct/items',
          service: 'obs',
          stripPrefix: '/api/direct',
          auth: { required: true, schemes: ['apiKey'] },
          rateLimit: { enabled: false, capacity: 10, refillRate: 10, strategy: 'ip' },
        },
      ],
    };

    const validated = validateGatewayConfig(configInput);
    const redis = new RedisClientManager(() => ({ enabled: true, host: '127.0.0.1', port: 6379 }), logger, () => fakeRedisClient);
    const gateway = new GatewayServer({ config: validated, logger, redis });

    try {
      const addr = await gateway.start();
      const base = `http://${addr.host}:${addr.port}`;

      // 0. GET / serves the interactive Gateway Explorer HTML without requiring auth or touching backend.
      const uiRes = await fetch(`${base}/`);
      expect(uiRes.status).toBe(200);
      expect(uiRes.headers.get('content-type')).toContain('text/html');
      expect(await uiRes.text()).toContain('Distributed API Gateway');

      // 1. /metrics requires NO auth, bypasses rate limit & backend, and starts idle (active=0).
      const initialMetricsRes = await fetch(`${base}/metrics`);
      expect(initialMetricsRes.status).toBe(200);
      expect(initialMetricsRes.headers.get('content-type')).toContain('text/plain');
      const initialText = await initialMetricsRes.text();
      expect(initialText).toContain('gateway_http_requests_active 0');
      expect(backendHits).toBe(0);

      // 2. Cache MISS then Cache HIT, then Rate Limit 429 rejection (consuming the capacity=2 tokens).
      const missRes = await fetch(`${base}/api/items?q=1`, {
        headers: {
          'x-api-key': 'super-secret-api-key',
          authorization: 'Bearer secret-jwt-token',
          'x-trace-id': 'trace-obs-1',
        },
      });
      expect(missRes.status).toBe(200);
      expect(missRes.headers.get('x-cache')).toBe('MISS');
      expect(missRes.headers.get('x-trace-id')).toBe('trace-obs-1');

      const hitRes = await fetch(`${base}/api/items?q=1`, {
        headers: { 'x-api-key': 'super-secret-api-key' },
      });
      expect(hitRes.status).toBe(200);
      expect(hitRes.headers.get('x-cache')).toBe('HIT');
      expect(backendHits).toBe(1);

      // Third request gets rate-limited (capacity=2), exercising rejected decision counter.
      const rlRes = await fetch(`${base}/api/items?q=1`, {
        headers: { 'x-api-key': 'super-secret-api-key' },
      });
      expect(rlRes.status).toBe(429);

      // 3. Uncached route exercises cache HIT bypass & Redis error metric + retry/circuit breaker failure.
      await expect(redis.eval('return 1', ['k'], [1])).rejects.toThrow();

      failMode = '503';
      const failRes = await fetch(`${base}/api/direct/items`, {
        headers: { 'x-api-key': 'super-secret-api-key' },
      });
      expect(failRes.status).toBe(503);

      const finalMetricsRes = await fetch(`${base}/metrics`);
      const text = await finalMetricsRes.text();

      expect(text).toContain('gateway_http_requests_total{method="GET",route="_playground",status_code="200"} 1');
      expect(text).toContain('gateway_http_requests_total{method="GET",route="obs-items",status_code="200"} 2');
      expect(text).toContain('gateway_http_requests_total{method="GET",route="obs-items",status_code="429"} 1');
      expect(text).toContain('gateway_http_requests_total{method="GET",route="obs-uncached",status_code="503"} 1');
      expect(text).toContain('gateway_http_requests_active 0');
      expect(text).toContain('gateway_load_balancer_selections_total{service="obs",instance="obs-1",strategy="round-robin"} 3');
      expect(text).toContain('gateway_cache_requests_total{route="obs-items",backend="local",result="miss"} 1');
      expect(text).toContain('gateway_cache_requests_total{route="obs-items",backend="local",result="hit"} 1');
      expect(text).toContain('gateway_rate_limit_decisions_total{strategy="apiKey",backend="local",result="allowed"} 2');
      expect(text).toContain('gateway_rate_limit_decisions_total{strategy="apiKey",backend="local",result="rejected"} 1');
      expect(text).toContain('gateway_retry_attempts_total{service="obs",outcome="retry"} 1');
      expect(text).toContain('gateway_retry_attempts_total{service="obs",outcome="exhausted"} 1');
      expect(text).toContain('gateway_circuit_breaker_transitions_total{service="obs",instance="obs-1",from="CLOSED",to="OPEN"} 1');
      expect(text).toContain('gateway_upstream_errors_total{service="obs",instance="obs-1",error_type="upstream_5xx"} 2');
      expect(text).toContain('gateway_redis_errors_total{operation="eval"} 1');
      // Ensure secrets / raw query params do not leak into metric labels.
      expect(text).not.toContain('super-secret-api-key');
      expect(text).not.toContain('secret-jwt-token');
      expect(text).not.toContain('?q=1');

      // Validate structured logs contain route + requestId + traceId without leaking secrets.
      const parsedLogs = logs
        .join('')
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const obsRouteLog = parsedLogs.find((entry) => entry.route === 'obs-items' && entry.statusCode === 200);
      expect(obsRouteLog).toBeDefined();
      expect(obsRouteLog?.traceId).toBe('trace-obs-1');
      expect(typeof obsRouteLog?.requestId).toBe('string');
      expect(JSON.stringify(parsedLogs)).not.toContain('super-secret-api-key');
      expect(JSON.stringify(parsedLogs)).not.toContain('secret-jwt-token');
    } finally {
      process.stdout.write = originalStdoutWrite;
      process.stderr.write = originalStderrWrite;
      await gateway.stop();
    }
  });

  it('validates monitoring/prometheus.yml and Grafana dashboard queries align with exposed gateway metrics', async () => {
    const promYaml = await fs.readFile(path.resolve('monitoring/prometheus/prometheus.yml'), 'utf8');
    expect(promYaml).toContain('scrape_interval: 5s');
    expect(promYaml).toContain('metrics_path: /metrics');
    expect(promYaml).toContain('gateway-a:8080');
    expect(promYaml).toContain('gateway-b:8081');
    expect(promYaml).toContain('gateway-a');
    expect(promYaml).toContain('gateway-b');

    const dashboardRaw = await fs.readFile(path.resolve('monitoring/grafana/dashboards/api-gateway.json'), 'utf8');
    const dashboard = JSON.parse(dashboardRaw) as {
      title: string;
      panels: Array<{ targets?: Array<{ expr: string }> }>;
    };
    expect(dashboard.title).toContain('API Infrastructure');

    const expressions = dashboard.panels.flatMap((p) => p.targets ?? []).map((t) => t.expr).join('\n');
    expect(expressions).toContain('gateway_http_requests_total');
    expect(expressions).toContain('gateway_http_request_duration_seconds_bucket');
    expect(expressions).toContain('gateway_upstream_request_duration_seconds_bucket');
    expect(expressions).toContain('gateway_rate_limit_decisions_total');
    expect(expressions).toContain('gateway_load_balancer_selections_total');
    expect(expressions).toContain('gateway_circuit_breaker_state');
    expect(expressions).toContain('gateway_cache_requests_total');
    expect(expressions).toContain('gateway_redis_operation_duration_seconds_bucket');
  });
});
