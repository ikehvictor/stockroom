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
import {
  getMovementById,
  getStockOnHand,
  listMovements,
  postMovement,
  runLedgerTransaction,
} from "../src/modules/ledger/service.js";
import {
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
          data: { qty: nextQty, pieces: nextPieces, version: { increment: 1 } },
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
