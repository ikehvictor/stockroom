import { randomBytes, randomUUID } from "node:crypto";
import type { Redis as RedisClient } from "ioredis";
import { SignJWT } from "jose";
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
import { createAdminPrisma, createAppPrisma } from "../src/lib/prisma.js";
import { createRedis } from "../src/lib/redis.js";
import { withCompany } from "../src/lib/with-company.js";
import { signAccessToken } from "../src/modules/auth/jwt.js";
import { createAuthenticateMiddleware } from "../src/modules/auth/middleware.js";
import { hashPassword } from "../src/modules/auth/password.js";
import {
  postMovement,
  reconcileStockBalances,
} from "../src/modules/ledger/service.js";
import type { StockChangedEvent } from "../src/modules/ledger/types.js";

const TEST_JWT_SECRET = "stage6_ledger_integration_jwt_secret_at_least_32_bytes";

const env = loadEnv();
const adminPrisma = createAdminPrisma(env.DATABASE_URL);
const redis: RedisClient = createRedis(env.REDIS_URL);

let appPrisma!: PrismaClient;
let tempLoginRoleName: string | null = null;

interface TenantFixture {
  companyId: string;
  userId: string;
  otherUserId: string;
  showroomUserId: string;
  multiSiteUserId: string;
  noSiteUserId: string;
  inactiveUserId: string;
  userLogin: string;
  yardSiteId: string;
  yardMainLocId: string;
  yardBay2LocId: string;
  showroomSiteId: string;
  showroomMainLocId: string;
  transitSiteId: string;
  transitMainLocId: string;
  inactiveSiteId: string;
  itemAId: string;
  itemBId: string;
}

const emittedEvents: StockChangedEvent[] = [];

async function seedTenant(prefix: string): Promise<TenantFixture> {
  const suffix = randomUUID();
  const company = await adminPrisma.company.create({
    data: { name: `${prefix}-Company-${suffix}`, active: true },
  });
  const unitCode = `KG_${prefix}_${suffix.slice(0, 6)}`.toUpperCase();
  await adminPrisma.unit.create({ data: { code: unitCode, name: "Kilogram" } });

  const category = await adminPrisma.category.create({
    data: { companyId: company.id, name: `Steel-${prefix}` },
  });
  const brand = await adminPrisma.brand.create({
    data: { companyId: company.id, name: `Brand-${prefix}` },
  });

  const passwordHash = await hashPassword("Ledger!Stage6");
  const userLogin = `${prefix.toLowerCase()}-admin-${suffix}`;

  const [user, otherUser, showroomUser, multiSiteUser, noSiteUser, inactiveUser] =
    await Promise.all([
      adminPrisma.appUser.create({
        data: {
          companyId: company.id,
          name: `${prefix} Admin`,
          login: userLogin,
          passwordHash,
          role: UserRole.ADMINISTRATOR,
          active: true,
        },
      }),
      adminPrisma.appUser.create({
        data: {
          companyId: company.id,
          name: `${prefix} Yard`,
          login: `${prefix.toLowerCase()}-yard-${suffix}`,
          passwordHash,
          role: UserRole.YARD_SUPERVISOR,
          active: true,
        },
      }),
      adminPrisma.appUser.create({
        data: {
          companyId: company.id,
          name: `${prefix} Showroom`,
          login: `${prefix.toLowerCase()}-showroom-${suffix}`,
          passwordHash,
          role: UserRole.SHOWROOM_STAFF,
          active: true,
        },
      }),
      adminPrisma.appUser.create({
        data: {
          companyId: company.id,
          name: `${prefix} MultiSite`,
          login: `${prefix.toLowerCase()}-multi-${suffix}`,
          passwordHash,
          role: UserRole.YARD_SUPERVISOR,
          active: true,
        },
      }),
      adminPrisma.appUser.create({
        data: {
          companyId: company.id,
          name: `${prefix} NoSite`,
          login: `${prefix.toLowerCase()}-nosite-${suffix}`,
          passwordHash,
          role: UserRole.VIEWER,
          active: true,
        },
      }),
      adminPrisma.appUser.create({
        data: {
          companyId: company.id,
          name: `${prefix} Inactive`,
          login: `${prefix.toLowerCase()}-inactive-${suffix}`,
          passwordHash,
          role: UserRole.YARD_SUPERVISOR,
          active: false,
        },
      }),
    ]);

  const yardSite = await adminPrisma.site.create({
    data: {
      companyId: company.id,
      code: `UK-${prefix}`,
      name: "Ukkadam Yard",
      kind: SiteKind.YARD,
      hasWeighbridge: true,
      active: true,
    },
  });
  const [yardMainLoc, yardBay2Loc] = await Promise.all([
    adminPrisma.location.create({
      data: { companyId: company.id, siteId: yardSite.id, code: "MAIN" },
    }),
    adminPrisma.location.create({
      data: { companyId: company.id, siteId: yardSite.id, code: "BAY-2" },
    }),
  ]);

  const showroomSite = await adminPrisma.site.create({
    data: {
      companyId: company.id,
      code: `GP-${prefix}`,
      name: "Gandhipuram Showroom",
      kind: SiteKind.SHOWROOM,
      active: true,
    },
  });
  const showroomMainLoc = await adminPrisma.location.create({
    data: { companyId: company.id, siteId: showroomSite.id, code: "MAIN" },
  });

  const transitSite = await adminPrisma.site.create({
    data: {
      companyId: company.id,
      code: `TR-${prefix}`,
      name: "In Transit",
      kind: SiteKind.TRANSIT,
      active: true,
    },
  });
  const transitMainLoc = await adminPrisma.location.create({
    data: { companyId: company.id, siteId: transitSite.id, code: "MAIN" },
  });

  const inactiveSite = await adminPrisma.site.create({
    data: {
      companyId: company.id,
      code: `OFF-${prefix}`,
      name: "Inactive Yard",
      kind: SiteKind.YARD,
      active: false,
    },
  });
  await adminPrisma.location.create({
    data: { companyId: company.id, siteId: inactiveSite.id, code: "MAIN" },
  });

  await adminPrisma.userSite.createMany({
    data: [
      { companyId: company.id, userId: otherUser.id, siteId: yardSite.id },
      // Intentionally link inactiveSite as well to verify inactive sites are excluded from allowedSiteIds.
      { companyId: company.id, userId: otherUser.id, siteId: inactiveSite.id },
      { companyId: company.id, userId: showroomUser.id, siteId: showroomSite.id },
      { companyId: company.id, userId: multiSiteUser.id, siteId: yardSite.id },
      { companyId: company.id, userId: multiSiteUser.id, siteId: showroomSite.id },
      { companyId: company.id, userId: inactiveUser.id, siteId: yardSite.id },
    ],
  });

  const [itemA, itemB] = await Promise.all([
    adminPrisma.item.create({
      data: {
        companyId: company.id,
        code: `ITEM-A-${prefix}`,
        name: "Item A",
        categoryId: category.id,
        brandId: brand.id,
        baseUnit: unitCode,
      },
    }),
    adminPrisma.item.create({
      data: {
        companyId: company.id,
        code: `ITEM-B-${prefix}`,
        name: "Item B",
        categoryId: category.id,
        brandId: brand.id,
        baseUnit: unitCode,
      },
    }),
  ]);

  return {
    companyId: company.id,
    userId: user.id,
    otherUserId: otherUser.id,
    showroomUserId: showroomUser.id,
    multiSiteUserId: multiSiteUser.id,
    noSiteUserId: noSiteUser.id,
    inactiveUserId: inactiveUser.id,
    userLogin,
    yardSiteId: yardSite.id,
    yardMainLocId: yardMainLoc.id,
    yardBay2LocId: yardBay2Loc.id,
    showroomSiteId: showroomSite.id,
    showroomMainLocId: showroomMainLoc.id,
    transitSiteId: transitSite.id,
    transitMainLocId: transitMainLoc.id,
    inactiveSiteId: inactiveSite.id,
    itemAId: itemA.id,
    itemBId: itemB.id,
  };
}

let tenantA!: TenantFixture;
let tenantB!: TenantFixture;
let inactiveCompanyId = "";
let inactiveCompanyUserId = "";
let tokens!: Record<string, string>;

function makeTestApp(customAppPrisma: PrismaClient | null = appPrisma) {
  const authenticate = createAuthenticateMiddleware({
    appPrisma: customAppPrisma,
    redis,
    jwtOptions: { secret: TEST_JWT_SECRET },
    cacheTtlSeconds: 0,
  });

  return createApp({
    corsOrigins: [],
    probes: { database: () => adminPrisma.$queryRaw`SELECT 1`, redis: () => redis.ping() },
    auth: {
      appPrisma: customAppPrisma,
      redis,
      jwtOptions: { secret: TEST_JWT_SECRET, expiresIn: "8h" },
      rateLimitConfig: {
        // Isolate from parallel integration suites hitting POST /auth/login from localhost IP.
        perIp: { windowMs: 60_000, maxAttempts: 1000 },
      },
    },
    ledger: {
      prisma: customAppPrisma,
      authenticate,
      onStockChanged: (events) => {
        emittedEvents.push(...events);
      },
    },
    counts: {
      prisma: customAppPrisma,
      authenticate,
    },
    transfers: {
      prisma: customAppPrisma,
      authenticate,
    },
  });
}

async function createIntegrationItem(
  tenant: TenantFixture,
  options: { name: string; tracksPieces?: boolean; lengthMm?: number },
) {
  const baseItem = await adminPrisma.item.findUnique({ where: { id: tenant.itemAId } });
  if (!baseItem) {
    throw new Error(`Could not find base item for company ${tenant.companyId}`);
  }
  return adminPrisma.item.create({
    data: {
      companyId: tenant.companyId,
      code: `IT-${randomUUID()}`,
      name: options.name,
      categoryId: baseItem.categoryId,
      brandId: baseItem.brandId,
      baseUnit: baseItem.baseUnit,
      tracksPieces: options.tracksPieces ?? false,
      lengthMm: options.lengthMm,
    },
  });
}

beforeAll(async () => {
  let appUrl = env.APP_DATABASE_URL?.trim();
  if (!appUrl) {
    const roles = await adminPrisma.$queryRaw<Array<{ rolname: string }>>`
      SELECT rolname FROM pg_roles WHERE rolname = 'stockroom_app'
    `;
    if (roles.length === 0) {
      throw new Error("Role stockroom_app must exist before running ledger integration tests");
    }
    const pw = randomBytes(24).toString("hex");
    const parsed = new URL(env.DATABASE_URL);
    tempLoginRoleName = `stockroom_app_ledger_${randomBytes(6).toString("hex")}`;
    await adminPrisma.$executeRawUnsafe(
      `CREATE ROLE "${tempLoginRoleName}" LOGIN PASSWORD '${pw}' NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOBYPASSRLS IN ROLE stockroom_app`,
    );
    parsed.username = tempLoginRoleName;
    parsed.password = pw;
    appUrl = parsed.toString();
  }

  appPrisma = createAppPrisma(appUrl);

  tenantA = await seedTenant(`TA${randomUUID().slice(0, 4)}`);
  tenantB = await seedTenant(`TB${randomUUID().slice(0, 4)}`);

  const inactiveCo = await adminPrisma.company.create({
    data: { name: `InactiveCo-${randomUUID()}`, active: false },
  });
  inactiveCompanyId = inactiveCo.id;
  const inactiveCoUser = await adminPrisma.appUser.create({
    data: {
      companyId: inactiveCo.id,
      name: "User In Inactive Co",
      login: `inact-co-${randomUUID()}`,
      passwordHash: await hashPassword("Ledger!Stage6"),
      role: UserRole.ADMINISTRATOR,
      active: true,
    },
  });
  inactiveCompanyUserId = inactiveCoUser.id;

  const sign = (userId: string, companyId: string, role: UserRole) =>
    signAccessToken({ userId, companyId, role }, { secret: TEST_JWT_SECRET });

  tokens = {
    a1: await sign(tenantA.userId, tenantA.companyId, UserRole.ADMINISTRATOR),
    aYard: await sign(tenantA.otherUserId, tenantA.companyId, UserRole.YARD_SUPERVISOR),
    aShowroom: await sign(tenantA.showroomUserId, tenantA.companyId, UserRole.SHOWROOM_STAFF),
    aMulti: await sign(tenantA.multiSiteUserId, tenantA.companyId, UserRole.YARD_SUPERVISOR),
    aNoSite: await sign(tenantA.noSiteUserId, tenantA.companyId, UserRole.VIEWER),
    aInactiveUser: await sign(tenantA.inactiveUserId, tenantA.companyId, UserRole.YARD_SUPERVISOR),
    inactiveCo: await sign(inactiveCompanyUserId, inactiveCompanyId, UserRole.ADMINISTRATOR),
    b1: await sign(tenantB.userId, tenantB.companyId, UserRole.ADMINISTRATOR),
  };
});

afterAll(async () => {
  if (inactiveCompanyId) {
    await adminPrisma.appUser.deleteMany({ where: { companyId: inactiveCompanyId } });
    await adminPrisma.company.deleteMany({ where: { id: inactiveCompanyId } });
  }
  await redis.quit();
  if (appPrisma) await appPrisma.$disconnect();
  if (tempLoginRoleName) {
    await adminPrisma.$executeRawUnsafe(`DROP ROLE IF EXISTS "${tempLoginRoleName}"`);
  }
  await adminPrisma.$disconnect();
});

describe("Module 3 – Stage 6 Authenticated Ledger & RLS Integration (PostgreSQL stockroom_app)", () => {
  it("protects all ledger endpoints with JWT auth while keeping login and health public", async () => {
    const app = makeTestApp();

    // Public endpoints work without Authorization header.
    const healthRes = await request(app).get("/api/v1/health");
    expect(healthRes.status).toBe(200);

    const loginRes = await request(app)
      .post("/api/v1/auth/login")
      .send({ login: tenantA.userLogin, password: "Ledger!Stage6" });
    expect(loginRes.status).toBe(200);
    const liveToken = loginRes.body.token as string;

    const nowSec = Math.floor(Date.now() / 1000);
    const expiredToken = await new SignJWT({
      companyId: tenantA.companyId,
      role: UserRole.ADMINISTRATOR,
    })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setSubject(tenantA.userId)
      .setIssuer("stockroom-api")
      .setAudience("stockroom-web")
      .setIssuedAt(nowSec - 120)
      .setExpirationTime(nowSec - 60)
      .sign(new TextEncoder().encode(TEST_JWT_SECRET));

    const unauthRequests = [
      request(app).get(`/api/v1/stock?productId=${tenantA.itemAId}`),
      request(app).post("/api/v1/movements").send({
        type: MovementType.OPENING,
        lines: [{ itemId: tenantA.itemAId, siteId: tenantA.yardSiteId, qty: "10" }],
      }),
      request(app).get("/api/v1/movements"),
      request(app).get(`/api/v1/movements/${randomUUID()}`),
      request(app).post(`/api/v1/movements/${randomUUID()}/reverse`).send({}),
    ];

    for (const reqPromise of unauthRequests) {
      const res = await reqPromise;
      expect(res.status).toBe(401);
    }

    for (const badAuth of ["Bearer not-a-jwt", `Bearer ${expiredToken}`]) {
      const res = await request(app)
        .get(`/api/v1/stock?productId=${tenantA.itemAId}`)
        .set("Authorization", badAuth);
      expect(res.status).toBe(401);
    }

    for (const blockedToken of [tokens.aInactiveUser, tokens.inactiveCo]) {
      const res = await request(app)
        .get(`/api/v1/stock?productId=${tenantA.itemAId}`)
        .set("Authorization", `Bearer ${blockedToken}`);
      expect(res.status).toBe(401);
    }

    // Real login JWT works end-to-end on protected stock query.
    const okRes = await request(app)
      .get(`/api/v1/stock?productId=${tenantA.itemAId}`)
      .set("Authorization", `Bearer ${liveToken}`);
    expect(okRes.status).toBe(200);
  });

  it("A & B: creates movements with actor and timestamp using appPrisma, and GET /api/v1/stock sums movements", async () => {
    const app = makeTestApp();
    emittedEvents.length = 0;

    const openRes = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.a1}`)
      .send({
        type: MovementType.OPENING,
        reference: "OPEN-1",
        lines: [{ itemId: tenantA.itemAId, siteId: tenantA.yardSiteId, qty: "100" }],
      });
    expect(openRes.status).toBe(201);
    expect(openRes.body.companyId).toBe(tenantA.companyId);
    expect(openRes.body.userId).toBe(tenantA.userId);
    expect(typeof openRes.body.createdAt).toBe("string");
    expect(Number.isNaN(Date.parse(openRes.body.createdAt))).toBe(false);
    expect(openRes.body.lines[0]).toMatchObject({
      itemId: tenantA.itemAId,
      siteId: tenantA.yardSiteId,
      locationId: tenantA.yardMainLocId,
      grade: "GOOD",
      qty: "100",
    });
    expect(emittedEvents).toContainEqual({
      companyId: tenantA.companyId,
      itemId: tenantA.itemAId,
      siteId: tenantA.yardSiteId,
    });

    const receiptRes = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.aYard}`)
      .send({
        type: MovementType.RECEIPT,
        lines: [{ itemId: tenantA.itemAId, siteId: tenantA.yardSiteId, qty: "50" }],
      });
    expect(receiptRes.status).toBe(201);
    expect(receiptRes.body.userId).toBe(tenantA.otherUserId);

    const issueRes = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.a1}`)
      .send({
        type: MovementType.ISSUE,
        lines: [{ itemId: tenantA.itemAId, siteId: tenantA.yardSiteId, qty: "-20" }],
      });
    expect(issueRes.status).toBe(201);

    const stockRes = await request(app)
      .get(`/api/v1/stock?productId=${tenantA.itemAId}`)
      .set("Authorization", `Bearer ${tokens.a1}`);
    expect(stockRes.status).toBe(200);
    expect(stockRes.body.available).toBe("130");
    expect(stockRes.body.bySite).toHaveLength(1);
    expect(stockRes.body.bySite[0]).toMatchObject({
      siteId: tenantA.yardSiteId,
      available: "130",
      good: "130",
      seconds: "0",
      scrap: "0",
    });
  });

  it("C, D & E: preserves actor and timestamp, rejects spoofing, blocks API/DB updates and deletes, and supports reversals", async () => {
    const app = makeTestApp();

    // OPENING is admin-only (design section 7); showroom staff are refused before anything is written.
    const staffOpeningRes = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.aShowroom}`)
      .send({
        type: MovementType.OPENING,
        lines: [{ itemId: tenantA.itemBId, siteId: tenantA.showroomSiteId, qty: "25" }],
      });
    expect(staffOpeningRes.status).toBe(403);
    expect(staffOpeningRes.body.error).toBe("role_not_authorized");

    const createdRes = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.a1}`)
      .send({
        type: MovementType.OPENING,
        lines: [
          {
            itemId: tenantA.itemBId,
            siteId: tenantA.showroomSiteId,
            qty: "25",
          },
        ],
      });
    expect(createdRes.status).toBe(201);
    const movementId = createdRes.body.id as string;
    const originalCreatedAt = createdRes.body.createdAt as string;

    // Actor spoofing rejected
    const spoofRes = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.aShowroom}`)
      .send({
        type: MovementType.RECEIPT,
        userId: tenantA.userId,
        lines: [{ itemId: tenantA.itemBId, siteId: tenantA.showroomSiteId, qty: "5" }],
      });
    expect(spoofRes.status).toBe(400);
    expect(spoofRes.body.error).toBe("spoofed_field_not_allowed");

    // approvedBy is set only by server-side approval flows, never by the client.
    const approverSpoofRes = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.a1}`)
      .send({
        type: MovementType.RECEIPT,
        approvedBy: tenantA.userId,
        lines: [{ itemId: tenantA.itemBId, siteId: tenantA.showroomSiteId, qty: "5" }],
      });
    expect(approverSpoofRes.status).toBe(400);
    expect(approverSpoofRes.body.error).toBe("spoofed_field_not_allowed");

    // Reason codes come from the fixed BRD rule 9 list; OTHER needs a note.
    const unknownReasonRes = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.a1}`)
      .send({
        type: MovementType.RECEIPT,
        reasonCode: "MADE_UP",
        lines: [{ itemId: tenantA.itemBId, siteId: tenantA.showroomSiteId, qty: "5" }],
      });
    expect(unknownReasonRes.status).toBe(400);

    const otherNoNoteRes = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.a1}`)
      .send({
        type: MovementType.RECEIPT,
        reasonCode: "OTHER",
        lines: [{ itemId: tenantA.itemBId, siteId: tenantA.showroomSiteId, qty: "5" }],
      });
    expect(otherNoNoteRes.status).toBe(400);
    expect(otherNoNoteRes.body.error).toBe("note_required");

    // No PUT / PATCH / DELETE endpoints
    for (const method of ["put", "patch", "delete"] as const) {
      const res = await request(app)[method](`/api/v1/movements/${movementId}`)
        .set("Authorization", `Bearer ${tokens.a1}`)
        .send({});
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ error: "not_found" });
    }

    // PostgreSQL immutability trigger + stockroom_app lack of UPDATE/DELETE privileges reject mutation
    await expect(
      adminPrisma.$executeRaw`UPDATE "movement" SET "note" = 'tampered' WHERE "id" = ${movementId}`,
    ).rejects.toThrow(/append-only/);
    await expect(
      adminPrisma.$executeRaw`DELETE FROM "movement" WHERE "id" = ${movementId}`,
    ).rejects.toThrow(/append-only/);

    // Original movement actor and timestamp remain unchanged
    const fetchedRes = await request(app)
      .get(`/api/v1/movements/${movementId}`)
      .set("Authorization", `Bearer ${tokens.a1}`);
    expect(fetchedRes.status).toBe(200);
    expect(fetchedRes.body.userId).toBe(tenantA.userId);
    expect(fetchedRes.body.createdAt).toBe(originalCreatedAt);

    // Reversal creates a new REVERSAL movement and cannot be repeated
    const reverseKey = `reverse-${movementId}`;
    const reverseRes = await request(app)
      .post(`/api/v1/movements/${movementId}/reverse`)
      .set("Authorization", `Bearer ${tokens.a1}`)
      .set("Idempotency-Key", reverseKey)
      .send({ note: "Duplicate opening" });
    expect(reverseRes.status).toBe(201);
    expect(reverseRes.body.type).toBe("REVERSAL");
    expect(reverseRes.body.reversesId).toBe(movementId);
    expect(reverseRes.body.lines[0].qty).toBe("-25");

    // A retry with the same Idempotency-Key replays the reversal instead of failing.
    const retryRes = await request(app)
      .post(`/api/v1/movements/${movementId}/reverse`)
      .set("Authorization", `Bearer ${tokens.a1}`)
      .set("Idempotency-Key", reverseKey)
      .send({ note: "Duplicate opening" });
    expect(retryRes.status).toBeLessThan(300);
    expect(retryRes.body.id).toBe(reverseRes.body.id);

    // A role that may not reverse cannot read the reversal back through a replayed key either.
    const yardReplayRes = await request(app)
      .post(`/api/v1/movements/${movementId}/reverse`)
      .set("Authorization", `Bearer ${tokens.aYard}`)
      .set("Idempotency-Key", reverseKey)
      .send({});
    expect(yardReplayRes.status).toBe(403);
    expect(yardReplayRes.body.error).toBe("role_not_authorized");

    const secondReverseRes = await request(app)
      .post(`/api/v1/movements/${movementId}/reverse`)
      .set("Authorization", `Bearer ${tokens.a1}`)
      .send({});
    expect(secondReverseRes.status).toBe(409);
    expect(secondReverseRes.body.error).toBe("already_reversed");
  });

  it("D: rejects outgoing movement exceeding available stock without partial commit or stock.changed event", async () => {
    const app = makeTestApp();
    await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.a1}`)
      .send({
        type: MovementType.OPENING,
        lines: [
          {
            itemId: tenantA.itemBId,
            siteId: tenantA.yardSiteId,
            locationId: tenantA.yardBay2LocId,
            qty: "100",
          },
        ],
      });

    emittedEvents.length = 0;
    const beforeCount = await adminPrisma.movement.count({ where: { companyId: tenantA.companyId } });
    const rejectRes = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.a1}`)
      .send({
        type: MovementType.ISSUE,
        lines: [
          {
            itemId: tenantA.itemBId,
            siteId: tenantA.yardSiteId,
            locationId: tenantA.yardBay2LocId,
            qty: "-120",
          },
        ],
      });
    expect(rejectRes.status).toBe(409);
    expect(rejectRes.body.error).toBe("insufficient_stock");
    expect(emittedEvents).toEqual([]);

    const afterCount = await adminPrisma.movement.count({ where: { companyId: tenantA.companyId } });
    expect(afterCount).toBe(beforeCount);

    const stockRes = await request(app)
      .get(`/api/v1/stock?productId=${tenantA.itemBId}`)
      .set("Authorization", `Bearer ${tokens.a1}`);
    expect(stockRes.status).toBe(200);
    expect(stockRes.body.available).toBe("100");
  });

  it("E & Site Authorization: enforces per-site permissions, TRANSIT rules, multi-site access, and grade separation", async () => {
    const app = makeTestApp();
    await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.a1}`)
      .send({
        type: MovementType.RECEIPT,
        lines: [
          { itemId: tenantA.itemAId, siteId: tenantA.yardSiteId, grade: StockGrade.SECONDS, qty: "15" },
          { itemId: tenantA.itemAId, siteId: tenantA.yardSiteId, grade: StockGrade.SCRAP, qty: "8" },
          { itemId: tenantA.itemAId, siteId: tenantA.showroomSiteId, grade: StockGrade.GOOD, qty: "12" },
        ],
      });

    // BRD R2: Showroom-only user views stock across ALL company sites (yard + showroom combined: GOOD=142, SECONDS=15, SCRAP=8).
    const showroomCompanyStock = await request(app)
      .get(`/api/v1/stock?productId=${tenantA.itemAId}`)
      .set("Authorization", `Bearer ${tokens.aShowroom}`);
    expect(showroomCompanyStock.status).toBe(200);
    expect(showroomCompanyStock.body.available).toBe("142");
    expect(showroomCompanyStock.body.seconds).toBe("15");
    expect(showroomCompanyStock.body.scrap).toBe("8");
    expect((showroomCompanyStock.body.bySite as Array<{ siteId: string }>).map((s) => s.siteId).sort()).toEqual(
      [tenantA.yardSiteId, tenantA.showroomSiteId].sort(),
    );

    // Multi-site user (assigned BOTH yardSiteId + showroomSiteId) sees the same combined GOOD=142, SECONDS=15, SCRAP=8.
    const multiStock = await request(app)
      .get(`/api/v1/stock?productId=${tenantA.itemAId}`)
      .set("Authorization", `Bearer ${tokens.aMulti}`);
    expect(multiStock.status).toBe(200);
    expect(multiStock.body.available).toBe("142");
    expect(multiStock.body.seconds).toBe("15");
    expect(multiStock.body.scrap).toBe("8");

    // BRD R2: VIEWER with zero UserSite rows can view company stock both unfiltered and filtered to any company site.
    const noSiteStock = await request(app)
      .get(`/api/v1/stock?productId=${tenantA.itemAId}`)
      .set("Authorization", `Bearer ${tokens.aNoSite}`);
    expect(noSiteStock.status).toBe(200);
    expect(noSiteStock.body.available).toBe("142");
    expect((noSiteStock.body.bySite as Array<{ siteId: string }>).map((s) => s.siteId).sort()).toEqual(
      [tenantA.yardSiteId, tenantA.showroomSiteId].sort(),
    );

    const noSiteExplicit = await request(app)
      .get(`/api/v1/stock?productId=${tenantA.itemAId}&siteId=${tenantA.yardSiteId}`)
      .set("Authorization", `Bearer ${tokens.aNoSite}`);
    expect(noSiteExplicit.status).toBe(200);
    expect(noSiteExplicit.body.available).toBe("130");
    expect(noSiteExplicit.body.seconds).toBe("15");
    expect(noSiteExplicit.body.scrap).toBe("8");

    // BRD R2: Showroom user can READ yard stock (via siteId or locationId) even without yard UserSite access,
    // but CANNOT write/list/reverse movements at unassigned yardSiteId (403).
    const yardStockVisible = await request(app)
      .get(`/api/v1/stock?productId=${tenantA.itemAId}&siteId=${tenantA.yardSiteId}`)
      .set("Authorization", `Bearer ${tokens.aShowroom}`);
    expect(yardStockVisible.status).toBe(200);
    expect(yardStockVisible.body.available).toBe("130");
    expect(yardStockVisible.body.seconds).toBe("15");
    expect(yardStockVisible.body.scrap).toBe("8");

    const yardLocationId = (yardStockVisible.body.buckets as Array<{ locationId: string }>)[0]?.locationId;
    expect(yardLocationId).toBeDefined();
    const yardLocationVisible = await request(app)
      .get(`/api/v1/stock?productId=${tenantA.itemAId}&locationId=${yardLocationId}`)
      .set("Authorization", `Bearer ${tokens.aShowroom}`);
    expect(yardLocationVisible.status).toBe(200);
    expect(yardLocationVisible.body.available).toBe("130");

    const yardPostDenied = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.aShowroom}`)
      .send({
        type: MovementType.RECEIPT,
        lines: [{ itemId: tenantA.itemAId, siteId: tenantA.yardSiteId, qty: "5" }],
      });
    expect(yardPostDenied.status).toBe(403);

    const yardList = await request(app)
      .get("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.aYard}`);
    const yardOnlyMovId = (yardList.body.movements as Array<{ id: string; lines: Array<{ siteId: string }> }>).find(
      (m) => m.lines.every((l) => l.siteId === tenantA.yardSiteId),
    )?.id;
    expect(yardOnlyMovId).toBeDefined();

    const getByIdDenied = await request(app)
      .get(`/api/v1/movements/${yardOnlyMovId}`)
      .set("Authorization", `Bearer ${tokens.aShowroom}`);
    expect(getByIdDenied.status).toBe(403);

    const reverseDenied = await request(app)
      .post(`/api/v1/movements/${yardOnlyMovId}/reverse`)
      .set("Authorization", `Bearer ${tokens.aShowroom}`)
      .send({});
    expect(reverseDenied.status).toBe(403);

    // Inactive site is rejected even though UserSite link exists for aYard.
    const inactiveSiteRes = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.aYard}`)
      .send({
        type: MovementType.RECEIPT,
        lines: [{ itemId: tenantA.itemAId, siteId: tenantA.inactiveSiteId, qty: "5" }],
      });
    expect([400, 403]).toContain(inactiveSiteRes.status);

    // Truck stock moves only through /transfers, so a transfer can't be faked or emptied from here.
    for (const type of [MovementType.TRANSFER_OUT, MovementType.TRANSFER_IN, MovementType.TRANSFER_SHORT]) {
      const direct = await request(app)
        .post("/api/v1/movements")
        .set("Authorization", `Bearer ${tokens.a1}`)
        .send({ type, lines: [{ itemId: tenantA.itemAId, siteId: tenantA.transitSiteId, qty: "10" }] });
      expect(direct.status).toBe(400);
      expect(direct.body.error).toBe("transfer_via_transfers_only");
    }

    // Regrades must go through /api/v1/regrades so Rule 7 approval thresholds are enforced.
    const directRegrade = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.a1}`)
      .send({
        type: MovementType.REGRADE,
        reasonCode: "BREAKAGE",
        lines: [{ itemId: tenantA.itemAId, siteId: tenantA.yardSiteId, qty: "-5" }],
      });
    expect(directRegrade.status).toBe(400);
    expect(directRegrade.body.error).toBe("regrade_via_regrades_only");

    // Issuing 20 SECONDS fails even though GOOD has plenty
    const overSeconds = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.a1}`)
      .send({
        type: MovementType.ISSUE,
        lines: [{ itemId: tenantA.itemAId, siteId: tenantA.yardSiteId, grade: StockGrade.SECONDS, qty: "-20" }],
      });
    expect(overSeconds.status).toBe(409);
    expect(overSeconds.body.error).toBe("insufficient_stock");
  });

  it("F: enforces strict two-company API & PostgreSQL RLS isolation", async () => {
    const app = makeTestApp();

    // Seed a Company A movement ID for cross-company ID/reversal checks
    const aMovList = await request(app)
      .get("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.a1}`);
    const movAId = (aMovList.body.movements as Array<{ id: string }>)[0]?.id;
    expect(movAId).toBeDefined();

    // Company B cannot query Company A's item stock
    const crossStock = await request(app)
      .get(`/api/v1/stock?productId=${tenantA.itemAId}`)
      .set("Authorization", `Bearer ${tokens.b1}`);
    expect(crossStock.status).toBe(404);

    // Company B cannot read Company A's movement list, movement by ID, or reverse it
    const listB = await request(app)
      .get("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.b1}`);
    expect(listB.status).toBe(200);
    expect(listB.body.movements).toEqual([]);

    const getMovB = await request(app)
      .get(`/api/v1/movements/${movAId}`)
      .set("Authorization", `Bearer ${tokens.b1}`);
    expect(getMovB.status).toBe(404);

    const revMovB = await request(app)
      .post(`/api/v1/movements/${movAId}/reverse`)
      .set("Authorization", `Bearer ${tokens.b1}`)
      .send({});
    expect(revMovB.status).toBe(404);

    // Company B cannot reference Company A's item, site, or location
    const crossItem = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.b1}`)
      .send({
        type: MovementType.OPENING,
        lines: [{ itemId: tenantA.itemAId, siteId: tenantB.yardSiteId, qty: "10" }],
      });
    expect(crossItem.status).toBe(404);

    const crossSite = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.b1}`)
      .send({
        type: MovementType.OPENING,
        lines: [{ itemId: tenantB.itemAId, siteId: tenantA.yardSiteId, qty: "10" }],
      });
    expect(crossSite.status).toBe(404);

    const crossLoc = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.b1}`)
      .send({
        type: MovementType.OPENING,
        lines: [
          {
            itemId: tenantB.itemAId,
            siteId: tenantB.yardSiteId,
            locationId: tenantA.yardMainLocId,
            qty: "10",
          },
        ],
      });
    expect(crossLoc.status).toBe(404);

    // Even if application WHERE clauses are omitted, stockroom_app RLS hides all tenantA rows from tenantB & unscoped queries.
    expect(await appPrisma.movement.findMany()).toEqual([]);
    const rawRlsRowsB = await withCompany(appPrisma, tenantB.companyId, (tx) => tx.movement.findMany());
    expect(rawRlsRowsB.every((r) => r.companyId === tenantB.companyId)).toBe(true);
    expect(rawRlsRowsB.some((r) => r.id === movAId)).toBe(false);
  });

  it("G & H: handles 50 simultaneous entries on one bucket accurately and reconciles SUM(movement_line) = stock_balance", async () => {
    const app = makeTestApp();
    const unit = await adminPrisma.unit.findFirstOrThrow();
    const cat = await adminPrisma.category.findFirstOrThrow({ where: { companyId: tenantB.companyId } });
    const brand = await adminPrisma.brand.findFirstOrThrow({ where: { companyId: tenantB.companyId } });
    const raceItem = await adminPrisma.item.create({
      data: {
        companyId: tenantB.companyId,
        code: `RACE-${randomUUID().slice(0, 6)}`,
        name: "Concurrent Bar",
        categoryId: cat.id,
        brandId: brand.id,
        baseUnit: unit.code,
      },
    });

    const openRes = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.b1}`)
      .send({
        type: MovementType.OPENING,
        lines: [{ itemId: raceItem.id, siteId: tenantB.yardSiteId, qty: "100" }],
      });
    expect(openRes.status).toBe(201);

    const responses = await Promise.all(
      Array.from({ length: 50 }, (_, idx) =>
        request(app)
          .post("/api/v1/movements")
          .set("Authorization", `Bearer ${tokens.b1}`)
          .set("Idempotency-Key", `race-${raceItem.id}-${idx}`)
          .send({
            type: MovementType.ISSUE,
            lines: [{ itemId: raceItem.id, siteId: tenantB.yardSiteId, qty: "-3" }],
          }),
      ),
    );

    const accepted = responses.filter((r) => r.status === 201);
    const rejected = responses.filter((r) => r.status === 409 && r.body.error === "insufficient_stock");
    expect(accepted).toHaveLength(33);
    expect(rejected).toHaveLength(17);
    expect(accepted.length + rejected.length).toBe(50);

    const stockRes = await request(app)
      .get(`/api/v1/stock?productId=${raceItem.id}`)
      .set("Authorization", `Bearer ${tokens.b1}`);
    expect(stockRes.status).toBe(200);
    expect(stockRes.body.available).toBe("1");

    const reconciliationB = await withCompany(appPrisma, tenantB.companyId, (tx) =>
      reconcileStockBalances(tx, tenantB.companyId),
    );
    expect(reconciliationB.matched).toBe(true);
    expect(reconciliationB.mismatches).toEqual([]);

    const reconciliationA = await withCompany(appPrisma, tenantA.companyId, (tx) =>
      reconcileStockBalances(tx, tenantA.companyId),
    );
    expect(reconciliationA.matched).toBe(true);
    expect(reconciliationA.mismatches).toEqual([]);
  }, 30_000);

  it("R35: excludes showroom SECONDS and SCRAP stock from available stock", async () => {
    const app = makeTestApp();
    const unit = await adminPrisma.unit.findFirstOrThrow();
    const cat = await adminPrisma.category.findFirstOrThrow({ where: { companyId: tenantA.companyId } });
    const brand = await adminPrisma.brand.findFirstOrThrow({ where: { companyId: tenantA.companyId } });
    const showroomR35Item = await adminPrisma.item.create({
      data: {
        companyId: tenantA.companyId,
        code: `SHOWROOM-R35-${randomUUID().slice(0, 6)}`,
        name: "Showroom Grade Check Tile",
        categoryId: cat.id,
        brandId: brand.id,
        baseUnit: unit.code,
      },
    });

    const seedRes = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.a1}`)
      .send({
        type: MovementType.OPENING,
        reference: "R35-SHOWROOM",
        lines: [
          {
            itemId: showroomR35Item.id,
            siteId: tenantA.showroomSiteId,
            grade: StockGrade.GOOD,
            qty: "25.5",
          },
          {
            itemId: showroomR35Item.id,
            siteId: tenantA.showroomSiteId,
            grade: StockGrade.SECONDS,
            qty: "7.25",
          },
          {
            itemId: showroomR35Item.id,
            siteId: tenantA.showroomSiteId,
            grade: StockGrade.SCRAP,
            qty: "3.75",
          },
        ],
      });
    expect(seedRes.status).toBe(201);

    for (const token of [tokens.aShowroom, tokens.a1]) {
      const res = await request(app)
        .get(`/api/v1/stock?productId=${showroomR35Item.id}&siteId=${tenantA.showroomSiteId}`)
        .set("Authorization", `Bearer ${token}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        companyId: tenantA.companyId,
        productId: showroomR35Item.id,
        available: "25.5",
        seconds: "7.25",
        scrap: "3.75",
        inTransit: "0",
        bySite: [
          {
            siteId: tenantA.showroomSiteId,
            siteKind: "SHOWROOM",
            available: "25.5",
            good: "25.5",
            seconds: "7.25",
            scrap: "3.75",
          },
        ],
      });
      expect(res.body.buckets).toHaveLength(3);
    }

    const secondsOnly = await request(app)
      .get(`/api/v1/stock?productId=${showroomR35Item.id}&siteId=${tenantA.showroomSiteId}&grade=${StockGrade.SECONDS}`)
      .set("Authorization", `Bearer ${tokens.aShowroom}`);
    expect(secondsOnly.status).toBe(200);
    expect(secondsOnly.body).toMatchObject({
      available: "0",
      seconds: "7.25",
      scrap: "0",
    });

    const scrapOnly = await request(app)
      .get(`/api/v1/stock?productId=${showroomR35Item.id}&siteId=${tenantA.showroomSiteId}&grade=${StockGrade.SCRAP}`)
      .set("Authorization", `Bearer ${tokens.aShowroom}`);
    expect(scrapOnly.status).toBe(200);
    expect(scrapOnly.body).toMatchObject({
      available: "0",
      seconds: "0",
      scrap: "3.75",
    });
  });

  it("idempotency, caller-owned transaction rollback, and unavailable app DB 503", async () => {
    const app = makeTestApp();
    const key = `idem-${randomUUID()}`;

    const first = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.b1}`)
      .set("Idempotency-Key", key)
      .send({
        type: MovementType.OPENING,
        lines: [{ itemId: tenantB.itemBId, siteId: tenantB.yardSiteId, qty: "40" }],
      });
    expect(first.status).toBe(201);

    const replay = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.b1}`)
      .set("Idempotency-Key", key)
      .send({
        type: MovementType.OPENING,
        lines: [{ itemId: tenantB.itemBId, siteId: tenantB.yardSiteId, qty: "40" }],
      });
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(first.body.id);

    // Caller-owned withCompany transaction rollback leaves no movement or balance change
    await expect(
      withCompany(appPrisma, tenantB.companyId, async (tx) => {
        await postMovement(
          tx,
          { companyId: tenantB.companyId, userId: tenantB.userId, role: UserRole.ADMINISTRATOR },
          {
            type: MovementType.RECEIPT,
            lines: [{ itemId: tenantB.itemBId, siteId: tenantB.yardSiteId, qty: "99" }],
          },
        );
        throw new Error("caller aborted");
      }),
    ).rejects.toThrow("caller aborted");

    const stockRes = await request(app)
      .get(`/api/v1/stock?productId=${tenantB.itemBId}`)
      .set("Authorization", `Bearer ${tokens.b1}`);
    expect(stockRes.body.available).toBe("40");

    // Unreachable app DB fails closed with 503 service_unavailable
    const deadDbUrl = new URL(env.DATABASE_URL);
    deadDbUrl.port = "59999";
    const deadAppPrisma = createAppPrisma(deadDbUrl.toString());
    try {
      const deadApp = makeTestApp(deadAppPrisma);
      const resDead = await request(deadApp)
        .get(`/api/v1/stock?productId=${tenantA.itemAId}`)
        .set("Authorization", `Bearer ${tokens.a1}`);
      expect(resDead.status).toBe(503);
      expect(resDead.body.error).toBe("service_unavailable");
    } finally {
      await deadAppPrisma.$disconnect();
    }
  });

  it("dispatches, receives a piece shortfall, then closes it against the real ledger", async () => {
    const app = makeTestApp();
    const item = await createIntegrationItem(tenantA, {
      name: "TMT Integration Bar",
      tracksPieces: true,
      lengthMm: 6000,
    });

    const openingRes = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.a1}`)
      .send({
        type: MovementType.OPENING,
        lines: [{
          itemId: item.id,
          siteId: tenantA.yardSiteId,
          qty: "100",
          pieces: 10,
          lengthMm: 6000,
        }],
      });
    expect(openingRes.status).toBe(201);

    const dispatchRes = await request(app)
      .post("/api/v1/transfers")
      .set("Authorization", `Bearer ${tokens.aYard}`)
      .send({
        fromSiteId: tenantA.yardSiteId,
        toSiteId: tenantA.showroomSiteId,
        truckNo: "TEST-123",
        driver: "Integration Test",
        weightOutKg: "100",
        lines: [{ itemId: item.id, unit: item.baseUnit, qty: "100", pieces: 10, lengthMm: 6000 }],
      });
    expect(dispatchRes.status).toBe(201);
    const transferId = dispatchRes.body.id as number;
    const lineId = dispatchRes.body.lines[0].id as number;

    const receiveRes = await request(app)
      .post(`/api/v1/transfers/${transferId}/receive`)
      .set("Authorization", `Bearer ${tokens.aMulti}`)
      .send({
        weightInKg: "100",
        lines: [{
          lineId,
          receivedQty: "100",
          receivedPieces: 9,
          reasonCode: "MISCOUNT",
        }],
      });
    expect(receiveRes.status).toBe(200);
    expect(receiveRes.body.status).toBe("SHORT_OPEN");
    expect(receiveRes.body.lines[0]).toMatchObject({
      inTransitQty: "0",
      inTransitPieces: 1,
    });

    const shortTransitBalance = await adminPrisma.stockBalance.findFirst({
      where: {
        companyId: tenantA.companyId,
        itemId: item.id,
        siteId: tenantA.transitSiteId,
        locationId: dispatchRes.body.transitLocationId as string,
      },
    });
    expect(shortTransitBalance?.qty.toFixed()).toBe("0");
    expect(shortTransitBalance?.pieces).toBe(1);

    const closeRes = await request(app)
      .post(`/api/v1/transfers/${transferId}/close`)
      .set("Authorization", `Bearer ${tokens.aMulti}`)
      .send({ reasonCode: "MISCOUNT" });
    expect(closeRes.status).toBe(200);
    expect(closeRes.body.status).toBe("CLOSED");
    expect(closeRes.body.lines[0]).toMatchObject({
      inTransitQty: "0",
      inTransitPieces: 0,
    });

    const transitBalance = await adminPrisma.stockBalance.findFirst({
      where: {
        companyId: tenantA.companyId,
        itemId: item.id,
        siteId: tenantA.transitSiteId,
        locationId: dispatchRes.body.transitLocationId as string,
      },
    });
    expect(transitBalance?.qty.toFixed()).toBe("0");
    expect(transitBalance?.pieces).toBe(0);

    const showroomBalance = await adminPrisma.stockBalance.findFirst({
      where: {
        companyId: tenantA.companyId,
        itemId: item.id,
        siteId: tenantA.showroomSiteId,
        locationId: tenantA.showroomMainLocId,
      },
    });
    expect(showroomBalance?.qty.toFixed()).toBe("100");
    expect(showroomBalance?.pieces).toBe(9);
  });

  it("posts only the saved count variance when stock changes after counting", async () => {
    const app = makeTestApp();
    const item = await createIntegrationItem(tenantA, { name: "Count Variance Integration Item" });

    const openingRes = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.a1}`)
      .send({
        type: MovementType.OPENING,
        lines: [{ itemId: item.id, siteId: tenantA.yardSiteId, qty: "100" }],
      });
    expect(openingRes.status).toBe(201);

    const createCountRes = await request(app)
      .post("/api/v1/counts")
      .set("Authorization", `Bearer ${tokens.aYard}`)
      .send({
        siteId: tenantA.yardSiteId,
        scope: "LOCATION",
        locationId: tenantA.yardMainLocId,
      });
    expect(createCountRes.status).toBe(201);
    const countId = createCountRes.body.id as string;

    const addLinesRes = await request(app)
      .post(`/api/v1/counts/${countId}/lines`)
      .set("Authorization", `Bearer ${tokens.aYard}`)
      .send({
        lines: [{ itemId: item.id, locationId: tenantA.yardMainLocId, countedQty: "95" }],
      });
    expect(addLinesRes.status).toBe(201);

    const laterReceiptRes = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.aYard}`)
      .send({
        type: MovementType.RECEIPT,
        lines: [{ itemId: item.id, siteId: tenantA.yardSiteId, qty: "20" }],
      });
    expect(laterReceiptRes.status).toBe(201);

    const submitRes = await request(app)
      .post(`/api/v1/counts/${countId}/submit`)
      .set("Authorization", `Bearer ${tokens.aYard}`)
      .send({});
    expect(submitRes.status).toBe(200);

    const approveRes = await request(app)
      .post(`/api/v1/counts/${countId}/approve`)
      .set("Authorization", `Bearer ${tokens.a1}`)
      .send({ reasonCode: "MISCOUNT" });
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.status).toBe("POSTED");

    const stockRes = await request(app)
      .get(`/api/v1/stock?productId=${item.id}`)
      .set("Authorization", `Bearer ${tokens.a1}`);
    expect(stockRes.status).toBe(200);
    expect(stockRes.body.available).toBe("115");

    const adjustment = await adminPrisma.movement.findFirst({
      where: {
        companyId: tenantA.companyId,
        type: MovementType.COUNT_ADJUST,
        reference: `COUNT-${countId}`,
      },
      include: { lines: true },
    });
    expect(adjustment?.lines).toHaveLength(1);
    expect(adjustment?.lines[0]?.qty.toFixed()).toBe("-5");
  });

  it("maintains weighted-average StockBalance.costValue across receipts, null-cost receipts, issues, concurrency, rollbacks, and reversals", async () => {
    const app = makeTestApp();
    const item = await createIntegrationItem(tenantA, { name: "Cost Accounting Integration Item" });

    const balanceWhere = {
      companyId_itemId_siteId_locationId_grade_lengthMm: {
        companyId: tenantA.companyId,
        itemId: item.id,
        siteId: tenantA.yardSiteId,
        locationId: tenantA.yardMainLocId,
        grade: StockGrade.GOOD,
        lengthMm: 0,
      },
    };

    // 1. Receipt 10 @ 100 + Receipt 10 @ 200 -> weighted average 150 (costValue 3000.0000)
    await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.a1}`)
      .send({
        type: MovementType.RECEIPT,
        lines: [{ itemId: item.id, siteId: tenantA.yardSiteId, qty: "10", unitCost: "100" }],
      })
      .expect(201);

    await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.a1}`)
      .send({
        type: MovementType.RECEIPT,
        lines: [{ itemId: item.id, siteId: tenantA.yardSiteId, qty: "10", unitCost: "200" }],
      })
      .expect(201);

    // Null-cost receipt adds 10 units at 0 cost -> qty 30, costValue 3000.0000 (avg 100)
    await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.a1}`)
      .send({
        type: MovementType.RECEIPT,
        lines: [{ itemId: item.id, siteId: tenantA.yardSiteId, qty: "10" }],
      })
      .expect(201);

    let balance = await adminPrisma.stockBalance.findUniqueOrThrow({ where: balanceWhere });
    expect(balance.qty.toFixed(3)).toBe("30.000");
    expect(balance.costValue.toFixed(4)).toBe("3000.0000");

    // 2. Partial issue deducts average cost (100/unit) and stores MovementLine.unitCost
    const issueRes = await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.a1}`)
      .send({
        type: MovementType.ISSUE,
        lines: [{ itemId: item.id, siteId: tenantA.yardSiteId, qty: "-12" }],
      });
    expect(issueRes.status).toBe(201);
    expect(issueRes.body.lines[0].unitCost).toBe("100");

    balance = await adminPrisma.stockBalance.findUniqueOrThrow({ where: balanceWhere });
    expect(balance.qty.toFixed(3)).toBe("18.000");
    expect(balance.costValue.toFixed(4)).toBe("1800.0000");

    // 3. Failed over-issue rolls back qty and costValue
    await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.a1}`)
      .send({
        type: MovementType.ISSUE,
        lines: [{ itemId: item.id, siteId: tenantA.yardSiteId, qty: "-50" }],
      })
      .expect(409);

    balance = await adminPrisma.stockBalance.findUniqueOrThrow({ where: balanceWhere });
    expect(balance.qty.toFixed(3)).toBe("18.000");
    expect(balance.costValue.toFixed(4)).toBe("1800.0000");

    // 4. Reversal of outgoing issue restores qty and costValue
    await request(app)
      .post(`/api/v1/movements/${issueRes.body.id}/reverse`)
      .set("Authorization", `Bearer ${tokens.a1}`)
      .send({})
      .expect(201);

    balance = await adminPrisma.stockBalance.findUniqueOrThrow({ where: balanceWhere });
    expect(balance.qty.toFixed(3)).toBe("30.000");
    expect(balance.costValue.toFixed(4)).toBe("3000.0000");

    // 5. Concurrent issues against 30 units: only one -20 succeeds cleanly under row lock
    const [concurrentA, concurrentB] = await Promise.all([
      request(app)
        .post("/api/v1/movements")
        .set("Authorization", `Bearer ${tokens.a1}`)
        .send({
          type: MovementType.ISSUE,
          lines: [{ itemId: item.id, siteId: tenantA.yardSiteId, qty: "-20" }],
        }),
      request(app)
        .post("/api/v1/movements")
        .set("Authorization", `Bearer ${tokens.a1}`)
        .send({
          type: MovementType.ISSUE,
          lines: [{ itemId: item.id, siteId: tenantA.yardSiteId, qty: "-20" }],
        }),
    ]);
    expect([concurrentA.status, concurrentB.status].sort()).toEqual([201, 409]);

    balance = await adminPrisma.stockBalance.findUniqueOrThrow({ where: balanceWhere });
    expect(balance.qty.toFixed(3)).toBe("10.000");
    expect(balance.costValue.toFixed(4)).toBe("1000.0000");

    // 6. Full bucket depletion removes all remaining costValue cleanly
    await request(app)
      .post("/api/v1/movements")
      .set("Authorization", `Bearer ${tokens.a1}`)
      .send({
        type: MovementType.ISSUE,
        lines: [{ itemId: item.id, siteId: tenantA.yardSiteId, qty: "-10" }],
      })
      .expect(201);

    balance = await adminPrisma.stockBalance.findUniqueOrThrow({ where: balanceWhere });
    expect(balance.qty.toFixed(3)).toBe("0.000");
    expect(balance.costValue.toFixed(4)).toBe("0.0000");
  });
});
