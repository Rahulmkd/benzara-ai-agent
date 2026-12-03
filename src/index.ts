import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import dotenv from "dotenv";
import type { PipelineCliOptions } from "./graph/graph-types.js";
import { runPipelineWorkflow } from "./graph/workflow.js";
import { formatErrorForLog, normalizeError } from "./utils/errors.js";
import { initLogger } from "./utils/logger.js";

function parsePositiveInt(raw: string | undefined, flagName: string): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid value for ${flagName}: "${raw}". Expected a positive integer.`);
  }
  return parsed;
}

function parseCompetitorLimit(raw: string | undefined): number | "all" | undefined {
  if (raw === undefined) return 5;
  if (raw.trim().toLowerCase() === "all") return "all";
  return parsePositiveInt(raw, "--competitor-limit");
}

export function parseCliArguments(argv: string[]): {
  help: boolean;
  options: PipelineCliOptions;
} {
  const { values } = parseArgs({
    args: argv,
    options: {
      input: { type: "string", short: "i", default: path.join("data", "input", "test data.xlsx") },
      output: { type: "string", short: "o", default: "output" },
      images: { type: "string", default: "images" },
      "skip-images": { type: "boolean", default: false },
      "image-limit": { type: "string" },
      "skip-content": { type: "boolean", default: false },
      "skip-competitors": { type: "boolean", default: false },
      "competitor-limit": { type: "string" },
      "skip-sales": { type: "boolean", default: false },
      concurrency: { type: "string", default: "2" },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  const options: PipelineCliOptions = {
    inputPath: values.input ?? path.join("data", "input", "test data.xlsx"),
    outputDir: values.output ?? "output",
    imagesDir: values.images ?? "images",
    skipImages: Boolean(values["skip-images"]),
    imageLimit: parsePositiveInt(values["image-limit"], "--image-limit"),
    skipContent: Boolean(values["skip-content"]),
    skipCompetitors: Boolean(values["skip-competitors"]),
    competitorLimit: parseCompetitorLimit(values["competitor-limit"]),
    skipSales: Boolean(values["skip-sales"]),
    concurrency: parsePositiveInt(values.concurrency, "--concurrency") ?? 2,
  };

  return { help: Boolean(values.help), options };
}

function printUsage(): void {
  console.log(`
Benzara AI Agent — End-to-End LangGraph Pipeline

Usage:
  npm run dev -- [options]

Options:
  -i, --input <path>             Input Excel workbook path (default: data/input/test data.xlsx)
  -o, --output <dir>             Output directory (default: output)
      --images <dir>             Generated lifestyle images directory (default: images)
      --skip-images              Skip the lifestyle image generation node
      --image-limit <n>          Limit number of SKUs for image generation
      --skip-content             Skip the product content generation node
      --skip-competitors         Skip the competitor research node
      --competitor-limit <n|all> Limit SKUs for competitor research (default: 5)
      --skip-sales               Skip the sales analysis node
      --concurrency <n>          Worker concurrency for content generation (default: 2)
  -h, --help                     Show this help message
`);
}

async function main(): Promise<void> {
  dotenv.config({ quiet: true });

  const { help, options } = parseCliArguments(process.argv.slice(2));
  if (help) {
    printUsage();
    return;
  }

  const nodeEnv =
    (process.env.NODE_ENV as "development" | "production" | "test" | undefined) ?? "development";
  const logger = initLogger({
    nodeEnv,
    pretty: false,
    logFilePath: path.resolve("logs", "agent.log"),
  });

  const imageProvider =
    (process.env.IMAGE_PROVIDER?.trim() as
      | "gemini"
      | "stability"
      | "openai"
      | "cloudflare"
      | undefined) ?? "gemini";
  const searchProvider =
    (process.env.SEARCH_PROVIDER?.trim() as
      | "serper"
      | "tavily"
      | "google_cse"
      | "gemini_search"
      | "none"
      | undefined) ?? "serper";

  logger.info(
    {
      inputPath: options.inputPath,
      outputDir: options.outputDir,
      skipImages: options.skipImages,
      imageLimit: options.imageLimit ?? "all",
      competitorLimit: options.competitorLimit ?? 5,
    },
    "Launching Benzara AI Agent LangGraph workflow",
  );

  const finalState = await runPipelineWorkflow(options, {
    geminiApiKey: process.env.GEMINI_API_KEY?.trim(),
    geminiModel: process.env.GEMINI_MODEL?.trim() || "gemini-3.5-flash-lite",
    imageProvider,
    imageApiKey: process.env.IMAGE_API_KEY?.trim(),
    imageModel: process.env.IMAGE_MODEL?.trim(),
    cloudflareAccountId: process.env.CLOUDFLARE_ACCOUNT_ID?.trim(),
    searchProvider,
    searchApiKey: process.env.SEARCH_API_KEY?.trim(),
    googleCseId: process.env.GOOGLE_CSE_ID?.trim(),
    logger,
  });

  if (finalState.processingStatus === "FAILED") {
    process.exitCode = 1;
  }
}

const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]!) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  main().catch((error: unknown) => {
    const normalized = normalizeError(error, { stage: "cli" });
    console.error(JSON.stringify(formatErrorForLog(normalized), null, 2));
    process.exitCode = 1;
  });
}
