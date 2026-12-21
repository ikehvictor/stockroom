import { createHash } from "node:crypto";
import {
  MovementType,
  Prisma,
  SiteKind,
  StockGrade,
  TransferStatus,
  UserRole,
  type PrismaClient,
  type TransferLine,
} from "../../generated/prisma/client.js";
import { withCompany } from "../../lib/with-company.js";
import { postMovement } from "../ledger/service.js";
import { isBucketBlinded, loadBlindScopes } from "../ledger/count-scope.js";
import {
  InsufficientStockError,
  REASON_CODES,
  type AuthContext,
  type OnStockChanged,
  type PostMovementInput,
  type StockChangedEvent,
} from "../ledger/types.js";

import * as repo from "./repository.js";
import type { Db, StockRequestStatus, TransferWithLines } from "./repository.js";
import type {
  AvailabilityQuery,
  CreateReservationInput,
  ListReservationsQuery,
  DispatchTransferInput
} from "./validator.js";

/* -------------------------------------------------------------------------- */
/* Error and input types (the validator imports these)                        */
/* -------------------------------------------------------------------------- */

type ReasonCode = (typeof REASON_CODES)[number];

export class TransferError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "TransferError";
    this.status = status;
    this.code = code;
  }
}

/** The signed-in user. Fill it from whatever the auth middleware puts on the request. */
export interface Actor {
  id: string;
  companyId: string;
  role: UserRole;
  allowedSiteIds?: readonly string[];
}

export interface DispatchLineInput {
  itemId: string;
  reservationLineId?: number;
  unit: string;
  qty: string | number;
  pieces?: number;
  grade?: StockGrade;
  lengthMm?: number;
  locationId?: string;
}

export interface ReceiveLineInput {
  lineId: number;
  receivedQty: string | number;
  receivedPieces?: number;
  locationId?: string;
  reasonCode?: ReasonCode;
  note?: string;
}

export interface ReceiveTransferInput {
  weightInKg?: string | number;
  lines: ReceiveLineInput[];
}

export interface CloseTransferInput {
  reasonCode?: ReasonCode;
  note?: string;
}

export interface ListTransfersInput {
  status?: TransferStatus;
  siteId?: string;
  limit?: number;
}

export interface InTransitQuery {
  productId: string;
}

export interface ListStockRequestsInput {
  status?: StockRequestStatus;
  siteId?: string;
  limit?: number;
}

export interface CreateStockRequestInput {
  fromSiteId: string;
  toSiteId: string;
  lines: { itemId: string; unit: string; qty: string | number }[];
}

/* -------------------------------------------------------------------------- */
/* The allowed steps, on one sheet                                            */
/* -------------------------------------------------------------------------- */

/**
 * A transfer is created by dispatch (POST /transfers, Annexure A.3), so it starts
 * as IN_TRANSIT. There is no DRAFT.
 *
 *   step      allowed from   can become           when
 *   dispatch  (new)          IN_TRANSIT           stock leaves the source, goes on the truck
 *   receive   IN_TRANSIT     CLOSED               everything arrived, weight within 0.5 per cent
 *                            SHORT_OPEN           a line is short, or the weight differs by more than 0.5 per cent
 *   close     SHORT_OPEN     CLOSED               the shortfall is written off with a reason, weight note added
 *   (nothing leaves CLOSED, nothing goes back to IN_TRANSIT)
 */
export const TRANSFER_STEPS = {
  receive: { from: [TransferStatus.IN_TRANSIT], to: [TransferStatus.SHORT_OPEN, TransferStatus.CLOSED] },
  close: { from: [TransferStatus.SHORT_OPEN], to: [TransferStatus.CLOSED] },
} as const;

type TransferStep = keyof typeof TRANSFER_STEPS;

/** Rejects a step that the sheet above does not allow from the current status. */
export function assertStep(step: TransferStep, current: TransferStatus): void {
  const allowed: readonly TransferStatus[] = TRANSFER_STEPS[step].from;
  if (!allowed.includes(current)) {
    throw new TransferError(
      409,
      "illegal_status_change",
      `A transfer that is ${current} cannot be ${step === "receive" ? "received" : "closed"}`,
    );
  }
}

/* -------------------------------------------------------------------------- */
/* Who may do what                                                            */
/* -------------------------------------------------------------------------- */

const DISPATCH_ROLES: readonly UserRole[] = [
  UserRole.YARD_SUPERVISOR,
  UserRole.SHOWROOM_MANAGER,
  UserRole.ADMINISTRATOR,
];
const RECEIVE_ROLES: readonly UserRole[] = [UserRole.SHOWROOM_MANAGER, UserRole.YARD_SUPERVISOR, UserRole.ADMINISTRATOR];
const CLOSE_ROLES: readonly UserRole[] = [
  UserRole.SHOWROOM_MANAGER,
  UserRole.YARD_SUPERVISOR,
  UserRole.ADMINISTRATOR,
];
const REQUEST_ROLES: readonly UserRole[] = [UserRole.SHOWROOM_MANAGER, UserRole.ADMINISTRATOR];
const FULFIL_ROLES: readonly UserRole[] = [UserRole.YARD_SUPERVISOR, UserRole.ADMINISTRATOR];

const ZERO = new Prisma.Decimal(0);
const MAX_QTY = new Prisma.Decimal("99999999999.999"); // numeric(14,3)
const WEIGHT_TOLERANCE_PERCENT = new Prisma.Decimal("0.5"); // rules 5 and 8

function assertRole(actor: Actor, allowed: readonly UserRole[]): void {
  if (!allowed.includes(actor.role)) {
    throw new TransferError(403, "forbidden_role", "Your role cannot do this");
  }
}

/** R2: a user can act only at their own sites. Pass every site that would count. */
async function assertAtSite(db: Db, actor: Actor, siteIds: string[]): Promise<void> {
  if (actor.role === UserRole.ADMINISTRATOR) return;

  const row = await db.userSite.findFirst({
    where: { companyId: actor.companyId, userId: actor.id, siteId: { in: siteIds } },
    select: { siteId: true },
  });
  if (!row) {
    throw new TransferError(403, "not_at_site", "You can act only at your own sites");
  }
}

/* -------------------------------------------------------------------------- */
/* Quantities and units (rule 1, R27)                                         */
/* -------------------------------------------------------------------------- */

/** Exact decimal, at most 3 places, never rounded (rule 1). */
function parseDecimal(value: string | number, what: string): Prisma.Decimal {
  let decimal: Prisma.Decimal;
  try {
    decimal = new Prisma.Decimal(value);
  } catch {
    throw new TransferError(400, "invalid_quantity", `${what} is not a number`);
  }
  if (!decimal.isFinite()) {
    throw new TransferError(400, "invalid_quantity", `${what} is not a number`);
  }
  if (decimal.decimalPlaces() > 3) {
    throw new TransferError(400, "quantity_precision", `${what} can have at most 3 decimal places`);
  }
  if (decimal.abs().gt(MAX_QTY)) {
    throw new TransferError(400, "quantity_too_large", `${what} is too large`);
  }
  return decimal;
}

type ItemWithUnits = Prisma.ItemGetPayload<{
  include: { units: true; category: { select: { name: true } } };
}>;

/**
 * Converts what the user typed into the item's base unit. A result that would need
 * rounding is refused, so conversion can never create or lose stock (R27).
 */
function toBase(
  item: ItemWithUnits,
  unit: string,
  qty: Prisma.Decimal,
  lengthMm: number | undefined,
): { qty: Prisma.Decimal; pieces?: number } {
  let result: { qty: Prisma.Decimal; pieces?: number };

  if (unit === item.baseUnit) {
    result = { qty };
  } else {
    const itemUnit = item.units.find((u) => u.unitCode === unit);
    if (!itemUnit) {
      throw new TransferError(422, "unit_not_allowed", `${unit} is not a unit of item ${item.code}`);
    }
    if (itemUnit.basePerUnit) {
      result = { qty: qty.mul(itemUnit.basePerUnit) };
    } else if (itemUnit.piecesPerUnit) {
      // A unit defined in pieces (BDL = 10 pieces): weight comes from the standard weight per metre.
      const pieces = qty.mul(itemUnit.piecesPerUnit);
      const length = lengthMm || item.lengthMm;
      if (!pieces.isInteger() || !item.tracksPieces || !item.kgPerM || !length) {
        throw new TransferError(422, "unit_not_convertible", `Cannot convert ${unit} for item ${item.code}; enter it in ${item.baseUnit}`);
      }
      result = { qty: pieces.mul(item.kgPerM).mul(length).div(1000), pieces: pieces.toNumber() };
    } else {
      throw new TransferError(422, "unit_not_convertible", `Cannot convert ${unit} for item ${item.code}; enter it in ${item.baseUnit}`);
    }
  }

  if (result.qty.decimalPlaces() > 3) {
    throw new TransferError(422, "rounding_not_allowed", `That quantity needs rounding; enter it in ${item.baseUnit}`);
  }
  if (!result.qty.gt(0)) {
    throw new TransferError(400, "invalid_quantity", "Quantity must be more than 0");
  }
  return result;
}

/** Rule 5: true when the weight out and weight in differ by more than 0.5 per cent. */
function weightDiffers(weightOut: Prisma.Decimal | null, weightIn: Prisma.Decimal | null): boolean {
  if (!weightOut || !weightIn || weightOut.isZero()) return false;
  const percent = weightOut.minus(weightIn).abs().div(weightOut).mul(100);
  return percent.gt(WEIGHT_TOLERANCE_PERCENT);
}

/* -------------------------------------------------------------------------- */
/* Small lookups                                                              */
/* -------------------------------------------------------------------------- */

async function loadSite(db: Db, companyId: string, siteId: string) {
  const site = await repo.findSite(db, companyId, siteId);
  if (!site) throw new TransferError(404, "site_not_found", "Site not found");
  if (!site.active) throw new TransferError(409, "site_inactive", `Site ${site.code} is not active`);
  return site;
}

async function loadItems(db: Db, companyId: string, itemIds: string[]): Promise<Map<string, ItemWithUnits>> {
  const unique = [...new Set(itemIds)];
  const items = await db.item.findMany({
    where: { companyId, id: { in: unique } },
    include: { units: true, category: { select: { name: true } } },
  });
  if (items.length !== unique.length) {
    const found = new Set(items.map((i) => i.id));
    const missing = unique.find((id) => !found.has(id));
    throw new TransferError(404, "item_not_found", `Item ${missing} not found`);
  }
  return new Map(items.map((i) => [i.id, i]));
}


async function findBlindTransfers(
  tx: Prisma.TransactionClient,
  actor: Actor,
  transfers: readonly Pick<
    TransferWithLines,
    "id" | "fromSiteId" | "toSiteId" | "transitLocationId"
  >[],
): Promise<Set<number>> {
  if (transfers.length === 0) return new Set();

  const scopes = await loadBlindScopes(tx, {
    companyId: actor.companyId,
    userId: actor.id,
  });

  if (scopes.length === 0) return new Set();

  const transitLocationIds = transfers
    .map((transfer) => transfer.transitLocationId)
    .filter((id): id is string => id !== null);

  const [lines, transitLocations] = await Promise.all([
    tx.transferLine.findMany({
      where: {
        companyId: actor.companyId,
        transferId: { in: transfers.map((transfer) => transfer.id) },
      },
      select: {
        transferId: true,
        item: { select: { categoryId: true } },
      },
    }),
    tx.location.findMany({
      where: {
        companyId: actor.companyId,
        id: { in: transitLocationIds },
      },
      select: { id: true, siteId: true },
    }),
  ]);

  const transitSiteByLocation = new Map(
    transitLocations.map((location) => [location.id, location.siteId]),
  );

  const categoriesByTransfer = new Map<number, Set<string>>();

  for (const line of lines) {
    const categories =
      categoriesByTransfer.get(line.transferId) ?? new Set<string>();

    categories.add(line.item.categoryId);
    categoriesByTransfer.set(line.transferId, categories);
  }

  return new Set(
    transfers
      .filter((transfer) =>
        scopes.some((scope) => {
          const transferSites = [
            transfer.fromSiteId,
            transfer.toSiteId,
            transfer.transitLocationId
              ? transitSiteByLocation.get(transfer.transitLocationId)
              : undefined,
          ].filter((id): id is string => id !== null && id !== undefined);

          if (!transferSites.includes(scope.siteId)) return false;

          if (scope.locationId !== null || scope.categoryId === null) {
            return true;
          }

          return (
            categoriesByTransfer.get(transfer.id)?.has(scope.categoryId) ??
            false
          );
        }),
      )
      .map((transfer) => transfer.id),
  );
}


function requiresYard(item: ItemWithUnits): boolean {
  const category = item.category.name.trim().toUpperCase();
  const name = item.name.toUpperCase();
  return category === "STEEL" || category === "CEMENT" || /\bTMT\b|\bCEMENT\b/.test(name);
}

async function resolveLocation(
  db: Db,
  companyId: string,
  siteId: string,
  locationId: string | undefined,
): Promise<string> {
  const location = locationId
    ? await repo.findLocation(db, companyId, siteId, locationId)
    : await repo.findDefaultLocation(db, companyId, siteId);
  if (!location) {
    throw new TransferError(
      404,
      "location_not_found",
      locationId ? "Location not found at this site" : "This site has no MAIN location",
    );
  }
  return location.id;
}

function stableSerialize(value: unknown): string {
  if (value === undefined) return "undefined";
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function dispatchPayloadHash(input: DispatchTransferInput): string {
  return createHash("sha256").update(stableSerialize(input)).digest("hex");
}

function isUniqueConstraintError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "P2002";
}

/** Posts a movement, and turns the ledger's "not enough stock" into the API's 409 (R11). */
type LedgerLine = PostMovementInput["lines"][number];

async function post(db: Db, actor: Actor, input: PostMovementInput): Promise<StockChangedEvent[]> {
  try {
    const result = await postMovement(db, {
      companyId: actor.companyId,
      userId: actor.id,
      role: actor.role,
      allowedSiteIds: actor.allowedSiteIds,
    } satisfies AuthContext, input);
    // Each step is posted once, after its own guard; a replay would mean no stock moved.
    if (result.replayed) {
      throw new TransferError(409, "already_posted", "The stock for this step was already recorded");
    }
    return result.changedEvents;
  } catch (error) {
    if (error instanceof InsufficientStockError) {
      throw new TransferError(
        409,
        "insufficient_stock",
        String(error instanceof Error ? error.message : error),
      );
    }
    throw error;
  }
}

async function withStockChanges<T>(
  db: PrismaClient,
  actor: Actor,
  onStockChanged: OnStockChanged | undefined,
  operation: (tx: Db) => Promise<{ value: T; changedEvents: StockChangedEvent[] }>,
): Promise<T> {
  const result = await withCompany(db, actor.companyId, operation);
  if (result.changedEvents.length > 0 && onStockChanged) {
    await Promise.resolve()
      .then(() => onStockChanged(result.changedEvents))
      .catch((error: unknown) => {
        console.error("[transfers] failed to publish stock.changed", error);
      });
  }
  return result.value;
}

const notFound = () => new TransferError(404, "transfer_not_found", "Transfer not found");

/* -------------------------------------------------------------------------- */
/* What the API returns, with stock in transit shown (R19)                    */
/* -------------------------------------------------------------------------- */

export type TransferLineView = TransferLine & {
  /** Quantity of this line still on the truck. */
  inTransitQty: Prisma.Decimal;
  /** Pieces of this line still on the truck, null when the item does not track pieces. */
  inTransitPieces: number | null;
};
export type TransferView = Omit<
  TransferWithLines,
  "lines" | "dispatchIdempotencyKey" | "dispatchPayloadHash"
> & { lines: TransferLineView[] };

/** Still on the truck: all of it while IN_TRANSIT, only the shortfall while SHORT_OPEN, nothing once CLOSED. */
function onTruck(status: TransferStatus, line: TransferLine): { qty: Prisma.Decimal; pieces: number | null } {
  if (status === TransferStatus.IN_TRANSIT) {
    return { qty: line.qty, pieces: line.pieces };
  }
  if (status === TransferStatus.SHORT_OPEN) {
    return {
      qty: line.shortfallQty ?? ZERO,
      pieces: line.pieces === null ? null : line.pieces - (line.receivedPieces ?? 0),
    };
  }
  return { qty: ZERO, pieces: line.pieces === null ? null : 0 };
}

export function toTransferView(transfer: TransferWithLines): TransferView {
  const {
    dispatchIdempotencyKey: _dispatchIdempotencyKey,
    dispatchPayloadHash: _dispatchPayloadHash,
    lines,
    ...publicTransfer
  } = transfer;
  void _dispatchIdempotencyKey;
  void _dispatchPayloadHash;
  return {
    ...publicTransfer,
    lines: lines.map((line) => {
      const truck = onTruck(transfer.status, line);
      return { ...line, inTransitQty: truck.qty, inTransitPieces: truck.pieces };
    }),
  };
}

/* -------------------------------------------------------------------------- */
/* Dispatch (R18, R19)                                                        */
/* -------------------------------------------------------------------------- */

interface PreparedLine {
  itemId: string;
  reservationLineId?: number;
  grade: StockGrade;
  lengthMm?: number;
  qty: Prisma.Decimal;
  pieces?: number;
  fromLocationId: string;
}

export async function dispatchTransfer(
  db: PrismaClient,
  actor: Actor,
  input: DispatchTransferInput,
  onStockChanged?: OnStockChanged,
  idempotencyKey?: string,
): Promise<TransferView> {
  assertRole(actor, DISPATCH_ROLES);

  const payloadHash = idempotencyKey ? dispatchPayloadHash(input) : undefined;
  try {
    return await withStockChanges(db, actor, onStockChanged, async (tx) => {
    if (idempotencyKey) {
      const previous = await repo.findTransferByDispatchKey(tx, actor.companyId, idempotencyKey);
      if (previous) {
        await assertAtSite(tx, actor, [previous.fromSiteId]);
        if (previous.dispatchPayloadHash !== payloadHash) {
          throw new TransferError(
            409,
            "idempotency_key_reused",
            "This Idempotency-Key was already used for a different dispatch",
          );
        }
        return { value: toTransferView(previous), changedEvents: [] };
      }
    }

    const from = await loadSite(tx, actor.companyId, input.fromSiteId);
    const to = await loadSite(tx, actor.companyId, input.toSiteId);
    await assertAtSite(tx, actor, [from.id]);
    
let reservation: Awaited<
  ReturnType<typeof repo.findReservation>
> = null;

if (input.reservationId !== undefined) {
  reservation = await repo.findReservation(
    tx,
    actor.companyId,
    input.reservationId,
  );

  if (!reservation) {
    throw new TransferError(
      409,
      "reservation_not_found",
      "Reservation does not exist, is expired, or is no longer active",
    );
  }

  if (reservation.fromSiteId !== from.id) {
    throw new TransferError(
      422,
      "reservation_site_mismatch",
      "Reservation does not belong to the dispatch source yard",
    );
  }
}

    if (from.kind === SiteKind.TRANSIT || to.kind === SiteKind.TRANSIT) {
      throw new TransferError(422, "invalid_site_kind", "A transfer cannot start or end at the transit site");
    }
    const transitSite = await repo.findTransitSite(tx, actor.companyId);
    if (!transitSite) {
      throw new TransferError(409, "transit_site_missing", "This company has no active TRANSIT site");
    }

    const items = await loadItems(tx, actor.companyId, input.lines.map((l) => l.itemId));
    if (from.kind !== SiteKind.YARD && [...items.values()].some(requiresYard)) {
      throw new TransferError(
        422,
        "yard_required",
        "Steel and cement must be dispatched from a yard",
      );
    }
    const locationCache = new Map<string, string>();
    const prepared: PreparedLine[] = [];

    for (const [index, line] of input.lines.entries()) {
      const where = `lines.${index}`;
      const item = items.get(line.itemId)!;
      const converted = toBase(item, line.unit, parseDecimal(line.qty, `${where}.qty`), line.lengthMm);

      const pieces = line.pieces ?? converted.pieces;
      if (line.pieces !== undefined && converted.pieces !== undefined && line.pieces !== converted.pieces) {
        throw new TransferError(422, "pieces_mismatch", `${where}: pieces do not match the unit entered`);
      }
      if (item.tracksPieces && pieces === undefined) {
        throw new TransferError(400, "pieces_required", `${where}: ${item.code} needs a piece count (R28)`);
      }
      if (!item.tracksPieces && pieces !== undefined) {
        throw new TransferError(422, "pieces_not_tracked", `${where}: ${item.code} does not track pieces`);
      }

      const cacheKey = line.locationId ?? "";
      let fromLocationId = locationCache.get(cacheKey);
      if (!fromLocationId) {
        fromLocationId = await resolveLocation(tx, actor.companyId, from.id, line.locationId);
        locationCache.set(cacheKey, fromLocationId);
      }
      
if (reservation) {
  if (line.reservationLineId === undefined) {
    throw new TransferError(
      422,
      "reservation_line_required",
      "Every dispatch line must reference a reservation line",
    );
  }

  const reservationLine = await repo.findReservationLine(
    tx,
    actor.companyId,
    reservation.id,
    line.reservationLineId,
  );

  if (!reservationLine) {
    throw new TransferError(
      409,
      "reservation_line_not_found",
      "Reservation line does not belong to the specified reservation",
    );
  }

  if (
    reservationLine.itemId !== line.itemId ||
    reservationLine.fromLocationId !== fromLocationId ||
    reservationLine.grade !== (line.grade ?? StockGrade.GOOD) ||
    (reservationLine.lengthMm ?? 0) !== (line.lengthMm ?? 0)
  ) {
    throw new TransferError(
      422,
      "reservation_line_mismatch",
      "Dispatch line does not match its reservation line",
    );
  }

  await repo.consumeReservedQty(
    tx,
    actor.companyId,
    reservationLine.id,
    converted.qty,
  );
}
      prepared.push({
        itemId: line.itemId,
        reservationLineId: line.reservationLineId,
        grade: line.grade ?? "GOOD",
        lengthMm: line.lengthMm,
        qty: converted.qty,
        pieces,
        fromLocationId,
      });
    }

    const { id, number } = await repo.reserveTransferNumber(tx);
    const transitLocation = await repo.createTransitLocation(tx, {
      companyId: actor.companyId,
      transitSiteId: transitSite.id,
      code: number,
    });

    const created = await repo.createTransfer(tx, {
      id,
      number,
      companyId: actor.companyId,
      fromSiteId: from.id,
      toSiteId: to.id,
      transitLocationId: transitLocation.id,
      loadedBy: actor.id,
      truckNo: input.truckNo,
      driver: input.driver,
      slipNo: input.slipNo,
      weightOutKg: input.weightOutKg === undefined ? undefined : parseDecimal(input.weightOutKg, "weightOutKg"),
      dispatchIdempotencyKey: idempotencyKey,
      dispatchPayloadHash: payloadHash,
      lines: prepared.map((p) => ({
        itemId: p.itemId,
        grade: p.grade,
        lengthMm: p.lengthMm,
        qty: p.qty,
        pieces: p.pieces,
        fromLocationId: p.fromLocationId,
        reservationLineId: p.reservationLineId,
      })),
    });

    // One movement: the stock leaves the source and is on the truck in the same step.
    const ledgerLines: LedgerLine[] = prepared.flatMap((p) => [
      {
        itemId: p.itemId,
        siteId: from.id,
        locationId: p.fromLocationId,
        grade: p.grade,
        lengthMm: p.lengthMm ?? 0,
        qty: p.qty.neg().toString(),
        pieces: p.pieces === undefined ? undefined : 0 - p.pieces,
      },
      {
        itemId: p.itemId,
        siteId: transitSite.id,
        locationId: transitLocation.id,
        grade: p.grade,
        lengthMm: p.lengthMm ?? 0,
        qty: p.qty.toString(),
        pieces: p.pieces,
      },
    ]);
    const changedEvents = await post(tx, actor, {
      type: MovementType.TRANSFER_OUT,
      reference: number,
      idempotencyKey: `transfer:${id}:dispatch`,
      lines: ledgerLines,
    });

    return { value: toTransferView(created), changedEvents };
    });
  } catch (error) {
    if (!idempotencyKey || !isUniqueConstraintError(error)) throw error;
    const previous = await withCompany(db, actor.companyId, async (tx) => {
      const transfer = await repo.findTransferByDispatchKey(tx, actor.companyId, idempotencyKey);
      if (transfer) await assertAtSite(tx, actor, [transfer.fromSiteId]);
      return transfer;
    });
    if (!previous) throw error;
    if (previous.dispatchPayloadHash !== payloadHash) {
      throw new TransferError(
        409,
        "idempotency_key_reused",
        "This Idempotency-Key was already used for a different dispatch",
      );
    }
    return toTransferView(previous);
  }
}

/* -------------------------------------------------------------------------- */
/* Receive (R18, R20, R30, rule 5)                                            */
/* -------------------------------------------------------------------------- */

export async function receiveTransfer(
  db: PrismaClient,
  actor: Actor,
  transferId: number,
  input: ReceiveTransferInput,
  onStockChanged?: OnStockChanged,
): Promise<TransferView> {
  assertRole(actor, RECEIVE_ROLES);

  return withStockChanges(db, actor, onStockChanged, async (tx: Db) => {
    // A transfer that was never dispatched does not exist, so it is simply not found.
    
const transfer = await repo.findTransferById(
  tx,
  actor.companyId,
  transferId,
);

if (!transfer) throw notFound();

if (!transfer.toSiteId) {
  throw new TransferError(
    409,
    "invalid_transfer_destination",
    "This transfer has no destination site and cannot be received.",
  );
}

if (!transfer.transitLocationId) {
  throw new TransferError(
    409,
    "invalid_transit_location",
    "This transfer has no transit location and cannot be received.",
  );
}

const destinationSiteId = transfer.toSiteId;
const transitLocationId = transfer.transitLocationId;

await assertAtSite(tx, actor, [destinationSiteId]);
assertStep("receive", transfer.status);


    // Every line of the transfer must be answered, exactly once.
    const answers = new Map(input.lines.map((l) => [l.lineId, l]));
    for (const lineId of answers.keys()) {
      if (!transfer.lines.some((l) => l.id === lineId)) {
        throw new TransferError(400, "unknown_line", `Line ${lineId} is not on this transfer`);
      }
    }

    const transitSite = await repo.findTransitSite(tx, actor.companyId);
    if (!transitSite) {
      throw new TransferError(409, "transit_site_missing", "This company has no active TRANSIT site");
    }

    const locationCache = new Map<string, string>();
    const results: {
      line: TransferWithLines["lines"][number];
      receivedQty: Prisma.Decimal;
      receivedPieces?: number;
      shortfallQty: Prisma.Decimal;
      shortReason?: string;
      toLocationId: string;
    }[] = [];
    let anyShort = false;

    for (const line of transfer.lines) {
      const answer = answers.get(line.id);
      if (!answer) {
        throw new TransferError(400, "line_missing", `Line ${line.id} must be received too`);
      }
      const where = `lines.${line.id}`;

      const receivedQty = parseDecimal(answer.receivedQty, `${where}.receivedQty`);
      if (receivedQty.isNegative()) {
        throw new TransferError(400, "invalid_quantity", `${where}.receivedQty cannot be negative`);
      }
      if (receivedQty.gt(line.qty)) {
        throw new TransferError(422, "received_exceeds_dispatched", `${where}: more arrived than was dispatched`);
      }
      const qtyShort = line.qty.minus(receivedQty);

      let receivedPieces: number | undefined;
      let piecesShort = 0;
      if (line.pieces !== null) {
        receivedPieces = answer.receivedPieces ?? (qtyShort.isZero() ? line.pieces : undefined);
        if (receivedPieces === undefined) {
          throw new TransferError(400, "pieces_required", `${where}: say how many pieces arrived (R28)`);
        }
        if (receivedPieces > line.pieces) {
          throw new TransferError(422, "received_exceeds_dispatched", `${where}: more pieces arrived than were dispatched`);
        }
        piecesShort = line.pieces - receivedPieces;
      } else if (answer.receivedPieces !== undefined) {
        throw new TransferError(422, "pieces_not_tracked", `${where}: this item does not track pieces`);
      }

      const isShort = qtyShort.gt(0) || piecesShort > 0;
      if (isShort && !answer.reasonCode) {
        throw new TransferError(422, "reason_required", `${where}: a shortfall needs a reason (R20)`);
      }
      anyShort = anyShort || isShort;

      const cacheKey = answer.locationId ?? "";
      let toLocationId = locationCache.get(cacheKey);
      if (!toLocationId) {
        toLocationId = await resolveLocation(
  tx,
  actor.companyId,
  destinationSiteId,
  answer.locationId,
);
      }

      results.push({
        line,
        receivedQty,
        receivedPieces,
        shortfallQty: qtyShort,
        shortReason: isShort ? `${answer.reasonCode}${answer.note ? `: ${answer.note}` : ""}` : undefined,
        toLocationId,
      });
    }

    const weightIn = input.weightInKg === undefined ? null : parseDecimal(input.weightInKg, "weightInKg");
    if (weightIn !== null && !weightIn.gt(0)) {
      throw new TransferError(400, "invalid_quantity", "weightInKg must be more than 0");
    }
    const weightFlag = weightDiffers(transfer.weightOutKg, weightIn);
    const newStatus = anyShort || weightFlag ? TransferStatus.SHORT_OPEN : TransferStatus.CLOSED;

    // One guarded update: of two simultaneous receives, only one gets past this line (acceptance 6).
    const claimed = await repo.claimForReceive(tx, {
      companyId: actor.companyId,
      id: transfer.id,
      status: newStatus,
      weightInKg: weightIn ?? undefined,
    });
    if (!claimed) {
      throw new TransferError(409, "illegal_status_change", "This transfer was already received");
    }

    for (const r of results) {
      await repo.updateLineReceived(tx, {
        companyId: actor.companyId,
        transferId: transfer.id,
        lineId: r.line.id,
        receivedQty: r.receivedQty,
        receivedPieces: r.receivedPieces,
        shortfallQty: r.shortfallQty,
        shortReason: r.shortReason,
      });
    }

    // One movement: what arrived leaves the truck and lands at the destination. The shortfall stays on the truck.
    const ledgerLines: LedgerLine[] = results
      .filter((r) => r.receivedQty.gt(0) || (r.receivedPieces ?? 0) > 0)
      .flatMap((r) => [
      {
  itemId: r.line.itemId,
  siteId: transitSite.id,
  locationId: transitLocationId,
  grade: r.line.grade,
  lengthMm: r.line.lengthMm ?? 0,
  qty: r.receivedQty.neg().toString(),
  pieces: r.receivedPieces === undefined
    ? undefined
    : 0 - r.receivedPieces,
},
{
  itemId: r.line.itemId,
  siteId: destinationSiteId,
  locationId: r.toLocationId,
  grade: r.line.grade,
  lengthMm: r.line.lengthMm ?? 0,
  qty: r.receivedQty.toString(),
  pieces: r.receivedPieces,
},
      ]);
    const changedEvents = ledgerLines.length > 0
      ? await post(tx, actor, {
        type: MovementType.TRANSFER_IN,
        reference: transfer.number,
        idempotencyKey: `transfer:${transfer.id}:receive`,
        lines: ledgerLines,
      })
      : [];

    const updated = await repo.findTransferById(tx, actor.companyId, transfer.id);
    return { value: toTransferView(updated!), changedEvents };
  });
}

/* -------------------------------------------------------------------------- */
/* Close a short transfer (R20, rule 5)                                       */
/* -------------------------------------------------------------------------- */


export async function closeTransfer(
  db: PrismaClient,
  actor: Actor,
  transferId: number,
  input: CloseTransferInput,
  onStockChanged?: OnStockChanged,
): Promise<TransferView> {
  assertRole(actor, CLOSE_ROLES);

  return withStockChanges(db, actor, onStockChanged, async (tx) => {
    const transfer = await repo.findTransferById(
      tx,
      actor.companyId,
      transferId,
    );

    if (!transfer) throw notFound();

    if (!transfer.toSiteId) {
      throw new TransferError(
        409,
        "invalid_transfer_destination",
        "This transfer has no destination site and cannot be closed.",
      );
    }

    if (!transfer.transitLocationId) {
      throw new TransferError(
        409,
        "invalid_transit_location",
        "This transfer has no transit location and cannot be closed.",
      );
    }

    const transitLocationId = transfer.transitLocationId;

    await assertAtSite(tx, actor, [
      transfer.fromSiteId,
      transfer.toSiteId,
    ]);

    assertStep("close", transfer.status);

    const missing = transfer.lines
      .map((line: TransferLine) => ({
        line,
        qty: line.shortfallQty ?? ZERO,
        pieces:
          line.pieces === null
            ? 0
            : line.pieces - (line.receivedPieces ?? 0),
      }))
      .filter(
        (m: { qty: typeof ZERO; pieces: number }) =>
          m.qty.gt(0) || m.pieces > 0,
      );

    if (missing.length > 0 && !input.reasonCode) {
      throw new TransferError(
        422,
        "reason_required",
        "Say why the missing quantity is written off",
      );
    }

    if (
      weightDiffers(transfer.weightOutKg, transfer.weightInKg) &&
      !input.note
    ) {
      throw new TransferError(
        422,
        "supervisor_note_required",
        "A weight difference above 0.5 per cent needs a note from the yard supervisor (rule 5)",
      );
    }

    const closed = await repo.claimForClose(tx, {
      companyId: actor.companyId,
      id: transfer.id,
      supervisorNote: input.note,
    });

    if (!closed) {
      throw new TransferError(
        409,
        "illegal_status_change",
        "This transfer was already closed",
      );
    }

    let changedEvents: StockChangedEvent[] = [];

    if (missing.length > 0) {
      const transitSite = await repo.findTransitSite(
        tx,
        actor.companyId,
      );

      if (!transitSite) {
        throw new TransferError(
          409,
          "transit_site_missing",
          "This company has no active TRANSIT site",
        );
      }

      changedEvents = await post(tx, actor, {
        type: MovementType.TRANSFER_SHORT,
        reference: transfer.number,
        idempotencyKey: `transfer:${transfer.id}:close`,
        reasonCode: input.reasonCode,
        note: input.note,
        lines: missing.map((m) => ({
          itemId: m.line.itemId,
          siteId: transitSite.id,
          locationId: transitLocationId,
          grade: m.line.grade,
          lengthMm: m.line.lengthMm ?? 0,
          qty: m.qty.neg().toString(),
          pieces:
            m.line.pieces === null
              ? undefined
              : 0 - m.pieces,
        })),
      });
    }

    const updated = await repo.findTransferById(
      tx,
      actor.companyId,
      transfer.id,
    );

    if (!updated) throw notFound();

    return {
      value: toTransferView(updated),
      changedEvents,
    };
  });
}


/* -------------------------------------------------------------------------- */
/* Reading transfers, while preserving blind count scopes (R2, R24)           */
/* -------------------------------------------------------------------------- */

export async function getTransfer(db: PrismaClient, actor: Actor, transferId: number): Promise<TransferView> {
  const transfer = await withCompany(db, actor.companyId, async (tx) => {
    const row = await repo.findTransferById(tx, actor.companyId, transferId);
    if (!row) return null;
    const hiddenIds = await findBlindTransfers(tx, actor, [row]);
    return hiddenIds.has(row.id) ? null : row;
  });
  if (!transfer) throw notFound();
  return toTransferView(transfer);
}

export function listTransfers(db: PrismaClient, actor: Actor, input: ListTransfersInput) {
  return withCompany(db, actor.companyId, async (tx) => {
    const transfers = await repo.listTransfers(tx, actor.companyId, input);
    const hiddenIds = await findBlindTransfers(tx, actor, transfers);
    return transfers.filter((transfer) => !hiddenIds.has(transfer.id)).map((transfer) => {
      const {
        dispatchIdempotencyKey: _dispatchIdempotencyKey,
        dispatchPayloadHash: _dispatchPayloadHash,
        ...publicTransfer
      } = transfer;
      void _dispatchIdempotencyKey;
      void _dispatchPayloadHash;
      return publicTransfer;
    });
  });
}

/** Transfers still SHORT_OPEN, with lines short in quantity or pieces (R20). */
export async function listOpenShortfalls(db: PrismaClient, actor: Actor, siteId?: string): Promise<TransferView[]> {
  return withCompany(db, actor.companyId, async (tx) => {
    const rows = await repo.listOpenShortfalls(tx, actor.companyId, siteId);
    const hiddenIds = await findBlindTransfers(tx, actor, rows);
    return rows
      .filter((row) => !hiddenIds.has(row.id))
      .map((row) => ({
        ...row,
        lines: row.lines.filter((line) => {
          const piecesShort =
            line.pieces !== null && line.pieces > (line.receivedPieces ?? 0);
          return (line.shortfallQty ?? ZERO).gt(0) || piecesShort;
        }),
      }))
      .map(toTransferView);
  });
}

/** The data for the printed yard transfer note (section 9). Printing itself is the screen's job. */
export async function getTransferNote(db: PrismaClient, actor: Actor, transferId: number) {
  const t = await withCompany(db, actor.companyId, async (tx) => {
    const row = await repo.findTransferForNote(tx, actor.companyId, transferId);
    if (!row) return null;
    const hiddenIds = await findBlindTransfers(tx, actor, [row]);
    return hiddenIds.has(row.id) ? null : row;
  });
  if (!t) throw notFound();
  return {
    number: t.number,
    date: t.dispatchedAt,
    status: t.status,
    from: { code: t.fromSite.code, name: t.fromSite.name },
    to: t.toSite
  ? { code: t.toSite.code, name: t.toSite.name }
  : null,
    truckNo: t.truckNo,
    driver: t.driver,
    weighbridgeSlipNo: t.slipNo,
    weightOutKg: t.weightOutKg,
    loadedBy: t.loader?.name ?? null,
    lines: t.lines.map((l: {
      item: { code: string; name: string; baseUnit: string };
      qty: Prisma.Decimal;
      pieces: number | null;
      grade: StockGrade;
      lengthMm: number | null;
    }) => ({
      itemCode: l.item.code,
      itemName: l.item.name,
      unit: l.item.baseUnit,
      qty: l.qty,
      pieces: l.pieces,
      grade: l.grade,
      lengthMm: l.lengthMm,
    })),
    receiverSignature: null, // the printed note leaves a space for it
  };
}

/* -------------------------------------------------------------------------- */
/* Stock in transit (R19)                                                     */
/* -------------------------------------------------------------------------- */

function summarizeInTransit(
  transfers: readonly TransferWithLines[],
  hideNonGood: boolean,
): { grade: StockGrade; lengthMm: number; qty: Prisma.Decimal; pieces: number }[] {
  const totals = new Map<string, { grade: StockGrade; lengthMm: number; qty: Prisma.Decimal; pieces: number }>();
  for (const transfer of transfers) {
    for (const line of transfer.lines) {
      if (hideNonGood && line.grade !== StockGrade.GOOD) continue;
      const truck = onTruck(transfer.status, line);
      if (truck.qty.isZero() && (truck.pieces ?? 0) === 0) continue;
      const lengthMm = line.lengthMm ?? 0;
      const key = `${line.grade}|${lengthMm}`;
      const total = totals.get(key) ?? {
        grade: line.grade,
        lengthMm,
        qty: ZERO,
        pieces: 0,
      };
      total.qty = total.qty.plus(truck.qty);
      total.pieces += truck.pieces ?? 0;
      totals.set(key, total);
    }
  }
  return [...totals.values()];
}

/** What is on trucks for one item right now, and which transfers carry it. */
export async function getInTransitStock(db: PrismaClient, actor: Actor, query: InTransitQuery) {
  return withCompany(db, actor.companyId, async (tx) => {
    const item = await tx.item.findFirst({ where: { id: query.productId, companyId: actor.companyId } });
    if (!item) throw new TransferError(404, "item_not_found", "Item not found");

    const [allTotals, allTransfers] = await Promise.all([
      repo.sumInTransitByItem(tx, actor.companyId, item.id),
      repo.listInTransitForItem(tx, actor.companyId, item.id),
    ]);
    const hiddenIds = await findBlindTransfers(tx, actor, allTransfers);
    const visibleTransfers = allTransfers.filter((transfer) => !hiddenIds.has(transfer.id));
    const hideNonGood = actor.role === UserRole.SHOWROOM_MANAGER || actor.role === UserRole.SHOWROOM_STAFF;
    const totals = hiddenIds.size > 0
      ? summarizeInTransit(visibleTransfers, hideNonGood)
      : hideNonGood
        ? allTotals.filter((row) => row.grade === StockGrade.GOOD)
        : allTotals;
    const transfers = visibleTransfers
      .map((transfer: TransferWithLines) => ({
        id: transfer.id,
        number: transfer.number,
        status: transfer.status,
        fromSiteId: transfer.fromSiteId,
        toSiteId: transfer.toSiteId,
        dispatchedAt: transfer.dispatchedAt,
        lines: transfer.lines
          .filter((line: TransferLine) => !hideNonGood || line.grade === StockGrade.GOOD)
          .map((line: TransferLine) => {
            const truck = onTruck(transfer.status, line);
            return {
              lineId: line.id,
              grade: line.grade,
              lengthMm: line.lengthMm ?? 0,
              inTransitQty: truck.qty,
              inTransitPieces: truck.pieces,
            };
          }),
      }))
      .filter((transfer) => !hideNonGood || transfer.lines.length > 0);

    return {
      productId: item.id,
      unit: item.baseUnit,
      totalQty: totals.reduce(
        (sum: Prisma.Decimal, row: { qty: Prisma.Decimal }) => sum.plus(row.qty),
        ZERO,
      ),
      totals,
      transfers,
    };
  });
}

/* -------------------------------------------------------------------------- */
/* Stock requests (R21)                                                       */
/* -------------------------------------------------------------------------- */

export async function createStockRequest(db: PrismaClient, actor: Actor, input: CreateStockRequestInput) {
  assertRole(actor, REQUEST_ROLES);

  return withCompany(db, actor.companyId, async (tx) => {
    const yard = await loadSite(tx, actor.companyId, input.fromSiteId);
    const store = await loadSite(tx, actor.companyId, input.toSiteId);
    if (yard.kind !== SiteKind.YARD || store.kind !== SiteKind.SHOWROOM) {
      throw new TransferError(422, "invalid_site_kind", "A request goes from a showroom to a yard");
    }
    await assertAtSite(tx, actor, [store.id]);

    const items = await loadItems(tx, actor.companyId, input.lines.map((l) => l.itemId));
    const lines = input.lines.map((line, index) => {
      const item = items.get(line.itemId)!;
      const converted = toBase(item, line.unit, parseDecimal(line.qty, `lines.${index}.qty`), undefined);
      return { itemId: line.itemId, qty: converted.qty };
    });

    return repo.createStockRequest(tx, {
      companyId: actor.companyId,
      fromSiteId: yard.id,
      toSiteId: store.id,
      lines,
    });
  });
}

export function listStockRequests(db: PrismaClient, actor: Actor, input: ListStockRequestsInput) {
  return withCompany(db, actor.companyId, (tx) => repo.listStockRequests(tx, actor.companyId, input));
}

/** The yard marks a request as supplied once it has dispatched the transfer for it. */
export async function fulfilStockRequest(db: PrismaClient, actor: Actor, requestId: number) {
  assertRole(actor, FULFIL_ROLES);

  return withCompany(db, actor.companyId, async (tx: Prisma.TransactionClient) => {
    const request = await repo.findStockRequest(tx, actor.companyId, requestId);
    if (!request) throw new TransferError(404, "stock_request_not_found", "Stock request not found");
    await assertAtSite(tx, actor, [request.fromSiteId]);

    const moved = await repo.updateStockRequestStatus(tx, {
      companyId: actor.companyId,
      id: request.id,
      from: "OPEN",
      to: "FULFILLED",
    });
    if (!moved) {
      throw new TransferError(409, "illegal_status_change", `A request that is ${request.status} cannot be fulfilled`);
    }
    return repo.findStockRequest(tx, actor.companyId, request.id);
  });
}
/* ========================================================================== */
/* Reservation functions (part of the transfers module)                        */
/*                                                                            */
/* PASTE into transfers/service.ts. Merge the imports below into the ones      */
/* already at the top of that file. ADAPT three things to what service.ts      */
/* already does: the Actor type, how it opens a transaction (withCompany or    */
/* prisma.$transaction), and the name it uses for the repository import.       */
/* ========================================================================== */


export const RESERVATION_DAYS = 15;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Who may reserve or release yard stock for a project (the yard and administrators). */
const RESERVE_ROLES: readonly UserRole[] = [UserRole.ADMINISTRATOR, UserRole.YARD_SUPERVISOR];

function assertCanReserve(actor: Actor) {
  if (!RESERVE_ROLES.includes(actor.role)) {
    throw new TransferError(403, "forbidden_role", "Your role cannot create or release reservations");
  }
}

/** Adds a derived active flag. Expiry is represented by a timestamp. */
function toView<T extends { status: string; reservationExpiresAt: Date | null }>(
  t: T,
  now: Date,
) {
  return {
    ...t,
    active:
      t.status === "RESERVED" &&
      t.reservationExpiresAt !== null &&
      t.reservationExpiresAt > now,
  };
}

/* -------------------------------------------------------------------------- */
/* Create reservation: hold yard stock for a project for 15 days              */
/* -------------------------------------------------------------------------- */

export async function createReservation(
  prisma: PrismaClient,
  actor: Actor,
  input: CreateReservationInput,
) {
  assertCanReserve(actor);

  const now = new Date();
  const expiresAt = new Date(now.getTime() + RESERVATION_DAYS * DAY_MS);

  return withCompany(prisma, actor.companyId, async (tx) => {
    const yard = await loadSite(tx, actor.companyId, input.fromSiteId);

 if (yard.kind !== SiteKind.YARD) {
      throw new repo.StockError(
        "NOT_A_YARD",
        422,
        "Reservations can only hold stock at a yard.",
      );
    }


    await assertAtSite(tx, actor, [yard.id]);

    const lines = [];

    for (const l of input.lines) {
      const location = await repo.findLocation(
        tx,
        actor.companyId,
        yard.id,
        l.fromLocationId,
      );

      if (!location) {
        throw new repo.StockError(
          "LOCATION_NOT_FOUND",
          422,
          "The selected stock location does not belong to this yard.",
        );
      }

      lines.push({
        ...l,
        fromLocationId: location.id,
        qty: new Prisma.Decimal(l.qty),
        lengthMm: l.lengthMm ?? 0,
      });
    }

    // The availability error shows the system figure, so someone counting this stock can't reserve it.
    const scopes = await loadBlindScopes(tx, { companyId: actor.companyId, userId: actor.id });
    if (scopes.length > 0) {
      const cats = await tx.item.findMany({
        where: { companyId: actor.companyId, id: { in: lines.map((l) => l.itemId) } },
        select: { id: true, categoryId: true },
      });
      const catOf = new Map(cats.map((c) => [c.id, c.categoryId]));
      if (
        lines.some((l) =>
          isBucketBlinded(scopes, { siteId: yard.id, locationId: l.fromLocationId, categoryId: catOf.get(l.itemId) ?? "" }),
        )
      ) {
        throw new TransferError(403, "own_count_in_progress", "You are counting this stock, so you can't reserve it until your count is decided");
      }
    }

    await repo.assertAvailable(
      tx,
      lines.map((l) => ({
        key: {
          companyId: actor.companyId,
          itemId: l.itemId,
          grade: l.grade,
          lengthMm: l.lengthMm,
          siteId: yard.id,
          locationId: l.fromLocationId,
        },
        qty: l.qty,
      })),
      { now },
    );

    const created = await repo.insertReservation(tx, {
      companyId: actor.companyId,
      fromSiteId: yard.id,
      projectId: input.projectId,
      expiresAt,
      reservedBy: actor.id,
      lines,
    });

    return toView(created, now);
  });
}

/* -------------------------------------------------------------------------- */
/* Release reservation early                                                  */
/* -------------------------------------------------------------------------- */

export async function releaseReservation(
  prisma: PrismaClient,
  actor: Actor,
  id: number,
) {
  assertCanReserve(actor);

  const now = new Date();

  return withCompany(prisma, actor.companyId, async (tx) => {
    const existing = await repo.findReservationById(tx, actor.companyId, id);

    if (!existing) {
      throw new repo.StockError(
        "RESERVATION_NOT_FOUND",
        404,
        "Reservation not found.",
      );
    }
    await assertAtSite(tx, actor, [existing.fromSiteId]);

    const released = await repo.expireReservationNow(
      tx,
      actor.companyId,
      id,
      now,
      actor.id,
    );

    if (!released) {
      throw new repo.StockError(
        "RESERVATION_NOT_ACTIVE",
        409,
        "This reservation has already expired, been released, or been dispatched.",
      );
    }

    const after = await repo.findReservationById(
  tx,
  actor.companyId,
  id,
);

    if (!after) {
      throw new repo.StockError(
        "RESERVATION_NOT_FOUND",
        404,
        "Reservation not found.",
      );
    }

    return toView(after, now);
  });
}

/* -------------------------------------------------------------------------- */
/* List reservations                                                           */
/* -------------------------------------------------------------------------- */

export async function listReservations(
  prisma: PrismaClient,
  actor: Actor,
  q: ListReservationsQuery,
) {
  const now = new Date();

  return withCompany(prisma, actor.companyId, async (tx) => {
    const siteIds =
      actor.role === UserRole.ADMINISTRATOR
        ? undefined
        : (
            await tx.userSite.findMany({
              where: {
                companyId: actor.companyId,
                userId: actor.id,
                site: {
                  companyId: actor.companyId,
                  active: true,
                },
              },
              select: {
                siteId: true,
              },
            })
          ).map((row) => row.siteId);

    const rows = await repo.listReservations(tx, actor.companyId, {
      ...q,
      siteIds,
      now,
    });

    return rows.map((r) => toView(r, now));
  });
}
/* -------------------------------------------------------------------------- */
/* Get one reservation                                                         */
/* -------------------------------------------------------------------------- */

export async function getReservation(
  prisma: PrismaClient,
  actor: Actor,
  id: number,
) {
  const now = new Date();

  return withCompany(prisma, actor.companyId, async (tx) => {
    // Expired and released reservations stay readable, so their history can be checked.
    const r = await repo.findReservationById(tx, actor.companyId, id);

    if (!r) {
      throw new repo.StockError(
        "RESERVATION_NOT_FOUND",
        404,
        "Reservation not found.",
      );
    }
    await assertAtSite(tx, actor, [r.fromSiteId]);

    return toView(r, now);
  });
}

/* -------------------------------------------------------------------------- */
/* Read stock availability for one exact bucket                               */
/* -------------------------------------------------------------------------- */


export async function getStockAvailability(
  prisma: PrismaClient,
  actor: Actor,
  q: AvailabilityQuery,
) {
  assertCanReserve(actor);
  return withCompany(prisma, actor.companyId, async (tx) => {
    const yard = await loadSite(
      tx,
      actor.companyId,
      q.fromSiteId,
    );

    if (yard.kind !== SiteKind.YARD) {
      throw new repo.StockError(
        "NOT_A_YARD",
        422,
        "Reservation availability can only be checked at a yard.",
      );
    }

    await assertAtSite(tx, actor, [yard.id]);

    const location = await repo.findLocation(
      tx,
      actor.companyId,
      yard.id,
      q.locationId,
    );

    if (!location) {
      throw new repo.StockError(
        "LOCATION_NOT_FOUND",
        422,
        "The selected location does not belong to this yard.",
      );
    }

    // This shows the system figure, which someone counting this stock must not see (R24).
    const item = await tx.item.findFirst({
      where: { id: q.itemId, companyId: actor.companyId },
      select: { categoryId: true },
    });
    if (!item) throw new TransferError(404, "item_not_found", "Item not found");
    const scopes = await loadBlindScopes(tx, { companyId: actor.companyId, userId: actor.id });
    if (isBucketBlinded(scopes, { siteId: yard.id, locationId: location.id, categoryId: item.categoryId })) {
      throw new TransferError(403, "own_count_in_progress", "You are counting this stock, so its figure is hidden");
    }

    const a = await repo.getAvailability(tx, {
      companyId: actor.companyId,
      itemId: q.itemId,
      grade: q.grade,
      lengthMm: q.lengthMm ?? 0,
      siteId: yard.id,
      locationId: location.id,
    });

    return {
      physical: a.physical.toString(),
      reserved: a.reserved.toString(),
      available: a.available.toString(),
    };
  });
}
