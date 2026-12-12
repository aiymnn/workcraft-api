import { and, desc, eq, gte, like, lt, or, sql, type SQL } from "drizzle-orm";
import { db } from "../db/database.js";
import { auditLog } from "../db/schema/audit_log.js";

/** `studioId: null` = platform admin, sees everything. */
export interface AuditScope {
  studioId: number | null;
}

export interface AuditQuery {
  from?: string;
  to?: string;
  module?: string;
  action?: string;
  actorUserId?: number;
  outcome?: "SUCCESS" | "FAILURE";
  entityType?: string;
  entityId?: string;
  q?: string;
  /** Return entries with id below this (keyset pagination). */
  before?: number;
  limit?: number;
}

function scopeCondition(scope: AuditScope): SQL | undefined {
  return scope.studioId === null ? undefined : eq(auditLog.studioId, scope.studioId);
}

function startOfDay(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00`);
  return Number.isNaN(date.getTime()) ? null : date;
}

export async function queryAuditLog(scope: AuditScope, query: AuditQuery) {
  const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
  const conditions: (SQL | undefined)[] = [scopeCondition(scope)];

  if (query.from) {
    const from = startOfDay(query.from);
    if (from) conditions.push(gte(auditLog.createdAt, from));
  }
  if (query.to) {
    const to = startOfDay(query.to);
    if (to) conditions.push(lt(auditLog.createdAt, new Date(to.getTime() + 86_400_000)));
  }
  if (query.module) conditions.push(eq(auditLog.module, query.module));
  if (query.action) conditions.push(eq(auditLog.action, query.action));
  if (query.actorUserId) conditions.push(eq(auditLog.actorUserId, query.actorUserId));
  if (query.outcome) conditions.push(eq(auditLog.outcome, query.outcome));
  if (query.entityType) conditions.push(eq(auditLog.entityType, query.entityType));
  if (query.entityId) conditions.push(eq(auditLog.entityId, query.entityId));
  if (query.before) conditions.push(lt(auditLog.id, query.before));
  if (query.q?.trim()) {
    const pattern = `%${query.q.trim().replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    conditions.push(
      or(
        like(auditLog.summary, pattern),
        like(auditLog.entityLabel, pattern),
        like(auditLog.actorLabel, pattern),
      ),
    );
  }

  const rows = await db
    .select()
    .from(auditLog)
    .where(and(...conditions))
    .orderBy(desc(auditLog.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const entries = hasMore ? rows.slice(0, limit) : rows;
  return {
    entries,
    nextBefore: hasMore ? (entries.at(-1)?.id ?? null) : null,
  };
}

/** Values for the filter dropdowns, limited to what the viewer may see. */
export async function auditFacets(scope: AuditScope) {
  const where = scopeCondition(scope);
  const [modules, actions, actors] = await Promise.all([
    db
      .selectDistinct({ module: auditLog.module })
      .from(auditLog)
      .where(where)
      .orderBy(auditLog.module),
    db
      .selectDistinct({ action: auditLog.action })
      .from(auditLog)
      .where(where)
      .orderBy(auditLog.action),
    db
      .select({
        actorUserId: auditLog.actorUserId,
        actorLabel: sql<string>`max(${auditLog.actorLabel})`,
      })
      .from(auditLog)
      .where(and(where, sql`${auditLog.actorUserId} is not null`))
      .groupBy(auditLog.actorUserId)
      .orderBy(sql`max(${auditLog.actorLabel})`),
  ]);

  return {
    modules: modules.map((m) => m.module),
    actions: actions.map((a) => a.action),
    actors: actors.map((a) => ({ id: a.actorUserId as number, label: a.actorLabel })),
  };
}

