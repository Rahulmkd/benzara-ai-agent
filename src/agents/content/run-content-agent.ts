import path from "node:path";
import { ContentAgent } from "./content-agent.js";
import { loadGeminiEnv } from "../../config/env.js";
import { cleanAndValidateVendorData } from "../../data/data-validator.js";
import { findWorksheetByName, readExcelWorkbook } from "../../data/excel-reader.js";
import { formatErrorForLog, normalizeError } from "../../utils/errors.js";
import { initLogger } from "../../utils/logger.js";

async function run(): Promise<void> {
  const env = loadGeminiEnv();
  const inputPath = process.argv[2] ?? path.resolve("data", "input", "test data.xlsx");
  const outputDir = process.argv[3] ?? path.resolve("output");

  const logger = initLogger({
    nodeEnv: env.NODE_ENV,
    level: env.LOG_LEVEL,
    pretty: false,
    logFilePath: path.resolve("logs", "agent.log"),
  });

  const workbook = await readExcelWorkbook(inputPath, {
    requiredSheets: ["vendor data"],
    logger,
  });
  const vendorSheet = findWorksheetByName(workbook, "vendor data");
  const cleaned = cleanAndValidateVendorData(vendorSheet);

  const agent = new ContentAgent({
    geminiApiKey: env.GEMINI_API_KEY,
    geminiModel: env.GEMINI_MODEL,
    concurrency: 2,
    logger,
  });

  await agent.run(cleaned.validRecords, {
    outputDir,
    writeOutputs: true,
  });
}

run().catch((error: unknown) => {
  const normalized = normalizeError(error, { stage: "content-agent" });
  console.error(JSON.stringify(formatErrorForLog(normalized), null, 2));
  process.exitCode = 1;
});
