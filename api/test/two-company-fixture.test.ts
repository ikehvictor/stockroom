import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { SiteKind, UserRole, type PrismaClient } from "../src/generated/prisma/client.js";
import { verifyAccessToken } from "../src/modules/auth/jwt.js";
import { verifyPassword } from "../src/modules/auth/password.js";
import {
  DEFAULT_FIXTURE_PASSWORD,
  TWO_COMPANY_TEST_JWT_SECRET,
  cleanupTwoCompanyFixture,
  createTwoCompanyFixture,
  fixtureLoginRateLimitKey,
  getFixtureRateLimitKeys,
} from "./two-company-fixture.js";

function makeInMemoryPrisma() {
  let idCounter = 0;
  const nextId = (prefix: string) => `${prefix}-${++idCounter}`;

  const state = {
    companies: [] as Array<Record<string, unknown>>,
    units: [] as Array<Record<string, unknown>>,
    sites: [] as Array<Record<string, unknown>>,
    locations: [] as Array<Record<string, unknown>>,
    users: [] as Array<Record<string, unknown>>,
    userSites: [] as Array<Record<string, unknown>>,
    categories: [] as Array<Record<string, unknown>>,
    brands: [] as Array<Record<string, unknown>>,
    suppliers: [] as Array<Record<string, unknown>>,
    items: [] as Array<Record<string, unknown>>,
    itemSourceKeys: [] as Array<Record<string, unknown>>,
    itemUnits: [] as Array<Record<string, unknown>>,
    stockBalances: [] as Array<Record<string, unknown>>,
    movements: [] as Array<Record<string, unknown>>,
  };

  const deleteOrder: string[] = [];

  const mockPrisma = {
    company: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextId("comp"), active: true, ...data };
        state.companies.push(row);
        return row;
      }),
      deleteMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => {
        deleteOrder.push("company");
        const ids = new Set(where.id.in);
        state.companies = state.companies.filter((c) => !ids.has(String(c["id"])));
        return { count: ids.size };
      }),
    },
    unit: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        state.units.push(data);
        return data;
      }),
      deleteMany: vi.fn(async ({ where }: { where: { code: { in: string[] } } }) => {
        deleteOrder.push("unit");
        const codes = new Set(where.code.in);
        state.units = state.units.filter((u) => !codes.has(String(u["code"])));
        return { count: codes.size };
      }),
    },
    site: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextId("site"), active: true, ...data };
        state.sites.push(row);
        return row;
      }),
      deleteMany: vi.fn(async ({ where }: { where: { companyId: { in: string[] } } }) => {
        deleteOrder.push("site");
        const ids = new Set(where.companyId.in);
        state.sites = state.sites.filter((s) => !ids.has(String(s["companyId"])));
        return { count: ids.size };
      }),
    },
    location: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextId("loc"), active: true, ...data };
        state.locations.push(row);
        return row;
      }),
      deleteMany: vi.fn(async ({ where }: { where: { companyId: { in: string[] } } }) => {
        deleteOrder.push("location");
        const ids = new Set(where.companyId.in);
        state.locations = state.locations.filter((l) => !ids.has(String(l["companyId"])));
        return { count: ids.size };
      }),
    },
    appUser: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextId("user"), active: true, ...data };
        state.users.push(row);
        return row;
      }),
      deleteMany: vi.fn(async ({ where }: { where: { companyId: { in: string[] } } }) => {
        deleteOrder.push("appUser");
        const ids = new Set(where.companyId.in);
        state.users = state.users.filter((u) => !ids.has(String(u["companyId"])));
        return { count: ids.size };
      }),
    },
    userSite: {
      createMany: vi.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => {
        state.userSites.push(...data);
        return { count: data.length };
      }),
      deleteMany: vi.fn(async ({ where }: { where: { companyId: { in: string[] } } }) => {
        deleteOrder.push("userSite");
        const ids = new Set(where.companyId.in);
        state.userSites = state.userSites.filter((us) => !ids.has(String(us["companyId"])));
        return { count: ids.size };
      }),
    },
    category: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextId("cat"), ...data };
        state.categories.push(row);
        return row;
      }),
      deleteMany: vi.fn(async ({ where }: { where: { companyId: { in: string[] } } }) => {
        deleteOrder.push("category");
        const ids = new Set(where.companyId.in);
        state.categories = state.categories.filter((c) => !ids.has(String(c["companyId"])));
        return { count: ids.size };
      }),
    },
    brand: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextId("brand"), ...data };
        state.brands.push(row);
        return row;
      }),
      deleteMany: vi.fn(async ({ where }: { where: { companyId: { in: string[] } } }) => {
        deleteOrder.push("brand");
        const ids = new Set(where.companyId.in);
        state.brands = state.brands.filter((b) => !ids.has(String(b["companyId"])));
        return { count: ids.size };
      }),
    },
    supplier: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextId("supp"), ...data };
        state.suppliers.push(row);
        return row;
      }),
      deleteMany: vi.fn(async ({ where }: { where: { companyId: { in: string[] } } }) => {
        deleteOrder.push("supplier");
        const ids = new Set(where.companyId.in);
        state.suppliers = state.suppliers.filter((s) => !ids.has(String(s["companyId"])));
        return { count: ids.size };
      }),
    },
    item: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextId("item"), active: true, ...data };
        state.items.push(row);
        return row;
      }),
      deleteMany: vi.fn(async ({ where }: { where: { companyId: { in: string[] } } }) => {
        deleteOrder.push("item");
        const ids = new Set(where.companyId.in);
        state.items = state.items.filter((i) => !ids.has(String(i["companyId"])));
        return { count: ids.size };
      }),
    },
    itemSourceKey: {
      createMany: vi.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => {
        state.itemSourceKeys.push(...data);
        return { count: data.length };
      }),
      deleteMany: vi.fn(async ({ where }: { where: { companyId: { in: string[] } } }) => {
        deleteOrder.push("itemSourceKey");
        const ids = new Set(where.companyId.in);
        state.itemSourceKeys = state.itemSourceKeys.filter((k) => !ids.has(String(k["companyId"])));
        return { count: ids.size };
      }),
    },
    itemUnit: {
      createMany: vi.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => {
        state.itemUnits.push(...data);
        return { count: data.length };
      }),
      deleteMany: vi.fn(async ({ where }: { where: { companyId: { in: string[] } } }) => {
        deleteOrder.push("itemUnit");
        const ids = new Set(where.companyId.in);
        state.itemUnits = state.itemUnits.filter((u) => !ids.has(String(u["companyId"])));
        return { count: ids.size };
      }),
    },
    stockBalance: {
      deleteMany: vi.fn(async ({ where }: { where: { companyId: { in: string[] } } }) => {
        deleteOrder.push("stockBalance");
        const ids = new Set(where.companyId.in);
        state.stockBalances = state.stockBalances.filter((b) => !ids.has(String(b["companyId"])));
        return { count: ids.size };
      }),
    },
    movement: {
      findMany: vi.fn(async ({ where }: { where: { companyId: { in: string[] } } }) => {
        const ids = new Set(where.companyId.in);
        return state.movements.filter((m) => ids.has(String(m["companyId"])));
      }),
    },
  };

  return { prisma: mockPrisma as unknown as PrismaClient, mockPrisma, state, deleteOrder };
}

describe("two-company test fixture (unit)", () => {
  it("creates independent Company A (Kovai Build Mart) and Company B with separate users, sites, items, and valid auth helpers", async () => {
    const { prisma, state, deleteOrder } = makeInMemoryPrisma();
    state.companies.push({ id: "prod-like-company", name: "Existing External Company" });

    const fixture = await createTwoCompanyFixture(prisma);

    expect(fixture.companyA.companyId).not.toBe(fixture.companyB.companyId);
    expect(fixture.companyA.companyName).toContain("Kovai Build Mart");
    expect(fixture.companyB.companyName).toContain("Separate Test Company");
    expect(fixture.createdCompanyUnits).toEqual([
      { companyId: fixture.companyA.companyId, unitCode: fixture.companyA.items.unitCode },
      { companyId: fixture.companyB.companyId, unitCode: fixture.companyB.items.unitCode },
    ]);

    // Distinct users scoped strictly to their own company
    const usersA = [
      fixture.companyA.users.admin,
      fixture.companyA.users.yardSupervisor,
      fixture.companyA.users.showroomStaff,
    ];
    const usersB = [
      fixture.companyB.users.admin,
      fixture.companyB.users.yardSupervisor,
      fixture.companyB.users.showroomStaff,
    ];
    expect(usersA.every((u) => u.companyId === fixture.companyA.companyId)).toBe(true);
    expect(usersB.every((u) => u.companyId === fixture.companyB.companyId)).toBe(true);
    expect(new Set([...usersA, ...usersB].map((u) => u.login)).size).toBe(6);

    // Rate-limit helper targets only the fixture's 6 logins with sha256 digests
    const rlKeys = getFixtureRateLimitKeys(fixture);
    expect(rlKeys).toHaveLength(6);
    const expectedFirstDigest = createHash("sha256")
      .update(fixture.companyA.users.admin.login.trim().toLowerCase(), "utf8")
      .digest("hex");
    expect(rlKeys[0]).toBe(`auth:rl:login:${expectedFirstDigest}`);
    expect(fixtureLoginRateLimitKey(`  ${fixture.companyA.users.admin.login.toUpperCase()} `)).toBe(
      rlKeys[0],
    );

    // Real Argon2id hash stored in appUser records
    const storedHash = String(state.users[0]?.["passwordHash"] ?? "");
    expect(await verifyPassword(DEFAULT_FIXTURE_PASSWORD, storedHash)).toBe(true);

    // Sites & UserSite bindings match respective companies
    expect(fixture.companyA.sites.yard.kind).toBe(SiteKind.YARD);
    expect(fixture.companyA.sites.showroom.kind).toBe(SiteKind.SHOWROOM);
    expect(fixture.companyA.sites.transit.kind).toBe(SiteKind.TRANSIT);
    expect(fixture.companyB.sites.yard.companyId).toBe(fixture.companyB.companyId);
    expect(fixture.companyB.sites.showroom.companyId).toBe(fixture.companyB.companyId);

    // JWT helper emits verified companyId, userId, and role
    const tokenA = await fixture.signToken(fixture.companyA.users.yardSupervisor);
    const verifiedA = await verifyAccessToken(tokenA, { secret: TWO_COMPANY_TEST_JWT_SECRET });
    expect(verifiedA).toMatchObject({
      userId: fixture.companyA.users.yardSupervisor.id,
      companyId: fixture.companyA.companyId,
      role: UserRole.YARD_SUPERVISOR,
    });

    // Cleanup removes strictly fixture records in reverse FK order and preserves external rows
    await fixture.cleanup();
    expect(state.companies).toEqual([{ id: "prod-like-company", name: "Existing External Company" }]);
    expect(state.users).toEqual([]);
    expect(state.sites).toEqual([]);
    expect(state.items).toEqual([]);
    expect(state.units).toEqual([]);
    expect(deleteOrder).toEqual([
      "userSite",
      "itemUnit",
      "itemSourceKey",
      "stockBalance",
      "item",
      "category",
      "brand",
      "supplier",
      "location",
      "appUser",
      "site",
      "company",
      "unit",
    ]);
  });

  it("supports repeatable runs, cleans removable Company B & Unit when Company A has movements, and rolls back partial failure", async () => {
    const { prisma, state } = makeInMemoryPrisma();
    const first = await createTwoCompanyFixture(prisma);
    const second = await createTwoCompanyFixture(prisma);

    expect(first.suffix).not.toBe(second.suffix);
    expect(first.companyA.companyId).not.toBe(second.companyA.companyId);
    expect(first.companyA.users.admin.login).not.toBe(second.companyA.users.admin.login);

    // Mark only first.companyA as having an append-only ledger movement; first.companyB has none
    state.movements.push({ id: "mov-1", companyId: first.companyA.companyId });
    await cleanupTwoCompanyFixture(prisma, first.createdCompanyUnits);
    expect(state.companies.some((c) => c.id === first.companyA.companyId)).toBe(true);
    expect(state.units.some((u) => u["code"] === first.createdUnitCodes[0])).toBe(true);
    expect(state.companies.some((c) => c.id === first.companyB.companyId)).toBe(false);
    expect(state.units.some((u) => u["code"] === first.createdUnitCodes[1])).toBe(false);

    // Second fixture cleans up completely without touching first.companyA
    await second.cleanup();
    expect(state.companies.some((c) => c.id === second.companyA.companyId)).toBe(false);
    expect(state.companies.some((c) => c.id === second.companyB.companyId)).toBe(false);
    expect(state.units.some((u) => u["code"] === second.createdUnitCodes[0])).toBe(false);
    expect(state.units.some((u) => u["code"] === second.createdUnitCodes[1])).toBe(false);

    // Partial failure during Company B creation rolls back Company A & its unit cleanly
    const partial = makeInMemoryPrisma();
    const baseCreate = partial.mockPrisma.company.create.getMockImplementation()!;
    let companyCreateCount = 0;
    partial.mockPrisma.company.create.mockImplementation(async (args) => {
      companyCreateCount += 1;
      if (companyCreateCount === 2) {
        throw new Error("Simulated Company B failure");
      }
      return baseCreate(args);
    });

    await expect(createTwoCompanyFixture(partial.prisma)).rejects.toThrow("Simulated Company B failure");
    expect(partial.state.companies).toEqual([]);
    expect(partial.state.units).toEqual([]);
    expect(partial.state.sites).toEqual([]);
    expect(partial.state.users).toEqual([]);
    expect(partial.state.items).toEqual([]);
  });
});
