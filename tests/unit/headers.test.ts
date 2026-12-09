import http from 'node:http';
import { describe, expect, it } from 'vitest';
import { createRequestContext } from '../../src/core/context.js';
import { buildDownstreamHeaders, buildUpstreamHeaders } from '../../src/proxy/headers.js';

describe('HTTP header normalization', () => {
  it('strips standard and Connection-nominated hop-by-hop headers and adds forwarding headers', () => {
    const req = new http.IncomingMessage({ remoteAddress: '::ffff:10.0.0.5' } as never);
    req.method = 'POST';
    req.url = '/api/users';
    req.headers = {
      host: 'gateway.example.com',
      connection: 'keep-alive, x-custom-hop',
      'keep-alive': 'timeout=5',
      'x-custom-hop': 'secret-hop-value',
      'transfer-encoding': 'chunked',
      'proxy-authorization': 'Basic abc',
      'content-type': 'application/json',
      'x-client-custom': 'keep-me',
    };
    const res = new http.ServerResponse(req);
    const ctx = createRequestContext(req, res);

    const upstreamHeaders = buildUpstreamHeaders(ctx, {
      targetHost: '127.0.0.1:4001',
      preserveHostHeader: false,
    });

    expect(upstreamHeaders.connection).toBeUndefined();
    expect(upstreamHeaders['keep-alive']).toBeUndefined();
    expect(upstreamHeaders['x-custom-hop']).toBeUndefined();
    expect(upstreamHeaders['transfer-encoding']).toBeUndefined();
    expect(upstreamHeaders['proxy-authorization']).toBeUndefined();

    expect(upstreamHeaders['content-type']).toBe('application/json');
    expect(upstreamHeaders['x-client-custom']).toBe('keep-me');
    expect(upstreamHeaders.host).toBe('127.0.0.1:4001');
    expect(upstreamHeaders['x-forwarded-host']).toBe('gateway.example.com');
    expect(upstreamHeaders['x-forwarded-for']).toBe('10.0.0.5');
    expect(upstreamHeaders['x-forwarded-proto']).toBe('http');
    expect(upstreamHeaders['x-request-id']).toBe(ctx.requestId);
    expect(upstreamHeaders['x-trace-id']).toBe(ctx.traceId);
    expect(upstreamHeaders.via).toBe('1.1 api-gateway');
  });

  it('preserves Host header when preserveHostHeader is enabled', () => {
    const req = new http.IncomingMessage({ remoteAddress: '127.0.0.1' } as never);
    req.method = 'GET';
    req.url = '/api/users';
    req.headers = { host: 'public.api.local' };
    const res = new http.ServerResponse(req);
    const ctx = createRequestContext(req, res);

    const upstreamHeaders = buildUpstreamHeaders(ctx, {
      targetHost: '127.0.0.1:4001',
      preserveHostHeader: true,
    });

    expect(upstreamHeaders.host).toBe('public.api.local');
  });

  it('strips hop-by-hop response headers and attaches correlation headers', () => {
    const downstream = buildDownstreamHeaders(
      {
        'content-type': 'application/json',
        connection: 'keep-alive, x-backend-hop',
        'keep-alive': 'timeout=60',
        'x-backend-hop': 'drop-me',
        'transfer-encoding': 'chunked',
        'x-backend-header': 'ok',
      },
      { requestId: 'req-123', traceId: 'trace-456' }
    );

    expect(downstream.connection).toBeUndefined();
    expect(downstream['keep-alive']).toBeUndefined();
    expect(downstream['x-backend-hop']).toBeUndefined();
    expect(downstream['transfer-encoding']).toBeUndefined();
    expect(downstream['x-backend-header']).toBe('ok');
    expect(downstream['x-request-id']).toBe('req-123');
    expect(downstream['x-trace-id']).toBe('trace-456');
    expect(downstream.via).toBe('1.1 api-gateway');
  });

  it('strips spoofed identity and tenant headers on unauthenticated or empty-role contexts', () => {
    const req = new http.IncomingMessage({ remoteAddress: '127.0.0.1' } as never);
    req.method = 'GET';
    req.url = '/api/users';
    req.headers = {
      host: 'localhost:8080',
      'x-auth-subject': 'spoofed-admin',
      'x-auth-scheme': 'jwt',
      'x-auth-roles': 'admin,superuser',
      'x-tenant-id': 'spoofed-tenant',
    };
    const ctx = createRequestContext(req, new http.ServerResponse(req));

    const publicHeaders = buildUpstreamHeaders(ctx, { targetHost: '127.0.0.1:4001', preserveHostHeader: false });
    expect(publicHeaders['x-auth-subject']).toBeUndefined();
    expect(publicHeaders['x-auth-scheme']).toBeUndefined();
    expect(publicHeaders['x-auth-roles']).toBeUndefined();
    expect(publicHeaders['x-tenant-id']).toBeUndefined();

    ctx.identity = { subject: 'real-user', scheme: 'jwt', roles: [], scopes: [] };
    const authHeaders = buildUpstreamHeaders(ctx, { targetHost: '127.0.0.1:4001', preserveHostHeader: false });
    expect(authHeaders['x-auth-subject']).toBe('real-user');
    expect(authHeaders['x-auth-roles']).toBeUndefined();
    expect(authHeaders['x-tenant-id']).toBeUndefined();
  });
});
