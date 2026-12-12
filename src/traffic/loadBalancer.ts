import type { LoadBalancingStrategy } from '../config/types.js';
import type { RequestContext } from '../core/context.js';
import { ServiceUnavailableError } from '../core/errors.js';
import type { RegisteredService, StaticServiceRegistry, UpstreamInstance, UpstreamSelector } from '../core/registry.js';
import type { CircuitBreaker } from './circuitBreaker.js';

/** Distributes requests across healthy, circuit-eligible instances and tracks active counts + EWMA. */
export class LoadBalancer implements UpstreamSelector {
  private readonly rrIndex = new Map<string, number>();
  private readonly activeProbes = new WeakSet<RequestContext>();
  private onSelect?: (instance: UpstreamInstance, strategy: LoadBalancingStrategy) => void;

  constructor(
    private readonly registry: StaticServiceRegistry,
    private readonly getDefaultStrategy: () => LoadBalancingStrategy = () => 'round-robin',
    private readonly getEwmaAlpha: () => number = () => 0.3,
    private readonly circuitBreaker?: CircuitBreaker
  ) {}

  setOnSelect(hook?: (instance: UpstreamInstance, strategy: LoadBalancingStrategy) => void): void {
    this.onSelect = hook;
  }

  getService(serviceName: string): RegisteredService | undefined {
    return this.registry.getService(serviceName);
  }

  selectInstance(
    serviceName: string,
    ctx?: RequestContext,
    excludeIds?: ReadonlySet<string>
  ): UpstreamInstance {
    const service = this.registry.getService(serviceName);
    if (!service || service.instances.length === 0) {
      throw new ServiceUnavailableError(`No healthy instances available for service "${serviceName}"`, { serviceName });
    }

    const strategy = service.loadBalancing ?? this.getDefaultStrategy();
    let selected = strategy === 'least-connections'
      ? this.selectLeastConnections(service.instances, excludeIds)
      : this.selectRoundRobin(serviceName, service.instances, excludeIds);

    // If all eligible instances were already tried on an earlier retry, allow retrying an eligible one.
    if (!selected && excludeIds && excludeIds.size > 0) {
      selected = strategy === 'least-connections'
        ? this.selectLeastConnections(service.instances)
        : this.selectRoundRobin(serviceName, service.instances);
    }

    if (!selected) {
      throw new ServiceUnavailableError(`No eligible instances available for service "${serviceName}"`, { serviceName });
    }

    const isProbe = this.circuitBreaker?.acquire(selected) ?? false;
    if (isProbe && ctx) this.activeProbes.add(ctx);
    selected.activeConnections += 1;
    this.onSelect?.(selected, strategy);
    return selected;
  }

  releaseInstance(instance: UpstreamInstance, ctx?: RequestContext): void {
    instance.activeConnections = Math.max(0, instance.activeConnections - 1);
    if (ctx && this.activeProbes.delete(ctx)) {
      this.circuitBreaker?.releaseProbe(instance);
    }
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

  private isEligible(candidate: UpstreamInstance): boolean {
    return candidate.healthy && (!this.circuitBreaker || this.circuitBreaker.canAccept(candidate));
  }

  private selectRoundRobin(
    serviceName: string,
    instances: readonly UpstreamInstance[],
    excludeIds?: ReadonlySet<string>
  ): UpstreamInstance | undefined {
    const len = instances.length;
    const start = (this.rrIndex.get(serviceName) ?? 0) % len;

    for (let offset = 0; offset < len; offset++) {
      const idx = (start + offset) % len;
      const candidate = instances[idx];
      if (candidate && this.isEligible(candidate) && !excludeIds?.has(candidate.id)) {
        this.rrIndex.set(serviceName, (idx + 1) % len);
        return candidate;
      }
    }
    return undefined;
  }

  private selectLeastConnections(
    instances: readonly UpstreamInstance[],
    excludeIds?: ReadonlySet<string>
  ): UpstreamInstance | undefined {
    let best: UpstreamInstance | undefined;
    for (const candidate of instances) {
      if (!this.isEligible(candidate) || excludeIds?.has(candidate.id)) continue;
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
