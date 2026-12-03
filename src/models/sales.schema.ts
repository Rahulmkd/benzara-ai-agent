import { z } from "zod";

export const OrderStatusNormalizedSchema = z.enum([
  "Processed",
  "OJ Shipping",
  "Cancelled",
  "Pending",
  "Unknown",
]);

export type OrderStatusNormalized = z.infer<typeof OrderStatusNormalizedSchema>;

export const OrderDispositionSchema = z.enum([
  "RECOGNIZED",
  "SEPARATE_REPORT",
  "EXCLUDED",
  "INVESTIGATE",
]);

export type OrderDisposition = z.infer<typeof OrderDispositionSchema>;

export interface OrderStatusPolicyRule {
  normalizedStatus: OrderStatusNormalized;
  disposition: OrderDisposition;
  includeInRecognizedSales: boolean;
  reason: string;
}

export type OrderStatusPolicy = Record<OrderStatusNormalized, OrderStatusPolicyRule>;

export const DEFAULT_ORDER_STATUS_POLICY: OrderStatusPolicy = {
  Processed: {
    normalizedStatus: "Processed",
    disposition: "RECOGNIZED",
    includeInRecognizedSales: true,
    reason: "Order processed and included in recognized sales",
  },
  "OJ Shipping": {
    normalizedStatus: "OJ Shipping",
    disposition: "SEPARATE_REPORT",
    includeInRecognizedSales: false,
    reason: "Order in OJ Shipping status; reported separately from recognized sales",
  },
  Cancelled: {
    normalizedStatus: "Cancelled",
    disposition: "EXCLUDED",
    includeInRecognizedSales: false,
    reason: "Order cancelled; excluded from recognized sales",
  },
  Pending: {
    normalizedStatus: "Pending",
    disposition: "EXCLUDED",
    includeInRecognizedSales: false,
    reason: "Order pending fulfillment; excluded from recognized sales",
  },
  Unknown: {
    normalizedStatus: "Unknown",
    disposition: "INVESTIGATE",
    includeInRecognizedSales: false,
    reason: "Unexpected or missing order status; flagged for investigation",
  },
};

export const SalesRecordFlagsSchema = z.object({
  isCancelled: z.boolean(),
  isPending: z.boolean(),
  isOjShipping: z.boolean(),
  isUnknownStatus: z.boolean(),
  isZeroOrNegativeQuantity: z.boolean(),
  isZeroOrNegativeAmount: z.boolean(),
  isDuplicateLine: z.boolean(),
  isCarrierUnmapped: z.boolean(),
  isAmountMismatch: z.boolean(),
});

export type SalesRecordFlags = z.infer<typeof SalesRecordFlagsSchema>;

export const CleanedSalesRecordSchema = z.object({
  sourceRowNumber: z.number().int().positive(),
  orderDate: z.date(),
  orderDateIso: z.string().min(1),
  orderId: z.string().min(1),
  invoiceNumber: z.string().min(1).nullable(),
  customerReferenceNumber: z.string().min(1).nullable(),
  itemName: z.string().min(1).nullable(),
  maskedSku: z.string().min(1),
  quantity: z.number().finite(),
  price: z.number().finite(),
  amount: z.number().finite(),
  customerName: z.string().min(1).nullable(),
  rawOrderStatus: z.string().nullable(),
  orderStatus: OrderStatusNormalizedSchema,
  orderDisposition: OrderDispositionSchema,
  includeInRecognizedSales: z.boolean(),
  rawShippingCarrier: z.string().nullable(),
  shippingCarrier: z.string().min(1),
  vendor: z.string().min(1).nullable(),
  vendorType: z.string().min(1).nullable(),
  flags: SalesRecordFlagsSchema,
  exclusionReasons: z.array(z.string().min(1)),
});

export type CleanedSalesRecord = z.infer<typeof CleanedSalesRecordSchema>;
