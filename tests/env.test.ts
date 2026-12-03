import { describe, expect, it } from "vitest";
import { parseEnv } from "../src/config/env.js";
import { EnvValidationError } from "../src/utils/errors.js";

describe("parseEnv", () => {
  it("parses valid configuration with Gemini defaults and none search provider", () => {
    const env = parseEnv({
      GEMINI_API_KEY: "test-gemini-key",
      IMAGE_PROVIDER: "gemini",
      SEARCH_PROVIDER: "none",
      NODE_ENV: "test",
    });

    expect(env.GEMINI_API_KEY).toBe("test-gemini-key");
    expect(env.GEMINI_MODEL).toBe("gemini-3.5-flash-lite");
    expect(env.IMAGE_PROVIDER).toBe("gemini");
    expect(env.SEARCH_PROVIDER).toBe("none");
    expect(env.NODE_ENV).toBe("test");
  });

  it("throws EnvValidationError when GEMINI_API_KEY is missing or blank", () => {
    expect(() =>
      parseEnv({
        GEMINI_API_KEY: "   ",
        SEARCH_PROVIDER: "none",
      }),
    ).toThrowError(EnvValidationError);
  });

  it("requires IMAGE_API_KEY when IMAGE_PROVIDER is not gemini", () => {
    expect(() =>
      parseEnv({
        GEMINI_API_KEY: "test-gemini-key",
        IMAGE_PROVIDER: "openai",
        SEARCH_PROVIDER: "none",
      }),
    ).toThrowError(EnvValidationError);

    const valid = parseEnv({
      GEMINI_API_KEY: "test-gemini-key",
      IMAGE_PROVIDER: "openai",
      IMAGE_API_KEY: "test-openai-key",
      SEARCH_PROVIDER: "none",
    });
    expect(valid.IMAGE_API_KEY).toBe("test-openai-key");
  });

  it("requires SEARCH_API_KEY for active search providers and GOOGLE_CSE_ID for google_cse", () => {
    expect(() =>
      parseEnv({
        GEMINI_API_KEY: "test-gemini-key",
        SEARCH_PROVIDER: "serper",
      }),
    ).toThrowError(EnvValidationError);

    expect(() =>
      parseEnv({
        GEMINI_API_KEY: "test-gemini-key",
        SEARCH_PROVIDER: "google_cse",
        SEARCH_API_KEY: "test-search-key",
      }),
    ).toThrowError(EnvValidationError);

    const validCse = parseEnv({
      GEMINI_API_KEY: "test-gemini-key",
      SEARCH_PROVIDER: "google_cse",
      SEARCH_API_KEY: "test-search-key",
      GOOGLE_CSE_ID: "cse-123",
    });
    expect(validCse.GOOGLE_CSE_ID).toBe("cse-123");
  });
});
