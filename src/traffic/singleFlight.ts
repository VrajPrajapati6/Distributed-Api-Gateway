import { createHash, randomUUID } from 'node:crypto';
import { ClientAbortedError, GatewayTimeoutError } from '../core/errors.js';
import { withRedisTimeout, type RedisClientManager } from '../infra/redis.js';

export const ACQUIRE_LOCK_LUA = `
if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', tonumber(ARGV[2])) then
  return 1
end
return 0
`.trim();

export const RELEASE_LOCK_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`.trim();

export function buildDistributedLockKey(cacheKey: string): string {
  return `sf:${createHash('sha256').update(cacheKey).digest('hex')}`;
}

/** Coordinates cross-instance cache misses and refreshes with bounded, ownership-checked Redis locks. */
export class DistributedLock {
  constructor(
    private readonly redis: Pick<RedisClientManager, 'eval'>,
    private readonly commandTimeoutMs = 1_000
  ) {}

  async tryAcquire(cacheKey: string, ttlMs: number): Promise<string | null> {
    const token = randomUUID();
    const lockKey = buildDistributedLockKey(cacheKey);
    const reply = await withRedisTimeout(
      this.redis.eval(ACQUIRE_LOCK_LUA, [lockKey], [token, ttlMs]),
      this.commandTimeoutMs,
      'Distributed coordination lock acquire timed out'
    );
    return Number(reply) === 1 ? token : null;
  }

  async release(cacheKey: string, token: string): Promise<boolean> {
    const lockKey = buildDistributedLockKey(cacheKey);
    try {
      const reply = await withRedisTimeout(
        this.redis.eval(RELEASE_LOCK_LUA, [lockKey], [token]),
        this.commandTimeoutMs,
        'Distributed coordination lock release timed out'
      );
      return Number(reply) === 1;
    } catch {
      return false;
    }
  }
}

export function sleepWithAbort(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(toAbortError(signal.reason));
  }
  if (delayMs <= 0) return Promise.resolve();

  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(toAbortError(signal.reason));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

interface InFlightEntry {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

/** Coordinates single-flight miss deduplication and background SWR refreshes by cache key. */
export class SingleFlightCoordinator {
  private readonly flights = new Map<string, InFlightEntry>();
  private readonly refreshes = new Map<string, Promise<void>>();
  private readonly shutdownController = new AbortController();

  get inFlightCount(): number {
    return this.flights.size;
  }

  get refreshCount(): number {
    return this.refreshes.size;
  }

  get shutdownSignal(): AbortSignal {
    return this.shutdownController.signal;
  }

  /**
   * Claims leadership for `key` if no flight is active; returns `true` for the leader,
   * or waits for the current flight (respecting caller abort and deadline) and returns `false`.
   */
  acquireOrWait(
    key: string,
    signal: AbortSignal,
    getRemainingTimeoutMs: () => number
  ): { isLeader: true; release(): void } | { isLeader: false; wait(): Promise<void> } {
    const existing = this.flights.get(key);
    if (!existing) {
      let resolveFn!: () => void;
      const promise = new Promise<void>((resolve) => {
        resolveFn = resolve;
      });
      promise.catch(() => {});
      const entry: InFlightEntry = { promise, resolve: resolveFn };
      this.flights.set(key, entry);

      let released = false;
      return {
        isLeader: true,
        release: () => {
          if (released) return;
          released = true;
          if (this.flights.get(key) === entry) {
            this.flights.delete(key);
          }
          entry.resolve();
        },
      };
    }

    return {
      isLeader: false,
      wait: () => waitWithAbortAndTimeout(existing.promise, signal, getRemainingTimeoutMs()),
    };
  }

  /** Schedules at most one background SWR refresh per cache key, cancelled on shutdown. */
  triggerBackgroundRefresh(key: string, run: (signal: AbortSignal) => Promise<void>): boolean {
    if (this.shutdownController.signal.aborted || this.refreshes.has(key) || this.flights.has(key)) {
      return false;
    }

    const refreshPromise = run(this.shutdownController.signal)
      .catch(() => {
        // Refresh errors keep existing stale data until its original deadline without unhandled rejections.
      })
      .finally(() => {
        if (this.refreshes.get(key) === refreshPromise) {
          this.refreshes.delete(key);
        }
      });

    this.refreshes.set(key, refreshPromise);
    return true;
  }

  /** Cancels active background refreshes and awaits their settlement during shutdown. */
  async shutdown(timeoutMs = 2_000): Promise<void> {
    if (!this.shutdownController.signal.aborted) {
      this.shutdownController.abort(new ClientAbortedError('Gateway shutting down'));
    }
    if (this.refreshes.size === 0) return;

    await Promise.race([
      Promise.allSettled(Array.from(this.refreshes.values())),
      new Promise<void>((r) => setTimeout(r, timeoutMs).unref?.()),
    ]);
  }
}

function waitWithAbortAndTimeout(
  target: Promise<void>,
  signal: AbortSignal,
  timeoutMs: number
): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(toAbortError(signal.reason));
  }
  if (timeoutMs <= 0) {
    return Promise.reject(new GatewayTimeoutError('Request exceeded timeout while waiting for in-flight cache miss'));
  }

  return new Promise<void>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(toAbortError(signal.reason));
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new GatewayTimeoutError('Request exceeded timeout while waiting for in-flight cache miss'));
    }, timeoutMs);
    timer.unref?.();

    signal.addEventListener('abort', onAbort, { once: true });

    target.then(
      () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      },
      () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      }
    );
  });
}

const toAbortError = (reason: unknown): Error =>
  reason instanceof GatewayTimeoutError || reason instanceof ClientAbortedError
    ? reason
    : new ClientAbortedError('Request aborted while waiting for cache', reason);
