import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthIdentity } from '../security/auth.js';
import type { ResponseCaptureSink } from '../proxy/httpProxy.js';
import { BadRequestError } from './errors.js';
import type { UpstreamInstance } from './registry.js';
import type { MatchedRoute } from './router.js';

export interface RequestContext {
  requestId: string;
  traceId: string;
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly method: string;
  readonly url: URL;
  readonly clientIp: string;
  readonly abortController: AbortController;
  route?: MatchedRoute;
  upstream?: UpstreamInstance;
  upstreamPath?: string;
  upstreamStatusCode?: number;
  identity?: AuthIdentity;
  responseCapture?: ResponseCaptureSink;
  shortCircuited: boolean;
  readonly state: Map<string, unknown>;
  elapsedMs(): number;
}

export function createRequestContext(req: IncomingMessage, res: ServerResponse): RequestContext {
  const startNs = process.hrtime.bigint();
  const rawUrl = req.url ?? '/';
  const host = typeof req.headers.host === 'string' && req.headers.host ? req.headers.host : 'localhost';

  let url: URL;
  try {
    url = rawUrl.startsWith('http://') || rawUrl.startsWith('https://')
      ? new URL(rawUrl)
      : new URL(rawUrl, `http://${host}`);
  } catch (err) {
    throw new BadRequestError('Invalid request URL or Host header', { rawUrl }, err);
  }

  const abortController = new AbortController();
  const onDisconnect = () => {
    if (!res.writableFinished && !abortController.signal.aborted) {
      abortController.abort(new Error('Client connection closed prematurely'));
    }
  };
  req.on('aborted', onDisconnect);
  res.on('close', onDisconnect);

  const remote = req.socket?.remoteAddress ?? '127.0.0.1';
  return {
    requestId: sanitizeId(req.headers['x-request-id']) ?? randomUUID(),
    traceId: sanitizeId(req.headers['x-trace-id']) ?? randomUUID(),
    req,
    res,
    method: (req.method ?? 'GET').toUpperCase(),
    url,
    clientIp: remote.startsWith('::ffff:') ? remote.slice(7) : remote,
    abortController,
    shortCircuited: false,
    state: new Map<string, unknown>(),
    elapsedMs: () => Number(process.hrtime.bigint() - startNs) / 1_000_000,
  };
}

function sanitizeId(value: string | string[] | undefined): string | undefined {
  const raw = (Array.isArray(value) ? value[0] : value)?.trim();
  if (!raw || raw.length > 128 || /[\r\n\0]/.test(raw)) return undefined;
  return raw;
}
