import { Router } from "express";
import * as z from "zod";
import {
  requireAuth,
  type AuthenticatedRequest,
} from "../auth/auth.middleware.js";
import { requirePlatformAdmin } from "../auth/platform-admin.middleware.js";
import { validateBody } from "../middleware/validation.middleware.js";
import {
  createRole,
  deleteRole,
  listPlatformRoles,
  setUserRole,
  updateRole,
  listPlatformUsers,
  PlatformServiceError,
  setUserStudioAccess,
} from "../services/platform.service.js";
import { getMaintenance, setMaintenance } from "../services/maintenance.service.js";

const router = Router();

const setAccessSchema = z.object({
  access: z.enum(["OWNER", "ADMIN", "MEMBER"]),
});

const roleBodySchema = z.object({
  name: z.string(),
  description: z.string().max(255).nullable().optional(),
  permissions: z.array(z.string()),
});
const roleUpdateSchema = roleBodySchema.partial();
const maintenanceSchema = z.object({
  enabled: z.boolean(),
  message: z.string().trim().max(300).nullable().optional(),
});
const assignRoleSchema = z.object({ roleId: z.number().int().positive() });

function idParam(value: unknown): number | null {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

router.use(requireAuth, requirePlatformAdmin);

router.get("/users", async (_req, res) => {
  try {
    const data = await listPlatformUsers();
    return res.status(200).json({ status: "success", data });
  } catch (error) {
    return respondError(error, res, "Unable to list users.");
  }
});

router.get("/roles", async (_req, res) => {
  try {
    const data = await listPlatformRoles();
    return res.status(200).json({ status: "success", data });
  } catch (error) {
    return respondError(error, res, "Unable to list roles.");
  }
});

router.post(
  "/roles",
  validateBody(roleBodySchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const data = await createRole(req.userId as number, req.body);
      return res.status(201).json({ status: "success", data });
    } catch (error) {
      return respondError(error, res, "Unable to create role.");
    }
  },
);

router.patch(
  "/roles/:id",
  validateBody(roleUpdateSchema),
  async (req: AuthenticatedRequest, res) => {
    const id = idParam(req.params.id);
    if (!id) {
      return res.status(400).json({ status: "error", message: "Invalid role id." });
    }
    try {
      const data = await updateRole(req.userId as number, id, req.body);
      return res.status(200).json({ status: "success", data });
    } catch (error) {
      return respondError(error, res, "Unable to update role.");
    }
  },
);

router.delete("/roles/:id", async (req: AuthenticatedRequest, res) => {
  const id = idParam(req.params.id);
  if (!id) {
    return res.status(400).json({ status: "error", message: "Invalid role id." });
  }
  try {
    await deleteRole(req.userId as number, id);
    return res.status(200).json({ status: "success", data: { id } });
  } catch (error) {
    return respondError(error, res, "Unable to delete role.");
  }
});

router.patch(
  "/users/:id/role",
  validateBody(assignRoleSchema),
  async (req: AuthenticatedRequest, res) => {
    const id = idParam(req.params.id);
    if (!id) {
      return res.status(400).json({ status: "error", message: "Invalid user id." });
    }
    try {
      const data = await setUserRole(req.userId as number, id, req.body.roleId);
      return res.status(200).json({ status: "success", data });
    } catch (error) {
      return respondError(error, res, "Unable to assign role.");
    }
  },
);

router.patch(
  "/users/:id/access",
  validateBody(setAccessSchema),
  async (req, res) => {
    const userId = Number(req.params.id);
    if (!Number.isInteger(userId) || userId < 1) {
      return res
        .status(400)
        .json({ status: "error", message: "Invalid user id." });
    }
    try {
      const data = await setUserStudioAccess(userId, req.body.access);
      return res.status(200).json({ status: "success", data });
    } catch (error) {
      return respondError(error, res, "Unable to update access.");
    }
  },
);

function respondError(
  error: unknown,
  res: import("express").Response,
  fallback: string,
) {
  if (error instanceof PlatformServiceError) {
    return res
      .status(error.status)
      .json({ status: "error", message: error.message });
  }
  console.error(fallback, error);
  return res.status(500).json({ status: "error", message: fallback });
}

router.get("/maintenance", async (_req, res) => {
  try {
    const data = await getMaintenance();
    return res.status(200).json({ status: "success", data });
  } catch (error) {
    return respondError(error, res, "Unable to read maintenance mode.");
  }
});

router.put(
  "/maintenance",
  validateBody(maintenanceSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const data = await setMaintenance(req.userId as number, req.body);
      return res.status(200).json({ status: "success", data });
    } catch (error) {
      return respondError(error, res, "Unable to change maintenance mode.");
    }
  },
);

export default router;
