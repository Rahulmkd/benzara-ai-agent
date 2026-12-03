import path from "node:path";
import type { AxiosInstance } from "axios";
import type { Logger } from "pino";
import { z } from "zod";
import type { CleanedVendorProduct } from "../../models/vendor.schema.js";
import {
  type IImageGenerationService,
  IMAGE_PROVIDER_RESEARCH,
  type ImageProviderName,
  createImageGenerationService,
} from "../../services/image.service.js";
import { AppError, ErrorCode, normalizeError } from "../../utils/errors.js";
import { writeJsonFile } from "../../utils/file-utils.js";
import {
  type ImageMetadataInfo,
  downloadSourceImage,
  isExistingImageValid,
  prepareImageForGeneration,
  verifyAndSaveGeneratedPng,
} from "../../utils/image-utils.js";
import { getLogger } from "../../utils/logger.js";
import { mapWithConcurrency } from "../content/content-agent.js";

export const ImageGenerationStatusSchema = z.enum([
  "GENERATED",
  "SKIPPED_EXISTING",
  "UNAVAILABLE",
  "FAILED",
]);

export type ImageGenerationStatus = z.infer<typeof ImageGenerationStatusSchema>;

export const ImageGenerationItemReportSchema = z.object({
  sku: z.string().min(1),
  sourceRowNumber: z.number().int().positive(),
  originalImageUrl: z.string().min(1),
  sourceImageMetadata: z
    .object({
      format: z.string(),
      width: z.number().int().positive(),
      height: z.number().int().positive(),
      bytes: z.number().int().positive(),
    })
    .nullable(),
  interiorEnvironment: z.string().min(1),
  promptUsed: z.string().min(1),
  generatedImagePath: z.string().nullable(),
  generatedImageMetadata: z
    .object({
      format: z.string(),
      width: z.number().int().positive(),
      height: z.number().int().positive(),
      bytes: z.number().int().positive(),
    })
    .nullable(),
  generationProvider: z.string().min(1),
  model: z.string().min(1),
  generationStatus: ImageGenerationStatusSchema,
  errorDetails: z.string().nullable(),
  generationTimestamp: z.string(),
});

export type ImageGenerationItemReport = z.infer<typeof ImageGenerationItemReportSchema>;

export const ImageGenerationReportSchema = z.object({
  generatedAt: z.string(),
  generationProvider: z.string().min(1),
  model: z.string().min(1),
  imagesDirectory: z.string().min(1),
  providerCapabilities: z.array(
    z.object({
      provider: z.string(),
      defaultModel: z.string(),
      supportsImageToImage: z.boolean(),
      freeTierAvailable: z.string(),
      estimatedPricing: z.string(),
      commercialUsageTerms: z.string(),
    }),
  ),
  summary: z.object({
    totalVendorSkus: z.number().int().nonnegative(),
    selectedSkus: z.number().int().nonnegative(),
    generatedCount: z.number().int().nonnegative(),
    skippedExistingCount: z.number().int().nonnegative(),
    unavailableCount: z.number().int().nonnegative(),
    failedCount: z.number().int().nonnegative(),
  }),
  items: z.array(ImageGenerationItemReportSchema),
});

export type ImageGenerationReport = z.infer<typeof ImageGenerationReportSchema>;

export interface ImageAgentConfig {
  imageService?: IImageGenerationService;
  provider?: ImageProviderName;
  apiKey?: string;
  model?: string;
  cloudflareAccountId?: string;
  downloadTimeoutMs?: number;
  httpClient?: AxiosInstance;
  concurrency?: number;
  logger?: Logger;
}

export interface ImageAgentRunOptions {
  subsetSize?: number | "all";
  skus?: string[];
  maxNewGenerations?: number;
  skipExisting?: boolean;
  imagesDir?: string;
  outputDir?: string;
  writeReport?: boolean;
  concurrency?: number;
}

export interface ImageAgentRunResult {
  report: ImageGenerationReport;
  reportPath?: string;
}

/**
 * Selects an authentic room setting dynamically based on product category and vendor bullets.
 */
export function selectInteriorEnvironment(product: CleanedVendorProduct): string {
  const combinedText = [product.category ?? "", ...product.bullets].join(" ").toLowerCase();

  if (/\b(dresser|chest|nightstand|bed\b|headboard|bedroom|vanity|armoire|wardrobe)\b/i.test(combinedText)) {
    return "Contemporary Bedroom";
  }
  if (/\b(dining|sideboard|buffet|bar stool|bar cart|kitchen)\b/i.test(combinedText)) {
    return "Modern Dining Room";
  }
  if (/\b(desk|office chair|bookcase|bookshelf|file cabinet|study)\b/i.test(combinedText)) {
    return "Home Office";
  }
  if (
    /\b(reclin\w*|sofa|chaise|couch|loveseat|sectional|coffee table|tv stand|media cabinet|fireplace|console|end table|living room)\b/i.test(
      combinedText,
    )
  ) {
    return "Modern Living Room";
  }

  return "Contemporary Home Interior";
}

/**
 * Builds an image-to-image lifestyle prompt that strictly preserves the source
 * furniture design, proportions, color, material, and structural details.
 */
export function buildLifestylePrompt(
  product: CleanedVendorProduct,
  interiorEnvironment: string,
): string {
  const productSummary =
    product.bullets[0]?.replace(/^(?:one|a|an|the)\s+/i, "").trim() ||
    product.category ||
    "furniture piece";

  const colorPart = product.color ? `in its exact ${product.color} finish` : "";
  const materialPart = product.materialUsed
    ? `preserving the ${product.materialUsed} surface textures and materials`
    : "";

  return [
    `Place the exact ${productSummary} ${colorPart} from the reference image into a realistic, tastefully styled ${interiorEnvironment}.`,
    `Strictly preserve the original furniture design, silhouette, proportions, ${materialPart || "surface textures"}, and all structural details from the source image.`,
    "Do not change the product shape, do not alter colors, and do not add unsupported hardware or features.",
    "Use natural architectural lighting, soft realistic floor shadows, neutral hardwood or textured rug flooring, and clean e-commerce lifestyle photography framing.",
  ]
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function classifyErrorStatus(error: AppError): "UNAVAILABLE" | "FAILED" {
  if (
    error.code === ErrorCode.CONFIGURATION_ERROR ||
    error.statusCode === 402 ||
    error.statusCode === 403
  ) {
    return "UNAVAILABLE";
  }
  if (
    error.statusCode === 429 &&
    error.context &&
    (error.context.isZeroQuota === true ||
      (typeof error.context.retryAfterMs === "number" && error.context.retryAfterMs > 120_000))
  ) {
    return "UNAVAILABLE";
  }
  return "FAILED";
}

/**
 * Lifestyle Image Generation Agent handling source image download, Sharp validation &
 * preprocessing, image-to-image provider execution, integrity checks, and resume support.
 */
export class ImageAgent {
  private readonly imageService: IImageGenerationService;
  private readonly downloadTimeoutMs: number;
  private readonly httpClient: AxiosInstance | undefined;
  private readonly defaultConcurrency: number;
  private readonly logger: Logger;

  constructor(config: ImageAgentConfig = {}) {
    this.logger = config.logger ?? getLogger().child({ component: "image-agent" });
    this.downloadTimeoutMs = config.downloadTimeoutMs ?? 15_000;
    this.httpClient = config.httpClient;
    this.defaultConcurrency = Math.max(1, config.concurrency ?? 1);

    if (config.imageService) {
      this.imageService = config.imageService;
    } else if (config.provider && config.apiKey) {
      this.imageService = createImageGenerationService({
        provider: config.provider,
        apiKey: config.apiKey,
        model: config.model,
        cloudflareAccountId: config.cloudflareAccountId,
        logger: this.logger,
      });
    } else {
      throw new AppError(
        "ImageAgent requires either an imageService instance or provider + apiKey configuration",
        {
          code: ErrorCode.CONFIGURATION_ERROR,
          isRetryable: false,
        },
      );
    }
  }

  public async processSingleProduct(
    product: CleanedVendorProduct,
    options: {
      imagesDir: string;
      skipExisting: boolean;
    },
  ): Promise<ImageGenerationItemReport> {
    const skuLogger = this.logger.child({ sku: product.sku, row: product.sourceRowNumber });
    const targetPath = path.resolve(options.imagesDir, `${product.sku}.png`);
    const relativeTargetPath = path.relative(process.cwd(), targetPath).replace(/\\/g, "/");
    const interiorEnvironment = selectInteriorEnvironment(product);
    const promptUsed = buildLifestylePrompt(product, interiorEnvironment);

    // 1. Duplicate generation prevention / resume support
    if (options.skipExisting && (await isExistingImageValid(targetPath))) {
      skuLogger.info({ targetPath: relativeTargetPath }, "Valid lifestyle image already exists; skipping");
      return {
        sku: product.sku,
        sourceRowNumber: product.sourceRowNumber,
        originalImageUrl: product.imageUrl,
        sourceImageMetadata: null,
        interiorEnvironment,
        promptUsed,
        generatedImagePath: relativeTargetPath,
        generatedImageMetadata: null,
        generationProvider: this.imageService.providerName,
        model: this.imageService.modelName,
        generationStatus: "SKIPPED_EXISTING",
        errorDetails: null,
        generationTimestamp: new Date().toISOString(),
      };
    }

    let sourceImageMetadata: ImageMetadataInfo | null = null;

    try {
      // 2. Download & validate source product image
      const downloaded = await downloadSourceImage(product.imageUrl, {
        timeoutMs: this.downloadTimeoutMs,
        httpClient: this.httpClient,
        logger: skuLogger,
      });

      // 3. Process with Sharp (validate dimensions/format + normalize to PNG <= 1024px)
      const prepared = await prepareImageForGeneration(downloaded.buffer, {
        maxDimension: 1024,
        minWidth: 200,
        minHeight: 200,
      });
      sourceImageMetadata = prepared.sourceMeta;

      // 4. Call configured image-to-image provider
      const generated = await this.imageService.generateLifestyleImage({
        sku: product.sku,
        sourceImageBuffer: prepared.buffer,
        sourceMimeType: "image/png",
        prompt: promptUsed,
      });

      // 5. Verify output binary integrity via Sharp and save to images/{SKU}.png
      const saved = await verifyAndSaveGeneratedPng(generated.imageBuffer, targetPath, {
        minWidth: 256,
        minHeight: 256,
      });

      skuLogger.info(
        {
          generatedImagePath: relativeTargetPath,
          width: saved.metadata.width,
          height: saved.metadata.height,
        },
        "Generated and verified lifestyle image",
      );

      return {
        sku: product.sku,
        sourceRowNumber: product.sourceRowNumber,
        originalImageUrl: product.imageUrl,
        sourceImageMetadata,
        interiorEnvironment,
        promptUsed,
        generatedImagePath: relativeTargetPath,
        generatedImageMetadata: saved.metadata,
        generationProvider: generated.provider,
        model: generated.model,
        generationStatus: "GENERATED",
        errorDetails: null,
        generationTimestamp: new Date().toISOString(),
      };
    } catch (error) {
      const normalized = normalizeError(error, {
        stage: "image-generation",
        sku: product.sku,
        provider: this.imageService.providerName,
      });
      const status = classifyErrorStatus(normalized);

      skuLogger.error(
        {
          status,
          statusCode: normalized.statusCode,
          errorCode: normalized.code,
          error: normalized.message,
        },
        "Lifestyle image generation did not succeed; original image NOT saved as generated output",
      );

      return {
        sku: product.sku,
        sourceRowNumber: product.sourceRowNumber,
        originalImageUrl: product.imageUrl,
        sourceImageMetadata,
        interiorEnvironment,
        promptUsed,
        generatedImagePath: null,
        generatedImageMetadata: null,
        generationProvider: this.imageService.providerName,
        model: this.imageService.modelName,
        generationStatus: status,
        errorDetails: normalized.message,
        generationTimestamp: new Date().toISOString(),
      };
    }
  }

  public async run(
    products: CleanedVendorProduct[],
    options: ImageAgentRunOptions = {},
  ): Promise<ImageAgentRunResult> {
    const imagesDir = path.resolve(options.imagesDir ?? "images");
    const outputDir = path.resolve(options.outputDir ?? "output");
    const skipExisting = options.skipExisting ?? true;
    const concurrency = Math.max(1, options.concurrency ?? this.defaultConcurrency);

    let selected = products;
    if (options.skus && options.skus.length > 0) {
      const skuSet = new Set(options.skus);
      selected = products.filter((p) => skuSet.has(p.sku));
    } else if (options.subsetSize !== "all" && options.subsetSize !== undefined) {
      selected = products.slice(0, Math.max(1, options.subsetSize));
    }

    // Apply optional maxNewGenerations cap while still allowing skipped-existing items
    let newGenerationBudget = options.maxNewGenerations ?? Number.POSITIVE_INFINITY;
    const itemsToProcess: CleanedVendorProduct[] = [];
    for (const p of selected) {
      const targetPath = path.resolve(imagesDir, `${p.sku}.png`);
      if (skipExisting && (await isExistingImageValid(targetPath))) {
        itemsToProcess.push(p);
      } else if (newGenerationBudget > 0) {
        itemsToProcess.push(p);
        newGenerationBudget--;
      }
    }

    this.logger.info(
      {
        provider: this.imageService.providerName,
        model: this.imageService.modelName,
        selectedCount: itemsToProcess.length,
        totalVendorSkus: products.length,
        skipExisting,
        concurrency,
      },
      "Starting lifestyle image generation batch",
    );

    const items = await mapWithConcurrency(itemsToProcess, concurrency, (product) =>
      this.processSingleProduct(product, { imagesDir, skipExisting }),
    );

    const report = ImageGenerationReportSchema.parse({
      generatedAt: new Date().toISOString(),
      generationProvider: this.imageService.providerName,
      model: this.imageService.modelName,
      imagesDirectory: path.relative(process.cwd(), imagesDir).replace(/\\/g, "/") || "images",
      providerCapabilities: IMAGE_PROVIDER_RESEARCH,
      summary: {
        totalVendorSkus: products.length,
        selectedSkus: items.length,
        generatedCount: items.filter((i) => i.generationStatus === "GENERATED").length,
        skippedExistingCount: items.filter((i) => i.generationStatus === "SKIPPED_EXISTING").length,
        unavailableCount: items.filter((i) => i.generationStatus === "UNAVAILABLE").length,
        failedCount: items.filter((i) => i.generationStatus === "FAILED").length,
      },
      items,
    });

    let reportPath: string | undefined;
    if (options.writeReport !== false) {
      reportPath = await writeJsonFile(
        path.join(outputDir, "image_generation_report.json"),
        report,
      );
      this.logger.info(
        {
          reportPath,
          ...report.summary,
        },
        "Image generation report written to disk",
      );
    }

    return { report, reportPath };
  }
}
