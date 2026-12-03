import { ZodError } from "zod";

export const ErrorCode = {
  ENV_VALIDATION_ERROR: "ENV_VALIDATION_ERROR",
  VALIDATION_ERROR: "VALIDATION_ERROR",
  FILE_IO_ERROR: "FILE_IO_ERROR",
  DATA_PARSING_ERROR: "DATA_PARSING_ERROR",
  EXTERNAL_API_ERROR: "EXTERNAL_API_ERROR",
  RATE_LIMIT_ERROR: "RATE_LIMIT_ERROR",
  TIMEOUT_ERROR: "TIMEOUT_ERROR",
  CONFIGURATION_ERROR: "CONFIGURATION_ERROR",
  PIPELINE_ERROR: "PIPELINE_ERROR",
  UNKNOWN_ERROR: "UNKNOWN_ERROR",
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export interface AppErrorOptions {
  code: ErrorCode;
  statusCode?: number;
  isRetryable?: boolean;
  context?: Record<string, unknown>;
  cause?: unknown;
}

const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const RETRYABLE_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

/**
 * Base application error providing structured metadata, retryability flags,
 * and safe serialization for logging.
 */
export class AppError extends Error {
  public readonly code: ErrorCode;
  public readonly statusCode: number | undefined;
  public readonly isRetryable: boolean;
  public readonly context: Record<string, unknown> | undefined;
  public readonly timestamp: string;

  constructor(message: string, options: AppErrorOptions) {
    super(message, { cause: options.cause });
    this.name = new.target.name;
    this.code = options.code;
    this.statusCode = options.statusCode;
    this.isRetryable = options.isRetryable ?? false;
    this.context = options.context;
    this.timestamp = new Date().toISOString();
    Object.setPrototypeOf(this, new.target.prototype);
  }

  public toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      message: this.message,
      code: this.code,
      statusCode: this.statusCode,
      isRetryable: this.isRetryable,
      context: this.context,
      timestamp: this.timestamp,
    };
  }
}

export class EnvValidationError extends AppError {
  public readonly fieldErrors: Record<string, string[]>;

  constructor(message: string, fieldErrors: Record<string, string[]>, cause?: unknown) {
    super(message, {
      code: ErrorCode.ENV_VALIDATION_ERROR,
      isRetryable: false,
      context: { fieldErrors },
      cause,
    });
    this.fieldErrors = fieldErrors;
  }
}

export class ValidationError extends AppError {
  public readonly issues: unknown;

  constructor(message: string, issues?: unknown, context?: Record<string, unknown>, cause?: unknown) {
    super(message, {
      code: ErrorCode.VALIDATION_ERROR,
      isRetryable: false,
      context: { ...context, issues },
      cause,
    });
    this.issues = issues;
  }
}

export class FileIoError extends AppError {
  public readonly filePath: string;

  constructor(message: string, filePath: string, cause?: unknown) {
    super(message, {
      code: ErrorCode.FILE_IO_ERROR,
      isRetryable: false,
      context: { filePath },
      cause,
    });
    this.filePath = filePath;
  }
}

export class ExternalApiError extends AppError {
  public readonly provider: string;

  constructor(
    message: string,
    options: {
      provider: string;
      statusCode?: number;
      isRetryable?: boolean;
      context?: Record<string, unknown>;
      cause?: unknown;
    },
  ) {
    const inferredRetryable =
      options.isRetryable ??
      (options.statusCode !== undefined && RETRYABLE_HTTP_STATUSES.has(options.statusCode));

    super(message, {
      code: ErrorCode.EXTERNAL_API_ERROR,
      statusCode: options.statusCode,
      isRetryable: inferredRetryable,
      context: { provider: options.provider, ...options.context },
      cause: options.cause,
    });
    this.provider = options.provider;
  }
}

export class RateLimitError extends ExternalApiError {
  public readonly retryAfterMs: number | undefined;

  constructor(
    message: string,
    options: {
      provider: string;
      retryAfterMs?: number;
      context?: Record<string, unknown>;
      cause?: unknown;
    },
  ) {
    super(message, {
      provider: options.provider,
      statusCode: 429,
      isRetryable: true,
      context: { retryAfterMs: options.retryAfterMs, ...options.context },
      cause: options.cause,
    });
    this.retryAfterMs = options.retryAfterMs;
  }
}

export class PipelineError extends AppError {
  public readonly stage: string;

  constructor(
    message: string,
    options: {
      stage: string;
      isRetryable?: boolean;
      context?: Record<string, unknown>;
      cause?: unknown;
    },
  ) {
    super(message, {
      code: ErrorCode.PIPELINE_ERROR,
      isRetryable: options.isRetryable ?? false,
      context: { stage: options.stage, ...options.context },
      cause: options.cause,
    });
    this.stage = options.stage;
  }
}

interface AxiosLikeError {
  isAxiosError?: boolean;
  message: string;
  code?: string;
  response?: {
    status?: number;
    headers?: Record<string, unknown>;
    data?: unknown;
  };
  config?: {
    url?: string;
    method?: string;
  };
}

function formatAxiosResponseBody(data: unknown): string | undefined {
  if (data === undefined || data === null) return undefined;
  if (Buffer.isBuffer(data) || data instanceof ArrayBuffer) {
    const text = Buffer.from(data as ArrayBuffer).toString("utf8").trim();
    return text ? text.slice(0, 500) : undefined;
  }
  if (typeof data === "string") {
    return data.trim().slice(0, 500);
  }
  try {
    return JSON.stringify(data).slice(0, 500);
  } catch {
    return undefined;
  }
}

function isAxiosLikeError(error: unknown): error is AxiosLikeError {
  return (
    typeof error === "object" &&
    error !== null &&
    "isAxiosError" in error &&
    (error as AxiosLikeError).isAxiosError === true
  );
}

function getErrorCodeProperty(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function getStatusCodeProperty(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  if ("statusCode" in error && typeof (error as { statusCode?: unknown }).statusCode === "number") {
    return (error as { statusCode: number }).statusCode;
  }
  if ("status" in error && typeof (error as { status?: unknown }).status === "number") {
    return (error as { status: number }).status;
  }
  return undefined;
}

function parseRetryAfterMs(headers?: Record<string, unknown>): number | undefined {
  if (!headers) return undefined;
  const raw = headers["retry-after"] ?? headers["Retry-After"];
  if (typeof raw !== "string" && typeof raw !== "number") return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const dateMs = Date.parse(String(raw));
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return undefined;
}

function extractRetryAfterFromMessage(message: string): number | undefined {
  const retryInMatch = /retry in\s+(\d+(?:\.\d+)?)\s*s/i.exec(message);
  if (retryInMatch && retryInMatch[1]) {
    return Math.ceil(Number(retryInMatch[1]) * 1000);
  }
  const retryDelayMatch = /"retryDelay"\s*:\s*"(\d+)s"/i.exec(message);
  if (retryDelayMatch && retryDelayMatch[1]) {
    return Math.ceil(Number(retryDelayMatch[1]) * 1000);
  }
  return undefined;
}

/**
 * Converts an arbitrary thrown value into a structured AppError.
 */
export function normalizeError(error: unknown, fallbackContext?: Record<string, unknown>): AppError {
  if (error instanceof AppError) {
    return error;
  }

  if (error instanceof ZodError) {
    return new ValidationError("Schema validation failed", error.issues, fallbackContext, error);
  }

  if (isAxiosLikeError(error)) {
    const status = error.response?.status;
    const provider = String(fallbackContext?.provider ?? "http");
    if (status === 429) {
      return new RateLimitError(error.message, {
        provider,
        retryAfterMs: parseRetryAfterMs(error.response?.headers),
        context: {
          axiosCode: error.code,
          url: error.config?.url,
          method: error.config?.method,
          ...fallbackContext,
        },
        cause: error,
      });
    }

    const networkRetryable = error.code !== undefined && TRANSIENT_NETWORK_CODES.has(error.code);
    const statusRetryable = status !== undefined && RETRYABLE_HTTP_STATUSES.has(status);
    const bodyDetail = formatAxiosResponseBody(error.response?.data);
    const fullMessage = bodyDetail ? `${error.message}: ${bodyDetail}` : error.message;
    return new ExternalApiError(fullMessage, {
      provider,
      statusCode: status,
      isRetryable: networkRetryable || statusRetryable,
      context: {
        axiosCode: error.code,
        url: error.config?.url,
        method: error.config?.method,
        ...fallbackContext,
      },
      cause: error,
    });
  }

  if (error instanceof Error) {
    const errCode = getErrorCodeProperty(error) ?? getErrorCodeProperty(error.cause);
    const statusCode = getStatusCodeProperty(error);
    const isFetchNetworkError =
      error.name === "TypeError" && error.message.toLowerCase().includes("fetch failed");
    const isNetworkTransient =
      isFetchNetworkError || (errCode !== undefined && TRANSIENT_NETWORK_CODES.has(errCode));
    const isStatusTransient = statusCode !== undefined && RETRYABLE_HTTP_STATUSES.has(statusCode);
    const isTimeoutName = error.name === "TimeoutError" || error.name === "AbortError";
    const provider = String(fallbackContext?.provider ?? "external");

    if (statusCode === 429) {
      const retryAfterMs = extractRetryAfterFromMessage(error.message);
      const isZeroQuota = /limit:\s*0\b/i.test(error.message);
      const isLongCooldown = retryAfterMs !== undefined && retryAfterMs > 120_000;
      const err = new RateLimitError(error.message, {
        provider,
        retryAfterMs,
        context: {
          errorName: error.name,
          errCode,
          isZeroQuota,
          ...fallbackContext,
        },
        cause: error,
      });
      if (isZeroQuota || isLongCooldown) {
        return new ExternalApiError(error.message, {
          provider,
          statusCode: 429,
          isRetryable: false,
          context: {
            errorName: error.name,
            errCode,
            isZeroQuota,
            retryAfterMs,
            ...fallbackContext,
          },
          cause: error,
        });
      }
      return err;
    }

    if (isNetworkTransient || isStatusTransient || isTimeoutName || statusCode !== undefined) {
      return new AppError(error.message, {
        code: isTimeoutName ? ErrorCode.TIMEOUT_ERROR : ErrorCode.EXTERNAL_API_ERROR,
        statusCode,
        isRetryable: (isNetworkTransient || isStatusTransient || isTimeoutName) && error.name !== "AbortError",
        context: { errorName: error.name, errCode, ...fallbackContext },
        cause: error,
      });
    }

    return new AppError(error.message, {
      code: ErrorCode.UNKNOWN_ERROR,
      statusCode,
      isRetryable: false,
      context: { errorName: error.name, errCode, ...fallbackContext },
      cause: error,
    });
  }

  return new AppError(typeof error === "string" ? error : "An unexpected unknown error occurred", {
    code: ErrorCode.UNKNOWN_ERROR,
    isRetryable: false,
    context: { rawType: typeof error, ...fallbackContext },
    cause: error,
  });
}

/**
 * Determines whether an unknown error represents a transient failure safe to retry.
 */
export function isRetryableError(error: unknown): boolean {
  if (error instanceof AppError) {
    return error.isRetryable;
  }
  return normalizeError(error).isRetryable;
}

/**
 * Formats any error into a log-safe structured object for Pino.
 */
export function formatErrorForLog(error: unknown): Record<string, unknown> {
  const normalized = normalizeError(error);
  return {
    ...normalized.toJSON(),
    stack: normalized.stack,
  };
}
