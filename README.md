# Distributed API Gateway

**Distributed API Gateway** (`distributed-api-gateway`) is a centralized, modular API Gateway and HTTP/1.1 reverse proxy built using Node.js, strict TypeScript, native `node:http` / `node:https` / `node:crypto` APIs, Redis, Docker and Docker Compose, Prometheus, and Grafana OSS.

Modern backend systems typically split capabilities across specialized services such as Users, Orders, Payments, Inventory, and Notifications. Without an API gateway, external clients must track service addresses directly, and each backend service must duplicate authentication, authorization, routing, rate limiting, response caching, timeouts, failure isolation, and request correlation.

This project solves that problem by placing a single programmable traffic-management engine between external clients and internal backend services. Rather than implementing domain business logic, the repository focuses strictly on backend infrastructure: HTTP lifecycle management, composable middleware execution, concurrency control, reliability mechanisms, multi-instance Redis coordination, runtime observability, and reproducible multi-container deployment.

### Feature Summary

- Native HTTP/1.1 reverse proxy with streaming, backpressure, and keep-alive connection pooling.
- HS256 JWT / API-key authentication, RBAC authorization, and tenant-aware Token Bucket rate limiting.
- Round Robin and Least Connections load balancing with EWMA latency tracking and active health checks.
- Per-instance circuit breakers, bounded retries, LRU response caching, Single-Flight, and Stale-While-Revalidate.
- Redis-backed shared rate limiting, shared caching, distributed Single-Flight locks, and Pub/Sub coordination.
- Prometheus `/metrics` instrumentation, structured JSON logs with redaction, and auto-provisioned Grafana dashboards.
- Six-container Docker Compose deployment (`redis`, `backends`, `gateway-a`, `gateway-b`, `prometheus`, `grafana`).

### Table of Contents

- [Project Overview](#project-overview)
- [Section 1 — Gateway Core Engine](#section-1--gateway-core-engine)
- [Section 2 — Intelligent Traffic Management](#section-2--intelligent-traffic-management)
- [Section 3 — Performance and Reliability Engine](#section-3--performance-and-reliability-engine)
- [Section 4 — Distributed Infrastructure](#section-4--distributed-infrastructure)
- [Section 5 — Observability and Production Engineering](#section-5--observability-and-production-engineering)
- [Section 6 — Containerization and Complete Deployment](#section-6--containerization-and-complete-deployment)
- [Project Structure and Configuration Reference](#project-structure-and-configuration-reference)
- [Running and Testing the Project](#running-and-testing-the-project)
- [Engineering Decisions and Trade-offs](#engineering-decisions-and-trade-offs)
- [Known Limitations and Scope Boundaries](#known-limitations-and-scope-boundaries)
- [API Demonstration](#api-demonstration)

## Project Overview

```mermaid
flowchart TD
    Clients["External Clients\n(Browser / Mobile / API Consumers)"] -->|"HTTP Requests"| GwCluster

    subgraph GwCluster["Gateway Cluster (Independent Replicas: Shared Redis + Process-Local State)"]
        direction LR
        GwA["Gateway A (Port 8080)\nRouting, Auth, Rate Limiting,\nCaching, Retries & Load Balancing"]
        GwB["Gateway B (Port 8081)\nRouting, Auth, Rate Limiting,\nCaching, Retries & Load Balancing"]
    end

    GwA <-->|"Shared Quotas, Cache,\nLocks & Events"| Redis[("Shared Redis (Port 6379)\nRate Limits, Response Cache,\nSingle-Flight Locks & Pub/Sub")]
    GwB <-->|"Shared Quotas, Cache,\nLocks & Events"| Redis

    GwA -->|"Pooled HTTP Forwarding"| Backends
    GwB -->|"Pooled HTTP Forwarding"| Backends

    subgraph Backends["Backend Microservices (Independently Addressable)"]
        direction LR
        S1["User Service\nPort 4001"]
        S2["Order Service\nPort 4002"]
        S3["Payment Service\nPort 4003"]
        S4["Inventory Service\nPort 4004"]
        S5["Notification Service\nPort 4005"]
    end

    subgraph Monitoring["Observability Stack"]
        direction LR
        Graf["Grafana OSS (Port 3000)\nLive Performance Dashboards"] -->|"PromQL Queries"| Prom["Prometheus (Port 9090)\nCollects /metrics every 5s"]
    end

    Prom -->|"Scrape /metrics"| GwA
    Prom -->|"Scrape /metrics"| GwB
```

Both gateway replicas combine shared Redis-backed state (rate limits, response cache, distributed locks, Pub/Sub invalidation) with process-local state (circuit breakers, active health state, EWMA latency, active connection counters, and concurrency caps). The project was built across five engineering sections followed by containerization:

1. **Section 1 — Gateway Core Engine:** Native HTTP/1.1 reverse proxy, pipeline, routing, registry, connection pooling, security, timeouts, and atomic reload.
2. **Section 2 — Intelligent Traffic Management:** Token Bucket rate limiting, Round Robin and Least Connections load balancing, EWMA latency tracking, active health checks, multi-tenant isolation, and gateway/service admission control.
3. **Section 3 — Performance and Reliability Engine:** Per-instance circuit breaker, bounded retries, manual LRU response caching, Single-Flight request coalescing, and Stale-While-Revalidate.
4. **Section 4 — Distributed Infrastructure:** Redis client management, atomic Redis Token Bucket rate limiting, shared Redis response caching, distributed Single-Flight locks, Pub/Sub cache invalidation, and config synchronization.
5. **Section 5 — Observability and Production Engineering:** Prometheus instrumentation, structured JSON logging with secret redaction, Grafana datasource/dashboard provisioning, benchmarking, and multi-instance metrics verification.
6. **Section 6 — Containerization and Complete Deployment:** Six-container Docker Compose stack unifying Redis, all five backend services, Gateway A, Gateway B, Prometheus, and Grafana.

## Section 1 — Gateway Core Engine

Section 1 establishes the dependency-free HTTP gateway foundation (`src/core/`, `src/proxy/`, `src/security/`, `src/config/`) that later traffic, reliability, distributed, and observability layers hook into.

### 1. Native HTTP Server and Gateway Initialization

`GatewayServer` (`src/core/server.ts`) wraps `node:http.createServer` directly rather than using an external web framework. On initialization it constructs the `StaticServiceRegistry`, `Router`, `AgentPool`, `HttpProxyClient`, traffic controllers, Redis manager, and `GatewayMetrics`, tracks every in-flight request promise in `activeRequests`, applies socket timeouts (`keepAliveTimeout`, `headersTimeout`, `requestTimeout`), and converts malformed socket input (`clientError`) into JSON `400 Bad Request` responses (destroying `ECONNRESET` sockets cleanly).

### 2. RequestContext and Request Lifecycle

Every inbound request starts in `createRequestContext()` (`src/core/context.ts`), which allocates:
- Sanitized correlation IDs (`X-Request-Id` and `X-Trace-Id`, generating UUIDs when absent or invalid).
- A high-resolution monotonic timer (`process.hrtime.bigint()`) via `elapsedMs()`.
- Normalized `method`, parsed `URL`, and normalized `clientIp` (stripping IPv4-mapped `::ffff:`).
- A cooperative `AbortController` hooked to `req.on('aborted')` and premature `res.on('close')` events so downstream work aborts immediately if the client disconnects.

### 3. Onion-Style Middleware Pipeline

`PipelineEngine` (`src/core/middleware.ts`) composes async `(ctx, next) => Promise<void>` stages in an onion model:
- Each outer stage wraps inner execution in `try/finally`, allowing telemetry, error handling, capacity release, and cleanup to run on both normal completion and thrown errors.
- A monotonically advancing `lastIndex` check throws immediately if any middleware calls `next()` twice.
- Any stage returning without invoking `next()` sets `ctx.shortCircuited = true`.

```mermaid
flowchart TD
    Clients["Client Applications\n(Web / Mobile / API Consumers)"] --> Server["Gateway HTTP Server"]
    Server --> Engine["Middleware Pipeline Engine\n(Ordered Onion Execution)"]
    Engine --> S1

    subgraph Pipeline["Ordered Request Processing Pipeline"]
        direction TB
        S1["1. Request Context\n(Request ID, Trace ID & Disconnect Signal)"] --> S2["2. Request Logger & Metrics\n(JSON Logs, Active & Total Counters)"]
        S2 --> S3["3. Error Handler\n(Unified 400-504 JSON Responses)"]
        S3 --> S4["4. Internal Endpoints\n(/ Explorer UI, /_gateway/health, /_gateway/health/redis, /metrics)"]
        S4 --> S5["5. Gateway Capacity Check\n(Global Admission Limit -> 503)"]
        S5 --> S6["6. Route Resolution\n(Path Matching & Rewriting -> 404 / 405)"]
        S6 --> S7["7. Authentication & Authorization\n(JWT, API Key & RBAC -> 401 / 403)"]
        S7 --> S8["8. Rate Limiting\n(Token Bucket -> 429 + Retry-After)"]
        S8 --> S9["9. Tenant Concurrency Limit\n(Per-Tenant In-Flight Cap -> 429)"]
        S9 --> S10["10. Response Cache\n(LRU / Redis Cache, Single-Flight & SWR)"]
        S10 --> S11["11. Request Timeout\n(Per-Route / Service / Global Deadline -> 504)"]
        S11 --> S12["12. Custom Route Middleware\n(Optional Extension Hooks)"]
        S12 --> S13["13. Upstream Forwarding Loop\n(Service Cap -> Eligible LB Selection -> Proxy)"]
    end

    S4 -.->|"Immediate Return"| OutInternal["Health JSON or Prometheus Metrics"]
    S7 -.->|"Rejected"| OutAuth["401 / 403 Error\n(No LB or Backend Slots Used)"]
    S8 -.->|"Exhausted"| OutRL["429 Rate Limit Error\n(No LB or Backend Slots Used)"]
    S10 -.->|"Fresh Cache HIT"| OutHit["200 Cached Response\n(Skips LB & Backend)"]

    S5 --> CompAdm["Admission Control\n(Gateway & Service Caps)"]
    S6 --> CompRoute["Router\n(Exact / Param / Prefix / Wildcard)"]
    S7 --> CompAuth["Security & Permissions\n(JWT, API Key, RBAC)"]
    S8 --> CompRL["Rate Limiter\n(Local or Redis Token Bucket)"]
    S9 --> CompTenant["Tenant Limiter\n(In-Flight Isolation)"]
    S10 --> CompCache["Response Cache\n(LRU + Single-Flight + SWR)"]
    S13 -->|"1. Reserve service slot"| CompAdm
    S13 -->|"2. Select eligible instance"| CompLB["Load Balancer\n(Round Robin / Least Connections + EWMA)"]
    CompCB["Circuit Breaker\n(Determines Instance Eligibility)"] -->|"Filters OPEN / caps HALF_OPEN"| CompLB
    CompReg["Service Registry\n(Healthy Instance List)"] -->|"Supplies healthy instances"| CompLB
    CompHealth["Active Health Checker\n(Periodic /health Probes)"] -.->|"Updates Healthy Flags"| CompReg
    CompLB -->|"3. Forward selected instance"| CompProxy["Upstream Proxy\n(Streaming + Backpressure)"]
    CompProxy -->|"On retryable failure"| CompRetry["Retry Policy\n(Backoff + Jitter, releases slots first)"]
    CompRetry -.->|"Next attempt"| S13
    CompProxy --> Pool["Keep-Alive Connection Pool\n(Reusable HTTP Sockets)"]

    Pool --> B1["User Service\n(:4001)"]
    Pool --> B2["Order Service\n(:4002)"]
    Pool --> B3["Payment Service\n(:4003)"]
    Pool --> B4["Inventory Service\n(:4004)"]
    Pool --> B5["Notification Service\n(:4005)"]
```

Key architectural ordering invariants in `src/core/server.ts` and `src/middleware/core.ts`:
- **Authentication precedes rate limiting and tenant concurrency** so `apiKey` and `tenant` limits are keyed on verified `ctx.identity`, preventing unauthenticated callers from exhausting another tenant's quota.
- **Response caching runs after auth, rate limiting, and tenant concurrency** so cache hits still honor security and traffic quotas.
- **Response caching runs before `timeoutMiddleware` and `proxyHandlerMiddleware`** so cache hits never consume backend `activeConnections`, advance Round Robin cursors, or reserve service admission capacity.
- **Service admission, circuit breaking, and load-balancer selection execute inside `executeUpstreamAttempts`** per retry attempt, ensuring slots are never reserved for rejected/cached requests and are always released between retry attempts.

### 4. Route Resolution and Path Rewriting

`Router` (`src/core/router.ts`) compiles routes once and sorts them deterministically by descending specificity: `exact` (priority `4`) > `:param` (`3`) > `prefix` (`2`) > `*` wildcard (`1`), breaking ties by static segment count, total segment count, and prefix length. Prefix matching checks segment boundaries (`/api/users` matches `/api/users/101`, never `/api/users-extra`), collects valid HTTP methods across overlapping path definitions to build RFC-compliant `405 Method Not Allowed` `Allow` headers, and rewrites paths via `stripPrefix` and `rewritePrefix`.

### 5. Static Service Registry

`StaticServiceRegistry` (`src/core/registry.ts`) maintains registered services, per-service settings (`timeoutMs`, `connectTimeoutMs`, `maxConcurrentRequests`, `preserveHostHeader`, `connectionPool`, `loadBalancing`, `healthCheckPath`, `circuitBreaker`, `retry`), and each instance's live `healthy`, `activeConnections`, and `ewmaLatencyMs` fields. Instances can be toggled unhealthy or replaced atomically.

### 6. Reverse Proxy, Streaming, Backpressure, and Connection Pooling

`HttpProxyClient` (`src/proxy/httpProxy.ts`) forwards requests using `http.request` / `https.request`:
- **Streaming and backpressure:** Pipes `ctx.req.pipe(proxyReq)` and `upstreamRes.pipe(ctx.res)` directly with chunked transfer encoding preserved by default, maintaining bounded memory on multi-megabyte bodies.
- **Connect timeout and tee capture:** Attaches a dedicated TCP `connectTimeoutMs` (`3000ms` default in `config/routes.json`) timer to `socket` before connection establishment, and tees eligible `200` `GET` bodies up to `maxEntryBytes` only when `responseCacheMiddleware` passes a `capture` sink.
- **Keep-alive connection pooling (`AgentPool`, `src/proxy/agentPool.ts`):** Maintains persistent `http.Agent` / `https.Agent` pools per `(protocol, serviceName, host)` with `keepAlive: true`, `keepAliveMsecs: 30000`, `maxSockets: 64`, `maxFreeSockets: 16`, and `scheduling: 'lifo'`, minimizing TCP handshakes and ephemeral port exhaustion.

### 7. Authentication, RBAC, and Header Sanitization

`src/security/auth.ts` and `src/proxy/headers.ts` enforce security boundaries without external auth dependencies:
- **HS256 JWT verification (`verifyJwt`):** Validates Base64URL structure, enforces `alg === 'HS256'`, verifies HMAC-SHA256 signatures with `timingSafeEqual`, checks numeric `exp`, `nbf`, optional `clockSkewSec` (`0` default), `iss`, `aud`, and required `sub`, extracting `roles`, `scopes`, and verified `tenantId`.
- **API key authentication (`verifyApiKey`):** Hashes keys with SHA-256 and compares fixed-length digests using `timingSafeEqual`, checking optional `expiresAt` timestamps.
- **RBAC (`authorizeIdentity`):** Separates `401 Unauthorized` (missing/invalid credentials) from `403 Forbidden` (missing required role, scope, or `requireTenant`).
- **Header sanitization:** Strips RFC hop-by-hop headers (`connection`, `keep-alive`, `proxy-authenticate`, `proxy-authorization`, `proxy-connection`, `te`, `trailers`, `transfer-encoding`, `upgrade` plus any `Connection`-nominated headers) and deletes incoming `X-Tenant-Id`, `X-Auth-Subject`, `X-Auth-Scheme`, and `X-Auth-Roles`. Only gateway-verified identity metadata is injected (`X-Auth-Subject`, `X-Auth-Scheme`, `X-Auth-Roles`, `X-Tenant-Id`), while raw `X-Api-Key` is stripped before forwarding and `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`, `X-Request-Id`, `X-Trace-Id`, and `Via: 1.1 api-gateway` are attached.

### 8. Timeouts, Graceful Shutdown, and Atomic Config Reload

- **Timeouts:** `timeoutMiddleware` calculates remaining budget (`route.timeoutMs ?? service.timeoutMs ?? server.requestTimeoutMs`, where `routes.json` sets `requestTimeoutMs: 15000` and service `timeoutMs: 5000`) and aborts `ctx.abortController` with `GatewayTimeoutError` (`504`).
- **Graceful shutdown (`GatewayServer.stop()`):** Marks `shuttingDown = true` (returning `503 GATEWAY_SHUTTING_DOWN` to new requests), stops `HealthChecker` probes, clears circuit states, cancels and awaits active `SingleFlightCoordinator` refreshes, drains `activeRequests` up to `shutdownTimeoutMs` (`10000ms`), disconnects Redis, destroys `AgentPool` sockets, clears `GatewayMetrics`, and closes HTTP connections.
- **Config validation and reload (`src/config/loader.ts`):** `validateGatewayConfig()` rejects invalid ports, timeouts, strategies, alpha values, or unknown route services at startup or reload. `reloadConfig()` swaps `Router`, `StaticServiceRegistry`, `CircuitBreaker`, `ResponseCache`, `LoadBalancer`, server timeouts, and active config atomically.

## Section 2 — Intelligent Traffic Management

Built on top of Section 1 (`src/traffic/`), Section 2 adds rate limiting, load balancing, latency awareness, active health checks, multi-tenant protection, and admission control.

### 1. Token Bucket Rate Limiting (`src/traffic/tokenBucket.ts`)

Each bucket tracks `tokens` and `lastRefillMs`. Instead of background intervals per key, `TokenBucketLimiter` performs lazy monotonic refill using `performance.now()` (or Redis server `TIME` in distributed mode):
1. Compute `elapsedSec = Math.max(0, now - lastRefillMs) / 1000`.
2. Refill: `tokens = Math.min(capacity, tokens + elapsedSec * refillRate)`.
3. If `tokens >= 1`, decrement by `1`, allow the request, and emit `RateLimit-Limit` and `RateLimit-Remaining` (`Math.floor(tokens)`).
4. Otherwise reject with HTTP `429 Too Many Requests` and set `Retry-After` to `Math.max(1, Math.ceil((1 - tokens) / refillRate))` seconds.

```mermaid
flowchart LR
    Req["Incoming Request\n(Key from ip / apiKey / route / tenant)"] --> Lookup["Lookup Bucket\n(Map LRU or Redis Hash)"]
    Lookup --> Refill["Lazy Refill\ntokens = min(capacity,\ntokens + elapsedSec * refillRate)"]
    Refill --> Check{"tokens >= 1 ?"}
    Check -->|"Yes"| Consume["tokens = tokens - 1\nSet RateLimit-Limit & Remaining"]
    Consume --> Allow["Forward to Next Stage"]
    Check -->|"No"| RetryMath["Retry-After =\nmax(1, ceil((1 - tokens) / refillRate))"]
    RetryMath --> Reject["Return 429 Too Many Requests"]
```

- **Identification strategies (`buildRateLimitKey`):** `ip` (client IP), `apiKey` (verified `identity.subject`), `route` (`route.config.id`), and `tenant` (verified `identity.tenantId`), prefixed by `route:<id>` for route rules or `global` otherwise.
- **Memory bounding:** Local `TokenBucketLimiter` touches active keys to the tail of a JS `Map`, evicting keys idle past `idleTtlMs` (`300000ms` / 5 minutes) and capping total entries at `maxBuckets` (`10000`).
- **Policy precedence in `rateLimitMiddleware`:** Route-specific `rateLimit` takes precedence (unless `strategy === 'tenant'` and `tenants[tenantId].rateLimit` exists), then tenant policy, then global `rateLimit`.

| Parameter | Global Default (`config/routes.json`) | Tenant Override (`tenant-default`) | Route Override (`payments-api`) | Meaning |
|---|---|---|---|---|
| `enabled` | `true` | `true` | `true` | Enables Token Bucket checks |
| `capacity` | `60` | `60` | `10` | Maximum tokens per bucket |
| `refillRate` | `10` | `10` | `2` | Tokens replenished per second |
| `strategy` | `ip` | `tenant` | `apiKey` | Bucket identification strategy |
| `backend` | `local` (`redis` in `.env.example` & Compose) | Inherits global unless set | Inherits global unless set | `local` Map or `redis` Lua |

### 2. Load Balancing (`src/traffic/loadBalancer.ts`)

`LoadBalancer` implements `UpstreamSelector` across instances passing `candidate.healthy && (!circuitBreaker || circuitBreaker.canAccept(candidate))`. Configured default in `config/routes.json` is `round-robin` (overridable globally via `GATEWAY_LOAD_BALANCING` or per service):
- **Round Robin (`round-robin`):** Maintains a per-service `rrIndex` cursor (`Map<string, number>`). Iterates `len` slots starting at `rrIndex % len`, skips unhealthy/open-circuit/excluded instances, sets `rrIndex` to `(selectedIdx + 1) % len`, and wraps cleanly around list changes.
- **Least Connections (`least-connections`):** Picks the eligible instance with the lowest `activeConnections`. Importantly, `activeConnections` counts active in-flight gateway requests currently dispatched to that instance (incremented inside `selectInstance()` right before forwarding and clamped non-negative in `releaseInstance()`), rather than low-level `AgentPool` TCP sockets.

### 3. EWMA Latency Tracking (`src/traffic/loadBalancer.ts`)

When an upstream request finishes with status `< 500`, `LoadBalancer.recordLatency(instance, durationMs)` updates `ewmaLatencyMs`:
- Initial sample: `ewmaLatencyMs = sample`.
- Subsequent samples: `ewmaLatencyMs = alpha * sample + (1 - alpha) * ewmaLatencyMs`.
- Configured default smoothing factor in `config/routes.json` is `ewmaAlpha: 0.3` (`GATEWAY_EWMA_ALPHA`), keeping only a single scalar per instance with zero latency history arrays.
- Under `least-connections`, ties in `activeConnections` break in favor of the lower `ewmaLatencyMs ?? 0` (treating unmeasured instances optimistically at `0`), then deterministic registration order.

### 4. Active Health Checking (`src/traffic/healthChecker.ts`)

`HealthChecker` runs background HTTP `GET` probes independently of customer traffic:
- Configuration defaults in `config/routes.json`: `enabled: true`, `path: "/health"` (overridable per service via `healthCheckPath`), `intervalMs: 5000`, `timeoutMs: 1000`, `failureThreshold: 3`, `recoveryThreshold: 2`.
- Stores per-instance probe counters (`consecutiveFailures`, `consecutiveSuccesses`, `inFlight`) in a `WeakMap` and prevents overlapping probes on slow backends.
- Sets `instance.healthy = false` after 3 consecutive failures and restores `instance.healthy = true` after 2 consecutive `2xx` health responses.

### 5. Multi-Tenant Traffic Management (`src/traffic/tenantLimiter.ts`)

- `tenantId` is sourced only from verified JWT claims or configured `apiKeys` metadata; client-supplied `X-Tenant-Id` headers are ignored and overwritten.
- Combines per-tenant Token Bucket limits (`strategy: "tenant"`) with `TenantConcurrencyLimiter`, which caps in-flight concurrent requests per verified tenant (`defaultTenantMaxConcurrentRequests: 25` and `tenants.tenant-default.maxConcurrentRequests: 25` in `config/routes.json`), returning `429` immediately when saturated and decrementing safely in `finally`.

### 6. Gateway-Wide Admission Control

`gatewayAdmissionMiddleware` uses `AdmissionController.tryAcquireGateway()` (`src/traffic/admissionController.ts`) immediately after internal health/metrics endpoints (`/_gateway/health`, `/_gateway/health/redis`, `/metrics`). When `gatewayActive >= server.maxConcurrentRequests` (`1000` in `config/routes.json`), requests are rejected immediately with `503 Service Unavailable`.

### 7. Per-Service Admission Control

Inside `executeUpstreamAttempts()`, `AdmissionController.tryAcquireService()` enforces per-service concurrent upstream limits (for example, `payment-service.maxConcurrentRequests: 200` in `config/routes.json`), rejecting saturation with `503 Service Unavailable`. Because it executes after auth, rate limiting, tenant concurrency, and response cache hits, rejected or cached requests never consume upstream service capacity.

## Section 3 — Performance and Reliability Engine

Section 3 protects backends from cascading failures and redundant work (`circuitBreaker.ts`, `retry.ts`, `responseCache.ts`, `singleFlight.ts`).

### 1. Circuit Breaker (`src/traffic/circuitBreaker.ts`)

`CircuitBreaker` tracks per-instance health reactively during live traffic using a `WeakMap<UpstreamInstance, CircuitEntry>`:

```mermaid
stateDiagram-v2
    [*] --> CLOSED
    CLOSED --> CLOSED: Upstream < 500 (failures = 0)
    CLOSED --> OPEN: failures >= failureThreshold (5)
    OPEN --> HALF_OPEN: elapsed >= cooldownMs (10000ms)
    HALF_OPEN --> CLOSED: halfOpenSuccesses >= halfOpenMaxProbes (1)
    HALF_OPEN --> OPEN: Probe fails (restart cooldown)
```

- **Parameters (`config/routes.json`):** `enabled: true`, `failureThreshold: 5`, `cooldownMs: 10000`, `halfOpenMaxProbes: 1` (globally and per-service overridable).
- **Failure classification:** Upstream `>= 500` responses, `GatewayTimeoutError`, and transport/stream `BadGatewayError` increment failures or reopen `HALF_OPEN`. Client `4xx` responses, `ClientAbortedError`, and pre-upstream rejections never trip the circuit.
- **LB isolation:** `LoadBalancer` skips `OPEN` instances and limits `HALF_OPEN` instances to `halfOpenMaxProbes` via `acquire()`/`releaseProbe()`, allowing sibling healthy instances of the same service to continue serving requests normally.

### 2. Retry Mechanism (`src/traffic/retry.ts`)

Bounded retries handle transient upstream failures in `executeUpstreamAttempts()`:
- **Eligibility (`isRequestRetryable`):** Restricted strictly to bodyless replayable methods (`GET`, `HEAD`, `OPTIONS`, `PUT`, `DELETE`) without `transfer-encoding` and with absent or `0` `content-length`. `POST`, `PATCH`, and requests with bodies are never buffered or retried.
- **Retry policy (`config/routes.json`):** `enabled: true`, `maxRetries: 2` (up to 3 attempts total), `baseDelayMs: 50`, `maxDelayMs: 1000`.
- **Retryable outcomes:** Intermediate HTTP `502`, `503`, and `504` (suppressed from flushing downstream on retryable attempts via `suppressStatuses`), `BadGatewayError`, and `GatewayTimeoutError`, provided headers have not been committed and `ctx.abortController` has not aborted.
- **Backoff & resource release:** Computes `exp = min(maxDelayMs, baseDelayMs * 2^attempt)` and waits `floor(exp * 0.5 + random() * (exp * 0.5))` ms (`waitForBackoff`, abortable by timeout or client disconnect). Before sleeping, `releaseInstance()` (active connection + half-open probe) and `releaseService()` run in `finally`, and `triedIds` steers the retry to a different healthy instance when available. Retries provide bounded at-least-once recovery, not exactly-once execution.

### 3. Response Caching (`src/traffic/responseCache.ts`)

`ResponseCache` implements an in-memory HTTP cache manually using a `Map<string, CacheNode>` paired with an intrusive doubly linked list:
- **Complexity & bounds:** Lookup, access promotion (move to head), insertion, LRU eviction (remove tail), and monotonic TTL expiration check all execute in `O(1)` time. Defaults in `config/routes.json` / module: `maxEntries: 500`, `maxTotalBytes: 10485760` (10 MiB), `maxEntryBytes: 262144` (256 KiB), `defaultTtlMs: 5000` (`10000` code fallback).
- **Eligibility & key isolation (`buildCacheKey`, `isCacheableResponse`):** Caches only opt-in bodyless `GET` requests returning `200 OK` without `Set-Cookie`, `Cache-Control: no-store`/`no-cache`/`private`, or incompatible `Vary` headers (requiring all `Vary` headers to be declared in `route.cache.varyHeaders`). Keys include `[method, service, routeId, normalizedPathSortedQuery, scopePart, varyValues]`, isolating `public` (rejected if route requires auth or has verified identity), `tenant` (keyed by verified `tenantId`), and `identity` (subject + tenant + sorted roles + sorted scopes).
- **Configured route (`inventory-api` in `config/routes.json`):** `/api/inventory` caches with `ttlMs: 5000`, `swrEnabled: true`, `staleWhileRevalidateMs: 10000`, `scope: "public"`.
- **Headers & pipeline behavior:** Emits `X-Cache: HIT`, `MISS`, `STALE`, or `BYPASS`. Fresh `HIT` responses are served after auth, rate limiting, and tenant concurrency without touching `serviceAdmission`, `LoadBalancer`, EWMA, or `CircuitBreaker`.

### 4. Cache Stampede Protection (`src/traffic/singleFlight.ts`)

- **Single-Flight:** When a cacheable request misses, `SingleFlightCoordinator.acquireOrWait(cacheKey, ...)` guarantees only one leader per process proceeds upstream while concurrent followers await `existing.promise`. Waiting followers honor their own `AbortSignal` and request deadline without cancelling the leader if a single follower disconnects. On uncacheable/failed leader outcomes, followers re-check and safely retry without thundering-herd fan-out.
- **Stale-While-Revalidate (SWR):** Entries within `[freshUntilMs, staleUntilMs)` serve `X-Cache: STALE` immediately and call `triggerBackgroundRefresh()` (at most one active background refresh per key, `skipDownstreamResponse: true`) bounded by route/service/server timeout. If the background refresh fails, the stale entry remains usable only until its original `staleUntilMs` deadline. `SingleFlightCoordinator.shutdown()` aborts active background refreshes cleanly during `GatewayServer.stop()`.

## Section 4 — Distributed Infrastructure

Process-local memory cannot synchronize limits or cached responses across horizontally scaled replicas: two gateway instances would each grant a full `60`-token quota and miss caches independently. Section 4 synchronizes shared state through Redis (`src/infra/redis.ts`, `tokenBucket.ts`, `responseCache.ts`, `singleFlight.ts`, `server.ts`).

```mermaid
flowchart TD
    Clients["Clients Sending Requests\nAcross Multiple Gateways"] --> GwA & GwB

    subgraph GatewayA["Gateway Instance A (Port 8080)"]
        direction TB
        SharedOpsA["Reads/Writes Shared State\n(Rate Limits, Cache, Locks)"]
        LocalStateA["Process-Local State Only\n(Circuit Breaker, Health Checks,\nEWMA, Active Connections, Sockets)"]
    end

    subgraph GatewayB["Gateway Instance B (Port 8081)"]
        direction TB
        SharedOpsB["Reads/Writes Shared State\n(Rate Limits, Cache, Locks)"]
        LocalStateB["Process-Local State Only\n(Circuit Breaker, Health Checks,\nEWMA, Active Connections, Sockets)"]
    end

    SharedOpsA <-->|"Lua Rate Limits, Cache R/W,\nLocks & Pub/Sub Events"| RedisHub
    SharedOpsB <-->|"Lua Rate Limits, Cache R/W,\nLocks & Pub/Sub Events"| RedisHub

    subgraph RedisHub["Shared Redis Server (Port 6379)"]
        RData["1. Token Bucket Quotas (Atomic Lua)\n2. Shared Cached Responses\n3. Distributed Single-Flight Locks\n4. Cache Invalidation & Config Sync Channels"]
    end

    LocalStateA -->|"Cache Misses & Uncached Routes"| BackendsPool
    LocalStateB -->|"Cache Misses & Uncached Routes"| BackendsPool

    subgraph BackendsPool["Backend Services"]
        direction LR
        BS1["User\n:4001"]
        BS2["Order\n:4002"]
        BS3["Payment\n:4003"]
        BS4["Inventory\n:4004"]
        BS5["Notification\n:4005"]
    end
```

### 1. Redis Foundation and Docker Integration (`src/infra/redis.ts`)

`RedisClientManager` manages one primary Redis command client (`client`) plus one lazily duplicated subscriber client (`subscriber`) exclusively for Pub/Sub channels:
- **Bounded lifecycle:** Connects during `GatewayServer.start()` (`connectTimeoutMs: 3000`, `maxReconnectAttempts: 5`, `reconnectBaseDelayMs: 200`, exponential reconnect backoff capped at `2000ms`), never blocking startup with infinite reconnect loops or unhandled rejections.
- **Exposes clean primitives:** `get`, `set` (`EX`), `delete`, `exists`, `expire`, `ttl`, `ping`, atomic `eval` Lua execution, `publish`, `subscribe`, and `/_gateway/health/redis` (`200` when disabled or `PONG` succeeds, `503` when unavailable).
- **Persistence:** Docker runs `redis:7.4-alpine` with `--appendonly yes --appendfsync everysec` mounted to `redis_data`.

### 2. Distributed Rate Limiting (`RedisTokenBucketLimiter`)

When `rateLimit.backend === "redis"` (set via `GATEWAY_RATE_LIMIT_BACKEND=redis` in `.env.example` and Compose), `RedisTokenBucketLimiter.consume()` executes `TOKEN_BUCKET_LUA` atomically in a single `EVAL`:
- Uses Redis server `TIME` (`redis.call('TIME')`) for elapsed-time refill calculations so clock skew between Gateway A and Gateway B hosts cannot skew token generation.
- Keys are SHA-256 hashed (`rl:<strategy>:<sha256>`) with `PEXPIRE` set to `max(60000, ceil((capacity / refillRate) * 1000) * 2)` ms, avoiding raw secrets or IPs in Redis keys.
- Fails closed (`503 Service Unavailable`) if Redis times out (`redisTimeoutMs: 1000` default) or errors, preventing quota bypass during Redis outages.

### 3. Distributed Response Caching (`RedisResponseCache`)

When `cache.backend === "redis"` (`GATEWAY_CACHE_BACKEND=redis` in `.env.example` and Compose), `RedisResponseCache` stores serialized `JSON` payloads (`statusCode`, filtered `headers`, `bodyBase64`, epoch `createdAt`, `freshUntil`, and `staleUntil`) under `rc:<sha256(cacheKey)>` with Redis `EX = max(1, ceil((ttlMs + swrMs) / 1000))`:
- Enables shared `MISS` -> `HIT` / `STALE` across Gateway A and Gateway B while preserving `public`/`tenant`/`identity` isolation.
- Unlike distributed rate limiting, Redis cache failures fail open (`X-Cache: BYPASS`) so already-authenticated and rate-limited traffic continues flowing to backends.

### 4. Distributed Single-Flight Coordination (`DistributedLock`)

```mermaid
sequenceDiagram
    participant CA as Client 1
    participant GwA as Gateway A
    participant R as Redis (Cache & Lock)
    participant GwB as Gateway B
    participant CB as Client 2
    participant B as Inventory Service

    CA->>GwA: GET /api/inventory/sku-1
    CB->>GwB: GET /api/inventory/sku-1 (concurrent)
    GwA->>R: Check shared cache -> MISS
    GwB->>R: Check shared cache -> MISS

    GwA->>R: Acquire distributed lock (unique token, 10s TTL) -> Acquired (Leader)
    GwB->>R: Acquire distributed lock -> Held by Gateway A (Waiter)

    GwA->>R: Re-check shared cache -> still MISS
    GwA->>B: Forward single GET /inventory/sku-1
    GwB->>GwB: Poll shared cache every 25ms (up to 3000ms)
    B-->>GwA: 200 OK Response
    GwA->>R: Store cached response in Redis
    GwA->>R: Release lock (only if token matches)
    GwA-->>CA: 200 OK (X-Cache: MISS)

    GwB->>R: Poll shared cache -> Fresh HIT found
    GwB-->>CB: 200 OK (X-Cache: HIT)
```

- Local misses collapse via `SingleFlightCoordinator` first; only the local leader requests `sf:<sha256(cacheKey)>` via `ACQUIRE_LOCK_LUA` (`SET key uuid NX PX lockTtlMs`, default `lockTtlMs: 10000`).
- After acquiring the lock, the leader double-checks `store.get(cacheKey)` before calling upstream, and releases only if its UUID matches via `RELEASE_LOCK_LUA` (`GET == token` then `DEL`), preventing a slow leader from deleting another instance's lock after TTL expiration.
- Waiting replicas poll `store.get(cacheKey)` every `retryIntervalMs` (`25ms`) up to `waitTimeoutMs` (`3000ms`), respecting client disconnects and request deadlines; if the lock expires or the leader fails, waiting instances re-compete safely.

### 5. Pub/Sub Cache Invalidation (`GatewayServer.invalidateCache`)

Calling `invalidateCache(cacheKey)` removes local and Redis cache entries and publishes `{ type: "cache_invalidate", originId, cacheKey }` to `api-infra:cache:invalidate`. Peer instances validate the schema, ignore self-originated events (`originId === instanceId`), and delete `cacheKey` locally without re-publishing.

### 6. Configuration Synchronization

Calling `reloadConfig()` or `reloadFromSource()` validates and applies the config locally, then publishes `{ type: "config_reload", originId, version, configHash }` on `api-infra:config:reload`. Peer replicas ignore self-originated or already-applied `configHash` notices, serialize reloads via `configLoader`, and apply with `{ broadcast: false }` to prevent reload loops—without transmitting secrets over Pub/Sub.

In the default `docker-compose.yml` setup, `Dockerfile` copies `config/routes.json` into each container image rather than mounting a shared host volume, so editing a file on the host does not automatically update running containers unless a shared config file is explicitly bind-mounted into both replicas (for example, `./config/routes.json:/app/config/routes.json:ro`) or replicas run locally against the same file.

### Local Versus Distributed State Boundary

| State | Storage | Shared across gateway instances? |
|---|---|---|
| Distributed Token Bucket quotas (`rl:...`) | Redis | Yes |
| Distributed response cache (`rc:...`) | Redis | Yes |
| Distributed Single-Flight locks (`sf:...`) | Redis | Yes |
| Cache invalidation & config reload notices | Redis Pub/Sub | Yes |
| Circuit-breaker state (`CLOSED`/`OPEN`/`HALF_OPEN`) | Gateway process memory | No |
| Backend `activeConnections` & Round Robin cursors | Gateway process memory | No |
| Active health-check probe state & `healthy` flags | Gateway process memory | No |
| EWMA latency state (`ewmaLatencyMs`) | Gateway process memory | No |
| Gateway, service, & tenant concurrency caps | Gateway process memory | No |

## Section 5 — Observability and Production Engineering

Section 5 instruments the gateway for real-time monitoring, correlation, visualization, and performance analysis (`src/observability/metrics.ts`, `src/utils/logger.ts`, `monitoring/`, `scripts/benchmark.ts`).

### 1. Prometheus Metrics Infrastructure

`GatewayMetrics` (`src/observability/metrics.ts`) uses `prom-client` (`^15.1.3`) with an isolated `new Registry()` per `GatewayServer`, avoiding metric registration conflicts during `reloadConfig()` or multi-gateway unit/integration tests. Rather than registering `collectDefaultMetrics()` background timers, scrape-time gauges use `prom-client` `collect()` hooks, and `metrics.clear()` removes metrics during `stop()`.

`GET /metrics` (configurable via `observability.metricsEnabled` and `observability.metricsPath`) is handled inside `gatewayHealth` before admission control, auth, rate limiting, and proxying. Labels use bounded, normalized values (`route.config.id` or `_metrics`/`_gateway_health`/`_gateway_health_redis`/`unmatched`), never raw paths, query parameters, request IDs, or API keys.

### 2. Gateway Request, Upstream, and Component Metrics

`requestLoggerMiddleware`, `rateLimitMiddleware`, `responseCacheMiddleware`, `executeUpstreamAttempts`, `CircuitBreaker.setOnTransition()`, `LoadBalancer.setOnSelect()`, and `RedisClientManager.setOnOperation()` record all 17 metric families (self-scrapes of `/metrics` are excluded from `gateway_http_requests_active` and `gateway_http_requests_total` so idle active count reads `0`):

| Category | Metric Name | Type | Labels | Purpose |
|---|---|---|---|---|
| HTTP | `gateway_http_requests_total` | Counter | `method`, `route`, `status_code` | Total processed requests by normalized route & status |
| HTTP | `gateway_http_request_duration_seconds` | Histogram | `method`, `route` | End-to-end duration (`0.001`s–`10`s buckets for avg/p50/p95/p99) |
| HTTP | `gateway_http_requests_active` | Gauge | — | Currently active HTTP requests (clamped >= `0`) |
| Upstream | `gateway_upstream_request_duration_seconds` | Histogram | `service`, `instance` | Actual backend round-trip duration |
| Upstream | `gateway_upstream_errors_total` | Counter | `service`, `instance`, `error_type` | `connection_error`, `timeout`, `upstream_5xx`, `stream_error`, `client_aborted`, `other` |
| Rate Limit | `gateway_rate_limit_decisions_total` | Counter | `strategy`, `backend`, `result` | `allowed`, `rejected`, or `error` across local & Redis buckets |
| Load Balancer | `gateway_load_balancer_selections_total` | Counter | `service`, `instance`, `strategy` | Selections by Round Robin or Least Connections |
| Load Balancer | `gateway_backend_active_connections` | Gauge (scrape) | `service`, `instance` | Live gateway-tracked `activeConnections` per instance |
| Reliability | `gateway_circuit_breaker_transitions_total` | Counter | `service`, `instance`, `from`, `to` | Actual state changes across `CLOSED`, `OPEN`, `HALF_OPEN` |
| Reliability | `gateway_circuit_breaker_state` | Gauge (scrape) | `service`, `instance` | Current state (`0=CLOSED`, `1=HALF_OPEN`, `2=OPEN`) |
| Reliability | `gateway_retry_attempts_total` | Counter | `service`, `outcome` | Retry lifecycle counts (`retry`, `success`, `exhausted`) |
| Cache | `gateway_cache_requests_total` | Counter | `route`, `backend`, `result` | Cache outcomes (`hit`, `miss`, `stale`, `bypass`) |
| Redis | `gateway_redis_operation_duration_seconds` | Histogram | `operation` | Latency across `get`, `set`, `delete`, `exists`, `expire`, `ttl`, `ping`, `eval`, `publish` |
| Redis | `gateway_redis_errors_total` | Counter | `operation` | Redis command failures per operation |
| Redis | `gateway_redis_connected` | Gauge (scrape) | — | Command connection health (`1=connected`, `0=otherwise`) |
| Process | `gateway_process_resident_memory_bytes` | Gauge (scrape) | — | Node.js RSS bytes (`process.memoryUsage().rss`) |
| Process | `gateway_process_heap_used_bytes` | Gauge (scrape) | — | Node.js V8 `heapUsed` bytes |

### 3. Structured JSON Logging and Sensitive-Data Redaction

`StructuredLogger` (`src/utils/logger.ts`) writes single-line JSON logs to `stdout`/`stderr` (`requestId`, `traceId`, `method`, normalized `route`, `path`, `statusCode`, `durationMs`, `service`, `instanceId`, `subject`, `tenantId`, `shortCircuited`, `aborted`) and automatically redacts `authorization`, `x-api-key`, `password`, `secret`, `token`, `cookie`, and `set-cookie` fields to `"[REDACTED]"`.

### 4. Prometheus & Grafana Provisioning

- `monitoring/prometheus/prometheus.yml` sets `scrape_interval: 5s` and `evaluation_interval: 5s`, scraping `/metrics` on `gateway-a:8080` (`instance: gateway-a`) and `gateway-b:8081` (`instance: gateway-b`), persisting TSDB data for `24h` in `prometheus_data`.
- `monitoring/grafana/provisioning/datasources/prometheus.yml` auto-provisions Prometheus (`uid: prometheus`, `url: http://prometheus:9090`).
- `monitoring/grafana/provisioning/dashboards/dashboards.yml` and `monitoring/grafana/dashboards/api-gateway.json` provision **API Infrastructure - Gateway Observability** (`uid: api-infra-gateway`, 5s refresh) across five rows: **Gateway Overview**, **Latency** (avg, p50, p95, p99, upstream p95), **Traffic Management**, **Cache & Redis**, and **Multi-Instance Comparison** (`gateway-a` vs `gateway-b`).

### 5. Benchmarking and Multi-Instance Observability Validation

`scripts/benchmark.ts` (`npm run benchmark`) executes an in-process Node.js load suite using pooled keep-alive clients against an ephemeral `node:http` backend and `GatewayServer` instances within the same Node process (not against the multi-container Docker Compose deployment). Because client, gateway, and mock backend share one process event loop, results illustrate relative overhead, cache hits, rate-limit rejection throughput, and circuit-breaker fast-fail behavior rather than production cross-host capacity.

Measured baseline run observed on Windows (`Node v24.18.0`, single-process harness). `Unexpected Error %` tracks `5xx` and network errors; in Scenario 6, expected HTTP `429` rate-limit rejections (`401` of `500` requests) are excluded from unexpected errors, while Scenario 8 deliberately injects upstream `503` responses:

| Scenario | Requests | Concurrency | RPS | Avg (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Unexpected Error % | Statuses | RSS (MB) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|
| 1. Direct Backend Baseline | 1500 | 20 | 8396.2 | 2.36 | 1.94 | 4.91 | 13.58 | 0% | 200:1500 | 126.3 |
| 2. Single Gateway (Uncached) | 1500 | 20 | 3067.0 | 6.48 | 5.86 | 11.55 | 23.06 | 0% | 200:1500 | 197.2 |
| 3. Two Gateways Round-Robin (Uncached) | 1500 | 20 | 3529.5 | 5.65 | 4.58 | 12.23 | 17.80 | 0% | 200:1500 | 253.6 |
| 4a. Cache MISS Workload | 400 | 10 | 3941.3 | 2.51 | 2.13 | 4.34 | 8.55 | 0% | 200:400 | 253.6 |
| 4b. Cache HIT Workload | 2000 | 20 | 3743.7 | 5.32 | 4.55 | 10.54 | 14.18 | 0% | 200:2000 | 255.3 |
| 5. High Concurrency (`c=50`) | 2000 | 50 | 3573.3 | 13.90 | 11.74 | 25.39 | 37.68 | 0% | 200:2000 | 290.4 |
| 6. Rate-Limited Traffic (`cap=100, 50/s`) | 500 | 20 | 5284.5 | 3.74 | 2.73 | 6.31 | 16.55 | 0% | 200:99, 429:401 | 290.6 |
| 7. Upstream Latency (`20ms` delay) | 200 | 20 | 436.4 | 45.71 | 45.47 | 54.74 | 55.05 | 0% | 200:200 | 291.0 |
| 8. Upstream Failure (`503` + Retry/CB) | 150 | 10 | 4152.8 | 2.31 | 1.35 | 14.65 | 15.10 | 100% | 503:150 | 290.4 |

Multi-instance observability is validated by [metrics.test.ts](tests/unit/metrics.test.ts) and [observability.test.ts](tests/integration/observability.test.ts), as well as live Prometheus `/api/v1/targets` scraping both `gateway-a` and `gateway-b` (`up`).

## Section 6 — Containerization and Complete Deployment

The final stage packages the application and monitoring infrastructure into a single-command six-container Docker Compose stack (`Dockerfile`, `.dockerignore`, `docker-compose.yml`).

### Shared Application Image (`Dockerfile`)

`Dockerfile` builds `api-infra-app:latest` once from `node:22-alpine`: installs dependencies via `npm ci`, copies `tsconfig.json`, `config/`, `src/`, and `services/`, runs `npm run build` (`dist/`), and uses `CMD ["node", "dist/index.js"]` as the default entrypoint. `.dockerignore` keeps `node_modules`, `dist`, `.git`, `.env`, `tests`, `scripts`, `monitoring`, and logs out of the build context.

### Six-Container Architecture and Backend Services

1. **`redis` (`api-infra-redis`):** Official `redis:7.4-alpine` running with `--appendonly yes --appendfsync everysec` on port `6379`.
2. **`backends` (`api-infra-backends`):** Runs `./node_modules/.bin/tsx services/startAll.ts` using `SERVICES_HOST=0.0.0.0`, hosting all five independently addressable services inside one container (`expose` `4001`–`4005`):

| Backend Service | Source File | Internal Port | Primary Endpoints |
|---|---|---:|---|
| User Service | `services/userService.ts` | 4001 | `/users`, `/users/:id` (`GET`/`POST`/`PUT`/`PATCH`/`DELETE`) |
| Order Service | `services/orderService.ts` | 4002 | `/orders`, `/orders/slow`, auth echo |
| Payment Service | `services/paymentService.ts` | 4003 | `/payments/charge`, simulated `/fail` & `/slow` |
| Inventory Service | `services/inventoryService.ts` | 4004 | `/inventory/:sku`, `/inventory/reserve`, chunked `/inventory/stream` |
| Notification Service | `services/notificationService.ts` | 4005 | `/notifications` GET/POST |

3. **`gateway-a` (`api-infra-gateway-a`):** Runs `node dist/index.js` on `0.0.0.0:8080` (published `8080:8080`), configured with `REDIS_URL=redis://redis:6379`, `GATEWAY_BACKEND_HOST=backends`, and Redis-backed rate limiting, caching, and Single-Flight coordination.
4. **`gateway-b` (`api-infra-gateway-b`):** Runs a second independent instance on `0.0.0.0:8081` (published `8081:8081`) with identical backend, Redis, and observability wiring.
5. **`prometheus` (`api-infra-prometheus`):** Runs `prom/prometheus:v2.55.1` on `9090:9090`, scraping `gateway-a:8080` and `gateway-b:8081`.
6. **`grafana` (`api-infra-grafana`):** Runs `grafana/grafana-oss:11.3.1` on `3000:3000` with auto-provisioned datasource and dashboard mounts.

```mermaid
flowchart TD
    Host["Developer Machine (Host Ports)"]
    Host -->|"localhost:8080"| GwA
    Host -->|"localhost:8081"| GwB
    Host -->|"localhost:9090"| Prom
    Host -->|"localhost:3000"| Graf
    Host -->|"localhost:6379"| Redis

    subgraph DockerNet["Docker Compose Network (6 Containers)"]
        direction TB
        GwA["Container: api-infra-gateway-a\nListens on 0.0.0.0:8080\nConnects to redis:6379 & backends:4001-4005"]
        GwB["Container: api-infra-gateway-b\nListens on 0.0.0.0:8081\nConnects to redis:6379 & backends:4001-4005"]

        Redis[("Container: api-infra-redis\nRedis 7.4 Alpine (:6379)")]

        subgraph BackendsBox["Container: api-infra-backends (Internal Ports Only)"]
            BAll["User (:4001) | Order (:4002) | Payment (:4003)\nInventory (:4004) | Notification (:4005)"]
        end

        Prom["Container: api-infra-prometheus\nScrapes gateway-a:8080 & gateway-b:8081 every 5s"]
        Graf["Container: api-infra-grafana\nQueries http://prometheus:9090"]

        GwA <-->|"Redis Protocol"| Redis
        GwB <-->|"Redis Protocol"| Redis
        GwA -->|"Internal HTTP"| BackendsBox
        GwB -->|"Internal HTTP"| BackendsBox
        Prom -->|"GET /metrics"| GwA
        Prom -->|"GET /metrics"| GwB
        Graf -->|"PromQL"| Prom
    end

    Redis -.->|"Persists /data"| VolR[("Volume: redis_data")]
    Prom -.->|"Persists /prometheus (24h)"| VolP[("Volume: prometheus_data")]
    Graf -.->|"Persists /var/lib/grafana"| VolG[("Volume: grafana_data")]
```

### Internal Docker Networking, Health Checks, and Startup Flow

Because `127.0.0.1` inside one container resolves only to that container's loopback interface, `gateway-a` and `gateway-b` listen on `0.0.0.0`, connect to `redis://redis:6379`, and apply `GATEWAY_BACKEND_HOST=backends` in `applyEnvOverrides()` (`src/config/loader.ts`) to rewrite the hostnames of `config/routes.json` upstreams (`127.0.0.1:4001..4005` -> `backends:4001..4005`). `backends` binds `0.0.0.0` via `SERVICES_HOST=0.0.0.0` with ports `4001`–`4005` exposed only inside the Compose network.

Executing `docker compose up --build -d` performs this verified orchestration sequence:
1. Builds `api-infra-app:latest` from `Dockerfile` and initializes the Compose network and named volumes.
2. Starts `redis` (healthcheck: `redis-cli ping`) and `backends` (healthcheck: `GET http://127.0.0.1:4001/health`).
3. Starts `gateway-a` and `gateway-b` once both `redis` and `backends` pass `condition: service_healthy` (gateway healthcheck: `GET /_gateway/health`).
4. Starts `prometheus` once both `gateway-a` and `gateway-b` pass `condition: service_healthy`.
5. Starts `grafana` after `prometheus` (`depends_on: [prometheus]`).

### Container and Port Reference

| Component | Compose Service | Container Name | Host Port | Persistent Volume |
|---|---|---|---:|---|
| Gateway A | `gateway-a` | `api-infra-gateway-a` | `8080` | None (process memory) |
| Gateway B | `gateway-b` | `api-infra-gateway-b` | `8081` | None (process memory) |
| Backend services | `backends` | `api-infra-backends` | Internal `4001`–`4005` | None |
| Redis | `redis` | `api-infra-redis` | `6379` | `redis_data` -> `/data` |
| Prometheus | `prometheus` | `api-infra-prometheus` | `9090` | `prometheus_data` -> `/prometheus` |
| Grafana OSS | `grafana` | `api-infra-grafana` | `3000` | `grafana_data` -> `/var/lib/grafana` |

### Compose Operations and Persistence

```powershell
# Build and start all 6 containers in the background
docker compose up --build -d

# Inspect container status and health
docker compose ps

# Follow logs for all services or one container
docker compose logs -f
docker compose logs -f gateway-a

# Stop and remove containers while keeping named volumes (Redis AOF, TSDB, Grafana DB)
docker compose down

# Stop and delete named volumes (destroys persisted Redis, Prometheus, and Grafana data)
docker compose down -v
```

## Project Structure and Configuration Reference

### Repository Layout

```text
distributed-api-gateway/
├── .dockerignore
├── .env.example
├── Dockerfile
├── docker-compose.yml
├── package.json
├── tsconfig.json
├── config/
│   └── routes.json
├── monitoring/
│   ├── prometheus/
│   │   └── prometheus.yml
│   └── grafana/
│       ├── provisioning/
│       │   ├── datasources/prometheus.yml
│       │   └── dashboards/dashboards.yml
│       └── dashboards/api-gateway.json
├── scripts/
│   └── benchmark.ts
├── services/
│   ├── shared/createServiceServer.ts
│   ├── userService.ts
│   ├── orderService.ts
│   ├── paymentService.ts
│   ├── inventoryService.ts
│   ├── notificationService.ts
│   └── startAll.ts
├── src/
│   ├── config/
│   │   ├── loader.ts
│   │   └── types.ts
│   ├── core/
│   │   ├── context.ts
│   │   ├── errors.ts
│   │   ├── middleware.ts
│   │   ├── registry.ts
│   │   ├── router.ts
│   │   └── server.ts
│   ├── infra/
│   │   └── redis.ts
│   ├── middleware/
│   │   └── core.ts
│   ├── observability/
│   │   └── metrics.ts
│   ├── proxy/
│   │   ├── agentPool.ts
│   │   ├── headers.ts
│   │   └── httpProxy.ts
│   ├── security/
│   │   └── auth.ts
│   ├── traffic/
│   │   ├── admissionController.ts
│   │   ├── circuitBreaker.ts
│   │   ├── healthChecker.ts
│   │   ├── loadBalancer.ts
│   │   ├── responseCache.ts
│   │   ├── retry.ts
│   │   ├── singleFlight.ts
│   │   ├── tenantLimiter.ts
│   │   └── tokenBucket.ts
│   ├── ui/
│   │   └── playground.ts
│   ├── utils/
│   │   └── logger.ts
│   └── index.ts
└── tests/
    ├── unit/
    │   ├── admissionController.test.ts
    │   ├── auth.test.ts
    │   ├── circuitBreaker.test.ts
    │   ├── config.test.ts
    │   ├── headers.test.ts
    │   ├── healthChecker.test.ts
    │   ├── loadBalancer.test.ts
    │   ├── metrics.test.ts
    │   ├── pipeline.test.ts
    │   ├── redis.test.ts
    │   ├── responseCache.test.ts
    │   ├── retry.test.ts
    │   ├── router.test.ts
    │   ├── singleFlight.test.ts
    │   ├── tenantLimiter.test.ts
    │   └── tokenBucket.test.ts
    └── integration/
        ├── testHarness.ts
        ├── admissionControl.test.ts
        ├── circuitBreakerAndRetry.test.ts
        ├── concurrency.test.ts
        ├── distributed.test.ts
        ├── failures.test.ts
        ├── gateway.test.ts
        ├── healthAndLatency.test.ts
        ├── loadBalancer.test.ts
        ├── multiTenant.test.ts
        ├── observability.test.ts
        ├── rateLimit.test.ts
        ├── redis.test.ts
        ├── responseCache.test.ts
        ├── security.test.ts
        └── streaming.test.ts
```

### Environment Variables (`src/config/loader.ts`, `.env.example`, `docker-compose.yml`)

| Variable | Purpose | Default / Example |
|---|---|---|
| `GATEWAY_CONFIG` | Path to JSON config file | `config/routes.json` |
| `GATEWAY_HOST` / `GATEWAY_PORT` | Bind address and port | `127.0.0.1` / `8080` (`0.0.0.0` in Docker) |
| `GATEWAY_BACKEND_HOST` | Rewrite upstream instance hostnames | *(unset)* (`backends` in Docker) |
| `SERVICES_HOST` | Bind host for `services/startAll.ts` | `127.0.0.1` (`0.0.0.0` in Docker) |
| `GATEWAY_LOG_LEVEL` | `debug`, `info`, `warn`, `error`, `silent` | `info` |
| `GATEWAY_REQUEST_TIMEOUT_MS` / `GATEWAY_CONNECT_TIMEOUT_MS` | Request and TCP connect timeouts (ms) | `15000` / `3000` |
| `GATEWAY_MAX_CONCURRENT_REQUESTS` | Gateway admission capacity | `1000` (in `routes.json`) |
| `GATEWAY_JWT_SECRET` / `GATEWAY_JWT_ISSUER` / `GATEWAY_JWT_AUDIENCE` | HS256 JWT validation settings | Dev secret / `api-infrastructure` / *(unset)* |
| `GATEWAY_API_KEYS` | JSON array or `key:subject:role1\|role2` CSV | Dev key `dev-service-key-1` |
| `GATEWAY_RATE_LIMIT_ENABLED` / `CAPACITY` / `REFILL_RATE` / `STRATEGY` | Global Token Bucket policy | `true` / `60` / `10` / `ip` |
| `GATEWAY_RATE_LIMIT_BACKEND` / `REDIS_TIMEOUT_MS` | `local` or `redis`, timeout (ms) | `local` (`redis` in `.env.example` & Compose) / `1000` |
| `GATEWAY_LOAD_BALANCING` / `GATEWAY_EWMA_ALPHA` | Strategy and EWMA alpha `(0, 1]` | `round-robin` / `0.3` |
| `GATEWAY_HEALTH_CHECK_ENABLED` / `INTERVAL_MS` / `TIMEOUT_MS` | Active probe toggle, interval, timeout | `true` / `5000` / `1000` |
| `GATEWAY_CIRCUIT_BREAKER_ENABLED` / `FAILURE_THRESHOLD` / `COOLDOWN_MS` / `HALF_OPEN_PROBES` | Circuit breaker policy | `true` / `5` / `10000` / `1` |
| `GATEWAY_RETRY_ENABLED` / `MAX_RETRIES` / `BASE_DELAY_MS` / `MAX_DELAY_MS` | Retry policy and backoff bounds | `true` / `2` / `50` / `1000` |
| `GATEWAY_CACHE_ENABLED` / `BACKEND` / `REDIS_TIMEOUT_MS` | Response cache toggle, backend, timeout | `true` / `local` (`redis` in `.env.example` & Compose) / `1000` |
| `GATEWAY_CACHE_MAX_ENTRIES` / `MAX_TOTAL_BYTES` / `MAX_ENTRY_BYTES` / `DEFAULT_TTL_MS` | Cache capacity and TTL | `500` / `10485760` / `262144` / `5000` (`routes.json`) |
| `REDIS_ENABLED` / `REDIS_URL` | Enable Redis client and URI | `false` (`redis://localhost:6379` local, `redis://redis:6379` Docker) |
| `REDIS_CONNECT_TIMEOUT_MS` / `MAX_RECONNECT_ATTEMPTS` / `RECONNECT_BASE_DELAY_MS` | Redis connect and backoff | `3000` / `5` / `200` |
| `GATEWAY_COORDINATION_ENABLED` / `LOCK_TTL_MS` / `WAIT_TIMEOUT_MS` / `RETRY_INTERVAL_MS` | Distributed Single-Flight lock | `true` / `10000` / `3000` / `25` |
| `GATEWAY_METRICS_ENABLED` / `GATEWAY_METRICS_PATH` | Prometheus `/metrics` endpoint | `true` / `/metrics` |
| `GRAFANA_ADMIN_USER` / `GRAFANA_ADMIN_PASSWORD` | Grafana OSS credentials | `admin` / `admin` (change outside local dev) |

## Running and Testing the Project

### Prerequisites
- **Docker Desktop** with Docker Compose (for one-command six-container startup)
- **Node.js `>= 20.0.0`** and **npm** (for local installation, development runs, tests, and benchmarking)

### Installation

```powershell
npm install
npm run typecheck
npm run build
```

### Full Docker Compose Startup (Recommended)

```powershell
docker compose up --build -d
docker compose ps
```

Endpoints once containers are healthy:
- **Gateway A:** `http://127.0.0.1:8080` (`/` interactive explorer console, `/_gateway/health`, `/_gateway/health/redis`, `/metrics`)
- **Gateway B:** `http://127.0.0.1:8081` (`/` interactive explorer console, `/_gateway/health`, `/_gateway/health/redis`, `/metrics`)
- **Prometheus:** `http://127.0.0.1:9090` (Targets: `http://127.0.0.1:9090/targets`)
- **Grafana:** `http://127.0.0.1:3000` (local default login configured in `docker-compose.yml` / `.env.example`: `admin` / `admin` via `GRAFANA_ADMIN_USER` and `GRAFANA_ADMIN_PASSWORD`; replace these defaults outside local development)

### Local Host Development (Without Dockerizing Node Processes)

Start the five backend services and two gateway replicas directly on `127.0.0.1` (if `.env` sets `REDIS_ENABLED=true`, start Redis first via `docker compose up -d redis`):

```powershell
# Terminal 1: Start User (:4001), Order (:4002), Payment (:4003), Inventory (:4004), Notification (:4005)
npm run dev:services

# Terminal 2: Start Gateway A on 127.0.0.1:8080
npm run dev:gateway

# Terminal 3: Start Gateway B on 127.0.0.1:8081
$env:GATEWAY_PORT = "8081"; npm run dev:gateway
```

### Testing, Typechecking, Building, and Benchmarking

All scripts defined in `package.json`:

```powershell
npm run typecheck
npm run build
npm test
npx vitest run tests/unit
npx vitest run tests/integration
npm run benchmark
```

Verified automated coverage (`16` unit test files, `70` tests; `15` integration test files, `49` tests when Redis is running on `6379`):
- **Core, Routing, Pipeline & Proxy:** `pipeline.test.ts`, `router.test.ts`, `headers.test.ts`, `gateway.test.ts`, `streaming.test.ts`, `failures.test.ts`, `concurrency.test.ts` (150 concurrent requests + pooled socket reuse).
- **Security & Configuration:** `auth.test.ts`, `config.test.ts`, `security.test.ts` (`401`/`403`/`200`, spoofed header stripping, runtime `reloadConfig()`).
- **Rate Limiting, Multi-Tenant & Admission:** `tokenBucket.test.ts`, `rateLimit.test.ts`, `tenantLimiter.test.ts`, `multiTenant.test.ts`, `admissionController.test.ts`, `admissionControl.test.ts`.
- **Load Balancing, Health Checks & EWMA:** `loadBalancer.test.ts`, `healthChecker.test.ts`, `healthAndLatency.test.ts`.
- **Circuit Breaker, Retries, Caching & Single-Flight:** `circuitBreaker.test.ts`, `retry.test.ts`, `circuitBreakerAndRetry.test.ts`, `responseCache.test.ts`, `singleFlight.test.ts`.
- **Distributed Redis & Observability:** `redis.test.ts`, `distributed.test.ts` (multi-instance A/B shared Token Bucket, shared cache, distributed Single-Flight lock, Pub/Sub invalidation, config reload notices), `metrics.test.ts`, `observability.test.ts`.

## Engineering Decisions and Trade-offs

| Area | Decision | Reason and Trade-off |
|---|---|---|
| HTTP server & proxy | Native `node:http`, `node:https`, `http.Agent` | Full visibility into hop-by-hop headers, stream backpressure, connect timeouts, and abort signals without framework abstraction overhead. |
| Middleware model | Async onion pipeline (`(ctx, next)`) | Allows single stages (`requestLogger`, `timeout`, `errorHandler`) to wrap downstream work in `try/finally` and short-circuit cleanly. |
| Rate limiting | Token Bucket (lazy local + Redis Lua `TIME`) | Handles controlled bursts cleanly without per-key timers or cross-host clock skew; trades strict sliding-window logs for constant memory and atomic `EVAL`. |
| Load balancing | Round Robin & Least Connections + EWMA tie-break | Uniform and active-load distribution with single-scalar latency preference; omits complex weighted rings not needed for homogeneous pools. |
| Caching | Manual `Map` + doubly linked list LRU with TTL & SWR | Predictable `O(1)` lookup/eviction and strict byte limits with zero third-party cache dependencies. |
| Distributed state | Single-node Redis + Lua + `DistributedLock` + Pub/Sub | Enforces global quotas, shared cache, and cross-instance stampede locks atomically across independent gateway replicas. |
| Config synchronization | Pub/Sub hash notifications + local `configLoader` | Prevents reload loops and avoids publishing secrets over Pub/Sub; requires replicas to mount or read a shared config file for live multi-container updates. |
| Observability | `prom-client` `/metrics`, Prometheus, Grafana OSS, JSON logs | Production-oriented pull metrics and pre-provisioned dashboards without heavier tracing collectors or log shippers. |
| Deployment | 6-container Docker Compose sharing one app image | Single-command multi-instance + monitoring startup without Kubernetes operational overhead. |

## Known Limitations and Scope Boundaries

- **JWT Signing:** Supports symmetric `HS256` tokens only; asymmetric `RS256` and remote JWKS discovery are not implemented.
- **Process-Local Reliability & Capacity State:** Circuit-breaker states, active health-check states, EWMA estimates, `activeConnections`, gateway/service admission caps, and per-tenant concurrency limits remain local to each gateway instance rather than synchronized via Redis.
- **Single-Node Redis & Pub/Sub:** Assumes a single Redis node (no Redis Cluster or Sentinel); if a gateway disconnects from Pub/Sub and misses a cache invalidation event, local entries expire via their TTL.
- **Shared Configuration Source:** Cross-instance config synchronization expects replicas to read from a shared file (`GATEWAY_CONFIG`); inside the default Docker Compose containers each image bakes its own `/app/config/routes.json` copy unless bind-mounted, and no PostgreSQL config plane exists.
- **Retry & Cache Restrictions:** Retries cover bodyless `GET`, `HEAD`, `OPTIONS`, `PUT`, and `DELETE` requests only (`POST`/`PATCH` and streamed bodies are never retried), providing bounded at-least-once rather than exactly-once execution. Response caching buffers eligible `200` `GET` bodies up to `maxEntryBytes` (`262144` bytes default) without RFC `304`/`ETag` conditional revalidation.
- **Intentionally Excluded Components:** No Sliding Window / Fixed Window / Leaky Bucket / GCRA rate limiters, Weighted or Consistent-Hashing load balancers, Deficit Round Robin / WFQ schedulers, Kubernetes manifests, Loki, Jaeger, Alertmanager, or OpenTelemetry collectors.

## API Demonstration

The examples below use verified routes configured in `config/routes.json` against the running Docker Compose stack (or local gateway + backend services).

### Demo 1 — Public Request Through Gateway A

Forwards `GET /api/users/101` (`users-api`, `stripPrefix: /api`) to `user-service` (`/users/101`):

```powershell
Invoke-RestMethod http://127.0.0.1:8080/api/users/101
```

Gateway A forwards the request over its keep-alive pool and returns the JSON payload for Alice (`id: "101"`) along with `X-Request-Id`, `X-Trace-Id`, and `RateLimit-*` headers.

### Demo 2 — Authentication (`401` vs Authenticated Request)

`orders-api` (`/api/orders`) enforces `auth` (`jwt` or `apiKey` with role `customer` or `admin`). Without credentials it returns `401 Unauthorized`; passing the configured dev API key succeeds:

```powershell
# Missing credentials -> 401 Unauthorized
curl.exe -i http://127.0.0.1:8080/api/orders

# Valid API key -> 200 OK from order-service
curl.exe -i -H "X-API-Key: dev-service-key-1" http://127.0.0.1:8080/api/orders
```

### Demo 3 — Rate-Limiting Headers and `429` Rejection

`payments-api` (`/api/payments/charge`) configures a route-level bucket (`capacity: 10`, `refillRate: 2`, `strategy: "apiKey"`). Repeating calls across Gateway A and Gateway B decrements `RateLimit-Remaining` until `429 Too Many Requests` + `Retry-After` is returned:

```powershell
1..12 | ForEach-Object {
  $url = if ($_ % 2 -eq 1) { "http://127.0.0.1:8080/api/payments/charge" } else { "http://127.0.0.1:8081/api/payments/charge" }
  $resp = curl.exe -s -o NUL -w "%{http_code}" -X POST -H "X-API-Key: dev-service-key-1" -H "Content-Type: application/json" -d "{`"orderId`":`"ord-1`",`"amount`":50}" $url
  Write-Output "Request $_ -> HTTP $resp"
}
```

### Demo 4 — Shared Cache Across Gateway A and Gateway B

Forwards `GET /api/inventory/sku-1` (`inventory-api`, `ttlMs: 5000`, `swrEnabled: true`, `staleWhileRevalidateMs: 10000`, `scope: "public"`, `backend: "redis"` in Compose) to `inventory-service` (`/inventory/sku-1`):

```powershell
# 1. Initial request through Gateway A fetches from inventory-service and populates Redis
(Invoke-WebRequest -UseBasicParsing http://127.0.0.1:8080/api/inventory/sku-1).Headers["X-Cache"]

# 2. Immediate follow-up through Gateway B reads the fresh cached entry from Redis
(Invoke-WebRequest -UseBasicParsing http://127.0.0.1:8081/api/inventory/sku-1).Headers["X-Cache"]
```

On the initial request within the 5-second fresh TTL, Gateway A returns `X-Cache: MISS` and writes the response into Redis; Gateway B immediately serves the second request from Redis with `X-Cache: HIT` without contacting `inventory-service`.

### Demo 5 — Observability (`/metrics` and Prometheus Targets)

Inspect raw Prometheus metrics on Gateway A and verify Prometheus is scraping both replicas (`gateway-a:8080` and `gateway-b:8081`):

```powershell
# Inspect exposed Prometheus metric families on Gateway A
(Invoke-WebRequest -UseBasicParsing http://127.0.0.1:8080/metrics).Content -split "`n" | Select-Object -First 25

# Inspect active Prometheus scrape targets
Invoke-RestMethod http://127.0.0.1:9090/api/v1/targets | ConvertTo-Json -Depth 4
```
