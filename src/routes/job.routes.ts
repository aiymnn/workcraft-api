import { Router } from "express";
import { requireAuth, requireStudio } from "../auth/auth.middleware.js";
import { requirePermission } from "../auth/permission.middleware.js";
import { validateBody } from "../middleware/validation.middleware.js";
import {
  createJobSchema,
  patchChecklistItemSchema,
  patchDeliverableSchema,
  replaceSessionCrewSchema,
  updateJobSchema,
} from "../schemas/job.schema.js";
import {
  createJobController,
  deleteJobController,
  deleteJobSessionController,
  getJobController,
  listJobActivityController,
  listJobsController,
  markJobCrewPaidController,
  patchChecklistItemController,
  patchDeliverableController,
  replaceSessionCrewController,
  updateJobController,
} from "../controllers/job.controller.js";

const router = Router();

router.use(requireAuth, requireStudio);

router.get("/", requirePermission("jobs.view"), listJobsController);
router.get(
  "/:id/activity",
  requirePermission("jobs.view"),
  listJobActivityController,
);
router.get("/:id", requirePermission("jobs.view"), getJobController);
router.post(
  "/",
  requirePermission("jobs.create"),
  validateBody(createJobSchema),
  createJobController,
);
router.patch(
  "/:id",
  requirePermission("jobs.update"),
  validateBody(updateJobSchema),
  updateJobController,
);
router.delete(
  "/:id",
  requirePermission("jobs.delete"),
  deleteJobController,
);
router.put(
  "/:id/sessions/:sessionId/crew",
  requirePermission("jobs.update"),
  validateBody(replaceSessionCrewSchema),
  replaceSessionCrewController,
);
router.delete(
  "/:id/sessions/:sessionId",
  requirePermission("jobs.update"),
  deleteJobSessionController,
);
/** Marking a payout paid records an expense, so it needs Money access too. */
router.post(
  "/:id/crew/:sessionCrewId/pay",
  requirePermission("jobs.update"),
  requirePermission("money.create"),
  markJobCrewPaidController,
);
router.patch(
  "/:id/checklist/:itemId",
  requirePermission("jobs.update"),
  validateBody(patchChecklistItemSchema),
  patchChecklistItemController,
);
router.patch(
  "/:id/deliverables/:deliverableId",
  requirePermission("jobs.update"),
  validateBody(patchDeliverableSchema),
  patchDeliverableController,
);

export default router;
