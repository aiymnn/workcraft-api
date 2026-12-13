import { and, eq } from "drizzle-orm";
import { db } from "../db/database.js";
import { users } from "../db/schema/users.js";
import { studioMembers } from "../db/schema/studio_members.js";
import { studios } from "../db/schema/studios.js";
import { roles } from "../db/schema/roles.js";
import { userRoles } from "../db/schema/user_roles.js";
import { burnPasswordCheck, verifyPassword } from "./password.js";
import { getUserPermissionNames } from "./permission.service.js";
import {
  accessTokenLifetimeSeconds,
  signAccessToken,
  signTwoFactorToken,
  verifyTwoFactorToken,
  type StudioAccess,
} from "./jwt.js";
import { createUserSession } from "./session.service.js";
import { verifyTotpCode } from "../lib/totp.js";
import { recordAudit } from "../audit/audit.service.js";

/** Failed sign-ins are saved outside any transaction so they persist. */
async function auditLoginFailure(
  reason: string,
  details: { email?: string; userId?: number | null; userLabel?: string | null },
) {
  try {
    await recordAudit(db, {
      studioId: null,
      actorUserId: details.userId ?? null,
      actorLabel: details.userLabel ?? details.email ?? null,
      action: "auth.login_failed",
      module: "auth",
      entityType: "user",
      ...(details.userId ? { entityId: details.userId } : {}),
      entityLabel: details.email ?? null,
      summary: `Failed sign-in for ${details.email ?? "unknown user"} (${reason.replace(/_/g, " ")})`,
      outcome: "FAILURE",
      metadata: { reason },
    });
  } catch (error) {
    // Never turn a wrong password into a 500; the attempt is still refused.
    console.error("Audit of failed login could not be saved.", error);
  }
}

const NO_STUDIO_MEMBERSHIP = "No studio membership for this account.";

async function userHasSystemAdminRole(userId: number): Promise<boolean> {
  const rows = await db
    .select({ id: roles.id })
    .from(userRoles)
    .innerJoin(roles, eq(userRoles.roleId, roles.id))
    .where(
      and(eq(userRoles.userId, userId), eq(roles.name, "SYSTEM_ADMIN")),
    )
    .limit(1);
  return Boolean(rows[0]);
}

/**
 * Studio membership for login. System Admins may have none: they get a
 * platform-admin session (null membership) limited to platform routes.
 */
async function membershipOrPlatformAdmin(userId: number) {
  const membership = await getPrimaryStudioMembership(userId);
  if (membership) return membership;
  if (await userHasSystemAdminRole(userId)) return null;
  throw new Error(NO_STUDIO_MEMBERSHIP);
}

export interface LoginContext {
  userAgent?: string | null;
  ipAddress?: string | null;
}

type LoginUser = typeof users.$inferSelect;

export interface FullLoginResult {
  accessToken: string;
  user: {
    id: number;
    name: string;
    email: string;
    phone: string | null;
    status: "ACTIVE" | "INACTIVE";
  };
  studio: { id: number; name: string; currency: string } | null;
  access: StudioAccess | null;
  permissions: string[];
}

export interface TwoFactorChallengeResult {
  requires2fa: true;
  tempToken: string;
}

/** Issues the real JWT and records the session behind its `sid` claim. */
async function completeLogin(
  user: LoginUser,
  membership: Awaited<ReturnType<typeof getPrimaryStudioMembership>>,
  context: LoginContext = {},
): Promise<FullLoginResult> {
  const lifetimeSeconds = accessTokenLifetimeSeconds();
  const { sessionId } = await createUserSession({
    userId: user.id,
    expiresAt: new Date(Date.now() + lifetimeSeconds * 1000),
    userAgent: context.userAgent ?? null,
    ipAddress: context.ipAddress ?? null,
  });

  await recordAudit(db, {
    studioId: membership?.studioId ?? null,
    actorUserId: user.id,
    actorLabel: `${user.name} <${user.email}>`,
    action: "auth.login",
    module: "auth",
    entityType: "user",
    entityId: user.id,
    entityLabel: user.email,
    summary: `${user.name} signed in${membership ? "" : " (platform admin)"}${user.totpEnabledAt ? " with 2FA" : ""}`,

  });

  const accessToken = signAccessToken({
    userId: user.id,
    ...(membership
      ? { studioId: membership.studioId, access: membership.access }
      : {}),
    sid: sessionId,
  });

  return {
    accessToken,
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      status: user.status,
    },
    studio: membership?.studio ?? null,
    access: membership?.access ?? null,
    permissions: await getUserPermissionNames(user.id),
  };
}

export async function authenticateUser(
  email: string,
  password: string,
  context: LoginContext = {},
): Promise<FullLoginResult | TwoFactorChallengeResult> {
  const userResult = await db
    .select()
    .from(users)
    .where(eq(users.email, email))
    .limit(1);

  const user = userResult[0];

  if (!user) {
    await burnPasswordCheck(password);
    await auditLoginFailure("unknown_email", { email });
    throw new Error("Invalid email or password.");
  }

  const userLabel = `${user.name} <${user.email}>`;

  // Check the password before saying anything about the account, so a
  // stranger can't learn which emails exist or are deactivated.
  const passwordValid = await verifyPassword(password, user.passwordHash);

  if (!passwordValid) {
    await auditLoginFailure("wrong_password", { email, userId: user.id, userLabel });
    throw new Error("Invalid email or password.");
  }

  if (user.status !== "ACTIVE") {
    await auditLoginFailure("inactive_account", { email, userId: user.id, userLabel });
    throw new Error("User account is inactive.");
  }

  let membership: Awaited<ReturnType<typeof membershipOrPlatformAdmin>>;
  try {
    membership = await membershipOrPlatformAdmin(user.id);
  } catch (error) {
    await auditLoginFailure("no_studio_membership", { email, userId: user.id, userLabel });
    throw error;
  }

  if (user.totpEnabledAt && user.totpSecret) {
    return { requires2fa: true, tempToken: signTwoFactorToken(user.id) };
  }

  return completeLogin(user, membership, context);
}

/** Second login step: swaps the temp token + TOTP code for a real JWT. */
export async function completeTwoFactorLogin(
  tempToken: string,
  code: string,
  context: LoginContext = {},
): Promise<FullLoginResult> {
  let userId: number;
  try {
    userId = verifyTwoFactorToken(tempToken).userId;
  } catch {
    throw new Error("Two-factor session expired. Sign in again.");
  }

  const userResult = await db
    .select()
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  const user = userResult[0];
  if (!user || user.status !== "ACTIVE") {
    throw new Error("User account is inactive.");
  }

  if (!user.totpEnabledAt || !user.totpSecret) {
    throw new Error("Two-factor authentication is not enabled.");
  }

  if (!verifyTotpCode(user.totpSecret, user.email, code)) {
    await auditLoginFailure("wrong_2fa_code", {
      email: user.email,
      userId: user.id,
      userLabel: `${user.name} <${user.email}>`,
    });
    throw new Error("That code is not valid. Try the next one.");
  }

  const membership = await membershipOrPlatformAdmin(user.id);

  return completeLogin(user, membership, context);
}

export async function getPrimaryStudioMembership(userId: number) {
  const rows = await db
    .select({
      studioId: studioMembers.studioId,
      access: studioMembers.access,
      studioName: studios.name,
      studioCurrency: studios.currency,
    })
    .from(studioMembers)
    .innerJoin(studios, eq(studioMembers.studioId, studios.id))
    .where(eq(studioMembers.userId, userId))
    .limit(1);

  const row = rows[0];
  if (!row) return null;

  return {
    studioId: row.studioId,
    access: row.access as StudioAccess,
    studio: {
      id: row.studioId,
      name: row.studioName,
      currency: row.studioCurrency,
    },
  };
}

export async function getCurrentUserProfile(userId: number) {
  const userResult = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      phone: users.phone,
      status: users.status,
      createdAt: users.createdAt,
      updatedAt: users.updatedAt,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  const user = userResult[0];
  if (!user) return null;

  const membership = await getPrimaryStudioMembership(userId);

  return {
    user,
    studio: membership?.studio ?? null,
    access: membership?.access ?? null,
  };
}

/** Verify membership still matches token studio (optional hardening). */
export async function assertStudioMembership(
  userId: number,
  studioId: number,
) {
  const rows = await db
    .select({ id: studioMembers.id })
    .from(studioMembers)
    .where(
      and(
        eq(studioMembers.userId, userId),
        eq(studioMembers.studioId, studioId),
      ),
    )
    .limit(1);

  return Boolean(rows[0]);
}
