import path from "node:path";
import { GoogleGenAI, Type, type Schema } from "@google/genai";
import ExcelJS from "exceljs";
import type { Logger } from "pino";
import { analyzeSalesData, type SalesAnalyticsOptions } from "../../analytics/sales-analytics.js";
import {
  type BusinessInsight,
  type BusinessInsightsReport,
  BusinessInsightsReportSchema,
  type SalesSummaryReport,
} from "../../models/sales-report.schema.js";
import type { CleanedSalesRecord } from "../../models/sales.schema.js";
import { ExternalApiError, PipelineError, normalizeError } from "../../utils/errors.js";
import { ensureDir, writeJsonFile } from "../../utils/file-utils.js";
import { getLogger } from "../../utils/logger.js";
import { withRetry } from "../../utils/retry.js";

export interface SalesInsightProvider {
  generateInsights(summary: SalesSummaryReport): Promise<BusinessInsightsReport>;
}

export interface SalesAgentConfig {
  insightProvider?: SalesInsightProvider;
  geminiApiKey?: string;
  geminiModel?: string;
  logger?: Logger;
}

export interface SalesAgentRunOptions {
  outputDir?: string;
  writeOutputs?: boolean;
  analyticsOptions?: SalesAnalyticsOptions;
}

export interface SalesAgentResult {
  summary: SalesSummaryReport;
  insights: BusinessInsightsReport;
  outputPaths?: {
    excelPath: string;
    summaryJsonPath: string;
    insightsJsonPath: string;
  };
}

const GEMINI_INSIGHTS_RESPONSE_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    insights: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING },
          category: {
            type: Type.STRING,
            enum: [
              "revenue_concentration",
              "high_volume_skus",
              "low_performing_products",
              "monthly_trends",
              "shipping_carriers",
              "vendor_performance",
            ],
          },
          title: { type: Type.STRING },
          summary: { type: Type.STRING },
          supportingMetrics: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                metricName: { type: Type.STRING },
                value: { type: Type.STRING },
              },
              required: ["metricName", "value"],
            },
          },
          recommendedAction: { type: Type.STRING },
        },
        required: ["id", "category", "title", "summary", "supportingMetrics", "recommendedAction"],
      },
    },
  },
  required: ["insights"],
};

interface GeminiInsightRaw {
  id: string;
  category: string;
  title: string;
  summary: string;
  supportingMetrics: Array<{ metricName: string; value: string }>;
  recommendedAction: string;
}

/**
 * Uses Google Gemini solely to interpret pre-calculated SalesSummaryReport metrics
 * into 3-5 structured executive business insights.
 */
export class GeminiSalesInsightProvider implements SalesInsightProvider {
  private readonly ai: GoogleGenAI;
  private readonly model: string;
  private readonly logger: Logger;

  constructor(apiKey: string, model = "gemini-3.5-flash-lite", logger?: Logger) {
    this.ai = new GoogleGenAI({ apiKey });
    this.model = model;
    this.logger = logger ?? getLogger().child({ component: "gemini-sales-insights" });
  }

  public async generateInsights(summary: SalesSummaryReport): Promise<BusinessInsightsReport> {
    const compactPayload = {
      periodCovered: summary.periodCovered,
      overview: summary.overview,
      topSkusByRevenue: summary.topSkusByRevenue.slice(0, 5),
      topSkusByUnitsSold: summary.topSkusByUnitsSold.slice(0, 5),
      lowestPerformingCount: summary.lowestPerformingSkus.length,
      nonMovingSkusCount: summary.nonMovingSkus.count,
      monthlyTrends: summary.monthlyTrends,
      orderStatusBreakdown: summary.orderStatusBreakdown,
      ojShippingSummary: summary.ojShippingSummary,
      shippingCarrierBreakdown: summary.shippingCarrierBreakdown,
      vendorPerformance: summary.vendorPerformance,
      topVendorTypes: summary.vendorTypePerformance.slice(0, 8),
      policiesAndDataQuality: {
        unmappedCarrierLineCount: summary.policiesAndDataQuality.unmappedCarrierLineCount,
        zeroAmountProcessedLineCount: summary.policiesAndDataQuality.zeroAmountProcessedLineCount,
      },
    };

    const prompt = [
      "You are a Senior E-Commerce Data Analyst.",
      "Using ONLY the pre-calculated JSON metrics below, generate exactly 5 evidence-based business insights.",
      "Rules:",
      "- Do NOT invent, estimate, or recalculate any numbers.",
      "- Every insight MUST cite exact supporting metrics from the supplied JSON.",
      "- Cover key areas such as top SKU/vendor concentration, monthly trends (note any partial month like Sep 1 only), shipping carrier gaps (e.g. Unmapped carriers), and non-moving/low-performing SKUs or cancellations.",
      "- Keep each summary concise, executive-ready, and actionable.",
      "",
      JSON.stringify(compactPayload),
    ].join("\n");

    const parsedJson = await withRetry(
      async () => {
        try {
          const response = await this.ai.models.generateContent({
            model: this.model,
            contents: prompt,
            config: {
              temperature: 0.2,
              responseMimeType: "application/json",
              responseSchema: GEMINI_INSIGHTS_RESPONSE_SCHEMA,
            },
          });

          const text = response.text;
          if (!text) {
            throw new ExternalApiError("Gemini returned empty response for sales insights", {
              provider: "gemini",
              isRetryable: true,
            });
          }

          return JSON.parse(text) as { insights?: GeminiInsightRaw[] };
        } catch (error) {
          throw normalizeError(error, { provider: "gemini", operation: "sales_insights" });
        }
      },
      {
        maxAttempts: 3,
        initialDelayMs: 1000,
        operationName: "gemini-sales-insights",
        logger: this.logger,
      },
    );

    const mappedInsights = (parsedJson.insights ?? []).map((item) => {
      const metricsRecord: Record<string, string | number> = {};
      for (const entry of item.supportingMetrics ?? []) {
        const num = Number(entry.value);
        metricsRecord[entry.metricName] =
          entry.value.trim() !== "" && Number.isFinite(num) ? num : entry.value;
      }
      return {
        id: item.id,
        category: item.category,
        title: item.title,
        summary: item.summary,
        supportingMetrics: metricsRecord,
        recommendedAction: item.recommendedAction,
      };
    });

    return BusinessInsightsReportSchema.parse({
      generatedAt: new Date().toISOString(),
      generatedBy: "gemini",
      model: this.model,
      periodCovered: {
        startDate: summary.periodCovered.startDate,
        endDate: summary.periodCovered.endDate,
      },
      insights: mappedInsights,
    });
  }
}

/**
 * Deterministic insight synthesizer that produces 5 metric-backed insights
 * directly from calculated SalesSummaryReport data when no LLM key is configured.
 */
export class DeterministicSalesInsightProvider implements SalesInsightProvider {
  public async generateInsights(summary: SalesSummaryReport): Promise<BusinessInsightsReport> {
    const insights: BusinessInsight[] = [];

    // 1. Revenue concentration & top SKU performance
    const top1 = summary.topSkusByRevenue[0];
    const top10Revenue = summary.topSkusByRevenue.reduce((acc, s) => acc + s.recognizedRevenue, 0);
    const top10Share =
      summary.overview.totalRecognizedSales > 0
        ? Math.round((top10Revenue / summary.overview.totalRecognizedSales) * 10000) / 100
        : 0;

    insights.push({
      id: "insight-1",
      category: "revenue_concentration",
      title: "Catalog Revenue Concentration & Top SKU Drivers",
      summary: top1
        ? `Recognized sales totaled $${summary.overview.totalRecognizedSales.toLocaleString("en-US", { minimumFractionDigits: 2 })} across ${summary.overview.recognizedSkuCount} active SKUs (${summary.overview.distinctRecognizedOrderCount} distinct orders, AOV $${summary.overview.averageOrderValue.toFixed(2)}). The top 10 SKUs generated $${(Math.round(top10Revenue * 100) / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })} (${top10Share}% of revenue), led by ${top1.maskedSku} ($${top1.recognizedRevenue.toLocaleString("en-US", { minimumFractionDigits: 2 })}, ${top1.recognizedUnitsSold} units).`
        : `Recognized sales totaled $${summary.overview.totalRecognizedSales.toFixed(2)} across ${summary.overview.distinctRecognizedOrderCount} distinct orders.`,
      supportingMetrics: {
        totalRecognizedSales: summary.overview.totalRecognizedSales,
        recognizedSkuCount: summary.overview.recognizedSkuCount,
        top10Revenue: Math.round(top10Revenue * 100) / 100,
        top10SharePercent: top10Share,
        topSku: top1?.maskedSku ?? "N/A",
        topSkuRevenue: top1?.recognizedRevenue ?? 0,
      },
      recommendedAction:
        "Prioritize inventory safety stock, ad spend, and listing optimization on the top 10 revenue-driving SKUs while auditing conversion opportunities on mid-tier items.",
    });

    // 2. Monthly trend & partial-month seasonality
    const fullMonths = summary.monthlyTrends.filter((m) => !m.isPartialMonth);
    const partialMonths = summary.monthlyTrends.filter((m) => m.isPartialMonth);
    const jul = summary.monthlyTrends[0];
    const aug = summary.monthlyTrends[1];
    const sep = partialMonths[0];

    insights.push({
      id: "insight-2",
      category: "monthly_trends",
      title: "Month-over-Month Growth & Partial September Coverage",
      summary:
        jul && aug
          ? `Full-month recognized revenue grew ${aug.momRevenueChangePercent ?? 0}% from ${jul.month} ($${jul.recognizedRevenue.toLocaleString("en-US", { minimumFractionDigits: 2 })}, ${jul.activeDays} active days) to ${aug.month} ($${aug.recognizedRevenue.toLocaleString("en-US", { minimumFractionDigits: 2 })}, ${aug.activeDays} active days). ${sep ? `${sep.month} captures only ${sep.activeDays} day(s) (${sep.firstDate}) totaling $${sep.recognizedRevenue.toLocaleString("en-US", { minimumFractionDigits: 2 })} and should not be compared as a full month.` : ""}`.trim()
          : `Observed ${fullMonths.length} full month(s) and ${partialMonths.length} partial month(s) between ${summary.periodCovered.startDate ?? "N/A"} and ${summary.periodCovered.endDate ?? "N/A"}.`,
      supportingMetrics: {
        julyRevenue: jul?.recognizedRevenue ?? 0,
        augustRevenue: aug?.recognizedRevenue ?? 0,
        augustMomChangePercent: aug?.momRevenueChangePercent ?? 0,
        septemberRevenue: sep?.recognizedRevenue ?? 0,
        septemberActiveDays: sep?.activeDays ?? 0,
      },
      recommendedAction:
        "Use July-to-August run-rate growth for Q3 demand planning and normalize September intake by daily run rate once full-month data is available.",
    });

    // 3. Shipping carrier mix & unmapped carrier gap
    const topCarrier = summary.shippingCarrierBreakdown[0];
    const unmappedCarrier = summary.shippingCarrierBreakdown.find((c) => c.isUnmapped);

    insights.push({
      id: "insight-3",
      category: "shipping_carriers",
      title: "Carrier Concentration & Unmapped Carrier Data Gap",
      summary: `${topCarrier?.shippingCarrier ?? "Primary carrier"} handled ${topCarrier?.recognizedRevenueSharePercent ?? 0}% of recognized revenue ($${(topCarrier?.recognizedRevenue ?? 0).toLocaleString("en-US", { minimumFractionDigits: 2 })}), while ${unmappedCarrier?.allLinesCount ?? 0} order lines (${unmappedCarrier?.allLinesSharePercent ?? 0}% of all lines, $${(unmappedCarrier?.recognizedRevenue ?? 0).toLocaleString("en-US", { minimumFractionDigits: 2 })} recognized revenue) lack a mapped shipping carrier.`,
      supportingMetrics: {
        primaryCarrier: topCarrier?.shippingCarrier ?? "N/A",
        primaryCarrierRevenueSharePercent: topCarrier?.recognizedRevenueSharePercent ?? 0,
        unmappedLines: unmappedCarrier?.allLinesCount ?? 0,
        unmappedLinesSharePercent: unmappedCarrier?.allLinesSharePercent ?? 0,
        unmappedRecognizedRevenue: unmappedCarrier?.recognizedRevenue ?? 0,
      },
      recommendedAction:
        "Audit ERP/OMS carrier code mapping for the unmapped shipments to restore freight cost attribution, SLA tracking, and carrier rate negotiation visibility.",
    });

    // 4. Vendor & Fulfillment route performance
    const topFulfillment = summary.vendorPerformance[0];
    const topVendorType = summary.vendorTypePerformance[0];

    insights.push({
      id: "insight-4",
      category: "vendor_performance",
      title: "Fulfillment Route & Supplier Concentration",
      summary: `${topFulfillment?.name ?? "Top route"} accounts for ${topFulfillment?.revenueSharePercent ?? 0}% of recognized revenue ($${(topFulfillment?.recognizedRevenue ?? 0).toLocaleString("en-US", { minimumFractionDigits: 2 })}), and top supplier group ${topVendorType?.name ?? "N/A"} contributes $${(topVendorType?.recognizedRevenue ?? 0).toLocaleString("en-US", { minimumFractionDigits: 2 })} (${topVendorType?.revenueSharePercent ?? 0}% share) across ${topVendorType?.distinctSkus ?? 0} SKUs.`,
      supportingMetrics: {
        topFulfillmentRoute: topFulfillment?.name ?? "N/A",
        topFulfillmentRevenue: topFulfillment?.recognizedRevenue ?? 0,
        topFulfillmentSharePercent: topFulfillment?.revenueSharePercent ?? 0,
        topVendorType: topVendorType?.name ?? "N/A",
        topVendorTypeRevenue: topVendorType?.recognizedRevenue ?? 0,
        topVendorTypeSharePercent: topVendorType?.revenueSharePercent ?? 0,
      },
      recommendedAction:
        "Maintain buffer inventory and SLA reviews with top fulfillment routes and supplier lines while monitoring single-supplier dependency risk.",
    });

    // 5. Non-moving SKUs, cancellations & OJ Shipping pipeline
    const cancelled = summary.orderStatusBreakdown.find((s) => s.orderStatus === "Cancelled");

    insights.push({
      id: "insight-5",
      category: "low_performing_products",
      title: "Non-Moving SKUs, Cancellations & Pending/OJ Shipping Exposure",
      summary: `Out of ${summary.overview.distinctSkuCount} SKUs appearing in the sales file, ${summary.nonMovingSkus.count} recorded 0 recognized units sold during the period. Additionally, ${cancelled?.lineCount ?? 0} lines ($${(cancelled?.totalAmount ?? 0).toLocaleString("en-US", { minimumFractionDigits: 2 })}) were Cancelled and ${summary.ojShippingSummary.lineCount} lines ($${summary.ojShippingSummary.totalAmount.toLocaleString("en-US", { minimumFractionDigits: 2 })}) sit in separately reported OJ Shipping.`,
      supportingMetrics: {
        nonMovingSkuCount: summary.nonMovingSkus.count,
        cancelledLines: cancelled?.lineCount ?? 0,
        cancelledAmount: cancelled?.totalAmount ?? 0,
        ojShippingLines: summary.ojShippingSummary.lineCount,
        ojShippingAmount: summary.ojShippingSummary.totalAmount,
      },
      recommendedAction:
        "Investigate cancellation drivers on zero-movement SKUs and reconcile OJ Shipping fulfillment confirmation to convert unposted pipeline revenue.",
    });

    return BusinessInsightsReportSchema.parse({
      generatedAt: new Date().toISOString(),
      generatedBy: "deterministic_analytics",
      periodCovered: {
        startDate: summary.periodCovered.startDate,
        endDate: summary.periodCovered.endDate,
      },
      insights,
    });
  }
}

const CURRENCY_FORMAT = "$#,##0.00";
const INTEGER_FORMAT = "#,##0";
const PERCENT_FORMAT = "0.00\"%\"";

function styleHeaderRow(row: ExcelJS.Row): void {
  row.font = { bold: true, color: { argb: "FFFFFFFF" } };
  row.fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: "FF1F4E78" },
  };
  row.alignment = { vertical: "middle", horizontal: "left" };
  row.height = 22;
}

function autoFitWorksheetColumns(worksheet: ExcelJS.Worksheet): void {
  worksheet.columns.forEach((column) => {
    let maxLen = 12;
    column.eachCell?.({ includeEmpty: false }, (cell) => {
      const len = String(cell.value ?? "").length;
      if (len > maxLen) maxLen = len;
    });
    column.width = Math.min(maxLen + 4, 48);
  });
}

function addSectionTable(
  worksheet: ExcelJS.Worksheet,
  headers: string[],
  rows: Array<Array<string | number | boolean | null>>,
): number {
  const headerRow = worksheet.addRow(headers);
  styleHeaderRow(headerRow);
  for (const r of rows) {
    worksheet.addRow(r);
  }
  return headerRow.number;
}

/**
 * Generates the multi-tab Excel workbook `sales_analysis.xlsx` via ExcelJS.
 */
export async function exportSalesAnalysisWorkbook(
  summary: SalesSummaryReport,
  insights: BusinessInsightsReport,
  outputPath: string,
): Promise<string> {
  const resolved = path.resolve(outputPath);
  await ensureDir(path.dirname(resolved));

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Benzara AI Agent";
  workbook.created = new Date();

  // 1. Summary
  const summaryWs = workbook.addWorksheet("Summary", {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  addSectionTable(
    summaryWs,
    ["Metric", "Value", "Notes"],
    [
      ["Period Start Date", summary.periodCovered.startDate ?? "N/A", "Earliest orderDate in dataset"],
      ["Period End Date", summary.periodCovered.endDate ?? "N/A", "Latest orderDate in dataset"],
      ["Calendar Days Covered", summary.periodCovered.calendarDays, "Inclusive span"],
      ["Total Recognized Sales", summary.overview.totalRecognizedSales, "Processed orders only"],
      ["Total Units Sold", summary.overview.totalUnitsSold, "Units across recognized lines"],
      ["Total Order Lines (All Statuses)", summary.overview.totalOrderLines, "All rows in sales sheet"],
      ["Recognized Order Lines", summary.overview.recognizedOrderLines, "Processed non-duplicate lines"],
      ["Distinct Orders (All Statuses)", summary.overview.distinctOrderCountAll, "Deduplicated by orderId"],
      ["Distinct Recognized Orders", summary.overview.distinctRecognizedOrderCount, "Deduplicated by orderId"],
      ["Average Order Value (AOV)", summary.overview.averageOrderValue, "Recognized Sales / Distinct Recognized Orders"],
      ["Average Line Value", summary.overview.averageLineValue, "Recognized Sales / Recognized Lines"],
      ["Distinct SKUs (All)", summary.overview.distinctSkuCount, "All Masked SKUs in sales data"],
      ["Recognized Active SKUs", summary.overview.recognizedSkuCount, "SKUs with recognized sales/units"],
      ["Non-Moving SKUs (Sales Universe)", summary.nonMovingSkus.count, "0 recognized units & $0 revenue"],
      ["OJ Shipping Lines (Separate)", summary.ojShippingSummary.lineCount, "Excluded from recognized sales"],
      ["OJ Shipping Amount (Separate)", summary.ojShippingSummary.totalAmount, "Reported separately per policy"],
    ],
  );
  summaryWs.getCell("B5").numFmt = CURRENCY_FORMAT;
  summaryWs.getCell("B6").numFmt = INTEGER_FORMAT;
  summaryWs.getCell("B7").numFmt = INTEGER_FORMAT;
  summaryWs.getCell("B8").numFmt = INTEGER_FORMAT;
  summaryWs.getCell("B9").numFmt = INTEGER_FORMAT;
  summaryWs.getCell("B10").numFmt = INTEGER_FORMAT;
  summaryWs.getCell("B11").numFmt = CURRENCY_FORMAT;
  summaryWs.getCell("B12").numFmt = CURRENCY_FORMAT;
  summaryWs.getCell("B17").numFmt = CURRENCY_FORMAT;

  summaryWs.addRow([]);
  addSectionTable(
    summaryWs,
    ["Insight ID", "Category", "Title", "Summary", "Recommended Action"],
    insights.insights.map((ins) => [
      ins.id,
      ins.category,
      ins.title,
      ins.summary,
      ins.recommendedAction,
    ]),
  );
  autoFitWorksheetColumns(summaryWs);

  // 2. Top Products
  const topWs = workbook.addWorksheet("Top Products", {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  addSectionTable(
    topWs,
    [
      "Ranking",
      "Metric Basis",
      "Masked SKU",
      "Vendor",
      "Vendor Type",
      "Recognized Revenue",
      "Units Sold",
      "Order Lines",
      "Distinct Orders",
      "Avg Selling Price",
      "Revenue Share %",
    ],
    [
      ...summary.topSkusByRevenue.map((s, i) => [
        i + 1,
        "By Revenue",
        s.maskedSku,
        s.vendor,
        s.vendorType,
        s.recognizedRevenue,
        s.recognizedUnitsSold,
        s.recognizedOrderLines,
        s.distinctOrderCount,
        s.averageSellingPrice,
        s.revenueSharePercent,
      ]),
      ...summary.topSkusByUnitsSold.map((s, i) => [
        i + 1,
        "By Units Sold",
        s.maskedSku,
        s.vendor,
        s.vendorType,
        s.recognizedRevenue,
        s.recognizedUnitsSold,
        s.recognizedOrderLines,
        s.distinctOrderCount,
        s.averageSellingPrice,
        s.revenueSharePercent,
      ]),
    ],
  );
  for (let r = 2; r <= topWs.rowCount; r++) {
    topWs.getCell(r, 6).numFmt = CURRENCY_FORMAT;
    topWs.getCell(r, 7).numFmt = INTEGER_FORMAT;
    topWs.getCell(r, 8).numFmt = INTEGER_FORMAT;
    topWs.getCell(r, 9).numFmt = INTEGER_FORMAT;
    topWs.getCell(r, 10).numFmt = CURRENCY_FORMAT;
    topWs.getCell(r, 11).numFmt = PERCENT_FORMAT;
  }
  autoFitWorksheetColumns(topWs);

  // 3. Low Performing Products
  const lowWs = workbook.addWorksheet("Low Performing Products", {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  addSectionTable(
    lowWs,
    [
      "Segment",
      "Masked SKU",
      "Vendor",
      "Vendor Type",
      "Recognized Revenue",
      "Units Sold",
      "Recognized Lines",
      "Total Lines Observed",
      "Statuses Observed",
      "Note",
    ],
    [
      ...summary.lowestPerformingSkus.map((s) => [
        "Lowest Active Revenue",
        s.maskedSku,
        s.vendor,
        s.vendorType,
        s.recognizedRevenue,
        s.recognizedUnitsSold,
        s.recognizedOrderLines,
        s.totalLinesObserved,
        s.statusesObserved.join(", "),
        "Positive recognized sales, bottom tier",
      ]),
      ...summary.nonMovingSkus.skus.map((s) => [
        "Non-Moving (0 Recognized)",
        s.maskedSku,
        s.vendor,
        s.vendorType,
        s.recognizedRevenue,
        s.recognizedUnitsSold,
        s.recognizedOrderLines,
        s.totalLinesObserved,
        s.statusesObserved.join(", "),
        s.nonMovingReason,
      ]),
    ],
  );
  for (let r = 2; r <= lowWs.rowCount; r++) {
    lowWs.getCell(r, 5).numFmt = CURRENCY_FORMAT;
    lowWs.getCell(r, 6).numFmt = INTEGER_FORMAT;
  }
  autoFitWorksheetColumns(lowWs);

  // 4. Monthly Trends
  const monthWs = workbook.addWorksheet("Monthly Trends", {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  addSectionTable(
    monthWs,
    [
      "Month",
      "First Date",
      "Last Date",
      "Active Days",
      "Partial Month",
      "Recognized Revenue",
      "Units Sold",
      "Recognized Lines",
      "Distinct Orders",
      "Average Order Value",
      "MoM Revenue Change %",
      "OJ Shipping Revenue",
      "Cancelled Amount",
      "Pending Amount",
    ],
    summary.monthlyTrends.map((m) => [
      m.month,
      m.firstDate,
      m.lastDate,
      m.activeDays,
      m.isPartialMonth ? "Yes" : "No",
      m.recognizedRevenue,
      m.recognizedUnitsSold,
      m.recognizedOrderLines,
      m.distinctOrderCount,
      m.averageOrderValue,
      m.momRevenueChangePercent,
      m.ojShippingRevenue,
      m.cancelledAmount,
      m.pendingAmount,
    ]),
  );
  for (let r = 2; r <= monthWs.rowCount; r++) {
    monthWs.getCell(r, 6).numFmt = CURRENCY_FORMAT;
    monthWs.getCell(r, 10).numFmt = CURRENCY_FORMAT;
    if (monthWs.getCell(r, 11).value !== null) {
      monthWs.getCell(r, 11).numFmt = PERCENT_FORMAT;
    }
    monthWs.getCell(r, 12).numFmt = CURRENCY_FORMAT;
    monthWs.getCell(r, 13).numFmt = CURRENCY_FORMAT;
    monthWs.getCell(r, 14).numFmt = CURRENCY_FORMAT;
  }
  autoFitWorksheetColumns(monthWs);

  // 5. Order Status
  const statusWs = workbook.addWorksheet("Order Status", {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  addSectionTable(
    statusWs,
    [
      "Order Status",
      "Disposition",
      "Included In Recognized Sales",
      "Order Lines",
      "Distinct Orders",
      "Total Units",
      "Total Amount",
      "Line Share %",
    ],
    summary.orderStatusBreakdown.map((s) => [
      s.orderStatus,
      s.disposition,
      s.includedInRecognizedSales ? "Yes" : "No",
      s.lineCount,
      s.distinctOrderCount,
      s.totalUnits,
      s.totalAmount,
      s.lineSharePercent,
    ]),
  );
  for (let r = 2; r <= statusWs.rowCount; r++) {
    statusWs.getCell(r, 7).numFmt = CURRENCY_FORMAT;
    statusWs.getCell(r, 8).numFmt = PERCENT_FORMAT;
  }
  autoFitWorksheetColumns(statusWs);

  // 6. Shipping Analysis
  const carrierWs = workbook.addWorksheet("Shipping Analysis", {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  addSectionTable(
    carrierWs,
    [
      "Shipping Carrier",
      "Unmapped",
      "All Lines",
      "All Lines Share %",
      "Recognized Lines",
      "Distinct Recognized Orders",
      "Recognized Units",
      "Recognized Revenue",
      "Recognized Revenue Share %",
    ],
    summary.shippingCarrierBreakdown.map((c) => [
      c.shippingCarrier,
      c.isUnmapped ? "Yes" : "No",
      c.allLinesCount,
      c.allLinesSharePercent,
      c.recognizedLineCount,
      c.recognizedDistinctOrders,
      c.recognizedUnits,
      c.recognizedRevenue,
      c.recognizedRevenueSharePercent,
    ]),
  );
  for (let r = 2; r <= carrierWs.rowCount; r++) {
    carrierWs.getCell(r, 4).numFmt = PERCENT_FORMAT;
    carrierWs.getCell(r, 8).numFmt = CURRENCY_FORMAT;
    carrierWs.getCell(r, 9).numFmt = PERCENT_FORMAT;
  }
  autoFitWorksheetColumns(carrierWs);

  // 7. Vendor Analysis
  const vendorWs = workbook.addWorksheet("Vendor Analysis", {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  addSectionTable(
    vendorWs,
    [
      "Dimension",
      "Name",
      "Recognized Revenue",
      "Recognized Units",
      "Recognized Lines",
      "Distinct Orders",
      "Distinct SKUs",
      "Revenue Share %",
      "OJ Shipping Lines",
      "Cancelled Lines",
      "Pending Lines",
    ],
    [
      ...summary.vendorPerformance.map((v) => [
        "Vendor (Fulfillment Route)",
        v.name,
        v.recognizedRevenue,
        v.recognizedUnits,
        v.recognizedOrderLines,
        v.distinctOrderCount,
        v.distinctSkus,
        v.revenueSharePercent,
        v.ojShippingLines,
        v.cancelledLines,
        v.pendingLines,
      ]),
      ...summary.vendorTypePerformance.map((v) => [
        "Vendor Type (Supplier)",
        v.name,
        v.recognizedRevenue,
        v.recognizedUnits,
        v.recognizedOrderLines,
        v.distinctOrderCount,
        v.distinctSkus,
        v.revenueSharePercent,
        v.ojShippingLines,
        v.cancelledLines,
        v.pendingLines,
      ]),
    ],
  );
  for (let r = 2; r <= vendorWs.rowCount; r++) {
    vendorWs.getCell(r, 3).numFmt = CURRENCY_FORMAT;
    vendorWs.getCell(r, 8).numFmt = PERCENT_FORMAT;
  }
  autoFitWorksheetColumns(vendorWs);

  // 8. Data Quality
  const dq = summary.policiesAndDataQuality;
  const dqWs = workbook.addWorksheet("Data Quality", {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  addSectionTable(
    dqWs,
    ["Policy / Quality Check", "Value / Count", "Details"],
    [
      ["Recognized Statuses", dq.recognizedStatuses.join(", "), "Included in recognized revenue & units"],
      ["Separately Reported Statuses", dq.separatelyReportedStatuses.join(", "), "Tracked independently from recognized sales"],
      ["Excluded Statuses", dq.excludedStatuses.join(", "), "Excluded from recognized sales"],
      ["Revenue Field Policy", "amount (validated vs qty * price)", dq.revenueFieldPolicy],
      ["Duplicate Order Policy", dq.duplicateLineCount, dq.duplicateOrderHandlingPolicy],
      ["Invalid Qty/Amount Policy", dq.excludedNegativeOrDuplicateProcessedLines, dq.invalidQuantityAndAmountPolicy],
      ["Non-Moving SKU Basis", summary.nonMovingSkus.count, summary.nonMovingSkus.basis],
      ["Amount Discrepancies (> $0.05)", dq.amountDiscrepancyCount, `Max discrepancy: $${dq.maxAmountDiscrepancy}`],
      ["Zero/Negative Quantity Lines", dq.zeroOrNegativeQuantityCount, "Flagged across all order statuses"],
      ["Zero/Negative Amount Lines", dq.zeroOrNegativeAmountCount, "Flagged across all order statuses"],
      ["Zero-Amount Processed Lines", dq.zeroAmountProcessedLineCount, `${dq.zeroAmountProcessedUnits} units shipped at $0.00 (e.g., warranty/promo)`],
      ["Unmapped Carrier Lines", dq.unmappedCarrierLineCount, "Normalized to Unmapped"],
      ["Unknown Status Lines", dq.unknownStatusLineCount, "Flagged for investigation"],
    ],
  );
  if (dq.discrepancySamples.length > 0) {
    dqWs.addRow([]);
    addSectionTable(
      dqWs,
      ["Row", "Order ID", "Masked SKU", "Quantity", "Price", "Amount", "Expected (Qty*Price)", "Difference"],
      dq.discrepancySamples.map((d) => [
        d.sourceRowNumber,
        d.orderId,
        d.maskedSku,
        d.quantity,
        d.price,
        d.amount,
        d.expectedAmount,
        d.difference,
      ]),
    );
  }
  autoFitWorksheetColumns(dqWs);

  await workbook.xlsx.writeFile(resolved);
  return resolved;
}

/**
 * Sales Analysis Agent combining deterministic financial analytics, optional
 * Gemini-assisted executive explanations, and multi-format reporting exports.
 */
export class SalesAgent {
  private readonly insightProvider: SalesInsightProvider;
  private readonly logger: Logger;

  constructor(config: SalesAgentConfig = {}) {
    this.logger = config.logger ?? getLogger().child({ component: "sales-agent" });

    if (config.insightProvider) {
      this.insightProvider = config.insightProvider;
    } else if (config.geminiApiKey && config.geminiApiKey.trim().length > 0) {
      this.insightProvider = new GeminiSalesInsightProvider(
        config.geminiApiKey,
        config.geminiModel ?? "gemini-3.5-flash-lite",
        this.logger,
      );
    } else {
      this.logger.info(
        "GEMINI_API_KEY not configured; using deterministic metric-backed insight synthesis",
      );
      this.insightProvider = new DeterministicSalesInsightProvider();
    }
  }

  public async run(
    records: CleanedSalesRecord[],
    options: SalesAgentRunOptions = {},
  ): Promise<SalesAgentResult> {
    if (records.length === 0) {
      throw new PipelineError("Cannot run SalesAgent on empty sales records", {
        stage: "sales-analysis",
      });
    }

    this.logger.info({ recordCount: records.length }, "Running deterministic sales analytics");
    const summary = analyzeSalesData(records, options.analyticsOptions);

    this.logger.info("Generating evidence-based business insights");
    const insights = await this.insightProvider.generateInsights(summary);

    let outputPaths: SalesAgentResult["outputPaths"];
    if (options.writeOutputs !== false) {
      const outputDir = path.resolve(options.outputDir ?? "output");
      const excelPath = await exportSalesAnalysisWorkbook(
        summary,
        insights,
        path.join(outputDir, "sales_analysis.xlsx"),
      );
      const summaryJsonPath = await writeJsonFile(
        path.join(outputDir, "sales_summary.json"),
        summary,
      );
      const insightsJsonPath = await writeJsonFile(
        path.join(outputDir, "business_insights.json"),
        insights,
      );

      outputPaths = { excelPath, summaryJsonPath, insightsJsonPath };
      this.logger.info(
        {
          totalRecognizedSales: summary.overview.totalRecognizedSales,
          totalUnitsSold: summary.overview.totalUnitsSold,
          distinctRecognizedOrders: summary.overview.distinctRecognizedOrderCount,
          insightCount: insights.insights.length,
          insightsGeneratedBy: insights.generatedBy,
          ...outputPaths,
        },
        "Sales analysis outputs generated",
      );
    }

    return { summary, insights, outputPaths };
  }
}
