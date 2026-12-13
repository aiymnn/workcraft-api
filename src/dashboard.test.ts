import { beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import app from "./app.js";
import { studioOwnerCredentials } from "./test-support/studio-owner.js";
import {
  dashboardVisibilityFor,
  getDashboardSummary,
} from "./services/dashboard.service.js";

const { email: ownerEmail, password: ownerPassword } = studioOwnerCredentials();

let ownerAuth: { Authorization: string };
let studioId: number;

beforeAll(async () => {
  const res = await request(app)
    .post("/api/auth/login")
    .send({ email: ownerEmail, password: ownerPassword });
  expect(res.status).toBe(200);
  ownerAuth = { Authorization: `Bearer ${res.body.data.accessToken as string}` };
  const me = await request(app).get("/api/auth/me").set(ownerAuth);
  studioId = me.body.data.studio.id as number;
});

describe("dashboard API", () => {
  it("returns every section to the Owner", async () => {
    const res = await request(app).get("/api/dashboard?period=30").set(ownerAuth);
    expect(res.status).toBe(200);
    expect(res.body.data.visibility).toEqual({
      money: true,
      jobs: true,
      quotations: true,
      clients: true,
    });
    expect(res.body.data.profit).not.toBeNull();
    expect(res.body.data.nextSessions).toBeInstanceOf(Array);
  });

  it("rejects an oversized custom range", async () => {
    const res = await request(app)
      .get("/api/dashboard?from=1900-01-01&to=2026-01-01")
      .set(ownerAuth);
    expect(res.status).toBe(400);
  });

  it("rejects from after to", async () => {
    const res = await request(app)
      .get("/api/dashboard?from=2026-02-01&to=2026-01-01")
      .set(ownerAuth);
    expect(res.status).toBe(400);
  });
});

describe("dashboard visibility", () => {
  it("maps permissions to sections", () => {
    expect(dashboardVisibilityFor(["jobs.view", "calendar.view"])).toEqual({
      money: false,
      jobs: true,
      quotations: false,
      clients: false,
    });
  });

  it("hides money figures from a role without money.view", async () => {
    const summary = await getDashboardSummary(studioId, { period: 30 }, {
      money: false,
      jobs: true,
      quotations: false,
      clients: false,
    });
    expect(summary.profit).toBeNull();
    expect(summary.cashflow).toBeNull();
    expect(summary.attention).toBeNull();
    expect(summary.kpis.expectedIncome).toBeNull();
    expect(summary.kpis.averagePerClient).toBeNull();
    expect(summary.kpis.clientsTotal).toBeNull();
    expect(summary.quotations).toBeNull();
    expect(summary.nextSessions).toBeInstanceOf(Array);
  });

  it("hides jobs and sessions from a role without jobs.view", async () => {
    const summary = await getDashboardSummary(studioId, { period: 30 }, {
      money: true,
      jobs: false,
      quotations: true,
      clients: true,
    });
    expect(summary.nextSessions).toBeNull();
    expect(summary.leads).toBeNull();
    expect(summary.kpis.bookedAhead).toBeNull();
    expect(summary.profit).not.toBeNull();
  });
});
