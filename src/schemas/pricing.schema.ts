import * as z from "zod";

/** Columns are DECIMAL(12,2): at most 10 digits before the point. */
const MAX_MONEY = 9_999_999_999.99;
/** Cost lines and salaries are monthly or per-job amounts, never this large. */
const MAX_LINE_AMOUNT = 100_000_000;

const moneySchema = z
  .union([
    z.number().nonnegative().max(MAX_MONEY),
    z
      .string()
      .trim()
      .regex(/^\d{1,10}(\.\d{1,2})?$/, "Invalid money amount"),
  ])
  .transform((value) =>
    typeof value === "number" ? value.toFixed(2) : value,
  );

const lineAmountSchema = z.number().min(0).max(MAX_LINE_AMOUNT);

const opexStaffRowSchema = z.object({
  id: z.string().trim().min(1).max(64),
  title: z.string().trim().max(200),
  salary: lineAmountSchema,
  epf: z.boolean(),
  socso: z.boolean(),
  eis: z.boolean(),
});

const opexLineSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().max(200),
  amount: lineAmountSchema,
});

/** Shape written by the Pricing page (`opexStateToPayload`); unknown keys are dropped. */
export const upsertOpexSchema = z.object({
  payload: z.object({
    staff: z.array(opexStaffRowSchema).max(200).default([]),
    linesByCategory: z
      .record(z.string().trim().min(1).max(64), z.array(opexLineSchema).max(200))
      .refine((value) => Object.keys(value).length <= 50, "Too many categories")
      .default({}),
  }),
});

export const upsertTargetsSchema = z.object({
  jobsPerMonth: z.number().int().min(0).max(10_000),
  avgPrice: moneySchema,
  profitGoal: moneySchema,
});

const directCostLineSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().max(200),
  amount: lineAmountSchema,
});

export const createSavedCalcSchema = z.object({
  name: z.string().trim().min(1).max(200),
  sellPrice: moneySchema,
  directCost: moneySchema,
  verdict: z.string().trim().max(32).optional().nullable(),
  directCosts: z.array(directCostLineSchema).max(100).optional().nullable(),
  notes: z.string().trim().max(8000).optional().nullable(),
  packageId: z.number().int().positive().optional().nullable(),
});

export const updateSavedCalcSchema = createSavedCalcSchema.partial();
