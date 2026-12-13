import { describe, expect, it } from "vitest";
import {
  signAccessToken,
  signOauthStateToken,
  signTwoFactorToken,
  verifyAccessToken,
  verifyOauthStateToken,
  verifyTwoFactorToken,
} from "./jwt.js";

describe("access tokens only accept real sign-in tokens", () => {
  it("accepts a normal access token", () => {
    const token = signAccessToken({
      userId: 7,
      studioId: 1,
      access: "OWNER",
      sid: "abc",
    });
    expect(verifyAccessToken(token)).toEqual({
      userId: 7,
      studioId: 1,
      access: "OWNER",
      sid: "abc",
    });
  });

  it("rejects the 2FA temp token (password alone must not sign you in)", () => {
    const temp = signTwoFactorToken(7);
    expect(verifyTwoFactorToken(temp)).toEqual({ userId: 7 });
    expect(() => verifyAccessToken(temp)).toThrow();
  });

  it("rejects the Google OAuth state token", () => {
    const state = signOauthStateToken({ userId: 7, purpose: "calendar" });
    expect(verifyOauthStateToken(state).userId).toBe(7);
    expect(() => verifyAccessToken(state)).toThrow();
  });

  it("does not accept an access token as a 2FA temp token", () => {
    const token = signAccessToken({ userId: 7, sid: "abc" });
    expect(() => verifyTwoFactorToken(token)).toThrow();
  });
});
