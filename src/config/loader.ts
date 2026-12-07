import { readFile } from 'node:fs/promises';
import type { GatewayConfig, RouteConfig, ServerConfig, ServiceConfig } from './types.js';

const DEFAULTS: ServerConfig = {
  host: '127.0.0.1',
  port: 8080,
  requestTimeoutMs: 15_000,
  keepAliveTimeoutMs: 65_000,
  headersTimeoutMs: 60_000,
  shutdownTimeoutMs: 10_000,
  logLevel: 'info',
};

export async function loadGatewayConfigFromFile(filePath: string): Promise<GatewayConfig> {
  return validateGatewayConfig(JSON.parse(await readFile(filePath, 'utf-8')) as Partial<GatewayConfig>);
}

export function validateGatewayConfig(input: Partial<GatewayConfig>): GatewayConfig {
  const server: ServerConfig = { ...DEFAULTS, ...(input.server ?? {}) };
  if (!server.host || typeof server.host !== 'string') throw new Error('Invalid config: server.host must be non-empty');
  if (!Number.isInteger(server.port) || server.port < 0 || server.port > 65535) {
    throw new Error(`Invalid config: server.port "${server.port}" must be 0-65535`);
  }
  for (const field of ['requestTimeoutMs', 'keepAliveTimeoutMs', 'headersTimeoutMs', 'shutdownTimeoutMs'] as const) {
    assertPositive(server[field], `server.${field}`);
  }

  if (!input.services || typeof input.services !== 'object') throw new Error('Invalid config: services map is required');
  const services: Record<string, ServiceConfig> = {};

  for (const [key, svc] of Object.entries(input.services)) {
    const name = svc.name || key;
    if (!Array.isArray(svc.instances) || svc.instances.length === 0) {
      throw new Error(`Invalid config: service "${name}" must define at least one instance`);
    }
    for (const inst of svc.instances) {
      if (!inst.id) throw new Error(`Invalid config: instance in "${name}" is missing id`);
      const parsed = new URL(inst.url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Invalid config: instance "${inst.id}" must use http or https`);
      }
    }
    if (svc.timeoutMs !== undefined) assertPositive(svc.timeoutMs, `services.${name}.timeoutMs`);
    services[key] = { ...svc, name };
  }

  if (!Array.isArray(input.routes)) throw new Error('Invalid config: routes array is required');
  const seenIds = new Set<string>();
  const routes: RouteConfig[] = input.routes.map((route) => {
    if (!route.id || seenIds.has(route.id)) throw new Error(`Invalid config: missing or duplicate route id "${route.id}"`);
    seenIds.add(route.id);
    if (!route.pathPrefix?.startsWith('/')) throw new Error(`Invalid config: route "${route.id}" pathPrefix must start with "/"`);
    if (!services[route.service]) throw new Error(`Invalid config: route "${route.id}" references unknown service "${route.service}"`);
    if (route.timeoutMs !== undefined) assertPositive(route.timeoutMs, `routes.${route.id}.timeoutMs`);
    return { ...route, methods: route.methods?.map((m) => m.toUpperCase()) };
  });

  return { server, services, routes };
}

function assertPositive(value: number, label: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid config: ${label} must be a positive number`);
  }
}
