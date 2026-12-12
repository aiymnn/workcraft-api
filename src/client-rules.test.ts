import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { and, eq, inArray } from "drizzle-orm";
import app from "./app.js";
import { db } from "./db/database.js";
import { auditLog } from "./db/schema/audit_log.js";
import { clients } from "./db/schema/clients.js";
import { jobs } from "./db/schema/jobs.js";
import { quotations } from "./db/schema/quotations.js";
import { studioOwnerCredentials } from "./test-support/studio-owner.js";

/** Client archive rules and ID-number privacy. Cleans up after itself. */
const { email, password } = studioOwnerCredentials();
const stamp = Date.now();
const createdIds: number[] = [];
let auth: { Authorization: string };

async function newClient(body: Record<string, unknown> = {}) {
  const res = await request(app)
    .post("/api/clients")
    .set(auth)
    .send({ name: `Client rules ${stamp} ${createdIds.length}`, ...body });
  expect(res.status).toBe(201);
  const id = res.body.data.client.id as number;
  createdIds.push(id);
  return id;
}

beforeAll(async () => {
  const login = await request(app).post("/api/auth/login").send({ email, password });
  expect(login.status).toBe(200);
  auth = { Authorization: `Bearer ${login.body.data.accessToken as string}` };
});

afterAll(async () => {
  if (createdIds.length === 0) return;
  await db.delete(jobs).where(inArray(jobs.clientId, createdIds));
  await db.delete(quotations).where(inArray(quotations.clientId, createdIds));
  await db.delete(clients).where(inArray(clients.id, createdIds));
});

describe("archiving a client", () => {
  it("is refused while the client has a confirmed job", async () => {
    const clientId = await newClient();
    const job = await request(app).post("/api/jobs").set(auth).send({ clientId });
    expect(job.status).toBe(201);

    const res = await request(app).delete(`/api/clients/${clientId}`).set(auth);
    expect(res.status).toBe(409);
  });

  it("hides the client and blocks new quotes and jobs for them", async () => {
    const clientId = await newClient();
    expect((await request(app).delete(`/api/clients/${clientId}`).set(auth)).status).toBe(200);

    const list = await request(app)
      .get(`/api/clients?search=${encodeURIComponent(`Client rules ${stamp}`)}`)
      .set(auth);
    const ids = (list.body.data.items as { id: number }[]).map((c) => c.id);
    expect(ids).not.toContain(clientId);

    const withRetired = await request(app)
      .get(`/api/clients?includeRetired=true&search=${encodeURIComponent(`Client rules ${stamp}`)}`)
      .set(auth);
    expect((withRetired.body.data.items as { id: number }[]).map((c) => c.id)).toContain(clientId);

    expect(
      (await request(app).post("/api/quotations").set(auth).send({ clientId })).status,
    ).toBe(400);
    expect((await request(app).post("/api/jobs").set(auth).send({ clientId })).status).toBe(400);
  });
});

describe("client ID numbers", () => {
  it("are never written into the audit trail", async () => {
    const clientId = await newClient({ nricOrSsm: "900101-14-5555", tin: "IG1234567890" });
    await request(app)
      .patch(`/api/clients/${clientId}`)
      .set(auth)
      .send({ nricOrSsm: "900101-14-6666" });

    const entries = await db
      .select({ changes: auditLog.changes, metadata: auditLog.metadata })
      .from(auditLog)
      .where(and(eq(auditLog.entityType, "client"), eq(auditLog.entityId, String(clientId))));
    expect(entries.length).toBeGreaterThanOrEqual(2);
    const text = JSON.stringify(entries);
    expect(text).not.toContain("900101");
    expect(text).not.toContain("IG1234567890");
    expect(text).toContain("nricOrSsm");
  });
});
