import * as z from "zod";

const moneySchema = z
  .union([
    // DECIMAL(12,2): at most 10 digits before the point.
    z.number().nonnegative().max(9_999_999_999.99),
    z
      .string()
      .trim()
      .regex(/^\d{1,10}(\.\d{1,2})?$/, "Invalid money amount"),
  ])
  .transform((value) =>
    typeof value === "number" ? value.toFixed(2) : value,
  );

const milestoneSchema = z
  .object({
    label: z.string().trim().min(1).max(200),
    type: z.enum(["FIXED", "PCT_TOTAL", "PCT_REMAINING"]),
    value: moneySchema,
    dueN: z.number().int().min(0).max(3650).default(0),
    dueUnit: z.enum(["DAYS", "WEEKS", "MONTHS"]).default("DAYS"),
    dueAnchor: z
      .enum(["TODAY", "BEFORE_SHOOT", "AFTER_SHOOT"])
      .default("TODAY"),
    sortOrder: z.number().int().min(0).optional(),
  })
  .refine((m) => m.type === "FIXED" || Number(m.value) <= 100, {
    message: "A percentage cannot be more than 100.",
    path: ["value"],
  });

/** "% of total" milestones together cannot ask for more than the whole quote. */
const milestonesSchema = z
  .array(milestoneSchema)
  .max(50)
  .refine(
    (list) =>
      list
        .filter((m) => m.type === "PCT_TOTAL")
        .reduce((sum, m) => sum + Math.round(Number(m.value) * 100), 0) <= 100_00,
    { message: "Percent-of-total milestones add up to more than 100%." },
  );

const checklistItemSchema = z.object({
  label: z.string().trim().min(1).max(255),
  phase: z.enum(["BEFORE", "ON_DAY", "AFTER"]),
  sortOrder: z.number().int().min(0).optional(),
});

export const emailTemplateTypes = [
  "QUOTE",
  "INVOICE",
  "REM_BEFORE",
  "REM_DUE",
  "REM_AFTER",
] as const;

export const whatsappTemplateTypes = [
  "QUOTE",
  "INVOICE",
  "REM_BEFORE",
  "REM_DUE",
  "REM_AFTER",
  "CONTRACT",
] as const;

export const createPackageSchema = z.object({
  name: z.string().trim().min(1).max(200),
  price: moneySchema.optional(),
  description: z.string().trim().max(8000).optional().nullable(),
});

export const updatePackageSchema = createPackageSchema.partial();

export const createPaymentPlanSchema = z.object({
  name: z.string().trim().min(1).max(200),
  milestones: milestonesSchema.optional(),
});

export const updatePaymentPlanSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  milestones: milestonesSchema.optional(),
});

export const createContractSchema = z.object({
  name: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(100_000),
});

export const updateContractSchema = createContractSchema.partial();

export const createChecklistSchema = z.object({
  name: z.string().trim().min(1).max(200),
  isDefault: z.boolean().optional(),
  items: z.array(checklistItemSchema).max(200).optional(),
});

export const updateChecklistSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  isDefault: z.boolean().optional(),
  items: z.array(checklistItemSchema).max(200).optional(),
});

export const upsertEmailTemplateSchema = z.object({
  title: z.string().trim().min(1).max(200),
  subject: z.string().trim().min(1).max(500),
  body: z.string().trim().min(1).max(50_000),
});

export const upsertWhatsappTemplateSchema = z.object({
  title: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(50_000),
});

export type CreatePackageBody = z.infer<typeof createPackageSchema>;
export type UpdatePackageBody = z.infer<typeof updatePackageSchema>;
export type CreatePaymentPlanBody = z.infer<typeof createPaymentPlanSchema>;
export type UpdatePaymentPlanBody = z.infer<typeof updatePaymentPlanSchema>;
export type CreateContractBody = z.infer<typeof createContractSchema>;
export type UpdateContractBody = z.infer<typeof updateContractSchema>;
export type CreateChecklistBody = z.infer<typeof createChecklistSchema>;
export type UpdateChecklistBody = z.infer<typeof updateChecklistSchema>;
