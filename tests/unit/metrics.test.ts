import { describe, expect, it } from 'vitest';
import { GatewayMetrics } from '../../src/observability/metrics.js';

describe('GatewayMetrics', () => {
  it('exposes Prometheus exposition text and updates HTTP, active requests, and latency histograms', async () => {
    const metrics = new GatewayMetrics({
      getInstances: () => [
        { serviceName: 'users', id: 'u1', activeConnections: 3, circuitState: 'HALF_OPEN' },
      ],
      getRedisConnected: () => true,
    });

    expect(metrics.contentType).toContain('text/plain');

    metrics.incActiveRequests();
    metrics.incActiveRequests();
    let body = await metrics.renderMetrics();
    expect(body).toContain('gateway_http_requests_active 2');

    metrics.decActiveRequests();
    metrics.decActiveRequests();
    metrics.decActiveRequests(); // Should clamp cleanly at 0 rather than go negative.

    metrics.recordHttpRequest('GET', 'users-route', 200, 12.5);
    metrics.recordHttpRequest('GET', 'users-route', 429, 1.2);
    metrics.recordUpstreamDuration('users', 'u1', 18.4);
    metrics.recordUpstreamError('users', 'u1', 'timeout');
    metrics.recordRateLimitDecision('ip', 'redis', 'rejected');
    metrics.recordLoadBalancerSelection('users', 'u1', 'least-connections');
    metrics.recordCircuitTransition('users', 'u1', 'CLOSED', 'OPEN');
    metrics.recordRetryOutcome('users', 'retry');
    metrics.recordRetryOutcome('users', 'success');
    metrics.recordCacheLookup('users-route', 'local', 'hit');
    metrics.recordRedisOperation('eval', 2.4, false);
    metrics.recordRedisOperation('get', 5.0, true);

    body = await metrics.renderMetrics();
    expect(body).toContain('gateway_http_requests_active 0');
    expect(body).toContain('gateway_http_requests_total{method="GET",route="users-route",status_code="200"} 1');
    expect(body).toContain('gateway_http_requests_total{method="GET",route="users-route",status_code="429"} 1');
    expect(body).toContain('gateway_http_request_duration_seconds_count{method="GET",route="users-route"} 2');
    expect(body).toContain('gateway_upstream_request_duration_seconds_count{service="users",instance="u1"} 1');
    expect(body).toContain('gateway_upstream_errors_total{service="users",instance="u1",error_type="timeout"} 1');
    expect(body).toContain('gateway_rate_limit_decisions_total{strategy="ip",backend="redis",result="rejected"} 1');
    expect(body).toContain('gateway_load_balancer_selections_total{service="users",instance="u1",strategy="least-connections"} 1');
    expect(body).toContain('gateway_circuit_breaker_transitions_total{service="users",instance="u1",from="CLOSED",to="OPEN"} 1');
    expect(body).toContain('gateway_retry_attempts_total{service="users",outcome="retry"} 1');
    expect(body).toContain('gateway_retry_attempts_total{service="users",outcome="success"} 1');
    expect(body).toContain('gateway_cache_requests_total{route="users-route",backend="local",result="hit"} 1');
    expect(body).toContain('gateway_redis_operation_duration_seconds_count{operation="eval"} 1');
    expect(body).toContain('gateway_redis_errors_total{operation="get"} 1');
    expect(body).toContain('gateway_backend_active_connections{service="users",instance="u1"} 3');
    expect(body).toContain('gateway_circuit_breaker_state{service="users",instance="u1"} 1');
    expect(body).toContain('gateway_redis_connected 1');
    expect(body).toMatch(/gateway_process_resident_memory_bytes \d+/);
    expect(body).toMatch(/gateway_process_heap_used_bytes \d+/);

    metrics.clear();
  });

  it('isolates registries across multiple GatewayMetrics instances without duplicate registration errors', async () => {
    const a = new GatewayMetrics();
    const b = new GatewayMetrics();

    a.recordHttpRequest('GET', 'r1', 200, 5);
    b.recordHttpRequest('POST', 'r2', 201, 8);

    const [textA, textB] = await Promise.all([a.renderMetrics(), b.renderMetrics()]);
    expect(textA).toContain('route="r1"');
    expect(textA).not.toContain('route="r2"');
    expect(textB).toContain('route="r2"');
    expect(textB).not.toContain('route="r1"');

    a.clear();
    b.clear();
  });
});
