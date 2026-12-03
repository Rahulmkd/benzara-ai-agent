import type { Logger } from "pino";
import { getLogger } from "../utils/logger.js";
import { writeJsonFile } from "../utils/file-utils.js";
import {
  type CellPrimitive,
  type WorkbookData,
  type WorksheetData,
  type WorksheetRowRecord,
  findWorksheetByName,
  mapColumnsSafely,
} from "./excel-reader.js";

export type DetectedValueType = "string" | "number" | "boolean" | "date" | "null";

export interface ColumnProfile {
  columnName: string;
  dominantType: DetectedValueType | "empty" | "mixed";
  typeCounts: Record<DetectedValueType, number>;
  missingCount: number;
  missingPercentage: number;
  nonMissingCount: number;
  uniqueCount: number;
  numericStringCount: number;
  sampleValues: Array<string | number | boolean>;
}

export interface DuplicateGroup {
  key: string;
  count: number;
  rowNumbers: number[];
}

export interface DuplicateSummary {
  exactRowDuplicateCount: number;
  exactRowDuplicateGroups: DuplicateGroup[];
  keyColumnChecked: string | null;
  keyDuplicateCount: number;
  keyDuplicateGroups: DuplicateGroup[];
}

export interface InvalidNumericalSample {
  rowNumber: number;
  column: string;
  value: CellPrimitive;
  reason: "non_numeric" | "nan_or_infinite" | "negative_value";
}

export interface NumericalColumnReport {
  columnName: string;
  validCount: number;
  missingCount: number;
  nonNumericCount: number;
  negativeCount: number;
  zeroCount: number;
  min: number | null;
  max: number | null;
  mean: number | null;
}

export interface MalformedRecordSample {
  worksheet: string;
  rowNumber: number;
  category:
    | "empty_row"
    | "missing_identifier"
    | "invalid_url"
    | "invalid_number"
    | "invalid_date"
    | "amount_mismatch"
    | "unmapped_carrier";
  column?: string;
  value?: CellPrimitive;
  message: string;
}

export interface DistributionEntry {
  value: string;
  count: number;
  percentage: number;
}

export interface DateRangeReport {
  column: string | null;
  minDate: string | null;
  maxDate: string | null;
  validDateCount: number;
  invalidDateCount: number;
  missingDateCount: number;
}

export interface WorksheetInspection {
  worksheetName: string;
  rowCount: number;
  nonEmptyRowCount: number;
  emptyRowCount: number;
  emptyRowNumbers: number[];
  columnCount: number;
  columnNames: string[];
  dataTypes: Record<string, ColumnProfile["dominantType"]>;
  missingValues: Record<string, { missingCount: number; missingPercentage: number }>;
  columnProfiles: Record<string, ColumnProfile>;
  duplicates: DuplicateSummary;
  numericalFields: Record<string, NumericalColumnReport>;
  invalidNumericalValues: {
    totalInvalidCount: number;
    nonNumericTotal: number;
    negativeTotal: number;
    samples: InvalidNumericalSample[];
  };
  malformedRecords: {
    totalCount: number;
    countsByCategory: Record<string, number>;
    samples: MalformedRecordSample[];
  };
}

export interface VendorQualityHighlights {
  worksheetName: string;
  totalSkus: number;
  mappedColumns: Record<string, string>;
  missingExpectedColumns: string[];
  invalidImageUrlCount: number;
  bulletCoverage: {
    minBulletsPopulated: number;
    maxBulletsPopulated: number;
    avgBulletsPopulated: number;
  };
}

export interface SalesQualityHighlights {
  worksheetName: string;
  totalOrderLines: number;
  distinctOrderIds: number;
  distinctMaskedSkus: number;
  mappedColumns: Record<string, string>;
  missingExpectedColumns: string[];
  orderStatusDistribution: DistributionEntry[];
  shippingCarrierDistribution: DistributionEntry[];
  dateRange: DateRangeReport;
  amountMismatchCount: number;
}

export interface DataQualityReport {
  workbookName: string;
  filePath: string;
  generatedAt: string;
  worksheetNames: string[];
  worksheets: Record<string, WorksheetInspection>;
  vendorHighlights: VendorQualityHighlights | null;
  salesHighlights: SalesQualityHighlights | null;
  crossSheetCheck: {
    performedJoin: false;
    vendorDistinctSkus: number;
    salesDistinctSkus: number;
    sharedSkuCount: number;
    note: string;
  };
}

const MAX_SAMPLES_PER_LIST = 50;

const VENDOR_COLUMN_ALIASES = {
  sku: ["SKU"],
  maskedSku: ["Masked SKU"],
  vendorName: ["Vendor1 Name", "Vendor Name", "Vendor"],
  brand: ["Brand"],
  category: ["Category"],
  color: ["Color"],
  materialUsed: ["Material Used", "Material"],
  assemblyRequired: ["Assembly Required", "Assembly"],
  imageUrl1: ["Image URL 1", "Image URL"],
} as const;

const SALES_COLUMN_ALIASES = {
  orderDate: ["orderDate", "Order Date"],
  orderId: ["orderId", "Order ID"],
  customerReferenceNumber: ["customerReferenceNumber", "Customer Reference Number"],
  invoiceNumber: ["invoiceNumber", "Invoice Number"],
  itemName: ["itemName", "Item Name"],
  maskedSku: ["Masked SKU", "SKU"],
  quantity: ["quantity", "Quantity"],
  price: ["price", "Price"],
  amount: ["amount", "Amount"],
  customerName: ["Customer Name", "customerName"],
  orderStatus: ["orderStatus", "Order Status"],
  shippingCarrier: ["shippingCarrier", "Shipping Carrier"],
  vendor: ["Vendor", "vendor"],
  vendorType: ["vendorType", "Vendor Type"],
} as const;

const NUMERIC_HEADER_PATTERNS = [
  /^quantity$/i,
  /^price$/i,
  /^amount$/i,
  /weight/i,
  /length/i,
  /width/i,
  /height/i,
  /^orderid$/i,
  /^invoicenumber$/i,
];

function isBlank(value: CellPrimitive): boolean {
  return value === null || (typeof value === "string" && value.trim() === "");
}

function roundTo(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function detectValueType(value: CellPrimitive): DetectedValueType {
  if (value === null) return "null";
  if (value instanceof Date) return "date";
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  return "string";
}

function isNumericString(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === "") return false;
  return Number.isFinite(Number(trimmed));
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function parseDateValue(value: CellPrimitive): Date | null {
  if (value === null) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return null;
    const timestamp = Date.parse(trimmed);
    if (!Number.isNaN(timestamp)) {
      return new Date(timestamp);
    }
  }
  return null;
}

function serializeCellForKey(value: CellPrimitive): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  return JSON.stringify(value);
}

function buildDistribution(values: CellPrimitive[], total: number): DistributionEntry[] {
  const counts = new Map<string, number>();
  for (const val of values) {
    const label = isBlank(val) ? "(missing)" : String(val).trim();
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }

  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([value, count]) => ({
      value,
      count,
      percentage: total > 0 ? roundTo((count / total) * 100, 2) : 0,
    }));
}

const IDENTIFIER_TEXT_PATTERNS = [/reference/i, /sku/i, /itemname/i, /zip/i, /phone/i];

function looksNumericalColumn(header: string, profile: ColumnProfile): boolean {
  const trimmed = header.trim();
  if (IDENTIFIER_TEXT_PATTERNS.some((pattern) => pattern.test(trimmed))) {
    return false;
  }
  if (profile.dominantType === "number") return true;
  if (profile.typeCounts.number > 0 && profile.typeCounts.number >= profile.typeCounts.string) {
    return true;
  }
  return NUMERIC_HEADER_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function inspectDuplicates(
  worksheet: WorksheetData,
  keyColumn: string | null,
): DuplicateSummary {
  const rowSignatures = new Map<string, number[]>();
  const keyOccurrences = new Map<string, number[]>();

  for (const row of worksheet.rows) {
    if (row.isEmpty) continue;

    const signature = worksheet.headers
      .map((header) => serializeCellForKey(row.data[header] ?? null))
      .join("|");
    const existingRows = rowSignatures.get(signature) ?? [];
    existingRows.push(row.rowNumber);
    rowSignatures.set(signature, existingRows);

    if (keyColumn) {
      const rawKey = row.data[keyColumn] ?? null;
      if (!isBlank(rawKey)) {
        const keyStr = String(rawKey).trim();
        const keyRows = keyOccurrences.get(keyStr) ?? [];
        keyRows.push(row.rowNumber);
        keyOccurrences.set(keyStr, keyRows);
      }
    }
  }

  const exactRowDuplicateGroups: DuplicateGroup[] = [];
  let exactRowDuplicateCount = 0;
  for (const [, rowNumbers] of rowSignatures) {
    if (rowNumbers.length > 1) {
      exactRowDuplicateCount += rowNumbers.length - 1;
      exactRowDuplicateGroups.push({
        key: `rows:${rowNumbers.join(",")}`,
        count: rowNumbers.length,
        rowNumbers,
      });
    }
  }

  const keyDuplicateGroups: DuplicateGroup[] = [];
  let keyDuplicateCount = 0;
  for (const [key, rowNumbers] of keyOccurrences) {
    if (rowNumbers.length > 1) {
      keyDuplicateCount += rowNumbers.length - 1;
      keyDuplicateGroups.push({
        key,
        count: rowNumbers.length,
        rowNumbers,
      });
    }
  }

  return {
    exactRowDuplicateCount,
    exactRowDuplicateGroups: exactRowDuplicateGroups.slice(0, MAX_SAMPLES_PER_LIST),
    keyColumnChecked: keyColumn,
    keyDuplicateCount,
    keyDuplicateGroups: keyDuplicateGroups.slice(0, MAX_SAMPLES_PER_LIST),
  };
}

function inspectWorksheet(
  worksheet: WorksheetData,
  keyColumnForDuplicates: string | null,
): WorksheetInspection {
  const emptyRowNumbers = worksheet.rows.filter((r) => r.isEmpty).map((r) => r.rowNumber);
  const nonEmptyRows = worksheet.rows.filter((r) => !r.isEmpty);
  const totalRows = worksheet.rowCount;

  const columnProfiles: Record<string, ColumnProfile> = {};
  const dataTypes: Record<string, ColumnProfile["dominantType"]> = {};
  const missingValues: Record<string, { missingCount: number; missingPercentage: number }> = {};

  for (const header of worksheet.headers) {
    const typeCounts: Record<DetectedValueType, number> = {
      string: 0,
      number: 0,
      boolean: 0,
      date: 0,
      null: 0,
    };
    let missingCount = 0;
    let numericStringCount = 0;
    const uniqueValues = new Set<string>();
    const sampleValues: Array<string | number | boolean> = [];

    for (const row of worksheet.rows) {
      const value = row.data[header] ?? null;
      const detected = detectValueType(value);
      typeCounts[detected]++;

      if (value === null || (typeof value === "string" && value.trim() === "")) {
        missingCount++;
        continue;
      }

      if (typeof value === "string" && isNumericString(value)) {
        numericStringCount++;
      }

      const serialized =
        value instanceof Date ? value.toISOString() : String(value);
      if (!uniqueValues.has(serialized)) {
        uniqueValues.add(serialized);
        if (sampleValues.length < 5) {
          sampleValues.push(value instanceof Date ? value.toISOString() : value);
        }
      }
    }

    const nonMissingCount = totalRows - missingCount;
    const nonNullTypes = (["string", "number", "boolean", "date"] as const).filter(
      (t) => typeCounts[t] > 0,
    );

    let dominantType: ColumnProfile["dominantType"] = "empty";
    if (nonNullTypes.length === 1) {
      dominantType = nonNullTypes[0]!;
    } else if (nonNullTypes.length > 1) {
      const sorted = [...nonNullTypes].sort((a, b) => typeCounts[b] - typeCounts[a]);
      const top = sorted[0]!;
      const second = sorted[1]!;
      dominantType = typeCounts[top] > typeCounts[second] * 4 ? top : "mixed";
    }

    const missingPercentage = totalRows > 0 ? roundTo((missingCount / totalRows) * 100, 2) : 0;

    columnProfiles[header] = {
      columnName: header,
      dominantType,
      typeCounts,
      missingCount,
      missingPercentage,
      nonMissingCount,
      uniqueCount: uniqueValues.size,
      numericStringCount,
      sampleValues,
    };
    dataTypes[header] = dominantType;
    missingValues[header] = { missingCount, missingPercentage };
  }

  const numericalFields: Record<string, NumericalColumnReport> = {};
  const invalidNumSamples: InvalidNumericalSample[] = [];
  let nonNumericTotal = 0;
  let negativeTotal = 0;

  for (const header of worksheet.headers) {
    const profile = columnProfiles[header]!;
    if (!looksNumericalColumn(header, profile)) {
      continue;
    }

    let validCount = 0;
    let missingCount = 0;
    let nonNumericCount = 0;
    let negativeCount = 0;
    let zeroCount = 0;
    let min: number | null = null;
    let max: number | null = null;
    let sum = 0;

    for (const row of nonEmptyRows) {
      const raw = row.data[header] ?? null;
      if (isBlank(raw)) {
        missingCount++;
        continue;
      }

      let numValue: number | null = null;
      if (typeof raw === "number") {
        numValue = raw;
      } else if (typeof raw === "string" && isNumericString(raw)) {
        numValue = Number(raw.trim());
      }

      if (numValue === null) {
        nonNumericCount++;
        nonNumericTotal++;
        if (invalidNumSamples.length < MAX_SAMPLES_PER_LIST) {
          invalidNumSamples.push({
            rowNumber: row.rowNumber,
            column: header,
            value: raw,
            reason: "non_numeric",
          });
        }
        continue;
      }

      if (!Number.isFinite(numValue)) {
        nonNumericCount++;
        nonNumericTotal++;
        if (invalidNumSamples.length < MAX_SAMPLES_PER_LIST) {
          invalidNumSamples.push({
            rowNumber: row.rowNumber,
            column: header,
            value: raw,
            reason: "nan_or_infinite",
          });
        }
        continue;
      }

      validCount++;
      sum += numValue;
      if (min === null || numValue < min) min = numValue;
      if (max === null || numValue > max) max = numValue;
      if (numValue === 0) zeroCount++;
      if (numValue < 0) {
        negativeCount++;
        negativeTotal++;
        if (invalidNumSamples.length < MAX_SAMPLES_PER_LIST) {
          invalidNumSamples.push({
            rowNumber: row.rowNumber,
            column: header,
            value: raw,
            reason: "negative_value",
          });
        }
      }
    }

    numericalFields[header] = {
      columnName: header,
      validCount,
      missingCount,
      nonNumericCount,
      negativeCount,
      zeroCount,
      min,
      max,
      mean: validCount > 0 ? roundTo(sum / validCount, 4) : null,
    };
  }

  const malformedSamples: MalformedRecordSample[] = [];
  const countsByCategory: Record<string, number> = {};

  const recordMalformed = (sample: MalformedRecordSample): void => {
    countsByCategory[sample.category] = (countsByCategory[sample.category] ?? 0) + 1;
    if (malformedSamples.length < MAX_SAMPLES_PER_LIST) {
      malformedSamples.push(sample);
    }
  };

  for (const emptyRowNumber of emptyRowNumbers) {
    recordMalformed({
      worksheet: worksheet.name,
      rowNumber: emptyRowNumber,
      category: "empty_row",
      message: "Completely blank worksheet row",
    });
  }

  for (const inv of invalidNumSamples) {
    if (malformedSamples.length < MAX_SAMPLES_PER_LIST) {
      malformedSamples.push({
        worksheet: worksheet.name,
        rowNumber: inv.rowNumber,
        category: "invalid_number",
        column: inv.column,
        value: inv.value,
        message: `Invalid numerical value (${inv.reason}) in column "${inv.column}"`,
      });
    }
  }
  const totalInvalidNum = nonNumericTotal + negativeTotal;
  if (totalInvalidNum > 0) {
    countsByCategory["invalid_number"] = totalInvalidNum;
  }

  const duplicates = inspectDuplicates(worksheet, keyColumnForDuplicates);
  const totalMalformedCount = Object.values(countsByCategory).reduce((acc, n) => acc + n, 0);

  return {
    worksheetName: worksheet.name,
    rowCount: totalRows,
    nonEmptyRowCount: nonEmptyRows.length,
    emptyRowCount: emptyRowNumbers.length,
    emptyRowNumbers,
    columnCount: worksheet.columnCount,
    columnNames: worksheet.headers,
    dataTypes,
    missingValues,
    columnProfiles,
    duplicates,
    numericalFields,
    invalidNumericalValues: {
      totalInvalidCount: nonNumericTotal + negativeTotal,
      nonNumericTotal,
      negativeTotal,
      samples: invalidNumSamples,
    },
    malformedRecords: {
      totalCount: totalMalformedCount,
      countsByCategory,
      samples: malformedSamples,
    },
  };
}

function addMalformedSamplesToInspection(
  inspection: WorksheetInspection,
  extraSamples: MalformedRecordSample[],
): void {
  for (const sample of extraSamples) {
    inspection.malformedRecords.totalCount++;
    inspection.malformedRecords.countsByCategory[sample.category] =
      (inspection.malformedRecords.countsByCategory[sample.category] ?? 0) + 1;
    if (inspection.malformedRecords.samples.length < MAX_SAMPLES_PER_LIST) {
      inspection.malformedRecords.samples.push(sample);
    }
  }
}

function inspectVendorDomain(
  worksheet: WorksheetData,
  inspection: WorksheetInspection,
): VendorQualityHighlights {
  const { mapping, missingLogicalFields } = mapColumnsSafely(
    worksheet.headers,
    VENDOR_COLUMN_ALIASES,
  );
  const nonEmptyRows = worksheet.rows.filter((r) => !r.isEmpty);

  const extraMalformed: MalformedRecordSample[] = [];
  let invalidImageUrlCount = 0;

  const bulletColumns = worksheet.headers.filter((h) => /^bullet\s*\d+$/i.test(h.trim()));
  let minBullets = bulletColumns.length > 0 ? Number.POSITIVE_INFINITY : 0;
  let maxBullets = 0;
  let totalBullets = 0;

  for (const row of nonEmptyRows) {
    if (mapping.sku && isBlank(row.data[mapping.sku] ?? null)) {
      extraMalformed.push({
        worksheet: worksheet.name,
        rowNumber: row.rowNumber,
        category: "missing_identifier",
        column: mapping.sku,
        value: null,
        message: "Missing vendor SKU",
      });
    }

    if (mapping.imageUrl1) {
      const urlVal = row.data[mapping.imageUrl1] ?? null;
      if (isBlank(urlVal) || typeof urlVal !== "string" || !isValidHttpUrl(urlVal)) {
        invalidImageUrlCount++;
        extraMalformed.push({
          worksheet: worksheet.name,
          rowNumber: row.rowNumber,
          category: "invalid_url",
          column: mapping.imageUrl1,
          value: urlVal,
          message: "Missing or invalid Image URL",
        });
      }
    }

    if (bulletColumns.length > 0) {
      let populated = 0;
      for (const bCol of bulletColumns) {
        if (!isBlank(row.data[bCol] ?? null)) {
          populated++;
        }
      }
      if (populated < minBullets) minBullets = populated;
      if (populated > maxBullets) maxBullets = populated;
      totalBullets += populated;
    }
  }

  addMalformedSamplesToInspection(inspection, extraMalformed);

  if (!Number.isFinite(minBullets)) {
    minBullets = 0;
  }

  return {
    worksheetName: worksheet.name,
    totalSkus: nonEmptyRows.length,
    mappedColumns: mapping,
    missingExpectedColumns: missingLogicalFields,
    invalidImageUrlCount,
    bulletCoverage: {
      minBulletsPopulated: minBullets,
      maxBulletsPopulated: maxBullets,
      avgBulletsPopulated:
        nonEmptyRows.length > 0 ? roundTo(totalBullets / nonEmptyRows.length, 2) : 0,
    },
  };
}

function inspectSalesDomain(
  worksheet: WorksheetData,
  inspection: WorksheetInspection,
): SalesQualityHighlights {
  const { mapping, missingLogicalFields } = mapColumnsSafely(
    worksheet.headers,
    SALES_COLUMN_ALIASES,
  );
  const nonEmptyRows = worksheet.rows.filter((r) => !r.isEmpty);

  const distinctOrderIds = new Set<string>();
  const distinctMaskedSkus = new Set<string>();
  const statusValues: CellPrimitive[] = [];
  const carrierValues: CellPrimitive[] = [];

  let minDate: Date | null = null;
  let maxDate: Date | null = null;
  let validDateCount = 0;
  let invalidDateCount = 0;
  let missingDateCount = 0;
  let amountMismatchCount = 0;

  const extraMalformed: MalformedRecordSample[] = [];

  for (const row of nonEmptyRows) {
    if (mapping.orderId) {
      const orderIdVal = row.data[mapping.orderId] ?? null;
      if (isBlank(orderIdVal)) {
        extraMalformed.push({
          worksheet: worksheet.name,
          rowNumber: row.rowNumber,
          category: "missing_identifier",
          column: mapping.orderId,
          value: null,
          message: "Missing orderId",
        });
      } else {
        distinctOrderIds.add(String(orderIdVal).trim());
      }
    }

    if (mapping.maskedSku) {
      const skuVal = row.data[mapping.maskedSku] ?? null;
      if (isBlank(skuVal)) {
        extraMalformed.push({
          worksheet: worksheet.name,
          rowNumber: row.rowNumber,
          category: "missing_identifier",
          column: mapping.maskedSku,
          value: null,
          message: "Missing Masked SKU",
        });
      } else {
        distinctMaskedSkus.add(String(skuVal).trim());
      }
    }

    if (mapping.orderStatus) {
      statusValues.push(row.data[mapping.orderStatus] ?? null);
    }

    if (mapping.shippingCarrier) {
      const carrierVal = row.data[mapping.shippingCarrier] ?? null;
      carrierValues.push(carrierVal);
      if (
        typeof carrierVal === "string" &&
        carrierVal.toLowerCase().includes("not mapped")
      ) {
        extraMalformed.push({
          worksheet: worksheet.name,
          rowNumber: row.rowNumber,
          category: "unmapped_carrier",
          column: mapping.shippingCarrier,
          value: carrierVal,
          message: "Unmapped shipping carrier entry",
        });
      }
    }

    if (mapping.orderDate) {
      const rawDate = row.data[mapping.orderDate] ?? null;
      if (isBlank(rawDate)) {
        missingDateCount++;
      } else {
        const parsed = parseDateValue(rawDate);
        if (!parsed) {
          invalidDateCount++;
          extraMalformed.push({
            worksheet: worksheet.name,
            rowNumber: row.rowNumber,
            category: "invalid_date",
            column: mapping.orderDate,
            value: rawDate,
            message: "Unparseable orderDate value",
          });
        } else {
          validDateCount++;
          if (!minDate || parsed < minDate) minDate = parsed;
          if (!maxDate || parsed > maxDate) maxDate = parsed;
        }
      }
    }

    if (mapping.quantity && mapping.price && mapping.amount) {
      const qty = row.data[mapping.quantity];
      const price = row.data[mapping.price];
      const amount = row.data[mapping.amount];
      if (
        typeof qty === "number" &&
        typeof price === "number" &&
        typeof amount === "number"
      ) {
        const expected = qty * price;
        if (Math.abs(expected - amount) > 0.05) {
          amountMismatchCount++;
          extraMalformed.push({
            worksheet: worksheet.name,
            rowNumber: row.rowNumber,
            category: "amount_mismatch",
            column: mapping.amount,
            value: amount,
            message: `Line amount (${amount}) differs from quantity*price (${roundTo(expected, 2)})`,
          });
        }
      }
    }
  }

  addMalformedSamplesToInspection(inspection, extraMalformed);

  return {
    worksheetName: worksheet.name,
    totalOrderLines: nonEmptyRows.length,
    distinctOrderIds: distinctOrderIds.size,
    distinctMaskedSkus: distinctMaskedSkus.size,
    mappedColumns: mapping,
    missingExpectedColumns: missingLogicalFields,
    orderStatusDistribution: buildDistribution(statusValues, nonEmptyRows.length),
    shippingCarrierDistribution: buildDistribution(carrierValues, nonEmptyRows.length),
    dateRange: {
      column: mapping.orderDate ?? null,
      minDate: minDate ? minDate.toISOString() : null,
      maxDate: maxDate ? maxDate.toISOString() : null,
      validDateCount,
      invalidDateCount,
      missingDateCount,
    },
    amountMismatchCount,
  };
}

function collectDistinctStrings(rows: WorksheetRowRecord[], columnName?: string): Set<string> {
  const result = new Set<string>();
  if (!columnName) return result;
  for (const row of rows) {
    if (row.isEmpty) continue;
    const val = row.data[columnName] ?? null;
    if (!isBlank(val)) {
      result.add(String(val).trim());
    }
  }
  return result;
}

function detectWorksheetRole(
  workbookData: WorkbookData,
  preferredName: string,
  requiredHeaderTokens: string[],
): WorksheetData | null {
  try {
    return findWorksheetByName(workbookData, preferredName);
  } catch {
    for (const name of workbookData.worksheetNames) {
      const ws = workbookData.worksheets[name];
      if (!ws) continue;
      const lowerHeaders = ws.headers.map((h) => h.trim().toLowerCase());
      if (requiredHeaderTokens.every((token) => lowerHeaders.includes(token))) {
        return ws;
      }
    }
    return null;
  }
}

/**
 * Inspects all worksheets in a loaded workbook and generates a comprehensive
 * DataQualityReport without mutating, discarding, or joining worksheet datasets.
 */
export function inspectWorkbook(
  workbookData: WorkbookData,
  options: { logger?: Logger } = {},
): DataQualityReport {
  const logger = options.logger ?? getLogger().child({ component: "data-inspector" });

  logger.info(
    {
      workbookName: workbookData.workbookName,
      worksheetNames: workbookData.worksheetNames,
    },
    "Running workbook data quality inspection",
  );

  const vendorWs = detectWorksheetRole(workbookData, "vendor data", ["sku"]);
  const salesWs = detectWorksheetRole(workbookData, "sales data", ["orderid", "orderstatus"]);

  const worksheets: Record<string, WorksheetInspection> = {};

  for (const sheetName of workbookData.worksheetNames) {
    const ws = workbookData.worksheets[sheetName];
    if (!ws) continue;

    let duplicateKeyColumn: string | null = null;
    if (vendorWs && ws.name === vendorWs.name) {
      const vendorMap = mapColumnsSafely(ws.headers, { sku: ["SKU", "Masked SKU"] });
      duplicateKeyColumn = vendorMap.mapping.sku ?? null;
    } else if (salesWs && ws.name === salesWs.name) {
      const salesMap = mapColumnsSafely(ws.headers, {
        invoiceNumber: ["invoiceNumber", "Invoice Number"],
      });
      // For sales lines, invoiceNumber/orderId can repeat across multi-line orders; check exact row duplicates primarily
      duplicateKeyColumn = null;
      void salesMap;
    }

    worksheets[sheetName] = inspectWorksheet(ws, duplicateKeyColumn);
  }

  const vendorHighlights =
    vendorWs && worksheets[vendorWs.name]
      ? inspectVendorDomain(vendorWs, worksheets[vendorWs.name]!)
      : null;

  const salesHighlights =
    salesWs && worksheets[salesWs.name]
      ? inspectSalesDomain(salesWs, worksheets[salesWs.name]!)
      : null;

  const vendorSkus = vendorWs
    ? collectDistinctStrings(
        vendorWs.rows,
        vendorHighlights?.mappedColumns.maskedSku ?? vendorHighlights?.mappedColumns.sku,
      )
    : new Set<string>();
  const salesSkus = salesWs
    ? collectDistinctStrings(salesWs.rows, salesHighlights?.mappedColumns.maskedSku)
    : new Set<string>();

  let sharedSkuCount = 0;
  for (const sku of vendorSkus) {
    if (salesSkus.has(sku)) {
      sharedSkuCount++;
    }
  }

  return {
    workbookName: workbookData.workbookName,
    filePath: workbookData.filePath,
    generatedAt: new Date().toISOString(),
    worksheetNames: workbookData.worksheetNames,
    worksheets,
    vendorHighlights,
    salesHighlights,
    crossSheetCheck: {
      performedJoin: false,
      vendorDistinctSkus: vendorSkus.size,
      salesDistinctSkus: salesSkus.size,
      sharedSkuCount,
      note:
        sharedSkuCount === 0
          ? "Vendor and sales worksheets share 0 SKUs; processed strictly as independent datasets."
          : `Detected ${sharedSkuCount} overlapping SKU(s); worksheets remain unjoined per pipeline rules.`,
    },
  };
}

/**
 * Generates and writes the DataQualityReport JSON to disk.
 */
export async function generateDataQualityReport(
  workbookData: WorkbookData,
  outputPath = "output/data_quality_report.json",
  options: { logger?: Logger } = {},
): Promise<{ report: DataQualityReport; outputPath: string }> {
  const logger = options.logger ?? getLogger().child({ component: "data-inspector" });
  const report = inspectWorkbook(workbookData, { logger });
  const writtenPath = await writeJsonFile(outputPath, report);

  logger.info(
    {
      outputPath: writtenPath,
      worksheets: report.worksheetNames,
      sharedSkuCount: report.crossSheetCheck.sharedSkuCount,
    },
    "Data quality report written to disk",
  );

  return { report, outputPath: writtenPath };
}
