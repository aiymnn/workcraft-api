import {
  and,
  asc,
  count,
  eq,
  gt,
  like,
  lt,
  ne,
  or,
  type SQL,
} from "drizzle-orm";
import { db } from "../db/database.js";
import { crewContacts } from "../db/schema/crew_contacts.js";
import { equipmentBookings } from "../db/schema/equipment_bookings.js";
import { equipmentAssets } from "../db/schema/equipment_assets.js";
import { jobSessions, jobs } from "../db/schema/jobs.js";
import type { equipmentStatuses } from "../schemas/equipment.schema.js";
import { diffChanges, recordAudit } from "../audit/audit.service.js";

const EQUIPMENT_AUDIT_FIELDS = [
  "name",
  "category",
  "serial",
  "status",
  "notes",
  "jobId",
  "crewContactId",
] as const;

export class EquipmentServiceError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = "EquipmentServiceError";
  }
}

export type EquipmentRecord = typeof equipmentAssets.$inferSelect;

type EquipmentStatus = (typeof equipmentStatuses)[number];

type EquipmentInput = {
  name?: string;
  category?: string | null;
  serial?: string | null;
  status?: EquipmentStatus;
  notes?: string | null;
  jobId?: number | null;
  crewContactId?: number | null;
};

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

function emptyToNull(value: string | null | undefined) {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/** A new job link must be this studio's job, and not a cancelled one. */
async function assertAssignableJob(studioId: number, jobId: number) {
  const rows = await db
    .select({ id: jobs.id, status: jobs.status })
    .from(jobs)
    .where(and(eq(jobs.id, jobId), eq(jobs.studioId, studioId)))
    .limit(1);
  if (!rows[0]) {
    throw new EquipmentServiceError("Job not found for this studio.", 400);
  }
  if (rows[0].status === "CANCELLED") {
    throw new EquipmentServiceError(
      "That job is cancelled. Pick an active job.",
      409,
    );
  }
}

/** A new crew link must be this studio's contact, and not a retired one. */
async function assertAssignableCrewContact(studioId: number, crewId: number) {
  const rows = await db
    .select({ id: crewContacts.id, retiredAt: crewContacts.retiredAt })
    .from(crewContacts)
    .where(
      and(eq(crewContacts.id, crewId), eq(crewContacts.studioId, studioId)),
    )
    .limit(1);
  if (!rows[0]) {
    throw new EquipmentServiceError(
      "Crew contact not found for this studio.",
      400,
    );
  }
  if (rows[0].retiredAt) {
    throw new EquipmentServiceError(
      "That crew contact is retired. Pick an active freelancer.",
      409,
    );
  }
}

/**
 * The status decides which link an asset keeps: On job needs a job, With crew
 * needs a crew contact, and every other status clears both. `input` holds what
 * the request sent; `current` what the asset has now (nothing, on create).
 */
function resolveAssignment(
  status: EquipmentStatus,
  input: { jobId?: number | null; crewContactId?: number | null },
  current: { jobId: number | null; crewContactId: number | null },
) {
  const jobId = input.jobId !== undefined ? input.jobId : current.jobId;
  const crewContactId =
    input.crewContactId !== undefined
      ? input.crewContactId
      : current.crewContactId;

  if (status !== "ON_JOB" && input.jobId != null) {
    throw status === "IN_REPAIR" || status === "RETIRED"
      ? new EquipmentServiceError(
          "Repairing or retired kit cannot be assigned to a job.",
          409,
        )
      : new EquipmentServiceError(
          "Only kit marked On job can be assigned to a job.",
          400,
        );
  }
  if (status !== "WITH_CREW" && input.crewContactId != null) {
    throw new EquipmentServiceError(
      "Only kit marked With crew can be assigned to a crew contact.",
      400,
    );
  }
  if (status === "ON_JOB" && jobId == null) {
    throw new EquipmentServiceError("Pick a job for kit that is on a job.", 400);
  }
  if (status === "WITH_CREW" && crewContactId == null) {
    throw new EquipmentServiceError(
      "Pick a crew contact for kit that is with crew.",
      400,
    );
  }

  return {
    jobId: status === "ON_JOB" ? jobId : null,
    crewContactId: status === "WITH_CREW" ? crewContactId : null,
  };
}

async function jobSessionWindow(jobId: number) {
  const sessions = await db
    .select({
      startsAt: jobSessions.startsAt,
      endsAt: jobSessions.endsAt,
    })
    .from(jobSessions)
    .where(eq(jobSessions.jobId, jobId))
    .orderBy(asc(jobSessions.startsAt));

  if (sessions.length === 0) {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    return { startsAt: start, endsAt: end };
  }

  const starts = sessions.map((s) => s.startsAt);
  const ends = sessions.map((s) => s.endsAt ?? s.startsAt);
  const startsAt = new Date(Math.min(...starts.map((d) => d.getTime())));
  const endsAt = new Date(Math.max(...ends.map((d) => d.getTime())));
  if (endsAt.getTime() <= startsAt.getTime()) {
    endsAt.setTime(startsAt.getTime() + 60 * 60 * 1000);
  }
  return { startsAt, endsAt };
}

async function findConflicts(
  studioId: number,
  assetId: number,
  startsAt: Date,
  endsAt: Date,
  excludeJobIds: (number | null | undefined)[] = [],
) {
  const conditions: SQL[] = [
    eq(equipmentBookings.studioId, studioId),
    eq(equipmentBookings.equipmentAssetId, assetId),
    lt(equipmentBookings.startsAt, endsAt),
    gt(equipmentBookings.endsAt, startsAt),
  ];
  for (const excludeJobId of excludeJobIds) {
    if (excludeJobId != null) {
      conditions.push(ne(equipmentBookings.jobId, excludeJobId));
    }
  }

  return db
    .select({
      jobId: equipmentBookings.jobId,
      jobNumber: jobs.number,
      startsAt: equipmentBookings.startsAt,
      endsAt: equipmentBookings.endsAt,
    })
    .from(equipmentBookings)
    .innerJoin(jobs, eq(equipmentBookings.jobId, jobs.id))
    .where(and(...conditions))
    .limit(5);
}

async function syncBookingForJob(
  studioId: number,
  assetId: number,
  jobId: number,
  tx: Tx,
  leavingJobId?: number | null,
) {
  const window = await jobSessionWindow(jobId);
  // The kit is leaving its previous job, so that job's booking isn't a clash.
  const conflicts = await findConflicts(
    studioId,
    assetId,
    window.startsAt,
    window.endsAt,
    [jobId, leavingJobId],
  );
  if (conflicts.length > 0) {
    const labels = conflicts
      .map((c) => c.jobNumber ?? `Job #${c.jobId}`)
      .join(", ");
    throw new EquipmentServiceError(
      `This kit overlaps another booking (${labels}).`,
      409,
    );
  }

  // One asset sits on one job at a time: replace whatever it was booked for.
  await clearBookingsForAsset(assetId, tx);

  await tx.insert(equipmentBookings).values({
    studioId,
    equipmentAssetId: assetId,
    jobId,
    sessionId: null,
    startsAt: window.startsAt,
    endsAt: window.endsAt,
  });
}

async function clearBookingsForAsset(assetId: number, tx: Tx) {
  await tx
    .delete(equipmentBookings)
    .where(eq(equipmentBookings.equipmentAssetId, assetId));
}

export async function listEquipment(params: {
  studioId: number;
  page: number;
  pageSize: number;
  search?: string;
  status?: EquipmentStatus;
}) {
  const page = Math.max(1, params.page);
  const pageSize = Math.min(100, Math.max(1, params.pageSize));
  const conditions: SQL[] = [eq(equipmentAssets.studioId, params.studioId)];

  if (params.status) {
    conditions.push(eq(equipmentAssets.status, params.status));
  }

  if (params.search) {
    const term = `%${params.search}%`;
    const searchCondition = or(
      like(equipmentAssets.name, term),
      like(equipmentAssets.category, term),
      like(equipmentAssets.serial, term),
    );
    if (searchCondition) conditions.push(searchCondition);
  }

  const where = and(...conditions);
  const offset = (page - 1) * pageSize;

  const totalResult = await db
    .select({ total: count() })
    .from(equipmentAssets)
    .where(where);

  const total = Number(totalResult[0]?.total ?? 0);

  const items = await db
    .select()
    .from(equipmentAssets)
    .where(where)
    .orderBy(asc(equipmentAssets.name), asc(equipmentAssets.id))
    .limit(pageSize)
    .offset(offset);

  return {
    items,
    pagination: {
      page,
      pageSize,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / pageSize),
    },
  };
}

export async function getEquipment(studioId: number, id: number) {
  const rows = await db
    .select()
    .from(equipmentAssets)
    .where(
      and(eq(equipmentAssets.id, id), eq(equipmentAssets.studioId, studioId)),
    )
    .limit(1);

  return rows[0] ?? null;
}

export async function createEquipment(studioId: number, input: EquipmentInput) {
  const name = (input.name ?? "").trim();
  if (!name) {
    throw new EquipmentServiceError("Name is required.", 400);
  }

  const status = input.status ?? "IN_STUDIO";
  const links = resolveAssignment(status, input, {
    jobId: null,
    crewContactId: null,
  });

  if (links.jobId != null) await assertAssignableJob(studioId, links.jobId);
  if (links.crewContactId != null) {
    await assertAssignableCrewContact(studioId, links.crewContactId);
  }

  const assetId = await db.transaction(async (tx) => {
    const values = {
      studioId,
      name,
      category: emptyToNull(input.category),
      serial: emptyToNull(input.serial),
      status,
      notes: emptyToNull(input.notes),
      jobId: links.jobId,
      crewContactId: links.crewContactId,
    };
    const result = await tx.insert(equipmentAssets).values(values);
    const id = result[0].insertId;
    if (links.jobId != null) {
      await syncBookingForJob(studioId, id, links.jobId, tx);
    }
    await recordAudit(tx, {
      studioId,
      action: "equipment.created",
      module: "equipment",
      entityType: "equipment",
      entityId: id,
      entityLabel: name,
      summary: `Added equipment ${name}`,
      changes: diffChanges(null, values, EQUIPMENT_AUDIT_FIELDS),
    });
    return id;
  });

  const created = await getEquipment(studioId, assetId);
  if (!created) {
    throw new EquipmentServiceError("Failed to create equipment asset.", 500);
  }
  return created;
}

export async function updateEquipment(
  studioId: number,
  id: number,
  input: EquipmentInput,
) {
  const existing = await getEquipment(studioId, id);
  if (!existing) {
    throw new EquipmentServiceError("Equipment asset not found.", 404);
  }

  if (Object.values(input).every((value) => value === undefined)) {
    throw new EquipmentServiceError(
      "At least one field is required to update.",
      400,
    );
  }

  const nextStatus = input.status ?? existing.status;
  const links = resolveAssignment(nextStatus, input, existing);

  // Only a link that changes is re-checked, so kit already on a job that was
  // later cancelled can still be renamed or moved off it.
  if (links.jobId != null && links.jobId !== existing.jobId) {
    await assertAssignableJob(studioId, links.jobId);
  }
  if (
    links.crewContactId != null &&
    links.crewContactId !== existing.crewContactId
  ) {
    await assertAssignableCrewContact(studioId, links.crewContactId);
  }

  const updates: Partial<typeof equipmentAssets.$inferInsert> = {};

  if (input.name !== undefined) {
    const name = input.name.trim();
    if (!name) throw new EquipmentServiceError("Name cannot be empty.", 400);
    updates.name = name;
  }
  if (input.category !== undefined)
    updates.category = emptyToNull(input.category);
  if (input.serial !== undefined) updates.serial = emptyToNull(input.serial);
  if (input.status !== undefined) updates.status = input.status;
  if (input.notes !== undefined) updates.notes = emptyToNull(input.notes);
  // Always written, so a status change also drops the link it no longer allows.
  updates.jobId = links.jobId;
  updates.crewContactId = links.crewContactId;

  await db.transaction(async (tx) => {
    await tx
      .update(equipmentAssets)
      .set(updates)
      .where(
        and(eq(equipmentAssets.id, id), eq(equipmentAssets.studioId, studioId)),
      );

    if (links.jobId != null) {
      await syncBookingForJob(studioId, id, links.jobId, tx, existing.jobId);
    } else {
      await clearBookingsForAsset(id, tx);
    }

    const changes = diffChanges(
      existing,
      { ...existing, ...updates },
      EQUIPMENT_AUDIT_FIELDS,
    );
    if (changes) {
      const label = updates.name ?? existing.name;
      await recordAudit(tx, {
        studioId,
        action: "equipment.updated",
        module: "equipment",
        entityType: "equipment",
        entityId: id,
        entityLabel: label,
        summary: changes.status
          ? `Moved ${label} from ${String(changes.status.from)} to ${String(changes.status.to)}`
          : `Updated equipment ${label}`,
        changes,
      });
    }
  });

  const updated = await getEquipment(studioId, id);
  if (!updated) {
    throw new EquipmentServiceError("Equipment asset not found.", 404);
  }
  return updated;
}

export async function deleteEquipment(studioId: number, id: number) {
  const existing = await getEquipment(studioId, id);
  if (!existing) {
    throw new EquipmentServiceError("Equipment asset not found.", 404);
  }

  await db.transaction(async (tx) => {
    await clearBookingsForAsset(id, tx);
    await tx
      .delete(equipmentAssets)
      .where(
        and(eq(equipmentAssets.id, id), eq(equipmentAssets.studioId, studioId)),
      );
    await recordAudit(tx, {
      studioId,
      action: "equipment.deleted",
      module: "equipment",
      entityType: "equipment",
      entityId: id,
      entityLabel: existing.name,
      summary: `Deleted equipment ${existing.name}`,
      changes: diffChanges(existing, null, EQUIPMENT_AUDIT_FIELDS),
    });
  });

  return { id, deleted: true as const };
}

/** Exposed for diagnostics / future availability UI. */
export async function listEquipmentConflicts(
  studioId: number,
  assetId: number,
  startsAt: Date,
  endsAt: Date,
  excludeJobId?: number | null,
) {
  return findConflicts(studioId, assetId, startsAt, endsAt, [excludeJobId]);
}
