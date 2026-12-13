import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { eq } from "drizzle-orm";
import app from "./app.js";
import { db } from "./db/database.js";
import { clients } from "./db/schema/clients.js";
import { jobs } from "./db/schema/jobs.js";
import { quotations } from "./db/schema/quotations.js";
import { studioOwnerCredentials } from "./test-support/studio-owner.js";

/** Quotation status rules and the client-facing accept link. Cleans up after itself. */
const { email, password } = studioOwnerCredentials();

let auth: { Authorization: string };
let clientId: number;
let otherClientId: number;

async function createQuote(extra: Record<string, unknown> = {}) {
  const res = await request(app)
    .post("/api/quotations")
    .set(auth)
    .send({
      clientId,
      lineItems: [{ name: "Coverage", quantity: 1, unitPrice: 1000 }],
      sessions: [{ label: "Nikah" }],
      ...extra,
    });
  expect(res.status).toBe(201);
  return res.body.data.quotation as { id: number; status: string };
}

async function patchQuote(id: number, body: Record<string, unknown>) {
  return request(app).patch(`/api/quotations/${id}`).set(auth).send(body);
}

async function bookingToken(id: number) {
  const res = await request(app)
    .post(`/api/quotations/${id}/booking-link`)
    .set(auth)
    .send({});
  expect([200, 201]).toContain(res.status);
  return res.body.data.token as string;
}

beforeAll(async () => {
  const login = await request(app).post("/api/auth/login").send({ email, password });
  expect(login.status).toBe(200);
  auth = { Authorization: `Bearer ${login.body.data.accessToken as string}` };

  const stamp = Date.now();
  for (const name of [`Quote rules ${stamp}`, `Quote rules other ${stamp}`]) {
    const res = await request(app).post("/api/clients").set(auth).send({ name });
    expect(res.status).toBe(201);
    if (clientId === undefined) clientId = res.body.data.client.id as number;
    else otherClientId = res.body.data.client.id as number;
  }
});

afterAll(async () => {
  for (const id of [clientId, otherClientId].filter(Boolean)) {
    // Jobs cascade to sessions, contracts, invoices and activity.
    await db.delete(jobs).where(eq(jobs.clientId, id));
    await db.delete(quotations).where(eq(quotations.clientId, id));
    await db.delete(clients).where(eq(clients.id, id));
  }
});

describe("staff status changes", () => {
  it("records who accepted and clears it when the quote is reopened", async () => {
    const quote = await createQuote();

    const accepted = await patchQuote(quote.id, { status: "ACCEPTED" });
    expect(accepted.status).toBe(200);
    expect(accepted.body.data.quotation.acceptedVia).toBe("STAFF");
    expect(accepted.body.data.quotation.acceptedAt).toBeTruthy();

    const lost = await patchQuote(quote.id, { status: "LOST" });
    expect(lost.status).toBe(200);
    expect(lost.body.data.quotation.acceptedVia).toBeNull();
    expect(lost.body.data.quotation.acceptedAt).toBeNull();
  });

  it("locks status and client once the quote became a job", async () => {
    const quote = await createQuote({ status: "SENT" });
    const converted = await request(app)
      .post(`/api/quotations/${quote.id}/convert`)
      .set(auth)
      .send({});
    expect(converted.status).toBe(201);

    expect((await patchQuote(quote.id, { status: "LOST" })).status).toBe(409);
    expect((await patchQuote(quote.id, { clientId: otherClientId })).status).toBe(409);
    // Other edits (and re-sending the same status) still work.
    expect(
      (await patchQuote(quote.id, { status: "ACCEPTED", notes: "Updated note" })).status,
    ).toBe(200);
  });

  it("rejects a session that ends before it starts", async () => {
    const res = await request(app)
      .post("/api/quotations")
      .set(auth)
      .send({
        clientId,
        sessions: [
          {
            label: "Backwards",
            startsAt: "2027-01-10T10:00:00.000Z",
            endsAt: "2027-01-10T09:00:00.000Z",
          },
        ],
      });
    expect(res.status).toBe(400);
  });
});

describe("client booking link", () => {
  it("accepts once, even when two accepts arrive together", async () => {
    const quote = await createQuote({ status: "SENT" });
    const token = await bookingToken(quote.id);

    const [first, second] = await Promise.all([
      request(app).post(`/api/public/quotations/${token}/accept`).send({ agreementAccepted: true }),
      request(app).post(`/api/public/quotations/${token}/accept`).send({ agreementAccepted: true }),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const fresh = [first.body.data.alreadyAccepted, second.body.data.alreadyAccepted];
    expect(fresh.filter((value) => value === false)).toHaveLength(1);
    expect(first.body.data.quotation.status).toBe("ACCEPTED");
  });

  it("rejects client session times that end before they start", async () => {
    const quote = await createQuote({ status: "SENT" });
    const token = await bookingToken(quote.id);
    const res = await request(app)
      .post(`/api/public/quotations/${token}/accept`)
      .send({
        agreementAccepted: true,
        sessions: [
          { startsAt: "2027-02-01T10:00:00.000Z", endsAt: "2027-02-01T08:00:00.000Z" },
        ],
      });
    expect(res.status).toBe(400);
    const after = await request(app).get(`/api/public/quotations/${token}`);
    expect(after.body.data.quotation.status).toBe("SENT");
  });

  it("treats a lost quote's link as dead", async () => {
    const quote = await createQuote({ status: "SENT" });
    const token = await bookingToken(quote.id);
    expect((await patchQuote(quote.id, { status: "LOST" })).status).toBe(200);
    expect((await request(app).get(`/api/public/quotations/${token}`)).status).toBe(404);
    expect(
      (
        await request(app)
          .post(`/api/public/quotations/${token}/accept`)
          .send({ agreementAccepted: true })
      ).status,
    ).toBe(409);
  });

  it("rejects an unknown token", async () => {
    const res = await request(app).get("/api/public/quotations/not-a-real-token-123");
    expect(res.status).toBe(404);
  });
});
