import { Decimal } from "decimal.js";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp, type HealthProbe } from "../src/app.js";
import {
  MovementType,
  Prisma,
  RegradeStatus,
  SiteKind,
  StockGrade,
  UserRole,
  type PrismaClient,
} from "../src/generated/prisma/client.js";
import {
  approveRegrade,
  createRegradeRequest,
  getRegradeById,
  listRegrades,
  rejectRegrade,
  resolveQuantityAndThresholds,
} from "../src/modules/regrades/service.js";
import { RegradeError } from "../src/modules/regrades/types.js";
import { validateCreateRegradeBody, validateRejectRegradeBody } from "../src/modules/regrades/validator.js";

const up: HealthProbe = async () => "ok";

function makeItem(overrides: Partial<{
  id: string;
  companyId: string;
  code: string;
  name: string;
  baseUnit: string;
  lengthMm: number | null;
  kgPerM: string | null;
  tracksPieces: boolean;
  active: boolean;
  categoryId: string;
  units: Array<{ unitCode: string; basePerUnit: string | null; piecesPerUnit: number | null }>;
}> = {}) {
  return {
    id: overrides.id ?? "item-1",
    companyId: overrides.companyId ?? "comp-1",
    code: overrides.code ?? "ITM-00001",
    name: overrides.name ?? "Test Item",
    categoryId: overrides.categoryId ?? "cat-1",
    brandId: "brand-1",
    sizeGrade: null,
    hsn: null,
    baseUnit: overrides.baseUnit ?? "BOX",
    lengthMm: overrides.lengthMm ?? null,
    kgPerM: overrides.kgPerM === undefined || overrides.kgPerM === null ? null : new Prisma.Decimal(overrides.kgPerM),
    minOffcutMm: null,
    tracksPieces: overrides.tracksPieces ?? false,
    active: overrides.active ?? true,
    units: (overrides.units ?? []).map((u) => ({
      companyId: overrides.companyId ?? "comp-1",
      itemId: overrides.id ?? "item-1",
      unitCode: u.unitCode,
      basePerUnit: u.basePerUnit === null ? null : new Prisma.Decimal(u.basePerUnit),
      piecesPerUnit: u.piecesPerUnit,
    })),
  };
}

interface HarnessItem {
  id: string;
  code: string;
  name: string;
  baseUnit: string;
  lengthMm: number | null;
  kgPerM: string | null;
  tracksPieces: boolean;
  active: boolean;
  categoryId: string;
  units: Array<{ unitCode: string; basePerUnit: string | null; piecesPerUnit: number | null }>;
}

interface HarnessBucket {
  id: string;
  itemId: string;
  siteId: string;
  locationId: string;
  grade: StockGrade;
  lengthMm: number;
  qty: string;
  pieces: number;
  tracksPieces: boolean;
  costValue: string;
  version: number;
}

interface HarnessRegrade {
  id: string;
  companyId: string;
  siteId: string;
  locationId: string;
  itemId: string;
  fromGrade: StockGrade;
  toGrade: StockGrade;
  lengthMm: number;
  qty: Prisma.Decimal;
  pieces: number | null;
  reasonCode: string;
  note: string | null;
  boxQty: Prisma.Decimal | null;
  kgQty: Prisma.Decimal | null;
  costValue: Prisma.Decimal;
  status: RegradeStatus;
  requestedBy: string;
  approvedBy: string | null;
  rejectedBy: string | null;
  approvedAt: Date | null;
  rejectedAt: Date | null;
  rejectionReason: string | null;
  movementId: string | null;
  idempotencyKey: string | null;
  createdAt: Date;
  updatedAt: Date;
}

function createRegradeHarness() {
  const users = new Map<string, { id: string; companyId: string; name: string; active: boolean }>([
    ["admin-1", { id: "admin-1", companyId: "comp-1", name: "Admin User", active: true }],
    ["sup-1", { id: "sup-1", companyId: "comp-1", name: "Yard Supervisor", active: true }],
    ["mgr-1", { id: "mgr-1", companyId: "comp-1", name: "Showroom Manager", active: true }],
    ["staff-1", { id: "staff-1", companyId: "comp-1", name: "Showroom Staff", active: true }],
    ["viewer-1", { id: "viewer-1", companyId: "comp-1", name: "Auditor", active: true }],
  ]);

  const sites = new Map<string, { id: string; companyId: string; code: string; name: string; kind: SiteKind; active: boolean }>([
    ["site-yard", { id: "site-yard", companyId: "comp-1", code: "UKK", name: "Ukkadam Yard", kind: SiteKind.YARD, active: true }],
    ["site-showroom", { id: "site-showroom", companyId: "comp-1", code: "GP", name: "Gandhipuram", kind: SiteKind.SHOWROOM, active: true }],
    ["site-transit", { id: "site-transit", companyId: "comp-1", code: "TR", name: "Transit", kind: SiteKind.TRANSIT, active: true }],
    ["site-inactive", { id: "site-inactive", companyId: "comp-1", code: "OLD", name: "Old Yard", kind: SiteKind.YARD, active: false }],
  ]);

  const locations = new Map<string, { id: string; companyId: string; siteId: string; code: string; active: boolean }>([
    ["loc-yard-main", { id: "loc-yard-main", companyId: "comp-1", siteId: "site-yard", code: "MAIN", active: true }],
    ["loc-yard-bay2", { id: "loc-yard-bay2", companyId: "comp-1", siteId: "site-yard", code: "BAY-2", active: true }],
    ["loc-showroom-main", { id: "loc-showroom-main", companyId: "comp-1", siteId: "site-showroom", code: "MAIN", active: true }],
    ["loc-inactive", { id: "loc-inactive", companyId: "comp-1", siteId: "site-yard", code: "OLD-BAY", active: false }],
  ]);

  const items = new Map<string, HarnessItem>([
    [
      "item-tile",
      {
        id: "item-tile",
        code: "ITM-TILE",
        name: "Vitrified Tile",
        baseUnit: "BOX",
        lengthMm: null,
        kgPerM: null,
        tracksPieces: false,
        active: true,
        categoryId: "cat-tiles",
        units: [],
      },
    ],
    [
      "item-steel",
      {
        id: "item-steel",
        code: "ITM-STEEL",
        name: "TMT 12MM",
        baseUnit: "KG",
        lengthMm: 12000,
        kgPerM: "0.888000",
        tracksPieces: true,
        active: true,
        categoryId: "cat-steel",
        units: [{ unitCode: "BDL", basePerUnit: null, piecesPerUnit: 10 }],
      },
    ],
    [
      "item-cement",
      {
        id: "item-cement",
        code: "ITM-CEM",
        name: "Cement 50KG",
        baseUnit: "BAG",
        lengthMm: null,
        kgPerM: null,
        tracksPieces: false,
        active: true,
        categoryId: "cat-cement",
        units: [{ unitCode: "KG", basePerUnit: "0.020000", piecesPerUnit: null }],
      },
    ],
    [
      "item-paint",
      {
        id: "item-paint",
        code: "ITM-PAINT",
        name: "Emulsion 20L",
        baseUnit: "LTR",
        lengthMm: null,
        kgPerM: null,
        tracksPieces: false,
        active: true,
        categoryId: "cat-paint",
        units: [],
      },
    ],
    [
      "item-inactive",
      {
        id: "item-inactive",
        code: "ITM-OLD",
        name: "Old Item",
        baseUnit: "PCS",
        lengthMm: null,
        kgPerM: null,
        tracksPieces: false,
        active: false,
        categoryId: "cat-hw",
        units: [],
      },
    ],
  ]);

  const buckets = new Map<string, HarnessBucket>();
  const reserved = new Map<string, string>();
  const movements: Array<{
    id: string;
    seq: bigint;
    companyId: string;
    type: MovementType;
    reference: string | null;
    idempotencyKey: string | null;
    reasonCode: string | null;
    note: string | null;
    userId: string;
    approvedBy: string | null;
    createdAt: Date;
    reversesId: string | null;
    lines: Array<{
      id: string;
      companyId: string;
      movementId: string;
      itemId: string;
      siteId: string;
      locationId: string;
      grade: StockGrade;
      lengthMm: number;
      qty: Prisma.Decimal;
      pieces: number | null;
      unitCost: Prisma.Decimal | null;
    }>;
  }> = [];
  const regrades = new Map<string, HarnessRegrade>();
  let seq = 1n;
  let txLock = Promise.resolve();

  function bKey(itemId: string, siteId: string, locationId: string, grade: StockGrade, lengthMm = 0) {
    return `${itemId}|${siteId}|${locationId}|${grade}|${lengthMm}`;
  }

  function seedStock(
    itemId: string,
    siteId: string,
    locationId: string,
    qty: string,
    costValue: string,
    options: { grade?: StockGrade; lengthMm?: number; pieces?: number } = {},
  ) {
    const item = items.get(itemId)!;
    const grade = options.grade ?? StockGrade.GOOD;
    const lengthMm = options.lengthMm ?? 0;
    const key = bKey(itemId, siteId, locationId, grade, lengthMm);
    buckets.set(key, {
      id: `bal-${buckets.size + 1}`,
      itemId,
      siteId,
      locationId,
      grade,
      lengthMm,
      qty: new Decimal(qty).toFixed(3),
      pieces: options.pieces ?? 0,
      tracksPieces: item.tracksPieces,
      costValue: new Decimal(costValue).toFixed(4),
      version: 0,
    });
  }

  function setReserved(itemId: string, siteId: string, locationId: string, qty: string, lengthMm = 0) {
    reserved.set(bKey(itemId, siteId, locationId, StockGrade.GOOD, lengthMm), qty);
  }

  function enrichRegrade(row: HarnessRegrade) {
    const site = sites.get(row.siteId)!;
    const location = locations.get(row.locationId)!;
    const item = items.get(row.itemId)!;
    return {
      ...row,
      site: { code: site.code, name: site.name },
      location: { code: location.code },
      item: { code: item.code, name: item.name, baseUnit: item.baseUnit, tracksPieces: item.tracksPieces },
      requester: { name: users.get(row.requestedBy)!.name },
      approver: row.approvedBy ? { name: users.get(row.approvedBy)!.name } : null,
      rejecter: row.rejectedBy ? { name: users.get(row.rejectedBy)!.name } : null,
    };
  }

  function formatPrismaItem(it: HarnessItem) {
    return makeItem(it);
  }

  const prisma = {
    $transaction: async <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> => {
      let release!: () => void;
      const prev = txLock;
      txLock = new Promise<void>((r) => {
        release = r;
      });
      await prev;

      const bucketSnap = new Map([...buckets.entries()].map(([k, v]) => [k, { ...v }]));
      const regradeSnap = new Map([...regrades.entries()].map(([k, v]) => [k, { ...v }]));
      const movLenSnap = movements.length;

      const tx = {
        appUser: {
          findUnique: vi.fn(async ({ where }: { where: { id_companyId: { id: string; companyId: string } } }) => {
            const u = users.get(where.id_companyId.id);
            return u && u.companyId === where.id_companyId.companyId ? { id: u.id, active: u.active } : null;
          }),
        },
        site: {
          findUnique: vi.fn(async ({ where }: { where: { id_companyId: { id: string; companyId: string } } }) => {
            const s = sites.get(where.id_companyId.id);
            return s && s.companyId === where.id_companyId.companyId ? { id: s.id, kind: s.kind, active: s.active } : null;
          }),
          findMany: vi.fn(async ({ where }: { where: { companyId: string; id: { in: string[] } } }) =>
            where.id.in
              .map((id) => sites.get(id))
              .filter((s): s is NonNullable<typeof s> => Boolean(s && s.companyId === where.companyId)),
          ),
        },
        location: {
          findUnique: vi.fn(async ({ where }: { where: { id_companyId: { id: string; companyId: string } } }) => {
            const l = locations.get(where.id_companyId.id);
            return l && l.companyId === where.id_companyId.companyId ? l : null;
          }),
          findFirst: vi.fn(
            async ({ where }: { where: { companyId: string; siteId: string; code: string; active: boolean } }) =>
              [...locations.values()].find(
                (l) =>
                  l.companyId === where.companyId &&
                  l.siteId === where.siteId &&
                  l.code === where.code &&
                  l.active === where.active,
              ) ?? null,
          ),
          findMany: vi.fn(async ({ where }: { where: { companyId: string; id?: { in: string[] } } }) =>
            [...locations.values()].filter(
              (l) => l.companyId === where.companyId && (!where.id?.in || where.id.in.includes(l.id)),
            ),
          ),
        },
        item: {
          findUnique: vi.fn(async ({ where }: { where: { id_companyId: { id: string; companyId: string } } }) => {
            const it = items.get(where.id_companyId.id);
            if (!it || where.id_companyId.companyId !== "comp-1") return null;
            return formatPrismaItem(it);
          }),
          findMany: vi.fn(async ({ where }: { where: { companyId: string; id: { in: string[] } } }) =>
            where.companyId !== "comp-1"
              ? []
              : where.id.in
                  .map((id) => items.get(id))
                  .filter((it): it is HarnessItem => Boolean(it))
                  .map((it) => ({
                    id: it.id,
                    tracksPieces: it.tracksPieces,
                    active: it.active,
                    categoryId: it.categoryId,
                  })),
          ),
        },
        count: {
          findMany: vi.fn(async () => []),
        },
        regradeRequest: {
          findUnique: vi.fn(
            async ({
              where,
            }: {
              where: {
                id_companyId?: { id: string; companyId: string };
                companyId_idempotencyKey?: { companyId: string; idempotencyKey: string };
              };
            }) => {
              if (where.id_companyId) {
                const r = regrades.get(where.id_companyId.id);
                return r && r.companyId === where.id_companyId.companyId ? enrichRegrade(r) : null;
              }
              if (where.companyId_idempotencyKey) {
                const r = [...regrades.values()].find(
                  (row) =>
                    row.companyId === where.companyId_idempotencyKey!.companyId &&
                    row.idempotencyKey === where.companyId_idempotencyKey!.idempotencyKey,
                );
                return r ? enrichRegrade(r) : null;
              }
              return null;
            },
          ),
          findMany: vi.fn(
            async ({
              where,
            }: {
              where: { companyId: string; status?: RegradeStatus; itemId?: string; siteId?: string | { in: string[] } };
            }) =>
              [...regrades.values()]
                .filter((r) => {
                  if (r.companyId !== where.companyId) return false;
                  if (where.status && r.status !== where.status) return false;
                  if (where.itemId && r.itemId !== where.itemId) return false;
                  if (typeof where.siteId === "string" && r.siteId !== where.siteId) return false;
                  if (typeof where.siteId === "object" && where.siteId?.in && !where.siteId.in.includes(r.siteId)) {
                    return false;
                  }
                  return true;
                })
                .map(enrichRegrade),
          ),
          create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
            const now = new Date("2026-12-25T12:00:00.000Z");
            const row: HarnessRegrade = {
              id: String(data.id),
              companyId: String(data.companyId),
              siteId: String(data.siteId),
              locationId: String(data.locationId),
              itemId: String(data.itemId),
              fromGrade: data.fromGrade as StockGrade,
              toGrade: data.toGrade as StockGrade,
              lengthMm: Number(data.lengthMm),
              qty: new Prisma.Decimal(String(data.qty)),
              pieces: data.pieces === null ? null : Number(data.pieces),
              reasonCode: String(data.reasonCode),
              note: (data.note as string | null) ?? null,
              boxQty: data.boxQty === null ? null : new Prisma.Decimal(String(data.boxQty)),
              kgQty: data.kgQty === null ? null : new Prisma.Decimal(String(data.kgQty)),
              costValue: new Prisma.Decimal(String(data.costValue)),
              status: data.status as RegradeStatus,
              requestedBy: String(data.requestedBy),
              approvedBy: (data.approvedBy as string | null) ?? null,
              rejectedBy: null,
              approvedAt: (data.approvedAt as Date | null) ?? null,
              rejectedAt: null,
              rejectionReason: null,
              movementId: (data.movementId as string | null) ?? null,
              idempotencyKey: (data.idempotencyKey as string | null) ?? null,
              createdAt: now,
              updatedAt: now,
            };
            regrades.set(row.id, row);
            return enrichRegrade(row);
          }),
          update: vi.fn(
            async ({
              where,
              data,
            }: {
              where: { id_companyId: { id: string; companyId: string } };
              data: Record<string, unknown>;
            }) => {
              const existing = regrades.get(where.id_companyId.id)!;
              const next: HarnessRegrade = {
                ...existing,
                status: (data.status as RegradeStatus) ?? existing.status,
                approvedBy: data.approvedBy !== undefined ? (data.approvedBy as string | null) : existing.approvedBy,
                approvedAt: data.approvedAt !== undefined ? (data.approvedAt as Date | null) : existing.approvedAt,
                rejectedBy: data.rejectedBy !== undefined ? (data.rejectedBy as string | null) : existing.rejectedBy,
                rejectedAt: data.rejectedAt !== undefined ? (data.rejectedAt as Date | null) : existing.rejectedAt,
                rejectionReason:
                  data.rejectionReason !== undefined ? (data.rejectionReason as string | null) : existing.rejectionReason,
                movementId: data.movementId !== undefined ? (data.movementId as string | null) : existing.movementId,
                updatedAt: new Date("2026-12-25T12:05:00.000Z"),
              };
              regrades.set(next.id, next);
              return enrichRegrade(next);
            },
          ),
        },
        movement: {
          findUnique: vi.fn(
            async ({
              where,
            }: {
              where: { companyId_idempotencyKey?: { companyId: string; idempotencyKey: string } };
            }) => {
              if (where.companyId_idempotencyKey) {
                return (
                  movements.find(
                    (m) =>
                      m.companyId === where.companyId_idempotencyKey!.companyId &&
                      m.idempotencyKey === where.companyId_idempotencyKey!.idempotencyKey,
                  ) ?? null
                );
              }
              return null;
            },
          ),
          create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
            const mov = {
              id: `mov-${movements.length + 1}`,
              seq: seq++,
              companyId: String(data.companyId),
              type: data.type as MovementType,
              reference: (data.reference as string | null) ?? null,
              idempotencyKey: (data.idempotencyKey as string | null) ?? null,
              reasonCode: (data.reasonCode as string | null) ?? null,
              note: (data.note as string | null) ?? null,
              userId: String(data.userId),
              approvedBy: (data.approvedBy as string | null) ?? null,
              createdAt: new Date("2026-12-25T12:00:00.000Z"),
              reversesId: (data.reversesId as string | null) ?? null,
              lines: [],
            };
            movements.push(mov);
            return mov;
          }),
        },
        movementLine: {
          createManyAndReturn: vi.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => {
            const mov = movements[movements.length - 1]!;
            const lines = data.map((line, idx) => ({
              id: `ml-${mov.id}-${idx + 1}`,
              companyId: String(line.companyId),
              movementId: String(line.movementId),
              itemId: String(line.itemId),
              siteId: String(line.siteId),
              locationId: String(line.locationId),
              grade: line.grade as StockGrade,
              lengthMm: Number(line.lengthMm),
              qty: new Prisma.Decimal(String(line.qty)),
              pieces: line.pieces === null ? null : Number(line.pieces),
              unitCost: line.unitCost === null ? null : new Prisma.Decimal(String(line.unitCost)),
            }));
            mov.lines = lines;
            return lines;
          }),
        },
        stockBalance: {
          update: vi.fn(
            async ({
              where,
              data,
            }: {
              where: { id: string };
              data: { qty: string; pieces: number; costValue: string };
            }) => {
              for (const b of buckets.values()) {
                if (b.id === where.id) {
                  b.qty = data.qty;
                  b.pieces = data.pieces;
                  b.costValue = data.costValue;
                  b.version += 1;
                  return b;
                }
              }
              return {};
            },
          ),
        },
        $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const sql = strings.join("?");
          if (sql.includes('INSERT INTO "stock_balance"')) {
            const itemId = String(values[2]);
            const siteId = String(values[3]);
            const locationId = String(values[4]);
            const grade = values[5] as StockGrade;
            const lengthMm = Number(values[6]);
            const tracksPieces = Boolean(values[7]);
            const key = bKey(itemId, siteId, locationId, grade, lengthMm);
            if (!buckets.has(key)) {
              buckets.set(key, {
                id: `bal-${buckets.size + 1}`,
                itemId,
                siteId,
                locationId,
                grade,
                lengthMm,
                qty: "0.000",
                pieces: 0,
                tracksPieces,
                costValue: "0.0000",
                version: 0,
              });
            }
            return 1;
          }
          return 0;
        }),
        $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const sql = strings.join("?");
          if (sql.includes("set_config")) {
            return [{ set_config: values[0] }];
          }
          if (sql.includes('FROM "regrade_request"') && sql.includes("FOR UPDATE")) {
            const id = String(values[0]);
            const companyId = String(values[1]);
            const r = regrades.get(id);
            if (!r || r.companyId !== companyId) return [];
            return [
              {
                id: r.id,
                company_id: r.companyId,
                site_id: r.siteId,
                location_id: r.locationId,
                item_id: r.itemId,
                from_grade: r.fromGrade,
                to_grade: r.toGrade,
                length_mm: r.lengthMm,
                qty: r.qty.toFixed(3),
                pieces: r.pieces,
                reason_code: r.reasonCode,
                note: r.note,
                status: r.status,
              },
            ];
          }
          if (sql.includes('FROM "transfer_line"')) {
            const siteId = String(values[1]);
            const itemId = String(values[2]);
            const locationId = String(values[3]);
            const grade = values[4] as StockGrade;
            const lengthMm = Number(values[5]);
            const val = reserved.get(bKey(itemId, siteId, locationId, grade, lengthMm)) ?? "0";
            return [{ reserved: val }];
          }
          if (sql.includes('FROM "stock_balance"') && sql.includes("FOR UPDATE")) {
            const companyId = String(values[0]);
            if (companyId !== "comp-1") return [];
            const itemId = String(values[1]);
            const siteId = String(values[2]);
            const locationId = String(values[3]);
            // Note: lockGoodBucketAndEvaluateCost hardcodes 'GOOD' in SQL, whereas postMovement passes grade param
            const hasGradeParam = values.length >= 6;
            const grade = hasGradeParam ? (values[4] as StockGrade) : StockGrade.GOOD;
            const lengthMm = Number(hasGradeParam ? values[5] : values[4]);
            const row = buckets.get(bKey(itemId, siteId, locationId, grade, lengthMm));
            if (!row) return [];
            return [
              {
                id: row.id,
                qty: row.qty,
                pieces: row.pieces,
                tracks_pieces: row.tracksPieces,
                cost_value: row.costValue,
                version: row.version,
              },
            ];
          }
          return [];
        }),
      } as unknown as Prisma.TransactionClient;

      try {
        return await fn(tx);
      } catch (err) {
        buckets.clear();
        for (const [k, v] of bucketSnap.entries()) buckets.set(k, v);
        regrades.clear();
        for (const [k, v] of regradeSnap.entries()) regrades.set(k, v);
        movements.length = movLenSnap;
        throw err;
      } finally {
        release();
      }
    },
  } as unknown as PrismaClient;

  return {
    prisma,
    seedStock,
    setReserved,
    getBucket: (itemId: string, siteId: string, locationId: string, grade: StockGrade, lengthMm = 0) =>
      buckets.get(bKey(itemId, siteId, locationId, grade, lengthMm)),
    getMovements: () => movements,
  };
}

describe("regrades validator & unit thresholds", () => {
  it("computes exact BOX and KG quantities only when applicable", () => {
    const tile = makeItem({ id: "t", baseUnit: "BOX" });
    const tileRes = resolveQuantityAndThresholds(tile, "20", undefined, undefined, 0);
    expect(tileRes.boxQty?.toFixed()).toBe("20");
    expect(tileRes.kgQty).toBeNull();

    const cement = makeItem({
      id: "c",
      baseUnit: "BAG",
      units: [{ unitCode: "KG", basePerUnit: "0.020000", piecesPerUnit: null }],
    });
    const cemRes = resolveQuantityAndThresholds(cement, "3", undefined, undefined, 0);
    expect(cemRes.baseQty.toFixed()).toBe("3");
    expect(cemRes.boxQty).toBeNull();
    expect(cemRes.kgQty?.toFixed()).toBe("150");

    const steel = makeItem({
      id: "s",
      baseUnit: "KG",
      lengthMm: 12000,
      kgPerM: "0.888000",
      tracksPieces: true,
      units: [{ unitCode: "BDL", basePerUnit: null, piecesPerUnit: 10 }],
    });
    const steelRes = resolveQuantityAndThresholds(steel, "1", "BDL", undefined, 0);
    expect(steelRes.baseQty.toFixed()).toBe("106.56");
    expect(steelRes.pieces).toBe(10);
    expect(steelRes.kgQty?.toFixed()).toBe("106.56");
    expect(steelRes.boxQty).toBeNull();

    const pipe = makeItem({ id: "p", baseUnit: "M", kgPerM: "2.500000" });
    const pipeRes = resolveQuantityAndThresholds(pipe, "40", undefined, undefined, 0);
    expect(pipeRes.kgQty?.toFixed()).toBe("100");
    expect(pipeRes.boxQty).toBeNull();

    const paint = makeItem({ id: "l", baseUnit: "LTR" });
    const paintRes = resolveQuantityAndThresholds(paint, "10", undefined, undefined, 0);
    expect(paintRes.boxQty).toBeNull();
    expect(paintRes.kgQty).toBeNull();
  });

  it("rejects invalid grades, missing reason code, OTHER without note, and server-managed fields", () => {
    expect(() =>
      validateCreateRegradeBody({
        itemId: "i",
        siteId: "s",
        fromGrade: StockGrade.SECONDS,
        toGrade: StockGrade.SCRAP,
        qty: "1",
        reasonCode: "BREAKAGE",
      }),
    ).toThrow(RegradeError);

    expect(() =>
      validateCreateRegradeBody({
        itemId: "i",
        siteId: "s",
        toGrade: StockGrade.GOOD,
        qty: "1",
        reasonCode: "BREAKAGE",
      }),
    ).toThrow(RegradeError);

    expect(() =>
      validateCreateRegradeBody({
        itemId: "i",
        siteId: "s",
        toGrade: StockGrade.SECONDS,
        qty: "1",
      }),
    ).toThrow(RegradeError);

    expect(() =>
      validateCreateRegradeBody({
        itemId: "i",
        siteId: "s",
        toGrade: StockGrade.SECONDS,
        qty: "1",
        reasonCode: "OTHER",
      }),
    ).toThrow(RegradeError);

    expect(() =>
      validateCreateRegradeBody({
        itemId: "i",
        siteId: "s",
        toGrade: StockGrade.SECONDS,
        qty: "1",
        reasonCode: "BREAKAGE",
        approvedBy: "spoofed",
      }),
    ).toThrow(RegradeError);

    expect(() => validateRejectRegradeBody({ reason: "   " })).toThrow(RegradeError);
  });
});

describe("regrades service workflow (BRD R36, rule 7)", () => {
  const adminCtx = {
    companyId: "comp-1",
    userId: "admin-1",
    role: UserRole.ADMINISTRATOR,
    allowedSiteIds: ["site-yard", "site-showroom"],
  };
  const yardSupCtx = {
    companyId: "comp-1",
    userId: "sup-1",
    role: UserRole.YARD_SUPERVISOR,
    allowedSiteIds: ["site-yard"],
  };
  const showroomMgrCtx = {
    companyId: "comp-1",
    userId: "mgr-1",
    role: UserRole.SHOWROOM_MANAGER,
    allowedSiteIds: ["site-showroom"],
  };
  const staffCtx = {
    companyId: "comp-1",
    userId: "staff-1",
    role: UserRole.SHOWROOM_STAFF,
    allowedSiteIds: ["site-showroom"],
  };

  it("auto-approves exact boundary values (20 BOX, 100 KG, Rs. 10,000) and moves 100% cost to SECONDS/SCRAP", async () => {
    const h = createRegradeHarness();
    h.seedStock("item-tile", "site-showroom", "loc-showroom-main", "30", "15000"); // ₹500/BOX
    h.seedStock("item-steel", "site-yard", "loc-yard-main", "150", "9000", { pieces: 15 }); // ₹60/KG
    h.seedStock("item-paint", "site-showroom", "loc-showroom-main", "10", "50000"); // ₹5000/LTR

    // Exactly 20 BOX & Rs. 10,000 (20 * 500 = 10,000) -> APPROVED immediately
    const boxExact = await createRegradeRequest(h.prisma, showroomMgrCtx, {
      itemId: "item-tile",
      siteId: "site-showroom",
      toGrade: StockGrade.SECONDS,
      qty: "20",
      reasonCode: "BREAKAGE",
    });
    expect(boxExact.regrade.status).toBe(RegradeStatus.APPROVED);
    expect(boxExact.regrade.requiresAdminApproval).toBe(false);
    expect(boxExact.regrade.approvedBy).toBe("mgr-1");
    expect(boxExact.movement?.lines).toHaveLength(2);
    expect(h.getBucket("item-tile", "site-showroom", "loc-showroom-main", StockGrade.GOOD)).toMatchObject({
      qty: "10.000",
      costValue: "5000.0000",
    });
    expect(h.getBucket("item-tile", "site-showroom", "loc-showroom-main", StockGrade.SECONDS)).toMatchObject({
      qty: "20.000",
      costValue: "10000.0000",
    });

    // Exactly 100 KG -> APPROVED immediately into SCRAP preserving 100% cost (Rs. 6000)
    const kgExact = await createRegradeRequest(h.prisma, yardSupCtx, {
      itemId: "item-steel",
      siteId: "site-yard",
      toGrade: StockGrade.SCRAP,
      qty: "100",
      pieces: 10,
      reasonCode: "WASTAGE_IN_CUTTING",
    });
    expect(kgExact.regrade.status).toBe(RegradeStatus.APPROVED);
    expect(kgExact.regrade.kgQty).toBe("100");
    expect(h.getBucket("item-steel", "site-yard", "loc-yard-main", StockGrade.GOOD)).toMatchObject({
      qty: "50.000",
      pieces: 5,
      costValue: "3000.0000",
    });
    expect(h.getBucket("item-steel", "site-yard", "loc-yard-main", StockGrade.SCRAP)).toMatchObject({
      qty: "100.000",
      pieces: 10,
      costValue: "6000.0000",
    });

    // Exactly Rs. 10,000 for LTR item (no BOX/KG conversion) -> APPROVED immediately
    const costExact = await createRegradeRequest(h.prisma, showroomMgrCtx, {
      itemId: "item-paint",
      siteId: "site-showroom",
      toGrade: StockGrade.SECONDS,
      qty: "2",
      reasonCode: "OTHER",
      note: "Dented tins",
    });
    expect(costExact.regrade.status).toBe(RegradeStatus.APPROVED);
    expect(costExact.regrade.boxQty).toBeNull();
    expect(costExact.regrade.kgQty).toBeNull();
    expect(costExact.regrade.costValue).toBe("10000.0000");
  });

  it("holds over-threshold requests (>20 BOX, >100 KG, >Rs. 10,000) as PENDING until admin approves or rejects", async () => {
    const h = createRegradeHarness();
    h.seedStock("item-tile", "site-showroom", "loc-showroom-main", "30", "3000"); // ₹100/BOX
    h.seedStock("item-steel", "site-yard", "loc-yard-main", "200", "2000", { pieces: 20 }); // ₹10/KG
    h.seedStock("item-paint", "site-showroom", "loc-showroom-main", "10", "50000"); // ₹5000/LTR

    // 20.001 BOX -> PENDING (cannot move stock until admin approves)
    const pendingBox = await createRegradeRequest(h.prisma, showroomMgrCtx, {
      itemId: "item-tile",
      siteId: "site-showroom",
      toGrade: StockGrade.SECONDS,
      qty: "20.001",
      reasonCode: "BREAKAGE",
    });
    expect(pendingBox.regrade.status).toBe(RegradeStatus.PENDING);
    expect(pendingBox.regrade.requiresAdminApproval).toBe(true);
    expect(pendingBox.movement).toBeNull();
    expect(h.getMovements()).toHaveLength(0);
    expect(h.getBucket("item-tile", "site-showroom", "loc-showroom-main", StockGrade.GOOD)?.qty).toBe("30.000");

    // Non-admin cannot approve or reject
    await expect(approveRegrade(h.prisma, showroomMgrCtx, pendingBox.regrade.id)).rejects.toMatchObject({
      status: 403,
      code: "role_not_authorized",
    });
    await expect(
      rejectRegrade(h.prisma, showroomMgrCtx, pendingBox.regrade.id, { reason: "No" }),
    ).rejects.toMatchObject({ status: 403 });

    // >100 KG -> PENDING -> Admin approves
    const pendingKg = await createRegradeRequest(h.prisma, yardSupCtx, {
      itemId: "item-steel",
      siteId: "site-yard",
      toGrade: StockGrade.SECONDS,
      qty: "100.001",
      pieces: 10,
      reasonCode: "BREAKAGE",
    });
    expect(pendingKg.regrade.status).toBe(RegradeStatus.PENDING);

    const approved = await approveRegrade(h.prisma, adminCtx, pendingKg.regrade.id);
    expect(approved.regrade.status).toBe(RegradeStatus.APPROVED);
    expect(approved.regrade.approvedBy).toBe("admin-1");
    expect(approved.regrade.movementId).toBe(approved.movement.id);

    // Duplicate & concurrent approvals fail with 409; rejecting already-approved fails with 409
    await expect(approveRegrade(h.prisma, adminCtx, pendingKg.regrade.id)).rejects.toMatchObject({
      status: 409,
      code: "regrade_not_pending",
    });
    await expect(
      rejectRegrade(h.prisma, adminCtx, pendingKg.regrade.id, { reason: "Too late" }),
    ).rejects.toMatchObject({ status: 409 });

    // >Rs. 10,000 for LTR item -> PENDING -> Admin rejects cleanly with zero movement
    const pendingCost = await createRegradeRequest(h.prisma, showroomMgrCtx, {
      itemId: "item-paint",
      siteId: "site-showroom",
      toGrade: StockGrade.SCRAP,
      qty: "2.001",
      reasonCode: "BREAKAGE",
    });
    expect(pendingCost.regrade.status).toBe(RegradeStatus.PENDING);
    expect(new Decimal(pendingCost.regrade.costValue).gt(10000)).toBe(true);

    const rejected = await rejectRegrade(h.prisma, adminCtx, pendingCost.regrade.id, {
      reason: "Misclassified good paint",
    });
    expect(rejected.status).toBe(RegradeStatus.REJECTED);
    expect(rejected.rejectedBy).toBe("admin-1");
    expect(rejected.rejectionReason).toBe("Misclassified good paint");
    expect(rejected.movementId).toBeNull();
    await expect(
      rejectRegrade(h.prisma, adminCtx, pendingCost.regrade.id, { reason: "Second" }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(approveRegrade(h.prisma, adminCtx, pendingCost.regrade.id)).rejects.toMatchObject({
      status: 409,
    });
  });

  it("allows administrators to self-execute over-threshold regrades immediately and prevents non-admin site/role abuse", async () => {
    const h = createRegradeHarness();
    h.seedStock("item-tile", "site-yard", "loc-yard-main", "50", "25000");

    // Admin executes 30 BOX (Rs. 15,000) immediately
    const adminRes = await createRegradeRequest(h.prisma, adminCtx, {
      itemId: "item-tile",
      siteId: "site-yard",
      toGrade: StockGrade.SECONDS,
      qty: "30",
      reasonCode: "BREAKAGE",
    });
    expect(adminRes.regrade.status).toBe(RegradeStatus.APPROVED);
    expect(adminRes.regrade.approvedBy).toBe("admin-1");

    // SHOWROOM_STAFF cannot create regrade
    await expect(
      createRegradeRequest(h.prisma, staffCtx, {
        itemId: "item-tile",
        siteId: "site-showroom",
        toGrade: StockGrade.SECONDS,
        qty: "1",
        reasonCode: "BREAKAGE",
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Yard supervisor cannot regrade at unassigned showroom site
    await expect(
      createRegradeRequest(h.prisma, yardSupCtx, {
        itemId: "item-tile",
        siteId: "site-showroom",
        toGrade: StockGrade.SECONDS,
        qty: "1",
        reasonCode: "BREAKAGE",
      }),
    ).rejects.toMatchObject({ status: 403, code: "site_not_authorized" });

    // Mismatched location / inactive site / inactive item / transit site rejected
    await expect(
      createRegradeRequest(h.prisma, yardSupCtx, {
        itemId: "item-tile",
        siteId: "site-yard",
        locationId: "loc-showroom-main",
        toGrade: StockGrade.SECONDS,
        qty: "1",
        reasonCode: "BREAKAGE",
      }),
    ).rejects.toMatchObject({ status: 404, code: "location_not_found" });

    await expect(
      createRegradeRequest(h.prisma, adminCtx, {
        itemId: "item-inactive",
        siteId: "site-yard",
        toGrade: StockGrade.SECONDS,
        qty: "1",
        reasonCode: "BREAKAGE",
      }),
    ).rejects.toMatchObject({ status: 400, code: "item_inactive" });
  });

  it("revalidates stock, reservations, and concurrency on approval and rolls back on conflict", async () => {
    const h = createRegradeHarness();
    h.seedStock("item-tile", "site-yard", "loc-yard-main", "25", "2500");

    const pending = await createRegradeRequest(h.prisma, yardSupCtx, {
      itemId: "item-tile",
      siteId: "site-yard",
      toGrade: StockGrade.SECONDS,
      qty: "25",
      reasonCode: "BREAKAGE",
    });
    expect(pending.regrade.status).toBe(RegradeStatus.PENDING);

    // Reserve 5 BOX after pending request creation -> approval fails 409 stock_reserved and keeps PENDING
    h.setReserved("item-tile", "site-yard", "loc-yard-main", "5");
    await expect(approveRegrade(h.prisma, adminCtx, pending.regrade.id)).rejects.toMatchObject({
      status: 409,
      code: "stock_reserved",
    });
    expect((await getRegradeById(h.prisma, adminCtx, pending.regrade.id)).status).toBe(RegradeStatus.PENDING);

    // Release reservation, then consume 10 GOOD boxes -> insufficient stock 409 keeps PENDING
    h.setReserved("item-tile", "site-yard", "loc-yard-main", "0");
    h.seedStock("item-tile", "site-yard", "loc-yard-main", "15", "1500");
    await expect(approveRegrade(h.prisma, adminCtx, pending.regrade.id)).rejects.toMatchObject({
      status: 409,
      code: "insufficient_stock",
    });
    expect((await getRegradeById(h.prisma, adminCtx, pending.regrade.id)).status).toBe(RegradeStatus.PENDING);

    // Restore 25 GOOD boxes and fire concurrent approvals -> only one wins, zero duplicate movements
    h.seedStock("item-tile", "site-yard", "loc-yard-main", "25", "2500");
    const outcomes = await Promise.allSettled([
      approveRegrade(h.prisma, adminCtx, pending.regrade.id),
      approveRegrade(h.prisma, adminCtx, pending.regrade.id),
    ]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((o) => o.status === "rejected")).toHaveLength(1);
    expect(h.getMovements()).toHaveLength(1);

    // List filters respect site isolation
    const yardList = await listRegrades(h.prisma, yardSupCtx, {});
    expect(yardList).toHaveLength(1);
    await expect(listRegrades(h.prisma, yardSupCtx, { siteId: "site-showroom" })).rejects.toMatchObject({
      status: 403,
    });
  });
});

describe("regrades route security and direct REGRADE blocking", () => {
  it("blocks direct MovementType.REGRADE on POST /api/v1/movements and fails closed without auth/prisma", async () => {
    const authPass = (role: UserRole) => (_req: unknown, res: { locals: Record<string, unknown> }, next: () => void) => {
      res.locals.auth = { companyId: "comp-1", userId: "user-1", role, allowedSiteIds: ["site-1"] };
      next();
    };

    const app = createApp({
      corsOrigins: [],
      probes: { database: up, redis: up },
      ledger: {
        prisma: {} as PrismaClient,
        authenticate: authPass(UserRole.ADMINISTRATOR) as never,
      },
      regrades: { prisma: null },
    });

    const directRegrade = await request(app).post("/api/v1/movements").send({
      type: MovementType.REGRADE,
      itemId: "item-1",
      siteId: "site-1",
      qty: "-5",
    });
    expect(directRegrade.status).toBe(400);
    expect(directRegrade.body.error).toBe("regrade_via_regrades_only");

    const reservedKey = await request(app)
      .post("/api/v1/movements")
      .set("Idempotency-Key", "regrade:req-123")
      .send({
        type: MovementType.ISSUE,
        itemId: "item-1",
        siteId: "site-1",
        qty: "-5",
      });
    expect(reservedKey.status).toBe(400);
    expect(reservedKey.body.error).toBe("invalid_idempotency_key");

    const unconfigured = await request(app).get("/api/v1/regrades");
    expect(unconfigured.status).toBe(501);
    expect(unconfigured.body.error).toBe("authentication_not_configured");
  });
});
