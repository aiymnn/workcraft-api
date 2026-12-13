import type { NextFunction, Request, Response } from "express";
import { and, eq } from "drizzle-orm";
import { verifyAccessToken } from "../auth/jwt.js";
import { db } from "../db/database.js";
import { roles } from "../db/schema/roles.js";
import { userRoles } from "../db/schema/user_roles.js";
import { getMaintenance } from "../services/maintenance.service.js";

/**
 * Always reachable during maintenance:
 * - health (reports the maintenance state to the web app)
 * - signing in / session check / sign out, so a System Admin can get in
 * - the maintenance switch itself
 */
const OPEN_PATHS = [
  /^\/api\/health$/,
  /^\/api\/auth\/(login|login\/2fa|me|logout)$/,
  /^\/api\/platform\/maintenance$/,
];

async function isSystemAdminRequest(req: Request): Promise<boolean> {
  const [scheme, token] = (req.headers.authorization ?? "").split(" ");
  if (scheme !== "Bearer" || !token) return false;
  let userId: number;
  try {
    userId = verifyAccessToken(token).userId;
  } catch {
    return false;
  }
  const rows = await db
    .select({ id: roles.id })
    .from(userRoles)
    .innerJoin(roles, eq(userRoles.roleId, roles.id))
    .where(and(eq(userRoles.userId, userId), eq(roles.name, "SYSTEM_ADMIN")))
    .limit(1);
  return Boolean(rows[0]);
}

/**
 * While maintenance mode is on, every API request except the open paths
 * gets `503 { code: "MAINTENANCE" }` (the web app shows the "Changing
 * lenses" page) — except for System Admins, who keep working normally.
 * Routes still do their own auth checks after this.
 */
export async function maintenanceMiddleware(req: Request, res: Response, next: NextFunction) {
  if (req.method === "OPTIONS") return next();
  if (OPEN_PATHS.some((pattern) => pattern.test(req.path))) return next();

  try {
    const maintenance = await getMaintenance();
    if (!maintenance.enabled) return next();
    if (await isSystemAdminRequest(req)) return next();

    res.setHeader("Retry-After", "300");
    return res.status(503).json({
      status: "error",
      code: "MAINTENANCE",
      message: maintenance.message ?? "Workcraft is under maintenance. Please try again shortly.",
    });
  } catch (error) {
    // Never lock everyone out because the check itself failed.
    console.error("Maintenance check failed:", error);
    return next();
  }
}
