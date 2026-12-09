import http from 'node:http';
import https from 'node:https';
import type { HealthCheckConfig } from '../config/types.js';
import type { StaticServiceRegistry, UpstreamInstance } from '../core/registry.js';
import type { Logger } from '../utils/logger.js';

interface ProbeState {
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  inFlight: boolean;
}

export type HealthProbe = (targetUrl: URL, timeoutMs: number, signal: AbortSignal) => Promise<boolean>;

/** Periodically probes registered backend instances over HTTP and updates `healthy` flags. */
export class HealthChecker {
  private readonly states = new WeakMap<UpstreamInstance, ProbeState>();
  private readonly activeControllers = new Set<AbortController>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly registry: StaticServiceRegistry,
    private readonly getConfig: () => HealthCheckConfig | undefined,
    private readonly logger: Logger,
    private readonly probe: HealthProbe = probeHttp
  ) {}

  start(): void {
    this.stop();
    const cfg = this.getConfig();
    if (!cfg?.enabled) return;

    const intervalMs = cfg.intervalMs ?? 5_000;
    this.timer = setInterval(() => {
      void this.runCheckCycle();
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    for (const controller of this.activeControllers) {
      controller.abort();
    }
    this.activeControllers.clear();
  }

  async runCheckCycle(): Promise<void> {
    const cfg = this.getConfig();
    if (!cfg?.enabled) return;

    const tasks: Promise<void>[] = [];
    for (const service of this.registry.listServices()) {
      const path = service.healthCheckPath ?? cfg.path ?? '/health';
      for (const instance of service.instances) {
        tasks.push(this.checkInstance(instance, path, cfg));
      }
    }
    await Promise.allSettled(tasks);
  }

  async checkInstance(instance: UpstreamInstance, path: string, cfg: HealthCheckConfig): Promise<void> {
    let state = this.states.get(instance);
    if (!state) {
      state = { consecutiveFailures: 0, consecutiveSuccesses: 0, inFlight: false };
      this.states.set(instance, state);
    }
    if (state.inFlight) return;

    state.inFlight = true;
    const controller = new AbortController();
    this.activeControllers.add(controller);

    try {
      const ok = await this.probe(new URL(path, instance.url), cfg.timeoutMs ?? 1_000, controller.signal);
      if (ok) {
        state.consecutiveFailures = 0;
        state.consecutiveSuccesses += 1;
        const recoveryThreshold = cfg.recoveryThreshold ?? 2;
        if (!instance.healthy && state.consecutiveSuccesses >= recoveryThreshold) {
          instance.healthy = true;
          this.logger.info('Backend instance recovered', { service: instance.serviceName, instanceId: instance.id });
        }
      } else {
        state.consecutiveSuccesses = 0;
        state.consecutiveFailures += 1;
        const failureThreshold = cfg.failureThreshold ?? 3;
        if (instance.healthy && state.consecutiveFailures >= failureThreshold) {
          instance.healthy = false;
          this.logger.warn('Backend instance marked unhealthy', {
            service: instance.serviceName,
            instanceId: instance.id,
            consecutiveFailures: state.consecutiveFailures,
          });
        }
      }
    } finally {
      state.inFlight = false;
      this.activeControllers.delete(controller);
    }
  }
}

function probeHttp(targetUrl: URL, timeoutMs: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  const requestFn = targetUrl.protocol === 'https:' ? https.request : http.request;

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(ok);
    };

    const req = requestFn(targetUrl, { method: 'GET' }, (res) => {
      res.resume(); // Drain response body so socket closes/reuses cleanly.
      res.once('end', () => {
        const code = res.statusCode ?? 0;
        finish(code >= 200 && code < 300);
      });
      res.once('error', () => finish(false));
    });

    const onAbort = () => {
      req.destroy();
      finish(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      req.destroy();
      finish(false);
    }, timeoutMs);
    timer.unref?.();

    req.on('error', () => finish(false));
    req.end();
  });
}
