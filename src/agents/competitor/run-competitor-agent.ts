import path from "node:path";
import dotenv from "dotenv";
import { CompetitorAgent } from "./competitor-agent.js";
import {
  cleanAndValidateSalesData,
  cleanAndValidateVendorData,
} from "../../data/data-validator.js";
import { findWorksheetByName, readExcelWorkbook } from "../../data/excel-reader.js";
import type { SearchProviderName } from "../../models/competitor.schema.js";
import { createSearchService } from "../../services/search.service.js";
import { AppError, ErrorCode, formatErrorForLog, normalizeError } from "../../utils/errors.js";
import { initLogger } from "../../utils/logger.js";

function parseSubsetArg(arg?: string): number | "all" {
  if (!arg || arg.toLowerCase() === "all") return arg === "all" ? "all" : 5;
  const parsed = Number(arg);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 5;
}

async function run(): Promise<void> {
  dotenv.config({ quiet: true });

  const subsetArg = process.argv[2];
  const subsetSize = parseSubsetArg(subsetArg);
  const inputPath = process.argv[3] ?? path.resolve("data", "input", "test data.xlsx");
  const outputDir = process.argv[4] ?? path.resolve("output");

  const logger = initLogger({
    nodeEnv: (process.env.NODE_ENV as "development" | "production" | "test") ?? "development",
    pretty: false,
    logFilePath: path.resolve("logs", "agent.log"),
  });

  const provider = (process.env.SEARCH_PROVIDER?.trim() || "serper") as SearchProviderName | "none";
  const searchApiKey = process.env.SEARCH_API_KEY?.trim() || "";
  const geminiApiKey = process.env.GEMINI_API_KEY?.trim() || "";
  const geminiModel = process.env.GEMINI_MODEL?.trim() || "gemini-3.5-flash-lite";

  if (provider === "none" || (!searchApiKey && provider !== "gemini_search")) {
    throw new AppError(
      `Competitor research requires a configured web search provider API key. Current SEARCH_PROVIDER="${provider}", SEARCH_API_KEY is empty. Configure SEARCH_PROVIDER (serper | tavily | google_cse) and SEARCH_API_KEY in .env.`,
      {
        code: ErrorCode.CONFIGURATION_ERROR,
        isRetryable: false,
        context: { provider },
      },
    );
  }

  const searchService = createSearchService({
    provider: provider as SearchProviderName,
    apiKey: provider === "gemini_search" ? geminiApiKey : searchApiKey,
    googleCseId: process.env.GOOGLE_CSE_ID,
    geminiModel,
    logger,
  });

  const workbook = await readExcelWorkbook(inputPath, {
    requiredSheets: ["vendor data", "sales data"],
    logger,
  });

  const vendorCleaned = cleanAndValidateVendorData(
    findWorksheetByName(workbook, "vendor data"),
  );
  const salesCleaned = cleanAndValidateSalesData(
    findWorksheetByName(workbook, "sales data"),
  );

  const agent = new CompetitorAgent({
    searchService,
    geminiApiKey,
    geminiModel,
    concurrency: 1,
    maxComparisonsPerSku: 3,
    logger,
  });

  await agent.run(vendorCleaned.validRecords, {
    subsetSize,
    salesRecords: salesCleaned.validRecords,
    outputDir,
    writeOutputs: true,
  });
}

run().catch((error: unknown) => {
  const normalized = normalizeError(error, { stage: "competitor-agent" });
  console.error(JSON.stringify(formatErrorForLog(normalized), null, 2));
  process.exitCode = 1;
});
