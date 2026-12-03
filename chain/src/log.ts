/** One-line structured logs to stderr, so `journalctl -u` and docker logs stay readable. */

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface Logger {
  readonly scope: string;
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  child(scope: string): Logger;
}

export function isLogLevel(value: string | undefined): value is LogLevel {
  return value === "debug" || value === "info" || value === "warn" || value === "error";
}

export function createLogger(level: LogLevel = "info", scope = "node"): Logger {
  const threshold = LEVEL_ORDER[isLogLevel(level) ? level : defaultLevel()];

  const emit = (entryLevel: LogLevel, message: string, fields?: Record<string, unknown>) => {
    if (LEVEL_ORDER[entryLevel] < threshold) return;
    const line = `${new Date().toISOString()} ${entryLevel.toUpperCase().padEnd(5)} [${scope}] ${message}`;
    process.stderr.write(fields ? `${line} ${JSON.stringify(fields)}\n` : `${line}\n`);
  };

  return {
    scope,
    debug: (message, fields) => emit("debug", message, fields),
    info: (message, fields) => emit("info", message, fields),
    warn: (message, fields) => emit("warn", message, fields),
    error: (message, fields) => emit("error", message, fields),
    child: (childScope: string) => createLogger(level, `${scope}:${childScope}`),
  };
}

/** A logger for `scope` at the level this process was configured with. */
export function loggerFor(scope: string): Logger {
  return createLogger(defaultLevel(), scope);
}

export function defaultLevel(): LogLevel {
  const value = process.env.CHAIN_LOG_LEVEL;
  return isLogLevel(value) ? value : "info";
}

/** A logger that discards everything, for tests. */
export const silentLogger: Logger = {
  scope: "silent",
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => silentLogger,
};
