import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { GatewayConfig } from '../config/types.js';
import { createRequestContext } from '../core/context.js';
import { PipelineEngine, type MiddlewareInput } from '../core/middleware.js';
import { StaticServiceRegistry } from '../core/registry.js';
import { Router } from '../core/router.js';
import {
  errorHandlerMiddleware,
  proxyHandlerMiddleware,
  requestContextMiddleware,
  requestLoggerMiddleware,
  routeResolverMiddleware,
  timeoutMiddleware,
} from '../middleware/core.js';
import { AgentPool } from '../proxy/agentPool.js';
import { HttpProxyClient, type UpstreamTransport } from '../proxy/httpProxy.js';
import { StructuredLogger, type Logger } from '../utils/logger.js';

export interface GatewayServerOptions {
  config: GatewayConfig;
  logger?: Logger;
  registry?: StaticServiceRegistry;
  agentPool?: AgentPool;
  transport?: UpstreamTransport;
  routeStageMiddlewares?: MiddlewareInput[];
}

export class GatewayServer {
  readonly config: GatewayConfig;
  readonly logger: Logger;
  readonly registry: StaticServiceRegistry;
  readonly router: Router;
  readonly agentPool: AgentPool;
  readonly transport: UpstreamTransport;
  readonly pipeline: PipelineEngine;

  private readonly server: http.Server;
  private readonly activeRequests = new Set<Promise<void>>();
  private shuttingDown = false;

  constructor(options: GatewayServerOptions) {
    this.config = options.config;
    this.logger = options.logger ?? new StructuredLogger(this.config.server.logLevel, { component: 'api-gateway' });
    this.registry = options.registry ?? new StaticServiceRegistry(this.config.services);
    this.router = new Router(this.config.routes);
    this.agentPool = options.agentPool ?? new AgentPool();
    this.transport = options.transport ?? new HttpProxyClient(this.agentPool);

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
              uptimeSec: Number(process.uptime().toFixed(2)),
              pools: this.agentPool.getStats(),
            }));
            return;
          }
          await next();
        },
      })
      .use(routeResolverMiddleware(this.router, this.registry))
      .use(timeoutMiddleware(this.config.server.requestTimeoutMs, this.registry));

    for (const custom of options.routeStageMiddlewares ?? []) this.pipeline.use(custom);
    this.pipeline.use(proxyHandlerMiddleware(this.transport, this.registry));

    this.server = http.createServer((req, res) => {
      const task = this.handleRequest(req, res);
      this.activeRequests.add(task);
      void task.finally(() => this.activeRequests.delete(task));
    });

    this.server.keepAliveTimeout = this.config.server.keepAliveTimeoutMs;
    this.server.headersTimeout = this.config.server.headersTimeoutMs;
    this.server.requestTimeout = this.config.server.requestTimeoutMs;
    this.server.on('clientError', (err, socket) => {
      if (socket.destroyed) return;
      if ((err as NodeJS.ErrnoException).code === 'ECONNRESET') return void socket.destroy();
      socket.end(
        'HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n' +
          JSON.stringify({ error: { code: 'BAD_REQUEST', message: 'Malformed HTTP request', statusCode: 400 } })
      );
    });
  }

  start(): Promise<{ host: string; port: number }> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.config.server.port, this.config.server.host, () => {
        this.server.off('error', reject);
        const addr = this.server.address() as AddressInfo | null;
        const bound = { host: addr?.address ?? this.config.server.host, port: addr?.port ?? this.config.server.port };
        this.logger.info('API Gateway listening', { ...bound, routeCount: this.config.routes.length });
        resolve(bound);
      });
    });
  }

  async stop(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.logger.info('Shutting down API Gateway', { inFlightRequests: this.activeRequests.size });

    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    if (this.activeRequests.size > 0) {
      await Promise.race([
        Promise.allSettled(Array.from(this.activeRequests)),
        new Promise<void>((r) => setTimeout(r, this.config.server.shutdownTimeoutMs).unref?.()),
      ]);
    }
    this.agentPool.destroyAll();
    this.server.closeIdleConnections?.();
    this.server.closeAllConnections?.();
    await closed;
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
