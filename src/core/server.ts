import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { validateGatewayConfig, type GatewayConfigInput } from '../config/loader.js';
import type { GatewayConfig } from '../config/types.js';
import { createRequestContext } from '../core/context.js';
import { PipelineEngine, type MiddlewareInput } from '../core/middleware.js';
import { StaticServiceRegistry } from '../core/registry.js';
import { Router } from '../core/router.js';
import {
  authMiddleware,
  errorHandlerMiddleware,
  gatewayAdmissionMiddleware,
  proxyHandlerMiddleware,
  rateLimitMiddleware,
  requestContextMiddleware,
  requestLoggerMiddleware,
  responseCacheMiddleware,
  routeResolverMiddleware,
  tenantConcurrencyMiddleware,
  timeoutMiddleware,
} from '../middleware/core.js';
import { AgentPool } from '../proxy/agentPool.js';
import { HttpProxyClient, type UpstreamTransport } from '../proxy/httpProxy.js';
import { AdmissionController } from '../traffic/admissionController.js';
import { CircuitBreaker } from '../traffic/circuitBreaker.js';
import { HealthChecker } from '../traffic/healthChecker.js';
import { LoadBalancer } from '../traffic/loadBalancer.js';
import { RedisResponseCache, ResponseCache } from '../traffic/responseCache.js';
import { SingleFlightCoordinator } from '../traffic/singleFlight.js';
import { TenantConcurrencyLimiter } from '../traffic/tenantLimiter.js';
import { RedisTokenBucketLimiter, TokenBucketLimiter } from '../traffic/tokenBucket.js';
import { RedisClientManager } from '../infra/redis.js';
import { StructuredLogger, type Logger } from '../utils/logger.js';

export interface GatewayServerOptions {
  config: GatewayConfig;
  logger?: Logger;
  registry?: StaticServiceRegistry;
  circuitBreaker?: CircuitBreaker;
  loadBalancer?: LoadBalancer;
  healthChecker?: HealthChecker;
  agentPool?: AgentPool;
  transport?: UpstreamTransport;
  rateLimiter?: TokenBucketLimiter;
  redisRateLimiter?: RedisTokenBucketLimiter;
  tenantLimiter?: TenantConcurrencyLimiter;
  admissionController?: AdmissionController;
  responseCache?: ResponseCache;
  redisCache?: RedisResponseCache;
  singleFlight?: SingleFlightCoordinator;
  redis?: RedisClientManager;
  routeStageMiddlewares?: MiddlewareInput[];
}

export class GatewayServer {
  private activeConfig: GatewayConfig;
  readonly logger: Logger;
  readonly registry: StaticServiceRegistry;
  readonly circuitBreaker: CircuitBreaker;
  readonly loadBalancer: LoadBalancer;
  readonly healthChecker: HealthChecker;
  readonly router: Router;
  readonly agentPool: AgentPool;
  readonly transport: UpstreamTransport;
  readonly rateLimiter: TokenBucketLimiter;
  readonly redisRateLimiter: RedisTokenBucketLimiter;
  readonly tenantLimiter: TenantConcurrencyLimiter;
  readonly admissionController: AdmissionController;
  readonly responseCache: ResponseCache;
  readonly redisCache: RedisResponseCache;
  readonly singleFlight: SingleFlightCoordinator;
  readonly redis: RedisClientManager;
  readonly pipeline: PipelineEngine;

  private readonly server: http.Server;
  private readonly activeRequests = new Set<Promise<void>>();
  private running = false;
  private shuttingDown = false;

  constructor(options: GatewayServerOptions) {
    this.activeConfig = options.config;
    this.logger = options.logger ?? new StructuredLogger(this.activeConfig.server.logLevel, { component: 'api-gateway' });
    const getConfig = () => this.activeConfig;

    this.registry = options.registry ?? new StaticServiceRegistry(this.activeConfig.services);
    this.circuitBreaker = options.circuitBreaker ?? new CircuitBreaker((serviceName) =>
      this.registry.getService(serviceName)?.circuitBreaker ?? this.activeConfig.circuitBreaker
    );
    this.loadBalancer = options.loadBalancer ?? new LoadBalancer(
      this.registry,
      () => this.activeConfig.loadBalancing ?? 'round-robin',
      () => this.activeConfig.ewmaAlpha ?? 0.3,
      this.circuitBreaker
    );
    this.healthChecker = options.healthChecker ?? new HealthChecker(this.registry, () => this.activeConfig.healthCheck, this.logger);
    this.router = new Router(this.activeConfig.routes);
    this.agentPool = options.agentPool ?? new AgentPool();
    this.transport = options.transport ?? new HttpProxyClient(this.agentPool);
    this.rateLimiter = options.rateLimiter ?? new TokenBucketLimiter();
    this.tenantLimiter = options.tenantLimiter ?? new TenantConcurrencyLimiter();
    this.admissionController = options.admissionController ?? new AdmissionController();
    this.responseCache = options.responseCache ?? new ResponseCache(() => this.activeConfig.cache);
    this.singleFlight = options.singleFlight ?? new SingleFlightCoordinator();
    this.redis = options.redis ?? new RedisClientManager(() => this.activeConfig.redis, this.logger);
    this.redisRateLimiter = options.redisRateLimiter ?? new RedisTokenBucketLimiter(this.redis);
    this.redisCache = options.redisCache ?? new RedisResponseCache(this.redis, this.logger, () => this.activeConfig.cache);

    this.pipeline = new PipelineEngine()
      .use(requestContextMiddleware())
      .use(requestLoggerMiddleware(this.logger))
      .use(errorHandlerMiddleware(this.logger))
      .use({
        name: 'gatewayHealth',
        handle: async (ctx, next) => {
          if (ctx.method === 'GET' && ctx.url.pathname === '/_gateway/health') {
            ctx.res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            ctx.res.end(JSON.stringify({
              status: 'ok',
              service: 'api-gateway',
              configVersion: this.activeConfig.version ?? '1.0.0',
              uptimeSec: Number(process.uptime().toFixed(2)),
              pools: this.agentPool.getStats(),
              redis: this.redis.getStatus(),
            }));
            return;
          }
          if (ctx.method === 'GET' && ctx.url.pathname === '/_gateway/health/redis') {
            const redisHealth = await this.redis.checkHealth();
            const statusCode = !redisHealth.enabled || redisHealth.connected ? 200 : 503;
            ctx.res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
            ctx.res.end(JSON.stringify({
              service: 'api-gateway',
              gatewayStatus: 'ok',
              redis: redisHealth,
            }));
            return;
          }
          await next();
        },
      })
      .use(gatewayAdmissionMiddleware(getConfig, this.admissionController))
      .use(routeResolverMiddleware(this.router))
      .use(authMiddleware(getConfig))
      .use(rateLimitMiddleware(getConfig, this.rateLimiter, this.redisRateLimiter))
      .use(tenantConcurrencyMiddleware(getConfig, this.tenantLimiter))
      .use(responseCacheMiddleware({
        cache: this.responseCache,
        redisCache: this.redisCache,
        singleFlight: this.singleFlight,
        transport: this.transport,
        selector: this.loadBalancer,
        getConfig,
        admission: this.admissionController,
        circuitBreaker: this.circuitBreaker,
      }))
      .use(timeoutMiddleware(getConfig, this.loadBalancer));

    for (const custom of options.routeStageMiddlewares ?? []) this.pipeline.use(custom);
    this.pipeline.use(proxyHandlerMiddleware(this.transport, this.loadBalancer, getConfig, this.admissionController, this.circuitBreaker));

    this.server = http.createServer((req, res) => {
      const task = this.handleRequest(req, res);
      this.activeRequests.add(task);
      void task.finally(() => this.activeRequests.delete(task));
    });

    this.applyServerTimeouts(this.activeConfig);
    this.server.on('clientError', (err, socket) => {
      if (socket.destroyed) return;
      if ((err as NodeJS.ErrnoException).code === 'ECONNRESET') return void socket.destroy();
      socket.end(
        'HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n' +
          JSON.stringify({ error: { code: 'BAD_REQUEST', message: 'Malformed HTTP request', statusCode: 400 } })
      );
    });
  }

  get config(): GatewayConfig {
    return this.activeConfig;
  }

  /** Invalidates a cached entry across local and (when enabled) shared Redis cache storage. */
  async invalidateCache(cacheKey: string): Promise<boolean> {
    const localRemoved = this.responseCache.delete(cacheKey);
    const redisEnabled = this.activeConfig.cache?.backend === 'redis' || this.redis.getStatus().connected;
    if (!redisEnabled) return localRemoved;
    const redisRemoved = await this.redisCache.delete(cacheKey);
    return localRemoved || redisRemoved;
  }

  /** Atomically validates and swaps routes, services, and security settings at runtime. */
  reloadConfig(nextInput: GatewayConfigInput): GatewayConfig {
    const validated = validateGatewayConfig(nextInput);
    const prevRedis = JSON.stringify(this.activeConfig.redis ?? null);
    this.router.replaceRoutes(validated.routes);
    this.registry.replaceServices(validated.services);
    this.circuitBreaker.clear();
    this.responseCache.clear();
    this.loadBalancer.reset();
    this.activeConfig = validated;
    this.applyServerTimeouts(validated);
    if (this.running) {
      this.healthChecker.start();
      if (prevRedis !== JSON.stringify(validated.redis ?? null)) {
        void this.redis.disconnect().then(() => this.redis.connect());
      }
    }
    this.logger.info('Gateway configuration reloaded', {
      version: validated.version,
      routeCount: validated.routes.length,
      serviceCount: Object.keys(validated.services).length,
    });
    return validated;
  }

  async start(): Promise<{ host: string; port: number }> {
    await this.redis.connect();
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.activeConfig.server.port, this.activeConfig.server.host, () => {
        this.server.off('error', reject);
        const addr = this.server.address() as AddressInfo | null;
        const bound = { host: addr?.address ?? this.activeConfig.server.host, port: addr?.port ?? this.activeConfig.server.port };
        this.running = true;
        this.healthChecker.start();
        this.logger.info('API Gateway listening', { ...bound, version: this.activeConfig.version, routeCount: this.activeConfig.routes.length });
        resolve(bound);
      });
    });
  }

  async stop(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.running = false;
    this.healthChecker.stop();
    this.circuitBreaker.clear();
    this.logger.info('Shutting down API Gateway', { inFlightRequests: this.activeRequests.size });

    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    await this.singleFlight.shutdown(this.activeConfig.server.shutdownTimeoutMs);
    this.responseCache.clear();
    if (this.activeRequests.size > 0) {
      await Promise.race([
        Promise.allSettled(Array.from(this.activeRequests)),
        new Promise<void>((r) => setTimeout(r, this.activeConfig.server.shutdownTimeoutMs).unref?.()),
      ]);
    }
    await this.redis.disconnect();
    this.agentPool.destroyAll();
    this.server.closeIdleConnections?.();
    this.server.closeAllConnections?.();
    await closed;
  }

  private applyServerTimeouts(cfg: GatewayConfig): void {
    this.server.keepAliveTimeout = cfg.server.keepAliveTimeoutMs;
    this.server.headersTimeout = cfg.server.headersTimeoutMs;
    this.server.requestTimeout = cfg.server.requestTimeoutMs;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (this.shuttingDown) {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', Connection: 'close' });
      res.end(JSON.stringify({ error: { code: 'GATEWAY_SHUTTING_DOWN', message: 'Gateway is shutting down', statusCode: 503 } }));
      return;
    }

    try {
      await this.pipeline.execute(createRequestContext(req, res));
    } catch (err) {
      this.logger.error('Unhandled gateway request error', { err });
      if (!res.headersSent) {
        const statusCode = typeof err === 'object' && err !== null && 'statusCode' in err && typeof err.statusCode === 'number' ? err.statusCode : 400;
        res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { code: 'BAD_REQUEST', message: err instanceof Error ? err.message : 'Bad request', statusCode } }));
      } else if (!res.writableEnded) {
        res.destroy();
      }
    }
  }
}
