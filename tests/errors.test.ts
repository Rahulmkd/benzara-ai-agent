import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AppError,
  ErrorCode,
  ExternalApiError,
  RateLimitError,
  ValidationError,
  isRetryableError,
  normalizeError,
} from "../src/utils/errors.js";

describe("errors", () => {
  it("marks 429 and 5xx ExternalApiError instances as retryable and 4xx as non-retryable", () => {
    const rateLimited = new RateLimitError("Too many requests", {
      provider: "gemini",
      retryAfterMs: 2000,
    });
    const serverErr = new ExternalApiError("Bad gateway", {
      provider: "serper",
      statusCode: 502,
    });
    const clientErr = new ExternalApiError("Unauthorized", {
      provider: "gemini",
      statusCode: 401,
    });

    expect(isRetryableError(rateLimited)).toBe(true);
    expect(isRetryableError(serverErr)).toBe(true);
    expect(isRetryableError(clientErr)).toBe(false);
  });

  it("normalizes ZodError into non-retryable ValidationError", () => {
    const schema = z.object({ sku: z.string() });
    const parsed = schema.safeParse({ sku: 123 });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      const normalized = normalizeError(parsed.error);
      expect(normalized).toBeInstanceOf(ValidationError);
      expect(normalized.code).toBe(ErrorCode.VALIDATION_ERROR);
      expect(normalized.isRetryable).toBe(false);
    }
  });

  it("normalizes Axios-like 429 error with Retry-After header into RateLimitError", () => {
    const axiosLike = {
      isAxiosError: true,
      message: "Request failed with status code 429",
      response: {
        status: 429,
        headers: { "retry-after": "3" },
      },
      config: { url: "https://api.example.com", method: "GET" },
    };

    const normalized = normalizeError(axiosLike, { provider: "serper" });
    expect(normalized).toBeInstanceOf(RateLimitError);
    expect((normalized as RateLimitError).retryAfterMs).toBe(3000);
    expect(normalized.isRetryable).toBe(true);
  });

  it("normalizes transient Node network errors as retryable AppError", () => {
    const netErr = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    const normalized = normalizeError(netErr);
    expect(normalized).toBeInstanceOf(AppError);
    expect(normalized.isRetryable).toBe(true);
  });
});
