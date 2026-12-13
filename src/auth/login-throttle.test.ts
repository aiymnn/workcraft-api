import { beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import app from "../app.js";
import {
  clearFailures,
  LOGIN_LIMITS,
  recordFailure,
  resetLoginThrottle,
  retryAfterSeconds,
} from "./login-throttle.js";

beforeEach(() => resetLoginThrottle());

describe("login throttle counters", () => {
  it("blocks once the limit is reached and reports a retry time", () => {
    const now = 1_000_000;
    for (let i = 0; i < 4; i++) recordFailure("k", now);
    expect(retryAfterSeconds("k", 5, now)).toBe(0);
    recordFailure("k", now);
    expect(retryAfterSeconds("k", 5, now)).toBe(15 * 60);
  });

  it("forgets failures older than the 15-minute window", () => {
    const start = 2_000_000;
    for (let i = 0; i < 5; i++) recordFailure("k", start);
    expect(retryAfterSeconds("k", 5, start + 15 * 60 * 1000)).toBe(0);
  });

  it("clears on success", () => {
    for (let i = 0; i < 5; i++) recordFailure("k");
    clearFailures("k");
    expect(retryAfterSeconds("k", 5)).toBe(0);
  });
});

describe("POST /api/auth/login brute-force guard", () => {
  it(`locks an email after ${LOGIN_LIMITS.emailAndIp} wrong passwords`, async () => {
    const email = `nobody-${Date.now()}@example.com`;
    for (let i = 0; i < LOGIN_LIMITS.emailAndIp; i++) {
      const res = await request(app)
        .post("/api/auth/login")
        .send({ email, password: "wrong-password" });
      expect(res.status).toBe(401);
      expect(res.body.message).toBe("Invalid email or password.");
    }

    const blocked = await request(app)
      .post("/api/auth/login")
      .send({ email, password: "wrong-password" });
    expect(blocked.status).toBe(429);
    expect(blocked.headers["retry-after"]).toBeDefined();
    expect(blocked.body.status).toBe("error");
  });

  it("does not lock a different email from the same IP", async () => {
    const locked = `locked-${Date.now()}@example.com`;
    for (let i = 0; i < LOGIN_LIMITS.emailAndIp; i++) {
      await request(app)
        .post("/api/auth/login")
        .send({ email: locked, password: "wrong-password" });
    }
    const other = await request(app)
      .post("/api/auth/login")
      .send({ email: `other-${Date.now()}@example.com`, password: "wrong-password" });
    expect(other.status).toBe(401);
  });
});
