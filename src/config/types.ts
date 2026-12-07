import type { LogLevel } from '../utils/logger.js';

export interface ServerConfig {
  host: string;
  port: number;
  requestTimeoutMs: number;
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

export interface ServiceConfig {
  name: string;
  instances: UpstreamInstanceConfig[];
  timeoutMs?: number;
  preserveHostHeader?: boolean;
  connectionPool?: ConnectionPoolConfig;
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
  metadata?: Record<string, unknown>;
}

export interface GatewayConfig {
  server: ServerConfig;
  services: Record<string, ServiceConfig>;
  routes: RouteConfig[];
}
