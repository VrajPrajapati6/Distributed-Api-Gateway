import http from 'node:http';
import https from 'node:https';
import type { ConnectionPoolConfig } from '../config/types.js';
import type { RequestContext } from '../core/context.js';
import { BadGatewayError, ClientAbortedError, GatewayTimeoutError } from '../core/errors.js';
import type { UpstreamInstance } from '../core/registry.js';
import { RetryableUpstreamStatusError } from '../traffic/retry.js';
import { AgentPool } from './agentPool.js';
import { buildDownstreamHeaders, buildUpstreamHeaders } from './headers.js';

export interface ResponseCaptureSink {
  maxBytes: number;
  shouldCapture(statusCode: number, headers: http.IncomingHttpHeaders): boolean;
  onComplete(captured: { statusCode: number; headers: http.IncomingHttpHeaders; body: Buffer }): void | Promise<void>;
}

export interface ForwardOptions {
  target: UpstreamInstance;
  upstreamPath: string;
  preserveHostHeader: boolean;
  connectTimeoutMs?: number;
  connectionPool?: ConnectionPoolConfig;
  viaLabel?: string;
  suppressStatuses?: ReadonlySet<number>;
  capture?: ResponseCaptureSink;
  skipDownstreamResponse?: boolean;
}

/** Extension seam for Phase 3 circuit breakers and retry decorators. */
export interface UpstreamTransport {
  forward(ctx: RequestContext, options: ForwardOptions): Promise<void>;
}

/** Streaming HTTP/1.1 reverse proxy with pooled sockets, connect timeouts, backpressure, and abort propagation. */
export class HttpProxyClient implements UpstreamTransport {
  constructor(private readonly agentPool: AgentPool) {}

  forward(ctx: RequestContext, opts: ForwardOptions): Promise<void> {
    const { signal } = ctx.abortController;
    if (signal.aborted) return Promise.reject(toAbortError(signal.reason));

    const targetUrl = opts.target.url;
    const isHttps = targetUrl.protocol === 'https:';
    const requestFn = isHttps ? https.request : http.request;
    const agent = this.agentPool.getAgent(`${opts.target.serviceName}:${targetUrl.host}`, targetUrl.protocol, opts.connectionPool);

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let upstreamRes: http.IncomingMessage | undefined;
      let connectTimer: ReturnType<typeof setTimeout> | undefined;
      let onCaptureComplete: (() => void | Promise<void>) | undefined;
      let onCaptureDiscard: (() => void) | undefined;

      const settle = (err?: Error) => {
        if (settled) return;
        settled = true;
        onCaptureDiscard?.();
        if (connectTimer) clearTimeout(connectTimer);
        signal.removeEventListener('abort', onAbort);
        if (!opts.skipDownstreamResponse) {
          ctx.req.off('error', onClientReqError);
          ctx.res.off('error', onClientResError);
          ctx.res.off('finish', onResFinish);
          ctx.res.off('close', onResClose);
          ctx.req.unpipe(proxyReq);
        }
        if (err) reject(err);
        else resolve();
      };

      const onResFinish = () => {
        void Promise.resolve(onCaptureComplete?.()).then(
          () => settle(),
          (err) => settle(err instanceof Error ? err : new Error(String(err)))
        );
      };
      const onResClose = () => {
        if (!ctx.res.writableFinished) {
          onCaptureDiscard?.();
          const err = new ClientAbortedError('Client closed connection before response finished');
          proxyReq.destroy(err);
          upstreamRes?.destroy(err);
          settle(err);
        }
      };

      const proxyReq = requestFn({
        protocol: targetUrl.protocol,
        hostname: targetUrl.hostname,
        port: targetUrl.port ? Number(targetUrl.port) : isHttps ? 443 : 80,
        method: ctx.method,
        path: opts.upstreamPath,
        headers: buildUpstreamHeaders(ctx, {
          targetHost: targetUrl.host,
          preserveHostHeader: opts.preserveHostHeader,
          viaLabel: opts.viaLabel,
        }),
        agent,
      });

      if (opts.connectTimeoutMs && opts.connectTimeoutMs > 0) {
        proxyReq.on('socket', (socket) => {
          if (!socket.connecting) return;
          connectTimer = setTimeout(() => {
            const err = new GatewayTimeoutError(
              `Connection to "${opts.target.serviceName}" timed out after ${opts.connectTimeoutMs}ms`,
              { service: opts.target.serviceName, connectTimeoutMs: opts.connectTimeoutMs }
            );
            proxyReq.destroy(err);
            settle(err);
          }, opts.connectTimeoutMs);
          connectTimer.unref?.();
          const clearConnect = () => { if (connectTimer) { clearTimeout(connectTimer); connectTimer = undefined; } };
          socket.once('connect', clearConnect);
          socket.once('close', clearConnect);
        });
      }

      const onAbort = () => {
        const err = toAbortError(signal.reason);
        proxyReq.destroy(err);
        upstreamRes?.destroy(err);
        if (!opts.skipDownstreamResponse && ctx.res.headersSent && !ctx.res.writableEnded) ctx.res.destroy();
        settle(err);
      };
      const onClientReqError = (err: Error) => {
        proxyReq.destroy(err);
        settle(new ClientAbortedError('Inbound request stream failed', err));
      };
      const onClientResError = (err: Error) => {
        proxyReq.destroy(err);
        upstreamRes?.destroy(err);
        settle(new ClientAbortedError('Outbound response stream failed', err));
      };

      signal.addEventListener('abort', onAbort, { once: true });
      if (!opts.skipDownstreamResponse) {
        ctx.req.on('error', onClientReqError);
        ctx.res.on('error', onClientResError);
      }

      proxyReq.on('error', (err: NodeJS.ErrnoException) => {
        if (err instanceof GatewayTimeoutError) return settle(err);
        if (signal.aborted) return settle(toAbortError(signal.reason));
        if (err.code === 'ETIMEDOUT' || err.code === 'ESOCKETTIMEDOUT') {
          return settle(new GatewayTimeoutError(`Upstream "${opts.target.serviceName}" socket timed out`, { service: opts.target.serviceName }, err));
        }
        if (!opts.skipDownstreamResponse && ctx.res.headersSent && !ctx.res.writableEnded) ctx.res.destroy(err);
        settle(new BadGatewayError(`Upstream "${opts.target.serviceName}" failed: ${err.message}`, { service: opts.target.serviceName, code: err.code }, err));
      });

      proxyReq.on('response', (res) => {
        upstreamRes = res;
        ctx.upstreamStatusCode = res.statusCode ?? 502;
        if (signal.aborted || (!opts.skipDownstreamResponse && ctx.res.destroyed)) {
          res.destroy();
          return settle(toAbortError(signal.reason));
        }

        if (opts.suppressStatuses?.has(ctx.upstreamStatusCode)) {
          res.resume();
          return settle(new RetryableUpstreamStatusError(ctx.upstreamStatusCode, opts.target.serviceName));
        }

        const capture = opts.capture;
        const shouldCapture = capture?.shouldCapture(ctx.upstreamStatusCode, res.headers) ?? false;
        const contentLen = Number(res.headers['content-length']);
        let chunks: Buffer[] | null = shouldCapture && (!Number.isFinite(contentLen) || contentLen <= capture!.maxBytes)
          ? []
          : null;
        let capturedBytes = 0;

        if (chunks !== null) {
          res.on('data', (chunk: Buffer | string) => {
            if (chunks === null) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            capturedBytes += buf.byteLength;
            if (capturedBytes > capture!.maxBytes) {
              chunks = null;
            } else {
              chunks.push(buf);
            }
          });
        }

        const publishCapturedIfComplete = (): void | Promise<void> => {
          const captured = chunks;
          chunks = null;
          if (captured !== null && res.complete && !signal.aborted) {
            return capture!.onComplete({
              statusCode: ctx.upstreamStatusCode ?? 200,
              headers: res.headers,
              body: Buffer.concat(captured, capturedBytes),
            });
          }
        };
        onCaptureComplete = publishCapturedIfComplete;
        onCaptureDiscard = () => { chunks = null; };

        res.on('error', (err) => {
          chunks = null;
          if (!opts.skipDownstreamResponse && !ctx.res.writableEnded) ctx.res.destroy(err);
          settle(new BadGatewayError(`Upstream response stream error from "${opts.target.serviceName}"`, { service: opts.target.serviceName }, err));
        });
        res.on('aborted', () => {
          chunks = null;
          if (!opts.skipDownstreamResponse && !ctx.res.writableEnded) ctx.res.destroy();
          settle(new BadGatewayError(`Upstream "${opts.target.serviceName}" aborted response mid-stream`, { service: opts.target.serviceName }));
        });
        res.once('close', () => {
          if (!res.complete) {
            chunks = null;
            if (!opts.skipDownstreamResponse && !ctx.res.writableEnded) ctx.res.destroy();
            settle(new BadGatewayError(`Upstream "${opts.target.serviceName}" closed response prematurely`, { service: opts.target.serviceName }));
          }
        });

        if (opts.skipDownstreamResponse) {
          res.once('end', () => {
            void Promise.resolve(publishCapturedIfComplete()).then(
              () => settle(),
              (err) => settle(err instanceof Error ? err : new Error(String(err)))
            );
          });
          if (chunks === null) res.resume();
          return;
        }

        try {
          ctx.res.writeHead(ctx.upstreamStatusCode, res.statusMessage, buildDownstreamHeaders(res.headers, {
            requestId: ctx.requestId,
            traceId: ctx.traceId,
            viaLabel: opts.viaLabel,
          }));
        } catch (err) {
          chunks = null;
          res.destroy();
          return settle(new BadGatewayError('Failed to write upstream response headers', { service: opts.target.serviceName }, err));
        }

        ctx.res.once('finish', onResFinish);
        ctx.res.once('close', onResClose);
        res.pipe(ctx.res);
      });

      if (opts.skipDownstreamResponse || ctx.req.readableEnded) {
        proxyReq.end();
      } else {
        ctx.req.pipe(proxyReq);
      }
    });
  }
}

const toAbortError = (reason: unknown): Error =>
  reason instanceof GatewayTimeoutError || reason instanceof ClientAbortedError
    ? reason
    : new ClientAbortedError('Request aborted', reason);
