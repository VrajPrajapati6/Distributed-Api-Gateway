import { describe, expect, it } from 'vitest';
import { applyEnvOverrides, validateGatewayConfig } from '../../src/config/loader.js';
import { StaticServiceRegistry } from '../../src/core/registry.js';

describe('Configuration & Service Registry', () => {
  const baseInput = {
    version: '1.0.0',
    services: {
      'user-service': { name: 'user-service', instances: [{ id: 'u1', url: 'http://127.0.0.1:4001' }] },
    },
    routes: [
      { id: 'users', pathPrefix: '/api/users', service: 'user-service' },
    ],
  };

  it('applies environment overrides cleanly onto base configuration', () => {
    const merged = applyEnvOverrides(baseInput, {
      GATEWAY_HOST: '0.0.0.0',
      GATEWAY_PORT: '9090',
      GATEWAY_REQUEST_TIMEOUT_MS: '7500',
      GATEWAY_CONNECT_TIMEOUT_MS: '1500',
      GATEWAY_JWT_SECRET: 'env-secret',
      GATEWAY_API_KEYS: 'k1:svc1:admin|ops',
    });
    const validated = validateGatewayConfig(merged);
    expect(validated.server.host).toBe('0.0.0.0');
    expect(validated.server.port).toBe(9090);
    expect(validated.server.requestTimeoutMs).toBe(7500);
    expect(validated.server.connectTimeoutMs).toBe(1500);
    expect(validated.security?.jwt?.secret).toBe('env-secret');
    expect(validated.security?.apiKeys?.[0]).toEqual({ key: 'k1', subject: 'svc1', roles: ['admin', 'ops'] });
  });

  it('supports runtime instance health toggling and service deregistration', () => {
    const registry = new StaticServiceRegistry(validateGatewayConfig(baseInput).services);
    expect(registry.setInstanceHealth('user-service', 'u1', false)).toBe(true);
    expect(() => registry.selectInstance('user-service', {} as never)).toThrow(/No healthy instances/);
    expect(registry.setInstanceHealth('user-service', 'u1', true)).toBe(true);
    expect(registry.selectInstance('user-service', {} as never).id).toBe('u1');
    expect(registry.deregisterService('user-service')).toBe(true);
  });

  it('validates rateLimit configuration and rejects invalid capacity, refillRate, or strategy', () => {
    expect(() =>
      validateGatewayConfig({
        ...baseInput,
        rateLimit: { enabled: true, capacity: 0, refillRate: 5, strategy: 'ip' },
      })
    ).toThrow(/capacity/);

    expect(() =>
      validateGatewayConfig({
        ...baseInput,
        rateLimit: { enabled: true, capacity: 10, refillRate: -1, strategy: 'ip' },
      })
    ).toThrow(/refillRate/);

    expect(() =>
      validateGatewayConfig({
        ...baseInput,
        routes: [{ id: 'r1', pathPrefix: '/api/users', service: 'user-service', rateLimit: { enabled: true, capacity: 5, refillRate: 1, strategy: 'invalid' as never } }],
      })
    ).toThrow(/strategy/);
  });

  it('defaults loadBalancing to round-robin, supports env override, and rejects invalid strategies', () => {
    const defaults = validateGatewayConfig(baseInput);
    expect(defaults.loadBalancing).toBe('round-robin');

    const envOverridden = validateGatewayConfig(
      applyEnvOverrides(baseInput, { GATEWAY_LOAD_BALANCING: 'least-connections' })
    );
    expect(envOverridden.loadBalancing).toBe('least-connections');

    expect(() =>
      validateGatewayConfig({ ...baseInput, loadBalancing: 'random' as never })
    ).toThrow(/loadBalancing/);

    expect(() =>
      validateGatewayConfig({
        ...baseInput,
        services: {
          'user-service': {
            name: 'user-service',
            loadBalancing: 'weighted' as never,
            instances: [{ id: 'u1', url: 'http://127.0.0.1:4001' }],
          },
        },
      })
    ).toThrow(/loadBalancing/);
  });

  it('validates ewmaAlpha, healthCheck, and tenant limit configurations', () => {
    expect(() => validateGatewayConfig({ ...baseInput, ewmaAlpha: 0 })).toThrow(/ewmaAlpha/);
    expect(() => validateGatewayConfig({ ...baseInput, ewmaAlpha: 1.5 })).toThrow(/ewmaAlpha/);
    expect(() =>
      validateGatewayConfig({
        ...baseInput,
        healthCheck: { enabled: true, failureThreshold: 0 },
      })
    ).toThrow(/failureThreshold/);
    expect(() =>
      validateGatewayConfig({
        ...baseInput,
        tenants: { acme: { maxConcurrentRequests: 0 } },
      })
    ).toThrow(/maxConcurrentRequests/);
  });

  it('validates gateway and per-service maxConcurrentRequests and supports GATEWAY_MAX_CONCURRENT_REQUESTS', () => {
    const withEnv = validateGatewayConfig(
      applyEnvOverrides(baseInput, { GATEWAY_MAX_CONCURRENT_REQUESTS: '150' })
    );
    expect(withEnv.server.maxConcurrentRequests).toBe(150);

    expect(() =>
      validateGatewayConfig({
        ...baseInput,
        server: { maxConcurrentRequests: 0 },
      })
    ).toThrow(/server\.maxConcurrentRequests/);

    expect(() =>
      validateGatewayConfig({
        ...baseInput,
        services: {
          'user-service': {
            name: 'user-service',
            maxConcurrentRequests: -2,
            instances: [{ id: 'u1', url: 'http://127.0.0.1:4001' }],
          },
        },
      })
    ).toThrow(/services\.user-service\.maxConcurrentRequests/);
  });

  it('validates circuitBreaker and retry configs and applies env overrides', () => {
    const withEnv = validateGatewayConfig(
      applyEnvOverrides(baseInput, {
        GATEWAY_CIRCUIT_BREAKER_ENABLED: 'true',
        GATEWAY_CIRCUIT_BREAKER_FAILURE_THRESHOLD: '4',
        GATEWAY_CIRCUIT_BREAKER_COOLDOWN_MS: '2500',
        GATEWAY_CIRCUIT_BREAKER_HALF_OPEN_PROBES: '2',
        GATEWAY_RETRY_ENABLED: 'true',
        GATEWAY_RETRY_MAX_RETRIES: '3',
        GATEWAY_RETRY_BASE_DELAY_MS: '20',
        GATEWAY_RETRY_MAX_DELAY_MS: '400',
      })
    );
    expect(withEnv.circuitBreaker).toEqual({
      enabled: true,
      failureThreshold: 4,
      cooldownMs: 2500,
      halfOpenMaxProbes: 2,
    });
    expect(withEnv.retry).toEqual({
      enabled: true,
      maxRetries: 3,
      baseDelayMs: 20,
      maxDelayMs: 400,
    });

    expect(() =>
      validateGatewayConfig({ ...baseInput, circuitBreaker: { enabled: true, failureThreshold: 0 } })
    ).toThrow(/failureThreshold/);

    expect(() =>
      validateGatewayConfig({ ...baseInput, retry: { enabled: true, maxRetries: -1 } })
    ).toThrow(/maxRetries/);

    expect(() =>
      validateGatewayConfig({ ...baseInput, retry: { enabled: true, baseDelayMs: 200, maxDelayMs: 100 } })
    ).toThrow(/maxDelayMs/);
  });

  it('validates response cache configs and applies GATEWAY_CACHE_* env overrides', () => {
    const withEnv = validateGatewayConfig(
      applyEnvOverrides(
        {
          ...baseInput,
          routes: [
            {
              id: 'users',
              pathPrefix: '/api/users',
              service: 'user-service',
              cache: {
                enabled: true,
                ttlMs: 3000,
                swrEnabled: true,
                staleWhileRevalidateMs: 6000,
                scope: 'public',
                varyHeaders: ['Accept-Language', 'Accept'],
              },
            },
          ],
        },
        {
          GATEWAY_CACHE_ENABLED: 'true',
          GATEWAY_CACHE_MAX_ENTRIES: '200',
          GATEWAY_CACHE_MAX_TOTAL_BYTES: '65536',
          GATEWAY_CACHE_MAX_ENTRY_BYTES: '4096',
          GATEWAY_CACHE_DEFAULT_TTL_MS: '5000',
        }
      )
    );

    expect(withEnv.cache).toEqual({
      enabled: true,
      maxEntries: 200,
      maxTotalBytes: 65536,
      maxEntryBytes: 4096,
      defaultTtlMs: 5000,
    });
    expect(withEnv.routes[0]!.cache?.varyHeaders).toEqual(['accept-language', 'accept']);

    expect(() =>
      validateGatewayConfig({ ...baseInput, cache: { enabled: true, maxEntries: 0 } })
    ).toThrow(/maxEntries/);
    expect(() =>
      validateGatewayConfig({ ...baseInput, cache: { enabled: true, maxTotalBytes: 100, maxEntryBytes: 200 } })
    ).toThrow(/maxEntryBytes/);
    expect(() =>
      validateGatewayConfig({
        ...baseInput,
        routes: [{ id: 'r1', pathPrefix: '/api/users', service: 'user-service', cache: { enabled: true, swrEnabled: true } }],
      })
    ).toThrow(/staleWhileRevalidateMs/);
    expect(() =>
      validateGatewayConfig({
        ...baseInput,
        routes: [
          {
            id: 'r1',
            pathPrefix: '/api/users',
            service: 'user-service',
            auth: { required: true },
            cache: { enabled: true, scope: 'public' },
          },
        ],
      })
    ).toThrow(/public/);
    expect(() =>
      validateGatewayConfig({
        ...baseInput,
        routes: [
          {
            id: 'r1',
            pathPrefix: '/api/users',
            service: 'user-service',
            cache: { enabled: true, scope: 'public', varyHeaders: ['authorization'] },
          },
        ],
      })
    ).toThrow(/varyHeaders/);
  });

  it('validates Redis configuration and applies REDIS_* environment overrides', () => {
    const withEnv = validateGatewayConfig(
      applyEnvOverrides(baseInput, {
        REDIS_ENABLED: 'true',
        REDIS_URL: 'redis://localhost:6379',
        REDIS_CONNECT_TIMEOUT_MS: '2500',
        REDIS_MAX_RECONNECT_ATTEMPTS: '4',
        REDIS_RECONNECT_BASE_DELAY_MS: '150',
      })
    );
    expect(withEnv.redis).toEqual({
      enabled: true,
      url: 'redis://localhost:6379',
      connectTimeoutMs: 2500,
      maxReconnectAttempts: 4,
      reconnectBaseDelayMs: 150,
    });

    expect(() =>
      validateGatewayConfig({ ...baseInput, redis: { enabled: true } })
    ).toThrow(/redis\.url is required/);

    expect(() =>
      validateGatewayConfig({ ...baseInput, redis: { enabled: true, url: 'http://localhost:6379' } })
    ).toThrow(/redis:\/\/ or rediss:\/\//);

    expect(() =>
      validateGatewayConfig(applyEnvOverrides(baseInput, { REDIS_ENABLED: 'maybe' }))
    ).toThrow(/redis\.enabled must be a boolean/);

    expect(() =>
      validateGatewayConfig({ ...baseInput, redis: { enabled: false, maxReconnectAttempts: -1 } })
    ).toThrow(/maxReconnectAttempts/);
  });

  it('validates distributed rate-limit and cache backend options and env overrides', () => {
    const withEnv = validateGatewayConfig(
      applyEnvOverrides(
        {
          ...baseInput,
          rateLimit: { enabled: true, capacity: 10, refillRate: 2, strategy: 'ip' },
          routes: [
            {
              id: 'users',
              pathPrefix: '/api/users',
              service: 'user-service',
              cache: { enabled: true, scope: 'public', ttlMs: 1000, backend: 'redis' },
            },
          ],
        },
        {
          GATEWAY_RATE_LIMIT_BACKEND: 'redis',
          GATEWAY_RATE_LIMIT_REDIS_TIMEOUT_MS: '750',
          GATEWAY_CACHE_BACKEND: 'redis',
          GATEWAY_CACHE_REDIS_TIMEOUT_MS: '850',
        }
      )
    );

    expect(withEnv.rateLimit?.backend).toBe('redis');
    expect(withEnv.rateLimit?.redisTimeoutMs).toBe(750);
    expect(withEnv.cache?.backend).toBe('redis');
    expect(withEnv.cache?.redisTimeoutMs).toBe(850);
    expect(withEnv.routes[0]!.cache?.backend).toBe('redis');

    expect(() =>
      validateGatewayConfig({
        ...baseInput,
        rateLimit: { enabled: true, capacity: 10, refillRate: 2, strategy: 'ip', backend: 'memcached' as never },
      })
    ).toThrow(/backend/);

    expect(() =>
      validateGatewayConfig({
        ...baseInput,
        cache: { enabled: true, backend: 'sqlite' as never },
      })
    ).toThrow(/backend/);

    expect(() =>
      validateGatewayConfig({
        ...baseInput,
        rateLimit: { enabled: true, capacity: 10, refillRate: 2, strategy: 'ip', redisTimeoutMs: 0 },
      })
    ).toThrow(/redisTimeoutMs/);
  });

  it('validates coordination options and applies GATEWAY_COORDINATION_* env overrides', () => {
    const withEnv = validateGatewayConfig(
      applyEnvOverrides(baseInput, {
        GATEWAY_COORDINATION_ENABLED: 'true',
        GATEWAY_COORDINATION_LOCK_TTL_MS: '8000',
        GATEWAY_COORDINATION_WAIT_TIMEOUT_MS: '2000',
        GATEWAY_COORDINATION_RETRY_INTERVAL_MS: '30',
      })
    );

    expect(withEnv.coordination).toEqual({
      enabled: true,
      lockTtlMs: 8000,
      waitTimeoutMs: 2000,
      retryIntervalMs: 30,
    });

    expect(() =>
      validateGatewayConfig(applyEnvOverrides(baseInput, { GATEWAY_COORDINATION_ENABLED: 'nope' }))
    ).toThrow(/coordination\.enabled must be a boolean/);

    expect(() =>
      validateGatewayConfig({ ...baseInput, coordination: { enabled: true, lockTtlMs: 0 } })
    ).toThrow(/coordination\.lockTtlMs/);

    expect(() =>
      validateGatewayConfig({
        ...baseInput,
        coordination: { enabled: true, waitTimeoutMs: 100, retryIntervalMs: 200 },
      })
    ).toThrow(/retryIntervalMs must be <= coordination\.waitTimeoutMs/);
  });

  it('validates observability options and applies GATEWAY_METRICS_* env overrides', () => {
    const withEnv = validateGatewayConfig(
      applyEnvOverrides(baseInput, {
        GATEWAY_METRICS_ENABLED: 'true',
        GATEWAY_METRICS_PATH: '/internal-metrics',
      })
    );

    expect(withEnv.observability).toEqual({
      metricsEnabled: true,
      metricsPath: '/internal-metrics',
    });

    expect(() =>
      validateGatewayConfig({ ...baseInput, observability: { metricsEnabled: true, metricsPath: 'metrics' } })
    ).toThrow(/observability\.metricsPath must start with "\/"/);
  });

  it('rewrites registered service hostnames when GATEWAY_BACKEND_HOST is set', () => {
    const overridden = validateGatewayConfig(
      applyEnvOverrides(baseInput, { GATEWAY_BACKEND_HOST: 'backends' })
    );
    expect(overridden.services['user-service']?.instances[0]?.url).toBe('http://backends:4001/');
  });
});
