import { describe, expect, it } from "vitest";
import { validatePermissionSet } from "./page-access.js";

describe("validatePermissionSet", () => {
  it("accepts view-only and view plus actions", () => {
    expect(validatePermissionSet(["money.view"])).toBeNull();
    expect(
      validatePermissionSet(["jobs.view", "jobs.create", "jobs.update"]),
    ).toBeNull();
  });

  it("rejects an empty selection", () => {
    expect(validatePermissionSet([])).toMatch(/at least one/i);
  });

  it("requires view before other actions on a page", () => {
    expect(validatePermissionSet(["jobs.create"])).toMatch(/Jobs.*View/);
  });

  it("never allows platform-only permissions", () => {
    for (const name of ["users.delete", "roles.update", "system.manage"]) {
      expect(validatePermissionSet(["clients.view", name])).toMatch(
        /cannot be granted/,
      );
    }
  });
});
