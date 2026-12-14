import { Prisma, SiteKind, TransferStatus, type StockGrade } from "../../generated/prisma/client.js";

/**
 * Database access for transfers. Nothing in this file decides business rules:
 * the service checks roles, sites, stock and quantities, then calls these.
 *
 * Every function takes `db` first. Pass the `tx` from prisma.$transaction so that
 * the transfer, its lines and the ledger movements succeed or fail together.
 * Every query is scoped by companyId, so another company's id is simply "not found".
 */
export type Db = Prisma.TransactionClient;

type DecimalInput = string | number | Prisma.Decimal;

const DEFAULT_LIST_LIMIT = 50;
const DEFAULT_LOCATION_CODE = "MAIN";

export type TransferWithLines = Prisma.TransferGetPayload<{ include: { lines: true } }>;
export type StockRequestWithLines = Prisma.StockRequestGetPayload<{ include: { lines: true } }>;

export const STOCK_REQUEST_STATUS = {
  OPEN: "OPEN",
  FULFILLED: "FULFILLED",
  CANCELLED: "CANCELLED",
} as const;
export type StockRequestStatus = (typeof STOCK_REQUEST_STATUS)[keyof typeof STOCK_REQUEST_STATUS];

const orderLinesById = { orderBy: { id: "asc" } } as const;

/* -------------------------------------------------------------------------- */
/* Sites and locations                                                        */
/* -------------------------------------------------------------------------- */

/** One site of this company, or null. */
export function findSite(db: Db, companyId: string, siteId: string) {
  return db.site.findFirst({ where: { id: siteId, companyId } });
}

/** The company's single TRANSIT site, where stock on a truck is held (R19). */
export function findTransitSite(db: Db, companyId: string) {
  return db.site.findFirst({ where: { companyId, kind: SiteKind.TRANSIT, active: true } });
}

/** A location, only if it belongs to the given site of this company. */
export function findLocation(db: Db, companyId: string, siteId: string, locationId: string) {
  return db.location.findFirst({ where: { id: locationId, siteId, companyId, active: true } });
}

/** The default location (MAIN) every site has. */
export function findDefaultLocation(db: Db, companyId: string, siteId: string) {
  return db.location.findFirst({
    where: { companyId, siteId, code: DEFAULT_LOCATION_CODE, active: true },
  });
}

/** The "on the truck" location for one transfer, named after the transfer number (R19). */
export function createTransitLocation(
  db: Db,
  args: { companyId: string; transitSiteId: string; code: string },
) {
  return db.location.create({
    data: { companyId: args.companyId, siteId: args.transitSiteId, code: args.code },
  });
}

/* -------------------------------------------------------------------------- */
/* Transfer number                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Reserves the next transfer id from the table's own sequence and builds the
 * note number from it (T-000123), so no separate counter table is needed.
 * The number is unique per company. Gaps are possible when a dispatch rolls back.
 */
export async function reserveTransferNumber(db: Db): Promise<{ id: number; number: string }> {
  const rows = await db.$queryRaw<{ id: bigint }[]>`
    SELECT nextval(pg_get_serial_sequence('transfer', 'id')) AS id
  `;
  const row = rows[0];
  if (!row) throw new Error("Could not reserve a transfer number");
  const id = Number(row.id);
  return { id, number: `T-${String(id).padStart(6, "0")}` };
}

/* -------------------------------------------------------------------------- */
/* Transfers                                                                  */
/* -------------------------------------------------------------------------- */

export interface CreateTransferLineData {
  itemId: string;
  grade: StockGrade;
  lengthMm?: number;
  qty: DecimalInput; // base unit, already converted by the service
  pieces?: number;
}

export interface CreateTransferData {
  id: number; // from reserveTransferNumber
  number: string; // from reserveTransferNumber
  companyId: string;
  fromSiteId: string;
  toSiteId: string;
  transitLocationId: string;
  loadedBy: string; // the dispatching user
  truckNo?: string;
  driver?: string;
  slipNo?: string;
  weightOutKg?: DecimalInput;
  dispatchIdempotencyKey?: string;
  dispatchPayloadHash?: string;
  lines: CreateTransferLineData[];
}

/** Dispatch (R18): the header and all its lines in one nested create, status IN_TRANSIT. */
export function createTransfer(db: Db, data: CreateTransferData): Promise<TransferWithLines> {
  return db.transfer.create({
    data: {
      id: data.id,
      number: data.number,
      companyId: data.companyId,
      fromSiteId: data.fromSiteId,
      toSiteId: data.toSiteId,
      transitLocationId: data.transitLocationId,
      loadedBy: data.loadedBy,
      truckNo: data.truckNo,
      driver: data.driver,
      slipNo: data.slipNo,
      weightOutKg: data.weightOutKg,
      dispatchIdempotencyKey: data.dispatchIdempotencyKey,
      dispatchPayloadHash: data.dispatchPayloadHash,
      lines: {
        create: data.lines.map((line) => ({
          itemId: line.itemId,
          grade: line.grade,
          lengthMm: line.lengthMm,
          qty: line.qty,
          pieces: line.pieces,
        })),
      },
    },
    include: { lines: orderLinesById },
  });
}

/** Finds a transfer created by a retried dispatch request in this company. */
export function findTransferByDispatchKey(
  db: Db,
  companyId: string,
  dispatchIdempotencyKey: string,
): Promise<TransferWithLines | null> {
  return db.transfer.findFirst({
    where: { companyId, dispatchIdempotencyKey },
    include: { lines: { orderBy: { id: "asc" } } },
  });
}

/** One transfer with its lines, or null (the service turns null into 404). */
export function findTransferById(
  db: Db,
  companyId: string,
  id: number,
): Promise<TransferWithLines | null> {
  return db.transfer.findFirst({
    where: { id, companyId },
    include: { lines: orderLinesById },
  });
}

/** Everything the printed yard transfer note needs: both sites, the loader and each item (section 9). */
export function findTransferForNote(db: Db, companyId: string, id: number) {
  return db.transfer.findFirst({
    where: { id, companyId },
    include: {
      fromSite: true,
      toSite: true,
      loader: { select: { name: true } },
      lines: { include: { item: true }, ...orderLinesById },
    },
  });
}

export interface ListTransfersFilter {
  status?: TransferStatus;
  siteId?: string; // matches the from or the to site
  limit?: number;
}

/** Newest first. Lines are left out; use findTransferById for the detail. */
export function listTransfers(db: Db, companyId: string, filter: ListTransfersFilter = {}) {
  return db.transfer.findMany({
    where: {
      companyId,
      ...(filter.status ? { status: filter.status } : {}),
      ...(filter.siteId
        ? { OR: [{ fromSiteId: filter.siteId }, { toSiteId: filter.siteId }] }
        : {}),
    },
    orderBy: [{ dispatchedAt: "desc" }, { id: "desc" }],
    take: filter.limit ?? DEFAULT_LIST_LIMIT,
  });
}

/** Transfers that are still SHORT_OPEN. Filter their short lines in the service so piece-only shortages are included. */
export function listOpenShortfalls(db: Db, companyId: string, siteId?: string) {
  return db.transfer.findMany({
    where: {
      companyId,
      status: TransferStatus.SHORT_OPEN,
      ...(siteId ? { OR: [{ fromSiteId: siteId }, { toSiteId: siteId }] } : {}),
    },
    include: { lines: orderLinesById },
    orderBy: [{ dispatchedAt: "desc" }, { id: "desc" }],
  });
}

/**
 * Receive step 1: take the transfer out of IN_TRANSIT in a single guarded update.
 * Returns false when it was not IN_TRANSIT (already received, or not this company's),
 * so a transfer can never be received twice, even by two requests at once.
 */
export async function claimForReceive(
  db: Db,
  args: {
    companyId: string;
    id: number;
    status: typeof TransferStatus.SHORT_OPEN | typeof TransferStatus.CLOSED;
    weightInKg?: DecimalInput;
  },
): Promise<boolean> {
  const { count } = await db.transfer.updateMany({
    where: { id: args.id, companyId: args.companyId, status: TransferStatus.IN_TRANSIT },
    data: {
      status: args.status,
      ...(args.weightInKg !== undefined ? { weightInKg: args.weightInKg } : {}),
    },
  });
  return count === 1;
}

/** Receive step 2: what arrived on one line. Returns false if the line is not on this transfer. */
export async function updateLineReceived(
  db: Db,
  args: {
    companyId: string;
    transferId: number;
    lineId: number;
    receivedQty: DecimalInput;
    receivedPieces?: number;
    shortfallQty: DecimalInput; // dispatched minus received, 0 when nothing is short
    shortReason?: string;
  },
): Promise<boolean> {
  const { count } = await db.transferLine.updateMany({
    where: { id: args.lineId, transferId: args.transferId, companyId: args.companyId },
    data: {
      receivedQty: args.receivedQty,
      receivedPieces: args.receivedPieces,
      shortfallQty: args.shortfallQty,
      shortReason: args.shortReason,
    },
  });
  return count === 1;
}

/**
 * Closes a SHORT_OPEN transfer (R20, rule 5) in a single guarded update.
 * Returns false when it was not SHORT_OPEN, so it cannot be closed twice.
 */
export async function claimForClose(
  db: Db,
  args: { companyId: string; id: number; supervisorNote?: string },
): Promise<boolean> {
  const { count } = await db.transfer.updateMany({
    where: { id: args.id, companyId: args.companyId, status: TransferStatus.SHORT_OPEN },
    data: {
      status: TransferStatus.CLOSED,
      ...(args.supervisorNote !== undefined ? { supervisorNote: args.supervisorNote } : {}),
    },
  });
  return count === 1;
}

/* -------------------------------------------------------------------------- */
/* Stock in transit (R19)                                                     */
/* -------------------------------------------------------------------------- */

/** What is on trucks right now for one item, from the ledger balances of the TRANSIT site. */
export async function sumInTransitByItem(db: Db, companyId: string, itemId: string) {
  const rows = await db.stockBalance.groupBy({
    by: ["grade", "lengthMm"],
    where: { companyId, itemId, site: { kind: SiteKind.TRANSIT } },
    _sum: { qty: true, pieces: true },
  });
  return rows
    .map((row) => ({
      grade: row.grade,
      lengthMm: row.lengthMm,
      qty: row._sum.qty ?? new Prisma.Decimal(0),
      pieces: row._sum.pieces ?? 0,
    }))
    .filter((row) => !row.qty.isZero() || row.pieces !== 0);
}

/**
 * The open transfers carrying an item, with only that item's lines, so the screen
 * can say where it is going. Still on the truck: qty while IN_TRANSIT, shortfallQty while SHORT_OPEN.
 */
export function listInTransitForItem(db: Db, companyId: string, itemId: string) {
  return db.transfer.findMany({
    where: {
      companyId,
      status: { in: [TransferStatus.IN_TRANSIT, TransferStatus.SHORT_OPEN] },
      lines: { some: { itemId } },
    },
    include: { lines: { where: { itemId }, ...orderLinesById } },
    orderBy: [{ dispatchedAt: "desc" }, { id: "desc" }],
  });
}

/* -------------------------------------------------------------------------- */
/* Stock requests (R21)                                                       */
/* -------------------------------------------------------------------------- */

/** A store asks a yard for items. fromSite is the yard, toSite is the store. */
export function createStockRequest(
  db: Db,
  data: {
    companyId: string;
    fromSiteId: string;
    toSiteId: string;
    lines: { itemId: string; qty: DecimalInput }[]; // base unit, converted by the service
  },
): Promise<StockRequestWithLines> {
  return db.stockRequest.create({
    data: {
      companyId: data.companyId,
      fromSiteId: data.fromSiteId,
      toSiteId: data.toSiteId,
      status: STOCK_REQUEST_STATUS.OPEN,
      lines: {
        create: data.lines.map((line) => ({ itemId: line.itemId, qty: line.qty })),
      },
    },
    include: { lines: orderLinesById },
  });
}

export function findStockRequest(
  db: Db,
  companyId: string,
  id: number,
): Promise<StockRequestWithLines | null> {
  return db.stockRequest.findFirst({
    where: { id, companyId },
    include: { lines: orderLinesById },
  });
}

export function listStockRequests(
  db: Db,
  companyId: string,
  filter: { status?: StockRequestStatus; siteId?: string; limit?: number } = {},
) {
  return db.stockRequest.findMany({
    where: {
      companyId,
      ...(filter.status ? { status: filter.status } : {}),
      ...(filter.siteId
        ? { OR: [{ fromSiteId: filter.siteId }, { toSiteId: filter.siteId }] }
        : {}),
    },
    include: { lines: orderLinesById },
    orderBy: { id: "desc" },
    take: filter.limit ?? DEFAULT_LIST_LIMIT,
  });
}

/** Moves a request from one status to another only if it is still in `from`. */
export async function updateStockRequestStatus(
  db: Db,
  args: { companyId: string; id: number; from: StockRequestStatus; to: StockRequestStatus },
): Promise<boolean> {
  const { count } = await db.stockRequest.updateMany({
    where: { id: args.id, companyId: args.companyId, status: args.from },
    data: { status: args.to },
  });
  return count === 1;
}