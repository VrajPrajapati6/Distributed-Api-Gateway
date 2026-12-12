export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };
const REDACTED_KEYS = new Set(['authorization', 'x-api-key', 'password', 'secret', 'token', 'cookie', 'set-cookie']);

/** Minimal structured JSON logger; swap behind the `Logger` interface in later phases. */
export class StructuredLogger implements Logger {
  constructor(
    private readonly level: LogLevel = 'info',
    private readonly bindings: Record<string, unknown> = {}
  ) {}

  debug(msg: string, fields?: Record<string, unknown>) { this.emit('debug', msg, fields); }
  info(msg: string, fields?: Record<string, unknown>) { this.emit('info', msg, fields); }
  warn(msg: string, fields?: Record<string, unknown>) { this.emit('warn', msg, fields); }
  error(msg: string, fields?: Record<string, unknown>) { this.emit('error', msg, fields); }

  private emit(level: Exclude<LogLevel, 'silent'>, message: string, fields?: Record<string, unknown>): void {
    if (RANK[level] < RANK[this.level]) return;
    const line = JSON.stringify(
      { timestamp: new Date().toISOString(), level, message, ...this.bindings, ...fields },
      (k, v) => {
        if (REDACTED_KEYS.has(k.toLowerCase())) return '[REDACTED]';
        if (v instanceof Error) return { name: v.name, message: v.message, stack: v.stack };
        if (typeof v === 'bigint') return v.toString();
        return v;
      }
    );
    (level === 'error' || level === 'warn' ? process.stderr : process.stdout).write(`${line}\n`);
  }
}
