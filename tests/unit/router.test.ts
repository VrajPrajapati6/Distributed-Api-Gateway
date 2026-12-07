import { describe, expect, it } from 'vitest';
import { MethodNotAllowedError, RouteNotFoundError } from '../../src/core/errors.js';
import { Router, rewritePath } from '../../src/core/router.js';

describe('Router', () => {
  const router = new Router([
    {
      id: 'users-general',
      pathPrefix: '/api/users',
      service: 'user-service',
      stripPrefix: '/api',
    },
    {
      id: 'users-exact-health',
      pathPrefix: '/api/users/health',
      exact: true,
      methods: ['GET'],
      service: 'user-service',
      stripPrefix: '/api/users',
    },
    {
      id: 'orders-read-only',
      pathPrefix: '/api/orders',
      methods: ['GET'],
      service: 'order-service',
      stripPrefix: '/api',
    },
  ]);

  it('selects longer prefix / exact matches regardless of registration order', () => {
    const exactMatch = router.match('GET', '/api/users/health');
    expect(exactMatch.config.id).toBe('users-exact-health');
    expect(exactMatch.upstreamPath).toBe('/health');

    const generalMatch = router.match('GET', '/api/users/101', '?include=roles');
    expect(generalMatch.config.id).toBe('users-general');
    expect(generalMatch.upstreamPath).toBe('/users/101?include=roles');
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

  it('rewrites paths cleanly with stripPrefix and rewritePrefix', () => {
    expect(rewritePath('/api/v1/payments/charge', '/api/v1', '/v2')).toBe('/v2/payments/charge');
    expect(rewritePath('/api/users', '/api/users', '/')).toBe('/');
    expect(rewritePath('/api/users', '/api', undefined)).toBe('/users');
  });
});
