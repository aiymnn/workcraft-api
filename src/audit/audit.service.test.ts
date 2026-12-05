import { describe, expect, it } from "vitest";
import { diffChanges, redact } from "./audit.service.js";

describe("redact", () => {
  it("hides secret-looking keys at any depth", () => {
    expect(
      redact({
        name: "Adam",
        password: "x",
        nested: { apiKey: "k", totpSecret: "s", portalToken: "t", ok: 1 },
      }),
    ).toEqual({
      name: "Adam",
      password: "[redacted]",
      nested: {
        apiKey: "[redacted]",
        totpSecret: "[redacted]",
        portalToken: "[redacted]",
        ok: 1,
      },
    });
  });
});

describe("diffChanges", () => {
  it("returns only allowlisted fields that changed", () => {
    expect(
      diffChanges(
        { name: "A", phone: "1", notes: "x" },
        { name: "B", phone: "1", notes: "y" },
        ["name", "phone"],
      ),
    ).toEqual({ name: { from: "A", to: "B" } });
  });

  it("returns null when nothing changed and never diffs secrets", () => {
    expect(diffChanges({ name: "A" }, { name: "A" }, ["name"])).toBeNull();
    expect(
      diffChanges({ passwordHash: "a" }, { passwordHash: "b" }, ["passwordHash"]),
    ).toBeNull();
  });

  it("serialises dates", () => {
    const changes = diffChanges(
      { at: new Date("2026-01-01T00:00:00Z") },
      { at: new Date("2026-01-02T00:00:00Z") },
      ["at"],
    );
    expect(changes).toEqual({
      at: { from: "2026-01-01T00:00:00.000Z", to: "2026-01-02T00:00:00.000Z" },
    });
  });
});
