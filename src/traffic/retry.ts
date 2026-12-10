import type { IncomingMessage } from 'node:http';
import {
  BadGatewayError,
  ClientAbortedError,
  GatewayError,
  GatewayTimeoutError,
} from '../core/errors.js';

const RETRYABLE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']);
export const RETRYABLE_UPSTREAM_STATUSES = new Set([502, 503, 504]);

/** Internal error raised when an intermediate attempt receives a retryable 502/503/504 status. */
export class RetryableUpstreamStatusError extends GatewayError {
  constructor(statusCode: number, serviceName: string) {
    super(`Upstream "${serviceName}" returned HTTP ${statusCode}`, statusCode, statusCode === 503 ? 'SERVICE_UNAVAILABLE' : statusCode === 504 ? 'GATEWAY_TIMEOUT' : 'BAD_GATEWAY', {
      expose: true,
      details: { serviceName, statusCode },
    });
  }
}

export function isRequestRetryable(req: IncomingMessage, method: string): boolean {
  if (!RETRYABLE_METHODS.has(method.toUpperCase())) return false;
  if (req.headers['transfer-encoding'] !== undefined) return false;
  const contentLength = req.headers['content-length'];
  if (contentLength !== undefined) {
    const parsed = Number(contentLength);
    if (!Number.isFinite(parsed) || parsed > 0) return false;
  }
  return true;
}

export function isRetryableError(err: unknown): boolean {
  if (err instanceof ClientAbortedError) return false;
  if (err instanceof BadGatewayError || err instanceof GatewayTimeoutError) return true;
  if (err instanceof RetryableUpstreamStatusError) return RETRYABLE_UPSTREAM_STATUSES.has(err.statusCode);
  return false;
}

export function computeBackoffDelayMs(
  retryIndex: number,
  baseDelayMs: number,
  maxDelayMs: number,
  random: () => number = Math.random
): number {
  const exp = Math.min(maxDelayMs, baseDelayMs * (2 ** retryIndex));
  return Math.floor(exp * 0.5 + random() * (exp * 0.5));
}

export function waitForBackoff(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new ClientAbortedError('Request aborted'));
  }
  if (delayMs <= 0) return Promise.resolve();

  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new ClientAbortedError('Aborted during retry backoff'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
