import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { inArray } from "drizzle-orm";
import app from "./app.js";
import { db } from "./db/database.js";
import { clients } from "./db/schema/clients.js";
import { jobs } from "./db/schema/jobs.js";
import { quotations } from "./db/schema/quotations.js";
import { studioOwnerCredentials } from "./test-support/studio-owner.js";

/** Job rules, the client portal payload, and cancelled-job money. Cleans up. */
const { email, password } = studioOwnerCredentials();
const stamp = Date.now();
const clientIds: number[] = [];
let auth: { Authorization: string };

async function newClient() {
  const res = await request(app)
    .post("/api/clients")
    .set(auth)
    .send({ name: `Job rules ${stamp} ${clientIds.length}` });
  expect(res.status).toBe(201);
  const id = res.body.data.client.id as number;
  clientIds.push(id);
  return id;
}

/** Quote → convert: a job with a draft invoice and one deposit due today. */
async function bookedJob(clientId: number) {
  const quote = await request(app)
    .post("/api/quotations")
    .set(auth)
    .send({
      clientId,
      status: "SENT",
      lineItems: [{ name: "Coverage", quantity: 1, unitPrice: 1000 }],
      paymentRows: [{ label: "Deposit", type: "FIXED", value: 1000, dueAnchor: "TODAY" }],
    });
  expect(quote.status).toBe(201);
  const quotationId = quote.body.data.quotation.id as number;
  const converted = await request(app)
    .post(`/api/quotations/${quotationId}/convert`)
    .set(auth)
    .send({});
  expect(converted.status).toBe(201);
  const jobId = converted.body.data.job.id as number;
  const job = await request(app).get(`/api/jobs/${jobId}`).set(auth);
  const invoices = await request(app).get(`/api/money/invoices?jobId=${jobId}`).set(auth);
  const invoice = (invoices.body.data.items as { id: number; number: string; jobId: number }[])
    .find((row) => row.jobId === jobId);
  expect(invoice).toBeTruthy();
  return { jobId, quotationId, job: job.body.data.job, invoice: invoice! };
}

beforeAll(async () => {
  const login = await request(app).post("/api/auth/login").send({ email, password });
  expect(login.status).toBe(200);
  auth = { Authorization: `Bearer ${login.body.data.accessToken as string}` };
});

afterAll(async () => {
  if (clientIds.length === 0) return;
  await db.delete(jobs).where(inArray(jobs.clientId, clientIds));
  await db.delete(quotations).where(inArray(quotations.clientId, clientIds));
  await db.delete(clients).where(inArray(clients.id, clientIds));
});

describe("job rules", () => {
  it("won't move a billed job to another client", async () => {
    const { jobId } = await bookedJob(await newClient());
    const other = await newClient();
    const res = await request(app).patch(`/api/jobs/${jobId}`).set(auth).send({ clientId: other });
    expect(res.status).toBe(409);
  });

  it("won't link a quotation that already booked another job", async () => {
    const clientId = await newClient();
    const { quotationId } = await bookedJob(clientId);
    const second = await request(app).post("/api/jobs").set(auth).send({ clientId });
    expect(second.status).toBe(201);
    const res = await request(app)
      .patch(`/api/jobs/${second.body.data.job.id}`)
      .set(auth)
      .send({ quotationId });
    expect(res.status).toBe(409);
  });
});

describe("client portal", () => {
  it("never sends staff notes and hides voided invoices", async () => {
    const { jobId, invoice } = await bookedJob(await newClient());
    await request(app)
      .patch(`/api/jobs/${jobId}`)
      .set(auth)
      .send({ notes: "STAFF ONLY: client haggles a lot" });

    const issued = await request(app).post("/api/portal/tokens").set(auth).send({ jobId });
    expect(issued.status).toBe(201);
    const token = issued.body.data.token as string;

    const before = await request(app).get(`/api/portal/${token}`);
    expect(before.status).toBe(200);
    expect(JSON.stringify(before.body)).not.toContain("STAFF ONLY");
    expect(before.body.data.job.notes).toBeUndefined();
    expect((before.body.data.invoices as { id: number }[]).map((i) => i.id)).toContain(invoice.id);

    const voided = await request(app)
      .patch(`/api/money/invoices/${invoice.id}`)
      .set(auth)
      .send({ status: "VOID" });
    expect(voided.status).toBe(200);

    const after = await request(app).get(`/api/portal/${token}`);
    expect((after.body.data.invoices as { id: number }[]).map((i) => i.id)).not.toContain(invoice.id);
  });

  it("rejects an unknown portal token", async () => {
    expect((await request(app).get("/api/portal/not-a-real-portal-token")).status).toBe(404);
  });
});

describe("cancelled jobs", () => {
  it("stop asking for payment on the dashboard", async () => {
    const { jobId, invoice } = await bookedJob(await newClient());
    const labels = async () => {
      const res = await request(app).get("/api/dashboard").set(auth);
      return (res.body.data.attention as { label: string }[]).map((a) => a.label);
    };
    expect((await labels()).some((label) => label.startsWith(invoice.number))).toBe(true);

    const cancelled = await request(app)
      .patch(`/api/jobs/${jobId}`)
      .set(auth)
      .send({ status: "CANCELLED" });
    expect(cancelled.status).toBe(200);
    expect((await labels()).some((label) => label.startsWith(invoice.number))).toBe(false);
  });
});
