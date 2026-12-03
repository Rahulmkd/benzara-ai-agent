import path from "node:path";
import ExcelJS from "exceljs";
import type { Logger } from "pino";
import { AppError, ErrorCode, FileIoError, ValidationError } from "../utils/errors.js";
import { assertFileExists } from "../utils/file-utils.js";
import { getLogger } from "../utils/logger.js";

export type CellPrimitive = string | number | boolean | Date | null;

export interface WorksheetRowRecord {
  /** 1-based Excel row number (header row is 1, first data row is 2). */
  rowNumber: number;
  /** True when every cell in this row is null or blank string. */
  isEmpty: boolean;
  /** Key-value map preserving exact header names and original cell values. */
  data: Record<string, CellPrimitive>;
}

export interface WorksheetData {
  name: string;
  headerRowNumber: number;
  headers: string[];
  /** Total non-header rows read from the worksheet (empty rows preserved). */
  rowCount: number;
  emptyRowCount: number;
  columnCount: number;
  rows: WorksheetRowRecord[];
}

export interface WorkbookData {
  workbookName: string;
  filePath: string;
  worksheetNames: string[];
  worksheets: Record<string, WorksheetData>;
}

export interface ColumnMappingResult<TLogicalField extends string> {
  mapping: Record<TLogicalField, string>;
  missingLogicalFields: TLogicalField[];
  unmappedHeaders: string[];
}

export interface ReadWorkbookOptions {
  requiredSheets?: string[];
  headerRowNumber?: number;
  logger?: Logger;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Unwraps ExcelJS rich cell values (richText, hyperlinks, formulas, errors)
 * into clean primitive values without mutating or trimming original strings.
 */
export function extractCellValue(rawValue: ExcelJS.CellValue): CellPrimitive {
  if (rawValue === null || rawValue === undefined) {
    return null;
  }

  if (
    typeof rawValue === "string" ||
    typeof rawValue === "number" ||
    typeof rawValue === "boolean"
  ) {
    return rawValue;
  }

  if (rawValue instanceof Date) {
    return Number.isNaN(rawValue.getTime()) ? null : rawValue;
  }

  if (isObjectRecord(rawValue)) {
    if ("richText" in rawValue && Array.isArray(rawValue.richText)) {
      const text = rawValue.richText
        .map((segment) =>
          isObjectRecord(segment) && typeof segment.text === "string" ? segment.text : "",
        )
        .join("");
      return text;
    }

    if ("hyperlink" in rawValue) {
      if (typeof rawValue.text === "string" && rawValue.text.length > 0) {
        return rawValue.text;
      }
      if (typeof rawValue.hyperlink === "string") {
        return rawValue.hyperlink;
      }
    }

    if ("result" in rawValue) {
      return extractCellValue(rawValue.result as ExcelJS.CellValue);
    }

    if ("error" in rawValue && typeof rawValue.error === "string") {
      return rawValue.error;
    }

    if ("text" in rawValue && typeof rawValue.text === "string") {
      return rawValue.text;
    }
  }

  return String(rawValue);
}

function isCellBlank(value: CellPrimitive): boolean {
  if (value === null) return true;
  if (typeof value === "string" && value.trim() === "") return true;
  return false;
}

function normalizeHeaderLookupKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Safely finds a worksheet by exact name first, falling back to trimmed case-insensitive match.
 */
export function findWorksheetByName(
  workbookData: WorkbookData,
  targetName: string,
): WorksheetData {
  const exact = workbookData.worksheets[targetName];
  if (exact) {
    return exact;
  }

  const normalizedTarget = normalizeHeaderLookupKey(targetName);
  const matchedName = workbookData.worksheetNames.find(
    (name) => normalizeHeaderLookupKey(name) === normalizedTarget,
  );

  if (matchedName && workbookData.worksheets[matchedName]) {
    return workbookData.worksheets[matchedName];
  }

  throw new ValidationError(
    `Required worksheet "${targetName}" was not found in workbook "${workbookData.workbookName}". Available worksheets: ${workbookData.worksheetNames.join(", ") || "(none)"}`,
    { targetName, availableWorksheets: workbookData.worksheetNames },
    { filePath: workbookData.filePath },
  );
}

/**
 * Dynamically maps expected logical field names against candidate header aliases
 * without assuming exact header order or casing.
 */
export function mapColumnsSafely<TLogicalField extends string>(
  actualHeaders: string[],
  fieldAliases: Record<TLogicalField, readonly string[]>,
): ColumnMappingResult<TLogicalField> {
  const headerByNormalized = new Map<string, string>();
  for (const header of actualHeaders) {
    const norm = normalizeHeaderLookupKey(header);
    if (!headerByNormalized.has(norm)) {
      headerByNormalized.set(norm, header);
    }
  }

  const mapping = {} as Record<TLogicalField, string>;
  const missingLogicalFields: TLogicalField[] = [];
  const usedHeaders = new Set<string>();

  for (const field of Object.keys(fieldAliases) as TLogicalField[]) {
    const candidates = fieldAliases[field];
    let matchedHeader: string | undefined;

    for (const candidate of candidates) {
      if (actualHeaders.includes(candidate)) {
        matchedHeader = candidate;
        break;
      }
      const normMatch = headerByNormalized.get(normalizeHeaderLookupKey(candidate));
      if (normMatch) {
        matchedHeader = normMatch;
        break;
      }
    }

    if (matchedHeader) {
      mapping[field] = matchedHeader;
      usedHeaders.add(matchedHeader);
    } else {
      missingLogicalFields.push(field);
    }
  }

  const unmappedHeaders = actualHeaders.filter((h) => !usedHeaders.has(h));
  return { mapping, missingLogicalFields, unmappedHeaders };
}

/**
 * Reads an Excel (.xlsx) workbook dynamically using ExcelJS, preserving original
 * column names, cell values, and all worksheet rows (including blank rows).
 */
export async function readExcelWorkbook(
  inputPath: string,
  options: ReadWorkbookOptions = {},
): Promise<WorkbookData> {
  const logger = options.logger ?? getLogger().child({ component: "excel-reader" });
  const headerRowNumber = options.headerRowNumber ?? 1;
  const resolvedPath = await assertFileExists(inputPath);
  const workbookName = path.basename(resolvedPath);

  logger.info({ filePath: resolvedPath, workbookName }, "Reading Excel workbook");

  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.readFile(resolvedPath);
  } catch (error) {
    throw new AppError(`Failed to parse Excel workbook: ${workbookName}`, {
      code: ErrorCode.DATA_PARSING_ERROR,
      isRetryable: false,
      context: { filePath: resolvedPath },
      cause: error,
    });
  }

  if (workbook.worksheets.length === 0) {
    throw new ValidationError(
      `Workbook "${workbookName}" contains no worksheets`,
      undefined,
      { filePath: resolvedPath },
    );
  }

  const worksheetNames: string[] = [];
  const worksheets: Record<string, WorksheetData> = {};

  for (const ws of workbook.worksheets) {
    worksheetNames.push(ws.name);
    const worksheetData = extractWorksheetData(ws, headerRowNumber);
    worksheets[ws.name] = worksheetData;

    logger.debug(
      {
        worksheet: ws.name,
        rowCount: worksheetData.rowCount,
        emptyRowCount: worksheetData.emptyRowCount,
        columnCount: worksheetData.columnCount,
      },
      "Extracted worksheet",
    );
  }

  const result: WorkbookData = {
    workbookName,
    filePath: resolvedPath,
    worksheetNames,
    worksheets,
  };

  if (options.requiredSheets && options.requiredSheets.length > 0) {
    for (const required of options.requiredSheets) {
      findWorksheetByName(result, required);
    }
  }

  return result;
}

function extractWorksheetData(
  worksheet: ExcelJS.Worksheet,
  headerRowNumber: number,
): WorksheetData {
  const headerRow = worksheet.getRow(headerRowNumber);
  const columnIndices: number[] = [];
  const headers: string[] = [];
  const seenHeaders = new Map<string, number>();

  const maxCol = Math.max(headerRow.cellCount, worksheet.actualColumnCount, worksheet.columnCount);

  for (let colIdx = 1; colIdx <= maxCol; colIdx++) {
    const cell = headerRow.getCell(colIdx);
    const rawHeader = extractCellValue(cell.value);
    if (rawHeader === null || String(rawHeader).trim() === "") {
      // Only include trailing unnamed columns if data exists in that column
      continue;
    }

    const baseName = String(rawHeader);
    const seenCount = seenHeaders.get(baseName) ?? 0;
    seenHeaders.set(baseName, seenCount + 1);
    const uniqueName = seenCount === 0 ? baseName : `${baseName}__dup${seenCount + 1}`;

    columnIndices.push(colIdx);
    headers.push(uniqueName);
  }

  const rows: WorksheetRowRecord[] = [];
  let emptyRowCount = 0;

  for (let rowIdx = headerRowNumber + 1; rowIdx <= worksheet.rowCount; rowIdx++) {
    const row = worksheet.getRow(rowIdx);
    const data: Record<string, CellPrimitive> = {};
    let rowIsEmpty = true;

    for (let i = 0; i < columnIndices.length; i++) {
      const colIdx = columnIndices[i]!;
      const header = headers[i]!;
      const value = extractCellValue(row.getCell(colIdx).value);
      data[header] = value;

      if (!isCellBlank(value)) {
        rowIsEmpty = false;
      }
    }

    if (rowIsEmpty) {
      emptyRowCount++;
    }

    rows.push({
      rowNumber: rowIdx,
      isEmpty: rowIsEmpty,
      data,
    });
  }

  return {
    name: worksheet.name,
    headerRowNumber,
    headers,
    rowCount: rows.length,
    emptyRowCount,
    columnCount: headers.length,
    rows,
  };
}

export { FileIoError };
