import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ContentAgent,
  extractProductAttributes,
  validateSourceGrounding,
} from "../src/agents/content/content-agent.js";
import type { CleanedVendorProduct } from "../src/models/vendor.schema.js";
import { GeminiProductContentRawSchema } from "../src/models/product.schema.js";
import { type IGeminiService, parseJsonSafely } from "../src/services/gemini.service.js";
import { AppError, ErrorCode, ExternalApiError, RateLimitError } from "../src/utils/errors.js";

function makeVendorProduct(overrides: Partial<CleanedVendorProduct> = {}): CleanedVendorProduct {
  return {
    sourceRowNumber: 2,
    sku: "BM349936",
    maskedSku: "BM349936",
    vendorName: "Lilola Home",
    brand: "Benjara",
    category: "Furniture",
    color: "Black",
    colors: ["Black"],
    materialUsed: "Wood, Iron, Leather Aire, Foam",
    materials: ["Wood", "Iron", "Leather Aire", "Foam"],
    assemblyRequired: true,
    assemblyRequiredRaw: "Yes",
    bullets: [
      "One power reclining chair with LED lights and USB-C port",
      "Sturdy wood and iron frame supports 300lbs comfortably",
      "Soft black leather aire upholstery with foam padding",
      "Two stainless steel cup holders on armrests",
      "Dimensions: 41L x 37W x 41H inches",
    ],
    rawBulletCount: 5,
    duplicateBulletsRemoved: 0,
    imageUrl: "https://example.com/BM349936.jpg",
    productDimensions: [
      {
        slot: 1,
        weight: 118,
        length: 41,
        width: 37,
        height: 41,
        dimLabel: "41x37x41",
      },
    ],
    shippingCartons: [],
    extraAttributes: {},
    ...overrides,
  };
}

describe("product content agent & gemini service", () => {
  let tempDir: string;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "benzara-content-tests-"));
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("extracts product attributes cleanly and uses null when dimensions or weight are missing", () => {
    const complete = makeVendorProduct();
    const attrsComplete = extractProductAttributes(complete);
    expect(attrsComplete.dimensions).toBe("41L x 37W x 41H in");
    expect(attrsComplete.weight).toBe("118 lbs");

    const missingDims = makeVendorProduct({
      productDimensions: [],
      color: null,
      materialUsed: null,
      assemblyRequired: null,
      assemblyRequiredRaw: null,
    });
    const attrsMissing = extractProductAttributes(missingDims);
    expect(attrsMissing.dimensions).toBeNull();
    expect(attrsMissing.weight).toBeNull();
    expect(attrsMissing.color).toBeNull();
    expect(attrsMissing.material).toBeNull();
    expect(attrsMissing.assembly).toBeNull();
  });

  it("validates structured JSON parsing and catches malformed Gemini JSON", () => {
    expect(parseJsonSafely('```json\n{"ok":true}\n```')).toEqual({ ok: true });
    expect(() => parseJsonSafely("{broken json")).toThrowError(AppError);
    try {
      parseJsonSafely("");
    } catch (err) {
      expect((err as AppError).code).toBe(ErrorCode.DATA_PARSING_ERROR);
    }
  });

  it("detects unverified fabricated specifications, colors, materials, and placeholders via source-grounding validation", () => {
    const product = makeVendorProduct();
    const attrs = extractProductAttributes(product);

    const hallucinated = GeminiProductContentRawSchema.parse({
      productTitle: "Benjara Velvet Crimson Reclining Chair",
      productDescription:
        "This 500 lbs capacity velvet recliner includes a 10 year warranty and TODO placeholder finish...",
      keyFeatures: [
        { text: "Supports up to 500 lbs with crimson velvet upholstery", sourceBulletIndices: [1, 99] },
      ],
      insufficientSourceInformation: false,
      limitationNote: null,
    });

    const validation = validateSourceGrounding(product, attrs, hallucinated);
    expect(validation.status).toBe("FAILED");
    expect(validation.isGrounded).toBe(false);
    expect(validation.unverifiedNumbers).toEqual(expect.arrayContaining(["500", "10"]));
    expect(validation.issues.some((i) => i.code === "UNVERIFIED_NUMERIC_SPEC")).toBe(true);
    expect(validation.issues.some((i) => i.code === "UNVERIFIED_MATERIAL_MENTION")).toBe(true);
    expect(validation.issues.some((i) => i.code === "PLACEHOLDER_OR_TRUNCATED_TEXT")).toBe(true);
    expect(validation.issues.some((i) => i.code === "INVALID_BULLET_REFERENCE")).toBe(true);
  });

  it("handles missing bullets and sparse attributes by flagging INSUFFICIENT_DATA without failing", async () => {
    const sparse = makeVendorProduct({
      sku: "SPARSE-01",
      bullets: [],
      productDimensions: [],
      color: null,
      materialUsed: null,
      assemblyRequired: null,
      assemblyRequiredRaw: null,
      category: null,
    });

    const mockGemini: IGeminiService = {
      generateStructured: async () => {
        throw new Error("Should not call Gemini when no bullets or descriptive attributes exist");
      },
    };

    const agent = new ContentAgent({ geminiService: mockGemini });
    const res = await agent.run([sparse], { writeOutputs: false });

    expect(res.batch.totalSkus).toBe(1);
    expect(res.batch.insufficientDataCount).toBe(1);
    expect(res.batch.items[0]?.generationStatus).toBe("INSUFFICIENT_DATA");
    expect(res.batch.items[0]?.features).toEqual([]);
  });

  it("isolates per-SKU API failures while exporting valid SKUs to Excel and JSON", async () => {
    const p1 = makeVendorProduct({ sku: "SKU-OK-1" });
    const p2 = makeVendorProduct({ sku: "SKU-FAIL-2" });

    const mockGemini: IGeminiService = {
      generateStructured: async (req) => {
        if (req.operationName?.includes("SKU-FAIL-2")) {
          throw new RateLimitError("Rate limit exceeded", { provider: "gemini" });
        }
        return {
          model: "gemini-3.5-flash-lite",
          rawText: "{}",
          data: {
            productTitle: "Benjara Black Leather Aire Power Reclining Chair",
            productDescription:
              "Crafted with a wood and iron frame, this Benjara power reclining chair features soft black leather aire upholstery and foam cushioning. Measuring 41L x 37W x 41H in and 118 lbs, it supports 300 lbs and includes LED lighting, a USB-C port, and two stainless steel cup holders.",
            keyFeatures: [
              { text: "Power reclining chair with LED lights and USB-C port", sourceBulletIndices: [1] },
              { text: "Sturdy wood and iron frame supports 300 lbs", sourceBulletIndices: [2] },
              { text: "Soft black leather aire upholstery with foam padding", sourceBulletIndices: [3] },
              { text: "Two stainless steel cup holders integrated into armrests", sourceBulletIndices: [4] },
              { text: "Measures 41L x 37W x 41H in and weighs 118 lbs", sourceBulletIndices: [5] },
            ],
            insufficientSourceInformation: false,
            limitationNote: null,
          } as never,
        };
      },
    };

    const agent = new ContentAgent({ geminiService: mockGemini, concurrency: 2 });
    const result = await agent.run([p1, p2], { outputDir: tempDir, writeOutputs: true });

    expect(result.batch.totalSkus).toBe(2);
    expect(result.batch.completedCount).toBe(1);
    expect(result.batch.failedCount).toBe(1);
    expect(result.batch.validationPassedCount).toBe(1);
    expect(result.batch.items[0]?.generationStatus).toBe("COMPLETED");
    expect(result.batch.items[0]?.validationStatus).toBe("PASSED");
    expect(result.batch.items[0]?.sourceBulletReferences).toHaveLength(5);
    expect(result.batch.items[1]?.generationStatus).toBe("FAILED");
    expect(result.batch.items[1]?.error).toContain("Rate limit exceeded");

    expect(result.outputPaths).toBeDefined();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(result.outputPaths!.excelPath);
    expect(wb.worksheets.map((w) => w.name)).toEqual(["Product Content", "Summary"]);
    expect(wb.getWorksheet("Product Content")?.rowCount).toBe(3);
  });

  it("handles API/Zod failure gracefully via ExternalApiError", async () => {
    const p1 = makeVendorProduct({ sku: "SKU-ERR" });
    const mockGemini: IGeminiService = {
      generateStructured: async () => {
        throw new ExternalApiError("Service unavailable", { provider: "gemini", statusCode: 503 });
      },
    };
    const agent = new ContentAgent({ geminiService: mockGemini });
    const res = await agent.processSingleProduct(p1);
    expect(res.generationStatus).toBe("FAILED");
    expect(res.validationStatus).toBe("FAILED");
    expect(res.error).toBe("Service unavailable");
  });

  it("processes all 25 vendor SKUs dynamically and retries transient Gemini failures", async () => {
    const products = Array.from({ length: 25 }, (_, idx) =>
      makeVendorProduct({ sku: `BM-BATCH-${idx + 1}` }),
    );
    let transientCalls = 0;

    const mockGemini: IGeminiService = {
      generateStructured: async (req) => {
        const { withRetry } = await import("../src/utils/retry.js");
        return withRetry(
          async () => {
            if (req.operationName?.endsWith("BM-BATCH-1") && transientCalls === 0) {
              transientCalls++;
              throw new ExternalApiError("Transient 503", { provider: "gemini", statusCode: 503 });
            }
            return {
              model: "gemini-3.5-flash-lite",
              rawText: "{}",
              data: {
                productTitle: "Benjara Black Leather Aire Power Reclining Chair",
                productDescription:
                  "Built with a sturdy wood and iron frame supporting 300 lbs, this Benjara black leather aire reclining chair measures 41L x 37W x 41H in.",
                keyFeatures: [
                  { text: "Power reclining chair with LED lights and USB-C port", sourceBulletIndices: [1] },
                  { text: "Wood and iron frame supports 300 lbs", sourceBulletIndices: [2] },
                  { text: "Soft black leather aire upholstery with foam padding", sourceBulletIndices: [3] },
                  { text: "Two stainless steel cup holders on armrests", sourceBulletIndices: [4] },
                  { text: "Measures 41L x 37W x 41H in and 118 lbs", sourceBulletIndices: [5] },
                ],
                insufficientSourceInformation: false,
                limitationNote: null,
              } as never,
            };
          },
          { maxAttempts: 2, initialDelayMs: 1, jitter: false },
        );
      },
    };

    const agent = new ContentAgent({ geminiService: mockGemini, concurrency: 5 });
    const batchResult = await agent.run(products, { writeOutputs: false });

    expect(transientCalls).toBe(1);
    expect(batchResult.batch.totalSkus).toBe(25);
    expect(batchResult.batch.completedCount).toBe(25);
    expect(batchResult.batch.validationPassedCount).toBe(25);
  });
});
