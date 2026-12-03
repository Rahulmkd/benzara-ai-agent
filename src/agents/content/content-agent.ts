import path from "node:path";
import { Type, type Schema } from "@google/genai";
import ExcelJS from "exceljs";
import type { Logger } from "pino";
import {
  type GeminiProductContentRaw,
  GeminiProductContentRawSchema,
  type GeneratedProductContent,
  type GroundingIssue,
  type ProductAttributes,
  type ProductContentBatchResult,
  ProductContentBatchResultSchema,
  type SourceGroundingValidation,
} from "../../models/product.schema.js";
import type { CleanedVendorProduct } from "../../models/vendor.schema.js";
import { type IGeminiService, GeminiService } from "../../services/gemini.service.js";
import { AppError, ErrorCode, normalizeError } from "../../utils/errors.js";
import { ensureDir, writeJsonFile } from "../../utils/file-utils.js";
import { getLogger } from "../../utils/logger.js";

export interface ContentAgentConfig {
  geminiService?: IGeminiService;
  geminiApiKey?: string;
  geminiModel?: string;
  concurrency?: number;
  logger?: Logger;
}

export interface ContentAgentRunOptions {
  outputDir?: string;
  writeOutputs?: boolean;
  concurrency?: number;
  model?: string;
}

export interface ContentAgentRunResult {
  batch: ProductContentBatchResult;
  outputPaths?: {
    excelPath: string;
    jsonPath: string;
  };
}

const GEMINI_CONTENT_RESPONSE_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    productTitle: { type: Type.STRING },
    productDescription: { type: Type.STRING },
    keyFeatures: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          text: { type: Type.STRING },
          sourceBulletIndices: {
            type: Type.ARRAY,
            items: { type: Type.INTEGER },
          },
        },
        required: ["text", "sourceBulletIndices"],
      },
    },
    insufficientSourceInformation: { type: Type.BOOLEAN },
    limitationNote: { type: Type.STRING, nullable: true },
  },
  required: [
    "productTitle",
    "productDescription",
    "keyFeatures",
    "insufficientSourceInformation",
    "limitationNote",
  ],
};

const NUMBER_WORD_MAP: Record<string, string> = {
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  ten: "10",
  eleven: "11",
  twelve: "12",
  thirteen: "13",
  fourteen: "14",
  fifteen: "15",
  sixteen: "16",
  seventeen: "17",
  eighteen: "18",
  nineteen: "19",
  twenty: "20",
  thirty: "30",
  forty: "40",
  fifty: "50",
  hundred: "100",
};

const COLOR_LEXICON = [
  "black",
  "white",
  "gray",
  "grey",
  "brown",
  "oak",
  "walnut",
  "gold",
  "silver",
  "blue",
  "red",
  "green",
  "beige",
  "cream",
  "ivory",
  "espresso",
  "cherry",
  "navy",
  "bronze",
  "brass",
];

const MATERIAL_LEXICON = [
  "corduroy",
  "velvet",
  "linen",
  "leather aire",
  "leather",
  "particle board",
  "mdf",
  "bentwood",
  "solid wood",
  "plywood",
  "wood",
  "stainless steel",
  "steel",
  "iron",
  "metal",
  "mirror glass",
  "marble glass",
  "faux marble",
  "marble",
  "glass",
  "plastic",
  "foam",
  "pocket coil",
  "pu paper lamination",
  "pu foil",
  "led",
];

const PLACEHOLDER_PATTERNS = [
  /\blorem ipsum\b/i,
  /\btbd\b/i,
  /\btodo\b/i,
  /\bplaceholder\b/i,
  /\[insert[^\]]*\]/i,
  /\bxxx\b/i,
  /\.\.\.$/,
];

/**
 * Extracts structured, non-fabricated attributes from a cleaned vendor record.
 * Uses null for unavailable values.
 */
export function extractProductAttributes(product: CleanedVendorProduct): ProductAttributes {
  const primaryDim = product.productDimensions[0];
  let dimensions: string | null = null;
  if (primaryDim) {
    if (
      primaryDim.length !== null &&
      primaryDim.width !== null &&
      primaryDim.height !== null &&
      (primaryDim.length > 0 || primaryDim.width > 0 || primaryDim.height > 0)
    ) {
      dimensions = `${primaryDim.length}L x ${primaryDim.width}W x ${primaryDim.height}H in`;
    } else if (primaryDim.dimLabel) {
      dimensions = `${primaryDim.dimLabel} in`;
    }
  }

  const weight =
    primaryDim && primaryDim.weight !== null && primaryDim.weight > 0
      ? `${primaryDim.weight} lbs`
      : null;

  const otherSpecifications: Record<string, string | number | boolean | null> = {};
  if (product.shippingCartons.length > 0) {
    otherSpecifications.shippingCartonCount = product.shippingCartons.length;
    const totalShipWeight = product.shippingCartons.reduce(
      (sum, c) => sum + (c.weight ?? 0),
      0,
    );
    if (totalShipWeight > 0) {
      otherSpecifications.totalShippingWeightLbs = totalShipWeight;
    }
  }

  for (const [k, v] of Object.entries(product.extraAttributes)) {
    otherSpecifications[k] = v;
  }

  return {
    sku: product.sku,
    maskedSku: product.maskedSku,
    vendorName: product.vendorName,
    brand: product.brand,
    category: product.category,
    color: product.color,
    material: product.materialUsed,
    assembly: product.assemblyRequiredRaw,
    dimensions,
    weight,
    otherSpecifications,
  };
}

function buildSourceCorpus(product: CleanedVendorProduct, attributes: ProductAttributes): string {
  const parts = [
    product.sku,
    product.maskedSku ?? "",
    product.brand ?? "",
    product.category ?? "",
    product.color ?? "",
    product.materialUsed ?? "",
    product.assemblyRequiredRaw ?? "",
    attributes.dimensions ?? "",
    attributes.weight ?? "",
    ...product.bullets,
    ...product.productDimensions.flatMap((d) => [
      d.weight !== null ? String(d.weight) : "",
      d.length !== null ? String(d.length) : "",
      d.width !== null ? String(d.width) : "",
      d.height !== null ? String(d.height) : "",
      d.dimLabel ?? "",
    ]),
  ];
  return parts.join(" ").toLowerCase();
}

function extractNumericTokens(text: string): string[] {
  // Match standalone numbers and numbers attached to unit suffixes (e.g., "300lbs", "41L"),
  // while ignoring digits embedded inside alphanumeric SKU codes (e.g., "BM349936").
  const matches = text.match(/(?<![A-Za-z])\d+(?:\.\d+)?/g);
  return matches ?? [];
}

function buildAllowedNumberSet(product: CleanedVendorProduct, sourceCorpus: string): Set<string> {
  const allowed = new Set<string>();

  for (const token of extractNumericTokens(sourceCorpus)) {
    allowed.add(String(Number(token)));
    allowed.add(token);
  }

  for (const [word, digit] of Object.entries(NUMBER_WORD_MAP)) {
    if (new RegExp(`\\b${word}\\b`, "i").test(sourceCorpus)) {
      allowed.add(digit);
    }
  }

  // USB-A and USB-C implies 2 USB ports if mentioned together
  if (/usb-a/i.test(sourceCorpus) && /usb-c/i.test(sourceCorpus)) {
    allowed.add("2");
  }

  // Allow product dimension values directly
  for (const dim of product.productDimensions) {
    for (const num of [dim.weight, dim.length, dim.width, dim.height]) {
      if (num !== null) {
        allowed.add(String(num));
      }
    }
  }

  return allowed;
}

function normalizeColorTerm(term: string): string {
  return term === "grey" ? "gray" : term;
}

/**
 * Deterministically validates generated LLM copy against source vendor attributes
 * and bullets to catch fabricated numbers, ungrounded color/material claims,
 * placeholder text, truncated sentences, and invalid bullet indices.
 */
export function validateSourceGrounding(
  product: CleanedVendorProduct,
  attributes: ProductAttributes,
  raw: GeminiProductContentRaw,
): SourceGroundingValidation {
  const issues: GroundingIssue[] = [];
  const placeholderMatches: string[] = [];
  const unverifiedNumbers: string[] = [];

  const allText = [
    raw.productTitle,
    raw.productDescription,
    ...raw.keyFeatures.map((f) => f.text),
  ].join("\n");

  for (const pattern of PLACEHOLDER_PATTERNS) {
    const match = pattern.exec(allText);
    if (match) {
      placeholderMatches.push(match[0]);
    }
  }
  if (placeholderMatches.length > 0) {
    issues.push({
      severity: "error",
      code: "PLACEHOLDER_OR_TRUNCATED_TEXT",
      message: `Detected placeholder or truncated marker(s): ${placeholderMatches.join(", ")}`,
    });
  }

  const trimmedDesc = raw.productDescription.trim();
  if (!/[.!?]$/.test(trimmedDesc)) {
    issues.push({
      severity: "error",
      code: "INCOMPLETE_SENTENCE",
      message: "Product description does not end with terminal punctuation",
    });
  }

  const sourceCorpus = buildSourceCorpus(product, attributes);
  const normalizedCorpusForColors = sourceCorpus.replace(/\bgrey\b/g, "gray");
  const allowedNumbers = buildAllowedNumberSet(product, sourceCorpus);

  for (const numToken of extractNumericTokens(allText)) {
    const canonical = String(Number(numToken));
    if (!allowedNumbers.has(numToken) && !allowedNumbers.has(canonical)) {
      if (!unverifiedNumbers.includes(numToken)) {
        unverifiedNumbers.push(numToken);
      }
    }
  }

  if (unverifiedNumbers.length > 0) {
    issues.push({
      severity: "error",
      code: "UNVERIFIED_NUMERIC_SPEC",
      message: `Generated text contains numeric value(s) absent from source data: ${unverifiedNumbers.join(", ")}`,
    });
  }

  const lowerGenerated = allText.toLowerCase();
  const normalizedGeneratedColors = lowerGenerated.replace(/\bgrey\b/g, "gray");

  for (const color of COLOR_LEXICON) {
    const normColor = normalizeColorTerm(color);
    const regex = new RegExp(`\\b${normColor}\\b`, "i");
    if (regex.test(normalizedGeneratedColors) && !regex.test(normalizedCorpusForColors)) {
      issues.push({
        severity: "error",
        code: "UNVERIFIED_COLOR_MENTION",
        message: `Color "${color}" appears in generated copy but not in source attributes or bullets`,
      });
    }
  }

  for (const material of MATERIAL_LEXICON) {
    const regex = new RegExp(`\\b${material}\\b`, "i");
    if (regex.test(lowerGenerated) && !regex.test(sourceCorpus)) {
      issues.push({
        severity: "error",
        code: "UNVERIFIED_MATERIAL_MENTION",
        message: `Material "${material}" appears in generated copy but not in source attributes or bullets`,
      });
    }
  }

  const referencedIndicesSet = new Set<number>();
  let hasOutOfRangeRef = false;
  for (const feat of raw.keyFeatures) {
    for (const idx of feat.sourceBulletIndices) {
      if (idx < 0 || idx > product.bullets.length) {
        hasOutOfRangeRef = true;
      } else {
        referencedIndicesSet.add(idx);
      }
    }
  }

  if (hasOutOfRangeRef) {
    issues.push({
      severity: "warning",
      code: "INVALID_BULLET_REFERENCE",
      message: `One or more sourceBulletIndices exceeded available bullet range (0..${product.bullets.length})`,
    });
  }

  if (raw.keyFeatures.length < 5 || raw.insufficientSourceInformation) {
    issues.push({
      severity: "warning",
      code: "INSUFFICIENT_SOURCE_FEATURES",
      message:
        raw.limitationNote ??
        `Only ${raw.keyFeatures.length} distinct feature(s) supported by source information`,
    });
  }

  const hasError = issues.some((i) => i.severity === "error");
  const hasWarning = issues.some((i) => i.severity === "warning");
  const status: SourceGroundingValidation["status"] = hasError
    ? "FAILED"
    : hasWarning
      ? "WARNING"
      : "PASSED";

  return {
    status,
    isGrounded: !hasError,
    issues,
    unverifiedNumbers,
    placeholderMatches,
    referencedBulletIndices: Array.from(referencedIndicesSet).sort((a, b) => a - b),
  };
}

function buildProductContentPrompt(
  product: CleanedVendorProduct,
  attributes: ProductAttributes,
): string {
  const numberedBullets =
    product.bullets.length > 0
      ? product.bullets.map((b, idx) => `${idx + 1}. ${b}`).join("\n")
      : "(No vendor bullets provided)";

  return [
    "You are an expert e-commerce catalog copywriter.",
    "Generate marketplace-ready product content STRICTLY from the source vendor data below.",
    "",
    "STRICT GROUNDING RULES:",
    "1. NEVER invent, estimate, or embellish specifications, dimensions, weights, warranties, capacities, colors, or materials not explicitly present in the source data.",
    "2. Product Title: Professional, clear, SEO-friendly, descriptive, includes relevant attributes (product type, color/material or key feature, brand). No keyword stuffing.",
    "3. Product Description: 1 to 2 polished, readable paragraphs in marketplace-ready language highlighting supported benefits and measurements. Complete sentences only; no placeholders or '...'.",
    "4. Key Features: Produce 5 distinct, meaningful bullet features supported by the source data. Cite exact 1-based source bullet numbers in `sourceBulletIndices` (use `[0]` if derived from core attributes like brand/color/material/dimensions/assembly).",
    "5. If the source data is too sparse to support 5 genuinely distinct features without repeating or fabricating facts, produce ONLY the supported features (< 5), set `insufficientSourceInformation: true`, and explain the gap in `limitationNote`. Otherwise set `insufficientSourceInformation: false` and `limitationNote: null`.",
    "",
    "SOURCE ATTRIBUTES:",
    JSON.stringify(attributes, null, 2),
    "",
    "SOURCE VENDOR BULLETS (1-based index):",
    numberedBullets,
  ].join("\n");
}

/**
 * Executes async tasks over an array with bounded concurrency, preserving item order.
 */
export async function mapWithConcurrency<TInput, TOutput>(
  items: readonly TInput[],
  concurrency: number,
  worker: (item: TInput, index: number) => Promise<TOutput>,
): Promise<TOutput[]> {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  const results = new Array<TOutput>(items.length);
  let cursor = 0;

  async function runWorker(): Promise<void> {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]!, idx);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

/**
 * Exports generated product listings and grounding audit status to Excel via ExcelJS.
 */
export async function exportProductContentWorkbook(
  batch: ProductContentBatchResult,
  outputPath: string,
): Promise<string> {
  const resolved = path.resolve(outputPath);
  await ensureDir(path.dirname(resolved));

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Benzara AI Agent";
  workbook.created = new Date();

  // Sheet 1: Product Content
  const contentWs = workbook.addWorksheet("Product Content", {
    views: [{ state: "frozen", ySplit: 1 }],
  });

  const headers = [
    "SKU",
    "Source Row",
    "Generation Status",
    "Validation Status",
    "Product Title",
    "Product Description",
    "Feature 1",
    "Feature 2",
    "Feature 3",
    "Feature 4",
    "Feature 5",
    "Brand",
    "Category",
    "Color",
    "Material",
    "Assembly",
    "Dimensions",
    "Weight",
    "Other Specifications",
    "Source Bullet References",
    "Validation Issues",
    "Limitation / Error",
  ];
  const headerRow = contentWs.addRow(headers);
  headerRow.font = { bold: true, color: { argb: "FFFFFFFF" } };
  headerRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F4E78" } };
  headerRow.height = 22;

  for (const item of batch.items) {
    const bulletRefText = item.sourceBulletReferences
      .map((ref) => `[#${ref.bulletIndex}] ${ref.text}`)
      .join(" | ");
    const issuesText = item.groundingValidation.issues
      .map((i) => `[${i.severity.toUpperCase()}:${i.code}] ${i.message}`)
      .join(" ; ");
    const otherSpecsText =
      Object.keys(item.attributes.otherSpecifications).length > 0
        ? JSON.stringify(item.attributes.otherSpecifications)
        : "";

    const row = contentWs.addRow([
      item.sku,
      item.sourceRowNumber,
      item.generationStatus,
      item.validationStatus,
      item.productTitle ?? "",
      item.productDescription ?? "",
      item.features[0] ?? "",
      item.features[1] ?? "",
      item.features[2] ?? "",
      item.features[3] ?? "",
      item.features[4] ?? "",
      item.attributes.brand ?? "",
      item.attributes.category ?? "",
      item.attributes.color ?? "",
      item.attributes.material ?? "",
      item.attributes.assembly ?? "",
      item.attributes.dimensions ?? "",
      item.attributes.weight ?? "",
      otherSpecsText,
      bulletRefText,
      issuesText,
      item.error ?? item.limitationNote ?? "",
    ]);
    row.alignment = { vertical: "top", wrapText: true };
  }

  contentWs.columns.forEach((col, index) => {
    const colNum = index + 1;
    if (colNum === 6 || colNum === 20) {
      col.width = 55;
    } else if (colNum >= 5 && colNum <= 11) {
      col.width = 40;
    } else {
      col.width = 22;
    }
  });

  // Sheet 2: Summary
  const summaryWs = workbook.addWorksheet("Summary", {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  const sumHeader = summaryWs.addRow(["Metric", "Value"]);
  sumHeader.font = { bold: true, color: { argb: "FFFFFFFF" } };
  sumHeader.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F4E78" } };

  const summaryRows: Array<[string, string | number]> = [
    ["Generated At", batch.generatedAt],
    ["Model", batch.model],
    ["Total SKUs Processed", batch.totalSkus],
    ["Completed (5 Features)", batch.completedCount],
    ["Insufficient Source Data (< 5 Features)", batch.insufficientDataCount],
    ["Failed SKUs", batch.failedCount],
    ["Grounding Validation Passed", batch.validationPassedCount],
    ["Grounding Validation Warning", batch.validationWarningCount],
    ["Grounding Validation Failed", batch.validationFailedCount],
  ];
  for (const r of summaryRows) {
    summaryWs.addRow(r);
  }
  summaryWs.getColumn(1).width = 40;
  summaryWs.getColumn(2).width = 32;

  await workbook.xlsx.writeFile(resolved);
  return resolved;
}

/**
 * Product Content Generation Agent using Google Gemini structured outputs,
 * controlled concurrency, and deterministic source-grounding validation.
 */
export class ContentAgent {
  private readonly geminiService: IGeminiService;
  private readonly defaultModel: string;
  private readonly defaultConcurrency: number;
  private readonly logger: Logger;

  constructor(config: ContentAgentConfig = {}) {
    this.logger = config.logger ?? getLogger().child({ component: "content-agent" });
    this.defaultModel = config.geminiModel ?? "gemini-3.5-flash-lite";
    this.defaultConcurrency = Math.max(1, config.concurrency ?? 3);

    if (config.geminiService) {
      this.geminiService = config.geminiService;
    } else if (config.geminiApiKey && config.geminiApiKey.trim().length > 0) {
      this.geminiService = new GeminiService({
        apiKey: config.geminiApiKey,
        defaultModel: this.defaultModel,
        logger: this.logger,
      });
    } else {
      throw new AppError(
        "ContentAgent requires either a geminiService instance or a non-empty geminiApiKey",
        {
          code: ErrorCode.CONFIGURATION_ERROR,
          isRetryable: false,
        },
      );
    }
  }

  public async processSingleProduct(
    product: CleanedVendorProduct,
    modelOverride?: string,
  ): Promise<GeneratedProductContent> {
    const skuLogger = this.logger.child({ sku: product.sku, row: product.sourceRowNumber });
    const attributes = extractProductAttributes(product);

    const hasMinimalContext =
      product.bullets.length > 0 ||
      Boolean(attributes.category) ||
      Boolean(attributes.color) ||
      Boolean(attributes.material) ||
      Boolean(attributes.dimensions);

    if (!hasMinimalContext) {
      const note =
        "Insufficient source information: no vendor bullets or descriptive product attributes available.";
      return {
        sku: product.sku,
        sourceRowNumber: product.sourceRowNumber,
        generationStatus: "INSUFFICIENT_DATA",
        validationStatus: "WARNING",
        productTitle: null,
        productDescription: null,
        features: [],
        featureCount: 0,
        attributes,
        sourceBulletReferences: [],
        groundingValidation: {
          status: "WARNING",
          isGrounded: true,
          issues: [
            {
              severity: "warning",
              code: "INSUFFICIENT_SOURCE_DATA",
              message: note,
            },
          ],
          unverifiedNumbers: [],
          placeholderMatches: [],
          referencedBulletIndices: [],
        },
        limitationNote: note,
        error: null,
      };
    }

    try {
      const prompt = buildProductContentPrompt(product, attributes);
      const response = await this.geminiService.generateStructured({
        prompt,
        responseSchema: GEMINI_CONTENT_RESPONSE_SCHEMA,
        zodSchema: GeminiProductContentRawSchema,
        model: modelOverride ?? this.defaultModel,
        temperature: 0.2,
        operationName: `content-generation:${product.sku}`,
      });

      const raw = response.data;
      const grounding = validateSourceGrounding(product, attributes, raw);

      const sourceBulletReferences = grounding.referencedBulletIndices
        .filter((idx) => idx >= 1 && idx <= product.bullets.length)
        .map((idx) => ({
          bulletIndex: idx,
          text: product.bullets[idx - 1]!,
        }));

      const features = raw.keyFeatures.map((f) => f.text);
      const generationStatus: GeneratedProductContent["generationStatus"] =
        raw.insufficientSourceInformation || features.length < 5
          ? "INSUFFICIENT_DATA"
          : "COMPLETED";

      skuLogger.debug(
        {
          generationStatus,
          validationStatus: grounding.status,
          featureCount: features.length,
        },
        "Generated and grounded SKU content",
      );

      return {
        sku: product.sku,
        sourceRowNumber: product.sourceRowNumber,
        generationStatus,
        validationStatus: grounding.status,
        productTitle: raw.productTitle,
        productDescription: raw.productDescription,
        features,
        featureCount: features.length,
        attributes,
        sourceBulletReferences,
        groundingValidation: grounding,
        limitationNote:
          raw.limitationNote ??
          (features.length < 5
            ? `Generated ${features.length} supported feature(s) due to limited source data.`
            : null),
        error: null,
      };
    } catch (error) {
      const normalized = normalizeError(error, {
        stage: "content-generation",
        sku: product.sku,
      });

      skuLogger.error(
        { errorCode: normalized.code, statusCode: normalized.statusCode, error: normalized.message },
        "Failed to generate content for SKU",
      );

      return {
        sku: product.sku,
        sourceRowNumber: product.sourceRowNumber,
        generationStatus: "FAILED",
        validationStatus: "FAILED",
        productTitle: null,
        productDescription: null,
        features: [],
        featureCount: 0,
        attributes,
        sourceBulletReferences: [],
        groundingValidation: {
          status: "FAILED",
          isGrounded: false,
          issues: [
            {
              severity: "error",
              code: normalized.code,
              message: normalized.message,
            },
          ],
          unverifiedNumbers: [],
          placeholderMatches: [],
          referencedBulletIndices: [],
        },
        limitationNote: null,
        error: normalized.message,
      };
    }
  }

  public async run(
    products: CleanedVendorProduct[],
    options: ContentAgentRunOptions = {},
  ): Promise<ContentAgentRunResult> {
    const concurrency = Math.max(1, options.concurrency ?? this.defaultConcurrency);
    const model = options.model ?? this.defaultModel;

    this.logger.info(
      { totalSkus: products.length, concurrency, model },
      "Starting Product Content Generation batch",
    );

    const items = await mapWithConcurrency(products, concurrency, (product) =>
      this.processSingleProduct(product, model),
    );

    const batch = ProductContentBatchResultSchema.parse({
      generatedAt: new Date().toISOString(),
      model,
      totalSkus: items.length,
      completedCount: items.filter((i) => i.generationStatus === "COMPLETED").length,
      insufficientDataCount: items.filter((i) => i.generationStatus === "INSUFFICIENT_DATA").length,
      failedCount: items.filter((i) => i.generationStatus === "FAILED").length,
      validationPassedCount: items.filter((i) => i.validationStatus === "PASSED").length,
      validationWarningCount: items.filter((i) => i.validationStatus === "WARNING").length,
      validationFailedCount: items.filter((i) => i.validationStatus === "FAILED").length,
      items,
    });

    let outputPaths: ContentAgentRunResult["outputPaths"];
    if (options.writeOutputs !== false) {
      const outputDir = path.resolve(options.outputDir ?? "output");
      const jsonPath = await writeJsonFile(path.join(outputDir, "product_content.json"), batch);
      const excelPath = await exportProductContentWorkbook(
        batch,
        path.join(outputDir, "product_content.xlsx"),
      );

      outputPaths = { excelPath, jsonPath };
      this.logger.info(
        {
          totalSkus: batch.totalSkus,
          completedCount: batch.completedCount,
          insufficientDataCount: batch.insufficientDataCount,
          failedCount: batch.failedCount,
          validationPassedCount: batch.validationPassedCount,
          validationWarningCount: batch.validationWarningCount,
          validationFailedCount: batch.validationFailedCount,
          ...outputPaths,
        },
        "Product content outputs exported",
      );
    }

    return { batch, outputPaths };
  }
}
