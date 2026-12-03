import type { Logger } from "pino";
import { AppError, RateLimitError, isRetryableError, normalizeError } from "./errors.js";

export interface RetryContext {
  error: AppError;
  attempt: number;
  maxAttempts: number;
  delayMs: number;
}

export interface RetryOptions {
  /** Total attempts including the initial call (must be >= 1). Default: 3 */
  maxAttempts?: number;
  /** Base delay in milliseconds before the first retry. Default: 500 */
  initialDelayMs?: number;
  /** Maximum cap on delay in milliseconds. Default: 15000 */
  maxDelayMs?: number;
  /** Exponential multiplier per attempt. Default: 2 */
  backoffFactor?: number;
  /** Adds randomized full jitter to spread retry traffic. Default: true */
  jitter?: boolean;
  /** Custom predicate to decide if a thrown error should be retried. */
  shouldRetry?: (error: unknown, attempt: number) => boolean;
  /** Optional hook invoked right before sleeping for the next attempt. */
  onRetry?: (context: RetryContext) => void;
  /** Optional AbortSignal to cancel pending retries. */
  signal?: AbortSignal;
  /** Descriptive operation label for structured logs. */
  operationName?: string;
  /** Optional Pino logger instance for retry warning logs. */
  logger?: Logger;
}

/**
 * Computes exponential backoff delay for a given 1-based failed attempt number.
 */
export function calculateBackoffDelay(
  attempt: number,
  initialDelayMs: number,
  maxDelayMs: number,
  backoffFactor: number,
  jitter: boolean,
  randomFn: () => number = Math.random,
): number {
  const exponent = Math.max(0, attempt - 1);
  const rawDelay = Math.min(maxDelayMs, initialDelayMs * Math.pow(backoffFactor, exponent));
  if (!jitter) {
    return Math.round(rawDelay);
  }
  // Equal jitter: guarantees at least 50% of the backoff while spreading retries
  const half = rawDelay / 2;
  return Math.round(half + randomFn() * half);
}

/**
 * Sleeps for `ms` milliseconds, rejecting immediately if `signal` aborts.
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error("Operation aborted"));
  }

  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Operation aborted"));
    };

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Executes an async operation with exponential backoff retries on transient failures.
 */
export async function withRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const initialDelayMs = Math.max(0, options.initialDelayMs ?? 500);
  const maxDelayMs = Math.max(initialDelayMs, options.maxDelayMs ?? 15_000);
  const backoffFactor = Math.max(1, options.backoffFactor ?? 2);
  const jitter = options.jitter ?? true;
  const shouldRetry = options.shouldRetry ?? isRetryableError;
  const operationName = options.operationName ?? "operation";

  let lastError: AppError | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (options.signal?.aborted) {
      throw normalizeError(options.signal.reason ?? new Error(`${operationName} aborted`), {
        operationName,
        attempt,
      });
    }

    try {
      return await operation(attempt);
    } catch (rawError) {
      const normalized = normalizeError(rawError, { operationName, attempt });
      lastError = normalized;

      const hasMoreAttempts = attempt < maxAttempts;
      if (!hasMoreAttempts || !shouldRetry(normalized, attempt)) {
        throw normalized;
      }

      const computedDelay = calculateBackoffDelay(
        attempt,
        initialDelayMs,
        maxDelayMs,
        backoffFactor,
        jitter,
      );

      const delayMs =
        normalized instanceof RateLimitError && normalized.retryAfterMs !== undefined
          ? Math.min(maxDelayMs, Math.max(computedDelay, normalized.retryAfterMs))
          : computedDelay;

      options.logger?.warn(
        {
          operationName,
          attempt,
          maxAttempts,
          delayMs,
          errorCode: normalized.code,
          statusCode: normalized.statusCode,
          errorMessage: normalized.message,
        },
        `Retrying ${operationName} after transient failure`,
      );

      options.onRetry?.({
        error: normalized,
        attempt,
        maxAttempts,
        delayMs,
      });

      await sleep(delayMs, options.signal);
    }
  }

  throw lastError ?? new Error(`${operationName} failed after ${maxAttempts} attempts`);
}
