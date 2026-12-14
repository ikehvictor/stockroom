import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Redis as RedisClient } from "ioredis";
import { Redis } from "ioredis";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { loadEnv } from "../src/config/env.js";
import { SiteKind, UserRole } from "../src/generated/prisma/enums.js";
import type { PrismaClient } from "../src/generated/prisma/client.js";
import { createAdminPrisma, createAppPrisma } from "../src/lib/prisma.js";
import { createRedis } from "../src/lib/redis.js";
import { verifyAccessToken } from "../src/modules/auth/jwt.js";
import { hashPassword } from "../src/modules/auth/password.js";
import type { LoginRateLimitConfig } from "../src/modules/auth/rate-limit.js";

const TEST_JWT_SECRET = "stage4_integration_jwt_secret_at_least_32_bytes_long";

describe("POST /api/v1/auth/login (PostgreSQL + Redis integration)", () => {
  const env = loadEnv();
  const adminPrisma = createAdminPrisma(env.DATABASE_URL);
  const redis: RedisClient = createRedis(env.REDIS_URL);
  let appPrisma: PrismaClient;

  let tempLoginRoleName: string | null = null;
  const createdCompanyIds: string[] = [];
  const createdRateLimitKeys = new Set<string>();

  function recordLoginRateLimitKey(login: string): void {
    const digest = createHash("sha256").update(login.trim().toLowerCase(), "utf8").digest("hex");
    createdRateLimitKeys.add(`auth:rl:login:${digest}`);
  }

  let compAId = "";
  let compBId = "";
  let siteA1Id = "";
  let siteA2Id = "";
  let siteAInactiveId = "";
  let siteAUnassignedId = "";
  let siteB1Id = "";

  let multiSiteLogin = "";
  let noSiteLogin = "";
  let inactiveUserLogin = "";
  let inactiveCompanyLogin = "";
  let companyBLogin = "";
  const validPassword = "Correct!Password 123";

  function buildTestApp(opts?: {
    customAppPrisma?: PrismaClient | null;
    customRedis?: RedisClient;
    jwtSecret?: string;
    rateLimitConfig?: LoginRateLimitConfig;
  }) {
    return createApp({
      corsOrigins: [],
      probes: { database: () => adminPrisma.$queryRaw`SELECT 1`, redis: () => redis.ping() },
      auth: {
        appPrisma: opts?.customAppPrisma === undefined ? appPrisma : opts.customAppPrisma,
        redis: opts?.customRedis ?? redis,
        jwtOptions: {
          secret: opts?.jwtSecret ?? TEST_JWT_SECRET,
          expiresIn: "8h",
        },
        rateLimitConfig: opts?.rateLimitConfig ?? {
          // Isolate from concurrent integration suites hitting POST /auth/login from localhost IP.
          perIp: { windowMs: 60_000, maxAttempts: 1000 },
        },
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
        throw new Error("Role stockroom_app must exist before running login integration tests");
      }
      const pw = randomBytes(24).toString("hex");
      const parsed = new URL(env.DATABASE_URL);
      tempLoginRoleName = `stockroom_app_login_${randomBytes(6).toString("hex")}`;
      await adminPrisma.$executeRawUnsafe(
        `CREATE ROLE "${tempLoginRoleName}" LOGIN PASSWORD '${pw}' NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOBYPASSRLS IN ROLE stockroom_app`,
      );
      parsed.username = tempLoginRoleName;
      parsed.password = pw;
      appUrl = parsed.toString();
    }

    appPrisma = createAppPrisma(appUrl);

    const passwordHash = await hashPassword(validPassword);
    const suffix = randomUUID();

    // Company A (active)
    const compA = await adminPrisma.company.create({
      data: { name: `LoginCo A ${suffix}`, active: true },
    });
    compAId = compA.id;
    createdCompanyIds.push(compA.id);

    const [siteA1, siteA2, siteAInactive, siteAUnassigned] = await Promise.all([
      adminPrisma.site.create({
        data: {
          companyId: compA.id,
          code: "GP-01",
          name: "Gandhipuram Showroom",
          kind: SiteKind.SHOWROOM,
          hasWeighbridge: false,
          active: true,
        },
      }),
      adminPrisma.site.create({
        data: {
          companyId: compA.id,
          code: "UK-01",
          name: "Ukkadam Yard",
          kind: SiteKind.YARD,
          hasWeighbridge: true,
          active: true,
        },
      }),
      adminPrisma.site.create({
        data: {
          companyId: compA.id,
          code: "ZZ-INACT",
          name: "Closed Yard",
          kind: SiteKind.YARD,
          hasWeighbridge: false,
          active: false,
        },
      }),
      adminPrisma.site.create({
        data: {
          companyId: compA.id,
          code: "KP-01",
          name: "Kalapatti Yard (Unassigned)",
          kind: SiteKind.YARD,
          hasWeighbridge: true,
          active: true,
        },
      }),
    ]);

    siteA1Id = siteA1.id;
    siteA2Id = siteA2.id;
    siteAInactiveId = siteAInactive.id;
    siteAUnassignedId = siteAUnassigned.id;

    multiSiteLogin = `multi_${suffix}`;
    noSiteLogin = `nosite_${suffix}`;
    inactiveUserLogin = `inactive_${suffix}`;
    recordLoginRateLimitKey(multiSiteLogin);
    recordLoginRateLimitKey(noSiteLogin);
    recordLoginRateLimitKey(inactiveUserLogin);

    const [multiUser] = await Promise.all([
      adminPrisma.appUser.create({
        data: {
          companyId: compA.id,
          name: "Multi Site Supervisor",
          login: multiSiteLogin,
          passwordHash,
          role: UserRole.YARD_SUPERVISOR,
          active: true,
        },
      }),
      adminPrisma.appUser.create({
        data: {
          companyId: compA.id,
          name: "No Site User",
          login: noSiteLogin,
          passwordHash,
          role: UserRole.VIEWER,
          active: true,
        },
      }),
      adminPrisma.appUser.create({
        data: {
          companyId: compA.id,
          name: "Disabled User",
          login: inactiveUserLogin,
          passwordHash,
          role: UserRole.SHOWROOM_STAFF,
          active: false,
        },
      }),
    ]);

    // Assign active siteA1, active siteA2, AND inactive siteAInactive (never siteAUnassigned).
    await adminPrisma.userSite.createMany({
      data: [
        { companyId: compA.id, userId: multiUser.id, siteId: siteA1Id },
        { companyId: compA.id, userId: multiUser.id, siteId: siteA2Id },
        { companyId: compA.id, userId: multiUser.id, siteId: siteAInactiveId },
      ],
    });

    // Company B (active)
    const compB = await adminPrisma.company.create({
      data: { name: `LoginCo B ${suffix}`, active: true },
    });
    compBId = compB.id;
    createdCompanyIds.push(compB.id);

    const siteB1 = await adminPrisma.site.create({
      data: {
        companyId: compB.id,
        code: "B-SITE",
        name: "Company B Yard",
        kind: SiteKind.YARD,
        hasWeighbridge: true,
        active: true,
      },
    });
    siteB1Id = siteB1.id;

    companyBLogin = `compb_${suffix}`;
    recordLoginRateLimitKey(companyBLogin);
    const compBUser = await adminPrisma.appUser.create({
      data: {
        companyId: compB.id,
        name: "Company B Admin",
        login: companyBLogin,
        passwordHash,
        role: UserRole.ADMINISTRATOR,
        active: true,
      },
    });
    await adminPrisma.userSite.create({
      data: { companyId: compB.id, userId: compBUser.id, siteId: siteB1Id },
    });

    // Inactive Company C with active user
    const compC = await adminPrisma.company.create({
      data: { name: `LoginCo Inactive ${suffix}`, active: false },
    });
    createdCompanyIds.push(compC.id);
    inactiveCompanyLogin = `inactco_${suffix}`;
    recordLoginRateLimitKey(inactiveCompanyLogin);
    await adminPrisma.appUser.create({
      data: {
        companyId: compC.id,
        name: "User In Inactive Co",
        login: inactiveCompanyLogin,
        passwordHash,
        role: UserRole.PURCHASE,
        active: true,
      },
    });
  });

  afterAll(async () => {
    for (const companyId of createdCompanyIds) {
      await adminPrisma.userSite.deleteMany({ where: { companyId } });
      await adminPrisma.appUser.deleteMany({ where: { companyId } });
      await adminPrisma.site.deleteMany({ where: { companyId } });
      await adminPrisma.company.deleteMany({ where: { id: companyId } });
    }

    // Clean only per-login rate-limit keys created by this suite (never shared localhost IP keys).
    if (createdRateLimitKeys.size > 0) {
      await redis.del(...createdRateLimitKeys);
    }

    await redis.quit();
    if (appPrisma) {
      await appPrisma.$disconnect();
    }
    if (tempLoginRoleName) {
      await adminPrisma.$executeRawUnsafe(`DROP ROLE IF EXISTS "${tempLoginRoleName}"`);
    }
    await adminPrisma.$disconnect();
  });

  it("authenticates via stockroom_app auth_lookup + withCompany UserSite lookup, returning only active assigned sites and valid JWT", async () => {
    // Direct appPrisma query without withCompany fails closed under RLS.
    expect(await appPrisma.appUser.findMany({ where: { login: multiSiteLogin } })).toEqual([]);

    const app = buildTestApp();
    const res = await request(app)
      .post("/api/v1/auth/login")
      .send({ login: multiSiteLogin, password: validPassword });

    expect(res.status).toBe(200);
    expect(res.body.tokenType).toBe("Bearer");
    expect(res.body.expiresIn).toBe("8h");
    expect(res.body.user.companyId).toBe(compAId);
    expect(res.body.user.login).toBe(multiSiteLogin);
    expect(res.body.user.role).toBe(UserRole.YARD_SUPERVISOR);

    // Only active assigned sites in Company A returned; inactive, unassigned, and Company B sites excluded.
    expect(res.body.user.siteIds).toEqual([siteA1Id, siteA2Id]);
    expect(res.body.user.sites).toEqual([
      {
        id: siteA1Id,
        code: "GP-01",
        name: "Gandhipuram Showroom",
        kind: SiteKind.SHOWROOM,
        hasWeighbridge: false,
      },
      {
        id: siteA2Id,
        code: "UK-01",
        name: "Ukkadam Yard",
        kind: SiteKind.YARD,
        hasWeighbridge: true,
      },
    ]);
    expect(res.body.user.siteIds).not.toContain(siteAInactiveId);
    expect(res.body.user.siteIds).not.toContain(siteAUnassignedId);
    expect(res.body.user.siteIds).not.toContain(siteB1Id);

    const bodyJson = JSON.stringify(res.body);
    expect(bodyJson).not.toContain("passwordHash");
    expect(bodyJson).not.toContain("$argon2");

    const verified = await verifyAccessToken(res.body.token, { secret: TEST_JWT_SECRET });
    expect(verified.userId).toBe(res.body.user.id);
    expect(verified.companyId).toBe(compAId);
    expect(verified.role).toBe(UserRole.YARD_SUPERVISOR);
    expect(verified.iss).toBe("stockroom-api");
    expect(verified.aud).toBe("stockroom-web");
  });

  it("handles a user with no assigned sites without granting company sites implicitly", async () => {
    const app = buildTestApp();
    const res = await request(app)
      .post("/api/v1/auth/login")
      .send({ login: noSiteLogin, password: validPassword });

    expect(res.status).toBe(200);
    expect(res.body.user.companyId).toBe(compAId);
    expect(res.body.user.siteIds).toEqual([]);
    expect(res.body.user.sites).toEqual([]);
  });

  it("isolates Company B authentication from Company A sites and records", async () => {
    const app = buildTestApp();
    const res = await request(app)
      .post("/api/v1/auth/login")
      .send({ login: companyBLogin, password: validPassword });

    expect(res.status).toBe(200);
    expect(res.body.user.companyId).toBe(compBId);
    expect(res.body.user.siteIds).toEqual([siteB1Id]);
    expect(res.body.user.siteIds).not.toContain(siteA1Id);
    expect(res.body.user.siteIds).not.toContain(siteA2Id);
  });

  it("returns identical generic 401 for unknown login, wrong password, inactive user, and inactive company", async () => {
    const app = buildTestApp();

    const unknownLogin = `unknown_${randomUUID()}`;
    recordLoginRateLimitKey(unknownLogin);

    const cases = [
      { login: unknownLogin, password: validPassword },
      { login: multiSiteLogin, password: "WrongPassword!999" },
      { login: inactiveUserLogin, password: validPassword },
      { login: inactiveCompanyLogin, password: validPassword },
    ];

    for (const creds of cases) {
      const res = await request(app).post("/api/v1/auth/login").send(creds);
      expect(res.status).toBe(401);
      expect(res.body).toMatchObject({
        error: "invalid_credentials",
        message: "Invalid login or password",
      });
    }
  });

  it("enforces Redis rate limit cleanly across repeated attempts for a login", async () => {
    const targetLogin = `ratelimit_${randomUUID()}`;
    recordLoginRateLimitKey(targetLogin);
    const app = buildTestApp({
      rateLimitConfig: {
        perIp: { windowMs: 30_000, maxAttempts: 1000 },
        perLogin: { windowMs: 30_000, maxAttempts: 3 },
      },
    });

    for (let i = 0; i < 3; i++) {
      const res = await request(app)
        .post("/api/v1/auth/login")
        .send({ login: targetLogin, password: "wrong" });
      expect(res.status).toBe(401);
    }

    const blocked = await request(app)
      .post("/api/v1/auth/login")
      .send({ login: targetLogin, password: "wrong" });
    expect(blocked.status).toBe(429);
    expect(blocked.headers["retry-after"]).toBeDefined();
    expect(blocked.body.error).toBe("too_many_requests");
  });

  it("fails closed cleanly when APP_DATABASE_URL is missing, app DB is unavailable, Redis is unavailable, or unexpected DB error occurs", async () => {
    // 1. APP_DATABASE_URL missing
    const noAppDbApp = buildTestApp({ customAppPrisma: null });
    const resMissing = await request(noAppDbApp)
      .post("/api/v1/auth/login")
      .send({ login: multiSiteLogin, password: validPassword });
    expect(resMissing.status).toBe(503);
    expect(resMissing.body.error).toBe("authentication_not_configured");

    // 2. Application DB unavailable (unreachable port)
    const deadDbLogin = `failclosed_db_${randomUUID()}`;
    recordLoginRateLimitKey(deadDbLogin);
    const deadDbUrl = new URL(env.DATABASE_URL);
    deadDbUrl.port = "59999";
    const deadAppPrisma = createAppPrisma(deadDbUrl.toString());
    try {
      const deadDbApp = buildTestApp({ customAppPrisma: deadAppPrisma });
      const resDeadDb = await request(deadDbApp)
        .post("/api/v1/auth/login")
        .send({ login: deadDbLogin, password: validPassword });
      expect(resDeadDb.status).toBe(503);
      expect(resDeadDb.body.error).toBe("service_unavailable");
      expect(JSON.stringify(resDeadDb.body)).not.toContain("59999");
    } finally {
      await deadAppPrisma.$disconnect();
    }

    // 3. Redis unavailable (unreachable port; no real wait because timeoutMs is bounded)
    const deadRedis = new Redis("redis://127.0.0.1:59998", {
      maxRetriesPerRequest: 1,
      retryStrategy: () => null,
    });
    deadRedis.on("error", () => {});
    try {
      const deadRedisApp = buildTestApp({
        customRedis: deadRedis,
        rateLimitConfig: {
          perIp: { windowMs: 60_000, maxAttempts: 1000 },
          timeoutMs: 250,
        },
      });
      const resDeadRedis = await request(deadRedisApp)
        .post("/api/v1/auth/login")
        .send({ login: multiSiteLogin, password: validPassword });
      expect(resDeadRedis.status).toBe(503);
      expect(resDeadRedis.body.error).toBe("service_unavailable");
      expect(JSON.stringify(resDeadRedis.body)).not.toContain("59998");
    } finally {
      deadRedis.disconnect();
    }

    // 4. Unexpected DB error
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const unexpectedDbLogin = `failclosed_err_${randomUUID()}`;
      recordLoginRateLimitKey(unexpectedDbLogin);
      const brokenPrisma = {
        $queryRaw: vi.fn(async () => {
          throw new Error("internal relation app_user schema dump");
        }),
      } as unknown as PrismaClient;
      const unexpectedApp = buildTestApp({ customAppPrisma: brokenPrisma });
      const resUnexpected = await request(unexpectedApp)
        .post("/api/v1/auth/login")
        .send({ login: unexpectedDbLogin, password: validPassword });
      expect(resUnexpected.status).toBe(500);
      expect(resUnexpected.body).toMatchObject({ error: "internal_error" });
      expect(JSON.stringify(resUnexpected.body)).not.toContain("app_user");
    } finally {
      consoleSpy.mockRestore();
    }
  });
});
