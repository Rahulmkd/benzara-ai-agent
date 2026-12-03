import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SalesAgent, type SalesInsightProvider } from "../src/agents/sales/sales-agent.js";
import { analyzeSalesData } from "../src/analytics/sales-analytics.js";
import { cleanAndValidateSalesData } from "../src/data/data-validator.js";
import { findWorksheetByName, readExcelWorkbook } from "../src/data/excel-reader.js";
import type { CleanedSalesRecord } from "../src/models/sales.schema.js";

function makeRecord(overrides: Partial<CleanedSalesRecord>): CleanedSalesRecord {
  const orderDate = overrides.orderDate ?? new Date("2025-07-10T00:00:00.000Z");
  return {
    sourceRowNumber: 2,
    orderDate,
    orderDateIso: orderDate.toISOString(),
    orderId: "ORD-1",
    invoiceNumber: "ORD-1",
    customerReferenceNumber: "REF-1",
    itemName: "SKU-1",
    maskedSku: "SKU-1",
    quantity: 1,
    price: 100,
    amount: 100,
    customerName: "Acme",
    rawOrderStatus: "Processed",
    orderStatus: "Processed",
    orderDisposition: "RECOGNIZED",
    includeInRecognizedSales: true,
    rawShippingCarrier: "FEDX",
    shippingCarrier: "FEDX",
    vendor: "WareHouse",
    vendorType: "Supplier A",
    flags: {
      isCancelled: false,
      isPending: false,
      isOjShipping: false,
      isUnknownStatus: false,
      isZeroOrNegativeQuantity: false,
      isZeroOrNegativeAmount: false,
      isDuplicateLine: false,
      isCarrierUnmapped: false,
      isAmountMismatch: false,
    },
    exclusionReasons: [],
    ...overrides,
  };
}

describe("sales analytics & sales agent", () => {
  let tempDir: string;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "benzara-sales-agent-"));
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("computes decimal-safe recognized revenue, units, distinct order AOV, discrepancies, and non-moving SKUs independently", () => {
    const records: CleanedSalesRecord[] = [
      // Order ORD-100 has TWO lines -> should count as 1 distinct order!
      makeRecord({
        sourceRowNumber: 2,
        orderDate: new Date("2025-07-05T00:00:00.000Z"),
        orderId: "ORD-100",
        maskedSku: "SKU-A",
        quantity: 2,
        price: 19.99,
        amount: 39.98,
        shippingCarrier: "FEDX",
        vendor: "WareHouse",
        vendorType: "Alpha",
      }),
      makeRecord({
        sourceRowNumber: 3,
        orderDate: new Date("2025-07-05T00:00:00.000Z"),
        orderId: "ORD-100",
        maskedSku: "SKU-B",
        quantity: 3,
        price: 10.05,
        amount: 30.15,
        shippingCarrier: "FEDX",
        vendor: "Import",
        vendorType: "Beta",
      }),
      // Order ORD-101 in August with a $5.00 amount discrepancy vs qty*price (amount=45, qty*price=50)
      makeRecord({
        sourceRowNumber: 4,
        orderDate: new Date("2025-08-10T00:00:00.000Z"),
        orderId: "ORD-101",
        maskedSku: "SKU-A",
        quantity: 1,
        price: 50.0,
        amount: 45.0,
        shippingCarrier: "Unmapped",
        vendor: "WareHouse",
        vendorType: "Alpha",
        flags: {
          isCancelled: false,
          isPending: false,
          isOjShipping: false,
          isUnknownStatus: false,
          isZeroOrNegativeQuantity: false,
          isZeroOrNegativeAmount: false,
          isDuplicateLine: false,
          isCarrierUnmapped: true,
          isAmountMismatch: true,
        },
      }),
      // Excluded duplicate Processed line -> must NOT inflate revenue or units
      makeRecord({
        sourceRowNumber: 5,
        orderDate: new Date("2025-08-10T00:00:00.000Z"),
        orderId: "ORD-101",
        maskedSku: "SKU-A",
        quantity: 1,
        price: 45.0,
        amount: 45.0,
        flags: {
          isCancelled: false,
          isPending: false,
          isOjShipping: false,
          isUnknownStatus: false,
          isZeroOrNegativeQuantity: false,
          isZeroOrNegativeAmount: false,
          isDuplicateLine: true,
          isCarrierUnmapped: false,
          isAmountMismatch: false,
        },
      }),
      // Separately reported OJ Shipping
      makeRecord({
        sourceRowNumber: 6,
        orderDate: new Date("2025-08-12T00:00:00.000Z"),
        orderId: "ORD-102",
        maskedSku: "SKU-OJ",
        quantity: 2,
        price: 200,
        amount: 400,
        rawOrderStatus: "OJ Shipping",
        orderStatus: "OJ Shipping",
        orderDisposition: "SEPARATE_REPORT",
        includeInRecognizedSales: false,
        flags: {
          isCancelled: false,
          isPending: false,
          isOjShipping: true,
          isUnknownStatus: false,
          isZeroOrNegativeQuantity: false,
          isZeroOrNegativeAmount: false,
          isDuplicateLine: false,
          isCarrierUnmapped: false,
          isAmountMismatch: false,
        },
      }),
      // Cancelled order -> excluded, and SKU-CANC becomes a non-moving SKU in sales universe
      makeRecord({
        sourceRowNumber: 7,
        orderDate: new Date("2025-08-14T00:00:00.000Z"),
        orderId: "ORD-103",
        maskedSku: "SKU-CANC",
        quantity: 0,
        price: 90,
        amount: 0,
        rawOrderStatus: "Cancelled",
        orderStatus: "Cancelled",
        orderDisposition: "EXCLUDED",
        includeInRecognizedSales: false,
        flags: {
          isCancelled: true,
          isPending: false,
          isOjShipping: false,
          isUnknownStatus: false,
          isZeroOrNegativeQuantity: true,
          isZeroOrNegativeAmount: true,
          isDuplicateLine: false,
          isCarrierUnmapped: false,
          isAmountMismatch: false,
        },
      }),
      // Pending order -> excluded
      makeRecord({
        sourceRowNumber: 8,
        orderDate: new Date("2025-08-15T00:00:00.000Z"),
        orderId: "ORD-104",
        maskedSku: "SKU-PEND",
        quantity: 1,
        price: 75,
        amount: 75,
        rawOrderStatus: "Pending",
        orderStatus: "Pending",
        orderDisposition: "EXCLUDED",
        includeInRecognizedSales: false,
        flags: {
          isCancelled: false,
          isPending: true,
          isOjShipping: false,
          isUnknownStatus: false,
          isZeroOrNegativeQuantity: false,
          isZeroOrNegativeAmount: false,
          isDuplicateLine: false,
          isCarrierUnmapped: false,
          isAmountMismatch: false,
        },
      }),
    ];

    const summary = analyzeSalesData(records);

    // 39.98 + 30.15 + 45.00 = 115.13 (avoiding IEEE-754 float errors & duplicate/cancelled/pending/OJ)
    expect(summary.overview.totalRecognizedSales).toBe(115.13);
    expect(summary.overview.totalUnitsSold).toBe(6); // 2 + 3 + 1
    expect(summary.overview.totalOrderLines).toBe(7);
    expect(summary.overview.recognizedOrderLines).toBe(3);
    expect(summary.overview.distinctRecognizedOrderCount).toBe(2); // ORD-100 & ORD-101
    expect(summary.overview.distinctOrderCountAll).toBe(5); // ORD-100..104
    expect(summary.overview.averageOrderValue).toBe(57.57); // 115.13 / 2 = 57.565 -> 57.57
    expect(summary.overview.averageLineValue).toBe(38.38); // 115.13 / 3 = 38.3766 -> 38.38

    expect(summary.topSkusByRevenue[0]?.maskedSku).toBe("SKU-A");
    expect(summary.topSkusByRevenue[0]?.recognizedRevenue).toBe(84.98);
    expect(summary.topSkusByUnitsSold[0]?.maskedSku).toBe("SKU-A");
    expect(summary.topSkusByUnitsSold[0]?.recognizedUnitsSold).toBe(3);
    expect(summary.topSkusByUnitsSold[1]?.maskedSku).toBe("SKU-B");
    expect(summary.topSkusByUnitsSold[1]?.recognizedUnitsSold).toBe(3);

    expect(summary.ojShippingSummary).toEqual({
      lineCount: 1,
      distinctOrderCount: 1,
      totalUnits: 2,
      totalAmount: 400,
    });

    expect(summary.nonMovingSkus.count).toBe(3); // SKU-OJ, SKU-CANC, SKU-PEND
    expect(summary.policiesAndDataQuality.amountDiscrepancyCount).toBe(1);
    expect(summary.policiesAndDataQuality.maxAmountDiscrepancy).toBe(5);
    expect(summary.policiesAndDataQuality.excludedNegativeOrDuplicateProcessedLines).toBe(1);

    // Explicitly assert lowestPerformingSkus, monthlyTrends, orderStatusBreakdown, and vendorPerformance
    expect(summary.lowestPerformingSkus[0]?.maskedSku).toBe("SKU-B");
    expect(summary.lowestPerformingSkus[0]?.recognizedRevenue).toBe(30.15);

    expect(summary.monthlyTrends).toHaveLength(2);
    expect(summary.monthlyTrends[0]).toMatchObject({
      month: "2025-07",
      recognizedRevenue: 70.13,
      recognizedUnitsSold: 5,
      distinctOrderCount: 1,
      momRevenueChangePercent: null,
    });
    expect(summary.monthlyTrends[1]).toMatchObject({
      month: "2025-08",
      recognizedRevenue: 45,
      recognizedUnitsSold: 1,
      distinctOrderCount: 1,
      momRevenueChangePercent: -35.83,
    });

    const processedStatus = summary.orderStatusBreakdown.find((s) => s.orderStatus === "Processed");
    expect(processedStatus?.lineCount).toBe(4);
    expect(processedStatus?.totalAmount).toBe(160.13);

    expect(summary.vendorPerformance.find((v) => v.name === "WareHouse")?.recognizedRevenue).toBe(84.98);
    expect(summary.vendorPerformance.find((v) => v.name === "Import")?.recognizedRevenue).toBe(30.15);
    expect(summary.vendorTypePerformance.find((v) => v.name === "Alpha")?.recognizedRevenue).toBe(84.98);
  });

  it("exports an 8-tab ExcelJS workbook and JSON reports using injected insight provider", async () => {
    const records: CleanedSalesRecord[] = [
      makeRecord({ sourceRowNumber: 2, orderId: "O1", maskedSku: "S1", quantity: 2, price: 50, amount: 100 }),
      makeRecord({
        sourceRowNumber: 3,
        orderDate: new Date("2025-08-01T00:00:00.000Z"),
        orderId: "O2",
        maskedSku: "S2",
        quantity: 1,
        price: 200,
        amount: 200,
      }),
    ];

    const fakeProvider: SalesInsightProvider = {
      generateInsights: async (summary) => ({
        generatedAt: new Date().toISOString(),
        generatedBy: "deterministic_analytics",
        periodCovered: {
          startDate: summary.periodCovered.startDate,
          endDate: summary.periodCovered.endDate,
        },
        insights: [
          {
            id: "i1",
            category: "revenue_concentration",
            title: "T1",
            summary: "S1",
            supportingMetrics: { totalRecognizedSales: summary.overview.totalRecognizedSales },
            recommendedAction: "A1",
          },
          {
            id: "i2",
            category: "monthly_trends",
            title: "T2",
            summary: "S2",
            supportingMetrics: { totalUnitsSold: summary.overview.totalUnitsSold },
            recommendedAction: "A2",
          },
          {
            id: "i3",
            category: "vendor_performance",
            title: "T3",
            summary: "S3",
            supportingMetrics: { distinctOrders: summary.overview.distinctRecognizedOrderCount },
            recommendedAction: "A3",
          },
        ],
      }),
    };

    const agent = new SalesAgent({ insightProvider: fakeProvider });
    const res = await agent.run(records, { outputDir: tempDir, writeOutputs: true });

    expect(res.outputPaths).toBeDefined();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(res.outputPaths!.excelPath);
    expect(wb.worksheets.map((w) => w.name)).toEqual([
      "Summary",
      "Top Products",
      "Low Performing Products",
      "Monthly Trends",
      "Order Status",
      "Shipping Analysis",
      "Vendor Analysis",
      "Data Quality",
    ]);
  });

  it("produces verified metrics on the real test data.xlsx sales worksheet", async () => {
    const wb = await readExcelWorkbook(path.resolve("data", "input", "test data.xlsx"), {
      requiredSheets: ["sales data"],
    });
    const salesSheet = findWorksheetByName(wb, "sales data");
    const cleaned = cleanAndValidateSalesData(salesSheet);
    const agent = new SalesAgent();
    const res = await agent.run(cleaned.validRecords, { writeOutputs: false });

    expect(res.summary.overview.totalRecognizedSales).toBe(2486417.02);
    expect(res.summary.overview.totalUnitsSold).toBe(11790);
    expect(res.summary.overview.totalOrderLines).toBe(10692);
    expect(res.summary.overview.recognizedOrderLines).toBe(9771);
    expect(res.summary.overview.distinctRecognizedOrderCount).toBe(9503);
    expect(res.summary.topSkusByRevenue).toHaveLength(10);
    expect(res.summary.topSkusByUnitsSold).toHaveLength(10);
    expect(res.insights.insights.length).toBe(5);
  });
});
