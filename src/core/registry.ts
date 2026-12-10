import type { CircuitBreakerConfig, ConnectionPoolConfig, LoadBalancingStrategy, RetryConfig, ServiceConfig } from '../config/types.js';
import type { RequestContext } from './context.js';
import { ServiceUnavailableError } from './errors.js';

export interface UpstreamInstance {
  readonly id: string;
  readonly serviceName: string;
  readonly url: URL;
  healthy: boolean;
  activeConnections: number;
  ewmaLatencyMs?: number;
  readonly metadata?: Record<string, unknown>;
}

export interface RegisteredService {
  readonly name: string;
  readonly instances: UpstreamInstance[];
  readonly loadBalancing?: LoadBalancingStrategy;
  readonly healthCheckPath?: string;
  readonly circuitBreaker?: CircuitBreakerConfig;
  readonly retry?: RetryConfig;
  readonly maxConcurrentRequests?: number;
  readonly timeoutMs?: number;
  readonly connectTimeoutMs?: number;
  readonly preserveHostHeader: boolean;
  readonly connectionPool?: ConnectionPoolConfig;
}

export interface UpstreamSelector {
  selectInstance(serviceName: string, ctx?: RequestContext, excludeIds?: ReadonlySet<string>): UpstreamInstance;
  releaseInstance?(instance: UpstreamInstance, ctx?: RequestContext): void;
  recordLatency?(instance: UpstreamInstance, latencyMs: number): void;
  getService(serviceName: string): RegisteredService | undefined;
}

export class StaticServiceRegistry implements UpstreamSelector {
  private readonly services = new Map<string, RegisteredService>();

  constructor(configs: Record<string, ServiceConfig> = {}) {
    this.replaceServices(configs);
  }

  registerService(key: string, config: ServiceConfig): void {
    const serviceName = config.name || key;
    this.services.set(key, {
      name: serviceName,
      instances: config.instances.map((inst) => ({
        id: inst.id,
        serviceName,
        url: new URL(inst.url),
        healthy: true,
        activeConnections: 0,
        metadata: inst.metadata,
      })),
      loadBalancing: config.loadBalancing,
      healthCheckPath: config.healthCheckPath,
      circuitBreaker: config.circuitBreaker,
      retry: config.retry,
      maxConcurrentRequests: config.maxConcurrentRequests,
      timeoutMs: config.timeoutMs,
      connectTimeoutMs: config.connectTimeoutMs,
      preserveHostHeader: config.preserveHostHeader ?? false,
      connectionPool: config.connectionPool,
    });
  }

  deregisterService(key: string): boolean {
    return this.services.delete(key);
  }

  replaceServices(configs: Record<string, ServiceConfig>): void {
    this.services.clear();
    for (const [key, cfg] of Object.entries(configs)) {
      this.registerService(key, cfg);
    }
  }

  setInstanceHealth(serviceKey: string, instanceId: string, healthy: boolean): boolean {
    const inst = this.services.get(serviceKey)?.instances.find((i) => i.id === instanceId);
    if (!inst) return false;
    inst.healthy = healthy;
    return true;
  }

  getService(name: string) { return this.services.get(name); }
  listServices() { return Array.from(this.services.values()); }

  selectInstance(serviceName: string, _ctx: RequestContext): UpstreamInstance {
    const healthy = this.services.get(serviceName)?.instances.find((inst) => inst.healthy);
    if (!healthy) {
      throw new ServiceUnavailableError(`No healthy instances available for service "${serviceName}"`, { serviceName });
    }
    return healthy;
  }
}
