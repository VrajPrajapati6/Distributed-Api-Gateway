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

/** Matches the route, selects a healthy upstream instance, and releases active count on completion. */
export function routeResolverMiddleware(router: Router, selector: UpstreamSelector): Middleware {
  return {
    name: 'routeResolver',
    async handle(ctx, next) {
      const matched = router.match(ctx.method, ctx.url.pathname, ctx.url.search);
      ctx.route = matched;
      ctx.upstreamPath = matched.upstreamPath;
      const instance = selector.selectInstance(matched.config.service, ctx);
      ctx.upstream = instance;

      let released = false;
      try {
        await next();
      } finally {
        if (!released) {
          released = true;
          selector.releaseInstance?.(instance);
        }
      }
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

/** Applies Token Bucket rate limiting using route policy or global fallback before upstream forwarding. */
export function rateLimitMiddleware(getConfig: () => GatewayConfig, limiter: TokenBucketLimiter): Middleware {
  return {
    name: 'rateLimit',
    async handle(ctx, next) {
      const policy = ctx.route?.config.rateLimit ?? getConfig().rateLimit;
      if (!policy?.enabled) {
        await next();
        return;
      }

      const scopePrefix = ctx.route?.config.rateLimit ? `route:${ctx.route.config.id}` : 'global';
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
        });
      }

      await next();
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

/** Terminal middleware forwarding the request to the resolved upstream via UpstreamTransport. */
export function proxyHandlerMiddleware(
  transport: UpstreamTransport,
  selector: UpstreamSelector,
  getConfig: () => GatewayConfig
): Middleware {
  return {
    name: 'proxyHandler',
    async handle(ctx) {
      if (!ctx.route || !ctx.upstream || !ctx.upstreamPath) {
        throw new ServiceUnavailableError('No upstream target resolved for request');
      }
      const service = selector.getService(ctx.route.config.service);
      await transport.forward(ctx, {
        target: ctx.upstream,
        upstreamPath: ctx.upstreamPath,
        preserveHostHeader: ctx.route.config.preserveHostHeader ?? service?.preserveHostHeader ?? false,
        connectTimeoutMs: service?.connectTimeoutMs ?? getConfig().server.connectTimeoutMs,
        connectionPool: service?.connectionPool,
      });
    },
  };
}
