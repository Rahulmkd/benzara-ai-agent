import { z } from "zod";

export const SearchProviderNameSchema = z.enum([
  "serper",
  "tavily",
  "google_cse",
  "gemini_search",
]);

export type SearchProviderName = z.infer<typeof SearchProviderNameSchema>;

export const SearchResultItemSchema = z.object({
  title: z.string().min(1),
  url: z.string().url(),
  snippet: z.string(),
  marketplace: z.string().min(1),
  displayedPrice: z.number().positive().nullable(),
  currency: z.string().nullable(),
  rawPriceText: z.string().nullable(),
  provider: SearchProviderNameSchema,
  queryUsed: z.string().min(1),
});

export type SearchResultItem = z.infer<typeof SearchResultItemSchema>;

export const ReferencePriceStatusSchema = z.enum([
  "EXACT_SALES_MATCH",
  "PROXY",
  "UNAVAILABLE",
]);

export type ReferencePriceStatus = z.infer<typeof ReferencePriceStatusSchema>;

export const ReferencePriceAssessmentSchema = z.object({
  ourReferencePrice: z.number().positive().nullable(),
  status: ReferencePriceStatusSchema,
  source: z.string().min(1),
  methodologyNote: z.string().min(1),
  matchedSalesSkus: z.array(z.string()),
});

export type ReferencePriceAssessment = z.infer<typeof ReferencePriceAssessmentSchema>;

export const CompetitorVerificationStatusSchema = z.enum([
  "VERIFIED",
  "PARTIAL_NO_PRICE",
  "UNVERIFIED",
  "FAILED",
]);

export type CompetitorVerificationStatus = z.infer<typeof CompetitorVerificationStatusSchema>;

export const CompetitorComparisonEntrySchema = z.object({
  vendorSku: z.string().min(1),
  vendorProductName: z.string().min(1),
  competitorProduct: z.string().nullable(),
  competitorBrand: z.string().nullable(),
  marketplace: z.string().nullable(),
  competitorPrice: z.number().positive().nullable(),
  ourReferencePrice: z.number().positive().nullable(),
  ourReferencePriceStatus: ReferencePriceStatusSchema,
  priceDifference: z.number().nullable(),
  percentageDifference: z.number().nullable(),
  productComparisonNotes: z.string().min(1),
  competitiveInsight: z.string().min(1),
  sourceUrl: z.string().url().nullable(),
  researchDate: z.string().min(1),
  verificationStatus: CompetitorVerificationStatusSchema,
  searchQueriesUsed: z.array(z.string()),
  error: z.string().nullable(),
});

export type CompetitorComparisonEntry = z.infer<typeof CompetitorComparisonEntrySchema>;

export const GeminiCompetitorMatchRawSchema = z.object({
  matches: z.array(
    z.object({
      resultIndex: z.number().int().nonnegative(),
      competitorBrand: z.string().nullable(),
      productComparisonNotes: z.string().min(5),
      competitiveInsightCategory: z.enum([
        "Competitor is cheaper",
        "Competitor is more expensive",
        "Similar product positioning",
        "Product specifications differ",
        "Insufficient evidence for comparison",
      ]),
      competitiveInsightDetail: z.string().min(5),
    }),
  ),
});

export type GeminiCompetitorMatchRaw = z.infer<typeof GeminiCompetitorMatchRawSchema>;

export const CompetitorResearchReportSchema = z.object({
  generatedAt: z.string(),
  searchProvider: z.string().min(1),
  subsetCount: z.number().int().nonnegative(),
  totalVendorSkus: z.number().int().nonnegative(),
  referencePriceMethodology: z.object({
    status: ReferencePriceStatusSchema,
    sharedSkuCount: z.number().int().nonnegative(),
    explanation: z.string().min(1),
  }),
  summary: z.object({
    skusResearched: z.number().int().nonnegative(),
    skusWithVerifiedCompetitors: z.number().int().nonnegative(),
    skusWithNoPriceOrPartial: z.number().int().nonnegative(),
    failedSkus: z.number().int().nonnegative(),
    totalComparisonRows: z.number().int().nonnegative(),
  }),
  items: z.array(CompetitorComparisonEntrySchema),
});

export type CompetitorResearchReport = z.infer<typeof CompetitorResearchReportSchema>;
