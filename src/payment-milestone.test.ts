import { afterAll, describe, expect, it } from "vitest";
import request from "supertest";
import { inArray } from "drizzle-orm";
import app from "./app.js";
import { db } from "./db/database.js";
import { clients } from "./db/schema/clients.js";
import { jobs } from "./db/schema/jobs.js";
import { payments } from "./db/schema/money.js";
import { studioOwnerCredentials } from "./test-support/studio-owner.js";

const createdClientIds: number[] = [];
const createdJobIds: number[] = [];

// The API archives clients instead of deleting them, so remove test rows directly.
afterAll(async () => {
  if (createdJobIds.length > 0) {
    await db.delete(payments).where(inArray(payments.jobId, createdJobIds));
    await db.delete(jobs).where(inArray(jobs.id, createdJobIds));
  }
  if (createdClientIds.length > 0) {
    await db.delete(jobs).where(inArray(jobs.clientId, createdClientIds));
    await db.delete(clients).where(inArray(clients.id, createdClientIds));
  }
});

describe("Payments are tied to invoice milestones", () => {
  const { email, password } = studioOwnerCredentials();

  it("rejects milestone-less payments and excludes void-invoice payments from lists", async () => {
    const login = await request(app).post("/api/auth/login").send({ email, password });
    expect(login.status).toBe(200);
    const auth = { Authorization: `Bearer ${login.body.data.accessToken}` };

    const clientRes = await request(app)
      .post("/api/clients")
      .set(auth)
      .send({ name: `Milestone client ${Date.now()}` });
    expect(clientRes.status).toBe(201);
    const clientId = clientRes.body.data.client.id as number;
    createdClientIds.push(clientId);

    const jobRes = await request(app)
      .post("/api/jobs")
      .set(auth)
      .send({
        clientId,
        sessions: [{ label: "Event", startsAt: "2026-11-01T04:00:00.000Z" }],
      });
    expect(jobRes.status).toBe(201);
    const jobId = jobRes.body.data.job.id as number;
    createdJobIds.push(jobId);

    const invoice = await request(app)
      .post("/api/money/invoices")
      .set(auth)
      .send({ jobId, milestones: [{ label: "Deposit", amount: 300 }] });
    expect(invoice.status).toBe(201);
    const invoiceId = invoice.body.data.invoice.id as number;
    const milestoneId = invoice.body.data.invoice.milestones[0].id as number;

    // No milestone → rejected by the schema.
    const noMilestone = await request(app)
      .post("/api/money/payments")
      .set(auth)
      .send({ jobId, amount: 300, status: "PAID" });
    expect(noMilestone.status).toBe(400);

    // Milestone on another job → rejected.
    const wrongJob = await request(app)
      .post("/api/money/payments")
      .set(auth)
      .send({ jobId: jobId + 100000, milestoneId, amount: 300, status: "PAID" });
    expect(wrongJob.status).toBe(400);

    // Valid payment: the job is derived from the milestone.
    const paid = await request(app)
      .post("/api/money/payments")
      .set(auth)
      .send({ milestoneId, amount: 300, status: "PAID", paidAt: "2026-11-01T12:00:00.000Z" });
    expect(paid.status).toBe(201);
    expect(paid.body.data.payment.jobId).toBe(jobId);
    const paymentId = paid.body.data.payment.id as number;

    // Cannot detach it from its milestone.
    const detach = await request(app)
      .patch(`/api/money/payments/${paymentId}`)
      .set(auth)
      .send({ milestoneId: null });
    expect(detach.status).toBe(400);

    const listed = await request(app)
      .get(`/api/money/payments?status=PAID&jobId=${jobId}`)
      .set(auth);
    expect(listed.status).toBe(200);
    expect(listed.body.data.items.map((p: { id: number }) => p.id)).toContain(paymentId);

    // Voiding the invoice drops its payments from lists/totals and blocks new ones.
    const voided = await request(app)
      .patch(`/api/money/invoices/${invoiceId}`)
      .set(auth)
      .send({ status: "VOID" });
    expect(voided.status).toBe(200);

    const afterVoid = await request(app)
      .get(`/api/money/payments?status=PAID&jobId=${jobId}`)
      .set(auth);
    expect(afterVoid.body.data.items.map((p: { id: number }) => p.id)).not.toContain(paymentId);

    const onVoid = await request(app)
      .post("/api/money/payments")
      .set(auth)
      .send({ milestoneId, amount: 100, status: "PAID" });
    expect(onVoid.status).toBe(400);
  });
});
