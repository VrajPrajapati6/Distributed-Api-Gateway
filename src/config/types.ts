import type { LogLevel } from '../utils/logger.js';

export interface ServerConfig {
  host: string;
  port: number;
  requestTimeoutMs: number;
  connectTimeoutMs: number;
  keepAliveTimeoutMs: number;
  headersTimeoutMs: number;
  shutdownTimeoutMs: number;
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

export interface ServiceConfig {
  name: string;
  instances: UpstreamInstanceConfig[];
  loadBalancing?: LoadBalancingStrategy;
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
  roles?: string[];
  scopes?: string[];
  expiresAt?: string;
}

export interface SecurityConfig {
  jwt?: JwtConfig;
  apiKeys?: ApiKeyConfig[];
}

export type RateLimitStrategy = 'ip' | 'apiKey' | 'route';

export interface RateLimitConfig {
  enabled: boolean;
  capacity: number;
  refillRate: number;
  strategy: RateLimitStrategy;
}

export interface RouteAuthPolicy {
  required?: boolean;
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
  metadata?: Record<string, unknown>;
}

export interface GatewayConfig {
  version?: string;
  loadBalancing?: LoadBalancingStrategy;
  server: ServerConfig;
  security?: SecurityConfig;
  rateLimit?: RateLimitConfig;
  services: Record<string, ServiceConfig>;
  routes: RouteConfig[];
}
