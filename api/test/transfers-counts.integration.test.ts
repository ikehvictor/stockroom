import { randomUUID } from "node:crypto";
import type { Redis as RedisClient } from "ioredis";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadEnv } from "../src/config/env.js";
import { UserRole, type PrismaClient } from "../src/generated/prisma/client.js";
import { createAdminPrisma } from "../src/lib/prisma.js";
import { createRedis } from "../src/lib/redis.js";
import { signAccessToken } from "../src/modules/auth/jwt.js";
import { createAuthenticateMiddleware } from "../src/modules/auth/middleware.js";
import {
  TWO_COMPANY_TEST_JWT_SECRET,
  createRestrictedTestAppClient,
  createTwoCompanyFixture,
  type TwoCompanyFixture,
} from "./two-company-fixture.js";

// Transfers (R18 to R20) and counts (R23 to R26) through the API, against PostgreSQL as the
// restricted stockroom_app role, so roles, sites and row-level security all apply.

const env = loadEnv();
const jwt = { secret: TWO_COMPANY_TEST_JWT_SECRET };

describe("transfers and counts on a real database", () => {
  const adminPrisma = createAdminPrisma(env.DATABASE_URL);
  const redis: RedisClient = createRedis(env.REDIS_URL);
  let appPrisma!: PrismaClient;
  let disconnect: (() => Promise<void>) | undefined;
  let fixture!: TwoCompanyFixture;
  let app!: ReturnType<typeof createApp>;
  // Unit codes are upper case in the real data; the API upper-cases what is typed.
  const unitCode = `TCU_${randomUUID().slice(0, 8).toUpperCase()}`;
  const tokens = {} as Record<
    "admin" | "adminNoSites" | "yard" | "manager" | "staff" | "purchase" | "viewer" | "otherAdmin",
    string
  >;

  const api = (token: string) => ({
    get: (path: string) => request(app).get(`/api/v1${path}`).set("Authorization", `Bearer ${token}`),
    post: (path: string, body: object = {}) =>
      request(app).post(`/api/v1${path}`).set("Authorization", `Bearer ${token}`).send(body),
  });

  async function addUser(role: UserRole, siteIds: string[]): Promise<string> {
    const { companyId } = fixture.companyA;
    const user = await adminPrisma.appUser.create({
      data: { companyId, name: `Test ${role}`, login: `tc-${role.toLowerCase()}-${randomUUID()}`, passwordHash: "x", role },
    });
    if (siteIds.length > 0) {
      await adminPrisma.userSite.createMany({ data: siteIds.map((siteId) => ({ companyId, userId: user.id, siteId })) });
    }
    return signAccessToken({ userId: user.id, companyId, role }, jwt);
  }

  /** A new item, with opening stock at one site. */
  async function stockedItem(opts: { siteId: string; qty: string; pieces?: number; name?: string }) {
    const { companyId, items } = fixture.companyA;
    const item = await adminPrisma.item.create({
      data: {
        companyId,
        code: `TC-${randomUUID().slice(0, 12)}`,
        name: opts.name ?? "Test wall tile",
        categoryId: items.categoryId,
        brandId: items.brandId,
        baseUnit: unitCode,
        tracksPieces: opts.pieces !== undefined,
      },
    });
    const res = await api(tokens.admin).post("/movements", {
      type: "OPENING",
      lines: [{ itemId: item.id, siteId: opts.siteId, qty: opts.qty, pieces: opts.pieces }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return item;
  }

  const dispatchBody = (itemId: string, fromSiteId: string, toSiteId: string, qty: string, pieces?: number) => ({
    fromSiteId,
    toSiteId,
    truckNo: "TN-TEST-01",
    driver: "Test Driver",
    lines: [{ itemId, unit: unitCode, qty, pieces }],
  });

  beforeAll(async () => {
    const handle = await createRestrictedTestAppClient(adminPrisma, env);
    appPrisma = handle.appPrisma;
    disconnect = handle.disconnect;
    fixture = await createTwoCompanyFixture(adminPrisma);
    await adminPrisma.unit.create({ data: { code: unitCode, name: "Test unit" } });
    const { yard, showroom } = fixture.companyA.sites;
    tokens.admin = await fixture.signToken(fixture.companyA.users.admin);
    tokens.yard = await fixture.signToken(fixture.companyA.users.yardSupervisor);
    tokens.staff = await fixture.signToken(fixture.companyA.users.showroomStaff);
    tokens.otherAdmin = await fixture.signToken(fixture.companyB.users.admin);
    tokens.adminNoSites = await addUser(UserRole.ADMINISTRATOR, []);
    tokens.manager = await addUser(UserRole.SHOWROOM_MANAGER, [showroom.id]);
    tokens.purchase = await addUser(UserRole.PURCHASE, [yard.id]);
    tokens.viewer = await addUser(UserRole.VIEWER, [yard.id]);

    const authenticate = createAuthenticateMiddleware({ appPrisma, redis, jwtOptions: jwt, cacheTtlSeconds: 0 });
    const deps = { prisma: appPrisma, authenticate };
    app = createApp({
      corsOrigins: [],
      probes: { database: async () => 1, redis: async () => 1 },
      ledger: deps,
      transfers: deps,
      counts: deps,
      items: deps,
    });
  });

  afterAll(async () => {
    await fixture?.cleanup().catch(() => undefined);
    await disconnect?.();
    await adminPrisma.$disconnect();
    await redis.quit();
  });

  describe("transfers", () => {
    it("moves stock to the truck, then to the showroom, and keeps a shortfall visible until it is closed", async () => {
      const { yard, showroom } = fixture.companyA.sites;
      const item = await stockedItem({ siteId: yard.id, qty: "100" });
      const stock = async () => (await api(tokens.admin).get(`/stock?productId=${item.id}`)).body;

      const sent = await api(tokens.yard).post("/transfers", dispatchBody(item.id, yard.id, showroom.id, "40"));
      expect(sent.status, JSON.stringify(sent.body)).toBe(201);
      expect(await stock()).toMatchObject({ available: "60", inTransit: "40" });

      const line = { lineId: sent.body.lines[0].id, receivedQty: "35" };
      const noReason = await api(tokens.manager).post(`/transfers/${sent.body.id}/receive`, { lines: [line] });
      expect(noReason.status).toBe(422);
      expect(noReason.body.error).toBe("reason_required");

      const received = await api(tokens.manager).post(`/transfers/${sent.body.id}/receive`, {
        lines: [{ ...line, reasonCode: "BREAKAGE" }],
      });
      expect(received.status, JSON.stringify(received.body)).toBe(200);
      expect(received.body.status).toBe("SHORT_OPEN");
      expect(await stock()).toMatchObject({ available: "95", inTransit: "5" });

      const shortfalls = await api(tokens.manager).get("/transfers/shortfalls");
      expect(shortfalls.body.map((t: { id: number }) => t.id)).toContain(sent.body.id);

      const closed = await api(tokens.manager).post(`/transfers/${sent.body.id}/close`, { reasonCode: "BREAKAGE" });
      expect(closed.status, JSON.stringify(closed.body)).toBe(200);
      expect(closed.body.status).toBe("CLOSED");
      expect(await stock()).toMatchObject({ available: "95", inTransit: "0" });
    });

    it("can be received only once, even by two people at the same moment (acceptance 6)", async () => {
      const { yard, showroom } = fixture.companyA.sites;
      const item = await stockedItem({ siteId: yard.id, qty: "10" });
      const sent = await api(tokens.yard).post("/transfers", dispatchBody(item.id, yard.id, showroom.id, "10"));
      const body = { lines: [{ lineId: sent.body.lines[0].id, receivedQty: "10" }] };
      const results = await Promise.all(
        [tokens.manager, tokens.admin].map((t) => api(t).post(`/transfers/${sent.body.id}/receive`, body)),
      );
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      const stock = await api(tokens.admin).get(`/stock?productId=${item.id}`);
      expect(stock.body).toMatchObject({ available: "10", inTransit: "0" });
    });

    it("sends once when the same dispatch is sent again with the same key", async () => {
      const { yard, showroom } = fixture.companyA.sites;
      const item = await stockedItem({ siteId: yard.id, qty: "10" });
      const body = dispatchBody(item.id, yard.id, showroom.id, "4");
      const key = randomUUID();
      const first = await api(tokens.yard).post("/transfers", body).set("Idempotency-Key", key);
      const again = await api(tokens.yard).post("/transfers", body).set("Idempotency-Key", key);
      expect(again.body.id).toBe(first.body.id);
      const stock = await api(tokens.admin).get(`/stock?productId=${item.id}`);
      expect(stock.body).toMatchObject({ available: "6", inTransit: "4" });
    });

    it("lets a showroom manager send godown items, and an administrator act with no site assignment", async () => {
      const { yard, showroom } = fixture.companyA.sites;
      const item = await stockedItem({ siteId: showroom.id, qty: "10" });
      const byManager = await api(tokens.manager).post("/transfers", dispatchBody(item.id, showroom.id, yard.id, "2"));
      expect(byManager.status, JSON.stringify(byManager.body)).toBe(201);
      const byAdmin = await api(tokens.adminNoSites).post("/transfers", dispatchBody(item.id, showroom.id, yard.id, "3"));
      expect(byAdmin.status, JSON.stringify(byAdmin.body)).toBe(201);
    });

    it("refuses other sites, other roles and more than is in stock", async () => {
      const { yard, showroom } = fixture.companyA.sites;
      const item = await stockedItem({ siteId: yard.id, qty: "10" });
      const body = dispatchBody(item.id, yard.id, showroom.id, "5");
      expect((await api(tokens.manager).post("/transfers", body)).status).toBe(403);
      for (const t of [tokens.staff, tokens.purchase, tokens.viewer]) {
        expect((await api(t).post("/transfers", body)).status).toBe(403);
      }
      const tooMuch = await api(tokens.yard).post("/transfers", dispatchBody(item.id, yard.id, showroom.id, "11"));
      expect(tooMuch.status).toBe(409);
      expect(tooMuch.body.error).toBe("insufficient_stock");
    });
  });

  describe("shared rules", () => {
    it("refuses to reverse one step of a transfer, and keeps internal keys for itself", async () => {
      const { yard, showroom } = fixture.companyA.sites;
      const item = await stockedItem({ siteId: yard.id, qty: "10" });
      await api(tokens.yard).post("/transfers", dispatchBody(item.id, yard.id, showroom.id, "4"));
      const { body } = await api(tokens.admin).get(`/movements?itemId=${item.id}`);
      const out = body.movements.find((m: { type: string }) => m.type === "TRANSFER_OUT");
      const reversed = await api(tokens.admin).post(`/movements/${out.id}/reverse`);
      expect(reversed.status).toBe(409);
      expect(reversed.body.error).toBe("cannot_reverse_transfer");
      const taken = await api(tokens.yard)
        .post("/movements", { type: "ISSUE", reference: "SLIP-TEST", lines: [{ itemId: item.id, siteId: yard.id, qty: "-1" }] })
        .set("Idempotency-Key", "transfer:999999:dispatch");
      expect(taken.status).toBe(400);
      expect(taken.body.error).toBe("invalid_idempotency_key");
    });
  });

  describe("reservations for a project (client change request)", () => {
    const reserve = (token: string, itemId: string, qty: number) =>
      api(token).post("/reservations", {
        projectId: "Test project 120 flats",
        fromSiteId: fixture.companyA.sites.yard.id,
        lines: [{ itemId, fromLocationId: fixture.companyA.sites.yard.mainLocationId, qty }],
      });
    const availability = (itemId: string) => {
      const { yard } = fixture.companyA.sites;
      return api(tokens.yard).get(`/stock-availability?itemId=${itemId}&fromSiteId=${yard.id}&locationId=${yard.mainLocationId}`);
    };
    const issue = (itemId: string, qty: string) =>
      api(tokens.yard).post("/movements", {
        type: "ISSUE",
        reference: "SLIP-TEST",
        lines: [{ itemId, siteId: fixture.companyA.sites.yard.id, qty }],
      });

    it("holds stock: no sale, plain dispatch or second reservation can take it", async () => {
      const { yard, showroom } = fixture.companyA.sites;
      const item = await stockedItem({ siteId: yard.id, qty: "100" });
      const made = await reserve(tokens.yard, item.id, 70);
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      expect(made.body).toMatchObject({ status: "RESERVED", active: true, reservedBy: fixture.companyA.users.yardSupervisor.id });
      expect((await availability(item.id)).body).toMatchObject({ physical: "100", reserved: "70", available: "30" });

      const second = await reserve(tokens.yard, item.id, 31);
      expect(second.status).toBe(409);
      expect(second.body.error).toBe("insufficient_available_stock");

      const sale = await issue(item.id, "-31");
      expect(sale.status).toBe(409);
      expect(sale.body).toMatchObject({ error: "stock_reserved", details: { reserved: "70", unreserved: "30" } });
      const dispatch = await api(tokens.yard).post("/transfers", dispatchBody(item.id, yard.id, showroom.id, "31"));
      expect(dispatch.status).toBe(409);
      expect(dispatch.body.error).toBe("stock_reserved");

      expect((await issue(item.id, "-30")).status).toBe(201);
      expect((await api(tokens.admin).get(`/stock?productId=${item.id}`)).body.available).toBe("70");
    });

    it("lets the builder take it in several loads, then releases the rest early, with who did it", async () => {
      const { yard, showroom } = fixture.companyA.sites;
      const item = await stockedItem({ siteId: yard.id, qty: "100" });
      const made = await reserve(tokens.yard, item.id, 60);
      const line = made.body.lines[0];
      const load = (qty: string) =>
        api(tokens.yard).post("/transfers", {
          ...dispatchBody(item.id, yard.id, showroom.id, qty),
          reservationId: made.body.id,
          lines: [{ itemId: item.id, unit: unitCode, qty, reservationLineId: line.id, locationId: yard.mainLocationId }],
        });
      const first = await load("25");
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      expect(first.body.lines[0]).toMatchObject({ reservationLineId: line.id, fromLocationId: yard.mainLocationId });
      expect((await load("25")).status).toBe(201);
      expect((await availability(item.id)).body).toMatchObject({ physical: "50", reserved: "10", available: "40" });
      expect((await load("11")).body.error).toBe("reservation_insufficient");

      const released = await api(tokens.yard).post(`/reservations/${made.body.id}/release`);
      expect(released.status, JSON.stringify(released.body)).toBe(200);
      expect(released.body).toMatchObject({ active: false, releasedBy: fixture.companyA.users.yardSupervisor.id });
      expect((await availability(item.id)).body).toMatchObject({ reserved: "0", available: "50" });
      const after = await api(tokens.yard).get(`/reservations/${made.body.id}`);
      expect(after.status).toBe(200);
      expect(after.body.active).toBe(false);
    });

    it("stops holding stock by itself once 15 days have passed", async () => {
      const { yard } = fixture.companyA.sites;
      const item = await stockedItem({ siteId: yard.id, qty: "10" });
      const made = await reserve(tokens.yard, item.id, 10);
      expect(made.body.reservationExpiresAt.slice(0, 10)).toBe(
        new Date(Date.now() + 15 * 86_400_000).toISOString().slice(0, 10),
      );
      expect((await issue(item.id, "-1")).status).toBe(409);
      await adminPrisma.transfer.updateMany({
        where: { id: made.body.id },
        data: { reservationExpiresAt: new Date(Date.now() - 1000) },
      });
      expect((await issue(item.id, "-1")).status).toBe(201);
      expect((await api(tokens.yard).get("/reservations?state=expired")).body.map((r: { id: number }) => r.id)).toContain(made.body.id);
    });

    it("is for the yard and administrators only, is hidden from a counter, and stays out of the transfers list", async () => {
      const { yard } = fixture.companyA.sites;
      const item = await stockedItem({ siteId: yard.id, qty: "10" });
      for (const t of [tokens.staff, tokens.manager, tokens.purchase, tokens.viewer]) {
        expect((await reserve(t, item.id, 1)).status).toBe(403);
      }
      const made = await reserve(tokens.admin, item.id, 2);
      expect((await api(tokens.admin).get("/transfers")).body.map((t: { id: number }) => t.id)).not.toContain(made.body.id);
      expect((await api(tokens.otherAdmin).get(`/reservations/${made.body.id}`)).status).toBe(404);

      const count = await api(tokens.yard).post("/counts", { siteId: yard.id, scope: "LOCATION", locationId: yard.mainLocationId });
      const hidden = await availability(item.id);
      expect(hidden.status).toBe(403);
      expect(hidden.body.error).toBe("own_count_in_progress");
      // Nor through reserving, or through the numbers in a refused sale.
      const tryReserve = await reserve(tokens.yard, item.id, 1_000_000);
      expect(tryReserve.status).toBe(403);
      expect(JSON.stringify(tryReserve.body)).not.toContain("physical");
      const refused = await issue(item.id, "-9");
      expect(refused.body).toMatchObject({ error: "stock_reserved", details: { reserved: null, unreserved: null } });
      await api(tokens.admin).post(`/counts/${count.body.id}/lines`).catch(() => undefined);
      await adminPrisma.count.update({ where: { id_companyId: { id: count.body.id, companyId: fixture.companyA.companyId } }, data: { status: "REJECTED" } });
    });
  });

  describe("steel: weight and bars stay together (R28, acceptance 4)", () => {
    it("refuses a sale that takes every bar but leaves kilos, or takes kilos with no bars", async () => {
      const { yard } = fixture.companyA.sites;
      const item = await stockedItem({ siteId: yard.id, qty: "100", pieces: 10, name: "TMT Bar 12mm" });
      const issue = (qty: string, pieces: number) =>
        api(tokens.yard).post("/movements", {
          type: "ISSUE",
          reference: "SLIP-TEST",
          lines: [{ itemId: item.id, siteId: yard.id, qty, pieces }],
        });
      for (const [qty, pieces] of [["-90", -10], ["-10", 0], ["-100", -9]] as const) {
        const res = await issue(qty, pieces);
        expect(res.status, `${qty} kg, ${pieces} bars`).toBe(400);
        expect(res.body.error).toBe("piece_quantity_mismatch");
      }
      expect((await issue("-100", -10)).status).toBe(201);
    });

    it("explains a dispatch that takes every bar but not all the weight, instead of failing", async () => {
      const { yard, showroom } = fixture.companyA.sites;
      const item = await stockedItem({ siteId: yard.id, qty: "100", pieces: 10, name: "TMT Bar 16mm" });
      const res = await api(tokens.yard).post("/transfers", dispatchBody(item.id, yard.id, showroom.id, "90", 10));
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("piece_quantity_mismatch");
      expect(res.body.message).toContain("reach zero together");
    });
  });

  describe("counts", () => {
    async function submittedCount(itemId: string, locationId: string, siteId: string, countedQty: string, countedPieces?: number) {
      const count = await api(tokens.yard).post("/counts", { siteId, scope: "LOCATION", locationId });
      expect(count.status, JSON.stringify(count.body)).toBe(201);
      const lines = await api(tokens.yard).post(`/counts/${count.body.id}/lines`, {
        lines: [{ itemId, locationId, countedQty, countedPieces }],
      });
      expect(lines.status, JSON.stringify(lines.body)).toBe(201);
      expect(JSON.stringify(lines.body)).not.toContain("expected");
      return { id: count.body.id as string, submit: () => api(tokens.yard).post(`/counts/${count.body.id}/submit`) };
    }

    /** A second approver at the yard who is not an administrator. */
    const yardManager = () => addUser(UserRole.SHOWROOM_MANAGER, [fixture.companyA.sites.yard.id]);

    it("hides the system figure from the counter until the count is decided (R24)", async () => {
      const { yard } = fixture.companyA.sites;
      const item = await stockedItem({ siteId: yard.id, qty: "100" });
      const count = await submittedCount(item.id, yard.mainLocationId, yard.id, "100");
      const during = await api(tokens.yard).get(`/stock?productId=${item.id}`);
      expect(during.body).toMatchObject({ available: "0", hiddenBuckets: 1 });
      expect((await api(tokens.admin).get(`/stock?productId=${item.id}`)).body.available).toBe("100");
      await count.submit();
      expect((await api(tokens.admin).post(`/counts/${count.id}/approve`)).status).toBe(200);
      expect((await api(tokens.yard).get(`/stock?productId=${item.id}`)).body.available).toBe("100");
    });

    it("sends a difference over 0.5% to an administrator, in kilos or in bars (acceptance 9)", async () => {
      const { yard } = fixture.companyA.sites;
      const manager = await yardManager();
      const cases = [
        { qty: "1000", pieces: undefined, counted: "995", countedPieces: undefined, managerStatus: 200 },
        { qty: "1000", pieces: undefined, counted: "994", countedPieces: undefined, managerStatus: 403 },
        // The weight matches but five bars are missing.
        { qty: "1000", pieces: 100, counted: "1000", countedPieces: 95, managerStatus: 403 },
      ];
      for (const c of cases) {
        const item = await stockedItem({ siteId: yard.id, qty: c.qty, pieces: c.pieces });
        const count = await submittedCount(item.id, yard.mainLocationId, yard.id, c.counted, c.countedPieces);
        await count.submit();
        const byManager = await api(manager).post(`/counts/${count.id}/approve`);
        expect(byManager.status, JSON.stringify([c, byManager.body])).toBe(c.managerStatus);
        if (c.managerStatus === 403) {
          expect(byManager.body.error).toBe("administrator_approval_required");
          const byAdmin = await api(tokens.admin).post(`/counts/${count.id}/approve`);
          expect(byAdmin.status, JSON.stringify(byAdmin.body)).toBe(200);
        }
        const stock = await api(tokens.admin).get(`/stock?productId=${item.id}`);
        expect(stock.body.available).toBe(c.counted);
      }
    });

    it("applies a difference once when two counts overlap", async () => {
      const { yard } = fixture.companyA.sites;
      const item = await stockedItem({ siteId: yard.id, qty: "100" });
      const first = await submittedCount(item.id, yard.mainLocationId, yard.id, "90");
      const second = await submittedCount(item.id, yard.mainLocationId, yard.id, "90");
      await first.submit();
      await second.submit();
      const results = await Promise.all(
        [first, second].map((c) => api(tokens.admin).post(`/counts/${c.id}/approve`)),
      );
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      const refused = results.find((r) => r.status === 409)!;
      expect(refused.body.error).toBe("already_adjusted");
      const stock = await api(tokens.admin).get(`/stock?productId=${item.id}`);
      expect(stock.body.available).toBe("90");
      for (const c of [first, second]) await api(tokens.admin).post(`/counts/${c.id}/reject`, { reason: "Test only" });
    });

    it("keeps a counter from reading the system figure in someone else's count (R24)", async () => {
      const { yard } = fixture.companyA.sites;
      const manager = await yardManager();
      const item = await stockedItem({ siteId: yard.id, qty: "50" });
      const count = await submittedCount(item.id, yard.mainLocationId, yard.id, "50");
      await count.submit();
      expect((await api(manager).get(`/counts/${count.id}`)).body.view).toBe("review");
      const own = await api(manager).post("/counts", { siteId: yard.id, scope: "LOCATION", locationId: yard.mainLocationId });
      expect(own.status).toBe(201);
      for (const res of [
        await api(manager).get(`/counts/${count.id}`),
        await api(manager).post(`/counts/${count.id}/approve`),
      ]) {
        expect(res.status).toBe(403);
        expect(res.body.error).toBe("own_count_in_progress");
      }
      expect((await api(tokens.admin).post(`/counts/${count.id}/approve`)).status).toBe(200);
    });

    it("can reverse a count that found fewer bars but more weight", async () => {
      const { yard } = fixture.companyA.sites;
      const item = await stockedItem({ siteId: yard.id, qty: "100", pieces: 10 });
      const count = await submittedCount(item.id, yard.mainLocationId, yard.id, "105", 8);
      await count.submit();
      expect((await api(tokens.admin).post(`/counts/${count.id}/approve`)).status).toBe(200);
      const { body } = await api(tokens.admin).get(`/movements?itemId=${item.id}`);
      const adjust = body.movements.find((m: { type: string }) => m.type === "COUNT_ADJUST");
      const reversed = await api(tokens.admin).post(`/movements/${adjust.id}/reverse`);
      expect(reversed.status, JSON.stringify(reversed.body)).toBe(201);
      expect((await api(tokens.admin).get(`/stock?productId=${item.id}`)).body.available).toBe("100");
    });

    it("never lets the counter approve their own count, or Purchase and Viewer count", async () => {
      const { yard } = fixture.companyA.sites;
      const item = await stockedItem({ siteId: yard.id, qty: "5" });
      const count = await submittedCount(item.id, yard.mainLocationId, yard.id, "5");
      await count.submit();
      const own = await api(tokens.yard).post(`/counts/${count.id}/approve`);
      expect(own.status).toBe(403);
      expect(own.body.error).toBe("cannot_approve_own_count");
      await api(tokens.admin).post(`/counts/${count.id}/reject`, { reason: "Test only" });
      for (const t of [tokens.purchase, tokens.viewer]) {
        const res = await api(t).post("/counts", { siteId: yard.id, scope: "LOCATION", locationId: yard.mainLocationId });
        expect(res.status).toBe(403);
      }
    });
  });

  it("lists the company's own sites and looks items up by id, for the screens' pickers", async () => {
    const { yard, showroom, transit } = fixture.companyA.sites;
    const sites = (await api(tokens.staff).get("/sites")).body.sites.map((s: { id: string }) => s.id);
    expect(sites.sort()).toEqual([yard.id, showroom.id, transit.id].sort());
    expect((await api(tokens.otherAdmin).get("/sites")).body.sites.map((s: { id: string }) => s.id)).not.toContain(yard.id);
    const { primaryItemId, secondaryItemId } = fixture.companyA.items;
    const found = await api(tokens.staff).get(`/items?ids=${primaryItemId},${secondaryItemId}`);
    expect(found.body.items.map((i: { id: string }) => i.id).sort()).toEqual([primaryItemId, secondaryItemId].sort());
    expect((await api(tokens.otherAdmin).get(`/items?ids=${primaryItemId}`)).body.items).toEqual([]);
  });

  it("answers another company with not found (acceptance 1)", async () => {
    const { yard, showroom } = fixture.companyA.sites;
    const item = await stockedItem({ siteId: yard.id, qty: "10" });
    const sent = await api(tokens.yard).post("/transfers", dispatchBody(item.id, yard.id, showroom.id, "1"));
    const count = await api(tokens.admin).post("/counts", {
      siteId: yard.id,
      scope: "LOCATION",
      locationId: yard.mainLocationId,
    });
    const other = api(tokens.otherAdmin);
    for (const path of [`/transfers/${sent.body.id}`, `/transfers/${sent.body.id}/note`, `/counts/${count.body.id}`]) {
      expect((await other.get(path)).status, path).toBe(404);
    }
    const receive = { lines: [{ lineId: sent.body.lines[0].id, receivedQty: "1" }] };
    expect((await other.post(`/transfers/${sent.body.id}/receive`, receive)).status).toBe(404);
    expect((await other.post(`/counts/${count.body.id}/approve`)).status).toBe(404);
    expect((await other.get("/transfers")).body).toEqual([]);
    expect((await other.get("/counts")).body).toEqual({ counts: [] });
  });
});
