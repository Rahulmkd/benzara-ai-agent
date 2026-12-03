import { Annotation } from "@langchain/langgraph";
import type { ImageGenerationReport } from "../agents/image/image-agent.js";
import type { DataQualityReport } from "../data/data-inspector.js";
import type { CleaningPipelineReport } from "../data/data-validator.js";
import type { WorkbookData } from "../data/excel-reader.js";
import type { CompetitorResearchReport } from "../models/competitor.schema.js";
import type { ProductContentBatchResult } from "../models/product.schema.js";
import type { BusinessInsightsReport, SalesSummaryReport } from "../models/sales-report.schema.js";
import type { CleanedSalesRecord } from "../models/sales.schema.js";
import type { CleanedVendorProduct } from "../models/vendor.schema.js";
import type {
  ExecutionErrorEntry,
  ExecutionSummaryReport,
  NodeExecutionStatus,
  OutputValidationSummary,
  PipelineCliOptions,
} from "./graph-types.js";

/**
 * LangGraph.js typed shared state definition using Annotation.Root.
 * Merge/concat reducers on `executionErrors`, `nodeStatuses`, and `outputPaths`
 * allow parallel vendor and sales branches to report results without overwriting each other.
 */
export const PipelineStateAnnotation = Annotation.Root({
  runId: Annotation<string>,
  startedAt: Annotation<string>,
  options: Annotation<PipelineCliOptions>,
  workbook: Annotation<WorkbookData | null>({
    reducer: (_left, right) => right,
    default: () => null,
  }),
  dataQualityReport: Annotation<DataQualityReport | null>({
    reducer: (_left, right) => right,
    default: () => null,
  }),
  cleaningReport: Annotation<CleaningPipelineReport | null>({
    reducer: (_left, right) => right,
    default: () => null,
  }),
  vendorRecords: Annotation<CleanedVendorProduct[]>({
    reducer: (_left, right) => right,
    default: () => [],
  }),
  salesRecords: Annotation<CleanedSalesRecord[]>({
    reducer: (_left, right) => right,
    default: () => [],
  }),
  contentResult: Annotation<ProductContentBatchResult | null>({
    reducer: (_left, right) => right,
    default: () => null,
  }),
  imageResult: Annotation<ImageGenerationReport | null>({
    reducer: (_left, right) => right,
    default: () => null,
  }),
  competitorResult: Annotation<CompetitorResearchReport | null>({
    reducer: (_left, right) => right,
    default: () => null,
  }),
  salesSummary: Annotation<SalesSummaryReport | null>({
    reducer: (_left, right) => right,
    default: () => null,
  }),
  businessInsights: Annotation<BusinessInsightsReport | null>({
    reducer: (_left, right) => right,
    default: () => null,
  }),
  outputValidation: Annotation<OutputValidationSummary | null>({
    reducer: (_left, right) => right,
    default: () => null,
  }),
  executionSummary: Annotation<ExecutionSummaryReport | null>({
    reducer: (_left, right) => right,
    default: () => null,
  }),
  executionErrors: Annotation<ExecutionErrorEntry[]>({
    reducer: (left, right) => [...left, ...right],
    default: () => [],
  }),
  nodeStatuses: Annotation<Record<string, NodeExecutionStatus>>({
    reducer: (left, right) => ({ ...left, ...right }),
    default: () => ({}),
  }),
  outputPaths: Annotation<Record<string, string>>({
    reducer: (left, right) => ({ ...left, ...right }),
    default: () => ({}),
  }),
  processingStatus: Annotation<NodeExecutionStatus>({
    reducer: (_left, right) => right,
    default: () => "RUNNING",
  }),
});

export type PipelineState = typeof PipelineStateAnnotation.State;
export type PipelineStateUpdate = typeof PipelineStateAnnotation.Update;
