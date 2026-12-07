import http from 'node:http';
import { describe, expect, it } from 'vitest';
import { createRequestContext } from '../../src/core/context.js';
import { PipelineEngine } from '../../src/core/middleware.js';

function createMockPair() {
  const req = new http.IncomingMessage(null as never);
  req.method = 'GET';
  req.url = '/test';
  req.headers = { host: 'localhost:8080' };
  const res = new http.ServerResponse(req);
  return createRequestContext(req, res);
}

describe('PipelineEngine', () => {
  it('executes global, route, and terminal middlewares in strict onion order', async () => {
    const order: string[] = [];
    const pipeline = new PipelineEngine();

    pipeline.use({
      name: 'outer',
      async handle(_ctx, next) {
        order.push('outer:before');
        await next();
        order.push('outer:after');
      },
    });

    pipeline.use({
      name: 'inner',
      async handle(_ctx, next) {
        order.push('inner:before');
        await next();
        order.push('inner:after');
      },
    });

    const ctx = createMockPair();
    await pipeline.execute(
      ctx,
      [
        {
          name: 'route',
          async handle(_c, next) {
            order.push('route:before');
            await next();
            order.push('route:after');
          },
        },
      ],
      {
        name: 'terminal',
        async handle() {
          order.push('terminal');
        },
      }
    );

    expect(order).toEqual([
      'outer:before',
      'inner:before',
      'route:before',
      'terminal',
      'route:after',
      'inner:after',
      'outer:after',
    ]);
    expect(ctx.shortCircuited).toBe(false);
  });

  it('supports short-circuiting while still unwinding outer middlewares', async () => {
    const order: string[] = [];
    const pipeline = new PipelineEngine();

    pipeline.use({
      name: 'logger',
      async handle(ctx, next) {
        order.push('logger:before');
        try {
          await next();
        } finally {
          order.push(`logger:after:short=${ctx.shortCircuited}`);
        }
      },
    });

    pipeline.use({
      name: 'blocker',
      async handle() {
        order.push('blocker:respond');
        // Intentionally do not call next()
      },
    });

    pipeline.use({
      name: 'unreachable',
      async handle(_ctx, next) {
        order.push('unreachable');
        await next();
      },
    });

    const ctx = createMockPair();
    await pipeline.execute(ctx);

    expect(order).toEqual([
      'logger:before',
      'blocker:respond',
      'logger:after:short=true',
    ]);
  });

  it('propagates downstream errors to outer error boundaries', async () => {
    const pipeline = new PipelineEngine();
    let caughtMessage = '';

    pipeline.use({
      name: 'errorBoundary',
      async handle(_ctx, next) {
        try {
          await next();
        } catch (err) {
          caughtMessage = err instanceof Error ? err.message : String(err);
        }
      },
    });

    pipeline.use({
      name: 'failing',
      async handle() {
        throw new Error('boom');
      },
    });

    await pipeline.execute(createMockPair());
    expect(caughtMessage).toBe('boom');
  });

  it('throws when next() is called multiple times in the same middleware', async () => {
    const pipeline = new PipelineEngine();

    pipeline.use({
      name: 'doubleNext',
      async handle(_ctx, next) {
        await next();
        await next();
      },
    });

    pipeline.use({
      name: 'leaf',
      async handle() {
        // no-op
      },
    });

    await expect(pipeline.execute(createMockPair())).rejects.toThrow(
      'next() called multiple times in middleware "doubleNext"'
    );
  });
});
