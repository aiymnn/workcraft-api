import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lt,
  ne,
  sql,
  type SQL,
} from "drizzle-orm";
import { db } from "../db/database.js";
import { studios } from "../db/schema/studios.js";
import { clients } from "../db/schema/clients.js";
import { crewContacts } from "../db/schema/crew_contacts.js";
import { jobs, jobSessions, sessionCrew } from "../db/schema/jobs.js";
import { optionItems, optionLists } from "../db/schema/option_lists.js";
import { studioMembers } from "../db/schema/studio_members.js";
import { users } from "../db/schema/users.js";
import {
  expenses,
  invoiceMilestones,
  invoices,
  otherIncome,
  ownerDrawings,
  payments,
} from "../db/schema/money.js";
import { diffChanges, recordAudit } from "../audit/audit.service.js";
import { paymentNotOnVoidInvoice } from "../lib/payment-filters.js";

const PAYMENT_FIELDS = [
  "jobId",
  "milestoneId",
  "amount",
  "status",
  "paidAt",
  "payMethodItemId",
  "bankItemId",
  "notes",
] as const;

const EXPENSE_FIELDS = [
  "jobId",
  "amount",
  "categoryItemId",
  "taxBucket",
  "spentAt",
  "receiptUrl",
  "notes",
] as const;

function milestoneSummary(
  milestones: { label: string; amount: string; dueDate?: Date | string | null }[],
) {
  return milestones.map((m) => {
    const due =
      m.dueDate instanceof Date
        ? m.dueDate.toISOString().slice(0, 10)
        : m.dueDate
          ? String(m.dueDate).slice(0, 10)
          : null;
    return `${m.label.trim()}: ${m.amount}${due ? ` due ${due}` : ""}`;
  });
}

export class MoneyServiceError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = "MoneyServiceError";
  }
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type MilestoneInput = {
  id?: number;
  label: string;
  amount: string;
  dueDate?: string | null;
  sortOrder?: number;
};

function emptyToNull(value: string | null | undefined) {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function parseDate(value: string | null | undefined, required = false): Date | null {
  if (value === undefined || value === null || value === "") {
    if (required) throw new MoneyServiceError("Date is required.", 400);
    return null;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new MoneyServiceError("Invalid date value.", 400);
  }
  return date;
}

function formatInvoiceNumber(seq: number, at = new Date()) {
  return `INV-${at.getFullYear()}-${String(seq).padStart(4, "0")}`;
}

async function assertJobInStudio(studioId: number, jobId: number) {
  const rows = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.id, jobId), eq(jobs.studioId, studioId)))
    .limit(1);
  if (!rows[0]) {
    throw new MoneyServiceError("Job not found in this studio.", 400);
  }
}

/**
 * Every payment belongs to an invoice milestone. Returns the job that milestone's invoice
 * belongs to; rejects unknown milestones and milestones on VOID invoices.
 */
async function resolvePaymentMilestone(studioId: number, milestoneId: number) {
  const rows = await db
    .select({ jobId: invoices.jobId, invoiceStatus: invoices.status })
    .from(invoiceMilestones)
    .innerJoin(invoices, eq(invoiceMilestones.invoiceId, invoices.id))
    .where(
      and(eq(invoiceMilestones.id, milestoneId), eq(invoices.studioId, studioId)),
    )
    .limit(1);
  const row = rows[0];
  if (!row) {
    throw new MoneyServiceError("Milestone not found in this studio.", 400);
  }
  if (row.invoiceStatus === "VOID") {
    throw new MoneyServiceError(
      "This milestone belongs to a void invoice. Record the payment on a live invoice.",
      400,
    );
  }
  return { jobId: row.jobId };
}

/**
 * Option items (pay method, bank, expense / income category) come from the
 * request: they must belong to one of this studio's option lists.
 */
async function assertOptionItemsInStudio(
  studioId: number,
  ids: (number | null | undefined)[],
) {
  const wanted = [...new Set(ids.filter((id): id is number => id != null))];
  if (wanted.length === 0) return;
  const rows = await db
    .select({ id: optionItems.id })
    .from(optionItems)
    .innerJoin(optionLists, eq(optionItems.listId, optionLists.id))
    .where(and(inArray(optionItems.id, wanted), eq(optionLists.studioId, studioId)));
  if (rows.length !== wanted.length) {
    throw new MoneyServiceError("Option not found in this studio.", 400);
  }
}

/** Money received can't be dated after today (one day of slack for time zones). */
function assertNotFutureDay(date: Date, message: string) {
  const latest = Date.now() + 24 * 60 * 60 * 1000;
  if (date.getTime() > latest) {
    throw new MoneyServiceError(message, 400);
  }
}

/**
 * A PAID payment needs a paid date (income totals, periods and the tax export
 * all filter on it; a null date silently drops the money). Defaults to now and
 * can't be in the future.
 */
function paidAtFor(status: string, paidAt: Date | null): Date | null {
  if (status !== "PAID") return paidAt;
  const date = paidAt ?? new Date();
  assertNotFutureDay(date, "A payment can't be marked paid in the future.");
  return date;
}

/**
 * A paid payment may not push its milestone past the milestone amount.
 * Money and job totals disagree otherwise (the job caps at the milestone, the
 * ledger counts the full payment).
 */
async function assertPaymentFitsMilestone(
  tx: Tx,
  milestoneId: number,
  amount: string,
  excludePaymentId?: number,
) {
  // Row lock: two quick "record payment" clicks can't both fit the same balance.
  const [milestone] = await tx
    .select({ amount: invoiceMilestones.amount, label: invoiceMilestones.label })
    .from(invoiceMilestones)
    .where(eq(invoiceMilestones.id, milestoneId))
    .limit(1)
    .for("update");
  if (!milestone) return;

  const conditions: SQL[] = [
    eq(payments.milestoneId, milestoneId),
    eq(payments.status, "PAID"),
  ];
  if (excludePaymentId != null) conditions.push(ne(payments.id, excludePaymentId));
  const [paid] = await tx
    .select({ total: sql<string>`COALESCE(SUM(${payments.amount}), 0)` })
    .from(payments)
    .where(and(...conditions));

  const remaining = Number(milestone.amount) - Number(paid?.total ?? 0);
  if (Number(amount) > remaining + 0.005) {
    const left = Math.max(0, remaining).toFixed(2);
    throw new MoneyServiceError(
      `This payment is more than what is left on "${milestone.label}" (RM ${left}). Record the extra on another milestone or raise a new invoice.`,
      400,
    );
  }
}

async function allocateInvoiceNumber(studioId: number, tx: Tx) {
  await tx.execute(
    sql`SELECT id FROM studios WHERE id = ${studioId} FOR UPDATE`,
  );
  const rows = await tx
    .select({
      invoiceNextNumber: studios.invoiceNextNumber,
      invoiceTemplateId: studios.invoiceTemplateId,
    })
    .from(studios)
    .where(eq(studios.id, studioId))
    .limit(1);
  const studio = rows[0];
  if (!studio) throw new MoneyServiceError("Studio not found.", 404);

  const seq = studio.invoiceNextNumber;
  await tx
    .update(studios)
    .set({ invoiceNextNumber: seq + 1 })
    .where(eq(studios.id, studioId));

  return {
    number: formatInvoiceNumber(seq),
    templateId: studio.invoiceTemplateId,
  };
}

async function loadMilestones(invoiceIds: number[]) {
  const map = new Map<number, (typeof invoiceMilestones.$inferSelect)[]>();
  if (invoiceIds.length === 0) return map;
  const rows = await db
    .select()
    .from(invoiceMilestones)
    .where(inArray(invoiceMilestones.invoiceId, invoiceIds))
    .orderBy(asc(invoiceMilestones.sortOrder), asc(invoiceMilestones.id));
  for (const row of rows) {
    const list = map.get(row.invoiceId) ?? [];
    list.push(row);
    map.set(row.invoiceId, list);
  }
  return map;
}

/** Milestones for a brand-new invoice (ids in the input are ignored). */
async function insertMilestones(
  invoiceId: number,
  milestones: MilestoneInput[],
  tx: Tx,
) {
  if (milestones.length === 0) return;
  await tx.insert(invoiceMilestones).values(
    milestones.map((m, index) => ({
      invoiceId,
      label: m.label.trim(),
      amount: m.amount,
      dueDate: parseDate(m.dueDate),
      sortOrder: m.sortOrder ?? index,
    })),
  );
}

/**
 * Edit an invoice's milestones without losing payments: rows with an `id` are
 * updated in place (so their payments stay attached), rows without one are
 * added, and existing rows left out are removed — unless money is recorded on
 * them. A milestone can't drop below what has already been paid on it.
 */
async function syncMilestones(
  invoiceId: number,
  milestones: MilestoneInput[],
  tx: Tx,
) {
  const existing = await tx
    .select({
      id: invoiceMilestones.id,
      label: invoiceMilestones.label,
    })
    .from(invoiceMilestones)
    .where(eq(invoiceMilestones.invoiceId, invoiceId))
    .for("update");
  const existingIds = new Set(existing.map((m) => m.id));

  const keptIds = new Set<number>();
  for (const m of milestones) {
    if (m.id == null) continue;
    if (!existingIds.has(m.id)) {
      throw new MoneyServiceError("A milestone does not belong to this invoice.", 400);
    }
    if (keptIds.has(m.id)) {
      throw new MoneyServiceError("The same milestone is listed twice.", 400);
    }
    keptIds.add(m.id);
  }

  const paymentRows =
    existing.length === 0
      ? []
      : await tx
          .select({
            milestoneId: payments.milestoneId,
            status: payments.status,
            amount: payments.amount,
          })
          .from(payments)
          .where(
            inArray(
              payments.milestoneId,
              existing.map((m) => m.id),
            ),
          );
  const paidByMilestone = new Map<number, number>();
  const withPayments = new Set<number>();
  for (const row of paymentRows) {
    if (row.milestoneId == null) continue;
    withPayments.add(row.milestoneId);
    if (row.status === "PAID") {
      paidByMilestone.set(
        row.milestoneId,
        (paidByMilestone.get(row.milestoneId) ?? 0) + Number(row.amount),
      );
    }
  }

  const removed = existing.filter((m) => !keptIds.has(m.id));
  const blocked = removed.find((m) => withPayments.has(m.id));
  if (blocked) {
    throw new MoneyServiceError(
      `"${blocked.label}" has payments recorded, so it can't be removed. Delete or move those payments first.`,
      409,
    );
  }

  for (const [index, m] of milestones.entries()) {
    if (m.id == null) continue;
    const paid = paidByMilestone.get(m.id) ?? 0;
    if (Number(m.amount) + 0.005 < paid) {
      throw new MoneyServiceError(
        `"${m.label.trim()}" can't be less than the RM ${paid.toFixed(2)} already paid on it.`,
        400,
      );
    }
    await tx
      .update(invoiceMilestones)
      .set({
        label: m.label.trim(),
        amount: m.amount,
        dueDate: parseDate(m.dueDate),
        sortOrder: m.sortOrder ?? index,
      })
      .where(
        and(eq(invoiceMilestones.id, m.id), eq(invoiceMilestones.invoiceId, invoiceId)),
      );
  }

  if (removed.length > 0) {
    await tx.delete(invoiceMilestones).where(
      and(
        eq(invoiceMilestones.invoiceId, invoiceId),
        inArray(
          invoiceMilestones.id,
          removed.map((m) => m.id),
        ),
      ),
    );
  }

  const added = milestones
    .map((m, index) => ({ m, index }))
    .filter(({ m }) => m.id == null);
  if (added.length > 0) {
    await tx.insert(invoiceMilestones).values(
      added.map(({ m, index }) => ({
        invoiceId,
        label: m.label.trim(),
        amount: m.amount,
        dueDate: parseDate(m.dueDate),
        sortOrder: m.sortOrder ?? index,
      })),
    );
  }
}

/* ── Invoices ─────────────────────────────────────────────── */

export async function listInvoices(params: {
  studioId: number;
  page: number;
  pageSize: number;
  jobId?: number;
  status?: (typeof invoices.$inferSelect)["status"];
}) {
  const page = Math.max(1, params.page);
  const pageSize = Math.min(100, Math.max(1, params.pageSize));
  const conditions: SQL[] = [eq(invoices.studioId, params.studioId)];
  if (params.jobId) conditions.push(eq(invoices.jobId, params.jobId));
  if (params.status) conditions.push(eq(invoices.status, params.status));
  const where = and(...conditions);

  const totalResult = await db
    .select({ total: count() })
    .from(invoices)
    .where(where);
  const total = Number(totalResult[0]?.total ?? 0);

  const rows = await db
    .select()
    .from(invoices)
    .where(where)
    .orderBy(desc(invoices.id))
    .limit(pageSize)
    .offset((page - 1) * pageSize);

  const milestones = await loadMilestones(rows.map((r) => r.id));
  return {
    items: rows.map((row) => ({
      ...row,
      milestones: milestones.get(row.id) ?? [],
    })),
    pagination: {
      page,
      pageSize,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / pageSize),
    },
  };
}

export async function getInvoice(studioId: number, id: number) {
  const rows = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, id), eq(invoices.studioId, studioId)))
    .limit(1);
  const invoice = rows[0];
  if (!invoice) return null;
  const milestones = await loadMilestones([invoice.id]);
  return { ...invoice, milestones: milestones.get(invoice.id) ?? [] };
}

/** Insert invoice + milestones inside an existing transaction (e.g. quote convert). */
export async function createInvoiceInTx(
  studioId: number,
  input: {
    jobId: number;
    quotationId?: number | null;
    status?: "DRAFT" | "SENT" | "PAID" | "VOID";
    notes?: string | null;
    templateId?: string;
    milestones?: MilestoneInput[];
  },
  tx: Tx,
) {
  const allocated = await allocateInvoiceNumber(studioId, tx);
  const result = await tx.insert(invoices).values({
    studioId,
    jobId: input.jobId,
    quotationId: input.quotationId ?? null,
    number: allocated.number,
    status: input.status ?? "DRAFT",
    notes: emptyToNull(input.notes),
    templateId: input.templateId ?? allocated.templateId,
  });
  const id = result[0].insertId;
  await insertMilestones(id, input.milestones ?? [], tx);
  await recordAudit(tx, {
    studioId,
    action: "invoice.created",
    module: "money",
    entityType: "invoice",
    entityId: id,
    entityLabel: allocated.number,
    summary: `Created invoice ${allocated.number}${input.quotationId ? " from a quotation" : ""}`,
    metadata: {
      jobId: input.jobId,
      quotationId: input.quotationId ?? null,
      status: input.status ?? "DRAFT",
      milestones: milestoneSummary(input.milestones ?? []),
    },
  });
  return id;
}

export async function createInvoice(
  studioId: number,
  input: {
    jobId: number;
    quotationId?: number | null;
    status?: "DRAFT" | "SENT" | "PAID" | "VOID";
    notes?: string | null;
    templateId?: string;
    milestones?: MilestoneInput[];
  },
) {
  await assertJobInStudio(studioId, input.jobId);

  const invoiceId = await db.transaction(async (tx) =>
    createInvoiceInTx(studioId, input, tx),
  );

  const created = await getInvoice(studioId, invoiceId);
  if (!created) throw new MoneyServiceError("Failed to create invoice.", 500);
  return created;
}

export async function findInvoiceIdForJob(studioId: number, jobId: number) {
  const rows = await db
    .select({ id: invoices.id })
    .from(invoices)
    .where(and(eq(invoices.studioId, studioId), eq(invoices.jobId, jobId)))
    .orderBy(asc(invoices.id))
    .limit(1);
  return rows[0]?.id ?? null;
}

export async function updateInvoice(
  studioId: number,
  id: number,
  input: {
    status?: "DRAFT" | "SENT" | "PAID" | "VOID";
    notes?: string | null;
    templateId?: string;
    milestones?: MilestoneInput[];
  },
) {
  const existing = await getInvoice(studioId, id);
  if (!existing) throw new MoneyServiceError("Invoice not found.", 404);

  const updates: Partial<typeof invoices.$inferInsert> = {};
  if (input.status !== undefined) updates.status = input.status;
  if (input.notes !== undefined) updates.notes = emptyToNull(input.notes);
  if (input.templateId !== undefined) updates.templateId = input.templateId;

  if (Object.keys(updates).length === 0 && input.milestones === undefined) {
    throw new MoneyServiceError("At least one field is required to update.", 400);
  }

  await db.transaction(async (tx) => {
    if (Object.keys(updates).length > 0) {
      await tx
        .update(invoices)
        .set(updates)
        .where(and(eq(invoices.id, id), eq(invoices.studioId, studioId)));
    }
    if (input.milestones !== undefined) {
      await syncMilestones(id, input.milestones, tx);
    }

    const changes = diffChanges(
      {
        status: existing.status,
        notes: existing.notes,
        templateId: existing.templateId,
        milestones: milestoneSummary(existing.milestones),
      },
      {
        status: updates.status ?? existing.status,
        notes: updates.notes !== undefined ? updates.notes : existing.notes,
        templateId: updates.templateId ?? existing.templateId,
        milestones:
          input.milestones !== undefined
            ? milestoneSummary(input.milestones)
            : milestoneSummary(existing.milestones),
      },
      ["status", "notes", "templateId", "milestones"],
    );
    if (changes) {
      await recordAudit(tx, {
        studioId,
        action: "invoice.updated",
        module: "money",
        entityType: "invoice",
        entityId: id,
        entityLabel: existing.number,
        summary: changes.status
          ? `Changed invoice ${existing.number} status to ${String(changes.status.to)}`
          : `Updated invoice ${existing.number}`,
        changes,
      });
    }
  });

  const updated = await getInvoice(studioId, id);
  if (!updated) throw new MoneyServiceError("Invoice not found.", 404);
  return updated;
}

export async function deleteInvoice(studioId: number, id: number) {
  const existing = await getInvoice(studioId, id);
  if (!existing) throw new MoneyServiceError("Invoice not found.", 404);
  const milestoneIds = existing.milestones.map((m) => m.id);
  await db.transaction(async (tx) => {
    // Payments point at milestones with ON DELETE SET NULL: deleting an invoice
    // would leave them as orphan "legacy" rows that still count as income.
    const linked =
      milestoneIds.length === 0
        ? []
        : await tx
            .select({ id: payments.id, status: payments.status })
            .from(payments)
            .where(
              and(
                eq(payments.studioId, studioId),
                inArray(payments.milestoneId, milestoneIds),
              ),
            )
            .for("update");
    if (linked.some((p) => p.status !== "UNPAID")) {
      throw new MoneyServiceError(
        "This invoice has paid or written-off payments. Void it instead so the money history stays intact.",
        409,
      );
    }
    if (linked.length > 0) {
      await tx.delete(payments).where(
        and(
          eq(payments.studioId, studioId),
          inArray(
            payments.id,
            linked.map((p) => p.id),
          ),
        ),
      );
    }
    await tx
      .delete(invoices)
      .where(and(eq(invoices.id, id), eq(invoices.studioId, studioId)));
    await recordAudit(tx, {
      studioId,
      action: "invoice.deleted",
      module: "money",
      entityType: "invoice",
      entityId: id,
      entityLabel: existing.number,
      summary: `Deleted invoice ${existing.number}`,
      metadata: {
        status: existing.status,
        jobId: existing.jobId,
        milestones: milestoneSummary(existing.milestones),
        unpaidPaymentsRemoved: linked.length,
      },
    });
  });
  return { id, deleted: true as const };
}

/**
 * Money still to collect (Money page "To collect" / "Who still owes you"):
 * milestones on live invoices (not VOID / PAID) of jobs that aren't CANCELLED —
 * the same rule as the dashboard. A written-off milestone is settled; a partly
 * paid one still owes the rest.
 */
export async function listReceivables(studioId: number) {
  const rows = await db
    .select({
      milestoneId: invoiceMilestones.id,
      label: invoiceMilestones.label,
      amount: invoiceMilestones.amount,
      dueDate: invoiceMilestones.dueDate,
      invoiceId: invoices.id,
      invoiceNumber: invoices.number,
      invoiceCreatedAt: invoices.createdAt,
      jobId: invoices.jobId,
      jobNumber: jobs.number,
      clientName: clients.name,
      paymentStatus: payments.status,
      paymentAmount: payments.amount,
    })
    .from(invoiceMilestones)
    .innerJoin(invoices, eq(invoiceMilestones.invoiceId, invoices.id))
    .innerJoin(jobs, eq(invoices.jobId, jobs.id))
    .leftJoin(clients, eq(jobs.clientId, clients.id))
    .leftJoin(payments, eq(payments.milestoneId, invoiceMilestones.id))
    .where(
      and(
        eq(invoices.studioId, studioId),
        eq(jobs.studioId, studioId),
        inArray(invoices.status, ["DRAFT", "SENT"]),
        ne(jobs.status, "CANCELLED"),
      ),
    );

  type Row = (typeof rows)[number];
  const byMilestone = new Map<
    number,
    { row: Row; paid: number; writtenOff: boolean }
  >();
  for (const row of rows) {
    const entry = byMilestone.get(row.milestoneId) ?? {
      row,
      paid: 0,
      writtenOff: false,
    };
    if (row.paymentStatus === "PAID") entry.paid += Number(row.paymentAmount ?? 0);
    if (row.paymentStatus === "WRITTEN_OFF") entry.writtenOff = true;
    byMilestone.set(row.milestoneId, entry);
  }

  const items = [...byMilestone.values()]
    .map(({ row, paid, writtenOff }) => {
      const remaining = writtenOff ? 0 : Number(row.amount) - paid;
      return {
        milestoneId: row.milestoneId,
        invoiceId: row.invoiceId,
        invoiceNumber: row.invoiceNumber,
        jobId: row.jobId,
        jobNumber: row.jobNumber,
        clientName: row.clientName,
        label: row.label,
        dueDate: row.dueDate ?? row.invoiceCreatedAt,
        amount: row.amount,
        paid: paid.toFixed(2),
        remaining: Math.max(0, remaining).toFixed(2),
      };
    })
    .filter((item) => Number(item.remaining) > 0.005)
    .sort(
      (a, b) =>
        new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime() ||
        a.milestoneId - b.milestoneId,
    );

  const total = items.reduce((sum, item) => sum + Number(item.remaining), 0);
  return { items, total: total.toFixed(2), count: items.length };
}

/* ── Payments ─────────────────────────────────────────────── */

export async function listPayments(params: {
  studioId: number;
  page: number;
  pageSize: number;
  status?: (typeof payments.$inferSelect)["status"];
  jobId?: number;
}) {
  const page = Math.max(1, params.page);
  const pageSize = Math.min(100, Math.max(1, params.pageSize));
  const conditions: SQL[] = [
    eq(payments.studioId, params.studioId),
    paymentNotOnVoidInvoice,
  ];
  if (params.status) conditions.push(eq(payments.status, params.status));
  if (params.jobId) conditions.push(eq(payments.jobId, params.jobId));
  const where = and(...conditions);

  const totalResult = await db
    .select({ total: count() })
    .from(payments)
    .where(where);
  const total = Number(totalResult[0]?.total ?? 0);

  const items = await db
    .select()
    .from(payments)
    .where(where)
    .orderBy(desc(payments.id))
    .limit(pageSize)
    .offset((page - 1) * pageSize);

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

export async function getPayment(studioId: number, id: number) {
  const rows = await db
    .select()
    .from(payments)
    .where(and(eq(payments.id, id), eq(payments.studioId, studioId)))
    .limit(1);
  return rows[0] ?? null;
}

export async function createPayment(
  studioId: number,
  input: {
    jobId?: number | null;
    milestoneId?: number | null;
    amount: string;
    status?: "PAID" | "UNPAID" | "WRITTEN_OFF";
    paidAt?: string | null;
    payMethodItemId?: number | null;
    bankItemId?: number | null;
    notes?: string | null;
  },
) {
  if (input.milestoneId == null) {
    throw new MoneyServiceError(
      "A payment must be recorded against an invoice milestone.",
      400,
    );
  }
  const milestone = await resolvePaymentMilestone(studioId, input.milestoneId);
  if (input.jobId != null && input.jobId !== milestone.jobId) {
    throw new MoneyServiceError(
      "That milestone belongs to a different job.",
      400,
    );
  }

  await assertOptionItemsInStudio(studioId, [input.payMethodItemId, input.bankItemId]);

  const status = input.status ?? ("UNPAID" as const);
  const paidAt = paidAtFor(status, parseDate(input.paidAt));
  const milestoneId = input.milestoneId;

  const values = {
    studioId,
    jobId: milestone.jobId,
    milestoneId,
    amount: input.amount,
    status,
    paidAt,
    payMethodItemId: input.payMethodItemId ?? null,
    bankItemId: input.bankItemId ?? null,
    notes: emptyToNull(input.notes),
  };
  const paymentId = await db.transaction(async (tx) => {
    if (status === "PAID") {
      await assertPaymentFitsMilestone(tx, milestoneId, input.amount);
    }
    const result = await tx.insert(payments).values(values);
    const newId = result[0].insertId;
    await recordAudit(tx, {
      studioId,
      action: "payment.created",
      module: "money",
      entityType: "payment",
      entityId: newId,
      entityLabel: `Payment ${values.amount}`,
      summary: `Recorded payment of ${values.amount} (${values.status})`,
      changes: diffChanges(null, values, PAYMENT_FIELDS),
    });
    return newId;
  });

  const created = await getPayment(studioId, paymentId);
  if (!created) throw new MoneyServiceError("Failed to create payment.", 500);
  return created;
}

export async function updatePayment(
  studioId: number,
  id: number,
  input: {
    jobId?: number | null;
    milestoneId?: number | null;
    amount?: string;
    status?: "PAID" | "UNPAID" | "WRITTEN_OFF";
    paidAt?: string | null;
    payMethodItemId?: number | null;
    bankItemId?: number | null;
    notes?: string | null;
  },
) {
  const existing = await getPayment(studioId, id);
  if (!existing) throw new MoneyServiceError("Payment not found.", 404);
  if (input.milestoneId === null) {
    throw new MoneyServiceError(
      "A payment must stay linked to an invoice milestone.",
      400,
    );
  }

  const updates: Partial<typeof payments.$inferInsert> = {};
  if (input.milestoneId !== undefined) {
    const milestone = await resolvePaymentMilestone(studioId, input.milestoneId);
    if (input.jobId != null && input.jobId !== milestone.jobId) {
      throw new MoneyServiceError(
        "That milestone belongs to a different job.",
        400,
      );
    }
    updates.milestoneId = input.milestoneId;
    updates.jobId = milestone.jobId;
  } else if (input.jobId !== undefined && input.jobId !== existing.jobId) {
    throw new MoneyServiceError(
      "A payment's job follows its milestone. Change the milestone to move it.",
      400,
    );
  }
  await assertOptionItemsInStudio(studioId, [input.payMethodItemId, input.bankItemId]);
  if (input.amount !== undefined) updates.amount = input.amount;
  if (input.status !== undefined) updates.status = input.status;
  if (input.paidAt !== undefined) updates.paidAt = parseDate(input.paidAt);
  if (input.payMethodItemId !== undefined)
    updates.payMethodItemId = input.payMethodItemId;
  if (input.bankItemId !== undefined) updates.bankItemId = input.bankItemId;
  if (input.notes !== undefined) updates.notes = emptyToNull(input.notes);

  if (Object.keys(updates).length === 0) {
    throw new MoneyServiceError("At least one field is required to update.", 400);
  }

  const nextStatus = updates.status ?? existing.status;
  const nextMilestoneId = updates.milestoneId ?? existing.milestoneId;
  const nextPaidAt = updates.paidAt !== undefined ? updates.paidAt : existing.paidAt;
  const fixedPaidAt = paidAtFor(nextStatus, nextPaidAt ?? null);
  if (fixedPaidAt !== nextPaidAt) updates.paidAt = fixedPaidAt;

  await db.transaction(async (tx) => {
    if (nextStatus === "PAID" && nextMilestoneId != null) {
      await assertPaymentFitsMilestone(
        tx,
        nextMilestoneId,
        String(updates.amount ?? existing.amount),
        id,
      );
    }
    await tx
      .update(payments)
      .set(updates)
      .where(and(eq(payments.id, id), eq(payments.studioId, studioId)));
    const changes = diffChanges(existing, { ...existing, ...updates }, PAYMENT_FIELDS);
    if (changes) {
      await recordAudit(tx, {
        studioId,
        action: "payment.updated",
        module: "money",
        entityType: "payment",
        entityId: id,
        entityLabel: `Payment ${existing.amount}`,
        summary: changes.status
          ? `Marked payment of ${existing.amount} as ${String(changes.status.to)}`
          : `Updated payment of ${existing.amount}`,
        changes,
      });
    }
  });

  const updated = await getPayment(studioId, id);
  if (!updated) throw new MoneyServiceError("Payment not found.", 404);
  return updated;
}

export async function deletePayment(studioId: number, id: number) {
  const existing = await getPayment(studioId, id);
  if (!existing) throw new MoneyServiceError("Payment not found.", 404);
  await db.transaction(async (tx) => {
    await tx
      .delete(payments)
      .where(and(eq(payments.id, id), eq(payments.studioId, studioId)));
    await recordAudit(tx, {
      studioId,
      action: "payment.deleted",
      module: "money",
      entityType: "payment",
      entityId: id,
      entityLabel: `Payment ${existing.amount}`,
      summary: `Deleted payment of ${existing.amount} (${existing.status})`,
      changes: diffChanges(existing, null, PAYMENT_FIELDS),
    });
  });
  return { id, deleted: true as const };
}

/* ── Expenses ─────────────────────────────────────────────── */

export async function listExpenses(params: {
  studioId: number;
  page: number;
  pageSize: number;
  taxBucket?: (typeof expenses.$inferSelect)["taxBucket"];
  jobId?: number;
}) {
  const page = Math.max(1, params.page);
  const pageSize = Math.min(100, Math.max(1, params.pageSize));
  const conditions: SQL[] = [eq(expenses.studioId, params.studioId)];
  if (params.taxBucket) conditions.push(eq(expenses.taxBucket, params.taxBucket));
  if (params.jobId) conditions.push(eq(expenses.jobId, params.jobId));
  const where = and(...conditions);

  const totalResult = await db
    .select({ total: count() })
    .from(expenses)
    .where(where);
  const total = Number(totalResult[0]?.total ?? 0);

  const items = await db
    .select()
    .from(expenses)
    .where(where)
    .orderBy(desc(expenses.spentAt), desc(expenses.id))
    .limit(pageSize)
    .offset((page - 1) * pageSize);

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

export async function getExpense(studioId: number, id: number) {
  const rows = await db
    .select()
    .from(expenses)
    .where(and(eq(expenses.id, id), eq(expenses.studioId, studioId)))
    .limit(1);
  return rows[0] ?? null;
}

export async function createExpense(
  studioId: number,
  input: {
    jobId?: number | null;
    amount: string;
    categoryItemId?: number | null;
    taxBucket?: "CLAIMABLE" | "EQUIPMENT" | "NOT_CLAIMABLE" | "DRAWING";
    spentAt: string;
    receiptUrl?: string | null;
    notes?: string | null;
  },
) {
  if (input.jobId != null) await assertJobInStudio(studioId, input.jobId);
  await assertOptionItemsInStudio(studioId, [input.categoryItemId]);

  const values = {
    studioId,
    jobId: input.jobId ?? null,
    amount: input.amount,
    categoryItemId: input.categoryItemId ?? null,
    taxBucket: input.taxBucket ?? ("CLAIMABLE" as const),
    spentAt: parseDate(input.spentAt, true)!,
    receiptUrl: emptyToNull(input.receiptUrl),
    notes: emptyToNull(input.notes),
  };
  const expenseId = await db.transaction(async (tx) => {
    const result = await tx.insert(expenses).values(values);
    const newId = result[0].insertId;
    await recordAudit(tx, {
      studioId,
      action: "expense.created",
      module: "money",
      entityType: "expense",
      entityId: newId,
      entityLabel: `Expense ${values.amount}`,
      summary: `Recorded expense of ${values.amount}${values.notes ? ` (${values.notes})` : ""}`,
      changes: diffChanges(null, values, EXPENSE_FIELDS),
    });
    return newId;
  });

  const created = await getExpense(studioId, expenseId);
  if (!created) throw new MoneyServiceError("Failed to create expense.", 500);
  return created;
}

export async function updateExpense(
  studioId: number,
  id: number,
  input: {
    jobId?: number | null;
    amount?: string;
    categoryItemId?: number | null;
    taxBucket?: "CLAIMABLE" | "EQUIPMENT" | "NOT_CLAIMABLE" | "DRAWING";
    spentAt?: string;
    receiptUrl?: string | null;
    notes?: string | null;
  },
) {
  const existing = await getExpense(studioId, id);
  if (!existing) throw new MoneyServiceError("Expense not found.", 404);
  if (input.jobId != null) await assertJobInStudio(studioId, input.jobId);
  await assertOptionItemsInStudio(studioId, [input.categoryItemId]);

  const updates: Partial<typeof expenses.$inferInsert> = {};
  if (input.jobId !== undefined) updates.jobId = input.jobId;
  if (input.amount !== undefined) updates.amount = input.amount;
  if (input.categoryItemId !== undefined)
    updates.categoryItemId = input.categoryItemId;
  if (input.taxBucket !== undefined) updates.taxBucket = input.taxBucket;
  if (input.spentAt !== undefined)
    updates.spentAt = parseDate(input.spentAt, true)!;
  if (input.receiptUrl !== undefined)
    updates.receiptUrl = emptyToNull(input.receiptUrl);
  if (input.notes !== undefined) updates.notes = emptyToNull(input.notes);

  if (Object.keys(updates).length === 0) {
    throw new MoneyServiceError("At least one field is required to update.", 400);
  }

  await db.transaction(async (tx) => {
    await tx
      .update(expenses)
      .set(updates)
      .where(and(eq(expenses.id, id), eq(expenses.studioId, studioId)));
    const changes = diffChanges(existing, { ...existing, ...updates }, EXPENSE_FIELDS);
    if (changes) {
      await recordAudit(tx, {
        studioId,
        action: "expense.updated",
        module: "money",
        entityType: "expense",
        entityId: id,
        entityLabel: `Expense ${existing.amount}`,
        summary: `Updated expense of ${existing.amount}`,
        changes,
      });
    }
  });

  const updated = await getExpense(studioId, id);
  if (!updated) throw new MoneyServiceError("Expense not found.", 404);
  return updated;
}

export async function deleteExpense(studioId: number, id: number) {
  const existing = await getExpense(studioId, id);
  if (!existing) throw new MoneyServiceError("Expense not found.", 404);
  await db.transaction(async (tx) => {
    await tx
      .delete(expenses)
      .where(and(eq(expenses.id, id), eq(expenses.studioId, studioId)));
    await recordAudit(tx, {
      studioId,
      action: "expense.deleted",
      module: "money",
      entityType: "expense",
      entityId: id,
      entityLabel: `Expense ${existing.amount}`,
      summary: `Deleted expense of ${existing.amount}`,
      changes: diffChanges(existing, null, EXPENSE_FIELDS),
    });
  });
  return { id, deleted: true as const };
}

/* ── Drawings ─────────────────────────────────────────────── */

export async function listDrawings(studioId: number) {
  return db
    .select()
    .from(ownerDrawings)
    .where(eq(ownerDrawings.studioId, studioId))
    .orderBy(desc(ownerDrawings.drawnAt), desc(ownerDrawings.id));
}

export async function createDrawing(
  studioId: number,
  input: { amount: string; drawnAt: string; notes?: string | null },
) {
  const values = {
    studioId,
    amount: input.amount,
    drawnAt: parseDate(input.drawnAt, true)!,
    notes: emptyToNull(input.notes),
  };
  const drawingId = await db.transaction(async (tx) => {
    const result = await tx.insert(ownerDrawings).values(values);
    const newId = result[0].insertId;
    await recordAudit(tx, {
      studioId,
      action: "drawing.created",
      module: "money",
      entityType: "owner_drawing",
      entityId: newId,
      entityLabel: `Drawing ${values.amount}`,
      summary: `Recorded owner drawing of ${values.amount}`,
      changes: diffChanges(null, values, ["amount", "drawnAt", "notes"]),
    });
    return newId;
  });
  const rows = await db
    .select()
    .from(ownerDrawings)
    .where(eq(ownerDrawings.id, drawingId))
    .limit(1);
  return rows[0]!;
}

export async function deleteDrawing(studioId: number, id: number) {
  const rows = await db
    .select()
    .from(ownerDrawings)
    .where(and(eq(ownerDrawings.id, id), eq(ownerDrawings.studioId, studioId)))
    .limit(1);
  const drawing = rows[0];
  if (!drawing) throw new MoneyServiceError("Drawing not found.", 404);
  await db.transaction(async (tx) => {
    await tx
      .delete(ownerDrawings)
      .where(and(eq(ownerDrawings.id, id), eq(ownerDrawings.studioId, studioId)));
    await recordAudit(tx, {
      studioId,
      action: "drawing.deleted",
      module: "money",
      entityType: "owner_drawing",
      entityId: id,
      entityLabel: `Drawing ${drawing.amount}`,
      summary: `Deleted owner drawing of ${drawing.amount}`,
      changes: diffChanges(drawing, null, ["amount", "drawnAt", "notes"]),
    });
  });
  return { id, deleted: true as const };
}

/* ── Other income ─────────────────────────────────────────── */

export async function listOtherIncome(studioId: number) {
  return db
    .select()
    .from(otherIncome)
    .where(eq(otherIncome.studioId, studioId))
    .orderBy(desc(otherIncome.receivedAt), desc(otherIncome.id));
}

export async function createOtherIncome(
  studioId: number,
  input: {
    amount: string;
    categoryItemId?: number | null;
    countsTowardProfit?: boolean;
    receivedAt: string;
    notes?: string | null;
  },
) {
  const receivedAt = parseDate(input.receivedAt, true)!;
  assertNotFutureDay(receivedAt, "Income can't be dated in the future.");
  await assertOptionItemsInStudio(studioId, [input.categoryItemId]);
  const values = {
    studioId,
    amount: input.amount,
    categoryItemId: input.categoryItemId ?? null,
    countsTowardProfit: input.countsTowardProfit ?? true,
    receivedAt,
    notes: emptyToNull(input.notes),
  };
  const incomeId = await db.transaction(async (tx) => {
    const result = await tx.insert(otherIncome).values(values);
    const newId = result[0].insertId;
    await recordAudit(tx, {
      studioId,
      action: "other_income.created",
      module: "money",
      entityType: "other_income",
      entityId: newId,
      entityLabel: `Other income ${values.amount}`,
      summary: `Recorded other income of ${values.amount}`,
      changes: diffChanges(null, values, [
        "amount",
        "categoryItemId",
        "countsTowardProfit",
        "receivedAt",
        "notes",
      ]),
    });
    return newId;
  });
  const rows = await db
    .select()
    .from(otherIncome)
    .where(eq(otherIncome.id, incomeId))
    .limit(1);
  return rows[0]!;
}

export async function deleteOtherIncome(studioId: number, id: number) {
  const rows = await db
    .select()
    .from(otherIncome)
    .where(and(eq(otherIncome.id, id), eq(otherIncome.studioId, studioId)))
    .limit(1);
  const income = rows[0];
  if (!income) throw new MoneyServiceError("Other income not found.", 404);
  await db.transaction(async (tx) => {
    await tx
      .delete(otherIncome)
      .where(and(eq(otherIncome.id, id), eq(otherIncome.studioId, studioId)));
    await recordAudit(tx, {
      studioId,
      action: "other_income.deleted",
      module: "money",
      entityType: "other_income",
      entityId: id,
      entityLabel: `Other income ${income.amount}`,
      summary: `Deleted other income of ${income.amount}`,
      changes: diffChanges(income, null, [
        "amount",
        "categoryItemId",
        "countsTowardProfit",
        "receivedAt",
        "notes",
      ]),
    });
  });
  return { id, deleted: true as const };
}

/* ── Tax agent CSV export ──────────────────────────────────── */

function csvCell(value: string | number | null | undefined): string {
  const s = value == null ? "" : String(value);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function moneyNum(value: string | number | null | undefined): number {
  const n = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function isoDate(value: Date | string | null | undefined): string {
  if (!value) return "";
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return d.toISOString().slice(0, 10);
}

/** Year books export for the studio's tax agent (not Form B). */
export async function buildTaxExportCsv(studioId: number, year: number) {
  if (!Number.isInteger(year) || year < 2000 || year > 2100) {
    throw new MoneyServiceError("Invalid year. Use YYYY between 2000 and 2100.", 400);
  }

  const start = new Date(Date.UTC(year, 0, 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(year + 1, 0, 1, 0, 0, 0, 0));

  const [paidRows, otherRows, expenseRows, drawingRows] = await Promise.all([
    db
      .select()
      .from(payments)
      .where(
        and(
          eq(payments.studioId, studioId),
          eq(payments.status, "PAID"),
          paymentNotOnVoidInvoice,
          gte(payments.paidAt, start),
          lt(payments.paidAt, end),
        ),
      )
      .orderBy(asc(payments.paidAt), asc(payments.id)),
    db
      .select()
      .from(otherIncome)
      .where(
        and(
          eq(otherIncome.studioId, studioId),
          gte(otherIncome.receivedAt, start),
          lt(otherIncome.receivedAt, end),
        ),
      )
      .orderBy(asc(otherIncome.receivedAt), asc(otherIncome.id)),
    db
      .select()
      .from(expenses)
      .where(
        and(
          eq(expenses.studioId, studioId),
          gte(expenses.spentAt, start),
          lt(expenses.spentAt, end),
        ),
      )
      .orderBy(asc(expenses.spentAt), asc(expenses.id)),
    db
      .select()
      .from(ownerDrawings)
      .where(
        and(
          eq(ownerDrawings.studioId, studioId),
          gte(ownerDrawings.drawnAt, start),
          lt(ownerDrawings.drawnAt, end),
        ),
      )
      .orderBy(asc(ownerDrawings.drawnAt), asc(ownerDrawings.id)),
  ]);

  const incomePayments = paidRows.reduce((s, r) => s + moneyNum(r.amount), 0);
  const incomeOther = otherRows.reduce((s, r) => s + moneyNum(r.amount), 0);
  const claimable = expenseRows
    .filter((r) => r.taxBucket === "CLAIMABLE")
    .reduce((s, r) => s + moneyNum(r.amount), 0);
  const equipment = expenseRows
    .filter((r) => r.taxBucket === "EQUIPMENT")
    .reduce((s, r) => s + moneyNum(r.amount), 0);
  const notClaimable = expenseRows
    .filter((r) => r.taxBucket === "NOT_CLAIMABLE" || r.taxBucket === "DRAWING")
    .reduce((s, r) => s + moneyNum(r.amount), 0);
  const drawingsTotal = drawingRows.reduce((s, r) => s + moneyNum(r.amount), 0);
  const totalIncome = incomePayments + incomeOther;
  const totalExpenses = claimable + equipment + notClaimable;

  const lines: string[] = [];
  lines.push(`Workcraft tax books export,${csvCell(year)}`);
  lines.push(
    "Note,Books export for your tax agent — not a filed Form B. Your agent has the final say.",
  );
  lines.push("");
  lines.push("SECTION,Summary");
  lines.push("Metric,Amount (RM)");
  lines.push(`PAID client payments,${incomePayments.toFixed(2)}`);
  lines.push(`Other income,${incomeOther.toFixed(2)}`);
  lines.push(`Total income,${totalIncome.toFixed(2)}`);
  lines.push(`Claimable expenses,${claimable.toFixed(2)}`);
  lines.push(`Equipment (capital),${equipment.toFixed(2)}`);
  lines.push(`Not claimable / other expense buckets,${notClaimable.toFixed(2)}`);
  lines.push(`Total expenses (all buckets),${totalExpenses.toFixed(2)}`);
  lines.push(`Owner drawings (not an expense),${drawingsTotal.toFixed(2)}`);
  lines.push("");

  lines.push("SECTION,Income — PAID payments");
  lines.push("Date,Amount,Job id,Milestone id,Notes");
  for (const row of paidRows) {
    lines.push(
      [
        csvCell(isoDate(row.paidAt)),
        moneyNum(row.amount).toFixed(2),
        csvCell(row.jobId),
        csvCell(row.milestoneId),
        csvCell(row.notes),
      ].join(","),
    );
  }
  lines.push("");

  lines.push("SECTION,Income — Other income");
  lines.push("Date,Amount,Counts toward profit,Category item id,Notes");
  for (const row of otherRows) {
    lines.push(
      [
        csvCell(isoDate(row.receivedAt)),
        moneyNum(row.amount).toFixed(2),
        row.countsTowardProfit ? "yes" : "no",
        csvCell(row.categoryItemId),
        csvCell(row.notes),
      ].join(","),
    );
  }
  lines.push("");

  lines.push("SECTION,Expenses");
  lines.push("Date,Amount,Tax bucket,Category item id,Job id,Notes,Receipt URL");
  for (const row of expenseRows) {
    lines.push(
      [
        csvCell(isoDate(row.spentAt)),
        moneyNum(row.amount).toFixed(2),
        csvCell(row.taxBucket),
        csvCell(row.categoryItemId),
        csvCell(row.jobId),
        csvCell(row.notes),
        csvCell(row.receiptUrl),
      ].join(","),
    );
  }
  lines.push("");

  lines.push("SECTION,Equipment (capital) — subset of expenses");
  lines.push("Date,Amount,Category item id,Job id,Notes");
  for (const row of expenseRows.filter((r) => r.taxBucket === "EQUIPMENT")) {
    lines.push(
      [
        csvCell(isoDate(row.spentAt)),
        moneyNum(row.amount).toFixed(2),
        csvCell(row.categoryItemId),
        csvCell(row.jobId),
        csvCell(row.notes),
      ].join(","),
    );
  }
  lines.push("");

  lines.push("SECTION,Owner drawings");
  lines.push("Date,Amount,Notes");
  for (const row of drawingRows) {
    lines.push(
      [
        csvCell(isoDate(row.drawnAt)),
        moneyNum(row.amount).toFixed(2),
        csvCell(row.notes),
      ].join(","),
    );
  }
  lines.push("");

  const csv = `${lines.join("\n")}\n`;
  return {
    csv,
    filename: `workcraft-tax-books-${year}.csv`,
  };
}

/* ── Crew payouts / owed ──────────────────────────────────── */

async function resolveCrewPayoutCategoryId(studioId: number, tx: Tx) {
  const rows = await tx
    .select({ id: optionItems.id, label: optionItems.label })
    .from(optionItems)
    .innerJoin(optionLists, eq(optionItems.listId, optionLists.id))
    .where(
      and(
        eq(optionLists.studioId, studioId),
        eq(optionLists.key, "EXPENSE_CAT"),
        isNull(optionItems.retiredAt),
      ),
    );
  const match =
    rows.find((row) => /crew\s*payout/i.test(row.label)) ??
    rows.find((row) => /freelancer|subcontract/i.test(row.label));
  return match?.id ?? null;
}

export async function listCrewOwed(studioId: number) {
  const rows = await db
    .select({
      id: sessionCrew.id,
      feeAmount: sessionCrew.feeAmount,
      paidAt: sessionCrew.paidAt,
      crewRoleItemId: sessionCrew.crewRoleItemId,
      studioMemberId: sessionCrew.studioMemberId,
      crewContactId: sessionCrew.crewContactId,
      sessionId: jobSessions.id,
      sessionLabel: jobSessions.label,
      sessionStartsAt: jobSessions.startsAt,
      jobId: jobs.id,
      jobNumber: jobs.number,
      clientName: clients.name,
      memberName: users.name,
      contactName: crewContacts.name,
      roleLabel: optionItems.label,
    })
    .from(sessionCrew)
    .innerJoin(jobSessions, eq(sessionCrew.sessionId, jobSessions.id))
    .innerJoin(jobs, eq(jobSessions.jobId, jobs.id))
    .innerJoin(clients, eq(jobs.clientId, clients.id))
    .leftJoin(studioMembers, eq(sessionCrew.studioMemberId, studioMembers.id))
    .leftJoin(users, eq(studioMembers.userId, users.id))
    .leftJoin(crewContacts, eq(sessionCrew.crewContactId, crewContacts.id))
    .leftJoin(optionItems, eq(sessionCrew.crewRoleItemId, optionItems.id))
    .where(
      and(
        eq(jobs.studioId, studioId),
        isNull(sessionCrew.paidAt),
        sql`${sessionCrew.feeAmount} is not null`,
        sql`cast(${sessionCrew.feeAmount} as decimal(12,2)) > 0`,
      ),
    )
    .orderBy(asc(jobSessions.startsAt), asc(sessionCrew.id));

  const items = rows.map((row) => ({
    id: row.id,
    sessionCrewId: row.id,
    name: row.memberName ?? row.contactName ?? "Crew",
    role: row.roleLabel ?? "crew",
    jobId: row.jobId,
    jobName: row.clientName || row.jobNumber || `Job ${row.jobId}`,
    sessionLabel:
      row.sessionLabel ||
      (row.sessionStartsAt
        ? row.sessionStartsAt.toISOString().slice(0, 10)
        : "Session"),
    amount: row.feeAmount ?? "0.00",
    sessionStartsAt: row.sessionStartsAt,
  }));

  const total = items.reduce((sum, row) => sum + Number(row.amount || 0), 0);

  return {
    items,
    total: total.toFixed(2),
    count: items.length,
  };
}

export async function markCrewPayoutPaid(
  studioId: number,
  sessionCrewId: number,
) {
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({
        id: sessionCrew.id,
        feeAmount: sessionCrew.feeAmount,
        paidAt: sessionCrew.paidAt,
        expenseId: sessionCrew.expenseId,
        studioMemberId: sessionCrew.studioMemberId,
        crewContactId: sessionCrew.crewContactId,
        jobId: jobs.id,
        clientName: clients.name,
        memberName: users.name,
        contactName: crewContacts.name,
      })
      .from(sessionCrew)
      .innerJoin(jobSessions, eq(sessionCrew.sessionId, jobSessions.id))
      .innerJoin(jobs, eq(jobSessions.jobId, jobs.id))
      .innerJoin(clients, eq(jobs.clientId, clients.id))
      .leftJoin(studioMembers, eq(sessionCrew.studioMemberId, studioMembers.id))
      .leftJoin(users, eq(studioMembers.userId, users.id))
      .leftJoin(crewContacts, eq(sessionCrew.crewContactId, crewContacts.id))
      .where(
        and(eq(sessionCrew.id, sessionCrewId), eq(jobs.studioId, studioId)),
      )
      .limit(1);

    const row = rows[0];
    if (!row) {
      throw new MoneyServiceError("Crew assignment not found.", 404);
    }
    if (row.paidAt) {
      throw new MoneyServiceError("This crew payout is already marked paid.", 409);
    }
    const amount = Number(row.feeAmount ?? 0);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new MoneyServiceError(
        "Set a fee amount on the crew assignment before marking paid.",
        400,
      );
    }

    const categoryItemId = await resolveCrewPayoutCategoryId(studioId, tx);
    const personName = row.memberName ?? row.contactName ?? "Crew";
    const expenseResult = await tx.insert(expenses).values({
      studioId,
      jobId: row.jobId,
      amount: amount.toFixed(2),
      categoryItemId,
      taxBucket: "CLAIMABLE",
      spentAt: new Date(),
      notes: `Crew payout — ${personName} (${row.clientName})`,
    });
    const expenseId = expenseResult[0].insertId;
    const paidAt = new Date();

    await tx
      .update(sessionCrew)
      .set({ paidAt, expenseId })
      .where(eq(sessionCrew.id, sessionCrewId));

    await recordAudit(tx, {
      studioId,
      action: "crew_payout.paid",
      module: "money",
      entityType: "session_crew",
      entityId: sessionCrewId,
      entityLabel: personName,
      summary: `Marked crew payout of ${amount.toFixed(2)} to ${personName} as paid (${row.clientName})`,
      metadata: { jobId: row.jobId, expenseId },
    });

    return {
      sessionCrewId,
      paidAt,
      expenseId,
      amount: amount.toFixed(2),
      jobId: row.jobId,
    };
  });
}
