import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { ApiKeyConfig, JwtConfig, RouteAuthPolicy, SecurityConfig } from '../config/types.js';
import { ForbiddenError, UnauthorizedError } from '../core/errors.js';

export interface AuthIdentity {
  readonly subject: string;
  readonly tenantId?: string;
  readonly scheme: 'jwt' | 'apiKey';
  readonly roles: readonly string[];
  readonly scopes: readonly string[];
  readonly claims?: Record<string, unknown>;
}

/** Verifies HS256 JWTs using Node's native crypto and constant-time signature checks. */
export function verifyJwt(token: string, config: JwtConfig, nowSec = Math.floor(Date.now() / 1000)): AuthIdentity {
  const parts = token.split('.');
  if (parts.length !== 3) throw new UnauthorizedError('Malformed JWT token');

  const [rawHeader, rawPayload, rawSignature] = parts as [string, string, string];
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(rawHeader, 'base64url').toString('utf-8')) as Record<string, unknown>;
    payload = JSON.parse(Buffer.from(rawPayload, 'base64url').toString('utf-8')) as Record<string, unknown>;
  } catch {
    throw new UnauthorizedError('Invalid JWT encoding');
  }

  if (header.alg !== 'HS256') throw new UnauthorizedError('Unsupported JWT algorithm');

  const expectedSig = createHmac('sha256', config.secret).update(`${rawHeader}.${rawPayload}`).digest();
  const actualSig = Buffer.from(rawSignature, 'base64url');
  if (expectedSig.length !== actualSig.length || !timingSafeEqual(expectedSig, actualSig)) {
    throw new UnauthorizedError('Invalid JWT signature');
  }

  const skew = config.clockSkewSec ?? 0;
  if (typeof payload.exp !== 'number' || nowSec >= payload.exp + skew) {
    throw new UnauthorizedError('JWT token has expired');
  }
  if (typeof payload.nbf === 'number' && nowSec + skew < payload.nbf) {
    throw new UnauthorizedError('JWT token is not active yet');
  }
  if (config.issuer && payload.iss !== config.issuer) {
    throw new UnauthorizedError('Invalid JWT issuer');
  }
  if (config.audience) {
    const aud = payload.aud;
    const ok = Array.isArray(aud) ? aud.includes(config.audience) : aud === config.audience;
    if (!ok) throw new UnauthorizedError('Invalid JWT audience');
  }

  const subject = typeof payload.sub === 'string' && payload.sub ? payload.sub : '';
  if (!subject) throw new UnauthorizedError('JWT token is missing subject');
  const tenantId = normalizeTenantId(payload.tenantId);

  const roles = Array.isArray(payload.roles) ? payload.roles.filter((r): r is string => typeof r === 'string') : [];
  const scopes = typeof payload.scope === 'string'
    ? payload.scope.split(/\s+/).filter(Boolean)
    : Array.isArray(payload.scopes)
      ? payload.scopes.filter((s): s is string => typeof s === 'string')
      : [];

  return { subject, tenantId, scheme: 'jwt', roles, scopes, claims: payload };
}

/** Utility used in tests and local CLI demos to mint HS256 JWTs without external deps. */
export function signJwt(payload: Record<string, unknown>, secret: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

/** Validates API keys via SHA-256 + timingSafeEqual to avoid length/timing side channels. */
export function verifyApiKey(rawKey: string, keys: readonly ApiKeyConfig[], nowMs = Date.now()): AuthIdentity {
  const presentedDigest = sha256(rawKey);
  const matched = keys.find((entry) => timingSafeEqual(sha256(entry.key), presentedDigest));
  if (!matched) throw new UnauthorizedError('Invalid API key');
  if (matched.expiresAt && Date.parse(matched.expiresAt) <= nowMs) {
    throw new UnauthorizedError('API key has expired');
  }

  return {
    subject: matched.subject,
    tenantId: normalizeTenantId(matched.tenantId),
    scheme: 'apiKey',
    roles: matched.roles ?? [],
    scopes: matched.scopes ?? [],
  };
}

/** Authenticates an incoming request according to route policy and global security config. */
export function authenticateRequest(
  headers: IncomingHttpHeaders,
  policy: RouteAuthPolicy,
  security?: SecurityConfig
): AuthIdentity {
  const allowedSchemes = policy.schemes ?? ['jwt', 'apiKey'];
  const bearer = extractBearer(headers.authorization);
  const apiKey = extractApiKey(headers);

  if (bearer && allowedSchemes.includes('jwt')) {
    if (!security?.jwt?.secret) throw new UnauthorizedError('JWT authentication is not configured');
    return verifyJwt(bearer, security.jwt);
  }

  if (apiKey && allowedSchemes.includes('apiKey')) {
    const configuredKeys = security?.apiKeys ?? [];
    if (configuredKeys.length === 0) throw new UnauthorizedError('API key authentication is not configured');
    return verifyApiKey(apiKey, configuredKeys);
  }

  throw new UnauthorizedError('Missing or unsupported authentication credentials');
}

/** Enforces least-privilege RBAC roles and scopes after authentication succeeds. */
export function authorizeIdentity(identity: AuthIdentity, policy: RouteAuthPolicy): void {
  if (policy.requireTenant && !identity.tenantId) {
    throw new ForbiddenError('Verified tenant identity is required');
  }
  if (policy.roles && policy.roles.length > 0) {
    const hasRole = policy.roles.some((role) => identity.roles.includes(role));
    if (!hasRole) {
      throw new ForbiddenError('Role does not satisfy route policy', { requiredRoles: policy.roles });
    }
  }

  if (policy.scopes && policy.scopes.length > 0) {
    const hasAllScopes = policy.scopes.every((scope) => identity.scopes.includes(scope));
    if (!hasAllScopes) {
      throw new ForbiddenError('Token scopes do not satisfy route policy', { requiredScopes: policy.scopes });
    }
  }
}

function extractBearer(authHeader: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (!raw) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match?.[1]?.trim();
}

function extractApiKey(headers: IncomingHttpHeaders): string | undefined {
  const headerKey = Array.isArray(headers['x-api-key']) ? headers['x-api-key'][0] : headers['x-api-key'];
  if (headerKey?.trim()) return headerKey.trim();

  const auth = Array.isArray(headers.authorization) ? headers.authorization[0] : headers.authorization;
  if (!auth) return undefined;
  const match = /^ApiKey\s+(.+)$/i.exec(auth.trim());
  return match?.[1]?.trim();
}

const sha256 = (value: string): Buffer => createHash('sha256').update(value).digest();

function normalizeTenantId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') throw new UnauthorizedError('Invalid tenant identifier');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || /[\r\n\0:]/.test(trimmed)) {
    throw new UnauthorizedError('Invalid tenant identifier');
  }
  return trimmed;
}
