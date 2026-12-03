import path from "node:path";
import { Type, type Schema } from "@google/genai";
import ExcelJS from "exceljs";
import type { Logger } from "pino";
import {
  type CompetitorComparisonEntry,
  type CompetitorResearchReport,
  CompetitorResearchReportSchema,
  GeminiCompetitorMatchRawSchema,
  type ReferencePriceAssessment,
  type SearchResultItem,
} from "../../models/competitor.schema.js";
import type { CleanedSalesRecord } from "../../models/sales.schema.js";
import type { CleanedVendorProduct } from "../../models/vendor.schema.js";
import { type IGeminiService, GeminiService } from "../../services/gemini.service.js";
import {
  type ISearchService,
  deduplicateSearchResults,
} from "../../services/search.service.js";
import { normalizeError } from "../../utils/errors.js";
import { ensureDir, writeJsonFile } from "../../utils/file-utils.js";
import { getLogger } from "../../utils/logger.js";
import { mapWithConcurrency } from "../content/content-agent.js";

export interface CompetitorAgentConfig {
  searchService: ISearchService;
  geminiService?: IGeminiService;
  geminiApiKey?: string;
  geminiModel?: string;
  concurrency?: number;
  maxComparisonsPerSku?: number;
  logger?: Logger;
}

export interface CompetitorAgentRunOptions {
  /** Number of vendor SKUs to research (omit or pass "all" to run all SKUs). */
  subsetSize?: number | "all";
  /** Optional explicit SKUs to select. */
  skus?: string[];
  /** Optional sales dataset used to evaluate if a defensible reference price exists. */
  salesRecords?: CleanedSalesRecord[];
  /** Optional explicit reference price overrides by SKU when sourced externally. */
  referencePriceOverrides?: Record<string, number>;
  outputDir?: string;
  writeOutputs?: boolean;
  concurrency?: number;
  researchDate?: string;
}

export interface CompetitorAgentRunResult {
  report: CompetitorResearchReport;
  outputPaths?: {
    excelPath: string;
    jsonPath: string;
  };
}

const GEMINI_COMPETITOR_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    matches: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          resultIndex: { type: Type.INTEGER },
          competitorBrand: { type: Type.STRING, nullable: true },
          productComparisonNotes: { type: Type.STRING },
          competitiveInsightCategory: {
            type: Type.STRING,
            enum: [
              "Competitor is cheaper",
              "Competitor is more expensive",
              "Similar product positioning",
              "Product specifications differ",
              "Insufficient evidence for comparison",
            ],
          },
          competitiveInsightDetail: { type: Type.STRING },
        },
        required: [
          "resultIndex",
          "competitorBrand",
          "productComparisonNotes",
          "competitiveInsightCategory",
          "competitiveInsightDetail",
        ],
      },
    },
  },
  required: ["matches"],
};

/**
 * Extracts a concise human-readable product type name from the first vendor bullet.
 */
export function deriveVendorProductName(product: CleanedVendorProduct): string {
  const rawBullet = product.bullets[0] ?? "";
  let cleaned = rawBullet.replace(/^(?:one|a|an|the|set of \d+)\s+/i, "").trim();
  if (cleaned.length > 90) {
    cleaned = cleaned.slice(0, 90).replace(/\s+\S*$/, "");
  }
  const baseName = cleaned || product.category || product.sku;
  const parts = [product.brand, product.color, baseName].filter(
    (p): p is string => Boolean(p && p.trim().length > 0),
  );
  return parts.join(" ");
}

/**
 * Dynamically builds targeted search queries from category, product type,
 * material, color, and available dimensions without hardcoding SKUs.
 */
export function buildProductSearchQueries(product: CleanedVendorProduct): string[] {
  const firstBullet = (product.bullets[0] ?? "")
    .replace(/^(?:one|a|an|the)\s+/i, "")
    .replace(/,?\s+and\s+.*$/i, "")
    .trim();

  const productType = firstBullet || product.category || "furniture";
  const primaryColor = product.colors[0] ?? product.color ?? "";
  const primaryMaterial = product.materials.slice(0, 2).join(" ");
  const category = product.category ?? "furniture";

  const query1 = [primaryColor, primaryMaterial, productType, category]
    .filter((s) => s.trim().length > 0)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

  const queries = [query1];

  const dim = product.productDimensions[0];
  if (dim && dim.width && dim.width > 0) {
    const query2 = [`${Math.round(dim.width)} inch`, primaryColor, productType]
      .filter((s) => s.trim().length > 0)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (query2.toLowerCase() !== query1.toLowerCase()) {
      queries.push(query2);
    }
  }

  return queries;
}

/**
 * Evaluates whether a defensible reference price can be derived from sales data.
 * Never matches unrelated products by category/name and never fabricates our price.
 */
export function assessReferencePrice(
  product: CleanedVendorProduct,
  salesRecords: CleanedSalesRecord[] = [],
  referencePriceOverrides?: Record<string, number>,
): ReferencePriceAssessment {
  const overridePrice = referencePriceOverrides?.[product.sku];
  if (overridePrice !== undefined && Number.isFinite(overridePrice) && overridePrice > 0) {
    return {
      ourReferencePrice: Math.round(overridePrice * 100) / 100,
      status: "PROXY",
      source: "explicit_reference_price_override",
      methodologyNote:
        "Reference price provided via explicit external configuration override (not present in vendor sheet).",
      matchedSalesSkus: [],
    };
  }

  const candidateIds = new Set<string>([product.sku]);
  if (product.maskedSku) candidateIds.add(product.maskedSku);

  const exactMatches = salesRecords.filter(
    (r) =>
      r.includeInRecognizedSales &&
      r.price > 0 &&
      r.quantity > 0 &&
      (candidateIds.has(r.maskedSku) || (r.itemName !== null && candidateIds.has(r.itemName))),
  );

  if (exactMatches.length > 0) {
    const totalRevenueCents = exactMatches.reduce((sum, r) => sum + Math.round(r.amount * 100), 0);
    const totalUnits = exactMatches.reduce((sum, r) => sum + r.quantity, 0);
    const weightedAvg = totalUnits > 0 ? Math.round(totalRevenueCents / totalUnits) / 100 : null;
    if (weightedAvg !== null && weightedAvg > 0) {
      return {
        ourReferencePrice: weightedAvg,
        status: "EXACT_SALES_MATCH",
        source: "sales_exact_sku_match",
        methodologyNote: `Weighted average recognized selling price across ${exactMatches.length} matching sales line(s).`,
        matchedSalesSkus: Array.from(new Set(exactMatches.map((m) => m.maskedSku))),
      };
    }
  }

  return {
    ourReferencePrice: null,
    status: "UNAVAILABLE",
    source: "none",
    methodologyNote:
      "Vendor sheet contains no selling price, and sales sheet shares 0 SKUs with vendor SKUs (disjoint brands/vendors and no product descriptions in sales data to justify matching). Reported as unavailable rather than fabricating a proxy.",
    matchedSalesSkus: [],
  };
}

/**
 * Computes exact Price Difference and Percentage Difference only when both
 * competitorPrice and ourReferencePrice are valid positive numbers.
 */
export function computePriceComparison(
  competitorPrice: number | null,
  ourReferencePrice: number | null,
): { priceDifference: number | null; percentageDifference: number | null } {
  if (
    competitorPrice === null ||
    ourReferencePrice === null ||
    !Number.isFinite(competitorPrice) ||
    !Number.isFinite(ourReferencePrice) ||
    competitorPrice <= 0 ||
    ourReferencePrice <= 0
  ) {
    return { priceDifference: null, percentageDifference: null };
  }

  const diffCents = Math.round(competitorPrice * 100) - Math.round(ourReferencePrice * 100);
  const priceDifference = diffCents / 100;
  const percentageDifference =
    Math.round(((priceDifference / ourReferencePrice) * 100) * 100) / 100;

  return { priceDifference, percentageDifference };
}

function buildDeterministicInsight(
  competitorPrice: number | null,
  ourReferencePrice: number | null,
  percentageDifference: number | null,
): string {
  if (ourReferencePrice === null) {
    return competitorPrice !== null
      ? `Insufficient evidence for price comparison: competitor listed at $${competitorPrice.toFixed(2)}, while our reference price is unavailable in the workbook.`
      : "Insufficient evidence for comparison: neither competitor displayed price nor our reference price is available.";
  }
  if (competitorPrice === null) {
    return `Insufficient evidence for comparison: competitor price could not be verified against our $${ourReferencePrice.toFixed(2)} reference price.`;
  }
  if (percentageDifference !== null && Math.abs(percentageDifference) <= 5) {
    return `Similar product positioning: competitor ($${competitorPrice.toFixed(2)}) is within 5% of our reference price ($${ourReferencePrice.toFixed(2)}).`;
  }
  if (competitorPrice < ourReferencePrice) {
    return `Competitor is cheaper by $${(ourReferencePrice - competitorPrice).toFixed(2)} (${Math.abs(percentageDifference ?? 0)}%).`;
  }
  return `Competitor is more expensive by $${(competitorPrice - ourReferencePrice).toFixed(2)} (${percentageDifference ?? 0}%).`;
}

function buildGeminiCompetitorPrompt(
  product: CleanedVendorProduct,
  vendorProductName: string,
  results: SearchResultItem[],
  referenceAssessment: ReferencePriceAssessment,
  maxMatches: number,
): string {
  const indexedResults = results.map((r, idx) => ({
    resultIndex: idx,
    title: r.title,
    marketplace: r.marketplace,
    displayedPrice: r.displayedPrice,
    rawPriceText: r.rawPriceText,
    snippet: r.snippet,
    url: r.url,
  }));

  return [
    "You are an E-Commerce Market Research Analyst.",
    `Select up to ${maxMatches} genuinely comparable furniture competitor product(s) from the VERIFIED search results below.`,
    "",
    "STRICT GROUNDING RULES:",
    "1. You may ONLY select items by their exact `resultIndex` from the supplied array. NEVER invent URLs, prices, or marketplaces.",
    "2. If `ourReferencePrice` is null, you MUST classify `competitiveInsightCategory` as `Insufficient evidence for comparison` and note that our reference price is unavailable.",
    "3. Highlight concrete specification similarities or differences (dimensions, material, color, LED/USB/fireplace features) between our product and each selected result.",
    "",
    "OUR VENDOR PRODUCT:",
    JSON.stringify({
      sku: product.sku,
      vendorProductName,
      brand: product.brand,
      category: product.category,
      color: product.color,
      material: product.materialUsed,
      dimensions: product.productDimensions[0]?.dimLabel ?? null,
      keyFeatures: product.bullets.slice(0, 6),
      ourReferencePrice: referenceAssessment.ourReferencePrice,
      ourReferencePriceStatus: referenceAssessment.status,
    }),
    "",
    "VERIFIED WEB SEARCH RESULTS:",
    JSON.stringify(indexedResults, null, 2),
  ].join("\n");
}

function styleHeaderRow(row: ExcelJS.Row): void {
  row.font = { bold: true, color: { argb: "FFFFFFFF" } };
  row.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F4E78" } };
  row.height = 22;
}

/**
 * Exports CompetitorResearchReport to `competitor_analysis.xlsx` via ExcelJS.
 */
export async function exportCompetitorWorkbook(
  report: CompetitorResearchReport,
  outputPath: string,
): Promise<string> {
  const resolved = path.resolve(outputPath);
  await ensureDir(path.dirname(resolved));

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Benzara AI Agent";
  workbook.created = new Date();

  const mainWs = workbook.addWorksheet("Competitor Analysis", {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  const mainHeader = mainWs.addRow([
    "Vendor SKU",
    "Vendor Product Name",
    "Competitor Product",
    "Competitor Brand",
    "Marketplace",
    "Competitor Price",
    "Our Reference Price",
    "Our Price Status",
    "Price Difference",
    "Percentage Difference",
    "Product Comparison Notes",
    "Competitive Insight",
    "Source URL",
    "Research Date",
    "Verification Status",
    "Error",
  ]);
  styleHeaderRow(mainHeader);

  for (const item of report.items) {
    const row = mainWs.addRow([
      item.vendorSku,
      item.vendorProductName,
      item.competitorProduct ?? "",
      item.competitorBrand ?? "",
      item.marketplace ?? "",
      item.competitorPrice,
      item.ourReferencePrice,
      item.ourReferencePriceStatus,
      item.priceDifference,
      item.percentageDifference,
      item.productComparisonNotes,
      item.competitiveInsight,
      item.sourceUrl ?? "",
      item.researchDate,
      item.verificationStatus,
      item.error ?? "",
    ]);
    row.getCell(6).numFmt = "$#,##0.00";
    row.getCell(7).numFmt = "$#,##0.00";
    row.getCell(9).numFmt = "$#,##0.00";
    row.getCell(10).numFmt = "0.00\"%\"";
    row.alignment = { vertical: "top", wrapText: true };
  }

  mainWs.columns.forEach((col, i) => {
    const colNum = i + 1;
    if (colNum === 11 || colNum === 12 || colNum === 13) col.width = 44;
    else if (colNum === 2 || colNum === 3) col.width = 36;
    else col.width = 18;
  });

  // Summary & Methodology tab
  const metaWs = workbook.addWorksheet("Methodology & Summary", {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  const metaHeader = metaWs.addRow(["Field", "Value"]);
  styleHeaderRow(metaHeader);
  const metaRows: Array<[string, string | number]> = [
    ["Generated At", report.generatedAt],
    ["Search Provider", report.searchProvider],
    ["Total Vendor SKUs Available", report.totalVendorSkus],
    ["Subset Size Configured", report.subsetCount],
    ["SKUs Researched", report.summary.skusResearched],
    ["SKUs With Verified Priced Competitors", report.summary.skusWithVerifiedCompetitors],
    ["SKUs With Partial / No-Price Results", report.summary.skusWithNoPriceOrPartial],
    ["Failed SKUs", report.summary.failedSkus],
    ["Total Comparison Rows", report.summary.totalComparisonRows],
    ["Reference Price Status", report.referencePriceMethodology.status],
    ["Shared SKUs (Vendor vs Sales)", report.referencePriceMethodology.sharedSkuCount],
    ["Reference Price Methodology", report.referencePriceMethodology.explanation],
  ];
  for (const r of metaRows) {
    const row = metaWs.addRow(r);
    row.alignment = { vertical: "top", wrapText: true };
  }
  metaWs.getColumn(1).width = 34;
  metaWs.getColumn(2).width = 80;

  // Failed Research tab
  const failedItems = report.items.filter(
    (i) => i.verificationStatus === "FAILED" || i.verificationStatus === "UNVERIFIED",
  );
  const failWs = workbook.addWorksheet("Failed Research", {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  const failHeader = failWs.addRow([
    "Vendor SKU",
    "Verification Status",
    "Queries Attempted",
    "Error / Reason",
  ]);
  styleHeaderRow(failHeader);
  for (const f of failedItems) {
    failWs.addRow([
      f.vendorSku,
      f.verificationStatus,
      f.searchQueriesUsed.join(" | "),
      f.error ?? f.productComparisonNotes,
    ]);
  }
  failWs.columns.forEach((c) => {
    c.width = 38;
  });

  await workbook.xlsx.writeFile(resolved);
  return resolved;
}

/**
 * Competitor Research Agent executing real web search queries, verified URL/price parsing,
 * non-fabricated reference price checks, and Gemini-assisted comparison summaries.
 */
export class CompetitorAgent {
  private readonly searchService: ISearchService;
  private readonly geminiService: IGeminiService | undefined;
  private readonly defaultConcurrency: number;
  private readonly maxComparisonsPerSku: number;
  private readonly logger: Logger;

  constructor(config: CompetitorAgentConfig) {
    this.searchService = config.searchService;
    this.defaultConcurrency = Math.max(1, config.concurrency ?? 2);
    this.maxComparisonsPerSku = Math.max(1, config.maxComparisonsPerSku ?? 3);
    this.logger = config.logger ?? getLogger().child({ component: "competitor-agent" });

    if (config.geminiService) {
      this.geminiService = config.geminiService;
    } else if (config.geminiApiKey && config.geminiApiKey.trim().length > 0) {
      this.geminiService = new GeminiService({
        apiKey: config.geminiApiKey,
        defaultModel: config.geminiModel ?? "gemini-3.5-flash-lite",
        logger: this.logger,
      });
    }
  }

  public async researchSingleProduct(
    product: CleanedVendorProduct,
    options: {
      salesRecords?: CleanedSalesRecord[];
      referencePriceOverrides?: Record<string, number>;
      researchDate: string;
    },
  ): Promise<CompetitorComparisonEntry[]> {
    const skuLogger = this.logger.child({ sku: product.sku });
    const vendorProductName = deriveVendorProductName(product);
    const queries = buildProductSearchQueries(product);
    const refAssessment = assessReferencePrice(
      product,
      options.salesRecords,
      options.referencePriceOverrides,
    );

    let combinedResults: SearchResultItem[] = [];
    try {
      for (const query of queries) {
        const hits = await this.searchService.search(query, { maxResults: 6 });
        combinedResults.push(...hits);
      }
      combinedResults = deduplicateSearchResults(combinedResults);
    } catch (error) {
      const normalized = normalizeError(error, {
        stage: "competitor-search",
        sku: product.sku,
      });
      skuLogger.error({ error: normalized.message }, "Competitor search failed for SKU");
      return [
        {
          vendorSku: product.sku,
          vendorProductName,
          competitorProduct: null,
          competitorBrand: null,
          marketplace: null,
          competitorPrice: null,
          ourReferencePrice: refAssessment.ourReferencePrice,
          ourReferencePriceStatus: refAssessment.status,
          priceDifference: null,
          percentageDifference: null,
          productComparisonNotes: "Search API request failed before competitor listings could be retrieved.",
          competitiveInsight: "Insufficient evidence for comparison",
          sourceUrl: null,
          researchDate: options.researchDate,
          verificationStatus: "FAILED",
          searchQueriesUsed: queries,
          error: normalized.message,
        },
      ];
    }

    if (combinedResults.length === 0) {
      return [
        {
          vendorSku: product.sku,
          vendorProductName,
          competitorProduct: null,
          competitorBrand: null,
          marketplace: null,
          competitorPrice: null,
          ourReferencePrice: refAssessment.ourReferencePrice,
          ourReferencePriceStatus: refAssessment.status,
          priceDifference: null,
          percentageDifference: null,
          productComparisonNotes: "Web search returned 0 verifiable competitor product URLs.",
          competitiveInsight: "Insufficient evidence for comparison",
          sourceUrl: null,
          researchDate: options.researchDate,
          verificationStatus: "UNVERIFIED",
          searchQueriesUsed: queries,
          error: null,
        },
      ];
    }

    const candidates = combinedResults.slice(0, 8);

    // Optional Gemini-assisted matching & summarization grounded strictly by resultIndex
    if (this.geminiService) {
      try {
        const llmResp = await this.geminiService.generateStructured({
          prompt: buildGeminiCompetitorPrompt(
            product,
            vendorProductName,
            candidates,
            refAssessment,
            this.maxComparisonsPerSku,
          ),
          responseSchema: GEMINI_COMPETITOR_SCHEMA,
          zodSchema: GeminiCompetitorMatchRawSchema,
          operationName: `competitor-summary:${product.sku}`,
          temperature: 0.1,
        });

        const usedIndices = new Set<number>();
        const entries: CompetitorComparisonEntry[] = [];

        for (const match of llmResp.data.matches) {
          if (usedIndices.has(match.resultIndex)) continue;
          const verifiedResult = candidates[match.resultIndex];
          if (!verifiedResult) continue;
          usedIndices.add(match.resultIndex);

          const priceCalc = computePriceComparison(
            verifiedResult.displayedPrice,
            refAssessment.ourReferencePrice,
          );
          const verificationStatus =
            verifiedResult.displayedPrice !== null ? "VERIFIED" : "PARTIAL_NO_PRICE";

          const insightText =
            refAssessment.ourReferencePrice === null || verifiedResult.displayedPrice === null
              ? `${match.competitiveInsightCategory}: ${match.competitiveInsightDetail}`
              : `${match.competitiveInsightCategory} — ${buildDeterministicInsight(
                  verifiedResult.displayedPrice,
                  refAssessment.ourReferencePrice,
                  priceCalc.percentageDifference,
                )} ${match.competitiveInsightDetail}`;

          entries.push({
            vendorSku: product.sku,
            vendorProductName,
            competitorProduct: verifiedResult.title,
            competitorBrand: match.competitorBrand,
            marketplace: verifiedResult.marketplace,
            competitorPrice: verifiedResult.displayedPrice,
            ourReferencePrice: refAssessment.ourReferencePrice,
            ourReferencePriceStatus: refAssessment.status,
            priceDifference: priceCalc.priceDifference,
            percentageDifference: priceCalc.percentageDifference,
            productComparisonNotes: match.productComparisonNotes,
            competitiveInsight: insightText,
            sourceUrl: verifiedResult.url,
            researchDate: options.researchDate,
            verificationStatus,
            searchQueriesUsed: queries,
            error: null,
          });
        }

        if (entries.length > 0) {
          return entries.slice(0, this.maxComparisonsPerSku);
        }
      } catch (error) {
        const normalized = normalizeError(error, {
          stage: "competitor-gemini-summary",
          sku: product.sku,
        });
        skuLogger.warn(
          { error: normalized.message },
          "Gemini competitor summary failed; falling back to deterministic comparison on verified search results",
        );
      }
    }

    // Deterministic fallback strictly from verified search results
    const prioritized = [...candidates].sort((a, b) => {
      const aHasPrice = a.displayedPrice !== null ? 0 : 1;
      const bHasPrice = b.displayedPrice !== null ? 0 : 1;
      return aHasPrice - bHasPrice;
    });

    return prioritized.slice(0, this.maxComparisonsPerSku).map((hit) => {
      const priceCalc = computePriceComparison(
        hit.displayedPrice,
        refAssessment.ourReferencePrice,
      );
      return {
        vendorSku: product.sku,
        vendorProductName,
        competitorProduct: hit.title,
        competitorBrand: null,
        marketplace: hit.marketplace,
        competitorPrice: hit.displayedPrice,
        ourReferencePrice: refAssessment.ourReferencePrice,
        ourReferencePriceStatus: refAssessment.status,
        priceDifference: priceCalc.priceDifference,
        percentageDifference: priceCalc.percentageDifference,
        productComparisonNotes:
          hit.snippet || `Matched via query "${hit.queryUsed}" on ${hit.marketplace}.`,
        competitiveInsight: buildDeterministicInsight(
          hit.displayedPrice,
          refAssessment.ourReferencePrice,
          priceCalc.percentageDifference,
        ),
        sourceUrl: hit.url,
        researchDate: options.researchDate,
        verificationStatus: hit.displayedPrice !== null ? "VERIFIED" : "PARTIAL_NO_PRICE",
        searchQueriesUsed: queries,
        error: null,
      };
    });
  }

  public async run(
    products: CleanedVendorProduct[],
    options: CompetitorAgentRunOptions = {},
  ): Promise<CompetitorAgentRunResult> {
    const researchDate = options.researchDate ?? new Date().toISOString().slice(0, 10);
    const concurrency = Math.max(1, options.concurrency ?? this.defaultConcurrency);

    let selected = products;
    if (options.skus && options.skus.length > 0) {
      const requested = new Set(options.skus);
      selected = products.filter((p) => requested.has(p.sku));
    } else if (options.subsetSize !== "all" && options.subsetSize !== undefined) {
      selected = products.slice(0, Math.max(1, options.subsetSize));
    }

    this.logger.info(
      {
        provider: this.searchService.providerName,
        selectedCount: selected.length,
        totalVendorSkus: products.length,
        concurrency,
      },
      "Starting competitor research batch",
    );

    const perSkuEntries = await mapWithConcurrency(selected, concurrency, (product) =>
      this.researchSingleProduct(product, {
        salesRecords: options.salesRecords,
        referencePriceOverrides: options.referencePriceOverrides,
        researchDate,
      }),
    );

    const items = perSkuEntries.flat();

    // Determine overall reference price methodology across researched SKUs
    const salesSet = new Set(
      (options.salesRecords ?? [])
        .filter((r) => r.includeInRecognizedSales)
        .map((r) => r.maskedSku),
    );
    const sharedSkuCount = selected.filter(
      (p) => salesSet.has(p.sku) || (p.maskedSku !== null && salesSet.has(p.maskedSku)),
    ).length;

    const anyExact = items.some((i) => i.ourReferencePriceStatus === "EXACT_SALES_MATCH");
    const anyProxy = items.some((i) => i.ourReferencePriceStatus === "PROXY");
    const overallRefStatus = anyExact
      ? "EXACT_SALES_MATCH"
      : anyProxy
        ? "PROXY"
        : "UNAVAILABLE";

    const verifiedSkus = new Set(
      items.filter((i) => i.verificationStatus === "VERIFIED").map((i) => i.vendorSku),
    );
    const partialSkus = new Set(
      items
        .filter((i) => i.verificationStatus === "PARTIAL_NO_PRICE" && !verifiedSkus.has(i.vendorSku))
        .map((i) => i.vendorSku),
    );
    const failedSkus = new Set(
      items
        .filter((i) => i.verificationStatus === "FAILED" || i.verificationStatus === "UNVERIFIED")
        .map((i) => i.vendorSku),
    );

    const report = CompetitorResearchReportSchema.parse({
      generatedAt: new Date().toISOString(),
      searchProvider: this.searchService.providerName,
      subsetCount: selected.length,
      totalVendorSkus: products.length,
      referencePriceMethodology: {
        status: overallRefStatus,
        sharedSkuCount,
        explanation:
          overallRefStatus === "UNAVAILABLE"
            ? "Vendor worksheet does not include selling prices, and the sales worksheet shares 0 SKUs with vendor SKUs (0 overlapping SKUs, disjoint brands/vendors, and no product descriptions in sales data). Our reference price is therefore reported as unavailable rather than fabricated from unrelated sales items."
            : overallRefStatus === "EXACT_SALES_MATCH"
              ? `Derived weighted-average recognized selling price from ${sharedSkuCount} exact SKU match(es) in sales data.`
              : "Derived from explicitly provided reference price configuration.",
      },
      summary: {
        skusResearched: selected.length,
        skusWithVerifiedCompetitors: verifiedSkus.size,
        skusWithNoPriceOrPartial: partialSkus.size,
        failedSkus: failedSkus.size,
        totalComparisonRows: items.length,
      },
      items,
    });

    let outputPaths: CompetitorAgentRunResult["outputPaths"];
    if (options.writeOutputs !== false) {
      const outputDir = path.resolve(options.outputDir ?? "output");
      const jsonPath = await writeJsonFile(
        path.join(outputDir, "competitor_analysis.json"),
        report,
      );
      const excelPath = await exportCompetitorWorkbook(
        report,
        path.join(outputDir, "competitor_analysis.xlsx"),
      );

      outputPaths = { excelPath, jsonPath };
      this.logger.info(
        {
          skusResearched: report.summary.skusResearched,
          verifiedCompetitors: report.summary.skusWithVerifiedCompetitors,
          failedSkus: report.summary.failedSkus,
          ...outputPaths,
        },
        "Competitor analysis outputs exported",
      );
    }

    return { report, outputPaths };
  }
}
