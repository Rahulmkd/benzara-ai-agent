import { describe, expect, it, vi } from "vitest";
import { ExternalApiError, RateLimitError } from "../src/utils/errors.js";
import { calculateBackoffDelay, withRetry } from "../src/utils/retry.js";

describe("retry utility", () => {
  it("computes deterministic exponential backoff without jitter", () => {
    expect(calculateBackoffDelay(1, 500, 10000, 2, false)).toBe(500);
    expect(calculateBackoffDelay(2, 500, 10000, 2, false)).toBe(1000);
    expect(calculateBackoffDelay(3, 500, 10000, 2, false)).toBe(2000);
    expect(calculateBackoffDelay(6, 500, 10000, 2, false)).toBe(10000);
  });

  it("retries transient errors and resolves when a subsequent attempt succeeds", async () => {
    const onRetry = vi.fn();
    let calls = 0;

    const result = await withRetry(
      async () => {
        calls++;
        if (calls < 3) {
          throw new ExternalApiError("Temporary outage", {
            provider: "gemini",
            statusCode: 503,
          });
        }
        return "ok";
      },
      {
        maxAttempts: 4,
        initialDelayMs: 1,
        maxDelayMs: 5,
        jitter: false,
        onRetry,
      },
    );

    expect(result).toBe("ok");
    expect(calls).toBe(3);
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it("does not retry non-retryable errors", async () => {
    let calls = 0;

    await expect(
      withRetry(
        async () => {
          calls++;
          throw new ExternalApiError("Invalid API key", {
            provider: "gemini",
            statusCode: 401,
          });
        },
        { maxAttempts: 3, initialDelayMs: 1 },
      ),
    ).rejects.toThrowError("Invalid API key");

    expect(calls).toBe(1);
  });

  it("respects RateLimitError retryAfterMs bounded by maxDelayMs", async () => {
    const observedDelays: number[] = [];
    let calls = 0;

    await withRetry(
      async () => {
        calls++;
        if (calls === 1) {
          throw new RateLimitError("Rate limited", {
            provider: "serper",
            retryAfterMs: 25,
          });
        }
        return "done";
      },
      {
        maxAttempts: 2,
        initialDelayMs: 1,
        maxDelayMs: 20,
        jitter: false,
        onRetry: (ctx) => observedDelays.push(ctx.delayMs),
      },
    );

    expect(observedDelays).toEqual([20]);
  });
});
