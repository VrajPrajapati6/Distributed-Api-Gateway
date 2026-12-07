import type { ConnectionPoolConfig, ServiceConfig } from '../config/types.js';
import type { RequestContext } from './context.js';
import { ServiceUnavailableError } from './errors.js';

export interface UpstreamInstance {
  readonly id: string;
  readonly serviceName: string;
  readonly url: URL;
  healthy: boolean;
  readonly metadata?: Record<string, unknown>;
}

export interface RegisteredService {
  readonly name: string;
  readonly instances: UpstreamInstance[];
  readonly timeoutMs?: number;
  readonly preserveHostHeader: boolean;
  readonly connectionPool?: ConnectionPoolConfig;
}

/** Extension seam for Phase 2 load balancers (Round Robin, Least Connections, P2C). */
export interface UpstreamSelector {
  selectInstance(serviceName: string, ctx: RequestContext): UpstreamInstance;
  getService(serviceName: string): RegisteredService | undefined;
}

export class StaticServiceRegistry implements UpstreamSelector {
  private readonly services = new Map<string, RegisteredService>();

  constructor(configs: Record<string, ServiceConfig> = {}) {
    for (const [key, cfg] of Object.entries(configs)) {
      this.registerService(key, cfg);
    }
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
        metadata: inst.metadata,
      })),
      timeoutMs: config.timeoutMs,
      preserveHostHeader: config.preserveHostHeader ?? false,
      connectionPool: config.connectionPool,
    });
  }

  getService(name: string) { return this.services.get(name); }
  listServices() { return Array.from(this.services.values()); }

  selectInstance(serviceName: string, _ctx: RequestContext): UpstreamInstance {
    const service = this.services.get(serviceName);
    const healthy = service?.instances.find((inst) => inst.healthy);
    if (!healthy) {
      throw new ServiceUnavailableError(`No healthy instances available for service "${serviceName}"`, { serviceName });
    }
    return healthy;
  }
}
