import { randomUUID } from "node:crypto";
import type { Redis as RedisClient } from "ioredis";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadEnv } from "../src/config/env.js";
import {
  MovementType,
  StockGrade,
  type PrismaClient,
} from "../src/generated/prisma/client.js";
import { createAdminPrisma } from "../src/lib/prisma.js";
import { createRedis } from "../src/lib/redis.js";
import { withCompany } from "../src/lib/with-company.js";
import { createAuthenticateMiddleware } from "../src/modules/auth/middleware.js";
import {
  TWO_COMPANY_TEST_JWT_SECRET,
  createRestrictedTestAppClient,
  createTwoCompanyFixture,
  getFixtureRateLimitKeys,
  type TwoCompanyFixture,
} from "./two-company-fixture.js";

describe("Module 3 – Cross-Company Stock Isolation (BRD R3 & Annexure A.2, PostgreSQL + RLS + Redis)", () => {
  const env = loadEnv();
  const adminPrisma = createAdminPrisma(env.DATABASE_URL);
  const redis: RedisClient = createRedis(env.REDIS_URL);

  let appPrisma!: PrismaClient;
  let disconnectAppPrisma: (() => Promise<void>) | undefined;
  let fixture!: TwoCompanyFixture;
  const createdRateLimitKeys = new Set<string>();

  function buildFullApp() {
    const authenticate = createAuthenticateMiddleware({
      appPrisma,
      redis,
      jwtOptions: { secret: TWO_COMPANY_TEST_JWT_SECRET, expiresIn: "8h" },
      cacheTtlSeconds: 0,
    });

    return createApp({
      corsOrigins: [],
      probes: { database: () => adminPrisma.$queryRaw`SELECT 1`, redis: () => redis.ping() },
      auth: {
        appPrisma,
        redis,
        jwtOptions: { secret: TWO_COMPANY_TEST_JWT_SECRET, expiresIn: "8h" },
        rateLimitConfig: {
          perIp: { windowMs: 60_000, maxAttempts: 1000 },
        },
      },
      ledger: {
        prisma: appPrisma,
        authenticate,
      },
    });
  }

  beforeAll(async () => {
    const clientHandle = await createRestrictedTestAppClient(adminPrisma, env);
    appPrisma = clientHandle.appPrisma;
    disconnectAppPrisma = clientHandle.disconnect;

    fixture = await createTwoCompanyFixture(adminPrisma);
    for (const key of getFixtureRateLimitKeys(fixture)) {
      createdRateLimitKeys.add(key);
    }
  });

  afterAll(async () => {
    try {
      if (fixture) {
        await fixture.cleanup();
      }
      if (createdRateLimitKeys.size > 0) {
        await redis.del(...createdRateLimitKeys);
      }
    } finally {
      await Promise.allSettled([
        redis.quit(),
        disconnectAppPrisma ? disconnectAppPrisma() : Promise.resolve(),
      ]);
      // Disconnect adminPrisma after disconnectAppPrisma so temp-role DROP completes first.
      await adminPrisma.$disconnect().catch(() => undefined);
    }
  });

  it("blocks Company B from reading Company A stock (returning 404 with zero leakage) while preserving own-company access", async () => {
    const app = buildFullApp();
    const { companyA, companyB } = fixture;

    // 1. Authenticate users from both companies through real POST /api/v1/auth/login
    const [loginA, loginBAdmin, loginBYard, loginBShowroom] = await Promise.all([
      fixture.loginUser(app, companyA.users.admin),
      fixture.loginUser(app, companyB.users.admin),
      fixture.loginUser(app, companyB.users.yardSupervisor),
      fixture.loginUser(app, companyB.users.showroomStaff),
    ]);

    expect(loginA.status).toBe(200);
    expect(loginBAdmin.status).toBe(200);
    expect(loginBYard.status).toBe(200);
    expect(loginBShowroom.status).toBe(200);

    const tokenA = loginA.token!;
    const tokenBAdmin = loginBAdmin.token!;
    const tokenBYard = loginBYard.token!;
    const tokenBShowroom = loginBShowroom.token!;

    // 2. Seed stock for Company A via supported ledger workflow
    const openARes = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokenA}`)
      .set("Idempotency-Key", `m3-open-a-${randomUUID()}`)
      .send({
        type: MovementType.OPENING,
        reference: "M3-OPEN-KBM",
        lines: [
          {
            itemId: companyA.items.primaryItemId,
            siteId: companyA.sites.yard.id,
            grade: StockGrade.GOOD,
            qty: "125.75",
            pieces: 10,
          },
          {
            itemId: companyA.items.secondaryItemId,
            siteId: companyA.sites.yard.id,
            grade: StockGrade.SECONDS,
            qty: "30.25",
          },
        ],
      });
    expect(openARes.status).toBe(201);
    const companyAMovementId = openARes.body["id"] as string;
    expect(companyAMovementId).toEqual(expect.any(String));

    // 3. Seed stock for Company B via supported ledger workflow
    const openBRes = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokenBAdmin}`)
      .set("Idempotency-Key", `m3-open-b-${randomUUID()}`)
      .send({
        type: MovementType.OPENING,
        reference: "M3-OPEN-SEP",
        lines: [
          {
            itemId: companyB.items.primaryItemId,
            siteId: companyB.sites.yard.id,
            grade: StockGrade.GOOD,
            qty: "40",
          },
        ],
      });
    expect(openBRes.status).toBe(201);
    const companyBMovementId = openBRes.body["id"] as string;

    // 4. Company B (admin, yard supervisor, showroom staff) cannot read Company A's stock -> 404 Not Found
    const crossReads = [
      request(app)
        .get(`/api/v1/stock?productId=${companyA.items.primaryItemId}`)
        .set("Authorization", `Bearer ${tokenBAdmin}`),
      request(app)
        .get(`/api/v1/stock?productId=${companyA.items.secondaryItemId}&siteId=${companyA.sites.yard.id}`)
        .set("Authorization", `Bearer ${tokenBYard}`),
      request(app)
        .get(`/api/v1/stock?productId=${companyA.items.primaryItemId}`)
        .set("Authorization", `Bearer ${tokenBShowroom}`),
      // Administrator passing own productId + foreign Company A siteId -> 404
      request(app)
        .get(`/api/v1/stock?productId=${companyB.items.primaryItemId}&siteId=${companyA.sites.yard.id}`)
        .set("Authorization", `Bearer ${tokenBAdmin}`),
      // Non-admin Company B user passing own productId + foreign Company A siteId -> 404
      request(app)
        .get(`/api/v1/stock?productId=${companyB.items.primaryItemId}&siteId=${companyA.sites.yard.id}`)
        .set("Authorization", `Bearer ${tokenBYard}`),
      // Administrator passing own productId + foreign Company A locationId -> 404
      request(app)
        .get(`/api/v1/stock?productId=${companyB.items.primaryItemId}&locationId=${companyA.sites.yard.mainLocationId}`)
        .set("Authorization", `Bearer ${tokenBAdmin}`),
      // Non-admin Company B user passing own productId + foreign Company A locationId -> 404
      request(app)
        .get(`/api/v1/stock?productId=${companyB.items.primaryItemId}&locationId=${companyA.sites.yard.mainLocationId}`)
        .set("Authorization", `Bearer ${tokenBYard}`),
      // Own siteId + foreign Company A locationId -> 404
      request(app)
        .get(
          `/api/v1/stock?productId=${companyB.items.primaryItemId}&siteId=${companyB.sites.yard.id}&locationId=${companyA.sites.yard.mainLocationId}`,
        )
        .set("Authorization", `Bearer ${tokenBAdmin}`),
      // Own siteId + locationId belonging to another site in the same company -> 404
      request(app)
        .get(
          `/api/v1/stock?productId=${companyB.items.primaryItemId}&siteId=${companyB.sites.yard.id}&locationId=${companyB.sites.showroom.mainLocationId}`,
        )
        .set("Authorization", `Bearer ${tokenBAdmin}`),
    ];

    // BRD R2: Showroom staff can view own-company stock at an unassigned yard site/location (200),
    // while still being blocked (403) from writing movements at that unassigned site.
    const ownCompanyShowroomReadsYardLocation = await request(app)
      .get(`/api/v1/stock?productId=${companyB.items.primaryItemId}&locationId=${companyB.sites.yard.mainLocationId}`)
      .set("Authorization", `Bearer ${tokenBShowroom}`);
    expect(ownCompanyShowroomReadsYardLocation.status).toBe(200);
    expect(ownCompanyShowroomReadsYardLocation.body).toMatchObject({
      companyId: companyB.companyId,
      productId: companyB.items.primaryItemId,
      available: "40",
      buckets: [
        {
          siteId: companyB.sites.yard.id,
          locationId: companyB.sites.yard.mainLocationId,
          qty: "40",
        },
      ],
    });

    const ownCompanyShowroomWriteDenied = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokenBShowroom}`)
      .send({
        type: MovementType.ISSUE,
        lines: [{ itemId: companyB.items.primaryItemId, siteId: companyB.sites.yard.id, qty: "-1" }],
      });
    expect(ownCompanyShowroomWriteDenied.status).toBe(403);
    expect(ownCompanyShowroomWriteDenied.body["error"]).toBe("site_not_authorized");

    for (const reqPromise of crossReads) {
      const res = await reqPromise;
      expect(res.status).toBe(404);
      expect(res.body["error"]).toBe("not_found");
      expect(res.body).not.toHaveProperty("available");
      expect(res.body).not.toHaveProperty("seconds");
      expect(res.body).not.toHaveProperty("scrap");
      expect(res.body).not.toHaveProperty("inTransit");
      expect(res.body).not.toHaveProperty("bySite");
      expect(res.body).not.toHaveProperty("buckets");
      expect(res.body).not.toHaveProperty("item");
      expect(res.body).not.toHaveProperty("companyId");
      expect(res.body).not.toHaveProperty("productId");

      const serialized = JSON.stringify(res.body);
      expect(serialized).not.toContain(companyA.companyId);
      expect(serialized).not.toContain(companyA.items.primaryItemCode);
      expect(serialized).not.toContain(companyA.items.secondaryItemCode);
      expect(serialized).not.toContain("TMT Bar 12mm Fe500D");
      expect(serialized).not.toContain("Cement PPC 50kg");
      expect(serialized).not.toContain("Ukkadam Yard");
      expect(serialized).not.toContain("UK-01");
      expect(serialized).not.toContain("125.75");
      expect(serialized).not.toContain("30.25");
    }

    // 5. Company B cannot read or reverse Company A's movement records either
    const crossGetMov = await request(app)
      .get(`/api/v1/movements/${companyAMovementId}`)
      .set("Authorization", `Bearer ${tokenBAdmin}`);
    expect(crossGetMov.status).toBe(404);
    expect(crossGetMov.body["error"]).toBe("not_found");

    const crossReverseMov = await request(app)
      .post(`/api/v1/movements/${companyAMovementId}/reverse`)
      .set("Authorization", `Bearer ${tokenBAdmin}`)
      .send({});
    expect(crossReverseMov.status).toBe(404);
    expect(crossReverseMov.body["error"]).toBe("not_found");

    const crossListByItem = await request(app)
      .get(`/api/v1/movements?itemId=${companyA.items.primaryItemId}`)
      .set("Authorization", `Bearer ${tokenBAdmin}`);
    expect(crossListByItem.status).toBe(200);
    expect(crossListByItem.body["movements"]).toEqual([]);

    const listB = await request(app)
      .get("/api/v1/movements")
      .set("Authorization", `Bearer ${tokenBAdmin}`);
    expect(listB.status).toBe(200);
    const movementsB = listB.body["movements"] as Array<{ id: string; companyId: string }>;
    expect(movementsB.some((m) => m.id === companyBMovementId)).toBe(true);
    expect(movementsB.every((m) => m.companyId === companyB.companyId)).toBe(true);
    expect(movementsB.some((m) => m.id === companyAMovementId)).toBe(false);

    // 6. Symmetrically, Company A cannot read Company B's stocked item -> 404 Not Found
    const reverseCrossStock = await request(app)
      .get(`/api/v1/stock?productId=${companyB.items.primaryItemId}`)
      .set("Authorization", `Bearer ${tokenA}`);
    expect(reverseCrossStock.status).toBe(404);
    expect(reverseCrossStock.body["error"]).toBe("not_found");
    expect(reverseCrossStock.body).not.toHaveProperty("available");
    expect(reverseCrossStock.body).not.toHaveProperty("bySite");
    expect(reverseCrossStock.body).not.toHaveProperty("buckets");
    const serializedA = JSON.stringify(reverseCrossStock.body);
    expect(serializedA).not.toContain(companyB.companyId);
    expect(serializedA).not.toContain(companyB.items.primaryItemCode);
    expect(serializedA).not.toContain("Vitrified Tile 600x600");
    expect(serializedA).not.toContain("SB-YARD");

    // 7. Company A and Company B can each still read their own stock cleanly
    const ownStockA = await request(app)
      .get(`/api/v1/stock?productId=${companyA.items.primaryItemId}`)
      .set("Authorization", `Bearer ${tokenA}`);
    expect(ownStockA.status).toBe(200);
    expect(ownStockA.body).toMatchObject({
      companyId: companyA.companyId,
      productId: companyA.items.primaryItemId,
      available: "125.75",
      seconds: "0",
      scrap: "0",
      bySite: [
        {
          siteId: companyA.sites.yard.id,
          siteCode: "UK-01",
          available: "125.75",
        },
      ],
    });

    const ownStockAFiltered = await request(app)
      .get(
        `/api/v1/stock?productId=${companyA.items.primaryItemId}&siteId=${companyA.sites.yard.id}&locationId=${companyA.sites.yard.mainLocationId}`,
      )
      .set("Authorization", `Bearer ${tokenA}`);
    expect(ownStockAFiltered.status).toBe(200);
    expect(ownStockAFiltered.body).toMatchObject({
      companyId: companyA.companyId,
      productId: companyA.items.primaryItemId,
      available: "125.75",
      buckets: [
        {
          siteId: companyA.sites.yard.id,
          locationId: companyA.sites.yard.mainLocationId,
          qty: "125.75",
        },
      ],
    });

    const ownStockB = await request(app)
      .get(`/api/v1/stock?productId=${companyB.items.primaryItemId}`)
      .set("Authorization", `Bearer ${tokenBAdmin}`);
    expect(ownStockB.status).toBe(200);
    expect(ownStockB.body).toMatchObject({
      companyId: companyB.companyId,
      productId: companyB.items.primaryItemId,
      available: "40",
      seconds: "0",
      scrap: "0",
      bySite: [
        {
          siteId: companyB.sites.yard.id,
          siteCode: "SB-YARD",
          available: "40",
        },
      ],
    });

    const ownStockBYardLocation = await request(app)
      .get(
        `/api/v1/stock?productId=${companyB.items.primaryItemId}&siteId=${companyB.sites.yard.id}&locationId=${companyB.sites.yard.mainLocationId}`,
      )
      .set("Authorization", `Bearer ${tokenBYard}`);
    expect(ownStockBYardLocation.status).toBe(200);
    expect(ownStockBYardLocation.body).toMatchObject({
      companyId: companyB.companyId,
      productId: companyB.items.primaryItemId,
      available: "40",
      buckets: [
        {
          siteId: companyB.sites.yard.id,
          locationId: companyB.sites.yard.mainLocationId,
          qty: "40",
        },
      ],
    });

    // BRD R2: Yard supervisor can also view unassigned own-company showroom stock (and site/location filters).
    const ownStockBYardReadsShowroom = await request(app)
      .get(
        `/api/v1/stock?productId=${companyB.items.primaryItemId}&siteId=${companyB.sites.showroom.id}&locationId=${companyB.sites.showroom.mainLocationId}`,
      )
      .set("Authorization", `Bearer ${tokenBYard}`);
    expect(ownStockBYardReadsShowroom.status).toBe(200);
    expect(ownStockBYardReadsShowroom.body).toMatchObject({
      companyId: companyB.companyId,
      productId: companyB.items.primaryItemId,
      available: "0",
      buckets: [],
    });

    // 8. Verify PostgreSQL RLS directly through restricted stockroom_app connection
    expect(await appPrisma.stockBalance.findMany()).toEqual([]);
    expect(await appPrisma.movement.findMany()).toEqual([]);

    const rlsBalancesB = await withCompany(appPrisma, companyB.companyId, async (tx) => {
      // One query at a time: an interactive transaction uses a single connection.
      const ownBalances = await tx.stockBalance.findMany();
      const foreignBalances = await tx.stockBalance.findMany({
        where: { companyId: companyA.companyId },
      });
      return { ownBalances, foreignBalances };
    });
    expect(rlsBalancesB.ownBalances).toHaveLength(1);
    expect(rlsBalancesB.ownBalances[0]?.companyId).toBe(companyB.companyId);
    expect(rlsBalancesB.ownBalances[0]?.qty.toString()).toBe("40");
    expect(rlsBalancesB.foreignBalances).toEqual([]);
  });
});
