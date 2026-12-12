import { Counter, Gauge, Histogram, Registry } from 'prom-client';
import type { CircuitState } from '../traffic/circuitBreaker.js';

export type UpstreamErrorCategory =
  | 'connection_error'
  | 'timeout'
  | 'upstream_5xx'
  | 'stream_error'
  | 'client_aborted'
  | 'other';

export interface MetricsScrapeProviders {
  getInstances?: () => Array<{ serviceName: string; id: string; activeConnections: number; circuitState: CircuitState }>;
  getRedisConnected?: () => boolean;
}

const HTTP_LATENCY_BUCKETS = [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const REDIS_LATENCY_BUCKETS = [0.0005, 0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1];

const CIRCUIT_STATE_VALUE: Record<CircuitState, number> = {
  CLOSED: 0,
  HALF_OPEN: 1,
  OPEN: 2,
};

/**
 * Per-gateway isolated Prometheus metrics registry.
 * Uses bounded, normalized labels to avoid unbounded cardinality and zero background timers.
 */
export class GatewayMetrics {
  readonly registry = new Registry();
  private activeRequestCount = 0;

  private readonly httpRequestsTotal: Counter<'method' | 'route' | 'status_code'>;
  private readonly httpRequestDurationSeconds: Histogram<'method' | 'route'>;
  private readonly httpRequestsActive: Gauge;
  private readonly upstreamRequestDurationSeconds: Histogram<'service' | 'instance'>;
  private readonly upstreamErrorsTotal: Counter<'service' | 'instance' | 'error_type'>;
  private readonly rateLimitDecisionsTotal: Counter<'strategy' | 'backend' | 'result'>;
  private readonly lbSelectionsTotal: Counter<'service' | 'instance' | 'strategy'>;
  private readonly circuitBreakerTransitionsTotal: Counter<'service' | 'instance' | 'from' | 'to'>;
  private readonly retryAttemptsTotal: Counter<'service' | 'outcome'>;
  private readonly cacheRequestsTotal: Counter<'route' | 'backend' | 'result'>;
  private readonly redisErrorsTotal: Counter<'operation'>;
  private readonly redisOperationDurationSeconds: Histogram<'operation'>;

  constructor(private readonly providers: MetricsScrapeProviders = {}) {
    const registers = [this.registry];

    this.httpRequestsTotal = new Counter({
      name: 'gateway_http_requests_total',
      help: 'Total HTTP requests processed by the API gateway',
      labelNames: ['method', 'route', 'status_code'],
      registers,
    });

    this.httpRequestDurationSeconds = new Histogram({
      name: 'gateway_http_request_duration_seconds',
      help: 'End-to-end gateway HTTP request duration in seconds',
      labelNames: ['method', 'route'],
      buckets: HTTP_LATENCY_BUCKETS,
      registers,
    });

    this.httpRequestsActive = new Gauge({
      name: 'gateway_http_requests_active',
      help: 'Number of HTTP requests currently being processed by the gateway',
      registers,
    });

    this.upstreamRequestDurationSeconds = new Histogram({
      name: 'gateway_upstream_request_duration_seconds',
      help: 'Upstream backend request duration in seconds',
      labelNames: ['service', 'instance'],
      buckets: HTTP_LATENCY_BUCKETS,
      registers,
    });

    this.upstreamErrorsTotal = new Counter({
      name: 'gateway_upstream_errors_total',
      help: 'Total upstream request errors by category',
      labelNames: ['service', 'instance', 'error_type'],
      registers,
    });

    this.rateLimitDecisionsTotal = new Counter({
      name: 'gateway_rate_limit_decisions_total',
      help: 'Rate limit evaluation decisions across local and Redis Token Bucket limiters',
      labelNames: ['strategy', 'backend', 'result'],
      registers,
    });

    this.lbSelectionsTotal = new Counter({
      name: 'gateway_load_balancer_selections_total',
      help: 'Total backend instance selections performed by the load balancer',
      labelNames: ['service', 'instance', 'strategy'],
      registers,
    });

    this.circuitBreakerTransitionsTotal = new Counter({
      name: 'gateway_circuit_breaker_transitions_total',
      help: 'Total per-instance circuit breaker state transitions',
      labelNames: ['service', 'instance', 'from', 'to'],
      registers,
    });

    this.retryAttemptsTotal = new Counter({
      name: 'gateway_retry_attempts_total',
      help: 'Upstream retry attempts and final outcomes',
      labelNames: ['service', 'outcome'],
      registers,
    });

    this.cacheRequestsTotal = new Counter({
      name: 'gateway_cache_requests_total',
      help: 'Response cache lookup outcomes by route and backend',
      labelNames: ['route', 'backend', 'result'],
      registers,
    });

    this.redisErrorsTotal = new Counter({
      name: 'gateway_redis_errors_total',
      help: 'Total Redis operation errors by operation type',
      labelNames: ['operation'],
      registers,
    });

    this.redisOperationDurationSeconds = new Histogram({
      name: 'gateway_redis_operation_duration_seconds',
      help: 'Duration of Redis operations in seconds',
      labelNames: ['operation'],
      buckets: REDIS_LATENCY_BUCKETS,
      registers,
    });

    const activeBackendConns = new Gauge({
      name: 'gateway_backend_active_connections',
      help: 'Current active gateway-tracked requests per backend instance',
      labelNames: ['service', 'instance'],
      registers,
      collect: () => {
        activeBackendConns.reset();
        for (const inst of this.providers.getInstances?.() ?? []) {
          activeBackendConns.set({ service: inst.serviceName, instance: inst.id }, inst.activeConnections);
        }
      },
    });

    const cbStateGauge = new Gauge({
      name: 'gateway_circuit_breaker_state',
      help: 'Current per-instance circuit breaker state (0=CLOSED, 1=HALF_OPEN, 2=OPEN)',
      labelNames: ['service', 'instance'],
      registers,
      collect: () => {
        cbStateGauge.reset();
        for (const inst of this.providers.getInstances?.() ?? []) {
          cbStateGauge.set({ service: inst.serviceName, instance: inst.id }, CIRCUIT_STATE_VALUE[inst.circuitState]);
        }
      },
    });

    const redisConnectedGauge = new Gauge({
      name: 'gateway_redis_connected',
      help: 'Whether the gateway Redis command client is currently connected (1=connected, 0=disconnected/disabled)',
      registers,
      collect: () => {
        redisConnectedGauge.set(this.providers.getRedisConnected?.() ? 1 : 0);
      },
    });

    const rssGauge = new Gauge({
      name: 'gateway_process_resident_memory_bytes',
      help: 'Gateway Node.js process resident set size (RSS) in bytes',
      registers,
      collect: () => {
        rssGauge.set(process.memoryUsage().rss);
      },
    });

    const heapGauge = new Gauge({
      name: 'gateway_process_heap_used_bytes',
      help: 'Gateway Node.js process V8 heap used in bytes',
      registers,
      collect: () => {
        heapGauge.set(process.memoryUsage().heapUsed);
      },
    });
  }

  get contentType(): string {
    return this.registry.contentType;
  }

  renderMetrics(): Promise<string> {
    return this.registry.metrics();
  }

  incActiveRequests(): void {
    this.activeRequestCount += 1;
    this.httpRequestsActive.set(this.activeRequestCount);
  }

  decActiveRequests(): void {
    this.activeRequestCount = Math.max(0, this.activeRequestCount - 1);
    this.httpRequestsActive.set(this.activeRequestCount);
  }

  recordHttpRequest(method: string, route: string, statusCode: number, durationMs: number): void {
    const normalizedStatus = String(statusCode || 500);
    this.httpRequestsTotal.inc({ method, route, status_code: normalizedStatus });
    this.httpRequestDurationSeconds.observe({ method, route }, Math.max(0, durationMs) / 1_000);
  }

  recordUpstreamDuration(service: string, instance: string, durationMs: number): void {
    this.upstreamRequestDurationSeconds.observe({ service, instance }, Math.max(0, durationMs) / 1_000);
  }

  recordUpstreamError(service: string, instance: string, errorType: UpstreamErrorCategory): void {
    this.upstreamErrorsTotal.inc({ service, instance, error_type: errorType });
  }

  recordRateLimitDecision(strategy: string, backend: string, result: 'allowed' | 'rejected' | 'error'): void {
    this.rateLimitDecisionsTotal.inc({ strategy, backend, result });
  }

  recordLoadBalancerSelection(service: string, instance: string, strategy: string): void {
    this.lbSelectionsTotal.inc({ service, instance, strategy });
  }

  recordCircuitTransition(service: string, instance: string, from: CircuitState, to: CircuitState): void {
    this.circuitBreakerTransitionsTotal.inc({ service, instance, from, to });
  }

  recordRetryOutcome(service: string, outcome: 'retry' | 'success' | 'exhausted'): void {
    this.retryAttemptsTotal.inc({ service, outcome });
  }

  recordCacheLookup(route: string, backend: string, result: 'hit' | 'miss' | 'stale' | 'bypass'): void {
    this.cacheRequestsTotal.inc({ route, backend, result });
  }

  recordRedisOperation(operation: string, durationMs: number, errored: boolean): void {
    this.redisOperationDurationSeconds.observe({ operation }, Math.max(0, durationMs) / 1_000);
    if (errored) {
      this.redisErrorsTotal.inc({ operation });
    }
  }

  clear(): void {
    this.registry.clear();
  }
}
