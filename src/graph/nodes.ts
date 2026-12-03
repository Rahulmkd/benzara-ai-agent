import fs from "node:fs/promises";
import path from "node:path";
import type { Logger } from "pino";
import { CompetitorAgent } from "../agents/competitor/competitor-agent.js";
import { ContentAgent } from "../agents/content/content-agent.js";
import { ImageAgent } from "../agents/image/image-agent.js";
import { SalesAgent } from "../agents/sales/sales-agent.js";
import { generateDataQualityReport } from "../data/data-inspector.js";
import { runDataCleaningPipeline } from "../data/data-validator.js";
import { readExcelWorkbook } from "../data/excel-reader.js";
import type { SearchProviderName } from "../models/competitor.schema.js";
import { createImageGenerationService } from "../services/image.service.js";
import { createSearchService } from "../services/search.service.js";
import { AppError, ErrorCode, normalizeError } from "../utils/errors.js";
import { ensureDir, writeJsonFile } from "../utils/file-utils.js";
import { getLogger } from "../utils/logger.js";
import type {
  ExecutionErrorEntry,
  ExecutionSummaryReport,
  GraphDependencies,
  GraphNodeName,
  NodeExecutionStatus,
  OutputValidationCheck,
} from "./graph-types.js";
import type { PipelineState, PipelineStateUpdate } from "./state.js";

function buildErrorEntry(
  node: GraphNodeName,
  error: unknown,
  recoverable: boolean,
): ExecutionErrorEntry {
  const normalized = normalizeError(error, { node });
  return {
    node,
    code: normalized.code,
    message: normalized.message,
    timestamp: new Date().toISOString(),
    recoverable,
  };
}

function buildExecutionMarkdown(summary: ExecutionSummaryReport): string {
  const lines: string[] = [
    "# Benzara AI Agent — Pipeline Execution Report",
    "",
    `- **Run ID**: \`${summary.runId}\``,
    `- **Input Workbook**: \`${summary.inputFilePath}\``,
    `- **Overall Status**: **${summary.overallStatus}**`,
    `- **Started At**: ${summary.startedAt}`,
    `- **Completed At**: ${summary.completedAt}`,
    `- **Duration**: ${(summary.durationMs / 1000).toFixed(2)}s`,
    "",
    "## Stage Statuses",
    "",
    "| Node | Status |",
    "| --- | --- |",
    ...Object.entries(summary.nodeStatuses).map(([node, status]) => `| \`${node}\` | ${status} |`),
    "",
    "## Deliverable Metrics",
    "",
  ];

  if (summary.deliverables.cleaning) {
    const c = summary.deliverables.cleaning;
    lines.push(
      `- **Data Cleaning**: Vendor ${c.vendorValid} valid (${c.vendorInvalid} invalid); Sales ${c.salesValid} valid (${c.salesInvalid} invalid).`,
    );
  }
  if (summary.deliverables.productContent) {
    const pc = summary.deliverables.productContent;
    lines.push(
      `- **Product Content**: ${pc.completedCount}/${pc.totalSkus} completed, ${pc.insufficientDataCount} insufficient data, ${pc.failedCount} failed, ${pc.validationPassedCount} grounding-passed.`,
    );
  }
  if (summary.deliverables.lifestyleImages) {
    const img = summary.deliverables.lifestyleImages;
    lines.push(
      `- **Lifestyle Images**: ${img.generatedCount} generated, ${img.skippedExistingCount} skipped existing, ${img.unavailableCount} unavailable, ${img.failedCount} failed (out of ${img.selectedSkus} selected).`,
    );
  }
  if (summary.deliverables.competitorResearch) {
    const comp = summary.deliverables.competitorResearch;
    lines.push(
      `- **Competitor Research**: ${comp.skusWithVerifiedCompetitors}/${comp.skusResearched} verified SKUs (${comp.totalComparisonRows} comparison rows), ${comp.failedSkus} failed.`,
    );
  }
  if (summary.deliverables.salesAnalysis) {
    const sa = summary.deliverables.salesAnalysis;
    lines.push(
      `- **Sales Analysis**: $${sa.totalRecognizedSales.toLocaleString("en-US", { minimumFractionDigits: 2 })} recognized sales, ${sa.totalUnitsSold.toLocaleString("en-US")} units sold, ${sa.distinctRecognizedOrderCount.toLocaleString("en-US")} distinct orders, ${sa.insightCount} insights (${sa.insightsGeneratedBy}).`,
    );
  }

  if (summary.outputValidation) {
    lines.push("", "## Output Validation", "");
    for (const chk of summary.outputValidation.checks) {
      lines.push(`- **${chk.status}** \`${chk.name}\`: ${chk.detail}`);
    }
  }

  if (summary.executionErrors.length > 0) {
    lines.push("", "## Execution Errors & Warnings", "");
    for (const err of summary.executionErrors) {
      lines.push(
        `- **${err.node}** (\`${err.code}\`, recoverable=${err.recoverable}): ${err.message}`,
      );
    }
  }

  lines.push("", "## Output Artifacts", "");
  for (const [key, filePath] of Object.entries(summary.outputPaths)) {
    lines.push(`- **${key}**: \`${filePath}\``);
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Creates all independent LangGraph node functions wired with injected dependencies.
 */
export function createPipelineNodes(deps: GraphDependencies = {}) {
  const baseLogger: Logger = deps.logger ?? getLogger().child({ component: "langgraph-workflow" });

  const loadWorkbook = async (state: PipelineState): Promise<PipelineStateUpdate> => {
    const logger = baseLogger.child({ node: "loadWorkbook" });
    logger.info({ inputPath: state.options.inputPath }, "Loading Excel workbook");
    try {
      const workbook = await readExcelWorkbook(state.options.inputPath, {
        requiredSheets: ["vendor data", "sales data"],
        logger,
      });
      return {
        workbook,
        nodeStatuses: {
          loadWorkbook: "COMPLETED",
          ...(state.options.skipImages ? { lifestyleImage: "SKIPPED" } : {}),
        },
      };
    } catch (error) {
      logger.error({ error }, "Failed to load Excel workbook");
      return {
        workbook: null,
        processingStatus: "FAILED",
        nodeStatuses: { loadWorkbook: "FAILED" },
        executionErrors: [buildErrorEntry("loadWorkbook", error, false)],
      };
    }
  };

  const inspectData = async (state: PipelineState): Promise<PipelineStateUpdate> => {
    const logger = baseLogger.child({ node: "inspectData" });
    if (!state.workbook) {
      return {
        nodeStatuses: { inspectData: "SKIPPED" },
      };
    }
    try {
      const reportPath = path.join(state.options.outputDir, "data_quality_report.json");
      const { report, outputPath } = await generateDataQualityReport(state.workbook, reportPath, {
        logger,
      });
      return {
        dataQualityReport: report,
        nodeStatuses: { inspectData: "COMPLETED" },
        outputPaths: { dataQualityReport: outputPath },
      };
    } catch (error) {
      logger.error({ error }, "Data inspection failed");
      return {
        nodeStatuses: { inspectData: "FAILED" },
        executionErrors: [buildErrorEntry("inspectData", error, true)],
      };
    }
  };

  const cleanAndValidate = async (state: PipelineState): Promise<PipelineStateUpdate> => {
    const logger = baseLogger.child({ node: "cleanAndValidate" });
    if (!state.workbook) {
      return {
        nodeStatuses: { cleanAndValidate: "SKIPPED" },
      };
    }
    try {
      const cleaned = await runDataCleaningPipeline(state.workbook, {
        outputDir: state.options.outputDir,
        writeOutputs: true,
        logger,
      });

      const paths: Record<string, string> = {};
      if (cleaned.outputPaths) {
        paths.vendorCleaned = cleaned.outputPaths.vendorCleanedPath;
        paths.salesCleaned = cleaned.outputPaths.salesCleanedPath;
        paths.cleaningReport = cleaned.outputPaths.cleaningReportPath;
      }

      return {
        vendorRecords: cleaned.vendor.validRecords,
        salesRecords: cleaned.sales.validRecords,
        cleaningReport: cleaned.report,
        nodeStatuses: { cleanAndValidate: "COMPLETED" },
        outputPaths: paths,
      };
    } catch (error) {
      logger.error({ error }, "Cleaning & validation failed");
      return {
        processingStatus: "FAILED",
        nodeStatuses: { cleanAndValidate: "FAILED" },
        executionErrors: [buildErrorEntry("cleanAndValidate", error, false)],
      };
    }
  };

  const productContent = async (state: PipelineState): Promise<PipelineStateUpdate> => {
    const logger = baseLogger.child({ node: "productContent" });
    if (state.options.skipContent || state.vendorRecords.length === 0) {
      return { nodeStatuses: { productContent: "SKIPPED" } };
    }

    try {
      const agent = new ContentAgent({
        geminiService: deps.geminiService,
        geminiApiKey: deps.geminiApiKey,
        geminiModel: deps.geminiModel,
        concurrency: state.options.concurrency,
        logger,
      });

      const res = await agent.run(state.vendorRecords, {
        outputDir: state.options.outputDir,
        writeOutputs: true,
        concurrency: state.options.concurrency,
      });

      const status: NodeExecutionStatus =
        res.batch.failedCount === res.batch.totalSkus
          ? "FAILED"
          : res.batch.failedCount > 0 || res.batch.insufficientDataCount > 0
            ? "PARTIAL"
            : "COMPLETED";

      const paths: Record<string, string> = {};
      if (res.outputPaths) {
        paths.productContentExcel = res.outputPaths.excelPath;
        paths.productContentJson = res.outputPaths.jsonPath;
      }

      const errors: ExecutionErrorEntry[] = [];
      if (res.batch.failedCount > 0) {
        errors.push({
          node: "productContent",
          code: ErrorCode.EXTERNAL_API_ERROR,
          message: `${res.batch.failedCount} of ${res.batch.totalSkus} SKU(s) failed content generation`,
          timestamp: new Date().toISOString(),
          recoverable: true,
        });
      }

      return {
        contentResult: res.batch,
        nodeStatuses: { productContent: status },
        outputPaths: paths,
        executionErrors: errors,
      };
    } catch (error) {
      logger.error({ error }, "Product Content node failed");
      return {
        nodeStatuses: { productContent: "FAILED" },
        executionErrors: [buildErrorEntry("productContent", error, true)],
      };
    }
  };

  const lifestyleImage = async (state: PipelineState): Promise<PipelineStateUpdate> => {
    const logger = baseLogger.child({ node: "lifestyleImage" });
    if (state.options.skipImages || state.vendorRecords.length === 0) {
      return { nodeStatuses: { lifestyleImage: "SKIPPED" } };
    }

    try {
      const provider = deps.imageProvider ?? "gemini";
      const apiKey =
        deps.imageApiKey?.trim() ||
        (provider === "gemini" ? deps.geminiApiKey?.trim() : "") ||
        "";

      const imageService =
        deps.imageService ??
        createImageGenerationService({
          provider,
          apiKey,
          model: deps.imageModel,
          cloudflareAccountId: deps.cloudflareAccountId,
          logger,
        });

      const agent = new ImageAgent({
        imageService,
        concurrency: 1,
        logger,
      });

      const res = await agent.run(state.vendorRecords, {
        subsetSize: state.options.imageLimit ?? "all",
        imagesDir: state.options.imagesDir,
        outputDir: state.options.outputDir,
        skipExisting: true,
        writeReport: true,
      });

      const sum = res.report.summary;
      const successes = sum.generatedCount + sum.skippedExistingCount;
      const failures = sum.unavailableCount + sum.failedCount;
      const status: NodeExecutionStatus =
        failures === 0
          ? "COMPLETED"
          : successes > 0
            ? "PARTIAL"
            : "FAILED";

      const errors: ExecutionErrorEntry[] = [];
      if (failures > 0) {
        errors.push({
          node: "lifestyleImage",
          code: ErrorCode.EXTERNAL_API_ERROR,
          message: `Image generation had ${sum.unavailableCount} unavailable and ${sum.failedCount} failed SKU(s) (${successes} succeeded/existing).`,
          timestamp: new Date().toISOString(),
          recoverable: true,
        });
      }

      return {
        imageResult: res.report,
        nodeStatuses: { lifestyleImage: status },
        outputPaths: res.reportPath ? { imageGenerationReport: res.reportPath } : {},
        executionErrors: errors,
      };
    } catch (error) {
      logger.error({ error }, "Lifestyle Image node failed (pipeline continues)");
      return {
        nodeStatuses: { lifestyleImage: "FAILED" },
        executionErrors: [buildErrorEntry("lifestyleImage", error, true)],
      };
    }
  };

  const competitorResearch = async (state: PipelineState): Promise<PipelineStateUpdate> => {
    const logger = baseLogger.child({ node: "competitorResearch" });
    if (state.options.skipCompetitors || state.vendorRecords.length === 0) {
      return { nodeStatuses: { competitorResearch: "SKIPPED" } };
    }

    try {
      let searchService = deps.searchService;
      if (!searchService) {
        const provider = deps.searchProvider ?? "serper";
        if (provider === "none") {
          return { nodeStatuses: { competitorResearch: "SKIPPED" } };
        }
        const key =
          provider === "gemini_search"
            ? deps.geminiApiKey?.trim() ?? ""
            : deps.searchApiKey?.trim() ?? "";
        if (!key) {
          throw new AppError(
            `Competitor research skipped/failed: SEARCH_API_KEY not configured for provider "${provider}"`,
            { code: ErrorCode.CONFIGURATION_ERROR, isRetryable: false },
          );
        }
        searchService = createSearchService({
          provider: provider as SearchProviderName,
          apiKey: key,
          googleCseId: deps.googleCseId,
          geminiModel: deps.geminiModel,
          logger,
        });
      }

      const agent = new CompetitorAgent({
        searchService,
        geminiService: deps.geminiService,
        geminiApiKey: deps.geminiApiKey,
        geminiModel: deps.geminiModel,
        concurrency: 1,
        maxComparisonsPerSku: 3,
        logger,
      });

      const res = await agent.run(state.vendorRecords, {
        subsetSize: state.options.competitorLimit ?? 5,
        salesRecords: state.salesRecords,
        outputDir: state.options.outputDir,
        writeOutputs: true,
      });

      const sum = res.report.summary;
      const status: NodeExecutionStatus =
        sum.failedSkus === 0
          ? "COMPLETED"
          : sum.skusWithVerifiedCompetitors > 0 || sum.skusWithNoPriceOrPartial > 0
            ? "PARTIAL"
            : "FAILED";

      const paths: Record<string, string> = {};
      if (res.outputPaths) {
        paths.competitorExcel = res.outputPaths.excelPath;
        paths.competitorJson = res.outputPaths.jsonPath;
      }

      const errors: ExecutionErrorEntry[] = [];
      if (sum.failedSkus > 0) {
        errors.push({
          node: "competitorResearch",
          code: ErrorCode.EXTERNAL_API_ERROR,
          message: `${sum.failedSkus} of ${sum.skusResearched} SKU(s) failed competitor lookup`,
          timestamp: new Date().toISOString(),
          recoverable: true,
        });
      }

      return {
        competitorResult: res.report,
        nodeStatuses: { competitorResearch: status },
        outputPaths: paths,
        executionErrors: errors,
      };
    } catch (error) {
      logger.error({ error }, "Competitor Research node failed (pipeline continues)");
      return {
        nodeStatuses: { competitorResearch: "FAILED" },
        executionErrors: [buildErrorEntry("competitorResearch", error, true)],
      };
    }
  };

  const salesAnalysis = async (state: PipelineState): Promise<PipelineStateUpdate> => {
    const logger = baseLogger.child({ node: "salesAnalysis" });
    if (state.options.skipSales || state.salesRecords.length === 0) {
      return { nodeStatuses: { salesAnalysis: "SKIPPED" } };
    }

    try {
      const agent = new SalesAgent({
        insightProvider: deps.salesInsightProvider,
        geminiApiKey: deps.geminiApiKey,
        geminiModel: deps.geminiModel,
        logger,
      });

      const res = await agent.run(state.salesRecords, {
        outputDir: state.options.outputDir,
        writeOutputs: true,
      });

      const paths: Record<string, string> = {};
      if (res.outputPaths) {
        paths.salesAnalysisExcel = res.outputPaths.excelPath;
        paths.salesSummaryJson = res.outputPaths.summaryJsonPath;
        paths.businessInsightsJson = res.outputPaths.insightsJsonPath;
      }

      return {
        salesSummary: res.summary,
        businessInsights: res.insights,
        nodeStatuses: { salesAnalysis: "COMPLETED" },
        outputPaths: paths,
      };
    } catch (error) {
      logger.error({ error }, "Sales Analysis node failed");
      return {
        nodeStatuses: { salesAnalysis: "FAILED" },
        executionErrors: [buildErrorEntry("salesAnalysis", error, true)],
      };
    }
  };

  const validateOutputs = async (state: PipelineState): Promise<PipelineStateUpdate> => {
    const logger = baseLogger.child({ node: "validateOutputs" });
    const checks: OutputValidationCheck[] = [];

    checks.push({
      name: "cleaned_data_presence",
      status: state.vendorRecords.length > 0 && state.salesRecords.length > 0 ? "PASSED" : "FAILED",
      detail: `Vendor records: ${state.vendorRecords.length}; Sales records: ${state.salesRecords.length}`,
    });

    if (state.options.skipSales) {
      checks.push({ name: "sales_analysis", status: "WARNING", detail: "Skipped by CLI option" });
    } else if (state.salesSummary && state.businessInsights) {
      checks.push({
        name: "sales_analysis",
        status: "PASSED",
        detail: `Recognized sales $${state.salesSummary.overview.totalRecognizedSales.toFixed(2)}, ${state.businessInsights.insights.length} insights`,
      });
    } else {
      checks.push({ name: "sales_analysis", status: "FAILED", detail: "Sales analysis missing" });
    }

    if (state.options.skipContent) {
      checks.push({ name: "product_content", status: "WARNING", detail: "Skipped by CLI option" });
    } else if (state.contentResult) {
      checks.push({
        name: "product_content",
        status:
          state.contentResult.failedCount === 0 && state.contentResult.validationFailedCount === 0
            ? "PASSED"
            : state.contentResult.completedCount > 0
              ? "WARNING"
              : "FAILED",
        detail: `${state.contentResult.completedCount}/${state.contentResult.totalSkus} completed, ${state.contentResult.validationPassedCount} grounding-passed`,
      });
    } else {
      checks.push({ name: "product_content", status: "FAILED", detail: "Product content missing" });
    }

    if (state.options.skipImages) {
      checks.push({ name: "lifestyle_images", status: "WARNING", detail: "Skipped by --skip-images" });
    } else if (state.imageResult) {
      const ok = state.imageResult.summary.generatedCount + state.imageResult.summary.skippedExistingCount;
      checks.push({
        name: "lifestyle_images",
        status:
          ok === state.imageResult.summary.selectedSkus
            ? "PASSED"
            : ok > 0
              ? "WARNING"
              : "FAILED",
        detail: `${ok}/${state.imageResult.summary.selectedSkus} images available; ${state.imageResult.summary.unavailableCount} unavailable, ${state.imageResult.summary.failedCount} failed`,
      });
    } else {
      checks.push({ name: "lifestyle_images", status: "FAILED", detail: "Image generation did not produce report" });
    }

    if (state.options.skipCompetitors) {
      checks.push({ name: "competitor_research", status: "WARNING", detail: "Skipped by CLI option" });
    } else if (state.competitorResult) {
      const s = state.competitorResult.summary;
      checks.push({
        name: "competitor_research",
        status: s.failedSkus === 0 ? "PASSED" : s.skusWithVerifiedCompetitors > 0 ? "WARNING" : "FAILED",
        detail: `${s.skusWithVerifiedCompetitors}/${s.skusResearched} verified competitor matches`,
      });
    } else {
      checks.push({ name: "competitor_research", status: "FAILED", detail: "Competitor research missing" });
    }

    // Verify all recorded outputPaths exist on disk
    const missingFiles: string[] = [];
    for (const [, p] of Object.entries(state.outputPaths)) {
      try {
        await fs.stat(p);
      } catch {
        missingFiles.push(p);
      }
    }
    checks.push({
      name: "output_files_on_disk",
      status: missingFiles.length === 0 ? "PASSED" : "FAILED",
      detail:
        missingFiles.length === 0
          ? `All ${Object.keys(state.outputPaths).length} artifact file(s) verified on disk`
          : `Missing file(s): ${missingFiles.join(", ")}`,
    });

    const passedCount = checks.filter((c) => c.status === "PASSED").length;
    const warningCount = checks.filter((c) => c.status === "WARNING").length;
    const failedCount = checks.filter((c) => c.status === "FAILED").length;
    const isValid =
      state.vendorRecords.length > 0 &&
      state.salesRecords.length > 0 &&
      missingFiles.length === 0 &&
      (!state.options.skipSales ? state.salesSummary !== null : true);

    logger.info({ passedCount, warningCount, failedCount, isValid }, "Output validation complete");

    return {
      outputValidation: {
        isValid,
        passedCount,
        warningCount,
        failedCount,
        checks,
      },
      nodeStatuses: { validateOutputs: isValid ? "COMPLETED" : "FAILED" },
    };
  };

  const exportReports = async (state: PipelineState): Promise<PipelineStateUpdate> => {
    const logger = baseLogger.child({ node: "exportReports" });
    const completedAt = new Date().toISOString();
    const durationMs = Math.max(0, Date.parse(completedAt) - Date.parse(state.startedAt));
    const outputDir = path.resolve(state.options.outputDir);
    await ensureDir(outputDir);

    const summaryJsonPath = path.join(outputDir, "pipeline_execution_summary.json");
    const finalReportJsonPath = path.join(outputDir, "final_report.json");
    const summaryMdPath = path.join(outputDir, "execution_report.md");

    const updatedStatuses: Record<string, NodeExecutionStatus> = {
      ...state.nodeStatuses,
      exportReports: "COMPLETED",
    };

    const allOutputPaths: Record<string, string> = {
      ...state.outputPaths,
      pipelineExecutionSummaryJson: summaryJsonPath,
      finalReportJson: finalReportJsonPath,
      executionReportMarkdown: summaryMdPath,
    };

    const fatalFailure =
      state.processingStatus === "FAILED" ||
      state.workbook === null ||
      (state.outputValidation !== null && !state.outputValidation.isValid);

    const hasWarningsOrPartialErrors =
      state.executionErrors.length > 0 ||
      Object.values(updatedStatuses).some((s) => s === "FAILED" || s === "PARTIAL");

    const overallStatus: ExecutionSummaryReport["overallStatus"] = fatalFailure
      ? "FAILED"
      : hasWarningsOrPartialErrors
        ? "COMPLETED_WITH_WARNINGS"
        : "COMPLETED";

    const executionSummary: ExecutionSummaryReport = {
      runId: state.runId,
      startedAt: state.startedAt,
      completedAt,
      durationMs,
      inputFilePath: state.options.inputPath,
      overallStatus,
      options: state.options,
      nodeStatuses: updatedStatuses,
      executionErrors: state.executionErrors,
      outputValidation: state.outputValidation,
      deliverables: {
        dataQuality: state.dataQualityReport
          ? {
              workbookName: state.dataQualityReport.workbookName,
              worksheetNames: state.dataQualityReport.worksheetNames,
            }
          : null,
        cleaning: state.cleaningReport
          ? {
              vendorValid: state.cleaningReport.vendor.summary.validCount,
              vendorInvalid: state.cleaningReport.vendor.summary.invalidCount,
              salesValid: state.cleaningReport.sales.summary.validCount,
              salesInvalid: state.cleaningReport.sales.summary.invalidCount,
            }
          : null,
        productContent: state.contentResult
          ? {
              totalSkus: state.contentResult.totalSkus,
              completedCount: state.contentResult.completedCount,
              insufficientDataCount: state.contentResult.insufficientDataCount,
              failedCount: state.contentResult.failedCount,
              validationPassedCount: state.contentResult.validationPassedCount,
            }
          : null,
        lifestyleImages: state.imageResult ? state.imageResult.summary : null,
        competitorResearch: state.competitorResult ? state.competitorResult.summary : null,
        salesAnalysis:
          state.salesSummary && state.businessInsights
            ? {
                totalRecognizedSales: state.salesSummary.overview.totalRecognizedSales,
                totalUnitsSold: state.salesSummary.overview.totalUnitsSold,
                distinctRecognizedOrderCount:
                  state.salesSummary.overview.distinctRecognizedOrderCount,
                insightCount: state.businessInsights.insights.length,
                insightsGeneratedBy: state.businessInsights.generatedBy,
              }
            : null,
      },
      outputPaths: allOutputPaths,
    };

    await writeJsonFile(summaryJsonPath, executionSummary);
    await writeJsonFile(finalReportJsonPath, executionSummary);
    await fs.writeFile(summaryMdPath, buildExecutionMarkdown(executionSummary), "utf8");

    logger.info(
      {
        overallStatus,
        durationMs,
        summaryJsonPath,
        finalReportJsonPath,
        summaryMdPath,
      },
      "Pipeline execution summary exported",
    );

    return {
      executionSummary,
      processingStatus: fatalFailure ? "FAILED" : "COMPLETED",
      nodeStatuses: { exportReports: "COMPLETED" },
      outputPaths: {
        pipelineExecutionSummaryJson: summaryJsonPath,
        finalReportJson: finalReportJsonPath,
        executionReportMarkdown: summaryMdPath,
      },
    };
  };

  return {
    loadWorkbook,
    inspectData,
    cleanAndValidate,
    productContent,
    lifestyleImage,
    competitorResearch,
    salesAnalysis,
    validateOutputs,
    exportReports,
  };
}
