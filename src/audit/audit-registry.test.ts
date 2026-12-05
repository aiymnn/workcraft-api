import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AUDIT_REGISTRY } from "./audit-registry.js";

const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** "METHOD /api/full/path" for every write route mounted in app.ts. */
function discoverWriteRoutes(): string[] {
  const app = readFileSync(path.join(srcDir, "app.ts"), "utf8");
  const imports = new Map<string, string>();
  for (const m of app.matchAll(/import (\w+) from "\.\/routes\/([\w-]+)\.routes\.js"/g)) {
    imports.set(m[1] as string, m[2] as string);
  }
  const mounts = new Map<string, string>();
  for (const m of app.matchAll(/app\.use\("([^"]+)",\s*(\w+)\)/g)) {
    const file = imports.get(m[2] as string);
    if (file) mounts.set(file, m[1] as string);
  }

  const routes: string[] = [];
  const routesDir = path.join(srcDir, "routes");
  for (const file of readdirSync(routesDir)) {
    if (!file.endsWith(".routes.ts")) continue;
    const name = file.replace(".routes.ts", "");
    const source = readFileSync(path.join(routesDir, file), "utf8");
    const writes = [
      ...source.matchAll(/router\.(post|patch|put|delete)\(\s*['"]([^'"]+)['"]/g),
    ];
    if (writes.length === 0) continue;
    const mount = mounts.get(name);
    expect(mount, `${file} has write routes but is not mounted in app.ts`).toBeTruthy();
    for (const m of writes) {
      const routePath = m[2] === "/" ? "" : (m[2] as string);
      routes.push(`${(m[1] as string).toUpperCase()} ${mount}${routePath}`);
    }
  }
  return routes;
}

describe("audit registry", () => {
  const routes = discoverWriteRoutes();

  it("finds the write routes", () => {
    expect(routes.length).toBeGreaterThan(50);
  });

  it("lists every write route", () => {
    const missing = routes.filter((route) => !(route in AUDIT_REGISTRY));
    expect(missing, "Add these to src/audit/audit-registry.ts").toEqual([]);
  });

  it("has no entries for routes that no longer exist", () => {
    const stale = Object.keys(AUDIT_REGISTRY).filter((key) => !routes.includes(key));
    expect(stale, "Remove these from src/audit/audit-registry.ts").toEqual([]);
  });

  it("gives every audited route a dotted event name", () => {
    for (const [route, entry] of Object.entries(AUDIT_REGISTRY)) {
      if (entry.status === "audited") {
        expect(entry.action, route).toMatch(/^[a-z_]+\.[a-z_]+$/);
      }
      if (entry.status === "exempt") {
        expect(entry.reason.length, route).toBeGreaterThan(10);
      }
    }
  });
});
