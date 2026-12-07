import type { RequestContext } from './context.js';

export type NextFunction = () => Promise<void>;
export type MiddlewareFn = (ctx: RequestContext, next: NextFunction) => Promise<void> | void;
export interface Middleware {
  readonly name: string;
  readonly handle: MiddlewareFn;
}
export type MiddlewareInput = Middleware | MiddlewareFn;

/**
 * Onion-style async middleware pipeline supporting ordered execution,
 * short-circuiting (returning without `next()`), and a double-`next()` guard.
 */
export class PipelineEngine {
  private readonly middlewares: Middleware[] = [];

  use(middleware: MiddlewareInput): this {
    this.middlewares.push(normalize(middleware));
    return this;
  }

  async execute(
    ctx: RequestContext,
    routeMiddlewares: readonly MiddlewareInput[] = [],
    terminal?: MiddlewareInput
  ): Promise<void> {
    const stack = [...this.middlewares, ...routeMiddlewares.map(normalize)];
    if (terminal) stack.push(normalize(terminal));

    let lastIndex = -1;
    const dispatch = async (index: number): Promise<void> => {
      if (index <= lastIndex) {
        throw new Error(`next() called multiple times in middleware "${stack[index - 1]?.name ?? 'anonymous'}"`);
      }
      lastIndex = index;
      const current = stack[index];
      if (!current) return;

      let nextCalled = false;
      await current.handle(ctx, async () => {
        nextCalled = true;
        await dispatch(index + 1);
      });

      if (!nextCalled && index < stack.length - 1) {
        ctx.shortCircuited = true;
      }
    };

    await dispatch(0);
  }
}

const normalize = (input: MiddlewareInput): Middleware =>
  typeof input === 'function' ? { name: input.name || 'anonymous', handle: input } : input;
