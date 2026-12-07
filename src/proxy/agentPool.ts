import http from 'node:http';
import https from 'node:https';
import type { ConnectionPoolConfig } from '../config/types.js';

export interface PoolStats {
  key: string;
  activeSockets: number;
  freeSockets: number;
  queuedRequests: number;
}

/** Persistent keep-alive HTTP/HTTPS connection pool per upstream service and authority. */
export class AgentPool {
  private readonly agents = new Map<string, http.Agent | https.Agent>();

  getAgent(poolKey: string, protocol: string, config?: ConnectionPoolConfig): http.Agent | https.Agent {
    const key = `${protocol}:${poolKey}`;
    let agent = this.agents.get(key);
    if (!agent) {
      const opts: http.AgentOptions = {
        keepAlive: true,
        keepAliveMsecs: config?.keepAliveMsecs ?? 30_000,
        maxSockets: config?.maxSockets ?? 64,
        maxFreeSockets: config?.maxFreeSockets ?? 16,
        scheduling: 'lifo',
      };
      agent = protocol === 'https:' ? new https.Agent(opts) : new http.Agent(opts);
      this.agents.set(key, agent);
    }
    return agent;
  }

  getStats(): PoolStats[] {
    const count = (map: NodeJS.ReadOnlyDict<unknown[]>) =>
      Object.values(map).reduce((sum, list) => sum + (Array.isArray(list) ? list.length : 0), 0);

    return Array.from(this.agents.entries()).map(([key, agent]) => ({
      key,
      activeSockets: count(agent.sockets),
      freeSockets: count(agent.freeSockets),
      queuedRequests: count(agent.requests),
    }));
  }

  destroyAll(): void {
    for (const agent of this.agents.values()) agent.destroy();
    this.agents.clear();
  }
}
