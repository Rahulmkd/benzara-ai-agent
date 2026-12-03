import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AxiosInstance } from "axios";
import ExcelJS from "exceljs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  CompetitorAgent,
  assessReferencePrice,
  buildProductSearchQueries,
  computePriceComparison,
} from "../src/agents/competitor/competitor-agent.js";
import type { SearchResultItem } from "../src/models/competitor.schema.js";
import type { CleanedSalesRecord } from "../src/models/sales.schema.js";
import type { CleanedVendorProduct } from "../src/models/vendor.schema.js";
import type { IGeminiService } from "../src/services/gemini.service.js";
import {
  type ISearchService,
  SearchService,
  deduplicateSearchResults,
  extractMarketplaceName,
  parseDisplayedPrice,
  validateAndNormalizeUrl,
} from "../src/services/search.service.js";
import { ExternalApiError } from "../src/utils/errors.js";

function makeVendorProduct(sku: string, overrides: Partial<CleanedVendorProduct> = {}): CleanedVendorProduct {
  return {
    sourceRowNumber: 2,
    sku,
    maskedSku: sku,
    vendorName: "Lilola Home",
    brand: "Benjara",
    category: "Furniture",
    color: "Black",
    colors: ["Black"],
    materialUsed: "Wood, Leather Aire",
    materials: ["Wood", "Leather Aire"],
    assemblyRequired: true,
    assemblyRequiredRaw: "Yes",
    bullets: ["One power reclining chair with LED lights and USB port"],
    rawBulletCount: 1,
    duplicateBulletsRemoved: 0,
    imageUrl: `https://example.com/${sku}.jpg`,
    productDimensions: [
      { slot: 1, weight: 118, length: 41, width: 37, height: 41, dimLabel: "41x37x41" },
    ],
    shippingCartons: [],
    extraAttributes: {},
    ...overrides,
  };
}

function makeSalesRecord(sku: string, price: number, quantity = 1): CleanedSalesRecord {
  const d = new Date("2025-07-10T00:00:00Z");
  return {
    sourceRowNumber: 2,
    orderDate: d,
    orderDateIso: d.toISOString(),
    orderId: "ORD-1",
    invoiceNumber: "ORD-1",
    customerReferenceNumber: null,
    itemName: sku,
    maskedSku: sku,
    quantity,
    price,
    amount: price * quantity,
    customerName: "Customer",
    rawOrderStatus: "Processed",
    orderStatus: "Processed",
    orderDisposition: "RECOGNIZED",
    includeInRecognizedSales: true,
    rawShippingCarrier: "FEDX",
    shippingCarrier: "FEDX",
    vendor: "WareHouse",
    vendorType: "Supplier",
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
  };
}

describe("search service & competitor agent", () => {
  let tempDir: string;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "benzara-competitor-tests-"));
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("validates URLs, extracts marketplaces, parses prices, and deduplicates results", () => {
    expect(validateAndNormalizeUrl("https://www.wayfair.com/furniture/p/123")).toBe(
      "https://www.wayfair.com/furniture/p/123",
    );
    expect(validateAndNormalizeUrl("javascript:alert(1)")).toBeNull();
    expect(validateAndNormalizeUrl("not-a-url")).toBeNull();

    expect(extractMarketplaceName("https://www.wayfair.com/p/1")).toBe("Wayfair");
    expect(extractMarketplaceName("https://www.homedepot.com/p/2")).toBe("The Home Depot");

    expect(parseDisplayedPrice("$1,299.95").price).toBe(1299.95);
    expect(parseDisplayedPrice("US $499").price).toBe(499);
    expect(parseDisplayedPrice("Call for price").price).toBeNull();
    expect(parseDisplayedPrice("$0.00").price).toBeNull();
    expect(parseDisplayedPrice(-50).price).toBeNull();

    const duped: SearchResultItem[] = [
      {
        title: "Recliner Chair",
        url: "https://www.wayfair.com/item-1?ref=a",
        snippet: "",
        marketplace: "Wayfair",
        displayedPrice: 599,
        currency: "USD",
        rawPriceText: "$599.00",
        provider: "serper",
        queryUsed: "q1",
      },
      {
        title: "Recliner Chair",
        url: "https://www.wayfair.com/item-1?ref=b",
        snippet: "",
        marketplace: "Wayfair",
        displayedPrice: 599,
        currency: "USD",
        rawPriceText: "$599.00",
        provider: "serper",
        queryUsed: "q2",
      },
    ];
    expect(deduplicateSearchResults(duped)).toHaveLength(1);
  });

  it("evaluates reference price honestly without matching unrelated sales SKUs", () => {
    const vendorItem = makeVendorProduct("BM349936");
    const unrelatedSales = [makeSalesRecord("MFK-99999", 450)];

    const unavailable = assessReferencePrice(vendorItem, unrelatedSales);
    expect(unavailable.status).toBe("UNAVAILABLE");
    expect(unavailable.ourReferencePrice).toBeNull();

    const matchingSales = [
      makeSalesRecord("BM349936", 500, 1),
      makeSalesRecord("BM349936", 550, 2),
    ];
    const matched = assessReferencePrice(vendorItem, matchingSales);
    expect(matched.status).toBe("EXACT_SALES_MATCH");
    expect(matched.ourReferencePrice).toBe(533.33);

    const calc = computePriceComparison(600, 500);
    expect(calc.priceDifference).toBe(100);
    expect(calc.percentageDifference).toBe(20);

    expect(computePriceComparison(600, null)).toEqual({
      priceDifference: null,
      percentageDifference: null,
    });
  });

  it("builds dynamic search queries and executes Serper via mocked Axios client", async () => {
    const product = makeVendorProduct("BM349936");
    const queries = buildProductSearchQueries(product);
    expect(queries.length).toBeGreaterThanOrEqual(1);
    expect(queries[0]).toContain("Black");
    expect(queries[0]).toContain("power reclining chair");

    const postMock = vi.fn().mockResolvedValue({
      data: {
        shopping: [
          {
            title: "Modern Black Power Recliner Chair",
            source: "Wayfair",
            link: "https://www.wayfair.com/furniture/recliner-1",
            price: "$649.99",
          },
          {
            title: "Invalid URL Listing",
            source: "BadSite",
            link: "ftp://invalid.example.com/bad",
            price: "$200.00",
          },
        ],
      },
    });

    const service = new SearchService({
      provider: "serper",
      apiKey: "test-serper-key",
      minRequestIntervalMs: 0,
      httpClient: { post: postMock } as unknown as AxiosInstance,
    });

    const results = await service.search(queries[0]!);
    expect(results).toHaveLength(1);
    expect(results[0]?.marketplace).toBe("Wayfair");
    expect(results[0]?.displayedPrice).toBe(649.99);
  });

  it("handles Gemini resultIndex grounding, search failures, missing reference prices, and exports Excel + JSON", async () => {
    const p1 = makeVendorProduct("BM349936");
    const p2 = makeVendorProduct("BM349937", { color: "Ice Gray", colors: ["Ice Gray"] });
    const p3 = makeVendorProduct("BM349938", { color: "Dark Gray" });

    const mockSearch: ISearchService = {
      providerName: "serper",
      search: async (q) => {
        if (q.includes("Ice Gray")) {
          throw new ExternalApiError("Serper quota exceeded", { provider: "serper", statusCode: 429 });
        }
        return [
          {
            title: "Acme Black Leather Power Recliner",
            url: "https://www.walmart.com/ip/12345",
            snippet: "Power reclining chair with LED and USB",
            marketplace: "Walmart",
            displayedPrice: 549.99,
            currency: "USD",
            rawPriceText: "$549.99",
            provider: "serper",
            queryUsed: q,
          },
        ];
      },
    };

    const mockGemini: IGeminiService = {
      generateStructured: async () => ({
        model: "gemini-3.5-flash-lite",
        rawText: "{}",
        data: {
          matches: [
            {
              resultIndex: 0,
              competitorBrand: "Acme",
              productComparisonNotes: "Comparable black power recliner with LED and USB port.",
              competitiveInsightCategory: "Insufficient evidence for comparison",
              competitiveInsightDetail: "Our reference price is unavailable in the workbook.",
            },
            {
              // Out-of-bounds index must be ignored (prevents LLM from fabricating matches)
              resultIndex: 99,
              competitorBrand: "FakeBrand",
              productComparisonNotes: "Hallucinated entry",
              competitiveInsightCategory: "Competitor is cheaper",
              competitiveInsightDetail: "Should be dropped.",
            },
          ],
        } as never,
      }),
    };

    const agent = new CompetitorAgent({
      searchService: mockSearch,
      geminiService: mockGemini,
      concurrency: 1,
    });

    const result = await agent.run([p1, p2, p3], {
      subsetSize: 2,
      salesRecords: [makeSalesRecord("MFK-111", 300)],
      outputDir: tempDir,
      writeOutputs: true,
      researchDate: "2026-12-04",
    });

    expect(result.report.subsetCount).toBe(2);
    expect(result.report.referencePriceMethodology.status).toBe("UNAVAILABLE");
    expect(result.report.summary.skusWithVerifiedCompetitors).toBe(1);
    expect(result.report.summary.failedSkus).toBe(1);

    const okItem = result.report.items.find((i) => i.vendorSku === "BM349936")!;
    expect(okItem.competitorProduct).toBe("Acme Black Leather Power Recliner");
    expect(okItem.competitorPrice).toBe(549.99);
    expect(okItem.ourReferencePrice).toBeNull();
    expect(okItem.priceDifference).toBeNull();
    expect(okItem.sourceUrl).toBe("https://www.walmart.com/ip/12345");
    expect(okItem.verificationStatus).toBe("VERIFIED");

    const failItem = result.report.items.find((i) => i.vendorSku === "BM349937")!;
    expect(failItem.verificationStatus).toBe("FAILED");
    expect(failItem.error).toContain("Serper quota exceeded");

    expect(result.outputPaths).toBeDefined();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(result.outputPaths!.excelPath);
    expect(wb.worksheets.map((w) => w.name)).toEqual([
      "Competitor Analysis",
      "Methodology & Summary",
      "Failed Research",
    ]);
  });

  it("handles missing competitor price (PARTIAL_NO_PRICE) and computes exact differences when reference price matches", async () => {
    const product = makeVendorProduct("BM-MATCH-1");
    const mockSearch: ISearchService = {
      providerName: "serper",
      search: async (q) => [
        {
          title: "Competitor Recliner With Price",
          url: "https://www.wayfair.com/p/with-price",
          snippet: "Power recliner",
          marketplace: "Wayfair",
          displayedPrice: 600,
          currency: "USD",
          rawPriceText: "$600.00",
          provider: "serper",
          queryUsed: q,
        },
        {
          title: "Competitor Recliner Without Price",
          url: "https://www.target.com/p/no-price",
          snippet: "Power recliner",
          marketplace: "Target",
          displayedPrice: null,
          currency: null,
          rawPriceText: null,
          provider: "serper",
          queryUsed: q,
        },
      ],
    };

    const agent = new CompetitorAgent({ searchService: mockSearch });
    const res = await agent.run([product], {
      salesRecords: [makeSalesRecord("BM-MATCH-1", 500, 1)],
      writeOutputs: false,
    });

    const priced = res.report.items.find((i) => i.sourceUrl?.includes("with-price"))!;
    expect(priced.verificationStatus).toBe("VERIFIED");
    expect(priced.ourReferencePrice).toBe(500);
    expect(priced.priceDifference).toBe(100);
    expect(priced.percentageDifference).toBe(20);

    const noPrice = res.report.items.find((i) => i.sourceUrl?.includes("no-price"))!;
    expect(noPrice.verificationStatus).toBe("PARTIAL_NO_PRICE");
    expect(noPrice.sourceUrl).toBe("https://www.target.com/p/no-price");
    expect(noPrice.priceDifference).toBeNull();
    expect(noPrice.percentageDifference).toBeNull();
  });
});
