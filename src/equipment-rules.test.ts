import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { and, eq, inArray } from "drizzle-orm";
import app from "./app.js";
import { db } from "./db/database.js";
import { auditLog } from "./db/schema/audit_log.js";
import { clients } from "./db/schema/clients.js";
import { crewContacts } from "./db/schema/crew_contacts.js";
import { equipmentAssets } from "./db/schema/equipment_assets.js";
import { equipmentBookings } from "./db/schema/equipment_bookings.js";
import { jobs } from "./db/schema/jobs.js";
import { studios } from "./db/schema/studios.js";
import { studioOwnerCredentials } from "./test-support/studio-owner.js";

/** Equipment status/link rules, bookings, scoping and audit. Cleans up. */
const { email, password } = studioOwnerCredentials();
const stamp = Date.now();
const assetIds: number[] = [];
const clientIds: number[] = [];
const crewIds: number[] = [];
let otherStudioId: number | null = null;
let studioId: number;
let auth: { Authorization: string };

type Asset = {
  id: number;
  studioId: number;
  status: string;
  jobId: number | null;
  crewContactId: number | null;
};

async function newAsset(body: Record<string, unknown> = {}) {
  const res = await request(app)
    .post("/api/equipment")
    .set(auth)
    .send({ name: `Kit rules ${stamp} ${assetIds.length}`, ...body });
  if (res.status === 201) assetIds.push(res.body.data.asset.id as number);
  return res;
}

async function createdAsset(body: Record<string, unknown> = {}) {
  const res = await newAsset(body);
  expect(res.status).toBe(201);
  return res.body.data.asset as Asset;
}

async function newJob(sessions: { startsAt: string; endsAt?: string }[] = []) {
  const client = await request(app)
    .post("/api/clients")
    .set(auth)
    .send({ name: `Kit rules ${stamp} client ${clientIds.length}` });
  expect(client.status).toBe(201);
  const clientId = client.body.data.client.id as number;
  clientIds.push(clientId);
  const job = await request(app)
    .post("/api/jobs")
    .set(auth)
    .send({ clientId, sessions });
  expect(job.status).toBe(201);
  return job.body.data.job.id as number;
}

async function newCrew(studio: number, retired = false) {
  const result = await db.insert(crewContacts).values({
    studioId: studio,
    name: `Kit rules ${stamp} crew ${crewIds.length}`,
    retiredAt: retired ? new Date() : null,
  });
  const id = result[0].insertId;
  crewIds.push(id);
  return id;
}

function bookingsFor(assetId: number) {
  return db
    .select()
    .from(equipmentBookings)
    .where(eq(equipmentBookings.equipmentAssetId, assetId));
}

function patch(id: number, body: Record<string, unknown>) {
  return request(app).patch(`/api/equipment/${id}`).set(auth).send(body);
}

beforeAll(async () => {
  const login = await request(app).post("/api/auth/login").send({ email, password });
  expect(login.status).toBe(200);
  auth = { Authorization: `Bearer ${login.body.data.accessToken as string}` };
  studioId = (await createdAsset()).studioId;
});

afterAll(async () => {
  if (assetIds.length > 0) {
    await db.delete(equipmentAssets).where(inArray(equipmentAssets.id, assetIds));
    await db
      .delete(auditLog)
      .where(
        and(
          eq(auditLog.entityType, "equipment"),
          inArray(auditLog.entityId, assetIds.map(String)),
        ),
      );
  }
  if (clientIds.length > 0) {
    await db.delete(jobs).where(inArray(jobs.clientId, clientIds));
    await db.delete(clients).where(inArray(clients.id, clientIds));
  }
  if (crewIds.length > 0) {
    await db.delete(crewContacts).where(inArray(crewContacts.id, crewIds));
  }
  if (otherStudioId !== null) {
    // Jobs restrict client deletes, so clear them before the studio cascade.
    await db.delete(jobs).where(eq(jobs.studioId, otherStudioId));
    await db.delete(studios).where(eq(studios.id, otherStudioId));
  }
});

describe("equipment access", () => {
  it("needs a signed-in user", async () => {
    expect((await request(app).get("/api/equipment")).status).toBe(401);
    expect((await request(app).post("/api/equipment").send({ name: "x" })).status).toBe(401);
  });
});

describe("status decides the job and crew links", () => {
  it("needs a job for On job and a crew contact for With crew", async () => {
    expect((await newAsset({ status: "ON_JOB" })).status).toBe(400);
    expect((await newAsset({ status: "WITH_CREW" })).status).toBe(400);
  });

  it("refuses a job or crew link the status doesn't allow", async () => {
    const jobId = await newJob();
    const crewId = await newCrew(studioId);
    expect((await newAsset({ status: "IN_STUDIO", jobId })).status).toBe(400);
    expect((await newAsset({ status: "IN_REPAIR", jobId })).status).toBe(409);
    expect((await newAsset({ status: "ON_JOB", jobId, crewContactId: crewId })).status).toBe(400);
  });

  it("drops the job link and booking when kit goes back to the studio", async () => {
    const jobId = await newJob([
      { startsAt: "2027-03-01T09:00:00.000Z", endsAt: "2027-03-01T17:00:00.000Z" },
    ]);
    const asset = await createdAsset({ status: "ON_JOB", jobId });
    const [booking] = await bookingsFor(asset.id);
    expect(booking?.jobId).toBe(jobId);
    expect(booking?.startsAt.toISOString()).toBe("2027-03-01T09:00:00.000Z");
    expect(booking?.endsAt.toISOString()).toBe("2027-03-01T17:00:00.000Z");

    const res = await patch(asset.id, { status: "IN_STUDIO" });
    expect(res.status).toBe(200);
    expect(res.body.data.asset.jobId).toBeNull();
    expect(await bookingsFor(asset.id)).toHaveLength(0);
  });

  it("retiring kit on a job releases the job instead of keeping it", async () => {
    const jobId = await newJob();
    const asset = await createdAsset({ status: "ON_JOB", jobId });
    const res = await patch(asset.id, { status: "RETIRED" });
    expect(res.status).toBe(200);
    expect(res.body.data.asset).toMatchObject({ status: "RETIRED", jobId: null });
    expect(await bookingsFor(asset.id)).toHaveLength(0);
  });

  it("moving from crew to a job drops the crew link", async () => {
    const crewId = await newCrew(studioId);
    const jobId = await newJob();
    const asset = await createdAsset({ status: "WITH_CREW", crewContactId: crewId });
    const res = await patch(asset.id, { status: "ON_JOB", jobId });
    expect(res.status).toBe(200);
    expect(res.body.data.asset).toMatchObject({ jobId, crewContactId: null });
  });

  it("keeps one booking when kit moves to another job", async () => {
    const first = await newJob([{ startsAt: "2027-04-01T09:00:00.000Z" }]);
    const second = await newJob([{ startsAt: "2027-04-02T09:00:00.000Z" }]);
    const asset = await createdAsset({ status: "ON_JOB", jobId: first });
    expect((await patch(asset.id, { jobId: second })).status).toBe(200);
    const rows = await bookingsFor(asset.id);
    expect(rows.map((row) => row.jobId)).toEqual([second]);
  });
});

describe("only active jobs and crew take new kit", () => {
  it("refuses a cancelled job, but kit already on it can still be edited", async () => {
    const jobId = await newJob();
    const asset = await createdAsset({ status: "ON_JOB", jobId });
    const cancel = await request(app)
      .patch(`/api/jobs/${jobId}`)
      .set(auth)
      .send({ status: "CANCELLED" });
    expect(cancel.status).toBe(200);

    expect((await newAsset({ status: "ON_JOB", jobId })).status).toBe(409);
    const rename = await patch(asset.id, { name: `Kit rules ${stamp} renamed`, jobId });
    expect(rename.status).toBe(200);
  });

  it("refuses a retired crew contact", async () => {
    const crewId = await newCrew(studioId, true);
    expect((await newAsset({ status: "WITH_CREW", crewContactId: crewId })).status).toBe(409);
  });
});

describe("studio scoping", () => {
  it("won't link or touch another studio's job, crew or kit", async () => {
    const studio = await db
      .insert(studios)
      .values({ name: `Kit rules ${stamp} other`, workingDays: [1, 2, 3, 4, 5] });
    otherStudioId = studio[0].insertId;
    const client = await db
      .insert(clients)
      .values({ studioId: otherStudioId, name: `Kit rules ${stamp} other client` });
    const job = await db
      .insert(jobs)
      .values({ studioId: otherStudioId, clientId: client[0].insertId });
    const crewId = await newCrew(otherStudioId);
    const asset = await db
      .insert(equipmentAssets)
      .values({ studioId: otherStudioId, name: `Kit rules ${stamp} other kit` });
    const foreignAssetId = asset[0].insertId;

    expect((await newAsset({ status: "ON_JOB", jobId: job[0].insertId })).status).toBe(400);
    expect((await newAsset({ status: "WITH_CREW", crewContactId: crewId })).status).toBe(400);
    expect((await request(app).get(`/api/equipment/${foreignAssetId}`).set(auth)).status).toBe(404);
    expect((await patch(foreignAssetId, { name: "Taken" })).status).toBe(404);
    expect((await request(app).delete(`/api/equipment/${foreignAssetId}`).set(auth)).status).toBe(404);

    const list = await request(app)
      .get(`/api/equipment?search=${encodeURIComponent(`Kit rules ${stamp} other`)}`)
      .set(auth);
    expect(list.body.data.items).toHaveLength(0);
    // afterAll removes the other studio; its client, crew and kit cascade.
  });
});

describe("deleting kit", () => {
  it("removes its bookings and leaves an audit trail", async () => {
    const jobId = await newJob();
    const asset = await createdAsset({ status: "ON_JOB", jobId });
    expect((await patch(asset.id, { status: "IN_REPAIR" })).status).toBe(200);
    expect((await patch(asset.id, { status: "ON_JOB", jobId })).status).toBe(200);
    expect((await request(app).delete(`/api/equipment/${asset.id}`).set(auth)).status).toBe(200);
    expect(await bookingsFor(asset.id)).toHaveLength(0);

    const entries = await db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(
        and(eq(auditLog.entityType, "equipment"), eq(auditLog.entityId, String(asset.id))),
      );
    const actions = entries.map((row) => row.action);
    expect(actions).toContain("equipment.created");
    expect(actions.filter((a) => a === "equipment.updated")).toHaveLength(2);
    expect(actions).toContain("equipment.deleted");
  });
});
