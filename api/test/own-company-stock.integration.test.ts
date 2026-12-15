import { randomUUID } from "node:crypto";
import type { Redis as RedisClient } from "ioredis";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadEnv } from "../src/config/env.js";
import {
  MovementType,
  SiteKind,
  StockGrade,
  UserRole,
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

describe("Module 2 – Authenticated Own-Company Stock Access (PostgreSQL + RLS + Redis)", () => {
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

  it("authenticates Company A admin via POST /api/v1/auth/login, creates stock via POST /api/v1/movements, and retrieves own-company stock via GET /api/v1/stock", async () => {
    const app = buildFullApp();
    const { companyA } = fixture;

    // 1. Authenticate Company A administrator using real login API
    const loginRes = await fixture.loginUser(app, companyA.users.admin);
    expect(loginRes.status).toBe(200);
    expect(loginRes.body["tokenType"]).toBe("Bearer");
    expect(loginRes.token).toEqual(expect.any(String));
    expect(loginRes.body["user"]).toMatchObject({
      id: companyA.users.admin.id,
      companyId: companyA.companyId,
      role: UserRole.ADMINISTRATOR,
    });
    const adminToken = loginRes.token!;

    // 2. Create opening stock for Company A's steel item using POST /api/v1/movements
    const createRes = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("Idempotency-Key", `mod2-open-${randomUUID()}`)
      .send({
        type: MovementType.OPENING,
        reference: "OPEN-KBM-001",
        lines: [
          {
            itemId: companyA.items.primaryItemId,
            siteId: companyA.sites.yard.id,
            grade: StockGrade.GOOD,
            qty: "100",
            pieces: 10,
          },
        ],
      });

    expect(createRes.status).toBe(201);
    expect(createRes.body).toMatchObject({
      companyId: companyA.companyId,
      userId: companyA.users.admin.id,
      type: MovementType.OPENING,
      reference: "OPEN-KBM-001",
    });

    // 3. Retrieve own-company stock through GET /api/v1/stock?productId=
    const stockRes = await request(app)
      .get(`/api/v1/stock?productId=${companyA.items.primaryItemId}`)
      .set("Authorization", `Bearer ${adminToken}`);

    expect(stockRes.status).toBe(200);
    expect(stockRes.body).toEqual({
      companyId: companyA.companyId,
      productId: companyA.items.primaryItemId,
      item: {
        id: companyA.items.primaryItemId,
        code: companyA.items.primaryItemCode,
        name: "TMT Bar 12mm Fe500D",
        baseUnit: companyA.items.unitCode,
        tracksPieces: true,
      },
      hiddenBuckets: 0,
      available: "100",
      seconds: "0",
      scrap: "0",
      inTransit: "0",
      bySite: [
        {
          siteId: companyA.sites.yard.id,
          siteCode: "UK-01",
          siteName: "Ukkadam Yard",
          siteKind: SiteKind.YARD,
          available: "100",
          good: "100",
          seconds: "0",
          scrap: "0",
        },
      ],
      buckets: [
        {
          siteId: companyA.sites.yard.id,
          siteCode: "UK-01",
          siteName: "Ukkadam Yard",
          siteKind: SiteKind.YARD,
          locationId: companyA.sites.yard.mainLocationId,
          locationCode: "MAIN",
          grade: StockGrade.GOOD,
          lengthMm: 0,
          qty: "100",
          pieces: 10,
        },
      ],
    });
  });

  it("authenticates Company A yard supervisor, records a receipt via POST /api/v1/movements, and retrieves site-filtered own stock", async () => {
    const app = buildFullApp();
    const { companyA } = fixture;

    const loginRes = await fixture.loginUser(app, companyA.users.yardSupervisor);
    expect(loginRes.status).toBe(200);
    expect(loginRes.token).toEqual(expect.any(String));
    expect(loginRes.body["user"]).toMatchObject({
      id: companyA.users.yardSupervisor.id,
      companyId: companyA.companyId,
      role: UserRole.YARD_SUPERVISOR,
      siteIds: [companyA.sites.yard.id],
    });
    const yardToken = loginRes.token!;

    const receiptRes = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${yardToken}`)
      .set("Idempotency-Key", `mod2-rcpt-${randomUUID()}`)
      .send({
        type: MovementType.RECEIPT,
        reference: "GRN-KBM-002",
        lines: [
          {
            itemId: companyA.items.secondaryItemId,
            siteId: companyA.sites.yard.id,
            grade: StockGrade.GOOD,
            qty: "50",
          },
          {
            itemId: companyA.items.secondaryItemId,
            siteId: companyA.sites.yard.id,
            grade: StockGrade.SECONDS,
            qty: "5",
          },
        ],
      });

    expect(receiptRes.status).toBe(201);
    expect(receiptRes.body["companyId"]).toBe(companyA.companyId);
    expect(receiptRes.body["userId"]).toBe(companyA.users.yardSupervisor.id);

    const stockRes = await request(app)
      .get(
        `/api/v1/stock?productId=${companyA.items.secondaryItemId}&siteId=${companyA.sites.yard.id}`,
      )
      .set("Authorization", `Bearer ${yardToken}`);

    expect(stockRes.status).toBe(200);
    expect(stockRes.body).toMatchObject({
      companyId: companyA.companyId,
      productId: companyA.items.secondaryItemId,
      item: {
        id: companyA.items.secondaryItemId,
        code: companyA.items.secondaryItemCode,
        name: "Cement PPC 50kg",
        baseUnit: companyA.items.unitCode,
        tracksPieces: false,
      },
      available: "50",
      seconds: "5",
      scrap: "0",
      inTransit: "0",
      bySite: [
        {
          siteId: companyA.sites.yard.id,
          siteCode: "UK-01",
          siteName: "Ukkadam Yard",
          siteKind: SiteKind.YARD,
          available: "50",
          good: "50",
          seconds: "5",
          scrap: "0",
        },
      ],
    });
    expect(stockRes.body.buckets).toEqual([
      {
        siteId: companyA.sites.yard.id,
        siteCode: "UK-01",
        siteName: "Ukkadam Yard",
        siteKind: SiteKind.YARD,
        locationId: companyA.sites.yard.mainLocationId,
        locationCode: "MAIN",
        grade: StockGrade.GOOD,
        lengthMm: 0,
        qty: "50",
        pieces: 0,
      },
      {
        siteId: companyA.sites.yard.id,
        siteCode: "UK-01",
        siteName: "Ukkadam Yard",
        siteKind: SiteKind.YARD,
        locationId: companyA.sites.yard.mainLocationId,
        locationCode: "MAIN",
        grade: StockGrade.SECONDS,
        lengthMm: 0,
        qty: "5",
        pieces: 0,
      },
    ]);

    // Confirm transactional StockBalance rows under RLS belong strictly to Company A
    const balancesA = await withCompany(appPrisma, companyA.companyId, (tx) =>
      tx.stockBalance.findMany({
        where: { itemId: companyA.items.secondaryItemId },
        orderBy: { grade: "asc" },
      }),
    );
    expect(balancesA.every((b) => b.companyId === companyA.companyId)).toBe(true);
    expect(balancesA.map((b) => ({ grade: b.grade, qty: b.qty.toString() }))).toEqual([
      { grade: StockGrade.GOOD, qty: "50" },
      { grade: StockGrade.SECONDS, qty: "5" },
    ]);
  });
});
