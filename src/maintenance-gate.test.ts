import { beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { studioOwnerCredentials } from "./test-support/studio-owner.js";

/**
 * The maintenance gate, with the maintenance state faked in this file only
 * (test files run in parallel on one database, so never switch it on for real).
 */
const state = vi.hoisted(() => ({ enabled: false }));
vi.mock("./services/maintenance.service.js", () => ({
  getMaintenance: async () => ({
    enabled: state.enabled,
    message: state.enabled ? "Back by 10:00 PM tonight." : null,
    updatedAt: null,
    updatedBy: null,
  }),
  setMaintenance: async () => {
    throw new Error("not used in this test");
  },
}));

const { default: app } = await import("./app.js");

const adminEmail = process.env.SYSTEM_ADMIN_EMAIL?.trim().toLowerCase();
const adminPassword = process.env.SYSTEM_ADMIN_PASSWORD;

let ownerAuth: { Authorization: string };

beforeAll(async () => {
  state.enabled = false;
  const { email, password } = studioOwnerCredentials();
  const login = await request(app).post("/api/auth/login").send({ email, password });
  expect(login.status).toBe(200);
  ownerAuth = { Authorization: `Bearer ${login.body.data.accessToken as string}` };
});

describe("maintenance mode gate", () => {
  it("lets everything through while it's off", async () => {
    state.enabled = false;
    expect((await request(app).get("/api/clients").set(ownerAuth)).status).toBe(200);
    const health = await request(app).get("/api/health");
    expect(health.body.maintenance).toBe(false);
  });

  it("shows studio staff and public links the maintenance answer while it's on", async () => {
    state.enabled = true;
    const res = await request(app).get("/api/clients").set(ownerAuth);
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: "MAINTENANCE", message: "Back by 10:00 PM tonight." });
    expect(res.headers["retry-after"]).toBe("300");
    expect((await request(app).get("/api/portal/any-token")).status).toBe(503);
    state.enabled = false;
  });

  it("keeps health, sign-in and the session check open", async () => {
    state.enabled = true;
    const health = await request(app).get("/api/health");
    expect(health.status).toBe(200); // Docker's healthcheck must stay green
    expect(health.body).toMatchObject({ maintenance: true, maintenanceMessage: "Back by 10:00 PM tonight." });
    expect((await request(app).get("/api/auth/me").set(ownerAuth)).status).toBe(200);
    const { email, password } = studioOwnerCredentials();
    expect((await request(app).post("/api/auth/login").send({ email, password })).status).toBe(200);
    state.enabled = false;
  });

  it("only System Admins may change it", async () => {
    const res = await request(app)
      .put("/api/platform/maintenance")
      .set(ownerAuth)
      .send({ enabled: false });
    expect(res.status).toBe(403);
  });

  it.skipIf(!adminEmail || !adminPassword)("lets System Admins keep working", async () => {
    const login = await request(app)
      .post("/api/auth/login")
      .send({ email: adminEmail, password: adminPassword });
    expect(login.status).toBe(200);
    const adminAuth = { Authorization: `Bearer ${login.body.data.accessToken as string}` };
    state.enabled = true;
    expect((await request(app).get("/api/platform/users").set(adminAuth)).status).toBe(200);
    expect((await request(app).get("/api/platform/maintenance").set(adminAuth)).status).toBe(200);
    state.enabled = false;
  });
});
