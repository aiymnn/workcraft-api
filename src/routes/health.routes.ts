import { Router } from "express";
import { getMaintenance } from "../services/maintenance.service.js";

const router = Router();

/**
 * Public. Stays 200 during maintenance (Docker's healthcheck uses it); the web
 * app reads `maintenance` to show or close the "Changing lenses" page.
 */
router.get("/health", async (_req, res) => {
  let maintenance = false;
  let maintenanceMessage: string | null = null;
  try {
    const state = await getMaintenance();
    maintenance = state.enabled;
    maintenanceMessage = state.enabled ? state.message : null;
  } catch {
    // Database unreachable: the API process is still up; report that.
  }
  res.json({
    status: "ok",
    message: "Workcraft API is running",
    maintenance,
    maintenanceMessage,
  });
});

export default router;
