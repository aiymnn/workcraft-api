import { eq } from "drizzle-orm";
import { db } from "../db/database.js";
import {
  auditLog,
  type AuditChanges,
} from "../db/schema/audit_log.js";
import { users } from "../db/schema/users.js";
import { getAuditContext } from "./audit-context.js";

type Executor = Pick<typeof db, "insert" | "select">;

export interface AuditEntry {
  /** Dotted event name, e.g. `quotation.created`. */
  action: string;
  /** Page/module, e.g. `quotations`. */
  module: string;
  /** One readable sentence, e.g. `Created quotation Q-2026-014`. */
  summary: string;
  entityType?: string;
  entityId?: string | number;
  entityLabel?: string | null;
  changes?: AuditChanges | null;
  metadata?: Record<string, unknown>;
  outcome?: "SUCCESS" | "FAILURE";
  actorType?: "USER" | "CLIENT" | "SYSTEM" | "WEBHOOK";
  /** Defaults to the signed-in user from the request context. */
  actorUserId?: number | null;
  actorLabel?: string | null;
  /** Defaults to the studio on the request token; null = platform event. */
  studioId?: number | null;
}

/** Keys that are never stored, at any depth. */
const SECRET_KEY = /pass(word)?|secret|token|totp|otp|api[_-]?key|authorization|cookie|signature|hash/i;

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 5) return "[truncated]";
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  if (value instanceof Date) return value.toISOString();
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        SECRET_KEY.test(key) ? "[redacted]" : redact(item, depth + 1),
      ]),
    );
  }
  return value;
}

function normalize(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (value === undefined) return null;
  return value;
}

/**
 * Field-level diff limited to an allowlist. Secret-looking fields are
 * skipped even if listed. Returns null when nothing changed.
 */
export function diffChanges(
  before: Record<string, unknown> | null | undefined,
  after: Record<string, unknown> | null | undefined,
  fields: readonly string[],
): AuditChanges | null {
  const changes: AuditChanges = {};
  for (const field of fields) {
    if (SECRET_KEY.test(field)) continue;
    const from = normalize(before?.[field]);
    const to = normalize(after?.[field]);
    if (JSON.stringify(from) !== JSON.stringify(to)) {
      changes[field] = { from: redact(from), to: redact(to) };
    }
  }
  return Object.keys(changes).length > 0 ? changes : null;
}

function clip(value: string | null | undefined, max: number) {
  if (value === null || value === undefined) return null;
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/**
 * Writes one audit entry. Pass the transaction (`tx`) that makes the change
 * so the entry and the change are saved together or not at all.
 */
export async function recordAudit(executor: Executor, entry: AuditEntry) {
  const context = getAuditContext();
  const actorType = entry.actorType ?? "USER";
  const actorUserId =
    entry.actorUserId !== undefined
      ? entry.actorUserId
      : actorType === "USER"
        ? (context?.actorUserId ?? null)
        : null;

  let actorLabel = entry.actorLabel ?? null;
  if (!actorLabel && actorUserId) {
    const rows = await executor
      .select({ name: users.name, email: users.email })
      .from(users)
      .where(eq(users.id, actorUserId))
      .limit(1);
    actorLabel = rows[0] ? `${rows[0].name} <${rows[0].email}>` : null;
  }

  await executor.insert(auditLog).values({
    studioId:
      entry.studioId !== undefined ? entry.studioId : (context?.studioId ?? null),
    actorType,
    actorUserId,
    actorLabel: clip(actorLabel, 255),
    action: entry.action,
    module: entry.module,
    entityType: entry.entityType ?? null,
    entityId: entry.entityId !== undefined ? String(entry.entityId) : null,
    entityLabel: clip(entry.entityLabel ?? null, 255),
    summary: clip(entry.summary, 500) as string,
    changes: (entry.changes ? redact(entry.changes) : null) as AuditChanges | null,
    metadata: {
      ...(redact(entry.metadata ?? {}) as Record<string, unknown>),
      ...(context ? { requestId: context.requestId } : {}),
    },
    outcome: entry.outcome ?? "SUCCESS",
    ipAddress: context?.ipAddress ?? null,
    userAgent: context?.userAgent ?? null,
  });
}
