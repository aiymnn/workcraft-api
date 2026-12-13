import { eq } from "drizzle-orm";
import { recordAudit } from "../audit/audit.service.js";
import { db } from "../db/database.js";
import { systemSettings } from "../db/schema/system_settings.js";
import { users } from "../db/schema/users.js";

export interface MaintenanceState {
  enabled: boolean;
  /** Shown to studios and clients on the maintenance page. */
  message: string | null;
  /** When it was last switched on or off. */
  updatedAt: string | null;
  updatedBy: string | null;
}

const KEY = "maintenance";
/** Every request checks this, so keep it in memory for a few seconds. */
const CACHE_MS = 5_000;

let cache: { state: MaintenanceState; at: number } | null = null;

const OFF: MaintenanceState = {
  enabled: false,
  message: null,
  updatedAt: null,
  updatedBy: null,
};

function readValue(value: unknown): Pick<MaintenanceState, "enabled" | "message"> {
  const raw = (value ?? {}) as { enabled?: unknown; message?: unknown };
  return {
    enabled: raw.enabled === true,
    message: typeof raw.message === "string" && raw.message.trim() ? raw.message : null,
  };
}

export async function getMaintenance(): Promise<MaintenanceState> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.state;
  const [row] = await db
    .select({
      value: systemSettings.value,
      updatedAt: systemSettings.updatedAt,
      updatedBy: users.name,
    })
    .from(systemSettings)
    .leftJoin(users, eq(systemSettings.updatedByUserId, users.id))
    .where(eq(systemSettings.key, KEY))
    .limit(1);
  const state: MaintenanceState = row
    ? {
        ...readValue(row.value),
        updatedAt: row.updatedAt.toISOString(),
        updatedBy: row.updatedBy ?? null,
      }
    : OFF;
  cache = { state, at: Date.now() };
  return state;
}

/** Switch maintenance mode on or off (System Admins only — checked by the route). */
export async function setMaintenance(
  actorUserId: number,
  input: { enabled: boolean; message?: string | null | undefined },
): Promise<MaintenanceState> {
  const before = await getMaintenance();
  const message = input.message?.trim() ? input.message.trim() : null;
  const value = { enabled: input.enabled, message };

  await db.transaction(async (tx) => {
    await tx
      .insert(systemSettings)
      .values({ key: KEY, value, updatedByUserId: actorUserId })
      .onDuplicateKeyUpdate({ set: { value, updatedByUserId: actorUserId } });

    await recordAudit(tx, {
      action: input.enabled ? "system.maintenance_on" : "system.maintenance_off",
      module: "system",
      summary: input.enabled
        ? "Switched maintenance mode on"
        : "Switched maintenance mode off",
      entityType: "system_setting",
      entityId: KEY,
      entityLabel: "Maintenance mode",
      changes: {
        enabled: { from: before.enabled, to: input.enabled },
        message: { from: before.message, to: message },
      },
      studioId: null,
      actorUserId,
    });
  });

  cache = null;
  return getMaintenance();
}

/** Test helper: forget the cached state. */
export function clearMaintenanceCache() {
  cache = null;
}
