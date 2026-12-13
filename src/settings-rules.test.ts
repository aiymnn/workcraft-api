import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import app from "./app.js";
import { db } from "./db/database.js";
import { clients } from "./db/schema/clients.js";
import { optionItems } from "./db/schema/option_lists.js";
import { quotations } from "./db/schema/quotations.js";
import { studios } from "./db/schema/studios.js";
import { studioOwnerCredentials } from "./test-support/studio-owner.js";

/**
 * Settings rules: logo upload safety, numbering, option lists and the public
 * studio endpoint. Puts the studio's logo back and removes what it creates.
 */
const { email, password } = studioOwnerCredentials();
const stamp = Date.now();
const logosDir = path.join(process.cwd(), "uploads", "logos");

let auth: { Authorization: string };
let studioId: number;
let originalLogoUrl: string | null = null;
let originalLogoBytes: Buffer | null = null;
let clientId: number | null = null;
const optionItemIds: number[] = [];

// Smallest valid PNG: 1x1 transparent pixel.
const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

function logoFilePath(logoUrl: string) {
  return path.join(process.cwd(), logoUrl.replace(/^\//, ""));
}

beforeAll(async () => {
  const login = await request(app)
    .post("/api/auth/login")
    .send({ email, password });
  expect(login.status).toBe(200);
  auth = { Authorization: `Bearer ${login.body.data.accessToken as string}` };

  const studio = await request(app).get("/api/settings/studio").set(auth);
  expect(studio.status).toBe(200);
  studioId = studio.body.data.studio.id;
  originalLogoUrl = studio.body.data.studio.logoUrl;
  if (originalLogoUrl?.startsWith("/uploads/logos/")) {
    const file = logoFilePath(originalLogoUrl);
    if (fs.existsSync(file)) originalLogoBytes = fs.readFileSync(file);
  }
});

afterAll(async () => {
  // Put the studio's own logo back exactly as it was.
  const current = await db
    .select({ logoUrl: studios.logoUrl })
    .from(studios)
    .where(eq(studios.id, studioId));
  const now = current[0]?.logoUrl;
  if (now && now !== originalLogoUrl && now.startsWith("/uploads/logos/")) {
    fs.rmSync(logoFilePath(now), { force: true });
  }
  if (originalLogoUrl && originalLogoBytes) {
    fs.mkdirSync(logosDir, { recursive: true });
    fs.writeFileSync(logoFilePath(originalLogoUrl), originalLogoBytes);
  }
  await db
    .update(studios)
    .set({ logoUrl: originalLogoUrl })
    .where(eq(studios.id, studioId));

  if (optionItemIds.length > 0) {
    await db.delete(optionItems).where(inArray(optionItems.id, optionItemIds));
  }
  if (clientId) {
    await db.delete(quotations).where(eq(quotations.clientId, clientId));
    await db.delete(clients).where(eq(clients.id, clientId));
  }
});

describe("studio logo", () => {
  it("refuses an HTML file sent as image/png", async () => {
    const res = await request(app)
      .post("/api/settings/studio/logo")
      .set(auth)
      .attach("logo", Buffer.from("<html><script>alert(1)</script></html>"), {
        filename: "logo.html",
        contentType: "image/png",
      });
    expect(res.status).toBe(400);
  });

  it("refuses SVG, which can carry script", async () => {
    const res = await request(app)
      .post("/api/settings/studio/logo")
      .set(auth)
      .attach(
        "logo",
        Buffer.from(
          '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
        ),
        { filename: "logo.svg", contentType: "image/svg+xml" },
      );
    expect(res.status).toBe(400);
  });

  it("answers 400, not 500, for a file over 2MB", async () => {
    const big = Buffer.concat([PNG_1PX, Buffer.alloc(2 * 1024 * 1024 + 1)]);
    const res = await request(app)
      .post("/api/settings/studio/logo")
      .set(auth)
      .attach("logo", big, { filename: "big.png", contentType: "image/png" });
    expect(res.status).toBe(400);
  });

  it("stores a real PNG under a server-chosen name, whatever the filename", async () => {
    const res = await request(app)
      .post("/api/settings/studio/logo")
      .set(auth)
      .attach("logo", PNG_1PX, {
        filename: "../../evil.html",
        contentType: "text/html",
      });
    expect(res.status).toBe(200);
    const logoUrl = res.body.data.studio.logoUrl as string;
    expect(logoUrl).toMatch(/^\/uploads\/logos\/\d+-\d+\.png$/);
    expect(fs.existsSync(logoFilePath(logoUrl))).toBe(true);

    const served = await request(app).get(logoUrl);
    expect(served.status).toBe(200);
    expect(served.headers["content-type"]).toBe("image/png");
    expect(served.headers["x-content-type-options"]).toBe("nosniff");

    // Replacing removes the old file; clearing removes the new one.
    const replaced = await request(app)
      .post("/api/settings/studio/logo")
      .set(auth)
      .attach("logo", PNG_1PX, { filename: "logo.png", contentType: "image/png" });
    expect(replaced.status).toBe(200);
    const nextUrl = replaced.body.data.studio.logoUrl as string;
    expect(fs.existsSync(logoFilePath(logoUrl))).toBe(false);

    const cleared = await request(app)
      .delete("/api/settings/studio/logo")
      .set(auth);
    expect(cleared.status).toBe(200);
    expect(cleared.body.data.studio.logoUrl).toBeNull();
    expect(fs.existsSync(logoFilePath(nextUrl))).toBe(false);
  });

  it("cannot be pointed at another file through PATCH /studio", async () => {
    const res = await request(app)
      .patch("/api/settings/studio")
      .set(auth)
      .send({ logoUrl: "/uploads/logos/../../package.json" });
    // logoUrl is not a PATCH field: with nothing else to change it is refused.
    expect(res.status).toBe(400);
    const row = await db
      .select({ logoUrl: studios.logoUrl })
      .from(studios)
      .where(eq(studios.id, studioId));
    expect(row[0]?.logoUrl ?? "").not.toContain("package.json");
  });
});

describe("document numbering", () => {
  it("refuses a quotation start number that is already used", async () => {
    const client = await request(app)
      .post("/api/clients")
      .set(auth)
      .send({ name: `Settings rules ${stamp}` });
    expect(client.status).toBe(201);
    clientId = client.body.data.client.id;

    const quote = await request(app)
      .post("/api/quotations")
      .set(auth)
      .send({
        clientId,
        lineItems: [{ name: "Coverage", quantity: 1, unitPrice: 100 }],
      });
    expect(quote.status).toBe(201);
    const number = quote.body.data.quotation.number as string;
    const seq = Number(number.split("-").pop());

    const reuse = await request(app)
      .patch("/api/settings/studio")
      .set(auth)
      .send({ quoteNextNumber: seq });
    expect(reuse.status).toBe(409);
    expect(reuse.body.message).toContain(number);

    // Saving the dialog without changing the number still works.
    const studio = await request(app).get("/api/settings/studio").set(auth);
    const same = await request(app)
      .patch("/api/settings/studio")
      .set(auth)
      .send({
        quoteNextNumber: studio.body.data.studio.quoteNextNumber,
        invoiceNextNumber: studio.body.data.studio.invoiceNextNumber,
      });
    expect(same.status).toBe(200);
  });

  it("rejects numbers too large for the counter", async () => {
    const res = await request(app)
      .patch("/api/settings/studio")
      .set(auth)
      .send({ invoiceNextNumber: 3_000_000_000 });
    expect(res.status).toBe(400);
  });
});

describe("option lists", () => {
  it("refuses renaming an item to a label already in the list", async () => {
    const first = await request(app)
      .post("/api/settings/options/CEREMONY_TYPE/items")
      .set(auth)
      .send({ label: `Rules A ${stamp}` });
    expect(first.status).toBe(201);
    optionItemIds.push(first.body.data.itemId);

    const second = await request(app)
      .post("/api/settings/options/CEREMONY_TYPE/items")
      .set(auth)
      .send({ label: `Rules B ${stamp}` });
    expect(second.status).toBe(201);
    optionItemIds.push(second.body.data.itemId);

    const clash = await request(app)
      .patch(`/api/settings/options/items/${second.body.data.itemId}`)
      .set(auth)
      .send({ label: `rules a ${stamp}` });
    expect(clash.status).toBe(409);

    const rename = await request(app)
      .patch(`/api/settings/options/items/${second.body.data.itemId}`)
      .set(auth)
      .send({ label: `Rules C ${stamp}` });
    expect(rename.status).toBe(200);
  });

  it("rejects an unknown list key", async () => {
    const res = await request(app)
      .get("/api/settings/options/NOT_A_LIST")
      .set(auth);
    expect(res.status).toBe(400);
  });

  it("needs a signed-in user", async () => {
    const res = await request(app).get("/api/settings/options");
    expect(res.status).toBe(401);
  });
});

describe("public studio endpoint", () => {
  it("returns only the name and phone", async () => {
    const res = await request(app).get("/api/public/studio");
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.data).sort()).toEqual(["name", "phone"]);
  });
});
