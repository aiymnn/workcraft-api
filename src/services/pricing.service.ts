import { and, desc, eq } from "drizzle-orm";
import { db } from "../db/database.js";
import {
  pricingOpex,
  pricingSavedCalcs,
  pricingTargets,
} from "../db/schema/pricing.js";
import { diffChanges, recordAudit } from "../audit/audit.service.js";

const TARGET_AUDIT_FIELDS = ["jobsPerMonth", "avgPrice", "profitGoal"] as const;
const SAVED_CALC_AUDIT_FIELDS = [
  "name",
  "sellPrice",
  "directCost",
  "verdict",
  "notes",
  "packageId",
] as const;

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
    notes?: string | null;
    packageId?: number | null;
  },
) {
  const values = {
    studioId,
    name: input.name.trim(),
    sellPrice: input.sellPrice,
    directCost: input.directCost,
    verdict: emptyToNull(input.verdict),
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
  if (input.notes !== undefined) updates.notes = emptyToNull(input.notes);
  if (input.packageId !== undefined) updates.packageId = input.packageId;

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

export async function getPricingHub(studioId: number) {
  const [opex, targets, calcs] = await Promise.all([
    getOpex(studioId),
    getTargets(studioId),
    listSavedCalcs(studioId),
  ]);
  return { opex, targets, savedCalcs: calcs };
}
