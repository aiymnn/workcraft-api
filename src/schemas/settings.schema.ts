import * as z from "zod";
import { optionalPhoneSchema } from "./phone.schema.js";

export const updateStudioSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  ssm: z.string().trim().max(64).optional().nullable(),
  tin: z.string().trim().max(64).optional().nullable(),
  address: z.string().trim().max(4000).optional().nullable(),
  phone: optionalPhoneSchema,
  email: z
    .union([
      z.literal(""),
      z.string().trim().email("Enter a valid email address.").max(255),
    ])
    .optional()
    .nullable(),
  bizType: z.enum(["SOLE_PROP", "SDN_BHD"]).optional().nullable(),
  payToBank: z.string().trim().max(100).optional().nullable(),
  payToAccountName: z.string().trim().max(200).optional().nullable(),
  payToAccountNo: z.string().trim().max(64).optional().nullable(),
  portalMessage: z.string().trim().max(4000).optional().nullable(),
  currency: z.string().trim().min(3).max(8).optional(),
  workingDays: z.array(z.number().int().min(1).max(7)).min(0).max(7).optional(),
  capacityPerDay: z.number().int().min(1).max(100).optional(),
  invoiceTemplateId: z.string().trim().max(32).optional(),
  // The logo is set only through POST /studio/logo (file upload).
  quoteNextNumber: z.number().int().min(1).max(999_999).optional(),
  invoiceNextNumber: z.number().int().min(1).max(999_999).optional(),
  quoteIntro: z.string().trim().max(8000).optional().nullable(),
  quoteNotes: z.string().trim().max(8000).optional().nullable(),
  invoiceNotes: z.string().trim().max(8000).optional().nullable(),
  chipEnabled: z.boolean().optional(),
  paymentRemindersEnabled: z.boolean().optional(),
});

export const createOptionItemSchema = z.object({
  label: z.string().trim().min(1).max(200),
});

export const updateOptionItemSchema = z.object({
  label: z.string().trim().min(1).max(200).optional(),
  sortOrder: z.number().int().min(0).optional(),
  retire: z.boolean().optional(),
});

export const replaceRemindersSchema = z.object({
  rules: z.array(
    z.object({
      days: z.number().int().min(0).max(365),
      dir: z.enum(["before", "after", "on"]),
      enabled: z.boolean(),
    }),
  ),
});

export type UpdateStudioBody = z.infer<typeof updateStudioSchema>;
