import { int, mysqlTable, timestamp } from "drizzle-orm/mysql-core";
import { equipmentAssets } from "./equipment_assets.js";
import { jobSessions, jobs } from "./jobs.js";
import { studios } from "./studios.js";

/** Time-bounded equipment reservation used for conflict checks. */
export const equipmentBookings = mysqlTable("equipment_bookings", {
  id: int("id").autoincrement().primaryKey(),

  studioId: int("studio_id")
    .notNull()
    .references(() => studios.id, { onDelete: "cascade" }),

  equipmentAssetId: int("equipment_asset_id")
    .notNull()
    .references(() => equipmentAssets.id, { onDelete: "cascade" }),

  jobId: int("job_id")
    .notNull()
    .references(() => jobs.id, { onDelete: "cascade" }),

  sessionId: int("session_id").references(() => jobSessions.id, {
    onDelete: "set null",
  }),

  startsAt: timestamp("starts_at").notNull(),

  endsAt: timestamp("ends_at").notNull(),

  createdAt: timestamp("created_at").defaultNow().notNull(),

  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});
