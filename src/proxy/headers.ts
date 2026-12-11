import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';
import type { RequestContext } from '../core/context.js';

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailers', 'transfer-encoding', 'upgrade',
]);

export function copyEndToEndHeaders(source: IncomingHttpHeaders): OutgoingHttpHeaders {
  const blocked = new Set(HOP_BY_HOP);
  const conn = source.connection;
  for (const entry of Array.isArray(conn) ? conn : conn ? [conn] : []) {
    for (const token of entry.split(',')) {
      const name = token.trim().toLowerCase();
      if (name) blocked.add(name);
    }
  }

  const out: OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(source)) {
    const lower = key.toLowerCase();
    if (value !== undefined && !blocked.has(lower)) out[lower] = value;
  }
  return out;
}

function appendHeader(existing: string | string[] | undefined, value: string): string {
  const prev = Array.isArray(existing) ? existing.join(', ') : existing;
  return prev ? `${prev}, ${value}` : value;
}

export function buildUpstreamHeaders(
  ctx: RequestContext,
  opts: { targetHost: string; preserveHostHeader: boolean; viaLabel?: string }
): OutgoingHttpHeaders {
  const headers = copyEndToEndHeaders(ctx.req.headers);
  const incoming = ctx.req.headers;

  headers.host = opts.preserveHostHeader && incoming.host ? incoming.host : opts.targetHost;
  headers['x-forwarded-for'] = appendHeader(incoming['x-forwarded-for'], ctx.clientIp);
  if (!incoming['x-forwarded-host'] && incoming.host) headers['x-forwarded-host'] = incoming.host;
  if (!incoming['x-forwarded-proto']) {
    headers['x-forwarded-proto'] = (ctx.req.socket as { encrypted?: boolean } | undefined)?.encrypted ? 'https' : 'http';
  }
  headers['x-request-id'] = ctx.requestId;
  headers['x-trace-id'] = ctx.traceId;
  headers.via = appendHeader(incoming.via, `1.1 ${opts.viaLabel ?? 'api-gateway'}`);

  // Strip untrusted identity/credential headers and forward only gateway-verified metadata.
  delete headers['x-tenant-id'];
  delete headers['x-auth-subject'];
  delete headers['x-auth-scheme'];
  delete headers['x-auth-roles'];
  if (ctx.identity) {
    delete headers['x-api-key'];
    headers['x-auth-subject'] = ctx.identity.subject;
    headers['x-auth-scheme'] = ctx.identity.scheme;
    if (ctx.identity.tenantId) headers['x-tenant-id'] = ctx.identity.tenantId;
    if (ctx.identity.roles.length > 0) headers['x-auth-roles'] = ctx.identity.roles.join(',');
  }
  return headers;
}

export function buildDownstreamHeaders(
  upstreamHeaders: IncomingHttpHeaders,
  opts: { requestId: string; traceId: string; viaLabel?: string }
): OutgoingHttpHeaders {
  const headers = copyEndToEndHeaders(upstreamHeaders);
  headers['x-request-id'] = opts.requestId;
  headers['x-trace-id'] = opts.traceId;
  headers.via = appendHeader(upstreamHeaders.via, `1.1 ${opts.viaLabel ?? 'api-gateway'}`);
  return headers;
}
