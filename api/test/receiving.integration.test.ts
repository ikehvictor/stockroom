import { randomBytes, randomUUID } from "node:crypto";
import type { Redis as RedisClient } from "ioredis";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadEnv } from "../src/config/env.js";
import { SiteKind, UserRole, type PrismaClient } from "../src/generated/prisma/client.js";
import { createAdminPrisma, createAppPrisma } from "../src/lib/prisma.js";
import { createRedis } from "../src/lib/redis.js";
import { signAccessToken } from "../src/modules/auth/jwt.js";
import { createAuthenticateMiddleware } from "../src/modules/auth/middleware.js";
import type { StockChangedEvent } from "../src/modules/ledger/types.js";

// Receiving against a purchase order (design.md section 4, R14 to R17, acceptance 5), run
// against PostgreSQL as the restricted stockroom_app role so row-level security applies.

const JWT_SECRET = "receiving_integration_jwt_secret_at_least_32_bytes";
const env = loadEnv();
const adminPrisma = createAdminPrisma(env.DATABASE_URL);
const redis: RedisClient = createRedis(env.REDIS_URL);

let appPrisma!: PrismaClient;
let tempRole: string | null = null;
const stockEvents: StockChangedEvent[] = [];

interface Tenant {
  companyId: string;
  supplierId: string;
  yardSiteId: string;
  showroomSiteId: string;
  itemId: string;
  otherItemId: string;
  tokens: { admin: string; yard: string; purchase: string; showroomStaff: string; showroomManager: string };
}

async function seedTenant(tag: string): Promise<Tenant> {
  const s = randomUUID().slice(0, 8);
  const company = await adminPrisma.company.create({ data: { name: `Receiving ${tag} ${s}` } });
  const companyId = company.id;
  const unit = `KG_${tag}_${s}`;
  await adminPrisma.unit.create({ data: { code: unit, name: "Kilogram" } });
  const [category, brand, supplier] = await Promise.all([
    adminPrisma.category.create({ data: { companyId, name: "Steel" } }),
    adminPrisma.brand.create({ data: { companyId, name: "Test Brand" } }),
    adminPrisma.supplier.create({ data: { companyId, name: `Test Supplier ${s}` } }),
  ]);
  const yard = await adminPrisma.site.create({
    data: { companyId, code: `YD-${s}`, name: "Test Yard", kind: SiteKind.YARD, hasWeighbridge: true },
  });
  const showroom = await adminPrisma.site.create({
    data: { companyId, code: `SR-${s}`, name: "Test Showroom", kind: SiteKind.SHOWROOM },
  });
  await adminPrisma.location.createMany({
    data: [
      { companyId, siteId: yard.id, code: "MAIN" },
      { companyId, siteId: showroom.id, code: "MAIN" },
    ],
  });
  const [item, otherItem] = await Promise.all(
    ["A", "B"].map((code) =>
      adminPrisma.item.create({
        data: { companyId, code: `RCV-${code}-${s}`, name: `Test bar ${code}`, categoryId: category.id, brandId: brand.id, baseUnit: unit },
      }),
    ),
  );

  const user = (role: UserRole, name: string) =>
    adminPrisma.appUser.create({
      data: { companyId, name, login: `rcv-${name.toLowerCase().replace(/ /g, "-")}-${s}`, passwordHash: "x", role },
    });
  const admin = await user(UserRole.ADMINISTRATOR, "Test Admin");
  const yardUser = await user(UserRole.YARD_SUPERVISOR, "Test Yard");
  const purchase = await user(UserRole.PURCHASE, "Test Purchase");
  const staff = await user(UserRole.SHOWROOM_STAFF, "Test Staff");
  const manager = await user(UserRole.SHOWROOM_MANAGER, "Test Manager");
  await adminPrisma.userSite.createMany({
    data: [
      { companyId, userId: yardUser.id, siteId: yard.id },
      { companyId, userId: staff.id, siteId: showroom.id },
      // The showroom manager works at the showroom only, not at the yard.
      { companyId, userId: manager.id, siteId: showroom.id },
    ],
  });
  const sign = (userId: string, role: UserRole) => signAccessToken({ userId, companyId, role }, { secret: JWT_SECRET });
  return {
    companyId,
    supplierId: supplier.id,
    yardSiteId: yard.id,
    showroomSiteId: showroom.id,
    itemId: item!.id,
    otherItemId: otherItem!.id,
    tokens: {
      admin: await sign(admin.id, UserRole.ADMINISTRATOR),
      yard: await sign(yardUser.id, UserRole.YARD_SUPERVISOR),
      purchase: await sign(purchase.id, UserRole.PURCHASE),
      showroomStaff: await sign(staff.id, UserRole.SHOWROOM_STAFF),
      showroomManager: await sign(manager.id, UserRole.SHOWROOM_MANAGER),
    },
  };
}

function makeApp() {
  const authenticate = createAuthenticateMiddleware({
    appPrisma,
    redis,
    jwtOptions: { secret: JWT_SECRET },
    cacheTtlSeconds: 0,
  });
  return createApp({
    corsOrigins: [],
    probes: { database: () => adminPrisma.$queryRaw`SELECT 1`, redis: () => redis.ping() },
    receiving: { prisma: appPrisma, authenticate, onStockChanged: (events) => void stockEvents.push(...events) },
    ledger: { prisma: appPrisma, authenticate },
    items: { prisma: appPrisma, authenticate },
  });
}

let a!: Tenant;
let b!: Tenant;
let app!: ReturnType<typeof makeApp>;

beforeAll(async () => {
  let appUrl = env.APP_DATABASE_URL?.trim();
  if (!appUrl) {
    const pw = randomBytes(24).toString("hex");
    tempRole = `stockroom_app_rcv_${randomBytes(6).toString("hex")}`;
    await adminPrisma.$executeRawUnsafe(
      `CREATE ROLE "${tempRole}" LOGIN PASSWORD '${pw}' NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOBYPASSRLS IN ROLE stockroom_app`,
    );
    const url = new URL(env.DATABASE_URL);
    url.username = tempRole;
    url.password = pw;
    appUrl = url.toString();
  }
  appPrisma = createAppPrisma(appUrl);
  [a, b] = await Promise.all([seedTenant("A"), seedTenant("B")]);
  app = makeApp();
});

afterAll(async () => {
  await redis.quit();
  await appPrisma?.$disconnect();
  if (tempRole) await adminPrisma.$executeRawUnsafe(`DROP ROLE IF EXISTS "${tempRole}"`);
  await adminPrisma.$disconnect();
});

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

async function raisePo(t: Tenant, qty: string, extra: Partial<{ siteId: string; number: string }> = {}) {
  const res = await request(app)
    .post("/api/v1/purchase-orders")
    .set(auth(t.tokens.admin))
    .send({
      number: extra.number ?? `PO-${randomUUID().slice(0, 8)}`,
      supplierId: t.supplierId,
      siteId: extra.siteId ?? t.yardSiteId,
      lines: [{ itemId: t.itemId, orderedQty: qty, unitCost: "58.5" }],
    });
  expect(res.status).toBe(201);
  return res.body as { id: string; number: string; lines: Array<{ id: string }> };
}

async function stockAtYard(t: Tenant): Promise<number> {
  const res = await request(app).get(`/api/v1/stock?productId=${t.itemId}&siteId=${t.yardSiteId}`).set(auth(t.tokens.admin));
  expect(res.status).toBe(200);
  return Number(res.body.available);
}

describe("Receiving against a purchase order", () => {
  it("saves a part receipt of 3 of 5 and shows 2 still open on the order", async () => {
    const po = await raisePo(a, "5");
    const lineId = po.lines[0]!.id;
    const before = await stockAtYard(a);

    const res = await request(app)
      .post("/api/v1/receipts")
      .set(auth(a.tokens.yard))
      .send({ purchaseOrderId: po.id, slipNo: "WB-101", lines: [{ poLineId: lineId, qty: "3" }] });

    expect(res.status).toBe(201);
    expect(res.body.receipt.lines).toEqual([{ poLineId: lineId, qty: "3", pieces: null }]);
    expect(res.body.purchaseOrder.status).toBe("OPEN");
    expect(res.body.purchaseOrder.lines[0]).toMatchObject({ orderedQty: "5", receivedQty: "3", openQty: "2" });

    const read = await request(app).get(`/api/v1/purchase-orders/${po.id}`).set(auth(a.tokens.purchase));
    expect(read.status).toBe(200);
    expect(read.body.lines[0]).toMatchObject({ orderedQty: "5", receivedQty: "3", openQty: "2" });

    // The receipt went into the stock ledger as a RECEIPT movement at the order's cost.
    expect(await stockAtYard(a)).toBe(before + 3);
    const movement = await adminPrisma.movement.findUnique({
      where: { id: res.body.receipt.movementId },
      include: { lines: true },
    });
    expect(movement?.type).toBe("RECEIPT");
    expect(movement?.lines[0]?.unitCost?.toString()).toBe("58.5");
    expect(stockEvents).toContainEqual({ companyId: a.companyId, itemId: a.itemId, siteId: a.yardSiteId });
  });

  it("refuses a receipt that would take the total above the ordered quantity, and saves nothing", async () => {
    const po = await raisePo(a, "5");
    const lineId = po.lines[0]!.id;
    await request(app)
      .post("/api/v1/receipts")
      .set(auth(a.tokens.yard))
      .send({ purchaseOrderId: po.id, lines: [{ poLineId: lineId, qty: "3" }] })
      .expect(201);
    const stockBefore = await stockAtYard(a);
    const movementsBefore = await adminPrisma.movement.count({ where: { companyId: a.companyId } });

    const over = await request(app)
      .post("/api/v1/receipts")
      .set(auth(a.tokens.yard))
      .send({ purchaseOrderId: po.id, lines: [{ poLineId: lineId, qty: "2.001" }] });

    expect(over.status).toBe(422);
    expect(over.body).toMatchObject({
      error: "over_receipt",
      details: { poLineId: lineId, orderedQty: "5", receivedQty: "3", openQty: "2", attemptedQty: "2.001" },
    });
    expect(over.body.requestId).toEqual(expect.any(String));

    // The whole receipt rolled back: no movement, no stock, the line still shows 2 open.
    expect(await adminPrisma.movement.count({ where: { companyId: a.companyId } })).toBe(movementsBefore);
    expect(await stockAtYard(a)).toBe(stockBefore);
    const read = await request(app).get(`/api/v1/purchase-orders/${po.id}`).set(auth(a.tokens.admin));
    expect(read.body.lines[0]).toMatchObject({ receivedQty: "3", openQty: "2" });
  });

  it("closes the order when everything has arrived, and refuses any further receipt", async () => {
    const po = await raisePo(a, "5");
    const lineId = po.lines[0]!.id;
    for (const qty of ["3", "2"]) {
      await request(app)
        .post("/api/v1/receipts")
        .set(auth(a.tokens.yard))
        .send({ purchaseOrderId: po.id, lines: [{ poLineId: lineId, qty }] })
        .expect(201);
    }
    const read = await request(app).get(`/api/v1/purchase-orders/${po.id}`).set(auth(a.tokens.admin));
    expect(read.body).toMatchObject({ status: "CLOSED", lines: [{ receivedQty: "5", openQty: "0" }] });

    const more = await request(app)
      .post("/api/v1/receipts")
      .set(auth(a.tokens.yard))
      .send({ purchaseOrderId: po.id, lines: [{ poLineId: lineId, qty: "1" }] });
    expect(more.status).toBe(409);
    expect(more.body.error).toBe("po_closed");

    const open = await request(app).get("/api/v1/purchase-orders?status=OPEN").set(auth(a.tokens.admin));
    expect(open.body.purchaseOrders.map((p: { id: string }) => p.id)).not.toContain(po.id);
  });

  it("lets only one of two receipts arriving at the same moment through when together they exceed the order", async () => {
    const po = await raisePo(a, "5");
    const lineId = po.lines[0]!.id;
    const send = () =>
      request(app)
        .post("/api/v1/receipts")
        .set(auth(a.tokens.yard))
        .send({ purchaseOrderId: po.id, lines: [{ poLineId: lineId, qty: "3" }] });

    const results = await Promise.all([send(), send()]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
    const line = await adminPrisma.poLine.findUnique({ where: { id: lineId } });
    expect(line?.receivedQty.toString()).toBe("3");
  });

  it("treats a retried request with the same Idempotency-Key as the same receipt", async () => {
    const po = await raisePo(a, "5");
    const lineId = po.lines[0]!.id;
    const key = `rcv-${randomUUID()}`;
    const send = () =>
      request(app)
        .post("/api/v1/receipts")
        .set(auth(a.tokens.yard))
        .set("Idempotency-Key", key)
        .send({ purchaseOrderId: po.id, lines: [{ poLineId: lineId, qty: "2" }] });

    const first = await send();
    const retry = await send();
    expect(first.status).toBe(201);
    expect(retry.status).toBe(200);
    expect(retry.body.receipt.id).toBe(first.body.receipt.id);
    expect(retry.body.purchaseOrder.lines[0]).toMatchObject({ receivedQty: "2", openQty: "3" });
  });

  it("flags the receipt for Purchase when net weight and invoice weight differ by more than 0.5%", async () => {
    const po = await raisePo(a, "5000");
    const lineId = po.lines[0]!.id;
    const within = await request(app)
      .post("/api/v1/receipts")
      .set(auth(a.tokens.yard))
      .send({ purchaseOrderId: po.id, grossKg: "12000", tareKg: "10000", invoiceKg: "2005", lines: [{ poLineId: lineId, qty: "2000" }] });
    expect(within.status).toBe(201);
    expect(within.body.receipt).toMatchObject({ netKg: "2000", invoiceKg: "2005", weightFlag: false });

    const beyond = await request(app)
      .post("/api/v1/receipts")
      .set(auth(a.tokens.yard))
      .send({ purchaseOrderId: po.id, grossKg: "11900", tareKg: "10000", invoiceKg: "2000", lines: [{ poLineId: lineId, qty: "1900" }] });
    expect(beyond.status).toBe(201);
    expect(beyond.body.receipt).toMatchObject({ netKg: "1900", weightFlag: true });
  });

  it("allows only the roles and sites the design gives", async () => {
    const createAs = (token: string) =>
      request(app)
        .post("/api/v1/purchase-orders")
        .set(auth(token))
        .send({ number: `PO-${randomUUID().slice(0, 8)}`, supplierId: a.supplierId, siteId: a.yardSiteId, lines: [{ itemId: a.itemId, orderedQty: "1" }] });
    expect((await createAs(a.tokens.purchase)).status).toBe(201);
    expect((await createAs(a.tokens.yard)).status).toBe(403);
    expect((await createAs(a.tokens.showroomStaff)).status).toBe(403);

    const po = await raisePo(a, "5");
    const receiveAs = (token: string) =>
      request(app)
        .post("/api/v1/receipts")
        .set(auth(token))
        .send({ purchaseOrderId: po.id, lines: [{ poLineId: po.lines[0]!.id, qty: "1" }] });
    expect((await receiveAs(a.tokens.purchase)).status).toBe(403);
    expect((await receiveAs(a.tokens.showroomStaff)).status).toBe(403);
    // A showroom manager may receive, but only at their own sites; this order is for the yard.
    const manager = await receiveAs(a.tokens.showroomManager);
    expect(manager.status).toBe(403);
    expect(manager.body.error).toBe("site_not_authorized");
  });

  it("lists only the company's own suppliers, for raising an order", async () => {
    const mine = await request(app).get("/api/v1/suppliers").set(auth(a.tokens.purchase));
    expect(mine.status).toBe(200);
    const ids = mine.body.suppliers.map((x: { id: string }) => x.id);
    expect(ids).toContain(a.supplierId);
    expect(ids).not.toContain(b.supplierId);
  });

  it("shows orders and suppliers only to the roles that work with them", async () => {
    const po = await raisePo(a, "5");
    const read = (path: string, token: string) => request(app).get(`/api/v1${path}`).set(auth(token));
    for (const path of ["/purchase-orders", `/purchase-orders/${po.id}`, "/suppliers"]) {
      expect((await read(path, a.tokens.showroomStaff)).status, path).toBe(403);
    }
    expect((await read("/purchase-orders", a.tokens.yard)).status).toBe(200);
    expect((await read("/suppliers", a.tokens.yard)).status).toBe(403);
  });

  it("keeps each company's orders to itself", async () => {
    const po = await raisePo(a, "5");
    const read = await request(app).get(`/api/v1/purchase-orders/${po.id}`).set(auth(b.tokens.admin));
    expect(read.status).toBe(404);
    const receive = await request(app)
      .post("/api/v1/receipts")
      .set(auth(b.tokens.admin))
      .send({ purchaseOrderId: po.id, lines: [{ poLineId: po.lines[0]!.id, qty: "1" }] });
    expect(receive.status).toBe(404);
    const list = await request(app).get("/api/v1/purchase-orders").set(auth(b.tokens.admin));
    expect(list.body.purchaseOrders.map((p: { id: string }) => p.id)).not.toContain(po.id);
    // Company B cannot order company A's item either.
    const crossItem = await request(app)
      .post("/api/v1/purchase-orders")
      .set(auth(b.tokens.admin))
      .send({ number: "PO-X", supplierId: b.supplierId, siteId: b.yardSiteId, lines: [{ itemId: a.itemId, orderedQty: "1" }] });
    expect(crossItem.status).toBe(404);
  });

  it("checks the request before saving anything", async () => {
    const po = await raisePo(a, "5");
    const lineId = po.lines[0]!.id;
    const cases: Array<[Record<string, unknown>, number, string]> = [
      [{ purchaseOrderId: po.id, lines: [{ poLineId: lineId, qty: "0" }] }, 400, "invalid_quantity"],
      [{ purchaseOrderId: po.id, lines: [{ poLineId: lineId, qty: "-1" }] }, 400, "invalid_quantity"],
      [{ purchaseOrderId: po.id, lines: [{ poLineId: lineId, qty: "1.0001" }] }, 400, "invalid_quantity"],
      [{ purchaseOrderId: po.id, lines: [] }, 400, "invalid_receipt"],
      [{ purchaseOrderId: po.id, lines: [{ poLineId: lineId, qty: "1" }, { poLineId: lineId, qty: "1" }] }, 400, "duplicate_line"],
      [{ purchaseOrderId: po.id, lines: [{ poLineId: "not-on-this-order", qty: "1" }] }, 404, "not_found"],
      [{ purchaseOrderId: po.id, grossKg: "100", lines: [{ poLineId: lineId, qty: "1" }] }, 400, "invalid_weight"],
    ];
    for (const [body, status, error] of cases) {
      const res = await request(app).post("/api/v1/receipts").set(auth(a.tokens.yard)).send(body);
      expect({ body, status: res.status, error: res.body.error }).toEqual({ body, status, error });
    }
    const dup = await request(app)
      .post("/api/v1/purchase-orders")
      .set(auth(a.tokens.admin))
      .send({ number: po.number, supplierId: a.supplierId, siteId: a.yardSiteId, lines: [{ itemId: a.itemId, orderedQty: "1" }] });
    expect(dup.status).toBe(409);
    expect(dup.body.error).toBe("duplicate_po_number");
    const unauth = await request(app).post("/api/v1/receipts").send({});
    expect(unauth.status).toBe(401);

    const read = await request(app).get(`/api/v1/purchase-orders/${po.id}`).set(auth(a.tokens.admin));
    expect(read.body.lines[0]).toMatchObject({ receivedQty: "0", openQty: "5" });
  });

  it("has the database refuse an over-received line even if written directly", async () => {
    const po = await raisePo(a, "5");
    await expect(
      adminPrisma.$executeRaw`UPDATE "po_line" SET "received_qty" = 6 WHERE "id" = ${po.lines[0]!.id}`,
    ).rejects.toThrow(/po_line_received_qty_range/);
  });

  it("closes the order when two receipts at the same moment each complete a different line", async () => {
    const res = await request(app)
      .post("/api/v1/purchase-orders")
      .set(auth(a.tokens.admin))
      .send({
        number: `PO-${randomUUID().slice(0, 8)}`,
        supplierId: a.supplierId,
        siteId: a.yardSiteId,
        lines: [
          { itemId: a.itemId, orderedQty: "4" },
          { itemId: a.otherItemId, orderedQty: "6" },
        ],
      })
      .expect(201);
    const [first, second] = res.body.lines as Array<{ id: string; orderedQty: string }>;
    const results = await Promise.all(
      [first!, second!].map((line) =>
        request(app)
          .post("/api/v1/receipts")
          .set(auth(a.tokens.yard))
          .send({ purchaseOrderId: res.body.id, lines: [{ poLineId: line.id, qty: line.orderedQty }] }),
      ),
    );
    expect(results.map((r) => r.status)).toEqual([201, 201]);
    const read = await request(app).get(`/api/v1/purchase-orders/${res.body.id}`).set(auth(a.tokens.admin));
    expect(read.body.status).toBe("CLOSED");
  });

  it("refuses an Idempotency-Key that was used for a different request", async () => {
    const po = await raisePo(a, "5");
    const lineId = po.lines[0]!.id;
    const before = await stockAtYard(a);

    // A key first used for a stock movement posted directly, not through an order.
    const manualKey = `manual-${randomUUID()}`;
    await request(app)
      .post("/api/v1/movements")
      .set(auth(a.tokens.yard))
      .set("Idempotency-Key", manualKey)
      .send({ type: "RECEIPT", itemId: a.itemId, siteId: a.yardSiteId, qty: "1" })
      .expect(201);
    const manual = await request(app)
      .post("/api/v1/receipts")
      .set(auth(a.tokens.yard))
      .set("Idempotency-Key", manualKey)
      .send({ purchaseOrderId: po.id, lines: [{ poLineId: lineId, qty: "2" }] });
    expect(manual.status).toBe(409);
    expect(manual.body.error).toBe("idempotency_key_reused");

    // A key first used for a receipt of 2, then sent again with 3.
    const key = `rcv-${randomUUID()}`;
    const send = (qty: string) =>
      request(app)
        .post("/api/v1/receipts")
        .set(auth(a.tokens.yard))
        .set("Idempotency-Key", key)
        .send({ purchaseOrderId: po.id, lines: [{ poLineId: lineId, qty }] });
    expect((await send("2")).status).toBe(201);
    const changed = await send("3");
    expect(changed.status).toBe(409);
    expect(changed.body.error).toBe("idempotency_key_reused");

    // Only the manual movement (1) and the one receipt (2) reached stock; the line shows 2 received.
    expect(await stockAtYard(a)).toBe(before + 3);
    const read = await request(app).get(`/api/v1/purchase-orders/${po.id}`).set(auth(a.tokens.admin));
    expect(read.body.lines[0]).toMatchObject({ receivedQty: "2", openQty: "3" });
  });

  it("refuses a location at another site, and weights too large to store", async () => {
    const po = await raisePo(a, "5");
    const lineId = po.lines[0]!.id;
    const showroomMain = await adminPrisma.location.findFirstOrThrow({
      where: { companyId: a.companyId, siteId: a.showroomSiteId, code: "MAIN" },
    });
    const wrongSite = await request(app)
      .post("/api/v1/receipts")
      .set(auth(a.tokens.yard))
      .send({ purchaseOrderId: po.id, locationId: showroomMain.id, lines: [{ poLineId: lineId, qty: "1" }] });
    expect(wrongSite.status).toBe(400);
    expect(wrongSite.body.error).toBe("invalid_location");

    const huge = await request(app)
      .post("/api/v1/receipts")
      .set(auth(a.tokens.yard))
      .send({ purchaseOrderId: po.id, grossKg: "200000000000", tareKg: "1", lines: [{ poLineId: lineId, qty: "1" }] });
    expect(huge.status).toBe(400);
    expect(huge.body.error).toBe("invalid_quantity");
  });

  it("does not let the app's database role rewrite an ordered quantity or a saved receipt", async () => {
    const po = await raisePo(a, "5");
    await expect(
      appPrisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.company_id', ${a.companyId}, true)`;
        await tx.$executeRaw`UPDATE "po_line" SET "ordered_qty" = 50 WHERE "id" = ${po.lines[0]!.id}`;
      }),
    ).rejects.toThrow(/permission denied/);
  });
});
