import type { LoadBalancingStrategy } from '../config/types.js';
import type { RequestContext } from '../core/context.js';
import { ServiceUnavailableError } from '../core/errors.js';
import type { RegisteredService, StaticServiceRegistry, UpstreamInstance, UpstreamSelector } from '../core/registry.js';

/** Distributes requests across healthy instances, tracking active counts and EWMA latency. */
export class LoadBalancer implements UpstreamSelector {
  private readonly rrIndex = new Map<string, number>();

  constructor(
    private readonly registry: StaticServiceRegistry,
    private readonly getDefaultStrategy: () => LoadBalancingStrategy = () => 'round-robin',
    private readonly getEwmaAlpha: () => number = () => 0.3
  ) {}

  getService(serviceName: string): RegisteredService | undefined {
    return this.registry.getService(serviceName);
  }

  selectInstance(serviceName: string, _ctx?: RequestContext): UpstreamInstance {
    const service = this.registry.getService(serviceName);
    if (!service || service.instances.length === 0) {
      throw new ServiceUnavailableError(`No healthy instances available for service "${serviceName}"`, { serviceName });
    }

    const strategy = service.loadBalancing ?? this.getDefaultStrategy();
    const selected = strategy === 'least-connections'
      ? this.selectLeastConnections(service.instances)
      : this.selectRoundRobin(serviceName, service.instances);

    if (!selected) {
      throw new ServiceUnavailableError(`No healthy instances available for service "${serviceName}"`, { serviceName });
    }

    selected.activeConnections += 1;
    return selected;
  }

  releaseInstance(instance: UpstreamInstance): void {
    instance.activeConnections = Math.max(0, instance.activeConnections - 1);
  }

  reset(): void {
    this.rrIndex.clear();
  }

  recordLatency(instance: UpstreamInstance, latencyMs: number): void {
    const sample = Math.max(0, latencyMs);
    if (instance.ewmaLatencyMs === undefined) {
      instance.ewmaLatencyMs = sample;
      return;
    }
    const alpha = this.getEwmaAlpha();
    instance.ewmaLatencyMs = alpha * sample + (1 - alpha) * instance.ewmaLatencyMs;
  }

  private selectRoundRobin(serviceName: string, instances: readonly UpstreamInstance[]): UpstreamInstance | undefined {
    const len = instances.length;
    const start = (this.rrIndex.get(serviceName) ?? 0) % len;

    for (let offset = 0; offset < len; offset++) {
      const idx = (start + offset) % len;
      const candidate = instances[idx];
      if (candidate?.healthy) {
        this.rrIndex.set(serviceName, (idx + 1) % len);
        return candidate;
      }
    }
    return undefined;
  }

  private selectLeastConnections(instances: readonly UpstreamInstance[]): UpstreamInstance | undefined {
    let best: UpstreamInstance | undefined;
    for (const candidate of instances) {
      if (!candidate.healthy) continue;
      if (!best || candidate.activeConnections < best.activeConnections) {
        best = candidate;
        continue;
      }
      // Break activeConnections ties by lower EWMA latency (0 treats unmeasured nodes optimistically).
      if (candidate.activeConnections === best.activeConnections) {
        if ((candidate.ewmaLatencyMs ?? 0) < (best.ewmaLatencyMs ?? 0)) {
          best = candidate;
        }
      }
    }
    return best;
  }
}
