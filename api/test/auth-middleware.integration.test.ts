import { randomBytes, randomUUID } from "node:crypto";
import express from "express";
import type { Redis as RedisClient } from "ioredis";
import { Redis } from "ioredis";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadEnv } from "../src/config/env.js";
import { SiteKind, UserRole } from "../src/generated/prisma/enums.js";
import type { PrismaClient } from "../src/generated/prisma/client.js";
import { createAdminPrisma, createAppPrisma } from "../src/lib/prisma.js";
import { createRedis } from "../src/lib/redis.js";
import { signAccessToken } from "../src/modules/auth/jwt.js";
import {
  createAuthenticateMiddleware,
  invalidateAuthContextCache,
} from "../src/modules/auth/middleware.js";
import { hashPassword } from "../src/modules/auth/password.js";
import type { AuthContext } from "../src/modules/ledger/types.js";

const TEST_JWT_SECRET = "stage5_integration_jwt_secret_at_least_32_bytes_long";

describe("createAuthenticateMiddleware (PostgreSQL + Redis integration)", () => {
  const env = loadEnv();
  const adminPrisma = createAdminPrisma(env.DATABASE_URL);
  const redis: RedisClient = createRedis(env.REDIS_URL);
  let appPrisma: PrismaClient;
  let tempLoginRoleName: string | null = null;
  const createdCompanyIds: string[] = [];

  let compAId = "";
  let compBId = "";
  let siteA1Id = "";
  let siteA2Id = "";
  let siteAInactiveId = "";
  let activeUserId = "";
  let activeUserLogin = "";
  let inactiveUserId = "";
  let inactiveCompanyUserId = "";
  let inactiveCompanyId = "";
  let compBUserId = "";

  function buildProtectedApp(opts?: {
    customAppPrisma?: PrismaClient | null;
    customRedis?: RedisClient | null;
    cacheTtlSeconds?: number;
    redisTimeoutMs?: number;
  }) {
    const app = express();
    app.use(express.json());
    const authenticate = createAuthenticateMiddleware({
      appPrisma: opts?.customAppPrisma === undefined ? appPrisma : opts.customAppPrisma,
      redis: opts?.customRedis === undefined ? redis : opts.customRedis,
      jwtOptions: { secret: TEST_JWT_SECRET },
      cacheTtlSeconds: opts?.cacheTtlSeconds,
      redisTimeoutMs: opts?.redisTimeoutMs,
    });

    app.get("/api/v1/protected-ping", authenticate, async (_req, res) => {
      const auth = (res.locals as { auth?: AuthContext }).auth;
      const [settingRow] = await appPrisma.$queryRaw<Array<{ val: string | null }>>`
        SELECT NULLIF(current_setting('app.company_id', true), '') AS val
      `;
      res.json({ auth, leakedSetting: settingRow?.val ?? null });
    });

    return app;
  }

  beforeAll(async () => {
    let appUrl = env.APP_DATABASE_URL?.trim();
    if (!appUrl) {
      const roles = await adminPrisma.$queryRaw<Array<{ rolname: string }>>`
        SELECT rolname FROM pg_roles WHERE rolname = 'stockroom_app'
      `;
      if (roles.length === 0) {
        throw new Error("Role stockroom_app must exist before running auth middleware tests");
      }
      const pw = randomBytes(24).toString("hex");
      const parsed = new URL(env.DATABASE_URL);
      tempLoginRoleName = `stockroom_app_mw_${randomBytes(6).toString("hex")}`;
      await adminPrisma.$executeRawUnsafe(
        `CREATE ROLE "${tempLoginRoleName}" LOGIN PASSWORD '${pw}' NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOBYPASSRLS IN ROLE stockroom_app`,
      );
      parsed.username = tempLoginRoleName;
      parsed.password = pw;
      appUrl = parsed.toString();
    }

    appPrisma = createAppPrisma(appUrl);

    const passwordHash = await hashPassword("Password!Stage5");
    const suffix = randomUUID();

    // Company A (active)
    const compA = await adminPrisma.company.create({
      data: { name: `MW Co A ${suffix}`, active: true },
    });
    compAId = compA.id;
    createdCompanyIds.push(compA.id);

    const [s1, s2, sInactive] = await Promise.all([
      adminPrisma.site.create({
        data: {
          companyId: compA.id,
          code: "A-SITE-1",
          name: "Site One",
          kind: SiteKind.YARD,
          hasWeighbridge: true,
          active: true,
        },
      }),
      adminPrisma.site.create({
        data: {
          companyId: compA.id,
          code: "A-SITE-2",
          name: "Site Two",
          kind: SiteKind.SHOWROOM,
          hasWeighbridge: false,
          active: true,
        },
      }),
      adminPrisma.site.create({
        data: {
          companyId: compA.id,
          code: "A-SITE-OFF",
          name: "Inactive Site",
          kind: SiteKind.YARD,
          hasWeighbridge: false,
          active: false,
        },
      }),
    ]);
    siteA1Id = s1.id;
    siteA2Id = s2.id;
    siteAInactiveId = sInactive.id;

    activeUserLogin = `mw_active_${suffix}`;
    const [uActive, uInactive] = await Promise.all([
      adminPrisma.appUser.create({
        data: {
          companyId: compA.id,
          name: "Active User",
          login: activeUserLogin,
          passwordHash,
          role: UserRole.YARD_SUPERVISOR,
          active: true,
        },
      }),
      adminPrisma.appUser.create({
        data: {
          companyId: compA.id,
          name: "Inactive User",
          login: `mw_inactive_${suffix}`,
          passwordHash,
          role: UserRole.VIEWER,
          active: false,
        },
      }),
    ]);
    activeUserId = uActive.id;
    inactiveUserId = uInactive.id;

    await adminPrisma.userSite.createMany({
      data: [
        { companyId: compA.id, userId: activeUserId, siteId: siteA1Id },
        { companyId: compA.id, userId: activeUserId, siteId: siteA2Id },
        { companyId: compA.id, userId: activeUserId, siteId: siteAInactiveId },
      ],
    });

    // Company B (active)
    const compB = await adminPrisma.company.create({
      data: { name: `MW Co B ${suffix}`, active: true },
    });
    compBId = compB.id;
    createdCompanyIds.push(compB.id);

    const uB = await adminPrisma.appUser.create({
      data: {
        companyId: compB.id,
        name: "Company B User",
        login: `mw_compb_${suffix}`,
        passwordHash,
        role: UserRole.ADMINISTRATOR,
        active: true,
      },
    });
    compBUserId = uB.id;

    // Inactive Company C
    const compC = await adminPrisma.company.create({
      data: { name: `MW Co Inactive ${suffix}`, active: false },
    });
    inactiveCompanyId = compC.id;
    createdCompanyIds.push(compC.id);

    const uC = await adminPrisma.appUser.create({
      data: {
        companyId: compC.id,
        name: "User in Inactive Company",
        login: `mw_inactco_${suffix}`,
        passwordHash,
        role: UserRole.SHOWROOM_STAFF,
        active: true,
      },
    });
    inactiveCompanyUserId = uC.id;
  });

  afterAll(async () => {
    for (const companyId of createdCompanyIds) {
      await adminPrisma.userSite.deleteMany({ where: { companyId } });
      await adminPrisma.appUser.deleteMany({ where: { companyId } });
      await adminPrisma.site.deleteMany({ where: { companyId } });
      await adminPrisma.company.deleteMany({ where: { id: companyId } });
    }

    const keys = await redis.keys("auth:ctx:*");
    if (keys.length > 0) await redis.del(...keys);

    await redis.quit();
    if (appPrisma) await appPrisma.$disconnect();
    if (tempLoginRoleName) {
      await adminPrisma.$executeRawUnsafe(`DROP ROLE IF EXISTS "${tempLoginRoleName}"`);
    }
    await adminPrisma.$disconnect();
  });

  it("validates active user under stockroom_app RLS, returns active sites only, and clears app.company_id", async () => {
    // Confirm RLS is active on direct stockroom_app query without withCompany
    expect(await appPrisma.appUser.findMany({ where: { id: activeUserId } })).toEqual([]);

    const [roleState] = await adminPrisma.$queryRaw<
      Array<{ rolsuper: boolean; rolbypassrls: boolean }>
    >`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'stockroom_app'`;
    expect(roleState).toEqual({ rolsuper: false, rolbypassrls: false });

    const token = await signAccessToken(
      { userId: activeUserId, companyId: compAId, role: UserRole.YARD_SUPERVISOR },
      { secret: TEST_JWT_SECRET },
    );

    const app = buildProtectedApp({ cacheTtlSeconds: 0 });
    const res = await request(app)
      .get("/api/v1/protected-ping")
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.auth).toEqual({
      companyId: compAId,
      userId: activeUserId,
      role: UserRole.YARD_SUPERVISOR,
      allowedSiteIds: [siteA1Id, siteA2Id],
    });
    expect(res.body.auth.allowedSiteIds).not.toContain(siteAInactiveId);
    // Transaction-local app.company_id must not leak onto pooled appPrisma connection after withCompany.
    expect(res.body.leakedSetting).toBeNull();
  });

  it("rejects inactive user, inactive company, deleted user, and cross-company token claims with 401", async () => {
    const app = buildProtectedApp({ cacheTtlSeconds: 0 });

    const inactiveUserToken = await signAccessToken(
      { userId: inactiveUserId, companyId: compAId, role: UserRole.VIEWER },
      { secret: TEST_JWT_SECRET },
    );
    const inactiveCompanyToken = await signAccessToken(
      { userId: inactiveCompanyUserId, companyId: inactiveCompanyId, role: UserRole.SHOWROOM_STAFF },
      { secret: TEST_JWT_SECRET },
    );
    const crossCompanyToken = await signAccessToken(
      { userId: activeUserId, companyId: compBId, role: UserRole.YARD_SUPERVISOR },
      { secret: TEST_JWT_SECRET },
    );
    const crossCompanyReverseToken = await signAccessToken(
      { userId: compBUserId, companyId: compAId, role: UserRole.ADMINISTRATOR },
      { secret: TEST_JWT_SECRET },
    );

    // Temporary user created and deleted after JWT issuance
    const deletedUser = await adminPrisma.appUser.create({
      data: {
        companyId: compAId,
        name: "Soon Deleted",
        login: `deleted_${randomUUID()}`,
        passwordHash: "$argon2id$v=19$m=65536,t=3,p=1$fake",
        role: UserRole.VIEWER,
        active: true,
      },
    });
    const deletedUserToken = await signAccessToken(
      { userId: deletedUser.id, companyId: compAId, role: UserRole.VIEWER },
      { secret: TEST_JWT_SECRET },
    );
    await adminPrisma.appUser.delete({ where: { id: deletedUser.id } });

    for (const token of [
      inactiveUserToken,
      inactiveCompanyToken,
      deletedUserToken,
      crossCompanyToken,
      crossCompanyReverseToken,
    ]) {
      const res = await request(app)
        .get("/api/v1/protected-ping")
        .set("Authorization", `Bearer ${token}`);
      expect(res.status).toBe(401);
      expect(res.body).toMatchObject({ error: "unauthorized", message: "Authentication required" });
    }
  });

  it("reflects UserSite removal and role changes made after JWT issuance and handles cache invalidation", async () => {
    const dynamicUser = await adminPrisma.appUser.create({
      data: {
        companyId: compAId,
        name: "Dynamic Permissions User",
        login: `dynamic_${randomUUID()}`,
        passwordHash: "$argon2id$v=19$m=65536,t=3,p=1$fake",
        role: UserRole.VIEWER,
        active: true,
      },
    });
    await adminPrisma.userSite.createMany({
      data: [
        { companyId: compAId, userId: dynamicUser.id, siteId: siteA1Id },
        { companyId: compAId, userId: dynamicUser.id, siteId: siteA2Id },
      ],
    });

    // Token minted with old VIEWER role and two assigned sites
    const token = await signAccessToken(
      { userId: dynamicUser.id, companyId: compAId, role: UserRole.VIEWER },
      { secret: TEST_JWT_SECRET },
    );

    const app = buildProtectedApp({ cacheTtlSeconds: 60 });

    const beforeRes = await request(app)
      .get("/api/v1/protected-ping")
      .set("Authorization", `Bearer ${token}`);
    expect(beforeRes.status).toBe(200);
    expect(beforeRes.body.auth.role).toBe(UserRole.VIEWER);
    expect(beforeRes.body.auth.allowedSiteIds).toEqual([siteA1Id, siteA2Id]);

    // Mutate DB: remove siteA2 assignment AND promote role to SHOWROOM_MANAGER; invalidate cache
    await adminPrisma.userSite.delete({
      where: { userId_siteId: { userId: dynamicUser.id, siteId: siteA2Id } },
    });
    await adminPrisma.appUser.update({
      where: { id: dynamicUser.id },
      data: { role: UserRole.SHOWROOM_MANAGER },
    });
    await invalidateAuthContextCache(redis, compAId, dynamicUser.id);

    const afterRes = await request(app)
      .get("/api/v1/protected-ping")
      .set("Authorization", `Bearer ${token}`);
    expect(afterRes.status).toBe(200);
    expect(afterRes.body.auth.role).toBe(UserRole.SHOWROOM_MANAGER);
    expect(afterRes.body.auth.allowedSiteIds).toEqual([siteA1Id]);
  });

  it("keeps public login & health routes unauthenticated, safely handles unreachable Redis, and fails closed when DB is down", async () => {
    const fullApp = createApp({
      corsOrigins: [],
      probes: { database: () => adminPrisma.$queryRaw`SELECT 1`, redis: () => redis.ping() },
      auth: {
        appPrisma,
        redis,
        jwtOptions: { secret: TEST_JWT_SECRET, expiresIn: "8h" },
        rateLimitConfig: {
          // Isolate from parallel integration suites hitting POST /auth/login from localhost IP.
          perIp: { windowMs: 60_000, maxAttempts: 1000 },
        },
      },
    });

    const healthRes = await request(fullApp).get("/api/v1/health");
    expect(healthRes.status).toBe(200);

    const loginRes = await request(fullApp)
      .post("/api/v1/auth/login")
      .send({ login: activeUserLogin, password: "Password!Stage5" });
    expect(loginRes.status).toBe(200);
    const issuedToken: string = loginRes.body.token;

    // 1. Unreachable Redis falls back safely to PostgreSQL withCompany lookup
    const deadRedis = new Redis("redis://127.0.0.1:59997", {
      maxRetriesPerRequest: 1,
      retryStrategy: () => null,
    });
    deadRedis.on("error", () => {});
    try {
      const redisDownApp = buildProtectedApp({
        customRedis: deadRedis,
        cacheTtlSeconds: 60,
        redisTimeoutMs: 200,
      });
      const resOk = await request(redisDownApp)
        .get("/api/v1/protected-ping")
        .set("Authorization", `Bearer ${issuedToken}`);
      expect(resOk.status).toBe(200);
      expect(resOk.body.auth.userId).toBe(activeUserId);
    } finally {
      deadRedis.disconnect();
    }

    // 2. Unavailable app DB fails closed with 503
    const deadDbUrl = new URL(env.DATABASE_URL);
    deadDbUrl.port = "59999";
    const deadDbPrisma = createAppPrisma(deadDbUrl.toString());
    try {
      const dbDownApp = buildProtectedApp({
        customAppPrisma: deadDbPrisma,
        customRedis: null,
      });
      const resFail = await request(dbDownApp)
        .get("/api/v1/protected-ping")
        .set("Authorization", `Bearer ${issuedToken}`);
      expect(resFail.status).toBe(503);
      expect(resFail.body.error).toBe("service_unavailable");
    } finally {
      await deadDbPrisma.$disconnect();
    }
  });
});
