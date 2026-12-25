import { Decimal } from "decimal.js";
import { z } from "zod";
import {
  MovementType,
  Prisma,
  PurchaseOrderStatus,
  UserRole,
  type PrismaClient,
} from "../../generated/prisma/client.js";
import { postMovement, runLedgerTransaction } from "../ledger/service.js";
import {
  LedgerConflictError,
  LedgerError,
  LedgerForbiddenError,
  LedgerNotFoundError,
  LedgerValidationError,
  parseExactDecimal,
  type AuthContext,
  type StockChangedEvent,
} from "../ledger/types.js";

/** Who may raise purchase orders (design.md section 7: "Items, units, POs"). */
export const PO_CREATE_ROLES: readonly UserRole[] = [UserRole.ADMINISTRATOR, UserRole.PURCHASE];

/** Who may receive against a purchase order (design.md section 7). */
export const RECEIVE_ROLES: readonly UserRole[] = [
  UserRole.ADMINISTRATOR,
  UserRole.YARD_SUPERVISOR,
  UserRole.SHOWROOM_MANAGER,
];

/** Who may read purchase orders: those who raise or receive them. */
export const PO_READ_ROLES: readonly UserRole[] = [...new Set([...PO_CREATE_ROLES, ...RECEIVE_ROLES])];

function assertCanReadOrders(ctx: AuthContext): void {
  if (!PO_READ_ROLES.includes(ctx.role)) {
    throw new LedgerForbiddenError("role_not_authorized", "Your role cannot see purchase orders");
  }
}

/** Net weight and invoice weight may differ by this much before Purchase is told (rule 8). */
const WEIGHT_TOLERANCE = new Decimal("0.005");

/** The receipt would take a line above what was ordered (R16, acceptance 5). */
export class OverReceiptError extends LedgerError {
  constructor(details: Record<string, unknown>) {
    super(
      422,
      "over_receipt",
      "This receipt would take the line above the ordered quantity. Nothing was saved.",
      details,
    );
    this.name = "OverReceiptError";
  }
}

const Id = z.string().trim().min(1).max(64);
const Quantity = z.union([z.string().trim().min(1).max(32), z.number()]);
const Weight = Quantity.optional();

export const CreatePurchaseOrderSchema = z.object({
  number: z.string().trim().min(1).max(40),
  supplierId: Id,
  siteId: Id,
  lines: z
    .array(
      z.object({
        itemId: Id,
        orderedQty: Quantity,
        unitCost: Quantity.optional(),
      }),
    )
    .min(1)
    .max(200),
});
export type CreatePurchaseOrderInput = z.infer<typeof CreatePurchaseOrderSchema>;

export const CreateReceiptSchema = z.object({
  purchaseOrderId: Id,
  /** Where the goods go at the order's site; the site's MAIN location when left out. */
  locationId: Id.optional(),
  slipNo: z.string().trim().min(1).max(40).optional(),
  grossKg: Weight,
  tareKg: Weight,
  invoiceKg: Weight,
  lines: z
    .array(
      z.object({
        poLineId: Id,
        qty: Quantity,
        pieces: z.number().int().min(1).optional(),
      }),
    )
    .min(1)
    .max(200),
});
export type CreateReceiptInput = z.infer<typeof CreateReceiptSchema>;

export interface PoLineDTO {
  id: string;
  itemId: string;
  itemCode: string;
  itemName: string;
  baseUnit: string;
  /** Counted in pieces as well as weight, so a receipt must give both. */
  tracksPieces: boolean;
  orderedQty: string;
  receivedQty: string;
  /** Still to come: ordered minus received. */
  openQty: string;
  unitCost: string | null;
}

export interface PurchaseOrderDTO {
  id: string;
  number: string;
  status: PurchaseOrderStatus;
  supplier: { id: string; name: string };
  site: { id: string; name: string };
  createdAt: string;
  lines: PoLineDTO[];
}

export interface ReceiptDTO {
  id: string;
  purchaseOrderId: string;
  movementId: string;
  slipNo: string | null;
  netKg: string | null;
  invoiceKg: string | null;
  weightFlag: boolean;
  createdAt: string;
  lines: Array<{ poLineId: string; qty: string; pieces: number | null }>;
}

export interface ReceiptResult {
  receipt: ReceiptDTO;
  purchaseOrder: PurchaseOrderDTO;
  /** True when the same Idempotency-Key was already used: nothing new was saved. */
  replayed: boolean;
  changedEvents: StockChangedEvent[];
}

const purchaseOrderInclude = {
  supplier: { select: { id: true, name: true } },
  site: { select: { id: true, name: true } },
  lines: {
    orderBy: { id: "asc" },
    include: { item: { select: { code: true, name: true, baseUnit: true, tracksPieces: true } } },
  },
} satisfies Prisma.PurchaseOrderInclude;

type PurchaseOrderRecord = Prisma.PurchaseOrderGetPayload<{ include: typeof purchaseOrderInclude }>;

const receiptInclude = { lines: { orderBy: { id: "asc" } } } satisfies Prisma.ReceiptInclude;
type ReceiptRecord = Prisma.ReceiptGetPayload<{ include: typeof receiptInclude }>;

/** Decimal text without trailing zeros: "3.000" → "3", "2.500" → "2.5". */
function qtyText(value: Prisma.Decimal | Decimal | null): string | null {
  if (value === null) return null;
  return new Decimal(value.toString()).toString();
}

function formatPurchaseOrder(po: PurchaseOrderRecord): PurchaseOrderDTO {
  return {
    id: po.id,
    number: po.number,
    status: po.status,
    supplier: po.supplier,
    site: po.site,
    createdAt: po.createdAt.toISOString(),
    lines: po.lines.map((line) => ({
      id: line.id,
      itemId: line.itemId,
      itemCode: line.item.code,
      itemName: line.item.name,
      baseUnit: line.item.baseUnit,
      tracksPieces: line.item.tracksPieces,
      orderedQty: qtyText(line.orderedQty)!,
      receivedQty: qtyText(line.receivedQty)!,
      openQty: qtyText(new Decimal(line.orderedQty.toString()).minus(line.receivedQty.toString()))!,
      unitCost: qtyText(line.unitCost),
    })),
  };
}

function formatReceipt(receipt: ReceiptRecord): ReceiptDTO {
  return {
    id: receipt.id,
    purchaseOrderId: receipt.poId,
    movementId: receipt.movementId,
    slipNo: receipt.slipNo,
    netKg: qtyText(receipt.netKg),
    invoiceKg: qtyText(receipt.invoiceKg),
    weightFlag: receipt.weightFlag,
    createdAt: receipt.createdAt.toISOString(),
    lines: receipt.lines.map((line) => ({
      poLineId: line.poLineId,
      qty: qtyText(line.qty)!,
      pieces: line.pieces,
    })),
  };
}

function quantity(raw: string | number, field: string): Decimal {
  return parseExactDecimal(raw, { allowNegative: false, allowZero: false, maxScale: 3, field });
}

/** Largest values the columns hold: unit_cost numeric(14,4), weights numeric(14,3). */
const MAX_COST = new Decimal("1e10");
const MAX_WEIGHT = new Decimal("1e11");

function cost(raw: string | number, field: string): Decimal {
  const value = parseExactDecimal(raw, { allowNegative: false, allowZero: true, maxScale: 4, field });
  if (value.gte(MAX_COST)) throw new LedgerValidationError("invalid_quantity", `${field} is too large`);
  return value;
}

function weight(raw: string | number | undefined, field: string): Decimal | null {
  if (raw === undefined) return null;
  const value = parseExactDecimal(raw, { allowNegative: false, allowZero: true, maxScale: 3, field });
  if (value.gte(MAX_WEIGHT)) throw new LedgerValidationError("invalid_quantity", `${field} is too large`);
  return value;
}

/** The same Idempotency-Key was sent with a different receipt: refuse rather than guess. */
function keyReused(): LedgerConflictError {
  return new LedgerConflictError(
    "idempotency_key_reused",
    "This Idempotency-Key was already used for a different request. Send a new key for a new receipt.",
  );
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

async function loadPurchaseOrder(
  tx: Prisma.TransactionClient,
  companyId: string,
  id: string,
): Promise<PurchaseOrderRecord> {
  const po = await tx.purchaseOrder.findUnique({
    where: { id_companyId: { id, companyId } },
    include: purchaseOrderInclude,
  });
  if (!po) throw new LedgerNotFoundError("Purchase order not found");
  return po;
}

/** Raises a purchase order with its lines. Every quantity is in the item's base unit. */
export async function createPurchaseOrder(
  prisma: PrismaClient,
  ctx: AuthContext,
  input: CreatePurchaseOrderInput,
): Promise<PurchaseOrderDTO> {
  if (!PO_CREATE_ROLES.includes(ctx.role)) {
    throw new LedgerForbiddenError("role_not_authorized", "Only an Administrator or Purchase can raise purchase orders");
  }
  const itemIds = input.lines.map((l) => l.itemId);
  if (new Set(itemIds).size !== itemIds.length) {
    throw new LedgerValidationError("duplicate_item", "Each item can appear only once on a purchase order");
  }
  const lines = input.lines.map((line, i) => ({
    itemId: line.itemId,
    orderedQty: quantity(line.orderedQty, `lines[${i}].orderedQty`),
    unitCost: line.unitCost === undefined ? null : cost(line.unitCost, `lines[${i}].unitCost`),
  }));

  return runLedgerTransaction(prisma, ctx.companyId, async (tx) => {
    const [supplier, site, items] = await Promise.all([
      tx.supplier.findUnique({ where: { id_companyId: { id: input.supplierId, companyId: ctx.companyId } } }),
      tx.site.findUnique({ where: { id_companyId: { id: input.siteId, companyId: ctx.companyId } } }),
      tx.item.findMany({ where: { companyId: ctx.companyId, id: { in: itemIds } }, select: { id: true, active: true } }),
    ]);
    if (!supplier) throw new LedgerNotFoundError("Supplier not found");
    if (!site) throw new LedgerNotFoundError("Site not found");
    if (!site.active) throw new LedgerValidationError("site_inactive", "Goods cannot be ordered to an inactive site");
    if (site.kind === "TRANSIT") {
      throw new LedgerValidationError("invalid_site", "Goods are received at a yard or showroom, not in transit");
    }
    const found = new Map(items.map((item) => [item.id, item]));
    for (const id of itemIds) {
      const item = found.get(id);
      if (!item) throw new LedgerNotFoundError(`Item ${id} not found`);
      if (!item.active) throw new LedgerValidationError("item_inactive", `Item ${id} is inactive`);
    }

    try {
      // Lines are written on their own: company_id is part of both foreign keys, which
      // Prisma's nested create cannot express.
      const po = await tx.purchaseOrder.create({
        data: {
          companyId: ctx.companyId,
          number: input.number,
          supplierId: input.supplierId,
          siteId: input.siteId,
          createdBy: ctx.userId,
        },
        select: { id: true },
      });
      await tx.poLine.createMany({
        data: lines.map((line) => ({
          companyId: ctx.companyId,
          poId: po.id,
          itemId: line.itemId,
          orderedQty: line.orderedQty.toString(),
          unitCost: line.unitCost?.toString() ?? null,
        })),
      });
      return formatPurchaseOrder(await loadPurchaseOrder(tx, ctx.companyId, po.id));
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new LedgerConflictError("duplicate_po_number", `Purchase order ${input.number} already exists`);
      }
      throw err;
    }
  });
}

export async function getPurchaseOrder(
  prisma: PrismaClient,
  ctx: AuthContext,
  id: string,
): Promise<PurchaseOrderDTO> {
  assertCanReadOrders(ctx);
  return runLedgerTransaction(prisma, ctx.companyId, async (tx) =>
    formatPurchaseOrder(await loadPurchaseOrder(tx, ctx.companyId, id)),
  );
}

export async function listPurchaseOrders(
  prisma: PrismaClient,
  ctx: AuthContext,
  status?: PurchaseOrderStatus,
): Promise<PurchaseOrderDTO[]> {
  assertCanReadOrders(ctx);
  return runLedgerTransaction(prisma, ctx.companyId, async (tx) => {
    const orders = await tx.purchaseOrder.findMany({
      where: { companyId: ctx.companyId, ...(status ? { status } : {}) },
      include: purchaseOrderInclude,
      orderBy: { createdAt: "desc" },
      take: 100,
    });
    return orders.map(formatPurchaseOrder);
  });
}

async function findReplayedReceipt(
  tx: Prisma.TransactionClient,
  companyId: string,
  idempotencyKey: string,
): Promise<ReceiptRecord | null> {
  const movement = await tx.movement.findUnique({
    where: { companyId_idempotencyKey: { companyId, idempotencyKey } },
    select: { id: true, type: true },
  });
  if (!movement) return null;
  if (movement.type !== MovementType.RECEIPT) {
    throw new LedgerConflictError("idempotency_conflict", "This Idempotency-Key was already used for another action");
  }
  return tx.receipt.findUnique({
    where: { movementId_companyId: { movementId: movement.id, companyId } },
    include: receiptInclude,
  });
}

/**
 * Receives goods against a purchase order (R14 to R17), all in one transaction:
 * 1. posts one RECEIPT movement (+qty GOOD at the order's site, at the line's cost);
 * 2. adds each quantity to its line with a conditional UPDATE that only succeeds while
 *    received + qty <= ordered, so a part receipt is saved and an over-receipt is refused,
 *    even when two receipts for the same line arrive at the same moment;
 * 3. saves the receipt and closes the order once every line is fully received.
 * A repeated Idempotency-Key returns the first receipt without saving anything again.
 */
export async function receiveAgainstPurchaseOrder(
  prisma: PrismaClient,
  ctx: AuthContext,
  input: CreateReceiptInput,
  idempotencyKey?: string,
): Promise<ReceiptResult> {
  if (!RECEIVE_ROLES.includes(ctx.role)) {
    throw new LedgerForbiddenError("role_not_authorized", `Role ${ctx.role} cannot receive against a purchase order`);
  }
  const poLineIds = input.lines.map((l) => l.poLineId);
  if (new Set(poLineIds).size !== poLineIds.length) {
    throw new LedgerValidationError("duplicate_line", "Each order line can appear only once on a receipt");
  }
  const quantities = input.lines.map((line, i) => quantity(line.qty, `lines[${i}].qty`));
  const grossKg = weight(input.grossKg, "grossKg");
  const tareKg = weight(input.tareKg, "tareKg");
  const invoiceKg = weight(input.invoiceKg, "invoiceKg");
  if ((grossKg === null) !== (tareKg === null)) {
    throw new LedgerValidationError("invalid_weight", "Send both gross and tare weight, or neither");
  }
  const netKg = grossKg && tareKg ? grossKg.minus(tareKg) : null;
  if (netKg?.isNegative()) {
    throw new LedgerValidationError("invalid_weight", "Tare weight cannot be more than gross weight");
  }
  const weightFlag =
    netKg !== null && invoiceKg !== null && invoiceKg.gt(0)
      ? netKg.minus(invoiceKg).abs().div(invoiceKg).gt(WEIGHT_TOLERANCE)
      : false;

  const attempt = () =>
    runLedgerTransaction(prisma, ctx.companyId, async (tx): Promise<ReceiptResult> => {
      if (idempotencyKey) {
        const earlier = await findReplayedReceipt(tx, ctx.companyId, idempotencyKey);
        if (earlier) {
          const sameRequest =
            earlier.poId === input.purchaseOrderId &&
            earlier.lines.length === input.lines.length &&
            input.lines.every((line, i) =>
              earlier.lines.some((l) => l.poLineId === line.poLineId && new Decimal(l.qty.toString()).eq(quantities[i]!)),
            );
          if (!sameRequest) throw keyReused();
          return {
            receipt: formatReceipt(earlier),
            purchaseOrder: formatPurchaseOrder(await loadPurchaseOrder(tx, ctx.companyId, earlier.poId)),
            replayed: true,
            changedEvents: [],
          };
        }
      }

      // Lock the order first, so receipts for one order are saved one after another: the status
      // check, the line updates and the closing check below then always see the latest values.
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "purchase_order"
        WHERE "id" = ${input.purchaseOrderId} AND "company_id" = ${ctx.companyId}
        FOR UPDATE`;
      if (locked.length === 0) throw new LedgerNotFoundError("Purchase order not found");
      const po = await loadPurchaseOrder(tx, ctx.companyId, input.purchaseOrderId);
      if (po.status !== PurchaseOrderStatus.OPEN) {
        throw new LedgerConflictError("po_closed", `Purchase order ${po.number} is closed: everything on it has been received`);
      }
      const lineById = new Map(po.lines.map((line) => [line.id, line]));
      for (const id of poLineIds) {
        if (!lineById.has(id)) throw new LedgerNotFoundError(`Line ${id} is not on purchase order ${po.number}`);
      }
      if (input.locationId) {
        const location = await tx.location.findUnique({
          where: { id_companyId: { id: input.locationId, companyId: ctx.companyId } },
          select: { siteId: true },
        });
        if (!location || location.siteId !== po.siteId) {
          throw new LedgerValidationError("invalid_location", "The location must be at the purchase order's site");
        }
      }

      // The ledger checks the role, the user's sites, and the site and items being active.
      const posted = await postMovement(tx, ctx, {
        type: MovementType.RECEIPT,
        reference: `PO ${po.number}${input.slipNo ? ` / slip ${input.slipNo}` : ""}`,
        idempotencyKey,
        lines: input.lines.map((line, i) => {
          const poLine = lineById.get(line.poLineId)!;
          return {
            itemId: poLine.itemId,
            siteId: po.siteId,
            locationId: input.locationId,
            qty: quantities[i]!.toString(),
            pieces: line.pieces,
            unitCost: poLine.unitCost?.toString(),
          };
        }),
      });

      if (posted.replayed) {
        // The key belongs to a stock movement posted some other way, not to a receipt.
        throw keyReused();
      }

      for (const [i, line] of input.lines.entries()) {
        const qty = quantities[i]!.toString();
        const updated = await tx.$executeRaw`
          UPDATE "po_line"
          SET "received_qty" = "received_qty" + ${qty}::numeric
          WHERE "id" = ${line.poLineId}
            AND "company_id" = ${ctx.companyId}
            AND "po_id" = ${po.id}
            AND "received_qty" + ${qty}::numeric <= "ordered_qty"`;
        if (updated !== 1) {
          // Read the line again: another receipt may have been saved since the order was loaded.
          const current = await tx.poLine.findUnique({
            where: { id_companyId: { id: line.poLineId, companyId: ctx.companyId } },
            select: { orderedQty: true, receivedQty: true },
          });
          const ordered = new Decimal(current!.orderedQty.toString());
          const received = new Decimal(current!.receivedQty.toString());
          throw new OverReceiptError({
            poLineId: line.poLineId,
            orderedQty: ordered.toString(),
            receivedQty: received.toString(),
            openQty: ordered.minus(received).toString(),
            attemptedQty: quantities[i]!.toString(),
          });
        }
      }

      const created = await tx.receipt.create({
        data: {
          companyId: ctx.companyId,
          poId: po.id,
          movementId: posted.movement.id,
          slipNo: input.slipNo ?? null,
          grossKg: grossKg?.toString() ?? null,
          tareKg: tareKg?.toString() ?? null,
          netKg: netKg?.toString() ?? null,
          invoiceKg: invoiceKg?.toString() ?? null,
          weightFlag,
          createdBy: ctx.userId,
        },
        select: { id: true },
      });
      await tx.receiptLine.createMany({
        data: input.lines.map((line, i) => ({
          companyId: ctx.companyId,
          receiptId: created.id,
          poLineId: line.poLineId,
          qty: quantities[i]!.toString(),
          pieces: line.pieces ?? null,
        })),
      });
      const receipt = await tx.receipt.findUniqueOrThrow({
        where: { id_companyId: { id: created.id, companyId: ctx.companyId } },
        include: receiptInclude,
      });

      const stillOpen = await tx.$queryRaw<Array<{ n: bigint }>>`
        SELECT count(*) AS n FROM "po_line"
        WHERE "po_id" = ${po.id} AND "company_id" = ${ctx.companyId} AND "received_qty" < "ordered_qty"`;
      if (Number(stillOpen[0]?.n ?? 0) === 0) {
        await tx.purchaseOrder.update({
          where: { id_companyId: { id: po.id, companyId: ctx.companyId } },
          data: { status: PurchaseOrderStatus.CLOSED },
        });
      }

      return {
        receipt: formatReceipt(receipt),
        purchaseOrder: formatPurchaseOrder(await loadPurchaseOrder(tx, ctx.companyId, po.id)),
        replayed: false,
        changedEvents: posted.changedEvents,
      };
    });

  try {
    return await attempt();
  } catch (err) {
    // Two requests with the same key at the same moment: the loser reads the winner's receipt.
    if (idempotencyKey && err instanceof LedgerConflictError && err.code === "idempotency_conflict") {
      return attempt();
    }
    throw err;
  }
}
