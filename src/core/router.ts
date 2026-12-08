import type { RouteConfig } from '../config/types.js';
import { MethodNotAllowedError, RouteNotFoundError } from './errors.js';

type RouteKind = 'exact' | 'param' | 'prefix' | 'wildcard';

interface CompiledRoute {
  readonly config: RouteConfig;
  readonly kind: RouteKind;
  readonly prefix: string;
  readonly segments: string[];
  readonly staticSegments: number;
  readonly methods: Set<string> | null;
}

export interface MatchedRoute {
  readonly config: RouteConfig;
  readonly upstreamPath: string;
  readonly params: Record<string, string>;
}

const KIND_PRIORITY: Record<RouteKind, number> = {
  exact: 4,
  param: 3,
  prefix: 2,
  wildcard: 1,
};

/**
 * Deterministic routing table supporting exact paths, `:param` segments,
 * boundary-safe prefixes, and `*` wildcards with dynamic registration.
 */
export class Router {
  private routes: CompiledRoute[] = [];

  constructor(routes: readonly RouteConfig[] = []) {
    this.replaceRoutes(routes);
  }

  registerRoute(config: RouteConfig): void {
    this.routes = [...this.routes.filter((r) => r.config.id !== config.id), compileRoute(config)].sort(compareRoutes);
  }

  unregisterRoute(routeId: string): boolean {
    const before = this.routes.length;
    this.routes = this.routes.filter((r) => r.config.id !== routeId);
    return this.routes.length < before;
  }

  replaceRoutes(routes: readonly RouteConfig[]): void {
    this.routes = routes.map(compileRoute).sort(compareRoutes);
  }

  listRoutes(): readonly RouteConfig[] {
    return this.routes.map((r) => r.config);
  }

  match(method: string, pathname: string, search = ''): MatchedRoute {
    const upperMethod = method.toUpperCase();
    const normPath = trimSlash(pathname);
    const pathSegments = splitSegments(normPath);

    const matches: Array<{ route: CompiledRoute; params: Record<string, string> }> = [];
    for (const route of this.routes) {
      const params = matchRoute(route, normPath, pathSegments);
      if (params !== null) matches.push({ route, params });
    }

    if (matches.length === 0) throw new RouteNotFoundError(pathname, upperMethod);

    const allowedMatch = matches.find(({ route }) => !route.methods || route.methods.has(upperMethod));
    if (allowedMatch) {
      return {
        config: allowedMatch.route.config,
        upstreamPath: `${rewritePath(pathname, allowedMatch.route.config.stripPrefix, allowedMatch.route.config.rewritePrefix)}${search}`,
        params: allowedMatch.params,
      };
    }

    const allowed = new Set<string>();
    for (const { route } of matches) route.methods?.forEach((m) => allowed.add(m));
    throw new MethodNotAllowedError(pathname, upperMethod, Array.from(allowed).sort());
  }
}

function compileRoute(config: RouteConfig): CompiledRoute {
  const prefix = trimSlash(config.pathPrefix);
  const segments = splitSegments(prefix);
  const hasWildcard = segments.includes('*');
  const hasParam = segments.some((s) => s.startsWith(':'));

  const kind: RouteKind = hasWildcard
    ? 'wildcard'
    : hasParam
      ? 'param'
      : config.exact
        ? 'exact'
        : 'prefix';

  const staticSegments = segments.filter((s) => s !== '*' && !s.startsWith(':')).length;
  return {
    config,
    kind,
    prefix,
    segments,
    staticSegments,
    methods: config.methods?.length ? new Set(config.methods.map((m) => m.toUpperCase())) : null,
  };
}

function compareRoutes(a: CompiledRoute, b: CompiledRoute): number {
  return (
    KIND_PRIORITY[b.kind] - KIND_PRIORITY[a.kind] ||
    b.staticSegments - a.staticSegments ||
    b.segments.length - a.segments.length ||
    b.prefix.length - a.prefix.length
  );
}

function matchRoute(
  route: CompiledRoute,
  normPath: string,
  pathSegments: string[]
): Record<string, string> | null {
  if (route.kind === 'exact') return normPath === route.prefix ? {} : null;
  if (route.kind === 'prefix') {
    return route.prefix === '/' || normPath === route.prefix || normPath.startsWith(`${route.prefix}/`) ? {} : null;
  }

  const params: Record<string, string> = {};
  const pattern = route.segments;

  for (let i = 0; i < pattern.length; i++) {
    const seg = pattern[i]!;
    if (seg === '*') {
      // Trailing `*` matches the remainder of the path (0+ segments); mid-path `*` matches 1 segment.
      if (i === pattern.length - 1) return params;
      if (i >= pathSegments.length) return null;
      continue;
    }
    const actual = pathSegments[i];
    if (actual === undefined) return null;
    if (seg.startsWith(':')) {
      params[seg.slice(1)] = decodeURIComponent(actual);
    } else if (seg !== actual) {
      return null;
    }
  }

  return pathSegments.length === pattern.length ? params : null;
}

export function rewritePath(pathname: string, stripPrefix?: string, rewritePrefix?: string): string {
  let path = pathname;
  if (stripPrefix) {
    const strip = trimSlash(stripPrefix);
    if (path === strip) path = '/';
    else if (path.startsWith(`${strip}/`)) path = path.slice(strip.length);
  }
  if (rewritePrefix) {
    const prefix = trimSlash(rewritePrefix);
    if (path === '/') return prefix || '/';
    return `${prefix === '/' ? '' : prefix}${path.startsWith('/') ? path : `/${path}`}`;
  }
  return path.startsWith('/') ? path : `/${path}`;
}

const trimSlash = (p: string) => (p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p);
const splitSegments = (p: string) => (p === '/' ? [] : p.slice(1).split('/'));
