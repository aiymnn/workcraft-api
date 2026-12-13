import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  like,
  lte,
  ne,
  or,
  type SQL,
} from "drizzle-orm";
import { db } from "../db/database.js";
import { clients } from "../db/schema/clients.js";
import { invoices, payments } from "../db/schema/money.js";
import { quotations } from "../db/schema/quotations.js";
import { studioMembers } from "../db/schema/studio_members.js";
import { crewContacts } from "../db/schema/crew_contacts.js";
import {
  jobChecklistItems,
  jobContracts,
  jobDeliverables,
  jobSessions,
  jobs,
  sessionCrew,
} from "../db/schema/jobs.js";
import { diffChanges, recordAudit } from "../audit/audit.service.js";

/** Job fields kept in the audit trail (nested lists are summarised separately). */
const JOB_AUDIT_FIELDS = [
  "clientId",
  "quotationId",
  "status",
  "jobTypeItemId",
  "leadSourceItemId",
  "cancelReasonItemId",
  "notes",
] as const;

function crewAuditRows(
  crew: ReadonlyArray<{
    studioMemberId?: number | null;
    crewContactId?: number | null;
    crewRoleItemId?: number | null;
    feeAmount?: string | null;
  }>,
) {
  return crew.map((row) => ({
    studioMemberId: row.studioMemberId ?? null,
    crewContactId: row.crewContactId ?? null,
    crewRoleItemId: row.crewRoleItemId ?? null,
    feeAmount: row.feeAmount ?? null,
  }));
}

export class JobServiceError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = "JobServiceError";
  }
}

type CrewInput = {
  studioMemberId?: number | null;
  crewContactId?: number | null;
  crewRoleItemId?: number | null;
  feeAmount?: string | null;
};

type SessionInput = {
  ceremonyTypeItemId?: number | null;
  label?: string | null;
  startsAt: string;
  endsAt?: string | null;
  venue?: string | null;
  crew?: CrewInput[];
};

type ChecklistInput = {
  label: string;
  phase: "BEFORE" | "ON_DAY" | "AFTER";
  done?: boolean;
  sortOrder?: number;
};

type DeliverableInput = {
  title: string;
  status?: "PENDING" | "IN_PROGRESS" | "DELIVERED";
  clientVisible?: boolean;
  url?: string | null;
  sortOrder?: number;
};

type ContractInput = {
  name: string;
  body: string;
  status?: "DRAFT" | "SENT" | "SIGNED";
};

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

function emptyToNull(value: string | null | undefined) {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function parseDate(value: string | null | undefined, required = false): Date | null {
  if (value === undefined || value === null || value === "") {
    if (required) throw new JobServiceError("Session start time is required.", 400);
    return null;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new JobServiceError("Invalid date value.", 400);
  }
  return date;
}

export function formatJobNumber(id: number, at = new Date()) {
  return `JOB-${at.getFullYear()}-${String(id).padStart(4, "0")}`;
}

async function assertClientInStudio(studioId: number, clientId: number) {
  const rows = await db
    .select({ id: clients.id, retiredAt: clients.retiredAt })
    .from(clients)
    .where(and(eq(clients.id, clientId), eq(clients.studioId, studioId)))
    .limit(1);
  if (!rows[0]) {
    throw new JobServiceError("Client not found in this studio.", 400);
  }
  // Archived clients are hidden from every picker; new work can't land on them.
  if (rows[0].retiredAt) {
    throw new JobServiceError("This client was archived. Pick an active client.", 400);
  }
}

async function assertQuotationInStudio(
  studioId: number,
  quotationId: number | null | undefined,
  currentJobId?: number,
) {
  if (quotationId == null) return;
  const rows = await db
    .select({ id: quotations.id })
    .from(quotations)
    .where(
      and(eq(quotations.id, quotationId), eq(quotations.studioId, studioId)),
    )
    .limit(1);
  if (!rows[0]) {
    throw new JobServiceError("Quotation not found in this studio.", 400);
  }
  // One quotation books one job (unique key): say so instead of a 500.
  const [owner] = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.quotationId, quotationId), eq(jobs.studioId, studioId)))
    .limit(1);
  if (owner && owner.id !== currentJobId) {
    throw new JobServiceError(
      "That quotation is already linked to another job.",
      409,
    );
  }
}

async function assertCrewRefs(studioId: number, crew: CrewInput[]) {
  for (const row of crew) {
    if (row.studioMemberId != null) {
      const members = await db
        .select({ id: studioMembers.id })
        .from(studioMembers)
        .where(
          and(
            eq(studioMembers.id, row.studioMemberId),
            eq(studioMembers.studioId, studioId),
          ),
        )
        .limit(1);
      if (!members[0]) {
        throw new JobServiceError("Studio member not found for crew row.", 400);
      }
    }
    if (row.crewContactId != null) {
      const contacts = await db
        .select({ id: crewContacts.id })
        .from(crewContacts)
        .where(
          and(
            eq(crewContacts.id, row.crewContactId),
            eq(crewContacts.studioId, studioId),
          ),
        )
        .limit(1);
      if (!contacts[0]) {
        throw new JobServiceError("Crew contact not found for crew row.", 400);
      }
    }
  }
}

type PreviousSessionCrew = {
  startsAt: Date;
  crew: (typeof sessionCrew.$inferSelect)[];
};

function sessionStartKey(value: Date | string) {
  const date = value instanceof Date ? value : new Date(value);
  return date.getTime();
}

function feeKey(value: string | null | undefined) {
  if (value == null || value === "") return "";
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(2) : String(value);
}

function matchPreviousCrew(
  previous: (typeof sessionCrew.$inferSelect)[],
  row: CrewInput,
) {
  return previous.find((existing) => {
    if (row.studioMemberId != null) {
      return existing.studioMemberId === row.studioMemberId;
    }
    if (row.crewContactId != null) {
      return existing.crewContactId === row.crewContactId;
    }
    return false;
  });
}

function assertPaidCrewKept(
  previous: (typeof sessionCrew.$inferSelect)[],
  next: CrewInput[],
  context: string,
) {
  const paid = previous.filter((row) => row.paidAt != null);
  for (const row of paid) {
    const kept = next.some((candidate) => {
      const samePerson =
        (row.studioMemberId != null &&
          candidate.studioMemberId === row.studioMemberId) ||
        (row.crewContactId != null &&
          candidate.crewContactId === row.crewContactId);
      return samePerson && feeKey(candidate.feeAmount) === feeKey(row.feeAmount);
    });
    if (!kept) {
      throw new JobServiceError(
        `${context} Already-paid crew must stay on the session with the same fee — money history depends on it.`,
        409,
      );
    }
  }
}

async function insertSessions(
  jobId: number,
  sessions: SessionInput[],
  studioId: number,
  tx: Tx,
  previousSessions: PreviousSessionCrew[] = [],
) {
  for (const session of sessions) {
    await assertCrewRefs(studioId, session.crew ?? []);
    const startsAt = parseDate(session.startsAt, true)!;
    const previousCrew =
      previousSessions.find(
        (row) => sessionStartKey(row.startsAt) === sessionStartKey(startsAt),
      )?.crew ?? [];
    const crew = session.crew ?? [];
    assertPaidCrewKept(
      previousCrew,
      crew,
      "Cannot drop or change paid crew while updating sessions.",
    );

    const result = await tx.insert(jobSessions).values({
      jobId,
      ceremonyTypeItemId: session.ceremonyTypeItemId ?? null,
      label: emptyToNull(session.label),
      startsAt,
      endsAt: parseDate(session.endsAt),
      venue: emptyToNull(session.venue),
    });
    const sessionId = result[0].insertId;
    if (crew.length > 0) {
      await tx.insert(sessionCrew).values(
        crew.map((row) => {
          const prev = matchPreviousCrew(previousCrew, row);
          const nextFee = row.feeAmount ?? null;
          const keepPaid =
            prev != null &&
            prev.paidAt != null &&
            feeKey(prev.feeAmount) === feeKey(nextFee);
          return {
            sessionId,
            studioMemberId: row.studioMemberId ?? null,
            crewContactId: row.crewContactId ?? null,
            crewRoleItemId: row.crewRoleItemId ?? null,
            feeAmount: nextFee,
            paidAt: keepPaid ? prev.paidAt : null,
            expenseId: keepPaid ? prev.expenseId : null,
          };
        }),
      );
    }
  }
}

async function insertChecklist(
  jobId: number,
  items: ChecklistInput[],
  tx: Tx,
) {
  if (items.length === 0) return;
  await tx.insert(jobChecklistItems).values(
    items.map((item, index) => ({
      jobId,
      label: item.label.trim(),
      phase: item.phase,
      doneAt: item.done ? new Date() : null,
      sortOrder: item.sortOrder ?? index,
    })),
  );
}

async function insertDeliverables(
  jobId: number,
  items: DeliverableInput[],
  tx: Tx,
) {
  if (items.length === 0) return;
  await tx.insert(jobDeliverables).values(
    items.map((item, index) => ({
      jobId,
      title: item.title.trim(),
      status: item.status ?? "PENDING",
      clientVisible: item.clientVisible ?? false,
      url: emptyToNull(item.url),
      sortOrder: item.sortOrder ?? index,
    })),
  );
}

async function insertContracts(
  jobId: number,
  items: ContractInput[],
  tx: Tx,
) {
  if (items.length === 0) return;
  await tx.insert(jobContracts).values(
    items.map((item) => ({
      jobId,
      name: item.name.trim(),
      body: item.body,
      status: item.status ?? "DRAFT",
    })),
  );
}

async function loadNested(jobIds: number[]) {
  const sessionsByJob = new Map<number, (typeof jobSessions.$inferSelect)[]>();
  const crewBySession = new Map<number, (typeof sessionCrew.$inferSelect)[]>();
  const checklistByJob = new Map<
    number,
    (typeof jobChecklistItems.$inferSelect)[]
  >();
  const deliverablesByJob = new Map<
    number,
    (typeof jobDeliverables.$inferSelect)[]
  >();
  const contractsByJob = new Map<number, (typeof jobContracts.$inferSelect)[]>();

  if (jobIds.length === 0) {
    return {
      sessionsByJob,
      crewBySession,
      checklistByJob,
      deliverablesByJob,
      contractsByJob,
    };
  }

  const [sessions, checklists, deliverables, contracts] = await Promise.all([
    db
      .select()
      .from(jobSessions)
      .where(inArray(jobSessions.jobId, jobIds))
      .orderBy(asc(jobSessions.startsAt), asc(jobSessions.id)),
    db
      .select()
      .from(jobChecklistItems)
      .where(inArray(jobChecklistItems.jobId, jobIds))
      .orderBy(asc(jobChecklistItems.sortOrder), asc(jobChecklistItems.id)),
    db
      .select()
      .from(jobDeliverables)
      .where(inArray(jobDeliverables.jobId, jobIds))
      .orderBy(asc(jobDeliverables.sortOrder), asc(jobDeliverables.id)),
    db
      .select()
      .from(jobContracts)
      .where(inArray(jobContracts.jobId, jobIds))
      .orderBy(asc(jobContracts.id)),
  ]);

  for (const row of sessions) {
    const list = sessionsByJob.get(row.jobId) ?? [];
    list.push(row);
    sessionsByJob.set(row.jobId, list);
  }
  for (const row of checklists) {
    const list = checklistByJob.get(row.jobId) ?? [];
    list.push(row);
    checklistByJob.set(row.jobId, list);
  }
  for (const row of deliverables) {
    const list = deliverablesByJob.get(row.jobId) ?? [];
    list.push(row);
    deliverablesByJob.set(row.jobId, list);
  }
  for (const row of contracts) {
    const list = contractsByJob.get(row.jobId) ?? [];
    list.push(row);
    contractsByJob.set(row.jobId, list);
  }

  const sessionIds = sessions.map((s) => s.id);
  if (sessionIds.length > 0) {
    const crewRows = await db
      .select()
      .from(sessionCrew)
      .where(inArray(sessionCrew.sessionId, sessionIds))
      .orderBy(asc(sessionCrew.id));
    for (const row of crewRows) {
      const list = crewBySession.get(row.sessionId) ?? [];
      list.push(row);
      crewBySession.set(row.sessionId, list);
    }
  }

  return {
    sessionsByJob,
    crewBySession,
    checklistByJob,
    deliverablesByJob,
    contractsByJob,
  };
}

function attachDetail(
  job: typeof jobs.$inferSelect,
  client: {
    id: number;
    name: string;
    phone: string | null;
    email: string | null;
  } | null,
  nested: Awaited<ReturnType<typeof loadNested>>,
) {
  const sessions = (nested.sessionsByJob.get(job.id) ?? []).map((session) => ({
    ...session,
    crew: nested.crewBySession.get(session.id) ?? [],
  }));

  return {
    ...job,
    client,
    sessions,
    checklistItems: nested.checklistByJob.get(job.id) ?? [],
    deliverables: nested.deliverablesByJob.get(job.id) ?? [],
    contracts: nested.contractsByJob.get(job.id) ?? [],
    sessionsCount: sessions.length,
    nextSessionAt: sessions[0]?.startsAt ?? null,
  };
}

export async function listJobs(params: {
  studioId: number;
  page: number;
  pageSize: number;
  status?: (typeof jobs.$inferSelect)["status"];
  search?: string;
  clientId?: number;
}) {
  const page = Math.max(1, params.page);
  const pageSize = Math.min(100, Math.max(1, params.pageSize));
  const conditions: SQL[] = [eq(jobs.studioId, params.studioId)];

  if (params.status) conditions.push(eq(jobs.status, params.status));
  if (params.clientId !== undefined) {
    conditions.push(eq(jobs.clientId, params.clientId));
  }

  if (params.search) {
    const term = `%${params.search}%`;
    const searchCondition = or(
      like(jobs.number, term),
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
    .from(jobs)
    .innerJoin(clients, eq(jobs.clientId, clients.id))
    .where(where);
  const total = Number(totalResult[0]?.total ?? 0);

  const rows = await db
    .select({
      job: jobs,
      clientId: clients.id,
      clientName: clients.name,
      clientPhone: clients.phone,
      clientEmail: clients.email,
    })
    .from(jobs)
    .innerJoin(clients, eq(jobs.clientId, clients.id))
    .where(where)
    .orderBy(desc(jobs.id))
    .limit(pageSize)
    .offset(offset);

  const nested = await loadNested(rows.map((r) => r.job.id));
  const items = rows.map((row) =>
    attachDetail(
      row.job,
      {
        id: row.clientId,
        name: row.clientName,
        phone: row.clientPhone,
        email: row.clientEmail,
      },
      nested,
    ),
  );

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

export async function getJob(studioId: number, id: number) {
  const rows = await db
    .select({
      job: jobs,
      clientId: clients.id,
      clientName: clients.name,
      clientPhone: clients.phone,
      clientEmail: clients.email,
    })
    .from(jobs)
    .innerJoin(clients, eq(jobs.clientId, clients.id))
    .where(and(eq(jobs.id, id), eq(jobs.studioId, studioId)))
    .limit(1);

  const row = rows[0];
  if (!row) return null;

  const nested = await loadNested([row.job.id]);
  return attachDetail(
    row.job,
    {
      id: row.clientId,
      name: row.clientName,
      phone: row.clientPhone,
      email: row.clientEmail,
    },
    nested,
  );
}

export async function createJob(
  studioId: number,
  input: {
    clientId: number;
    quotationId?: number | null;
    status?: "CONFIRMED" | "COMPLETED" | "CANCELLED";
    jobTypeItemId?: number | null;
    leadSourceItemId?: number | null;
    cancelReasonItemId?: number | null;
    notes?: string | null;
    sessions?: SessionInput[];
    checklistItems?: ChecklistInput[];
    deliverables?: DeliverableInput[];
    contracts?: ContractInput[];
  },
) {
  await assertClientInStudio(studioId, input.clientId);
  await assertQuotationInStudio(studioId, input.quotationId);

  const jobId = await db.transaction(async (tx) => {
    const result = await tx.insert(jobs).values({
      studioId,
      clientId: input.clientId,
      quotationId: input.quotationId ?? null,
      status: input.status ?? "CONFIRMED",
      jobTypeItemId: input.jobTypeItemId ?? null,
      leadSourceItemId: input.leadSourceItemId ?? null,
      cancelReasonItemId: input.cancelReasonItemId ?? null,
      notes: emptyToNull(input.notes),
    });
    const id = result[0].insertId;
    await tx
      .update(jobs)
      .set({ number: formatJobNumber(id) })
      .where(eq(jobs.id, id));

    await insertSessions(id, input.sessions ?? [], studioId, tx);
    await insertChecklist(id, input.checklistItems ?? [], tx);
    await insertDeliverables(id, input.deliverables ?? [], tx);
    await insertContracts(id, input.contracts ?? [], tx);
    const number = formatJobNumber(id);
    await recordAudit(tx, {
      studioId,
      action: "job.created",
      module: "jobs",
      entityType: "job",
      entityId: id,
      entityLabel: number,
      summary: `Created job ${number}`,
      changes: diffChanges(
        null,
        {
          clientId: input.clientId,
          quotationId: input.quotationId ?? null,
          status: input.status ?? "CONFIRMED",
          jobTypeItemId: input.jobTypeItemId ?? null,
          leadSourceItemId: input.leadSourceItemId ?? null,
          cancelReasonItemId: input.cancelReasonItemId ?? null,
          notes: emptyToNull(input.notes),
        },
        JOB_AUDIT_FIELDS,
      ),
      metadata: {
        sessions: input.sessions?.length ?? 0,
        checklistItems: input.checklistItems?.length ?? 0,
        deliverables: input.deliverables?.length ?? 0,
        contracts: input.contracts?.length ?? 0,
      },
    });
    return id;
  });

  const created = await getJob(studioId, jobId);
  if (!created) throw new JobServiceError("Failed to create job.", 500);
  return created;
}

export async function updateJob(
  studioId: number,
  id: number,
  input: {
    clientId?: number;
    quotationId?: number | null;
    status?: "CONFIRMED" | "COMPLETED" | "CANCELLED";
    jobTypeItemId?: number | null;
    leadSourceItemId?: number | null;
    cancelReasonItemId?: number | null;
    notes?: string | null;
    sessions?: SessionInput[];
    checklistItems?: ChecklistInput[];
    deliverables?: DeliverableInput[];
    contracts?: ContractInput[];
  },
) {
  const existing = await getJob(studioId, id);
  if (!existing) throw new JobServiceError("Job not found.", 404);

  if (input.clientId !== undefined && input.clientId !== existing.clientId) {
    await assertClientInStudio(studioId, input.clientId);
    // Invoices and the source quotation name the client: moving the job to
    // someone else would leave them billing the wrong person.
    const [billed] = await db
      .select({ id: invoices.id })
      .from(invoices)
      .where(
        and(
          eq(invoices.studioId, studioId),
          eq(invoices.jobId, id),
          ne(invoices.status, "VOID"),
        ),
      )
      .limit(1);
    if (billed || existing.quotationId != null) {
      throw new JobServiceError(
        "This job already has an invoice or a quotation for this client, so the client can't change. Cancel it and book the new client separately.",
        409,
      );
    }
  }
  if (input.quotationId !== undefined) {
    await assertQuotationInStudio(studioId, input.quotationId, id);
  }

  const hasNested =
    input.sessions !== undefined ||
    input.checklistItems !== undefined ||
    input.deliverables !== undefined ||
    input.contracts !== undefined;

  const updates: Partial<typeof jobs.$inferInsert> = {};
  if (input.clientId !== undefined) updates.clientId = input.clientId;
  if (input.quotationId !== undefined) updates.quotationId = input.quotationId;
  if (input.status !== undefined) updates.status = input.status;
  if (input.jobTypeItemId !== undefined)
    updates.jobTypeItemId = input.jobTypeItemId;
  if (input.leadSourceItemId !== undefined)
    updates.leadSourceItemId = input.leadSourceItemId;
  if (input.cancelReasonItemId !== undefined)
    updates.cancelReasonItemId = input.cancelReasonItemId;
  if (input.notes !== undefined) updates.notes = emptyToNull(input.notes);

  if (Object.keys(updates).length === 0 && !hasNested) {
    throw new JobServiceError("At least one field is required to update.", 400);
  }

  await db.transaction(async (tx) => {
    if (Object.keys(updates).length > 0) {
      await tx
        .update(jobs)
        .set(updates)
        .where(and(eq(jobs.id, id), eq(jobs.studioId, studioId)));
    }

    if (hasNested) {
      // Replace only provided collections; clear all then reinsert provided ones
      // and leave omitted collections untouched via selective clear
      if (input.sessions !== undefined) {
        const previousSessions: PreviousSessionCrew[] = existing.sessions.map(
          (session) => ({
            startsAt:
              session.startsAt instanceof Date
                ? session.startsAt
                : new Date(session.startsAt),
            crew: session.crew,
          }),
        );

        for (const previous of previousSessions) {
          const paid = previous.crew.filter((row) => row.paidAt != null);
          if (paid.length === 0) continue;
          const stillPresent = input.sessions.some(
            (session) =>
              sessionStartKey(session.startsAt) ===
              sessionStartKey(previous.startsAt),
          );
          if (!stillPresent) {
            throw new JobServiceError(
              "Cannot delete a session that has paid crew payouts. Keep it for money history.",
              409,
            );
          }
        }

        const sessionRows = await tx
          .select({ id: jobSessions.id })
          .from(jobSessions)
          .where(eq(jobSessions.jobId, id));
        const sessionIds = sessionRows.map((s) => s.id);
        if (sessionIds.length > 0) {
          await tx
            .delete(sessionCrew)
            .where(inArray(sessionCrew.sessionId, sessionIds));
        }
        await tx.delete(jobSessions).where(eq(jobSessions.jobId, id));
        await insertSessions(
          id,
          input.sessions,
          studioId,
          tx,
          previousSessions,
        );
      }
      if (input.checklistItems !== undefined) {
        await tx
          .delete(jobChecklistItems)
          .where(eq(jobChecklistItems.jobId, id));
        await insertChecklist(id, input.checklistItems, tx);
      }
      if (input.deliverables !== undefined) {
        await tx.delete(jobDeliverables).where(eq(jobDeliverables.jobId, id));
        await insertDeliverables(id, input.deliverables, tx);
      }
      if (input.contracts !== undefined) {
        await tx.delete(jobContracts).where(eq(jobContracts.jobId, id));
        await insertContracts(id, input.contracts, tx);
      }
    }

    const changes = diffChanges(
      existing,
      { ...existing, ...updates },
      JOB_AUDIT_FIELDS,
    );
    const replaced: Record<string, number> = {};
    if (input.sessions !== undefined) replaced.sessions = input.sessions.length;
    if (input.checklistItems !== undefined)
      replaced.checklistItems = input.checklistItems.length;
    if (input.deliverables !== undefined)
      replaced.deliverables = input.deliverables.length;
    if (input.contracts !== undefined) replaced.contracts = input.contracts.length;
    const label = existing.number ?? `Job #${id}`;
    // Say what actually changed instead of a generic "Updated job".
    const touched: string[] = [];
    if (changes && Object.keys(changes).length > 0) touched.push("details");
    if (input.sessions !== undefined) touched.push("sessions");
    if (input.checklistItems !== undefined) touched.push("checklist");
    if (input.deliverables !== undefined) touched.push("deliverables");
    if (input.contracts !== undefined) touched.push("contracts");
    const touchedText =
      touched.length > 1
        ? `${touched.slice(0, -1).join(", ")} and ${touched[touched.length - 1]}`
        : touched[0];
    await recordAudit(tx, {
      studioId,
      action: changes?.status ? "job.status_changed" : "job.updated",
      module: "jobs",
      entityType: "job",
      entityId: id,
      entityLabel: label,
      summary: changes?.status
        ? `Changed job ${label} from ${String(changes.status.from)} to ${String(changes.status.to)}`
        : touchedText && touchedText !== "details"
          ? `Updated ${touchedText} on job ${label}`
          : `Updated job ${label}`,
      changes,
      metadata: Object.keys(replaced).length > 0 ? { replaced } : {},
    });
  });

  const updated = await getJob(studioId, id);
  if (!updated) throw new JobServiceError("Job not found.", 404);
  return updated;
}

/**
 * Replace crew on one session without rewriting job sessions (keeps dates,
 * Google event ids, and paid payouts when the same person+fee is kept).
 */
export async function replaceJobSessionCrew(
  studioId: number,
  jobId: number,
  sessionId: number,
  input: { crew: CrewInput[]; applyToAll?: boolean },
) {
  const job = await getJob(studioId, jobId);
  if (!job) throw new JobServiceError("Job not found.", 404);

  const anchor = job.sessions.find((session) => session.id === sessionId);
  if (!anchor) {
    throw new JobServiceError("Session not found on this job.", 404);
  }

  await assertCrewRefs(studioId, input.crew);

  const targets = input.applyToAll === true ? job.sessions : [anchor];
  for (const session of targets) {
    assertPaidCrewKept(
      session.crew,
      input.crew,
      "Cannot remove paid crew from this session.",
    );
  }

  await db.transaction(async (tx) => {
    for (const session of targets) {
      const previous = session.crew;
      await tx
        .delete(sessionCrew)
        .where(eq(sessionCrew.sessionId, session.id));

      if (input.crew.length === 0) continue;

      await tx.insert(sessionCrew).values(
        input.crew.map((row) => {
          const prev = matchPreviousCrew(previous, row);
          const nextFee = row.feeAmount ?? null;
          const keepPaid =
            prev != null &&
            prev.paidAt != null &&
            feeKey(prev.feeAmount) === feeKey(nextFee);

          return {
            sessionId: session.id,
            studioMemberId: row.studioMemberId ?? null,
            crewContactId: row.crewContactId ?? null,
            crewRoleItemId: row.crewRoleItemId ?? null,
            feeAmount: nextFee,
            paidAt: keepPaid ? prev.paidAt : null,
            expenseId: keepPaid ? prev.expenseId : null,
          };
        }),
      );
    }

    const label = job.number ?? `Job #${jobId}`;
    await recordAudit(tx, {
      studioId,
      action: "job.crew_assigned",
      module: "jobs",
      entityType: "job",
      entityId: jobId,
      entityLabel: label,
      summary: `Set crew (${input.crew.length}) on ${
        targets.length > 1 ? `all ${targets.length} sessions` : "one session"
      } of job ${label}`,
      changes: diffChanges(
        { crew: crewAuditRows(anchor.crew) },
        { crew: crewAuditRows(input.crew) },
        ["crew"],
      ),
      metadata: { sessionIds: targets.map((session) => session.id) },
    });
  });

  const updated = await getJob(studioId, jobId);
  if (!updated) throw new JobServiceError("Job not found.", 404);
  return updated;
}

/** Delete one session. Blocked when any crew on it is already marked paid. */
export async function deleteJobSession(
  studioId: number,
  jobId: number,
  sessionId: number,
) {
  const job = await getJob(studioId, jobId);
  if (!job) throw new JobServiceError("Job not found.", 404);

  const session = job.sessions.find((row) => row.id === sessionId);
  if (!session) {
    throw new JobServiceError("Session not found on this job.", 404);
  }

  const paid = session.crew.filter((row) => row.paidAt != null);
  if (paid.length > 0) {
    throw new JobServiceError(
      "This session has paid crew payouts. Keep it for money history — you can still edit times/venue.",
      409,
    );
  }

  await db.transaction(async (tx) => {
    await tx
      .delete(jobSessions)
      .where(and(eq(jobSessions.id, sessionId), eq(jobSessions.jobId, jobId)));
    const label = job.number ?? `Job #${jobId}`;
    await recordAudit(tx, {
      studioId,
      action: "job.session_deleted",
      module: "jobs",
      entityType: "job",
      entityId: jobId,
      entityLabel: label,
      summary: `Deleted a session from job ${label}`,
      changes: diffChanges(session, null, [
        "startsAt",
        "endsAt",
        "venue",
        "label",
      ]),
      metadata: { sessionId, crew: crewAuditRows(session.crew) },
    });
  });

  const updated = await getJob(studioId, jobId);
  if (!updated) throw new JobServiceError("Job not found.", 404);
  return updated;
}

/**
 * Hard-delete is for mistaken / empty bookings only.
 * Prefer Cancel when the job should stay on the books.
 * Blocks: COMPLETED, any PAID payment, any SENT/PAID invoice.
 * DRAFT (and VOID) invoices may cascade with the job.
 */
export async function deleteJob(studioId: number, id: number) {
  const existing = await getJob(studioId, id);
  if (!existing) throw new JobServiceError("Job not found.", 404);

  if (existing.status === "COMPLETED") {
    throw new JobServiceError(
      "Completed jobs are closed records and cannot be deleted. Keep them for history.",
      409,
    );
  }

  const [paidPayment] = await db
    .select({ id: payments.id })
    .from(payments)
    .where(
      and(
        eq(payments.studioId, studioId),
        eq(payments.jobId, id),
        eq(payments.status, "PAID"),
      ),
    )
    .limit(1);

  if (paidPayment) {
    throw new JobServiceError(
      "This job has recorded payments. Cancel the booking instead of deleting — money history must stay intact.",
      409,
    );
  }

  const [lockedInvoice] = await db
    .select({ id: invoices.id, status: invoices.status })
    .from(invoices)
    .where(
      and(
        eq(invoices.studioId, studioId),
        eq(invoices.jobId, id),
        inArray(invoices.status, ["SENT", "PAID"]),
      ),
    )
    .limit(1);

  if (lockedInvoice) {
    throw new JobServiceError(
      lockedInvoice.status === "PAID"
        ? "This job has a paid invoice. Cancel the booking instead of deleting."
        : "This job has a sent invoice. Void or keep the invoice, then cancel the booking — do not delete the job.",
      409,
    );
  }

  await db.transaction(async (tx) => {
    await tx
      .delete(jobs)
      .where(and(eq(jobs.id, id), eq(jobs.studioId, studioId)));
    const label = existing.number ?? `Job #${id}`;
    await recordAudit(tx, {
      studioId,
      action: "job.deleted",
      module: "jobs",
      entityType: "job",
      entityId: id,
      entityLabel: label,
      summary: `Deleted job ${label}${existing.client ? ` for ${existing.client.name}` : ""}`,
      changes: diffChanges(existing, null, JOB_AUDIT_FIELDS),
      metadata: { sessions: existing.sessions.length },
    });
  });
  return { id, deleted: true as const };
}

export async function patchChecklistItem(
  studioId: number,
  jobId: number,
  itemId: number,
  input: {
    done?: boolean;
    label?: string;
    phase?: "BEFORE" | "ON_DAY" | "AFTER";
    sortOrder?: number;
  },
) {
  const job = await getJob(studioId, jobId);
  if (!job) throw new JobServiceError("Job not found.", 404);

  const item = job.checklistItems.find((i) => i.id === itemId);
  if (!item) throw new JobServiceError("Checklist item not found.", 404);

  const updates: Partial<typeof jobChecklistItems.$inferInsert> = {};
  if (input.label !== undefined) updates.label = input.label.trim();
  if (input.phase !== undefined) updates.phase = input.phase;
  if (input.sortOrder !== undefined) updates.sortOrder = input.sortOrder;
  if (input.done === true) updates.doneAt = new Date();
  if (input.done === false) updates.doneAt = null;

  if (Object.keys(updates).length === 0) {
    throw new JobServiceError("At least one field is required to update.", 400);
  }

  await db.transaction(async (tx) => {
    await tx
      .update(jobChecklistItems)
      .set(updates)
      .where(
        and(
          eq(jobChecklistItems.id, itemId),
          eq(jobChecklistItems.jobId, jobId),
        ),
      );
    const label = job.number ?? `Job #${jobId}`;
    const itemLabel = updates.label ?? item.label;
    const summary =
      input.done === true
        ? `Ticked "${itemLabel}" on job ${label}`
        : input.done === false
          ? `Unticked "${itemLabel}" on job ${label}`
          : `Edited checklist item "${itemLabel}" on job ${label}`;
    await recordAudit(tx, {
      studioId,
      action: "job.checklist_updated",
      module: "jobs",
      entityType: "job",
      entityId: jobId,
      entityLabel: label,
      summary,
      changes: diffChanges(item, { ...item, ...updates }, [
        "label",
        "phase",
        "sortOrder",
        "doneAt",
      ]),
      metadata: { checklistItemId: itemId },
    });
  });

  return getJob(studioId, jobId);
}

export async function patchDeliverable(
  studioId: number,
  jobId: number,
  deliverableId: number,
  input: {
    title?: string;
    status?: "PENDING" | "IN_PROGRESS" | "DELIVERED";
    clientVisible?: boolean;
    url?: string | null;
    sortOrder?: number;
  },
) {
  const job = await getJob(studioId, jobId);
  if (!job) throw new JobServiceError("Job not found.", 404);

  const item = job.deliverables.find((d) => d.id === deliverableId);
  if (!item) throw new JobServiceError("Deliverable not found.", 404);

  const updates: Partial<typeof jobDeliverables.$inferInsert> = {};
  if (input.title !== undefined) updates.title = input.title.trim();
  if (input.status !== undefined) updates.status = input.status;
  if (input.clientVisible !== undefined)
    updates.clientVisible = input.clientVisible;
  if (input.url !== undefined) updates.url = emptyToNull(input.url);
  if (input.sortOrder !== undefined) updates.sortOrder = input.sortOrder;

  if (Object.keys(updates).length === 0) {
    throw new JobServiceError("At least one field is required to update.", 400);
  }

  await db.transaction(async (tx) => {
    await tx
      .update(jobDeliverables)
      .set(updates)
      .where(
        and(
          eq(jobDeliverables.id, deliverableId),
          eq(jobDeliverables.jobId, jobId),
        ),
      );
    const label = job.number ?? `Job #${jobId}`;
    const title = updates.title ?? item.title;
    const changes = diffChanges(item, { ...item, ...updates }, [
      "title",
      "status",
      "clientVisible",
      "url",
      "sortOrder",
    ]);
    await recordAudit(tx, {
      studioId,
      action: "job.deliverable_updated",
      module: "jobs",
      entityType: "job",
      entityId: jobId,
      entityLabel: label,
      summary: changes?.status
        ? `Marked deliverable "${title}" as ${String(changes.status.to)} on job ${label}`
        : `Edited deliverable "${title}" on job ${label}`,
      changes,
      metadata: { deliverableId },
    });
  });

  return getJob(studioId, jobId);
}

export const CALENDAR_MAX_RANGE_DAYS = 800;

/** Calendar read: sessions in [from, to] inclusive window. */
export async function listCalendarSessions(params: {
  studioId: number;
  from: Date;
  to: Date;
}) {
  if (params.from.getTime() > params.to.getTime()) {
    throw new JobServiceError("`from` must be before or equal to `to`.", 400);
  }
  // Crew "All upcoming" asks for ~2 years; anything wider is a runaway scan.
  const maxRangeMs = CALENDAR_MAX_RANGE_DAYS * 24 * 60 * 60 * 1000;
  if (params.to.getTime() - params.from.getTime() > maxRangeMs) {
    throw new JobServiceError(
      `Calendar range is limited to ${CALENDAR_MAX_RANGE_DAYS} days.`,
      400,
    );
  }

  const rows = await db
    .select({
      session: jobSessions,
      jobId: jobs.id,
      jobNumber: jobs.number,
      jobStatus: jobs.status,
      clientId: clients.id,
      clientName: clients.name,
    })
    .from(jobSessions)
    .innerJoin(jobs, eq(jobSessions.jobId, jobs.id))
    .innerJoin(clients, eq(jobs.clientId, clients.id))
    .where(
      and(
        eq(jobs.studioId, params.studioId),
        ne(jobs.status, "CANCELLED"),
        gte(jobSessions.startsAt, params.from),
        lte(jobSessions.startsAt, params.to),
      ),
    )
    .orderBy(asc(jobSessions.startsAt), asc(jobSessions.id));

  const sessionIds = rows.map((r) => r.session.id);
  const crewBySession = new Map<number, (typeof sessionCrew.$inferSelect)[]>();
  if (sessionIds.length > 0) {
    const crewRows = await db
      .select()
      .from(sessionCrew)
      .where(inArray(sessionCrew.sessionId, sessionIds));
    for (const row of crewRows) {
      const list = crewBySession.get(row.sessionId) ?? [];
      list.push(row);
      crewBySession.set(row.sessionId, list);
    }
  }

  return rows.map((row) => {
    // googleEventId belongs to whoever last synced; not for other viewers.
    const { googleEventId: _googleEventId, ...session } = row.session;
    return {
      ...session,
      crew: crewBySession.get(row.session.id) ?? [],
      job: {
        id: row.jobId,
        number: row.jobNumber,
        status: row.jobStatus,
      },
      client: {
        id: row.clientId,
        name: row.clientName,
      },
    };
  });
}
