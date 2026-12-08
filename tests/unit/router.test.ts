import { describe, expect, it } from 'vitest';
import { MethodNotAllowedError, RouteNotFoundError } from '../../src/core/errors.js';
import { Router, rewritePath } from '../../src/core/router.js';

describe('Router', () => {
  const router = new Router([
    { id: 'users-general', pathPrefix: '/api/users', service: 'user-service', stripPrefix: '/api' },
    { id: 'users-exact-health', pathPrefix: '/api/users/health', exact: true, methods: ['GET'], service: 'user-service', stripPrefix: '/api/users' },
    { id: 'user-by-id', pathPrefix: '/api/users/:id', methods: ['GET'], service: 'user-service', stripPrefix: '/api' },
    { id: 'files-wildcard', pathPrefix: '/api/files/*', service: 'inventory-service', stripPrefix: '/api' },
    { id: 'orders-read-only', pathPrefix: '/api/orders', methods: ['GET'], service: 'order-service', stripPrefix: '/api' },
  ]);

  it('ranks exact > param > prefix > wildcard deterministically', () => {
    const exactMatch = router.match('GET', '/api/users/health');
    expect(exactMatch.config.id).toBe('users-exact-health');
    expect(exactMatch.upstreamPath).toBe('/health');

    const paramMatch = router.match('GET', '/api/users/101', '?include=roles');
    expect(paramMatch.config.id).toBe('user-by-id');
    expect(paramMatch.params).toEqual({ id: '101' });
    expect(paramMatch.upstreamPath).toBe('/users/101?include=roles');

    const prefixFallback = router.match('POST', '/api/users');
    expect(prefixFallback.config.id).toBe('users-general');

    const wildcardMatch = router.match('GET', '/api/files/2026/invoice.pdf');
    expect(wildcardMatch.config.id).toBe('files-wildcard');
    expect(wildcardMatch.upstreamPath).toBe('/files/2026/invoice.pdf');
  });

  it('enforces path segment boundaries so /api/users does not match /api/users-admin', () => {
    expect(() => router.match('GET', '/api/users-admin')).toThrow(RouteNotFoundError);
  });

  it('throws MethodNotAllowedError with allowed methods when path matches but method does not', () => {
    try {
      router.match('POST', '/api/orders');
      expect.fail('Expected MethodNotAllowedError');
    } catch (err) {
      expect(err).toBeInstanceOf(MethodNotAllowedError);
      expect((err as MethodNotAllowedError).allowedMethods).toEqual(['GET']);
    }
  });

  it('supports dynamic route registration and unregistration', () => {
    const dynamic = new Router([]);
    dynamic.registerRoute({ id: 'dyn', pathPrefix: '/api/items/:sku', service: 'inventory-service', stripPrefix: '/api' });
    expect(dynamic.match('GET', '/api/items/sku-1').params).toEqual({ sku: 'sku-1' });
    expect(dynamic.unregisterRoute('dyn')).toBe(true);
    expect(() => dynamic.match('GET', '/api/items/sku-1')).toThrow(RouteNotFoundError);
  });

  it('rewrites paths cleanly with stripPrefix and rewritePrefix', () => {
    expect(rewritePath('/api/v1/payments/charge', '/api/v1', '/v2')).toBe('/v2/payments/charge');
    expect(rewritePath('/api/users', '/api/users', '/')).toBe('/');
    expect(rewritePath('/api/users', '/api', undefined)).toBe('/users');
  });
});
