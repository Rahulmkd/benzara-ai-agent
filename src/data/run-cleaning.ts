import path from "node:path";
import { runDataCleaningPipeline } from "./data-validator.js";
import { readExcelWorkbook } from "./excel-reader.js";
import { formatErrorForLog, normalizeError } from "../utils/errors.js";
import { initLogger } from "../utils/logger.js";

async function run(): Promise<void> {
  const inputPath = process.argv[2] ?? path.resolve("data", "input", "test data.xlsx");
  const outputDir = process.argv[3] ?? path.resolve("output");

  const logger = initLogger({
    nodeEnv: (process.env.NODE_ENV as "development" | "production" | "test") ?? "development",
    pretty: false,
    logFilePath: path.resolve("logs", "agent.log"),
  });

  const workbook = await readExcelWorkbook(inputPath, {
    requiredSheets: ["vendor data", "sales data"],
    logger,
  });

  const result = await runDataCleaningPipeline(workbook, {
    outputDir,
    writeOutputs: true,
    logger,
  });

  logger.info(
    {
      vendorValid: result.vendor.summary.validCount,
      vendorInvalid: result.vendor.summary.invalidCount,
      salesValid: result.sales.summary.validCount,
      salesInvalid: result.sales.summary.invalidCount,
      recognizedSalesLineCount: result.report.sales.recognizedSalesLineCount,
      recognizedSalesAmount: result.report.sales.recognizedSalesAmount,
    },
    "Data cleaning and validation pipeline finished",
  );
}

run().catch((error: unknown) => {
  const normalized = normalizeError(error, { stage: "data-cleaning" });
  console.error(JSON.stringify(formatErrorForLog(normalized), null, 2));
  process.exitCode = 1;
});
