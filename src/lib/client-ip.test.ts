import { describe, expect, it } from "vitest";
import request from "supertest";
import type { Request } from "express";
import app from "../app.js";
import { clientIp } from "./client-ip.js";

function fakeRequest(peer: string, header?: string, ip = peer): Request {
  return {
    ip,
    socket: { remoteAddress: peer },
    headers: header === undefined ? {} : { "cf-connecting-ip": header },
  } as unknown as Request;
}

describe("clientIp", () => {
  it("uses CF-Connecting-IP when the request comes through the local tunnel", () => {
    expect(clientIp(fakeRequest("127.0.0.1", "203.0.113.7"))).toBe("203.0.113.7");
    expect(clientIp(fakeRequest("::ffff:172.18.0.1", "2001:db8::5"))).toBe("2001:db8::5");
    expect(clientIp(fakeRequest("192.168.0.12", "198.51.100.2"))).toBe("198.51.100.2");
  });

  it("ignores the header from a public peer (can't be forged from the internet)", () => {
    expect(clientIp(fakeRequest("198.51.100.9", "203.0.113.7"))).toBe("198.51.100.9");
    expect(clientIp(fakeRequest("172.32.0.1", "203.0.113.7"))).toBe("172.32.0.1");
  });

  it("ignores a header that isn't an IP address", () => {
    expect(clientIp(fakeRequest("127.0.0.1", "not-an-ip"))).toBe("127.0.0.1");
    expect(clientIp(fakeRequest("127.0.0.1", "1.2.3.4, 5.6.7.8"))).toBe("127.0.0.1");
  });

  it("falls back to the socket address without a header", () => {
    expect(clientIp(fakeRequest("10.0.0.4"))).toBe("10.0.0.4");
  });
});

describe("login limits behind Cloudflare", () => {
  it("counts each visitor separately instead of everyone as the tunnel", async () => {
    const email = `cf-ip-${Date.now()}@example.invalid`;
    const attempt = (ip: string) =>
      request(app)
        .post("/api/auth/login")
        .set("CF-Connecting-IP", ip)
        .send({ email, password: "wrong-password-123" });

    for (let i = 0; i < 5; i += 1) {
      expect((await attempt("203.0.113.10")).status).toBe(401);
    }
    expect((await attempt("203.0.113.10")).status).toBe(429);
    // Another visitor on the same account isn't locked out by the first one.
    expect((await attempt("203.0.113.11")).status).toBe(401);
  });
});
