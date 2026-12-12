import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import app from "./app.js";
import { db } from "./db/database.js";
import { clients } from "./db/schema/clients.js";
import { jobs } from "./db/schema/jobs.js";
import { expenses, otherIncome, payments } from "./db/schema/money.js";
import { studioOwnerCredentials } from "./test-support/studio-owner.js";

/**
 * Money rules: milestone edits keep payments, invoice delete guards, "To collect",
 * paid dates and option scoping. Creates its own rows and deletes them after.
 */
const { email, password } = studioOwnerCredentials();
const stamp = Date.now();
let auth: { Authorization: string };
const createdClientIds: number[] = [];
const createdJobIds: number[] = [];
const createdExpenseIds: number[] = [];
const createdOtherIncomeIds: number[] = [];

beforeAll(async () => {
  const login = await request(app).post("/api/auth/login").send({ email, password });
  expect(login.status).toBe(200);
  auth = { Authorization: `Bearer ${login.body.data.accessToken as string}` };
});

afterAll(async () => {
  if (createdExpenseIds.length > 0) {
    await db.delete(expenses).where(inArray(expenses.id, createdExpenseIds));
  }
  if (createdOtherIncomeIds.length > 0) {
    await db.delete(otherIncome).where(inArray(otherIncome.id, createdOtherIncomeIds));
  }
  if (createdJobIds.length > 0) {
    await db.delete(payments).where(inArray(payments.jobId, createdJobIds));
    // Invoices and milestones cascade from the job.
    await db.delete(jobs).where(inArray(jobs.id, createdJobIds));
  }
  if (createdClientIds.length > 0) {
    await db.delete(clients).where(inArray(clients.id, createdClientIds));
  }
});

type Milestone = { id: number; label: string; amount: string; dueDate: string | null };

async function newInvoice(
  milestones: { label: string; amount: number; dueDate?: string }[],
) {
  const clientRes = await request(app)
    .post("/api/clients")
    .set(auth)
    .send({ name: `Money rules ${stamp} ${createdClientIds.length}` });
  expect(clientRes.status).toBe(201);
  const clientId = clientRes.body.data.client.id as number;
  createdClientIds.push(clientId);

  const jobRes = await request(app).post("/api/jobs").set(auth).send({ clientId });
  expect(jobRes.status).toBe(201);
  const jobId = jobRes.body.data.job.id as number;
  createdJobIds.push(jobId);

  const invoiceRes = await request(app)
    .post("/api/money/invoices")
    .set(auth)
    .send({ jobId, milestones });
  expect(invoiceRes.status).toBe(201);
  return {
    jobId,
    invoiceId: invoiceRes.body.data.invoice.id as number,
    milestones: invoiceRes.body.data.invoice.milestones as Milestone[],
  };
}

async function pay(milestoneId: number, amount: number, status = "PAID") {
  const res = await request(app)
    .post("/api/money/payments")
    .set(auth)
    .send({
      milestoneId,
      amount,
      status,
      ...(status === "PAID" ? { paidAt: "2026-11-01T12:00:00.000Z" } : {}),
    });
  expect(res.status).toBe(201);
  return res.body.data.payment as { id: number; milestoneId: number };
}

async function receivableIds() {
  const res = await request(app).get("/api/money/receivables").set(auth);
  expect(res.status).toBe(200);
  return res.body.data.items as {
    milestoneId: number;
    remaining: string;
    paid: string;
  }[];
}

describe("editing invoice milestones", () => {
  it("keeps payments attached when milestones are edited by id", async () => {
    const { invoiceId, milestones } = await newInvoice([
      { label: "Deposit", amount: 300 },
      { label: "Balance", amount: 700 },
    ]);
    const [deposit, balance] = milestones as [Milestone, Milestone];
    const payment = await pay(deposit.id, 300);

    const res = await request(app)
      .patch(`/api/money/invoices/${invoiceId}`)
      .set(auth)
      .send({
        milestones: [
          { id: deposit.id, label: "Booking deposit", amount: 300 },
          { id: balance.id, label: "Balance", amount: 650 },
          { label: "Album add-on", amount: 50 },
        ],
      });
    expect(res.status).toBe(200);
    const after = res.body.data.invoice.milestones as Milestone[];
    expect(after.map((m) => m.id).slice(0, 2)).toEqual([deposit.id, balance.id]);
    expect(after[0]!.label).toBe("Booking deposit");
    expect(after).toHaveLength(3);

    const [row] = await db.select().from(payments).where(eq(payments.id, payment.id));
    expect(row?.milestoneId).toBe(deposit.id);
  });

  it("refuses to drop a milestone that has payments (including a no-id resend)", async () => {
    const { invoiceId, milestones } = await newInvoice([
      { label: "Deposit", amount: 300 },
      { label: "Balance", amount: 700 },
    ]);
    const [deposit, balance] = milestones as [Milestone, Milestone];
    await pay(deposit.id, 100);

    const dropped = await request(app)
      .patch(`/api/money/invoices/${invoiceId}`)
      .set(auth)
      .send({ milestones: [{ id: balance.id, label: "Balance", amount: 1000 }] });
    expect(dropped.status).toBe(409);

    // The old client behaviour (no ids) would have replaced every row.
    const noIds = await request(app)
      .patch(`/api/money/invoices/${invoiceId}`)
      .set(auth)
      .send({ milestones: [{ label: "Deposit", amount: 300 }, { label: "Balance", amount: 700 }] });
    expect(noIds.status).toBe(409);

    // A milestone can't go below what has been paid on it.
    const tooLow = await request(app)
      .patch(`/api/money/invoices/${invoiceId}`)
      .set(auth)
      .send({
        milestones: [
          { id: deposit.id, label: "Deposit", amount: 50 },
          { id: balance.id, label: "Balance", amount: 700 },
        ],
      });
    expect(tooLow.status).toBe(400);

    // Removing a milestone with no payments is fine.
    const removeBalance = await request(app)
      .patch(`/api/money/invoices/${invoiceId}`)
      .set(auth)
      .send({ milestones: [{ id: deposit.id, label: "Deposit", amount: 300 }] });
    expect(removeBalance.status).toBe(200);
    expect(removeBalance.body.data.invoice.milestones).toHaveLength(1);
  });

  it("rejects a milestone id from another invoice", async () => {
    const first = await newInvoice([{ label: "Deposit", amount: 100 }]);
    const second = await newInvoice([{ label: "Deposit", amount: 100 }]);
    const res = await request(app)
      .patch(`/api/money/invoices/${second.invoiceId}`)
      .set(auth)
      .send({ milestones: [{ id: first.milestones[0]!.id, label: "Stolen", amount: 1 }] });
    expect(res.status).toBe(400);
  });
});

describe("deleting an invoice", () => {
  it("is refused once money is paid or written off; void it instead", async () => {
    const { invoiceId, milestones } = await newInvoice([{ label: "Deposit", amount: 300 }]);
    await pay(milestones[0]!.id, 300);
    const res = await request(app).delete(`/api/money/invoices/${invoiceId}`).set(auth);
    expect(res.status).toBe(409);

    const written = await newInvoice([{ label: "Deposit", amount: 300 }]);
    await pay(written.milestones[0]!.id, 300, "WRITTEN_OFF");
    const res2 = await request(app)
      .delete(`/api/money/invoices/${written.invoiceId}`)
      .set(auth);
    expect(res2.status).toBe(409);
  });

  it("removes its UNPAID payment rows instead of orphaning them", async () => {
    const { invoiceId, milestones } = await newInvoice([{ label: "Deposit", amount: 300 }]);
    const unpaid = await pay(milestones[0]!.id, 300, "UNPAID");
    const res = await request(app).delete(`/api/money/invoices/${invoiceId}`).set(auth);
    expect(res.status).toBe(200);
    const rows = await db.select().from(payments).where(eq(payments.id, unpaid.id));
    expect(rows).toHaveLength(0);
  });
});

describe("money to collect", () => {
  it("counts the rest of a partly paid milestone and skips settled ones", async () => {
    const { invoiceId, milestones } = await newInvoice([
      { label: "Deposit", amount: 300 },
      { label: "Balance", amount: 700 },
      { label: "Extra", amount: 50 },
    ]);
    const [deposit, balance, extra] = milestones as [Milestone, Milestone, Milestone];
    await pay(deposit.id, 300);
    await pay(balance.id, 200);
    await pay(extra.id, 50, "WRITTEN_OFF");

    const items = await receivableIds();
    const ids = items.map((i) => i.milestoneId);
    expect(ids).not.toContain(deposit.id);
    expect(ids).not.toContain(extra.id);
    const open = items.find((i) => i.milestoneId === balance.id);
    expect(open?.remaining).toBe("500.00");
    expect(open?.paid).toBe("200.00");

    // VOID invoices drop out.
    await request(app)
      .patch(`/api/money/invoices/${invoiceId}`)
      .set(auth)
      .send({ status: "VOID" });
    expect((await receivableIds()).map((i) => i.milestoneId)).not.toContain(balance.id);
  });

  it("leaves out milestones on cancelled jobs (same rule as the dashboard)", async () => {
    const { jobId, milestones } = await newInvoice([{ label: "Deposit", amount: 400 }]);
    const milestoneId = milestones[0]!.id;
    expect((await receivableIds()).map((i) => i.milestoneId)).toContain(milestoneId);

    await db.update(jobs).set({ status: "CANCELLED" }).where(eq(jobs.id, jobId));
    expect((await receivableIds()).map((i) => i.milestoneId)).not.toContain(milestoneId);
  });

  it("needs to be signed in", async () => {
    const res = await request(app).get("/api/money/receivables");
    expect(res.status).toBe(401);
  });
});

describe("payment rules", () => {
  it("gives a PAID payment a paid date and refuses future ones", async () => {
    const { milestones } = await newInvoice([{ label: "Deposit", amount: 500 }]);
    const milestoneId = milestones[0]!.id;

    const noDate = await request(app)
      .post("/api/money/payments")
      .set(auth)
      .send({ milestoneId, amount: 100, status: "PAID" });
    expect(noDate.status).toBe(201);
    expect(noDate.body.data.payment.paidAt).toBeTruthy();

    const future = await request(app)
      .post("/api/money/payments")
      .set(auth)
      .send({
        milestoneId,
        amount: 100,
        status: "PAID",
        paidAt: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString(),
      });
    expect(future.status).toBe(400);

    // Marking an UNPAID row paid later also gets a date.
    const unpaid = await pay(milestoneId, 100, "UNPAID");
    const marked = await request(app)
      .patch(`/api/money/payments/${unpaid.id}`)
      .set(auth)
      .send({ status: "PAID" });
    expect(marked.status).toBe(200);
    expect(marked.body.data.payment.paidAt).toBeTruthy();
  });

  it("refuses an overpayment on a milestone", async () => {
    const { milestones } = await newInvoice([{ label: "Deposit", amount: 300 }]);
    await pay(milestones[0]!.id, 200);
    const over = await request(app)
      .post("/api/money/payments")
      .set(auth)
      .send({ milestoneId: milestones[0]!.id, amount: 150, status: "PAID" });
    expect(over.status).toBe(400);
  });

  it("refuses option items that aren't in this studio", async () => {
    const { milestones } = await newInvoice([{ label: "Deposit", amount: 300 }]);
    const missing = 2_000_000_000;
    const payment = await request(app)
      .post("/api/money/payments")
      .set(auth)
      .send({ milestoneId: milestones[0]!.id, amount: 10, payMethodItemId: missing });
    expect(payment.status).toBe(400);

    const expense = await request(app)
      .post("/api/money/expenses")
      .set(auth)
      .send({ amount: 10, spentAt: "2026-11-01T00:00:00.000Z", categoryItemId: missing });
    expect(expense.status).toBe(400);
    if (expense.status === 201) createdExpenseIds.push(expense.body.data.expense.id);

    const income = await request(app)
      .post("/api/money/other-income")
      .set(auth)
      .send({ amount: 10, receivedAt: "2026-11-01T00:00:00.000Z", categoryItemId: missing });
    expect(income.status).toBe(400);
    if (income.status === 201) createdOtherIncomeIds.push(income.body.data.otherIncome.id);
  });
});
