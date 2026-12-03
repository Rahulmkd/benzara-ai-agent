import path from "node:path";
import type { Logger } from "pino";
import type { ZodType } from "zod";
import {
  type CleanedSalesRecord,
  CleanedSalesRecordSchema,
  type OrderStatusPolicy,
} from "../models/sales.schema.js";
import {
  type CleanedVendorProduct,
  CleanedVendorProductSchema,
} from "../models/vendor.schema.js";
import { writeJsonFile } from "../utils/file-utils.js";
import { getLogger } from "../utils/logger.js";
import {
  type CleaningIssue,
  type SalesCleaningOptions,
  cleanSalesWorksheet,
  cleanVendorWorksheet,
} from "./data-cleaner.js";
import {
  type WorkbookData,
  type WorksheetData,
  type WorksheetRowRecord,
  findWorksheetByName,
} from "./excel-reader.js";

export interface FieldValidationError {
  sourceRowNumber: number;
  path: string;
  message: string;
  code: string;
}

export interface InvalidRecordEntry {
  sourceRowNumber: number;
  rawRow: WorksheetRowRecord;
  errors: FieldValidationError[];
}

export interface ValidationResult<TOutput> {
  validRecords: TOutput[];
  invalidRecords: InvalidRecordEntry[];
  warnings: CleaningIssue[];
  validationErrors: FieldValidationError[];
  exclusionReasons: Record<string, number>;
  summary: {
    totalWorksheetRows: number;
    skippedEmptyRows: number;
    candidateCount: number;
    validCount: number;
    invalidCount: number;
    warningCount: number;
  };
}

export interface CleaningPipelineReport {
  workbookName: string;
  generatedAt: string;
  vendor: {
    worksheetName: string;
    summary: ValidationResult<CleanedVendorProduct>["summary"];
    totalBulletsExtracted: number;
    duplicateBulletsRemoved: number;
    warningCountsByCode: Record<string, number>;
    invalidRecords: InvalidRecordEntry[];
  };
  sales: {
    worksheetName: string;
    summary: ValidationResult<CleanedSalesRecord>["summary"];
    appliedOrderStatusPolicy: OrderStatusPolicy;
    countsByOrderStatus: Record<string, number>;
    countsByDisposition: Record<string, number>;
    countsByCarrier: Record<string, number>;
    recognizedSalesLineCount: number;
    recognizedSalesAmount: number;
    recognizedUnitsSold: number;
    ojShippingLineCount: number;
    cancelledLineCount: number;
    pendingLineCount: number;
    unknownStatusLineCount: number;
    zeroOrNegativeQuantityCount: number;
    zeroOrNegativeAmountCount: number;
    duplicateLineCount: number;
    unmappedCarrierCount: number;
    exclusionReasons: Record<string, number>;
    warningCountsByCode: Record<string, number>;
    invalidRecords: InvalidRecordEntry[];
  };
}

export interface CleaningPipelineOutput {
  vendor: ValidationResult<CleanedVendorProduct>;
  sales: ValidationResult<CleanedSalesRecord>;
  report: CleaningPipelineReport;
  outputPaths?: {
    vendorCleanedPath: string;
    salesCleanedPath: string;
    cleaningReportPath: string;
  };
}

function countByCode(issues: CleaningIssue[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const issue of issues) {
    counts[issue.code] = (counts[issue.code] ?? 0) + 1;
  }
  return counts;
}

/**
 * Reusable Zod row-level validator. Isolates malformed records so one invalid row
 * never crashes processing of remaining rows.
 */
export function validateRecordsWithSchema<TOutput>(
  candidates: Array<{ sourceRowNumber: number; rawRow: WorksheetRowRecord; cleaned: unknown }>,
  schema: ZodType<TOutput>,
  totalWorksheetRows: number,
  skippedEmptyRows: number,
  warnings: CleaningIssue[],
  extractExclusionReasons?: (record: TOutput) => string[],
): ValidationResult<TOutput> {
  const validRecords: TOutput[] = [];
  const invalidRecords: InvalidRecordEntry[] = [];
  const validationErrors: FieldValidationError[] = [];
  const exclusionReasons: Record<string, number> = {};

  for (const candidate of candidates) {
    const parsed = schema.safeParse(candidate.cleaned);
    if (parsed.success) {
      validRecords.push(parsed.data);
      if (extractExclusionReasons) {
        for (const reason of extractExclusionReasons(parsed.data)) {
          exclusionReasons[reason] = (exclusionReasons[reason] ?? 0) + 1;
        }
      }
      continue;
    }

    const rowErrors: FieldValidationError[] = parsed.error.issues.map((issue) => ({
      sourceRowNumber: candidate.sourceRowNumber,
      path: issue.path.length > 0 ? issue.path.join(".") : "_root",
      message: issue.message,
      code: issue.code,
    }));

    validationErrors.push(...rowErrors);
    invalidRecords.push({
      sourceRowNumber: candidate.sourceRowNumber,
      rawRow: candidate.rawRow,
      errors: rowErrors,
    });
    exclusionReasons["Schema validation failure"] =
      (exclusionReasons["Schema validation failure"] ?? 0) + 1;
  }

  return {
    validRecords,
    invalidRecords,
    warnings,
    validationErrors,
    exclusionReasons,
    summary: {
      totalWorksheetRows,
      skippedEmptyRows,
      candidateCount: candidates.length,
      validCount: validRecords.length,
      invalidCount: invalidRecords.length,
      warningCount: warnings.length,
    },
  };
}

/**
 * Cleans and Zod-validates the Vendor worksheet.
 */
export function cleanAndValidateVendorData(
  worksheet: WorksheetData,
): ValidationResult<CleanedVendorProduct> {
  const cleaned = cleanVendorWorksheet(worksheet);
  return validateRecordsWithSchema(
    cleaned.candidates,
    CleanedVendorProductSchema,
    worksheet.rowCount,
    cleaned.skippedEmptyRows.length,
    cleaned.warnings,
  );
}

/**
 * Cleans and Zod-validates the Sales worksheet with configurable order status policy.
 */
export function cleanAndValidateSalesData(
  worksheet: WorksheetData,
  options: SalesCleaningOptions = {},
): ValidationResult<CleanedSalesRecord> {
  const cleaned = cleanSalesWorksheet(worksheet, options);
  return validateRecordsWithSchema(
    cleaned.candidates,
    CleanedSalesRecordSchema,
    worksheet.rowCount,
    cleaned.skippedEmptyRows.length,
    cleaned.warnings,
    (record) => record.exclusionReasons,
  );
}

/**
 * Executes the complete cleaning and validation pipeline across both independent
 * worksheets and optionally persists cleaned JSON artifacts to disk.
 */
export async function runDataCleaningPipeline(
  workbookData: WorkbookData,
  options: {
    salesOptions?: SalesCleaningOptions;
    outputDir?: string;
    writeOutputs?: boolean;
    logger?: Logger;
  } = {},
): Promise<CleaningPipelineOutput> {
  const logger = options.logger ?? getLogger().child({ component: "data-validator" });
  const vendorSheet = findWorksheetByName(workbookData, "vendor data");
  const salesSheet = findWorksheetByName(workbookData, "sales data");

  logger.info("Starting vendor and sales cleaning & validation pipeline");

  const vendorResult = cleanAndValidateVendorData(vendorSheet);
  const salesCleanedRaw = cleanSalesWorksheet(salesSheet, options.salesOptions);
  const salesResult = validateRecordsWithSchema(
    salesCleanedRaw.candidates,
    CleanedSalesRecordSchema,
    salesSheet.rowCount,
    salesCleanedRaw.skippedEmptyRows.length,
    salesCleanedRaw.warnings,
    (record) => record.exclusionReasons,
  );

  const countsByOrderStatus: Record<string, number> = {};
  const countsByDisposition: Record<string, number> = {};
  const countsByCarrier: Record<string, number> = {};

  let recognizedSalesLineCount = 0;
  let recognizedSalesAmount = 0;
  let recognizedUnitsSold = 0;
  let ojShippingLineCount = 0;
  let cancelledLineCount = 0;
  let pendingLineCount = 0;
  let unknownStatusLineCount = 0;
  let zeroOrNegativeQuantityCount = 0;
  let zeroOrNegativeAmountCount = 0;
  let duplicateLineCount = 0;
  let unmappedCarrierCount = 0;

  for (const row of salesResult.validRecords) {
    countsByOrderStatus[row.orderStatus] = (countsByOrderStatus[row.orderStatus] ?? 0) + 1;
    countsByDisposition[row.orderDisposition] =
      (countsByDisposition[row.orderDisposition] ?? 0) + 1;
    countsByCarrier[row.shippingCarrier] = (countsByCarrier[row.shippingCarrier] ?? 0) + 1;

    if (row.includeInRecognizedSales) {
      recognizedSalesLineCount++;
      recognizedSalesAmount += row.amount;
      recognizedUnitsSold += row.quantity;
    }
    if (row.flags.isOjShipping) ojShippingLineCount++;
    if (row.flags.isCancelled) cancelledLineCount++;
    if (row.flags.isPending) pendingLineCount++;
    if (row.flags.isUnknownStatus) unknownStatusLineCount++;
    if (row.flags.isZeroOrNegativeQuantity) zeroOrNegativeQuantityCount++;
    if (row.flags.isZeroOrNegativeAmount) zeroOrNegativeAmountCount++;
    if (row.flags.isDuplicateLine) duplicateLineCount++;
    if (row.flags.isCarrierUnmapped) unmappedCarrierCount++;
  }

  let totalBulletsExtracted = 0;
  let duplicateBulletsRemoved = 0;
  for (const item of vendorResult.validRecords) {
    totalBulletsExtracted += item.bullets.length;
    duplicateBulletsRemoved += item.duplicateBulletsRemoved;
  }

  const report: CleaningPipelineReport = {
    workbookName: workbookData.workbookName,
    generatedAt: new Date().toISOString(),
    vendor: {
      worksheetName: vendorSheet.name,
      summary: vendorResult.summary,
      totalBulletsExtracted,
      duplicateBulletsRemoved,
      warningCountsByCode: countByCode(vendorResult.warnings),
      invalidRecords: vendorResult.invalidRecords,
    },
    sales: {
      worksheetName: salesSheet.name,
      summary: salesResult.summary,
      appliedOrderStatusPolicy: salesCleanedRaw.appliedPolicy,
      countsByOrderStatus,
      countsByDisposition,
      countsByCarrier,
      recognizedSalesLineCount,
      recognizedSalesAmount: Math.round(recognizedSalesAmount * 100) / 100,
      recognizedUnitsSold,
      ojShippingLineCount,
      cancelledLineCount,
      pendingLineCount,
      unknownStatusLineCount,
      zeroOrNegativeQuantityCount,
      zeroOrNegativeAmountCount,
      duplicateLineCount,
      unmappedCarrierCount,
      exclusionReasons: salesResult.exclusionReasons,
      warningCountsByCode: countByCode(salesResult.warnings),
      invalidRecords: salesResult.invalidRecords.slice(0, 100),
    },
  };

  let outputPaths: CleaningPipelineOutput["outputPaths"];
  if (options.writeOutputs !== false) {
    const outputDir = path.resolve(options.outputDir ?? "output");
    const vendorCleanedPath = await writeJsonFile(
      path.join(outputDir, "vendor_cleaned.json"),
      vendorResult.validRecords,
    );
    const salesCleanedPath = await writeJsonFile(
      path.join(outputDir, "sales_cleaned.json"),
      salesResult.validRecords,
    );
    const cleaningReportPath = await writeJsonFile(
      path.join(outputDir, "cleaning_report.json"),
      report,
    );

    outputPaths = { vendorCleanedPath, salesCleanedPath, cleaningReportPath };
    logger.info(
      {
        vendorValid: vendorResult.summary.validCount,
        vendorInvalid: vendorResult.summary.invalidCount,
        salesValid: salesResult.summary.validCount,
        salesInvalid: salesResult.summary.invalidCount,
        ...outputPaths,
      },
      "Cleaning & validation outputs written",
    );
  }

  return {
    vendor: vendorResult,
    sales: salesResult,
    report,
    outputPaths,
  };
}
