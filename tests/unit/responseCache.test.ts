import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import type { RequestContext } from '../../src/core/context.js';
import type { RouteCacheConfig } from '../../src/config/types.js';
import {
  buildCacheKey,
  isCacheableRequest,
  isCacheableResponse,
  ResponseCache,
} from '../../src/traffic/responseCache.js';

function makeContext(overrides?: Partial<RequestContext> & { cache?: RouteCacheConfig; headers?: Record<string, string> }): RequestContext {
  const headers = overrides?.headers ?? {};
  const cache = overrides?.cache ?? { enabled: true, scope: 'public', ttlMs: 1000 };
  return {
    requestId: 'req-1',
    traceId: 'trace-1',
    req: { headers } as unknown as IncomingMessage,
    res: {} as RequestContext['res'],
    method: overrides?.method ?? 'GET',
    url: new URL('http://localhost/api/items'),
    clientIp: '127.0.0.1',
    abortController: new AbortController(),
    route: overrides?.route ?? {
      config: { id: 'items', pathPrefix: '/api/items', service: 'svc', cache },
      params: {},
      upstreamPath: '/items',
    },
    upstreamPath: overrides?.upstreamPath ?? '/items',
    identity: overrides?.identity,
    shortCircited: false,
    state: new Map(),
    elapsedMs: () => 0,
  };
}

describe('ResponseCache (LRU + TTL + Byte Bounds)', () => {
  it('supports insert/lookup, LRU access updates, and maxEntries eviction', () => {
    let clock = 1000;
    const cache = new ResponseCache(() => ({ maxEntries: 2, maxTotalBytes: 100, maxEntryBytes: 50 }), () => clock);

    expect(cache.set('k1', { statusCode: 200, headers: {}, body: Buffer.from('aaaa'), ttlMs: 500 })).toBe(true);
    expect(cache.set('k2', { statusCode: 200, headers: {}, body: Buffer.from('bbbb'), ttlMs: 500 })).toBe(true);
    expect(cache.entryCount).toBe(2);
    expect(cache.currentBytes).toBe(8);

    // Touch k1 so k2 becomes least-recently used.
    expect(cache.get('k1').status).toBe('fresh');

    // Inserting k3 evicts k2 (LRU), keeping k1 and k3.
    expect(cache.set('k3', { statusCode: 200, headers: {}, body: Buffer.from('cc'), ttlMs: 500 })).toBe(true);
    expect(cache.get('k2').status).toBe('miss');
    expect(cache.get('k1').status).toBe('fresh');
    expect(cache.get('k3').status).toBe('fresh');
    expect(cache.currentBytes).toBe(6);
  });

  it('enforces maxTotalBytes, maxEntryBytes, replacement byte accounting, and TTL/SWR deadlines', () => {
    let clock = 0;
    const cache = new ResponseCache(() => ({ maxEntries: 10, maxTotalBytes: 10, maxEntryBytes: 6 }), () => clock);

    // Oversized individual body (> 6 bytes) is rejected without mutating cache.
    expect(cache.set('big', { statusCode: 200, headers: {}, body: Buffer.from('1234567'), ttlMs: 100 })).toBe(false);
    expect(cache.entryCount).toBe(0);

    // Total bytes limit (10): k1 (5B) + k2 (4B) = 9B; inserting k3 (4B) evicts k1 -> 8B.
    expect(cache.set('k1', { statusCode: 200, headers: {}, body: Buffer.from('12345'), ttlMs: 100, staleWhileRevalidateMs: 50 })).toBe(true);
    expect(cache.set('k2', { statusCode: 200, headers: {}, body: Buffer.from('abcd'), ttlMs: 100 })).toBe(true);
    expect(cache.set('k3', { statusCode: 200, headers: {}, body: Buffer.from('wxyz'), ttlMs: 100 })).toBe(true);
    expect(cache.get('k1').status).toBe('miss');
    expect(cache.currentBytes).toBe(8);

    // Replace existing key k2 cleanly (4B -> 2B)
    expect(cache.set('k2', { statusCode: 200, headers: {}, body: Buffer.from('xy'), ttlMs: 100, staleWhileRevalidateMs: 50 })).toBe(true);
    expect(cache.currentBytes).toBe(6);

    // Fresh (<100ms), Stale [100ms, 150ms), Expired (>=150ms evicts & reclaims bytes)
    clock = 100;
    expect(cache.get('k2').status).toBe('stale');
    expect(cache.get('k3').status).toBe('miss'); // SWR disabled -> expired at 100ms -> reclaimed!
    expect(cache.currentBytes).toBe(2);

    clock = 150;
    expect(cache.get('k2').status).toBe('miss');
    expect(cache.currentBytes).toBe(0);
    expect(cache.entryCount).toBe(0);
  });

  it('enforces request/response cache eligibility and tenant/identity isolation', () => {
    expect(isCacheableRequest(makeContext({ method: 'POST' }), undefined)).toBe(false);
    expect(isCacheableRequest(makeContext({ cache: { enabled: false } }), undefined)).toBe(false);
    expect(isCacheableRequest(makeContext({ headers: { 'content-length': '12' } }), undefined)).toBe(false);
    expect(isCacheableRequest(makeContext({ headers: { 'cache-control': 'no-store' } }), undefined)).toBe(false);
    expect(isCacheableRequest(makeContext({ headers: { 'cache-control': 'no-cache' } }), undefined)).toBe(false);
    expect(isCacheableRequest(makeContext(), { enabled: false })).toBe(false);
    expect(isCacheableRequest(makeContext(), { enabled: true })).toBe(true);

    // Scope isolation & rejection of unverified headers
    const tenantCfg: RouteCacheConfig = { enabled: true, scope: 'tenant' };
    expect(buildCacheKey(makeContext({ cache: tenantCfg, headers: { 'x-tenant-id': 'spoofed' } }), tenantCfg)).toBeNull();
    const tA = buildCacheKey(makeContext({ cache: tenantCfg, identity: { subject: 'u1', tenantId: 'tA', scheme: 'jwt', roles: [], scopes: [] } }), tenantCfg);
    const tB = buildCacheKey(makeContext({ cache: tenantCfg, identity: { subject: 'u1', tenantId: 'tB', scheme: 'jwt', roles: [], scopes: [] } }), tenantCfg);
    expect(tA).toBeTruthy();
    expect(tA).not.toBe(tB);

    const idCfg: RouteCacheConfig = { enabled: true, scope: 'identity', varyHeaders: ['accept-language'] };
    const u1 = buildCacheKey(makeContext({ cache: idCfg, headers: { 'accept-language': 'en' }, identity: { subject: 'u1', tenantId: 'tA', scheme: 'apiKey', roles: ['user'], scopes: [] } }), idCfg);
    const u2 = buildCacheKey(makeContext({ cache: idCfg, headers: { 'accept-language': 'en' }, identity: { subject: 'u2', tenantId: 'tA', scheme: 'apiKey', roles: ['user'], scopes: [] } }), idCfg);
    const u1Fr = buildCacheKey(makeContext({ cache: idCfg, headers: { 'accept-language': 'fr' }, identity: { subject: 'u1', tenantId: 'tA', scheme: 'apiKey', roles: ['user'], scopes: [] } }), idCfg);
    expect(u1).not.toBe(u2);
    expect(u1).not.toBe(u1Fr);

    // Response eligibility rules
    expect(isCacheableResponse(200, { 'content-type': 'application/json' })).toBe(true);
    expect(isCacheableResponse(304, {})).toBe(false);
    expect(isCacheableResponse(500, {})).toBe(false);
    expect(isCacheableResponse(200, { 'set-cookie': ['sid=abc'] })).toBe(false);
    expect(isCacheableResponse(200, { 'cache-control': 'private, max-age=60' })).toBe(false);
    expect(isCacheableResponse(200, { 'cache-control': 'no-store' })).toBe(false);
    expect(isCacheableResponse(200, { vary: '*' })).toBe(false);
    expect(isCacheableResponse(200, { vary: 'Accept-Encoding' }, ['accept-language'])).toBe(false);
    expect(isCacheableResponse(200, { vary: 'Accept-Language' }, ['accept-language'])).toBe(true);
  });
});
