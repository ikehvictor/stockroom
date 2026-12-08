import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { MovementType, SiteKind, StockGrade, UserRole } from "../src/generated/prisma/enums.js";
import type { PrismaClient } from "../src/generated/prisma/client.js";
import { createAdminPrisma, createAppPrisma } from "../src/lib/prisma.js";
import { withCompany } from "../src/lib/with-company.js";

interface SeededTenant {
  companyId: string;
  siteId: string;
  locationId: string;
  userId: string;
  inactiveUserId: string;
  login: string;
  inactiveLogin: string;
  categoryId: string;
  brandId: string;
  supplierId: string;
  itemId: string;
  sourceKey: string;
  movementId: string;
  movementLineId: string;
  stockBalanceId: string;
}

describe("PostgreSQL RLS & Role Isolation (real stockroom_app integration)", () => {
  const env = loadEnv();
  const adminPrisma = createAdminPrisma(env.DATABASE_URL);
  let appPrisma: PrismaClient;

  let tempLoginRoleName: string | null = null;
  let sharedUnitCode = "";
  let tenantA: SeededTenant;
  let tenantB: SeededTenant;
  let inactiveCompanyTenant: { companyId: string; userId: string; login: string };

  async function seedTenant(label: string, unitCode: string, activeCompany = true): Promise<SeededTenant> {
    const suffix = randomUUID();
    const company = await adminPrisma.company.create({
      data: { name: `RLS ${label} ${suffix}`, active: activeCompany },
    });
    const site = await adminPrisma.site.create({
      data: {
        companyId: company.id,
        code: `SITE-${label}-${suffix.slice(0, 8)}`,
        name: `Site ${label}`,
        kind: SiteKind.YARD,
      },
    });
    const location = await adminPrisma.location.create({
      data: {
        companyId: company.id,
        siteId: site.id,
        code: `LOC-${label}-${suffix.slice(0, 8)}`,
      },
    });
    const login = `user_${label.toLowerCase()}_${suffix}`;
    const inactiveLogin = `inactive_${label.toLowerCase()}_${suffix}`;
    const user = await adminPrisma.appUser.create({
      data: {
        companyId: company.id,
        name: `Active ${label}`,
        login,
        passwordHash: "$argon2id$v=19$m=65536,t=3,p=1$fakehashforrls",
        role: UserRole.ADMINISTRATOR,
        active: true,
      },
    });
    const inactiveUser = await adminPrisma.appUser.create({
      data: {
        companyId: company.id,
        name: `Inactive ${label}`,
        login: inactiveLogin,
        passwordHash: "$argon2id$v=19$m=65536,t=3,p=1$fakehashinactive",
        role: UserRole.VIEWER,
        active: false,
      },
    });
    await adminPrisma.userSite.create({
      data: {
        companyId: company.id,
        userId: user.id,
        siteId: site.id,
      },
    });
    const category = await adminPrisma.category.create({
      data: { companyId: company.id, name: `Cat ${label} ${suffix}` },
    });
    const brand = await adminPrisma.brand.create({
      data: { companyId: company.id, name: `Brand ${label} ${suffix}` },
    });
    const supplier = await adminPrisma.supplier.create({
      data: { companyId: company.id, name: `Supplier ${label} ${suffix}` },
    });
    const item = await adminPrisma.item.create({
      data: {
        companyId: company.id,
        code: `ITEM-${label}-${suffix.slice(0, 8)}`,
        name: `Steel Bar ${label}`,
        categoryId: category.id,
        brandId: brand.id,
        baseUnit: unitCode,
      },
    });
    const sourceKey = `SRC-${label}-${suffix}`;
    await adminPrisma.itemSourceKey.create({
      data: {
        companyId: company.id,
        sourceKey,
        itemId: item.id,
      },
    });
    await adminPrisma.itemUnit.create({
      data: {
        companyId: company.id,
        itemId: item.id,
        unitCode,
        basePerUnit: "1.000000",
      },
    });
    const movement = await adminPrisma.movement.create({
      data: {
        companyId: company.id,
        type: MovementType.OPENING,
        userId: user.id,
        note: `Opening ${label}`,
      },
    });
    const movementLine = await adminPrisma.movementLine.create({
      data: {
        companyId: company.id,
        movementId: movement.id,
        itemId: item.id,
        siteId: site.id,
        locationId: location.id,
        grade: StockGrade.GOOD,
        lengthMm: 0,
        qty: "100.000",
      },
    });
    const stockBalance = await adminPrisma.stockBalance.create({
      data: {
        companyId: company.id,
        itemId: item.id,
        siteId: site.id,
        locationId: location.id,
        grade: StockGrade.GOOD,
        lengthMm: 0,
        qty: "100.000",
      },
    });

    return {
      companyId: company.id,
      siteId: site.id,
      locationId: location.id,
      userId: user.id,
      inactiveUserId: inactiveUser.id,
      login,
      inactiveLogin,
      categoryId: category.id,
      brandId: brand.id,
      supplierId: supplier.id,
      itemId: item.id,
      sourceKey,
      movementId: movement.id,
      movementLineId: movementLine.id,
      stockBalanceId: stockBalance.id,
    };
  }

  beforeAll(async () => {
    let appUrl = env.APP_DATABASE_URL?.trim();
    if (!appUrl) {
      const roles = await adminPrisma.$queryRaw<Array<{ rolname: string }>>`
        SELECT rolname FROM pg_roles WHERE rolname = 'stockroom_app'
      `;
      if (roles.length === 0) {
        throw new Error("Role stockroom_app must exist before running RLS integration tests");
      }
      const pw = randomBytes(24).toString("hex");
      const parsed = new URL(env.DATABASE_URL);
      tempLoginRoleName = `stockroom_app_rls_${randomBytes(6).toString("hex")}`;
      await adminPrisma.$executeRawUnsafe(
        `CREATE ROLE "${tempLoginRoleName}" LOGIN PASSWORD '${pw}' NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOBYPASSRLS IN ROLE stockroom_app`,
      );
      parsed.username = tempLoginRoleName;
      parsed.password = pw;
      appUrl = parsed.toString();
    }

    appPrisma = createAppPrisma(appUrl);

    sharedUnitCode = `UNIT-${randomUUID().slice(0, 8)}`;
    await adminPrisma.unit.create({
      data: { code: sharedUnitCode, name: "Kilogram (RLS Test)" },
    });

    tenantA = await seedTenant("A", sharedUnitCode, true);
    tenantB = await seedTenant("B", sharedUnitCode, true);

    const inactSuffix = randomUUID();
    const inactCompany = await adminPrisma.company.create({
      data: { name: `RLS InactiveCo ${inactSuffix}`, active: false },
    });
    const inactLogin = `inact_co_${inactSuffix}`;
    const inactUser = await adminPrisma.appUser.create({
      data: {
        companyId: inactCompany.id,
        name: "Active User In Inactive Co",
        login: inactLogin,
        passwordHash: "$argon2id$v=19$m=65536,t=3,p=1$fakehashco",
        role: UserRole.SHOWROOM_STAFF,
        active: true,
      },
    });
    inactiveCompanyTenant = {
      companyId: inactCompany.id,
      userId: inactUser.id,
      login: inactLogin,
    };
  });

  afterAll(async () => {
    // tenantA and tenantB contain append-only movement/movement_line rows protected by DB triggers
    // (unique UUIDs per test run mirror ledger.integration.test.ts without disabling triggers).
    // inactiveCompanyTenant has no movements, so clean up its user & company directly.
    if (inactiveCompanyTenant) {
      await adminPrisma.appUser.deleteMany({
        where: { companyId: inactiveCompanyTenant.companyId },
      });
      await adminPrisma.company.deleteMany({
        where: { id: inactiveCompanyTenant.companyId },
      });
    }

    if (appPrisma) {
      await appPrisma.$disconnect();
    }
    if (tempLoginRoleName) {
      await adminPrisma.$executeRawUnsafe(`DROP ROLE IF EXISTS "${tempLoginRoleName}"`);
    }
    await adminPrisma.$disconnect();
  });

  it("verifies stockroom_app is non-superuser, NOBYPASSRLS, non-owner, and cannot disable RLS", async () => {
    const [sessionInfo] = await appPrisma.$queryRaw<
      Array<{
        current_user: string;
        rolsuper: boolean;
        rolbypassrls: boolean;
        rolcreaterole: boolean;
        rolcreatedb: boolean;
      }>
    >`
      SELECT
        current_user,
        r.rolsuper,
        r.rolbypassrls,
        r.rolcreaterole,
        r.rolcreatedb
      FROM pg_roles r
      WHERE r.rolname = current_user
    `;

    expect(sessionInfo).toBeDefined();
    expect(sessionInfo?.rolsuper).toBe(false);
    expect(sessionInfo?.rolbypassrls).toBe(false);
    expect(sessionInfo?.rolcreaterole).toBe(false);
    expect(sessionInfo?.rolcreatedb).toBe(false);

    const [baseRole] = await adminPrisma.$queryRaw<
      Array<{
        rolsuper: boolean;
        rolbypassrls: boolean;
        rolcreaterole: boolean;
        rolcreatedb: boolean;
        rolinherit: boolean;
      }>
    >`
      SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolinherit
      FROM pg_roles
      WHERE rolname = 'stockroom_app'
    `;
    expect(baseRole).toEqual({
      rolsuper: false,
      rolbypassrls: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolinherit: false,
    });

    const ownedByApp = await adminPrisma.$queryRaw<Array<{ tablename: string }>>`
      SELECT tablename
      FROM pg_tables
      WHERE schemaname = 'public' AND tableowner = 'stockroom_app'
    `;
    expect(ownedByApp).toEqual([]);

    await expect(
      appPrisma.$executeRawUnsafe(`ALTER TABLE "item" DISABLE ROW LEVEL SECURITY`),
    ).rejects.toThrow();

    await expect(
      appPrisma.$queryRawUnsafe(`SELECT migration_name FROM "_prisma_migrations"`),
    ).rejects.toThrow();

    // Shared global lookup unit table is readable without company context, but read-only.
    const units = await appPrisma.unit.findMany({ where: { code: sharedUnitCode } });
    expect(units.map((u) => u.code)).toEqual([sharedUnitCode]);

    await expect(
      appPrisma.unit.create({ data: { code: `BAD-${randomUUID().slice(0, 6)}`, name: "Denied" } }),
    ).rejects.toThrow();
  });

  it("isolates SELECT reads across all 14 tenant tables strictly by app.company_id", async () => {
    const viewA = await withCompany(appPrisma, tenantA.companyId, async (tx) => {
      const [
        companies,
        sites,
        locations,
        users,
        userSites,
        categories,
        brands,
        suppliers,
        items,
        sourceKeys,
        itemUnits,
        movements,
        movementLines,
        stockBalances,
        crossItem,
      ] = await Promise.all([
        tx.company.findMany(),
        tx.site.findMany(),
        tx.location.findMany(),
        tx.appUser.findMany(),
        tx.userSite.findMany(),
        tx.category.findMany(),
        tx.brand.findMany(),
        tx.supplier.findMany(),
        tx.item.findMany(),
        tx.itemSourceKey.findMany(),
        tx.itemUnit.findMany(),
        tx.movement.findMany(),
        tx.movementLine.findMany(),
        tx.stockBalance.findMany(),
        tx.item.findUnique({ where: { id: tenantB.itemId } }),
      ]);
      return {
        companies,
        sites,
        locations,
        users,
        userSites,
        categories,
        brands,
        suppliers,
        items,
        sourceKeys,
        itemUnits,
        movements,
        movementLines,
        stockBalances,
        crossItem,
      };
    });

    expect(viewA.companies.map((c) => c.id)).toEqual([tenantA.companyId]);
    expect(viewA.sites.map((s) => s.id)).toEqual([tenantA.siteId]);
    expect(viewA.locations.map((l) => l.id)).toEqual([tenantA.locationId]);
    expect(new Set(viewA.users.map((u) => u.id))).toEqual(
      new Set([tenantA.userId, tenantA.inactiveUserId]),
    );
    expect(viewA.userSites.map((us) => us.companyId)).toEqual([tenantA.companyId]);
    expect(viewA.categories.map((c) => c.id)).toEqual([tenantA.categoryId]);
    expect(viewA.brands.map((b) => b.id)).toEqual([tenantA.brandId]);
    expect(viewA.suppliers.map((s) => s.id)).toEqual([tenantA.supplierId]);
    expect(viewA.items.map((i) => i.id)).toEqual([tenantA.itemId]);
    expect(viewA.sourceKeys.map((k) => k.sourceKey)).toEqual([tenantA.sourceKey]);
    expect(viewA.itemUnits.map((u) => u.companyId)).toEqual([tenantA.companyId]);
    expect(viewA.movements.map((m) => m.id)).toEqual([tenantA.movementId]);
    expect(viewA.movementLines.map((l) => l.id)).toEqual([tenantA.movementLineId]);
    expect(viewA.stockBalances.map((b) => b.id)).toEqual([tenantA.stockBalanceId]);
    expect(viewA.crossItem).toBeNull();

    const viewB = await withCompany(appPrisma, tenantB.companyId, async (tx) => {
      return {
        companies: await tx.company.findMany(),
        items: await tx.item.findMany(),
        movements: await tx.movement.findMany(),
      };
    });

    expect(viewB.companies.map((c) => c.id)).toEqual([tenantB.companyId]);
    expect(viewB.items.map((i) => i.id)).toEqual([tenantB.itemId]);
    expect(viewB.movements.map((m) => m.id)).toEqual([tenantB.movementId]);
  });

  it("blocks cross-company INSERT, UPDATE, and DELETE writes and preserves append-only ledger", async () => {
    // Attempt INSERT for Company B while app.company_id = Company A
    await expect(
      withCompany(appPrisma, tenantA.companyId, async (tx) => {
        await tx.brand.create({
          data: {
            companyId: tenantB.companyId,
            name: "CrossTenantBrand",
          },
        });
      }),
    ).rejects.toThrow();

    // Attempt UPDATE and DELETE against Company B rows while scoped to Company A
    await withCompany(appPrisma, tenantA.companyId, async (tx) => {
      const updatedCount = await tx.$executeRaw`
        UPDATE "brand" SET "name" = 'Hacked' WHERE "id" = ${tenantB.brandId}
      `;
      expect(updatedCount).toBe(0);

      const deletedCount = await tx.$executeRaw`
        DELETE FROM "brand" WHERE "id" = ${tenantB.brandId}
      `;
      expect(deletedCount).toBe(0);
    });

    // Attempt UPDATE moving own row from Company A into Company B fails RLS WITH CHECK
    await expect(
      withCompany(appPrisma, tenantA.companyId, async (tx) => {
        await tx.$executeRaw`
          UPDATE "supplier" SET "company_id" = ${tenantB.companyId} WHERE "id" = ${tenantA.supplierId}
        `;
      }),
    ).rejects.toThrow();

    // Verify Company B brand was not modified or deleted
    const brandB = await adminPrisma.brand.findUnique({ where: { id: tenantB.brandId } });
    expect(brandB?.name).toContain("Brand B");

    // Append-only enforcement on movement and movement_line (even within own company)
    await expect(
      withCompany(appPrisma, tenantA.companyId, async (tx) => {
        await tx.$executeRaw`
          UPDATE "movement" SET "note" = 'Tampered' WHERE "id" = ${tenantA.movementId}
        `;
      }),
    ).rejects.toThrow();

    await expect(
      withCompany(appPrisma, tenantA.companyId, async (tx) => {
        await tx.$executeRaw`
          DELETE FROM "movement_line" WHERE "id" = ${tenantA.movementLineId}
        `;
      }),
    ).rejects.toThrow();
  });

  it("returns zero rows and denies writes when app.company_id is unset or empty string", async () => {
    // Completely outside withCompany (unset app.company_id)
    expect(await appPrisma.company.findMany()).toEqual([]);
    expect(await appPrisma.item.findMany()).toEqual([]);
    expect(await appPrisma.appUser.findMany()).toEqual([]);
    expect(await appPrisma.movement.findMany()).toEqual([]);

    await expect(
      appPrisma.brand.create({
        data: { companyId: tenantA.companyId, name: "UnscopedInsert" },
      }),
    ).rejects.toThrow();

    // Explicitly empty string app.company_id inside a transaction
    await appPrisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('app.company_id', '', true)`;
      expect(await tx.item.findMany()).toEqual([]);
      await expect(
        tx.brand.create({
          data: { companyId: tenantA.companyId, name: "EmptySettingInsert" },
        }),
      ).rejects.toThrow();
    });
  });

  it("resets transaction-local context cleanly across sequential transactions and rollbacks", async () => {
    const seqA = await withCompany(appPrisma, tenantA.companyId, async (tx) =>
      tx.item.findMany(),
    );
    expect(seqA.map((i) => i.id)).toEqual([tenantA.itemId]);

    const seqB = await withCompany(appPrisma, tenantB.companyId, async (tx) =>
      tx.item.findMany(),
    );
    expect(seqB.map((i) => i.id)).toEqual([tenantB.itemId]);

    // No leakage outside transaction
    expect(await appPrisma.item.findMany()).toEqual([]);

    // Rolled-back write in Company A neither commits nor leaks app.company_id
    const rolledBackBrandName = `RolledBack-${randomUUID()}`;
    await expect(
      withCompany(appPrisma, tenantA.companyId, async (tx) => {
        await tx.brand.create({
          data: { companyId: tenantA.companyId, name: rolledBackBrandName },
        });
        throw new Error("Intentional rollback");
      }),
    ).rejects.toThrow("Intentional rollback");

    expect(await appPrisma.item.findMany()).toEqual([]);
    expect(
      await adminPrisma.brand.findMany({ where: { name: rolledBackBrandName } }),
    ).toEqual([]);

    const afterRollbackB = await withCompany(appPrisma, tenantB.companyId, async (tx) =>
      tx.item.findMany(),
    );
    expect(afterRollbackB.map((i) => i.id)).toEqual([tenantB.itemId]);
  });

  it("exposes minimal SECURITY DEFINER auth_lookup pre-auth while keeping app_user protected", async () => {
    // Direct app_user read fails closed without app.company_id
    expect(
      await appPrisma.appUser.findMany({ where: { login: tenantA.login } }),
    ).toEqual([]);

    type AuthLookupRow = {
      user_id: string;
      company_id: string;
      password_hash: string;
      user_active: boolean;
      company_active: boolean;
      role: UserRole;
    };

    // Active user in active company
    const activeRows = await appPrisma.$queryRaw<AuthLookupRow[]>`
      SELECT user_id, company_id, password_hash, user_active, company_active, role
      FROM public.auth_lookup(${tenantA.login})
    `;
    expect(activeRows).toEqual([
      {
        user_id: tenantA.userId,
        company_id: tenantA.companyId,
        password_hash: "$argon2id$v=19$m=65536,t=3,p=1$fakehashforrls",
        user_active: true,
        company_active: true,
        role: UserRole.ADMINISTRATOR,
      },
    ]);
    expect(Object.keys(activeRows[0] ?? {}).sort()).toEqual([
      "company_active",
      "company_id",
      "password_hash",
      "role",
      "user_active",
      "user_id",
    ]);

    // Inactive user in active company
    const inactiveUserRows = await appPrisma.$queryRaw<AuthLookupRow[]>`
      SELECT user_id, company_id, password_hash, user_active, company_active, role
      FROM public.auth_lookup(${tenantA.inactiveLogin})
    `;
    expect(inactiveUserRows).toHaveLength(1);
    expect(inactiveUserRows[0]?.user_active).toBe(false);
    expect(inactiveUserRows[0]?.company_active).toBe(true);

    // Active user in inactive company
    const inactiveCoRows = await appPrisma.$queryRaw<AuthLookupRow[]>`
      SELECT user_id, company_id, password_hash, user_active, company_active, role
      FROM public.auth_lookup(${inactiveCompanyTenant.login})
    `;
    expect(inactiveCoRows).toHaveLength(1);
    expect(inactiveCoRows[0]?.user_active).toBe(true);
    expect(inactiveCoRows[0]?.company_active).toBe(false);

    // Unknown user
    const unknownRows = await appPrisma.$queryRaw<AuthLookupRow[]>`
      SELECT user_id, company_id, password_hash, user_active, company_active, role
      FROM public.auth_lookup(${"no_such_user_" + randomUUID()})
    `;
    expect(unknownRows).toEqual([]);

    // Confirm SECURITY DEFINER, search_path, and privilege restriction on auth_lookup
    const fnMeta = await adminPrisma.$queryRaw<
      Array<{ prosecdef: boolean; proconfig: string[] | null }>
    >`
      SELECT p.prosecdef, p.proconfig
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = 'auth_lookup'
    `;
    expect(fnMeta[0]?.prosecdef).toBe(true);
    expect(fnMeta[0]?.proconfig).toContain("search_path=pg_catalog, public");

    const fnPrivileges = await adminPrisma.$queryRaw<Array<{ grantee: string }>>`
      SELECT grantee::text AS grantee
      FROM information_schema.routine_privileges
      WHERE specific_schema = 'public' AND routine_name = 'auth_lookup'
    `;
    const grantees = fnPrivileges.map((g) => g.grantee);
    expect(grantees).toContain("stockroom_app");
    expect(grantees).not.toContain("PUBLIC");
  });
});
