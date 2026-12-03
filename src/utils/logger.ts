import fs from "node:fs";
import path from "node:path";
import pino, { type DestinationStream, type Logger, type LoggerOptions } from "pino";

export type LogLevel = "fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent";

export interface CreateLoggerOptions {
  level?: LogLevel;
  nodeEnv?: "development" | "production" | "test";
  serviceName?: string;
  logFilePath?: string;
  pretty?: boolean;
}

const REDACTED_FIELDS = [
  "apiKey",
  "*.apiKey",
  "GEMINI_API_KEY",
  "IMAGE_API_KEY",
  "SEARCH_API_KEY",
  "authorization",
  "*.authorization",
  "headers.authorization",
  "headers['x-api-key']",
  "headers['x-goog-api-key']",
];

function resolveDefaultLevel(nodeEnv: string): LogLevel {
  if (nodeEnv === "test") return "silent";
  if (nodeEnv === "production") return "info";
  return "debug";
}

/**
 * Creates a configured Pino logger instance with secret redaction,
 * optional file output, and structured JSON formatting.
 */
export function createLogger(options: CreateLoggerOptions = {}): Logger {
  const nodeEnv = options.nodeEnv ?? (process.env.NODE_ENV as CreateLoggerOptions["nodeEnv"]) ?? "development";
  const level = options.level ?? (process.env.LOG_LEVEL as LogLevel | undefined) ?? resolveDefaultLevel(nodeEnv);
  const serviceName = options.serviceName ?? "benzara-ai-agent";

  const pinoOptions: LoggerOptions = {
    name: serviceName,
    level,
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: REDACTED_FIELDS,
      censor: "[REDACTED]",
    },
    base: {
      service: serviceName,
      env: nodeEnv,
    },
  };

  const streams: Array<{ level?: LogLevel; stream: DestinationStream }> = [];

  const usePretty = options.pretty ?? (nodeEnv === "development" && Boolean(process.stdout.isTTY));
  if (usePretty) {
    const prettyTransport = pino.transport({
      target: "pino-pretty",
      options: {
        colorize: true,
        translateTime: "SYS:yyyy-mm-dd HH:MM:ss.l",
        ignore: "pid,hostname,service,env",
      },
    });
    streams.push({ level, stream: prettyTransport as DestinationStream });
  } else {
    streams.push({ level, stream: pino.destination({ dest: 1, sync: false }) });
  }

  if (options.logFilePath && nodeEnv !== "test") {
    const dir = path.dirname(options.logFilePath);
    fs.mkdirSync(dir, { recursive: true });
    streams.push({
      level,
      stream: pino.destination({ dest: options.logFilePath, append: true, sync: false }),
    });
  }

  if (streams.length === 1 && streams[0]) {
    return pino(pinoOptions, streams[0].stream);
  }

  return pino(pinoOptions, pino.multistream(streams));
}

let rootLogger: Logger | undefined;

/**
 * Initializes or replaces the singleton root logger.
 */
export function initLogger(options: CreateLoggerOptions = {}): Logger {
  rootLogger = createLogger(options);
  return rootLogger;
}

/**
 * Returns the shared application logger, lazily initializing with defaults if needed.
 */
export function getLogger(): Logger {
  if (!rootLogger) {
    rootLogger = createLogger({
      logFilePath: process.env.NODE_ENV === "test" ? undefined : path.resolve("logs", "agent.log"),
    });
  }
  return rootLogger;
}

/**
 * Creates a scoped child logger with contextual bindings (e.g. component, sku, stage).
 */
export function createChildLogger(bindings: Record<string, unknown>, parent?: Logger): Logger {
  return (parent ?? getLogger()).child(bindings);
}
