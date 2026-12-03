import { GoogleGenAI } from "@google/genai";
import axios, { type AxiosInstance } from "axios";
import type { Logger } from "pino";
import { AppError, ErrorCode, ExternalApiError, normalizeError } from "../utils/errors.js";
import { getLogger } from "../utils/logger.js";
import { sleep, withRetry } from "../utils/retry.js";

export type ImageProviderName = "gemini" | "stability" | "openai" | "cloudflare";

export interface LifestyleImageRequest {
  sku: string;
  sourceImageBuffer: Buffer;
  sourceMimeType: string;
  prompt: string;
}

export interface LifestyleImageResult {
  imageBuffer: Buffer;
  mimeType: string;
  provider: ImageProviderName;
  model: string;
}

export interface IImageGenerationService {
  readonly providerName: ImageProviderName;
  readonly modelName: string;
  generateLifestyleImage(request: LifestyleImageRequest): Promise<LifestyleImageResult>;
}

export interface ImageServiceConfig {
  provider: ImageProviderName;
  apiKey: string;
  model?: string;
  cloudflareAccountId?: string;
  timeoutMs?: number;
  minRequestIntervalMs?: number;
  maxRetries?: number;
  logger?: Logger;
  httpClient?: AxiosInstance;
}

export interface ProviderCapabilitySummary {
  provider: ImageProviderName;
  defaultModel: string;
  supportsImageToImage: boolean;
  freeTierAvailable: string;
  estimatedPricing: string;
  commercialUsageTerms: string;
}

export const IMAGE_PROVIDER_RESEARCH: ProviderCapabilitySummary[] = [
  {
    provider: "gemini",
    defaultModel: "gemini-3.1-flash-lite-image",
    supportsImageToImage: true,
    freeTierAvailable:
      "Text-tier keys do not include free image generation (Free Tier quota is limit: 0; requires Google AI Studio Paid Tier billing).",
    estimatedPricing: "Pay-per-token / per-image output (~$0.039-$0.067+ per image depending on resolution & model).",
    commercialUsageTerms:
      "Customer owns generated outputs; commercial use permitted; paid-tier inputs/outputs are not used to train Google models.",
  },
  {
    provider: "stability",
    defaultModel: "sd3.5-medium",
    supportsImageToImage: true,
    freeTierAvailable: "Trial starter credits (~25 credits on signup), not a permanent free tier.",
    estimatedPricing: "Credit-based ($1 = 100 credits; sd3.5-medium ~3.5 credits, sd3.5-large ~6.5 credits, replace-background-and-relight ~40 credits).",
    commercialUsageTerms: "Commercial use of API-generated outputs permitted.",
  },
  {
    provider: "openai",
    defaultModel: "gpt-image-1",
    supportsImageToImage: true,
    freeTierAvailable: "No free tier.",
    estimatedPricing: "Pay-per-image / multimodal tokens (~$0.04-$0.19 per 1024x1024 edit depending on quality).",
    commercialUsageTerms: "Customer owns generated outputs; commercial use permitted under OpenAI terms.",
  },
  {
    provider: "cloudflare",
    defaultModel: "@cf/runwayml/stable-diffusion-v1-5-img2img",
    supportsImageToImage: true,
    freeTierAvailable: "10,000 Neurons/day free on Workers AI without credit card (flux-1-schnell text-to-image or stable-diffusion-v1-5-img2img).",
    estimatedPricing: "Free up to 10,000 Neurons/day; ~$0.011 per 1,000 Neurons beyond free allocation.",
    commercialUsageTerms: "Commercial use permitted under Cloudflare Workers AI terms.",
  },
];

const DEFAULT_MODELS: Record<ImageProviderName, string> = {
  gemini: "gemini-3.1-flash-lite-image",
  stability: "sd3.5-medium",
  openai: "gpt-image-1",
  cloudflare: "@cf/runwayml/stable-diffusion-v1-5-img2img",
};

class IntervalRateLimiter {
  private lastRequestAt = 0;

  constructor(private readonly minIntervalMs: number) {}

  public async wait(): Promise<void> {
    if (this.minIntervalMs <= 0) return;
    const elapsed = Date.now() - this.lastRequestAt;
    if (elapsed < this.minIntervalMs) {
      await sleep(this.minIntervalMs - elapsed);
    }
    this.lastRequestAt = Date.now();
  }
}

/**
 * Configurable image-to-image generation service supporting Gemini, Stability AI,
 * and OpenAI image editing endpoints with rate limiting, timeouts, and retries.
 */
export class ImageGenerationService implements IImageGenerationService {
  public readonly providerName: ImageProviderName;
  public readonly modelName: string;
  private readonly apiKey: string;
  private readonly cloudflareAccountId: string | undefined;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly rateLimiter: IntervalRateLimiter;
  private readonly httpClient: AxiosInstance;
  private readonly logger: Logger;

  constructor(config: ImageServiceConfig) {
    this.providerName = config.provider;
    this.apiKey = config.apiKey?.trim() ?? "";
    this.cloudflareAccountId = config.cloudflareAccountId?.trim();
    this.modelName = config.model?.trim() || DEFAULT_MODELS[config.provider];
    this.timeoutMs = config.timeoutMs ?? 60_000;
    this.maxRetries = Math.max(1, config.maxRetries ?? 3);
    this.rateLimiter = new IntervalRateLimiter(config.minRequestIntervalMs ?? 1500);
    this.logger =
      config.logger ??
      getLogger().child({ component: "image-service", provider: this.providerName });
    this.httpClient =
      config.httpClient ??
      axios.create({
        timeout: this.timeoutMs,
      });

    if (!this.apiKey) {
      throw new AppError(
        `ImageGenerationService provider "${this.providerName}" requires an API key`,
        {
          code: ErrorCode.CONFIGURATION_ERROR,
          isRetryable: false,
          context: { provider: this.providerName },
        },
      );
    }

    if (this.providerName === "cloudflare" && !this.cloudflareAccountId) {
      throw new AppError(
        'ImageGenerationService provider "cloudflare" requires cloudflareAccountId',
        {
          code: ErrorCode.CONFIGURATION_ERROR,
          isRetryable: false,
          context: { provider: this.providerName },
        },
      );
    }
  }

  public async generateLifestyleImage(
    request: LifestyleImageRequest,
  ): Promise<LifestyleImageResult> {
    return withRetry(
      async () => {
        await this.rateLimiter.wait();
        try {
          switch (this.providerName) {
            case "gemini":
              return await this.generateWithGemini(request);
            case "stability":
              return await this.generateWithStability(request);
            case "openai":
              return await this.generateWithOpenAi(request);
            case "cloudflare":
              return await this.generateWithCloudflare(request);
          }
        } catch (error) {
          throw normalizeError(error, {
            provider: this.providerName,
            model: this.modelName,
            sku: request.sku,
          });
        }
      },
      {
        maxAttempts: this.maxRetries,
        initialDelayMs: 1000,
        maxDelayMs: 30_000,
        operationName: `image-generation:${this.providerName}:${request.sku}`,
        logger: this.logger,
      },
    );
  }

  private async generateWithGemini(
    request: LifestyleImageRequest,
  ): Promise<LifestyleImageResult> {
    const ai = new GoogleGenAI({ apiKey: this.apiKey });

    const timeoutPromise = new Promise<never>((_, reject) => {
      setTimeout(() => {
        const timeoutErr = new Error(`Gemini image generation timed out after ${this.timeoutMs}ms`);
        timeoutErr.name = "TimeoutError";
        reject(timeoutErr);
      }, this.timeoutMs);
    });

    const response = await Promise.race([
      ai.models.generateContent({
        model: this.modelName,
        contents: [
          {
            role: "user",
            parts: [
              {
                inlineData: {
                  mimeType: request.sourceMimeType,
                  data: request.sourceImageBuffer.toString("base64"),
                },
              },
              {
                text: request.prompt,
              },
            ],
          },
        ],
        config: {
          responseModalities: ["IMAGE", "TEXT"],
        },
      }),
      timeoutPromise,
    ]);

    const parts = response.candidates?.[0]?.content?.parts ?? [];
    for (const part of parts) {
      if (part.inlineData?.data) {
        return {
          imageBuffer: Buffer.from(part.inlineData.data, "base64"),
          mimeType: part.inlineData.mimeType ?? "image/png",
          provider: "gemini",
          model: this.modelName,
        };
      }
    }

    throw new ExternalApiError("Gemini response contained no generated image data", {
      provider: "gemini",
      isRetryable: false,
      context: { sku: request.sku, model: this.modelName },
    });
  }

  private async generateWithStability(
    request: LifestyleImageRequest,
  ): Promise<LifestyleImageResult> {
    if (this.modelName === "replace-background-and-relight") {
      return this.generateWithStabilityRelight(request);
    }

    const form = new FormData();
    form.append(
      "image",
      new Blob([new Uint8Array(request.sourceImageBuffer)], { type: request.sourceMimeType }),
      `${request.sku}.png`,
    );
    form.append("prompt", request.prompt);
    form.append(
      "negative_prompt",
      "plain white background, blank studio backdrop, isolated cutout, floating furniture, deformed",
    );
    form.append("mode", "image-to-image");
    form.append("strength", "0.70");
    form.append("model", this.modelName);
    form.append("output_format", "png");

    const response = await this.httpClient.post<ArrayBuffer>(
      "https://api.stability.ai/v2beta/stable-image/generate/sd3",
      form,
      {
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: "image/*",
        },
        responseType: "arraybuffer",
        timeout: this.timeoutMs,
      },
    );

    return {
      imageBuffer: Buffer.from(response.data),
      mimeType: "image/png",
      provider: "stability",
      model: this.modelName,
    };
  }

  private async generateWithStabilityRelight(
    request: LifestyleImageRequest,
  ): Promise<LifestyleImageResult> {
    const form = new FormData();
    form.append(
      "subject_image",
      new Blob([new Uint8Array(request.sourceImageBuffer)], { type: request.sourceMimeType }),
      `${request.sku}.png`,
    );
    form.append("background_prompt", request.prompt);
    form.append("preserve_original_subject", "0.85");
    form.append("keep_original_background", "false");
    form.append("output_format", "png");

    const startResp = await this.httpClient.post<{ id?: string }>(
      "https://api.stability.ai/v2beta/stable-image/edit/replace-background-and-relight",
      form,
      {
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: "application/json",
        },
        timeout: this.timeoutMs,
      },
    );

    const generationId = startResp.data?.id;
    if (!generationId) {
      throw new ExternalApiError("Stability AI did not return an async generation id", {
        provider: "stability",
        isRetryable: false,
        context: { sku: request.sku },
      });
    }

    const deadline = Date.now() + Math.max(this.timeoutMs, 90_000);
    const pollIntervalMs = 3000;

    while (Date.now() < deadline) {
      await sleep(pollIntervalMs);
      const pollResp = await this.httpClient.get<ArrayBuffer>(
        `https://api.stability.ai/v2beta/results/${generationId}`,
        {
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            Accept: "*/*",
          },
          responseType: "arraybuffer",
          validateStatus: (status) => status === 200 || status === 202,
          timeout: this.timeoutMs,
        },
      );

      if (pollResp.status === 200) {
        return {
          imageBuffer: Buffer.from(pollResp.data),
          mimeType: "image/png",
          provider: "stability",
          model: this.modelName,
        };
      }
    }

    const timeoutErr = new Error(
      `Stability AI generation ${generationId} timed out waiting for result`,
    );
    timeoutErr.name = "TimeoutError";
    throw timeoutErr;
  }

  private async generateWithOpenAi(
    request: LifestyleImageRequest,
  ): Promise<LifestyleImageResult> {
    const form = new FormData();
    form.append("model", this.modelName);
    form.append(
      "image",
      new Blob([new Uint8Array(request.sourceImageBuffer)], { type: request.sourceMimeType }),
      `${request.sku}.png`,
    );
    form.append("prompt", request.prompt);
    form.append("size", "1024x1024");

    const response = await this.httpClient.post<{
      data?: Array<{ b64_json?: string; url?: string }>;
    }>("https://api.openai.com/v1/images/edits", form, {
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
      },
      timeout: this.timeoutMs,
    });

    const first = response.data.data?.[0];
    if (first?.b64_json) {
      return {
        imageBuffer: Buffer.from(first.b64_json, "base64"),
        mimeType: "image/png",
        provider: "openai",
        model: this.modelName,
      };
    }

    if (first?.url) {
      const dl = await this.httpClient.get<ArrayBuffer>(first.url, {
        responseType: "arraybuffer",
        timeout: this.timeoutMs,
      });
      return {
        imageBuffer: Buffer.from(dl.data),
        mimeType: "image/png",
        provider: "openai",
        model: this.modelName,
      };
    }

    throw new ExternalApiError("OpenAI image edit returned neither b64_json nor url", {
      provider: "openai",
      isRetryable: false,
      context: { sku: request.sku },
    });
  }

  private async generateWithCloudflare(
    request: LifestyleImageRequest,
  ): Promise<LifestyleImageResult> {
    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${this.cloudflareAccountId}/ai/run/${this.modelName}`;
    const isImg2Img = /img2img|inpainting/i.test(this.modelName);

    const payload = isImg2Img
      ? {
          prompt: request.prompt.slice(0, 2000),
          negative_prompt:
            "plain white background, blank studio backdrop, isolated cutout, distorted furniture, blurry",
          image_b64: request.sourceImageBuffer.toString("base64"),
          strength: 0.62,
          num_steps: 20,
          guidance: 7.5,
          width: 512,
          height: 512,
        }
      : {
          prompt: request.prompt.slice(0, 2000),
          steps: 4,
        };

    const response = await this.httpClient.post<ArrayBuffer>(endpoint, payload, {
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      responseType: "arraybuffer",
      timeout: this.timeoutMs,
    });

    const contentType = String(response.headers["content-type"] ?? "").toLowerCase();
    const rawBuffer = Buffer.from(response.data);

    if (contentType.includes("application/json")) {
      const json = JSON.parse(rawBuffer.toString("utf8")) as {
        success?: boolean;
        errors?: Array<{ message?: string }>;
        result?: { image?: string };
      };
      if (json.success === false || !json.result?.image) {
        const msg =
          json.errors?.map((e) => e.message).filter(Boolean).join("; ") ||
          "Cloudflare Workers AI returned no image";
        throw new ExternalApiError(msg, {
          provider: "cloudflare",
          isRetryable: false,
          context: { sku: request.sku, model: this.modelName },
        });
      }
      return {
        imageBuffer: Buffer.from(json.result.image, "base64"),
        mimeType: "image/jpeg",
        provider: "cloudflare",
        model: this.modelName,
      };
    }

    return {
      imageBuffer: rawBuffer,
      mimeType: contentType.startsWith("image/") ? contentType : "image/png",
      provider: "cloudflare",
      model: this.modelName,
    };
  }
}

export function createImageGenerationService(config: ImageServiceConfig): IImageGenerationService {
  return new ImageGenerationService(config);
}
