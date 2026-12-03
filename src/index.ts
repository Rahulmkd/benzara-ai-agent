import path from "node:path";
import { loadEnv } from "./config/env.js";
import { formatErrorForLog, normalizeError } from "./utils/errors.js";
import { initLogger } from "./utils/logger.js";

/**
 * Application bootstrap entry point.
 * Pipeline graph and agents will be wired here in subsequent stages.
 */
async function main(): Promise<void> {
  const env = loadEnv();
  const logger = initLogger({
    nodeEnv: env.NODE_ENV,
    level: env.LOG_LEVEL,
    logFilePath: path.resolve("logs", "agent.log"),
  });

  logger.info(
    {
      geminiModel: env.GEMINI_MODEL,
      imageProvider: env.IMAGE_PROVIDER,
      searchProvider: env.SEARCH_PROVIDER,
    },
    "Benzara AI Agent foundation initialized successfully",
  );
}

main().catch((error: unknown) => {
  const normalized = normalizeError(error, { stage: "bootstrap" });
  const payload = formatErrorForLog(normalized);
  console.error(JSON.stringify(payload, null, 2));
  process.exitCode = 1;
});
