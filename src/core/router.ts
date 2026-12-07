import type { RouteConfig } from '../config/types.js';
import { MethodNotAllowedError, RouteNotFoundError } from './errors.js';

interface CompiledRoute {
  readonly config: RouteConfig;
  readonly prefix: string;
  readonly methods: Set<string> | null;
}

export interface MatchedRoute {
  readonly config: RouteConfig;
  readonly upstreamPath: string;
}

/** Longest-prefix + exact matcher with segment-boundary safety and path rewriting. */
export class Router {
  private readonly routes: CompiledRoute[];

  constructor(routes: readonly RouteConfig[]) {
    this.routes = routes
      .map((config) => ({
        config,
        prefix: trimSlash(config.pathPrefix),
        methods: config.methods?.length ? new Set(config.methods.map((m) => m.toUpperCase())) : null,
      }))
      .sort((a, b) => b.prefix.length - a.prefix.length || Number(Boolean(b.config.exact)) - Number(Boolean(a.config.exact)));
  }

  match(method: string, pathname: string, search = ''): MatchedRoute {
    const upperMethod = method.toUpperCase();
    const normPath = trimSlash(pathname);

    const candidates = this.routes.filter((r) =>
      r.config.exact ? normPath === r.prefix : r.prefix === '/' || normPath === r.prefix || normPath.startsWith(`${r.prefix}/`)
    );
    if (candidates.length === 0) throw new RouteNotFoundError(pathname, upperMethod);

    const matched = candidates.find((c) => !c.methods || c.methods.has(upperMethod));
    if (matched) {
      return {
        config: matched.config,
        upstreamPath: `${rewritePath(pathname, matched.config.stripPrefix, matched.config.rewritePrefix)}${search}`,
      };
    }

    const allowed = new Set<string>();
    for (const c of candidates) c.methods?.forEach((m) => allowed.add(m));
    throw new MethodNotAllowedError(pathname, upperMethod, Array.from(allowed).sort());
  }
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
