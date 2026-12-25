import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";
import type { PrismaClient } from "../src/generated/prisma/client.js";
import { MovementType, SiteKind, StockGrade, UserRole } from "../src/generated/prisma/enums.js";
import { createAdminPrisma } from "../src/lib/prisma.js";
import { withCompany } from "../src/lib/with-company.js";
import { postMovement } from "../src/modules/ledger/service.js";
import {
  createRestrictedTestAppClient,
  createTwoCompanyFixture,
  type CompanyFixture,
  type TwoCompanyFixture,
} from "./two-company-fixture.js";

const TENANT_TABLES = [
  "Company",
  "site",
  "location",
  "app_user",
  "user_site",
  "category",
  "brand",
  "supplier",
  "item",
  "item_source_key",
  "item_unit",
  "movement",
  "movement_line",
  "stock_balance",
  "transfer",
  "transfer_line",
  "count",
  "count_line",
  "regrade_request",
] as const;

interface SeededLedgerIds {
  movementId: string;
  movementLineId: string;
  stockBalanceId: string;
  qty: string;
}

describe("Module 4: Dedicated PostgreSQL RLS Tenant Isolation", () => {
  const env = loadEnv();
  const adminPrisma = createAdminPrisma(env.DATABASE_URL);
  let appPrisma: PrismaClient;
  let disconnectAppPrisma: () => Promise<void> = async () => undefined;
  let fixture: TwoCompanyFixture;

  let stockA: SeededLedgerIds;
  let stockB: SeededLedgerIds;

  async function seedCompanyStockViaRls(company: CompanyFixture, qty: string, tag: string): Promise<SeededLedgerIds> {
    return withCompany(appPrisma, company.companyId, async (tx) => {
      const primaryItem = await tx.item.findUniqueOrThrow({
        where: { id: company.items.primaryItemId },
        select: { tracksPieces: true },
      });

      const posted = await postMovement(
        tx,
        {
          companyId: company.companyId,
          userId: company.users.admin.id,
          role: UserRole.ADMINISTRATOR,
          allowedSiteIds: [company.sites.yard.id, company.sites.showroom.id, company.sites.transit.id],
        },
        {
          type: MovementType.OPENING,
          reference: `RLS-OPEN-${tag}-${fixture.suffix}`,
          idempotencyKey: `rls-open-${tag}-${fixture.suffix}`,
          note: `Module 4 RLS seed ${tag}`,
          lines: [
            {
              itemId: company.items.primaryItemId,
              siteId: company.sites.yard.id,
              locationId: company.sites.yard.mainLocationId,
              grade: StockGrade.GOOD,
              lengthMm: 0,
              qty,
              ...(primaryItem.tracksPieces ? { pieces: 10 } : {}),
            },
          ],
        },
      );

      const balance = await tx.stockBalance.findFirstOrThrow({
        where: {
          companyId: company.companyId,
          itemId: company.items.primaryItemId,
          siteId: company.sites.yard.id,
          locationId: company.sites.yard.mainLocationId,
          grade: StockGrade.GOOD,
          lengthMm: 0,
        },
      });

      const postedLine = posted.movement.lines[0];
      if (!postedLine) {
        throw new Error("Expected posted movement line");
      }

      return {
        movementId: posted.movement.id,
        movementLineId: postedLine.id,
        stockBalanceId: balance.id,
        qty: balance.qty.toString(),
      };
    });
  }

  beforeAll(async () => {
    const restricted = await createRestrictedTestAppClient(adminPrisma, env);
    appPrisma = restricted.appPrisma;
    disconnectAppPrisma = restricted.disconnect;

    fixture = await createTwoCompanyFixture(adminPrisma);
    stockA = await seedCompanyStockViaRls(fixture.companyA, "120", "A");
    stockB = await seedCompanyStockViaRls(fixture.companyB, "250", "B");
  });

  afterAll(async () => {
    try {
      await fixture?.cleanup();
    } finally {
      try {
        await disconnectAppPrisma();
      } finally {
        await adminPrisma.$disconnect().catch(() => undefined);
      }
    }
  });

  it("enforces restricted non-superuser NOBYPASSRLS role and active RLS policies on tenant tables", async () => {
    const [sessionRole] = await appPrisma.$queryRaw<
      Array<{
        current_user: string;
        rolsuper: boolean;
        rolbypassrls: boolean;
        rolcreatedb: boolean;
        rolcreaterole: boolean;
        is_stockroom_app_member: boolean;
      }>
    >`
      SELECT
        current_user,
        r.rolsuper,
        r.rolbypassrls,
        r.rolcreatedb,
        r.rolcreaterole,
        pg_has_role(current_user, 'stockroom_app', 'MEMBER') AS is_stockroom_app_member
      FROM pg_roles r
      WHERE r.rolname = current_user
    `;

    if (!sessionRole) {
      throw new Error("Expected current_user row from pg_roles");
    }
    expect(sessionRole.rolsuper).toBe(false);
    expect(sessionRole.rolbypassrls).toBe(false);
    expect(sessionRole.rolcreatedb).toBe(false);
    expect(sessionRole.rolcreaterole).toBe(false);
    expect(sessionRole.is_stockroom_app_member).toBe(true);

    const [baseRole] = await adminPrisma.$queryRaw<
      Array<{
        rolname: string;
        rolsuper: boolean;
        rolbypassrls: boolean;
        rolcreatedb: boolean;
        rolcreaterole: boolean;
        rolinherit: boolean;
      }>
    >`
      SELECT rolname, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolinherit
      FROM pg_roles
      WHERE rolname = 'stockroom_app'
    `;

    expect(baseRole).toEqual({
      rolname: "stockroom_app",
      rolsuper: false,
      rolbypassrls: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolinherit: false,
    });

    const ownedTables = await adminPrisma.$queryRaw<Array<{ tablename: string }>>`
      SELECT tablename
      FROM pg_tables
      WHERE schemaname = 'public'
        AND tableowner IN ('stockroom_app', ${sessionRole.current_user})
    `;
    expect(ownedTables).toEqual([]);

    const rlsMetadata = await adminPrisma.$queryRaw<
      Array<{
        relname: string;
        relrowsecurity: boolean;
        policy_count: number;
      }>
    >`
      SELECT
        c.relname,
        c.relrowsecurity,
        COUNT(p.policyname)::int AS policy_count
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_policies p
        ON p.schemaname = n.nspname
       AND p.tablename = c.relname
      WHERE n.nspname = 'public'
        AND c.relkind = 'r'
        AND (
          c.relname = 'Company'
          OR EXISTS (
            SELECT 1 FROM information_schema.columns col
            WHERE col.table_schema = 'public' AND col.table_name = c.relname AND col.column_name = 'company_id'
          )
        )
      GROUP BY c.relname, c.relrowsecurity
      ORDER BY c.relname
    `;

    // Every table with a company_id column is checked, so a new table that forgets row-level
    // security fails here. The fixed list is only the minimum that must be present.
    expect(rlsMetadata.map((row) => row.relname)).toEqual(expect.arrayContaining([...TENANT_TABLES]));
    expect(rlsMetadata.map((row) => row.relname)).toEqual(
      expect.arrayContaining(["purchase_order", "po_line", "receipt", "receipt_line"]),
    );
    for (const row of rlsMetadata) {
      expect(row.relrowsecurity, `Expected relrowsecurity=true on ${row.relname}`).toBe(true);
      expect(row.policy_count, `Expected at least 1 RLS policy on ${row.relname}`).toBeGreaterThanOrEqual(1);
    }

    await expect(
      appPrisma.$executeRawUnsafe(`ALTER TABLE "stock_balance" DISABLE ROW LEVEL SECURITY`),
    ).rejects.toThrow();
  });

  it("blocks unscoped queries outside withCompany from reading either company's tenant records", async () => {
    const companies = await appPrisma.company.findMany();
    const sites = await appPrisma.site.findMany();
    const locations = await appPrisma.location.findMany();
    const users = await appPrisma.appUser.findMany();
    const userSites = await appPrisma.userSite.findMany();
    const items = await appPrisma.item.findMany();
    const balances = await appPrisma.stockBalance.findMany();
    const movements = await appPrisma.movement.findMany();
    const movementLines = await appPrisma.movementLine.findMany();

    expect(companies).toEqual([]);
    expect(sites).toEqual([]);
    expect(locations).toEqual([]);
    expect(users).toEqual([]);
    expect(userSites).toEqual([]);
    expect(items).toEqual([]);
    expect(balances).toEqual([]);
    expect(movements).toEqual([]);
    expect(movementLines).toEqual([]);

    // Even filtering explicitly by known company IDs without app.company_id yields nothing.
    const targetedCompanies = await appPrisma.company.findMany({
      where: { id: { in: [fixture.companyA.companyId, fixture.companyB.companyId] } },
    });
    const targetedBalances = await appPrisma.stockBalance.findMany({
      where: { companyId: { in: [fixture.companyA.companyId, fixture.companyB.companyId] } },
    });
    const targetedMovements = await appPrisma.movement.findMany({
      where: { companyId: { in: [fixture.companyA.companyId, fixture.companyB.companyId] } },
    });

    expect(targetedCompanies).toEqual([]);
    expect(targetedBalances).toEqual([]);
    expect(targetedMovements).toEqual([]);
  });

  it("isolates Company A and Company B reads across the site, stock, item and ledger tables in both directions", async () => {
    const viewA = await withCompany(appPrisma, fixture.companyA.companyId, async (tx) => {
      const companies = await tx.company.findMany();
      const sites = await tx.site.findMany();
      const locations = await tx.location.findMany();
      const users = await tx.appUser.findMany();
      const userSites = await tx.userSite.findMany();
      const categories = await tx.category.findMany();
      const brands = await tx.brand.findMany();
      const suppliers = await tx.supplier.findMany();
      const items = await tx.item.findMany();
      const sourceKeys = await tx.itemSourceKey.findMany();
      const itemUnits = await tx.itemUnit.findMany();
      const stockBalances = await tx.stockBalance.findMany();
      const movements = await tx.movement.findMany();
      const movementLines = await tx.movementLine.findMany();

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
        stockBalances,
        movements,
        movementLines,
      };
    });

    expect(viewA.companies.map((c) => c.id)).toEqual([fixture.companyA.companyId]);
    expect(viewA.sites.length).toBe(3);
    expect(viewA.sites.every((s) => s.companyId === fixture.companyA.companyId)).toBe(true);
    expect(viewA.locations.length).toBe(3);
    expect(viewA.locations.every((l) => l.companyId === fixture.companyA.companyId)).toBe(true);
    expect(viewA.users.length).toBe(3);
    expect(viewA.users.every((u) => u.companyId === fixture.companyA.companyId)).toBe(true);
    expect(viewA.userSites.length).toBeGreaterThanOrEqual(2);
    expect(viewA.userSites.every((us) => us.companyId === fixture.companyA.companyId)).toBe(true);
    expect(viewA.categories.every((c) => c.companyId === fixture.companyA.companyId)).toBe(true);
    expect(viewA.brands.every((b) => b.companyId === fixture.companyA.companyId)).toBe(true);
    expect(viewA.suppliers.every((s) => s.companyId === fixture.companyA.companyId)).toBe(true);
    expect(viewA.items.map((i) => i.id).sort()).toEqual(
      [fixture.companyA.items.primaryItemId, fixture.companyA.items.secondaryItemId].sort(),
    );
    expect(viewA.items.every((i) => i.companyId === fixture.companyA.companyId)).toBe(true);
    expect(viewA.sourceKeys.every((k) => k.companyId === fixture.companyA.companyId)).toBe(true);
    expect(viewA.itemUnits.every((iu) => iu.companyId === fixture.companyA.companyId)).toBe(true);
    expect(viewA.stockBalances.map((sb) => sb.id)).toEqual([stockA.stockBalanceId]);
    expect(viewA.stockBalances.every((sb) => sb.companyId === fixture.companyA.companyId)).toBe(true);
    expect(viewA.movements.map((m) => m.id)).toEqual([stockA.movementId]);
    expect(viewA.movements.every((m) => m.companyId === fixture.companyA.companyId)).toBe(true);
    expect(viewA.movementLines.map((ml) => ml.id)).toEqual([stockA.movementLineId]);
    expect(viewA.movementLines.every((ml) => ml.companyId === fixture.companyA.companyId)).toBe(true);

    const viewB = await withCompany(appPrisma, fixture.companyB.companyId, async (tx) => {
      const companies = await tx.company.findMany();
      const sites = await tx.site.findMany();
      const locations = await tx.location.findMany();
      const users = await tx.appUser.findMany();
      const userSites = await tx.userSite.findMany();
      const items = await tx.item.findMany();
      const stockBalances = await tx.stockBalance.findMany();
      const movements = await tx.movement.findMany();
      const movementLines = await tx.movementLine.findMany();

      return {
        companies,
        sites,
        locations,
        users,
        userSites,
        items,
        stockBalances,
        movements,
        movementLines,
      };
    });

    expect(viewB.companies.map((c) => c.id)).toEqual([fixture.companyB.companyId]);
    expect(viewB.sites.length).toBe(3);
    expect(viewB.sites.every((s) => s.companyId === fixture.companyB.companyId)).toBe(true);
    expect(viewB.locations.length).toBe(3);
    expect(viewB.locations.every((l) => l.companyId === fixture.companyB.companyId)).toBe(true);
    expect(viewB.users.length).toBe(3);
    expect(viewB.users.every((u) => u.companyId === fixture.companyB.companyId)).toBe(true);
    expect(viewB.userSites.length).toBeGreaterThanOrEqual(2);
    expect(viewB.userSites.every((us) => us.companyId === fixture.companyB.companyId)).toBe(true);
    expect(viewB.items.map((i) => i.id).sort()).toEqual(
      [fixture.companyB.items.primaryItemId, fixture.companyB.items.secondaryItemId].sort(),
    );
    expect(viewB.items.every((i) => i.companyId === fixture.companyB.companyId)).toBe(true);
    expect(viewB.stockBalances.map((sb) => sb.id)).toEqual([stockB.stockBalanceId]);
    expect(viewB.stockBalances.every((sb) => sb.companyId === fixture.companyB.companyId)).toBe(true);
    expect(viewB.movements.map((m) => m.id)).toEqual([stockB.movementId]);
    expect(viewB.movements.every((m) => m.companyId === fixture.companyB.companyId)).toBe(true);
    expect(viewB.movementLines.map((ml) => ml.id)).toEqual([stockB.movementLineId]);
    expect(viewB.movementLines.every((ml) => ml.companyId === fixture.companyB.companyId)).toBe(true);
  });

  it("blocks explicit foreign companyId filters and raw SQL lookups inside active company context", async () => {
    const aQueryingB = await withCompany(appPrisma, fixture.companyA.companyId, async (tx) => {
      const companies = await tx.company.findMany({ where: { id: fixture.companyB.companyId } });
      const sites = await tx.site.findMany({ where: { companyId: fixture.companyB.companyId } });
      const locations = await tx.location.findMany({ where: { companyId: fixture.companyB.companyId } });
      const users = await tx.appUser.findMany({ where: { companyId: fixture.companyB.companyId } });
      const items = await tx.item.findMany({ where: { companyId: fixture.companyB.companyId } });
      const stockBalances = await tx.stockBalance.findMany({ where: { companyId: fixture.companyB.companyId } });
      const movements = await tx.movement.findMany({ where: { companyId: fixture.companyB.companyId } });
      const movementLines = await tx.movementLine.findMany({ where: { companyId: fixture.companyB.companyId } });

      const byForeignBalanceId = await tx.stockBalance.findUnique({ where: { id: stockB.stockBalanceId } });
      const byForeignMovementId = await tx.movement.findUnique({ where: { id: stockB.movementId } });

      const rawCounts = await tx.$queryRaw<Array<{ tbl: string; cnt: number }>>`
        SELECT 'Company' AS tbl, COUNT(*)::int AS cnt FROM "Company" WHERE id = ${fixture.companyB.companyId}
        UNION ALL
        SELECT 'site', COUNT(*)::int FROM "site" WHERE company_id = ${fixture.companyB.companyId}
        UNION ALL
        SELECT 'location', COUNT(*)::int FROM "location" WHERE company_id = ${fixture.companyB.companyId}
        UNION ALL
        SELECT 'app_user', COUNT(*)::int FROM "app_user" WHERE company_id = ${fixture.companyB.companyId}
        UNION ALL
        SELECT 'item', COUNT(*)::int FROM "item" WHERE company_id = ${fixture.companyB.companyId}
        UNION ALL
        SELECT 'stock_balance', COUNT(*)::int FROM "stock_balance" WHERE company_id = ${fixture.companyB.companyId}
        UNION ALL
        SELECT 'movement', COUNT(*)::int FROM "movement" WHERE company_id = ${fixture.companyB.companyId}
        UNION ALL
        SELECT 'movement_line', COUNT(*)::int FROM "movement_line" WHERE company_id = ${fixture.companyB.companyId}
      `;

      return {
        companies,
        sites,
        locations,
        users,
        items,
        stockBalances,
        movements,
        movementLines,
        byForeignBalanceId,
        byForeignMovementId,
        rawCounts,
      };
    });

    expect(aQueryingB.companies).toEqual([]);
    expect(aQueryingB.sites).toEqual([]);
    expect(aQueryingB.locations).toEqual([]);
    expect(aQueryingB.users).toEqual([]);
    expect(aQueryingB.items).toEqual([]);
    expect(aQueryingB.stockBalances).toEqual([]);
    expect(aQueryingB.movements).toEqual([]);
    expect(aQueryingB.movementLines).toEqual([]);
    expect(aQueryingB.byForeignBalanceId).toBeNull();
    expect(aQueryingB.byForeignMovementId).toBeNull();
    for (const row of aQueryingB.rawCounts) {
      expect(row.cnt, `Expected 0 foreign rows from raw SQL for ${row.tbl}`).toBe(0);
    }

    const bQueryingA = await withCompany(appPrisma, fixture.companyB.companyId, async (tx) => {
      const companies = await tx.company.findMany({ where: { id: fixture.companyA.companyId } });
      const sites = await tx.site.findMany({ where: { companyId: fixture.companyA.companyId } });
      const locations = await tx.location.findMany({ where: { companyId: fixture.companyA.companyId } });
      const users = await tx.appUser.findMany({ where: { companyId: fixture.companyA.companyId } });
      const items = await tx.item.findMany({ where: { companyId: fixture.companyA.companyId } });
      const stockBalances = await tx.stockBalance.findMany({ where: { companyId: fixture.companyA.companyId } });
      const movements = await tx.movement.findMany({ where: { companyId: fixture.companyA.companyId } });
      const movementLines = await tx.movementLine.findMany({ where: { companyId: fixture.companyA.companyId } });

      return {
        companies,
        sites,
        locations,
        users,
        items,
        stockBalances,
        movements,
        movementLines,
      };
    });

    expect(bQueryingA.companies).toEqual([]);
    expect(bQueryingA.sites).toEqual([]);
    expect(bQueryingA.locations).toEqual([]);
    expect(bQueryingA.users).toEqual([]);
    expect(bQueryingA.items).toEqual([]);
    expect(bQueryingA.stockBalances).toEqual([]);
    expect(bQueryingA.movements).toEqual([]);
    expect(bQueryingA.movementLines).toEqual([]);
  });

  it("blocks cross-company writes, append-only ledger mutations, and tenant context leakage across transactions", async () => {
    await expect(
      withCompany(appPrisma, fixture.companyA.companyId, async (tx) => {
        await tx.site.create({
          data: {
            companyId: fixture.companyB.companyId,
            code: `FORBIDDEN-${randomUUID().slice(0, 8)}`,
            name: "Cross-Company Site Attempt",
            kind: SiteKind.YARD,
          },
        });
      }),
    ).rejects.toThrow();

    const mutationCounts = await withCompany(appPrisma, fixture.companyA.companyId, async (tx) => {
      const updatedBalances = await tx.stockBalance.updateMany({
        where: { id: stockB.stockBalanceId },
        data: { qty: "999.000" },
      });
      const deletedSites = await tx.site.deleteMany({
        where: { id: fixture.companyB.sites.yard.id },
      });
      return {
        updatedBalances: updatedBalances.count,
        deletedSites: deletedSites.count,
      };
    });

    expect(mutationCounts.updatedBalances).toBe(0);
    expect(mutationCounts.deletedSites).toBe(0);

    await expect(
      withCompany(appPrisma, fixture.companyA.companyId, async (tx) => {
        await tx.$executeRaw`UPDATE "movement" SET note = 'tampered' WHERE id = ${stockA.movementId}`;
      }),
    ).rejects.toThrow();

    await expect(
      withCompany(appPrisma, fixture.companyA.companyId, async (tx) => {
        await tx.$executeRaw`DELETE FROM "movement_line" WHERE id = ${stockA.movementLineId}`;
      }),
    ).rejects.toThrow();

    // Verify rolled-back withCompany leaves no app.company_id setting behind on pooled connections.
    await expect(
      withCompany(appPrisma, fixture.companyB.companyId, async () => {
        throw new Error("intentional rollback");
      }),
    ).rejects.toThrow("intentional rollback");

    const [settingAfter] = await appPrisma.$queryRaw<Array<{ val: string | null }>>`
      SELECT NULLIF(current_setting('app.company_id', true), '') AS val
    `;
    expect(settingAfter?.val).toBeNull();
    expect(await appPrisma.stockBalance.findMany()).toEqual([]);

    // Confirm Company B's stock balance remained completely untouched after Company A attempts.
    const verifiedB = await withCompany(appPrisma, fixture.companyB.companyId, async (tx) => {
      return tx.stockBalance.findUnique({ where: { id: stockB.stockBalanceId } });
    });
    expect(verifiedB?.qty.toString()).toBe(stockB.qty);
  });
});
