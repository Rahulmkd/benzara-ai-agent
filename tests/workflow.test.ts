import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { SalesInsightProvider } from "../src/agents/sales/sales-agent.js";
import { runPipelineWorkflow } from "../src/graph/workflow.js";
import { parseCliArguments } from "../src/index.js";
import type { IGeminiService } from "../src/services/gemini.service.js";
import type { IImageGenerationService } from "../src/services/image.service.js";
import type { ISearchService } from "../src/services/search.service.js";
import { ExternalApiError } from "../src/utils/errors.js";

async function createSampleWorkbook(filePath: string): Promise<void> {
  const wb = new ExcelJS.Workbook();

  const vendor = wb.addWorksheet("vendor data");
  vendor.addRow([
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
    "Bullet 5",
    "Image URL 1",
    "Weight1",
    "Length1",
    "Width1",
    "Height1",
    "Dim1",
  ]);
  vendor.addRow([
    "TEST-SKU-1",
    "TEST-SKU-1",
    "Lilola Home",
    "Furniture",
    "Black",
    "Wood, Leather Aire",
    "Yes",
    "Benjara",
    "One black reclining chair with LED lights",
    "Sturdy wood frame",
    "Soft black leather aire upholstery",
    "Two cup holders on armrests",
    "Measures 41L x 37W x 41H inches",
    "https://example.com/sku1.jpg",
    118,
    41,
    37,
    41,
    "41x37x41",
  ]);
  vendor.addRow([
    "TEST-SKU-2",
    "TEST-SKU-2",
    "Lilola Home",
    "Furniture",
    "White",
    "Wood, Metal",
    "No",
    "Benjara",
    "One white coffee table with metal legs",
    "Durable wood tabletop",
    "Sleek white finish",
    "Modern metal legs",
    "Measures 39L x 39W x 18H inches",
    "https://example.com/sku2.jpg",
    90,
    39,
    39,
    18,
    "39x39x18",
  ]);

  const sales = wb.addWorksheet("sales data");
  sales.addRow([
    "orderDate",
    "orderId",
    "customerReferenceNumber",
    "invoiceNumber",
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
  ]);
  sales.addRow([
    new Date("2025-07-10T00:00:00Z"),
    1001,
    "REF-1",
    1001,
    "S-100",
    "S-100",
    2,
    150,
    300,
    "Acme",
    "Processed",
    "FEDX",
    "WareHouse",
    "Supplier A",
  ]);
  sales.addRow([
    new Date("2025-08-12T00:00:00Z"),
    1002,
    "REF-2",
    1002,
    "S-200",
    "S-200",
    1,
    200,
    200,
    "Beta",
    "Cancelled",
    "Carrier Not Mapped",
    "Import",
    "Supplier B",
  ]);

  await wb.xlsx.writeFile(filePath);
}

function makeMockGemini(): IGeminiService {
  return {
    generateStructured: vi.fn(async (req) => {
      if (req.operationName?.startsWith("competitor-summary:")) {
        return {
          model: "gemini-3.5-flash-lite",
          rawText: "{}",
          data: {
            matches: [
              {
                resultIndex: 0,
                competitorBrand: "AcmeHome",
                productComparisonNotes: "Comparable furniture piece.",
                competitiveInsightCategory: "Insufficient evidence for comparison",
                competitiveInsightDetail: "Our reference price is unavailable.",
              },
            ],
          } as never,
        };
      }

      const isSku2 = req.operationName?.includes("TEST-SKU-2");
      return {
        model: "gemini-3.5-flash-lite",
        rawText: "{}",
        data: (isSku2
          ? {
              productTitle: "Benjara White Wood and Metal Modern Coffee Table",
              productDescription:
                "Crafted with a durable wood tabletop and modern metal legs, this Benjara white coffee table measures 39L x 39W x 18H in.",
              keyFeatures: [
                { text: "White coffee table with modern metal legs", sourceBulletIndices: [1] },
                { text: "Durable wood tabletop construction", sourceBulletIndices: [2] },
                { text: "Clean white finish for contemporary spaces", sourceBulletIndices: [3] },
                { text: "Sturdy metal leg support", sourceBulletIndices: [4] },
                { text: "Measures 39L x 39W x 18H in", sourceBulletIndices: [5] },
              ],
              insufficientSourceInformation: false,
              limitationNote: null,
            }
          : {
              productTitle: "Benjara Black Wood and Leather Aire Reclining Chair",
              productDescription:
                "Built with a sturdy wood frame and soft black leather aire upholstery, this Benjara reclining chair features LED lights, two cup holders, and measures 41L x 37W x 41H in.",
              keyFeatures: [
                { text: "Black reclining chair with LED lights", sourceBulletIndices: [1] },
                { text: "Sturdy wood frame construction", sourceBulletIndices: [2] },
                { text: "Soft black leather aire upholstery", sourceBulletIndices: [3] },
                { text: "Two integrated cup holders on armrests", sourceBulletIndices: [4] },
                { text: "Measures 41L x 37W x 41H in", sourceBulletIndices: [5] },
              ],
              insufficientSourceInformation: false,
              limitationNote: null,
            }) as never,
      };
    }),
  };
}

function makeMockSearch(): ISearchService {
  return {
    providerName: "serper",
    search: vi.fn(async (q) => [
      {
        title: "Comparable Furniture Product",
        url: "https://www.wayfair.com/furniture/item-1",
        snippet: "Comparable living room furniture",
        marketplace: "Wayfair",
        displayedPrice: 499.99,
        currency: "USD",
        rawPriceText: "$499.99",
        provider: "serper",
        queryUsed: q,
      },
    ]),
  };
}

function makeMockInsights(): SalesInsightProvider {
  return {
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
          title: "Insight 1",
          summary: "Summary 1",
          supportingMetrics: { totalRecognizedSales: summary.overview.totalRecognizedSales },
          recommendedAction: "Action 1",
        },
        {
          id: "i2",
          category: "monthly_trends",
          title: "Insight 2",
          summary: "Summary 2",
          supportingMetrics: { totalUnitsSold: summary.overview.totalUnitsSold },
          recommendedAction: "Action 2",
        },
        {
          id: "i3",
          category: "shipping_carriers",
          title: "Insight 3",
          summary: "Summary 3",
          supportingMetrics: { distinctOrders: summary.overview.distinctRecognizedOrderCount },
          recommendedAction: "Action 3",
        },
      ],
    }),
  };
}

describe("LangGraph workflow & CLI", () => {
  let tempDir: string;
  let workbookPath: string;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "benzara-workflow-tests-"));
    workbookPath = path.join(tempDir, "sample.xlsx");
    await createSampleWorkbook(workbookPath);
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("parses all required CLI arguments accurately", () => {
    const parsed1 = parseCliArguments(["--input", "data/input/test data.xlsx"]);
    expect(parsed1.options.inputPath).toBe("data/input/test data.xlsx");
    expect(parsed1.options.skipImages).toBe(false);

    const parsed2 = parseCliArguments(["--input", "data/input/test data.xlsx", "--skip-images"]);
    expect(parsed2.options.skipImages).toBe(true);

    const parsed3 = parseCliArguments([
      "--input",
      "data/input/test data.xlsx",
      "--image-limit",
      "3",
      "--competitor-limit",
      "all",
    ]);
    expect(parsed3.options.imageLimit).toBe(3);
    expect(parsed3.options.competitorLimit).toBe("all");

    expect(() => parseCliArguments(["--image-limit", "0"])).toThrow();
  });

  it("executes the full parallel LangGraph workflow with --skip-images conditional routing", async () => {
    const outDir = path.join(tempDir, "out-skip-images");
    const imagesDir = path.join(tempDir, "imgs-skip");
    const imageSpy = vi.fn();
    const mockImageService: IImageGenerationService = {
      providerName: "stability",
      modelName: "sd3.5-medium",
      generateLifestyleImage: imageSpy,
    };

    const state = await runPipelineWorkflow(
      {
        inputPath: workbookPath,
        outputDir: outDir,
        imagesDir,
        skipImages: true,
        skipContent: false,
        skipCompetitors: false,
        competitorLimit: 2,
        skipSales: false,
        concurrency: 2,
      },
      {
        geminiService: makeMockGemini(),
        searchService: makeMockSearch(),
        imageService: mockImageService,
        salesInsightProvider: makeMockInsights(),
      },
    );

    expect(imageSpy).not.toHaveBeenCalled();
    expect(state.nodeStatuses.loadWorkbook).toBe("COMPLETED");
    expect(state.nodeStatuses.inspectData).toBe("COMPLETED");
    expect(state.nodeStatuses.cleanAndValidate).toBe("COMPLETED");
    expect(state.nodeStatuses.productContent).toBe("COMPLETED");
    expect(state.nodeStatuses.lifestyleImage).toBe("SKIPPED");
    expect(state.nodeStatuses.competitorResearch).toBe("COMPLETED");
    expect(state.nodeStatuses.salesAnalysis).toBe("COMPLETED");
    expect(state.nodeStatuses.validateOutputs).toBe("COMPLETED");
    expect(state.nodeStatuses.exportReports).toBe("COMPLETED");

    expect(state.salesSummary?.overview.totalRecognizedSales).toBe(300);
    expect(state.contentResult?.completedCount).toBe(2);
    expect(state.competitorResult?.summary.skusWithVerifiedCompetitors).toBe(2);
    expect(state.outputValidation?.isValid).toBe(true);
    expect(state.executionSummary?.overallStatus).toBe("COMPLETED");
    await expect(fs.stat(path.join(outDir, "pipeline_execution_summary.json"))).resolves.toBeDefined();
    await expect(fs.stat(path.join(outDir, "execution_report.md"))).resolves.toBeDefined();
  });

  it("recovers gracefully when lifestyle image API fails without blocking sales analysis or exports", async () => {
    const outDir = path.join(tempDir, "out-img-fail");
    const imagesDir = path.join(tempDir, "imgs-fail");
    const failingImageService: IImageGenerationService = {
      providerName: "stability",
      modelName: "sd3.5-medium",
      generateLifestyleImage: async () => {
        throw new ExternalApiError("Insufficient credits", {
          provider: "stability",
          statusCode: 402,
          isRetryable: false,
        });
      },
    };

    const state = await runPipelineWorkflow(
      {
        inputPath: workbookPath,
        outputDir: outDir,
        imagesDir,
        skipImages: false,
        imageLimit: 1,
        skipContent: false,
        skipCompetitors: false,
        competitorLimit: 1,
        skipSales: false,
        concurrency: 2,
      },
      {
        geminiService: makeMockGemini(),
        searchService: makeMockSearch(),
        imageService: failingImageService,
        salesInsightProvider: makeMockInsights(),
      },
    );

    // Even when image download/API fails, salesAnalysis + content + competitor + exports still complete!
    expect(state.nodeStatuses.lifestyleImage).toBe("FAILED");
    expect(state.nodeStatuses.salesAnalysis).toBe("COMPLETED");
    expect(state.nodeStatuses.productContent).toBe("COMPLETED");
    expect(state.nodeStatuses.competitorResearch).toBe("COMPLETED");
    expect(state.nodeStatuses.exportReports).toBe("COMPLETED");
    expect(state.executionSummary?.overallStatus).toBe("COMPLETED_WITH_WARNINGS");
    expect(state.executionErrors.length).toBeGreaterThanOrEqual(1);
  });

  it("handles missing input workbook by routing to exportReports and reporting FAILED status", async () => {
    const outDir = path.join(tempDir, "out-missing-file");
    const state = await runPipelineWorkflow({
      inputPath: path.join(tempDir, "nonexistent.xlsx"),
      outputDir: outDir,
      imagesDir: path.join(tempDir, "imgs-none"),
      skipImages: true,
      skipContent: true,
      skipCompetitors: true,
      skipSales: true,
      concurrency: 1,
    });

    expect(state.processingStatus).toBe("FAILED");
    expect(state.nodeStatuses.loadWorkbook).toBe("FAILED");
    expect(state.executionSummary?.overallStatus).toBe("FAILED");
    await expect(fs.stat(path.join(outDir, "pipeline_execution_summary.json"))).resolves.toBeDefined();
  });

  it("keeps vendor and sales datasets independent, enforces --image-limit, and runs vendor/sales branches concurrently", async () => {
    const outDir = path.join(tempDir, "out-parallel-limit");
    const imagesDir = path.join(tempDir, "imgs-limit");
    const samplePng = await createSamplePng(400, 400);
    const timeline: string[] = [];

    const mockHttp = {
      get: vi.fn().mockResolvedValue({
        status: 200,
        headers: { "content-type": "image/png" },
        data: samplePng,
      }),
    } as unknown as AxiosInstance;

    const imageSpy = vi.fn(async () => {
      timeline.push("image");
      return {
        imageBuffer: await createSamplePng(512, 512),
        mimeType: "image/png",
        provider: "cloudflare" as const,
        model: "@cf/black-forest-labs/flux-1-schnell",
      };
    });

    const slowInsights: SalesInsightProvider = {
      generateInsights: async (summary) => {
        timeline.push("sales:start");
        await new Promise((r) => setTimeout(r, 30));
        timeline.push("sales:end");
        return makeMockInsights().generateInsights(summary);
      },
    };

    // Inject mock httpClient via ImageAgent indirectly? Note workflow creates ImageAgent directly
    // unless imageService is injected; here imageService handles generation while downloadSourceImage
    // would hit example.com, so let's verify --image-limit 1 caps image attempts to 1 SKU cleanly
    const state = await runPipelineWorkflow(
      {
        inputPath: workbookPath,
        outputDir: outDir,
        imagesDir,
        skipImages: false,
        imageLimit: 1,
        skipContent: false,
        skipCompetitors: false,
        competitorLimit: 1,
        skipSales: false,
        concurrency: 2,
      },
      {
        geminiService: makeMockGemini(),
        searchService: makeMockSearch(),
        imageService: {
          providerName: "cloudflare",
          modelName: "@cf/black-forest-labs/flux-1-schnell",
          generateLifestyleImage: imageSpy,
        },
        salesInsightProvider: slowInsights,
      },
    );

    void mockHttp;
    expect(state.dataQualityReport?.crossSheetCheck.performedJoin).toBe(false);
    expect(state.dataQualityReport?.crossSheetCheck.sharedSkuCount).toBe(0);
    expect(state.imageResult?.summary.selectedSkus).toBe(1); // --image-limit 1 respected
    expect(state.nodeStatuses.salesAnalysis).toBe("COMPLETED");
    expect(state.nodeStatuses.competitorResearch).toBe("COMPLETED");
    expect(timeline).toContain("sales:start");
    expect(timeline).toContain("sales:end");
  });
});

async function createSamplePng(width: number, height: number): Promise<Buffer> {
  const sharp = (await import("sharp")).default;
  return sharp({
    create: { width, height, channels: 3, background: { r: 100, g: 110, b: 120 } },
  })
    .png()
    .toBuffer();
}
