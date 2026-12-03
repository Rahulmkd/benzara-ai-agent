import path from "node:path";
import { generateDataQualityReport } from "./data-inspector.js";
import { readExcelWorkbook } from "./excel-reader.js";
import { formatErrorForLog, normalizeError } from "../utils/errors.js";
import { initLogger } from "../utils/logger.js";

async function run(): Promise<void> {
  const inputPath = process.argv[2] ?? path.resolve("data", "input", "test data.xlsx");
  const outputPath = process.argv[3] ?? path.resolve("output", "data_quality_report.json");

  const logger = initLogger({
    nodeEnv: (process.env.NODE_ENV as "development" | "production" | "test") ?? "development",
    pretty: false,
    logFilePath: path.resolve("logs", "agent.log"),
  });

  const workbook = await readExcelWorkbook(inputPath, {
    requiredSheets: ["vendor data", "sales data"],
    logger,
  });

  const { report, outputPath: writtenPath } = await generateDataQualityReport(
    workbook,
    outputPath,
    { logger },
  );

  logger.info(
    {
      workbookName: report.workbookName,
      outputPath: writtenPath,
      vendorRows: report.vendorHighlights?.totalSkus ?? 0,
      salesRows: report.salesHighlights?.totalOrderLines ?? 0,
    },
    "Workbook inspection completed",
  );
}

run().catch((error: unknown) => {
  const normalized = normalizeError(error, { stage: "data-inspection" });
  console.error(JSON.stringify(formatErrorForLog(normalized), null, 2));
  process.exitCode = 1;
});
