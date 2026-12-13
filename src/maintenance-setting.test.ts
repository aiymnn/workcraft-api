import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, desc, eq } from "drizzle-orm";
import { db } from "./db/database.js";
import { auditLog } from "./db/schema/audit_log.js";
import { systemSettings } from "./db/schema/system_settings.js";
import { users } from "./db/schema/users.js";
import {
  clearMaintenanceCache,
  getMaintenance,
  setMaintenance,
} from "./services/maintenance.service.js";
import { studioOwnerCredentials } from "./test-support/studio-owner.js";

/**
 * Saving the maintenance setting. Only ever saves `enabled: false`: other test
 * files run at the same time on this database and must not be locked out.
 */
let before: { value: unknown; updatedByUserId: number | null } | undefined;
let actorId: number;

beforeAll(async () => {
  const { email } = studioOwnerCredentials();
  const [owner] = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
  actorId = owner!.id;
  [before] = await db
    .select({ value: systemSettings.value, updatedByUserId: systemSettings.updatedByUserId })
    .from(systemSettings)
    .where(eq(systemSettings.key, "maintenance"));
  if (before && (before.value as { enabled?: boolean }).enabled) {
    throw new Error("Maintenance mode is on in this database; switch it off before running tests.");
  }
});

afterAll(async () => {
  if (before) {
    await db.update(systemSettings).set(before).where(eq(systemSettings.key, "maintenance"));
  } else {
    await db.delete(systemSettings).where(eq(systemSettings.key, "maintenance"));
  }
  clearMaintenanceCache();
});

describe("maintenance setting", () => {
  it("saves the message, reads it back and records who changed it", async () => {
    const saved = await setMaintenance(actorId, { enabled: false, message: "  Planned upgrade  " });
    expect(saved).toMatchObject({ enabled: false, message: "Planned upgrade" });
    expect(saved.updatedBy).toBeTruthy();

    clearMaintenanceCache();
    expect(await getMaintenance()).toMatchObject({ enabled: false, message: "Planned upgrade" });

    const [entry] = await db
      .select({ action: auditLog.action, studioId: auditLog.studioId, changes: auditLog.changes })
      .from(auditLog)
      .where(and(eq(auditLog.entityType, "system_setting"), eq(auditLog.actorUserId, actorId)))
      .orderBy(desc(auditLog.id))
      .limit(1);
    expect(entry?.action).toBe("system.maintenance_off");
    expect(entry?.studioId).toBeNull();
    expect(entry?.changes).toMatchObject({ message: { to: "Planned upgrade" } });
  });

  it("treats an empty message as no message", async () => {
    const saved = await setMaintenance(actorId, { enabled: false, message: "   " });
    expect(saved.message).toBeNull();
  });
});
