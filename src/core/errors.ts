export class GatewayError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly expose: boolean;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    statusCode: number,
    code: string,
    opts?: { expose?: boolean; details?: Record<string, unknown>; cause?: unknown }
  ) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = new.target.name;
    this.statusCode = statusCode;
    this.code = code;
    this.expose = opts?.expose ?? statusCode < 500;
    this.details = opts?.details;
  }
}

export class BadRequestError extends GatewayError {
  constructor(message = 'Malformed HTTP request', details?: Record<string, unknown>, cause?: unknown) {
    super(message, 400, 'BAD_REQUEST', { expose: true, details, cause });
  }
}

export class UnauthorizedError extends GatewayError {
  constructor(message = 'Authentication required', details?: Record<string, unknown>) {
    super(message, 401, 'UNAUTHORIZED', { expose: true, details });
  }
}

export class ForbiddenError extends GatewayError {
  constructor(message = 'Insufficient permissions', details?: Record<string, unknown>) {
    super(message, 403, 'FORBIDDEN', { expose: true, details });
  }
}

export class RouteNotFoundError extends GatewayError {
  constructor(path: string, method: string) {
    super(`No route matched ${method} ${path}`, 404, 'ROUTE_NOT_FOUND', { details: { path, method } });
  }
}

export class MethodNotAllowedError extends GatewayError {
  constructor(path: string, method: string, readonly allowedMethods: string[]) {
    super(`Method ${method} is not allowed for ${path}`, 405, 'METHOD_NOT_ALLOWED', {
      details: { path, method, allowedMethods },
    });
  }
}

export class TooManyRequestsError extends GatewayError {
  constructor(
    readonly retryAfterSeconds: number,
    message = 'Rate limit exceeded',
    details?: Record<string, unknown>
  ) {
    super(message, 429, 'RATE_LIMIT_EXCEEDED', { expose: true, details });
  }
}

export class BadGatewayError extends GatewayError {
  constructor(message = 'Upstream service request failed', details?: Record<string, unknown>, cause?: unknown) {
    super(message, 502, 'BAD_GATEWAY', { expose: true, details, cause });
  }
}

export class ServiceUnavailableError extends GatewayError {
  constructor(message = 'No healthy upstream instance available', details?: Record<string, unknown>) {
    super(message, 503, 'SERVICE_UNAVAILABLE', { expose: true, details });
  }
}

export class GatewayTimeoutError extends GatewayError {
  constructor(message = 'Upstream request timed out', details?: Record<string, unknown>, cause?: unknown) {
    super(message, 504, 'GATEWAY_TIMEOUT', { expose: true, details, cause });
  }
}

export class ClientAbortedError extends GatewayError {
  constructor(message = 'Client closed connection before response completed', cause?: unknown) {
    super(message, 499, 'CLIENT_ABORTED', { expose: false, cause });
  }
}
