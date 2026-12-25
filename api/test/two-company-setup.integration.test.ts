import type { Redis as RedisClient } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadEnv } from "../src/config/env.js";
import { SiteKind, UserRole, type PrismaClient } from "../src/generated/prisma/client.js";
import { createAdminPrisma } from "../src/lib/prisma.js";
import { createRedis } from "../src/lib/redis.js";
import { withCompany } from "../src/lib/with-company.js";
import {
  TWO_COMPANY_TEST_JWT_SECRET,
  createRestrictedTestAppClient,
  createTwoCompanyFixture,
  getFixtureRateLimitKeys,
  type TwoCompanyFixture,
} from "./two-company-fixture.js";

describe("Module 1 – Two-Company Test Setup (PostgreSQL + RLS + Auth integration)", () => {
  const env = loadEnv();
  const adminPrisma = createAdminPrisma(env.DATABASE_URL);
  const redis: RedisClient = createRedis(env.REDIS_URL);

  let appPrisma!: PrismaClient;
  let disconnectAppPrisma: (() => Promise<void>) | undefined;
  const activeFixtures: TwoCompanyFixture[] = [];
  const createdRateLimitKeys = new Set<string>();

  function buildAuthApp() {
    return createApp({
      corsOrigins: [],
      probes: { database: () => adminPrisma.$queryRaw`SELECT 1`, redis: () => redis.ping() },
      auth: {
        appPrisma,
        redis,
        jwtOptions: { secret: TWO_COMPANY_TEST_JWT_SECRET, expiresIn: "8h" },
        // Prevent parallel integration suites sharing localhost IP from triggering 429;
        // per-login keys remain isolated per UUID login and cleaned up explicitly below.
        rateLimitConfig: {
          perIp: { windowMs: 60_000, maxAttempts: 1000 },
        },
      },
    });
  }

  beforeAll(async () => {
    const clientHandle = await createRestrictedTestAppClient(adminPrisma, env);
    appPrisma = clientHandle.appPrisma;
    disconnectAppPrisma = clientHandle.disconnect;
  });

  afterAll(async () => {
    try {
      for (const fixture of activeFixtures) {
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
      // Disconnect adminPrisma after disconnectAppPrisma so temp-role DROP succeeds first.
      await adminPrisma.$disconnect().catch(() => undefined);
    }
  });

  it("seeds two independent companies with separate users, sites, items, authenticates each via POST /auth/login, and enforces RLS separation", async () => {
    const fixture = await createTwoCompanyFixture(adminPrisma);
    activeFixtures.push(fixture);
    for (const key of getFixtureRateLimitKeys(fixture)) {
      createdRateLimitKeys.add(key);
    }

    const { companyA, companyB } = fixture;
    expect(companyA.companyId).not.toBe(companyB.companyId);
    expect(companyA.companyName).toContain("Kovai Build Mart");
    expect(companyB.companyName).toContain("Separate Test Company");

    // Unscoped restricted appPrisma queries (without withCompany) must return zero tenant records under RLS.
    expect(await appPrisma.company.findMany()).toEqual([]);
    expect(await appPrisma.location.findMany()).toEqual([]);
    expect(await appPrisma.userSite.findMany()).toEqual([]);
    expect(await appPrisma.itemUnit.findMany()).toEqual([]);
    expect(await appPrisma.itemSourceKey.findMany()).toEqual([]);

    // Authenticate Company A & Company B users using the production login endpoint.
    const app = buildAuthApp();
    const loginA = await fixture.loginUser(app, companyA.users.yardSupervisor);
    expect(loginA.status).toBe(200);
    expect(loginA.token).toEqual(expect.any(String));
    expect(loginA.body["user"]).toMatchObject({
      id: companyA.users.yardSupervisor.id,
      companyId: companyA.companyId,
      role: UserRole.YARD_SUPERVISOR,
      siteIds: [companyA.sites.yard.id],
    });

    const loginB = await fixture.loginUser(app, companyB.users.showroomStaff);
    expect(loginB.status).toBe(200);
    expect(loginB.token).toEqual(expect.any(String));
    expect(loginB.body["user"]).toMatchObject({
      id: companyB.users.showroomStaff.id,
      companyId: companyB.companyId,
      role: UserRole.SHOWROOM_STAFF,
      siteIds: [companyB.sites.showroom.id],
    });

    // Under restricted stockroom_app + PostgreSQL RLS, Company A sees only Company A records across tenant tables.
    const scopeA = await withCompany(appPrisma, companyA.companyId, async (tx) => {
      // One query at a time: an interactive transaction uses a single connection.
      const companies = await tx.company.findMany();
      const sites = await tx.site.findMany();
      const locations = await tx.location.findMany();
      const users = await tx.appUser.findMany();
      const userSites = await tx.userSite.findMany();
      const items = await tx.item.findMany();
      const itemUnits = await tx.itemUnit.findMany();
      const itemSourceKeys = await tx.itemSourceKey.findMany();
      const foreignCompany = await tx.company.findUnique({ where: { id: companyB.companyId } });
      const foreignLocation = await tx.location.findUnique({ where: { id: companyB.sites.yard.mainLocationId } });
      const foreignItem = await tx.item.findUnique({ where: { id: companyB.items.primaryItemId } });
      return {
        companies,
        sites,
        locations,
        users,
        userSites,
        items,
        itemUnits,
        itemSourceKeys,
        foreignCompany,
        foreignLocation,
        foreignItem,
      };
    });

    expect(scopeA.companies.map((c) => c.id)).toEqual([companyA.companyId]);
    expect(scopeA.sites.every((s) => s.companyId === companyA.companyId)).toBe(true);
    expect(scopeA.sites.map((s) => s.kind).sort()).toEqual(
      [SiteKind.SHOWROOM, SiteKind.TRANSIT, SiteKind.YARD].sort(),
    );
    expect(scopeA.locations.map((l) => l.id).sort()).toEqual(
      [
        companyA.sites.yard.mainLocationId,
        companyA.sites.showroom.mainLocationId,
        companyA.sites.transit.mainLocationId,
      ].sort(),
    );
    expect(scopeA.locations.every((l) => l.companyId === companyA.companyId)).toBe(true);
    expect(scopeA.users.every((u) => u.companyId === companyA.companyId)).toBe(true);
    expect(scopeA.userSites.length).toBeGreaterThan(0);
    expect(scopeA.userSites.every((us) => us.companyId === companyA.companyId)).toBe(true);
    expect(scopeA.items.map((i) => i.id).sort()).toEqual(
      [companyA.items.primaryItemId, companyA.items.secondaryItemId].sort(),
    );
    expect(scopeA.itemUnits.map((iu) => iu.itemId).sort()).toEqual(
      [companyA.items.primaryItemId, companyA.items.secondaryItemId].sort(),
    );
    expect(scopeA.itemUnits.every((iu) => iu.companyId === companyA.companyId)).toBe(true);
    expect(scopeA.itemSourceKeys.map((sk) => sk.sourceKey).sort()).toEqual(
      [companyA.items.primarySourceKey, companyA.items.secondarySourceKey].sort(),
    );
    expect(scopeA.itemSourceKeys.every((sk) => sk.companyId === companyA.companyId)).toBe(true);
    expect(scopeA.foreignCompany).toBeNull();
    expect(scopeA.foreignLocation).toBeNull();
    expect(scopeA.foreignItem).toBeNull();

    // Company B sees only Company B records.
    const scopeB = await withCompany(appPrisma, companyB.companyId, async (tx) => {
      // One query at a time: an interactive transaction uses a single connection.
      const companies = await tx.company.findMany();
      const sites = await tx.site.findMany();
      const locations = await tx.location.findMany();
      const users = await tx.appUser.findMany();
      const userSites = await tx.userSite.findMany();
      const items = await tx.item.findMany();
      const itemUnits = await tx.itemUnit.findMany();
      const itemSourceKeys = await tx.itemSourceKey.findMany();
      return {
        companies,
        sites,
        locations,
        users,
        userSites,
        items,
        itemUnits,
        itemSourceKeys,
      };
    });

    expect(scopeB.companies.map((c) => c.id)).toEqual([companyB.companyId]);
    expect(scopeB.sites.every((s) => s.companyId === companyB.companyId)).toBe(true);
    expect(scopeB.locations.every((l) => l.companyId === companyB.companyId)).toBe(true);
    expect(scopeB.users.every((u) => u.companyId === companyB.companyId)).toBe(true);
    expect(scopeB.userSites.every((us) => us.companyId === companyB.companyId)).toBe(true);
    expect(scopeB.items.map((i) => i.id).sort()).toEqual(
      [companyB.items.primaryItemId, companyB.items.secondaryItemId].sort(),
    );
    expect(scopeB.itemUnits.every((iu) => iu.companyId === companyB.companyId)).toBe(true);
    expect(scopeB.itemSourceKeys.map((sk) => sk.sourceKey).sort()).toEqual(
      [companyB.items.primarySourceKey, companyB.items.secondarySourceKey].sort(),
    );
  });

  it("supports repeated fixture instantiation without conflicts and cleans up only its own records", async () => {
    const fixture1 = await createTwoCompanyFixture(adminPrisma);
    activeFixtures.push(fixture1);
    const fixture2 = await createTwoCompanyFixture(adminPrisma);
    activeFixtures.push(fixture2);

    expect(fixture1.companyA.companyId).not.toBe(fixture2.companyA.companyId);
    expect(fixture1.companyB.companyId).not.toBe(fixture2.companyB.companyId);

    // Delete only fixture1 and verify fixture2 remains completely intact.
    await fixture1.cleanup();
    const removedIdx = activeFixtures.indexOf(fixture1);
    if (removedIdx >= 0) activeFixtures.splice(removedIdx, 1);

    const remaining1 = await adminPrisma.company.findMany({
      where: { id: { in: fixture1.createdCompanyIds } },
    });
    const remaining2 = await adminPrisma.company.findMany({
      where: { id: { in: fixture2.createdCompanyIds } },
    });

    expect(remaining1).toEqual([]);
    expect(remaining2.map((c) => c.id).sort()).toEqual([...fixture2.createdCompanyIds].sort());
  });
});
