import { createHash } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { CacheConfig, RouteCacheConfig } from '../config/types.js';
import type { RequestContext } from '../core/context.js';
import { withRedisTimeout, type RedisClientManager } from '../infra/redis.js';
import { copyEndToEndHeaders } from '../proxy/headers.js';
import type { Logger } from '../utils/logger.js';

export interface CachedResponse {
  readonly statusCode: number;
  readonly headers: Record<string, string | string[]>;
  readonly body: Buffer;
  readonly createdAtMs: number;
  readonly freshUntilMs: number;
  readonly staleUntilMs: number;
  readonly byteSize: number;
}

export type CacheLookupResult =
  | { status: 'miss'; bypassCache?: boolean }
  | { status: 'fresh'; entry: CachedResponse }
  | { status: 'stale'; entry: CachedResponse };

export interface CacheInsertInput {
  statusCode: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  ttlMs: number;
  staleWhileRevalidateMs?: number;
  maxEntryBytes?: number;
}

interface CacheNode {
  key: string;
  entry: CachedResponse;
  prev: CacheNode | null;
  next: CacheNode | null;
}

const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_MAX_TOTAL_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_ENTRY_BYTES = 256 * 1024;
const STRIPPED_STORED_HEADERS = new Set([
  'x-request-id',
  'x-trace-id',
  'via',
  'x-cache',
  'date',
  'age',
  'content-length',
]);

/** Bounded O(1) LRU + monotonic-TTL HTTP response cache backed by a Map and doubly linked list. */
export class ResponseCache {
  private readonly map = new Map<string, CacheNode>();
  private head: CacheNode | null = null;
  private tail: CacheNode | null = null;
  private totalBytes = 0;

  constructor(
    private getLimits: () => Pick<CacheConfig, 'maxEntries' | 'maxTotalBytes' | 'maxEntryBytes'> | undefined = () => undefined,
    private readonly now: () => number = () => performance.now()
  ) {}

  get entryCount(): number {
    return this.map.size;
  }

  get currentBytes(): number {
    return this.totalBytes;
  }

  get maxEntries(): number {
    return this.getLimits()?.maxEntries ?? DEFAULT_MAX_ENTRIES;
  }

  get maxTotalBytes(): number {
    return this.getLimits()?.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  }

  get maxEntryBytes(): number {
    return this.getLimits()?.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
  }

  get(key: string): CacheLookupResult {
    const node = this.map.get(key);
    if (!node) return { status: 'miss' };

    const nowMs = this.now();
    if (nowMs >= node.entry.staleUntilMs) {
      this.removeNode(node);
      return { status: 'miss' };
    }

    this.moveToFront(node);
    return nowMs < node.entry.freshUntilMs
      ? { status: 'fresh', entry: node.entry }
      : { status: 'stale', entry: node.entry };
  }

  set(key: string, input: CacheInsertInput): boolean {
    const byteSize = input.body.byteLength;
    const maxEntry = Math.min(this.maxEntryBytes, input.maxEntryBytes ?? this.maxEntryBytes);
    const maxTotal = this.maxTotalBytes;
    const maxEntries = this.maxEntries;

    if (byteSize > maxEntry || byteSize > maxTotal || input.ttlMs <= 0) return false;

    const existing = this.map.get(key);
    if (existing) this.removeNode(existing);

    while (this.tail && (this.map.size >= maxEntries || this.totalBytes + byteSize > maxTotal)) {
      this.removeNode(this.tail);
    }

    const createdAtMs = this.now();
    const freshUntilMs = createdAtMs + input.ttlMs;
    const swrMs = input.staleWhileRevalidateMs && input.staleWhileRevalidateMs > 0 ? input.staleWhileRevalidateMs : 0;
    const entry: CachedResponse = {
      statusCode: input.statusCode,
      headers: filterCacheableHeaders(input.headers),
      body: input.body,
      createdAtMs,
      freshUntilMs,
      staleUntilMs: freshUntilMs + swrMs,
      byteSize,
    };

    const node: CacheNode = { key, entry, prev: null, next: null };
    this.map.set(key, node);
    this.insertAtFront(node);
    this.totalBytes += byteSize;
    return true;
  }

  delete(key: string): boolean {
    const node = this.map.get(key);
    if (!node) return false;
    this.removeNode(node);
    return true;
  }

  clear(): void {
    this.map.clear();
    this.head = null;
    this.tail = null;
    this.totalBytes = 0;
  }

  private moveToFront(node: CacheNode): void {
    if (this.head === node) return;
    this.unlink(node);
    this.insertAtFront(node);
  }

  private insertAtFront(node: CacheNode): void {
    node.prev = null;
    node.next = this.head;
    if (this.head) this.head.prev = node;
    this.head = node;
    if (!this.tail) this.tail = node;
  }

  private removeNode(node: CacheNode): void {
    this.map.delete(node.key);
    this.unlink(node);
    this.totalBytes = Math.max(0, this.totalBytes - node.entry.byteSize);
  }

  private unlink(node: CacheNode): void {
    if (node.prev) node.prev.next = node.next;
    else this.head = node.next;

    if (node.next) node.next.prev = node.prev;
    else this.tail = node.prev;

    node.prev = null;
    node.next = null;
  }
}

export const CACHE_INVALIDATION_CHANNEL = 'api-infra:cache:invalidate';

export interface CacheInvalidationMessage {
  readonly type: 'cache_invalidate';
  readonly originId: string;
  readonly cacheKey: string;
}

export function parseCacheInvalidationMessage(raw: string): CacheInvalidationMessage | null {
  try {
    const parsed = JSON.parse(raw) as Partial<CacheInvalidationMessage> | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.type !== 'cache_invalidate' ||
      typeof parsed.originId !== 'string' ||
      parsed.originId.length === 0 ||
      parsed.originId.length > 128 ||
      typeof parsed.cacheKey !== 'string' ||
      parsed.cacheKey.length === 0 ||
      parsed.cacheKey.length > 4096
    ) {
      return null;
    }
    return { type: 'cache_invalidate', originId: parsed.originId, cacheKey: parsed.cacheKey };
  } catch {
    return null;
  }
}

export function buildRedisResponseCacheKey(cacheKey: string): string {
  return `rc:${createHash('sha256').update(cacheKey).digest('hex')}`;
}

interface SerializedCachedResponse {
  statusCode: number;
  headers: Record<string, string | string[]>;
  bodyBase64: string;
  createdAtEpochMs: number;
  freshUntilEpochMs: number;
  staleUntilEpochMs: number;
  byteSize: number;
}

const DEFAULT_REDIS_CACHE_TIMEOUT_MS = 1_000;

/** Shared Redis-backed response cache preserving TTL, SWR deadlines, size bounds, and isolation. */
export class RedisResponseCache {
  constructor(
    private readonly redis: Pick<RedisClientManager, 'get' | 'set' | 'delete'>,
    private readonly logger?: Logger,
    private readonly getLimits: () => Pick<CacheConfig, 'maxTotalBytes' | 'maxEntryBytes' | 'redisTimeoutMs'> | undefined = () => undefined,
    private readonly nowEpochMs: () => number = () => Date.now()
  ) {}

  get maxTotalBytes(): number {
    return this.getLimits()?.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  }

  get maxEntryBytes(): number {
    return this.getLimits()?.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
  }

  async get(key: string): Promise<CacheLookupResult> {
    const timeoutMs = this.getLimits()?.redisTimeoutMs ?? DEFAULT_REDIS_CACHE_TIMEOUT_MS;
    const redisKey = buildRedisResponseCacheKey(key);

    let raw: string | null;
    try {
      raw = await withRedisTimeout(this.redis.get(redisKey), timeoutMs, 'Redis cache lookup timed out');
    } catch (err) {
      this.logger?.warn('Redis cache lookup unavailable, bypassing cache to upstream', {
        error: err instanceof Error ? err.message : String(err),
      });
      return { status: 'miss', bypassCache: true };
    }

    if (!raw) return { status: 'miss' };

    let parsed: SerializedCachedResponse;
    try {
      parsed = JSON.parse(raw) as SerializedCachedResponse;
      if (
        typeof parsed.statusCode !== 'number' ||
        typeof parsed.bodyBase64 !== 'string' ||
        typeof parsed.freshUntilEpochMs !== 'number' ||
        typeof parsed.staleUntilEpochMs !== 'number' ||
        !parsed.headers
      ) {
        return { status: 'miss' };
      }
    } catch {
      return { status: 'miss' };
    }

    const nowMs = this.nowEpochMs();
    if (nowMs >= parsed.staleUntilEpochMs) {
      return { status: 'miss' };
    }

    const body = Buffer.from(parsed.bodyBase64, 'base64');
    const entry: CachedResponse = {
      statusCode: parsed.statusCode,
      headers: parsed.headers,
      body,
      createdAtMs: parsed.createdAtEpochMs,
      freshUntilMs: parsed.freshUntilEpochMs,
      staleUntilMs: parsed.staleUntilEpochMs,
      byteSize: body.byteLength,
    };

    return nowMs < parsed.freshUntilEpochMs
      ? { status: 'fresh', entry }
      : { status: 'stale', entry };
  }

  async set(key: string, input: CacheInsertInput): Promise<boolean> {
    const byteSize = input.body.byteLength;
    const maxEntry = Math.min(this.maxEntryBytes, input.maxEntryBytes ?? this.maxEntryBytes);
    if (byteSize > maxEntry || byteSize > this.maxTotalBytes || input.ttlMs <= 0) return false;

    const createdAtEpochMs = this.nowEpochMs();
    const freshUntilEpochMs = createdAtEpochMs + input.ttlMs;
    const swrMs = input.staleWhileRevalidateMs && input.staleWhileRevalidateMs > 0 ? input.staleWhileRevalidateMs : 0;
    const staleUntilEpochMs = freshUntilEpochMs + swrMs;
    const ttlSeconds = Math.max(1, Math.ceil((input.ttlMs + swrMs) / 1_000));

    const payload: SerializedCachedResponse = {
      statusCode: input.statusCode,
      headers: filterCacheableHeaders(input.headers),
      bodyBase64: input.body.toString('base64'),
      createdAtEpochMs,
      freshUntilEpochMs,
      staleUntilEpochMs,
      byteSize,
    };

    const timeoutMs = this.getLimits()?.redisTimeoutMs ?? DEFAULT_REDIS_CACHE_TIMEOUT_MS;
    try {
      await withRedisTimeout(
        this.redis.set(buildRedisResponseCacheKey(key), JSON.stringify(payload), ttlSeconds),
        timeoutMs,
        'Redis cache write timed out'
      );
      return true;
    } catch (err) {
      this.logger?.warn('Redis cache write failed; response streamed without shared caching', {
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  async delete(key: string): Promise<boolean> {
    const timeoutMs = this.getLimits()?.redisTimeoutMs ?? DEFAULT_REDIS_CACHE_TIMEOUT_MS;
    const deleted = await withRedisTimeout(
      this.redis.delete(buildRedisResponseCacheKey(key)),
      timeoutMs,
      'Redis cache invalidation timed out'
    );
    return deleted > 0;
  }
}

export function isCacheEnabledForRoute(globalCfg: CacheConfig | undefined, routeCfg: RouteCacheConfig | undefined): boolean {
  if (!routeCfg?.enabled) return false;
  return globalCfg?.enabled !== false;
}

export function isCacheableRequest(ctx: RequestContext, globalCfg: CacheConfig | undefined): boolean {
  const routeCfg = ctx.route?.config.cache;
  if (!isCacheEnabledForRoute(globalCfg, routeCfg)) return false;
  if (ctx.method !== 'GET') return false;

  if (ctx.req.headers['transfer-encoding'] !== undefined) return false;
  const contentLength = ctx.req.headers['content-length'];
  if (contentLength !== undefined) {
    const parsed = Number(contentLength);
    if (!Number.isFinite(parsed) || parsed > 0) return false;
  }

  const reqDirectives = parseDirectives(ctx.req.headers['cache-control']);
  if (reqDirectives.has('no-cache') || reqDirectives.has('no-store')) return false;
  const pragma = headerAsString(ctx.req.headers.pragma)?.toLowerCase();
  if (pragma?.includes('no-cache')) return false;

  return buildCacheKey(ctx, routeCfg!) !== null;
}

/** Builds an injection-safe deterministic key enforcing verified tenant/identity isolation. */
export function buildCacheKey(ctx: RequestContext, routeCfg: RouteCacheConfig): string | null {
  if (!ctx.route || !ctx.upstreamPath) return null;

  let scopePart: string;
  if (routeCfg.scope === 'public') {
    if (ctx.route.config.auth?.required || ctx.identity) return null;
    scopePart = 'public';
  } else if (routeCfg.scope === 'tenant') {
    if (!ctx.identity?.tenantId) return null;
    scopePart = `tenant:${ctx.identity.tenantId}`;
  } else if (routeCfg.scope === 'identity') {
    if (!ctx.identity?.subject) return null;
    scopePart = JSON.stringify([
      'identity',
      ctx.identity.subject,
      ctx.identity.tenantId ?? '',
      [...ctx.identity.roles].sort(),
      [...ctx.identity.scopes].sort(),
    ]);
  } else {
    return null;
  }

  const normalizedPath = normalizeUpstreamPath(ctx.upstreamPath);
  const varyValues = (routeCfg.varyHeaders ?? []).map((name) => [name, headerAsString(ctx.req.headers[name]) ?? '']);
  return JSON.stringify([ctx.method, ctx.route.config.service, ctx.route.config.id, normalizedPath, scopePart, varyValues]);
}

export function isCacheableResponse(
  statusCode: number,
  headers: IncomingHttpHeaders,
  configuredVaryHeaders: readonly string[] = []
): boolean {
  if (statusCode !== 200) return false;
  if (headers['set-cookie'] !== undefined) return false;

  const directives = parseDirectives(headers['cache-control']);
  if (directives.has('no-store') || directives.has('no-cache') || directives.has('private')) return false;

  const vary = headerAsString(headers.vary);
  if (vary) {
    const allowed = new Set(configuredVaryHeaders.map((h) => h.toLowerCase()));
    for (const token of vary.split(',')) {
      const name = token.trim().toLowerCase();
      if (!name) continue;
      if (name === '*' || !allowed.has(name)) return false;
    }
  }

  return true;
}

export function filterCacheableHeaders(rawHeaders: IncomingHttpHeaders): Record<string, string | string[]> {
  const cleaned = copyEndToEndHeaders(rawHeaders);
  const stored: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(cleaned)) {
    const lower = key.toLowerCase();
    if (value === undefined || STRIPPED_STORED_HEADERS.has(lower) || lower === 'set-cookie') continue;
    stored[lower] = Array.isArray(value) ? [...value] : String(value);
  }
  return stored;
}

function normalizeUpstreamPath(upstreamPath: string): string {
  const qIndex = upstreamPath.indexOf('?');
  if (qIndex === -1) return upstreamPath;
  const pathname = upstreamPath.slice(0, qIndex);
  const params = new URLSearchParams(upstreamPath.slice(qIndex + 1));
  const sorted = [...params.entries()].sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  if (sorted.length === 0) return pathname;
  return `${pathname}?${new URLSearchParams(sorted).toString()}`;
}

function parseDirectives(header: string | string[] | undefined): Set<string> {
  const out = new Set<string>();
  const raw = headerAsString(header);
  if (!raw) return out;
  for (const part of raw.split(',')) {
    const name = part.split('=')[0]?.trim().toLowerCase();
    if (name) out.add(name);
  }
  return out;
}

function headerAsString(header: string | string[] | undefined): string | undefined {
  if (header === undefined) return undefined;
  return Array.isArray(header) ? header.join(', ') : header;
}
