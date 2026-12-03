import { GoogleGenAI, type Schema } from "@google/genai";
import type { Logger } from "pino";
import type { ZodType } from "zod";
import {
  AppError,
  ErrorCode,
  ExternalApiError,
  ValidationError,
  normalizeError,
} from "../utils/errors.js";
import { getLogger } from "../utils/logger.js";
import { withRetry } from "../utils/retry.js";

export interface StructuredGenerationRequest<T> {
  prompt: string;
  systemInstruction?: string;
  responseSchema?: Schema;
  zodSchema: ZodType<T>;
  model?: string;
  temperature?: number;
  operationName?: string;
}

export interface StructuredGenerationResponse<T> {
  data: T;
  model: string;
  rawText: string;
}

export interface IGeminiService {
  generateStructured<T>(
    request: StructuredGenerationRequest<T>,
  ): Promise<StructuredGenerationResponse<T>>;
}

export interface GeminiServiceConfig {
  apiKey: string;
  defaultModel?: string;
  maxRetries?: number;
  initialRetryDelayMs?: number;
  maxRetryDelayMs?: number;
  logger?: Logger;
}

/**
 * Extracts raw JSON text from an LLM response, stripping optional markdown fences.
 */
export function parseJsonSafely(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new AppError("Gemini returned an empty response body", {
      code: ErrorCode.DATA_PARSING_ERROR,
      isRetryable: true,
    });
  }

  let candidate = trimmed;
  const fencedMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (fencedMatch && fencedMatch[1]) {
    candidate = fencedMatch[1].trim();
  }

  try {
    return JSON.parse(candidate) as unknown;
  } catch (error) {
    throw new AppError("Gemini returned invalid JSON response", {
      code: ErrorCode.DATA_PARSING_ERROR,
      isRetryable: true,
      context: { preview: candidate.slice(0, 200) },
      cause: error,
    });
  }
}

/**
 * Reusable Google Gemini API client with structured JSON output, Zod validation,
 * exponential-backoff retries, and rate-limit handling.
 */
export class GeminiService implements IGeminiService {
  private readonly ai: GoogleGenAI;
  private readonly defaultModel: string;
  private readonly maxRetries: number;
  private readonly initialRetryDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly logger: Logger;

  constructor(config: GeminiServiceConfig) {
    if (!config.apiKey || config.apiKey.trim().length === 0) {
      throw new AppError("GeminiService requires a non-empty apiKey", {
        code: ErrorCode.CONFIGURATION_ERROR,
        isRetryable: false,
      });
    }

    this.ai = new GoogleGenAI({ apiKey: config.apiKey });
    this.defaultModel = config.defaultModel ?? "gemini-3.5-flash-lite";
    this.maxRetries = Math.max(1, config.maxRetries ?? 4);
    this.initialRetryDelayMs = config.initialRetryDelayMs ?? 1000;
    this.maxRetryDelayMs = config.maxRetryDelayMs ?? 65_000;
    this.logger = config.logger ?? getLogger().child({ component: "gemini-service" });
  }

  public async generateStructured<T>(
    request: StructuredGenerationRequest<T>,
  ): Promise<StructuredGenerationResponse<T>> {
    const model = request.model ?? this.defaultModel;
    const operationName = request.operationName ?? "gemini-generate-structured";

    return withRetry(
      async () => {
        let rawText: string | undefined;
        try {
          const response = await this.ai.models.generateContent({
            model,
            contents: request.prompt,
            config: {
              ...(request.systemInstruction
                ? { systemInstruction: request.systemInstruction }
                : {}),
              temperature: request.temperature ?? 0.2,
              responseMimeType: "application/json",
              ...(request.responseSchema ? { responseSchema: request.responseSchema } : {}),
            },
          });

          rawText = response.text;
        } catch (error) {
          throw normalizeError(error, { provider: "gemini", model, operationName });
        }

        if (!rawText || rawText.trim().length === 0) {
          throw new ExternalApiError("Gemini returned empty text for structured output", {
            provider: "gemini",
            isRetryable: true,
            context: { model, operationName },
          });
        }

        const parsedJson = parseJsonSafely(rawText);
        const validated = request.zodSchema.safeParse(parsedJson);
        if (!validated.success) {
          throw new ValidationError(
            `Gemini response failed Zod schema validation for ${operationName}`,
            validated.error.issues,
            { model, operationName },
            validated.error,
          );
        }

        return {
          data: validated.data,
          model,
          rawText,
        };
      },
      {
        maxAttempts: this.maxRetries,
        initialDelayMs: this.initialRetryDelayMs,
        maxDelayMs: this.maxRetryDelayMs,
        operationName,
        logger: this.logger,
      },
    );
  }
}
