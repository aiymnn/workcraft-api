import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { db } from "../db/database.js";
import {
  pricingOpex,
  pricingSavedCalcs,
  pricingTargets,
} from "../db/schema/pricing.js";
import { diffChanges, recordAudit } from "../audit/audit.service.js";
import { expenses, payments } from "../db/schema/money.js";
import { jobs } from "../db/schema/jobs.js";
import { quotationLineItems } from "../db/schema/quotations.js";
import { packages } from "../db/schema/packages.js";
import { paymentNotOnVoidInvoice } from "../lib/payment-filters.js";

const TARGET_AUDIT_FIELDS = ["jobsPerMonth", "avgPrice", "profitGoal"] as const;
const SAVED_CALC_AUDIT_FIELDS = [
  "name",
  "sellPrice",
  "directCost",
  "verdict",
  "directCosts",
  "notes",
  "packageId",
] as const;

export type DirectCostLine = { id: string; name: string; amount: number };

export class PricingServiceError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = "PricingServiceError";
  }
}

function emptyToNull(value: string | null | undefined) {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/** The stored lump sum always matches the itemised lines when lines are sent. */
function directCostFromLines(
  lines: DirectCostLine[] | null | undefined,
  fallback: string,
) {
  if (!lines || lines.length === 0) return fallback;
  const cents = lines.reduce((sum, line) => sum + Math.round(line.amount * 100), 0);
  return (cents / 100).toFixed(2);
}

/**
 * A calculation may only link to a package of the same studio. A link this studio's
 * calculations already hold also passes, so a calculation whose package was deleted
 * since can still be duplicated (its real-job comparison keeps working).
 */
async function assertPackageInStudio(studioId: number, packageId: number) {
  const [owned, alreadyLinked] = await Promise.all([
    db
      .select({ id: packages.id })
      .from(packages)
      .where(and(eq(packages.id, packageId), eq(packages.studioId, studioId)))
      .limit(1),
    db
      .select({ id: pricingSavedCalcs.id })
      .from(pricingSavedCalcs)
      .where(
        and(
          eq(pricingSavedCalcs.packageId, packageId),
          eq(pricingSavedCalcs.studioId, studioId),
        ),
      )
      .limit(1),
  ]);
  if (!owned[0] && !alreadyLinked[0]) {
    throw new PricingServiceError("Package not found.", 400);
  }
}

export async function getOpex(studioId: number) {
  const rows = await db
    .select()
    .from(pricingOpex)
    .where(eq(pricingOpex.studioId, studioId))
    .orderBy(desc(pricingOpex.id))
    .limit(1);
  return rows[0] ?? null;
}

export async function upsertOpex(
  studioId: number,
  payload: Record<string, unknown>,
) {
  const existing = await getOpex(studioId);
  const before = (existing?.payload ?? null) as Record<string, unknown> | null;
  const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(payload)])];
  const id = await db.transaction(async (tx) => {
    let rowId: number;
    if (existing) {
      await tx
        .update(pricingOpex)
        .set({ payload })
        .where(eq(pricingOpex.id, existing.id));
      rowId = existing.id;
    } else {
      const result = await tx.insert(pricingOpex).values({ studioId, payload });
      rowId = result[0].insertId;
    }
    const changes = diffChanges(before, payload, keys);
    if (changes) {
      await recordAudit(tx, {
        studioId,
        action: "pricing.opex_updated",
        module: "pricing",
        entityType: "pricing_opex",
        entityId: rowId,
        entityLabel: "Operating costs",
        summary: "Updated operating costs",
        changes,
      });
    }
    return rowId;
  });
  const rows = await db
    .select()
    .from(pricingOpex)
    .where(eq(pricingOpex.id, id))
    .limit(1);
  return rows[0]!;
}

export async function getTargets(studioId: number) {
  const rows = await db
    .select()
    .from(pricingTargets)
    .where(eq(pricingTargets.studioId, studioId))
    .orderBy(desc(pricingTargets.id))
    .limit(1);
  return rows[0] ?? null;
}

export async function upsertTargets(
  studioId: number,
  input: { jobsPerMonth: number; avgPrice: string; profitGoal: string },
) {
  const existing = await getTargets(studioId);
  const values = {
    jobsPerMonth: input.jobsPerMonth,
    avgPrice: input.avgPrice,
    profitGoal: input.profitGoal,
  };
  const id = await db.transaction(async (tx) => {
    let rowId: number;
    if (existing) {
      await tx
        .update(pricingTargets)
        .set(values)
        .where(eq(pricingTargets.id, existing.id));
      rowId = existing.id;
    } else {
      const result = await tx
        .insert(pricingTargets)
        .values({ studioId, ...values });
      rowId = result[0].insertId;
    }
    const changes = diffChanges(existing, values, TARGET_AUDIT_FIELDS);
    if (changes) {
      await recordAudit(tx, {
        studioId,
        action: "pricing.targets_updated",
        module: "pricing",
        entityType: "pricing_targets",
        entityId: rowId,
        entityLabel: "Monthly targets",
        summary: "Updated monthly pricing targets",
        changes,
      });
    }
    return rowId;
  });
  const rows = await db
    .select()
    .from(pricingTargets)
    .where(eq(pricingTargets.id, id))
    .limit(1);
  return rows[0]!;
}

export async function listSavedCalcs(studioId: number) {
  return db
    .select()
    .from(pricingSavedCalcs)
    .where(eq(pricingSavedCalcs.studioId, studioId))
    .orderBy(desc(pricingSavedCalcs.id));
}

export async function getSavedCalc(studioId: number, id: number) {
  const rows = await db
    .select()
    .from(pricingSavedCalcs)
    .where(
      and(
        eq(pricingSavedCalcs.id, id),
        eq(pricingSavedCalcs.studioId, studioId),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

export async function createSavedCalc(
  studioId: number,
  input: {
    name: string;
    sellPrice: string;
    directCost: string;
    verdict?: string | null;
    directCosts?: DirectCostLine[] | null;
    notes?: string | null;
    packageId?: number | null;
  },
) {
  if (input.packageId != null) await assertPackageInStudio(studioId, input.packageId);
  const values = {
    studioId,
    name: input.name.trim(),
    sellPrice: input.sellPrice,
    directCost: directCostFromLines(input.directCosts, input.directCost),
    verdict: emptyToNull(input.verdict),
    directCosts: input.directCosts ?? null,
    notes: emptyToNull(input.notes),
    packageId: input.packageId ?? null,
  };
  const insertId = await db.transaction(async (tx) => {
    const result = await tx.insert(pricingSavedCalcs).values(values);
    const id = result[0].insertId;
    await recordAudit(tx, {
      studioId,
      action: "pricing_calc.created",
      module: "pricing",
      entityType: "pricing_calc",
      entityId: id,
      entityLabel: values.name,
      summary: `Saved price calculation "${values.name}"`,
      changes: diffChanges(null, values, SAVED_CALC_AUDIT_FIELDS),
    });
    return id;
  });
  const created = await getSavedCalc(studioId, insertId);
  if (!created) throw new PricingServiceError("Failed to save calculation.", 500);
  return created;
}

export async function updateSavedCalc(
  studioId: number,
  id: number,
  input: {
    name?: string;
    sellPrice?: string;
    directCost?: string;
    verdict?: string | null;
    directCosts?: DirectCostLine[] | null;
    notes?: string | null;
    packageId?: number | null;
  },
) {
  const existing = await getSavedCalc(studioId, id);
  if (!existing) throw new PricingServiceError("Saved calculation not found.", 404);

  const updates: Partial<typeof pricingSavedCalcs.$inferInsert> = {};
  if (input.name !== undefined) updates.name = input.name.trim();
  if (input.sellPrice !== undefined) updates.sellPrice = input.sellPrice;
  if (input.directCost !== undefined) updates.directCost = input.directCost;
  if (input.verdict !== undefined) updates.verdict = emptyToNull(input.verdict);
  if (input.directCosts !== undefined) {
    updates.directCosts = input.directCosts;
    if (input.directCosts && input.directCosts.length > 0) {
      updates.directCost = directCostFromLines(input.directCosts, existing.directCost);
    }
  }
  if (input.notes !== undefined) updates.notes = emptyToNull(input.notes);
  if (input.packageId !== undefined) {
    // Re-sending the current link is fine even if that package was deleted since.
    if (input.packageId != null && input.packageId !== existing.packageId) {
      await assertPackageInStudio(studioId, input.packageId);
    }
    updates.packageId = input.packageId;
  }

  if (Object.keys(updates).length === 0) {
    throw new PricingServiceError("At least one field is required to update.", 400);
  }

  await db.transaction(async (tx) => {
    await tx
      .update(pricingSavedCalcs)
      .set(updates)
      .where(
        and(
          eq(pricingSavedCalcs.id, id),
          eq(pricingSavedCalcs.studioId, studioId),
        ),
      );
    const changes = diffChanges(
      existing,
      { ...existing, ...updates },
      SAVED_CALC_AUDIT_FIELDS,
    );
    if (changes) {
      const label = updates.name ?? existing.name;
      await recordAudit(tx, {
        studioId,
        action: "pricing_calc.updated",
        module: "pricing",
        entityType: "pricing_calc",
        entityId: id,
        entityLabel: label,
        summary: `Updated price calculation "${label}"`,
        changes,
      });
    }
  });

  const updated = await getSavedCalc(studioId, id);
  if (!updated) throw new PricingServiceError("Saved calculation not found.", 404);
  return updated;
}

export async function deleteSavedCalc(studioId: number, id: number) {
  const existing = await getSavedCalc(studioId, id);
  if (!existing) throw new PricingServiceError("Saved calculation not found.", 404);
  await db.transaction(async (tx) => {
    await tx
      .delete(pricingSavedCalcs)
      .where(
        and(
          eq(pricingSavedCalcs.id, id),
          eq(pricingSavedCalcs.studioId, studioId),
        ),
      );
    await recordAudit(tx, {
      studioId,
      action: "pricing_calc.deleted",
      module: "pricing",
      entityType: "pricing_calc",
      entityId: id,
      entityLabel: existing.name,
      summary: `Deleted price calculation "${existing.name}"`,
      changes: diffChanges(existing, null, SAVED_CALC_AUDIT_FIELDS),
    });
  });
  return { id, deleted: true as const };
}

export type PackageActuals = {
  jobCount: number;
  avgCollected: number;
  avgExpenses: number;
  avgProfit: number;
};

/**
 * Real results for jobs sold with a Settings package: non-cancelled jobs whose quotation has a
 * line item for that package. Collected = PAID payments (void-invoice money excluded);
 * expenses = logged job expenses except owner drawings. Figures are per job, not per package,
 * because a job can contain several packages.
 */
export async function getPackageActuals(
  studioId: number,
  packageIds: number[],
): Promise<Map<number, PackageActuals>> {
  const result = new Map<number, PackageActuals>();
  if (packageIds.length === 0) return result;

  const links = await db
    .selectDistinct({
      packageId: quotationLineItems.packageId,
      jobId: jobs.id,
    })
    .from(quotationLineItems)
    .innerJoin(jobs, eq(jobs.quotationId, quotationLineItems.quotationId))
    .where(
      and(
        eq(jobs.studioId, studioId),
        ne(jobs.status, "CANCELLED"),
        inArray(quotationLineItems.packageId, packageIds),
      ),
    );
  if (links.length === 0) return result;

  const jobIds = [...new Set(links.map((l) => l.jobId))];
  const [paidRows, expenseRows] = await Promise.all([
    db
      .select({
        jobId: payments.jobId,
        total: sql<string>`COALESCE(SUM(${payments.amount}), 0)`,
      })
      .from(payments)
      .where(
        and(
          eq(payments.studioId, studioId),
          eq(payments.status, "PAID"),
          inArray(payments.jobId, jobIds),
          paymentNotOnVoidInvoice,
        ),
      )
      .groupBy(payments.jobId),
    db
      .select({
        jobId: expenses.jobId,
        total: sql<string>`COALESCE(SUM(${expenses.amount}), 0)`,
      })
      .from(expenses)
      .where(
        and(
          eq(expenses.studioId, studioId),
          inArray(expenses.jobId, jobIds),
          ne(expenses.taxBucket, "DRAWING"),
        ),
      )
      .groupBy(expenses.jobId),
  ]);
  const paidByJob = new Map(paidRows.map((r) => [r.jobId, Number(r.total)]));
  const spentByJob = new Map(expenseRows.map((r) => [r.jobId, Number(r.total)]));

  const jobsByPackage = new Map<number, number[]>();
  for (const link of links) {
    if (link.packageId == null) continue;
    const list = jobsByPackage.get(link.packageId) ?? [];
    list.push(link.jobId);
    jobsByPackage.set(link.packageId, list);
  }
  for (const [packageId, ids] of jobsByPackage) {
    const collected = ids.reduce((s, id) => s + (paidByJob.get(id) ?? 0), 0);
    const spent = ids.reduce((s, id) => s + (spentByJob.get(id) ?? 0), 0);
    const n = ids.length;
    result.set(packageId, {
      jobCount: n,
      avgCollected: collected / n,
      avgExpenses: spent / n,
      avgProfit: (collected - spent) / n,
    });
  }
  return result;
}

export async function getPricingHub(studioId: number) {
  const [opex, targets, calcs] = await Promise.all([
    getOpex(studioId),
    getTargets(studioId),
    listSavedCalcs(studioId),
  ]);
  const packageIds = [
    ...new Set(calcs.map((c) => c.packageId).filter((id): id is number => id != null)),
  ];
  const actuals = await getPackageActuals(studioId, packageIds);
  const savedCalcs = calcs.map((c) => ({
    ...c,
    actual: c.packageId != null ? (actuals.get(c.packageId) ?? null) : null,
  }));
  return { opex, targets, savedCalcs };
}
