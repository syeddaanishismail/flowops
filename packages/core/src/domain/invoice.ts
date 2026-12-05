import { z } from "zod";

export const invoiceCurrencies = ["USD", "EUR", "GBP", "AED"] as const;
export const invoiceCurrency = z.enum(invoiceCurrencies);

const invoiceNumber = z.string().trim().min(1).max(128);
const vendor = z.string().trim().min(1).max(128);
const amountMinor = z.int().nonnegative();

export const invoiceSchema = z.strictObject({
  invoiceNumber,
  vendor,
  currencyCode: invoiceCurrency,
  amountMinor,
  invoiceDate: z.iso.date().nullable(),
});

export const invoiceExtractionSchema = z.strictObject({
  invoiceNumber: invoiceNumber.nullable(),
  vendor: vendor.nullable(),
  currencyCode: z.string().max(3).nullable(),
  amountMinor: amountMinor.nullable(),
  invoiceDate: z.string().max(10).nullable(),
});
export const invoiceModelSchema = z.toJSONSchema(invoiceExtractionSchema, {
  target: "draft-07",
});

export type Invoice = z.infer<typeof invoiceSchema>;
export interface InvoiceView extends Invoice {
  id: string;
  stepRunId: string;
  createdAt: number;
}
export type InvoiceExtractor = (invoiceText: string) => Promise<unknown>;

export const invoiceTextLimit = 4_096;
export const invoiceInputSchema = z.strictObject({
  invoiceText: z.string().trim().min(1).max(invoiceTextLimit),
});

export const sampleInvoiceText =
  "Invoice INV-DEMO-001\nVendor: Northwind Office\nDate: 2026-12-04\nTotal: USD 1,250.00";

export const sampleInvoice: Invoice = {
  invoiceNumber: "INV-DEMO-001",
  vendor: "Northwind Office",
  currencyCode: "USD",
  amountMinor: 125_000,
  invoiceDate: "2026-12-04",
};
