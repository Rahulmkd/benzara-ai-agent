import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AxiosInstance } from "axios";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ImageAgent,
  buildLifestylePrompt,
  selectInteriorEnvironment,
} from "../src/agents/image/image-agent.js";
import type { CleanedVendorProduct } from "../src/models/vendor.schema.js";
import {
  type IImageGenerationService,
  ImageGenerationService,
} from "../src/services/image.service.js";
import { ExternalApiError, ValidationError } from "../src/utils/errors.js";
import {
  downloadSourceImage,
  inspectAndValidateImage,
  isExistingImageValid,
  prepareImageForGeneration,
} from "../src/utils/image-utils.js";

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
    materialUsed: "Wood, Iron, Leather Aire",
    materials: ["Wood", "Iron", "Leather Aire"],
    assemblyRequired: true,
    assemblyRequiredRaw: "Yes",
    bullets: ["One power reclining chair with LED lights"],
    rawBulletCount: 1,
    duplicateBulletsRemoved: 0,
    imageUrl: `https://example.com/${sku}.jpg`,
    productDimensions: [],
    shippingCartons: [],
    extraAttributes: {},
    ...overrides,
  };
}

async function createSamplePng(width = 400, height = 400): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 120, g: 130, b: 140 },
    },
  })
    .png()
    .toBuffer();
}

describe("image utils & lifestyle image agent", () => {
  let tempDir: string;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "benzara-image-tests-"));
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("selects interior environment dynamically by product category/bullets and builds preservation prompt", () => {
    const recliner = makeVendorProduct("BM349936");
    expect(selectInteriorEnvironment(recliner)).toBe("Modern Living Room");
    const prompt = buildLifestylePrompt(recliner, "Modern Living Room");
    expect(prompt).toContain("Black");
    expect(prompt).toContain("Modern Living Room");
    expect(prompt).toContain("Strictly preserve");

    const dresser = makeVendorProduct("BM349940", {
      bullets: ["One tall dresser chest with four drawers"],
    });
    expect(selectInteriorEnvironment(dresser)).toBe("Contemporary Bedroom");

    const sideboard = makeVendorProduct("BM349947", {
      bullets: ["One sideboard buffet console for dining"],
    });
    expect(selectInteriorEnvironment(sideboard)).toBe("Modern Dining Room");
  });

  it("validates image format, minimum dimensions, and Sharp preprocessing", async () => {
    const validBuf = await createSamplePng(1500, 1500);
    const prepared = await prepareImageForGeneration(validBuf, { maxDimension: 1024 });
    expect(prepared.sourceMeta.width).toBe(1500);
    expect(prepared.preparedMeta.width).toBe(1024);
    expect(prepared.preparedMeta.format).toBe("png");

    const tooSmall = await createSamplePng(100, 100);
    await expect(inspectAndValidateImage(tooSmall, { minWidth: 200, minHeight: 200 })).rejects.toBeInstanceOf(
      ValidationError,
    );

    const badBuf = Buffer.from("<html>Not an image</html>", "utf8");
    await expect(inspectAndValidateImage(badBuf)).rejects.toThrow();
  });

  it("validates source image URLs and content-type during download", async () => {
    await expect(downloadSourceImage("not-a-valid-url")).rejects.toBeInstanceOf(ValidationError);

    const htmlHttpClient = {
      get: vi.fn().mockResolvedValue({
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
        data: Buffer.from("<html>error</html>"),
      }),
    } as unknown as AxiosInstance;

    await expect(
      downloadSourceImage("https://example.com/bad.jpg", { httpClient: htmlHttpClient }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("generates SKU-named PNGs, skips valid existing files on resume, and never saves original image on API failure", async () => {
    const imagesDir = path.join(tempDir, "images");
    const outputDir = path.join(tempDir, "output");
    const sourcePng = await createSamplePng(500, 500);
    const generatedPng = await createSamplePng(1024, 1024);

    const mockHttpClient = {
      get: vi.fn().mockResolvedValue({
        status: 200,
        headers: { "content-type": "image/png" },
        data: sourcePng,
      }),
    } as unknown as AxiosInstance;

    const generateSpy = vi.fn(async (req: { sku: string }) => {
      if (req.sku === "SKU-QUOTA-ZERO") {
        throw new ExternalApiError("Free tier limit: 0", {
          provider: "gemini",
          statusCode: 429,
          isRetryable: false,
          context: { isZeroQuota: true },
        });
      }
      return {
        imageBuffer: generatedPng,
        mimeType: "image/png",
        provider: "gemini" as const,
        model: "gemini-3.1-flash-lite-image",
      };
    });

    const mockImageService: IImageGenerationService = {
      providerName: "gemini",
      modelName: "gemini-3.1-flash-lite-image",
      generateLifestyleImage: generateSpy,
    };

    const agent = new ImageAgent({
      imageService: mockImageService,
      httpClient: mockHttpClient,
      concurrency: 1,
    });

    const p1 = makeVendorProduct("SKU-GEN-1");
    const p2 = makeVendorProduct("SKU-QUOTA-ZERO");

    // Run 1: generates p1, marks p2 UNAVAILABLE without saving original image
    const run1 = await agent.run([p1, p2], {
      imagesDir,
      outputDir,
      skipExisting: true,
      writeReport: true,
    });

    expect(run1.report.summary.generatedCount).toBe(1);
    expect(run1.report.summary.unavailableCount).toBe(1);
    expect(run1.report.items[0]?.generatedImagePath).toContain("SKU-GEN-1.png");
    expect(run1.report.items[1]?.generatedImagePath).toBeNull();
    expect(await isExistingImageValid(path.join(imagesDir, "SKU-GEN-1.png"))).toBe(true);
    await expect(fs.stat(path.join(imagesDir, "SKU-QUOTA-ZERO.png"))).rejects.toThrow();

    // Run 2 (resume): skips SKU-GEN-1 without calling generateLifestyleImage again!
    generateSpy.mockClear();
    const run2 = await agent.run([p1, p2], {
      imagesDir,
      outputDir,
      skipExisting: true,
      writeReport: true,
    });

    expect(run2.report.summary.skippedExistingCount).toBe(1);
    expect(generateSpy).toHaveBeenCalledTimes(1); // Only called for SKU-QUOTA-ZERO
  });

  it("supports Cloudflare Workers AI (flux-1-schnell JSON and stable-diffusion-img2img binary)", async () => {
    const samplePng = await createSamplePng(512, 512);

    const fluxHttpClient = {
      post: vi.fn().mockResolvedValue({
        headers: { "content-type": "application/json" },
        data: Buffer.from(
          JSON.stringify({
            success: true,
            result: { image: samplePng.toString("base64") },
          }),
        ),
      }),
    } as unknown as AxiosInstance;

    const fluxService = new ImageGenerationService({
      provider: "cloudflare",
      apiKey: "cf-token",
      cloudflareAccountId: "cf-account",
      model: "@cf/black-forest-labs/flux-1-schnell",
      minRequestIntervalMs: 0,
      httpClient: fluxHttpClient,
    });

    const fluxRes = await fluxService.generateLifestyleImage({
      sku: "BM349936",
      sourceImageBuffer: samplePng,
      sourceMimeType: "image/png",
      prompt: "Living room recliner",
    });
    expect(fluxRes.provider).toBe("cloudflare");
    expect(fluxRes.imageBuffer.length).toBeGreaterThan(0);

    const img2imgHttpClient = {
      post: vi.fn().mockResolvedValue({
        headers: { "content-type": "image/png" },
        data: samplePng,
      }),
    } as unknown as AxiosInstance;

    const img2imgService = new ImageGenerationService({
      provider: "cloudflare",
      apiKey: "cf-token",
      cloudflareAccountId: "cf-account",
      model: "@cf/runwayml/stable-diffusion-v1-5-img2img",
      minRequestIntervalMs: 0,
      httpClient: img2imgHttpClient,
    });

    const img2imgRes = await img2imgService.generateLifestyleImage({
      sku: "BM349936",
      sourceImageBuffer: samplePng,
      sourceMimeType: "image/png",
      prompt: "Living room recliner",
    });
    expect(img2imgRes.provider).toBe("cloudflare");
    expect(img2imgRes.imageBuffer.equals(samplePng)).toBe(true);
  });

  it("downloads valid source images, rejects corrupt generated buffers, and enforces maxNewGenerations <= 3", async () => {
    const validSource = await createSamplePng(400, 400);
    const validGenerated = await createSamplePng(512, 512);
    const okHttp = {
      get: vi.fn().mockResolvedValue({
        status: 200,
        headers: { "content-type": "image/png" },
        data: validSource,
      }),
    } as unknown as AxiosInstance;

    const dl = await downloadSourceImage("https://example.com/ok.png", { httpClient: okHttp });
    expect(dl.buffer.equals(validSource)).toBe(true);

    const corruptService: IImageGenerationService = {
      providerName: "cloudflare",
      modelName: "@cf/black-forest-labs/flux-1-schnell",
      generateLifestyleImage: vi.fn(async (req) => ({
        imageBuffer:
          req.sku === "SKU-CORRUPT"
            ? Buffer.from("not-valid-image-bytes", "utf8")
            : validGenerated,
        mimeType: "image/png",
        provider: "cloudflare",
        model: "@cf/black-forest-labs/flux-1-schnell",
      })),
    };

    const imagesDir = path.join(tempDir, "capped-images");
    const agent = new ImageAgent({ imageService: corruptService, httpClient: okHttp });
    const res = await agent.run(
      [
        makeVendorProduct("SKU-CORRUPT"),
        makeVendorProduct("SKU-GOOD-1"),
        makeVendorProduct("SKU-GOOD-2"),
        makeVendorProduct("SKU-GOOD-3"),
      ],
      {
        imagesDir,
        maxNewGenerations: 3,
        writeReport: false,
      },
    );

    expect(res.report.summary.selectedSkus).toBe(3); // Capped at 3
    expect(res.report.summary.failedCount).toBe(1); // SKU-CORRUPT rejected by Sharp
    expect(res.report.summary.generatedCount).toBe(2);
    await expect(fs.stat(path.join(imagesDir, "SKU-CORRUPT.png"))).rejects.toThrow();
    expect(await isExistingImageValid(path.join(imagesDir, "SKU-GOOD-1.png"))).toBe(true);
  });
});
