import { z } from "zod";

export const createClaimSchema = z.object({
  category: z.enum(["Travel", "Food", "Accommodation", "Fuel", "Office Supplies", "Other"]),
  expenseDate: z.string().refine((val) => !isNaN(Date.parse(val)), {
    message: "Valid expense date is required"
  }),
  amount: z.number().positive("Amount must be greater than 0").refine(n => Number.isSafeInteger(Math.round(n * 100)) && Math.abs(n * 100 - Math.round(n * 100)) < 0.000001, "Amount must have at most two decimal places"),
  currency: z.literal("INR").default("INR"),
  merchant: z.string().optional().default(""),
  description: z.string().optional().default(""),
  receiptUrl: z.string().optional().nullable()
});

export default {
  createClaimSchema
};
