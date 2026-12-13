import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import app from "./app.js";
import { db } from "./db/database.js";
import { clients } from "./db/schema/clients.js";
import { packages } from "./db/schema/packages.js";
import { paymentPlanTemplates } from "./db/schema/payment_plans.js";
import { pricingSavedCalcs } from "./db/schema/pricing.js";
import { quotationLineItems, quotations } from "./db/schema/quotations.js";
import { studios } from "./db/schema/studios.js";
import { studioOwnerCredentials } from "./test-support/studio-owner.js";

/**
 * Pricing (saved calculations, OPEX, targets) and the Settings packages / payment plans it
 * links to. OPEX and targets are one row per studio, so only rejected writes are sent for them.
 * Cleans up everything it creates.
 */
const { email, password } = studioOwnerCredentials();
const stamp = Date.now();
const calcIds: number[] = [];
const packageIds: number[] = [];
const planIds: number[] = [];
const clientIds: number[] = [];
let otherStudioId: number | null = null;
let auth: { Authorization: string };

async function newPackage(price = "1500.00") {
  const res = await request(app)
    .post("/api/settings/packages")
    .set(auth)
    .send({ name: `Pricing rules ${stamp} pkg ${packageIds.length}`, price });
  expect(res.status).toBe(201);
  const id = res.body.data.package.id as number;
  packageIds.push(id);
  return id;
}

async function newCalc(body: Record<string, unknown> = {}) {
  const res = await request(app)
    .post("/api/pricing/calcs")
    .set(auth)
    .send({
      name: `Pricing rules ${stamp} calc ${calcIds.length}`,
      sellPrice: 2000,
      directCost: 0,
      ...body,
    });
  if (res.status === 201) calcIds.push(res.body.data.calc.id as number);
  return res;
}

beforeAll(async () => {
  const login = await request(app).post("/api/auth/login").send({ email, password });
  expect(login.status).toBe(200);
  auth = { Authorization: `Bearer ${login.body.data.accessToken as string}` };
  const [studio] = await db
    .insert(studios)
    .values({ name: `Pricing rules other ${stamp}`, workingDays: [1, 2, 3, 4, 5] })
    .$returningId();
  otherStudioId = studio!.id;
});

afterAll(async () => {
  if (calcIds.length) await db.delete(pricingSavedCalcs).where(inArray(pricingSavedCalcs.id, calcIds));
  if (clientIds.length) {
    await db.delete(quotations).where(inArray(quotations.clientId, clientIds));
    await db.delete(clients).where(inArray(clients.id, clientIds));
  }
  if (packageIds.length) await db.delete(packages).where(inArray(packages.id, packageIds));
  if (planIds.length) {
    await db.delete(paymentPlanTemplates).where(inArray(paymentPlanTemplates.id, planIds));
  }
  if (otherStudioId) await db.delete(studios).where(eq(studios.id, otherStudioId));
});

describe("pricing access", () => {
  it("needs a signed-in user", async () => {
    expect((await request(app).get("/api/pricing")).status).toBe(401);
    expect((await request(app).post("/api/pricing/calcs").send({})).status).toBe(401);
  });
});

describe("saved calculations", () => {
  it("rejects negative or oversized money", async () => {
    expect((await newCalc({ sellPrice: -1 })).status).toBe(400);
    expect((await newCalc({ sellPrice: "12345678901.00" })).status).toBe(400);
    expect((await newCalc({ sellPrice: 1e11 })).status).toBe(400);
    expect(
      (await newCalc({ directCosts: [{ id: "a", name: "Crew", amount: -50 }] })).status,
    ).toBe(400);
  });

  it("stores the direct-cost total as the sum of its lines", async () => {
    const res = await newCalc({
      directCost: 1,
      directCosts: [
        { id: "a", name: "Second shooter", amount: 400.1 },
        { id: "b", name: "Album", amount: 250.2 },
      ],
    });
    expect(res.status).toBe(201);
    expect(res.body.data.calc.directCost).toBe("650.30");

    const id = res.body.data.calc.id as number;
    const patched = await request(app)
      .patch(`/api/pricing/calcs/${id}`)
      .set(auth)
      .send({ directCosts: [{ id: "a", name: "Second shooter", amount: 500 }] });
    expect(patched.status).toBe(200);
    expect(patched.body.data.calc.directCost).toBe("500.00");
  });

  it("only links to a package of the same studio", async () => {
    const [foreign] = await db
      .insert(packages)
      .values({ studioId: otherStudioId!, name: `Pricing rules ${stamp} foreign` })
      .$returningId();

    expect((await newCalc({ packageId: foreign!.id })).status).toBe(400);

    const ownPackage = await newPackage();
    const linked = await newCalc({ packageId: ownPackage });
    expect(linked.status).toBe(201);
    const id = linked.body.data.calc.id as number;

    const swap = await request(app)
      .patch(`/api/pricing/calcs/${id}`)
      .set(auth)
      .send({ packageId: foreign!.id });
    expect(swap.status).toBe(400);
  });

  it("keeps a calculation editable after its linked package is deleted", async () => {
    const pkg = await newPackage();
    const linked = await newCalc({ packageId: pkg });
    expect(linked.status).toBe(201);
    const id = linked.body.data.calc.id as number;

    expect((await request(app).delete(`/api/settings/packages/${pkg}`).set(auth)).status).toBe(200);

    const edit = await request(app)
      .patch(`/api/pricing/calcs/${id}`)
      .set(auth)
      .send({ name: `Pricing rules ${stamp} renamed`, packageId: pkg });
    expect(edit.status).toBe(200);
    expect(edit.body.data.calc.packageId).toBe(pkg);

    // Duplicate (the Pricing page re-posts the same link).
    const copy = await newCalc({ packageId: pkg });
    expect(copy.status).toBe(201);
  });

  it("cannot read, edit or delete another studio's calculation", async () => {
    expect(otherStudioId).not.toBeNull();
    const [row] = await db
      .insert(pricingSavedCalcs)
      .values({ studioId: otherStudioId!, name: `Pricing rules ${stamp} foreign calc` })
      .$returningId();
    calcIds.push(row!.id);

    expect((await request(app).get(`/api/pricing/calcs/${row!.id}`).set(auth)).status).toBe(404);
    expect(
      (await request(app).patch(`/api/pricing/calcs/${row!.id}`).set(auth).send({ name: "x" }))
        .status,
    ).toBe(404);
    expect((await request(app).delete(`/api/pricing/calcs/${row!.id}`).set(auth)).status).toBe(404);

    const hub = await request(app).get("/api/pricing").set(auth);
    expect(hub.status).toBe(200);
    const ids = (hub.body.data.savedCalcs as { id: number }[]).map((c) => c.id);
    expect(ids).not.toContain(row!.id);
  });
});

describe("operating costs and targets", () => {
  it("rejects negative salaries and cost lines", async () => {
    const badSalary = await request(app)
      .put("/api/pricing/opex")
      .set(auth)
      .send({
        payload: {
          staff: [{ id: "s1", title: "Owner", salary: -100, epf: false, socso: false, eis: false }],
          linesByCategory: {},
        },
      });
    expect(badSalary.status).toBe(400);

    const badLine = await request(app)
      .put("/api/pricing/opex")
      .set(auth)
      .send({
        payload: { staff: [], linesByCategory: { rent: [{ id: "r", name: "Rent", amount: -1 }] } },
      });
    expect(badLine.status).toBe(400);

    const notAnObject = await request(app)
      .put("/api/pricing/opex")
      .set(auth)
      .send({ payload: { staff: "lots" } });
    expect(notAnObject.status).toBe(400);
  });

  it("rejects negative or oversized targets", async () => {
    const send = (body: Record<string, unknown>) =>
      request(app)
        .put("/api/pricing/targets")
        .set(auth)
        .send({ jobsPerMonth: 4, avgPrice: 3000, profitGoal: 2000, ...body });
    expect((await send({ jobsPerMonth: -1 })).status).toBe(400);
    expect((await send({ avgPrice: -5 })).status).toBe(400);
    expect((await send({ profitGoal: "99999999999.00" })).status).toBe(400);
  });
});

describe("packages", () => {
  it("rejects negative or oversized prices", async () => {
    const send = (price: unknown) =>
      request(app)
        .post("/api/settings/packages")
        .set(auth)
        .send({ name: `Pricing rules ${stamp} bad`, price });
    expect((await send(-10)).status).toBe(400);
    expect((await send("12345678901")).status).toBe(400);
  });

  it("can be deleted while a quotation line still points at it", async () => {
    const pkg = await newPackage("2500.00");
    const client = await request(app)
      .post("/api/clients")
      .set(auth)
      .send({ name: `Pricing rules ${stamp} client` });
    expect(client.status).toBe(201);
    clientIds.push(client.body.data.client.id as number);

    const quote = await request(app)
      .post("/api/quotations")
      .set(auth)
      .send({
        clientId: client.body.data.client.id,
        lineItems: [{ packageId: pkg, name: "Premium Wedding", quantity: "1", unitPrice: "2500.00" }],
      });
    expect(quote.status).toBe(201);
    const quoteId = quote.body.data.quotation.id as number;

    expect((await request(app).delete(`/api/settings/packages/${pkg}`).set(auth)).status).toBe(200);

    // The quote keeps its own copy of the line: name, price and the package link.
    const lines = await db
      .select()
      .from(quotationLineItems)
      .where(eq(quotationLineItems.quotationId, quoteId));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ packageId: pkg, name: "Premium Wedding", unitPrice: "2500.00" });
    expect((await request(app).get(`/api/quotations/${quoteId}`).set(auth)).status).toBe(200);
  });

  it("cannot be read or deleted across studios", async () => {
    expect(otherStudioId).not.toBeNull();
    const [foreign] = await db
      .insert(packages)
      .values({ studioId: otherStudioId!, name: `Pricing rules ${stamp} foreign 2` })
      .$returningId();
    expect((await request(app).get(`/api/settings/packages/${foreign!.id}`).set(auth)).status).toBe(404);
    expect((await request(app).delete(`/api/settings/packages/${foreign!.id}`).set(auth)).status).toBe(404);
  });
});

describe("payment plans", () => {
  const milestone = (type: string, value: unknown) => ({
    label: `${type} ${String(value)}`,
    type,
    value,
  });
  const create = (milestones: unknown[]) =>
    request(app)
      .post("/api/settings/payment-plans")
      .set(auth)
      .send({ name: `Pricing rules ${stamp} plan`, milestones });

  it("rejects percentages over 100 and percent-of-total plans over 100%", async () => {
    expect((await create([milestone("PCT_TOTAL", 101)])).status).toBe(400);
    expect((await create([milestone("PCT_REMAINING", 150)])).status).toBe(400);
    expect(
      (await create([milestone("PCT_TOTAL", 60), milestone("PCT_TOTAL", 50)])).status,
    ).toBe(400);
    expect((await create([milestone("FIXED", -300)])).status).toBe(400);
  });

  it("accepts a plan that adds up, and keeps the due rule", async () => {
    const res = await create([
      milestone("FIXED", 300),
      { ...milestone("PCT_TOTAL", 50), dueN: 2, dueUnit: "WEEKS", dueAnchor: "BEFORE_SHOOT" },
      { ...milestone("PCT_REMAINING", 100), dueN: 1, dueUnit: "MONTHS", dueAnchor: "AFTER_SHOOT" },
    ]);
    expect(res.status).toBe(201);
    const plan = res.body.data.plan;
    planIds.push(plan.id as number);
    expect(plan.milestones).toHaveLength(3);
    expect(plan.milestones[1]).toMatchObject({ dueN: 2, dueUnit: "WEEKS", dueAnchor: "BEFORE_SHOOT" });

    const update = await request(app)
      .patch(`/api/settings/payment-plans/${plan.id}`)
      .set(auth)
      .send({ milestones: [milestone("PCT_TOTAL", 70), milestone("PCT_TOTAL", 40)] });
    expect(update.status).toBe(400);
  });

  it("cannot read or delete another studio's plan", async () => {
    expect(otherStudioId).not.toBeNull();
    const [foreign] = await db
      .insert(paymentPlanTemplates)
      .values({ studioId: otherStudioId!, name: `Pricing rules ${stamp} foreign plan` })
      .$returningId();
    expect(
      (await request(app).get(`/api/settings/payment-plans/${foreign!.id}`).set(auth)).status,
    ).toBe(404);
    expect(
      (await request(app).delete(`/api/settings/payment-plans/${foreign!.id}`).set(auth)).status,
    ).toBe(404);
  });
});
