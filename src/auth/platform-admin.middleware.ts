import type { NextFunction, Response } from "express";
import { and, eq } from "drizzle-orm";
import { db } from "../db/database.js";
import { roles } from "../db/schema/roles.js";
import { userRoles } from "../db/schema/user_roles.js";
import type { AuthenticatedRequest } from "./auth.middleware.js";

/** Requires auth + the platform SYSTEM_ADMIN role (no studio needed). */
export async function requirePlatformAdmin(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
) {
  if (!req.userId) {
    return res.status(401).json({
      status: "error",
      message: "Authentication required.",
    });
  }

  try {
    const rows = await db
      .select({ id: roles.id })
      .from(userRoles)
      .innerJoin(roles, eq(userRoles.roleId, roles.id))
      .where(
        and(eq(userRoles.userId, req.userId), eq(roles.name, "SYSTEM_ADMIN")),
      )
      .limit(1);

    if (!rows[0]) {
      return res.status(403).json({
        status: "error",
        message: "Platform admin access required.",
      });
    }

    next();
  } catch (error) {
    console.error("Platform admin check error:", error);
    return res.status(500).json({
      status: "error",
      message: "Unable to verify platform admin access.",
    });
  }
}
