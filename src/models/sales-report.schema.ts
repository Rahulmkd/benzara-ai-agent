import { z } from "zod";
import { OrderDispositionSchema, OrderStatusNormalizedSchema } from "./sales.schema.js";

export const SkuPerformanceSchema = z.object({
  maskedSku: z.string().min(1),
  itemName: z.string().nullable(),
  vendor: z.string().nullable(),
  vendorType: z.string().nullable(),
  recognizedRevenue: z.number(),
  recognizedUnitsSold: z.number(),
  recognizedOrderLines: z.number().int().nonnegative(),
  distinctOrderCount: z.number().int().nonnegative(),
  averageSellingPrice: z.number(),
  revenueSharePercent: z.number(),
  totalLinesObserved: z.number().int().nonnegative(),
  statusesObserved: z.array(z.string()),
});

export type SkuPerformance = z.infer<typeof SkuPerformanceSchema>;

export const NonMovingSkuSchema = SkuPerformanceSchema.extend({
  nonMovingReason: z.string().min(1),
});

export type NonMovingSku = z.infer<typeof NonMovingSkuSchema>;

export const MonthlyTrendSchema = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/),
  firstDate: z.string(),
  lastDate: z.string(),
  activeDays: z.number().int().nonnegative(),
  isPartialMonth: z.boolean(),
  recognizedRevenue: z.number(),
  recognizedUnitsSold: z.number(),
  recognizedOrderLines: z.number().int().nonnegative(),
  distinctOrderCount: z.number().int().nonnegative(),
  averageOrderValue: z.number(),
  momRevenueChangePercent: z.number().nullable(),
  ojShippingRevenue: z.number(),
  cancelledAmount: z.number(),
  pendingAmount: z.number(),
});

export type MonthlyTrend = z.infer<typeof MonthlyTrendSchema>;

export const OrderStatusBreakdownSchema = z.object({
  orderStatus: OrderStatusNormalizedSchema,
  disposition: OrderDispositionSchema,
  includedInRecognizedSales: z.boolean(),
  lineCount: z.number().int().nonnegative(),
  distinctOrderCount: z.number().int().nonnegative(),
  totalUnits: z.number(),
  totalAmount: z.number(),
  lineSharePercent: z.number(),
});

export type OrderStatusBreakdown = z.infer<typeof OrderStatusBreakdownSchema>;

export const CarrierBreakdownSchema = z.object({
  shippingCarrier: z.string().min(1),
  isUnmapped: z.boolean(),
  allLinesCount: z.number().int().nonnegative(),
  allLinesSharePercent: z.number(),
  recognizedLineCount: z.number().int().nonnegative(),
  recognizedDistinctOrders: z.number().int().nonnegative(),
  recognizedUnits: z.number(),
  recognizedRevenue: z.number(),
  recognizedRevenueSharePercent: z.number(),
});

export type CarrierBreakdown = z.infer<typeof CarrierBreakdownSchema>;

export const VendorPerformanceSchema = z.object({
  name: z.string().min(1),
  recognizedRevenue: z.number(),
  recognizedUnits: z.number(),
  recognizedOrderLines: z.number().int().nonnegative(),
  distinctOrderCount: z.number().int().nonnegative(),
  distinctSkus: z.number().int().nonnegative(),
  revenueSharePercent: z.number(),
  ojShippingLines: z.number().int().nonnegative(),
  cancelledLines: z.number().int().nonnegative(),
  pendingLines: z.number().int().nonnegative(),
});

export type VendorPerformance = z.infer<typeof VendorPerformanceSchema>;

export const SalesDiscrepancySampleSchema = z.object({
  sourceRowNumber: z.number().int().positive(),
  orderId: z.string(),
  maskedSku: z.string(),
  quantity: z.number(),
  price: z.number(),
  amount: z.number(),
  expectedAmount: z.number(),
  difference: z.number(),
});

export type SalesDiscrepancySample = z.infer<typeof SalesDiscrepancySampleSchema>;

export const SalesSummaryReportSchema = z.object({
  generatedAt: z.string(),
  periodCovered: z.object({
    startDate: z.string().nullable(),
    endDate: z.string().nullable(),
    calendarDays: z.number().int().nonnegative(),
  }),
  overview: z.object({
    totalRecognizedSales: z.number(),
    totalUnitsSold: z.number(),
    totalOrderLines: z.number().int().nonnegative(),
    recognizedOrderLines: z.number().int().nonnegative(),
    distinctOrderCountAll: z.number().int().nonnegative(),
    distinctRecognizedOrderCount: z.number().int().nonnegative(),
    averageOrderValue: z.number(),
    averageLineValue: z.number(),
    distinctSkuCount: z.number().int().nonnegative(),
    recognizedSkuCount: z.number().int().nonnegative(),
  }),
  topSkusByRevenue: z.array(SkuPerformanceSchema),
  topSkusByUnitsSold: z.array(SkuPerformanceSchema),
  lowestPerformingSkus: z.array(SkuPerformanceSchema),
  nonMovingSkus: z.object({
    basis: z.string(),
    count: z.number().int().nonnegative(),
    skus: z.array(NonMovingSkuSchema),
  }),
  monthlyTrends: z.array(MonthlyTrendSchema),
  orderStatusBreakdown: z.array(OrderStatusBreakdownSchema),
  ojShippingSummary: z.object({
    lineCount: z.number().int().nonnegative(),
    distinctOrderCount: z.number().int().nonnegative(),
    totalUnits: z.number(),
    totalAmount: z.number(),
  }),
  shippingCarrierBreakdown: z.array(CarrierBreakdownSchema),
  vendorPerformance: z.array(VendorPerformanceSchema),
  vendorTypePerformance: z.array(VendorPerformanceSchema),
  policiesAndDataQuality: z.object({
    recognizedStatuses: z.array(z.string()),
    separatelyReportedStatuses: z.array(z.string()),
    excludedStatuses: z.array(z.string()),
    revenueFieldPolicy: z.string(),
    duplicateOrderHandlingPolicy: z.string(),
    invalidQuantityAndAmountPolicy: z.string(),
    amountDiscrepancyCount: z.number().int().nonnegative(),
    maxAmountDiscrepancy: z.number(),
    discrepancySamples: z.array(SalesDiscrepancySampleSchema),
    zeroOrNegativeQuantityCount: z.number().int().nonnegative(),
    zeroOrNegativeAmountCount: z.number().int().nonnegative(),
    zeroAmountProcessedLineCount: z.number().int().nonnegative(),
    zeroAmountProcessedUnits: z.number(),
    excludedNegativeOrDuplicateProcessedLines: z.number().int().nonnegative(),
    duplicateLineCount: z.number().int().nonnegative(),
    unmappedCarrierLineCount: z.number().int().nonnegative(),
    unknownStatusLineCount: z.number().int().nonnegative(),
  }),
});

export type SalesSummaryReport = z.infer<typeof SalesSummaryReportSchema>;

export const BusinessInsightCategorySchema = z.enum([
  "revenue_concentration",
  "high_volume_skus",
  "low_performing_products",
  "monthly_trends",
  "shipping_carriers",
  "vendor_performance",
]);

export const BusinessInsightSchema = z.object({
  id: z.string().min(1),
  category: BusinessInsightCategorySchema,
  title: z.string().min(1),
  summary: z.string().min(1),
  supportingMetrics: z.record(z.string(), z.union([z.string(), z.number()])),
  recommendedAction: z.string().min(1),
});

export type BusinessInsight = z.infer<typeof BusinessInsightSchema>;

export const BusinessInsightsReportSchema = z.object({
  generatedAt: z.string(),
  generatedBy: z.enum(["gemini", "deterministic_analytics"]),
  model: z.string().optional(),
  periodCovered: z.object({
    startDate: z.string().nullable(),
    endDate: z.string().nullable(),
  }),
  insights: z.array(BusinessInsightSchema).min(3).max(5),
});

export type BusinessInsightsReport = z.infer<typeof BusinessInsightsReportSchema>;
