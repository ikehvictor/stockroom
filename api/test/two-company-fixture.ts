import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Express } from "express";
import request from "supertest";
import { loadEnv } from "../src/config/env.js";
import { SiteKind, UserRole, type PrismaClient } from "../src/generated/prisma/client.js";
import { createAppPrisma } from "../src/lib/prisma.js";
import { signAccessToken, type JwtOptions } from "../src/modules/auth/jwt.js";
import { hashPassword } from "../src/modules/auth/password.js";

export const DEFAULT_FIXTURE_PASSWORD = "StockRoom!Test#2026";
export const TWO_COMPANY_TEST_JWT_SECRET = "week3_two_company_fixture_jwt_secret_at_least_32_bytes";

let cachedPasswordHash: { password: string; hash: string } | null = null;

async function getPasswordHash(password: string): Promise<string> {
  if (cachedPasswordHash && cachedPasswordHash.password === password) {
    return cachedPasswordHash.hash;
  }
  const hash = await hashPassword(password);
  cachedPasswordHash = { password, hash };
  return hash;
}

export interface SiteFixture {
  id: string;
  companyId: string;
  code: string;
  name: string;
  kind: SiteKind;
  hasWeighbridge: boolean;
  mainLocationId: string;
}

export interface UserFixture {
  id: string;
  companyId: string;
  name: string;
  login: string;
  password: string;
  role: UserRole;
  assignedSiteIds: string[];
}

export interface ItemMasterFixture {
  unitCode: string;
  categoryId: string;
  brandId: string;
  supplierId: string;
  primaryItemId: string;
  primaryItemCode: string;
  primarySourceKey: string;
  secondaryItemId: string;
  secondaryItemCode: string;
  secondarySourceKey: string;
}

export interface CompanyFixture {
  label: "companyA" | "companyB";
  companyId: string;
  companyName: string;
  sites: {
    yard: SiteFixture;
    showroom: SiteFixture;
    transit: SiteFixture;
  };
  users: {
    admin: UserFixture;
    yardSupervisor: UserFixture;
    showroomStaff: UserFixture;
  };
  items: ItemMasterFixture;
}

export interface CompanyUnitRecord {
  companyId: string;
  unitCode: string;
}

export interface TwoCompanyFixture {
  suffix: string;
  companyA: CompanyFixture;
  companyB: CompanyFixture;
  createdCompanyIds: [string, string];
  createdUnitCodes: [string, string];
  createdCompanyUnits: [CompanyUnitRecord, CompanyUnitRecord];
  signToken: (user: UserFixture, jwtOptions?: JwtOptions) => Promise<string>;
  loginUser: (
    app: Express,
    user: UserFixture,
  ) => Promise<{ status: number; token?: string; body: Record<string, unknown> }>;
  cleanup: () => Promise<void>;
}

/** Matches `auth:rl:login:<sha256>` in `src/modules/auth/rate-limit.ts` for targeted Redis cleanup. */
export function fixtureLoginRateLimitKey(login: string): string {
  const digest = createHash("sha256").update(login.trim().toLowerCase(), "utf8").digest("hex");
  return `auth:rl:login:${digest}`;
}

export function getFixtureRateLimitKeys(fixture: Pick<TwoCompanyFixture, "companyA" | "companyB">): string[] {
  return [
    fixture.companyA.users.admin.login,
    fixture.companyA.users.yardSupervisor.login,
    fixture.companyA.users.showroomStaff.login,
    fixture.companyB.users.admin.login,
    fixture.companyB.users.yardSupervisor.login,
    fixture.companyB.users.showroomStaff.login,
  ].map(fixtureLoginRateLimitKey);
}

interface CompanyBlueprint {
  label: "companyA" | "companyB";
  companyName: string;
  loginPrefix: string;
  unitPrefix: string;
  yard: { code: string; name: string };
  showroom: { code: string; name: string };
  categoryName: string;
  brandName: string;
  supplierName: string;
  primaryItem: { codePrefix: string; name: string; tracksPieces: boolean };
  secondaryItem: { codePrefix: string; name: string; tracksPieces: boolean };
}

async function seedSingleCompany(
  adminPrisma: PrismaClient,
  blueprint: CompanyBlueprint,
  suffix: string,
  password: string,
  passwordHash: string,
): Promise<{ fixture: CompanyFixture; unitCode: string }> {
  let createdCompanyId: string | null = null;
  let createdUnitCode: string | null = null;

  try {
    const company = await adminPrisma.company.create({
      data: {
        name: `${blueprint.companyName} (${suffix})`,
        active: true,
      },
    });
    createdCompanyId = company.id;

    const unitCode = `${blueprint.unitPrefix}_${suffix.slice(0, 8)}`;
    await adminPrisma.unit.create({
      data: {
        code: unitCode,
        name: `Test Unit ${blueprint.unitPrefix}`,
      },
    });
    createdUnitCode = unitCode;

    const [yardSite, showroomSite, transitSite] = await Promise.all([
      adminPrisma.site.create({
        data: {
          companyId: company.id,
          code: blueprint.yard.code,
          name: blueprint.yard.name,
          kind: SiteKind.YARD,
          hasWeighbridge: true,
          active: true,
        },
      }),
      adminPrisma.site.create({
        data: {
          companyId: company.id,
          code: blueprint.showroom.code,
          name: blueprint.showroom.name,
          kind: SiteKind.SHOWROOM,
          hasWeighbridge: false,
          active: true,
        },
      }),
      adminPrisma.site.create({
        data: {
          companyId: company.id,
          code: "TRANSIT",
          name: "In Transit",
          kind: SiteKind.TRANSIT,
          hasWeighbridge: false,
          active: true,
        },
      }),
    ]);

    const [yardMainLoc, showroomMainLoc, transitMainLoc] = await Promise.all([
      adminPrisma.location.create({
        data: { companyId: company.id, siteId: yardSite.id, code: "MAIN", active: true },
      }),
      adminPrisma.location.create({
        data: { companyId: company.id, siteId: showroomSite.id, code: "MAIN", active: true },
      }),
      adminPrisma.location.create({
        data: { companyId: company.id, siteId: transitSite.id, code: "MAIN", active: true },
      }),
    ]);

    const [adminUser, yardUser, showroomUser] = await Promise.all([
      adminPrisma.appUser.create({
        data: {
          companyId: company.id,
          name: `${blueprint.companyName} Admin`,
          login: `${blueprint.loginPrefix}_admin_${suffix}`,
          passwordHash,
          role: UserRole.ADMINISTRATOR,
          active: true,
        },
      }),
      adminPrisma.appUser.create({
        data: {
          companyId: company.id,
          name: `${blueprint.companyName} Yard Supervisor`,
          login: `${blueprint.loginPrefix}_yard_${suffix}`,
          passwordHash,
          role: UserRole.YARD_SUPERVISOR,
          active: true,
        },
      }),
      adminPrisma.appUser.create({
        data: {
          companyId: company.id,
          name: `${blueprint.companyName} Showroom Staff`,
          login: `${blueprint.loginPrefix}_showroom_${suffix}`,
          passwordHash,
          role: UserRole.SHOWROOM_STAFF,
          active: true,
        },
      }),
    ]);

    await adminPrisma.userSite.createMany({
      data: [
        { companyId: company.id, userId: adminUser.id, siteId: yardSite.id },
        { companyId: company.id, userId: adminUser.id, siteId: showroomSite.id },
        { companyId: company.id, userId: yardUser.id, siteId: yardSite.id },
        { companyId: company.id, userId: showroomUser.id, siteId: showroomSite.id },
      ],
    });

    const [category, brand, supplier] = await Promise.all([
      adminPrisma.category.create({
        data: { companyId: company.id, name: `${blueprint.categoryName} (${suffix})` },
      }),
      adminPrisma.brand.create({
        data: { companyId: company.id, name: `${blueprint.brandName} (${suffix})` },
      }),
      adminPrisma.supplier.create({
        data: { companyId: company.id, name: `${blueprint.supplierName} (${suffix})` },
      }),
    ]);

    const primaryCode = `${blueprint.primaryItem.codePrefix}-${suffix.slice(0, 6)}`;
    const secondaryCode = `${blueprint.secondaryItem.codePrefix}-${suffix.slice(0, 6)}`;

    const [primaryItem, secondaryItem] = await Promise.all([
      adminPrisma.item.create({
        data: {
          companyId: company.id,
          code: primaryCode,
          name: blueprint.primaryItem.name,
          categoryId: category.id,
          brandId: brand.id,
          baseUnit: unitCode,
          tracksPieces: blueprint.primaryItem.tracksPieces,
          active: true,
        },
      }),
      adminPrisma.item.create({
        data: {
          companyId: company.id,
          code: secondaryCode,
          name: blueprint.secondaryItem.name,
          categoryId: category.id,
          brandId: brand.id,
          baseUnit: unitCode,
          tracksPieces: blueprint.secondaryItem.tracksPieces,
          active: true,
        },
      }),
    ]);

    const primarySourceKey = `${blueprint.loginPrefix.toUpperCase()}_SRC_1_${suffix}`;
    const secondarySourceKey = `${blueprint.loginPrefix.toUpperCase()}_SRC_2_${suffix}`;

    await adminPrisma.itemSourceKey.createMany({
      data: [
        { companyId: company.id, sourceKey: primarySourceKey, itemId: primaryItem.id },
        { companyId: company.id, sourceKey: secondarySourceKey, itemId: secondaryItem.id },
      ],
    });

    await adminPrisma.itemUnit.createMany({
      data: [
        {
          companyId: company.id,
          itemId: primaryItem.id,
          unitCode,
          basePerUnit: "1.000000",
        },
        {
          companyId: company.id,
          itemId: secondaryItem.id,
          unitCode,
          basePerUnit: "1.000000",
        },
      ],
    });

    return {
      unitCode,
      fixture: {
        label: blueprint.label,
        companyId: company.id,
        companyName: company.name,
        sites: {
          yard: {
            id: yardSite.id,
            companyId: company.id,
            code: yardSite.code,
            name: yardSite.name,
            kind: yardSite.kind,
            hasWeighbridge: yardSite.hasWeighbridge,
            mainLocationId: yardMainLoc.id,
          },
          showroom: {
            id: showroomSite.id,
            companyId: company.id,
            code: showroomSite.code,
            name: showroomSite.name,
            kind: showroomSite.kind,
            hasWeighbridge: showroomSite.hasWeighbridge,
            mainLocationId: showroomMainLoc.id,
          },
          transit: {
            id: transitSite.id,
            companyId: company.id,
            code: transitSite.code,
            name: transitSite.name,
            kind: transitSite.kind,
            hasWeighbridge: transitSite.hasWeighbridge,
            mainLocationId: transitMainLoc.id,
          },
        },
        users: {
          admin: {
            id: adminUser.id,
            companyId: company.id,
            name: adminUser.name,
            login: adminUser.login,
            password,
            role: adminUser.role,
            assignedSiteIds: [yardSite.id, showroomSite.id],
          },
          yardSupervisor: {
            id: yardUser.id,
            companyId: company.id,
            name: yardUser.name,
            login: yardUser.login,
            password,
            role: yardUser.role,
            assignedSiteIds: [yardSite.id],
          },
          showroomStaff: {
            id: showroomUser.id,
            companyId: company.id,
            name: showroomUser.name,
            login: showroomUser.login,
            password,
            role: showroomUser.role,
            assignedSiteIds: [showroomSite.id],
          },
        },
        items: {
          unitCode,
          categoryId: category.id,
          brandId: brand.id,
          supplierId: supplier.id,
          primaryItemId: primaryItem.id,
          primaryItemCode: primaryItem.code,
          primarySourceKey,
          secondaryItemId: secondaryItem.id,
          secondaryItemCode: secondaryItem.code,
          secondarySourceKey,
        },
      },
    };
  } catch (err) {
    if (createdCompanyId || createdUnitCode) {
      await cleanupPartialSeed(adminPrisma, createdCompanyId, createdUnitCode).catch(() => undefined);
    }
    throw err;
  }
}

async function cleanupPartialSeed(
  adminPrisma: PrismaClient,
  companyId: string | null,
  unitCode: string | null,
): Promise<void> {
  if (companyId && unitCode) {
    await cleanupTwoCompanyFixture(adminPrisma, [{ companyId, unitCode }]);
    return;
  }
  if (companyId) {
    await cleanupTwoCompanyFixture(adminPrisma, [{ companyId, unitCode: "" }]);
    return;
  }
  if (unitCode) {
    await adminPrisma.unit.deleteMany({ where: { code: { in: [unitCode] } } });
  }
}

/**
 * Deletes only records belonging to removable fixture companies (and their paired unit codes)
 * in strict reverse foreign-key order. If append-only movement rows exist for one company,
 * only that company (and its paired unit) is skipped while the other removable company and
 * its unit are still cleaned up safely.
 */
export async function cleanupTwoCompanyFixture(
  adminPrisma: PrismaClient,
  companyUnits: ReadonlyArray<CompanyUnitRecord>,
): Promise<void> {
  if (companyUnits.length === 0) return;

  const companyIds = companyUnits.map((entry) => entry.companyId);
  const companiesWithMovements = await adminPrisma.movement.findMany({
    where: { companyId: { in: companyIds } },
    select: { companyId: true },
    distinct: ["companyId"],
  });
  const immutableSet = new Set(companiesWithMovements.map((m) => m.companyId));
  const removableEntries = companyUnits.filter((entry) => !immutableSet.has(entry.companyId));
  const removableCompanyIds = removableEntries.map((entry) => entry.companyId);

  if (removableCompanyIds.length === 0) {
    return;
  }

  await adminPrisma.userSite.deleteMany({
    where: { companyId: { in: removableCompanyIds } },
  });
  await adminPrisma.itemUnit.deleteMany({
    where: { companyId: { in: removableCompanyIds } },
  });
  await adminPrisma.itemSourceKey.deleteMany({
    where: { companyId: { in: removableCompanyIds } },
  });
  await adminPrisma.stockBalance.deleteMany({
    where: { companyId: { in: removableCompanyIds } },
  });
  await adminPrisma.item.deleteMany({
    where: { companyId: { in: removableCompanyIds } },
  });
  await adminPrisma.category.deleteMany({
    where: { companyId: { in: removableCompanyIds } },
  });
  await adminPrisma.brand.deleteMany({
    where: { companyId: { in: removableCompanyIds } },
  });
  await adminPrisma.supplier.deleteMany({
    where: { companyId: { in: removableCompanyIds } },
  });
  await adminPrisma.location.deleteMany({
    where: { companyId: { in: removableCompanyIds } },
  });
  await adminPrisma.appUser.deleteMany({
    where: { companyId: { in: removableCompanyIds } },
  });
  await adminPrisma.site.deleteMany({
    where: { companyId: { in: removableCompanyIds } },
  });
  await adminPrisma.company.deleteMany({
    where: { id: { in: removableCompanyIds } },
  });

  const removableUnitCodes = removableEntries
    .map((entry) => entry.unitCode)
    .filter((code) => code.length > 0);
  if (removableUnitCodes.length > 0) {
    await adminPrisma.unit.deleteMany({
      where: { code: { in: removableUnitCodes } },
    });
  }
}

/**
 * Seeds two completely isolated test companies:
 * - Company A: Kovai Build Mart (yard, showroom, transit, users, items/units)
 * - Company B: Separate Test Company (yard, showroom, transit, users, items/units)
 */
export async function createTwoCompanyFixture(
  adminPrisma: PrismaClient,
  options: { password?: string } = {},
): Promise<TwoCompanyFixture> {
  const suffix = randomUUID();
  const password = options.password ?? DEFAULT_FIXTURE_PASSWORD;
  const passwordHash = await getPasswordHash(password);

  const companyAResult = await seedSingleCompany(
    adminPrisma,
    {
      label: "companyA",
      companyName: "Kovai Build Mart",
      loginPrefix: "kbm",
      unitPrefix: "KBMU",
      yard: { code: "UK-01", name: "Ukkadam Yard" },
      showroom: { code: "GP-01", name: "Gandhipuram Showroom" },
      categoryName: "Steel",
      brandName: "Kaveri",
      supplierName: "Kovai Steel Traders",
      primaryItem: { codePrefix: "KBM-BAR", name: "TMT Bar 12mm Fe500D", tracksPieces: true },
      secondaryItem: { codePrefix: "KBM-CEM", name: "Cement PPC 50kg", tracksPieces: false },
    },
    suffix,
    password,
    passwordHash,
  );

  let companyBResult: { fixture: CompanyFixture; unitCode: string };
  try {
    companyBResult = await seedSingleCompany(
      adminPrisma,
      {
        label: "companyB",
        companyName: "Separate Test Company",
        loginPrefix: "sep",
        unitPrefix: "SEPU",
        yard: { code: "SB-YARD", name: "Separate Yard" },
        showroom: { code: "SB-SHOW", name: "Separate Showroom" },
        categoryName: "Tiles",
        brandName: "Marudham",
        supplierName: "Separate Tile Suppliers",
        primaryItem: { codePrefix: "SEP-TIL", name: "Vitrified Tile 600x600", tracksPieces: false },
        secondaryItem: { codePrefix: "SEP-PIP", name: "PVC Pipe 1in 6m", tracksPieces: false },
      },
      suffix,
      password,
      passwordHash,
    );
  } catch (err) {
    await cleanupTwoCompanyFixture(adminPrisma, [
      { companyId: companyAResult.fixture.companyId, unitCode: companyAResult.unitCode },
    ]).catch(() => undefined);
    throw err;
  }

  const createdCompanyIds: [string, string] = [
    companyAResult.fixture.companyId,
    companyBResult.fixture.companyId,
  ];
  const createdUnitCodes: [string, string] = [
    companyAResult.unitCode,
    companyBResult.unitCode,
  ];
  const createdCompanyUnits: [CompanyUnitRecord, CompanyUnitRecord] = [
    { companyId: companyAResult.fixture.companyId, unitCode: companyAResult.unitCode },
    { companyId: companyBResult.fixture.companyId, unitCode: companyBResult.unitCode },
  ];

  return {
    suffix,
    companyA: companyAResult.fixture,
    companyB: companyBResult.fixture,
    createdCompanyIds,
    createdUnitCodes,
    createdCompanyUnits,
    signToken: (user, jwtOptions = { secret: TWO_COMPANY_TEST_JWT_SECRET }) =>
      signAccessToken(
        { userId: user.id, companyId: user.companyId, role: user.role },
        jwtOptions,
      ),
    loginUser: async (app, user) => {
      const res = await request(app)
        .post("/api/v1/auth/login")
        .send({ login: user.login, password: user.password });
      const body = (res.body ?? {}) as Record<string, unknown>;
      return {
        status: res.status,
        token: typeof body["token"] === "string" ? body["token"] : undefined,
        body,
      };
    },
    cleanup: () => cleanupTwoCompanyFixture(adminPrisma, createdCompanyUnits),
  };
}

/**
 * Resolves a restricted `stockroom_app` PrismaClient for RLS-enabled tests without touching
 * existing roles or production credentials.
 */
export async function createRestrictedTestAppClient(
  adminPrisma: PrismaClient,
  env = loadEnv(),
): Promise<{
  appPrisma: PrismaClient;
  disconnect: () => Promise<void>;
}> {
  let appUrl = env.APP_DATABASE_URL?.trim();
  let tempRoleName: string | null = null;

  if (!appUrl) {
    const roles = await adminPrisma.$queryRaw<Array<{ rolname: string }>>`
      SELECT rolname FROM pg_roles WHERE rolname = 'stockroom_app'
    `;
    if (roles.length === 0) {
      throw new Error("Role stockroom_app must exist before running RLS integration tests");
    }
    const pw = randomBytes(24).toString("hex");
    tempRoleName = `stockroom_app_w3_${randomBytes(6).toString("hex")}`;
    await adminPrisma.$executeRawUnsafe(
      `CREATE ROLE "${tempRoleName}" LOGIN PASSWORD '${pw}' NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOBYPASSRLS IN ROLE stockroom_app`,
    );
    try {
      const parsed = new URL(env.DATABASE_URL);
      parsed.username = tempRoleName;
      parsed.password = pw;
      appUrl = parsed.toString();
    } catch (err) {
      await adminPrisma.$executeRawUnsafe(`DROP ROLE IF EXISTS "${tempRoleName}"`).catch(() => undefined);
      throw err;
    }
  }

  let appPrisma: PrismaClient;
  try {
    appPrisma = createAppPrisma(appUrl);
  } catch (err) {
    if (tempRoleName) {
      await adminPrisma.$executeRawUnsafe(`DROP ROLE IF EXISTS "${tempRoleName}"`).catch(() => undefined);
    }
    throw err;
  }

  return {
    appPrisma,
    disconnect: async () => {
      await appPrisma.$disconnect();
      if (tempRoleName) {
        await adminPrisma.$executeRawUnsafe(`DROP ROLE IF EXISTS "${tempRoleName}"`);
      }
    },
  };
}
