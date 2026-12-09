import { describe, expect, it } from 'vitest';
import { ForbiddenError, UnauthorizedError } from '../../src/core/errors.js';
import { authenticateRequest, authorizeIdentity, signJwt, verifyApiKey, verifyJwt } from '../../src/security/auth.js';

describe('Authentication & RBAC', () => {
  const secret = 'test-jwt-secret';
  const now = 1_700_000_000;

  it('validates HS256 JWTs, expiration, issuer, and audience', () => {
    const token = signJwt(
      { sub: 'user-101', roles: ['customer'], scope: 'orders:read payments:write', iss: 'api-infra', aud: 'gateway', exp: now + 300 },
      secret
    );
    const identity = verifyJwt(token, { secret, issuer: 'api-infra', audience: 'gateway' }, now);
    expect(identity).toMatchObject({
      subject: 'user-101',
      scheme: 'jwt',
      roles: ['customer'],
      scopes: ['orders:read', 'payments:write'],
    });

    const expired = signJwt({ sub: 'user-101', exp: now - 10 }, secret);
    expect(() => verifyJwt(expired, { secret }, now)).toThrow(UnauthorizedError);
    expect(() => verifyJwt(`${token}tampered`, { secret }, now)).toThrow(UnauthorizedError);
  });

  it('validates API keys and enforces expiration', () => {
    const keys = [
      { key: 'secret-key-1', subject: 'svc-a', roles: ['service'], scopes: ['orders:write'] },
      { key: 'expired-key', subject: 'svc-b', expiresAt: '2020-01-01T00:00:00Z' },
    ];
    expect(verifyApiKey('secret-key-1', keys).subject).toBe('svc-a');
    expect(() => verifyApiKey('wrong-key', keys)).toThrow(UnauthorizedError);
    expect(() => verifyApiKey('expired-key', keys)).toThrow(UnauthorizedError);
  });

  it('separates authentication (401) from RBAC authorization (403)', () => {
    const token = signJwt({ sub: 'user-1', roles: ['viewer'], scopes: ['orders:read'], exp: Math.floor(Date.now() / 1000) + 60 }, secret);
    const identity = authenticateRequest(
      { authorization: `Bearer ${token}` },
      { required: true, schemes: ['jwt'] },
      { jwt: { secret } }
    );
    expect(() => authorizeIdentity(identity, { roles: ['admin'] })).toThrow(ForbiddenError);
    expect(() => authorizeIdentity(identity, { roles: ['viewer'], scopes: ['payments:write'] })).toThrow(ForbiddenError);
    expect(() => authorizeIdentity(identity, { roles: ['viewer'], scopes: ['orders:read'] })).not.toThrow();
  });

  it('extracts verified tenantId from JWT/API key and rejects missing or malformed tenantId', () => {
    const withTenant = signJwt({ sub: 'u1', tenantId: 'acme', exp: Math.floor(Date.now() / 1000) + 60 }, secret);
    const id1 = authenticateRequest({ authorization: `Bearer ${withTenant}` }, { required: true, requireTenant: true }, { jwt: { secret } });
    expect(id1.tenantId).toBe('acme');
    expect(() => authorizeIdentity(id1, { requireTenant: true })).not.toThrow();

    const noTenant = signJwt({ sub: 'u1', exp: Math.floor(Date.now() / 1000) + 60 }, secret);
    const id2 = authenticateRequest({ authorization: `Bearer ${noTenant}` }, { required: true }, { jwt: { secret } });
    expect(() => authorizeIdentity(id2, { requireTenant: true })).toThrow(ForbiddenError);

    const badTenant = signJwt({ sub: 'u1', tenantId: 'bad:tenant', exp: Math.floor(Date.now() / 1000) + 60 }, secret);
    expect(() => verifyJwt(badTenant, { secret })).toThrow(UnauthorizedError);

    const apiId = verifyApiKey('k1', [{ key: 'k1', subject: 'svc', tenantId: 'globex' }]);
    expect(apiId.tenantId).toBe('globex');
  });
});
