import { int, json, mysqlTable, timestamp, varchar } from "drizzle-orm/mysql-core";
import { users } from "./users.js";

/**
 * App-wide settings owned by System Admins (not tied to a studio), one row
 * per key, e.g. `maintenance` → `{ enabled, message }`.
 */
export const systemSettings = mysqlTable("system_settings", {
  key: varchar("key", { length: 64 }).primaryKey(),

  value: json("value").notNull(),

  updatedByUserId: int("updated_by_user_id").references(() => users.id, {
    onDelete: "set null",
  }),

  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});
