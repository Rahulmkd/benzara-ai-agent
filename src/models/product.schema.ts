import { z } from "zod";

export const ProductAttributesSchema = z.object({
  sku: z.string().min(1),
  maskedSku: z.string().nullable(),
  vendorName: z.string().nullable(),
  brand: z.string().nullable(),
  category: z.string().nullable(),
  color: z.string().nullable(),
  material: z.string().nullable(),
  assembly: z.string().nullable(),
  dimensions: z.string().nullable(),
  weight: z.string().nullable(),
  otherSpecifications: z.record(
    z.string(),
    z.union([z.string(), z.number(), z.boolean(), z.null()]),
  ),
});

export type ProductAttributes = z.infer<typeof ProductAttributesSchema>;

export const GeminiKeyFeatureRawSchema = z.object({
  text: z.string().trim().min(3),
  sourceBulletIndices: z.array(z.number().int().nonnegative()),
});

export const GeminiProductContentRawSchema = z.object({
  productTitle: z.string().trim().min(5).max(250),
  productDescription: z.string().trim().min(20),
  keyFeatures: z.array(GeminiKeyFeatureRawSchema).min(1).max(5),
  insufficientSourceInformation: z.boolean(),
  limitationNote: z.string().nullable(),
});

export type GeminiProductContentRaw = z.infer<typeof GeminiProductContentRawSchema>;

export const GroundingIssueSchema = z.object({
  severity: z.enum(["warning", "error"]),
  code: z.string().min(1),
  message: z.string().min(1),
});

export type GroundingIssue = z.infer<typeof GroundingIssueSchema>;

export const SourceGroundingValidationSchema = z.object({
  status: z.enum(["PASSED", "WARNING", "FAILED"]),
  isGrounded: z.boolean(),
  issues: z.array(GroundingIssueSchema),
  unverifiedNumbers: z.array(z.string()),
  placeholderMatches: z.array(z.string()),
  referencedBulletIndices: z.array(z.number().int().nonnegative()),
});

export type SourceGroundingValidation = z.infer<typeof SourceGroundingValidationSchema>;

export const SourceBulletReferenceSchema = z.object({
  bulletIndex: z.number().int().positive(),
  text: z.string().min(1),
});

export const GeneratedProductContentSchema = z.object({
  sku: z.string().min(1),
  sourceRowNumber: z.number().int().positive(),
  generationStatus: z.enum(["COMPLETED", "INSUFFICIENT_DATA", "FAILED"]),
  validationStatus: z.enum(["PASSED", "WARNING", "FAILED"]),
  productTitle: z.string().nullable(),
  productDescription: z.string().nullable(),
  features: z.array(z.string()),
  featureCount: z.number().int().nonnegative(),
  attributes: ProductAttributesSchema,
  sourceBulletReferences: z.array(SourceBulletReferenceSchema),
  groundingValidation: SourceGroundingValidationSchema,
  limitationNote: z.string().nullable(),
  error: z.string().nullable(),
});

export type GeneratedProductContent = z.infer<typeof GeneratedProductContentSchema>;

export const ProductContentBatchResultSchema = z.object({
  generatedAt: z.string(),
  model: z.string(),
  totalSkus: z.number().int().nonnegative(),
  completedCount: z.number().int().nonnegative(),
  insufficientDataCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  validationPassedCount: z.number().int().nonnegative(),
  validationWarningCount: z.number().int().nonnegative(),
  validationFailedCount: z.number().int().nonnegative(),
  items: z.array(GeneratedProductContentSchema),
});

export type ProductContentBatchResult = z.infer<typeof ProductContentBatchResultSchema>;
