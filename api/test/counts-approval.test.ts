import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CountScope,
  CountStatus,
  StockGrade,
  UserRole,
  type Prisma,
  type PrismaClient,
} from "../src/generated/prisma/client.js";
import type { AuthContext } from "../src/modules/ledger/types.js";

const mocks = vi.hoisted(() => ({
  withCompany: vi.fn(),
  countLinesByState: vi.fn(),
  createOpenCount: vi.fn(),
  findCountSummary: vi.fn(),
  findItemsByIds: vi.fn(),
  findLineAdjustedSince: vi.fn(async () => null),
  findLocationsAtSite: vi.fn(),
  insertCountLines: vi.fn(),
  listBlindLines: vi.fn(),
  listCountLineKeys: vi.fn(),
  listCounts: vi.fn(),
  lockCountById: vi.fn(),
  lockSiteCounts: vi.fn(async () => undefined),
  listLineRecords: vi.fn(),
  markApprovedAndPosted: vi.fn(),
  markPosted: vi.fn(),
  markRejected: vi.fn(),
  markSubmitted: vi.fn(),
  postMovement: vi.fn(),
}));

vi.mock("../src/lib/with-company.js", () => ({
  withCompany: mocks.withCompany,
}));

vi.mock("../src/modules/counts/repository.js", () => ({
  countLinesByState: mocks.countLinesByState,
  createOpenCount: mocks.createOpenCount,
  findCountSummary: mocks.findCountSummary,
  findItemsByIds: mocks.findItemsByIds,
  findLineAdjustedSince: mocks.findLineAdjustedSince,
  findLocationsAtSite: mocks.findLocationsAtSite,
  insertCountLines: mocks.insertCountLines,
  listBlindLines: mocks.listBlindLines,
  listCountLineKeys: mocks.listCountLineKeys,
  listCounts: mocks.listCounts,
  listLineRecords: mocks.listLineRecords,
  lockCountById: mocks.lockCountById,
  lockSiteCounts: mocks.lockSiteCounts,
  markApprovedAndPosted: mocks.markApprovedAndPosted,
  markPosted: mocks.markPosted,
  markRejected: mocks.markRejected,
  markSubmitted: mocks.markSubmitted,
}));

vi.mock("../src/modules/ledger/service.js", () => ({
  getStockOnHand: vi.fn(),
  postMovement: mocks.postMovement,
}));

import { createCountService } from "../src/modules/counts/service.js";

describe("approveCount", () => {
  const locationFindFirst = vi.fn();
  const tx = {
    $queryRaw: vi.fn(),
    location: { findFirst: locationFindFirst },
    count: { findMany: vi.fn(async () => []) },
  } as unknown as Prisma.TransactionClient;
  const appPrisma = { $transaction: vi.fn() } as unknown as PrismaClient;
  const auth = {
    companyId: "company-1",
    userId: "approver-1",
    role: UserRole.ADMINISTRATOR,
    allowedSiteIds: ["site-1"],
  } as AuthContext;
  const summary = {
    id: "count-1",
    siteId: "site-1",
    scope: CountScope.LOCATION,
    locationId: "location-1",
    categoryId: null,
    status: CountStatus.POSTED,
    countedBy: "counter-1",
    approvedBy: "approver-1",
    rejectedBy: null,
    rejectionReason: null,
    createdAt: new Date().toISOString(),
    submittedAt: new Date().toISOString(),
    approvedAt: new Date().toISOString(),
    rejectedAt: null,
    postedAt: new Date().toISOString(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.withCompany.mockImplementation(
      async (
        _prisma: PrismaClient,
        _companyId: string,
        callback: (transaction: Prisma.TransactionClient) => Promise<unknown>,
      ) => callback(tx),
    );
    mocks.lockCountById.mockResolvedValue({
      id: "count-1",
      site_id: "site-1",
      scope: CountScope.LOCATION,
      location_id: "location-1",
      category_id: null,
      status: CountStatus.SUBMITTED,
      counted_by: "counter-1",
      approved_by: null,
    });
    mocks.listLineRecords.mockResolvedValue([
      {
        id: "line-1",
        itemId: "item-1",
        itemCode: "ITEM-1",
        itemName: "Item 1",
        tracksPieces: false,
        locationId: "location-1",
        locationCode: "MAIN",
        grade: StockGrade.GOOD,
        lengthMm: 0,
        expectedQty: "100",
        countedQty: "101",
        expectedPieces: null,
        countedPieces: null,
        countedAt: new Date(),
      },
    ]);
    mocks.markApprovedAndPosted.mockResolvedValue(summary);
    mocks.markPosted.mockResolvedValue(summary);
    mocks.postMovement.mockResolvedValue({
      movement: { id: "movement-1" },
      changedEvents: [],
    });
    locationFindFirst.mockResolvedValue({ id: "location-1" });
  });

  it.each([UserRole.PURCHASE, UserRole.VIEWER])(
    "does not allow %s to open a count",
    async (role) => {
      const service = createCountService({ appPrisma });

      await expect(
        service.createCount(
          { companyId: "company-1", userId: "user-1", role },
          {
            siteId: "site-1",
            scope: CountScope.LOCATION,
            locationId: "location-1",
          },
        ),
      ).rejects.toMatchObject({ code: "role_not_authorized" });
      await expect(
        service.listCounts({ companyId: "company-1", userId: "user-1", role }, {}),
      ).rejects.toMatchObject({ code: "role_not_authorized" });

      expect(mocks.withCompany).not.toHaveBeenCalled();
    },
  );

  it("allows an administrator to open a count without a site assignment", async () => {
    const service = createCountService({ appPrisma });

    await service.createCount(
      { companyId: "company-1", userId: "admin-1", role: UserRole.ADMINISTRATOR },
      {
        siteId: "site-1",
        scope: CountScope.LOCATION,
        locationId: "location-1",
      },
    );

    expect(mocks.createOpenCount).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ companyId: "company-1", siteId: "site-1", countedBy: "admin-1" }),
    );
  });

  it("posts the approved variance and marks the count posted in the same transaction", async () => {
    const service = createCountService({ appPrisma });

    await expect(service.approveCount(auth, "count-1")).resolves.toEqual(summary);

    expect(mocks.withCompany).toHaveBeenCalledTimes(1);
    expect(mocks.postMovement).toHaveBeenCalledWith(
      tx,
      auth,
      expect.objectContaining({
        type: "COUNT_ADJUST",
        reference: "COUNT-count-1",
        idempotencyKey: "count-post:count-1",
        approvedBy: "approver-1",
        lines: [expect.objectContaining({ itemId: "item-1", qty: "1" })],
      }),
    );
    expect(mocks.markApprovedAndPosted).toHaveBeenCalledWith(
      tx,
      "company-1",
      "count-1",
      "approver-1",
    );
    expect(mocks.postMovement.mock.invocationCallOrder[0]!).toBeLessThan(
      mocks.markApprovedAndPosted.mock.invocationCallOrder[0]!,
    );
  });

  it("posts only the saved count variance so later ledger movements are preserved", async () => {
    mocks.listLineRecords.mockResolvedValue([
      {
        id: "line-1",
        itemId: "item-1",
        itemCode: "ITEM-1",
        itemName: "Item 1",
        tracksPieces: false,
        locationId: "location-1",
        locationCode: "MAIN",
        grade: StockGrade.GOOD,
        lengthMm: 0,
        expectedQty: "100",
        countedQty: "97",
        expectedPieces: null,
        countedPieces: null,
        countedAt: new Date(),
      },
    ]);
    const service = createCountService({ appPrisma });

    await service.approveCount(auth, "count-1");

    expect(mocks.postMovement).toHaveBeenCalledWith(
      tx,
      auth,
      expect.objectContaining({
        type: "COUNT_ADJUST",
        lines: [expect.objectContaining({ itemId: "item-1", qty: "-3" })],
      }),
    );
  });

  it("posts a pieces-only count variance when the weight matches", async () => {
    mocks.listLineRecords.mockResolvedValue([
      {
        id: "line-1",
        itemId: "item-1",
        itemCode: "STEEL-1",
        itemName: "Steel bar",
        tracksPieces: true,
        locationId: "location-1",
        locationCode: "MAIN",
        grade: StockGrade.GOOD,
        lengthMm: 6000,
        expectedQty: "100",
        countedQty: "100",
        expectedPieces: 10,
        countedPieces: 9,
        countedAt: new Date(),
      },
    ]);
    const service = createCountService({ appPrisma });

    await service.approveCount(auth, "count-1");

    expect(mocks.postMovement).toHaveBeenCalledWith(
      tx,
      auth,
      expect.objectContaining({
        type: "COUNT_ADJUST",
        lines: [expect.objectContaining({ itemId: "item-1", qty: "0", pieces: -1 })],
      }),
    );
  });

  it("does not mark the count posted if the ledger rejects the adjustment", async () => {
    mocks.postMovement.mockRejectedValue(new Error("ledger rejected movement"));
    const service = createCountService({ appPrisma });

    await expect(service.approveCount(auth, "count-1")).rejects.toThrow("ledger rejected movement");

    expect(mocks.markApprovedAndPosted).not.toHaveBeenCalled();
  });
});
