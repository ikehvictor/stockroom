import { randomUUID } from "node:crypto";
import { Decimal } from "decimal.js";
import type { PrismaClient } from "../../generated/prisma/client.js";
import type { RowResult } from "./rules.js";

/**
 * Saves the items found in the client's item file (design section 6, steps 1 and 4).
 *
 * - Runs in one transaction that starts with a per-company advisory lock, so two loads
 *   for the same company never write at the same time.
 * - Items are matched through `item_source_key` (the row's name and brand key). An item
 *   that is already there is left exactly as it is, so loading the same file again
 *   creates nothing (BRD R40).
 * - Opening stock is NOT saved: the yard steel import is blocked until Mr. Murugan's
 *   marked file arrives (decision D-009). Quantities stay in the row report only.
 *
 * Uses the owner connection (DATABASE_URL), because units are shared by all companies and
 * the restricted role may only read them. Every company table write names the company.
 */

export interface SaveItemsResult {
  itemsCreated: number;
  itemsAlreadyThere: number;
  categoriesCreated: number;
  brandsCreated: number;
  suppliersCreated: number;
  unitsCreated: number;
  conversionsSaved: number;
  /** Conversions not saved, with the reason. */
  conversionsSkipped: string[];
  /** Always held for now (D-009). */
  openingStock: "held";
}

export class SaveItemsError extends Error {}

/** Used when the file gives no group or brand, because an item must have both. */
export const NO_CATEGORY = "Uncategorised";
export const NO_BRAND = "No brand";

/** Item codes the loader gives out: ITM-00001, ITM-00002, ... The file has no code column. */
const CODE_PREFIX = "ITM-";
const CODE_PATTERN = /^ITM-(\d+)$/;

const UNIT_NAMES: Record<string, string> = {
  PCS: "Pieces",
  KG: "Kilogram",
  M: "Metre",
  BAG: "Bag",
  BOX: "Box",
  PKT: "Packet",
  TIN: "Tin",
  COIL: "Coil",
  SQFT: "Square foot",
  LTR: "Litre",
};

/** numeric(18,6): at most 12 digits before the point and 6 after. */
const MAX_BASE_PER_UNIT = new Decimal("1e12");

interface ItemUnitRow {
  unitCode: string;
  basePerUnit: string;
}

/**
 * The second unit of an item as "base units per this unit" (design section 3, item_unit),
 * or the reason it is not saved.
 */
export function itemUnitFor(row: RowResult): ItemUnitRow | { skipped: string } | null {
  const conversion = row.conversion;
  const base = row.unit;
  if (!conversion || !base) return null;
  if (row.category === "Tiles" && (conversion.unit === "SQFT" || conversion.of === "SQFT")) {
    return { skipped: `row ${row.rowNo}: tile coverage per box is kept per receipt, not per item (D-011)` };
  }
  let unitCode: string;
  let basePerUnit: Decimal;
  if (conversion.of === base) {
    unitCode = conversion.unit;
    basePerUnit = new Decimal(conversion.equals);
  } else if (conversion.unit === base) {
    unitCode = conversion.of;
    basePerUnit = new Decimal(1).div(conversion.equals);
  } else {
    return { skipped: `row ${row.rowNo}: conversion does not use the item's unit ${base}` };
  }
  if (basePerUnit.lte(0) || basePerUnit.gte(MAX_BASE_PER_UNIT) || basePerUnit.decimalPlaces() > 6) {
    return {
      skipped: `row ${row.rowNo}: 1 ${unitCode} = ${basePerUnit.toSignificantDigits(10).toFixed()} ${base} does not fit 6 decimal places`,
    };
  }
  return { unitCode, basePerUnit: basePerUnit.toFixed() };
}

function distinct(values: Array<string | null>): string[] {
  return [...new Set(values.filter((v): v is string => v !== null))];
}

export async function saveItems(
  prisma: PrismaClient,
  companyId: string,
  results: RowResult[],
  options: { timeoutMs?: number } = {},
): Promise<SaveItemsResult> {
  // The first row of each item carries its details; repeats were merged into it (Q24).
  const firsts = results
    .filter((r) => r.itemKey !== null && r.mergedIntoRow === null && r.name !== null && r.unit !== null)
    .sort((a, b) => a.rowNo - b.rowNo);

  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`item-file:${companyId}`}, 0))`;
      const company = await tx.company.findUnique({ where: { id: companyId }, select: { id: true } });
      if (!company) throw new SaveItemsError(`No company with id ${companyId}`);

      const keys = firsts.map((r) => r.itemKey as string);
      const existing = await tx.itemSourceKey.findMany({
        where: { companyId, sourceKey: { in: keys } },
        select: { sourceKey: true },
      });
      const known = new Set(existing.map((k) => k.sourceKey));
      const toCreate = firsts.filter((r) => !known.has(r.itemKey as string));

      // Units are shared by every company; add any the file uses that are missing.
      // Sorted, so two companies loading at once insert shared units in the same order and
      // cannot deadlock on each other.
      const unitCodes = distinct(
        toCreate.flatMap((r) => [r.unit, r.conversion?.unit ?? null, r.conversion?.of ?? null]),
      ).sort();
      const units = await tx.unit.createMany({
        data: unitCodes.map((code) => ({ code, name: UNIT_NAMES[code] ?? code })),
        skipDuplicates: true,
      });

      const categoryNames = distinct(toCreate.map((r) => r.category ?? NO_CATEGORY));
      const categories = await tx.category.createMany({
        data: categoryNames.map((name) => ({ companyId, name })),
        skipDuplicates: true,
      });
      const brandNames = distinct(toCreate.map((r) => r.brand ?? NO_BRAND));
      const brands = await tx.brand.createMany({
        data: brandNames.map((name) => ({ companyId, name })),
        skipDuplicates: true,
      });
      // Suppliers are not linked to items yet; they are kept so receiving can pick from them.
      const suppliers = await tx.supplier.createMany({
        data: distinct(results.filter((r) => r.itemKey !== null).map((r) => r.supplier)).map((name) => ({
          companyId,
          name,
        })),
        skipDuplicates: true,
      });

      const categoryIds = new Map(
        (await tx.category.findMany({ where: { companyId, name: { in: categoryNames } }, select: { id: true, name: true } }))
          .map((c) => [c.name, c.id]),
      );
      const brandIds = new Map(
        (await tx.brand.findMany({ where: { companyId, name: { in: brandNames } }, select: { id: true, name: true } }))
          .map((b) => [b.name, b.id]),
      );

      // Continue after the highest loader code already in use, so codes never repeat.
      const codes = await tx.item.findMany({
        where: { companyId, code: { startsWith: CODE_PREFIX } },
        select: { code: true },
      });
      let next = codes.reduce((max, { code }) => {
        const match = CODE_PATTERN.exec(code);
        return match ? Math.max(max, Number(match[1])) : max;
      }, 0);

      const items = [];
      const sourceKeys = [];
      const itemUnits = [];
      const conversionsSkipped: string[] = [];
      for (const row of toCreate) {
        const id = randomUUID();
        next += 1;
        items.push({
          id,
          companyId,
          code: `${CODE_PREFIX}${String(next).padStart(5, "0")}`,
          name: row.name as string,
          categoryId: categoryIds.get(row.category ?? NO_CATEGORY) as string,
          brandId: brandIds.get(row.brand ?? NO_BRAND) as string,
          hsn: row.hsn,
          baseUnit: row.unit as string,
        });
        sourceKeys.push({ companyId, sourceKey: row.itemKey as string, itemId: id });
        const itemUnit = itemUnitFor(row);
        if (itemUnit && "skipped" in itemUnit) conversionsSkipped.push(itemUnit.skipped);
        else if (itemUnit) itemUnits.push({ companyId, itemId: id, ...itemUnit });
      }

      // Batches keep each statement well under PostgreSQL's 65,535 parameter limit.
      const BATCH = 1000;
      for (let i = 0; i < items.length; i += BATCH) {
        await tx.item.createMany({ data: items.slice(i, i + BATCH) });
        await tx.itemSourceKey.createMany({ data: sourceKeys.slice(i, i + BATCH) });
      }
      for (let i = 0; i < itemUnits.length; i += BATCH) {
        await tx.itemUnit.createMany({ data: itemUnits.slice(i, i + BATCH) });
      }

      return {
        itemsCreated: items.length,
        itemsAlreadyThere: firsts.length - toCreate.length,
        categoriesCreated: categories.count,
        brandsCreated: brands.count,
        suppliersCreated: suppliers.count,
        unitsCreated: units.count,
        conversionsSaved: itemUnits.length,
        conversionsSkipped,
        openingStock: "held" as const,
      };
    },
    { timeout: options.timeoutMs ?? 120_000, maxWait: 10_000 },
  );
}
