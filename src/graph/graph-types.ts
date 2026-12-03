import type { Logger } from "pino";
import type { SalesInsightProvider } from "../agents/sales/sales-agent.js";
import type { ImageGenerationReport } from "../agents/image/image-agent.js";
import type { DataQualityReport } from "../data/data-inspector.js";
import type { CleaningPipelineReport } from "../data/data-validator.js";
import type { CompetitorResearchReport } from "../models/competitor.schema.js";
import type { ProductContentBatchResult } from "../models/product.schema.js";
import type { BusinessInsightsReport, SalesSummaryReport } from "../models/sales-report.schema.js";
import type { IGeminiService } from "../services/gemini.service.js";
import type { IImageGenerationService } from "../services/image.service.js";
import type { ISearchService } from "../services/search.service.js";

export type GraphNodeName =
  | "loadWorkbook"
  | "inspectData"
  | "cleanAndValidate"
  | "productContent"
  | "lifestyleImage"
  | "competitorResearch"
  | "salesAnalysis"
  | "validateOutputs"
  | "exportReports";

export type NodeExecutionStatus =
  | "PENDING"
  | "RUNNING"
  | "COMPLETED"
  | "PARTIAL"
  | "SKIPPED"
  | "FAILED";

export interface PipelineCliOptions {
  inputPath: string;
  outputDir: string;
  imagesDir: string;
  skipImages: boolean;
  imageLimit?: number;
  skipContent: boolean;
  skipCompetitors: boolean;
  competitorLimit?: number | "all";
  skipSales: boolean;
  concurrency: number;
}

export interface ExecutionErrorEntry {
  node: GraphNodeName;
  code: string;
  message: string;
  timestamp: string;
  recoverable: boolean;
}

export interface OutputValidationCheck {
  name: string;
  status: "PASSED" | "WARNING" | "FAILED";
  detail: string;
}

export interface OutputValidationSummary {
  isValid: boolean;
  passedCount: number;
  warningCount: number;
  failedCount: number;
  checks: OutputValidationCheck[];
}

export interface ExecutionSummaryReport {
  runId: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  inputFilePath: string;
  overallStatus: "COMPLETED" | "COMPLETED_WITH_WARNINGS" | "FAILED";
  options: PipelineCliOptions;
  nodeStatuses: Record<string, NodeExecutionStatus>;
  executionErrors: ExecutionErrorEntry[];
  outputValidation: OutputValidationSummary | null;
  deliverables: {
    dataQuality: Pick<DataQualityReport, "workbookName" | "worksheetNames"> | null;
    cleaning: {
      vendorValid: number;
      vendorInvalid: number;
      salesValid: number;
      salesInvalid: number;
    } | null;
    productContent: Pick<
      ProductContentBatchResult,
      "totalSkus" | "completedCount" | "insufficientDataCount" | "failedCount" | "validationPassedCount"
    > | null;
    lifestyleImages: ImageGenerationReport["summary"] | null;
    competitorResearch: CompetitorResearchReport["summary"] | null;
    salesAnalysis: {
      totalRecognizedSales: number;
      totalUnitsSold: number;
      distinctRecognizedOrderCount: number;
      insightCount: number;
      insightsGeneratedBy: BusinessInsightsReport["generatedBy"];
    } | null;
  };
  outputPaths: Record<string, string>;
}

export interface GraphDependencies {
  geminiService?: IGeminiService;
  imageService?: IImageGenerationService;
  searchService?: ISearchService;
  salesInsightProvider?: SalesInsightProvider;
  geminiApiKey?: string;
  geminiModel?: string;
  imageProvider?: "gemini" | "stability" | "openai" | "cloudflare";
  imageApiKey?: string;
  imageModel?: string;
  cloudflareAccountId?: string;
  searchProvider?: "serper" | "tavily" | "google_cse" | "gemini_search" | "none";
  searchApiKey?: string;
  googleCseId?: string;
  logger?: Logger;
}

export type CompiledPipelineSnapshot = {
  dataQualityReport: DataQualityReport | null;
  cleaningReport: CleaningPipelineReport | null;
  contentResult: ProductContentBatchResult | null;
  imageResult: ImageGenerationReport | null;
  competitorResult: CompetitorResearchReport | null;
  salesSummary: SalesSummaryReport | null;
  businessInsights: BusinessInsightsReport | null;
};
