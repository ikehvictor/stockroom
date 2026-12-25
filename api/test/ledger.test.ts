import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp, type HealthProbe } from "../src/app.js";
import {
  MovementType,
  Prisma,
  SiteKind,
  StockGrade,
  UserRole,
  type PrismaClient,
} from "../src/generated/prisma/client.js";
import { Decimal } from "decimal.js";
import {
  getMovementById,
  getStockOnHand,
  listMovements,
  postMovement,
  reverseMovement,
  runLedgerTransaction,
} from "../src/modules/ledger/service.js";
import {
  InsufficientStockError,
  LedgerBusyError,
  LedgerForbiddenError,
  LedgerNotFoundError,
  LedgerValidationError,
  parseExactDecimal,
} from "../src/modules/ledger/types.js";

const up: HealthProbe = async () => "ok";
const fakePrisma = {} as PrismaClient;

describe("parseExactDecimal", () => {
  it("parses exact decimal values up to 3 decimal places without float drift", () => {
    expect(parseExactDecimal("123.456", { allowNegative: true, allowZero: false, maxScale: 3, field: "qty" }).toFixed()).toBe("123.456");
    expect(parseExactDecimal(-20, { allowNegative: true, allowZero: false, maxScale: 3, field: "qty" }).toFixed()).toBe("-20");
  });

  it("rejects zero, invalid numbers, and >3 decimal places", () => {
    expect(() =>
      parseExactDecimal("0", { allowNegative: true, allowZero: false, maxScale: 3, field: "qty" }),
    ).toThrow(LedgerValidationError);
    expect(() =>
      parseExactDecimal("1.2345", { allowNegative: true, allowZero: false, maxScale: 3, field: "qty" }),
    ).toThrow(LedgerValidationError);
    expect(() =>
      parseExactDecimal("not-a-number", { allowNegative: true, allowZero: false, maxScale: 3, field: "qty" }),
    ).toThrow(LedgerValidationError);
  });
});

describe("ledger route security and append-only surface", () => {
  it.each([
    { qty: "0", pieces: -1, balanceQty: "0", balancePieces: 1, nextQty: "0.000", nextPieces: 0 },
    { qty: "-1", pieces: 0, balanceQty: "1", balancePieces: 1, nextQty: "0.000", nextPieces: 1 },
  ])(
    "posts an independent tracked-stock movement (qty=$qty, pieces=$pieces)",
    async ({ qty, pieces, balanceQty, balancePieces, nextQty, nextPieces }) => {
      const tx = {
        appUser: { findUnique: vi.fn(async () => ({ id: "user-1", active: true })) },
        item: {
          findMany: vi.fn(async () => [{
            id: "item-1",
            tracksPieces: true,
            active: true,
            categoryId: "category-1",
          }]),
        },
        site: {
          findMany: vi.fn(async () => [{
            id: "site-1",
            kind: SiteKind.TRANSIT,
            active: true,
          }]),
        },
        location: {
          findMany: vi.fn(async () => [{
            id: "location-1",
            siteId: "site-1",
            active: true,
          }]),
        },
        movement: {
          create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
            ...data,
            id: "movement-1",
            seq: 1n,
            createdAt: new Date("2026-12-10T00:00:00.000Z"),
          })),
        },
        movementLine: {
          createManyAndReturn: vi.fn(async ({ data }: { data: Record<string, unknown>[] }) =>
            data.map((line, index) => ({
              ...line,
              id: `line-${index + 1}`,
              qty: new Prisma.Decimal(String(line.qty)),
              unitCost: null,
            })),
          ),
        },
        stockBalance: { update: vi.fn(async () => ({})) },
        $executeRaw: vi.fn(async () => 1),
        $queryRaw: vi.fn(async () => [{
          id: "balance-1",
          qty: balanceQty,
          pieces: balancePieces,
          tracks_pieces: true,
          version: 0,
        }]),
      } as unknown as Prisma.TransactionClient;

      await expect(
        postMovement(
          tx,
          {
            companyId: "company-1",
            userId: "user-1",
            role: UserRole.ADMINISTRATOR,
          },
          {
            type: MovementType.TRANSFER_SHORT,
            lines: [{
              itemId: "item-1",
              siteId: "site-1",
              locationId: "location-1",
              qty,
              pieces,
            }],
          },
        ),
      ).resolves.toMatchObject({ movement: { id: "movement-1" } });

      expect(tx.stockBalance.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { qty: nextQty, pieces: nextPieces, costValue: "0.0000", version: { increment: 1 } },
        }),
      );
    },
  );

  it("excludes movements containing lines in the caller's blind count scope", async () => {
    const findMany = vi.fn(async () => []);
    const mockTx = {
      count: {
        findMany: vi.fn(async () => [
          { siteId: "site-1", locationId: null, categoryId: "category-1" },
          { siteId: "site-2", locationId: null, categoryId: null },
        ]),
      },
      movement: { findMany },
    } as unknown as Prisma.TransactionClient;

    await listMovements(mockTx, {
      companyId: "comp-1",
      userId: "counter-1",
      role: UserRole.ADMINISTRATOR,
    });

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          AND: [
            {
              NOT: {
                lines: {
                  some: {
                    OR: [
                      { siteId: "site-1", item: { categoryId: "category-1" } },
                      { siteId: "site-2" },
                    ],
                  },
                },
              },
            },
          ],
        }),
      }),
    );
  });

  it("returns not found for a movement containing a line in the caller's blind scope", async () => {
    const mockTx = {
      movement: {
        findUnique: vi.fn(async () => ({
          id: "movement-1",
          lines: [{ siteId: "site-1" }],
        })),
      },
      count: {
        findMany: vi.fn(async () => [
          { siteId: "site-1", locationId: "location-1", categoryId: null },
        ]),
      },
      movementLine: { count: vi.fn(async () => 1) },
    } as unknown as Prisma.TransactionClient;

    await expect(
      getMovementById(mockTx, {
        companyId: "comp-1",
        userId: "counter-1",
        role: UserRole.ADMINISTRATOR,
      }, "movement-1"),
    ).rejects.toBeInstanceOf(LedgerNotFoundError);
  });

  it("fails closed with 501 when authentication middleware is not configured", async () => {
    const app = createApp({
      corsOrigins: [],
      probes: { database: up, redis: up },
      ledger: { prisma: fakePrisma },
    });

    const res = await request(app).get("/api/v1/stock?productId=item-1");
    expect(res.status).toBe(501);
    expect(res.body).toMatchObject({ error: "authentication_not_configured" });
  });

  it("fails closed with 401 when authenticate middleware does not set auth context", async () => {
    const app = createApp({
      corsOrigins: [],
      probes: { database: up, redis: up },
      ledger: {
        prisma: fakePrisma,
        authenticate: (_req, _res, next) => next(),
      },
    });

    const res = await request(app).post("/api/v1/movements").send({
      type: MovementType.OPENING,
      itemId: "item-1",
      siteId: "site-1",
      qty: "10",
    });
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ error: "unauthorized" });
  });

  it("fails closed with 503 when ledger prisma is null or DB connectivity fails", async () => {
    const appNullDb = createApp({
      corsOrigins: [],
      probes: { database: up, redis: up },
      ledger: {
        prisma: null,
        authenticate: (_req, res, next) => {
          (res.locals as { auth?: unknown }).auth = {
            companyId: "comp-1",
            userId: "user-1",
            role: UserRole.ADMINISTRATOR,
          };
          next();
        },
      },
    });

    const resNull = await request(appNullDb).get("/api/v1/stock?productId=item-1");
    expect(resNull.status).toBe(503);
    expect(resNull.body.error).toBe("authentication_not_configured");

    const connDownPrisma = {
      $transaction: vi.fn(async () => {
        throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), {
          code: "ECONNREFUSED",
        });
      }),
    } as unknown as PrismaClient;

    const appDownDb = createApp({
      corsOrigins: [],
      probes: { database: up, redis: up },
      ledger: {
        prisma: connDownPrisma,
        authenticate: (_req, res, next) => {
          (res.locals as { auth?: unknown }).auth = {
            companyId: "comp-1",
            userId: "user-1",
            role: UserRole.ADMINISTRATOR,
          };
          next();
        },
      },
    });

    const resDown = await request(appDownDb).get("/api/v1/stock?productId=item-1");
    expect(resDown.status).toBe(503);
    expect(resDown.body.error).toBe("service_unavailable");
  });

  it("rejects client attempts to spoof userId, actorId, companyId, or createdAt", async () => {
    const app = createApp({
      corsOrigins: [],
      probes: { database: up, redis: up },
      ledger: {
        prisma: fakePrisma,
        authenticate: (_req, res, next) => {
          (res.locals as { auth?: unknown }).auth = {
            companyId: "comp-1",
            userId: "user-1",
            role: UserRole.ADMINISTRATOR,
          };
          next();
        },
      },
    });

    for (const spoofed of [
      { userId: "other-user" },
      { actorId: "other-user" },
      { actor: "other-user" },
      { companyId: "other-company" },
      { createdAt: "2020-01-01T00:00:00.000Z" },
    ]) {
      const res = await request(app)
        .post("/api/v1/movements")
        .send({
          type: MovementType.OPENING,
          itemId: "item-1",
          siteId: "site-1",
          qty: "10",
          ...spoofed,
        });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("spoofed_field_not_allowed");
    }
  });

  it("exposes no PUT, PATCH, or DELETE routes for movements", async () => {
    const app = createApp({
      corsOrigins: [],
      probes: { database: up, redis: up },
      ledger: {
        prisma: fakePrisma,
        authenticate: (_req, res, next) => {
          (res.locals as { auth?: unknown }).auth = {
            companyId: "comp-1",
            userId: "user-1",
            role: UserRole.ADMINISTRATOR,
          };
          next();
        },
      },
    });

    for (const method of ["put", "patch", "delete"] as const) {
      const byId = await request(app)[method]("/api/v1/movements/mov-1").send({ qty: "999" });
      expect(byId.status).toBe(404);
      expect(byId.body).toMatchObject({ error: "not_found" });

      const root = await request(app)[method]("/api/v1/movements").send({ qty: "999" });
      expect(root.status).toBe(404);
      expect(root.body).toMatchObject({ error: "not_found" });
    }
  });

  it("requires productId on GET /api/v1/stock", async () => {
    const app = createApp({
      corsOrigins: [],
      probes: { database: up, redis: up },
      ledger: {
        prisma: fakePrisma,
        authenticate: (_req, res, next) => {
          (res.locals as { auth?: unknown }).auth = {
            companyId: "comp-1",
            userId: "user-1",
            role: UserRole.VIEWER,
          };
          next();
        },
      },
    });

    const res = await request(app).get("/api/v1/stock");
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_query");
  });

  it("rejects public COUNT_ADJUST movement requests", async () => {
    const app = createApp({
      corsOrigins: [],
      probes: { database: up, redis: up },
      ledger: {
        prisma: fakePrisma,
        authenticate: (_req, res, next) => {
          (res.locals as { auth?: unknown }).auth = {
            companyId: "comp-1",
            userId: "admin-1",
            role: UserRole.ADMINISTRATOR,
          };
          next();
        },
      },
    });

    const res = await request(app).post("/api/v1/movements").send({
      type: MovementType.COUNT_ADJUST,
      lines: [{ itemId: "item-1", siteId: "site-1", locationId: "location-1", qty: "1" }],
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("count_adjust_via_counts_only");
  });

  it("hides counted locations from stock totals and buckets but supports internal count snapshots", async () => {
    const rows = [
      {
        item_id: "item-1",
        site_id: "site-1",
        location_id: "location-1",
        grade: StockGrade.GOOD,
        length_mm: 0,
        qty: "7",
        pieces: 0,
      },
      {
        item_id: "item-1",
        site_id: "site-1",
        location_id: "location-2",
        grade: StockGrade.GOOD,
        length_mm: 0,
        qty: "5",
        pieces: 0,
      },
    ];
    const mockTx = {
      item: {
        findUnique: vi.fn(async () => ({
          id: "item-1",
          code: "ITM-1",
          name: "Steel",
          baseUnit: "KG",
          tracksPieces: false,
          categoryId: "category-1",
        })),
      },
      site: {
        findUnique: vi.fn(async () => ({ id: "site-1", kind: SiteKind.YARD, active: true })),
        findMany: vi.fn(async () => [
          { id: "site-1", code: "YARD", name: "Yard", kind: SiteKind.YARD },
        ]),
      },
      location: {
        findMany: vi.fn(async () => [
          { id: "location-1", code: "A" },
          { id: "location-2", code: "B" },
        ]),
      },
      count: {
        findMany: vi.fn(async () => [
          { siteId: "site-1", locationId: "location-1", categoryId: null },
        ]),
      },
      $queryRaw: vi.fn(async () => rows),
    } as unknown as Prisma.TransactionClient;
    const ctx = {
      companyId: "comp-1",
      userId: "counter-1",
      role: UserRole.VIEWER,
      allowedSiteIds: ["site-1"],
    };

    const hidden = await getStockOnHand(mockTx, ctx, { productId: "item-1", siteId: "site-1" });
    expect(hidden).toMatchObject({
      available: "5",
      hiddenBuckets: 1,
      buckets: [{ locationId: "location-2", qty: "5" }],
      bySite: [{ good: "5", available: "5" }],
    });

    const countSnapshot = await getStockOnHand(
      mockTx,
      ctx,
      { productId: "item-1", siteId: "site-1" },
      { skipCountBlinding: true },
    );
    expect(countSnapshot.available).toBe("12");
    expect(countSnapshot.hiddenBuckets).toBe(0);
    expect(countSnapshot.buckets).toHaveLength(2);
  });

  it("hides every bucket in a category count and targetless legacy count", async () => {
    const rows = [
      {
        item_id: "item-1",
        site_id: "site-1",
        location_id: "location-1",
        grade: StockGrade.GOOD,
        length_mm: 0,
        qty: "7",
        pieces: 0,
      },
    ];
    let scopes = [{ siteId: "site-1", locationId: null as string | null, categoryId: "category-1" as string | null }];
    const mockTx = {
      item: {
        findUnique: vi.fn(async () => ({
          id: "item-1",
          code: "ITM-1",
          name: "Steel",
          baseUnit: "KG",
          tracksPieces: false,
          categoryId: "category-1",
        })),
      },
      site: {
        findUnique: vi.fn(async () => ({ id: "site-1", kind: SiteKind.YARD, active: true })),
        findMany: vi.fn(async () => [
          { id: "site-1", code: "YARD", name: "Yard", kind: SiteKind.YARD },
        ]),
      },
      location: {
        findMany: vi.fn(async () => [{ id: "location-1", code: "A" }]),
      },
      count: {
        findMany: vi.fn(async () => scopes),
      },
      $queryRaw: vi.fn(async () => rows),
    } as unknown as Prisma.TransactionClient;
    const ctx = {
      companyId: "comp-1",
      userId: "counter-1",
      role: UserRole.VIEWER,
      allowedSiteIds: ["site-1"],
    };

    const hidden = await getStockOnHand(mockTx, ctx, { productId: "item-1", siteId: "site-1" });
    expect(hidden.available).toBe("0");
    expect(hidden.hiddenBuckets).toBe(1);
    expect(hidden.buckets).toHaveLength(0);

    scopes = [{ siteId: "site-1", locationId: null, categoryId: null }];
    const legacyHidden = await getStockOnHand(mockTx, ctx, { productId: "item-1", siteId: "site-1" });
    expect(legacyHidden.hiddenBuckets).toBe(1);
    expect(legacyHidden.buckets).toHaveLength(0);
  });

  it("omits available stock from insufficient-stock details inside an active count scope", async () => {
    const mockTx = {
      appUser: {
        findUnique: vi.fn(async () => ({ id: "user-1", active: true })),
      },
      item: {
        findMany: vi.fn(async () => [
          { id: "item-1", tracksPieces: false, active: true, categoryId: "category-1" },
        ]),
      },
      site: {
        findMany: vi.fn(async () => [{ id: "site-1", kind: SiteKind.YARD, active: true }]),
      },
      location: {
        findMany: vi.fn(async () => [{ id: "location-1", siteId: "site-1", active: true }]),
      },
      count: {
        findMany: vi.fn(async () => [
          { siteId: "site-1", locationId: "location-1", categoryId: null },
        ]),
      },
      $executeRaw: vi.fn(async () => 1),
      $queryRaw: vi.fn(async () => [
        { id: "balance-1", qty: "2", pieces: 0, tracks_pieces: false, version: 0 },
      ]),
    } as unknown as Prisma.TransactionClient;

    await expect(
      postMovement(mockTx, {
        companyId: "comp-1",
        userId: "user-1",
        role: UserRole.YARD_SUPERVISOR,
        allowedSiteIds: ["site-1"],
      }, {
        type: MovementType.ISSUE,
        lines: [{
          itemId: "item-1",
          siteId: "site-1",
          locationId: "location-1",
          qty: "-5",
        }],
      }),
    ).rejects.toMatchObject({
      code: "insufficient_stock",
      details: { available: null },
    });
  });

  it("executes runLedgerTransaction via withCompany and maps lock contention to LedgerBusyError", async () => {
    const executed: string[] = [];
    const fakeTx = {
      $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        executed.push(`${strings.join("$1")}:${String(values[0])}`);
        return [{ set_config: values[0] }];
      }),
    } as unknown as Prisma.TransactionClient;

    const mockPrisma = {
      $transaction: vi.fn(async (fn: (tx: Prisma.TransactionClient) => Promise<unknown>) => fn(fakeTx)),
    } as unknown as PrismaClient;

    const out = await runLedgerTransaction(mockPrisma, "comp-xyz", async () => "ok");
    expect(out).toBe("ok");
    expect(executed[0]).toContain("set_config('app.company_id', $1, true):comp-xyz");

    const busyPrisma = {
      $transaction: vi.fn(async () => {
        throw { code: "P2028", message: "Transaction timeout" };
      }),
    } as unknown as PrismaClient;

    await expect(runLedgerTransaction(busyPrisma, "comp-xyz", async () => "x")).rejects.toBeInstanceOf(
      LedgerBusyError,
    );
  });

  it("never treats missing allowedSiteIds as unrestricted for non-ADMIN read or write operations", async () => {
    const mockTx = {
      appUser: {
        findUnique: vi.fn(async () => ({ id: "user-1", active: true })),
      },
      item: {
        findMany: vi.fn(async () => [{ id: "item-1", tracksPieces: false, active: true }]),
        findUnique: vi.fn(async () => ({
          id: "item-1",
          code: "ITM-1",
          name: "Steel",
          baseUnit: "KG",
          tracksPieces: false,
        })),
      },
      site: {
        findMany: vi.fn(async () => [{ id: "site-1", kind: SiteKind.YARD, active: true }]),
        findUnique: vi.fn(async () => ({ id: "site-1", kind: SiteKind.YARD, active: true })),
      },
      location: {
        findMany: vi.fn(async () => []),
      },
      movement: {
        findUnique: vi.fn(async () => ({
          id: "mov-1",
          lines: [{ siteId: "site-1" }],
        })),
      },
      count: { findMany: vi.fn(async () => []) },
      $queryRaw: vi.fn(async () => []),
    } as unknown as Prisma.TransactionClient;

    const ctxWithoutSites = {
      companyId: "comp-1",
      userId: "user-1",
      role: UserRole.YARD_SUPERVISOR,
      // allowedSiteIds intentionally omitted
    };

    await expect(
      postMovement(mockTx, ctxWithoutSites, {
        type: MovementType.OPENING,
        lines: [{ itemId: "item-1", siteId: "site-1", qty: "10" }],
      }),
    ).rejects.toBeInstanceOf(LedgerForbiddenError);

    // BRD R2: missing allowedSiteIds still allows company-wide stock reads within ctx.companyId
    await expect(
      getStockOnHand(mockTx, ctxWithoutSites, { productId: "item-1", siteId: "site-1" }),
    ).resolves.toMatchObject({ companyId: "comp-1", productId: "item-1", available: "0" });

    await expect(
      listMovements(mockTx, ctxWithoutSites, { siteId: "site-1" }),
    ).rejects.toBeInstanceOf(LedgerForbiddenError);

    await expect(
      getMovementById(mockTx, ctxWithoutSites, "mov-1"),
    ).rejects.toBeInstanceOf(LedgerForbiddenError);
  });

  it("rejects foreign, nonexistent, or mismatched siteId and locationId in getStockOnHand for all roles", async () => {
    const queryRaw = vi.fn(async () => []);
    const mockTx = {
      count: { findMany: vi.fn(async () => []) },
      item: {
        findUnique: vi.fn(async () => ({
          id: "item-1",
          code: "ITM-1",
          name: "Steel",
          baseUnit: "KG",
          tracksPieces: false,
        })),
      },
      site: {
        findUnique: vi.fn(async ({ where }: { where: { id_companyId: { id: string; companyId: string } } }) => {
          if (where.id_companyId.id === "site-own-yard" && where.id_companyId.companyId === "comp-1") {
            return { id: "site-own-yard", kind: SiteKind.YARD, active: true };
          }
          if (where.id_companyId.id === "site-own-showroom" && where.id_companyId.companyId === "comp-1") {
            return { id: "site-own-showroom", kind: SiteKind.SHOWROOM, active: true };
          }
          return null;
        }),
        findMany: vi.fn(async () => []),
      },
      location: {
        findUnique: vi.fn(async ({ where }: { where: { id_companyId: { id: string; companyId: string } } }) => {
          if (where.id_companyId.id === "loc-own-yard" && where.id_companyId.companyId === "comp-1") {
            return { id: "loc-own-yard", siteId: "site-own-yard" };
          }
          if (where.id_companyId.id === "loc-own-showroom" && where.id_companyId.companyId === "comp-1") {
            return { id: "loc-own-showroom", siteId: "site-own-showroom" };
          }
          return null;
        }),
        findMany: vi.fn(async () => []),
      },
      $queryRaw: queryRaw,
    } as unknown as Prisma.TransactionClient;

    const adminCtx = {
      companyId: "comp-1",
      userId: "admin-1",
      role: UserRole.ADMINISTRATOR,
    };
    const supervisorCtx = {
      companyId: "comp-1",
      userId: "sup-1",
      role: UserRole.YARD_SUPERVISOR,
      allowedSiteIds: ["site-own-yard"],
    };

    // Foreign/nonexistent siteId -> 404 for both ADMIN and non-ADMIN
    await expect(
      getStockOnHand(mockTx, adminCtx, { productId: "item-1", siteId: "foreign-site" }),
    ).rejects.toBeInstanceOf(LedgerNotFoundError);
    await expect(
      getStockOnHand(mockTx, supervisorCtx, { productId: "item-1", siteId: "foreign-site" }),
    ).rejects.toBeInstanceOf(LedgerNotFoundError);

    // Foreign/nonexistent locationId -> 404 for both ADMIN and non-ADMIN (alone and with own siteId)
    await expect(
      getStockOnHand(mockTx, adminCtx, { productId: "item-1", locationId: "foreign-loc" }),
    ).rejects.toBeInstanceOf(LedgerNotFoundError);
    await expect(
      getStockOnHand(mockTx, supervisorCtx, { productId: "item-1", locationId: "foreign-loc" }),
    ).rejects.toBeInstanceOf(LedgerNotFoundError);
    await expect(
      getStockOnHand(mockTx, adminCtx, {
        productId: "item-1",
        siteId: "site-own-yard",
        locationId: "foreign-loc",
      }),
    ).rejects.toBeInstanceOf(LedgerNotFoundError);

    // Mismatched siteId + locationId in same company -> 404
    await expect(
      getStockOnHand(mockTx, adminCtx, {
        productId: "item-1",
        siteId: "site-own-yard",
        locationId: "loc-own-showroom",
      }),
    ).rejects.toBeInstanceOf(LedgerNotFoundError);

    // No stock SQL query should have run for any of the rejected 404 requests above
    expect(queryRaw).not.toHaveBeenCalled();

    // BRD R2: non-admin user (and VIEWER with zero assigned sites) can read unassigned own-company sites/locations
    const viewerCtx = {
      companyId: "comp-1",
      userId: "viewer-1",
      role: UserRole.VIEWER,
      allowedSiteIds: [] as string[],
    };

    await expect(
      getStockOnHand(mockTx, supervisorCtx, {
        productId: "item-1",
        locationId: "loc-own-showroom",
      }),
    ).resolves.toMatchObject({ companyId: "comp-1", productId: "item-1", available: "0" });
    await expect(
      getStockOnHand(mockTx, viewerCtx, {
        productId: "item-1",
        siteId: "site-own-showroom",
        locationId: "loc-own-showroom",
      }),
    ).resolves.toMatchObject({ companyId: "comp-1", productId: "item-1", available: "0" });
    await expect(
      getStockOnHand(mockTx, viewerCtx, { productId: "item-1" }),
    ).resolves.toMatchObject({ companyId: "comp-1", productId: "item-1", available: "0" });

    // Authorized own-company siteId + matching locationId succeeds for both roles
    await expect(
      getStockOnHand(mockTx, adminCtx, {
        productId: "item-1",
        siteId: "site-own-yard",
        locationId: "loc-own-yard",
      }),
    ).resolves.toMatchObject({ companyId: "comp-1", productId: "item-1", available: "0" });
    await expect(
      getStockOnHand(mockTx, supervisorCtx, {
        productId: "item-1",
        locationId: "loc-own-yard",
      }),
    ).resolves.toMatchObject({ companyId: "comp-1", productId: "item-1", available: "0" });
  });

  it("enforces assigned-site write permissions on single and mixed-site postMovement calls", async () => {
    const executeRaw = vi.fn(async () => 1);
    const queryRaw = vi.fn(async () => [
      { id: "bal-yard", qty: "0", pieces: 0, tracks_pieces: false, version: 0 },
    ]);
    const movementCreate = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      id: "mov-yard-1",
      seq: 1n,
      companyId: String(data.companyId),
      type: data.type as MovementType,
      reference: (data.reference as string | null) ?? null,
      idempotencyKey: (data.idempotencyKey as string | null) ?? null,
      reasonCode: (data.reasonCode as string | null) ?? null,
      note: (data.note as string | null) ?? null,
      userId: String(data.userId),
      approvedBy: (data.approvedBy as string | null) ?? null,
      createdAt: new Date("2026-12-14T10:00:00.000Z"),
      reversesId: (data.reversesId as string | null) ?? null,
    }));
    const movementLineCreateManyAndReturn = vi.fn(
      async ({ data }: { data: Array<Record<string, unknown>> }) =>
        data.map((line, index) => ({
          id: `line-${index + 1}`,
          companyId: String(line.companyId),
          movementId: String(line.movementId),
          itemId: String(line.itemId),
          siteId: String(line.siteId),
          locationId: String(line.locationId),
          grade: StockGrade.GOOD,
          lengthMm: 0,
          qty: String(line.qty),
          pieces: null,
          unitCost: null,
        })),
    );
    const stockBalanceUpdate = vi.fn(async () => ({ id: "bal-yard" }));

    const mockTx = {
      appUser: {
        findUnique: vi.fn(async () => ({ id: "sup-1", active: true })),
      },
      item: {
        findMany: vi.fn(async () => [{ id: "item-1", tracksPieces: false, active: true }]),
      },
      site: {
        findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => {
          const allSites = [
            { id: "site-own-yard", kind: SiteKind.YARD, active: true },
            { id: "site-own-showroom", kind: SiteKind.SHOWROOM, active: true },
          ];
          return allSites.filter((s) => where.id.in.includes(s.id));
        }),
      },
      location: {
        findMany: vi.fn(async () => [{ id: "loc-own-yard", siteId: "site-own-yard" }]),
      },
      $executeRaw: executeRaw,
      $queryRaw: queryRaw,
      movement: {
        create: movementCreate,
      },
      movementLine: {
        createManyAndReturn: movementLineCreateManyAndReturn,
      },
      stockBalance: {
        update: stockBalanceUpdate,
      },
    } as unknown as Prisma.TransactionClient;

    const yardSupervisorCtx = {
      companyId: "comp-1",
      userId: "sup-1",
      role: UserRole.YARD_SUPERVISOR,
      allowedSiteIds: ["site-own-yard"],
    };

    // Unassigned site -> LedgerForbiddenError with no DB writes/locks
    await expect(
      postMovement(mockTx, yardSupervisorCtx, {
        type: MovementType.RECEIPT,
        lines: [{ itemId: "item-1", siteId: "site-own-showroom", qty: "10" }],
      }),
    ).rejects.toBeInstanceOf(LedgerForbiddenError);

    // Mixed-site multi-line movement (assigned + unassigned) -> LedgerForbiddenError with zero writes/locks
    await expect(
      postMovement(mockTx, yardSupervisorCtx, {
        type: MovementType.RECEIPT,
        lines: [
          { itemId: "item-1", siteId: "site-own-yard", qty: "10" },
          { itemId: "item-1", siteId: "site-own-showroom", qty: "5" },
        ],
      }),
    ).rejects.toBeInstanceOf(LedgerForbiddenError);

    expect(executeRaw).not.toHaveBeenCalled();
    expect(queryRaw).not.toHaveBeenCalled();
    expect(movementCreate).not.toHaveBeenCalled();
    expect(movementLineCreateManyAndReturn).not.toHaveBeenCalled();
    expect(stockBalanceUpdate).not.toHaveBeenCalled();

    // Assigned site succeeds and persists ledger & balance update
    const posted = await postMovement(mockTx, yardSupervisorCtx, {
      type: MovementType.RECEIPT,
      lines: [{ itemId: "item-1", siteId: "site-own-yard", qty: "10" }],
    });

    expect(posted.replayed).toBe(false);
    expect(posted.movement.lines[0]).toMatchObject({
      siteId: "site-own-yard",
      locationId: "loc-own-yard",
      qty: "10",
    });
    expect(movementCreate).toHaveBeenCalledTimes(1);
    expect(movementLineCreateManyAndReturn).toHaveBeenCalledTimes(1);
    expect(stockBalanceUpdate).toHaveBeenCalledTimes(1);
  });
});

interface InMemoryBucket {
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

interface InMemoryMovement {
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
}

function createInMemoryLedgerHarness() {
  const buckets = new Map<string, InMemoryBucket>();
  const movements: InMemoryMovement[] = [];
  let seqCounter = 1n;
  let lockChain = Promise.resolve();

  function keyOf(itemId: string, siteId: string, locationId: string, grade: StockGrade, lengthMm: number): string {
    return `${itemId}|${siteId}|${locationId}|${grade}|${lengthMm}`;
  }

  function cloneState() {
    return {
      buckets: new Map([...buckets.entries()].map(([k, v]) => [k, { ...v }])),
      movementCount: movements.length,
    };
  }

  function restoreState(snapshot: ReturnType<typeof cloneState>) {
    buckets.clear();
    for (const [k, v] of snapshot.buckets.entries()) buckets.set(k, v);
    movements.length = snapshot.movementCount;
  }

  async function runTx<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = lockChain;
    lockChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;

    const snapshot = cloneState();
    let currentInsertBucket: { key: string; tracksPieces: boolean } | null = null;
    let currentSelectKey: string | null = null;

    const tx = {
      appUser: {
        findUnique: vi.fn(async ({ where }: { where: { id_companyId: { id: string } } }) => ({
          id: where.id_companyId.id,
          active: true,
        })),
      },
      item: {
        findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
          where.id.in.map((id) => ({ id, tracksPieces: false, active: true, categoryId: "cat-1" })),
        ),
      },
      site: {
        findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
          where.id.in.map((id) => ({ id, kind: SiteKind.YARD, active: true })),
        ),
      },
      location: {
        findMany: vi.fn(async () => [{ id: "loc-1", siteId: "site-1", active: true }]),
      },
      count: {
        findMany: vi.fn(async () => []),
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
          const key = keyOf(itemId, siteId, locationId, grade, lengthMm);
          currentInsertBucket = { key, tracksPieces };
          if (!buckets.has(key)) {
            buckets.set(key, {
              id: `bal-${buckets.size + 1}`,
              itemId,
              siteId,
              locationId,
              grade,
              lengthMm,
              qty: "0",
              pieces: 0,
              tracksPieces,
              costValue: "0",
              version: 0,
            });
          }
          return 1;
        }
        return 0;
      }),
      $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        if (sql.includes('FROM "transfer_line"')) {
          return [{ reserved: "0" }];
        }
        if (sql.includes('FROM "stock_balance"') && sql.includes("FOR UPDATE")) {
          const itemId = String(values[1]);
          const siteId = String(values[2]);
          const locationId = String(values[3]);
          const grade = values[4] as StockGrade;
          const lengthMm = Number(values[5]);
          const key = keyOf(itemId, siteId, locationId, grade, lengthMm);
          currentSelectKey = key;
          const bucket = buckets.get(key) ?? currentInsertBucket;
          const row = buckets.get(key);
          if (!row && !bucket) return [];
          const b = row!;
          return [
            {
              id: b.id,
              qty: b.qty,
              pieces: b.pieces,
              tracks_pieces: b.tracksPieces,
              cost_value: b.costValue,
              version: b.version,
            },
          ];
        }
        return [];
      }),
      movement: {
        findUnique: vi.fn(
          async ({
            where,
          }: {
            where: {
              id_companyId?: { id: string };
              companyId_idempotencyKey?: { idempotencyKey: string };
              reversesId_companyId?: { reversesId: string };
            };
          }) => {
            if (where.id_companyId) {
              return movements.find((m) => m.id === where.id_companyId!.id) ?? null;
            }
            if (where.companyId_idempotencyKey) {
              return (
                movements.find((m) => m.idempotencyKey === where.companyId_idempotencyKey!.idempotencyKey) ?? null
              );
            }
            if (where.reversesId_companyId) {
              return movements.find((m) => m.reversesId === where.reversesId_companyId!.reversesId) ?? null;
            }
            return null;
          },
        ),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          const created: InMemoryMovement = {
            id: `mov-${movements.length + 1}`,
            seq: seqCounter++,
            companyId: String(data.companyId),
            type: data.type as MovementType,
            reference: (data.reference as string | null) ?? null,
            idempotencyKey: (data.idempotencyKey as string | null) ?? null,
            reasonCode: (data.reasonCode as string | null) ?? null,
            note: (data.note as string | null) ?? null,
            userId: String(data.userId),
            approvedBy: (data.approvedBy as string | null) ?? null,
            createdAt: new Date("2026-12-25T10:00:00.000Z"),
            reversesId: (data.reversesId as string | null) ?? null,
            lines: [],
          };
          movements.push(created);
          return created;
        }),
      },
      movementLine: {
        createManyAndReturn: vi.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => {
          const mov = movements[movements.length - 1]!;
          const createdLines = data.map((line, index) => ({
            id: `ml-${mov.id}-${index + 1}`,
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
          mov.lines = createdLines;
          return createdLines;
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
            if (currentSelectKey && buckets.has(currentSelectKey)) {
              const b = buckets.get(currentSelectKey)!;
              b.qty = data.qty;
              b.pieces = data.pieces;
              b.costValue = data.costValue;
              b.version += 1;
              return b;
            }
            return {};
          },
        ),
      },
    } as unknown as Prisma.TransactionClient;

    try {
      return await fn(tx);
    } catch (err) {
      restoreState(snapshot);
      throw err;
    } finally {
      release();
    }
  }

  return {
    runTx,
    getBucket: (grade: StockGrade = StockGrade.GOOD) => buckets.get(keyOf("item-1", "site-1", "loc-1", grade, 0)),
    getMovementCount: () => movements.length,
  };
}

describe("weighted-average stock cost maintenance", () => {
  const adminCtx = {
    companyId: "comp-1",
    userId: "admin-1",
    role: UserRole.ADMINISTRATOR,
    allowedSiteIds: ["site-1"],
  };

  it("handles explicit unitCost receipts, null unitCost receipts, and weighted-average issues", async () => {
    const h = createInMemoryLedgerHarness();

    // 1. Incoming with explicit unitCost: 10 @ 100 -> costValue 1000.0000
    await h.runTx((tx) =>
      postMovement(tx, adminCtx, {
        type: MovementType.RECEIPT,
        lines: [{ itemId: "item-1", siteId: "site-1", locationId: "loc-1", qty: "10", unitCost: "100" }],
      }),
    );
    expect(h.getBucket()).toMatchObject({ qty: "10.000", costValue: "1000.0000" });

    // 2. Multiple receipts at different costs: +10 @ 200 -> qty 20, costValue 3000.0000 (avg 150)
    await h.runTx((tx) =>
      postMovement(tx, adminCtx, {
        type: MovementType.RECEIPT,
        lines: [{ itemId: "item-1", siteId: "site-1", locationId: "loc-1", qty: "10", unitCost: "200" }],
      }),
    );
    expect(h.getBucket()).toMatchObject({ qty: "20.000", costValue: "3000.0000" });

    // 3. Incoming with null/missing unitCost contributes zero cost, adjusting weighted average: +10 @ null -> qty 30, costValue 3000.0000 (avg 100)
    const nullCostMov = await h.runTx((tx) =>
      postMovement(tx, adminCtx, {
        type: MovementType.RECEIPT,
        lines: [{ itemId: "item-1", siteId: "site-1", locationId: "loc-1", qty: "10" }],
      }),
    );
    expect(nullCostMov.movement.lines[0]?.unitCost).toBeNull();
    expect(h.getBucket()).toMatchObject({ qty: "30.000", costValue: "3000.0000" });

    // 4. Partial outgoing issue deducts proportional average cost and sets outgoing unitCost
    const issueMov = await h.runTx((tx) =>
      postMovement(tx, adminCtx, {
        type: MovementType.ISSUE,
        lines: [{ itemId: "item-1", siteId: "site-1", locationId: "loc-1", qty: "-6" }],
      }),
    );
    expect(issueMov.movement.lines[0]?.unitCost).toBe("100");
    expect(h.getBucket()).toMatchObject({ qty: "24.000", costValue: "2400.0000" });

    // 5. Reversal of outgoing issue restores exact quantity and cost
    const revMov = await h.runTx((tx) => reverseMovement(tx, adminCtx, issueMov.movement.id));
    expect(revMov.movement.lines[0]?.qty).toBe("6");
    expect(revMov.movement.lines[0]?.unitCost).toBe("100");
    expect(h.getBucket()).toMatchObject({ qty: "30.000", costValue: "3000.0000" });

    // 6. Full bucket depletion removes all remaining costValue cleanly
    await h.runTx((tx) =>
      postMovement(tx, adminCtx, {
        type: MovementType.ISSUE,
        lines: [{ itemId: "item-1", siteId: "site-1", locationId: "loc-1", qty: "-30" }],
      }),
    );
    expect(h.getBucket()).toMatchObject({ qty: "0.000", costValue: "0.0000" });
  });

  it("handles zero-cost stock without error and leaves unitCost null", async () => {
    const h = createInMemoryLedgerHarness();

    await h.runTx((tx) =>
      postMovement(tx, adminCtx, {
        type: MovementType.OPENING,
        lines: [{ itemId: "item-1", siteId: "site-1", locationId: "loc-1", qty: "25" }],
      }),
    );
    expect(h.getBucket()).toMatchObject({ qty: "25.000", costValue: "0.0000" });

    const out = await h.runTx((tx) =>
      postMovement(tx, adminCtx, {
        type: MovementType.ISSUE,
        lines: [{ itemId: "item-1", siteId: "site-1", locationId: "loc-1", qty: "-10" }],
      }),
    );
    expect(out.movement.lines[0]?.unitCost).toBeNull();
    expect(h.getBucket()).toMatchObject({ qty: "15.000", costValue: "0.0000" });
  });

  it("handles repeating-decimal averages without rounding residue on full depletion", async () => {
    const h = createInMemoryLedgerHarness();

    // 3 units @ 33.3333? Use 3 units totaling 100.0000 (100/3 = 33.3333333...)
    await h.runTx((tx) =>
      postMovement(tx, adminCtx, {
        type: MovementType.RECEIPT,
        lines: [{ itemId: "item-1", siteId: "site-1", locationId: "loc-1", qty: "1", unitCost: "40" }],
      }),
    );
    await h.runTx((tx) =>
      postMovement(tx, adminCtx, {
        type: MovementType.RECEIPT,
        lines: [{ itemId: "item-1", siteId: "site-1", locationId: "loc-1", qty: "2", unitCost: "30" }],
      }),
    );
    expect(h.getBucket()).toMatchObject({ qty: "3.000", costValue: "100.0000" });

    const partial = await h.runTx((tx) =>
      postMovement(tx, adminCtx, {
        type: MovementType.ISSUE,
        lines: [{ itemId: "item-1", siteId: "site-1", locationId: "loc-1", qty: "-1" }],
      }),
    );
    expect(partial.movement.lines[0]?.unitCost).toBe("33.3333");
    expect(h.getBucket()).toMatchObject({ qty: "2.000", costValue: "66.6667" });

    // Emptying the remaining 2 units clears 66.6667 completely with zero residue
    const finalOut = await h.runTx((tx) =>
      postMovement(tx, adminCtx, {
        type: MovementType.ISSUE,
        lines: [{ itemId: "item-1", siteId: "site-1", locationId: "loc-1", qty: "-2" }],
      }),
    );
    expect(finalOut.movement.lines[0]?.unitCost).toBe("33.3334");
    expect(h.getBucket()).toMatchObject({ qty: "0.000", costValue: "0.0000" });
  });

  it("serializes concurrent outgoing movements and rolls back cost on failed movements", async () => {
    const h = createInMemoryLedgerHarness();

    await h.runTx((tx) =>
      postMovement(tx, adminCtx, {
        type: MovementType.RECEIPT,
        lines: [{ itemId: "item-1", siteId: "site-1", locationId: "loc-1", qty: "10", unitCost: "50" }],
      }),
    );

    const results = await Promise.allSettled([
      h.runTx((tx) =>
        postMovement(tx, adminCtx, {
          type: MovementType.ISSUE,
          lines: [{ itemId: "item-1", siteId: "site-1", locationId: "loc-1", qty: "-6" }],
        }),
      ),
      h.runTx((tx) =>
        postMovement(tx, adminCtx, {
          type: MovementType.ISSUE,
          lines: [{ itemId: "item-1", siteId: "site-1", locationId: "loc-1", qty: "-6" }],
        }),
      ),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(InsufficientStockError);
    expect(h.getBucket()).toMatchObject({ qty: "4.000", costValue: "200.0000" });
    expect(h.getMovementCount()).toBe(2);
  });

  it("supports paired REGRADE movements carrying 100% original cost into SECONDS and SCRAP", async () => {
    const h = createInMemoryLedgerHarness();

    await h.runTx((tx) =>
      postMovement(tx, adminCtx, {
        type: MovementType.RECEIPT,
        lines: [{ itemId: "item-1", siteId: "site-1", locationId: "loc-1", qty: "10", unitCost: "120" }],
      }),
    );

    const regradeSeconds = await h.runTx((tx) =>
      postMovement(tx, adminCtx, {
        type: MovementType.REGRADE,
        reasonCode: "BREAKAGE",
        lines: [
          { itemId: "item-1", siteId: "site-1", locationId: "loc-1", grade: StockGrade.GOOD, qty: "-3" },
          {
            itemId: "item-1",
            siteId: "site-1",
            locationId: "loc-1",
            grade: StockGrade.SECONDS,
            qty: "3",
            unitCost: "120",
          },
        ],
      }),
    );

    expect(regradeSeconds.movement.lines[0]?.unitCost).toBe("120");
    expect(regradeSeconds.movement.lines[1]?.unitCost).toBe("120");
    expect(h.getBucket(StockGrade.GOOD)).toMatchObject({ qty: "7.000", costValue: "840.0000" });
    expect(h.getBucket(StockGrade.SECONDS)).toMatchObject({ qty: "3.000", costValue: "360.0000" });

    // Even SCRAP carries 100% original cost in ledger; R37 statements apply 0% later.
    await h.runTx((tx) =>
      postMovement(tx, adminCtx, {
        type: MovementType.REGRADE,
        reasonCode: "BREAKAGE",
        lines: [
          { itemId: "item-1", siteId: "site-1", locationId: "loc-1", grade: StockGrade.GOOD, qty: "-2" },
          {
            itemId: "item-1",
            siteId: "site-1",
            locationId: "loc-1",
            grade: StockGrade.SCRAP,
            qty: "2",
            unitCost: "120",
          },
        ],
      }),
    );

    expect(h.getBucket(StockGrade.GOOD)).toMatchObject({ qty: "5.000", costValue: "600.0000" });
    expect(h.getBucket(StockGrade.SCRAP)).toMatchObject({ qty: "2.000", costValue: "240.0000" });

    const totalCost = new Decimal(h.getBucket(StockGrade.GOOD)!.costValue)
      .plus(h.getBucket(StockGrade.SECONDS)!.costValue)
      .plus(h.getBucket(StockGrade.SCRAP)!.costValue);
    expect(totalCost.toFixed(4)).toBe("1200.0000");
  });

  it("reverses a receipt and removes cost without going negative", async () => {
    const h = createInMemoryLedgerHarness();

    const r1 = await h.runTx((tx) =>
      postMovement(tx, adminCtx, {
        type: MovementType.RECEIPT,
        lines: [{ itemId: "item-1", siteId: "site-1", locationId: "loc-1", qty: "10", unitCost: "50" }],
      }),
    );
    await h.runTx((tx) =>
      postMovement(tx, adminCtx, {
        type: MovementType.RECEIPT,
        lines: [{ itemId: "item-1", siteId: "site-1", locationId: "loc-1", qty: "10", unitCost: "70" }],
      }),
    );
    expect(h.getBucket()).toMatchObject({ qty: "20.000", costValue: "1200.0000" });

    await h.runTx((tx) => reverseMovement(tx, adminCtx, r1.movement.id));
    expect(h.getBucket()).toMatchObject({ qty: "10.000", costValue: "700.0000" });
  });
});
