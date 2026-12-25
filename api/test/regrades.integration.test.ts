import { randomUUID } from "node:crypto";
import type { Redis as RedisClient } from "ioredis";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadEnv } from "../src/config/env.js";
import {
  MovementType,
  RegradeStatus,
  StockGrade,
  type PrismaClient,
} from "../src/generated/prisma/client.js";
import { createAdminPrisma } from "../src/lib/prisma.js";
import { createRedis } from "../src/lib/redis.js";
import { withCompany } from "../src/lib/with-company.js";
import { createAuthenticateMiddleware } from "../src/modules/auth/middleware.js";
import type { StockChangedEvent } from "../src/modules/ledger/types.js";
import {
  createRestrictedTestAppClient,
  createTwoCompanyFixture,
  getFixtureRateLimitKeys,
  type CompanyFixture,
  type TwoCompanyFixture,
} from "./two-company-fixture.js";

const TEST_JWT_SECRET = "week4_regrades_integration_secret_at_least_32_bytes";

const env = loadEnv();
const adminPrisma = createAdminPrisma(env.DATABASE_URL);
const redis: RedisClient = createRedis(env.REDIS_URL);

let appPrisma!: PrismaClient;
let disconnectAppPrisma: () => Promise<void> = async () => undefined;
let fixture!: TwoCompanyFixture;

const emittedEvents: StockChangedEvent[] = [];

function makeTestApp() {
  const authenticate = createAuthenticateMiddleware({
    appPrisma,
    redis,
    jwtOptions: { secret: TEST_JWT_SECRET, expiresIn: "1h" },
  });

  return createApp({
    corsOrigins: [],
    probes: {
      database: () => adminPrisma.$queryRaw`SELECT 1`,
      redis: () => redis.ping(),
    },
    auth: {
      appPrisma,
      redis,
      jwtOptions: { secret: TEST_JWT_SECRET, expiresIn: "1h" },
      rateLimitConfig: { perIp: { windowMs: 60_000, maxAttempts: 1000 } },
    },
    regrades: {
      prisma: appPrisma,
      authenticate,
      onStockChanged: (events: StockChangedEvent[]) => {
        emittedEvents.push(...events);
      },
    },
    transfers: {
      prisma: appPrisma,
      authenticate,
    },
    ledger: {
      prisma: appPrisma,
      authenticate,
    },
  });
}

async function loginAs(app: ReturnType<typeof makeTestApp>, login: string, password: string): Promise<string> {
  const res = await request(app).post("/api/v1/auth/login").send({ login, password });
  expect(res.status).toBe(200);
  return res.body.token as string;
}

describe("Module 1 (BRD R36): Stock Regrade & Approval PostgreSQL Integration & RLS", () => {
  let tokenAdminA = "";
  let tokenYardA = "";
  let tokenShowroomA = "";
  let tokenAdminB = "";

  let boxItemAId = "";
  let kgItemAId = "";
  let ltrItemAId = "";

  const createdRateLimitKeys = new Set<string>();

  beforeAll(async () => {
    const restricted = await createRestrictedTestAppClient(adminPrisma, env);
    appPrisma = restricted.appPrisma;
    disconnectAppPrisma = restricted.disconnect;

    fixture = await createTwoCompanyFixture(adminPrisma);
    for (const key of getFixtureRateLimitKeys(fixture)) {
      createdRateLimitKeys.add(key);
    }

    await adminPrisma.unit.createMany({
      data: [
        { code: "BOX", name: "Box" },
        { code: "KG", name: "Kilogram" },
        { code: "LTR", name: "Litre" },
      ],
      skipDuplicates: true,
    });

    // Create BOX, KG, and LTR items in Company A for all three Rule 7 thresholds.
    const boxItemA = await adminPrisma.item.create({
      data: {
        companyId: fixture.companyA.companyId,
        code: `BOX-A-${randomUUID().slice(0, 6)}`,
        name: "Tile 600x600",
        categoryId: fixture.companyA.items.categoryId,
        brandId: fixture.companyA.items.brandId,
        baseUnit: "BOX",
        tracksPieces: false,
        active: true,
      },
    });
    boxItemAId = boxItemA.id;

    const kgItemA = await adminPrisma.item.create({
      data: {
        companyId: fixture.companyA.companyId,
        code: `KG-A-${randomUUID().slice(0, 6)}`,
        name: "TMT Steel Bar",
        categoryId: fixture.companyA.items.categoryId,
        brandId: fixture.companyA.items.brandId,
        baseUnit: "KG",
        tracksPieces: false,
        active: true,
      },
    });
    kgItemAId = kgItemA.id;

    const ltrItemA = await adminPrisma.item.create({
      data: {
        companyId: fixture.companyA.companyId,
        code: `LTR-A-${randomUUID().slice(0, 6)}`,
        name: "Epoxy Paint",
        categoryId: fixture.companyA.items.categoryId,
        brandId: fixture.companyA.items.brandId,
        baseUnit: "LTR",
        tracksPieces: false,
        active: true,
      },
    });
    ltrItemAId = ltrItemA.id;

    const app = makeTestApp();
    tokenAdminA = await loginAs(app, fixture.companyA.users.admin.login, fixture.companyA.users.admin.password);
    tokenYardA = await loginAs(app, fixture.companyA.users.yardSupervisor.login, fixture.companyA.users.yardSupervisor.password);
    tokenShowroomA = await loginAs(app, fixture.companyA.users.showroomStaff.login, fixture.companyA.users.showroomStaff.password);
    tokenAdminB = await loginAs(app, fixture.companyB.users.admin.login, fixture.companyB.users.admin.password);
  });

  afterAll(async () => {
    const keysToDelete: string[] = [];
    for (const company of [fixture?.companyA, fixture?.companyB]) {
      if (!company) continue;
      for (const user of Object.values(company.users)) {
        keysToDelete.push(`auth:ctx:${company.companyId}:${user.id}`);
        keysToDelete.push(`auth:rl:login:user:${user.login.toLowerCase()}`);
      }
    }
    try {
      if (createdRateLimitKeys.size > 0) await redis.del(...createdRateLimitKeys);
      if (keysToDelete.length > 0) await redis.del(...keysToDelete);
      if (fixture) {
        for (const company of [fixture.companyA, fixture.companyB]) {
          await adminPrisma.regradeRequest.deleteMany({ where: { companyId: company.companyId } });
        }
        await fixture.cleanup();
      }
    } finally {
      await Promise.allSettled([redis.quit(), disconnectAppPrisma(), adminPrisma.$disconnect()]);
    }
  });

  async function seedCostedGoodStock(
    company: CompanyFixture,
    itemId: string,
    qty: string,
    unitCost: string,
    pieces?: number,
  ) {
    const app = makeTestApp();
    const token = await loginAs(app, company.users.admin.login, company.users.admin.password);
    const res = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${token}`)
      .send({
        type: MovementType.RECEIPT,
        lines: [
          {
            itemId,
            siteId: company.sites.yard.id,
            locationId: company.sites.yard.mainLocationId,
            qty,
            ...(pieces !== undefined ? { pieces } : {}),
            unitCost,
          },
        ],
      });
    expect(res.status).toBe(201);
  }

  it("blocks direct REGRADE on POST /api/v1/movements while keeping other movement types functional", async () => {
    const app = makeTestApp();
    const blocked = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokenAdminA}`)
      .send({
        type: MovementType.REGRADE,
        itemId: boxItemAId,
        siteId: fixture.companyA.sites.yard.id,
        qty: "-1",
      });
    expect(blocked.status).toBe(400);
    expect(blocked.body.error).toBe("regrade_via_regrades_only");

    await seedCostedGoodStock(fixture.companyA, boxItemAId, "100", "200");
  });

  it("auto-approves within-limit regrades, escalates over-limit requests to PENDING, and preserves 100% cost on admin approval", async () => {
    const app = makeTestApp();
    emittedEvents.length = 0;

    // Seed 50 BOX @ 200 -> total cost 10,000, add another 10 BOX @ 200 -> total 160 BOX (already 100 above) = 160 BOX
    // First test immediate auto-approval for <= 20 BOX & <= Rs. 10,000 by Yard Supervisor
    const autoRes = await request(app)
      .post("/api/v1/regrades")
      .set("Authorization", `Bearer ${tokenYardA}`)
      .send({
        itemId: boxItemAId,
        siteId: fixture.companyA.sites.yard.id,
        locationId: fixture.companyA.sites.yard.mainLocationId,
        toGrade: StockGrade.SECONDS,
        qty: "10",
        reasonCode: "BREAKAGE",
      });
    expect(autoRes.status).toBe(201);
    expect(autoRes.body.regrade.status).toBe(RegradeStatus.APPROVED);
    expect(autoRes.body.regrade.costValue).toBe("2000.0000");
    expect(autoRes.body.movement.type).toBe(MovementType.REGRADE);
    expect(emittedEvents.length).toBeGreaterThanOrEqual(1);

    // Next: > 20 BOX -> saved as PENDING, GOOD stock unchanged
    const pendingRes = await request(app)
      .post("/api/v1/regrades")
      .set("Authorization", `Bearer ${tokenYardA}`)
      .send({
        itemId: boxItemAId,
        siteId: fixture.companyA.sites.yard.id,
        locationId: fixture.companyA.sites.yard.mainLocationId,
        toGrade: StockGrade.SCRAP,
        qty: "25",
        reasonCode: "BREAKAGE",
      });
    expect(pendingRes.status).toBe(201);
    expect(pendingRes.body.regrade.status).toBe(RegradeStatus.PENDING);
    expect(pendingRes.body.regrade.boxQty).toBe("25");
    expect(pendingRes.body.regrade.costValue).toBe("5000.0000");
    expect(pendingRes.body.movement).toBeNull();

    // Non-admin approval / rejection denied with 403; SHOWROOM_STAFF create denied with 403
    await request(app)
      .post(`/api/v1/regrades/${pendingRes.body.regrade.id}/approve`)
      .set("Authorization", `Bearer ${tokenYardA}`)
      .send({})
      .expect(403);
    await request(app)
      .post("/api/v1/regrades")
      .set("Authorization", `Bearer ${tokenShowroomA}`)
      .send({
        itemId: boxItemAId,
        siteId: fixture.companyA.sites.showroom.id,
        toGrade: StockGrade.SECONDS,
        qty: "1",
        reasonCode: "BREAKAGE",
      })
      .expect(403);

    // Admin approves concurrently -> exactly one 200 and one 409, single movement created
    const [a1, a2] = await Promise.all([
      request(app)
        .post(`/api/v1/regrades/${pendingRes.body.regrade.id}/approve`)
        .set("Authorization", `Bearer ${tokenAdminA}`)
        .send({}),
      request(app)
        .post(`/api/v1/regrades/${pendingRes.body.regrade.id}/approve`)
        .set("Authorization", `Bearer ${tokenAdminA}`)
        .send({}),
    ]);
    expect([a1.status, a2.status].sort()).toEqual([200, 409]);

    const approvedBody = a1.status === 200 ? a1.body : a2.body;
    expect(approvedBody.regrade.status).toBe(RegradeStatus.APPROVED);
    expect(approvedBody.regrade.approvedBy).toBe(fixture.companyA.users.admin.id);

    const scrapBal = await adminPrisma.stockBalance.findFirstOrThrow({
      where: {
        companyId: fixture.companyA.companyId,
        itemId: boxItemAId,
        siteId: fixture.companyA.sites.yard.id,
        locationId: fixture.companyA.sites.yard.mainLocationId,
        grade: StockGrade.SCRAP,
      },
    });
    expect(scrapBal.qty.toFixed(3)).toBe("25.000");
    expect(scrapBal.costValue.toFixed(4)).toBe("5000.0000");
  });

  it("blocks approval when stock becomes reserved and rejects requests cleanly", async () => {
    const app = makeTestApp();

    // Pending request for 30 BOX (65 GOOD remain after previous test: 100 - 10 - 25 = 65)
    const pending = await request(app)
      .post("/api/v1/regrades")
      .set("Authorization", `Bearer ${tokenYardA}`)
      .send({
        itemId: boxItemAId,
        siteId: fixture.companyA.sites.yard.id,
        locationId: fixture.companyA.sites.yard.mainLocationId,
        toGrade: StockGrade.SECONDS,
        qty: "30",
        reasonCode: "BREAKAGE",
      });
    expect(pending.status).toBe(201);
    const regradeId = pending.body.regrade.id as string;

    // Reserve 50 BOX via transfers/reservations -> only 15 unreserved -> approval returns 409 stock_reserved
    const resRes = await request(app)
      .post("/api/v1/reservations")
      .set("Authorization", `Bearer ${tokenYardA}`)
      .send({
        projectId: "PROJ-R36",
        fromSiteId: fixture.companyA.sites.yard.id,
        lines: [
          {
            itemId: boxItemAId,
            fromLocationId: fixture.companyA.sites.yard.mainLocationId,
            qty: "50",
          },
        ],
      });
    expect(resRes.status).toBe(201);

    const conflictRes = await request(app)
      .post(`/api/v1/regrades/${regradeId}/approve`)
      .set("Authorization", `Bearer ${tokenAdminA}`)
      .send({});
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.error).toBe("stock_reserved");

    // Admin rejects the still-pending request
    const rejectRes = await request(app)
      .post(`/api/v1/regrades/${regradeId}/reject`)
      .set("Authorization", `Bearer ${tokenAdminA}`)
      .send({ reason: "Stock reserved for project PROJ-R36" });
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.body.regrade.status).toBe(RegradeStatus.REJECTED);
  });

  it("enforces strict cross-company 404 isolation and PostgreSQL RLS on regrade_request", async () => {
    const app = makeTestApp();
    const listA = await request(app).get("/api/v1/regrades").set("Authorization", `Bearer ${tokenAdminA}`);
    expect(listA.status).toBe(200);
    const companyARegradeId = listA.body.regrades[0].id as string;

    // Company B gets empty list and 404 on Company A regrade ID
    const listB = await request(app).get("/api/v1/regrades").set("Authorization", `Bearer ${tokenAdminB}`);
    expect(listB.status).toBe(200);
    expect(listB.body.regrades).toEqual([]);

    await request(app)
      .get(`/api/v1/regrades/${companyARegradeId}`)
      .set("Authorization", `Bearer ${tokenAdminB}`)
      .expect(404);
    await request(app)
      .post(`/api/v1/regrades/${companyARegradeId}/approve`)
      .set("Authorization", `Bearer ${tokenAdminB}`)
      .send({})
      .expect(404);
    await request(app)
      .post(`/api/v1/regrades/${companyARegradeId}/reject`)
      .set("Authorization", `Bearer ${tokenAdminB}`)
      .send({ reason: "Cross tenant" })
      .expect(404);

    // Direct PostgreSQL RLS under stockroom_app: unscoped returns 0, Company B returns 0, DELETE denied
    expect(await appPrisma.regradeRequest.findMany()).toEqual([]);
    const bView = await withCompany(appPrisma, fixture.companyB.companyId, (tx) =>
      tx.regradeRequest.findMany({ where: { id: companyARegradeId } }),
    );
    expect(bView).toEqual([]);

    await expect(
      withCompany(appPrisma, fixture.companyA.companyId, (tx) =>
        tx.regradeRequest.deleteMany({ where: { id: companyARegradeId } }),
      ),
    ).rejects.toThrow();
  });

  it("enforces exact Rule 7 boundaries for 100 KG and Rs. 10,000 against PostgreSQL", async () => {
    const app = makeTestApp();
    await seedCostedGoodStock(fixture.companyA, kgItemAId, "250", "10");
    await seedCostedGoodStock(fixture.companyA, ltrItemAId, "10", "5000");

    // Exactly 100 KG -> auto-approved
    const kgExact = await request(app)
      .post("/api/v1/regrades")
      .set("Authorization", `Bearer ${tokenYardA}`)
      .send({
        itemId: kgItemAId,
        siteId: fixture.companyA.sites.yard.id,
        locationId: fixture.companyA.sites.yard.mainLocationId,
        toGrade: StockGrade.SECONDS,
        qty: "100",
        reasonCode: "BREAKAGE",
      });
    expect(kgExact.status).toBe(201);
    expect(kgExact.body.regrade.status).toBe(RegradeStatus.APPROVED);

    // 100.001 KG -> PENDING
    const kgOver = await request(app)
      .post("/api/v1/regrades")
      .set("Authorization", `Bearer ${tokenYardA}`)
      .send({
        itemId: kgItemAId,
        siteId: fixture.companyA.sites.yard.id,
        locationId: fixture.companyA.sites.yard.mainLocationId,
        toGrade: StockGrade.SCRAP,
        qty: "100.001",
        reasonCode: "BREAKAGE",
      });
    expect(kgOver.status).toBe(201);
    expect(kgOver.body.regrade.status).toBe(RegradeStatus.PENDING);

    // Exactly Rs. 10,000 (2 LTR @ 5000) -> auto-approved
    const costExact = await request(app)
      .post("/api/v1/regrades")
      .set("Authorization", `Bearer ${tokenYardA}`)
      .send({
        itemId: ltrItemAId,
        siteId: fixture.companyA.sites.yard.id,
        locationId: fixture.companyA.sites.yard.mainLocationId,
        toGrade: StockGrade.SECONDS,
        qty: "2",
        reasonCode: "OTHER",
        note: "Damaged seal",
      });
    expect(costExact.status).toBe(201);
    expect(costExact.body.regrade.status).toBe(RegradeStatus.APPROVED);
    expect(costExact.body.regrade.costValue).toBe("10000.0000");

    // 3 LTR @ 5000 = Rs. 15,000 -> PENDING
    const costOver = await request(app)
      .post("/api/v1/regrades")
      .set("Authorization", `Bearer ${tokenYardA}`)
      .send({
        itemId: ltrItemAId,
        siteId: fixture.companyA.sites.yard.id,
        locationId: fixture.companyA.sites.yard.mainLocationId,
        toGrade: StockGrade.SCRAP,
        qty: "3",
        reasonCode: "BREAKAGE",
      });
    expect(costOver.status).toBe(201);
    expect(costOver.body.regrade.status).toBe(RegradeStatus.PENDING);
    expect(costOver.body.regrade.costValue).toBe("15000.0000");
  });
});
