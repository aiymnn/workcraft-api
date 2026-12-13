import {
  bigint,
  index,
  int,
  json,
  mysqlEnum,
  mysqlTable,
  timestamp,
  varchar,
} from "drizzle-orm/mysql-core";
import { studios } from "./studios.js";
import { users } from "./users.js";

export const auditActorTypes = ["USER", "CLIENT", "SYSTEM", "WEBHOOK"] as const;
export const auditOutcomes = ["SUCCESS", "FAILURE"] as const;

/** Field-level change: only allowlisted, non-secret fields are stored. */
export type AuditChanges = Record<string, { from: unknown; to: unknown }>;

/**
 * Append-only audit trail for every write in the app.
 * Written in the same transaction as the change it records.
 * No FK on entity ids: entries must outlive deleted records.
 */
export const auditLog = mysqlTable(
  "audit_log",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),

    /** Null for platform-level events (System Admin, login failures). */
    studioId: int("studio_id").references(() => studios.id, {
      onDelete: "set null",
    }),

    actorType: mysqlEnum("actor_type", [...auditActorTypes])
      .notNull()
      .default("USER"),

    actorUserId: int("actor_user_id").references(() => users.id, {
      onDelete: "set null",
    }),

    /** Snapshot so the log reads correctly after renames or deletes. */
    actorLabel: varchar("actor_label", { length: 255 }),

    /** Dotted event name, e.g. `quotation.created`, `auth.login_failed`. */
    action: varchar("action", { length: 64 }).notNull(),

    /** Page/module the event belongs to, e.g. `quotations`, `money`. */
    module: varchar("module", { length: 32 }).notNull(),

    entityType: varchar("entity_type", { length: 48 }),

    entityId: varchar("entity_id", { length: 64 }),

    /** Human label of the record, e.g. `Q-2026-014`. */
    entityLabel: varchar("entity_label", { length: 255 }),

    summary: varchar("summary", { length: 500 }).notNull(),

    changes: json("changes").$type<AuditChanges>(),

    metadata: json("metadata").$type<Record<string, unknown>>(),

    outcome: mysqlEnum("outcome", [...auditOutcomes])
      .notNull()
      .default("SUCCESS"),

    ipAddress: varchar("ip_address", { length: 64 }),

    userAgent: varchar("user_agent", { length: 512 }),

    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("audit_log_studio_created_idx").on(table.studioId, table.createdAt),
    index("audit_log_entity_idx").on(table.entityType, table.entityId),
    index("audit_log_actor_created_idx").on(
      table.actorUserId,
      table.createdAt,
    ),
    index("audit_log_action_idx").on(table.action),
    index("audit_log_created_idx").on(table.createdAt),
  ],
);
