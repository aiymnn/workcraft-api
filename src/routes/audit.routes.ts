import { Router, type Response } from "express";
import { and, eq } from "drizzle-orm";
import {
  requireAuth,
  type AuthenticatedRequest,
} from "../auth/auth.middleware.js";
import { userHasPermission } from "../auth/permission.service.js";
import { db } from "../db/database.js";
import { roles } from "../db/schema/roles.js";
import { studioMembers } from "../db/schema/studio_members.js";
import { userRoles } from "../db/schema/user_roles.js";
import {
  auditFacets,
  queryAuditLog,
  type AuditScope,
} from "../audit/audit-query.service.js";

const router = Router();

/**
 * System Admin: every entry. Studio Owner, or anyone with `audit.view`:
 * their own studio only. Everyone else: 403.
 */
async function resolveScope(req: AuthenticatedRequest): Promise<AuditScope | null> {
  const userId = req.userId as number;
  const admin = await db
    .select({ id: roles.id })
    .from(userRoles)
    .innerJoin(roles, eq(userRoles.roleId, roles.id))
    .where(and(eq(userRoles.userId, userId), eq(roles.name, "SYSTEM_ADMIN")))
    .limit(1);
  if (admin[0]) return { studioId: null };

  if (!req.studioId) return null;
  // Read membership live: the token's studio/access claims stay as they were
  // at sign-in, so a demoted Owner or removed member must not keep access.
  const membership = await db
    .select({ access: studioMembers.access })
    .from(studioMembers)
    .where(
      and(eq(studioMembers.studioId, req.studioId), eq(studioMembers.userId, userId)),
    )
    .limit(1);
  const access = membership[0]?.access;
  if (!access) return null;
  if (access === "OWNER") return { studioId: req.studioId };
  if (await userHasPermission(userId, "audit.view")) {
    return { studioId: req.studioId };
  }
  return null;
}

async function withScope(
  req: AuthenticatedRequest,
  res: Response,
  handler: (scope: AuditScope) => Promise<unknown>,
) {
  try {
    const scope = await resolveScope(req);
    if (!scope) {
      return res.status(403).json({
        status: "error",
        message: "You do not have access to the audit trail.",
      });
    }
    return res.status(200).json({ status: "success", data: await handler(scope) });
  } catch (error) {
    console.error("Audit trail error:", error);
    return res
      .status(500)
      .json({ status: "error", message: "Unable to load the audit trail." });
  }
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, 100) : undefined;
}

function positiveInt(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

router.use(requireAuth);

router.get("/", (req: AuthenticatedRequest, res) =>
  withScope(req, res, (scope) => {
    const outcome = text(req.query.outcome);
    return queryAuditLog(scope, {
      ...(text(req.query.from) ? { from: text(req.query.from) as string } : {}),
      ...(text(req.query.to) ? { to: text(req.query.to) as string } : {}),
      ...(text(req.query.module) ? { module: text(req.query.module) as string } : {}),
      ...(text(req.query.action) ? { action: text(req.query.action) as string } : {}),
      ...(positiveInt(req.query.actorUserId)
        ? { actorUserId: positiveInt(req.query.actorUserId) as number }
        : {}),
      ...(outcome === "SUCCESS" || outcome === "FAILURE" ? { outcome } : {}),
      ...(text(req.query.entityType)
        ? { entityType: text(req.query.entityType) as string }
        : {}),
      ...(text(req.query.entityId) ? { entityId: text(req.query.entityId) as string } : {}),
      ...(text(req.query.q) ? { q: text(req.query.q) as string } : {}),
      ...(positiveInt(req.query.before) ? { before: positiveInt(req.query.before) as number } : {}),
      ...(positiveInt(req.query.limit) ? { limit: positiveInt(req.query.limit) as number } : {}),
    });
  }),
);

router.get("/facets", (req: AuthenticatedRequest, res) =>
  withScope(req, res, (scope) => auditFacets(scope)),
);

export default router;
