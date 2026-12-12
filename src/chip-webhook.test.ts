import { createHmac } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { studioOwnerCredentials } from "./test-support/studio-owner.js";

// env.ts reads process.env on import, so the credentials must exist first.
process.env.CHIP_BRAND_ID = "test-brand";
process.env.CHIP_API_KEY = "test-key";
process.env.CHIP_WEBHOOK_SECRET = "test-webhook-secret";

const { default: app } = await import("./app.js");
const { db } = await import("./db/database.js");
const { chipWebhookEvents } = await import(
  "./db/schema/chip_webhook_events.js"
);
const { clients } = await import("./db/schema/clients.js");
const { jobs } = await import("./db/schema/jobs.js");
const { payments } = await import("./db/schema/money.js");

function sign(body: string) {
  return createHmac("sha256", "test-webhook-secret").update(body).digest("hex");
}

const { email, password } = studioOwnerCredentials();
let auth: { Authorization: string };
let studioId: number;
const createdClientIds: number[] = [];
const createdJobIds: number[] = [];
const createdEventIds: string[] = [];

beforeAll(async () => {
  const login = await request(app).post("/api/auth/login").send({ email, password });
  expect(login.status).toBe(200);
  auth = { Authorization: `Bearer ${login.body.data.accessToken as string}` };
  studioId = login.body.data.studio.id as number;
});

// Clients are archived by the API, never deleted, so clean up directly.
afterAll(async () => {
  if (createdEventIds.length > 0) {
    await db
      .delete(chipWebhookEvents)
      .where(inArray(chipWebhookEvents.eventId, createdEventIds));
  }
  if (createdJobIds.length > 0) {
    await db.delete(payments).where(inArray(payments.jobId, createdJobIds));
    await db.delete(jobs).where(inArray(jobs.id, createdJobIds));
  }
  if (createdClientIds.length > 0) {
    await db.delete(clients).where(inArray(clients.id, createdClientIds));
  }
});

async function newInvoice(milestones: { label: string; amount: number }[]) {
  const clientRes = await request(app)
    .post("/api/clients")
    .set(auth)
    .send({ name: `CHIP client ${Date.now()}` });
  expect(clientRes.status).toBe(201);
  const clientId = clientRes.body.data.client.id as number;
  createdClientIds.push(clientId);

  const jobRes = await request(app)
    .post("/api/jobs")
    .set(auth)
    .send({
      clientId,
      sessions: [{ label: "Nikah", startsAt: "2026-12-20T02:00:00.000Z" }],
    });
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
    milestoneIds: (invoiceRes.body.data.invoice.milestones as { id: number }[]).map(
      (m) => m.id,
    ),
  };
}

function paidEvent(reference: string) {
  const eventId = `evt_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  createdEventIds.push(`purchase.paid:${eventId}`);
  return JSON.stringify({
    id: eventId,
    event_type: "purchase.paid",
    status: "paid",
    reference,
  });
}

function postWebhook(body: string, signature: string) {
  return request(app)
    .post("/api/webhooks/chip")
    .set("Content-Type", "application/json")
    .set("X-Signature", signature)
    .send(body);
}

describe("CHIP webhook (stubbed credentials)", () => {
  it("settles the referenced milestone once and ignores retries", async () => {
    const { jobId, invoiceId, milestoneIds } = await newInvoice([
      { label: "Deposit", amount: 400 },
    ]);
    const milestoneId = milestoneIds[0]!;
    const body = paidEvent(`wc:${studioId}:${invoiceId}:${milestoneId}`);

    const badSignature = await postWebhook(body, "not-the-signature");
    expect(badSignature.status).toBe(401);

    const missingSignature = await request(app)
      .post("/api/webhooks/chip")
      .set("Content-Type", "application/json")
      .send(body);
    expect(missingSignature.status).toBe(401);

    // A valid signature for a different body is rejected too.
    const otherBody = await postWebhook(body, sign(`${body} `));
    expect(otherBody.status).toBe(401);

    const paid = await postWebhook(body, sign(body));
    expect(paid.status).toBe(200);
    expect(paid.body.data).toMatchObject({ duplicate: false, settled: true });

    const list = await request(app)
      .get("/api/money/payments")
      .query({ jobId })
      .set(auth);
    expect(list.status).toBe(200);
    const settled = list.body.data.items.find(
      (p: { milestoneId: number | null }) => p.milestoneId === milestoneId,
    );
    expect(settled.status).toBe("PAID");
    expect(settled.paidAt).toBeTruthy();

    const retry = await postWebhook(body, sign(body));
    expect(retry.status).toBe(200);
    expect(retry.body.data).toMatchObject({ duplicate: true, settled: false });

    // Studio CHIP flag is off, so checkout stays closed even with credentials.
    const tokenRes = await request(app)
      .post("/api/portal/tokens")
      .set(auth)
      .send({ jobId });
    const checkout = await request(app)
      .post(`/api/portal/${tokenRes.body.data.token}/checkout`)
      .send({ invoiceId });
    expect([409, 503]).toContain(checkout.status);
  });

  it("does not book a written-off milestone as paid on an invoice-level payment", async () => {
    const { jobId, invoiceId, milestoneIds } = await newInvoice([
      { label: "Deposit", amount: 300 },
      { label: "Balance", amount: 700 },
    ]);
    const [depositId, balanceId] = milestoneIds as [number, number];

    const writeOff = await request(app)
      .post("/api/money/payments")
      .set(auth)
      .send({ milestoneId: depositId, amount: 300, status: "WRITTEN_OFF" });
    expect(writeOff.status).toBe(201);

    const body = paidEvent(`wc:${studioId}:${invoiceId}:0`);
    const res = await postWebhook(body, sign(body));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ settled: true });

    const rows = await db.select().from(payments).where(eq(payments.jobId, jobId));
    const paidOnDeposit = rows.filter(
      (p) => p.milestoneId === depositId && p.status === "PAID",
    );
    const paidOnBalance = rows.filter(
      (p) => p.milestoneId === balanceId && p.status === "PAID",
    );
    expect(paidOnDeposit).toHaveLength(0);
    expect(paidOnBalance).toHaveLength(1);
    expect(Number(paidOnBalance[0]!.amount)).toBe(700);
  });
});
