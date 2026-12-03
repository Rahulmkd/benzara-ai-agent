import dotenv from "dotenv";
import { z } from "zod";
import { EnvValidationError } from "../utils/errors.js";

const emptyStringToUndefined = (value: unknown): unknown => {
  if (typeof value === "string" && value.trim() === "") {
    return undefined;
  }
  return value;
};

const optionalNonEmptyString = z.preprocess(
  emptyStringToUndefined,
  z.string().trim().min(1).optional(),
);

export const EnvSchema = z
  .object({
    NODE_ENV: z.preprocess(
      emptyStringToUndefined,
      z.enum(["development", "production", "test"]).default("development"),
    ),
    LOG_LEVEL: z.preprocess(
      emptyStringToUndefined,
      z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).optional(),
    ),
    GEMINI_API_KEY: z.preprocess(
      emptyStringToUndefined,
      z.string({ error: "GEMINI_API_KEY is required" }).trim().min(1, "GEMINI_API_KEY cannot be empty"),
    ),
    GEMINI_MODEL: z.preprocess(
      emptyStringToUndefined,
      z.string().trim().min(1).default("gemini-3.5-flash-lite"),
    ),
    IMAGE_PROVIDER: z.preprocess(
      emptyStringToUndefined,
      z.enum(["gemini", "openai", "stability", "cloudflare"]).default("gemini"),
    ),
    IMAGE_API_KEY: optionalNonEmptyString,
    CLOUDFLARE_ACCOUNT_ID: optionalNonEmptyString,
    SEARCH_PROVIDER: z.preprocess(
      emptyStringToUndefined,
      z.enum(["serper", "tavily", "google_cse", "gemini_search", "none"]).default("serper"),
    ),
    SEARCH_API_KEY: optionalNonEmptyString,
    GOOGLE_CSE_ID: optionalNonEmptyString,
  })
  .superRefine((env, ctx) => {
    if (env.IMAGE_PROVIDER !== "gemini" && !env.IMAGE_API_KEY) {
      ctx.addIssue({
        code: "custom",
        path: ["IMAGE_API_KEY"],
        message: `IMAGE_API_KEY is required when IMAGE_PROVIDER is set to "${env.IMAGE_PROVIDER}"`,
      });
    }

    if (env.IMAGE_PROVIDER === "cloudflare" && !env.CLOUDFLARE_ACCOUNT_ID) {
      ctx.addIssue({
        code: "custom",
        path: ["CLOUDFLARE_ACCOUNT_ID"],
        message: 'CLOUDFLARE_ACCOUNT_ID is required when IMAGE_PROVIDER is set to "cloudflare"',
      });
    }

    if (env.SEARCH_PROVIDER !== "none" && !env.SEARCH_API_KEY) {
      ctx.addIssue({
        code: "custom",
        path: ["SEARCH_API_KEY"],
        message: `SEARCH_API_KEY is required when SEARCH_PROVIDER is set to "${env.SEARCH_PROVIDER}"`,
      });
    }

    if (env.SEARCH_PROVIDER === "google_cse" && !env.GOOGLE_CSE_ID) {
      ctx.addIssue({
        code: "custom",
        path: ["GOOGLE_CSE_ID"],
        message: 'GOOGLE_CSE_ID is required when SEARCH_PROVIDER is set to "google_cse"',
      });
    }
  });

export type AppEnv = z.infer<typeof EnvSchema>;

let cachedEnv: AppEnv | undefined;

/**
 * Validates a raw environment variable record against EnvSchema.
 * Throws EnvValidationError with field-level details if invalid.
 */
export function parseEnv(rawEnv: Record<string, string | undefined>): AppEnv {
  const result = EnvSchema.safeParse(rawEnv);
  if (!result.success) {
    const fieldErrors: Record<string, string[]> = {};
    for (const issue of result.error.issues) {
      const key = issue.path.length > 0 ? issue.path.join(".") : "_root";
      if (!fieldErrors[key]) {
        fieldErrors[key] = [];
      }
      fieldErrors[key].push(issue.message);
    }

    const summary = Object.entries(fieldErrors)
      .map(([field, messages]) => `${field}: ${messages.join("; ")}`)
      .join(" | ");

    throw new EnvValidationError(
      `Invalid environment configuration: ${summary}`,
      fieldErrors,
      result.error,
    );
  }

  return result.data;
}

/**
 * Loads variables from .env (if present) and validates process.env.
 */
export function loadEnv(options: { forceReload?: boolean; envFilePath?: string } = {}): AppEnv {
  if (cachedEnv && !options.forceReload) {
    return cachedEnv;
  }

  dotenv.config({
    path: options.envFilePath,
    quiet: true,
  });

  cachedEnv = parseEnv(process.env);
  return cachedEnv;
}

/**
 * Clears the cached environment configuration (primarily useful for testing).
 */
export function resetEnvCache(): void {
  cachedEnv = undefined;
}

const GeminiEnvSchema = z.object({
  NODE_ENV: z.preprocess(
    emptyStringToUndefined,
    z.enum(["development", "production", "test"]).default("development"),
  ),
  LOG_LEVEL: z.preprocess(
    emptyStringToUndefined,
    z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).optional(),
  ),
  GEMINI_API_KEY: z.preprocess(
    emptyStringToUndefined,
    z.string({ error: "GEMINI_API_KEY is required" }).trim().min(1, "GEMINI_API_KEY cannot be empty"),
  ),
  GEMINI_MODEL: z.preprocess(
    emptyStringToUndefined,
    z.string().trim().min(1).default("gemini-3.5-flash-lite"),
  ),
});

/**
 * Loads and validates only Gemini + runtime logging environment variables
 * for stages that do not require image or search provider credentials.
 */
export function loadGeminiEnv(envFilePath?: string): z.infer<typeof GeminiEnvSchema> {
  dotenv.config({ path: envFilePath, quiet: true });
  const result = GeminiEnvSchema.safeParse(process.env);
  if (!result.success) {
    const fieldErrors: Record<string, string[]> = {};
    for (const issue of result.error.issues) {
      const key = issue.path.length > 0 ? issue.path.join(".") : "_root";
      if (!fieldErrors[key]) fieldErrors[key] = [];
      fieldErrors[key].push(issue.message);
    }
    throw new EnvValidationError(
      "Invalid Gemini environment configuration",
      fieldErrors,
      result.error,
    );
  }
  return result.data;
}
