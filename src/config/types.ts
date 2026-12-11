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

export interface CacheConfig {
  enabled: boolean;
  maxEntries?: number;
  maxTotalBytes?: number;
  maxEntryBytes?: number;
  defaultTtlMs?: number;
}

export interface RouteCacheConfig {
  enabled: boolean;
  ttlMs?: number;
  swrEnabled?: boolean;
  staleWhileRevalidateMs?: number;
  scope?: CacheScope;
  varyHeaders?: string[];
  maxEntryBytes?: number;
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
  server: ServerConfig;
  security?: SecurityConfig;
  rateLimit?: RateLimitConfig;
  defaultTenantMaxConcurrentRequests?: number;
  tenants?: Record<string, TenantPolicyConfig>;
  services: Record<string, ServiceConfig>;
  routes: RouteConfig[];
}
