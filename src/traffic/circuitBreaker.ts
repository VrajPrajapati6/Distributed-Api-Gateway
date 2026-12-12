import type { CircuitBreakerConfig } from '../config/types.js';
import type { UpstreamInstance } from '../core/registry.js';

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

interface CircuitEntry {
  state: CircuitState;
  failures: number;
  openedAtMs: number;
  halfOpenInFlight: number;
  halfOpenSuccesses: number;
}

/** Per-instance Circuit Breaker (`CLOSED` -> `OPEN` -> `HALF_OPEN`) with WeakMap auto-cleanup. */
export class CircuitBreaker {
  private states = new WeakMap<UpstreamInstance, CircuitEntry>();
  private readonly nowMs: () => number;
  private onTransition?: (instance: UpstreamInstance, from: CircuitState, to: CircuitState) => void;

  constructor(
    private readonly getConfig: (serviceName: string) => CircuitBreakerConfig | undefined,
    nowMs?: () => number,
    onTransition?: (instance: UpstreamInstance, from: CircuitState, to: CircuitState) => void
  ) {
    this.nowMs = nowMs ?? (() => performance.now());
    this.onTransition = onTransition;
  }

  setOnTransition(hook?: (instance: UpstreamInstance, from: CircuitState, to: CircuitState) => void): void {
    this.onTransition = hook;
  }

  isEnabled(serviceName: string): boolean {
    return Boolean(this.getConfig(serviceName)?.enabled);
  }

  getState(instance: UpstreamInstance): CircuitState {
    const cfg = this.getConfig(instance.serviceName);
    if (!cfg?.enabled) return 'CLOSED';
    const entry = this.states.get(instance);
    if (!entry) return 'CLOSED';
    this.syncCooldown(entry, instance, cfg);
    return entry.state;
  }

  canAccept(instance: UpstreamInstance): boolean {
    const cfg = this.getConfig(instance.serviceName);
    if (!cfg?.enabled) return true;
    const entry = this.states.get(instance);
    if (!entry) return true;

    this.syncCooldown(entry, instance, cfg);
    if (entry.state === 'CLOSED') return true;
    if (entry.state === 'OPEN') return false;
    return entry.halfOpenInFlight < (cfg.halfOpenMaxProbes ?? 1);
  }

  /** Reserves a Half-Open probe permit if the instance is currently `HALF_OPEN`. Returns true if probe acquired. */
  acquire(instance: UpstreamInstance): boolean {
    const cfg = this.getConfig(instance.serviceName);
    if (!cfg?.enabled) return false;
    const entry = this.getOrCreate(instance);
    this.syncCooldown(entry, instance, cfg);
    if (entry.state !== 'HALF_OPEN') return false;
    entry.halfOpenInFlight += 1;
    return true;
  }

  releaseProbe(instance: UpstreamInstance): void {
    const entry = this.states.get(instance);
    if (entry && entry.state === 'HALF_OPEN' && entry.halfOpenInFlight > 0) {
      entry.halfOpenInFlight -= 1;
    }
  }

  recordSuccess(instance: UpstreamInstance): void {
    const cfg = this.getConfig(instance.serviceName);
    if (!cfg?.enabled) return;
    const entry = this.states.get(instance);
    if (!entry) return;

    this.syncCooldown(entry, instance, cfg);
    if (entry.state === 'CLOSED') {
      entry.failures = 0;
      return;
    }
    if (entry.state === 'HALF_OPEN') {
      entry.halfOpenSuccesses += 1;
      if (entry.halfOpenSuccesses >= (cfg.halfOpenMaxProbes ?? 1)) {
        entry.state = 'CLOSED';
        entry.failures = 0;
        entry.halfOpenInFlight = 0;
        entry.halfOpenSuccesses = 0;
        this.onTransition?.(instance, 'HALF_OPEN', 'CLOSED');
      }
    }
  }

  recordFailure(instance: UpstreamInstance): void {
    const cfg = this.getConfig(instance.serviceName);
    if (!cfg?.enabled) return;
    const entry = this.getOrCreate(instance);
    this.syncCooldown(entry, instance, cfg);

    if (entry.state === 'HALF_OPEN') {
      this.tripOpen(entry, instance);
      return;
    }
    if (entry.state === 'CLOSED') {
      entry.failures += 1;
      if (entry.failures >= (cfg.failureThreshold ?? 5)) {
        this.tripOpen(entry, instance);
      }
    }
  }

  clear(): void {
    this.states = new WeakMap<UpstreamInstance, CircuitEntry>();
  }

  private getOrCreate(instance: UpstreamInstance): CircuitEntry {
    let entry = this.states.get(instance);
    if (!entry) {
      entry = { state: 'CLOSED', failures: 0, openedAtMs: 0, halfOpenInFlight: 0, halfOpenSuccesses: 0 };
      this.states.set(instance, entry);
    }
    return entry;
  }

  private syncCooldown(entry: CircuitEntry, instance: UpstreamInstance, cfg: CircuitBreakerConfig): void {
    if (entry.state === 'OPEN' && this.nowMs() - entry.openedAtMs >= (cfg.cooldownMs ?? 10_000)) {
      entry.state = 'HALF_OPEN';
      entry.halfOpenInFlight = 0;
      entry.halfOpenSuccesses = 0;
      this.onTransition?.(instance, 'OPEN', 'HALF_OPEN');
    }
  }

  private tripOpen(entry: CircuitEntry, instance: UpstreamInstance): void {
    const prev = entry.state;
    entry.state = 'OPEN';
    entry.openedAtMs = this.nowMs();
    entry.halfOpenInFlight = 0;
    entry.halfOpenSuccesses = 0;
    if (prev !== 'OPEN') {
      this.onTransition?.(instance, prev, 'OPEN');
    }
  }
}
