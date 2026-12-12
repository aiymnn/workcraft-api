import { Router } from "express";
import { requireAuth } from "../auth/auth.middleware.js";
import { requirePermission } from "../auth/permission.middleware.js";
import { requirePlatformAdmin } from "../auth/platform-admin.middleware.js";
import {
  createUserController,
  deleteUserController,
  listUsersController,
  updateUserController,
} from "../controllers/user.controller.js";

const router = Router();

// Platform user management is System Admin only. The ADMIN/MANAGER system
// roles also hold users.* permissions, so the permission check alone would let
// a studio Admin create, promote or take over a System Admin account.
router.use(requireAuth, requirePlatformAdmin);

router.get(
  "/",
  requireAuth,
  requirePermission("users.view"),
  listUsersController,
);

router.post(
  "/",
  requireAuth,
  requirePermission("users.create"),
  createUserController,
);

router.patch(
  "/:id",
  requireAuth,
  requirePermission("users.update"),
  updateUserController,
);

router.delete(
  "/:id",
  requireAuth,
  requirePermission("users.delete"),
  deleteUserController,
);

export default router;
