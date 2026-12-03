import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  findWorksheetByName,
  mapColumnsSafely,
  readExcelWorkbook,
} from "../src/data/excel-reader.js";
import { AppError, ErrorCode, FileIoError, ValidationError } from "../src/utils/errors.js";

describe("excel-reader", () => {
  let tempDir: string;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "benzara-excel-tests-"));
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("loads a valid workbook, detects worksheets dynamically, and preserves original headers & values", async () => {
    const filePath = path.join(tempDir, "valid.xlsx");
    const wb = new ExcelJS.Workbook();

    const vendor = wb.addWorksheet("vendor data");
    vendor.addRow(["SKU", "Brand", "Bullet 1", "Weight1"]);
    vendor.addRow(["SKU-1", "Benjara", { richText: [{ text: "Solid wood" }] }, 42.5]);
    vendor.addRow(["SKU-2", "Benjara", null, 0]);

    const sales = wb.addWorksheet("sales data");
    sales.addRow(["orderDate", "orderId", "Masked SKU", "quantity", "price", "amount"]);
    sales.addRow([new Date("2025-07-10T00:00:00Z"), 1001, "M-1", 2, 50, { formula: "D2*E2", result: 100 }]);

    await wb.xlsx.writeFile(filePath);

    const data = await readExcelWorkbook(filePath, {
      requiredSheets: ["vendor data", "sales data"],
    });

    expect(data.workbookName).toBe("valid.xlsx");
    expect(data.worksheetNames).toEqual(["vendor data", "sales data"]);

    const vendorSheet = findWorksheetByName(data, "VENDOR DATA");
    expect(vendorSheet.headers).toEqual(["SKU", "Brand", "Bullet 1", "Weight1"]);
    expect(vendorSheet.rowCount).toBe(2);
    expect(vendorSheet.rows[0]?.data["Bullet 1"]).toBe("Solid wood");
    expect(vendorSheet.rows[1]?.data["Bullet 1"]).toBeNull();

    const salesSheet = findWorksheetByName(data, "sales data");
    expect(salesSheet.rows[0]?.data["amount"]).toBe(100);
    expect(salesSheet.rows[0]?.data["orderDate"]).toBeInstanceOf(Date);
  });

  it("preserves empty rows without discarding original rows", async () => {
    const filePath = path.join(tempDir, "empty-rows.xlsx");
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("vendor data");
    ws.addRow(["SKU", "Color"]);
    ws.addRow(["SKU-1", "Oak"]);
    ws.addRow([null, null]);
    ws.addRow(["SKU-2", "Walnut"]);
    await wb.xlsx.writeFile(filePath);

    const data = await readExcelWorkbook(filePath);
    const sheet = data.worksheets["vendor data"]!;

    expect(sheet.rowCount).toBe(3);
    expect(sheet.emptyRowCount).toBe(1);
    expect(sheet.rows[1]?.isEmpty).toBe(true);
    expect(sheet.rows[1]?.rowNumber).toBe(3);
    expect(sheet.rows[2]?.data["SKU"]).toBe("SKU-2");
  });

  it("throws FileIoError when workbook file does not exist", async () => {
    await expect(
      readExcelWorkbook(path.join(tempDir, "does-not-exist.xlsx")),
    ).rejects.toBeInstanceOf(FileIoError);
  });

  it("throws DATA_PARSING_ERROR when workbook file is corrupted or not a valid xlsx", async () => {
    const badPath = path.join(tempDir, "corrupt.xlsx");
    await fs.writeFile(badPath, "not-an-excel-archive", "utf8");

    await expect(readExcelWorkbook(badPath)).rejects.toMatchObject({
      code: ErrorCode.DATA_PARSING_ERROR,
    });
    await expect(readExcelWorkbook(badPath)).rejects.toBeInstanceOf(AppError);
  });

  it("throws ValidationError when required worksheets are missing", async () => {
    const filePath = path.join(tempDir, "missing-sheet.xlsx");
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet("only_one_sheet").addRow(["A"]);
    await wb.xlsx.writeFile(filePath);

    await expect(
      readExcelWorkbook(filePath, { requiredSheets: ["vendor data", "sales data"] }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("safely maps expected logical columns across casing and aliases", () => {
    const result = mapColumnsSafely(
      ["SKU", "Assembly Required", "Vendor1 Name", "Extra Col"],
      {
        sku: ["sku"],
        assembly: ["Assembly Required", "Assembly"],
        vendor: ["Vendor1 Name", "Vendor"],
        missingCol: ["NonExistent"],
      },
    );

    expect(result.mapping.sku).toBe("SKU");
    expect(result.mapping.assembly).toBe("Assembly Required");
    expect(result.mapping.vendor).toBe("Vendor1 Name");
    expect(result.missingLogicalFields).toEqual(["missingCol"]);
    expect(result.unmappedHeaders).toEqual(["Extra Col"]);
  });
});
