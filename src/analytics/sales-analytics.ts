import type { CleanedSalesRecord } from "../models/sales.schema.js";
import {
  type CarrierBreakdown,
  type MonthlyTrend,
  type NonMovingSku,
  type OrderStatusBreakdown,
  type SalesDiscrepancySample,
  type SalesSummaryReport,
  SalesSummaryReportSchema,
  type SkuPerformance,
  type VendorPerformance,
} from "../models/sales-report.schema.js";

export interface SalesAnalyticsOptions {
  topLimit?: number;
  lowLimit?: number;
  maxNonMovingToList?: number;
}

function toCents(amount: number): number {
  return Math.round(amount * 100);
}

function centsToDollars(cents: number): number {
  return Math.round(cents) / 100;
}

function roundTo(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function sharePercent(part: number, total: number): number {
  if (total <= 0) return 0;
  return roundTo((part / total) * 100, 2);
}

function isRecognizedLine(record: CleanedSalesRecord): boolean {
  return (
    record.includeInRecognizedSales &&
    !record.flags.isDuplicateLine &&
    record.quantity >= 0 &&
    record.amount >= 0
  );
}

interface SkuAccumulator {
  maskedSku: string;
  itemName: string | null;
  vendor: string | null;
  vendorType: string | null;
  recognizedCents: number;
  recognizedUnits: number;
  recognizedLines: number;
  recognizedOrderIds: Set<string>;
  totalLinesObserved: number;
  statusesObserved: Set<string>;
}

interface MonthAccumulator {
  month: string;
  minDateIso: string;
  maxDateIso: string;
  activeDays: Set<string>;
  recognizedCents: number;
  recognizedUnits: number;
  recognizedLines: number;
  recognizedOrderIds: Set<string>;
  ojShippingCents: number;
  cancelledCents: number;
  pendingCents: number;
}

interface VendorAccumulator {
  name: string;
  recognizedCents: number;
  recognizedUnits: number;
  recognizedLines: number;
  recognizedOrderIds: Set<string>;
  recognizedSkus: Set<string>;
  ojShippingLines: number;
  cancelledLines: number;
  pendingLines: number;
}

/**
 * Computes deterministic, decimal-safe sales KPIs, breakdowns, policy audits,
 * and monthly trends from cleaned sales order lines.
 */
export function analyzeSalesData(
  records: CleanedSalesRecord[],
  options: SalesAnalyticsOptions = {},
): SalesSummaryReport {
  const topLimit = options.topLimit ?? 10;
  const lowLimit = options.lowLimit ?? 20;

  let minDateIso: string | null = null;
  let maxDateIso: string | null = null;

  let totalRecognizedCents = 0;
  let totalUnitsSold = 0;
  let recognizedOrderLines = 0;
  const distinctOrdersAll = new Set<string>();
  const distinctRecognizedOrders = new Set<string>();
  const distinctSkusAll = new Set<string>();
  const recognizedSkus = new Set<string>();

  let amountDiscrepancyCount = 0;
  let maxAmountDiscrepancyCents = 0;
  const discrepancySamples: SalesDiscrepancySample[] = [];
  let zeroOrNegativeQuantityCount = 0;
  let zeroOrNegativeAmountCount = 0;
  let zeroAmountProcessedLineCount = 0;
  let zeroAmountProcessedUnits = 0;
  let excludedNegativeOrDuplicateProcessedLines = 0;
  let duplicateLineCount = 0;
  let unmappedCarrierLineCount = 0;
  let unknownStatusLineCount = 0;

  const skuMap = new Map<string, SkuAccumulator>();
  const monthMap = new Map<string, MonthAccumulator>();
  const statusMap = new Map<
    CleanedSalesRecord["orderStatus"],
    {
      orderStatus: CleanedSalesRecord["orderStatus"];
      disposition: CleanedSalesRecord["orderDisposition"];
      includedInRecognizedSales: boolean;
      lineCount: number;
      orderIds: Set<string>;
      totalUnits: number;
      totalCents: number;
    }
  >();
  const carrierMap = new Map<
    string,
    {
      shippingCarrier: string;
      isUnmapped: boolean;
      allLinesCount: number;
      recognizedLineCount: number;
      recognizedOrderIds: Set<string>;
      recognizedUnits: number;
      recognizedCents: number;
    }
  >();
  const vendorMap = new Map<string, VendorAccumulator>();
  const vendorTypeMap = new Map<string, VendorAccumulator>();

  for (const record of records) {
    const dateDay = record.orderDate.toISOString().slice(0, 10);
    const monthKey = dateDay.slice(0, 7);

    if (!minDateIso || dateDay < minDateIso) minDateIso = dateDay;
    if (!maxDateIso || dateDay > maxDateIso) maxDateIso = dateDay;

    distinctOrdersAll.add(record.orderId);
    distinctSkusAll.add(record.maskedSku);

    const lineCents = toCents(record.amount);
    const expectedCents = toCents(record.quantity * record.price);
    const diffCents = Math.abs(lineCents - expectedCents);
    if (diffCents > 5) {
      amountDiscrepancyCount++;
      if (diffCents > maxAmountDiscrepancyCents) {
        maxAmountDiscrepancyCents = diffCents;
      }
      if (discrepancySamples.length < 25) {
        discrepancySamples.push({
          sourceRowNumber: record.sourceRowNumber,
          orderId: record.orderId,
          maskedSku: record.maskedSku,
          quantity: record.quantity,
          price: record.price,
          amount: record.amount,
          expectedAmount: centsToDollars(expectedCents),
          difference: centsToDollars(lineCents - expectedCents),
        });
      }
    }

    if (record.flags.isZeroOrNegativeQuantity) zeroOrNegativeQuantityCount++;
    if (record.flags.isZeroOrNegativeAmount) zeroOrNegativeAmountCount++;
    if (record.flags.isDuplicateLine) duplicateLineCount++;
    if (record.flags.isCarrierUnmapped) unmappedCarrierLineCount++;
    if (record.flags.isUnknownStatus) unknownStatusLineCount++;

    const recognized = isRecognizedLine(record);
    if (record.includeInRecognizedSales && !recognized) {
      excludedNegativeOrDuplicateProcessedLines++;
    }

    if (recognized) {
      totalRecognizedCents += lineCents;
      totalUnitsSold += record.quantity;
      recognizedOrderLines++;
      distinctRecognizedOrders.add(record.orderId);
      recognizedSkus.add(record.maskedSku);

      if (record.amount === 0) {
        zeroAmountProcessedLineCount++;
        zeroAmountProcessedUnits += record.quantity;
      }
    }

    // SKU aggregation
    let skuAcc = skuMap.get(record.maskedSku);
    if (!skuAcc) {
      skuAcc = {
        maskedSku: record.maskedSku,
        itemName: record.itemName,
        vendor: record.vendor,
        vendorType: record.vendorType,
        recognizedCents: 0,
        recognizedUnits: 0,
        recognizedLines: 0,
        recognizedOrderIds: new Set<string>(),
        totalLinesObserved: 0,
        statusesObserved: new Set<string>(),
      };
      skuMap.set(record.maskedSku, skuAcc);
    }
    skuAcc.totalLinesObserved++;
    skuAcc.statusesObserved.add(record.orderStatus);
    if (recognized) {
      skuAcc.recognizedCents += lineCents;
      skuAcc.recognizedUnits += record.quantity;
      skuAcc.recognizedLines++;
      skuAcc.recognizedOrderIds.add(record.orderId);
    }

    // Monthly aggregation
    let monthAcc = monthMap.get(monthKey);
    if (!monthAcc) {
      monthAcc = {
        month: monthKey,
        minDateIso: dateDay,
        maxDateIso: dateDay,
        activeDays: new Set<string>(),
        recognizedCents: 0,
        recognizedUnits: 0,
        recognizedLines: 0,
        recognizedOrderIds: new Set<string>(),
        ojShippingCents: 0,
        cancelledCents: 0,
        pendingCents: 0,
      };
      monthMap.set(monthKey, monthAcc);
    }
    if (dateDay < monthAcc.minDateIso) monthAcc.minDateIso = dateDay;
    if (dateDay > monthAcc.maxDateIso) monthAcc.maxDateIso = dateDay;
    monthAcc.activeDays.add(dateDay);

    if (recognized) {
      monthAcc.recognizedCents += lineCents;
      monthAcc.recognizedUnits += record.quantity;
      monthAcc.recognizedLines++;
      monthAcc.recognizedOrderIds.add(record.orderId);
    } else if (record.orderStatus === "OJ Shipping") {
      monthAcc.ojShippingCents += lineCents;
    } else if (record.orderStatus === "Cancelled") {
      monthAcc.cancelledCents += lineCents;
    } else if (record.orderStatus === "Pending") {
      monthAcc.pendingCents += lineCents;
    }

    // Order Status aggregation
    let statusAcc = statusMap.get(record.orderStatus);
    if (!statusAcc) {
      statusAcc = {
        orderStatus: record.orderStatus,
        disposition: record.orderDisposition,
        includedInRecognizedSales: record.includeInRecognizedSales,
        lineCount: 0,
        orderIds: new Set<string>(),
        totalUnits: 0,
        totalCents: 0,
      };
      statusMap.set(record.orderStatus, statusAcc);
    }
    statusAcc.lineCount++;
    statusAcc.orderIds.add(record.orderId);
    statusAcc.totalUnits += record.quantity;
    statusAcc.totalCents += lineCents;

    // Carrier aggregation
    let carrierAcc = carrierMap.get(record.shippingCarrier);
    if (!carrierAcc) {
      carrierAcc = {
        shippingCarrier: record.shippingCarrier,
        isUnmapped: record.flags.isCarrierUnmapped,
        allLinesCount: 0,
        recognizedLineCount: 0,
        recognizedOrderIds: new Set<string>(),
        recognizedUnits: 0,
        recognizedCents: 0,
      };
      carrierMap.set(record.shippingCarrier, carrierAcc);
    }
    carrierAcc.allLinesCount++;
    if (recognized) {
      carrierAcc.recognizedLineCount++;
      carrierAcc.recognizedOrderIds.add(record.orderId);
      carrierAcc.recognizedUnits += record.quantity;
      carrierAcc.recognizedCents += lineCents;
    }

    // Vendor & VendorType aggregations
    const updateVendorGroup = (
      map: Map<string, VendorAccumulator>,
      keyName: string,
    ): void => {
      let acc = map.get(keyName);
      if (!acc) {
        acc = {
          name: keyName,
          recognizedCents: 0,
          recognizedUnits: 0,
          recognizedLines: 0,
          recognizedOrderIds: new Set<string>(),
          recognizedSkus: new Set<string>(),
          ojShippingLines: 0,
          cancelledLines: 0,
          pendingLines: 0,
        };
        map.set(keyName, acc);
      }
      if (recognized) {
        acc.recognizedCents += lineCents;
        acc.recognizedUnits += record.quantity;
        acc.recognizedLines++;
        acc.recognizedOrderIds.add(record.orderId);
        acc.recognizedSkus.add(record.maskedSku);
      } else if (record.orderStatus === "OJ Shipping") {
        acc.ojShippingLines++;
      } else if (record.orderStatus === "Cancelled") {
        acc.cancelledLines++;
      } else if (record.orderStatus === "Pending") {
        acc.pendingLines++;
      }
    };

    updateVendorGroup(vendorMap, record.vendor ?? "Unspecified");
    updateVendorGroup(vendorTypeMap, record.vendorType ?? "Unspecified");
  }

  // Build SKU performance lists
  const allSkuPerformances: SkuPerformance[] = Array.from(skuMap.values()).map((acc) => ({
    maskedSku: acc.maskedSku,
    itemName: acc.itemName,
    vendor: acc.vendor,
    vendorType: acc.vendorType,
    recognizedRevenue: centsToDollars(acc.recognizedCents),
    recognizedUnitsSold: acc.recognizedUnits,
    recognizedOrderLines: acc.recognizedLines,
    distinctOrderCount: acc.recognizedOrderIds.size,
    averageSellingPrice:
      acc.recognizedUnits > 0
        ? centsToDollars(Math.round(acc.recognizedCents / acc.recognizedUnits))
        : 0,
    revenueSharePercent: sharePercent(acc.recognizedCents, totalRecognizedCents),
    totalLinesObserved: acc.totalLinesObserved,
    statusesObserved: Array.from(acc.statusesObserved).sort(),
  }));

  const topSkusByRevenue = [...allSkuPerformances]
    .filter((s) => s.recognizedRevenue > 0 || s.recognizedUnitsSold > 0)
    .sort(
      (a, b) =>
        b.recognizedRevenue - a.recognizedRevenue ||
        b.recognizedUnitsSold - a.recognizedUnitsSold ||
        a.maskedSku.localeCompare(b.maskedSku),
    )
    .slice(0, topLimit);

  const topSkusByUnitsSold = [...allSkuPerformances]
    .filter((s) => s.recognizedUnitsSold > 0)
    .sort(
      (a, b) =>
        b.recognizedUnitsSold - a.recognizedUnitsSold ||
        b.recognizedRevenue - a.recognizedRevenue ||
        a.maskedSku.localeCompare(b.maskedSku),
    )
    .slice(0, topLimit);

  const lowestPerformingSkus = [...allSkuPerformances]
    .filter((s) => s.recognizedRevenue > 0)
    .sort(
      (a, b) =>
        a.recognizedRevenue - b.recognizedRevenue ||
        a.recognizedUnitsSold - b.recognizedUnitsSold ||
        a.maskedSku.localeCompare(b.maskedSku),
    )
    .slice(0, lowLimit);

  const nonMovingList: NonMovingSku[] = [...allSkuPerformances]
    .filter((s) => s.recognizedUnitsSold === 0 && s.recognizedRevenue === 0)
    .sort((a, b) => b.totalLinesObserved - a.totalLinesObserved || a.maskedSku.localeCompare(b.maskedSku))
    .map((s) => ({
      ...s,
      nonMovingReason: `0 recognized units sold and $0.00 recognized revenue in period (observed only in: ${s.statusesObserved.join(", ")})`,
    }));

  const cappedNonMoving =
    options.maxNonMovingToList !== undefined
      ? nonMovingList.slice(0, options.maxNonMovingToList)
      : nonMovingList;

  // Monthly trends sorted chronologically
  const sortedMonths = Array.from(monthMap.values()).sort((a, b) =>
    a.month.localeCompare(b.month),
  );
  const monthlyTrends: MonthlyTrend[] = sortedMonths.map((m, idx) => {
    const prev = idx > 0 ? sortedMonths[idx - 1] : undefined;
    const momChange =
      prev && prev.recognizedCents > 0
        ? roundTo(((m.recognizedCents - prev.recognizedCents) / prev.recognizedCents) * 100, 2)
        : null;
    const distinctOrders = m.recognizedOrderIds.size;
    return {
      month: m.month,
      firstDate: m.minDateIso,
      lastDate: m.maxDateIso,
      activeDays: m.activeDays.size,
      isPartialMonth: m.activeDays.size < 15,
      recognizedRevenue: centsToDollars(m.recognizedCents),
      recognizedUnitsSold: m.recognizedUnits,
      recognizedOrderLines: m.recognizedLines,
      distinctOrderCount: distinctOrders,
      averageOrderValue:
        distinctOrders > 0
          ? centsToDollars(Math.round(m.recognizedCents / distinctOrders))
          : 0,
      momRevenueChangePercent: momChange,
      ojShippingRevenue: centsToDollars(m.ojShippingCents),
      cancelledAmount: centsToDollars(m.cancelledCents),
      pendingAmount: centsToDollars(m.pendingCents),
    };
  });

  // Order status breakdown
  const totalLines = records.length;
  const orderStatusBreakdown: OrderStatusBreakdown[] = Array.from(statusMap.values())
    .sort((a, b) => b.lineCount - a.lineCount)
    .map((s) => ({
      orderStatus: s.orderStatus,
      disposition: s.disposition,
      includedInRecognizedSales: s.includedInRecognizedSales,
      lineCount: s.lineCount,
      distinctOrderCount: s.orderIds.size,
      totalUnits: s.totalUnits,
      totalAmount: centsToDollars(s.totalCents),
      lineSharePercent: sharePercent(s.lineCount, totalLines),
    }));

  const ojAcc = statusMap.get("OJ Shipping");
  const ojShippingSummary = {
    lineCount: ojAcc?.lineCount ?? 0,
    distinctOrderCount: ojAcc?.orderIds.size ?? 0,
    totalUnits: ojAcc?.totalUnits ?? 0,
    totalAmount: ojAcc ? centsToDollars(ojAcc.totalCents) : 0,
  };

  // Shipping carrier breakdown
  const shippingCarrierBreakdown: CarrierBreakdown[] = Array.from(carrierMap.values())
    .sort((a, b) => b.recognizedCents - a.recognizedCents || b.allLinesCount - a.allLinesCount)
    .map((c) => ({
      shippingCarrier: c.shippingCarrier,
      isUnmapped: c.isUnmapped,
      allLinesCount: c.allLinesCount,
      allLinesSharePercent: sharePercent(c.allLinesCount, totalLines),
      recognizedLineCount: c.recognizedLineCount,
      recognizedDistinctOrders: c.recognizedOrderIds.size,
      recognizedUnits: c.recognizedUnits,
      recognizedRevenue: centsToDollars(c.recognizedCents),
      recognizedRevenueSharePercent: sharePercent(c.recognizedCents, totalRecognizedCents),
    }));

  const toVendorPerformanceList = (map: Map<string, VendorAccumulator>): VendorPerformance[] =>
    Array.from(map.values())
      .sort((a, b) => b.recognizedCents - a.recognizedCents || b.recognizedLines - a.recognizedLines)
      .map((v) => ({
        name: v.name,
        recognizedRevenue: centsToDollars(v.recognizedCents),
        recognizedUnits: v.recognizedUnits,
        recognizedOrderLines: v.recognizedLines,
        distinctOrderCount: v.recognizedOrderIds.size,
        distinctSkus: v.recognizedSkus.size,
        revenueSharePercent: sharePercent(v.recognizedCents, totalRecognizedCents),
        ojShippingLines: v.ojShippingLines,
        cancelledLines: v.cancelledLines,
        pendingLines: v.pendingLines,
      }));

  const calendarDays =
    minDateIso && maxDateIso
      ? Math.round(
          (Date.parse(`${maxDateIso}T00:00:00Z`) - Date.parse(`${minDateIso}T00:00:00Z`)) /
            86_400_000,
        ) + 1
      : 0;

  const distinctRecognizedOrderCount = distinctRecognizedOrders.size;
  const averageOrderValue =
    distinctRecognizedOrderCount > 0
      ? centsToDollars(Math.round(totalRecognizedCents / distinctRecognizedOrderCount))
      : 0;
  const averageLineValue =
    recognizedOrderLines > 0
      ? centsToDollars(Math.round(totalRecognizedCents / recognizedOrderLines))
      : 0;

  const report: SalesSummaryReport = {
    generatedAt: new Date().toISOString(),
    periodCovered: {
      startDate: minDateIso,
      endDate: maxDateIso,
      calendarDays,
    },
    overview: {
      totalRecognizedSales: centsToDollars(totalRecognizedCents),
      totalUnitsSold,
      totalOrderLines: totalLines,
      recognizedOrderLines,
      distinctOrderCountAll: distinctOrdersAll.size,
      distinctRecognizedOrderCount,
      averageOrderValue,
      averageLineValue,
      distinctSkuCount: distinctSkusAll.size,
      recognizedSkuCount: recognizedSkus.size,
    },
    topSkusByRevenue,
    topSkusByUnitsSold,
    lowestPerformingSkus,
    nonMovingSkus: {
      basis:
        "Scoped strictly to SKUs present in the sales dataset that recorded 0 recognized units sold and $0.00 recognized revenue during the period (e.g., Cancelled, Pending, or OJ Shipping only). Vendor sheet SKUs are disjoint (0 overlap) and not joined.",
      count: nonMovingList.length,
      skus: cappedNonMoving,
    },
    monthlyTrends,
    orderStatusBreakdown,
    ojShippingSummary,
    shippingCarrierBreakdown,
    vendorPerformance: toVendorPerformanceList(vendorMap),
    vendorTypePerformance: toVendorPerformanceList(vendorTypeMap),
    policiesAndDataQuality: {
      recognizedStatuses: ["Processed"],
      separatelyReportedStatuses: ["OJ Shipping"],
      excludedStatuses: ["Cancelled", "Pending", "Unknown"],
      revenueFieldPolicy:
        "Line revenue uses the validated `amount` field in integer cents after cross-checking against `quantity * price` (tolerance $0.05).",
      duplicateOrderHandlingPolicy:
        "Multiple order lines sharing an orderId are summed by line, while distinct orders are deduplicated by orderId to avoid double counting orders. Exact duplicate lines are flagged and excluded from recognized sales.",
      invalidQuantityAndAmountPolicy:
        "Negative quantity, negative amount, or duplicate lines are excluded from recognized sales and flagged. Processed lines with quantity > 0 and amount = 0 (e.g., warranty/promotional shipments) contribute $0.00 to revenue and are audited explicitly.",
      amountDiscrepancyCount,
      maxAmountDiscrepancy: centsToDollars(maxAmountDiscrepancyCents),
      discrepancySamples,
      zeroOrNegativeQuantityCount,
      zeroOrNegativeAmountCount,
      zeroAmountProcessedLineCount,
      zeroAmountProcessedUnits,
      excludedNegativeOrDuplicateProcessedLines,
      duplicateLineCount,
      unmappedCarrierLineCount,
      unknownStatusLineCount,
    },
  };

  return SalesSummaryReportSchema.parse(report);
}
