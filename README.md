# API Infrastructure — Gateway Core, Traffic Management, Distributed Infrastructure & Observability (Sections 1–5)

A centralized, modular **API Gateway and HTTP/1.1 Reverse Proxy** built from first principles using **Node.js (`node:http`, `node:https`, `node:crypto`)** and **strict TypeScript**, with **`redis`** for Section 4 distributed state infrastructure and **`prom-client` + Prometheus + Grafana OSS** for Section 5 observability.

---

## A. Project Introduction

### What Is API Infrastructure?
Modern distributed backends split functionality across independent services (Users, Orders, Payments, Inventory, Notifications). Letting web, mobile, and third-party clients call each backend directly creates tight coupling, duplicated cross-cutting logic (authentication, timeouts, correlation IDs, error formatting), and exposed internal topology.

**API Infrastructure** acts as the single centralized checkpoint between external clients and internal backend services. Every inbound HTTP request enters the gateway, passes through an ordered processing pipeline, is authenticated/authorized and routed, and is forwarded over pooled persistent TCP connections to the target upstream service.

### What Part 1 Implements
Part 1 establishes the **Gateway Core Engine** across seven foundational engineering areas:
1. **Gateway Architecture & Reverse Proxy** — Single centralized HTTP entry point isolating clients from backend services.
2. **HTTP Protocol & Request Lifecycle** — Full HTTP method support (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`, etc.), streaming request/response bodies, chunked transfer encoding, RFC hop-by-hop header stripping, `X-Forwarded-*` / `Via` propagation, and persistent keep-alive connections.
3. **Middleware Pipeline** — Onion-style async pipeline (`PipelineEngine`) supporting deterministic ordering, `RequestContext` propagation, short-circuiting, double-`next()` protection, and centralized error handling.
4. **Routing Engine & Service Discovery** — Deterministic matching for exact routes, `:param` dynamic segments, boundary-safe prefixes, and `*` wildcards, plus runtime route/service registration (`Router`, `StaticServiceRegistry`).
5. **Backend Communication & Connection Management** — Per-service `http.Agent` / `https.Agent` connection pools (`AgentPool`) and streaming proxy transport (`HttpProxyClient`).
6. **Security & Configuration Management** — Native HS256 JWT verification, constant-time API key authentication, per-route RBAC (roles & scopes), environment variable overrides, fail-fast config validation, and atomic runtime `reloadConfig()`.
7. **Concurrency, Timeouts & Resource Management** — Non-blocking asynchronous I/O, backpressure via `stream.pipe`, `AbortController` disconnect/timeout propagation, connection timeouts (`connectTimeoutMs`), isolated per-request error boundaries, and graceful connection draining on shutdown.

### Scope & Limitations (Intentional Boundaries)
All five major engineering sections are complete: **Section 1 (Gateway Core Engine)**, **Section 2 (Intelligent Traffic Management, Parts 1–5)**, **Section 3 (Performance & Reliability Engine: Circuit Breaker, Retry Mechanism, Response Caching, Stampede Protection)**, **Section 4 (Distributed Infrastructure, Parts 1–4)**, and **Section 5 (Observability & Production Engineering: Prometheus Metrics, Grafana OSS Dashboards, Structured Correlation Logging, and Benchmarking)**. Intentional project boundaries:
- No Sliding Window / Fixed Window / Leaky Bucket / GCRA rate limiters, Weighted/P2C/Consistent-Hashing load balancers, or Deficit Round Robin / WFQ scheduling.
- No Redis Cluster/Sentinel, Kubernetes, or PostgreSQL/database-backed config control plane.
- Observability uses Prometheus + Grafana OSS + JSON logging only (no Loki, Jaeger, Alertmanager, OpenTelemetry Collector, ELK, or paid SaaS platforms).

---

## B. Complete Architecture

```mermaid
flowchart TD
    Client["Client Applications (Browser / Mobile / API Consumers)"] --> Server["GatewayServer (node:http)"]
    Server --> Pipeline["PipelineEngine (Onion Async Middleware)"]

    subgraph PipelineStages["Ordered Pipeline Execution"]
        direction TB
        MW1["1. requestContextMiddleware"]
        MW2["2. requestLoggerMiddleware"]
        MW3["3. errorHandlerMiddleware"]
        MW4["4. gatewayHealth (/_gateway/health, /_gateway/health/redis, /metrics)"]
        MW5["5. gatewayAdmissionMiddleware (503)"]
        MW6["6. routeResolverMiddleware"]
        MW7["7. authMiddleware (JWT / API Key / RBAC)"]
        MW8["8. rateLimitMiddleware (Token Bucket)"]
        MW9["9. tenantConcurrencyMiddleware (429)"]
        MW10["10. responseCacheMiddleware (LRU + Single-Flight + SWR)"]
        MW11["11. timeoutMiddleware (AbortController)"]
        MW12["12. [Optional routeStageMiddlewares]"]
        MW13["13. proxyHandlerMiddleware (Service Admission + Retry + CB + LB + EWMA)"]
        MW1 --> MW2 --> MW3 --> MW4 --> MW5 --> MW6 --> MW7 --> MW8 --> MW9 --> MW10 --> MW11 --> MW12 --> MW13
    end

    MW5 --> Admission["AdmissionController (src/traffic/admissionController.ts)"]
    MW13 --> Admission
    MW6 --> Router["Router (Exact / :param / Prefix / Wildcard)"]
    MW7 --> Auth["Security Module (verifyJwt / verifyApiKey / tenantId / RBAC)"]
    MW8 --> Limiter["TokenBucketLimiter (src/traffic/tokenBucket.ts)"]
    MW9 --> TenantLimiter["TenantConcurrencyLimiter (src/traffic/tenantLimiter.ts)"]
    MW10 --> Cache["ResponseCache + SingleFlightCoordinator"]
    MW13 --> LoadBalancer["LoadBalancer (RR / Least Connections + EWMA)"]
    MW13 --> CircuitBreaker["CircuitBreaker (CLOSED / OPEN / HALF_OPEN)"]
    MW13 --> Retry["Retry Policy (Backoff + Jitter)"]
    LoadBalancer --> CircuitBreaker
    LoadBalancer --> Registry["StaticServiceRegistry (Health & Instances)"]
    HealthChecker["HealthChecker (Active HTTP /health)"] -.-> Registry
    MW13 --> Transport["HttpProxyClient (UpstreamTransport)"]
    Transport --> Pool["AgentPool (Keep-Alive HTTP/HTTPS Pools)"]

    Pool --> S1["User Service (:4001)"]
    Pool --> S2["Order Service (:4002)"]
    Pool --> S3["Payment Service (:4003)"]
    Pool --> S4["Inventory Service (:4004)"]
    Pool --> S5["Notification Service (:4005)"]
```

### Component Relationships
- **`GatewayServer`** owns the `node:http` server, `PipelineEngine`, `Router`, `StaticServiceRegistry`, `CircuitBreaker`, `LoadBalancer`, `HealthChecker`, `TokenBucketLimiter`, `TenantConcurrencyLimiter`, `AdmissionController`, `ResponseCache`, `SingleFlightCoordinator`, `RedisClientManager`, `AgentPool`, and `HttpProxyClient`. It coordinates startup, request dispatch, runtime `reloadConfig()`, and graceful shutdown.
- **`PipelineEngine`** executes middlewares as an onion stack around `proxyHandlerMiddleware`.
- **`Router` & `StaticServiceRegistry`** match incoming routes (`ctx.route`, `ctx.upstreamPath`, `params`) and maintain service definitions, instance health, and active connection / EWMA state.
- **`src/security/auth.ts`** verifies JWTs and API keys, extracts verified `tenantId`, and enforces RBAC before rate-limiting, tenant, cache, service, or backend capacity is consumed.
- **`src/traffic/*`** houses the Section 2 & Section 3 traffic and reliability engines (`TokenBucketLimiter`, `LoadBalancer`, `HealthChecker`, `TenantConcurrencyLimiter`, `AdmissionController`, `CircuitBreaker`, `retry.ts`, `ResponseCache`, `SingleFlightCoordinator`).
- **`src/infra/redis.ts`** manages the shared `RedisClientManager` connection, bounded reconnects, health checks, and foundational Redis primitives (`GET`, `SET`, `DELETE`, `EXISTS`, `EXPIRE`, `TTL`, `PING`, `EVAL`).
- **`HttpProxyClient` + `AgentPool`** handle streaming HTTP forwarding, header sanitization, connect/request timeouts, and socket reuse.

---

## C. Complete Request Lifecycle

When an HTTP request arrives at `GatewayServer`, it flows through the following exact sequence:

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant GS as GatewayServer
    participant P as PipelineEngine
    participant R as Router & Registry
    participant A as Auth & RBAC
    participant T as Timeout
    participant HP as HttpProxyClient
    participant B as Backend Service

    C->>GS: HTTP Request (e.g. POST /api/orders)
    GS->>GS: createRequestContext(req, res) + bind disconnect AbortController
    GS->>P: pipeline.execute(ctx)
    P->>P: 1. requestContext: set X-Request-Id & X-Trace-Id on res
    P->>P: 2. requestLogger: enter try/finally wrapper
    P->>P: 3. errorHandler: enter try/catch boundary
    alt GET /_gateway/health
        P-->>C: 200 JSON health + pool stats (short-circuit)
    else Normal API Route
        P->>P: 5. gatewayAdmission: check server.maxConcurrentRequests
        alt Gateway full
            P-->>C: 503 Service Unavailable
        else Gateway slot acquired
            P->>R: 6. routeResolver: router.match()
            R-->>P: ctx.route, ctx.upstreamPath
            P->>A: 7. auth: verify JWT/API Key + tenantId + RBAC
            alt Auth fails
                A-->>P: 401 Unauthorized / 403 Forbidden
            else Auth passes (or route is public)
                P->>P: 8. rateLimit: consume token (ip / apiKey / route / tenant)
                alt Bucket empty
                    P-->>C: 429 Too Many Requests + RateLimit-* + Retry-After
                else Token consumed
                    P->>P: 9. tenantConcurrency: check & acquire tenant slot
                    P->>P: 10. responseCache: check LRU cache / Single-Flight / SWR
                    alt Fresh or Stale Cache Hit
                        P-->>C: 200 cached response (X-Cache: HIT/STALE); SWR triggers async refresh if stale
                    else Cache Miss (Leader proceeds; Followers wait cleanly)
                        P->>T: 11. timeout: arm remaining deadline timer on ctx.abortController
                        P->>P: 12. [Optional routeStageMiddlewares]
                        P->>HP: 13. proxyHandler: per-attempt serviceAdmission -> selectInstance(CB) -> forward
                        HP->>B: Reuse pooled keep-alive socket + stream req body
                        B-->>HP: Upstream status, headers, response stream (or retryable 502/503/504/error)
                        HP-->>HP: Capture eligible 200 body if within maxEntryBytes; update CB + EWMA; release attempt slots
                        HP-->>C: writeHead + stream proxyRes directly to res
                        HP-->>P: finally: release single-flight lock, tenant slot, gateway slot
                    end
                    P-->>P: 2. requestLogger finally: emit structured JSON log
                end
            end
        end
    end
```

### Why This Exact Middleware Order Matters
1. **`requestContext` runs first** so `X-Request-Id` and `X-Trace-Id` are attached to `res` before any downstream stage can short-circuit or fail.
2. **`requestLogger` wraps `errorHandler`** (outermost `try/finally` around `errorHandler`'s `try/catch`) so `401`, `403`, `404`, `405`, `429`, `502`, `503`, and `504` responses log their true final status code.
3. **`gatewayAdmission` runs after `gatewayHealth`** so `/_gateway/health` probes remain responsive even when API traffic hits `server.maxConcurrentRequests`, while unauthenticated floods are still bounded at the gateway perimeter before deeper work.
4. **`routeResolver` runs before `auth` without touching backends** because route policies (`route.config.auth`) live on the matched route; it populates `ctx.route` and `ctx.upstreamPath` without selecting an instance or incrementing `activeConnections`.
5. **`auth` runs before `rateLimit`, `tenantConcurrency`, `responseCache`, and `proxyHandler`**, ensuring unauthenticated (`401`) or unauthorized (`403`) requests never read/populate cached data or consume tenant buckets, tenant concurrency, service admission slots, Round Robin cursors, or backend `activeConnections`.
6. **`responseCache` runs after `rateLimit` and `tenantConcurrency`, and before `serviceAdmission`/`proxyHandler`**, so cache hits still respect gateway perimeter caps, auth, rate limits, and tenant concurrency while avoiding backend/service capacity consumption and upstream latency/circuit-breaker distortion.
7. **Per-attempt `serviceAdmission`, `CircuitBreaker`, `LoadBalancer`, and `Retry` run inside `proxyHandlerMiddleware`** (stage 13, after `timeout` and `routeStageMiddlewares`), so cache hits, waiting single-flight followers, and rejected pre-proxy requests never occupy service capacity, and failed retry attempts release service/LB slots before sleeping in backoff.

---

## D. Detailed Explanation of Every Important Module and File

### Entry & Configuration
- **[`src/index.ts`](file:///d:/API-Infra/src/index.ts)**
  - **Responsibility:** Process entry point and OS signal handling.
  - **What it does:** Resolves `GATEWAY_CONFIG` (defaulting to `config/routes.json`), loads and validates config with environment overrides, starts `GatewayServer`, and binds `SIGINT`/`SIGTERM` to `gateway.stop()`.
  - **Interacts with:** `src/config/loader.ts`, `src/core/server.ts`.
  - **Why it exists:** Isolates process/CLI concerns from reusable library code (`GatewayServer` can be instantiated directly in tests without starting a CLI process).
  - **CS / Design Concept:** Separation of Concerns / Graceful Process Lifecycle.

- **[`src/config/types.ts`](file:///d:/API-Infra/src/config/types.ts)** & **[`src/config/loader.ts`](file:///d:/API-Infra/src/config/loader.ts)**
  - **Responsibility:** Schema definition, environment variable overlay, and fail-fast validation.
  - **What it does:** Defines `GatewayConfig`, `ServerConfig`, `SecurityConfig`, `ServiceConfig`, and `RouteConfig`. `applyEnvOverrides()` overlays `GATEWAY_*` environment variables, and `validateGatewayConfig()` rejects invalid ports, non-positive timeouts, duplicate route IDs, missing services, or malformed URLs before startup or reload.
  - **Interacts with:** `src/index.ts`, `src/core/server.ts`.
  - **Why it exists:** Prevents invalid configuration from causing runtime crashes halfway through serving traffic.
  - **CS / Design Concept:** Fail-Fast Configuration Validation & Twelve-Factor Environment Config.

### Core Engine (`src/core/`)
- **[`src/core/server.ts`](file:///d:/API-Infra/src/core/server.ts)**
  - **Responsibility:** Top-level HTTP server orchestration and runtime config replacement.
  - **What it does:** Configures `node:http` server timeouts (`keepAliveTimeout`, `headersTimeout`, `requestTimeout`), handles `clientError` (`400 Bad Request`), tracks in-flight requests in `activeRequests: Set<Promise<void>>`, wires the default `PipelineEngine`, serves `/_gateway/health`, exposes atomic `reloadConfig()`, and drains active requests on `stop()`.
  - **Interacts with:** `PipelineEngine`, `Router`, `StaticServiceRegistry`, `AgentPool`, `HttpProxyClient`, `src/middleware/core.ts`.
  - **Why it exists:** Centralizes server lifecycle without mixing HTTP parsing or business routing logic into one monolith.
  - **CS / Design Concept:** Facade / Dependency Injection / Graceful Shutdown & Connection Draining.

- **[`src/core/context.ts`](file:///d:/API-Infra/src/core/context.ts)**
  - **Responsibility:** Per-request state container and disconnect lifecycle propagation.
  - **What it does:** Captures monotonic `process.hrtime.bigint()` start time (`elapsedMs()`), parses URL/method safely (`400` on invalid URL/Host), extracts client IP, sanitizes incoming `X-Request-Id`/`X-Trace-Id` (preventing header injection), and creates an `AbortController` wired to `req.on('aborted')` and `res.on('close')`.
  - **Interacts with:** Every middleware and `HttpProxyClient`.
  - **Why it exists:** Avoids passing `(req, res, extra...)` across layers and guarantees client disconnects abort upstream calls immediately.
  - **CS / Design Concept:** Context Object Pattern & Cooperative Cancellation (`AbortController`).

- **[`src/core/errors.ts`](file:///d:/API-Infra/src/core/errors.ts)**
  - **Responsibility:** Typed HTTP error taxonomy.
  - **What it does:** Defines `GatewayError` (`statusCode`, `code`, `expose`, `details`) and explicit subclasses (`BadRequestError` 400, `UnauthorizedError` 401, `ForbiddenError` 403, `RouteNotFoundError` 404, `MethodNotAllowedError` 405, `ClientAbortedError` 499, `BadGatewayError` 502, `ServiceUnavailableError` 503, `GatewayTimeoutError` 504).
  - **Interacts with:** `Router`, `StaticServiceRegistry`, `src/security/auth.ts`, `HttpProxyClient`, `errorHandlerMiddleware`.
  - **Why it exists:** Decouples error throwing in deep components from HTTP JSON formatting and hides internal 500 details when `expose === false`.
  - **CS / Design Concept:** Typed Error Hierarchy & Error Boundary Pattern.

- **[`src/core/middleware.ts`](file:///d:/API-Infra/src/core/middleware.ts)**
  - **Responsibility:** Composable async request-processing pipeline.
  - **What it does:** `PipelineEngine` registers global middlewares (`use()`), merges optional route-level and terminal handlers, dispatches recursively via `next()`, marks `ctx.shortCircuited = true` when a stage stops early, and throws if a middleware calls `next()` twice.
  - **Interacts with:** `GatewayServer`, `src/middleware/core.ts`.
  - **Why it exists:** Keeps cross-cutting stages modular, ordered, and extensible for future Phase 2/3 plugins (rate limiting, caching).
  - **CS / Design Concept:** Chain of Responsibility / Onion Middleware Composition.

- **[`src/core/router.ts`](file:///d:/API-Infra/src/core/router.ts)**
  - **Responsibility:** Route registration, specificity ranking, path matching, and path rewriting.
  - **What it does:** Compiles routes into `exact`, `param` (`:id`), `prefix`, and `wildcard` (`*`) entries sorted by priority; matches method + path; extracts decoded dynamic parameters; throws `404` or `405` (with allowed methods); and rewrites paths (`stripPrefix` + `rewritePrefix`) while preserving query strings.
  - **Interacts with:** `GatewayServer`, `routeResolverMiddleware`.
  - **Why it exists:** Provides deterministic, order-independent routing with segment-boundary safety.
  - **CS / Design Concept:** Deterministic Rule Ranking & Prefix/Segment Pattern Matching.

- **[`src/core/registry.ts`](file:///d:/API-Infra/src/core/registry.ts)**
  - **Responsibility:** Service catalog and upstream instance selection seam.
  - **What it does:** Defines `UpstreamSelector` and implements `StaticServiceRegistry` with `registerService`, `deregisterService`, `replaceServices`, `setInstanceHealth`, and `selectInstance` (returns first healthy instance or throws `503 ServiceUnavailableError`).
  - **Interacts with:** `GatewayServer`, `LoadBalancer`, `HealthChecker`, `serviceAdmissionMiddleware`, `timeoutMiddleware`, `proxyHandlerMiddleware`.
  - **Why it exists:** Decouples service resolution from load balancing so Phase 2 algorithms (Round Robin, Least Connections, P2C) can replace `StaticServiceRegistry` behind `UpstreamSelector`.
  - **CS / Design Concept:** Strategy Pattern / Dependency Inversion Principle.

### Security, Middleware, Proxy & Utilities
- **[`src/security/auth.ts`](file:///d:/API-Infra/src/security/auth.ts)**
  - **Responsibility:** Authentication (JWT + API Keys) and RBAC authorization.
  - **What it does:** Verifies HS256 JWT signatures via `node:crypto` `createHmac` + `timingSafeEqual` and validates `exp`, `nbf`, `iss`, `aud`, and `sub`; validates API keys via SHA-256 + `timingSafeEqual` and `expiresAt`; enforces route `roles` and `scopes`.
  - **Interacts with:** `authMiddleware` in `src/middleware/core.ts`.
  - **Why it exists:** Enforces perimeter security at the gateway without external JWT packages or timing side-channel vulnerabilities.
  - **CS / Design Concept:** Constant-Time Cryptographic Verification & Role-Based Access Control (Least Privilege).

- **[`src/middleware/core.ts`](file:///d:/API-Infra/src/middleware/core.ts)**
  - **Responsibility:** Core gateway pipeline middleware implementations.
  - **What it does:** Exports `requestContextMiddleware`, `requestLoggerMiddleware`, `errorHandlerMiddleware`, `gatewayAdmissionMiddleware`, `routeResolverMiddleware`, `authMiddleware`, `rateLimitMiddleware`, `tenantConcurrencyMiddleware`, `serviceAdmissionMiddleware`, `timeoutMiddleware`, and `proxyHandlerMiddleware`.
  - **Interacts with:** `PipelineEngine`, `GatewayServer`.
  - **Why it exists:** Keeps all core pipeline stages concise and inspectable in one module.
  - **CS / Design Concept:** Single-Responsibility Pipeline Stages & Separation of Concerns.

- **[`src/proxy/headers.ts`](file:///d:/API-Infra/src/proxy/headers.ts)**
  - **Responsibility:** RFC-compliant HTTP header sanitization and proxy metadata injection.
  - **What it does:** Strips standard hop-by-hop headers (`connection`, `keep-alive`, `transfer-encoding`, `te`, etc.) plus headers nominated in `Connection`, injects `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`, `Via`, `X-Request-Id`, `X-Trace-Id`, rewrites/preserves `Host`, strips any client-spoofed `X-Auth-*` and `X-Tenant-Id` headers unconditionally, and replaces gateway credentials (`x-api-key`) with verified `X-Auth-Subject` / `X-Auth-Roles` / `X-Auth-Scheme` / `X-Tenant-Id`.
  - **Interacts with:** `HttpProxyClient`.
  - **Why it exists:** Prevents corrupting persistent hop-by-hop connections and avoids leaking raw client API keys to downstream backends.
  - **CS / Design Concept:** Protocol Normalization & Least-Privilege Credential Isolation.

- **[`src/proxy/agentPool.ts`](file:///d:/API-Infra/src/proxy/agentPool.ts)**
  - **Responsibility:** Persistent TCP/TLS socket pool per upstream service and authority.
  - **What it does:** Lazily creates and caches `http.Agent` / `https.Agent` instances with `keepAlive: true`, `maxSockets`, `maxFreeSockets`, and `scheduling: 'lifo'`; exposes `getStats()` and `destroyAll()`.
  - **Interacts with:** `HttpProxyClient`, `GatewayServer`.
  - **Why it exists:** Reuses established TCP connections across requests to eliminate per-request handshake latency and ephemeral port exhaustion.
  - **CS / Design Concept:** Resource / Connection Pooling & LIFO Cache Locality.

- **[`src/proxy/httpProxy.ts`](file:///d:/API-Infra/src/proxy/httpProxy.ts)**
  - **Responsibility:** Streaming HTTP/HTTPS reverse proxy transport (`UpstreamTransport`).
  - **What it does:** Streams `ctx.req -> proxyReq` and `proxyRes -> ctx.res` with backpressure, enforces `connectTimeoutMs` on new TCP sockets, tears down upstream/downstream streams on abort/error, and maps network failures to `502` / `504` / `499`.
  - **Interacts with:** `proxyHandlerMiddleware`, `AgentPool`, `headers.ts`.
  - **Why it exists:** Isolates upstream network transport behind `UpstreamTransport` so Phase 3 circuit breakers/retries can wrap it via the Decorator pattern.
  - **CS / Design Concept:** Non-Blocking Stream I/O, Backpressure, & Transport Abstraction.

- **[`src/utils/logger.ts`](file:///d:/API-Infra/src/utils/logger.ts)**
  - **Responsibility:** Structured JSON logging.
  - **What it does:** Emits level-filtered single-line JSON logs to `stdout`/`stderr` with safe serialization for `Error` and `bigint` values.
  - **Interacts with:** `GatewayServer`, `requestLoggerMiddleware`, `errorHandlerMiddleware`.
  - **Why it exists:** Enables machine-parseable log correlation (`requestId`, `traceId`, `durationMs`) without external logger dependencies.

### Supporting Services (`services/`)
- **[`services/shared/createServiceServer.ts`](file:///d:/API-Infra/services/shared/createServiceServer.ts)**, **[`services/userService.ts`](file:///d:/API-Infra/services/userService.ts)**, **[`services/orderService.ts`](file:///d:/API-Infra/services/orderService.ts)**, **[`services/paymentService.ts`](file:///d:/API-Infra/services/paymentService.ts)**, **[`services/inventoryService.ts`](file:///d:/API-Infra/services/inventoryService.ts)**, **[`services/notificationService.ts`](file:///d:/API-Infra/services/notificationService.ts)**, **[`services/startAll.ts`](file:///d:/API-Infra/services/startAll.ts)**
  - **Responsibility:** Five lightweight `node:http` test backends (`:4001`–`:4005`) demonstrating CRUD methods, chunked streaming, auth identity forwarding, artificial slowness, and HTTP `500` faults.

---

## E. Important Internal Methods and Engineering Mechanisms

### 1. Routing Engine (`src/core/router.ts`)
- **Structure & Registration:** Routes are stored in a compiled, pre-sorted array `CompiledRoute[]`. `registerRoute()`, `unregisterRoute()`, and `replaceRoutes()` recompile and re-sort deterministically so registration order never causes accidental shadowing.
- **Route Classification & Priority (`compileRoute` & `compareRoutes`):**
  1. `exact` (rank 4) — `config.exact === true` without wildcards/params (e.g., `/api/users/health`).
  2. `param` (rank 3) — contains `:param` segments (e.g., `/api/users/:id`).
  3. `prefix` (rank 2) — standard path prefix (e.g., `/api/users`).
  4. `wildcard` (rank 1) — contains `*` segments (e.g., `/api/files/*`).
  Ties within the same kind break by `staticSegments` count descending, then segment count, then prefix character length.
- **Matching (`match` & `matchRoute`):**
  - Prefix routes enforce segment boundaries: `/api/users` matches `/api/users` and `/api/users/101`, **not** `/api/users-admin`.
  - Parameterized segments decode URI components into `matched.params`.
  - Trailing `*` matches 0+ remaining segments; mid-path `*` matches one segment.
  - All path-matching candidates are collected first: if at least one matches the path and allows `ctx.method`, it wins; if path matches exist but none permit `ctx.method`, `MethodNotAllowedError` (`405`) is thrown with the sorted union of allowed methods (`Allow` header); if no path matches, `RouteNotFoundError` (`404`) is thrown.
- **Trade-off:** Linear scan over sorted compiled routes vs. Radix Trie. For tens to a few hundred gateway routes, a pre-sorted array scan is microseconds, trivial to audit, and effortlessly supports runtime updates; a Radix Trie can drop into `Router` later if route counts reach thousands.

### 2. Middleware Pipeline (`src/core/middleware.ts`)
- **Registration & Execution (`PipelineEngine.execute`):** Builds an immutable per-request stack `[...globalMiddlewares, ...routeMiddlewares, terminal]`. Recursive `dispatch(index)` passes a single-use `next` callback into `current.handle(ctx, next)`.
- **Double-`next()` Guard:** Tracks `lastIndex`; invoking `next()` twice within one stage throws immediately rather than corrupting control flow.
- **Short-Circuiting & Error Propagation:** Returning without calling `next()` sets `ctx.shortCircuited = true` and unwinds all outer `finally` blocks cleanly (so `requestLoggerMiddleware` still logs the request). Any rejected promise or thrown error bubbles up to `errorHandlerMiddleware`.

### 3. Reverse Proxy & Connection Pooling (`src/proxy/`)
- **Forwarding (`HttpProxyClient.forward`):** Selects `http.request` or `https.request`, retrieves a keep-alive `Agent` from `AgentPool` keyed by `${protocol}:${serviceName}:${host}`, and pipes `ctx.req -> proxyReq` and `proxyRes -> ctx.res`.
- **Header Hygiene (`copyEndToEndHeaders`):** Strips RFC hop-by-hop headers plus any header listed in `Connection` so Node's HTTP layer manages per-hop `Connection` and `Transfer-Encoding` cleanly.
- **Failure Isolation:**
  - Before `headersSent`: `ECONNREFUSED` / `ENOTFOUND` / `ECONNRESET` map to `502 BadGatewayError`; connect/request deadlines map to `504 GatewayTimeoutError`; client disconnects map to `499 ClientAbortedError`.
  - After `headersSent`: mid-stream upstream errors or aborts destroy `ctx.res` immediately so the client never hangs waiting for truncated chunks.

### 4. Authentication & RBAC (`src/security/auth.ts`)
- **JWT (`verifyJwt`):** Splits `header.payload.signature`, verifies `header.alg === 'HS256'`, computes HMAC-SHA256 with `config.secret`, compares signatures with `crypto.timingSafeEqual` (preventing timing attacks), and validates `exp`, optional `nbf`, `iss`, `aud`, and `sub`.
- **API Keys (`verifyApiKey`):** Hashes both the presented key and each configured key with SHA-256 before `timingSafeEqual` so buffer lengths are always 32 bytes (avoiding length leaks), then checks `expiresAt`.
- **RBAC (`authorizeIdentity`):** Separates **401 Unauthorized** (authentication failure) from **403 Forbidden** (authenticated subject lacks required `roles` or `scopes`), then propagates `X-Auth-Subject`, `X-Auth-Roles`, and `X-Auth-Scheme` downstream while stripping `x-api-key`.

### 5. Configuration & Safe Runtime Reload (`src/config/loader.ts`, `src/core/server.ts`)
- `applyEnvOverrides()` overlays `GATEWAY_*` environment variables on top of `config/routes.json`.
- `GatewayServer.reloadConfig(nextInput)` validates the entire candidate configuration *before* mutating live state. If validation fails, the existing `Router`, `StaticServiceRegistry`, `ServerConfig`, and `SecurityConfig` remain completely untouched.

### 6. Concurrency, Timeouts & Graceful Shutdown
- Node.js handles concurrent connections asynchronously on the event loop without thread-per-request overhead, while `AgentPool.maxSockets` bounds concurrent outbound sockets per service.
- **Two-tier Timeouts:** `connectTimeoutMs` caps TCP handshake duration on `socket` before `'connect'`; `timeoutMiddleware` caps end-to-end request duration via `ctx.abortController`.
- **Graceful Shutdown (`GatewayServer.stop`):** Stops accepting new connections (`server.close()`), rejects new requests arriving during shutdown with `503`, awaits `activeRequests` up to `shutdownTimeoutMs`, then destroys idle/pooled upstream sockets cleanly.

### 7. Token Bucket Rate Limiting (`src/traffic/tokenBucket.ts`, `src/middleware/core.ts`)
- **Algorithm:** Each bucket stores `{ tokens, lastRefillMs }` using a monotonic clock (`performance.now()`). On each `consume()`, elapsed seconds since `lastRefillMs` refill `tokens = min(capacity, tokens + elapsedSec * refillRate)`. If `tokens >= 1`, one token is deducted and the request proceeds; otherwise `TooManyRequestsError` (`429`) is thrown with `Retry-After = max(1, ceil((1 - tokens) / refillRate))` seconds. No background refill timers are used.
- **Client Identification (`buildRateLimitKey`):**
  - `ip`: Uses verified socket IP (`ctx.clientIp`), ignoring spoofable `X-Forwarded-For` headers.
  - `apiKey`: Uses verified `ctx.identity.subject` populated by `authMiddleware` (falling back to `ctx.clientIp` on unauthenticated routes), never trusting raw unverified headers.
  - `route`: Shares one bucket across a route (`ctx.route.config.id`).
  - `tenant`: Uses verified `ctx.identity.tenantId` populated by `authMiddleware` (falling back to `ctx.clientIp` when absent), enabling isolated per-tenant buckets and `tenants.<id>.rateLimit` overrides.
- **Pipeline Integration & Headers:** `rateLimitMiddleware` executes immediately after `authMiddleware` and before `timeoutMiddleware`/`proxyHandlerMiddleware`, so rejected requests never reach backends. Every evaluated response carries `RateLimit-Limit` and `RateLimit-Remaining`, and `429` responses also include `Retry-After`.
- **Concurrency & Memory Bounds:** `TokenBucketLimiter.consume()` is synchronous (atomic within a single Node.js event loop, though not cross-process/distributed). `Map` insertion order acts as an $O(1)$ LRU index to evict idle buckets (`idleTtlMs`) and cap total buckets (`maxBuckets`).
- **Configuration:** Configured globally (`rateLimit`) or per route (`routes[].rateLimit`) with `{ enabled, capacity, refillRate, strategy }`.

### 8. Load Balancing Engine (`src/traffic/loadBalancer.ts`, `src/core/registry.ts`, `src/middleware/core.ts`)
- **Why Load Balancing Is Needed:** Distributing traffic across multiple instances of a service avoids overloading a single instance and enables routing around unhealthy backends.
- **Round Robin (`round-robin`):** Maintains a per-service circular cursor (`rrIndex`). Each call scans from the cursor modulo `instances.length`, picks the next `healthy` instance, and advances the cursor—skipping unhealthy instances and safely handling instance-list size changes (`A -> B -> C -> A -> B -> C`).
- **Least Connections (`least-connections`):** Scans healthy instances and selects the one with the lowest `activeConnections` count (breaking ties deterministically by registration order).
- **Active Connection Tracking:** `activeConnections` counts in-flight gateway requests—not HTTP `Agent` TCP sockets. `LoadBalancer.selectInstance()` increments `activeConnections` immediately before upstream forwarding inside `proxyHandlerMiddleware` (after auth, rate limiting, tenant concurrency, and service admission), and a once-guarded `finally` block calls `LoadBalancer.releaseInstance()` when the request completes or fails (including `502`, `504`, client disconnect `499`, and streaming errors), clamping at `0`.
- **Health Filtering & 503:** Unhealthy instances (`healthy === false`) are skipped by both strategies. If no healthy instance exists, `ServiceUnavailableError` returns HTTP `503`.
- **Strategy Selection & Configuration:** Set globally via `loadBalancing` (or `GATEWAY_LOAD_BALANCING`, default `'round-robin'`) and overridden per service via `services.<name>.loadBalancing`. Invalid strategy names fail validation at startup/reload.

Example configuration with multiple instances:
```json
{
  "loadBalancing": "least-connections",
  "services": {
    "order-service": {
      "name": "order-service",
      "loadBalancing": "round-robin",
      "instances": [
        { "id": "order-1", "url": "http://127.0.0.1:4002" },
        { "id": "order-2", "url": "http://127.0.0.1:4102" },
        { "id": "order-3", "url": "http://127.0.0.1:4202" }
      ]
    }
  }
}
```

Example distribution (`order-1`, `order-2`, `order-3` all healthy):
- `round-robin`: `Req 1 -> order-1`, `Req 2 -> order-2`, `Req 3 -> order-3`, `Req 4 -> order-1`.
- `least-connections` (if `order-1` has 2 active requests, `order-2` has 0, `order-3` has 1): next request goes to `order-2`.

### 9. EWMA Latency-Aware Routing (`src/traffic/loadBalancer.ts`, `src/middleware/core.ts`)
- **Measurement:** `proxyHandlerMiddleware` measures actual upstream request duration around `transport.forward()` using `performance.now()` and calls `loadBalancer.recordLatency(instance, durationMs)` after a completed upstream response (failed/timed-out requests do not pollute latency).
- **EWMA Formula:** `ewma = alpha * sample + (1 - alpha) * ewma` (initial sample sets `ewma = sample`; configurable `ewmaAlpha` in `(0, 1]`, default `0.3`).
- **Least Connections Tie-Breaking:** `LoadBalancer` selects the healthy instance with the lowest `activeConnections`. When multiple healthy instances tie on `activeConnections`, it picks the instance with the lowest `ewmaLatencyMs` (unmeasured instances default to `0` so new/recovered backends receive an initial sample, and equal values fall back to registration order).

### 10. Active HTTP Health Checks (`src/traffic/healthChecker.ts`)
- **Periodic Probing:** When `healthCheck.enabled` is `true`, `HealthChecker` sends `GET` probes to each instance's `service.healthCheckPath ?? healthCheck.path ?? '/health'` at `intervalMs` with per-probe `timeoutMs`.
- **Non-Overlapping & Thresholds:** Tracks per-instance `inFlight` state (via `WeakMap`) to skip overlapping checks, marks `healthy = false` after `failureThreshold` consecutive failures (timeouts, connection errors, or non-2xx responses), and restores `healthy = true` after `recoveryThreshold` consecutive `2xx` responses.
- **Lifecycle:** Started in `GatewayServer.start()`, restarted on `reloadConfig()`, and cleanly stopped (timer cleared + in-flight probes aborted) in `GatewayServer.stop()`.

### 11. Multi-Tenant Traffic Management (`src/security/auth.ts`, `src/traffic/tokenBucket.ts`, `src/traffic/tenantLimiter.ts`)
- **Trusted Tenant Identification:** `tenantId` is extracted solely from verified JWT (`payload.tenantId`) or configured `ApiKeyConfig.tenantId`. Untrusted inbound `X-Tenant-Id` headers are stripped in `buildUpstreamHeaders` and replaced with the verified `ctx.identity.tenantId`. Routes can require a verified tenant via `auth.requireTenant: true`.
- **Per-Tenant Rate Limits:** `TokenBucketLimiter` supports `strategy: 'tenant'` (`global:tenant:<tenantId>` / `route:<id>:tenant:<tenantId>`), allowing per-tenant `tenants.<id>.rateLimit` overrides on top of global/route defaults.
- **Per-Tenant Concurrency Limits:** `TenantConcurrencyLimiter` + `tenantConcurrencyMiddleware` track active in-flight requests per verified tenant (`tenants.<id>.maxConcurrentRequests ?? defaultTenantMaxConcurrentRequests`), return HTTP `429` when exceeded, and release counts once in `finally` across successes, errors, timeouts, and disconnects.

### 12. Admission Control (`src/traffic/admissionController.ts`, `src/middleware/core.ts`)
- **Gateway-Level Capacity (`gatewayAdmissionMiddleware`):** Limits total concurrent requests admitted by the gateway via `server.maxConcurrentRequests` (env `GATEWAY_MAX_CONCURRENT_REQUESTS`). Exceeding capacity immediately throws `ServiceUnavailableError` (`503`).
- **Service-Level Capacity (`serviceAdmissionMiddleware`):** Limits concurrent upstream requests per target service via `services.<name>.maxConcurrentRequests`, independently of other services, throwing `503` when full.
- **No Queuing & Safe Release:** Excess requests fail fast without queuing. Both middlewares use a once-guarded `try/finally` block (`let released = false`) to release slots across normal responses, errors, timeouts, and client disconnects, clamping at `0`.

Example configuration:
```json
{
  "server": { "maxConcurrentRequests": 1000 },
  "loadBalancing": "least-connections",
  "ewmaAlpha": 0.3,
  "healthCheck": { "enabled": true, "path": "/health", "intervalMs": 5000, "timeoutMs": 1000, "failureThreshold": 3, "recoveryThreshold": 2 },
  "defaultTenantMaxConcurrentRequests": 25,
  "tenants": {
    "tenant-a": {
      "maxConcurrentRequests": 5,
      "rateLimit": { "enabled": true, "capacity": 20, "refillRate": 5, "strategy": "tenant" }
    }
  },
  "services": {
    "payment-service": { "name": "payment-service", "maxConcurrentRequests": 200, "instances": [{ "id": "payment-1", "url": "http://127.0.0.1:4003" }] }
  }
}
```

### Section 2 Complexity, Limits & Scope Summary

| Mechanism | What It Limits / Measures | Algorithm & Complexity | Reject Status | State Scope |
|---|---|---|---|---|
| **Token Bucket** (`tokenBucket.ts`) | Request rate over time (`capacity`, `refillRate` tokens/sec) | Lazy monotonic refill + Map LRU eviction: $O(1)$ amortized | `429` | In-memory, single process |
| **Round Robin** (`loadBalancer.ts`) | Equal instance distribution | Circular scan over $N$ instances: $O(1)$ typical, $O(N)$ worst | `503` (none healthy) | In-memory, single process |
| **Least Connections + EWMA** (`loadBalancer.ts`) | Active request balancing + latency tie-break | Linear scan over $N$ instances: $O(N)$; EWMA update: $O(1)$ | `503` (none healthy) | In-memory, single process |
| **Health Checker** (`healthChecker.ts`) | Periodic backend `/health` liveness | $O(I)$ probes per interval across $I$ instances | Marks unhealthy (`503` if all down) | In-memory, single process |
| **Tenant Concurrency** (`tenantLimiter.ts`) | Simultaneous active requests per verified tenant | `Map` counter lookup/update: $O(1)$ | `429` | In-memory, single process |
| **Admission Control** (`admissionController.ts`) | Total gateway & per-service concurrent requests | Integer / `Map` counter lookup/update: $O(1)$ | `503` | In-memory, single process |

---

## E2. Performance & Reliability Engine (Section 3, Parts 1–2)

Section 3 adds upstream fault isolation and bounded transient-failure recovery inside the existing single-process gateway.

### Part 1 — Per-Instance Circuit Breaker (`src/traffic/circuitBreaker.ts`)
- **State Machine (`CLOSED` -> `OPEN` -> `HALF_OPEN` -> `CLOSED`):**
  - **`CLOSED`:** Traffic flows normally; consecutive upstream failures increment `failureCount`, and a successful upstream request resets `failureCount` to `0`. Reaching `failureThreshold` opens the circuit until `Date.now() + cooldownMs` (backed by monotonic elapsed checks via `Date.now()` cooldown comparison).
  - **`OPEN`:** Immediately rejects traffic to that instance without calling the backend or acquiring its active-connection slot. Once cooldown elapses, the next eligibility check transitions the state to `HALF_OPEN`.
  - **`HALF_OPEN`:** Limits concurrent recovery probes to `halfOpenMaxProbes` (tracked atomically via `activeProbes` and a per-request `WeakSet` release guard). Probe success closes the circuit and resets failures; probe failure immediately reopens it and restarts the cooldown timer.
- **Per-Instance Isolation & `WeakMap` Lifecycle:** State is keyed per `UpstreamInstance` object inside a `WeakMap` (`WeakMap<UpstreamInstance, CircuitEntry>`), so one failing backend instance never trips sibling instances of the same service, and removed instances are automatically garbage-collected (`clear()` also resets all state on `reloadConfig()` and `stop()`).
- **Failure Classification:** Upstream connection/request errors (`BadGatewayError` / `502`), upstream timeouts (`GatewayTimeoutError` / `504`), and upstream `5xx` responses count as failures. Client `4xx` responses, client disconnects (`ClientAbortedError`), and pre-backend rejections (`401`, `403`, `429`, gateway/service `503` admission) never trip the circuit.
- **HealthChecker & LoadBalancer Separation:** `HealthChecker` tracks background `/health` liveness (`instance.healthy`), whereas `CircuitBreaker` reacts strictly to live customer request outcomes. `LoadBalancer` requires an instance to be both healthy and `circuitBreaker.canAccept()`/`acquire()`, skipping open circuits without advancing the Round Robin cursor unnecessarily and returning `503` if no eligible instances exist.

### Part 2 — Bounded Retry Mechanism (`src/traffic/retry.ts` + `src/middleware/core.ts`)
- **Conservative Replayability Rules (`isRequestRetryable`):** Retries apply only to bodyless idempotent/safe allowlisted methods (`GET`, `HEAD`, `OPTIONS`, `PUT`, `DELETE`) when `content-length` is `0`/absent and `transfer-encoding` is absent. `POST`, `PATCH`, and requests carrying payloads are never buffered or retried.
- **Retryable Outcomes & Hard Exclusions:** Retries trigger only on transient upstream errors (`502` / `BadGatewayError`, `504` / `GatewayTimeoutError`, retryable `ECONNRESET`/`ECONNREFUSED`/`ETIMEDOUT` errors) and HTTP `502`/`503`/`504` responses intercepted before downstream headers are committed (`suppressStatuses`). Client `4xx` responses, auth failures (`401`/`403`), rate/tenant rejections (`429`), gateway admission `503`, service admission `503` (unless only downstream upstream returned `503`), client disconnects (`ctx.abortController.signal.aborted`), and already-committed streamed responses are never retried.
- **Bounded Attempts, Instance Rotation & Exponential Backoff:** Configured via `maxRetries` (up to `1 + maxRetries` total attempts), using full-jitter exponential backoff (`Math.random() * min(maxDelayMs, baseDelayMs * 2^attempt)`) interrupted immediately by `ctx.abortController.signal`. Each retry prefers another healthy, circuit-eligible instance via `excludeIds` when available.
- **Safe Resource & Accounting Lifecycle:** Gateway admission, rate-limit tokens, and tenant concurrency slots are acquired once per incoming HTTP request. Inside `proxyHandlerMiddleware`, each upstream attempt independently acquires and `finally`-releases its `serviceAdmission` slot, `activeConnections`, and any `HALF_OPEN` probe slot **before** sleeping in backoff, preventing resource leaks and avoiding double-counting. EWMA latency is recorded only on non-`5xx` completions.

Example configuration (`circuitBreaker` and `retry` can be set globally or per service):
```json
{
  "circuitBreaker": { "enabled": true, "failureThreshold": 5, "cooldownMs": 10000, "halfOpenMaxProbes": 1 },
  "retry": { "enabled": true, "maxRetries": 2, "baseDelayMs": 50, "maxDelayMs": 1000 }
}
```

| Mechanism | Responsibility | Complexity & State | Safety Guarantees |
|---|---|---|---|
| **Circuit Breaker** (`circuitBreaker.ts`) | Per-instance `CLOSED`/`OPEN`/`HALF_OPEN` fault isolation | $O(1)$ `WeakMap` lookup/transition | Independent of `HealthChecker`; ignores `4xx`/client abort |
| **Retry Policy** (`retry.ts`) | Bounded retries + full-jitter exponential backoff | $O(1)$ delay + `O(N)` excluded selection | Bodyless allowlist only; respects overall deadline; no slot leaks |

---

## Response Caching and Cache Stampede Protection

### A. What Caching Is Implemented?
- **In-Memory Gateway HTTP Cache:** Implemented manually in [`src/traffic/responseCache.ts`](file:///d:/API-Infra/src/traffic/responseCache.ts) and [`src/traffic/singleFlight.ts`](file:///d:/API-Infra/src/traffic/singleFlight.ts) with zero external packages, Redis, or databases.
- **LRU + Monotonic TTL + Byte Bounds:** Combines a JavaScript `Map<string, CacheNode>` with a custom doubly linked list for $O(1)$ eviction and access-order promotion, plus monotonic `performance.now()` deadlines for fresh TTL and stale windows.
- **Why Process-Local In-Memory Fits Now:** The Section 1–3 gateway runs as a single Node.js process with an in-memory registry, rate limiter, tenant limiter, and circuit breaker; keeping hot read responses in process avoids serialization/network hops before distributed Redis coordination in Section 4. Entries remain process-local and are cleared on process restart or `reloadConfig()`.

### B. Exact Request Lifecycle and Placement
Actual `GatewayServer` pipeline order:
1. `requestContextMiddleware`
2. `requestLoggerMiddleware`
3. `errorHandlerMiddleware`
4. `gatewayHealth` (`/_gateway/health`)
5. `gatewayAdmissionMiddleware`
6. `routeResolverMiddleware`
7. `authMiddleware`
8. `rateLimitMiddleware`
9. `tenantConcurrencyMiddleware`
10. **`responseCacheMiddleware`**
11. `timeoutMiddleware`
12. `[Optional routeStageMiddlewares]`
13. `proxyHandlerMiddleware` (acquires per-attempt `serviceAdmission`, selects `LoadBalancer` + `CircuitBreaker`, runs `HttpProxyClient` + `Retry`)

- **Why Stage 10:** Placing caching after auth, rate limiting, and tenant concurrency ensures cache hits still respect gateway admission (`503`), authentication/RBAC (`401`/`403`), rate limits (`429`), tenant concurrency (`429`), and verified tenant/identity cache isolation. Placing it before `serviceAdmission` and `proxyHandlerMiddleware` prevents cache hits and waiting single-flight followers from consuming service capacity, advancing Round Robin cursors, incrementing `activeConnections`, skewing EWMA latency, tripping circuit breakers, or triggering retries.

### C. Exactly What Is Cached?
- **HTTP Methods & Request Rules:** Explicit route opt-in (`route.cache.enabled === true` with global `cache.enabled !== false`) for **bodyless `GET` requests only** (no `Transfer-Encoding` and no non-zero `Content-Length`). Requests with `Cache-Control: no-cache` / `no-store` or `Pragma: no-cache` bypass caching.
- **Response Rules:** **HTTP `200` only** when upstream streams to completion (`res.complete`) within `maxEntryBytes` without `Set-Cookie`, `Cache-Control: no-store`/`no-cache`/`private`, `Vary: *`, or any `Vary` header outside the route's configured `varyHeaders`. `3xx`/`4xx`/`5xx`, partial/aborted streams, and oversized responses are never cached (oversized streams continue normally without buffering beyond `maxEntryBytes`).
- **Stored Payload & Headers:** Stores status code `200`, body as a `Buffer`, monotonic `createdAtMs`/`freshUntilMs`/`staleUntilMs`/`byteSize`, and filtered end-to-end headers (stripping hop-by-hop headers and per-request headers `x-request-id`, `x-trace-id`, `via`, `x-cache`, `date`, `age`, `content-length`). Hits set the current request's `X-Request-Id`/`X-Trace-Id`, `Content-Length`, and `X-Cache: HIT` (or `STALE`).
- **Cache Key & Isolation Scope:** Collision-free JSON tuple of `[method, service, routeId, normalizedUpstreamPathAndSortedQuery, verifiedScopeDescriptor, varyHeaderPairs]`:
  - `public`: allowed only when `!route.auth?.required && !ctx.identity`.
  - `tenant`: requires verified `ctx.identity.tenantId` (never reads client `X-Tenant-Id`).
  - `identity`: requires verified `ctx.identity.subject` and includes `tenantId`, sorted `roles`, and sorted `scopes`.
  - Requests lacking the required scope or raw credentials are never hashed and bypass caching safely.

### D. Where Caching Is Applied in Repository Config
In [`config/routes.json`](file:///d:/API-Infra/config/routes.json):
- **Enabled Route:** `inventory-api` (`pathPrefix: "/api/inventory"`, `service: "inventory-service"`, `stripPrefix: "/api"`).
  - **What it caches:** `GET /api/inventory/:sku` (e.g. `GET /api/inventory/sku-1` returns `{ service: "inventory-service", sku, quantity }`), a read-only product inventory lookup suitable for short-TTL caching and stale-while-revalidate serving. `POST /api/inventory/reserve` bypasses caching automatically because only `GET` is eligible.
  - **Settings:** `scope: "public"`, `ttlMs: 5000` (5s fresh), `swrEnabled: true`, `staleWhileRevalidateMs: 10000` (10s stale window), default `varyHeaders: []`; key varies by normalized upstream path and sorted query string (`method`, `service`, `routeId`, `normalizedPath`).
- **Uncached Routes:** `users-api`, `orders-api`, `payments-api`, and `notifications-api` remain uncached by default because they handle user mutations, private authenticated order data, payment charges, and notification queues.

### E. Cache Hit, Miss, Stale & Single-Flight Lifecycle
1. **First request (Miss):** Looks up key (`miss`) -> becomes **Single-Flight Leader**, sets `X-Cache: MISS`, attaches bounded `ResponseCaptureSink`, proceeds through `timeoutMiddleware` -> `proxyHandlerMiddleware`, streams response chunks to client as they arrive, and inserts into `ResponseCache` only when the stream completes normally.
2. **Subsequent request (Fresh Hit):** Finds `now < freshUntilMs` -> writes cached `200` + `X-Cache: HIT` directly and short-circuits before `timeoutMiddleware`/`proxyHandlerMiddleware`.
3. **Expired inside Stale Window (`freshUntilMs <= now < staleUntilMs`):** Immediately writes `X-Cache: STALE` and schedules at most one internal background refresh via `executeUpstreamAttempts(..., { skipDownstreamResponse: true })` (snapshot headers/identity/route + fresh `AbortController` linked to shutdown signal; obeys service admission, LB, CB, retry, and timeout without charging any client quota or reusing client sockets).
4. **Refresh Complete vs Failed:** Successful refresh atomically replaces the cache entry; a failed refresh leaves the still-valid stale entry untouched without extending `staleUntilMs` and removes the refresh marker.
5. **Fully Expired (`now >= staleUntilMs`):** Reclaimed immediately on lookup (`removeNode`), treated as a normal miss.
6. **Concurrent Misses (Single-Flight):** Only the leader hits upstream; followers await the shared flight promise in stage 10 (respecting each follower's own disconnect abort and remaining request deadline without cancelling the leader), recheck the cache upon completion, and promote one sequential leader at a time if the previous flight failed or produced an uncacheable response.

### F. Algorithms and Complexity
| Component | Structure & Algorithm | Time Complexity | Bounds / Guarantees |
|---|---|---|---|
| **ResponseCache** | `Map<key, CacheNode>` + doubly linked list | $O(1)$ lookup, insert, move-to-front, LRU eviction, TTL check | Bounded by `maxEntries`, `maxTotalBytes`, `maxEntryBytes` |
| **SingleFlightCoordinator** | `Map<key, InFlightEntry>` + `refreshes` Map | $O(1)$ flight lookup/join/cleanup | 1 upstream fetch & 1 SWR refresh per key; no unhandled rejections |
| **Streaming Tee** | Bounded chunk accumulator in `HttpProxyClient` | $O(1)$ per chunk | Drops buffer immediately if `capturedBytes > maxEntryBytes` |

### G. Configuration Options
Global defaults (`cache`) in `GatewayConfig` and env overrides:
- `cache.enabled` (`GATEWAY_CACHE_ENABLED`, boolean; required to toggle global cache)
- `cache.maxEntries` (`GATEWAY_CACHE_MAX_ENTRIES`, default `500`, `1..100000`)
- `cache.maxTotalBytes` (`GATEWAY_CACHE_MAX_TOTAL_BYTES`, default `10485760` / 10 MiB, `1..536870912`)
- `cache.maxEntryBytes` (`GATEWAY_CACHE_MAX_ENTRY_BYTES`, default `262144` / 256 KiB, `1..maxTotalBytes`)
- `cache.defaultTtlMs` (`GATEWAY_CACHE_DEFAULT_TTL_MS`, default `10000` / `5000` in `routes.json`, `>0..86400000`)

Per-route (`routes[].cache`):
- `enabled` (boolean), `ttlMs` (`>0..86400000`), `swrEnabled` (boolean, default `false`), `staleWhileRevalidateMs` (required positive `<=86400000` when `swrEnabled: true`), `scope` (`"public" | "tenant" | "identity"`, `"public"` forbidden when `auth.required: true`), `varyHeaders` (optional lowercase header names, excludes credential headers & `*`), `maxEntryBytes` (optional positive cap `<= maxTotalBytes`).

### H. Limitations and Engineering Trade-offs
- **Process-Local Only:** No Redis or cross-process synchronization in Section 3 (each gateway worker keeps independent entries; cleared on restart and `reloadConfig()`).
- **Scoped Semantics:** Intentionally covers only bodyless `GET` `200` responses; does not implement full RFC 9111 `ETag` conditional revalidation, `304`, compression negotiation, or pattern-based invalidation tags.
- **No Unbounded Buffering:** Large responses exceeding `maxEntryBytes` stream normally to clients without entering cache memory.
- **Shutdown Safety:** `GatewayServer.stop()` aborts active SWR background refreshes (`singleFlight.shutdown`) and clears the cache before closing pooled connections.

### I. Testing Summary
Verified in [`tests/unit/responseCache.test.ts`](file:///d:/API-Infra/tests/unit/responseCache.test.ts), [`tests/unit/singleFlight.test.ts`](file:///d:/API-Infra/tests/unit/singleFlight.test.ts), [`tests/unit/config.test.ts`](file:///d:/API-Infra/tests/unit/config.test.ts), and [`tests/integration/responseCache.test.ts`](file:///d:/API-Infra/tests/integration/responseCache.test.ts) (see Section J for full verified suite counts: **15 unit test files / 57 tests** and **13 integration test files / 42 real-HTTP tests**).

---

## Distributed State Management — Redis

### Why Redis Is Being Introduced
Up to Section 3, all rate limits, caches, and concurrency counters live in process RAM, which works for one Node.js worker but cannot share state across multiple gateway replicas. **Section 4, Part 1** establishes a centralized Redis state layer and Docker Compose local setup so upcoming parts (distributed Token Bucket rate limiting, shared caching, and cross-instance coordination) share one managed backend.

> **Important Scope Note:** This part establishes the **Redis infrastructure and Docker foundation only**. Distributed Token Bucket rate limiting, distributed response caching, distributed Single-Flight/locks, and multi-instance gateway deployment are not implemented yet and belong to subsequent parts of Section 4.

### Client Architecture & Connection Lifecycle
- **Single Shared Client (`src/infra/redis.ts`):** `GatewayServer` owns one `RedisClientManager` backed by the official `redis` (`^6.4.0`) package; middleware and traffic modules never open separate Redis sockets.
- **Lifecycle:**
  1. `loadGatewayConfigFromFile` / `validateGatewayConfig` loads and validates `REDIS_*` configuration.
  2. `GatewayServer.start()` calls `redis.connect()` (skipped completely when `REDIS_ENABLED` is `false` or unset).
  3. Status transitions (`disabled` / `connecting` / `connected` / `reconnecting` / `disconnected`) are tracked via client events without logging connection URLs or credentials.
  4. `GatewayServer.stop()` drains in-flight HTTP requests and disconnects Redis gracefully via `close()` (with timeout fallback to `destroy()`).
  5. `GatewayServer.reloadConfig()` updates the live connection if Redis settings changed.

### Foundational State Operations & Atomic Seam
`RedisClientManager` exposes the reusable primitives required by subsequent distributed algorithms without creating a generic repository framework:
- `get(key)`, `set(key, value, ttlSeconds?)`, `delete(key)`, `exists(key)`, `expire(key, ttlSeconds)`, `ttl(key)`, `ping()`
- `eval(script, keys, args)` — clean Lua execution entry point prepared for atomic distributed rate limiting in Part 2.

### Configuration & Environment Variables
Configured via environment variables (documented safely in [`.env.example`](file:///d:/API-Infra/.env.example); copy to `.env` for local runs—never commit `.env` or real secrets):
- `REDIS_ENABLED`: `'true'` or `'false'` (default disabled unless set)
- `REDIS_URL`: `redis://...` or `rediss://...` (required when `REDIS_ENABLED=true`, e.g., `redis://localhost:6379`)
- `REDIS_CONNECT_TIMEOUT_MS`: positive ms timeout (default `3000`)
- `REDIS_MAX_RECONNECT_ATTEMPTS`: integer `0..100` (default `5`; stops bounded reconnect loop cleanly)
- `REDIS_RECONNECT_BASE_DELAY_MS`: positive ms `<= 30000` (default `200`, exponential backoff capped at `2000ms`)

### Docker Compose Setup & Persistence
[`docker-compose.yml`](file:///d:/API-Infra/docker-compose.yml) runs a single pinned `redis:7.4-alpine` service (`api-infra-redis`) on port `6379` with `unless-stopped` restart policy, a `redis-cli ping` healthcheck, and Append-Only File persistence (`--appendonly yes --appendfsync everysec`) mounted onto the named volume `redis_data`. No gateway Dockerfile, Sentinel, or Cluster is included in Part 1.

```bash
# Start Redis in the background
docker compose up -d redis

# Check container status and health
docker compose ps

# Follow Redis logs
docker compose logs -f redis

# Stop and remove the Redis container (preserves redis_data volume)
docker compose down

# Stop container AND delete persistent Redis volume (wipes all stored Redis data!)
docker compose down -v
```

### Health Monitoring & Failure Handling
- **`GET /_gateway/health`** returns `200` with `status: "ok"` and the in-memory tracked `redis` state (`{ enabled, status, connected, lastError? }`) without issuing a `PING` per request or confusing Redis unavailability with gateway process liveness.
- **`GET /_gateway/health/redis`** executes a lightweight `PING` via `redis.checkHealth()`, returning `200` when disabled or connected (`ping: "PONG"`) and `503` when Redis is enabled but disconnected/unreachable.
- **No Silent Fallback:** Connection errors are logged safely and bounded by `maxReconnectAttempts`; distributed operations fail explicitly (`ServiceUnavailableError`) when disabled or disconnected rather than falling back to inconsistent local memory.

### Redis Testing & Current Limitations
- Covered by unit tests ([`tests/unit/config.test.ts`](file:///d:/API-Infra/tests/unit/config.test.ts), [`tests/unit/redis.test.ts`](file:///d:/API-Infra/tests/unit/redis.test.ts)) and gateway lifecycle integration tests ([`tests/integration/redis.test.ts`](file:///d:/API-Infra/tests/integration/redis.test.ts)), using controlled clients and unreachable local ports so the test suite passes without requiring a live Redis server.

---

## Distributed Rate Limiting

### Why Local State Is Insufficient & How Redis Solves It
A process-local `TokenBucketLimiter` tracks buckets in each worker's RAM. With three gateway instances (`A`, `B`, `C`) and a quota of 100 req/min, a client could consume 100 requests on each instance (300 total). **Section 4 Part 2** solves this by sharing Token Bucket state in Redis across all gateway instances (`RedisTokenBucketLimiter` in [`src/traffic/tokenBucket.ts`](file:///d:/API-Infra/src/traffic/tokenBucket.ts)).

### Atomic Lua Script & Server Time
Each distributed rate-limit check executes **one atomic `EVAL` round trip** (`TOKEN_BUCKET_LUA`):
1. Calls Redis server `TIME` (`now_ms`) so refill timing never depends on differing gateway host clocks.
2. Reads `tokens` and `last_refill_ms` from hash `KEYS[1]` via `HMGET`.
3. Refills `tokens` based on elapsed milliseconds, capped at `capacity`.
4. Consumes `1` token if `tokens >= 1` (`allowed = 1`, `remaining = floor(tokens)`) or computes `retry_after_sec = ceil((1 - tokens) / refill_rate)`.
5. Persists updated `tokens` + `last_refill_ms` (`HSET`) and sets `PEXPIRE` (`max(60000ms, 2 * fullRefillMs)`).

Because Redis executes Lua atomically on a single command thread, concurrent requests across Gateway A and Gateway B cannot consume the same token twice.

### Redis Key Structure, Configuration & Failure Policy
- **Keys (`buildRedisRateLimitKey`):** `rl:<strategy>:<sha256(baseKey)>`, reusing `buildRateLimitKey` (`ip`, verified `apiKey` `subject`, `tenant` `tenantId`, `route`). Spoofed client headers and raw API keys/JWTs never enter Redis key names.
- **Configuration:** `backend: "local" | "redis"` and `redisTimeoutMs` (default `1000ms`) on `rateLimit` (`GATEWAY_RATE_LIMIT_BACKEND`, `GATEWAY_RATE_LIMIT_REDIS_TIMEOUT_MS`), preserving `capacity`, `refillRate`, `strategy`, tenant overrides, `RateLimit-*`, and `Retry-After` headers.
- **Fail-Closed Policy:** When `backend === "redis"`, if Redis is disabled, disconnected, or times out, `RedisTokenBucketLimiter` logs/throws `ServiceUnavailableError` (`503`) explicitly and **never** falls back silently to local memory.
- **Complexity & Limitations:** $O(1)$ per request with 1 atomic Redis `EVAL` round trip. Single-node Redis (no Cluster/Sentinel).

---

## Distributed Response Caching

### Shared Redis Storage & Authoritative Design
Process-local `ResponseCache` instances cannot share cached responses across replicas. **Section 4 Part 3** adds `RedisResponseCache` in [`src/traffic/responseCache.ts`](file:///d:/API-Infra/src/traffic/responseCache.ts) sharing the same `GatewayServer` `RedisClientManager`:
- When `cache.backend === "redis"` (global `GATEWAY_CACHE_BACKEND` or per-route `cache.backend`), Redis acts as the **authoritative shared cache** rather than pairing an unsynchronized local L1 cache with Redis (preventing stale local copies from overriding shared refreshes or invalidations prior to Part 4).
- When `backend === "local"` (default), `ResponseCache` (Map + doubly linked list) remains untouched.

### Key Design, Entry Format & Eligibility
- **Redis Keys (`buildRedisResponseCacheKey`):** `rc:<sha256(cacheKey)>`, reusing `buildCacheKey` (route-level opt-in, bodyless `GET` only, sorted query params, `public`/`tenant`/`identity` verified isolation, configured `varyHeaders`, no raw secrets).
- **Serialized Entry:** JSON storing `statusCode` (`200`), filtered end-to-end `headers`, `bodyBase64`, epoch `createdAtEpochMs`, `freshUntilEpochMs`, `staleUntilEpochMs`, and `byteSize`, with Redis `EX` set to `ceil((ttlMs + swrMs) / 1000)` seconds.
- **Eligibility & Streaming:** Identical to Section 3 (HTTP `200` only, no `Set-Cookie`, respects `Cache-Control` `no-store`/`no-cache`/`private` and `Vary`, bounded `maxEntryBytes`, streams oversized bodies normally, inserts only after full response completion and before releasing Single-Flight followers).

### Fresh, Stale (SWR), Invalidation & Failure Behavior
- **Fresh (`HIT`):** Reconstructed from Redis in stage 10 (`responseCacheMiddleware`), after auth (`7`), rate limiting (`8`), and tenant concurrency (`9`), skipping `serviceAdmission`, `LoadBalancer`, `EWMA`, `CircuitBreaker`, and `Retry`.
- **Stale (`STALE`):** Served immediately within `[freshUntilEpochMs, staleUntilEpochMs)` while `SingleFlightCoordinator` triggers a per-process background refresh (`executeUpstreamAttempts(..., { skipDownstreamResponse: true })`) that writes updated data to Redis on success without extending `staleUntilEpochMs` on failure.
- **Invalidation (`gateway.invalidateCache(cacheKey)`):** Deletes from local cache and Redis (`del`), and publishes on `api-infra:cache:invalidate` so peer gateways clear any local copies immediately without recursive re-publishing.
- **Failure Policy (`BYPASS`):** If Redis lookup fails or times out, `RedisResponseCache` logs a warning, sets `X-Cache: BYPASS`, and lets the already-authenticated and rate-limited request reach the backend cleanly. Rate-limit outages still fail closed at stage 8 (`503`).

---

## Distributed Coordination and Configuration (Section 4, Part 4)

### 1. Distributed Single-Flight Coordination
Local `SingleFlightCoordinator` prevents duplicate misses inside a single gateway process, while `DistributedLock` ([`src/traffic/singleFlight.ts`](file:///d:/API-Infra/src/traffic/singleFlight.ts)) coordinates misses and SWR refreshes across gateway replicas when `cache.backend === "redis"` and `coordination.enabled !== false`:
- **Layered Flow:** Concurrent misses on one gateway collapse locally first; only the local leader attempts to acquire `sf:<sha256(cacheKey)>` via `ACQUIRE_LOCK_LUA` (`SET key token NX PX lockTtlMs`) with a unique `UUID` token.
- **Double-Check & Safe Release:** After acquiring the lock, the leader rechecks Redis cache before calling upstream; in `finally`, `RELEASE_LOCK_LUA` (`GET == token` then `DEL`) guarantees a slow leader never deletes another instance's lock after TTL expiration.
- **Bounded Waiting & Leader Failure:** Followers poll `store.get(cacheKey)` every `retryIntervalMs` (`25ms`) up to `waitTimeoutMs` (`3000ms`), honoring client disconnects (`AbortController`) and overall request deadlines. If the lock expires or is released by a failing/uncacheable leader, waiting gateways re-acquire or fall back to direct upstream fetching; SWR refreshes follow the same distributed lock so only one gateway refreshes a stale key at a time.
- **Redis Unavailability:** If lock coordination fails, already-authenticated/rate-limited requests degrade safely to upstream execution without bypassing security or rate limiting.

### 2. Distributed Cache Invalidation (Redis Pub/Sub)
- **Dedicated Subscriber Connection:** `RedisClientManager` ([`src/infra/redis.ts`](file:///d:/API-Infra/src/infra/redis.ts)) lazily creates one dedicated Pub/Sub connection (`client.duplicate()`) separate from command operations, automatically re-subscribes on reconnect, and unsubscribes + closes both sockets on shutdown.
- **Propagation Flow:** `gateway.invalidateCache(cacheKey)` deletes local and Redis entries and publishes `{ type: "cache_invalidate", originId, cacheKey }` (no secrets or request bodies) to `api-infra:cache:invalidate`. Peer instances validate the JSON schema, ignore malformed payloads or self-originated messages, and delete `cacheKey` locally without re-publishing. Missing an event due to temporary disconnect still expires safely via entry TTL/SWR deadlines.

### 3. Distributed Configuration Synchronization
- **Authoritative Source (`configLoader`):** Each CLI gateway loads from the shared JSON config file (`GATEWAY_CONFIG` / `config/routes.json`) overlaid with its local process env (`loadGatewayConfigFromFile`). Pub/Sub notifications carry only `{ type: "config_reload", originId, version, configHash }`—never raw secrets, API keys, JWT secrets, or full config objects.
- **Sync & Loop Prevention:** Calling `reloadConfig()` / `reloadFromSource()` validates the candidate config atomically, updates live routes/services/policies, and broadcasts `api-infra:config:reload` once. Receivers ignore self-originated or duplicate `configHash` notifications, serialize reloads from `configLoader()`, validate before applying (leaving active config intact on error), and apply with `{ broadcast: false }` to prevent reload loops. When Redis is unavailable, local reloads still work normally.

---

## Multi-Instance Testing

Run two local gateway processes against the same Docker Redis container and local backend services (`:4001`–`:4005`):

```powershell
# 1. Copy example env (sets REDIS_ENABLED=true, REDIS_URL=redis://localhost:6379, backend=redis)
Copy-Item .env.example .env

# 2. Start Redis + wait until healthy
docker compose up -d redis
docker compose ps

# 3. Terminal 1: start the 5 test backend services
npm run dev:services

# 4. Terminal 2: start Gateway A on port 8080
npm run dev:gateway

# 5. Terminal 3: start Gateway B on port 8081
$env:GATEWAY_PORT="8081"; npm run dev:gateway

# 6. Test shared cache (MISS on :8080, then HIT on :8081 without hitting inventory-service)
curl.exe -i http://127.0.0.1:8080/api/inventory/sku-1
curl.exe -i http://127.0.0.1:8081/api/inventory/sku-1

# 7. Test shared rate limit (RateLimit-Remaining decrements across :8080 and :8081, then returns 429)
curl.exe -i http://127.0.0.1:8080/api/users/101
curl.exe -i http://127.0.0.1:8081/api/users/101

# 8. Optional: inspect Redis keys inside the container
docker compose exec redis redis-cli KEYS "*"
```

---

## Observability and Production Engineering (Section 5)

### 1. Prometheus Metrics & Instrumentation ([`src/observability/metrics.ts`](file:///d:/API-Infra/src/observability/metrics.ts))
- **Endpoint (`GET /metrics`):** Handled in the `gatewayHealth` pipeline stage before `gatewayAdmissionMiddleware`, bypassing authentication, rate limiting, caching, and backend proxying. Self-scrapes are excluded from `gateway_http_requests_active` and `gateway_http_requests_total` so idle scrapes accurately report `0` active requests.
- **Registry Isolation & Zero Timers:** Each `GatewayServer` creates an isolated `prom-client` `Registry` cleared during `stop()`, using scrape-time `collect()` callbacks for process RSS/heap, backend active connections, circuit breaker states, and Redis connection status instead of background timers.
- **Bounded Label Cardinality:** Labels use normalized `route` IDs (never raw URLs/queries), `service`, `instance`, `method`, `status_code`, and bounded error/result enums—never user IDs, API keys, tenant IDs, or request IDs.

| Metric | Type | Labels | Purpose |
|---|---|---|---|
| `gateway_http_requests_total` | Counter | `method`, `route`, `status_code` | Total HTTP responses by normalized route and status |
| `gateway_http_request_duration_seconds` | Histogram | `method`, `route` | End-to-end request latency (`0.001`s–`10`s buckets for avg/p50/p95/p99) |
| `gateway_http_requests_active` | Gauge | — | In-flight requests (clamped non-negative) |
| `gateway_upstream_request_duration_seconds` | Histogram | `service`, `instance` | Actual upstream proxy round-trip duration |
| `gateway_upstream_errors_total` | Counter | `service`, `instance`, `error_type` | `connection_error`, `timeout`, `upstream_5xx`, `stream_error`, `client_aborted`, `other` |
| `gateway_rate_limit_decisions_total` | Counter | `strategy`, `backend`, `result` | `allowed`, `rejected`, or `error` across local & Redis buckets |
| `gateway_load_balancer_selections_total` | Counter | `service`, `instance`, `strategy` | Selections across Round Robin and Least Connections |
| `gateway_circuit_breaker_transitions_total` | Counter | `service`, `instance`, `from`, `to` | Actual state changes (`CLOSED`, `OPEN`, `HALF_OPEN`) |
| `gateway_retry_attempts_total` | Counter | `service`, `outcome` | `retry`, `success`, `exhausted` |
| `gateway_cache_requests_total` | Counter | `route`, `backend`, `result` | `hit`, `miss`, `stale`, `bypass` |
| `gateway_redis_operation_duration_seconds` | Histogram | `operation` | Redis command duration (`get`, `set`, `delete`, `exists`, `expire`, `ttl`, `ping`, `eval`, `publish`) |
| `gateway_redis_errors_total` | Counter | `operation` | Redis command errors by operation |
| `gateway_backend_active_connections` | Gauge (scrape) | `service`, `instance` | Current gateway-tracked active connections per backend instance |
| `gateway_circuit_breaker_state` | Gauge (scrape) | `service`, `instance` | `0=CLOSED`, `1=HALF_OPEN`, `2=OPEN` |
| `gateway_redis_connected` | Gauge (scrape) | — | `1=connected`, `0=disconnected/disabled` |
| `gateway_process_resident_memory_bytes` | Gauge (scrape) | — | Node.js process RSS bytes |
| `gateway_process_heap_used_bytes` | Gauge (scrape) | — | Node.js V8 heap used bytes |

### 2. Operational Logging & Correlation ([`src/utils/logger.ts`](file:///d:/API-Infra/src/utils/logger.ts), [`src/middleware/core.ts`](file:///d:/API-Infra/src/middleware/core.ts))
- Every request generates or sanitizes `X-Request-Id` and `X-Trace-Id` headers propagated downstream and upstream.
- `requestLoggerMiddleware` emits structured single-line JSON including `requestId`, `traceId`, `method`, normalized `route`, `path`, `statusCode`, `durationMs`, `service`, `instanceId`, `subject`, `tenantId`, `shortCircuited`, and `aborted`.
- `StructuredLogger` automatically redacts sensitive field names (`authorization`, `x-api-key`, `password`, `secret`, `token`, `cookie`, `set-cookie`) to `"[REDACTED]"`.

### 3. Full Stack in Docker Compose (`backends`, `gateway-a`, `gateway-b`, `redis`, `prometheus`, `grafana`)
[`docker-compose.yml`](file:///d:/API-Infra/docker-compose.yml) builds one shared Node image from [`Dockerfile`](file:///d:/API-Infra/Dockerfile) and launches the entire platform in one command:
- **Backends** (`api-infra-backends`): All five lightweight backend services (`:4001`–`:4005`) bound to `SERVICES_HOST=0.0.0.0`
- **Redis** (`api-infra-redis`, port `6379`): Shared rate-limit, response cache, Single-Flight lock, and Pub/Sub store
- **Gateway A** (`api-infra-gateway-a`, port `8080`) & **Gateway B** (`api-infra-gateway-b`, port `8081`): Listening on `0.0.0.0`, wired to `redis://redis:6379` and `GATEWAY_BACKEND_HOST=backends`
- **Prometheus** (`prom/prometheus:v2.55.1`, port `9090`), scraping `gateway-a:8080` and `gateway-b:8081` every `5s` via [`monitoring/prometheus/prometheus.yml`](file:///d:/API-Infra/monitoring/prometheus/prometheus.yml)
- **Grafana OSS** (`grafana/grafana-oss:11.3.1`, port `3000`), auto-provisioning the Prometheus datasource ([`monitoring/grafana/provisioning/datasources/prometheus.yml`](file:///d:/API-Infra/monitoring/grafana/provisioning/datasources/prometheus.yml)) and **API Infrastructure - Gateway Observability** dashboard ([`monitoring/grafana/dashboards/api-gateway.json`](file:///d:/API-Infra/monitoring/grafana/dashboards/api-gateway.json))

```powershell
# Start the entire platform (backends, Gateway A & B, Redis, Prometheus, Grafana)
docker compose up --build -d
docker compose ps

# Stop everything cleanly
docker compose down
```

Access UIs locally:
- **Prometheus:** `http://127.0.0.1:9090` (Targets: `http://127.0.0.1:9090/targets`)
- **Grafana:** `http://127.0.0.1:3000` (default credentials `admin` / `admin`, configurable via `GRAFANA_ADMIN_USER` and `GRAFANA_ADMIN_PASSWORD`; dashboard: *API Infrastructure -> API Infrastructure - Gateway Observability*)
- **Gateway Metrics:** `http://127.0.0.1:8080/metrics` and `http://127.0.0.1:8081/metrics`

### 4. Performance Benchmarking ([`scripts/benchmark.ts`](file:///d:/API-Infra/scripts/benchmark.ts))
Run the reproducible TypeScript load benchmark with:
```bash
npm run benchmark
```
Methodology: runs in-process against an ephemeral `node:http` backend and `GatewayServer` instances using pooled HTTP keep-alive connections after a short warmup window. Measured baseline run (Windows local host, single Node process hosting client, gateways, and mock backend):

| Scenario | Requests | Concurrency | RPS | Avg (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Error % | Statuses | RSS (MB) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|
| 1. Direct Backend Baseline | 1500 | 20 | 8396.2 | 2.36 | 1.94 | 4.91 | 13.58 | 0% | 200:1500 | 126.3 |
| 2. Single Gateway (Uncached) | 1500 | 20 | 3067 | 6.48 | 5.86 | 11.55 | 23.06 | 0% | 200:1500 | 197.2 |
| 3. Two Gateways Round-Robin (Uncached) | 1500 | 20 | 3529.5 | 5.65 | 4.58 | 12.23 | 17.8 | 0% | 200:1500 | 253.6 |
| 4a. Cache MISS Workload | 400 | 10 | 3941.3 | 2.51 | 2.13 | 4.34 | 8.55 | 0% | 200:400 | 253.6 |
| 4b. Cache HIT Workload | 2000 | 20 | 3743.7 | 5.32 | 4.55 | 10.54 | 14.18 | 0% | 200:2000 | 255.3 |
| 5. High Concurrency (c=50) | 2000 | 50 | 3573.3 | 13.9 | 11.74 | 25.39 | 37.68 | 0% | 200:2000 | 290.4 |
| 6. Rate-Limited Traffic (cap=100, 50/s) | 500 | 20 | 5284.5 | 3.74 | 2.73 | 6.31 | 16.55 | 0% | 200:99, 429:401 | 290.6 |
| 7. Upstream Latency (20ms delay) | 200 | 20 | 436.4 | 45.71 | 45.47 | 54.74 | 55.05 | 0% | 200:200 | 291.0 |
| 8. Upstream Failure (503 + Retry/CB) | 150 | 10 | 4152.8 | 2.31 | 1.35 | 14.65 | 15.1 | 100% | 503:150 | 290.4 |

*(Note: because the mock backend, client generator, and gateway run inside the same Node process, direct vs cached throughput reflects shared event-loop contention rather than separate host machines; rate-limit rejection and open-circuit fast-fail visibly short-circuit at ~4.1k–5.3k RPS without hitting upstream.)*

---

## F. CS Fundamentals and System Design Mapping

| Concept | Where It Is Used | Why It Is Used |
|---|---|---|
| **HashMap (`Map` / `Set`)** | `StaticServiceRegistry`, `AgentPool`, `activeRequests` | $O(1)$ lookup for services, pooled agents, and active request tracking |
| **Deterministic Specificity Sorting** | `Router` (`compileRoute` / `compareRoutes`) | Guarantees `exact > :param > prefix > wildcard` regardless of config order |
| **Chain of Responsibility (Onion)** | `PipelineEngine` (`src/core/middleware.ts`) | Composable pre/post request hooks, short-circuiting, and error boundaries |
| **Dependency Injection / Strategy** | `UpstreamSelector`, `UpstreamTransport`, `Logger` | Decouples routing/proxy from future load balancers, circuit breakers, and sinks |
| **Non-Blocking Stream I/O & Backpressure** | `HttpProxyClient` (`ctx.req.pipe(proxyReq)`, `res.pipe(ctx.res)`) | Constant memory streaming across large payloads without buffering |
| **Connection Pooling (LIFO)** | `AgentPool` (`http.Agent` with `keepAlive: true`) | Eliminates repeated TCP handshakes and avoids ephemeral port exhaustion |
| **Cooperative Cancellation** | `RequestContext.abortController` + `timeoutMiddleware` | Immediately aborts upstream sockets when client disconnects or deadline expires |
| **Constant-Time Comparison** | `verifyJwt`, `verifyApiKey` (`timingSafeEqual` + SHA-256) | Prevents cryptographic timing side-channel leaks |
| **Atomic Config Swap** | `GatewayServer.reloadConfig()` | Validates candidate config before mutating live routing/registry state |

---

## G. Technology Stack

- **Runtime:** Node.js (`>=20.0.0`, verified on Node `v24.18.0`) using native `node:http`, `node:https`, `node:crypto`, `node:fs/promises`, `node:net`, `node:url`.
- **Language:** TypeScript (`5.7.2`, strict mode with `noUncheckedIndexedAccess`, `NodeNext` ESM).
- **Runtime Dependencies:** `redis` (`^6.4.0`, official Node.js Redis client for Section 4 distributed infrastructure) and `prom-client` (`^15.1.3`, Prometheus exposition metrics for Section 5 observability; Sections 1–3 gateway/proxy/security core remain dependency-free).
- **Observability Stack:** Prometheus (`prom/prometheus:v2.55.1`) and Grafana OSS (`grafana/grafana-oss:11.3.1`) via Docker Compose.
- **Dev & Test Tooling:** `tsx` (`^4.19.2`), `vitest` (`^2.1.8`), `@types/node` (`^22.10.2`).

---

## H. Complete Project Structure

```text
API-Infra/
├── .dockerignore                       # Excludes build/test/monitoring clutter from app image context
├── .env.example                        # Safe local environment variable template (copy to .env)
├── Dockerfile                          # Shared Node 22 image for backends, Gateway A, and Gateway B
├── docker-compose.yml                  # Single-command full stack: backends, gateway-a/b, Redis, Prometheus, Grafana
├── monitoring/
│   ├── prometheus/
│   │   └── prometheus.yml              # 5s scrape config for gateway-a:8080 & gateway-b:8081
│   └── grafana/
│       ├── provisioning/               # Auto-provisioned Prometheus datasource & dashboard provider
│       └── dashboards/
│           └── api-gateway.json        # Gateway Overview, Latency, Traffic, Cache/Redis & Multi-Instance panels
├── scripts/
│   └── benchmark.ts                    # Performance benchmark suite (`npm run benchmark`)
├── config/
│   └── routes.json                     # Default server, security, service, and route configuration
├── services/
│   ├── shared/
│   │   └── createServiceServer.ts      # Reusable lightweight node:http test service harness
│   ├── userService.ts                  # Port 4001: /users CRUD endpoints
│   ├── orderService.ts                 # Port 4002: /orders + /orders/slow + auth echo
│   ├── paymentService.ts               # Port 4003: /payments/charge, /fail (500), /slow
│   ├── inventoryService.ts             # Port 4004: /inventory/:sku, /reserve, /stream (chunked)
│   ├── notificationService.ts          # Port 4005: /notifications GET/POST
│   └── startAll.ts                     # Starts all 5 lightweight backend services
├── src/
│   ├── config/
│   │   ├── loader.ts                   # JSON loading, env overrides, fail-fast validation
│   │   └── types.ts                    # Config TypeScript interfaces
│   ├── core/
│   │   ├── context.ts                  # RequestContext, correlation IDs, disconnect AbortController
│   │   ├── errors.ts                   # GatewayError hierarchy (400..504)
│   │   ├── middleware.ts               # Onion PipelineEngine + double-next guard
│   │   ├── registry.ts                 # UpstreamSelector + StaticServiceRegistry
│   │   ├── router.ts                   # Exact/:param/prefix/wildcard Router + path rewriting
│   │   └── server.ts                   # GatewayServer lifecycle, reloadConfig(), shutdown draining
│   ├── middleware/
│   │   └── core.ts                     # Core pipeline middlewares (context, logger, error, route, auth, timeout, proxy)
│   ├── proxy/
│   │   ├── agentPool.ts                # Keep-alive HTTP/HTTPS connection pool
│   │   ├── headers.ts                  # Hop-by-hop stripping, forwarding & auth identity headers
│   │   └── httpProxy.ts                # Streaming HttpProxyClient + connect timeout + abort handling
│   ├── infra/
│   │   └── redis.ts                    # Shared RedisClientManager lifecycle, health PING & state ops
│   ├── observability/
│   │   └── metrics.ts                  # Per-gateway Prometheus Registry, HTTP/component metrics & gauges
│   ├── security/
│   │   └── auth.ts                     # HS256 JWT verifier, SHA-256 API key verifier, RBAC
│   ├── traffic/
│   │   ├── admissionController.ts        # Gateway-wide & per-service concurrent admission caps
│   │   ├── circuitBreaker.ts             # Per-instance CLOSED/OPEN/HALF_OPEN circuit breaker
│   │   ├── healthChecker.ts              # Active HTTP /health probing + failure/recovery thresholds
│   │   ├── loadBalancer.ts             # Round Robin, Least Connections, EWMA & CB integration
│   │   ├── responseCache.ts            # O(1) Map + doubly linked list LRU/TTL response cache & keys
│   │   ├── retry.ts                      # Replayability checks, retryable errors & jittered backoff
│   │   ├── singleFlight.ts             # Miss deduplication & bounded background SWR coordination
│   │   ├── tenantLimiter.ts            # Per-tenant in-flight concurrency tracking
│   │   └── tokenBucket.ts              # TokenBucketLimiter (ip / apiKey / route / tenant)
│   ├── utils/
│   │   └── logger.ts                   # Structured JSON logger
│   └── index.ts                        # CLI entry point + SIGINT/SIGTERM shutdown
└── tests/
    ├── unit/
    │   ├── admissionController.test.ts # Gateway & service admission limits and release guards
    │   ├── auth.test.ts                # JWT, API key, tenantId, and 401 vs 403 RBAC tests
    │   ├── circuitBreaker.test.ts      # CLOSED/OPEN/HALF_OPEN transitions, LB integration & clear()
    │   ├── config.test.ts              # Env overrides, validation, and dynamic registry tests
    │   ├── headers.test.ts             # Hop-by-hop stripping, Host, X-Forwarded-*, Via tests
    │   ├── healthChecker.test.ts       # Failure/recovery thresholds, timeouts, non-overlapping probes
    │   ├── loadBalancer.test.ts        # Round Robin, Least Connections, EWMA tie-breaking, active counts
    │   ├── metrics.test.ts             # Prometheus exposition, HTTP/component counters, clamping, isolation
    │   ├── pipeline.test.ts            # Onion ordering, short-circuit, error propagation, double-next
    │   ├── redis.test.ts               # Redis disabled mode, lifecycle, ops, TTL, PING & reconnect cap
    │   ├── responseCache.test.ts       # LRU/TTL eviction, byte bounds, eligibility, tenant/identity keys
    │   ├── retry.test.ts               # Replayability, retryable errors, backoff jitter & abort cancellation
    │   ├── router.test.ts              # Priority ranking, params, wildcards, 405, dynamic routes
    │   ├── singleFlight.test.ts        # Leader/follower coordination, abort/timeout, SWR refresh & shutdown
    │   ├── tenantLimiter.test.ts       # Per-tenant concurrency limits and safe non-negative release
    │   └── tokenBucket.test.ts         # Token refill, capacity cap, Retry-After, eviction, tenant keys
    └── integration/
        ├── testHarness.ts              # Ephemeral-port gateway + 5-service test harness
        ├── admissionControl.test.ts    # Live 503 gateway/service caps + cleanup across failures
        ├── circuitBreakerAndRetry.test.ts # Live circuit trip/recovery, retries, deadline & abort cleanup
        ├── distributed.test.ts         # Multi-instance Gateway A/B shared Redis RL, cache, SWR & outage handling
        ├── gateway.test.ts             # Health, CRUD methods across all 5 services, custom middleware
        ├── healthAndLatency.test.ts    # Active health failover/recovery + live EWMA tie-breaking
        ├── loadBalancer.test.ts        # Multi-instance RR/LC routing, 503 failover, failure count cleanup
        ├── multiTenant.test.ts         # Verified tenantId, tenant rate/concurrency limits, cleanup
        ├── observability.test.ts       # /metrics bypass, live metrics, JSON logging redaction, Prom/Grafana config alignment
        ├── rateLimit.test.ts           # Live 429 enforcement, RateLimit-*/Retry-After, backend bypass check
        ├── redis.test.ts               # Gateway startup/shutdown with Redis disabled, down & connected
        ├── responseCache.test.ts       # Live cache hits/misses, isolation, streaming capture, single-flight & SWR
        ├── security.test.ts            # Live 401/403/200 JWT & API key, param route, runtime reloadConfig
        ├── streaming.test.ts           # Chunked response, 1 MB streaming body, client abort propagation
        ├── failures.test.ts            # 404, 405, upstream 500, 504 timeout, 502 dead backend isolation
        └── concurrency.test.ts         # 150 concurrent mixed-service requests + socket reuse check
```

---

## I. Environment Configuration and Setup

### Prerequisites
- **Node.js** `>= 20.0.0`
- **npm**

### Installation & Build
```bash
npm install
npm run typecheck
npm run build
```

### Supported Environment Variables
| Variable | Purpose | Default (`config/routes.json`) |
|---|---|---|
| `GATEWAY_CONFIG` | Path to JSON config file | `config/routes.json` |
| `GATEWAY_HOST` | Bind host | `127.0.0.1` |
| `GATEWAY_PORT` | Bind port | `8080` |
| `GATEWAY_BACKEND_HOST` | Override service instance hostnames (e.g. `backends` in Docker) | *(unset)* |
| `SERVICES_HOST` | Bind host for `npm run dev:services` (`0.0.0.0` in Docker) | `127.0.0.1` |
| `GATEWAY_LOG_LEVEL` | `debug`, `info`, `warn`, `error`, `silent` | `info` |
| `GATEWAY_REQUEST_TIMEOUT_MS` | Global request deadline (ms) | `15000` |
| `GATEWAY_CONNECT_TIMEOUT_MS` | TCP connect deadline (ms) | `3000` |
| `GATEWAY_MAX_CONCURRENT_REQUESTS` | Gateway-wide concurrent request cap | `1000` (in `routes.json`) |
| `GATEWAY_JWT_SECRET` | HS256 verification secret | `dev-gateway-secret-change-in-production` |
| `GATEWAY_JWT_ISSUER` | Expected JWT `iss` claim | `api-infrastructure` |
| `GATEWAY_JWT_AUDIENCE` | Expected JWT `aud` claim | *(unset)* |
| `GATEWAY_API_KEYS` | JSON array or `key:subject:role1\|role2` CSV | Dev key `dev-service-key-1` |
| `GATEWAY_RATE_LIMIT_ENABLED` | Enable global Token Bucket rate limiting | `true` |
| `GATEWAY_RATE_LIMIT_CAPACITY` | Global bucket capacity (max tokens) | `60` |
| `GATEWAY_RATE_LIMIT_REFILL_RATE` | Global refill rate (tokens/sec) | `10` |
| `GATEWAY_RATE_LIMIT_STRATEGY` | `ip`, `apiKey`, `route`, or `tenant` | `ip` |
| `GATEWAY_RATE_LIMIT_BACKEND` | Rate-limit store: `local` or `redis` | `local` (`redis` in `.env.example`) |
| `GATEWAY_RATE_LIMIT_REDIS_TIMEOUT_MS` | Per-command Redis rate-limit timeout (ms) | `1000` |
| `GATEWAY_LOAD_BALANCING` | `round-robin` or `least-connections` | `round-robin` |
| `GATEWAY_EWMA_ALPHA` | EWMA latency smoothing factor `(0, 1]` | `0.3` |
| `GATEWAY_HEALTH_CHECK_ENABLED` | Enable active HTTP health checks | `true` (in `routes.json`) |
| `GATEWAY_HEALTH_CHECK_INTERVAL_MS` | Probe interval in milliseconds | `5000` |
| `GATEWAY_HEALTH_CHECK_TIMEOUT_MS` | Per-probe HTTP timeout in milliseconds | `1000` |
| `GATEWAY_CIRCUIT_BREAKER_ENABLED` | Enable per-instance circuit breaker | `true` (in `routes.json`) |
| `GATEWAY_CIRCUIT_BREAKER_FAILURE_THRESHOLD` | Consecutive failures to trip open | `5` (in `routes.json`) |
| `GATEWAY_CIRCUIT_BREAKER_COOLDOWN_MS` | Open-state cooldown before probe (ms) | `10000` (in `routes.json`) |
| `GATEWAY_CIRCUIT_BREAKER_HALF_OPEN_PROBES` | Max concurrent half-open probes | `1` (in `routes.json`) |
| `GATEWAY_RETRY_ENABLED` | Enable bounded upstream retries | `true` (in `routes.json`) |
| `GATEWAY_RETRY_MAX_RETRIES` | Max retry attempts after initial attempt | `2` (in `routes.json`) |
| `GATEWAY_RETRY_BASE_DELAY_MS` | Base exponential backoff delay (ms) | `50` (in `routes.json`) |
| `GATEWAY_RETRY_MAX_DELAY_MS` | Maximum capped backoff delay (ms) | `1000` (in `routes.json`) |
| `GATEWAY_CACHE_ENABLED` | Enable global response caching | `true` (in `routes.json`) |
| `GATEWAY_CACHE_BACKEND` | Cache store: `local` or `redis` | `local` (`redis` in `.env.example`) |
| `GATEWAY_CACHE_REDIS_TIMEOUT_MS` | Per-command Redis cache timeout (ms) | `1000` |
| `GATEWAY_CACHE_MAX_ENTRIES` | Maximum cached response entries (LRU cap) | `500` |
| `GATEWAY_CACHE_MAX_TOTAL_BYTES` | Maximum total cached body bytes | `10485760` (10 MiB) |
| `GATEWAY_CACHE_MAX_ENTRY_BYTES` | Maximum single response body bytes to cache | `262144` (256 KiB) |
| `GATEWAY_CACHE_DEFAULT_TTL_MS` | Default response TTL in milliseconds | `10000` (`5000` in `routes.json`) |
| `REDIS_ENABLED` | Enable gateway Redis connection | `false` (`true` in `.env.example`) |
| `REDIS_URL` | Redis connection URL (`redis://` or `rediss://`) | *(unset)* (`redis://localhost:6379` in `.env.example`) |
| `REDIS_CONNECT_TIMEOUT_MS` | Redis TCP connect timeout (ms) | `3000` |
| `REDIS_MAX_RECONNECT_ATTEMPTS` | Max bounded reconnect attempts (`0..100`) | `5` |
| `REDIS_RECONNECT_BASE_DELAY_MS` | Base reconnect backoff delay (ms) | `200` |
| `GATEWAY_COORDINATION_ENABLED` | Enable distributed Single-Flight lock coordination | `true` (when Redis cache enabled) |
| `GATEWAY_COORDINATION_LOCK_TTL_MS` | Distributed lock TTL (ms) | `10000` |
| `GATEWAY_COORDINATION_WAIT_TIMEOUT_MS` | Max follower wait time for distributed lock (ms) | `3000` |
| `GATEWAY_COORDINATION_RETRY_INTERVAL_MS` | Follower poll interval during lock wait (ms) | `25` |
| `GATEWAY_METRICS_ENABLED` | Enable Prometheus `/metrics` endpoint | `true` |
| `GATEWAY_METRICS_PATH` | Normalized internal metrics path | `/metrics` |
| `GRAFANA_ADMIN_USER` | Grafana container admin username | `admin` |
| `GRAFANA_ADMIN_PASSWORD` | Grafana container admin password | `admin` |

### Running Locally (Two Terminals)
1. Start the five lightweight backend services (`:4001`–`:4005`):
   ```bash
   npm run dev:services
   ```
2. Start the API Gateway (`http://127.0.0.1:8080`):
   ```bash
   npm run dev:gateway
   ```

### Example API Requests
```bash
# Gateway health + connection pool stats
curl http://127.0.0.1:8080/_gateway/health

# Public route -> User Service (:4001)
curl http://127.0.0.1:8080/api/users/101

# Protected route without credentials -> 401 Unauthorized
curl -i http://127.0.0.1:8080/api/orders

# Protected route using configured dev API Key -> Order Service (:4002)
curl -X POST http://127.0.0.1:8080/api/orders \
  -H "X-API-Key: dev-service-key-1" \
  -H "Content-Type: application/json" \
  -d "{\"userId\":\"101\",\"total\":75}"

# Protected route with RBAC role + scope -> Payment Service (:4003)
curl -X POST http://127.0.0.1:8080/api/payments/charge \
  -H "X-API-Key: dev-service-key-1" \
  -H "Content-Type: application/json" \
  -d "{\"orderId\":\"ord-1\",\"amount\":75}"
```

Example `429 Too Many Requests` response when a bucket is exhausted:
```http
HTTP/1.1 429 Too Many Requests
Content-Type: application/json; charset=utf-8
RateLimit-Limit: 10
RateLimit-Remaining: 0
Retry-After: 1
X-Request-Id: ...
X-Trace-Id: ...

{"error":{"code":"RATE_LIMIT_EXCEEDED","message":"Rate limit exceeded","statusCode":429,"requestId":"...","traceId":"..."}}
```

---

## J. Testing and Validation

### Commands
```bash
npm test                   # Run all unit and integration tests
npx vitest run tests/unit  # Run unit tests only
npx vitest run tests/integration  # Run real-HTTP integration tests only
```

### Verified Scenarios
- **Unit Tests (16 files, 69 tests):**
  - `metrics.test.ts`: Prometheus exposition output, HTTP/upstream/RL/LB/CB/retry/cache/Redis metrics, non-negative active-request gauge clamping, and multi-registry isolation.
  - `redis.test.ts`: Redis disabled mode, connect/disconnect lifecycle, `GET`/`SET`/`DELETE`/`EXISTS`/`EXPIRE`/`TTL`/`PING`/`EVAL`, connection failure cleanup, bounded reconnect strategy, and dedicated Pub/Sub reconnect/unsubscribe lifecycle.
  - `responseCache.test.ts`: Map + doubly linked list LRU access promotion & eviction, `maxEntries`, `maxTotalBytes`, `maxEntryBytes`, replacement byte accounting, TTL & SWR expiry, eligibility & tenant/identity/vary isolation, plus `RedisResponseCache` shared storage, SWR deadlines, invalidation & bypass behavior.
  - `singleFlight.test.ts`: Single-flight leader/follower coordination, isolated follower abort & timeout deadlines, SWR background refresh deduplication, shutdown cancellation, plus `DistributedLock` mutual exclusion, ownership Lua verification, and TTL expiration.
  - `circuitBreaker.test.ts`: `CLOSED`/`OPEN`/`HALF_OPEN` transitions, `halfOpenMaxProbes` concurrency limit, `4xx` exclusion, `LoadBalancer` integration, and `clear()`.
  - `retry.test.ts`: Bodyless allowlist replayability, retryable vs non-retryable error filtering, exponential backoff + full jitter bounds, and `AbortSignal` wakeup.
  - `admissionController.test.ts`: Gateway & per-service capacity limits, `503` rejection, zero double-release and non-negative clamping.
  - `healthChecker.test.ts`: Failure/recovery thresholds, probe timeout handling, non-overlapping check guard.
  - `tenantLimiter.test.ts`: Per-tenant concurrency enforcement, tenant isolation, non-negative release.
  - `loadBalancer.test.ts`: Round Robin wrap-around, unhealthy skip/recovery, list shrink safety, `503` on zero healthy, Least Connections + EWMA latency tie-breaking, clamp at `0`.
  - `tokenBucket.test.ts`: Token consumption, empty rejection, monotonic refill, capacity cap, `Retry-After` math, idle/LRU eviction, safe key derivation (`ip`, `apiKey`, `route`, `tenant`), plus `RedisTokenBucketLimiter` shared Lua consumption, concurrency safety & fail-closed errors.
  - `router.test.ts`: Exact > `:param` > prefix > `*` wildcard specificity, boundary safety, `405` allowed methods, runtime registration/unregistration, path rewriting.
  - `auth.test.ts`: HS256 JWT validation, `exp`/`iss`/`aud`, tampered signatures, SHA-256 API key validation + expiration, `tenantId` validation, `401` vs `403` RBAC separation.
  - `config.test.ts`: `GATEWAY_*` and `REDIS_*` env overrides (including distributed backends and `GATEWAY_COORDINATION_*`), validation (`rateLimit`, `loadBalancing`, `ewmaAlpha`, `healthCheck`, `tenants`, `circuitBreaker`, `retry`, `cache`, `redis`, `coordination`), instance health toggle, deregistration.
  - `headers.test.ts`: Standard + `Connection`-nominated hop-by-hop stripping, spoofed `X-Auth-*`/`X-Tenant-Id` removal, `Host` preservation, `X-Forwarded-*`, `Via`, correlation IDs.
  - `pipeline.test.ts`: Onion execution order, short-circuiting with outer unwinding, error propagation, double-`next()` guard.
- **Integration Tests (15 files, 49 tests):**
  - `observability.test.ts`: `/metrics` bypasses auth/rate-limiting/caching/backend, live recording across HTTP/LB/cache/RL/CB/retry/Redis errors, secret-free JSON logs with normalized `route`, and alignment with Prometheus/Grafana configs.
  - `distributed.test.ts`: Dual `GatewayServer` instances (A & B) sharing atomic Redis Token Bucket (concurrent burst, refill, tenant limits, `503` fail-closed outage), shared Redis Response Cache (A miss -> B hit, tenant isolation, SWR refresh, invalidation, `X-Cache: BYPASS` on Redis outage), distributed Single-Flight lock coordination & lock expiry recovery, Pub/Sub cache invalidation propagation, and loop-free authoritative config synchronization.
  - `redis.test.ts`: Gateway startup/shutdown with Redis disabled, unreachable Redis (`503` `/_gateway/health/redis` while `/_gateway/health` remains `200`), and connected Redis round-trip + graceful close.
  - `responseCache.test.ts`: Cache hit bypass of service admission/LB/EWMA/CB while honoring rate limits, tenant isolation & `Vary`, bypass on `private`/`Set-Cookie`/oversized/premature drop, chunked stream capture, concurrent single-flight + follower disconnect, SWR refresh, failed-refresh stale deadline, and `stop()` cleanup.
  - `circuitBreakerAndRetry.test.ts`: Live `5xx` circuit trip, sibling instance isolation, independence from `HealthChecker`, `HALF_OPEN` probe recovery, retry failover on `503` without extra tenant tokens, non-retry on `POST`/`4xx`, deadline expiry, client disconnect abort, and zero counter leaks.
  - `admissionControl.test.ts`: Live gateway & per-service `503` caps, `/_gateway/health` bypass, independent service isolation, Round Robin cursor integrity on `503`, `serviceAdmission` acquired after `routeStageMiddlewares` and held through streamed bodies, cleanup across `502`/`504`/disconnect.
  - `healthAndLatency.test.ts`: Active HTTP `/health` failover, automatic recovery, probe timeouts, clean probe stop on `GatewayServer.stop()`, live EWMA latency tracking and Least Connections fast-instance preference.
  - `multiTenant.test.ts`: Verified `tenantId` (spoofed header overwritten), independent per-tenant rate limits, per-tenant concurrency caps (`429`) without blocking other tenants, counter cleanup on `502`/`504`/disconnect.
  - `loadBalancer.test.ts`: Live Round Robin (`A->B->C`), unhealthy failover + `503`, concurrent Least Connections distribution, strategy switching via `reloadConfig()`, zero leaked counts across `502`/`504`/abort/stream errors.
  - `rateLimit.test.ts`: `RateLimit-Limit`/`RateLimit-Remaining` headers, `429` + `Retry-After`, backend call count verification on `429`, monotonic refill, independent per-API-Key and per-route buckets, disabled pass-through.
  - `gateway.test.ts`: `/_gateway/health`, `GET`/`POST`/`PUT`/`PATCH`/`DELETE` across all 5 services, custom middleware short-circuiting.
  - `security.test.ts`: Live `401`/`403`/`200` with JWT & API key, `X-Auth-Subject`/`X-Auth-Roles` propagation, spoofed public-route header stripping, verification that `401`/`403` never advance Round Robin or consume tenant/backend counters, parameterized `/api/users/:id`, invalid vs valid runtime `reloadConfig()`.
  - `streaming.test.ts`: Chunked streaming responses, 1 MB payload round-trip without truncation, client abort cancelling upstream request, premature mid-stream upstream drop releasing all capacity counters.
  - `failures.test.ts`: `404` route miss, `405` `Allow` header, upstream `500` passthrough, `504` timeout, `502` dead backend isolation while other routes stay healthy.
  - `concurrency.test.ts`: 150 concurrent mixed-service requests with unique correlation IDs and verified `AgentPool` keep-alive socket reuse.

### Known Limitations
- JWT verification supports `HS256` symmetric secrets; asymmetric `RS256`/JWKS support is not included yet.
- While rate limiting (`backend: "redis"`), response caching (`backend: "redis"`), distributed Single-Flight, cache invalidation, and config reload notifications coordinate via Redis, tenant concurrency counts, admission counters, circuit-breaker state, and active health-check states remain per gateway process.
- Configuration synchronization relies on instances reading from a shared authoritative config file/source (`configLoader`); a database-backed or external config control plane is intentionally omitted.
- Single-node Redis only (no Redis Cluster or Sentinel); if a gateway disconnects from Pub/Sub and misses an invalidation event, local entries expire cleanly via existing TTLs.
- Retries intentionally cover only bodyless `GET`/`HEAD`/`OPTIONS`/`PUT`/`DELETE` requests (`POST`/`PATCH` and requests with bodies are never buffered or retried) and provide bounded at-least-once recovery rather than exactly-once semantics.
- Response caching covers eligible completed `200` `GET` responses up to `maxEntryBytes` without RFC conditional `304`/`ETag` revalidation.

---

## K. Engineering Decisions and Trade-offs

| Decision | Chosen Approach | Alternative Considered | Rationale & Trade-off |
|---|---|---|---|
| **HTTP & Proxy Core** | Direct `node:http` / `node:https` + `http.Agent` | Express + `http-proxy` | Full visibility and control over hop-by-hop headers, socket pools, backpressure, and abort signals; slightly more low-level stream wiring (~140 lines). |
| **Middleware Model** | Onion async `(ctx, next) => Promise<void>` | Separate `pre` and `post` hook arrays | Single stage can wrap timing/logging/circuit-breaking in `try/finally` and short-circuit cleanly. |
| **Payload Handling** | Direct stream piping (`req -> proxyReq`, `proxyRes -> res`) + bounded tee for eligible `GET` | Full body buffering in memory | Flat memory usage for large payloads and chunked streaming; eligible cached `GET` `200` responses only buffer up to `maxEntryBytes` cleanly without breaking streaming. |
| **Auth Implementation** | Zero-dep `node:crypto` HS256 JWT + SHA-256 `timingSafeEqual` | `jsonwebtoken` + external middleware | Eliminates supply-chain bloat and teaches exact cryptographic verification mechanics; currently scoped to `HS256` and API keys. |
| **Routing Data Structure** | Pre-sorted compiled route list | Radix Trie | Clear, tiny (~120 lines), supports `:param`, `*`, `exact`, `prefix`, and instant runtime `replaceRoutes()`; linear in route count (fast up to hundreds of routes). |
| **Runtime Config Reload** | Atomic validate-then-swap `reloadConfig()` | Restart-only static config or premature DB | Enables zero-downtime config updates and version tracking without introducing PostgreSQL prematurely. |
