/**
 * Pages a custom role can grant, and the permission behind each action.
 * Dashboard and Account are open to every signed-in studio member.
 * Platform-only permissions (users.*, roles.*, permissions.*, system.manage)
 * are deliberately absent: a custom role can never grant them.
 */
export type PageAction = "view" | "create" | "update" | "delete" | "manage";

export interface PageDefinition {
  key: string;
  label: string;
  actions: Partial<Record<PageAction, string>>;
  /** Actions that let the holder change other people's access or settings. */
  sensitive?: PageAction[];
}

export const PAGE_DEFINITIONS: PageDefinition[] = [
  {
    key: "quotations",
    label: "Quotations",
    actions: {
      view: "quotations.view",
      create: "quotations.create",
      update: "quotations.update",
      delete: "quotations.delete",
    },
  },
  {
    key: "jobs",
    label: "Jobs",
    actions: {
      view: "jobs.view",
      create: "jobs.create",
      update: "jobs.update",
      delete: "jobs.delete",
    },
  },
  { key: "calendar", label: "Calendar", actions: { view: "calendar.view" } },
  {
    key: "clients",
    label: "Clients",
    actions: {
      view: "clients.view",
      create: "clients.create",
      update: "clients.update",
      delete: "clients.delete",
    },
  },
  {
    key: "money",
    label: "Money",
    actions: {
      view: "money.view",
      create: "money.create",
      update: "money.update",
      delete: "money.delete",
    },
  },
  {
    key: "pricing",
    label: "Pricing",
    actions: { view: "pricing.view", manage: "pricing.manage" },
  },
  {
    key: "equipment",
    label: "Equipment",
    actions: {
      view: "equipment.view",
      create: "equipment.create",
      update: "equipment.update",
      delete: "equipment.delete",
    },
  },
  {
    key: "team",
    label: "Team",
    actions: { view: "team.view", manage: "team.manage" },
    sensitive: ["manage"],
  },
  {
    key: "audit",
    label: "Audit trail",
    actions: { view: "audit.view" },
  },
  {
    key: "settings",
    label: "Settings",
    actions: { view: "settings.view", manage: "settings.manage" },
    sensitive: ["manage"],
  },
];

/** Every permission a custom role may hold. */
export const ASSIGNABLE_PERMISSIONS: ReadonlySet<string> = new Set(
  PAGE_DEFINITIONS.flatMap((page) =>
    Object.values(page.actions).filter((name): name is string => Boolean(name)),
  ),
);

/**
 * Returns an error message when a permission set is not allowed, else null.
 * Rules: only assignable permissions; at least one; any action on a page
 * requires that page's view permission.
 */
export function validatePermissionSet(names: string[]): string | null {
  if (names.length === 0) {
    return "Select at least one permission.";
  }
  const selected = new Set(names);
  for (const name of selected) {
    if (!ASSIGNABLE_PERMISSIONS.has(name)) {
      return `Permission "${name}" cannot be granted to a custom role.`;
    }
  }
  for (const page of PAGE_DEFINITIONS) {
    const view = page.actions.view;
    const others = Object.values(page.actions).filter(
      (name): name is string => Boolean(name) && name !== view,
    );
    if (view && others.some((name) => selected.has(name)) && !selected.has(view)) {
      return `${page.label}: allow View before granting other actions.`;
    }
  }
  return null;
}
