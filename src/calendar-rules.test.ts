import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import app from "./app.js";
import { db } from "./db/database.js";
import { clients } from "./db/schema/clients.js";
import { jobSessions, jobs } from "./db/schema/jobs.js";
import { studios } from "./db/schema/studios.js";
import { isGoogleConfigured } from "./lib/google-oauth.js";
import { studioOwnerCredentials } from "./test-support/studio-owner.js";

/**
 * Calendar read rules: auth, range limits, studio scoping, cancelled jobs,
 * and Google sync failing safely. Uses a far-future window so it never meets
 * real bookings, and cleans up everything it creates.
 */
const { email, password } = studioOwnerCredentials();
const stamp = Date.now();
const clientIds: number[] = [];
let otherStudioId: number | null = null;
let otherClientId: number | null = null;
let auth: { Authorization: string };

const windowFrom = "2037-03-01T00:00:00.000Z";
const windowTo = "2037-03-31T23:59:59.999Z";

type CalendarSessionBody = {
  id: number;
  jobId: number;
  startsAt: string;
  googleEventId?: unknown;
  job: { id: number; status: string };
  client: { id: number; name: string };
};

async function newClient() {
  const res = await request(app)
    .post("/api/clients")
    .set(auth)
    .send({ name: `Calendar rules ${stamp} ${clientIds.length}` });
  expect(res.status).toBe(201);
  const id = res.body.data.client.id as number;
  clientIds.push(id);
  return id;
}

async function newJob(clientId: number, startsAt: string[]) {
  const res = await request(app)
    .post("/api/jobs")
    .set(auth)
    .send({
      clientId,
      sessions: startsAt.map((at, index) => ({
        label: `Calendar rules session ${index}`,
        startsAt: at,
        venue: "Test hall",
      })),
    });
  expect(res.status).toBe(201);
  return res.body.data.job.id as number;
}

async function listSessions(from = windowFrom, to = windowTo) {
  const res = await request(app)
    .get("/api/calendar/sessions")
    .query({ from, to })
    .set(auth);
  expect(res.status).toBe(200);
  return res.body.data.sessions as CalendarSessionBody[];
}

beforeAll(async () => {
  const login = await request(app).post("/api/auth/login").send({ email, password });
  expect(login.status).toBe(200);
  auth = { Authorization: `Bearer ${login.body.data.accessToken as string}` };
});

afterAll(async () => {
  if (clientIds.length > 0) {
    await db.delete(jobs).where(inArray(jobs.clientId, clientIds));
    await db.delete(clients).where(inArray(clients.id, clientIds));
  }
  if (otherClientId !== null) {
    await db.delete(jobs).where(eq(jobs.clientId, otherClientId));
    await db.delete(clients).where(eq(clients.id, otherClientId));
  }
  if (otherStudioId !== null) {
    await db.delete(studios).where(eq(studios.id, otherStudioId));
  }
});

describe("calendar access", () => {
  it("needs a signed-in user", async () => {
    const res = await request(app)
      .get("/api/calendar/sessions")
      .query({ from: windowFrom, to: windowTo });
    expect(res.status).toBe(401);
    const pdf = await request(app).post("/api/calendar/crew-schedule/pdf").send({});
    expect(pdf.status).toBe(401);
  });
});

describe("calendar range", () => {
  it("requires valid from/to in order", async () => {
    const missing = await request(app).get("/api/calendar/sessions").set(auth);
    expect(missing.status).toBe(400);
    const invalid = await request(app)
      .get("/api/calendar/sessions")
      .query({ from: "not-a-date", to: windowTo })
      .set(auth);
    expect(invalid.status).toBe(400);
    const reversed = await request(app)
      .get("/api/calendar/sessions")
      .query({ from: windowTo, to: windowFrom })
      .set(auth);
    expect(reversed.status).toBe(400);
  });

  it("refuses a window of several years but allows the 2-year crew view", async () => {
    const tooWide = await request(app)
      .get("/api/calendar/sessions")
      .query({ from: "2091-01-01T00:00:00.000Z", to: "2096-01-01T00:00:00.000Z" })
      .set(auth);
    expect(tooWide.status).toBe(400);
    expect(tooWide.body.status).toBe("error");

    // Same shape the web "All upcoming" crew tab sends (today → +2 years).
    const twoYears = await request(app)
      .get("/api/calendar/sessions")
      .query({ from: "2091-01-01T00:00:00.000Z", to: "2093-01-01T23:59:59.999Z" })
      .set(auth);
    expect(twoYears.status).toBe(200);
  });
});

describe("calendar sessions", () => {
  it("lists in-window sessions with client and job, inclusive bounds", async () => {
    const clientId = await newClient();
    const jobId = await newJob(clientId, [
      windowFrom, // exactly on the lower bound
      "2037-03-15T02:00:00.000Z",
      "2037-03-31T23:59:00.000Z", // last minute of the window (TIMESTAMP has no ms)
      "2037-04-01T00:00:00.000Z", // outside
    ]);

    const mine = (await listSessions()).filter((s) => s.jobId === jobId);
    expect(mine.map((s) => s.startsAt)).toEqual([
      windowFrom,
      "2037-03-15T02:00:00.000Z",
      "2037-03-31T23:59:00.000Z",
    ]);
    for (const session of mine) {
      expect(session.client).toEqual({ id: clientId, name: expect.any(String) });
      expect(session.job.id).toBe(jobId);
      expect(session.job.status).toBe("CONFIRMED");
      // The stored Google event id belongs to one user's calendar.
      expect(session).not.toHaveProperty("googleEventId");
    }
  });

  it("hides sessions of cancelled jobs", async () => {
    const clientId = await newClient();
    const jobId = await newJob(clientId, ["2037-03-20T03:00:00.000Z"]);
    expect((await listSessions()).some((s) => s.jobId === jobId)).toBe(true);

    const cancel = await request(app)
      .patch(`/api/jobs/${jobId}`)
      .set(auth)
      .send({ status: "CANCELLED" });
    expect(cancel.status).toBe(200);
    expect((await listSessions()).some((s) => s.jobId === jobId)).toBe(false);
  });

  it("never shows another studio's sessions", async () => {
    const [studio] = await db
      .insert(studios)
      .values({ name: `Calendar rules other ${stamp}`, workingDays: [1, 2, 3, 4, 5] })
      .$returningId();
    otherStudioId = studio!.id;
    const [client] = await db
      .insert(clients)
      .values({ studioId: otherStudioId, name: `Calendar rules foreign ${stamp}` })
      .$returningId();
    otherClientId = client!.id;
    const [job] = await db
      .insert(jobs)
      .values({ studioId: otherStudioId, clientId: otherClientId })
      .$returningId();
    await db.insert(jobSessions).values({
      jobId: job!.id,
      startsAt: new Date("2037-03-10T02:00:00.000Z"),
    });

    const sessions = await listSessions();
    expect(sessions.some((s) => s.jobId === job!.id)).toBe(false);
    expect(sessions.some((s) => s.client.id === otherClientId)).toBe(false);
  });
});

describe("crew schedule PDF", () => {
  it("validates the body and returns a PDF", async () => {
    const bad = await request(app)
      .post("/api/calendar/crew-schedule/pdf")
      .set(auth)
      .send({ whoLabel: "", windowLabel: "x", rows: [] });
    expect(bad.status).toBe(400);

    const ok = await request(app)
      .post("/api/calendar/crew-schedule/pdf")
      .set(auth)
      .send({
        whoLabel: "Everyone",
        windowLabel: "Next 30 days",
        rows: [
          {
            date: "Sun, 15 Mar 2037",
            start: "10:00",
            end: "14:00",
            type: "Solemnization",
            clientName: "Calendar rules",
            venue: "Test hall",
            role: "Photographer",
            personName: "Test crew",
          },
        ],
      });
    expect(ok.status).toBe(200);
    expect(ok.headers["content-type"]).toContain("application/pdf");
  });
});

describe("Google calendar sync", () => {
  it("never exposes stored tokens on the account profile", async () => {
    const res = await request(app).get("/api/account/profile").set(auth);
    expect(res.status).toBe(200);
    const body = JSON.stringify(res.body);
    expect(body).not.toMatch(/accessTokenEnc|refreshTokenEnc|access_token|refresh_token/);
  });

  it.runIf(!isGoogleConfigured())("fails safely when Google env is unset", async () => {
    const start = await request(app)
      .get("/api/account/oauth/google/start")
      .query({ purpose: "calendar" })
      .set(auth);
    expect(start.status).toBe(503);
    const sync = await request(app)
      .post("/api/account/oauth/google/sync")
      .set(auth)
      .send({ purpose: "calendar" });
    expect(sync.status).toBe(503);
    expect(sync.body.status).toBe("error");
  });
});
