import { z } from "zod";

export const DimensionEntrySchema = z.object({
  slot: z.number().int().positive(),
  weight: z.number().nonnegative().nullable(),
  length: z.number().nonnegative().nullable(),
  width: z.number().nonnegative().nullable(),
  height: z.number().nonnegative().nullable(),
  dimLabel: z.string().nullable(),
});

export type DimensionEntry = z.infer<typeof DimensionEntrySchema>;

export const HttpUrlSchema = z
  .string()
  .trim()
  .url("Image URL must be a valid URL")
  .refine(
    (val) => {
      try {
        const parsed = new URL(val);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
      } catch {
        return false;
      }
    },
    { message: "Image URL must use http or https protocol" },
  );

export const SkuIdentifierSchema = z
  .string()
  .trim()
  .min(1, "SKU is required")
  .regex(/^[A-Za-z0-9._-]+$/, "SKU contains invalid characters");

export const CleanedVendorProductSchema = z.object({
  sourceRowNumber: z.number().int().positive(),
  sku: SkuIdentifierSchema,
  maskedSku: SkuIdentifierSchema.nullable(),
  vendorName: z.string().min(1).nullable(),
  brand: z.string().min(1).nullable(),
  category: z.string().min(1).nullable(),
  color: z.string().min(1).nullable(),
  colors: z.array(z.string().min(1)),
  materialUsed: z.string().min(1).nullable(),
  materials: z.array(z.string().min(1)),
  assemblyRequired: z.boolean().nullable(),
  assemblyRequiredRaw: z.string().min(1).nullable(),
  bullets: z.array(z.string().min(1)),
  rawBulletCount: z.number().int().nonnegative(),
  duplicateBulletsRemoved: z.number().int().nonnegative(),
  imageUrl: HttpUrlSchema,
  productDimensions: z.array(DimensionEntrySchema),
  shippingCartons: z.array(DimensionEntrySchema),
  extraAttributes: z.record(
    z.string(),
    z.union([z.string(), z.number(), z.boolean(), z.null()]),
  ),
});

export type CleanedVendorProduct = z.infer<typeof CleanedVendorProductSchema>;
