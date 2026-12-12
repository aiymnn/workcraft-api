import { and, asc, eq, inArray, isNull, ne, notInArray } from "drizzle-orm";
import { db } from "../db/database.js";
import { users } from "../db/schema/users.js";
import { roles } from "../db/schema/roles.js";
import { userRoles } from "../db/schema/user_roles.js";
import {
  studioMembers,
  studioMemberCrafts,
} from "../db/schema/studio_members.js";
import {
  crewContacts,
  crewContactCrafts,
} from "../db/schema/crew_contacts.js";
import {
  optionItems,
  optionLists,
} from "../db/schema/option_lists.js";
import { jobs, jobSessions, sessionCrew } from "../db/schema/jobs.js";
import { hashPassword } from "../auth/password.js";
import { revokeOtherUserSessions } from "../auth/session.service.js";
import type { StudioAccess } from "../auth/jwt.js";

import { diffChanges, recordAudit } from "../audit/audit.service.js";

export class TeamServiceError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = "TeamServiceError";
  }
}

function emptyToNull(value: string | null | undefined) {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function isDuplicateEntry(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, cause } = error as { code?: string; cause?: unknown };
  return code === "ER_DUP_ENTRY" || (cause !== undefined && isDuplicateEntry(cause));
}

type CraftSummary = { id: number; label: string };

async function assertCraftItemIds(studioId: number, ids: number[]) {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return;

  const rows = await db
    .select({ id: optionItems.id })
    .from(optionItems)
    .innerJoin(optionLists, eq(optionItems.listId, optionLists.id))
    .where(
      and(
        eq(optionLists.studioId, studioId),
        eq(optionLists.key, "CRAFT"),
        inArray(optionItems.id, unique),
        isNull(optionItems.retiredAt),
      ),
    );

  if (rows.length !== unique.length) {
    throw new TeamServiceError(
      "One or more craft items are invalid for this studio.",
      400,
    );
  }
}

async function getMemberCrafts(
  memberIds: number[],
): Promise<Map<number, CraftSummary[]>> {
  const map = new Map<number, CraftSummary[]>();
  if (memberIds.length === 0) return map;

  const rows = await db
    .select({
      memberId: studioMemberCrafts.studioMemberId,
      id: optionItems.id,
      label: optionItems.label,
    })
    .from(studioMemberCrafts)
    .innerJoin(optionItems, eq(studioMemberCrafts.optionItemId, optionItems.id))
    .where(inArray(studioMemberCrafts.studioMemberId, memberIds));

  for (const row of rows) {
    const list = map.get(row.memberId) ?? [];
    list.push({ id: row.id, label: row.label });
    map.set(row.memberId, list);
  }
  return map;
}

async function getCrewCrafts(
  crewIds: number[],
): Promise<Map<number, CraftSummary[]>> {
  const map = new Map<number, CraftSummary[]>();
  if (crewIds.length === 0) return map;

  const rows = await db
    .select({
      crewId: crewContactCrafts.crewContactId,
      id: optionItems.id,
      label: optionItems.label,
    })
    .from(crewContactCrafts)
    .innerJoin(optionItems, eq(crewContactCrafts.optionItemId, optionItems.id))
    .where(inArray(crewContactCrafts.crewContactId, crewIds));

  for (const row of rows) {
    const list = map.get(row.crewId) ?? [];
    list.push({ id: row.id, label: row.label });
    map.set(row.crewId, list);
  }
  return map;
}

async function resolvePlatformRoleName(
  access: "ADMIN" | "MEMBER",
): Promise<number> {
  const roleName = access === "ADMIN" ? "ADMIN" : "MANAGER";
  const rows = await db
    .select({ id: roles.id })
    .from(roles)
    .where(eq(roles.name, roleName))
    .limit(1);
  const role = rows[0];
  if (!role) {
    throw new TeamServiceError(`Platform role ${roleName} not found.`, 500);
  }
  return role.id;
}

/** The caller's access in this studio, read from the DB (token claims can be stale). */
async function actorStudioAccess(
  studioId: number,
  userId: number,
): Promise<StudioAccess | null> {
  const rows = await db
    .select({ access: studioMembers.access })
    .from(studioMembers)
    .where(
      and(eq(studioMembers.studioId, studioId), eq(studioMembers.userId, userId)),
    )
    .limit(1);
  return (rows[0]?.access as StudioAccess | undefined) ?? null;
}

async function systemAdminUserIds(): Promise<number[]> {
  const rows = await db
    .select({ userId: userRoles.userId })
    .from(userRoles)
    .innerJoin(roles, eq(userRoles.roleId, roles.id))
    .where(eq(roles.name, "SYSTEM_ADMIN"));
  return rows.map((r) => r.userId);
}

type MemberStats = { upcomingBookings: number; jobsThisMonth: number };

async function memberAssignmentStats(
  studioId: number,
  memberIds: number[],
): Promise<Map<number, MemberStats>> {
  const map = new Map<number, MemberStats>();
  for (const id of memberIds) {
    map.set(id, { upcomingBookings: 0, jobsThisMonth: 0 });
  }
  if (memberIds.length === 0) return map;

  const now = new Date();
  const monthStart = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
  );
  const monthEnd = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
  );

  const rows = await db
    .select({
      memberId: sessionCrew.studioMemberId,
      jobId: jobs.id,
      startsAt: jobSessions.startsAt,
    })
    .from(sessionCrew)
    .innerJoin(jobSessions, eq(sessionCrew.sessionId, jobSessions.id))
    .innerJoin(jobs, eq(jobSessions.jobId, jobs.id))
    .where(
      and(
        eq(jobs.studioId, studioId),
        inArray(sessionCrew.studioMemberId, memberIds),
        ne(jobs.status, "CANCELLED"),
      ),
    );

  const upcomingSessions = new Map<number, Set<number>>();
  const monthJobs = new Map<number, Set<number>>();

  for (const row of rows) {
    if (row.memberId == null) continue;
    const starts = row.startsAt instanceof Date ? row.startsAt : new Date(row.startsAt);
    if (starts.getTime() >= now.getTime()) {
      const set = upcomingSessions.get(row.memberId) ?? new Set();
      set.add(row.jobId);
      upcomingSessions.set(row.memberId, set);
    }
    if (starts.getTime() >= monthStart.getTime() && starts.getTime() < monthEnd.getTime()) {
      const set = monthJobs.get(row.memberId) ?? new Set();
      set.add(row.jobId);
      monthJobs.set(row.memberId, set);
    }
  }

  for (const id of memberIds) {
    map.set(id, {
      upcomingBookings: upcomingSessions.get(id)?.size ?? 0,
      jobsThisMonth: monthJobs.get(id)?.size ?? 0,
    });
  }
  return map;
}

async function crewJobCounts(
  studioId: number,
  crewIds: number[],
): Promise<Map<number, number>> {
  const map = new Map<number, number>();
  for (const id of crewIds) map.set(id, 0);
  if (crewIds.length === 0) return map;

  const rows = await db
    .select({
      crewId: sessionCrew.crewContactId,
      jobId: jobs.id,
    })
    .from(sessionCrew)
    .innerJoin(jobSessions, eq(sessionCrew.sessionId, jobSessions.id))
    .innerJoin(jobs, eq(jobSessions.jobId, jobs.id))
    .where(
      and(
        eq(jobs.studioId, studioId),
        inArray(sessionCrew.crewContactId, crewIds),
        ne(jobs.status, "CANCELLED"),
      ),
    );

  const byCrew = new Map<number, Set<number>>();
  for (const row of rows) {
    if (row.crewId == null) continue;
    const set = byCrew.get(row.crewId) ?? new Set();
    set.add(row.jobId);
    byCrew.set(row.crewId, set);
  }
  for (const id of crewIds) {
    map.set(id, byCrew.get(id)?.size ?? 0);
  }
  return map;
}

export async function listTeamMembers(studioId: number) {
  const excludeUserIds = await systemAdminUserIds();
  const conditions = [eq(studioMembers.studioId, studioId)];
  if (excludeUserIds.length > 0) {
    conditions.push(notInArray(studioMembers.userId, excludeUserIds));
  }

  const rows = await db
    .select({
      id: studioMembers.id,
      studioId: studioMembers.studioId,
      userId: studioMembers.userId,
      access: studioMembers.access,
      createdAt: studioMembers.createdAt,
      updatedAt: studioMembers.updatedAt,
      name: users.name,
      email: users.email,
      phone: users.phone,
      status: users.status,
    })
    .from(studioMembers)
    .innerJoin(users, eq(studioMembers.userId, users.id))
    .where(and(...conditions))
    .orderBy(asc(studioMembers.id));

  const craftsByMember = await getMemberCrafts(rows.map((r) => r.id));
  const statsByMember = await memberAssignmentStats(
    studioId,
    rows.map((r) => r.id),
  );

  return rows.map((row) => {
    const stats = statsByMember.get(row.id) ?? {
      upcomingBookings: 0,
      jobsThisMonth: 0,
    };
    return {
      id: row.id,
      studioId: row.studioId,
      userId: row.userId,
      access: row.access as StudioAccess,
      name: row.name,
      email: row.email,
      phone: row.phone,
      status: row.status,
      crafts: craftsByMember.get(row.id) ?? [],
      upcomingBookings: stats.upcomingBookings,
      jobsThisMonth: stats.jobsThisMonth,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  });
}

export async function getTeamMember(studioId: number, memberId: number) {
  const members = await listTeamMembers(studioId);
  return members.find((m) => m.id === memberId) ?? null;
}

export async function createTeamMember(
  studioId: number,
  input: {
    name: string;
    email: string;
    password: string;
    phone?: string | null;
    access: "ADMIN" | "MEMBER";
    craftItemIds?: number[];
  },
) {
  const email = input.email.trim().toLowerCase();
  const craftItemIds = [...new Set(input.craftItemIds ?? [])];
  await assertCraftItemIds(studioId, craftItemIds);

  const existing = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, email))
    .limit(1);
  if (existing[0]) {
    throw new TeamServiceError("A user with this email already exists.", 409);
  }

  const passwordHash = await hashPassword(input.password);
  const roleId = await resolvePlatformRoleName(input.access);

  const memberId = await db.transaction(async (tx) => {
    const userResult = await tx.insert(users).values({
      name: input.name.trim(),
      email,
      passwordHash,
      phone: emptyToNull(input.phone),
      status: "ACTIVE",
    });
    const userId = userResult[0].insertId;

    await tx.insert(userRoles).values({ userId, roleId });

    const memberResult = await tx.insert(studioMembers).values({
      studioId,
      userId,
      access: input.access,
    });
    const newMemberId = memberResult[0].insertId;

    await recordAudit(tx, {
      studioId,
      action: "team_member.created",
      module: "team",
      entityType: "team_member",
      entityId: newMemberId,
      entityLabel: input.name.trim(),
      summary: `Added team member ${input.name.trim()} as ${input.access}`,
      metadata: { email, access: input.access, craftItemIds },
    });

    if (craftItemIds.length > 0) {
      await tx.insert(studioMemberCrafts).values(
        craftItemIds.map((optionItemId) => ({
          studioMemberId: newMemberId,
          optionItemId,
        })),
      );
    }

    return newMemberId;
  }).catch((error: unknown) => {
    // Two adds with the same email at once: the unique index wins the race.
    if (isDuplicateEntry(error)) {
      throw new TeamServiceError("A user with this email already exists.", 409);
    }
    throw error;
  });

  const created = await getTeamMember(studioId, memberId);
  if (!created) throw new TeamServiceError("Failed to create team member.", 500);
  return created;
}

export async function updateTeamMember(
  studioId: number,
  memberId: number,
  input: {
    name?: string;
    phone?: string | null;
    access?: "ADMIN" | "MEMBER";
    craftItemIds?: number[];
  },
  actorUserId: number,
) {
  const existing = await getTeamMember(studioId, memberId);
  if (!existing) {
    throw new TeamServiceError("Team member not found.", 404);
  }

  // The edit dialog always sends access; only a different value is a change.
  const accessChanges =
    input.access !== undefined && input.access !== existing.access;

  if (existing.access === "OWNER" && accessChanges) {
    throw new TeamServiceError("Owner access cannot be changed.", 400);
  }

  // Only the Owner changes Access (docs/features/team.md); an Admin with
  // team.manage could otherwise demote other Admins or promote Members.
  if (accessChanges && (await actorStudioAccess(studioId, actorUserId)) !== "OWNER") {
    throw new TeamServiceError("Only the studio Owner can change access.", 403);
  }

  const craftItemIds =
    input.craftItemIds !== undefined
      ? [...new Set(input.craftItemIds)]
      : undefined;
  if (craftItemIds !== undefined) {
    await assertCraftItemIds(studioId, craftItemIds);
  }

  // Unchanged access leaves the platform role alone, so a custom role set on
  // Platform Users survives a name or craft edit here.
  const nextAccess = accessChanges ? input.access : undefined;
  const nextRoleId =
    nextAccess !== undefined && existing.access !== "OWNER"
      ? await resolvePlatformRoleName(nextAccess)
      : null;

  await db.transaction(async (tx) => {
    const userUpdates: Partial<typeof users.$inferInsert> = {};
    if (input.name !== undefined) userUpdates.name = input.name.trim();
    if (input.phone !== undefined) userUpdates.phone = emptyToNull(input.phone);

    if (Object.keys(userUpdates).length > 0) {
      await tx
        .update(users)
        .set(userUpdates)
        .where(eq(users.id, existing.userId));
    }

    if (nextAccess !== undefined && existing.access !== "OWNER" && nextRoleId) {
      await tx
        .update(studioMembers)
        .set({ access: nextAccess })
        .where(
          and(
            eq(studioMembers.id, memberId),
            eq(studioMembers.studioId, studioId),
          ),
        );

      await tx.delete(userRoles).where(eq(userRoles.userId, existing.userId));
      await tx.insert(userRoles).values({
        userId: existing.userId,
        roleId: nextRoleId,
      });
    }

    const changes = diffChanges(
      {
        name: existing.name,
        phone: existing.phone,
        access: existing.access,
        craftItemIds: existing.crafts.map((c) => c.id).sort((a, b) => a - b),
      },
      {
        name: input.name !== undefined ? input.name.trim() : existing.name,
        phone: input.phone !== undefined ? emptyToNull(input.phone) : existing.phone,
        access:
          nextAccess !== undefined && existing.access !== "OWNER"
            ? nextAccess
            : existing.access,
        craftItemIds:
          craftItemIds !== undefined
            ? [...craftItemIds].sort((a, b) => a - b)
            : existing.crafts.map((c) => c.id).sort((a, b) => a - b),
      },
      ["name", "phone", "access", "craftItemIds"],
    );
    if (changes) {
      await recordAudit(tx, {
        studioId,
        action: "team_member.updated",
        module: "team",
        entityType: "team_member",
        entityId: memberId,
        entityLabel: existing.name,
        summary: `Updated team member ${existing.name}`,
        changes,
      });
    }

    if (craftItemIds !== undefined) {
      await tx
        .delete(studioMemberCrafts)
        .where(eq(studioMemberCrafts.studioMemberId, memberId));
      if (craftItemIds.length > 0) {
        await tx.insert(studioMemberCrafts).values(
          craftItemIds.map((optionItemId) => ({
            studioMemberId: memberId,
            optionItemId,
          })),
        );
      }
    }
  });

  const updated = await getTeamMember(studioId, memberId);
  if (!updated) throw new TeamServiceError("Team member not found.", 404);
  return updated;
}

export async function removeTeamMember(
  studioId: number,
  memberId: number,
  actorUserId: number,
) {
  const existing = await getTeamMember(studioId, memberId);
  if (!existing) {
    throw new TeamServiceError("Team member not found.", 404);
  }
  if (existing.access === "OWNER") {
    throw new TeamServiceError("Cannot remove the studio owner.", 400);
  }
  if (existing.userId === actorUserId) {
    throw new TeamServiceError("You can't remove yourself from the team.", 400);
  }

  await db.transaction(async (tx) => {
    await tx
      .delete(studioMembers)
      .where(
        and(eq(studioMembers.id, memberId), eq(studioMembers.studioId, studioId)),
      );

    // The JWT carries studioId and permissions come from user_roles, so a
    // removed member's open tokens would keep full access until they expire.
    // End every session and drop the role the Team page granted, unless the
    // person still belongs to another studio.
    await revokeOtherUserSessions(existing.userId, undefined, tx);
    const otherMemberships = await tx
      .select({ id: studioMembers.id })
      .from(studioMembers)
      .where(eq(studioMembers.userId, existing.userId))
      .limit(1);
    if (otherMemberships.length === 0) {
      await tx.delete(userRoles).where(eq(userRoles.userId, existing.userId));
    }

    await recordAudit(tx, {
      studioId,
      action: "team_member.removed",
      module: "team",
      entityType: "team_member",
      entityId: memberId,
      entityLabel: existing.name,
      summary: `Removed ${existing.name} from the team (login no longer reaches the studio)`,
      metadata: { email: existing.email, access: existing.access, userId: existing.userId },
    });
  });

  return { id: memberId, removed: true as const };
}

export async function listCrewContacts(
  studioId: number,
  includeRetired = false,
) {
  const conditions = [eq(crewContacts.studioId, studioId)];
  if (!includeRetired) {
    conditions.push(isNull(crewContacts.retiredAt));
  }

  const rows = await db
    .select()
    .from(crewContacts)
    .where(and(...conditions))
    .orderBy(asc(crewContacts.name));

  const craftsByCrew = await getCrewCrafts(rows.map((r) => r.id));
  const jobCounts = await crewJobCounts(
    studioId,
    rows.map((r) => r.id),
  );

  return rows.map((row) => ({
    ...row,
    crafts: craftsByCrew.get(row.id) ?? [],
    jobs: jobCounts.get(row.id) ?? 0,
    paidSoFar: 0,
  }));
}

export async function getCrewContact(studioId: number, id: number) {
  const rows = await db
    .select()
    .from(crewContacts)
    .where(and(eq(crewContacts.id, id), eq(crewContacts.studioId, studioId)))
    .limit(1);
  const row = rows[0];
  if (!row) return null;

  const crafts = await getCrewCrafts([row.id]);
  const jobCounts = await crewJobCounts(studioId, [row.id]);
  return {
    ...row,
    crafts: crafts.get(row.id) ?? [],
    jobs: jobCounts.get(row.id) ?? 0,
    paidSoFar: 0,
  };
}

export async function createCrewContact(
  studioId: number,
  input: {
    name: string;
    phone?: string | null;
    email?: string | null;
    craftItemIds?: number[];
  },
) {
  const craftItemIds = [...new Set(input.craftItemIds ?? [])];
  await assertCraftItemIds(studioId, craftItemIds);

  const id = await db.transaction(async (tx) => {
    const result = await tx.insert(crewContacts).values({
      studioId,
      name: input.name.trim(),
      phone: emptyToNull(input.phone),
      email: emptyToNull(input.email),
    });
    const newId = result[0].insertId;

    if (craftItemIds.length > 0) {
      await tx.insert(crewContactCrafts).values(
        craftItemIds.map((optionItemId) => ({
          crewContactId: newId,
          optionItemId,
        })),
      );
    }

    await recordAudit(tx, {
      studioId,
      action: "crew_contact.created",
      module: "team",
      entityType: "crew_contact",
      entityId: newId,
      entityLabel: input.name.trim(),
      summary: `Added crew contact ${input.name.trim()}`,
      metadata: { craftItemIds },
    });

    return newId;
  });

  const created = await getCrewContact(studioId, id);
  if (!created) throw new TeamServiceError("Failed to create crew contact.", 500);
  return created;
}

export async function updateCrewContact(
  studioId: number,
  id: number,
  input: {
    name?: string;
    phone?: string | null;
    email?: string | null;
    craftItemIds?: number[];
    retired?: boolean;
  },
) {
  const existing = await getCrewContact(studioId, id);
  if (!existing) {
    throw new TeamServiceError("Crew contact not found.", 404);
  }

  const craftItemIds =
    input.craftItemIds !== undefined
      ? [...new Set(input.craftItemIds)]
      : undefined;
  if (craftItemIds !== undefined) {
    await assertCraftItemIds(studioId, craftItemIds);
  }

  const updates: Partial<typeof crewContacts.$inferInsert> = {};
  if (input.name !== undefined) updates.name = input.name.trim();
  if (input.phone !== undefined) updates.phone = emptyToNull(input.phone);
  if (input.email !== undefined) updates.email = emptyToNull(input.email);
  if (input.retired === true) updates.retiredAt = new Date();
  if (input.retired === false) updates.retiredAt = null;

  await db.transaction(async (tx) => {
    if (Object.keys(updates).length > 0) {
      await tx
        .update(crewContacts)
        .set(updates)
        .where(and(eq(crewContacts.id, id), eq(crewContacts.studioId, studioId)));
    }

    const beforeCrafts = existing.crafts.map((c) => c.id).sort((a, b) => a - b);
    const changes = diffChanges(
      {
        name: existing.name,
        phone: existing.phone,
        email: existing.email,
        retired: existing.retiredAt !== null,
        craftItemIds: beforeCrafts,
      },
      {
        name: updates.name ?? existing.name,
        phone: updates.phone !== undefined ? updates.phone : existing.phone,
        email: updates.email !== undefined ? updates.email : existing.email,
        retired:
          input.retired !== undefined ? input.retired : existing.retiredAt !== null,
        craftItemIds:
          craftItemIds !== undefined
            ? [...craftItemIds].sort((a, b) => a - b)
            : beforeCrafts,
      },
      ["name", "phone", "email", "retired", "craftItemIds"],
    );
    if (changes) {
      const retiredChange = changes.retired;
      const action = retiredChange
        ? retiredChange.to
          ? "crew_contact.retired"
          : "crew_contact.restored"
        : "crew_contact.updated";
      await recordAudit(tx, {
        studioId,
        action,
        module: "team",
        entityType: "crew_contact",
        entityId: id,
        entityLabel: existing.name,
        summary:
          action === "crew_contact.retired"
            ? `Retired crew contact ${existing.name}`
            : action === "crew_contact.restored"
              ? `Restored crew contact ${existing.name}`
              : `Updated crew contact ${existing.name}`,
        changes,
      });
    }

    if (craftItemIds !== undefined) {
      await tx
        .delete(crewContactCrafts)
        .where(eq(crewContactCrafts.crewContactId, id));
      if (craftItemIds.length > 0) {
        await tx.insert(crewContactCrafts).values(
          craftItemIds.map((optionItemId) => ({
            crewContactId: id,
            optionItemId,
          })),
        );
      }
    }
  });

  const updated = await getCrewContact(studioId, id);
  if (!updated) throw new TeamServiceError("Crew contact not found.", 404);
  return updated;
}

export async function softDeleteCrewContact(studioId: number, id: number) {
  return updateCrewContact(studioId, id, { retired: true });
}
