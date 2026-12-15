import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CountStatus,
  Prisma,
  SiteKind,
  StockGrade,
  TransferStatus,
  UserRole,
  type PrismaClient,
} from "../src/generated/prisma/client.js";
import type { CreateTransferData, TransferWithLines } from "../src/modules/transfers/repository.js";

const mocks = vi.hoisted(() => ({
  withCompany: vi.fn(),
  findSite: vi.fn(),
  findTransitSite: vi.fn(),
  findDefaultLocation: vi.fn(),
  findTransferByDispatchKey: vi.fn(),
  reserveTransferNumber: vi.fn(),
  createTransitLocation: vi.fn(),
  createTransfer: vi.fn(),
  findTransferById: vi.fn(),
  listTransfers: vi.fn(),
  listOpenShortfalls: vi.fn(),
  sumInTransitByItem: vi.fn(),
  listInTransitForItem: vi.fn(),
  postMovement: vi.fn(),
  claimForReceive: vi.fn(),
  updateLineReceived: vi.fn(),
  claimForClose: vi.fn(),
}));

vi.mock("../src/lib/with-company.js", () => ({
  withCompany: mocks.withCompany,
}));

vi.mock("../src/modules/transfers/repository.js", () => ({
  findSite: mocks.findSite,
  findTransitSite: mocks.findTransitSite,
  findDefaultLocation: mocks.findDefaultLocation,
  findTransferByDispatchKey: mocks.findTransferByDispatchKey,
  reserveTransferNumber: mocks.reserveTransferNumber,
  createTransitLocation: mocks.createTransitLocation,
  createTransfer: mocks.createTransfer,
  findTransferById: mocks.findTransferById,
  listTransfers: mocks.listTransfers,
  listOpenShortfalls: mocks.listOpenShortfalls,
  sumInTransitByItem: mocks.sumInTransitByItem,
  listInTransitForItem: mocks.listInTransitForItem,
  claimForReceive: mocks.claimForReceive,
  updateLineReceived: mocks.updateLineReceived,
  claimForClose: mocks.claimForClose,
}));

vi.mock("../src/modules/ledger/service.js", () => ({
  postMovement: mocks.postMovement,
}));

import {
  closeTransfer,
  dispatchTransfer,
  getInTransitStock,
  getTransfer,
  listTransfers,
  listOpenShortfalls,
  receiveTransfer,
} from "../src/modules/transfers/service.js";

describe("transfer integrations", () => {
  let transactionCommitted: boolean;
  const txMocks = {
    count: {
      findMany: vi.fn(),
    },
    transferLine: { findMany: vi.fn() },
    location: { findMany: vi.fn() },
    userSite: { findFirst: vi.fn() },
    item: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
    },
  };
  const tx = txMocks as unknown as Prisma.TransactionClient;
  const prisma = {} as PrismaClient;
  let persistedTransfer: TransferWithLines | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    transactionCommitted = false;
    persistedTransfer = undefined;
    txMocks.count.findMany.mockResolvedValue([]);
    txMocks.transferLine.findMany.mockResolvedValue([]);
    txMocks.location.findMany.mockResolvedValue([]);
    mocks.findTransferByDispatchKey.mockResolvedValue(null);
    mocks.withCompany.mockImplementation(async (
      _db: PrismaClient,
      _companyId: string,
      operation: (transaction: Prisma.TransactionClient) => Promise<unknown>,
    ) => {
      const result = await operation(tx);
      transactionCommitted = true;
      return result;
    });
  });

  it("allows dispatch during an open count and publishes stock changes after commit", async () => {
    txMocks.count.findMany.mockResolvedValue([{
      siteId: "site-from",
      locationId: "location-from",
      categoryId: null,
      status: CountStatus.OPEN,
    }]);
    const changedEvents = [
      { companyId: "company-1", itemId: "item-1", siteId: "site-from" },
      { companyId: "company-1", itemId: "item-1", siteId: "site-transit" },
    ];
    const sites: Record<string, { id: string; kind: SiteKind; active: boolean }> = {
      "site-from": { id: "site-from", kind: SiteKind.YARD, active: true },
      "site-to": { id: "site-to", kind: SiteKind.SHOWROOM, active: true },
    };
    mocks.findSite.mockImplementation(async (
      _tx: Prisma.TransactionClient,
      _companyId: string,
      siteId: string,
    ) => sites[siteId] ?? null);
    mocks.findTransitSite.mockResolvedValue({ id: "site-transit", kind: SiteKind.TRANSIT, active: true });
    mocks.findDefaultLocation.mockResolvedValue({ id: "location-from" });
    mocks.reserveTransferNumber.mockResolvedValue({ id: 21, number: "T-000021" });
    mocks.createTransitLocation.mockResolvedValue({ id: "location-transit" });
    txMocks.userSite.findFirst.mockResolvedValue({ siteId: "site-from" });
    txMocks.item.findMany.mockResolvedValue([{
      id: "item-1",
      code: "ITEM-1",
      name: "Godown Item",
      baseUnit: "KG",
      units: [],
      tracksPieces: false,
      category: { name: "Godown" },
    }]);
    mocks.createTransfer.mockImplementation(async (
      _tx: Prisma.TransactionClient,
      data: CreateTransferData,
    ) => {
      persistedTransfer = {
        ...data,
        status: TransferStatus.IN_TRANSIT,
        lines: data.lines.map((line, index) => ({
          ...line,
          id: index + 1,
          receivedPieces: null,
          shortfallQty: null,
        })),
      } as unknown as TransferWithLines;
      return persistedTransfer;
    });
    mocks.postMovement.mockResolvedValue({ changedEvents });
    const notify = vi.fn(() => {
      expect(transactionCommitted).toBe(true);
    });

    const actor = {
      id: "user-1",
      companyId: "company-1",
      role: UserRole.YARD_SUPERVISOR,
      allowedSiteIds: ["site-from"],
    };
    const input = {
      fromSiteId: "site-from",
      toSiteId: "site-to",
      truckNo: "TRUCK-1",
      driver: "Driver",
      lines: [{ itemId: "item-1", unit: "KG", qty: "2.5" }],
    };
    const first = await dispatchTransfer(prisma, actor, input, notify, "dispatch-retry-1");
    expect(first).not.toHaveProperty("dispatchIdempotencyKey");
    expect(first).not.toHaveProperty("dispatchPayloadHash");
    const storedTransfer = persistedTransfer;
    if (!storedTransfer) throw new Error("Expected dispatch to persist a transfer");
    txMocks.count.findMany.mockResolvedValue([]);
    mocks.listTransfers.mockResolvedValueOnce([storedTransfer]);
    const listed = await listTransfers(prisma, actor, {});
    expect(listed[0]).not.toHaveProperty("dispatchIdempotencyKey");
    expect(listed[0]).not.toHaveProperty("dispatchPayloadHash");
    mocks.findTransferByDispatchKey.mockResolvedValueOnce(storedTransfer);
    await dispatchTransfer(prisma, actor, input, notify, "dispatch-retry-1");

    expect(notify).toHaveBeenCalledWith(changedEvents);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(mocks.postMovement).toHaveBeenCalledTimes(1);
    expect(mocks.postMovement.mock.calls[0]?.[1]).toMatchObject({
      allowedSiteIds: ["site-from"],
    });
    mocks.findTransferByDispatchKey.mockResolvedValueOnce(storedTransfer);
    await expect(
      dispatchTransfer(
        prisma,
        actor,
        { ...input, lines: [{ itemId: "item-1", unit: "KG", qty: "3" }] },
        notify,
        "dispatch-retry-1",
      ),
    ).rejects.toMatchObject({ code: "idempotency_key_reused" });

    sites["site-from"] = { id: "site-from", kind: SiteKind.SHOWROOM, active: true };
    sites["site-to"] = { id: "site-to", kind: SiteKind.SHOWROOM, active: true };
    await expect(
      dispatchTransfer(prisma, { ...actor, role: UserRole.SHOWROOM_MANAGER }, input, notify),
    ).resolves.toBeDefined();

    txMocks.userSite.findFirst.mockClear();
    await expect(
      dispatchTransfer(
        prisma,
        { id: actor.id, companyId: actor.companyId, role: UserRole.ADMINISTRATOR },
        input,
        notify,
      ),
    ).resolves.toBeDefined();
    expect(txMocks.userSite.findFirst).not.toHaveBeenCalled();

    txMocks.item.findMany.mockResolvedValue([{
      id: "item-1",
      code: "STEEL-1",
      name: "TMT bar",
      baseUnit: "KG",
      units: [],
      tracksPieces: false,
      category: { name: "Steel" },
    }]);
    await expect(dispatchTransfer(prisma, actor, input)).rejects.toMatchObject({
      code: "yard_required",
    });
  });

  it("hides non-GOOD in-transit stock and lines from showroom roles", async () => {
    txMocks.item.findFirst.mockResolvedValue({ id: "item-1", baseUnit: "KG", categoryId: "category-1" });
    mocks.sumInTransitByItem.mockResolvedValue([
      { grade: StockGrade.GOOD, qty: new Prisma.Decimal("3"), pieces: 0 },
      { grade: StockGrade.SECONDS, qty: new Prisma.Decimal("2"), pieces: 0 },
      { grade: StockGrade.SCRAP, qty: new Prisma.Decimal("1"), pieces: 0 },
    ]);
    mocks.listInTransitForItem.mockResolvedValue([{
      id: 21,
      number: "T-000021",
      transitLocationId: "transit-location",
      status: TransferStatus.IN_TRANSIT,
      fromSiteId: "site-from",
      toSiteId: "site-to",
      dispatchedAt: new Date("2026-01-01T00:00:00Z"),
      lines: [
        { id: 1, grade: StockGrade.GOOD, qty: new Prisma.Decimal("3"), pieces: null },
        { id: 2, grade: StockGrade.SECONDS, qty: new Prisma.Decimal("2"), pieces: null },
        { id: 3, grade: StockGrade.SCRAP, qty: new Prisma.Decimal("1"), pieces: null },
      ],
    }]);

    const result = await getInTransitStock(
      prisma,
      { id: "user-1", companyId: "company-1", role: UserRole.SHOWROOM_MANAGER },
      { productId: "item-1" },
    );

    expect(result.totalQty.toString()).toBe("3");
    expect(result.totals.map((row) => row.grade)).toEqual([StockGrade.GOOD]);
    expect(result.transfers[0]?.lines.map((line) => line.grade)).toEqual([StockGrade.GOOD]);

    const yardResult = await getInTransitStock(
      prisma,
      { id: "user-2", companyId: "company-1", role: UserRole.YARD_SUPERVISOR },
      { productId: "item-1" },
    );
    expect(yardResult.totalQty.toString()).toBe("6");
    expect(yardResult.totals.map((row) => row.grade)).toEqual([
      StockGrade.GOOD,
      StockGrade.SECONDS,
      StockGrade.SCRAP,
    ]);
  });

  it.each([
    { receivedQty: "100", receivedPieces: 9, shortfallQty: "0", shortfallPieces: 1 },
    { receivedQty: "99", receivedPieces: 10, shortfallQty: "1", shortfallPieces: 0 },
  ])(
    "receives steel when quantity and piece shortfalls differ ($shortfallQty kg, $shortfallPieces pieces)",
    async ({ receivedQty, receivedPieces, shortfallQty, shortfallPieces }) => {
      const line = {
        id: 31,
        itemId: "steel-1",
        grade: StockGrade.GOOD,
        lengthMm: 6000,
        qty: new Prisma.Decimal("100"),
        pieces: 10,
        receivedQty: null,
        receivedPieces: null,
        shortfallQty: null,
      };
      const openTransfer = {
        id: 21,
        companyId: "company-1",
        number: "T-000021",
        fromSiteId: "site-yard",
        toSiteId: "site-showroom",
        transitLocationId: "location-transit",
        status: TransferStatus.IN_TRANSIT,
        weightOutKg: new Prisma.Decimal("100"),
        weightInKg: null,
        lines: [line],
      } as unknown as TransferWithLines;
      mocks.findTransferById
        .mockResolvedValueOnce(openTransfer)
        .mockResolvedValueOnce({
          ...openTransfer,
          status: TransferStatus.SHORT_OPEN,
          weightInKg: new Prisma.Decimal("100"),
          lines: [{
            ...line,
            receivedQty: new Prisma.Decimal(receivedQty),
            receivedPieces,
            shortfallQty: new Prisma.Decimal(shortfallQty),
          }],
        });
      mocks.findTransitSite.mockResolvedValue({ id: "site-transit" });
      mocks.findDefaultLocation.mockResolvedValue({ id: "location-destination" });
      mocks.claimForReceive.mockResolvedValue(true);
      mocks.updateLineReceived.mockResolvedValue(true);
      mocks.postMovement.mockResolvedValue({ changedEvents: [] });
      txMocks.userSite.findFirst.mockResolvedValue({ siteId: "site-showroom" });

      await expect(
        receiveTransfer(
          prisma,
          {
            id: "manager-1",
            companyId: "company-1",
            role: UserRole.SHOWROOM_MANAGER,
            allowedSiteIds: ["site-showroom"],
          },
          21,
          {
            weightInKg: "100",
            lines: [{
              lineId: 31,
              receivedQty,
              receivedPieces,
              reasonCode: "MISCOUNT",
            }],
          },
        ),
      ).resolves.toBeDefined();

      expect(mocks.postMovement).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          type: "TRANSFER_IN",
          lines: expect.arrayContaining([
            expect.objectContaining({
              siteId: "site-transit",
              qty: new Prisma.Decimal(receivedQty).neg().toString(),
              pieces: -receivedPieces,
            }),
            expect.objectContaining({
              siteId: "site-showroom",
              qty: receivedQty,
              pieces: receivedPieces,
            }),
          ]),
        }),
      );
      expect(mocks.updateLineReceived).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          receivedQty: new Prisma.Decimal(receivedQty),
          receivedPieces,
          shortfallQty: new Prisma.Decimal(shortfallQty),
        }),
      );
      expect(shortfallPieces).toBe(10 - receivedPieces);
    },
  );

  it("allows showroom managers to close shortfalls at their assigned transfer site", async () => {
    const shortTransfer = {
      id: 21,
      companyId: "company-1",
      number: "T-000021",
      fromSiteId: "site-yard",
      toSiteId: "site-showroom",
      transitLocationId: "location-transit",
      status: TransferStatus.SHORT_OPEN,
      lines: [{
        id: 31,
        itemId: "steel-1",
        grade: StockGrade.GOOD,
        lengthMm: 6000,
        qty: new Prisma.Decimal("100"),
        pieces: 10,
        receivedQty: new Prisma.Decimal("100"),
        receivedPieces: 9,
        shortfallQty: new Prisma.Decimal("0"),
      }],
    } as unknown as TransferWithLines;
    mocks.findTransferById
      .mockResolvedValueOnce(shortTransfer)
      .mockResolvedValueOnce({ ...shortTransfer, status: TransferStatus.CLOSED });
    mocks.claimForClose.mockResolvedValue(true);
    mocks.findTransitSite.mockResolvedValue({ id: "site-transit" });
    mocks.postMovement.mockResolvedValue({ changedEvents: [] });
    txMocks.userSite.findFirst.mockResolvedValue({ siteId: "site-showroom" });

    await expect(
      closeTransfer(
        prisma,
        {
          id: "manager-1",
          companyId: "company-1",
          role: UserRole.SHOWROOM_MANAGER,
          allowedSiteIds: ["site-showroom"],
        },
        21,
        { reasonCode: "MISCOUNT" },
      ),
    ).resolves.toBeDefined();
    expect(mocks.claimForClose).toHaveBeenCalledWith(
      expect.anything(),
      { companyId: "company-1", id: 21, supervisorNote: undefined },
    );
    expect(mocks.postMovement).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        type: "TRANSFER_SHORT",
        lines: [expect.objectContaining({ qty: "0", pieces: -1 })],
      }),
    );
  });

  it("keeps a pieces-only shortfall visible in in-transit stock", async () => {
    const pieceShortTransfer = {
      id: 21,
      number: "T-000021",
      transitLocationId: "location-transit",
      status: TransferStatus.SHORT_OPEN,
      fromSiteId: "site-yard",
      toSiteId: "site-showroom",
      dispatchedAt: new Date("2026-12-10T00:00:00.000Z"),
      lines: [{
        id: 31,
        itemId: "steel-1",
        grade: StockGrade.GOOD,
        lengthMm: 6000,
        qty: new Prisma.Decimal("100"),
        pieces: 10,
        receivedQty: new Prisma.Decimal("100"),
        receivedPieces: 9,
        shortfallQty: new Prisma.Decimal("0"),
      }],
    };
    txMocks.item.findFirst.mockResolvedValue({
      id: "steel-1",
      baseUnit: "KG",
      categoryId: "category-steel",
    });
    mocks.sumInTransitByItem.mockResolvedValue([
      { grade: StockGrade.GOOD, lengthMm: 6000, qty: new Prisma.Decimal("0"), pieces: 1 },
    ]);
    mocks.listInTransitForItem.mockResolvedValue([pieceShortTransfer] as never);

    const result = await getInTransitStock(
      prisma,
      { id: "yard-1", companyId: "company-1", role: UserRole.YARD_SUPERVISOR },
      { productId: "steel-1" },
    );

    expect(result.totals).toEqual([
      expect.objectContaining({ grade: StockGrade.GOOD, qty: new Prisma.Decimal("0"), pieces: 1 }),
    ]);
    expect(result.transfers[0]?.lines[0]).toMatchObject({
      inTransitQty: new Prisma.Decimal("0"),
      inTransitPieces: 1,
    });
  });

  it("includes pieces-only lines in the open shortfalls list", async () => {
    mocks.listOpenShortfalls.mockResolvedValue([{
      id: 21,
      number: "T-000021",
      transitLocationId: "location-transit",
      status: TransferStatus.SHORT_OPEN,
      fromSiteId: "site-yard",
      toSiteId: "site-showroom",
      lines: [{
        id: 31,
        itemId: "steel-1",
        grade: StockGrade.GOOD,
        lengthMm: 6000,
        qty: new Prisma.Decimal("100"),
        pieces: 10,
        receivedQty: new Prisma.Decimal("100"),
        receivedPieces: 9,
        shortfallQty: new Prisma.Decimal("0"),
      }],
    }]);

    const result = await listOpenShortfalls(
      prisma,
      { id: "yard-1", companyId: "company-1", role: UserRole.YARD_SUPERVISOR },
    );

    expect(result).toHaveLength(1);
    expect(result[0]?.lines).toHaveLength(1);
    expect(result[0]?.lines[0]).toMatchObject({
      inTransitQty: new Prisma.Decimal("0"),
      inTransitPieces: 1,
    });
  });

  it("filters in-transit data against the caller's active category count", async () => {
    txMocks.count.findMany.mockResolvedValue([{
      siteId: "site-from",
      locationId: null,
      categoryId: "category-1",
      status: CountStatus.OPEN,
    }]);
    txMocks.item.findFirst.mockResolvedValue({ id: "item-1", baseUnit: "KG", categoryId: "category-1" });
    mocks.sumInTransitByItem.mockResolvedValue([
      { grade: StockGrade.GOOD, qty: new Prisma.Decimal("7"), pieces: 0 },
    ]);
    const transfer = {
      id: 21,
      number: "T-000021",
      transitLocationId: "transit-location",
      status: TransferStatus.IN_TRANSIT,
      fromSiteId: "site-from",
      toSiteId: "site-to",
      dispatchedAt: new Date("2026-01-01T00:00:00Z"),
      lines: [
        { id: 1, itemId: "item-1", grade: StockGrade.GOOD, qty: new Prisma.Decimal("3"), pieces: null },
      ],
    };
    const visibleTransfer = {
      ...transfer,
      id: 22,
      number: "T-000022",
      transitLocationId: "visible-transit-location",
      fromSiteId: "site-other",
      toSiteId: "site-destination",
      lines: [
        { id: 2, itemId: "item-1", grade: StockGrade.GOOD, qty: new Prisma.Decimal("4"), pieces: null },
      ],
    };
    mocks.listInTransitForItem.mockResolvedValue([transfer, visibleTransfer]);
    mocks.findTransferById.mockResolvedValue(transfer);
    mocks.listTransfers.mockResolvedValue([transfer, visibleTransfer]);
    txMocks.transferLine.findMany.mockResolvedValue([
      { transferId: 21, item: { categoryId: "category-1" } },
      { transferId: 22, item: { categoryId: "category-1" } },
    ]);
    txMocks.location.findMany.mockResolvedValue([
      { id: "transit-location", siteId: "site-transit" },
      { id: "visible-transit-location", siteId: "site-transit" },
    ]);

    const actor = {
      id: "user-1",
      companyId: "company-1",
      role: UserRole.YARD_SUPERVISOR,
      allowedSiteIds: ["site-from"],
    };
    const inTransit = await getInTransitStock(prisma, actor, { productId: "item-1" });
    expect(inTransit.totalQty.toString()).toBe("4");
    expect(inTransit.transfers.map((row) => row.id)).toEqual([22]);
    await expect(getTransfer(prisma, actor, 21)).rejects.toMatchObject({ code: "transfer_not_found" });
    await expect(listTransfers(prisma, actor, {})).resolves.toEqual([
      expect.objectContaining({ id: 22 }),
    ]);
  });
});
