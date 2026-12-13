import { and, asc, count, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { db } from "../db/database.js";
import { permissions } from "../db/schema/permissions.js";
import { rolePermissions } from "../db/schema/role_permissions.js";
import { diffChanges, recordAudit } from "../audit/audit.service.js";
import { roles } from "../db/schema/roles.js";
import { studioMembers } from "../db/schema/studio_members.js";
import { studios } from "../db/schema/studios.js";
import { userRoles } from "../db/schema/user_roles.js";
import { users } from "../db/schema/users.js";
import type { StudioAccess } from "../auth/jwt.js";
import {
  ASSIGNABLE_PERMISSIONS,
  PAGE_DEFINITIONS,
  validatePermissionSet,
} from "../auth/page-access.js";

export class PlatformServiceError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = "PlatformServiceError";
  }
}

/** Platform role mirrored from studio access (same mapping as Team). */
function platformRoleFor(access: StudioAccess): "ADMIN" | "MANAGER" {
  return access === "MEMBER" ? "MANAGER" : "ADMIN";
}

async function primaryStudio() {
  const rows = await db
    .select({ id: studios.id, name: studios.name })
    .from(studios)
    .orderBy(asc(studios.id))
    .limit(1);
  const studio = rows[0];
  if (!studio) {
    throw new PlatformServiceError("No studio exists yet.", 409);
  }
  return studio;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const RESERVED_ROLE_NAMES = new Set(["OWNER", "SYSTEM_ADMIN"]);

/** Roles with their page permissions, plus the page registry for the editor. */
export async function listPlatformRoles() {
  const [roleRows, permissionRows, grantRows, countRows] = await Promise.all([
    db
      .select({
        id: roles.id,
        name: roles.name,
        description: roles.description,
        isSystemRole: roles.isSystemRole,
      })
      .from(roles)
      .orderBy(asc(roles.isSystemRole), asc(roles.name)),
    db.select({ id: permissions.id, name: permissions.name }).from(permissions),
    db
      .select({
        roleId: rolePermissions.roleId,
        permissionId: rolePermissions.permissionId,
      })
      .from(rolePermissions),
    db
      .select({ roleId: userRoles.roleId, total: count() })
      .from(userRoles)
      .groupBy(userRoles.roleId),
  ]);

  const nameById = new Map(permissionRows.map((p) => [p.id, p.name]));
  const granted = new Map<number, string[]>();
  for (const grant of grantRows) {
    const name = nameById.get(grant.permissionId);
    if (!name) continue;
    granted.set(grant.roleId, [...(granted.get(grant.roleId) ?? []), name]);
  }
  const userCounts = new Map(
    countRows.map((row) => [row.roleId, Number(row.total)]),
  );
  const existing = new Set(permissionRows.map((p) => p.name));

  return {
    pages: PAGE_DEFINITIONS.map((page) => ({
      key: page.key,
      label: page.label,
      sensitive: page.sensitive ?? [],
      actions: Object.fromEntries(
        Object.entries(page.actions).filter(([, name]) => existing.has(name)),
      ) as Record<string, string>,
    })),
    roles: roleRows.map((role) => {
      const names = (granted.get(role.id) ?? []).sort();
      return {
        id: role.id,
        name: role.name,
        description: role.description,
        isSystemRole: role.isSystemRole,
        userCount: userCounts.get(role.id) ?? 0,
        permissions: names.filter((n) => ASSIGNABLE_PERMISSIONS.has(n)),
        /** Platform-only permissions (system roles only); shown as a count. */
        platformPermissionCount: names.filter(
          (n) => !ASSIGNABLE_PERMISSIONS.has(n),
        ).length,
      };
    }),
  };
}

function cleanRoleName(raw: string): string {
  const name = raw.trim().replace(/\s+/g, " ");
  if (name.length < 2 || name.length > 50) {
    throw new PlatformServiceError(
      "Role name must be 2 to 50 characters.",
      400,
    );
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9 _&-]*$/.test(name)) {
    throw new PlatformServiceError(
      "Role name may use letters, numbers, spaces, - _ and &.",
      400,
    );
  }
  if (RESERVED_ROLE_NAMES.has(name.toUpperCase().replace(/ /g, "_"))) {
    throw new PlatformServiceError("That role name is reserved.", 409);
  }
  return name;
}

async function assertRoleNameFree(name: string, exceptId?: number) {
  const rows = await db
    .select({ id: roles.id })
    .from(roles)
    .where(sql`lower(${roles.name}) = ${name.toLowerCase()}`);
  if (rows.some((row) => row.id !== exceptId)) {
    throw new PlatformServiceError("A role with that name already exists.", 409);
  }
}

async function permissionIds(names: string[]) {
  const unique = [...new Set(names)];
  const problem = validatePermissionSet(unique);
  if (problem) throw new PlatformServiceError(problem, 400);
  const rows = await db
    .select({ id: permissions.id, name: permissions.name })
    .from(permissions)
    .where(inArray(permissions.name, unique));
  if (rows.length !== unique.length) {
    throw new PlatformServiceError(
      "Some permissions do not exist yet. Run the RBAC seed.",
      500,
    );
  }
  return rows;
}

async function loadRole(id: number) {
  const rows = await db.select().from(roles).where(eq(roles.id, id)).limit(1);
  const role = rows[0];
  if (!role) throw new PlatformServiceError("Role not found.", 404);
  return role;
}

async function heldPermissionNames(roleId: number, tx: Tx | typeof db = db) {
  const rows = await tx
    .select({ name: permissions.name })
    .from(rolePermissions)
    .innerJoin(permissions, eq(rolePermissions.permissionId, permissions.id))
    .where(eq(rolePermissions.roleId, roleId));
  return rows.map((row) => row.name).sort();
}

export async function createRole(
  actorUserId: number,
  input: { name: string; description?: string | null; permissions: string[] },
) {
  const name = cleanRoleName(input.name);
  await assertRoleNameFree(name);
  const perms = await permissionIds(input.permissions);
  const description = input.description?.trim() || null;

  const roleId = await db.transaction(async (tx) => {
    const result = await tx
      .insert(roles)
      .values({ name, description, isSystemRole: false });
    const id = result[0].insertId;
    await tx
      .insert(rolePermissions)
      .values(perms.map((p) => ({ roleId: id, permissionId: p.id })));
    await recordAudit(tx, {
      actorUserId,
      studioId: null,
      action: "role.created",
      module: "roles",
      entityType: "role",
      entityId: id,
      entityLabel: name,
      summary: `Created role ${name} with ${perms.length} permissions`,
      metadata: { permissions: perms.map((p) => p.name).sort() },
    });
    return id;
  });

  return { id: roleId };
}

export async function updateRole(
  actorUserId: number,
  roleId: number,
  input: { name?: string; description?: string | null; permissions?: string[] },
) {
  const role = await loadRole(roleId);
  if (role.isSystemRole) {
    throw new PlatformServiceError("System roles are read-only.", 403);
  }

  const name = input.name !== undefined ? cleanRoleName(input.name) : role.name;
  if (name.toLowerCase() !== role.name.toLowerCase()) {
    await assertRoleNameFree(name, roleId);
  }
  const description =
    input.description !== undefined
      ? input.description?.trim() || null
      : role.description;
  const perms =
    input.permissions !== undefined
      ? await permissionIds(input.permissions)
      : null;

  await db.transaction(async (tx) => {
    const before = await heldPermissionNames(roleId, tx);
    await tx
      .update(roles)
      .set({ name, description })
      .where(eq(roles.id, roleId));

    let after = before;
    if (perms) {
      await tx
        .delete(rolePermissions)
        .where(eq(rolePermissions.roleId, roleId));
      await tx
        .insert(rolePermissions)
        .values(perms.map((p) => ({ roleId, permissionId: p.id })));
      after = perms.map((p) => p.name).sort();
    }

    const added = after.filter((n) => !before.includes(n));
    const removed = before.filter((n) => !after.includes(n));
    await recordAudit(tx, {
      actorUserId,
      studioId: null,
      action: "role.updated",
      module: "roles",
      entityType: "role",
      entityId: roleId,
      entityLabel: name,
      summary: `Updated role ${name} (+${added.length} / -${removed.length} permissions)`,
      changes: diffChanges(
        { name: role.name, description: role.description },
        { name, description },
        ["name", "description"],
      ),
      metadata: { added, removed },
    });
  });

  return { id: roleId };
}

export async function deleteRole(actorUserId: number, roleId: number) {
  const role = await loadRole(roleId);
  if (role.isSystemRole) {
    throw new PlatformServiceError("System roles cannot be deleted.", 403);
  }

  const inUse = await db
    .select({ total: count() })
    .from(userRoles)
    .where(eq(userRoles.roleId, roleId));
  const total = Number(inUse[0]?.total ?? 0);
  if (total > 0) {
    throw new PlatformServiceError(
      `${total} ${total === 1 ? "person has" : "people have"} this role. Reassign them on Users first.`,
      409,
    );
  }

  await db.transaction(async (tx) => {
    await recordAudit(tx, {
      actorUserId,
      studioId: null,
      action: "role.deleted",
      module: "roles",
      entityType: "role",
      entityId: roleId,
      entityLabel: role.name,
      summary: `Deleted role ${role.name}`,
      metadata: { permissions: await heldPermissionNames(roleId, tx) },
    });
    await tx.delete(roles).where(eq(roles.id, roleId));
  });
}

/** Gives a studio member one role (replaces their current studio role). */
export async function setUserRole(
  actorUserId: number,
  userId: number,
  roleId: number,
) {
  const studio = await primaryStudio();
  const role = await loadRole(roleId);
  if (role.name === "SYSTEM_ADMIN") {
    throw new PlatformServiceError(
      "SYSTEM_ADMIN cannot be assigned to studio members.",
      400,
    );
  }

  const memberRows = await db
    .select({ access: studioMembers.access, name: users.name })
    .from(studioMembers)
    .innerJoin(users, eq(users.id, studioMembers.userId))
    .where(
      and(
        eq(studioMembers.studioId, studio.id),
        eq(studioMembers.userId, userId),
      ),
    )
    .limit(1);
  const member = memberRows[0];
  // Replacing roles would silently strip SYSTEM_ADMIN from a platform admin.
  const targetIsAdmin = await db
    .select({ id: userRoles.userId })
    .from(userRoles)
    .innerJoin(roles, eq(userRoles.roleId, roles.id))
    .where(and(eq(userRoles.userId, userId), eq(roles.name, "SYSTEM_ADMIN")))
    .limit(1);
  if (targetIsAdmin[0]) {
    throw new PlatformServiceError(
      "System Admin is platform-only; their role cannot be changed here.",
      400,
    );
  }
  if (!member) {
    throw new PlatformServiceError(
      "Give this person studio access before choosing a role.",
      400,
    );
  }
  if (member.access === "OWNER") {
    throw new PlatformServiceError(
      "The Owner always has full access; their role cannot be changed.",
      400,
    );
  }

  const previousRoles = await db
    .select({ name: roles.name })
    .from(userRoles)
    .innerJoin(roles, eq(userRoles.roleId, roles.id))
    .where(eq(userRoles.userId, userId));
  const previousRole = previousRoles[0]?.name ?? null;

  await db.transaction(async (tx) => {
    await tx.delete(userRoles).where(eq(userRoles.userId, userId));
    await tx.insert(userRoles).values({ userId, roleId });
    await recordAudit(tx, {
      actorUserId,
      studioId: studio.id,
      action: "user.role_assigned",
      module: "users",
      entityType: "user",
      entityId: userId,
      entityLabel: member.name,
      summary: `Gave ${member.name} the ${role.name} role`,
      changes: previousRole !== role.name
        ? { role: { from: previousRole, to: role.name } }
        : null,
    });
  });

  return { userId, roleId };
}

export async function listPlatformUsers() {
  const studio = await primaryStudio();

  const rows = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      status: users.status,
      access: studioMembers.access,
    })
    .from(users)
    .leftJoin(
      studioMembers,
      and(
        eq(studioMembers.userId, users.id),
        eq(studioMembers.studioId, studio.id),
      ),
    )
    .orderBy(asc(users.name));

  const roleRows = rows.length
    ? await db
        .select({ userId: userRoles.userId, id: roles.id, name: roles.name })
        .from(userRoles)
        .innerJoin(roles, eq(userRoles.roleId, roles.id))
        .where(
          inArray(
            userRoles.userId,
            rows.map((row) => row.id),
          ),
        )
    : [];

  const platformRoles = new Map<number, { id: number; name: string }[]>();
  for (const row of roleRows) {
    const list = platformRoles.get(row.userId) ?? [];
    list.push({ id: row.id, name: row.name });
    platformRoles.set(row.userId, list);
  }

  return {
    studio,
    users: rows.map((row) => {
      const held = platformRoles.get(row.id) ?? [];
      const isSystemAdmin = held.some((r) => r.name === "SYSTEM_ADMIN");
      const role = held.find((r) => r.name !== "SYSTEM_ADMIN") ?? null;
      return {
        id: row.id,
        name: row.name,
        email: row.email,
        status: row.status,
        access: (row.access ?? null) as StudioAccess | null,
        isSystemAdmin,
        role,
      };
    }),
  };
}

/**
 * Sets a user's studio access. Assigning OWNER keeps the studio's sole-Owner
 * rule: any previous Owner is demoted to ADMIN. System Admins stay
 * platform-only and cannot be given studio access here.
 */
export async function setUserStudioAccess(
  userId: number,
  access: StudioAccess,
) {
  const studio = await primaryStudio();

  const targets = await db
    .select({ id: users.id, status: users.status, name: users.name })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!targets[0]) {
    throw new PlatformServiceError("User not found.", 404);
  }

  const adminRows = await db
    .select({ id: userRoles.userId })
    .from(userRoles)
    .innerJoin(roles, eq(userRoles.roleId, roles.id))
    .where(and(eq(userRoles.userId, userId), eq(roles.name, "SYSTEM_ADMIN")))
    .limit(1);
  if (adminRows[0]) {
    throw new PlatformServiceError(
      "System Admin is platform-only and cannot be given studio access.",
      400,
    );
  }

  const roleNames = ["ADMIN", "MANAGER"] as const;
  const roleRows = await db
    .select({ id: roles.id, name: roles.name })
    .from(roles)
    .where(inArray(roles.name, [...roleNames]));
  const adminRole = roleRows.find((r) => r.name === "ADMIN");
  const managerRole = roleRows.find((r) => r.name === "MANAGER");
  if (!adminRole || !managerRole) {
    throw new PlatformServiceError(
      "Platform roles ADMIN/MANAGER not found. Run the RBAC seed.",
      500,
    );
  }

  await db.transaction(async (tx) => {
    // Default role follows access; a custom role is kept unless the user
    // becomes Owner (Owner always has full access).
    const syncRole = async (
      id: number,
      nextAccess: StudioAccess,
      keepCustom: boolean,
    ) => {
      if (keepCustom) {
        const held = await tx
          .select({ name: roles.name, isSystemRole: roles.isSystemRole })
          .from(userRoles)
          .innerJoin(roles, eq(userRoles.roleId, roles.id))
          .where(eq(userRoles.userId, id));
        if (held.some((r) => !r.isSystemRole)) return;
      }
      const wanted = platformRoleFor(nextAccess) === "ADMIN" ? adminRole : managerRole;
      await tx.delete(userRoles).where(eq(userRoles.userId, id));
      await tx.insert(userRoles).values({ userId: id, roleId: wanted.id });
    };

    const currentAccessRows = await tx
      .select({ access: studioMembers.access })
      .from(studioMembers)
      .where(
        and(
          eq(studioMembers.studioId, studio.id),
          eq(studioMembers.userId, userId),
        ),
      )
      .limit(1);
    const previousAccess = currentAccessRows[0]?.access ?? null;
    const demoted: number[] = [];

    if (access === "OWNER") {
      const previousOwners = await tx
        .select({ userId: studioMembers.userId })
        .from(studioMembers)
        .where(
          and(
            eq(studioMembers.studioId, studio.id),
            eq(studioMembers.access, "OWNER"),
            ne(studioMembers.userId, userId),
          ),
        );
      for (const previous of previousOwners) {
        await tx
          .update(studioMembers)
          .set({ access: "ADMIN" })
          .where(
            and(
              eq(studioMembers.studioId, studio.id),
              eq(studioMembers.userId, previous.userId),
            ),
          );
        await syncRole(previous.userId, "ADMIN", false);
        demoted.push(previous.userId);
      }
    } else {
      const current = await tx
        .select({ access: studioMembers.access })
        .from(studioMembers)
        .where(
          and(
            eq(studioMembers.studioId, studio.id),
            eq(studioMembers.userId, userId),
          ),
        )
        .limit(1);
      if (current[0]?.access === "OWNER") {
        throw new PlatformServiceError(
          "Assign Owner to another user first; a studio must keep an Owner.",
          400,
        );
      }
    }

    const existing = await tx
      .select({ id: studioMembers.id })
      .from(studioMembers)
      .where(
        and(
          eq(studioMembers.studioId, studio.id),
          eq(studioMembers.userId, userId),
        ),
      )
      .limit(1);

    if (existing[0]) {
      await tx
        .update(studioMembers)
        .set({ access })
        .where(eq(studioMembers.id, existing[0].id));
    } else {
      await tx
        .insert(studioMembers)
        .values({ studioId: studio.id, userId, access });
    }

    await syncRole(userId, access, access !== "OWNER");

    const target = targets[0];
    await recordAudit(tx, {
      studioId: studio.id,
      action: "user.access_changed",
      module: "users",
      entityType: "user",
      entityId: userId,
      entityLabel: target?.name ?? null,
      summary: `Set ${target?.name ?? "user"}'s studio access to ${access}`,
      changes: { access: { from: previousAccess, to: access } },
      metadata: { demotedOwners: demoted },
    });
  });

  return { userId, access };
}
