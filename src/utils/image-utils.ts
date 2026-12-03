import fs from "node:fs/promises";
import path from "node:path";
import axios, { type AxiosInstance } from "axios";
import type { Logger } from "pino";
import sharp, { type Metadata } from "sharp";
import { validateAndNormalizeUrl } from "../services/search.service.js";
import { AppError, ErrorCode, ExternalApiError, ValidationError, normalizeError } from "./errors.js";
import { ensureDir } from "./file-utils.js";
import { getLogger } from "./logger.js";
import { withRetry } from "./retry.js";

export interface ImageMetadataInfo {
  format: string;
  width: number;
  height: number;
  bytes: number;
}

export interface DownloadImageOptions {
  timeoutMs?: number;
  maxBytes?: number;
  maxRetries?: number;
  httpClient?: AxiosInstance;
  logger?: Logger;
}

export interface PrepareImageOptions {
  maxDimension?: number;
  minWidth?: number;
  minHeight?: number;
}

const SUPPORTED_IMAGE_FORMATS = new Set([
  "jpeg",
  "jpg",
  "png",
  "webp",
  "gif",
  "tiff",
  "avif",
]);

/**
 * Downloads an image from a validated HTTP/HTTPS URL with timeout, content-type
 * validation, size limit, and retries.
 */
export async function downloadSourceImage(
  rawUrl: string,
  options: DownloadImageOptions = {},
): Promise<{ buffer: Buffer; contentType: string; url: string }> {
  const validUrl = validateAndNormalizeUrl(rawUrl);
  if (!validUrl) {
    throw new ValidationError(`Invalid source image URL: "${rawUrl}"`, { rawUrl });
  }

  const logger = options.logger ?? getLogger().child({ component: "image-utils" });
  const client =
    options.httpClient ??
    axios.create({
      timeout: options.timeoutMs ?? 15_000,
      maxContentLength: options.maxBytes ?? 25 * 1024 * 1024,
    });

  return withRetry(
    async () => {
      try {
        const response = await client.get<ArrayBuffer>(validUrl, {
          responseType: "arraybuffer",
          timeout: options.timeoutMs ?? 15_000,
        });

        const contentType = String(response.headers["content-type"] ?? "").toLowerCase();
        if (contentType && !contentType.startsWith("image/")) {
          throw new ValidationError(
            `Source URL did not return an image content-type (got "${contentType}")`,
            { url: validUrl, contentType },
          );
        }

        const buffer = Buffer.from(response.data);
        if (buffer.length === 0) {
          throw new ExternalApiError("Downloaded image buffer is empty", {
            provider: "image-download",
            isRetryable: true,
            context: { url: validUrl },
          });
        }

        return {
          buffer,
          contentType: contentType || "image/unknown",
          url: validUrl,
        };
      } catch (error) {
        throw normalizeError(error, { provider: "image-download", url: validUrl });
      }
    },
    {
      maxAttempts: Math.max(1, options.maxRetries ?? 3),
      initialDelayMs: 500,
      operationName: "download-source-image",
      logger,
    },
  );
}

/**
 * Validates image binary integrity, format, and minimum dimensions via Sharp.
 */
export async function inspectAndValidateImage(
  buffer: Buffer,
  options: { minWidth?: number; minHeight?: number } = {},
): Promise<ImageMetadataInfo> {
  if (!buffer || buffer.length === 0) {
    throw new ValidationError("Image buffer is empty");
  }

  let metadata: Metadata;
  try {
    metadata = await sharp(buffer).metadata();
  } catch (error) {
    throw new AppError("Failed to decode image buffer with Sharp", {
      code: ErrorCode.DATA_PARSING_ERROR,
      isRetryable: false,
      cause: error,
    });
  }

  const format = metadata.format?.toLowerCase() ?? "";
  if (!SUPPORTED_IMAGE_FORMATS.has(format)) {
    throw new ValidationError(`Unsupported image format: "${format || "unknown"}"`, {
      format,
    });
  }

  const width = metadata.width ?? 0;
  const height = metadata.height ?? 0;
  const minWidth = options.minWidth ?? 200;
  const minHeight = options.minHeight ?? 200;

  if (width < minWidth || height < minHeight) {
    throw new ValidationError(
      `Image dimensions (${width}x${height}) are below minimum (${minWidth}x${minHeight})`,
      { width, height, minWidth, minHeight },
    );
  }

  return {
    format,
    width,
    height,
    bytes: buffer.length,
  };
}

/**
 * Validates, auto-orients, resizes (without upscaling), and normalizes a source
 * product image into a PNG buffer ready for image-to-image APIs.
 */
export async function prepareImageForGeneration(
  sourceBuffer: Buffer,
  options: PrepareImageOptions = {},
): Promise<{
  buffer: Buffer;
  sourceMeta: ImageMetadataInfo;
  preparedMeta: ImageMetadataInfo;
}> {
  const sourceMeta = await inspectAndValidateImage(sourceBuffer, {
    minWidth: options.minWidth ?? 200,
    minHeight: options.minHeight ?? 200,
  });

  const maxDimension = options.maxDimension ?? 1024;
  const preparedBuffer = await sharp(sourceBuffer)
    .rotate()
    .resize(maxDimension, maxDimension, {
      fit: "inside",
      withoutEnlargement: true,
    })
    .png({ compressionLevel: 6 })
    .toBuffer();

  const preparedMeta = await inspectAndValidateImage(preparedBuffer, {
    minWidth: options.minWidth ?? 200,
    minHeight: options.minHeight ?? 200,
  });

  return {
    buffer: preparedBuffer,
    sourceMeta,
    preparedMeta,
  };
}

/**
 * Validates a generated lifestyle image buffer with Sharp and writes it as a PNG
 * to `outputPath`, ensuring no corrupt or non-image payload is persisted.
 */
export async function verifyAndSaveGeneratedPng(
  generatedBuffer: Buffer,
  outputPath: string,
  options: { minWidth?: number; minHeight?: number } = {},
): Promise<{ savedPath: string; metadata: ImageMetadataInfo }> {
  await inspectAndValidateImage(generatedBuffer, {
    minWidth: options.minWidth ?? 256,
    minHeight: options.minHeight ?? 256,
  });

  const pngBuffer = await sharp(generatedBuffer).png({ compressionLevel: 6 }).toBuffer();
  const metadata = await inspectAndValidateImage(pngBuffer, {
    minWidth: options.minWidth ?? 256,
    minHeight: options.minHeight ?? 256,
  });

  const resolved = path.resolve(outputPath);
  await ensureDir(path.dirname(resolved));
  await fs.writeFile(resolved, pngBuffer);

  return { savedPath: resolved, metadata };
}

/**
 * Checks whether a target output PNG already exists on disk and passes Sharp integrity checks.
 */
export async function isExistingImageValid(filePath: string): Promise<boolean> {
  try {
    const resolved = path.resolve(filePath);
    const stat = await fs.stat(resolved);
    if (!stat.isFile() || stat.size === 0) {
      return false;
    }
    const buf = await fs.readFile(resolved);
    await inspectAndValidateImage(buf, { minWidth: 256, minHeight: 256 });
    return true;
  } catch {
    return false;
  }
}
