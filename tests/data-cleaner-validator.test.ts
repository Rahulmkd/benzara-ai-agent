import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  cleanAndValidateSalesData,
  cleanAndValidateVendorData,
  runDataCleaningPipeline,
} from "../src/data/data-validator.js";
import { type WorksheetData, readExcelWorkbook } from "../src/data/excel-reader.js";
import { DEFAULT_ORDER_STATUS_POLICY, type OrderStatusPolicy } from "../src/models/sales.schema.js";

function makeVendorSheet(rows: Array<Record<string, string | number | null>>): WorksheetData {
  const headers = [
    "SKU",
    "Masked SKU",
    "Vendor1 Name",
    "Category",
    "Color",
    "Material Used",
    "Assembly Required",
    "Brand",
    "Bullet 1",
    "Bullet 2",
    "Bullet 3",
    "Bullet 4",
    "Image URL 1",
    "Weight1",
    "Length1",
    "Width1",
    "Height1",
    "Dim1",
  ];
  return {
    name: "vendor data",
    headerRowNumber: 1,
    headers,
    rowCount: rows.length,
    emptyRowCount: 0,
    columnCount: headers.length,
    rows: rows.map((data, idx) => ({
      rowNumber: idx + 2,
      isEmpty: Object.values(data).every((v) => v === null || v === ""),
      data: Object.fromEntries(headers.map((h) => [h, data[h] ?? null])),
    })),
  };
}

function makeSalesSheet(
  rows: Array<Record<string, string | number | Date | null>>,
): WorksheetData {
  const headers = [
    "orderDate",
    "orderId",
    "invoiceNumber",
    "customerReferenceNumber",
    "itemName",
    "Masked SKU",
    "quantity",
    "price",
    "amount",
    "Customer Name",
    "orderStatus",
    "shippingCarrier",
    "Vendor",
    "vendorType",
  ];
  return {
    name: "sales data",
    headerRowNumber: 1,
    headers,
    rowCount: rows.length,
    emptyRowCount: 0,
    columnCount: headers.length,
    rows: rows.map((data, idx) => ({
      rowNumber: idx + 2,
      isEmpty: Object.values(data).every((v) => v === null || v === ""),
      data: Object.fromEntries(headers.map((h) => [h, data[h] ?? null])),
    })),
  };
}

describe("data cleaning & validation pipeline", () => {
  it("handles missing bullet values, deduplicates bullets, normalizes color/material, and preserves missing product attributes without inventing them", () => {
    const sheet = makeVendorSheet([
      {
        SKU: "  SKU-100 ",
        "Masked SKU": "SKU-100",
        "Vendor1 Name": " Lilola   Home ",
        Category: "Furniture",
        Color: " Dark Gray ,  Black , dark gray ",
        "Material Used": " MDF,  Faux Marble,  PU Foil,  ",
        "Assembly Required": "Yes",
        Brand: "Benjara",
        "Bullet 1": "  Solid   wood frame ",
        "Bullet 2": "   ",
        "Bullet 3": "Solid wood frame",
        "Bullet 4": "Plush corduroy upholstery",
        "Image URL 1": "https://example.com/sku100.jpg",
        Weight1: 55,
        Length1: 30,
        Width1: 20,
        Height1: 18,
        Dim1: "30x20x18",
      },
      {
        SKU: "SKU-101",
        "Masked SKU": null,
        Color: null,
        "Material Used": null,
        "Assembly Required": null,
        "Bullet 1": null,
        "Bullet 2": null,
        "Image URL 1": "https://example.com/sku101.jpg",
        Weight1: 0,
        Length1: 0,
        Width1: 0,
        Height1: 0,
        Dim1: null,
      },
      {
        SKU: "BAD SKU!",
        "Image URL 1": "not-a-valid-url",
      },
    ]);

    const result = cleanAndValidateVendorData(sheet);

    expect(result.summary.validCount).toBe(2);
    expect(result.summary.invalidCount).toBe(1);
    expect(result.invalidRecords[0]?.sourceRowNumber).toBe(4);

    const first = result.validRecords[0]!;
    expect(first.sourceRowNumber).toBe(2);
    expect(first.sku).toBe("SKU-100");
    expect(first.vendorName).toBe("Lilola Home");
    expect(first.color).toBe("Dark Gray, Black");
    expect(first.colors).toEqual(["Dark Gray", "Black"]);
    expect(first.materialUsed).toBe("MDF, Faux Marble, PU Foil");
    expect(first.materials).toEqual(["MDF", "Faux Marble", "PU Foil"]);
    expect(first.assemblyRequired).toBe(true);
    expect(first.bullets).toEqual(["Solid wood frame", "Plush corduroy upholstery"]);
    expect(first.duplicateBulletsRemoved).toBe(1);
    expect(first.productDimensions).toHaveLength(1);

    const second = result.validRecords[1]!;
    expect(second.color).toBeNull();
    expect(second.materialUsed).toBeNull();
    expect(second.assemblyRequired).toBeNull();
    expect(second.bullets).toEqual([]);
    expect(second.productDimensions).toEqual([]);
    expect(result.warnings.some((w) => w.code === "NO_BULLETS_POPULATED")).toBe(true);
  });

  it("isolates invalid dates and invalid numbers without crashing valid sales records", () => {
    const sheet = makeSalesSheet([
      {
        orderDate: "not-a-date",
        orderId: 1001,
        "Masked SKU": "M-1",
        quantity: 2,
        price: 50,
        amount: 100,
        orderStatus: "Processed",
        shippingCarrier: "FEDX",
      },
      {
        orderDate: new Date("2025-07-15T00:00:00Z"),
        orderId: 1002,
        "Masked SKU": "M-2",
        quantity: "invalid-qty",
        price: 50,
        amount: 100,
        orderStatus: "Processed",
        shippingCarrier: "UPSN",
      },
      {
        orderDate: "2025-07-16T00:00:00Z",
        orderId: 1003,
        "Masked SKU": "M-3",
        quantity: 3,
        price: 40,
        amount: 120,
        orderStatus: "Processed",
        shippingCarrier: "FEDX",
      },
    ]);

    const result = cleanAndValidateSalesData(sheet);

    expect(result.summary.validCount).toBe(1);
    expect(result.summary.invalidCount).toBe(2);
    expect(result.invalidRecords.map((r) => r.sourceRowNumber)).toEqual([2, 3]);
    expect(result.validRecords[0]?.sourceRowNumber).toBe(4);
    expect(result.validRecords[0]?.orderDate).toBeInstanceOf(Date);
    expect(result.validRecords[0]?.quantity).toBe(3);
  });

  it("classifies Processed, OJ Shipping, Cancelled, Pending, Unexpected statuses, Unmapped carriers, zero/negative numbers, and duplicate lines", () => {
    const sheet = makeSalesSheet([
      {
        orderDate: new Date("2025-07-10T00:00:00Z"),
        orderId: 2001,
        "Masked SKU": "SKU-A",
        itemName: "SKU-A",
        quantity: 2,
        price: 100,
        amount: 200,
        orderStatus: "Processed",
        shippingCarrier: "fedex",
      },
      {
        orderDate: new Date("2025-07-10T00:00:00Z"),
        orderId: 2001,
        "Masked SKU": "SKU-A",
        itemName: "SKU-A",
        quantity: 2,
        price: 100,
        amount: 200,
        orderStatus: "Processed",
        shippingCarrier: "FEDX",
      }, // duplicate order line
      {
        orderDate: new Date("2025-07-11T00:00:00Z"),
        orderId: 2002,
        "Masked SKU": "SKU-B",
        quantity: 0,
        price: 50,
        amount: 0,
        orderStatus: "Cancelled",
        shippingCarrier: "Carrier Not Mapped",
      },
      {
        orderDate: new Date("2025-07-12T00:00:00Z"),
        orderId: 2003,
        "Masked SKU": "SKU-C",
        quantity: 1,
        price: 75,
        amount: 75,
        orderStatus: "Pending",
        shippingCarrier: null,
      },
      {
        orderDate: new Date("2025-07-13T00:00:00Z"),
        orderId: 2004,
        "Masked SKU": "SKU-D",
        quantity: 1,
        price: 120,
        amount: 120,
        orderStatus: "OJ Shipping",
        shippingCarrier: "LTL",
      },
      {
        orderDate: new Date("2025-07-14T00:00:00Z"),
        orderId: 2005,
        "Masked SKU": "SKU-E",
        quantity: -1,
        price: 80,
        amount: -80,
        orderStatus: "ManualReview",
        shippingCarrier: "Not Mapped",
      },
    ]);

    const result = cleanAndValidateSalesData(sheet);
    expect(result.summary.validCount).toBe(6);
    expect(result.summary.invalidCount).toBe(0);

    const [r1, r2Dup, r3Canc, r4Pend, r5Oj, r6Unk] = result.validRecords;

    expect(r1?.orderStatus).toBe("Processed");
    expect(r1?.includeInRecognizedSales).toBe(true);
    expect(r1?.shippingCarrier).toBe("FEDX");

    expect(r2Dup?.flags.isDuplicateLine).toBe(true);
    expect(r2Dup?.exclusionReasons).toContain("Duplicate order line");

    expect(r3Canc?.orderStatus).toBe("Cancelled");
    expect(r3Canc?.includeInRecognizedSales).toBe(false);
    expect(r3Canc?.flags.isZeroOrNegativeQuantity).toBe(true);
    expect(r3Canc?.flags.isZeroOrNegativeAmount).toBe(true);
    expect(r3Canc?.shippingCarrier).toBe("Unmapped");
    expect(r3Canc?.flags.isCarrierUnmapped).toBe(true);

    expect(r4Pend?.orderStatus).toBe("Pending");
    expect(r4Pend?.includeInRecognizedSales).toBe(false);
    expect(r4Pend?.shippingCarrier).toBe("Unmapped");

    expect(r5Oj?.orderStatus).toBe("OJ Shipping");
    expect(r5Oj?.orderDisposition).toBe("SEPARATE_REPORT");
    expect(r5Oj?.includeInRecognizedSales).toBe(false);

    expect(r6Unk?.orderStatus).toBe("Unknown");
    expect(r6Unk?.orderDisposition).toBe("INVESTIGATE");
    expect(r6Unk?.flags.isUnknownStatus).toBe(true);
    expect(r6Unk?.flags.isZeroOrNegativeQuantity).toBe(true);
    expect(r6Unk?.flags.isZeroOrNegativeAmount).toBe(true);
    expect(r6Unk?.shippingCarrier).toBe("Unmapped");
  });

  it("supports configurable order status policy overrides", () => {
    const customPolicy: OrderStatusPolicy = {
      ...DEFAULT_ORDER_STATUS_POLICY,
      "OJ Shipping": {
        normalizedStatus: "OJ Shipping",
        disposition: "RECOGNIZED",
        includeInRecognizedSales: true,
        reason: "Custom policy includes OJ Shipping in recognized sales",
      },
    };

    const sheet = makeSalesSheet([
      {
        orderDate: new Date("2025-07-13T00:00:00Z"),
        orderId: 3001,
        "Masked SKU": "SKU-OJ",
        quantity: 1,
        price: 100,
        amount: 100,
        orderStatus: "OJ Shipping",
        shippingCarrier: "FEDX",
      },
    ]);

    const result = cleanAndValidateSalesData(sheet, { statusPolicy: customPolicy });
    expect(result.validRecords[0]?.includeInRecognizedSales).toBe(true);
    expect(result.validRecords[0]?.orderDisposition).toBe("RECOGNIZED");
  });

  it("cleans and validates the real test data.xlsx workbook end-to-end in memory", async () => {
    const workbook = await readExcelWorkbook(path.resolve("data", "input", "test data.xlsx"), {
      requiredSheets: ["vendor data", "sales data"],
    });

    const result = await runDataCleaningPipeline(workbook, { writeOutputs: false });

    expect(result.vendor.summary.validCount).toBe(25);
    expect(result.vendor.summary.invalidCount).toBe(0);
    expect(result.sales.summary.validCount).toBe(10692);
    expect(result.sales.summary.invalidCount).toBe(0);
  });
});
