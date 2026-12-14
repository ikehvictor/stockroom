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

describe("Module 7 – Site-Level Write Permissions & Read/Write Separation (PostgreSQL + RLS + Redis)", () => {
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
      await adminPrisma.$disconnect().catch(() => undefined);
    }
  });

  it("enforces assigned-site write permissions, atomic mixed-site rejection, 404 cross-company scope, and BRD R2 read/write separation", async () => {
    const app = buildFullApp();
    const { companyA, companyB } = fixture;

    const [loginAAdmin, loginAYard, loginAShowroom, loginBAdmin, loginBYard] = await Promise.all([
      fixture.loginUser(app, companyA.users.admin),
      fixture.loginUser(app, companyA.users.yardSupervisor),
      fixture.loginUser(app, companyA.users.showroomStaff),
      fixture.loginUser(app, companyB.users.admin),
      fixture.loginUser(app, companyB.users.yardSupervisor),
    ]);

    expect(loginAAdmin.status).toBe(200);
    expect(loginAYard.status).toBe(200);
    expect(loginAShowroom.status).toBe(200);
    expect(loginBAdmin.status).toBe(200);
    expect(loginBYard.status).toBe(200);

    const tokenAAdmin = loginAAdmin.token!;
    const tokenAYard = loginAYard.token!;
    const tokenAShowroom = loginAShowroom.token!;
    const tokenBAdmin = loginBAdmin.token!;
    const tokenBYard = loginBYard.token!;

    // Seed initial opening stock across Company A (yard & showroom) and Company B (yard) via admins.
    const openARes = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokenAAdmin}`)
      .set("Idempotency-Key", `m7-open-a-${randomUUID()}`)
      .send({
        type: MovementType.OPENING,
        reference: "M7-OPEN-A",
        lines: [
          {
            itemId: companyA.items.secondaryItemId,
            siteId: companyA.sites.yard.id,
            grade: StockGrade.GOOD,
            qty: "100",
          },
          {
            itemId: companyA.items.secondaryItemId,
            siteId: companyA.sites.showroom.id,
            grade: StockGrade.GOOD,
            qty: "50",
          },
        ],
      });
    expect(openARes.status).toBe(201);
    const openingAMovementId = openARes.body["id"] as string;

    const openBRes = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokenBAdmin}`)
      .set("Idempotency-Key", `m7-open-b-${randomUUID()}`)
      .send({
        type: MovementType.OPENING,
        reference: "M7-OPEN-B",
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
    const openingBMovementId = openBRes.body["id"] as string;

    // A. Assigned-site writes succeed
    const yardReceiptRes = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokenAYard}`)
      .set("Idempotency-Key", `m7-rcpt-a-${randomUUID()}`)
      .send({
        type: MovementType.RECEIPT,
        reference: "M7-RCPT-YARD",
        lines: [
          {
            itemId: companyA.items.secondaryItemId,
            siteId: companyA.sites.yard.id,
            grade: StockGrade.GOOD,
            qty: "25",
          },
        ],
      });
    expect(yardReceiptRes.status).toBe(201);
    expect(yardReceiptRes.body["userId"]).toBe(companyA.users.yardSupervisor.id);

    const showroomIssueRes = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokenAShowroom}`)
      .set("Idempotency-Key", `m7-iss-a-${randomUUID()}`)
      .send({
        type: MovementType.ISSUE,
        reference: "M7-ISS-SHOWROOM",
        lines: [
          {
            itemId: companyA.items.secondaryItemId,
            siteId: companyA.sites.showroom.id,
            grade: StockGrade.GOOD,
            qty: "-10",
          },
        ],
      });
    expect(showroomIssueRes.status).toBe(201);
    expect(showroomIssueRes.body["userId"]).toBe(companyA.users.showroomStaff.id);

    const balancesAfterAssignedWrites = await withCompany(appPrisma, companyA.companyId, async (tx) => {
      const yardBalance = await tx.stockBalance.findFirstOrThrow({
        where: {
          companyId: companyA.companyId,
          itemId: companyA.items.secondaryItemId,
          siteId: companyA.sites.yard.id,
          grade: StockGrade.GOOD,
        },
      });
      const showroomBalance = await tx.stockBalance.findFirstOrThrow({
        where: {
          companyId: companyA.companyId,
          itemId: companyA.items.secondaryItemId,
          siteId: companyA.sites.showroom.id,
          grade: StockGrade.GOOD,
        },
      });
      const movementCount = await tx.movement.count({
        where: { companyId: companyA.companyId },
      });
      return {
        yardQty: yardBalance.qty.toFixed(),
        showroomQty: showroomBalance.qty.toFixed(),
        movementCount,
      };
    });
    expect(balancesAfterAssignedWrites).toEqual({
      yardQty: "125",
      showroomQty: "40",
      movementCount: 3,
    });

    // B. Unassigned same-company writes fail with 403 site_not_authorized (and zero partial commits)
    const yardReceiptAtShowroom = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokenAYard}`)
      .set("Idempotency-Key", `m7-unauth-rcpt-${randomUUID()}`)
      .send({
        type: MovementType.RECEIPT,
        reference: "M7-UNAUTH-RCPT",
        lines: [
          {
            itemId: companyA.items.secondaryItemId,
            siteId: companyA.sites.showroom.id,
            grade: StockGrade.GOOD,
            qty: "5",
          },
        ],
      });
    expect(yardReceiptAtShowroom.status).toBe(403);
    expect(yardReceiptAtShowroom.body["error"]).toBe("site_not_authorized");

    const yardIssueAtShowroom = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokenAYard}`)
      .set("Idempotency-Key", `m7-unauth-iss-${randomUUID()}`)
      .send({
        type: MovementType.ISSUE,
        reference: "M7-UNAUTH-ISS",
        lines: [
          {
            itemId: companyA.items.secondaryItemId,
            siteId: companyA.sites.showroom.id,
            grade: StockGrade.GOOD,
            qty: "-5",
          },
        ],
      });
    expect(yardIssueAtShowroom.status).toBe(403);
    expect(yardIssueAtShowroom.body["error"]).toBe("site_not_authorized");

    const mixedSiteMovement = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokenAYard}`)
      .set("Idempotency-Key", `m7-mixed-${randomUUID()}`)
      .send({
        type: MovementType.RECEIPT,
        reference: "M7-MIXED-SITE-SHOULD-ROLLBACK",
        lines: [
          {
            itemId: companyA.items.secondaryItemId,
            siteId: companyA.sites.yard.id,
            grade: StockGrade.GOOD,
            qty: "15",
          },
          {
            itemId: companyA.items.secondaryItemId,
            siteId: companyA.sites.showroom.id,
            grade: StockGrade.GOOD,
            qty: "15",
          },
        ],
      });
    expect(mixedSiteMovement.status).toBe(403);
    expect(mixedSiteMovement.body["error"]).toBe("site_not_authorized");

    // Confirm zero partial movements or yard/showroom balance changes after rejected writes.
    const balancesAfterRejectedWrites = await withCompany(appPrisma, companyA.companyId, async (tx) => {
      const yardBalance = await tx.stockBalance.findFirstOrThrow({
        where: {
          companyId: companyA.companyId,
          itemId: companyA.items.secondaryItemId,
          siteId: companyA.sites.yard.id,
          grade: StockGrade.GOOD,
        },
      });
      const showroomBalance = await tx.stockBalance.findFirstOrThrow({
        where: {
          companyId: companyA.companyId,
          itemId: companyA.items.secondaryItemId,
          siteId: companyA.sites.showroom.id,
          grade: StockGrade.GOOD,
        },
      });
      const movementCount = await tx.movement.count({
        where: { companyId: companyA.companyId },
      });
      return {
        yardQty: yardBalance.qty.toFixed(),
        showroomQty: showroomBalance.qty.toFixed(),
        movementCount,
      };
    });
    expect(balancesAfterRejectedWrites).toEqual({
      yardQty: "125",
      showroomQty: "40",
      movementCount: 3,
    });

    // C. Cross-company and mismatched-location writes return 404 (not 403)
    const crossCompanySiteWrite = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokenBYard}`)
      .set("Idempotency-Key", `m7-cross-site-${randomUUID()}`)
      .send({
        type: MovementType.RECEIPT,
        lines: [
          {
            itemId: companyB.items.primaryItemId,
            siteId: companyA.sites.yard.id,
            grade: StockGrade.GOOD,
            qty: "10",
          },
        ],
      });
    expect(crossCompanySiteWrite.status).toBe(404);
    expect(crossCompanySiteWrite.body["error"]).toBe("not_found");

    const crossCompanyLocationWrite = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokenBYard}`)
      .set("Idempotency-Key", `m7-cross-loc-${randomUUID()}`)
      .send({
        type: MovementType.RECEIPT,
        lines: [
          {
            itemId: companyB.items.primaryItemId,
            siteId: companyB.sites.yard.id,
            locationId: companyA.sites.yard.mainLocationId,
            grade: StockGrade.GOOD,
            qty: "10",
          },
        ],
      });
    expect(crossCompanyLocationWrite.status).toBe(404);
    expect(crossCompanyLocationWrite.body["error"]).toBe("not_found");

    const mismatchedOwnSiteLocationWrite = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokenAYard}`)
      .set("Idempotency-Key", `m7-mismatch-loc-${randomUUID()}`)
      .send({
        type: MovementType.RECEIPT,
        lines: [
          {
            itemId: companyA.items.secondaryItemId,
            siteId: companyA.sites.yard.id,
            locationId: companyA.sites.showroom.mainLocationId,
            grade: StockGrade.GOOD,
            qty: "10",
          },
        ],
      });
    expect(mismatchedOwnSiteLocationWrite.status).toBe(404);
    expect(mismatchedOwnSiteLocationWrite.body["error"]).toBe("not_found");

    // D. Read/write permission separation: SHOWROOM_STAFF reads unassigned yard (200) but cannot write there (403)
    const showroomReadsYard = await request(app)
      .get(`/api/v1/stock?productId=${companyA.items.secondaryItemId}&siteId=${companyA.sites.yard.id}`)
      .set("Authorization", `Bearer ${tokenAShowroom}`);
    expect(showroomReadsYard.status).toBe(200);
    expect(showroomReadsYard.body).toMatchObject({
      companyId: companyA.companyId,
      productId: companyA.items.secondaryItemId,
      available: "125",
      bySite: [
        {
          siteId: companyA.sites.yard.id,
          available: "125",
        },
      ],
    });

    const showroomWritesYard = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokenAShowroom}`)
      .set("Idempotency-Key", `m7-showroom-yard-${randomUUID()}`)
      .send({
        type: MovementType.ISSUE,
        lines: [
          {
            itemId: companyA.items.secondaryItemId,
            siteId: companyA.sites.yard.id,
            grade: StockGrade.GOOD,
            qty: "-5",
          },
        ],
      });
    expect(showroomWritesYard.status).toBe(403);
    expect(showroomWritesYard.body["error"]).toBe("site_not_authorized");

    // F. Restricted stockroom_app RLS hides Company A ledger & balances from unscoped and Company B queries
    expect(await appPrisma.movement.findMany()).toEqual([]);
    expect(await appPrisma.movementLine.findMany()).toEqual([]);
    expect(await appPrisma.stockBalance.findMany()).toEqual([]);

    const rlsCompanyBView = await withCompany(appPrisma, companyB.companyId, async (tx) => {
      const movements = await tx.movement.findMany();
      const movementLines = await tx.movementLine.findMany();
      const stockBalances = await tx.stockBalance.findMany();
      const crossMovements = await tx.movement.findMany({ where: { companyId: companyA.companyId } });
      const crossLines = await tx.movementLine.findMany({ where: { companyId: companyA.companyId } });
      const crossBalances = await tx.stockBalance.findMany({ where: { companyId: companyA.companyId } });
      return { movements, movementLines, stockBalances, crossMovements, crossLines, crossBalances };
    });

    expect(rlsCompanyBView.movements.map((m) => m.id)).toEqual([openingBMovementId]);
    expect(rlsCompanyBView.movements.some((m) => m.id === openingAMovementId)).toBe(false);
    expect(rlsCompanyBView.movementLines.every((l) => l.companyId === companyB.companyId)).toBe(true);
    expect(rlsCompanyBView.stockBalances).toHaveLength(1);
    expect(rlsCompanyBView.stockBalances[0]?.companyId).toBe(companyB.companyId);
    expect(rlsCompanyBView.stockBalances[0]?.qty.toFixed()).toBe("40");
    expect(rlsCompanyBView.crossMovements).toEqual([]);
    expect(rlsCompanyBView.crossLines).toEqual([]);
    expect(rlsCompanyBView.crossBalances).toEqual([]);
  });
});
