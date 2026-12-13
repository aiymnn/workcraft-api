import {
  and,
  count,
  eq,
  gt,
  inArray,
  isNull,
  like,
  min,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { db } from "../db/database.js";
import { clients } from "../db/schema/clients.js";
import { jobs, jobSessions } from "../db/schema/jobs.js";
import { payments } from "../db/schema/money.js";
import { paymentNotOnVoidInvoice } from "../lib/payment-filters.js";
import { diffChanges, recordAudit } from "../audit/audit.service.js";

/** Client fields shown in the audit trail. ID numbers (NRIC/SSM, TIN) are only flagged, never stored. */
const CLIENT_AUDIT_FIELDS = [
  "name",
  "phone",
  "email",
  "socialHandle",
  "address",
  "whatsappConsent",
] as const;
const CLIENT_ID_FIELDS = ["nricOrSsm", "tin"] as const;

function changedIdFields(
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
) {
  return CLIENT_ID_FIELDS.filter(
    (field) => (before?.[field] ?? null) !== (after?.[field] ?? null),
  );
}

export class ClientServiceError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = "ClientServiceError";
  }
}

export type ClientRecord = typeof clients.$inferSelect;

export type ClientWithStats = ClientRecord & {
  jobCount: number;
  lifetimePaid: number;
  soon: boolean;
  cameBack: boolean;
  nextSessionAt: string | null;
};

function emptyToNull(value: string | null | undefined) {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

async function attachClientStats(
  studioId: number,
  items: ClientRecord[],
): Promise<ClientWithStats[]> {
  if (items.length === 0) return [];

  const clientIds = items.map((c) => c.id);
  const now = new Date();

  const jobCountRows = await db
    .select({
      clientId: jobs.clientId,
      jobCount: count(),
    })
    .from(jobs)
    .where(
      and(eq(jobs.studioId, studioId), inArray(jobs.clientId, clientIds)),
    )
    .groupBy(jobs.clientId);

  const paidRows = await db
    .select({
      clientId: jobs.clientId,
      lifetimePaid: sql<string>`coalesce(sum(${payments.amount}), 0)`,
    })
    .from(payments)
    .innerJoin(jobs, eq(payments.jobId, jobs.id))
    .where(
      and(
        eq(payments.studioId, studioId),
        eq(payments.status, "PAID"),
        paymentNotOnVoidInvoice,
        inArray(jobs.clientId, clientIds),
      ),
    )
    .groupBy(jobs.clientId);

  const nextSessionRows = await db
    .select({
      clientId: jobs.clientId,
      nextSessionAt: min(jobSessions.startsAt),
    })
    .from(jobSessions)
    .innerJoin(jobs, eq(jobSessions.jobId, jobs.id))
    .where(
      and(
        eq(jobs.studioId, studioId),
        inArray(jobs.clientId, clientIds),
        gt(jobSessions.startsAt, now),
      ),
    )
    .groupBy(jobs.clientId);

  const jobCountByClient = new Map(
    jobCountRows.map((r) => [r.clientId, Number(r.jobCount)]),
  );
  const paidByClient = new Map(
    paidRows.map((r) => [r.clientId, Number(r.lifetimePaid) || 0]),
  );
  const nextByClient = new Map(
    nextSessionRows.map((r) => [
      r.clientId,
      r.nextSessionAt ? r.nextSessionAt.toISOString() : null,
    ]),
  );

  return items.map((client) => {
    const jobCount = jobCountByClient.get(client.id) ?? 0;
    const lifetimePaid = paidByClient.get(client.id) ?? 0;
    const nextSessionAt = nextByClient.get(client.id) ?? null;
    return {
      ...client,
      jobCount,
      lifetimePaid,
      soon: nextSessionAt != null,
      cameBack: jobCount >= 2,
      nextSessionAt,
    };
  });
}

export async function listClients(params: {
  studioId: number;
  page: number;
  pageSize: number;
  search?: string;
  includeRetired?: boolean;
}) {
  const page = Math.max(1, params.page);
  const pageSize = Math.min(100, Math.max(1, params.pageSize));
  const conditions: SQL[] = [eq(clients.studioId, params.studioId)];

  if (!params.includeRetired) {
    conditions.push(isNull(clients.retiredAt));
  }

  if (params.search) {
    const term = `%${params.search}%`;
    const searchCondition = or(
      like(clients.name, term),
      like(clients.email, term),
      like(clients.phone, term),
    );
    if (searchCondition) conditions.push(searchCondition);
  }

  const where = and(...conditions);
  const offset = (page - 1) * pageSize;

  const totalResult = await db
    .select({ total: count() })
    .from(clients)
    .where(where);

  const total = Number(totalResult[0]?.total ?? 0);

  const items = await db
    .select()
    .from(clients)
    .where(where)
    .orderBy(clients.name)
    .limit(pageSize)
    .offset(offset);

  const withStats = await attachClientStats(params.studioId, items);

  return {
    items: withStats,
    pagination: {
      page,
      pageSize,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / pageSize),
    },
  };
}

export async function getClient(studioId: number, id: number) {
  const rows = await db
    .select()
    .from(clients)
    .where(and(eq(clients.id, id), eq(clients.studioId, studioId)))
    .limit(1);

  const row = rows[0] ?? null;
  if (!row) return null;
  const [withStats] = await attachClientStats(studioId, [row]);
  return withStats ?? null;
}

export async function createClient(
  studioId: number,
  input: {
    name: string;
    phone?: string | null;
    email?: string | null;
    nricOrSsm?: string | null;
    tin?: string | null;
    socialHandle?: string | null;
    address?: string | null;
    whatsappConsent?: boolean;
  },
) {
  const name = input.name.trim();
  if (!name) {
    throw new ClientServiceError("Name is required.", 400);
  }

  const email = emptyToNull(input.email);

  const values = {
    studioId,
    name,
    phone: emptyToNull(input.phone),
    email,
    nricOrSsm: emptyToNull(input.nricOrSsm),
    tin: emptyToNull(input.tin),
    socialHandle: emptyToNull(input.socialHandle),
    address: emptyToNull(input.address),
    whatsappConsent: input.whatsappConsent ?? false,
  };
  const insertId = await db.transaction(async (tx) => {
    const result = await tx.insert(clients).values(values);
    const id = result[0].insertId;
    const idFields = changedIdFields(null, values);
    await recordAudit(tx, {
      studioId,
      action: "client.created",
      module: "clients",
      entityType: "client",
      entityId: id,
      entityLabel: name,
      summary: `Added client ${name}`,
      changes: diffChanges(null, values, CLIENT_AUDIT_FIELDS),
      metadata: idFields.length > 0 ? { idFieldsSet: idFields } : {},
    });
    return id;
  });

  const created = await getClient(studioId, insertId);
  if (!created) {
    throw new ClientServiceError("Failed to create client.", 500);
  }
  return created;
}

export async function updateClient(
  studioId: number,
  id: number,
  input: {
    name?: string;
    phone?: string | null;
    email?: string | null;
    nricOrSsm?: string | null;
    tin?: string | null;
    socialHandle?: string | null;
    address?: string | null;
    whatsappConsent?: boolean;
  },
) {
  const existing = await getClient(studioId, id);
  if (!existing) {
    throw new ClientServiceError("Client not found.", 404);
  }

  const updates: Partial<typeof clients.$inferInsert> = {};

  if (input.name !== undefined) {
    const name = input.name.trim();
    if (!name) throw new ClientServiceError("Name cannot be empty.", 400);
    updates.name = name;
  }
  if (input.phone !== undefined) updates.phone = emptyToNull(input.phone);
  if (input.email !== undefined) updates.email = emptyToNull(input.email);
  if (input.nricOrSsm !== undefined)
    updates.nricOrSsm = emptyToNull(input.nricOrSsm);
  if (input.tin !== undefined) updates.tin = emptyToNull(input.tin);
  if (input.socialHandle !== undefined)
    updates.socialHandle = emptyToNull(input.socialHandle);
  if (input.address !== undefined) updates.address = emptyToNull(input.address);
  if (input.whatsappConsent !== undefined)
    updates.whatsappConsent = input.whatsappConsent;

  if (Object.keys(updates).length === 0) {
    throw new ClientServiceError("At least one field is required to update.", 400);
  }

  await db.transaction(async (tx) => {
    await tx
      .update(clients)
      .set(updates)
      .where(and(eq(clients.id, id), eq(clients.studioId, studioId)));
    const after = { ...existing, ...updates };
    const changes = diffChanges(existing, after, CLIENT_AUDIT_FIELDS);
    const idFields = changedIdFields(existing, after);
    if (changes || idFields.length > 0) {
      await recordAudit(tx, {
        studioId,
        action: "client.updated",
        module: "clients",
        entityType: "client",
        entityId: id,
        entityLabel: after.name,
        summary: `Updated client ${after.name}`,
        changes,
        metadata: idFields.length > 0 ? { idFieldsChanged: idFields } : {},
      });
    }
  });

  const updated = await getClient(studioId, id);
  if (!updated) throw new ClientServiceError("Client not found.", 404);
  return updated;
}

export async function softDeleteClient(studioId: number, id: number) {
  const existing = await getClient(studioId, id);
  if (!existing) {
    throw new ClientServiceError("Client not found.", 404);
  }
  if (existing.retiredAt) {
    return existing;
  }

  // Archiving hides the client everywhere, with no restore in the app, so
  // never hide someone who still has a live booking.
  const [active] = await db
    .select({ total: count() })
    .from(jobs)
    .where(
      and(
        eq(jobs.studioId, studioId),
        eq(jobs.clientId, id),
        eq(jobs.status, "CONFIRMED"),
      ),
    );
  if (Number(active?.total ?? 0) > 0) {
    throw new ClientServiceError(
      "This client has confirmed jobs. Complete or cancel them before deleting the client.",
      409,
    );
  }

  await db.transaction(async (tx) => {
    await tx
      .update(clients)
      .set({ retiredAt: new Date() })
      .where(and(eq(clients.id, id), eq(clients.studioId, studioId)));
    await recordAudit(tx, {
      studioId,
      action: "client.archived",
      module: "clients",
      entityType: "client",
      entityId: id,
      entityLabel: existing.name,
      summary: `Archived client ${existing.name}`,
    });
  });

  const updated = await getClient(studioId, id);
  if (!updated) throw new ClientServiceError("Client not found.", 404);
  return updated;
}
