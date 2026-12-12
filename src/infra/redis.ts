import { createClient, type RedisClientOptions } from 'redis';
import type { RedisConfig } from '../config/types.js';
import { ServiceUnavailableError } from '../core/errors.js';
import type { Logger } from '../utils/logger.js';

export type RedisConnectionState = 'disabled' | 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

export interface RedisStatus {
  readonly enabled: boolean;
  readonly status: RedisConnectionState;
  readonly connected: boolean;
  readonly lastError?: string;
}

export interface RedisHealthCheckResult extends RedisStatus {
  readonly ping?: string;
}

export interface RedisRawClient {
  readonly isOpen: boolean;
  readonly isReady: boolean;
  connect(): Promise<unknown>;
  close(): Promise<void>;
  destroy(): void;
  duplicate?(): RedisRawClient;
  on(event: string, listener: (...args: unknown[]) => void): this;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options?: { expiration?: { type: 'EX'; value: number } }): Promise<unknown>;
  del(keys: string | string[]): Promise<number>;
  exists(keys: string | string[]): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  ttl(key: string): Promise<number>;
  ping(): Promise<string>;
  eval(script: string, options?: { keys?: string[]; arguments?: string[] }): Promise<unknown>;
  publish?(channel: string, message: string): Promise<number>;
  subscribe?(channel: string, listener: (message: string, channel: string) => void): Promise<void>;
  unsubscribe?(channel?: string): Promise<void>;
}

export type PubSubMessageHandler = (message: string, channel: string) => void;

export type RedisClientFactory = (options: RedisClientOptions) => RedisRawClient;

const DEFAULT_CONNECT_TIMEOUT_MS = 3_000;
const DEFAULT_MAX_RECONNECT_ATTEMPTS = 5;
const DEFAULT_RECONNECT_BASE_DELAY_MS = 200;
const MAX_RECONNECT_DELAY_MS = 2_000;

/**
 * Manages the gateway's single shared Redis client lifecycle and foundational state operations.
 * Future distributed features reuse this layer without managing sockets or reconnections directly.
 */
export class RedisClientManager {
  private client: RedisRawClient | null = null;
  private subscriber: RedisRawClient | null = null;
  private readonly subscriptions = new Map<string, Set<PubSubMessageHandler>>();
  private readonly subscribedChannels = new Set<string>();
  private state: RedisConnectionState = 'disabled';
  private lastError: string | undefined;
  private closing = false;
  private readonly factory: RedisClientFactory;
  private onOperation?: (operation: string, durationMs: number, errored: boolean) => void;

  constructor(
    private readonly getConfig: () => RedisConfig | undefined,
    private readonly logger: Logger,
    factory?: RedisClientFactory
  ) {
    this.factory = factory ?? ((opts) => createClient(opts) as unknown as RedisRawClient);
    this.state = this.getConfig()?.enabled ? 'disconnected' : 'disabled';
  }

  setOnOperation(hook?: (operation: string, durationMs: number, errored: boolean) => void): void {
    this.onOperation = hook;
  }

  getStatus(): RedisStatus {
    const enabled = Boolean(this.getConfig()?.enabled);
    if (!enabled) {
      return { enabled: false, status: 'disabled', connected: false };
    }
    const connected = Boolean(this.client?.isReady) && this.state === 'connected';
    return {
      enabled: true,
      status: this.state,
      connected,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  async connect(): Promise<boolean> {
    const cfg = this.getConfig();
    if (!cfg?.enabled) {
      this.state = 'disabled';
      this.lastError = undefined;
      return false;
    }

    if (this.client?.isOpen && this.client.isReady) {
      this.state = 'connected';
      return true;
    }

    if (this.client) {
      await this.disconnect();
    }

    this.closing = false;
    this.state = 'connecting';
    this.lastError = undefined;

    const maxAttempts = cfg.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS;
    const baseDelayMs = cfg.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS;
    const connectTimeout = cfg.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;

    const client = this.factory({
      url: cfg.url,
      socket: {
        connectTimeout,
        reconnectStrategy: (retries) => {
          if (this.closing || retries >= maxAttempts) {
            return false;
          }
          return Math.min(MAX_RECONNECT_DELAY_MS, baseDelayMs * (2 ** retries));
        },
      },
    });

    this.attachListeners(client);
    this.client = client;

    try {
      await client.connect();
      this.state = 'connected';
      this.lastError = undefined;
      this.logger.info('Redis connected', { status: this.state });
      if (this.subscriptions.size > 0) {
        await this.ensureSubscriberConnected();
      }
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.lastError = message;
      this.state = 'disconnected';
      this.logger.error('Failed to connect to Redis', { error: message });
      if (client.isOpen) {
        try {
          client.destroy();
        } catch {
          // Ignore socket destroy error on failed startup cleanup.
        }
      }
      if (this.client === client) {
        this.client = null;
      }
      return false;
    }
  }

  async disconnect(): Promise<void> {
    this.closing = true;
    const subscriber = this.subscriber;
    const client = this.client;
    this.subscriber = null;
    this.client = null;
    this.subscribedChannels.clear();

    if (subscriber?.isOpen && subscriber.unsubscribe) {
      try {
        await Promise.race([
          subscriber.unsubscribe(),
          new Promise<void>((resolve) => setTimeout(resolve, 500).unref?.()),
        ]);
      } catch {
        // Proceed to close subscriber socket cleanly on shutdown.
      }
    }

    await Promise.all([
      closeRawClient(subscriber, this.logger),
      closeRawClient(client, this.logger),
    ]);

    this.state = this.getConfig()?.enabled ? 'disconnected' : 'disabled';
  }

  async checkHealth(): Promise<RedisHealthCheckResult> {
    const base = this.getStatus();
    if (!base.enabled) {
      return base;
    }
    if (!this.client?.isOpen || !this.client.isReady) {
      return { ...base, status: this.state === 'reconnecting' ? 'reconnecting' : 'disconnected', connected: false };
    }

    try {
      const ping = await this.client.ping();
      return { enabled: true, status: 'connected', connected: true, ping };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.lastError = message;
      this.state = 'disconnected';
      return { enabled: true, status: 'disconnected', connected: false, lastError: message };
    }
  }

  async get(key: string): Promise<string | null> {
    return this.measure('get', () => this.requireReadyClient().get(key));
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    return this.measure('set', async () => {
      const client = this.requireReadyClient();
      if (ttlSeconds !== undefined) {
        if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
          throw new Error('Redis set ttlSeconds must be a positive number');
        }
        await client.set(key, value, { expiration: { type: 'EX', value: Math.ceil(ttlSeconds) } });
        return;
      }
      await client.set(key, value);
    });
  }

  async delete(key: string): Promise<number> {
    return this.measure('delete', () => this.requireReadyClient().del(key));
  }

  async exists(key: string): Promise<boolean> {
    return this.measure('exists', async () => (await this.requireReadyClient().exists(key)) > 0);
  }

  async expire(key: string, ttlSeconds: number): Promise<boolean> {
    return this.measure('expire', async () => {
      if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
        throw new Error('Redis expire ttlSeconds must be a positive number');
      }
      return (await this.requireReadyClient().expire(key, Math.ceil(ttlSeconds))) === 1;
    });
  }

  async ttl(key: string): Promise<number> {
    return this.measure('ttl', () => this.requireReadyClient().ttl(key));
  }

  async ping(): Promise<string> {
    return this.measure('ping', () => this.requireReadyClient().ping());
  }

  /** Atomic Lua execution seam prepared for upcoming distributed rate limiting / coordination. */
  async eval<T = unknown>(script: string, keys: string[] = [], args: Array<string | number> = []): Promise<T> {
    return this.measure('eval', async () => {
      const reply = await this.requireReadyClient().eval(script, {
        keys,
        arguments: args.map((arg) => String(arg)),
      });
      return reply as T;
    });
  }

  async publish(channel: string, message: string): Promise<number> {
    return this.measure('publish', async () => {
      const client = this.requireReadyClient();
      if (!client.publish) {
        throw new ServiceUnavailableError('Redis client does not support Pub/Sub publish');
      }
      return client.publish(channel, message);
    });
  }

  private async measure<T>(operation: string, fn: () => Promise<T>): Promise<T> {
    const startNs = process.hrtime.bigint();
    let errored = false;
    try {
      return await fn();
    } catch (err) {
      errored = true;
      throw err;
    } finally {
      this.onOperation?.(operation, Number(process.hrtime.bigint() - startNs) / 1_000_000, errored);
    }
  }

  async subscribe(channel: string, handler: PubSubMessageHandler): Promise<void> {
    let handlers = this.subscriptions.get(channel);
    if (!handlers) {
      handlers = new Set<PubSubMessageHandler>();
      this.subscriptions.set(channel, handlers);
    }
    handlers.add(handler);

    if (!this.getConfig()?.enabled || this.closing || !this.client?.isReady) {
      return;
    }
    await this.ensureSubscriberConnected();
  }

  private async ensureSubscriberConnected(): Promise<void> {
    const cfg = this.getConfig();
    if (!cfg?.enabled || this.closing || this.subscriptions.size === 0) return;

    if (!this.subscriber) {
      const maxAttempts = cfg.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS;
      const baseDelayMs = cfg.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS;
      const connectTimeout = cfg.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;

      const sub = this.client?.duplicate
        ? this.client.duplicate()
        : this.factory({
            url: cfg.url,
            socket: {
              connectTimeout,
              reconnectStrategy: (retries) => {
                if (this.closing || retries >= maxAttempts) return false;
                return Math.min(MAX_RECONNECT_DELAY_MS, baseDelayMs * (2 ** retries));
              },
            },
          });

      sub.on('error', (err) => {
        if (this.subscriber !== sub) return;
        this.logger.warn('Redis Pub/Sub subscriber error', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
      sub.on('reconnecting', () => {
        if (this.subscriber !== sub || this.closing) return;
        this.subscribedChannels.clear();
        this.logger.warn('Redis Pub/Sub subscriber reconnecting');
      });
      sub.on('ready', () => {
        if (this.subscriber !== sub || this.closing) return;
        void this.syncSubscriptions(sub);
      });
      sub.on('end', () => {
        if (this.subscriber !== sub) return;
        this.subscribedChannels.clear();
      });

      this.subscriber = sub;
      try {
        await sub.connect();
      } catch (err) {
        this.logger.warn('Failed to connect Redis Pub/Sub subscriber', {
          error: err instanceof Error ? err.message : String(err),
        });
        if (sub.isOpen) {
          try {
            sub.destroy();
          } catch {
            // Ignore cleanup failure when subscriber fails to connect.
          }
        }
        if (this.subscriber === sub) {
          this.subscriber = null;
        }
        return;
      }
    }

    if (this.subscriber?.isReady) {
      await this.syncSubscriptions(this.subscriber);
    }
  }

  private async syncSubscriptions(sub: RedisRawClient): Promise<void> {
    if (!sub.subscribe || !sub.isReady || this.closing) return;

    for (const channel of this.subscriptions.keys()) {
      if (this.subscribedChannels.has(channel)) continue;
      this.subscribedChannels.add(channel);
      try {
        await sub.subscribe(channel, this.dispatchPubSubMessage);
      } catch (err) {
        this.subscribedChannels.delete(channel);
        this.logger.warn('Failed to subscribe to Redis channel', {
          channel,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private readonly dispatchPubSubMessage: PubSubMessageHandler = (message, incomingChannel) => {
    const listeners = this.subscriptions.get(incomingChannel);
    if (!listeners) return;
    for (const listener of listeners) {
      try {
        listener(message, incomingChannel);
      } catch (err) {
        this.logger.warn('Pub/Sub listener error', {
          channel: incomingChannel,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  };

  private requireReadyClient(): RedisRawClient {
    const cfg = this.getConfig();
    if (!cfg?.enabled) {
      throw new ServiceUnavailableError('Redis is disabled');
    }
    if (!this.client?.isOpen || !this.client.isReady) {
      throw new ServiceUnavailableError('Redis client is unavailable', { status: this.state, lastError: this.lastError });
    }
    return this.client;
  }

  private attachListeners(client: RedisRawClient): void {
    client.on('ready', () => {
      if (this.client !== client) return;
      this.state = 'connected';
      this.lastError = undefined;
      this.logger.info('Redis connection ready');
    });

    client.on('reconnecting', () => {
      if (this.client !== client || this.closing) return;
      this.state = 'reconnecting';
      this.logger.warn('Redis reconnecting');
    });

    client.on('error', (err) => {
      if (this.client !== client) return;
      const message = err instanceof Error ? err.message : String(err);
      this.lastError = message;
      if (!client.isReady && this.state === 'connected') {
        this.state = 'disconnected';
      }
      this.logger.error('Redis client error', { error: message });
    });

    client.on('end', () => {
      if (this.client !== client) return;
      this.state = this.getConfig()?.enabled ? 'disconnected' : 'disabled';
      if (!this.closing) {
        this.logger.warn('Redis connection closed');
      }
    });
  }
}

async function closeRawClient(client: RedisRawClient | null, logger: Logger): Promise<void> {
  if (!client?.isOpen) return;
  try {
    await Promise.race([
      client.close(),
      new Promise<void>((resolve) => setTimeout(resolve, 1_000).unref?.()),
    ]);
  } catch (err) {
    logger.warn('Graceful Redis close failed, destroying socket', {
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (client.isOpen) {
      client.destroy();
    }
  }
}

export async function withRedisTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new ServiceUnavailableError(message, { timeoutMs })), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
