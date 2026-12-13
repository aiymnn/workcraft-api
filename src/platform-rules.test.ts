import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { and, eq, inArray } from "drizzle-orm";
import app from "./app.js";
import { db } from "./db/database.js";
import { hashPassword } from "./auth/password.js";
import { roles } from "./db/schema/roles.js";
import { studioMembers } from "./db/schema/studio_members.js";
import { userRoles } from "./db/schema/user_roles.js";
import { users } from "./db/schema/users.js";
import { studioOwnerCredentials } from "./test-support/studio-owner.js";

/**
 * Module 12 — platform admin, user/role management and the audit trail.
 * Creates its own users and roles and deletes them in afterAll.
 */
const stamp = Date.now();
const PASSWORD = "Platform-rules-pass-1";
const userIds: number[] = [];
const roleIds: number[] = [];
let studioId: number;
let ownerAuth: { Authorization: string };

const adminEmail = process.env.SYSTEM_ADMIN_EMAIL?.trim().toLowerCase();
const adminPassword = process.env.SYSTEM_ADMIN_PASSWORD;
const hasSystemAdmin = Boolean(adminEmail && adminPassword);

async function roleId(name: string) {
  const rows = await db.select({ id: roles.id }).from(roles).where(eq(roles.name, name));
  return rows[0]!.id;
}

/** A user with studio access and one role, ready to sign in. */
async function newMember(tag: string, access: "ADMIN" | "MEMBER", role: string | number) {
  const email = `platform-rules-${stamp}-${tag}@example.test`;
  const result = await db.insert(users).values({
    name: `Platform rules ${tag}`,
    email,
    passwordHash: await hashPassword(PASSWORD),
    status: "ACTIVE",
  });
  const id = result[0].insertId;
  userIds.push(id);
  await db.insert(studioMembers).values({ studioId, userId: id, access });
  await db
    .insert(userRoles)
    .values({ userId: id, roleId: typeof role === "number" ? role : await roleId(role) });
  return { id, email };
}

async function signIn(email: string, password = PASSWORD) {
  const res = await request(app).post("/api/auth/login").send({ email, password });
  expect(res.status).toBe(200);
  return { Authorization: `Bearer ${res.body.data.accessToken as string}` };
}

beforeAll(async () => {
  const { email, password } = studioOwnerCredentials();
  const login = await request(app).post("/api/auth/login").send({ email, password });
  expect(login.status).toBe(200);
  studioId = login.body.data.studio.id as number;
  ownerAuth = { Authorization: `Bearer ${login.body.data.accessToken as string}` };
});

afterAll(async () => {
  if (userIds.length > 0) {
    await db.delete(users).where(inArray(users.id, userIds));
  }
  if (roleIds.length > 0) {
    await db.delete(roles).where(inArray(roles.id, roleIds));
  }
});

describe("legacy /api/users is System Admin only", () => {
  it("refuses a studio Admin creating or promoting a System Admin", async () => {
    const admin = await newMember("admin", "ADMIN", "ADMIN");
    const auth = await signIn(admin.email);
    const systemAdminRoleId = await roleId("SYSTEM_ADMIN");

    const created = await request(app)
      .post("/api/users")
      .set(auth)
      .send({
        name: "Escalation",
        email: `platform-rules-${stamp}-escalate@example.test`,
        password: PASSWORD,
        roleIds: [systemAdminRoleId],
      });
    expect(created.status).toBe(403);

    const promoted = await request(app)
      .patch(`/api/users/${admin.id}`)
      .set(auth)
      .send({ roleIds: [systemAdminRoleId] });
    expect(promoted.status).toBe(403);

    const held = await db
      .select({ roleId: userRoles.roleId })
      .from(userRoles)
      .where(eq(userRoles.userId, admin.id));
    expect(held.map((r) => r.roleId)).not.toContain(systemAdminRoleId);

    expect((await request(app).get("/api/users").set(auth)).status).toBe(403);
    expect((await request(app).delete(`/api/users/${admin.id}`).set(auth)).status).toBe(403);
  });

  it("refuses the Owner and a Manager too", async () => {
    expect((await request(app).get("/api/users").set(ownerAuth)).status).toBe(403);
    const manager = await newMember("manager", "MEMBER", "MANAGER");
    const auth = await signIn(manager.email);
    expect((await request(app).get("/api/users").set(auth)).status).toBe(403);
  });
});

describe("platform routes", () => {
  it("are closed to studio members, including the Owner", async () => {
    for (const path of ["/api/platform/users", "/api/platform/roles"]) {
      expect((await request(app).get(path).set(ownerAuth)).status).toBe(403);
      expect((await request(app).get(path)).status).toBe(401);
    }
    const res = await request(app)
      .post("/api/platform/roles")
      .set(ownerAuth)
      .send({ name: `Owner role ${stamp}`, permissions: ["jobs.view"] });
    expect(res.status).toBe(403);
  });
});

describe.skipIf(!hasSystemAdmin)("System Admin: roles and users", () => {
  let adminAuth: { Authorization: string };
  let systemAdminId: number;

  beforeAll(async () => {
    adminAuth = await signIn(adminEmail as string, adminPassword as string);
    const me = await request(app).get("/api/auth/me").set(adminAuth);
    systemAdminId = me.body.data.user.id as number;
  });

  it("a custom role can never hold platform-only permissions", async () => {
    for (const permission of ["users.create", "roles.update", "permissions.manage", "system.manage"]) {
      const res = await request(app)
        .post("/api/platform/roles")
        .set(adminAuth)
        .send({ name: `Sneaky ${stamp}`, permissions: ["jobs.view", permission] });
      expect(res.status).toBe(400);
    }
    for (const name of ["System Admin", "owner", "ADMIN"]) {
      const res = await request(app)
        .post("/api/platform/roles")
        .set(adminAuth)
        .send({ name, permissions: ["jobs.view"] });
      expect(res.status).toBe(409);
    }
  });

  it("won't edit a system role, won't delete a role in use", async () => {
    const adminRole = await roleId("ADMIN");
    const edit = await request(app)
      .patch(`/api/platform/roles/${adminRole}`)
      .set(adminAuth)
      .send({ permissions: ["jobs.view"] });
    expect(edit.status).toBe(403);
    expect((await request(app).delete(`/api/platform/roles/${adminRole}`).set(adminAuth)).status).toBe(403);

    const created = await request(app)
      .post("/api/platform/roles")
      .set(adminAuth)
      .send({ name: `Rules role ${stamp}`, permissions: ["jobs.view", "jobs.update"] });
    expect(created.status).toBe(201);
    const customId = created.body.data.id as number;
    roleIds.push(customId);

    const sneaky = await request(app)
      .patch(`/api/platform/roles/${customId}`)
      .set(adminAuth)
      .send({ permissions: ["jobs.view", "system.manage"] });
    expect(sneaky.status).toBe(400);

    const member = await newMember("custom", "MEMBER", "MANAGER");
    const assigned = await request(app)
      .patch(`/api/platform/users/${member.id}/role`)
      .set(adminAuth)
      .send({ roleId: customId });
    expect(assigned.status).toBe(200);

    expect((await request(app).delete(`/api/platform/roles/${customId}`).set(adminAuth)).status).toBe(409);

    await request(app)
      .patch(`/api/platform/users/${member.id}/role`)
      .set(adminAuth)
      .send({ roleId: await roleId("MANAGER") });
    expect((await request(app).delete(`/api/platform/roles/${customId}`).set(adminAuth)).status).toBe(200);
    roleIds.splice(roleIds.indexOf(customId), 1);
  });

  it("won't strip SYSTEM_ADMIN or deactivate your own account", async () => {
    const role = await request(app)
      .patch(`/api/platform/users/${systemAdminId}/role`)
      .set(adminAuth)
      .send({ roleId: await roleId("MANAGER") });
    expect(role.status).toBe(400);

    const access = await request(app)
      .patch(`/api/platform/users/${systemAdminId}/access`)
      .set(adminAuth)
      .send({ access: "MEMBER" });
    expect(access.status).toBe(400);

    const deactivate = await request(app)
      .patch(`/api/users/${systemAdminId}`)
      .set(adminAuth)
      .send({ status: "INACTIVE" });
    expect(deactivate.status).toBe(403);

    expect((await request(app).delete(`/api/users/${systemAdminId}`).set(adminAuth)).status).toBe(403);

    const held = await db
      .select({ name: roles.name })
      .from(userRoles)
      .innerJoin(roles, eq(userRoles.roleId, roles.id))
      .where(eq(userRoles.userId, systemAdminId));
    expect(held.map((r) => r.name)).toContain("SYSTEM_ADMIN");
  });

  it("deactivating a user or resetting a password ends their sessions", async () => {
    const disabled = await newMember("disabled", "MEMBER", "MANAGER");
    const disabledAuth = await signIn(disabled.email);
    expect((await request(app).get("/api/auth/me").set(disabledAuth)).status).toBe(200);
    const off = await request(app)
      .patch(`/api/users/${disabled.id}`)
      .set(adminAuth)
      .send({ status: "INACTIVE" });
    expect(off.status).toBe(200);
    expect((await request(app).get("/api/auth/me").set(disabledAuth)).status).toBe(401);

    const reset = await newMember("reset", "MEMBER", "MANAGER");
    const resetAuth = await signIn(reset.email);
    const changed = await request(app)
      .patch(`/api/users/${reset.id}`)
      .set(adminAuth)
      .send({ password: "Another-pass-123" });
    expect(changed.status).toBe(200);
    expect((await request(app).get("/api/auth/me").set(resetAuth)).status).toBe(401);
  });
});

describe("audit trail access", () => {
  it("is read-only through the API", async () => {
    for (const method of ["post", "patch", "put", "delete"] as const) {
      const res = await request(app)[method]("/api/audit/1").set(ownerAuth);
      expect(res.status).toBe(404);
      const root = await request(app)[method]("/api/audit").set(ownerAuth);
      expect(root.status).toBe(404);
    }
  });

  it("the Owner sees only their studio's entries, and page size is capped", async () => {
    const res = await request(app).get("/api/audit?limit=100000").set(ownerAuth);
    expect(res.status).toBe(200);
    const entries = res.body.data.entries as { studioId: number | null }[];
    expect(entries.length).toBeLessThanOrEqual(200);
    expect(entries.every((entry) => entry.studioId === studioId)).toBe(true);

    const failures = await request(app)
      .get("/api/audit?module=auth&outcome=FAILURE")
      .set(ownerAuth);
    expect(
      (failures.body.data.entries as { studioId: number | null }[]).every(
        (entry) => entry.studioId === studioId,
      ),
    ).toBe(true);

    const badDate = await request(app).get("/api/audit?from=not-a-date&to=2026-99-99").set(ownerAuth);
    expect(badDate.status).toBe(200);
  });

  it("studio Admin and Manager without audit.view are refused", async () => {
    const admin = await newMember("audit-admin", "ADMIN", "ADMIN");
    const auth = await signIn(admin.email);
    expect((await request(app).get("/api/audit").set(auth)).status).toBe(403);
    expect((await request(app).get("/api/audit/facets").set(auth)).status).toBe(403);
  });

  it.skipIf(!hasSystemAdmin)(
    "audit.view works only while the person is still a studio member",
    async () => {
      const adminAuth = await signIn(adminEmail as string, adminPassword as string);
      const created = await request(app)
        .post("/api/platform/roles")
        .set(adminAuth)
        .send({ name: `Auditor ${stamp}`, permissions: ["audit.view"] });
      expect(created.status).toBe(201);
      const auditorRole = created.body.data.id as number;
      roleIds.push(auditorRole);

      const auditor = await newMember("auditor", "MEMBER", auditorRole);
      const auth = await signIn(auditor.email);
      const ok = await request(app).get("/api/audit").set(auth);
      expect(ok.status).toBe(200);
      expect(
        (ok.body.data.entries as { studioId: number | null }[]).every(
          (entry) => entry.studioId === studioId,
        ),
      ).toBe(true);

      await db
        .delete(studioMembers)
        .where(and(eq(studioMembers.userId, auditor.id), eq(studioMembers.studioId, studioId)));
      expect((await request(app).get("/api/audit").set(auth)).status).toBe(403);
    },
  );
});
