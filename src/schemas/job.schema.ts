import * as z from "zod";

const optionalDateTime = z
  .union([z.string().datetime({ offset: true }), z.string().min(1), z.null()])
  .optional()
  .nullable();

/** Optional delivery link: empty is fine; otherwise a full http(s) URL. */
const optionalLinkSchema = z
  .string()
  .trim()
  .max(512)
  .refine(
    (value) => value === "" || /^https?:\/\/[^\s/$.?#][^\s]*$/i.test(value),
    "Enter a full link starting with https://",
  )
  .optional()
  .nullable();

const requiredDateTime = z.union([
  z.string().datetime({ offset: true }),
  z.string().min(1),
]);

export const jobStatuses = ["CONFIRMED", "COMPLETED", "CANCELLED"] as const;
export const deliverableStatuses = [
  "PENDING",
  "IN_PROGRESS",
  "DELIVERED",
] as const;
export const jobContractStatuses = ["DRAFT", "SENT", "SIGNED"] as const;
export const checklistPhases = ["BEFORE", "ON_DAY", "AFTER"] as const;

export const sessionCrewSchema = z
  .object({
    studioMemberId: z.number().int().positive().optional().nullable(),
    crewContactId: z.number().int().positive().optional().nullable(),
    crewRoleItemId: z.number().int().positive().optional().nullable(),
    feeAmount: z
      .union([z.string(), z.number(), z.null()])
      .optional()
      .nullable()
      .refine(
        (value) =>
          value === undefined ||
          value === null ||
          value === "" ||
          (Number.isFinite(Number(value)) && Number(value) >= 0),
        { message: "Fee must be a non-negative number." },
      )
      .transform((value) => {
        if (value === undefined || value === null || value === "") return null;
        return Number(value).toFixed(2);
      }),
  })
  .refine(
    (row) => row.studioMemberId != null || row.crewContactId != null,
    { message: "Crew row needs a studio member or crew contact." },
  );

/** One session's crew: the same person can only be booked once. */
const sessionCrewListSchema = z
  .array(sessionCrewSchema)
  .max(50)
  .superRefine((rows, ctx) => {
    const seen = new Set<string>();
    rows.forEach((row, index) => {
      const key =
        row.studioMemberId != null
          ? `member:${row.studioMemberId}`
          : `contact:${row.crewContactId}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: [index],
          message: "This person is already on this session's crew.",
        });
      }
      seen.add(key);
    });
  });

export const jobSessionSchema = z.object({
  ceremonyTypeItemId: z.number().int().positive().optional().nullable(),
  label: z.string().trim().max(200).optional().nullable(),
  startsAt: requiredDateTime,
  endsAt: optionalDateTime,
  venue: z.string().trim().max(255).optional().nullable(),
  crew: sessionCrewListSchema.optional(),
});

export const checklistItemSchema = z.object({
  label: z.string().trim().min(1).max(255),
  phase: z.enum(checklistPhases),
  done: z.boolean().optional(),
  sortOrder: z.number().int().min(0).optional(),
});

export const deliverableSchema = z.object({
  title: z.string().trim().min(1).max(255),
  status: z.enum(deliverableStatuses).optional(),
  clientVisible: z.boolean().optional(),
  url: optionalLinkSchema,
  sortOrder: z.number().int().min(0).optional(),
});

export const jobContractSchema = z.object({
  name: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(100_000),
  status: z.enum(jobContractStatuses).optional(),
});

export const createJobSchema = z.object({
  clientId: z.number().int().positive(),
  quotationId: z.number().int().positive().optional().nullable(),
  status: z.enum(jobStatuses).optional(),
  jobTypeItemId: z.number().int().positive().optional().nullable(),
  leadSourceItemId: z.number().int().positive().optional().nullable(),
  cancelReasonItemId: z.number().int().positive().optional().nullable(),
  notes: z.string().trim().max(8000).optional().nullable(),
  sessions: z.array(jobSessionSchema).max(50).optional(),
  checklistItems: z.array(checklistItemSchema).max(200).optional(),
  deliverables: z.array(deliverableSchema).max(100).optional(),
  contracts: z.array(jobContractSchema).max(20).optional(),
});

export const updateJobSchema = z.object({
  clientId: z.number().int().positive().optional(),
  quotationId: z.number().int().positive().optional().nullable(),
  status: z.enum(jobStatuses).optional(),
  jobTypeItemId: z.number().int().positive().optional().nullable(),
  leadSourceItemId: z.number().int().positive().optional().nullable(),
  cancelReasonItemId: z.number().int().positive().optional().nullable(),
  notes: z.string().trim().max(8000).optional().nullable(),
  sessions: z.array(jobSessionSchema).max(50).optional(),
  checklistItems: z.array(checklistItemSchema).max(200).optional(),
  deliverables: z.array(deliverableSchema).max(100).optional(),
  contracts: z.array(jobContractSchema).max(20).optional(),
});

export const patchChecklistItemSchema = z.object({
  done: z.boolean().optional(),
  label: z.string().trim().min(1).max(255).optional(),
  phase: z.enum(checklistPhases).optional(),
  sortOrder: z.number().int().min(0).optional(),
});

export const patchDeliverableSchema = z.object({
  title: z.string().trim().min(1).max(255).optional(),
  status: z.enum(deliverableStatuses).optional(),
  clientVisible: z.boolean().optional(),
  url: optionalLinkSchema,
  sortOrder: z.number().int().min(0).optional(),
});

/** Replace crew on one session (optionally copy to every session on the job). */
export const replaceSessionCrewSchema = z.object({
  crew: sessionCrewListSchema,
  applyToAll: z.boolean().optional().default(false),
});

export type CreateJobBody = z.infer<typeof createJobSchema>;
export type UpdateJobBody = z.infer<typeof updateJobSchema>;
export type ReplaceSessionCrewBody = z.infer<typeof replaceSessionCrewSchema>;
