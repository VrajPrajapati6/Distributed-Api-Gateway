import type { GatewayConfig } from '../config/types.js';
import {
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
import type { UpstreamTransport } from '../proxy/httpProxy.js';
import { authenticateRequest, authorizeIdentity } from '../security/auth.js';
import type { AdmissionController } from '../traffic/admissionController.js';
import type { CircuitBreaker } from '../traffic/circuitBreaker.js';
import {
  computeBackoffDelayMs,
  isRequestRetryable,
  isRetryableError,
  RETRYABLE_UPSTREAM_STATUSES,
  waitForBackoff,
} from '../traffic/retry.js';
import type { TenantConcurrencyLimiter } from '../traffic/tenantLimiter.js';
import { buildRateLimitKey, type TokenBucketLimiter } from '../traffic/tokenBucket.js';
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

/** Outermost completion logger; runs around errorHandler to record final HTTP status. */
export function requestLoggerMiddleware(logger: Logger): Middleware {
  return {
    name: 'requestLogger',
    async handle(ctx, next) {
      try {
        await next();
      } finally {
        const fields = {
          requestId: ctx.requestId,
          traceId: ctx.traceId,
          method: ctx.method,
          path: ctx.url.pathname,
          statusCode: ctx.res.statusCode,
          durationMs: Number(ctx.elapsedMs().toFixed(2)),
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

/** Applies Token Bucket rate limiting using route, tenant, or global policy before forwarding. */
export function rateLimitMiddleware(getConfig: () => GatewayConfig, limiter: TokenBucketLimiter): Middleware {
  return {
    name: 'rateLimit',
    async handle(ctx, next) {
      const routePolicy = ctx.route?.config.rateLimit;
      const tenantId = ctx.identity?.tenantId;
      const tenantPolicy = tenantId ? getConfig().tenants?.[tenantId]?.rateLimit : undefined;
      const policy = routePolicy
        ? (routePolicy.enabled && routePolicy.strategy === 'tenant' && tenantPolicy ? tenantPolicy : routePolicy)
        : (tenantPolicy ?? getConfig().rateLimit);

      if (!policy?.enabled) {
        await next();
        return;
      }

      const scopePrefix = routePolicy ? `route:${ctx.route!.config.id}` : 'global';
      const key = buildRateLimitKey(ctx, policy.strategy, scopePrefix);
      const decision = limiter.consume(key, policy);

      if (!ctx.res.headersSent) {
        ctx.res.setHeader('RateLimit-Limit', String(decision.limit));
        ctx.res.setHeader('RateLimit-Remaining', String(decision.remaining));
      }

      if (!decision.allowed) {
        throw new TooManyRequestsError(decision.retryAfterSeconds, 'Rate limit exceeded', {
          strategy: policy.strategy,
          routeId: ctx.route?.config.id,
          tenantId,
        });
      }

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
      const timeoutMs = ctx.route?.config.timeoutMs ?? serviceTimeout ?? getConfig().server.requestTimeoutMs;
      const timer = setTimeout(() => {
        if (!ctx.abortController.signal.aborted) {
          ctx.abortController.abort(new GatewayTimeoutError(`Request exceeded ${timeoutMs}ms timeout`, { timeoutMs }));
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

/** Terminal middleware handling per-attempt service admission, LB selection, circuit breaking, and retries. */
export function proxyHandlerMiddleware(
  transport: UpstreamTransport,
  selector: UpstreamSelector,
  getConfig: () => GatewayConfig,
  admission?: AdmissionController,
  circuitBreaker?: CircuitBreaker
): Middleware {
  return {
    name: 'proxyHandler',
    async handle(ctx) {
      if (!ctx.route || !ctx.upstreamPath) {
        throw new ServiceUnavailableError('No upstream route resolved for request');
      }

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

        if (admission && serviceLimit !== undefined && !admission.tryAcquireService(serviceName, serviceLimit)) {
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
          try {
            const startedAt = performance.now();
            await transport.forward(ctx, {
              target: instance,
              upstreamPath: ctx.upstreamPath,
              preserveHostHeader: ctx.route.config.preserveHostHeader ?? service?.preserveHostHeader ?? false,
              connectTimeoutMs: service?.connectTimeoutMs ?? cfg.server.connectTimeoutMs,
              connectionPool: service?.connectionPool,
              suppressStatuses: hasRemainingRetries ? RETRYABLE_UPSTREAM_STATUSES : undefined,
            });

            if ((ctx.upstreamStatusCode ?? 200) >= 500) {
              circuitBreaker?.recordFailure(instance);
            } else {
              circuitBreaker?.recordSuccess(instance);
              selector.recordLatency?.(instance, performance.now() - startedAt);
            }
            return;
          } catch (err) {
            if (!(err instanceof ClientAbortedError)) {
              circuitBreaker?.recordFailure(instance);
            }
            if (!hasRemainingRetries || ctx.res.headersSent || ctx.abortController.signal.aborted || !isRetryableError(err)) {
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
    },
  };
}

const toAbortError = (reason: unknown): Error =>
  reason instanceof GatewayTimeoutError || reason instanceof ClientAbortedError
    ? reason
    : new ClientAbortedError('Request aborted', reason);
