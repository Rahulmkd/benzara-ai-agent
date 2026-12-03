import path from "node:path";
import dotenv from "dotenv";
import { SalesAgent } from "./sales-agent.js";
import { cleanAndValidateSalesData } from "../../data/data-validator.js";
import { findWorksheetByName, readExcelWorkbook } from "../../data/excel-reader.js";
import { formatErrorForLog, normalizeError } from "../../utils/errors.js";
import { initLogger } from "../../utils/logger.js";

async function run(): Promise<void> {
  dotenv.config({ quiet: true });

  const inputPath = process.argv[2] ?? path.resolve("data", "input", "test data.xlsx");
  const outputDir = process.argv[3] ?? path.resolve("output");

  const logger = initLogger({
    nodeEnv: (process.env.NODE_ENV as "development" | "production" | "test") ?? "development",
    pretty: false,
    logFilePath: path.resolve("logs", "agent.log"),
  });

  const workbook = await readExcelWorkbook(inputPath, {
    requiredSheets: ["sales data"],
    logger,
  });
  const salesSheet = findWorksheetByName(workbook, "sales data");
  const cleaned = cleanAndValidateSalesData(salesSheet);

  const agent = new SalesAgent({
    geminiApiKey: process.env.GEMINI_API_KEY,
    geminiModel: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
    logger,
  });

  await agent.run(cleaned.validRecords, {
    outputDir,
    writeOutputs: true,
  });
}

run().catch((error: unknown) => {
  const normalized = normalizeError(error, { stage: "sales-agent" });
  console.error(JSON.stringify(formatErrorForLog(normalized), null, 2));
  process.exitCode = 1;
});
