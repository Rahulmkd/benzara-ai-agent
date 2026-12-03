import type {
  CleanedSalesRecord,
  OrderStatusNormalized,
  OrderStatusPolicy,
} from "../models/sales.schema.js";
import { DEFAULT_ORDER_STATUS_POLICY } from "../models/sales.schema.js";
import type { CleanedVendorProduct, DimensionEntry } from "../models/vendor.schema.js";
import {
  type CellPrimitive,
  type WorksheetData,
  type WorksheetRowRecord,
  mapColumnsSafely,
} from "./excel-reader.js";

export interface CleaningIssue {
  sourceRowNumber: number;
  identifier: string | null;
  code: string;
  field?: string;
  rawValue?: CellPrimitive;
  message: string;
}

export interface VendorCleaningOutput {
  candidates: Array<{ sourceRowNumber: number; rawRow: WorksheetRowRecord; cleaned: unknown }>;
  warnings: CleaningIssue[];
  skippedEmptyRows: number[];
}

export interface SalesCleaningOptions {
  statusPolicy?: OrderStatusPolicy;
  statusAliases?: Record<string, OrderStatusNormalized>;
  carrierAliases?: Record<string, string>;
}

export interface SalesCleaningOutput {
  candidates: Array<{ sourceRowNumber: number; rawRow: WorksheetRowRecord; cleaned: unknown }>;
  warnings: CleaningIssue[];
  skippedEmptyRows: number[];
  appliedPolicy: OrderStatusPolicy;
}

const VENDOR_ALIASES = {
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

const SALES_ALIASES = {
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

const DEFAULT_STATUS_ALIASES: Record<string, OrderStatusNormalized> = {
  processed: "Processed",
  completed: "Processed",
  shipped: "Processed",
  "oj shipping": "OJ Shipping",
  oj_shipping: "OJ Shipping",
  cancelled: "Cancelled",
  canceled: "Cancelled",
  pending: "Pending",
};

const UNMAPPED_CARRIER_VALUES = new Set([
  "",
  "carrier not mapped",
  "not mapped",
  "unmapped",
  "n/a",
  "na",
  "none",
  "unknown",
  "-",
]);

const DEFAULT_CARRIER_ALIASES: Record<string, string> = {
  fedx: "FEDX",
  fedex: "FEDX",
  upsn: "UPSN",
  ups: "UPSN",
  ltl: "LTL",
};

/**
 * Collapses repeated whitespace and trims leading/trailing whitespace.
 */
export function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/**
 * Converts a raw cell primitive into a trimmed, whitespace-normalized string or null.
 */
export function toCleanStringOrNull(value: CellPrimitive | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  const normalized = normalizeWhitespace(String(value));
  return normalized.length > 0 ? normalized : null;
}

/**
 * Normalizes comma-separated lists (such as Color or Material Used) without
 * altering their meaning, removing trailing/empty items and duplicates.
 */
export function normalizeTokenList(raw: CellPrimitive | undefined): {
  joined: string | null;
  items: string[];
} {
  const clean = toCleanStringOrNull(raw);
  if (!clean) {
    return { joined: null, items: [] };
  }

  const seen = new Set<string>();
  const items: string[] = [];

  for (const part of clean.split(",")) {
    const token = normalizeWhitespace(part);
    if (!token) continue;
    const dedupeKey = token.toLowerCase();
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      items.push(token);
    }
  }

  return {
    joined: items.length > 0 ? items.join(", ") : null,
    items,
  };
}

function parseAssemblyRequired(raw: CellPrimitive | undefined): {
  booleanValue: boolean | null;
  rawValue: string | null;
} {
  const clean = toCleanStringOrNull(raw);
  if (!clean) {
    return { booleanValue: null, rawValue: null };
  }
  const lower = clean.toLowerCase();
  if (lower === "yes" || lower === "true" || lower === "y" || lower === "1") {
    return { booleanValue: true, rawValue: "Yes" };
  }
  if (lower === "no" || lower === "false" || lower === "n" || lower === "0") {
    return { booleanValue: false, rawValue: "No" };
  }
  return { booleanValue: null, rawValue: clean };
}

function parseStrictNumber(raw: CellPrimitive | undefined): number | null | "invalid" {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : "invalid";
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return null;
    const cleaned = trimmed.replace(/,/g, "");
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : "invalid";
  }
  return "invalid";
}

function parseStrictDate(raw: CellPrimitive | undefined): Date | null | "invalid" {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? "invalid" : raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return null;
    const timestamp = Date.parse(trimmed);
    if (Number.isNaN(timestamp)) return "invalid";
    return new Date(timestamp);
  }
  return "invalid";
}

function extractIndexedColumns(
  headers: string[],
  pattern: RegExp,
): Array<{ index: number; header: string }> {
  const matched: Array<{ index: number; header: string }> = [];
  for (const header of headers) {
    const m = pattern.exec(header.trim());
    if (m && m[1]) {
      matched.push({ index: Number(m[1]), header });
    }
  }
  return matched.sort((a, b) => a.index - b.index);
}

/**
 * Dynamically extracts Bullet 1..20 (or N) columns, trims whitespace,
 * drops blanks, and removes duplicate bullets case-insensitively.
 */
export function extractDynamicBullets(
  rowData: Record<string, CellPrimitive>,
  headers: string[],
): {
  bullets: string[];
  rawBulletCount: number;
  duplicateBulletsRemoved: number;
  matchedHeaders: string[];
} {
  const bulletCols = extractIndexedColumns(headers, /^bullet\s*(\d+)$/i);
  const seen = new Set<string>();
  const bullets: string[] = [];
  let rawBulletCount = 0;
  let duplicateBulletsRemoved = 0;

  for (const { header } of bulletCols) {
    const clean = toCleanStringOrNull(rowData[header]);
    if (!clean) continue;
    rawBulletCount++;
    const key = clean.toLowerCase();
    if (seen.has(key)) {
      duplicateBulletsRemoved++;
      continue;
    }
    seen.add(key);
    bullets.push(clean);
  }

  return {
    bullets,
    rawBulletCount,
    duplicateBulletsRemoved,
    matchedHeaders: bulletCols.map((c) => c.header),
  };
}

function extractDimensionGroup(
  rowData: Record<string, CellPrimitive>,
  headers: string[],
  prefix: "" | "Ship ",
): { entries: DimensionEntry[]; consumedHeaders: string[] } {
  const escPrefix = prefix === "Ship " ? "ship\\s*" : "";
  const weightCols = extractIndexedColumns(headers, new RegExp(`^${escPrefix}weight\\s*(\\d+)$`, "i"));
  const lengthCols = extractIndexedColumns(headers, new RegExp(`^${escPrefix}length\\s*(\\d+)$`, "i"));
  const widthCols = extractIndexedColumns(headers, new RegExp(`^${escPrefix}width\\s*(\\d+)$`, "i"));
  const heightCols = extractIndexedColumns(headers, new RegExp(`^${escPrefix}height\\s*(\\d+)$`, "i"));
  const dimCols =
    prefix === "" ? extractIndexedColumns(headers, /^dim\s*(\d+)$/i) : [];

  const consumedHeaders = [
    ...weightCols,
    ...lengthCols,
    ...widthCols,
    ...heightCols,
    ...dimCols,
  ].map((c) => c.header);

  const slotNumbers = new Set<number>([
    ...weightCols.map((c) => c.index),
    ...lengthCols.map((c) => c.index),
    ...widthCols.map((c) => c.index),
    ...heightCols.map((c) => c.index),
    ...dimCols.map((c) => c.index),
  ]);

  const bySlot = (cols: Array<{ index: number; header: string }>, slot: number): string | undefined =>
    cols.find((c) => c.index === slot)?.header;

  const entries: DimensionEntry[] = [];

  for (const slot of Array.from(slotNumbers).sort((a, b) => a - b)) {
    const wHeader = bySlot(weightCols, slot);
    const lHeader = bySlot(lengthCols, slot);
    const wiHeader = bySlot(widthCols, slot);
    const hHeader = bySlot(heightCols, slot);
    const dHeader = bySlot(dimCols, slot);

    const wParsed = wHeader ? parseStrictNumber(rowData[wHeader]) : null;
    const lParsed = lHeader ? parseStrictNumber(rowData[lHeader]) : null;
    const wiParsed = wiHeader ? parseStrictNumber(rowData[wiHeader]) : null;
    const hParsed = hHeader ? parseStrictNumber(rowData[hHeader]) : null;

    const weight = typeof wParsed === "number" ? wParsed : null;
    const length = typeof lParsed === "number" ? lParsed : null;
    const width = typeof wiParsed === "number" ? wiParsed : null;
    const height = typeof hParsed === "number" ? hParsed : null;
    const dimLabel = dHeader ? toCleanStringOrNull(rowData[dHeader]) : null;

    const hasPositiveNumber =
      (weight !== null && weight > 0) ||
      (length !== null && length > 0) ||
      (width !== null && width > 0) ||
      (height !== null && height > 0);

    if (hasPositiveNumber || dimLabel !== null) {
      entries.push({
        slot,
        weight,
        length,
        width,
        height,
        dimLabel,
      });
    }
  }

  return { entries, consumedHeaders };
}

/**
 * Cleans all rows of the Vendor worksheet without dropping or inventing data.
 */
export function cleanVendorWorksheet(worksheet: WorksheetData): VendorCleaningOutput {
  const { mapping } = mapColumnsSafely(worksheet.headers, VENDOR_ALIASES);
  const candidates: VendorCleaningOutput["candidates"] = [];
  const warnings: CleaningIssue[] = [];
  const skippedEmptyRows: number[] = [];

  for (const row of worksheet.rows) {
    if (row.isEmpty) {
      skippedEmptyRows.push(row.rowNumber);
      warnings.push({
        sourceRowNumber: row.rowNumber,
        identifier: null,
        code: "EMPTY_ROW",
        message: "Skipped completely empty vendor row",
      });
      continue;
    }

    const sku = mapping.sku ? toCleanStringOrNull(row.data[mapping.sku]) : null;
    const maskedSku = mapping.maskedSku
      ? toCleanStringOrNull(row.data[mapping.maskedSku])
      : null;
    const vendorName = mapping.vendorName
      ? toCleanStringOrNull(row.data[mapping.vendorName])
      : null;
    const brand = mapping.brand ? toCleanStringOrNull(row.data[mapping.brand]) : null;
    const category = mapping.category ? toCleanStringOrNull(row.data[mapping.category]) : null;
    const colorNorm = mapping.color
      ? normalizeTokenList(row.data[mapping.color])
      : { joined: null, items: [] };
    const materialNorm = mapping.materialUsed
      ? normalizeTokenList(row.data[mapping.materialUsed])
      : { joined: null, items: [] };
    const assembly = mapping.assemblyRequired
      ? parseAssemblyRequired(row.data[mapping.assemblyRequired])
      : { booleanValue: null, rawValue: null };
    const imageUrl = mapping.imageUrl1
      ? toCleanStringOrNull(row.data[mapping.imageUrl1])
      : null;

    const bulletResult = extractDynamicBullets(row.data, worksheet.headers);
    const prodDims = extractDimensionGroup(row.data, worksheet.headers, "");
    const shipCartons = extractDimensionGroup(row.data, worksheet.headers, "Ship ");

    const consumedSet = new Set<string>([
      ...Object.values(mapping),
      ...bulletResult.matchedHeaders,
      ...prodDims.consumedHeaders,
      ...shipCartons.consumedHeaders,
    ]);

    const extraAttributes: Record<string, string | number | boolean | null> = {};
    for (const header of worksheet.headers) {
      if (consumedSet.has(header)) continue;
      const val = row.data[header] ?? null;
      if (val === null) continue;
      if (typeof val === "string") {
        const clean = normalizeWhitespace(val);
        if (clean) extraAttributes[header] = clean;
      } else if (val instanceof Date) {
        extraAttributes[header] = val.toISOString();
      } else {
        extraAttributes[header] = val;
      }
    }

    if (bulletResult.bullets.length === 0) {
      warnings.push({
        sourceRowNumber: row.rowNumber,
        identifier: sku,
        code: "NO_BULLETS_POPULATED",
        message: "Vendor product has no non-empty bullet points",
      });
    }
    if (bulletResult.duplicateBulletsRemoved > 0) {
      warnings.push({
        sourceRowNumber: row.rowNumber,
        identifier: sku,
        code: "DUPLICATE_BULLETS_REMOVED",
        message: `Removed ${bulletResult.duplicateBulletsRemoved} duplicate bullet(s)`,
      });
    }
    if (!colorNorm.joined) {
      warnings.push({
        sourceRowNumber: row.rowNumber,
        identifier: sku,
        code: "MISSING_COLOR",
        message: "Missing product color attribute",
      });
    }
    if (!materialNorm.joined) {
      warnings.push({
        sourceRowNumber: row.rowNumber,
        identifier: sku,
        code: "MISSING_MATERIAL",
        message: "Missing product material attribute",
      });
    }

    const cleaned: Partial<CleanedVendorProduct> & Record<string, unknown> = {
      sourceRowNumber: row.rowNumber,
      sku: sku ?? "",
      maskedSku,
      vendorName,
      brand,
      category,
      color: colorNorm.joined,
      colors: colorNorm.items,
      materialUsed: materialNorm.joined,
      materials: materialNorm.items,
      assemblyRequired: assembly.booleanValue,
      assemblyRequiredRaw: assembly.rawValue,
      bullets: bulletResult.bullets,
      rawBulletCount: bulletResult.rawBulletCount,
      duplicateBulletsRemoved: bulletResult.duplicateBulletsRemoved,
      imageUrl: imageUrl ?? "",
      productDimensions: prodDims.entries,
      shippingCartons: shipCartons.entries,
      extraAttributes,
    };

    candidates.push({
      sourceRowNumber: row.rowNumber,
      rawRow: row,
      cleaned,
    });
  }

  return { candidates, warnings, skippedEmptyRows };
}

export function normalizeOrderStatus(
  rawStatus: string | null,
  customAliases?: Record<string, OrderStatusNormalized>,
): OrderStatusNormalized {
  if (!rawStatus) return "Unknown";
  const key = normalizeWhitespace(rawStatus).toLowerCase();
  if (customAliases && customAliases[key]) {
    return customAliases[key];
  }
  return DEFAULT_STATUS_ALIASES[key] ?? "Unknown";
}

export function normalizeShippingCarrier(
  rawCarrier: string | null,
  customAliases?: Record<string, string>,
): { carrier: string; isUnmapped: boolean } {
  if (!rawCarrier) {
    return { carrier: "Unmapped", isUnmapped: true };
  }
  const normalized = normalizeWhitespace(rawCarrier);
  const lower = normalized.toLowerCase();
  if (UNMAPPED_CARRIER_VALUES.has(lower)) {
    return { carrier: "Unmapped", isUnmapped: true };
  }
  if (customAliases && customAliases[lower]) {
    return { carrier: customAliases[lower], isUnmapped: false };
  }
  if (DEFAULT_CARRIER_ALIASES[lower]) {
    return { carrier: DEFAULT_CARRIER_ALIASES[lower], isUnmapped: false };
  }
  return { carrier: normalized, isUnmapped: false };
}

/**
 * Cleans all rows of the Sales worksheet, classifying order statuses via policy,
 * normalizing carriers, parsing dates/numbers, and flagging duplicates & anomalies.
 */
export function cleanSalesWorksheet(
  worksheet: WorksheetData,
  options: SalesCleaningOptions = {},
): SalesCleaningOutput {
  const { mapping } = mapColumnsSafely(worksheet.headers, SALES_ALIASES);
  const appliedPolicy = options.statusPolicy ?? DEFAULT_ORDER_STATUS_POLICY;
  const candidates: SalesCleaningOutput["candidates"] = [];
  const warnings: CleaningIssue[] = [];
  const skippedEmptyRows: number[] = [];

  const seenLineSignatures = new Set<string>();

  for (const row of worksheet.rows) {
    if (row.isEmpty) {
      skippedEmptyRows.push(row.rowNumber);
      warnings.push({
        sourceRowNumber: row.rowNumber,
        identifier: null,
        code: "EMPTY_ROW",
        message: "Skipped completely empty sales row",
      });
      continue;
    }

    const orderDateParsed = mapping.orderDate
      ? parseStrictDate(row.data[mapping.orderDate])
      : null;
    const orderId = mapping.orderId ? toCleanStringOrNull(row.data[mapping.orderId]) : null;
    const invoiceNumber = mapping.invoiceNumber
      ? toCleanStringOrNull(row.data[mapping.invoiceNumber])
      : null;
    const customerReferenceNumber = mapping.customerReferenceNumber
      ? toCleanStringOrNull(row.data[mapping.customerReferenceNumber])
      : null;
    const itemName = mapping.itemName ? toCleanStringOrNull(row.data[mapping.itemName]) : null;
    const maskedSku = mapping.maskedSku ? toCleanStringOrNull(row.data[mapping.maskedSku]) : null;

    const quantityParsed = mapping.quantity
      ? parseStrictNumber(row.data[mapping.quantity])
      : null;
    const priceParsed = mapping.price ? parseStrictNumber(row.data[mapping.price]) : null;
    const amountParsed = mapping.amount ? parseStrictNumber(row.data[mapping.amount]) : null;

    const customerName = mapping.customerName
      ? toCleanStringOrNull(row.data[mapping.customerName])
      : null;
    const rawOrderStatus = mapping.orderStatus
      ? toCleanStringOrNull(row.data[mapping.orderStatus])
      : null;
    const rawShippingCarrier = mapping.shippingCarrier
      ? toCleanStringOrNull(row.data[mapping.shippingCarrier])
      : null;
    const vendor = mapping.vendor ? toCleanStringOrNull(row.data[mapping.vendor]) : null;
    const vendorType = mapping.vendorType
      ? toCleanStringOrNull(row.data[mapping.vendorType])
      : null;

    const orderStatus = normalizeOrderStatus(rawOrderStatus, options.statusAliases);
    const policyRule = appliedPolicy[orderStatus];
    const carrierResult = normalizeShippingCarrier(rawShippingCarrier, options.carrierAliases);

    const quantityNum = typeof quantityParsed === "number" ? quantityParsed : Number.NaN;
    const priceNum = typeof priceParsed === "number" ? priceParsed : Number.NaN;
    const amountNum = typeof amountParsed === "number" ? amountParsed : Number.NaN;

    const isZeroOrNegativeQuantity = Number.isFinite(quantityNum) && quantityNum <= 0;
    const isZeroOrNegativeAmount = Number.isFinite(amountNum) && amountNum <= 0;
    const isAmountMismatch =
      Number.isFinite(quantityNum) &&
      Number.isFinite(priceNum) &&
      Number.isFinite(amountNum) &&
      Math.abs(quantityNum * priceNum - amountNum) > 0.05;

    const lineSignature = [
      orderId ?? "",
      maskedSku ?? "",
      itemName ?? "",
      String(quantityParsed ?? ""),
      String(priceParsed ?? ""),
      String(amountParsed ?? ""),
      rawOrderStatus ?? "",
    ].join("|");
    const isDuplicateLine = seenLineSignatures.has(lineSignature);
    seenLineSignatures.add(lineSignature);

    const exclusionReasons: string[] = [];
    if (!policyRule.includeInRecognizedSales) {
      exclusionReasons.push(policyRule.reason);
    }
    if (isZeroOrNegativeQuantity) {
      exclusionReasons.push("Zero or negative quantity");
    }
    if (isZeroOrNegativeAmount) {
      exclusionReasons.push("Zero or negative amount");
    }
    if (isDuplicateLine) {
      exclusionReasons.push("Duplicate order line");
    }

    const rowIdentifier = orderId ?? maskedSku;
    if (orderStatus === "Unknown") {
      warnings.push({
        sourceRowNumber: row.rowNumber,
        identifier: rowIdentifier,
        code: "UNKNOWN_ORDER_STATUS",
        field: "orderStatus",
        rawValue: rawOrderStatus,
        message: `Unexpected orderStatus "${rawOrderStatus ?? "(missing)"}" flagged for investigation`,
      });
    }
    if (carrierResult.isUnmapped) {
      warnings.push({
        sourceRowNumber: row.rowNumber,
        identifier: rowIdentifier,
        code: "UNMAPPED_CARRIER",
        field: "shippingCarrier",
        rawValue: rawShippingCarrier,
        message: "Shipping carrier normalized to Unmapped",
      });
    }
    if (isDuplicateLine) {
      warnings.push({
        sourceRowNumber: row.rowNumber,
        identifier: rowIdentifier,
        code: "DUPLICATE_ORDER_LINE",
        message: "Duplicate sales order line detected",
      });
    }
    if (isZeroOrNegativeQuantity) {
      warnings.push({
        sourceRowNumber: row.rowNumber,
        identifier: rowIdentifier,
        code: "ZERO_OR_NEGATIVE_QUANTITY",
        field: "quantity",
        rawValue: quantityNum,
        message: `Non-positive quantity (${quantityNum})`,
      });
    }
    if (isZeroOrNegativeAmount) {
      warnings.push({
        sourceRowNumber: row.rowNumber,
        identifier: rowIdentifier,
        code: "ZERO_OR_NEGATIVE_AMOUNT",
        field: "amount",
        rawValue: amountNum,
        message: `Non-positive amount (${amountNum})`,
      });
    }

    const cleanedDate =
      orderDateParsed instanceof Date ? orderDateParsed : "invalid_date";

    const cleaned: Omit<Partial<CleanedSalesRecord>, "orderDate"> & {
      orderDate: Date | string;
    } = {
      sourceRowNumber: row.rowNumber,
      orderDate: cleanedDate,
      orderDateIso:
        orderDateParsed instanceof Date ? orderDateParsed.toISOString() : "",
      orderId: orderId ?? "",
      invoiceNumber,
      customerReferenceNumber,
      itemName,
      maskedSku: maskedSku ?? "",
      quantity: quantityNum,
      price: priceNum,
      amount: amountNum,
      customerName,
      rawOrderStatus,
      orderStatus,
      orderDisposition: policyRule.disposition,
      includeInRecognizedSales: policyRule.includeInRecognizedSales,
      rawShippingCarrier,
      shippingCarrier: carrierResult.carrier,
      vendor,
      vendorType,
      flags: {
        isCancelled: orderStatus === "Cancelled",
        isPending: orderStatus === "Pending",
        isOjShipping: orderStatus === "OJ Shipping",
        isUnknownStatus: orderStatus === "Unknown",
        isZeroOrNegativeQuantity,
        isZeroOrNegativeAmount,
        isDuplicateLine,
        isCarrierUnmapped: carrierResult.isUnmapped,
        isAmountMismatch,
      },
      exclusionReasons,
    };

    candidates.push({
      sourceRowNumber: row.rowNumber,
      rawRow: row,
      cleaned,
    });
  }

  return { candidates, warnings, skippedEmptyRows, appliedPolicy };
}
