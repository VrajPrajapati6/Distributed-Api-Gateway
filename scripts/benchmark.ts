import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { validateGatewayConfig, type GatewayConfigInput } from '../src/config/loader.js';
import { GatewayServer } from '../src/core/server.js';

interface BenchmarkResult {
  scenario: string;
  requests: number;
  concurrency: number;
  durationSec: number;
  rps: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  errorRatePct: number;
  statusCounts: Record<number, number>;
  gatewayRssMb: number;
}

interface HttpResult {
  statusCode: number;
  latencyMs: number;
  networkError: boolean;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function sendOnce(agent: http.Agent, url: URL): Promise<HttpResult> {
  const startNs = process.hrtime.bigint();
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        agent,
      },
      (res) => {
        res.resume();
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            latencyMs: Number(process.hrtime.bigint() - startNs) / 1_000_000,
            networkError: false,
          });
        });
      }
    );
    req.on('error', () => {
      resolve({
        statusCode: 0,
        latencyMs: Number(process.hrtime.bigint() - startNs) / 1_000_000,
        networkError: true,
      });
    });
    req.end();
  });
}

async function runLoad(
  scenario: string,
  targets: URL[],
  totalRequests: number,
  concurrency: number,
  isErrorStatus: (status: number) => boolean = (status) => status === 0 || status >= 400
): Promise<BenchmarkResult> {
  const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency + 16 });
  const latencies: number[] = [];
  const statusCounts: Record<number, number> = {};
  let errorCount = 0;
  let nextIdx = 0;

  // Short warmup outside timed measurement window.
  for (let i = 0; i < Math.min(20, targets.length * 5); i++) {
    await sendOnce(agent, targets[i % targets.length]!);
  }

  const startedNs = process.hrtime.bigint();

  async function worker(): Promise<void> {
    while (true) {
      const idx = nextIdx++;
      if (idx >= totalRequests) return;
      const res = await sendOnce(agent, targets[idx % targets.length]!);
      latencies.push(res.latencyMs);
      statusCounts[res.statusCode] = (statusCounts[res.statusCode] ?? 0) + 1;
      if (res.networkError || isErrorStatus(res.statusCode)) {
        errorCount += 1;
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const durationSec = Math.max(0.001, Number(process.hrtime.bigint() - startedNs) / 1_000_000_000);
  agent.destroy();

  latencies.sort((a, b) => a - b);
  const sum = latencies.reduce((acc, v) => acc + v, 0);

  return {
    scenario,
    requests: totalRequests,
    concurrency,
    durationSec: Number(durationSec.toFixed(3)),
    rps: Number((totalRequests / durationSec).toFixed(1)),
    avgMs: Number((sum / latencies.length).toFixed(2)),
    p50Ms: Number(percentile(latencies, 50).toFixed(2)),
    p95Ms: Number(percentile(latencies, 95).toFixed(2)),
    p99Ms: Number(percentile(latencies, 99).toFixed(2)),
    errorRatePct: Number(((errorCount / totalRequests) * 100).toFixed(2)),
    statusCounts,
    gatewayRssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1)),
  };
}

async function startMockBackend(): Promise<{
  baseUrl: string;
  setDelayMs: (ms: number) => void;
  setFailureStatus: (status: number | null) => void;
  stop: () => Promise<void>;
}> {
  let delayMs = 0;
  let failureStatus: number | null = null;
  let seq = 0;

  const server = http.createServer((req, res) => {
    const respond = () => {
      if (failureStatus !== null) {
        res.writeHead(failureStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'simulated backend failure' }));
        return;
      }
      seq += 1;
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=60',
      });
      res.end(JSON.stringify({ ok: true, seq, path: req.url ?? '/' }));
    };

    if (delayMs > 0) {
      setTimeout(respond, delayMs);
    } else {
      respond();
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    setDelayMs: (ms) => {
      delayMs = ms;
    },
    setFailureStatus: (status) => {
      failureStatus = status;
    },
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

function buildGatewayConfig(backendUrl: string, overrides?: Partial<GatewayConfigInput>): GatewayConfigInput {
  return {
    server: { host: '127.0.0.1', port: 0, logLevel: 'silent', requestTimeoutMs: 5_000 },
    services: {
      bench: {
        name: 'bench',
        instances: [{ id: 'b1', url: backendUrl }],
      },
    },
    routes: [
      { id: 'bench-uncached', pathPrefix: '/api/direct', service: 'bench', stripPrefix: '/api' },
      {
        id: 'bench-cached',
        pathPrefix: '/api/cached',
        service: 'bench',
        stripPrefix: '/api',
        cache: { enabled: true, ttlMs: 30_000, backend: 'local' },
      },
    ],
    ...overrides,
  };
}

async function main(): Promise<void> {
  const backend = await startMockBackend();
  const results: BenchmarkResult[] = [];

  try {
    // 1. Direct Backend Baseline
    results.push(await runLoad('1. Direct Backend Baseline', [new URL(`${backend.baseUrl}/items`)], 1500, 20));

    // 2. Single Gateway Instance (Uncached)
    const gwSingle = new GatewayServer({ config: validateGatewayConfig(buildGatewayConfig(backend.baseUrl)) });
    const addrSingle = await gwSingle.start();
    const urlSingle = `http://${addrSingle.host}:${addrSingle.port}`;
    try {
      results.push(await runLoad('2. Single Gateway (Uncached)', [new URL(`${urlSingle}/api/direct/items`)], 1500, 20));
    } finally {
      await gwSingle.stop();
    }

    // 3. One vs Two Gateway Instances (Distributed / Horizontal Comparison)
    const gwA = new GatewayServer({ config: validateGatewayConfig(buildGatewayConfig(backend.baseUrl)) });
    const gwB = new GatewayServer({ config: validateGatewayConfig(buildGatewayConfig(backend.baseUrl)) });
    const [addrA, addrB] = await Promise.all([gwA.start(), gwB.start()]);
    const urlA = `http://${addrA.host}:${addrA.port}`;
    const urlB = `http://${addrB.host}:${addrB.port}`;
    try {
      results.push(
        await runLoad(
          '3. Two Gateways Round-Robin (Uncached)',
          [new URL(`${urlA}/api/direct/items`), new URL(`${urlB}/api/direct/items`)],
          1500,
          20
        )
      );

      // 4. Cache MISS vs Cache HIT
      let missCounter = 0;
      const missUrl = `${urlA}/api/cached/miss`;
      // Unique query keys force misses without polluting hit test key.
      const missAgent = new http.Agent({ keepAlive: true, maxSockets: 20 });
      const missLatencies: number[] = [];
      const missStatusCounts: Record<number, number> = {};
      const missStarted = process.hrtime.bigint();
      await Promise.all(
        Array.from({ length: 10 }, async () => {
          for (let i = 0; i < 40; i++) {
            const id = ++missCounter;
            const res = await sendOnce(missAgent, new URL(`${missUrl}?k=${id}`));
            missLatencies.push(res.latencyMs);
            missStatusCounts[res.statusCode] = (missStatusCounts[res.statusCode] ?? 0) + 1;
          }
        })
      );
      const missDuration = Math.max(0.001, Number(process.hrtime.bigint() - missStarted) / 1_000_000_000);
      missAgent.destroy();
      missLatencies.sort((a, b) => a - b);
      results.push({
        scenario: '4a. Cache MISS Workload',
        requests: missLatencies.length,
        concurrency: 10,
        durationSec: Number(missDuration.toFixed(3)),
        rps: Number((missLatencies.length / missDuration).toFixed(1)),
        avgMs: Number((missLatencies.reduce((a, b) => a + b, 0) / missLatencies.length).toFixed(2)),
        p50Ms: Number(percentile(missLatencies, 50).toFixed(2)),
        p95Ms: Number(percentile(missLatencies, 95).toFixed(2)),
        p99Ms: Number(percentile(missLatencies, 99).toFixed(2)),
        errorRatePct: 0,
        statusCounts: missStatusCounts,
        gatewayRssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1)),
      });

      results.push(await runLoad('4b. Cache HIT Workload', [new URL(`${urlA}/api/cached/hot`)], 2000, 20));

      // 5. High-Concurrency Load
      results.push(await runLoad('5. High Concurrency (c=50)', [new URL(`${urlA}/api/direct/load`)], 2000, 50));

      // 6. Rate-Limited Traffic (Burst exceeding capacity -> 200 + 429)
      gwA.reloadConfig(
        buildGatewayConfig(backend.baseUrl, {
          rateLimit: { enabled: true, capacity: 100, refillRate: 50, strategy: 'ip' },
        })
      );
      results.push(
        await runLoad(
          '6. Rate-Limited Traffic (cap=100, 50/s)',
          [new URL(`${urlA}/api/direct/rl`)],
          500,
          20,
          (status) => status === 0 || status >= 500
        )
      );

      // 7. Upstream Latency Simulation (20ms backend delay)
      gwA.reloadConfig(buildGatewayConfig(backend.baseUrl));
      backend.setDelayMs(20);
      results.push(await runLoad('7. Upstream Latency (20ms delay)', [new URL(`${urlA}/api/direct/slow`)], 200, 20));
      backend.setDelayMs(0);

      // 8. Upstream Failure Simulation (503 responses + CB/retry)
      gwA.reloadConfig(
        buildGatewayConfig(backend.baseUrl, {
          circuitBreaker: { enabled: true, failureThreshold: 5, cooldownMs: 5_000, halfOpenMaxProbes: 1 },
          retry: { enabled: true, maxRetries: 1, baseDelayMs: 5, maxDelayMs: 20 },
        })
      );
      backend.setFailureStatus(503);
      results.push(await runLoad('8. Upstream Failure (503 + Retry/CB)', [new URL(`${urlA}/api/direct/fail`)], 150, 10));
      backend.setFailureStatus(null);
    } finally {
      await Promise.all([gwA.stop(), gwB.stop()]);
    }
  } finally {
    await backend.stop();
  }

  console.log('\nAPI Infrastructure Benchmark Results\n');
  console.log('| Scenario | Requests | Concurrency | RPS | Avg (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Error % | Statuses | RSS (MB) |');
  console.log('|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|');
  for (const r of results) {
    const statuses = Object.entries(r.statusCounts)
      .sort(([a], [b]) => Number(a) - Number(b))
      .map(([code, count]) => `${code}:${count}`)
      .join(', ');
    console.log(
      `| ${r.scenario} | ${r.requests} | ${r.concurrency} | ${r.rps} | ${r.avgMs} | ${r.p50Ms} | ${r.p95Ms} | ${r.p99Ms} | ${r.errorRatePct}% | ${statuses} | ${r.gatewayRssMb} |`
    );
  }
}

void main().catch((err) => {
  console.error('Benchmark failed:', err);
  process.exitCode = 1;
});
