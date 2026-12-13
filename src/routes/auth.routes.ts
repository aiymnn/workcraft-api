import { Router, type Request, type Response } from "express";
import {
  authenticateUser,
  completeTwoFactorLogin,
  getCurrentUserProfile,
} from "../auth/auth.service.js";
import { getUserPermissionNames } from "../auth/permission.service.js";
import {
  requireAuth,
  type AuthenticatedRequest,
} from "../auth/auth.middleware.js";
import { validateBody } from "../middleware/validation.middleware.js";
import { loginSchema, loginTwoFactorSchema } from "../auth/auth.schema.js";
import { verifyTwoFactorToken } from "../auth/jwt.js";
import { revokeUserSession } from "../auth/session.service.js";
import { recordAudit } from "../audit/audit.service.js";
import { db } from "../db/database.js";
import { clientIp } from "../lib/client-ip.js";
import {
  clearFailures,
  LOGIN_LIMITS,
  loginKeys,
  recordFailure,
  retryAfterSeconds,
} from "../auth/login-throttle.js";

const router = Router();

function loginContext(req: Request) {
  return {
    userAgent: req.headers["user-agent"] ?? null,
    ipAddress: clientIp(req),
  };
}

const AUTH_CLIENT_MESSAGES = new Set([
  "Invalid email or password.",
  "User account is inactive.",
  "No studio membership for this account.",
  "Two-factor session expired. Sign in again.",
  "Two-factor authentication is not enabled.",
  "That code is not valid. Try the next one.",
]);

function respondLoginError(error: unknown, res: Response) {
  if (error instanceof Error && AUTH_CLIENT_MESSAGES.has(error.message)) {
    const status =
      error.message === "No studio membership for this account." ? 403 : 401;
    return res.status(status).json({
      status: "error",
      message: error.message,
    });
  }

  console.error("Login error:", error);

  return res.status(500).json({
    status: "error",
    message: "Unable to process login.",
  });
}

function tooManyAttempts(res: Response, retryAfter: number) {
  res.setHeader("Retry-After", String(retryAfter));
  const minutes = Math.ceil(retryAfter / 60);
  return res.status(429).json({
    status: "error",
    message: `Too many sign-in attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`,
  });
}

/** Only wrong credentials count toward a lock — not server errors. */
function isCredentialFailure(error: unknown) {
  return (
    error instanceof Error &&
    (error.message === "Invalid email or password." ||
      error.message === "That code is not valid. Try the next one.")
  );
}

router.post("/login", validateBody(loginSchema), async (req, res) => {
  const { email, password } = req.body;
  const ip = clientIp(req) ?? "unknown";
  const pairKey = loginKeys.emailAndIp(email, ip);
  const ipKey = loginKeys.ip(ip);

  const wait = Math.max(
    retryAfterSeconds(pairKey, LOGIN_LIMITS.emailAndIp),
    retryAfterSeconds(ipKey, LOGIN_LIMITS.ip),
  );
  if (wait > 0) return tooManyAttempts(res, wait);

  try {
    const result = await authenticateUser(email, password, loginContext(req));
    clearFailures(pairKey);

    return res.status(200).json({
      status: "success",
      data: result,
    });
  } catch (error) {
    if (isCredentialFailure(error)) {
      recordFailure(pairKey);
      recordFailure(ipKey);
    }
    return respondLoginError(error, res);
  }
});

router.post("/login/2fa", validateBody(loginTwoFactorSchema), async (req, res) => {
  const { tempToken, code } = req.body;
  const ipKey = loginKeys.ip(clientIp(req) ?? "unknown");

  let userKey: string | null = null;
  try {
    userKey = loginKeys.twoFactorUser(verifyTwoFactorToken(tempToken).userId);
  } catch {
    // Expired/invalid temp token: the service answers with the right message.
  }

  const wait = Math.max(
    userKey ? retryAfterSeconds(userKey, LOGIN_LIMITS.twoFactorUser) : 0,
    retryAfterSeconds(ipKey, LOGIN_LIMITS.ip),
  );
  if (wait > 0) return tooManyAttempts(res, wait);

  try {
    const result = await completeTwoFactorLogin(
      tempToken,
      code,
      loginContext(req),
    );
    if (userKey) clearFailures(userKey);

    return res.status(200).json({
      status: "success",
      data: result,
    });
  } catch (error) {
    if (isCredentialFailure(error)) {
      if (userKey) recordFailure(userKey);
      recordFailure(ipKey);
    }
    return respondLoginError(error, res);
  }
});

/** Ends this device's session on the server, so the token stops working. */
router.post("/logout", requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    if (req.userId && req.sessionId) {
      await revokeUserSession(req.userId, req.sessionId);
      await recordAudit(db, {
        studioId: req.studioId ?? null,
        actorUserId: req.userId,
        action: "auth.logout",
        module: "auth",
        entityType: "user",
        entityId: req.userId,
        summary: "Signed out",
      });
    }
    return res.status(200).json({ status: "success", data: { signedOut: true } });
  } catch (error) {
    console.error("Logout error:", error);
    return res.status(500).json({
      status: "error",
      message: "Unable to sign out.",
    });
  }
});

router.get("/me", requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    if (!req.userId) {
      return res.status(401).json({
        status: "error",
        message: "Authentication required.",
      });
    }

    const profile = await getCurrentUserProfile(req.userId);

    if (!profile) {
      return res.status(404).json({
        status: "error",
        message: "User not found.",
      });
    }

    return res.status(200).json({
      status: "success",
      data: {
        user: profile.user,
        studio: profile.studio,
        access: profile.access ?? req.studioAccess ?? null,
        permissions: await getUserPermissionNames(req.userId),
      },
    });
  } catch (error) {
    console.error("Get current user error:", error);

    return res.status(500).json({
      status: "error",
      message: "Unable to get current user.",
    });
  }
});

export default router;
