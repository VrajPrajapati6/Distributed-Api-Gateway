import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface ServiceRequest {
  method: string;
  pathname: string;
  query: URLSearchParams;
  headers: http.IncomingHttpHeaders;
  req: http.IncomingMessage;
  res: http.ServerResponse;
  readBody(): Promise<Buffer>;
  readJson<T = unknown>(): Promise<T>;
}

export interface ServiceRoute {
  method: string;
  pattern: string | RegExp;
  handler: (request: ServiceRequest) => Promise<void> | void;
}

export interface RunningService {
  readonly name: string;
  readonly baseUrl: string;
  stop(): Promise<void>;
}

export function sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

/** Minimal node:http test service harness with keep-alive enabled for pool verification. */
export async function startLightweightService(opts: {
  name: string;
  port: number;
  host?: string;
  routes: ServiceRoute[];
}): Promise<RunningService> {
  const host = opts.host ?? process.env.SERVICES_HOST ?? '127.0.0.1';
  const server = http.createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? host}`);
    if (method === 'GET' && url.pathname === '/health') return sendJson(res, 200, { status: 'ok', service: opts.name });

    const requestObj: ServiceRequest = {
      method,
      pathname: url.pathname,
      query: url.searchParams,
      headers: req.headers,
      req,
      res,
      readBody: () => readBody(req),
      readJson: async <T = unknown>() => {
        const buf = await readBody(req);
        return (buf.length ? JSON.parse(buf.toString('utf-8')) : {}) as T;
      },
    };

    try {
      const route = opts.routes.find((r) =>
        (r.method === '*' || r.method === method) &&
        (typeof r.pattern === 'string' ? r.pattern === url.pathname : r.pattern.test(url.pathname))
      );
      if (route) await route.handler(requestObj);
      else sendJson(res, 404, { service: opts.name, error: 'NOT_FOUND', method, path: url.pathname });
    } catch (err) {
      if (!res.headersSent) sendJson(res, 500, { service: opts.name, error: 'BACKEND_ERROR', message: String(err) });
      else if (!res.writableEnded) res.destroy();
    }
  });

  server.keepAliveTimeout = 60_000;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, host, () => {
      server.off('error', reject);
      const addr = server.address() as AddressInfo;
      resolve({
        name: opts.name,
        baseUrl: `http://${addr.address}:${addr.port}`,
        stop: () => new Promise<void>((done) => {
          server.closeIdleConnections?.();
          server.closeAllConnections?.();
          server.close(() => done());
        }),
      });
    });
  });
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer | string) => chunks.push(typeof c === 'string' ? Buffer.from(c) : c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
