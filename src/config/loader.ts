import { readFile } from 'node:fs/promises';
import type { LogLevel } from '../utils/logger.js';
import type {
  ApiKeyConfig,
  CacheConfig,
  CacheScope,
  CircuitBreakerConfig,
  CoordinationConfig,
  DistributedBackend,
  GatewayConfig,
  HealthCheckConfig,
  LoadBalancingStrategy,
  ObservabilityConfig,
  RateLimitConfig,
  RateLimitStrategy,
  RedisConfig,
  RetryConfig,
  RouteCacheConfig,
  RouteConfig,
  SecurityConfig,
  ServerConfig,
  ServiceConfig,
} from './types.js';

const DEFAULTS: ServerConfig = {
  host: '127.0.0.1',
  port: 8080,
  requestTimeoutMs: 15_000,
  connectTimeoutMs: 3_000,
  keepAliveTimeoutMs: 65_000,
  headersTimeoutMs: 60_000,
  shutdownTimeoutMs: 10_000,
  logLevel: 'info',
};

export type GatewayConfigInput = Omit<Partial<GatewayConfig>, 'server'> & {
  server?: Partial<ServerConfig>;
};

export async function loadGatewayConfigFromFile(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<GatewayConfig> {
  const parsed = JSON.parse(await readFile(filePath, 'utf-8')) as GatewayConfigInput;
  return validateGatewayConfig(applyEnvOverrides(parsed, env));
}

export function applyEnvOverrides(
  input: GatewayConfigInput,
  env: NodeJS.ProcessEnv = process.env
): GatewayConfigInput {
  const server: Partial<ServerConfig> = { ...(input.server ?? {}) };
  if (env.GATEWAY_HOST) server.host = env.GATEWAY_HOST;
  if (env.GATEWAY_PORT) server.port = Number(env.GATEWAY_PORT);
  if (env.GATEWAY_LOG_LEVEL) server.logLevel = env.GATEWAY_LOG_LEVEL as LogLevel;
  if (env.GATEWAY_REQUEST_TIMEOUT_MS) server.requestTimeoutMs = Number(env.GATEWAY_REQUEST_TIMEOUT_MS);
  if (env.GATEWAY_CONNECT_TIMEOUT_MS) server.connectTimeoutMs = Number(env.GATEWAY_CONNECT_TIMEOUT_MS);
  if (env.GATEWAY_MAX_CONCURRENT_REQUESTS !== undefined) {
    server.maxConcurrentRequests = Number(env.GATEWAY_MAX_CONCURRENT_REQUESTS);
  }

  const security: SecurityConfig = {
    ...(input.security ?? {}),
    jwt: input.security?.jwt ? { ...input.security.jwt } : undefined,
    apiKeys: input.security?.apiKeys ? [...input.security.apiKeys] : undefined,
  };

  if (env.GATEWAY_JWT_SECRET) {
    security.jwt = { ...(security.jwt ?? {}), secret: env.GATEWAY_JWT_SECRET };
  }
  if (env.GATEWAY_JWT_ISSUER && security.jwt) security.jwt.issuer = env.GATEWAY_JWT_ISSUER;
  if (env.GATEWAY_JWT_AUDIENCE && security.jwt) security.jwt.audience = env.GATEWAY_JWT_AUDIENCE;
  if (env.GATEWAY_API_KEYS) {
    security.apiKeys = parseApiKeysEnv(env.GATEWAY_API_KEYS);
  }

  let rateLimit = input.rateLimit ? { ...input.rateLimit } : undefined;
  if (
    env.GATEWAY_RATE_LIMIT_ENABLED !== undefined ||
    env.GATEWAY_RATE_LIMIT_CAPACITY !== undefined ||
    env.GATEWAY_RATE_LIMIT_REFILL_RATE !== undefined ||
    env.GATEWAY_RATE_LIMIT_STRATEGY !== undefined ||
    env.GATEWAY_RATE_LIMIT_BACKEND !== undefined ||
    env.GATEWAY_RATE_LIMIT_REDIS_TIMEOUT_MS !== undefined
  ) {
    rateLimit = {
      ...(rateLimit ?? {}),
      enabled: env.GATEWAY_RATE_LIMIT_ENABLED !== undefined
        ? env.GATEWAY_RATE_LIMIT_ENABLED === 'true'
        : (rateLimit?.enabled ?? true),
      capacity: env.GATEWAY_RATE_LIMIT_CAPACITY !== undefined
        ? Number(env.GATEWAY_RATE_LIMIT_CAPACITY)
        : (rateLimit?.capacity ?? 60),
      refillRate: env.GATEWAY_RATE_LIMIT_REFILL_RATE !== undefined
        ? Number(env.GATEWAY_RATE_LIMIT_REFILL_RATE)
        : (rateLimit?.refillRate ?? 10),
      strategy: (env.GATEWAY_RATE_LIMIT_STRATEGY as RateLimitStrategy | undefined) ?? rateLimit?.strategy ?? 'ip',
      ...((env.GATEWAY_RATE_LIMIT_BACKEND ?? rateLimit?.backend) !== undefined && {
        backend: (env.GATEWAY_RATE_LIMIT_BACKEND as DistributedBackend | undefined) ?? rateLimit?.backend,
      }),
      ...(env.GATEWAY_RATE_LIMIT_REDIS_TIMEOUT_MS !== undefined && {
        redisTimeoutMs: Number(env.GATEWAY_RATE_LIMIT_REDIS_TIMEOUT_MS),
      }),
    };
  }

  const loadBalancing = (env.GATEWAY_LOAD_BALANCING as LoadBalancingStrategy | undefined) ?? input.loadBalancing;
  const ewmaAlpha = env.GATEWAY_EWMA_ALPHA !== undefined ? Number(env.GATEWAY_EWMA_ALPHA) : input.ewmaAlpha;

  let healthCheck = input.healthCheck ? { ...input.healthCheck } : undefined;
  if (
    env.GATEWAY_HEALTH_CHECK_ENABLED !== undefined ||
    env.GATEWAY_HEALTH_CHECK_INTERVAL_MS !== undefined ||
    env.GATEWAY_HEALTH_CHECK_TIMEOUT_MS !== undefined
  ) {
    healthCheck = {
      ...(healthCheck ?? {}),
      enabled: env.GATEWAY_HEALTH_CHECK_ENABLED !== undefined
        ? env.GATEWAY_HEALTH_CHECK_ENABLED === 'true'
        : (healthCheck?.enabled ?? true),
      ...(env.GATEWAY_HEALTH_CHECK_INTERVAL_MS !== undefined && { intervalMs: Number(env.GATEWAY_HEALTH_CHECK_INTERVAL_MS) }),
      ...(env.GATEWAY_HEALTH_CHECK_TIMEOUT_MS !== undefined && { timeoutMs: Number(env.GATEWAY_HEALTH_CHECK_TIMEOUT_MS) }),
    };
  }

  let circuitBreaker = input.circuitBreaker ? { ...input.circuitBreaker } : undefined;
  if (
    env.GATEWAY_CIRCUIT_BREAKER_ENABLED !== undefined ||
    env.GATEWAY_CIRCUIT_BREAKER_FAILURE_THRESHOLD !== undefined ||
    env.GATEWAY_CIRCUIT_BREAKER_COOLDOWN_MS !== undefined ||
    env.GATEWAY_CIRCUIT_BREAKER_HALF_OPEN_PROBES !== undefined
  ) {
    circuitBreaker = {
      ...(circuitBreaker ?? {}),
      enabled: env.GATEWAY_CIRCUIT_BREAKER_ENABLED !== undefined
        ? env.GATEWAY_CIRCUIT_BREAKER_ENABLED === 'true'
        : (circuitBreaker?.enabled ?? true),
      ...(env.GATEWAY_CIRCUIT_BREAKER_FAILURE_THRESHOLD !== undefined && { failureThreshold: Number(env.GATEWAY_CIRCUIT_BREAKER_FAILURE_THRESHOLD) }),
      ...(env.GATEWAY_CIRCUIT_BREAKER_COOLDOWN_MS !== undefined && { cooldownMs: Number(env.GATEWAY_CIRCUIT_BREAKER_COOLDOWN_MS) }),
      ...(env.GATEWAY_CIRCUIT_BREAKER_HALF_OPEN_PROBES !== undefined && { halfOpenMaxProbes: Number(env.GATEWAY_CIRCUIT_BREAKER_HALF_OPEN_PROBES) }),
    };
  }

  let retry = input.retry ? { ...input.retry } : undefined;
  if (
    env.GATEWAY_RETRY_ENABLED !== undefined ||
    env.GATEWAY_RETRY_MAX_RETRIES !== undefined ||
    env.GATEWAY_RETRY_BASE_DELAY_MS !== undefined ||
    env.GATEWAY_RETRY_MAX_DELAY_MS !== undefined
  ) {
    retry = {
      ...(retry ?? {}),
      enabled: env.GATEWAY_RETRY_ENABLED !== undefined
        ? env.GATEWAY_RETRY_ENABLED === 'true'
        : (retry?.enabled ?? true),
      ...(env.GATEWAY_RETRY_MAX_RETRIES !== undefined && { maxRetries: Number(env.GATEWAY_RETRY_MAX_RETRIES) }),
      ...(env.GATEWAY_RETRY_BASE_DELAY_MS !== undefined && { baseDelayMs: Number(env.GATEWAY_RETRY_BASE_DELAY_MS) }),
      ...(env.GATEWAY_RETRY_MAX_DELAY_MS !== undefined && { maxDelayMs: Number(env.GATEWAY_RETRY_MAX_DELAY_MS) }),
    };
  }

  let cache = input.cache ? { ...input.cache } : undefined;
  if (
    env.GATEWAY_CACHE_ENABLED !== undefined ||
    env.GATEWAY_CACHE_BACKEND !== undefined ||
    env.GATEWAY_CACHE_REDIS_TIMEOUT_MS !== undefined ||
    env.GATEWAY_CACHE_MAX_ENTRIES !== undefined ||
    env.GATEWAY_CACHE_MAX_TOTAL_BYTES !== undefined ||
    env.GATEWAY_CACHE_MAX_ENTRY_BYTES !== undefined ||
    env.GATEWAY_CACHE_DEFAULT_TTL_MS !== undefined
  ) {
    cache = {
      ...(cache ?? {}),
      enabled: env.GATEWAY_CACHE_ENABLED !== undefined
        ? env.GATEWAY_CACHE_ENABLED === 'true'
        : (cache?.enabled ?? true),
      ...((env.GATEWAY_CACHE_BACKEND ?? cache?.backend) !== undefined && {
        backend: (env.GATEWAY_CACHE_BACKEND as DistributedBackend | undefined) ?? cache?.backend,
      }),
      ...(env.GATEWAY_CACHE_REDIS_TIMEOUT_MS !== undefined && {
        redisTimeoutMs: Number(env.GATEWAY_CACHE_REDIS_TIMEOUT_MS),
      }),
      ...(env.GATEWAY_CACHE_MAX_ENTRIES !== undefined && { maxEntries: Number(env.GATEWAY_CACHE_MAX_ENTRIES) }),
      ...(env.GATEWAY_CACHE_MAX_TOTAL_BYTES !== undefined && { maxTotalBytes: Number(env.GATEWAY_CACHE_MAX_TOTAL_BYTES) }),
      ...(env.GATEWAY_CACHE_MAX_ENTRY_BYTES !== undefined && { maxEntryBytes: Number(env.GATEWAY_CACHE_MAX_ENTRY_BYTES) }),
      ...(env.GATEWAY_CACHE_DEFAULT_TTL_MS !== undefined && { defaultTtlMs: Number(env.GATEWAY_CACHE_DEFAULT_TTL_MS) }),
    };
  }

  let redis = input.redis ? { ...input.redis } : undefined;
  if (
    env.REDIS_ENABLED !== undefined ||
    env.REDIS_URL !== undefined ||
    env.REDIS_CONNECT_TIMEOUT_MS !== undefined ||
    env.REDIS_MAX_RECONNECT_ATTEMPTS !== undefined ||
    env.REDIS_RECONNECT_BASE_DELAY_MS !== undefined
  ) {
    const parsedEnabled = env.REDIS_ENABLED !== undefined
      ? parseEnvBoolean(env.REDIS_ENABLED)
      : (redis?.enabled ?? false);
    redis = {
      ...(redis ?? {}),
      enabled: parsedEnabled as boolean,
      ...(env.REDIS_URL !== undefined && { url: env.REDIS_URL }),
      ...(env.REDIS_CONNECT_TIMEOUT_MS !== undefined && { connectTimeoutMs: Number(env.REDIS_CONNECT_TIMEOUT_MS) }),
      ...(env.REDIS_MAX_RECONNECT_ATTEMPTS !== undefined && { maxReconnectAttempts: Number(env.REDIS_MAX_RECONNECT_ATTEMPTS) }),
      ...(env.REDIS_RECONNECT_BASE_DELAY_MS !== undefined && { reconnectBaseDelayMs: Number(env.REDIS_RECONNECT_BASE_DELAY_MS) }),
    };
  }

  let coordination = input.coordination ? { ...input.coordination } : undefined;
  if (
    env.GATEWAY_COORDINATION_ENABLED !== undefined ||
    env.GATEWAY_COORDINATION_LOCK_TTL_MS !== undefined ||
    env.GATEWAY_COORDINATION_WAIT_TIMEOUT_MS !== undefined ||
    env.GATEWAY_COORDINATION_RETRY_INTERVAL_MS !== undefined
  ) {
    const parsedEnabled = env.GATEWAY_COORDINATION_ENABLED !== undefined
      ? parseEnvBoolean(env.GATEWAY_COORDINATION_ENABLED)
      : (coordination?.enabled ?? true);
    coordination = {
      ...(coordination ?? {}),
      enabled: parsedEnabled as boolean,
      ...(env.GATEWAY_COORDINATION_LOCK_TTL_MS !== undefined && { lockTtlMs: Number(env.GATEWAY_COORDINATION_LOCK_TTL_MS) }),
      ...(env.GATEWAY_COORDINATION_WAIT_TIMEOUT_MS !== undefined && { waitTimeoutMs: Number(env.GATEWAY_COORDINATION_WAIT_TIMEOUT_MS) }),
      ...(env.GATEWAY_COORDINATION_RETRY_INTERVAL_MS !== undefined && { retryIntervalMs: Number(env.GATEWAY_COORDINATION_RETRY_INTERVAL_MS) }),
    };
  }

  let observability = input.observability ? { ...input.observability } : undefined;
  if (env.GATEWAY_METRICS_ENABLED !== undefined || env.GATEWAY_METRICS_PATH !== undefined) {
    const parsedEnabled = env.GATEWAY_METRICS_ENABLED !== undefined
      ? parseEnvBoolean(env.GATEWAY_METRICS_ENABLED)
      : (observability?.metricsEnabled ?? true);
    observability = {
      ...(observability ?? {}),
      metricsEnabled: parsedEnabled as boolean,
      ...(env.GATEWAY_METRICS_PATH !== undefined && { metricsPath: env.GATEWAY_METRICS_PATH }),
    };
  }

  let services = input.services;
  if (env.GATEWAY_BACKEND_HOST && input.services) {
    const targetHost = env.GATEWAY_BACKEND_HOST.trim();
    if (targetHost) {
      services = Object.fromEntries(
        Object.entries(input.services).map(([svcKey, svcCfg]) => [
          svcKey,
          {
            ...svcCfg,
            instances: svcCfg.instances.map((inst) => {
              const parsed = new URL(inst.url);
              parsed.hostname = targetHost;
              return { ...inst, url: parsed.toString() };
            }),
          },
        ])
      );
    }
  }

  return {
    ...input,
    loadBalancing,
    ewmaAlpha,
    healthCheck,
    circuitBreaker,
    retry,
    cache,
    redis,
    coordination,
    observability,
    ...(services !== undefined && { services }),
    server,
    security,
    rateLimit,
  };
}

export function validateGatewayConfig(input: GatewayConfigInput): GatewayConfig {
  const server: ServerConfig = { ...DEFAULTS, ...(input.server ?? {}) };
  if (!server.host || typeof server.host !== 'string') throw new Error('Invalid config: server.host must be non-empty');
  if (!Number.isInteger(server.port) || server.port < 0 || server.port > 65535) {
    throw new Error(`Invalid config: server.port "${server.port}" must be 0-65535`);
  }
  for (const field of ['requestTimeoutMs', 'connectTimeoutMs', 'keepAliveTimeoutMs', 'headersTimeoutMs', 'shutdownTimeoutMs'] as const) {
    assertPositive(server[field], `server.${field}`);
  }
  if (server.maxConcurrentRequests !== undefined) {
    assertPositiveInt(server.maxConcurrentRequests, 'server.maxConcurrentRequests');
  }

  if (input.security?.jwt && !input.security.jwt.secret) {
    throw new Error('Invalid config: security.jwt.secret must be non-empty');
  }
  for (const entry of input.security?.apiKeys ?? []) {
    if (!entry.key || !entry.subject) throw new Error('Invalid config: apiKeys entries require key and subject');
  }
  if (input.rateLimit) validateRateLimit(input.rateLimit, 'rateLimit');
  if (input.loadBalancing !== undefined) validateLoadBalancing(input.loadBalancing, 'loadBalancing');
  if (input.ewmaAlpha !== undefined && (typeof input.ewmaAlpha !== 'number' || !Number.isFinite(input.ewmaAlpha) || input.ewmaAlpha <= 0 || input.ewmaAlpha > 1)) {
    throw new Error('Invalid config: ewmaAlpha must be in (0, 1]');
  }
  if (input.healthCheck) validateHealthCheck(input.healthCheck);
  if (input.circuitBreaker) validateCircuitBreaker(input.circuitBreaker, 'circuitBreaker');
  if (input.retry) validateRetry(input.retry, 'retry');
  if (input.cache) validateCache(input.cache);
  if (input.redis) validateRedis(input.redis);
  if (input.coordination) validateCoordination(input.coordination);
  if (input.observability) validateObservability(input.observability);
  if (input.defaultTenantMaxConcurrentRequests !== undefined) {
    assertPositiveInt(input.defaultTenantMaxConcurrentRequests, 'defaultTenantMaxConcurrentRequests');
  }
  for (const [tenantId, policy] of Object.entries(input.tenants ?? {})) {
    if (!tenantId.trim()) throw new Error('Invalid config: tenant id must be non-empty');
    if (policy.rateLimit) validateRateLimit(policy.rateLimit, `tenants.${tenantId}.rateLimit`);
    if (policy.maxConcurrentRequests !== undefined) {
      assertPositiveInt(policy.maxConcurrentRequests, `tenants.${tenantId}.maxConcurrentRequests`);
    }
  }

  if (!input.services || typeof input.services !== 'object') throw new Error('Invalid config: services map is required');
  const services: Record<string, ServiceConfig> = {};

  for (const [key, svc] of Object.entries(input.services)) {
    const name = svc.name || key;
    if (!Array.isArray(svc.instances) || svc.instances.length === 0) {
      throw new Error(`Invalid config: service "${name}" must define at least one instance`);
    }
    for (const inst of svc.instances) {
      if (!inst.id) throw new Error(`Invalid config: instance in "${name}" is missing id`);
      const parsed = new URL(inst.url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Invalid config: instance "${inst.id}" must use http or https`);
      }
    }
    if (svc.timeoutMs !== undefined) assertPositive(svc.timeoutMs, `services.${name}.timeoutMs`);
    if (svc.connectTimeoutMs !== undefined) assertPositive(svc.connectTimeoutMs, `services.${name}.connectTimeoutMs`);
    if (svc.maxConcurrentRequests !== undefined) {
      assertPositiveInt(svc.maxConcurrentRequests, `services.${name}.maxConcurrentRequests`);
    }
    if (svc.healthCheckPath !== undefined && !svc.healthCheckPath.startsWith('/')) {
      throw new Error(`Invalid config: services.${name}.healthCheckPath must start with "/"`);
    }
    if (svc.circuitBreaker) validateCircuitBreaker(svc.circuitBreaker, `services.${name}.circuitBreaker`);
    if (svc.retry) validateRetry(svc.retry, `services.${name}.retry`);
    if (svc.loadBalancing !== undefined) validateLoadBalancing(svc.loadBalancing, `services.${name}.loadBalancing`);
    services[key] = { ...svc, name };
  }

  if (!Array.isArray(input.routes)) throw new Error('Invalid config: routes array is required');
  const seenIds = new Set<string>();
  const routes: RouteConfig[] = input.routes.map((route) => {
    if (!route.id || seenIds.has(route.id)) throw new Error(`Invalid config: missing or duplicate route id "${route.id}"`);
    seenIds.add(route.id);
    if (!route.pathPrefix?.startsWith('/')) throw new Error(`Invalid config: route "${route.id}" pathPrefix must start with "/"`);
    if (!services[route.service]) throw new Error(`Invalid config: route "${route.id}" references unknown service "${route.service}"`);
    if (route.timeoutMs !== undefined) assertPositive(route.timeoutMs, `routes.${route.id}.timeoutMs`);
    if (route.rateLimit) validateRateLimit(route.rateLimit, `routes.${route.id}.rateLimit`);
    const normalizedCache = route.cache ? validateRouteCache(route, input.cache) : undefined;
    return { ...route, ...(normalizedCache && { cache: normalizedCache }), methods: route.methods?.map((m) => m.toUpperCase()) };
  });

  return {
    version: input.version ?? '1.0.0',
    loadBalancing: input.loadBalancing ?? 'round-robin',
    ewmaAlpha: input.ewmaAlpha ?? 0.3,
    healthCheck: input.healthCheck,
    circuitBreaker: input.circuitBreaker,
    retry: input.retry,
    cache: input.cache,
    redis: input.redis,
    coordination: input.coordination,
    observability: input.observability,
    server,
    security: input.security,
    rateLimit: input.rateLimit,
    defaultTenantMaxConcurrentRequests: input.defaultTenantMaxConcurrentRequests,
    tenants: input.tenants,
    services,
    routes,
  };
}

const VALID_STRATEGIES = new Set<RateLimitStrategy>(['ip', 'apiKey', 'route', 'tenant']);
const VALID_LB_STRATEGIES = new Set<LoadBalancingStrategy>(['round-robin', 'least-connections']);
const VALID_CACHE_SCOPES = new Set<CacheScope>(['public', 'tenant', 'identity']);
const VALID_BACKENDS = new Set<DistributedBackend>(['local', 'redis']);
const HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9a-zA-Z]+$/;
const UNSAFE_VARY_HEADERS = new Set(['authorization', 'x-api-key', 'cookie', 'proxy-authorization']);
const MAX_CACHE_ENTRIES = 100_000;
const MAX_CACHE_TOTAL_BYTES = 512 * 1024 * 1024;
const MAX_CACHE_TTL_MS = 86_400_000;

function validateHealthCheck(cfg: HealthCheckConfig): void {
  if (typeof cfg.enabled !== 'boolean') throw new Error('Invalid config: healthCheck.enabled must be a boolean');
  if (cfg.path !== undefined && !cfg.path.startsWith('/')) throw new Error('Invalid config: healthCheck.path must start with "/"');
  if (cfg.intervalMs !== undefined) assertPositive(cfg.intervalMs, 'healthCheck.intervalMs');
  if (cfg.timeoutMs !== undefined) assertPositive(cfg.timeoutMs, 'healthCheck.timeoutMs');
  if (cfg.failureThreshold !== undefined) assertPositiveInt(cfg.failureThreshold, 'healthCheck.failureThreshold');
  if (cfg.recoveryThreshold !== undefined) assertPositiveInt(cfg.recoveryThreshold, 'healthCheck.recoveryThreshold');
}

function validateCircuitBreaker(cfg: CircuitBreakerConfig, label: string): void {
  if (typeof cfg.enabled !== 'boolean') throw new Error(`Invalid config: ${label}.enabled must be a boolean`);
  if (cfg.failureThreshold !== undefined) assertPositiveInt(cfg.failureThreshold, `${label}.failureThreshold`);
  if (cfg.cooldownMs !== undefined) assertPositive(cfg.cooldownMs, `${label}.cooldownMs`);
  if (cfg.halfOpenMaxProbes !== undefined) assertPositiveInt(cfg.halfOpenMaxProbes, `${label}.halfOpenMaxProbes`);
}

function validateRetry(cfg: RetryConfig, label: string): void {
  if (typeof cfg.enabled !== 'boolean') throw new Error(`Invalid config: ${label}.enabled must be a boolean`);
  if (cfg.maxRetries !== undefined && (typeof cfg.maxRetries !== 'number' || !Number.isInteger(cfg.maxRetries) || cfg.maxRetries < 0)) {
    throw new Error(`Invalid config: ${label}.maxRetries must be a non-negative integer`);
  }
  if (cfg.baseDelayMs !== undefined) assertPositive(cfg.baseDelayMs, `${label}.baseDelayMs`);
  if (cfg.maxDelayMs !== undefined) assertPositive(cfg.maxDelayMs, `${label}.maxDelayMs`);
  if (cfg.baseDelayMs !== undefined && cfg.maxDelayMs !== undefined && cfg.maxDelayMs < cfg.baseDelayMs) {
    throw new Error(`Invalid config: ${label}.maxDelayMs must be >= baseDelayMs`);
  }
}

function validateCache(cfg: CacheConfig): void {
  if (typeof cfg.enabled !== 'boolean') throw new Error('Invalid config: cache.enabled must be a boolean');
  if (cfg.backend !== undefined && !VALID_BACKENDS.has(cfg.backend)) {
    throw new Error('Invalid config: cache.backend must be "local" or "redis"');
  }
  if (cfg.redisTimeoutMs !== undefined) {
    assertPositive(cfg.redisTimeoutMs, 'cache.redisTimeoutMs');
  }
  if (cfg.maxEntries !== undefined) {
    assertPositiveInt(cfg.maxEntries, 'cache.maxEntries');
    if (cfg.maxEntries > MAX_CACHE_ENTRIES) throw new Error(`Invalid config: cache.maxEntries must be <= ${MAX_CACHE_ENTRIES}`);
  }
  if (cfg.maxTotalBytes !== undefined) {
    assertPositiveInt(cfg.maxTotalBytes, 'cache.maxTotalBytes');
    if (cfg.maxTotalBytes > MAX_CACHE_TOTAL_BYTES) throw new Error(`Invalid config: cache.maxTotalBytes must be <= ${MAX_CACHE_TOTAL_BYTES}`);
  }
  if (cfg.maxEntryBytes !== undefined) {
    assertPositiveInt(cfg.maxEntryBytes, 'cache.maxEntryBytes');
    const maxTotal = cfg.maxTotalBytes ?? 10 * 1024 * 1024;
    if (cfg.maxEntryBytes > maxTotal) throw new Error('Invalid config: cache.maxEntryBytes must be <= cache.maxTotalBytes');
  }
  if (cfg.defaultTtlMs !== undefined) {
    assertPositive(cfg.defaultTtlMs, 'cache.defaultTtlMs');
    if (cfg.defaultTtlMs > MAX_CACHE_TTL_MS) throw new Error(`Invalid config: cache.defaultTtlMs must be <= ${MAX_CACHE_TTL_MS}`);
  }
}

function validateRouteCache(route: RouteConfig, globalCache?: CacheConfig): RouteCacheConfig {
  const cfg = route.cache!;
  const label = `routes.${route.id}.cache`;
  if (typeof cfg.enabled !== 'boolean') throw new Error(`Invalid config: ${label}.enabled must be a boolean`);
  if (cfg.backend !== undefined && !VALID_BACKENDS.has(cfg.backend)) {
    throw new Error(`Invalid config: ${label}.backend must be "local" or "redis"`);
  }
  if (cfg.ttlMs !== undefined) {
    assertPositive(cfg.ttlMs, `${label}.ttlMs`);
    if (cfg.ttlMs > MAX_CACHE_TTL_MS) throw new Error(`Invalid config: ${label}.ttlMs must be <= ${MAX_CACHE_TTL_MS}`);
  }
  if (cfg.swrEnabled !== undefined && typeof cfg.swrEnabled !== 'boolean') {
    throw new Error(`Invalid config: ${label}.swrEnabled must be a boolean`);
  }
  if (cfg.staleWhileRevalidateMs !== undefined) {
    assertPositive(cfg.staleWhileRevalidateMs, `${label}.staleWhileRevalidateMs`);
    if (cfg.staleWhileRevalidateMs > MAX_CACHE_TTL_MS) {
      throw new Error(`Invalid config: ${label}.staleWhileRevalidateMs must be <= ${MAX_CACHE_TTL_MS}`);
    }
  }
  if (cfg.swrEnabled && cfg.staleWhileRevalidateMs === undefined) {
    throw new Error(`Invalid config: ${label}.staleWhileRevalidateMs is required when swrEnabled is true`);
  }
  if (cfg.scope !== undefined && !VALID_CACHE_SCOPES.has(cfg.scope)) {
    throw new Error(`Invalid config: ${label}.scope must be "public", "tenant", or "identity"`);
  }
  if (cfg.scope === 'public' && route.auth?.required) {
    throw new Error(`Invalid config: ${label}.scope cannot be "public" when auth.required is true`);
  }
  if (cfg.maxEntryBytes !== undefined) {
    assertPositiveInt(cfg.maxEntryBytes, `${label}.maxEntryBytes`);
    const maxTotal = globalCache?.maxTotalBytes ?? 10 * 1024 * 1024;
    if (cfg.maxEntryBytes > maxTotal) throw new Error(`Invalid config: ${label}.maxEntryBytes must be <= cache.maxTotalBytes`);
  }
  let varyHeaders: string[] | undefined;
  if (cfg.varyHeaders !== undefined) {
    if (!Array.isArray(cfg.varyHeaders)) throw new Error(`Invalid config: ${label}.varyHeaders must be an array`);
    const normalized = new Set<string>();
    for (const raw of cfg.varyHeaders) {
      const name = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
      if (!name || !HEADER_TOKEN_RE.test(name) || UNSAFE_VARY_HEADERS.has(name)) {
        throw new Error(`Invalid config: ${label}.varyHeaders contains invalid or unsafe header "${String(raw)}"`);
      }
      normalized.add(name);
    }
    varyHeaders = [...normalized];
  }
  return varyHeaders !== undefined ? { ...cfg, varyHeaders } : cfg;
}

function assertPositiveInt(value: number, label: string): void {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid config: ${label} must be a positive integer`);
  }
}

function validateRedis(cfg: RedisConfig): void {
  if (typeof cfg.enabled !== 'boolean') throw new Error('Invalid config: redis.enabled must be a boolean');

  if (cfg.enabled) {
    if (!cfg.url || typeof cfg.url !== 'string' || !cfg.url.trim()) {
      throw new Error('Invalid config: redis.url is required when redis.enabled is true');
    }
  }

  if (cfg.url !== undefined && cfg.url !== '') {
    let parsed: URL;
    try {
      parsed = new URL(cfg.url);
    } catch {
      throw new Error('Invalid config: redis.url must be a valid URL');
    }
    if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
      throw new Error('Invalid config: redis.url must use redis:// or rediss:// protocol');
    }
  }

  if (cfg.connectTimeoutMs !== undefined) {
    assertPositive(cfg.connectTimeoutMs, 'redis.connectTimeoutMs');
  }
  if (
    cfg.maxReconnectAttempts !== undefined &&
    (typeof cfg.maxReconnectAttempts !== 'number' || !Number.isInteger(cfg.maxReconnectAttempts) || cfg.maxReconnectAttempts < 0 || cfg.maxReconnectAttempts > 100)
  ) {
    throw new Error('Invalid config: redis.maxReconnectAttempts must be an integer between 0 and 100');
  }
  if (cfg.reconnectBaseDelayMs !== undefined) {
    assertPositive(cfg.reconnectBaseDelayMs, 'redis.reconnectBaseDelayMs');
    if (cfg.reconnectBaseDelayMs > 30_000) {
      throw new Error('Invalid config: redis.reconnectBaseDelayMs must be <= 30000');
    }
  }
}

function validateCoordination(cfg: CoordinationConfig): void {
  if (typeof cfg.enabled !== 'boolean') throw new Error('Invalid config: coordination.enabled must be a boolean');
  if (cfg.lockTtlMs !== undefined) {
    assertPositiveInt(cfg.lockTtlMs, 'coordination.lockTtlMs');
    if (cfg.lockTtlMs > 120_000) throw new Error('Invalid config: coordination.lockTtlMs must be <= 120000');
  }
  if (cfg.waitTimeoutMs !== undefined) {
    assertPositiveInt(cfg.waitTimeoutMs, 'coordination.waitTimeoutMs');
    if (cfg.waitTimeoutMs > 60_000) throw new Error('Invalid config: coordination.waitTimeoutMs must be <= 60000');
  }
  if (cfg.retryIntervalMs !== undefined) {
    assertPositiveInt(cfg.retryIntervalMs, 'coordination.retryIntervalMs');
    if (cfg.retryIntervalMs > 5_000) throw new Error('Invalid config: coordination.retryIntervalMs must be <= 5000');
  }
  if (cfg.retryIntervalMs !== undefined && cfg.waitTimeoutMs !== undefined && cfg.retryIntervalMs > cfg.waitTimeoutMs) {
    throw new Error('Invalid config: coordination.retryIntervalMs must be <= coordination.waitTimeoutMs');
  }
}

function validateObservability(cfg: ObservabilityConfig): void {
  if (cfg.metricsEnabled !== undefined && typeof cfg.metricsEnabled !== 'boolean') {
    throw new Error('Invalid config: observability.metricsEnabled must be a boolean');
  }
  if (cfg.metricsPath !== undefined && (!cfg.metricsPath.startsWith('/') || cfg.metricsPath.trim() !== cfg.metricsPath)) {
    throw new Error('Invalid config: observability.metricsPath must start with "/" without surrounding spaces');
  }
}

function parseEnvBoolean(raw: string): boolean | string {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  return raw;
}

function validateLoadBalancing(strategy: LoadBalancingStrategy, label: string): void {
  if (!VALID_LB_STRATEGIES.has(strategy)) {
    throw new Error(`Invalid config: ${label} must be "round-robin" or "least-connections"`);
  }
}

function validateRateLimit(cfg: RateLimitConfig, label: string): void {
  if (typeof cfg.enabled !== 'boolean') {
    throw new Error(`Invalid config: ${label}.enabled must be a boolean`);
  }
  assertPositive(cfg.capacity, `${label}.capacity`);
  assertPositive(cfg.refillRate, `${label}.refillRate`);
  if (!VALID_STRATEGIES.has(cfg.strategy)) {
    throw new Error(`Invalid config: ${label}.strategy must be "ip", "apiKey", "route", or "tenant"`);
  }
  if (cfg.backend !== undefined && !VALID_BACKENDS.has(cfg.backend)) {
    throw new Error(`Invalid config: ${label}.backend must be "local" or "redis"`);
  }
  if (cfg.redisTimeoutMs !== undefined) {
    assertPositive(cfg.redisTimeoutMs, `${label}.redisTimeoutMs`);
  }
}

function parseApiKeysEnv(raw: string): ApiKeyConfig[] {
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) return JSON.parse(trimmed) as ApiKeyConfig[];
  return trimmed.split(',').filter(Boolean).map((item) => {
    const [key = '', subject = '', rolesRaw = ''] = item.split(':');
    return { key, subject, roles: rolesRaw ? rolesRaw.split('|').filter(Boolean) : [] };
  });
}

function assertPositive(value: number, label: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid config: ${label} must be a positive number`);
  }
}
