import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inspectWorkbook } from "../src/data/data-inspector.js";
import { readExcelWorkbook } from "../src/data/excel-reader.js";

describe("data-inspector", () => {
  let tempDir: string;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "benzara-inspect-tests-"));
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("computes missing values, duplicates, invalid numbers, statuses, carriers, and date ranges", async () => {
    const filePath = path.join(tempDir, "quality.xlsx");
    const wb = new ExcelJS.Workbook();

    const vendor = wb.addWorksheet("vendor data");
    vendor.addRow(["SKU", "Masked SKU", "Image URL 1", "Weight1", "Bullet 1", "Bullet 2"]);
    vendor.addRow(["V-1", "V-1", "https://example.com/1.jpg", 25, "Solid wood", null]);
    vendor.addRow(["V-1", "V-1", "https://example.com/1.jpg", 25, "Solid wood", null]); // exact dup + SKU dup
    vendor.addRow(["V-2", "V-2", "not-a-url", "abc", null, null]); // invalid url + non-numeric Weight1
    vendor.addRow([null, null, null, null, null, null]); // empty row

    const sales = wb.addWorksheet("sales data");
    sales.addRow([
      "orderDate",
      "orderId",
      "Masked SKU",
      "quantity",
      "price",
      "amount",
      "orderStatus",
      "shippingCarrier",
    ]);
    sales.addRow([
      new Date("2025-07-01T00:00:00Z"),
      101,
      "S-100",
      2,
      50,
      100,
      "Processed",
      "FEDX",
    ]);
    sales.addRow([
      new Date("2025-08-15T00:00:00Z"),
      102,
      "S-200",
      -1,
      50,
      -50,
      "Cancelled",
      "Carrier Not Mapped",
    ]);
    sales.addRow([
      "bad-date",
      103,
      "S-300",
      1,
      40,
      99,
      "Pending",
      null,
    ]);

    await wb.xlsx.writeFile(filePath);

    const workbook = await readExcelWorkbook(filePath);
    const report = inspectWorkbook(workbook);

    const vendorProfile = report.worksheets["vendor data"]!;
    expect(vendorProfile.rowCount).toBe(4);
    expect(vendorProfile.emptyRowCount).toBe(1);
    expect(vendorProfile.duplicates.exactRowDuplicateCount).toBe(1);
    expect(vendorProfile.duplicates.keyDuplicateCount).toBe(1);
    expect(vendorProfile.invalidNumericalValues.nonNumericTotal).toBe(1);
    expect(vendorProfile.missingValues["Bullet 2"]?.missingCount).toBe(4);
    expect(report.vendorHighlights?.invalidImageUrlCount).toBe(1);

    const salesProfile = report.worksheets["sales data"]!;
    expect(salesProfile.invalidNumericalValues.negativeTotal).toBe(2); // quantity -1, amount -50
    expect(report.salesHighlights?.dateRange.minDate).toBe("2025-07-01T00:00:00.000Z");
    expect(report.salesHighlights?.dateRange.maxDate).toBe("2025-08-15T00:00:00.000Z");
    expect(report.salesHighlights?.dateRange.invalidDateCount).toBe(1);
    expect(report.salesHighlights?.amountMismatchCount).toBe(1);
    expect(report.salesHighlights?.orderStatusDistribution.map((d) => d.value)).toEqual(
      expect.arrayContaining(["Processed", "Cancelled", "Pending"]),
    );
    expect(report.salesHighlights?.shippingCarrierDistribution.map((d) => d.value)).toEqual(
      expect.arrayContaining(["FEDX", "Carrier Not Mapped", "(missing)"]),
    );
    expect(report.crossSheetCheck.performedJoin).toBe(false);
    expect(report.crossSheetCheck.sharedSkuCount).toBe(0);
  });

  it("ingests and inspects the real assignment workbook without throwing", async () => {
    const workbook = await readExcelWorkbook(path.resolve("data", "input", "test data.xlsx"), {
      requiredSheets: ["vendor data", "sales data"],
    });
    const report = inspectWorkbook(workbook);

    expect(report.worksheetNames).toEqual(["vendor data", "sales data"]);
    expect(report.vendorHighlights?.totalSkus).toBe(25);
    expect(report.salesHighlights?.totalOrderLines).toBeGreaterThan(10000);
    expect(report.crossSheetCheck.sharedSkuCount).toBe(0);
  });
});
