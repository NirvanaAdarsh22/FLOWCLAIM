import { z } from "zod";

export const createClaimSchema = z.object({
  category: z.enum(["Travel", "Food", "Accommodation", "Fuel", "Office Supplies", "Other"]),
  expenseDate: z.string().refine((val) => !isNaN(Date.parse(val)), {
    message: "Valid expense date is required"
  }),
  amount: z.number().positive("Amount must be greater than 0"),
  currency: z.string().default("INR"),
  merchant: z.string().optional().default(""),
  description: z.string().optional().default(""),
  receiptUrl: z.string().optional().nullable(),
  receiptFingerprint: z.string().optional().nullable()
});

export default {
  createClaimSchema
};
