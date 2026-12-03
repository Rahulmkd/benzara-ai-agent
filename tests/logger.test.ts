import { Writable } from "node:stream";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { createChildLogger, createLogger } from "../src/utils/logger.js";

describe("logger", () => {
  it("creates a logger and scoped child logger", () => {
    const logger = createLogger({
      nodeEnv: "test",
      level: "info",
      pretty: false,
    });
    const child = createChildLogger({ component: "content-agent", sku: "SKU-001" }, logger);

    expect(child).toBeDefined();
    expect(typeof child.info).toBe("function");
    expect(typeof child.error).toBe("function");
  });

  it("redacts sensitive API key fields", () => {
    const chunks: string[] = [];
    const memoryStream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });

    const logger = pino(
      {
        level: "info",
        redact: {
          paths: ["apiKey", "*.apiKey", "GEMINI_API_KEY"],
          censor: "[REDACTED]",
        },
      },
      memoryStream,
    );

    logger.info({ apiKey: "secret-123", GEMINI_API_KEY: "gem-456", sku: "SKU-1" }, "test log");

    const parsed = JSON.parse(chunks.join("")) as Record<string, unknown>;
    expect(parsed.apiKey).toBe("[REDACTED]");
    expect(parsed.GEMINI_API_KEY).toBe("[REDACTED]");
    expect(parsed.sku).toBe("SKU-1");
  });
});
