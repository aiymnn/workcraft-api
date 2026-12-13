import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import app from "../app.js";
import { studioOwnerCredentials } from "../test-support/studio-owner.js";

/**
 * Sign-out and password-change must end sessions on the server, not only in
 * the browser. Runs against a throwaway member created by the studio Owner.
 */
const { email: ownerEmail, password: ownerPassword } = studioOwnerCredentials();

const stamp = Date.now();
const memberEmail = `session-life-${stamp}@example.com`;
const firstPassword = "SessionLife123!";
const secondPassword = "SessionLife456!";

let ownerAuth: { Authorization: string };
let memberId: number;

async function login(email: string, password: string) {
  const res = await request(app).post("/api/auth/login").send({ email, password });
  expect(res.status).toBe(200);
  return { Authorization: `Bearer ${res.body.data.accessToken as string}` };
}

beforeAll(async () => {
  ownerAuth = await login(ownerEmail!, ownerPassword!);
  const created = await request(app)
    .post("/api/team/members")
    .set(ownerAuth)
    .send({
      name: "Session Lifecycle",
      email: memberEmail,
      password: firstPassword,
      access: "MEMBER",
    });
  expect(created.status).toBe(201);
  memberId = created.body.data.member.id as number;
});

afterAll(async () => {
  if (!memberId) return;
  await request(app).delete(`/api/team/members/${memberId}`).set(ownerAuth);
});

describe("server-side session end", () => {
  it("sign out makes that token stop working", async () => {
    const auth = await login(memberEmail, firstPassword);
    expect((await request(app).get("/api/auth/me").set(auth)).status).toBe(200);

    const out = await request(app).post("/api/auth/logout").set(auth);
    expect(out.status).toBe(200);

    expect((await request(app).get("/api/auth/me").set(auth)).status).toBe(401);
  });

  it("changing the password signs out other devices but keeps this one", async () => {
    const thisDevice = await login(memberEmail, firstPassword);
    const otherDevice = await login(memberEmail, firstPassword);

    const changed = await request(app)
      .post("/api/account/password")
      .set(thisDevice)
      .send({ currentPassword: firstPassword, newPassword: secondPassword });
    expect(changed.status).toBe(200);

    expect((await request(app).get("/api/auth/me").set(thisDevice)).status).toBe(200);
    expect((await request(app).get("/api/auth/me").set(otherDevice)).status).toBe(401);
  });
});
