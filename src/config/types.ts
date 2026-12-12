import type { LogLevel } from '../utils/logger.js';

export interface ServerConfig {
  host: string;
  port: number;
  requestTimeoutMs: number;
  connectTimeoutMs: number;
  keepAliveTimeoutMs: number;
  headersTimeoutMs: number;
  shutdownTimeoutMs: number;
  maxConcurrentRequests?: number;
  logLevel: LogLevel;
}

export interface ConnectionPoolConfig {
  maxSockets?: number;
  maxFreeSockets?: number;
  keepAliveMsecs?: number;
}

export interface UpstreamInstanceConfig {
  id: string;
  url: string;
  metadata?: Record<string, unknown>;
}

export type LoadBalancingStrategy = 'round-robin' | 'least-connections';

export interface HealthCheckConfig {
  enabled: boolean;
  path?: string;
  intervalMs?: number;
  timeoutMs?: number;
  failureThreshold?: number;
  recoveryThreshold?: number;
}

export interface CircuitBreakerConfig {
  enabled: boolean;
  failureThreshold?: number;
  cooldownMs?: number;
  halfOpenMaxProbes?: number;
}

export interface RetryConfig {
  enabled: boolean;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

export type CacheScope = 'public' | 'tenant' | 'identity';
export type DistributedBackend = 'local' | 'redis';

export interface CacheConfig {
  enabled: boolean;
  backend?: DistributedBackend;
  redisTimeoutMs?: number;
  maxEntries?: number;
  maxTotalBytes?: number;
  maxEntryBytes?: number;
  defaultTtlMs?: number;
}

export interface RouteCacheConfig {
  enabled: boolean;
  backend?: DistributedBackend;
  ttlMs?: number;
  swrEnabled?: boolean;
  staleWhileRevalidateMs?: number;
  scope?: CacheScope;
  varyHeaders?: string[];
  maxEntryBytes?: number;
}

export interface RedisConfig {
  enabled: boolean;
  url?: string;
  connectTimeoutMs?: number;
  maxReconnectAttempts?: number;
  reconnectBaseDelayMs?: number;
}

export interface CoordinationConfig {
  enabled: boolean;
  lockTtlMs?: number;
  waitTimeoutMs?: number;
  retryIntervalMs?: number;
}

export interface ObservabilityConfig {
  metricsEnabled?: boolean;
  metricsPath?: string;
}

export interface ServiceConfig {
  name: string;
  instances: UpstreamInstanceConfig[];
  loadBalancing?: LoadBalancingStrategy;
  healthCheckPath?: string;
  circuitBreaker?: CircuitBreakerConfig;
  retry?: RetryConfig;
  maxConcurrentRequests?: number;
  timeoutMs?: number;
  connectTimeoutMs?: number;
  preserveHostHeader?: boolean;
  connectionPool?: ConnectionPoolConfig;
}

export interface JwtConfig {
  secret: string;
  issuer?: string;
  audience?: string;
  clockSkewSec?: number;
}

export interface ApiKeyConfig {
  key: string;
  subject: string;
  tenantId?: string;
  roles?: string[];
  scopes?: string[];
  expiresAt?: string;
}

export interface SecurityConfig {
  jwt?: JwtConfig;
  apiKeys?: ApiKeyConfig[];
}

export type RateLimitStrategy = 'ip' | 'apiKey' | 'route' | 'tenant';

export interface RateLimitConfig {
  enabled: boolean;
  capacity: number;
  refillRate: number;
  strategy: RateLimitStrategy;
  backend?: DistributedBackend;
  redisTimeoutMs?: number;
}

export interface TenantPolicyConfig {
  rateLimit?: RateLimitConfig;
  maxConcurrentRequests?: number;
}

export interface RouteAuthPolicy {
  required?: boolean;
  requireTenant?: boolean;
  schemes?: Array<'jwt' | 'apiKey'>;
  roles?: string[];
  scopes?: string[];
}

export interface RouteConfig {
  id: string;
  pathPrefix: string;
  exact?: boolean;
  methods?: string[];
  service: string;
  stripPrefix?: string;
  rewritePrefix?: string;
  timeoutMs?: number;
  preserveHostHeader?: boolean;
  auth?: RouteAuthPolicy;
  rateLimit?: RateLimitConfig;
  cache?: RouteCacheConfig;
  metadata?: Record<string, unknown>;
}

export interface GatewayConfig {
  version?: string;
  loadBalancing?: LoadBalancingStrategy;
  ewmaAlpha?: number;
  healthCheck?: HealthCheckConfig;
  circuitBreaker?: CircuitBreakerConfig;
  retry?: RetryConfig;
  cache?: CacheConfig;
  redis?: RedisConfig;
  coordination?: CoordinationConfig;
  observability?: ObservabilityConfig;
  server: ServerConfig;
  security?: SecurityConfig;
  rateLimit?: RateLimitConfig;
  defaultTenantMaxConcurrentRequests?: number;
  tenants?: Record<string, TenantPolicyConfig>;
  services: Record<string, ServiceConfig>;
  routes: RouteConfig[];
}
