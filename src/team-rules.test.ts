import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { and, eq, inArray, isNull, like } from "drizzle-orm";
import app from "./app.js";
import { db } from "./db/database.js";
import { auditLog } from "./db/schema/audit_log.js";
import { crewContacts } from "./db/schema/crew_contacts.js";
import { roles } from "./db/schema/roles.js";
import { userRoles } from "./db/schema/user_roles.js";
import { userSessions } from "./db/schema/user_sessions.js";
import { users } from "./db/schema/users.js";
import { studioOwnerCredentials } from "./test-support/studio-owner.js";

/**
 * Team rules: who may change access, what removing a member ends, and that
 * the legacy /api/users endpoint is platform-only. Cleans up after itself.
 */
const { email: ownerEmail, password: ownerPassword } = studioOwnerCredentials();
const stamp = Date.now();
const memberPassword = "TeamRules123!";
const createdEmails: string[] = [];
const createdCrewIds: number[] = [];
let ownerAuth: { Authorization: string };
let ownerMemberId: number;

type Auth = { Authorization: string };

async function login(email: string, password: string): Promise<Auth> {
  const res = await request(app).post("/api/auth/login").send({ email, password });
  expect(res.status).toBe(200);
  return { Authorization: `Bearer ${res.body.data.accessToken as string}` };
}

async function newMember(access: "ADMIN" | "MEMBER") {
  const email = `team-rules-${stamp}-${createdEmails.length}@example.com`;
  createdEmails.push(email);
  const res = await request(app)
    .post("/api/team/members")
    .set(ownerAuth)
    .send({ name: `Team Rules ${createdEmails.length}`, email, password: memberPassword, access });
  expect(res.status).toBe(201);
  const member = res.body.data.member as { id: number; userId: number };
  return { ...member, email, auth: await login(email, memberPassword) };
}

beforeAll(async () => {
  ownerAuth = await login(ownerEmail, ownerPassword);
  const list = await request(app).get("/api/team/members").set(ownerAuth);
  const owner = (list.body.data.members as { id: number; access: string }[]).find(
    (m) => m.access === "OWNER",
  );
  ownerMemberId = owner!.id;
});

afterAll(async () => {
  if (createdCrewIds.length > 0) {
    await db.delete(crewContacts).where(inArray(crewContacts.id, createdCrewIds));
  }
  // Match by this run's prefix so a member made by a failed add is caught too.
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(like(users.email, `team-rules-${stamp}-%`));
  const ids = rows.map((r) => r.id);
  if (ids.length === 0) return;
  // Deleting the user cascades to studio_members, sessions and user_roles.
  await db.delete(userRoles).where(inArray(userRoles.userId, ids));
  await db.delete(users).where(inArray(users.id, ids));
}, 60_000);

describe("legacy /api/users endpoint", () => {
  it("is refused to a studio Admin and to the studio Owner", async () => {
    const admin = await newMember("ADMIN");
    expect((await request(app).get("/api/users").set(admin.auth)).status).toBe(403);
    expect((await request(app).get("/api/users").set(ownerAuth)).status).toBe(403);

    const systemAdmin = await db
      .select({ id: roles.id })
      .from(roles)
      .where(eq(roles.name, "SYSTEM_ADMIN"))
      .limit(1);
    const escalate = await request(app)
      .patch(`/api/users/${admin.userId}`)
      .set(admin.auth)
      .send({ roleIds: [systemAdmin[0]!.id] });
    expect(escalate.status).toBe(403);
  });
});

describe("changing access", () => {
  it("is Owner-only; an Admin may still edit name and crafts", async () => {
    const admin = await newMember("ADMIN");
    const member = await newMember("MEMBER");

    const promote = await request(app)
      .patch(`/api/team/members/${member.id}`)
      .set(admin.auth)
      .send({ access: "ADMIN" });
    expect(promote.status).toBe(403);

    const demoteSelf = await request(app)
      .patch(`/api/team/members/${admin.id}`)
      .set(admin.auth)
      .send({ access: "MEMBER" });
    expect(demoteSelf.status).toBe(403);

    // Sending the unchanged access (as the edit dialog does) is not a change.
    const rename = await request(app)
      .patch(`/api/team/members/${member.id}`)
      .set(admin.auth)
      .send({ name: "Team Rules Renamed", access: "MEMBER" });
    expect(rename.status).toBe(200);
    expect(rename.body.data.member.name).toBe("Team Rules Renamed");

    const ownerPromote = await request(app)
      .patch(`/api/team/members/${member.id}`)
      .set(ownerAuth)
      .send({ access: "ADMIN" });
    expect(ownerPromote.status).toBe(200);
    expect(ownerPromote.body.data.member.access).toBe("ADMIN");
  });

  it("an edit that keeps access keeps the person's platform role", async () => {
    const member = await newMember("MEMBER");
    const before = await db
      .select({ roleId: userRoles.roleId })
      .from(userRoles)
      .where(eq(userRoles.userId, member.userId));

    const edit = await request(app)
      .patch(`/api/team/members/${member.id}`)
      .set(ownerAuth)
      .send({ phone: null, access: "MEMBER" });
    expect(edit.status).toBe(200);

    const after = await db
      .select({ roleId: userRoles.roleId, createdAt: userRoles.createdAt })
      .from(userRoles)
      .where(eq(userRoles.userId, member.userId));
    expect(after.map((r) => r.roleId)).toEqual(before.map((r) => r.roleId));
  });

  it("the Owner cannot be changed or removed by an Admin", async () => {
    const admin = await newMember("ADMIN");
    expect(
      (
        await request(app)
          .patch(`/api/team/members/${ownerMemberId}`)
          .set(admin.auth)
          .send({ access: "MEMBER" })
      ).status,
    ).toBeGreaterThanOrEqual(400);
    expect(
      (await request(app).delete(`/api/team/members/${ownerMemberId}`).set(admin.auth)).status,
    ).toBe(400);
  });

  it("a Member cannot manage the team", async () => {
    const member = await newMember("MEMBER");
    expect((await request(app).get("/api/team/members").set(member.auth)).status).toBe(200);
    expect(
      (
        await request(app)
          .post("/api/team/members")
          .set(member.auth)
          .send({ name: "x", email: `x-${stamp}@example.com`, password: memberPassword, access: "ADMIN" })
      ).status,
    ).toBe(403);
    expect(
      (await request(app).patch(`/api/team/members/${member.id}`).set(member.auth).send({ access: "ADMIN" }))
        .status,
    ).toBe(403);
  });
});

describe("removing a member", () => {
  it("ends their sessions and permissions straight away", async () => {
    const member = await newMember("ADMIN");
    expect((await request(app).get("/api/team/members").set(member.auth)).status).toBe(200);

    const removed = await request(app).delete(`/api/team/members/${member.id}`).set(ownerAuth);
    expect(removed.status).toBe(200);

    expect((await request(app).get("/api/team/members").set(member.auth)).status).toBe(401);
    const live = await db
      .select({ id: userSessions.id })
      .from(userSessions)
      .where(and(eq(userSessions.userId, member.userId), isNull(userSessions.revokedAt)));
    expect(live).toHaveLength(0);
    const roleRows = await db
      .select({ roleId: userRoles.roleId })
      .from(userRoles)
      .where(eq(userRoles.userId, member.userId));
    expect(roleRows).toHaveLength(0);

    const relogin = await request(app)
      .post("/api/auth/login")
      .send({ email: member.email, password: memberPassword });
    expect(relogin.status).not.toBe(200);
  });

  it("an Admin cannot remove themself", async () => {
    const admin = await newMember("ADMIN");
    const res = await request(app).delete(`/api/team/members/${admin.id}`).set(admin.auth);
    expect(res.status).toBe(400);
  });
});

describe("new member passwords and emails", () => {
  it("rejects short passwords, duplicate emails, and never echoes or audits the password", async () => {
    const short = await request(app)
      .post("/api/team/members")
      .set(ownerAuth)
      .send({ name: "Short", email: `short-${stamp}@example.com`, password: "1234567", access: "MEMBER" });
    expect(short.status).toBe(400);

    const member = await newMember("MEMBER");
    const dup = await request(app)
      .post("/api/team/members")
      .set(ownerAuth)
      .send({ name: "Dup", email: member.email.toUpperCase(), password: memberPassword, access: "MEMBER" });
    expect(dup.status).toBe(409);

    const list = await request(app).get("/api/team/members").set(ownerAuth);
    expect(JSON.stringify(list.body)).not.toContain(memberPassword);
    expect(JSON.stringify(list.body)).not.toContain("passwordHash");

    const audits = await db
      .select({ metadata: auditLog.metadata, changes: auditLog.changes })
      .from(auditLog)
      .where(and(eq(auditLog.entityType, "team_member"), eq(auditLog.entityId, member.id)));
    expect(audits.length).toBeGreaterThan(0);
    expect(JSON.stringify(audits)).not.toContain(memberPassword);
    expect(JSON.stringify(audits)).not.toMatch(/password/i);
  });
});

describe("crew contacts", () => {
  it("retire is a soft delete and IDs stay studio-scoped", async () => {
    const created = await request(app)
      .post("/api/team/crew")
      .set(ownerAuth)
      .send({ name: `Crew rules ${stamp}`, email: "" });
    expect(created.status).toBe(201);
    const id = created.body.data.crew.id as number;
    createdCrewIds.push(id);

    const retired = await request(app).delete(`/api/team/crew/${id}`).set(ownerAuth);
    expect(retired.status).toBe(200);
    expect(retired.body.data.crew.retiredAt).not.toBeNull();
    const row = await db.select({ id: crewContacts.id }).from(crewContacts).where(eq(crewContacts.id, id));
    expect(row).toHaveLength(1);

    // An ID that is not in this studio reads as not found.
    expect((await request(app).get("/api/team/crew/999999999").set(ownerAuth)).status).toBe(404);
    expect(
      (await request(app).patch("/api/team/crew/999999999").set(ownerAuth).send({ name: "x" })).status,
    ).toBe(404);
    expect((await request(app).delete("/api/team/members/999999999").set(ownerAuth)).status).toBe(404);
  });
});
