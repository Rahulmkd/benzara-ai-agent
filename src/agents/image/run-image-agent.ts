import path from "node:path";
import dotenv from "dotenv";
import { ImageAgent } from "./image-agent.js";
import { cleanAndValidateVendorData } from "../../data/data-validator.js";
import { findWorksheetByName, readExcelWorkbook } from "../../data/excel-reader.js";
import type { ImageProviderName } from "../../services/image.service.js";
import { AppError, ErrorCode, formatErrorForLog, normalizeError } from "../../utils/errors.js";
import { initLogger } from "../../utils/logger.js";

function parseSubsetArg(arg?: string): number | "all" {
  if (!arg) return 1;
  if (arg.toLowerCase() === "all") return "all";
  const n = Number(arg);
  return Number.isInteger(n) && n > 0 ? n : 1;
}

async function run(): Promise<void> {
  dotenv.config({ quiet: true });

  const subsetSize = parseSubsetArg(process.argv[2]);
  const inputPath = process.argv[3] ?? path.resolve("data", "input", "test data.xlsx");
  const imagesDir = process.argv[4] ?? path.resolve("images");
  const outputDir = process.argv[5] ?? path.resolve("output");

  const logger = initLogger({
    nodeEnv: (process.env.NODE_ENV as "development" | "production" | "test") ?? "development",
    pretty: false,
    logFilePath: path.resolve("logs", "agent.log"),
  });

  const provider = (process.env.IMAGE_PROVIDER?.trim() || "gemini") as ImageProviderName;
  const apiKey =
    process.env.IMAGE_API_KEY?.trim() ||
    (provider === "gemini" ? process.env.GEMINI_API_KEY?.trim() : "") ||
    "";

  if (!apiKey) {
    throw new AppError(
      `Image generation provider "${provider}" requires an API key in IMAGE_API_KEY (or GEMINI_API_KEY for gemini).`,
      {
        code: ErrorCode.CONFIGURATION_ERROR,
        isRetryable: false,
        context: { provider },
      },
    );
  }

  const workbook = await readExcelWorkbook(inputPath, {
    requiredSheets: ["vendor data"],
    logger,
  });
  const cleaned = cleanAndValidateVendorData(findWorksheetByName(workbook, "vendor data"));

  const agent = new ImageAgent({
    provider,
    apiKey,
    model: process.env.IMAGE_MODEL?.trim() || undefined,
    cloudflareAccountId: process.env.CLOUDFLARE_ACCOUNT_ID?.trim() || undefined,
    concurrency: 1,
    logger,
  });

  await agent.run(cleaned.validRecords, {
    subsetSize,
    imagesDir,
    outputDir,
    skipExisting: true,
    writeReport: true,
  });
}

run().catch((error: unknown) => {
  const normalized = normalizeError(error, { stage: "image-agent" });
  console.error(JSON.stringify(formatErrorForLog(normalized), null, 2));
  process.exitCode = 1;
});
