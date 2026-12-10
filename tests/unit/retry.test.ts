import http from 'node:http';
import { describe, expect, it } from 'vitest';
import {
  BadGatewayError,
  BadRequestError,
  ClientAbortedError,
  GatewayTimeoutError,
  ServiceUnavailableError,
  UnauthorizedError,
} from '../../src/core/errors.js';
import {
  computeBackoffDelayMs,
  isRequestRetryable,
  isRetryableError,
  RetryableUpstreamStatusError,
  waitForBackoff,
} from '../../src/traffic/retry.js';

function mockReq(headers: http.IncomingHttpHeaders = {}): http.IncomingMessage {
  const req = new http.IncomingMessage(null as never);
  req.headers = headers;
  return req;
}

describe('Retry Helpers', () => {
  it('enforces safe method and bodyless replayability rules', () => {
    expect(isRequestRetryable(mockReq(), 'GET')).toBe(true);
    expect(isRequestRetryable(mockReq(), 'HEAD')).toBe(true);
    expect(isRequestRetryable(mockReq(), 'OPTIONS')).toBe(true);
    expect(isRequestRetryable(mockReq(), 'DELETE')).toBe(true);
    expect(isRequestRetryable(mockReq({ 'content-length': '0' }), 'PUT')).toBe(true);

    // Unsafe methods or requests with bodies must not be retried
    expect(isRequestRetryable(mockReq(), 'POST')).toBe(false);
    expect(isRequestRetryable(mockReq(), 'PATCH')).toBe(false);
    expect(isRequestRetryable(mockReq({ 'content-length': '25' }), 'PUT')).toBe(false);
    expect(isRequestRetryable(mockReq({ 'transfer-encoding': 'chunked' }), 'PUT')).toBe(false);
  });

  it('classifies retryable upstream errors strictly', () => {
    expect(isRetryableError(new BadGatewayError())).toBe(true);
    expect(isRetryableError(new GatewayTimeoutError())).toBe(true);
    expect(isRetryableError(new RetryableUpstreamStatusError(502, 'svc'))).toBe(true);
    expect(isRetryableError(new RetryableUpstreamStatusError(503, 'svc'))).toBe(true);
    expect(isRetryableError(new RetryableUpstreamStatusError(504, 'svc'))).toBe(true);

    expect(isRetryableError(new RetryableUpstreamStatusError(500, 'svc'))).toBe(false);
    expect(isRetryableError(new ClientAbortedError())).toBe(false);
    expect(isRetryableError(new UnauthorizedError())).toBe(false);
    expect(isRetryableError(new BadRequestError())).toBe(false);
    expect(isRetryableError(new ServiceUnavailableError())).toBe(false);
  });

  it('computes bounded exponential backoff with jitter and cancels waits on abort', async () => {
    // Min jitter (random = 0) and max jitter (random ~ 1)
    expect(computeBackoffDelayMs(0, 50, 500, () => 0)).toBe(25);
    expect(computeBackoffDelayMs(0, 50, 500, () => 0.999)).toBe(49);
    expect(computeBackoffDelayMs(2, 50, 500, () => 0)).toBe(100); // 50 * 4 = 200 -> 0.5 * 200
    expect(computeBackoffDelayMs(10, 50, 500, () => 0)).toBe(250); // capped at maxDelayMs=500

    const controller = new AbortController();
    const pending = waitForBackoff(5_000, controller.signal);
    controller.abort(new GatewayTimeoutError('Deadline expired'));
    await expect(pending).rejects.toThrow(GatewayTimeoutError);
  });
});
