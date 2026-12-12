import { randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import type { GatewayConfig, CacheConfig, RouteCacheConfig } from '../config/types.js';
import type { RequestContext } from '../core/context.js';
import {
  BadGatewayError,
  ClientAbortedError,
  GatewayError,
  GatewayTimeoutError,
  MethodNotAllowedError,
  ServiceUnavailableError,
  TooManyRequestsError,
  UnauthorizedError,
} from '../core/errors.js';
import type { Middleware } from '../core/middleware.js';
import type { UpstreamSelector } from '../core/registry.js';
import type { Router } from '../core/router.js';
import { buildDownstreamHeaders } from '../proxy/headers.js';
import type { ResponseCaptureSink, UpstreamTransport } from '../proxy/httpProxy.js';
import { authenticateRequest, authorizeIdentity } from '../security/auth.js';
import type { AdmissionController } from '../traffic/admissionController.js';
import type { CircuitBreaker } from '../traffic/circuitBreaker.js';
import {
  buildCacheKey,
  isCacheableRequest,
  isCacheableResponse,
  type CacheInsertInput,
  type CacheLookupResult,
  type CachedResponse,
  type RedisResponseCache,
  type ResponseCache,
} from '../traffic/responseCache.js';
import {
  computeBackoffDelayMs,
  isRequestRetryable,
  isRetryableError,
  RETRYABLE_UPSTREAM_STATUSES,
  RetryableUpstreamStatusError,
  waitForBackoff,
} from '../traffic/retry.js';
import type { GatewayMetrics, UpstreamErrorCategory } from '../observability/metrics.js';
import {
  sleepWithAbort,
  type DistributedLock,
  type SingleFlightCoordinator,
} from '../traffic/singleFlight.js';
import type { TenantConcurrencyLimiter } from '../traffic/tenantLimiter.js';
import {
  buildRateLimitKey,
  buildRedisRateLimitKey,
  type RateLimitDecision,
  type RedisTokenBucketLimiter,
  type TokenBucketLimiter,
} from '../traffic/tokenBucket.js';
import type { Logger } from '../utils/logger.js';

/** Sets correlation headers early so even short-circuited/error responses include them. */
export function requestContextMiddleware(): Middleware {
  return {
    name: 'requestContext',
    async handle(ctx, next) {
      if (!ctx.res.headersSent) {
        ctx.res.setHeader('X-Request-Id', ctx.requestId);
        ctx.res.setHeader('X-Trace-Id', ctx.traceId);
      }
      await next();
    },
  };
}

/** Outermost completion logger; runs around errorHandler to record final HTTP status and HTTP metrics. */
export function requestLoggerMiddleware(
  logger: Logger,
  metrics?: GatewayMetrics,
  getConfig?: () => GatewayConfig
): Middleware {
  return {
    name: 'requestLogger',
    async handle(ctx, next) {
      const cfg = getConfig?.();
      const metricsEnabled = cfg?.observability?.metricsEnabled !== false;
      const metricsPath = cfg?.observability?.metricsPath ?? '/metrics';
      const isMetricsEndpoint = Boolean(metrics && metricsEnabled && ctx.method === 'GET' && ctx.url.pathname === metricsPath);

      if (metrics && !isMetricsEndpoint) {
        metrics.incActiveRequests();
      }
      try {
        await next();
      } finally {
        const durationMs = ctx.elapsedMs();
        const route = ctx.route?.config.id ?? (ctx.state.get('internalRoute') as string | undefined) ?? 'unmatched';
        if (metrics && !isMetricsEndpoint) {
          metrics.decActiveRequests();
          metrics.recordHttpRequest(ctx.method, route, ctx.res.statusCode, durationMs);
        }
        const fields = {
          requestId: ctx.requestId,
          traceId: ctx.traceId,
          method: ctx.method,
          route,
          path: ctx.url.pathname,
          statusCode: ctx.res.statusCode,
          durationMs: Number(durationMs.toFixed(2)),
          service: ctx.upstream?.serviceName,
          instanceId: ctx.upstream?.id,
          subject: ctx.identity?.subject,
          tenantId: ctx.identity?.tenantId,
          shortCircuited: ctx.shortCircuited,
          aborted: ctx.abortController.signal.aborted,
        };
        if (ctx.res.statusCode >= 500) logger.error('Request failed', fields);
        else if (ctx.res.statusCode >= 400) logger.warn('Request client error', fields);
        else logger.info('Request completed', fields);
      }
    },
  };
}

/** Centralized error boundary converting GatewayErrors into consistent JSON payloads. */
export function errorHandlerMiddleware(logger: Logger): Middleware {
  return {
    name: 'errorHandler',
    async handle(ctx, next) {
      try {
        await next();
      } catch (err) {
        if (err instanceof ClientAbortedError) {
          logger.debug('Client aborted request', { requestId: ctx.requestId, path: ctx.url.pathname });
          if (!ctx.res.writableEnded && !ctx.res.destroyed) ctx.res.destroy();
          return;
        }

        const gwErr = err instanceof GatewayError ? err : undefined;
        const statusCode = gwErr?.statusCode ?? 500;
        const code = gwErr?.code ?? 'INTERNAL_GATEWAY_ERROR';
        const message = gwErr?.expose ? gwErr.message : 'Internal gateway error';

        logger.error('Gateway pipeline error', { requestId: ctx.requestId, statusCode, code, err });

        if (ctx.res.headersSent) {
          if (!ctx.res.writableEnded) ctx.res.destroy();
          return;
        }

        const headers: Record<string, string> = {
          'Content-Type': 'application/json; charset=utf-8',
          'X-Request-Id': ctx.requestId,
          'X-Trace-Id': ctx.traceId,
        };
        if (err instanceof MethodNotAllowedError && err.allowedMethods.length > 0) {
          headers.Allow = err.allowedMethods.join(', ');
        }
        if (err instanceof UnauthorizedError) {
          headers['WWW-Authenticate'] = 'Bearer, ApiKey';
        }
        if (err instanceof TooManyRequestsError) {
          headers['Retry-After'] = String(err.retryAfterSeconds);
        }

        ctx.res.writeHead(statusCode, headers);
        ctx.res.end(JSON.stringify({
          error: { code, message, statusCode, requestId: ctx.requestId, traceId: ctx.traceId },
        }));
      }
    },
  };
}

/** Enforces gateway-wide concurrent request capacity with guaranteed release. */
export function gatewayAdmissionMiddleware(
  getConfig: () => GatewayConfig,
  admission: AdmissionController
): Middleware {
  return {
    name: 'gatewayAdmission',
    async handle(_ctx, next) {
      const limit = getConfig().server.maxConcurrentRequests;
      if (limit === undefined) {
        await next();
        return;
      }

      if (!admission.tryAcquireGateway(limit)) {
        throw new ServiceUnavailableError('Gateway concurrent request capacity exceeded', {
          maxConcurrentRequests: limit,
        });
      }

      let released = false;
      try {
        await next();
      } finally {
        if (!released) {
          released = true;
          admission.releaseGateway();
        }
      }
    },
  };
}

/** Matches the route and populates `ctx.route` and `ctx.upstreamPath`. */
export function routeResolverMiddleware(router: Router): Middleware {
  return {
    name: 'routeResolver',
    async handle(ctx, next) {
      const matched = router.match(ctx.method, ctx.url.pathname, ctx.url.search);
      ctx.route = matched;
      ctx.upstreamPath = matched.upstreamPath;
      await next();
    },
  };
}

/** Authenticates (JWT/API Key) and authorizes (RBAC roles & scopes) when route auth is enabled. */
export function authMiddleware(getConfig: () => GatewayConfig): Middleware {
  return {
    name: 'auth',
    async handle(ctx, next) {
      const policy = ctx.route?.config.auth;
      if (policy?.required) {
        const identity = authenticateRequest(ctx.req.headers, policy, getConfig().security);
        authorizeIdentity(identity, policy);
        ctx.identity = identity;
      }
      await next();
    },
  };
}

/** Applies Token Bucket rate limiting (local or Redis-backed) before caching and forwarding. */
export function rateLimitMiddleware(
  getConfig: () => GatewayConfig,
  limiter: TokenBucketLimiter,
  redisLimiter?: RedisTokenBucketLimiter,
  metrics?: GatewayMetrics
): Middleware {
  return {
    name: 'rateLimit',
    async handle(ctx, next) {
      const cfg = getConfig();
      const routePolicy = ctx.route?.config.rateLimit;
      const tenantId = ctx.identity?.tenantId;
      const tenantPolicy = tenantId ? cfg.tenants?.[tenantId]?.rateLimit : undefined;
      const policy = routePolicy
        ? (routePolicy.enabled && routePolicy.strategy === 'tenant' && tenantPolicy ? tenantPolicy : routePolicy)
        : (tenantPolicy ?? cfg.rateLimit);

      if (!policy?.enabled) {
        await next();
        return;
      }

      const scopePrefix = routePolicy ? `route:${ctx.route!.config.id}` : 'global';
      const backend = policy.backend ?? cfg.rateLimit?.backend ?? 'local';

      let decision: RateLimitDecision;
      if (backend === 'redis') {
        if (!redisLimiter) {
          metrics?.recordRateLimitDecision(policy.strategy, backend, 'error');
          throw new ServiceUnavailableError('Distributed rate limiter is not configured');
        }
        const redisKey = buildRedisRateLimitKey(ctx, policy.strategy, scopePrefix);
        try {
          decision = await redisLimiter.consume(redisKey, policy, cfg.rateLimit?.redisTimeoutMs);
        } catch (err) {
          metrics?.recordRateLimitDecision(policy.strategy, backend, 'error');
          throw err;
        }
      } else {
        const key = buildRateLimitKey(ctx, policy.strategy, scopePrefix);
        decision = limiter.consume(key, policy);
      }

      if (!ctx.res.headersSent) {
        ctx.res.setHeader('RateLimit-Limit', String(decision.limit));
        ctx.res.setHeader('RateLimit-Remaining', String(decision.remaining));
      }

      if (!decision.allowed) {
        metrics?.recordRateLimitDecision(policy.strategy, backend, 'rejected');
        throw new TooManyRequestsError(decision.retryAfterSeconds, 'Rate limit exceeded', {
          strategy: policy.strategy,
          backend,
          routeId: ctx.route?.config.id,
          tenantId,
        });
      }

      metrics?.recordRateLimitDecision(policy.strategy, backend, 'allowed');
      await next();
    },
  };
}

/** Enforces per-tenant maximum concurrent in-flight requests with guaranteed release. */
export function tenantConcurrencyMiddleware(
  getConfig: () => GatewayConfig,
  limiter: TenantConcurrencyLimiter
): Middleware {
  return {
    name: 'tenantConcurrency',
    async handle(ctx, next) {
      const tenantId = ctx.identity?.tenantId;
      if (!tenantId) {
        await next();
        return;
      }

      const cfg = getConfig();
      const limit = cfg.tenants?.[tenantId]?.maxConcurrentRequests ?? cfg.defaultTenantMaxConcurrentRequests;
      if (limit === undefined) {
        await next();
        return;
      }

      if (!limiter.tryAcquire(tenantId, limit)) {
        throw new TooManyRequestsError(1, `Tenant "${tenantId}" exceeded concurrent request limit (${limit})`, {
          tenantId,
          maxConcurrentRequests: limit,
        });
      }

      let released = false;
      try {
        await next();
      } finally {
        if (!released) {
          released = true;
          limiter.release(tenantId);
        }
      }
    },
  };
}

/** Enforces per-service maximum concurrent upstream requests with guaranteed release. */
export function serviceAdmissionMiddleware(
  selector: UpstreamSelector,
  admission: AdmissionController
): Middleware {
  return {
    name: 'serviceAdmission',
    async handle(ctx, next) {
      const serviceName = ctx.route?.config.service;
      const limit = serviceName ? selector.getService(serviceName)?.maxConcurrentRequests : undefined;
      if (!serviceName || limit === undefined) {
        await next();
        return;
      }

      if (!admission.tryAcquireService(serviceName, limit)) {
        throw new ServiceUnavailableError(`Service "${serviceName}" concurrent request capacity exceeded`, {
          serviceName,
          maxConcurrentRequests: limit,
        });
      }

      let released = false;
      try {
        await next();
      } finally {
        if (!released) {
          released = true;
          admission.releaseService(serviceName);
        }
      }
    },
  };
}

/** Enforces per-route, per-service, or global deadlines via AbortController. */
export function timeoutMiddleware(getConfig: () => GatewayConfig, selector: UpstreamSelector): Middleware {
  return {
    name: 'timeout',
    async handle(ctx, next) {
      const serviceTimeout = ctx.route ? selector.getService(ctx.route.config.service)?.timeoutMs : undefined;
      const totalBudgetMs = ctx.route?.config.timeoutMs ?? serviceTimeout ?? getConfig().server.requestTimeoutMs;
      const remainingMs = totalBudgetMs - ctx.elapsedMs();
      if (remainingMs <= 0) {
        throw new GatewayTimeoutError(`Request exceeded ${totalBudgetMs}ms timeout`, { timeoutMs: totalBudgetMs });
      }
      const timeoutMs = Math.max(1, Math.ceil(remainingMs));
      const timer = setTimeout(() => {
        if (!ctx.abortController.signal.aborted) {
          ctx.abortController.abort(new GatewayTimeoutError(`Request exceeded ${totalBudgetMs}ms timeout`, { timeoutMs: totalBudgetMs }));
        }
      }, timeoutMs);
      timer.unref?.();

      try {
        await next();
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export interface UpstreamExecutionDeps {
  transport: UpstreamTransport;
  selector: UpstreamSelector;
  getConfig: () => GatewayConfig;
  admission?: AdmissionController;
  circuitBreaker?: CircuitBreaker;
  metrics?: GatewayMetrics;
}

export interface CacheStoreBackend {
  readonly maxTotalBytes: number;
  readonly maxEntryBytes: number;
  get(key: string): CacheLookupResult | Promise<CacheLookupResult>;
  set(key: string, input: CacheInsertInput): boolean | Promise<boolean>;
}

/** Coordinates local or Redis response caching, single-flight miss coalescing, and background SWR refreshes. */
export function responseCacheMiddleware(
  deps: UpstreamExecutionDeps & {
    cache: ResponseCache;
    redisCache?: RedisResponseCache;
    singleFlight: SingleFlightCoordinator;
    distributedLock?: DistributedLock;
    logger?: Logger;
  }
): Middleware {
  const { cache, redisCache, singleFlight, distributedLock, logger, getConfig, selector, metrics } = deps;

  return {
    name: 'responseCache',
    async handle(ctx, next) {
      const cfg = getConfig();
      const routeCfg = ctx.route?.config.cache;
      if (!ctx.route || !ctx.upstreamPath || !routeCfg || !isCacheableRequest(ctx, cfg.cache)) {
        await next();
        return;
      }

      const routeLabel = ctx.route.config.id;
      const cacheKey = buildCacheKey(ctx, routeCfg);
      if (!cacheKey) {
        await next();
        return;
      }

      const backend = routeCfg.backend ?? cfg.cache?.backend ?? 'local';
      const useRedis = backend === 'redis';
      const store: CacheStoreBackend | undefined = useRedis ? redisCache : cache;
      if (!store) {
        metrics?.recordCacheLookup(routeLabel, backend, 'bypass');
        if (!ctx.res.headersSent) ctx.res.setHeader('X-Cache', 'BYPASS');
        await next();
        return;
      }

      const initial = await store.get(cacheKey);
      if (initial.status === 'fresh') {
        metrics?.recordCacheLookup(routeLabel, backend, 'hit');
        writeCachedResponse(ctx, initial.entry, 'HIT');
        return;
      }

      if (initial.status === 'stale') {
        metrics?.recordCacheLookup(routeLabel, backend, 'stale');
        writeCachedResponse(ctx, initial.entry, 'STALE');
        scheduleBackgroundRefresh(ctx, deps, store, singleFlight, cacheKey, cfg.cache, routeCfg, useRedis);
        return;
      }

      if (initial.bypassCache) {
        metrics?.recordCacheLookup(routeLabel, backend, 'bypass');
        if (!ctx.res.headersSent) ctx.res.setHeader('X-Cache', 'BYPASS');
        await next();
        return;
      }

      const getRemainingTimeoutMs = () => {
        const serviceTimeout = selector.getService(ctx.route!.config.service)?.timeoutMs;
        const budgetMs = ctx.route!.config.timeoutMs ?? serviceTimeout ?? getConfig().server.requestTimeoutMs;
        return budgetMs - ctx.elapsedMs();
      };

      const runUpstreamMiss = async () => {
        metrics?.recordCacheLookup(routeLabel, backend, 'miss');
        ctx.responseCapture = createCaptureSink(store, cacheKey, cfg.cache, routeCfg);
        if (!ctx.res.headersSent) ctx.res.setHeader('X-Cache', 'MISS');
        try {
          await next();
        } finally {
          ctx.responseCapture = undefined;
        }
      };

      while (true) {
        if (ctx.abortController.signal.aborted) {
          throw toAbortError(ctx.abortController.signal.reason);
        }

        const flight = singleFlight.acquireOrWait(cacheKey, ctx.abortController.signal, getRemainingTimeoutMs);
        if (flight.isLeader) {
          try {
            const coordEnabled = useRedis && Boolean(distributedLock) && Boolean(cfg.redis?.enabled) && cfg.coordination?.enabled !== false;
            if (!coordEnabled) {
              await runUpstreamMiss();
            } else {
              await coordinateDistributedMiss({
                ctx,
                next,
                store,
                cacheKey,
                routeCfg,
                deps,
                useRedis,
                distributedLock: distributedLock!,
                getRemainingTimeoutMs,
                runUpstreamMiss,
                logger,
              });
            }
          } finally {
            flight.release();
          }
          return;
        }

        await flight.wait();
        const afterWait = await store.get(cacheKey);
        if (afterWait.status === 'fresh') {
          metrics?.recordCacheLookup(routeLabel, backend, 'hit');
          writeCachedResponse(ctx, afterWait.entry, 'HIT');
          return;
        }
        if (afterWait.status === 'stale') {
          metrics?.recordCacheLookup(routeLabel, backend, 'stale');
          writeCachedResponse(ctx, afterWait.entry, 'STALE');
          scheduleBackgroundRefresh(ctx, deps, store, singleFlight, cacheKey, cfg.cache, routeCfg, useRedis);
          return;
        }
        if (afterWait.bypassCache) {
          metrics?.recordCacheLookup(routeLabel, backend, 'bypass');
          if (!ctx.res.headersSent) ctx.res.setHeader('X-Cache', 'BYPASS');
          await next();
          return;
        }
      }
    },
  };
}

async function coordinateDistributedMiss(params: {
  ctx: RequestContext;
  next: () => Promise<void>;
  store: CacheStoreBackend;
  cacheKey: string;
  routeCfg: RouteCacheConfig;
  deps: UpstreamExecutionDeps & {
    cache: ResponseCache;
    redisCache?: RedisResponseCache;
    singleFlight: SingleFlightCoordinator;
    distributedLock?: DistributedLock;
    logger?: Logger;
  };
  useRedis: boolean;
  distributedLock: DistributedLock;
  getRemainingTimeoutMs: () => number;
  runUpstreamMiss: () => Promise<void>;
  logger?: Logger;
}): Promise<void> {
  const { ctx, next, store, cacheKey, routeCfg, deps, useRedis, distributedLock, getRemainingTimeoutMs, runUpstreamMiss, logger } = params;
  const routeLabel = ctx.route!.config.id;
  const backend = useRedis ? 'redis' : 'local';
  const cfg = deps.getConfig();
  const lockTtlMs = cfg.coordination?.lockTtlMs ?? 10_000;
  const waitTimeoutMs = cfg.coordination?.waitTimeoutMs ?? 3_000;
  const retryIntervalMs = cfg.coordination?.retryIntervalMs ?? 25;
  const waitDeadlineAt = performance.now() + waitTimeoutMs;

  while (true) {
    if (ctx.abortController.signal.aborted) {
      throw toAbortError(ctx.abortController.signal.reason);
    }
    const remainingRequestMs = getRemainingTimeoutMs();
    if (remainingRequestMs <= 0) {
      throw new GatewayTimeoutError('Request exceeded timeout during distributed cache coordination');
    }

    let token: string | null;
    try {
      token = await distributedLock.tryAcquire(cacheKey, lockTtlMs);
    } catch (err) {
      logger?.warn('Distributed cache lock unavailable, falling back to direct miss fetch', {
        error: err instanceof Error ? err.message : String(err),
      });
      await runUpstreamMiss();
      return;
    }

    if (token !== null) {
      try {
        const doubleCheck = await store.get(cacheKey);
        if (doubleCheck.status === 'fresh') {
          deps.metrics?.recordCacheLookup(routeLabel, backend, 'hit');
          writeCachedResponse(ctx, doubleCheck.entry, 'HIT');
          return;
        }
        if (doubleCheck.status === 'stale') {
          deps.metrics?.recordCacheLookup(routeLabel, backend, 'stale');
          writeCachedResponse(ctx, doubleCheck.entry, 'STALE');
          scheduleBackgroundRefresh(ctx, deps, store, deps.singleFlight, cacheKey, cfg.cache, routeCfg, useRedis);
          return;
        }
        if (doubleCheck.bypassCache) {
          deps.metrics?.recordCacheLookup(routeLabel, backend, 'bypass');
          if (!ctx.res.headersSent) ctx.res.setHeader('X-Cache', 'BYPASS');
          await next();
          return;
        }
        await runUpstreamMiss();
        return;
      } finally {
        await distributedLock.release(cacheKey, token);
      }
    }

    const remainingWaitMs = waitDeadlineAt - performance.now();
    if (remainingWaitMs <= 0) {
      await runUpstreamMiss();
      return;
    }

    const delayMs = Math.max(1, Math.min(retryIntervalMs, remainingWaitMs, remainingRequestMs));
    await sleepWithAbort(delayMs, ctx.abortController.signal);

    const afterWait = await store.get(cacheKey);
    if (afterWait.status === 'fresh') {
      deps.metrics?.recordCacheLookup(routeLabel, backend, 'hit');
      writeCachedResponse(ctx, afterWait.entry, 'HIT');
      return;
    }
    if (afterWait.status === 'stale') {
      deps.metrics?.recordCacheLookup(routeLabel, backend, 'stale');
      writeCachedResponse(ctx, afterWait.entry, 'STALE');
      scheduleBackgroundRefresh(ctx, deps, store, deps.singleFlight, cacheKey, cfg.cache, routeCfg, useRedis);
      return;
    }
    if (afterWait.bypassCache) {
      deps.metrics?.recordCacheLookup(routeLabel, backend, 'bypass');
      if (!ctx.res.headersSent) ctx.res.setHeader('X-Cache', 'BYPASS');
      await next();
      return;
    }
  }
}

/** Terminal middleware handling per-attempt service admission, LB selection, circuit breaking, and retries. */
export function proxyHandlerMiddleware(
  transport: UpstreamTransport,
  selector: UpstreamSelector,
  getConfig: () => GatewayConfig,
  admission?: AdmissionController,
  circuitBreaker?: CircuitBreaker,
  metrics?: GatewayMetrics
): Middleware {
  const deps: UpstreamExecutionDeps = { transport, selector, getConfig, admission, circuitBreaker, metrics };
  return {
    name: 'proxyHandler',
    async handle(ctx) {
      await executeUpstreamAttempts(ctx, deps);
    },
  };
}

/** Shared upstream execution path used for live requests and background SWR refreshes. */
export async function executeUpstreamAttempts(
  ctx: RequestContext,
  deps: UpstreamExecutionDeps,
  options?: { skipDownstreamResponse?: boolean }
): Promise<void> {
  if (!ctx.route || !ctx.upstreamPath) {
    throw new ServiceUnavailableError('No upstream route resolved for request');
  }

  const { transport, selector, getConfig, admission, circuitBreaker, metrics } = deps;
  const cfg = getConfig();
  const serviceName = ctx.route.config.service;
  const service = selector.getService(serviceName);
  const retryCfg = service?.retry ?? cfg.retry;
  const canRetry = Boolean(retryCfg?.enabled) && isRequestRetryable(ctx.req, ctx.method);
  const maxRetries = canRetry ? (retryCfg?.maxRetries ?? 2) : 0;
  const baseDelayMs = retryCfg?.baseDelayMs ?? 50;
  const maxDelayMs = retryCfg?.maxDelayMs ?? 1_000;
  const serviceLimit = service?.maxConcurrentRequests;
  const triedIds = new Set<string>();

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (ctx.abortController.signal.aborted) {
      throw toAbortError(ctx.abortController.signal.reason);
    }

    if (attempt > 0) {
      metrics?.recordRetryOutcome(serviceName, 'retry');
    }

    if (admission && serviceLimit !== undefined && !admission.tryAcquireService(serviceName, serviceLimit)) {
      if (attempt > 0) {
        metrics?.recordRetryOutcome(serviceName, 'exhausted');
      }
      throw new ServiceUnavailableError(`Service "${serviceName}" concurrent request capacity exceeded`, {
        serviceName,
        maxConcurrentRequests: serviceLimit,
      });
    }

    const hasRemainingRetries = attempt < maxRetries;
    let shouldBackoff = false;
    let serviceReleased = false;

    try {
      const instance = selector.selectInstance(serviceName, ctx, triedIds);
      ctx.upstream = instance;
      ctx.upstreamStatusCode = undefined;
      triedIds.add(instance.id);

      let instanceReleased = false;
      const startedAt = performance.now();
      try {
        await transport.forward(ctx, {
          target: instance,
          upstreamPath: ctx.upstreamPath,
          preserveHostHeader: ctx.route.config.preserveHostHeader ?? service?.preserveHostHeader ?? false,
          connectTimeoutMs: service?.connectTimeoutMs ?? cfg.server.connectTimeoutMs,
          connectionPool: service?.connectionPool,
          suppressStatuses: hasRemainingRetries ? RETRYABLE_UPSTREAM_STATUSES : undefined,
          capture: ctx.responseCapture,
          skipDownstreamResponse: options?.skipDownstreamResponse,
        });

        const upstreamDurationMs = performance.now() - startedAt;
        metrics?.recordUpstreamDuration(serviceName, instance.id, upstreamDurationMs);

        if ((ctx.upstreamStatusCode ?? 200) >= 500) {
          circuitBreaker?.recordFailure(instance);
          metrics?.recordUpstreamError(serviceName, instance.id, 'upstream_5xx');
          if (attempt > 0) {
            metrics?.recordRetryOutcome(serviceName, 'exhausted');
          }
        } else {
          circuitBreaker?.recordSuccess(instance);
          selector.recordLatency?.(instance, upstreamDurationMs);
          if (attempt > 0) {
            metrics?.recordRetryOutcome(serviceName, 'success');
          }
        }
        return;
      } catch (err) {
        metrics?.recordUpstreamDuration(serviceName, instance.id, performance.now() - startedAt);
        metrics?.recordUpstreamError(serviceName, instance.id, classifyUpstreamError(err));
        if (!(err instanceof ClientAbortedError)) {
          circuitBreaker?.recordFailure(instance);
        }
        const headersCommitted = !options?.skipDownstreamResponse && ctx.res.headersSent;
        if (!hasRemainingRetries || headersCommitted || ctx.abortController.signal.aborted || !isRetryableError(err)) {
          if (attempt > 0) {
            metrics?.recordRetryOutcome(serviceName, 'exhausted');
          }
          throw err;
        }
        shouldBackoff = true;
      } finally {
        if (!instanceReleased) {
          instanceReleased = true;
          selector.releaseInstance?.(instance, ctx);
        }
      }
    } finally {
      if (admission && serviceLimit !== undefined && !serviceReleased) {
        serviceReleased = true;
        admission.releaseService(serviceName);
      }
    }

    if (shouldBackoff) {
      await waitForBackoff(computeBackoffDelayMs(attempt, baseDelayMs, maxDelayMs), ctx.abortController.signal);
    }
  }
}

function createCaptureSink(
  store: CacheStoreBackend,
  cacheKey: string,
  globalCfg: CacheConfig | undefined,
  routeCfg: RouteCacheConfig
): ResponseCaptureSink {
  const maxBytes = Math.min(store.maxEntryBytes, routeCfg.maxEntryBytes ?? store.maxEntryBytes, store.maxTotalBytes);
  const ttlMs = routeCfg.ttlMs ?? globalCfg?.defaultTtlMs ?? 10_000;
  const staleWhileRevalidateMs = routeCfg.swrEnabled ? routeCfg.staleWhileRevalidateMs : undefined;

  return {
    maxBytes,
    shouldCapture: (statusCode, headers) => isCacheableResponse(statusCode, headers, routeCfg.varyHeaders),
    onComplete: (captured) => Promise.resolve(
      store.set(cacheKey, {
        statusCode: captured.statusCode,
        headers: captured.headers,
        body: captured.body,
        ttlMs,
        staleWhileRevalidateMs,
        maxEntryBytes: routeCfg.maxEntryBytes,
      })
    ).then(() => undefined),
  };
}

function scheduleBackgroundRefresh(
  ctx: RequestContext,
  deps: UpstreamExecutionDeps & { distributedLock?: DistributedLock },
  store: CacheStoreBackend,
  singleFlight: SingleFlightCoordinator,
  cacheKey: string,
  globalCfg: CacheConfig | undefined,
  routeCfg: RouteCacheConfig,
  useRedis = false
): void {
  const route = ctx.route!;
  const upstreamPath = ctx.upstreamPath!;
  const clonedHeaders: IncomingHttpHeaders = { ...ctx.req.headers };
  delete clonedHeaders['content-length'];
  delete clonedHeaders['transfer-encoding'];

  const snapshot = {
    method: 'GET',
    url: new URL(ctx.url.href),
    clientIp: ctx.clientIp,
    route,
    upstreamPath,
    identity: ctx.identity,
    traceId: ctx.traceId,
    headers: clonedHeaders,
  };

  singleFlight.triggerBackgroundRefresh(cacheKey, async (shutdownSignal) => {
    if (shutdownSignal.aborted) return;

    const bgAbort = new AbortController();
    const onShutdown = () => bgAbort.abort(shutdownSignal.reason);
    shutdownSignal.addEventListener('abort', onShutdown, { once: true });

    const cfg = deps.getConfig();
    const serviceTimeout = deps.selector.getService(route.config.service)?.timeoutMs;
    const timeoutMs = route.config.timeoutMs ?? serviceTimeout ?? cfg.server.requestTimeoutMs;
    const timer = setTimeout(() => {
      if (!bgAbort.signal.aborted) {
        bgAbort.abort(new GatewayTimeoutError(`Background refresh exceeded ${timeoutMs}ms timeout`, { timeoutMs }));
      }
    }, timeoutMs);
    timer.unref?.();

    const startNs = process.hrtime.bigint();
    const bgCtx: RequestContext = {
      requestId: randomUUID(),
      traceId: snapshot.traceId,
      req: { headers: snapshot.headers, readableEnded: true } as unknown as IncomingMessage,
      res: undefined as unknown as ServerResponse,
      method: snapshot.method,
      url: snapshot.url,
      clientIp: snapshot.clientIp,
      abortController: bgAbort,
      route: snapshot.route,
      upstreamPath: snapshot.upstreamPath,
      identity: snapshot.identity,
      responseCapture: createCaptureSink(store, cacheKey, globalCfg, routeCfg),
      shortCircuited: false,
      state: new Map<string, unknown>(),
      elapsedMs: () => Number(process.hrtime.bigint() - startNs) / 1_000_000,
    };

    let lockToken: string | null = null;
    const coordEnabled = useRedis && Boolean(deps.distributedLock) && Boolean(cfg.redis?.enabled) && cfg.coordination?.enabled !== false;
    if (coordEnabled) {
      const lockTtlMs = cfg.coordination?.lockTtlMs ?? 10_000;
      try {
        lockToken = await deps.distributedLock!.tryAcquire(cacheKey, lockTtlMs);
      } catch {
        clearTimeout(timer);
        shutdownSignal.removeEventListener('abort', onShutdown);
        return;
      }
      if (!lockToken) {
        clearTimeout(timer);
        shutdownSignal.removeEventListener('abort', onShutdown);
        return;
      }
    }

    try {
      if (coordEnabled) {
        const recheck = await store.get(cacheKey);
        if (recheck.status === 'fresh') return;
      }
      await executeUpstreamAttempts(bgCtx, deps, { skipDownstreamResponse: true });
    } finally {
      if (lockToken && deps.distributedLock) {
        await deps.distributedLock.release(cacheKey, lockToken);
      }
      clearTimeout(timer);
      shutdownSignal.removeEventListener('abort', onShutdown);
    }
  });
}

function writeCachedResponse(ctx: RequestContext, entry: CachedResponse, cacheStatus: 'HIT' | 'STALE'): void {
  if (ctx.res.headersSent || ctx.res.destroyed || ctx.res.writableEnded) return;
  const outHeaders = buildDownstreamHeaders(entry.headers, {
    requestId: ctx.requestId,
    traceId: ctx.traceId,
  });
  outHeaders['content-length'] = String(entry.body.byteLength);
  outHeaders['x-cache'] = cacheStatus;
  ctx.upstreamStatusCode = entry.statusCode;
  ctx.shortCircuited = true;
  ctx.res.writeHead(entry.statusCode, outHeaders);
  ctx.res.end(entry.body);
}

const toAbortError = (reason: unknown): Error =>
  reason instanceof GatewayTimeoutError || reason instanceof ClientAbortedError
    ? reason
    : new ClientAbortedError('Request aborted', reason);

function classifyUpstreamError(err: unknown): UpstreamErrorCategory {
  if (err instanceof RetryableUpstreamStatusError) return 'upstream_5xx';
  if (err instanceof GatewayTimeoutError) return 'timeout';
  if (err instanceof ClientAbortedError) return 'client_aborted';
  if (err instanceof BadGatewayError) {
    return err.message.toLowerCase().includes('stream') ? 'stream_error' : 'connection_error';
  }
  return 'other';
}
