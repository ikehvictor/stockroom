import { randomUUID } from "node:crypto";
import { Decimal } from "decimal.js";
import {
  MovementType,
  Prisma,
  SiteKind,
  StockGrade,
  UserRole,
  type PrismaClient,
} from "../../generated/prisma/client.js";
import {
  CompanyTransactionBusyError,
  InvalidCompanyIdError,
  withCompany,
} from "../../lib/with-company.js";
import {
  InsufficientStockError,
  LedgerError,
  LedgerBusyError,
  LedgerConflictError,
  LedgerForbiddenError,
  LedgerNotFoundError,
  LedgerValidationError,
  MOVEMENT_ROLES,
  PostMovementInputSchema,
  parseExactDecimal,
  type AuthContext,
  type MovementDTO,
  type MovementLineDTO,
  type PostMovementInput,
  type PostMovementResult,
  type ReasonCode,
  type SiteStockSummaryDTO,
  type StockBucketDTO,
  type StockChangedEvent,
  type StockOnHandResult,
  type StockQuery,
  type StockReadOptions,
} from "./types.js";
import { isBucketBlinded, loadBlindScopes, type BlindScope } from "./count-scope.js";

const movementWithLinesInclude = {
  lines: {
    orderBy: { id: "asc" as const },
  },
} satisfies Prisma.MovementInclude;

type MovementRecord = Prisma.MovementGetPayload<{ include: typeof movementWithLinesInclude }>;

interface ParsedLine {
  itemId: string;
  siteId: string;
  locationId?: string;
  grade: StockGrade;
  lengthMm: number;
  qty: Decimal;
  pieces: number | null;
  unitCost: Decimal | null;
}

interface ResolvedLine extends ParsedLine {
  locationId: string;
}

interface LockedBalanceRow {
  id: string;
  qty: string;
  pieces: number;
  tracks_pieces: boolean;
  cost_value?: string;
  version: number;
}

const COST_VALUE_SCALE = 4;

function roundCost(value: Decimal): Decimal {
  return Decimal.max(value, 0).toDecimalPlaces(COST_VALUE_SCALE, Decimal.ROUND_HALF_UP);
}

interface LedgerSumRow {
  item_id: string;
  site_id: string;
  location_id: string;
  grade: StockGrade;
  length_mm: number;
  qty: string;
  pieces: number;
}

/**
 * Resolves the active site IDs a non-ADMIN actor may access within their company:
 * explicitly assigned `allowedSiteIds` plus active `TRANSIT` sites.
 * Missing `allowedSiteIds` is treated strictly as `[]` (never unrestricted access).
 */
async function getReadableSiteIds(
  tx: Prisma.TransactionClient,
  ctx: AuthContext,
): Promise<string[]> {
  const assignedIds = [...new Set(ctx.allowedSiteIds ?? [])];
  const sites = await tx.site.findMany({
    where: {
      companyId: ctx.companyId,
      active: true,
      OR: [
        ...(assignedIds.length > 0 ? [{ id: { in: assignedIds } }] : []),
        { kind: SiteKind.TRANSIT },
      ],
    },
    select: { id: true },
  });
  return sites.map((s) => s.id);
}

function isSiteAuthorizedForActor(
  ctx: AuthContext,
  site: { id: string; kind: SiteKind; active: boolean },
  allowedSites: ReadonlySet<string>,
): boolean {
  if (ctx.role === UserRole.ADMINISTRATOR) return true;
  if (site.kind === SiteKind.TRANSIT) return site.active;
  return site.active && allowedSites.has(site.id);
}

/** Movement-line filter matching every line inside a blind scope, or null when nothing is blind. */
function blindLineFilter(scopes: readonly BlindScope[]): Prisma.MovementLineWhereInput | null {
  const clauses: Prisma.MovementLineWhereInput[] = scopes.flatMap((s) => [
    ...(s.locationId === null && s.categoryId === null ? [{ siteId: s.siteId }] : []),
    ...(s.locationId ? [{ siteId: s.siteId, locationId: s.locationId }] : []),
    ...(s.categoryId ? [{ siteId: s.siteId, item: { categoryId: s.categoryId } }] : []),
  ]);
  return clauses.length > 0 ? { OR: clauses } : null;
}

/**
 * Movements that may change weight without bars, or bars without weight, on an item that
 * tracks pieces: a delivery can arrive with bars missing but the weight complete, and a count
 * records what was found. Every other movement must move both together, so a sale can never
 * take all the bars and leave loose kilos behind (R28, acceptance 4).
 */
const SPLIT_WEIGHT_AND_PIECES: ReadonlySet<MovementType> = new Set([
  MovementType.TRANSFER_IN,
  MovementType.TRANSFER_SHORT,
  MovementType.COUNT_ADJUST,
  MovementType.REVERSAL,
]);

/** Quantity of a bucket held by reservations that have not expired or been released. */
export async function reservedQtyFor(
  tx: Prisma.TransactionClient,
  companyId: string,
  b: { itemId: string; siteId: string; locationId: string; grade: StockGrade; lengthMm: number },
): Promise<Decimal> {
  const rows = await tx.$queryRaw<Array<{ reserved: string | null }>>`
    SELECT COALESCE(SUM(l."reserved_qty"), 0)::text AS "reserved"
    FROM "transfer_line" l
    JOIN "transfer" t ON t."id" = l."transfer_id" AND t."company_id" = l."company_id"
    WHERE l."company_id" = ${companyId}
      AND t."status" = 'RESERVED'
      AND t."reservation_expires_at" > now()
      AND t."from_site_id" = ${b.siteId}
      AND l."item_id" = ${b.itemId}
      AND l."from_location_id" = ${b.locationId}
      AND l."grade" = ${b.grade}::"StockGrade"
      AND COALESCE(l."length_mm", 0) = ${b.lengthMm}
      AND l."reserved_qty" > 0
  `;
  return new Decimal(rows[0]?.reserved ?? "0");
}

function isPrismaError(err: unknown, code: string): err is Prisma.PrismaClientKnownRequestError {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === code
  );
}

function isConstraintTarget(err: Prisma.PrismaClientKnownRequestError, columnHint: string): boolean {
  const target = (err.meta as { target?: unknown } | undefined)?.target;
  if (Array.isArray(target)) return target.some((item) => String(item).includes(columnHint));
  return String(target ?? err.message).includes(columnHint);
}

function formatLine(line: MovementRecord["lines"][number]): MovementLineDTO {
  return {
    id: line.id,
    companyId: line.companyId,
    movementId: line.movementId,
    itemId: line.itemId,
    siteId: line.siteId,
    locationId: line.locationId,
    grade: line.grade,
    lengthMm: line.lengthMm,
    qty: new Decimal(line.qty.toString()).toFixed(),
    pieces: line.pieces,
    unitCost: line.unitCost === null ? null : new Decimal(line.unitCost.toString()).toFixed(),
  };
}

function formatMovement(movement: MovementRecord): MovementDTO {
  return {
    id: movement.id,
    seq: movement.seq.toString(),
    companyId: movement.companyId,
    type: movement.type,
    reference: movement.reference,
    idempotencyKey: movement.idempotencyKey,
    reasonCode: movement.reasonCode,
    note: movement.note,
    userId: movement.userId,
    approvedBy: movement.approvedBy,
    createdAt: movement.createdAt.toISOString(),
    reversesId: movement.reversesId,
    lines: movement.lines.map(formatLine),
  };
}

/** The order every stock row lock is taken in. Exported so reservations lock in the same order. */
export function bucketKey(
  itemId: string,
  siteId: string,
  locationId: string,
  grade: StockGrade,
  lengthMm: number,
): string {
  return `${itemId}\u0000${siteId}\u0000${locationId}\u0000${grade}\u0000${String(lengthMm).padStart(10, "0")}`;
}

function assertValidContext(ctx: AuthContext): void {
  if (!ctx.companyId || !ctx.userId || !ctx.role) {
    throw new LedgerValidationError("invalid_auth_context", "Authenticated companyId, userId, and role are required");
  }
}

function validateAndNormalizeInput(rawInput: PostMovementInput): {
  type: MovementType;
  reference: string | null;
  idempotencyKey: string | null;
  reasonCode: string | null;
  note: string | null;
  approvedBy: string | null;
  reversesId: string | null;
  lines: ParsedLine[];
} {
  const parsed = PostMovementInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new LedgerValidationError("invalid_movement", problems);
  }
  const data = parsed.data;
  if (data.reversesId && data.type !== MovementType.REVERSAL) {
    throw new LedgerValidationError("invalid_movement", "reversesId is only allowed for REVERSAL movements");
  }
  if (data.type === MovementType.REVERSAL && !data.reversesId) {
    throw new LedgerValidationError("invalid_movement", "REVERSAL movements require reversesId");
  }

  const lines: ParsedLine[] = data.lines.map((line, index) => {
    const qty = parseExactDecimal(line.qty, {
      allowNegative: true,
      allowZero: true,
      maxScale: 3,
      field: `lines[${index}].qty`,
    });
    if (qty.isZero() && (line.pieces ?? 0) === 0) {
      throw new LedgerValidationError(
        "invalid_movement",
        `lines[${index}] must change quantity or pieces`,
      );
    }
    const unitCost =
      line.unitCost === undefined
        ? null
        : parseExactDecimal(line.unitCost, {
            allowNegative: false,
            allowZero: true,
            maxScale: 4,
            field: `lines[${index}].unitCost`,
          });

    return {
      itemId: line.itemId,
      siteId: line.siteId,
      locationId: line.locationId,
      grade: line.grade,
      lengthMm: line.lengthMm,
      qty,
      pieces: line.pieces ?? null,
      unitCost,
    };
  });

  return {
    type: data.type,
    reference: data.reference ?? null,
    idempotencyKey: data.idempotencyKey ?? null,
    reasonCode: data.reasonCode ?? null,
    note: data.note ?? null,
    approvedBy: data.approvedBy ?? null,
    reversesId: data.reversesId ?? null,
    lines,
  };
}

/**
 * Runs a ledger database transaction scoped to `companyId` via `withCompany`,
 * setting transaction-local `app.company_id` for PostgreSQL RLS (`stockroom_app`)
 * and translating lock/transaction timeouts into 503 `busy_try_again`.
 */
export async function runLedgerTransaction<T>(
  prisma: PrismaClient,
  companyId: string,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  try {
    return await withCompany(prisma, companyId, fn);
  } catch (err) {
    if (err instanceof CompanyTransactionBusyError || isPrismaError(err, "P2028")) {
      throw new LedgerBusyError();
    }
    if (err instanceof InvalidCompanyIdError) {
      throw new LedgerValidationError(
        "invalid_auth_context",
        "Authenticated companyId is invalid",
      );
    }
    throw err;
  }
}

/**
 * Runs `postMovement` inside a company-scoped transaction and safely handles concurrent
 * idempotent retries when two identical `Idempotency-Key` requests race on the unique constraint.
 */
export async function postMovementWithRetry(
  prisma: PrismaClient,
  ctx: AuthContext,
  input: PostMovementInput,
): Promise<PostMovementResult> {
  try {
    return await runLedgerTransaction(prisma, ctx.companyId, (tx) => postMovement(tx, ctx, input));
  } catch (err) {
    if (
      input.idempotencyKey &&
      err instanceof LedgerConflictError &&
      err.code === "idempotency_conflict"
    ) {
      const idempotencyKey = input.idempotencyKey;
      const existing = await runLedgerTransaction(prisma, ctx.companyId, (tx) =>
        tx.movement.findUnique({
          where: {
            companyId_idempotencyKey: {
              companyId: ctx.companyId,
              idempotencyKey,
            },
          },
          include: movementWithLinesInclude,
        }),
      );
      if (existing) {
        return { movement: formatMovement(existing), replayed: true, changedEvents: [] };
      }
    }
    throw err;
  }
}

/**
 * Central append-only stock movement posting function (design.md §4.2).
 * Must run inside a caller-owned Prisma transaction so downstream modules
 * (Receiving, Transfers, Counts) commit or roll back atomically with the ledger.
 */
export async function postMovement(
  tx: Prisma.TransactionClient,
  ctx: AuthContext,
  rawInput: PostMovementInput,
): Promise<PostMovementResult> {
  assertValidContext(ctx);
  const input = validateAndNormalizeInput(rawInput);

  if (!MOVEMENT_ROLES[input.type].includes(ctx.role)) {
    throw new LedgerForbiddenError(
      "role_not_authorized",
      `Role ${ctx.role} cannot post ${input.type} movements`,
    );
  }
  if (input.reasonCode === "OTHER" && !input.note) {
    throw new LedgerValidationError("note_required", 'Reason "OTHER" needs a note (BRD rule 9)');
  }

  if (input.idempotencyKey) {
    const existing = await tx.movement.findUnique({
      where: {
        companyId_idempotencyKey: {
          companyId: ctx.companyId,
          idempotencyKey: input.idempotencyKey,
        },
      },
      include: movementWithLinesInclude,
    });
    if (existing) {
      return { movement: formatMovement(existing), replayed: true, changedEvents: [] };
    }
  }

  const actor = await tx.appUser.findUnique({
    where: { id_companyId: { id: ctx.userId, companyId: ctx.companyId } },
    select: { id: true, active: true },
  });
  if (!actor) throw new LedgerNotFoundError("Actor not found");
  if (!actor.active) throw new LedgerForbiddenError("user_inactive", "Inactive users cannot post movements");

  if (input.approvedBy) {
    const approver = await tx.appUser.findUnique({
      where: { id_companyId: { id: input.approvedBy, companyId: ctx.companyId } },
      select: { id: true, active: true },
    });
    if (!approver || !approver.active) {
      throw new LedgerNotFoundError("Approver not found");
    }
  }

  const itemIds = [...new Set(input.lines.map((l) => l.itemId))];
  const siteIds = [...new Set(input.lines.map((l) => l.siteId))];

  const [items, sites] = await Promise.all([
    tx.item.findMany({
      where: { companyId: ctx.companyId, id: { in: itemIds } },
      select: { id: true, tracksPieces: true, active: true, categoryId: true },
    }),
    tx.site.findMany({
      where: { companyId: ctx.companyId, id: { in: siteIds } },
      select: { id: true, kind: true, active: true },
    }),
  ]);

  const itemById = new Map(items.map((item) => [item.id, item]));
  const siteById = new Map(sites.map((site) => [site.id, site]));

  for (const itemId of itemIds) {
    const item = itemById.get(itemId);
    if (!item) throw new LedgerNotFoundError(`Item ${itemId} not found`);
    if (!item.active) throw new LedgerValidationError("item_inactive", `Item ${itemId} is inactive`);
  }

  // Missing allowedSiteIds is never treated as unrestricted access for non-ADMIN roles.
  const allowedSites = new Set(ctx.allowedSiteIds ?? []);
  for (const siteId of siteIds) {
    const site = siteById.get(siteId);
    if (!site) throw new LedgerNotFoundError(`Site ${siteId} not found`);
    if (!site.active) throw new LedgerValidationError("site_inactive", `Site ${siteId} is inactive`);
    if (
      ctx.role !== UserRole.ADMINISTRATOR &&
      site.kind !== SiteKind.TRANSIT &&
      !allowedSites.has(site.id)
    ) {
      throw new LedgerForbiddenError("site_not_authorized", `User is not authorized for site ${siteId}`);
    }
  }

  const explicitLocationIds = [...new Set(input.lines.map((l) => l.locationId).filter((v): v is string => !!v))];
  const sitesNeedingDefault = [
    ...new Set(input.lines.filter((l) => !l.locationId).map((l) => l.siteId)),
  ];

  const [explicitLocations, mainLocations] = await Promise.all([
    explicitLocationIds.length > 0
      ? tx.location.findMany({
          where: { companyId: ctx.companyId, id: { in: explicitLocationIds } },
          select: { id: true, siteId: true, active: true },
        })
      : Promise.resolve([]),
    sitesNeedingDefault.length > 0
      ? tx.location.findMany({
          where: { companyId: ctx.companyId, siteId: { in: sitesNeedingDefault }, code: "MAIN", active: true },
          select: { id: true, siteId: true },
        })
      : Promise.resolve([]),
  ]);

  const locationById = new Map(explicitLocations.map((loc) => [loc.id, loc]));
  const mainLocationBySiteId = new Map(mainLocations.map((loc) => [loc.siteId, loc.id]));

  const resolvedLines: ResolvedLine[] = input.lines.map((line) => {
    const item = itemById.get(line.itemId)!;
    if (!item.tracksPieces && line.pieces !== null && line.pieces !== 0) {
      throw new LedgerValidationError(
        "piece_quantity_mismatch",
        `Item ${line.itemId} does not track pieces`,
      );
    }
    // Reversals repeat the original line exactly, so they are free of the piece checks.
    if (item.tracksPieces && line.pieces === null && input.type !== MovementType.REVERSAL) {
      throw new LedgerValidationError(
        "pieces_required",
        `Item ${line.itemId} is counted in pieces as well as weight, so pieces is required`,
      );
    }
    if (item.tracksPieces && line.pieces !== null) {
      const mayDiffer = SPLIT_WEIGHT_AND_PIECES.has(input.type);
      const sameSign =
        (line.qty.isPositive() && line.pieces > 0) || (line.qty.isNegative() && line.pieces < 0);
      const oneOnly = line.qty.isZero() !== (line.pieces === 0);
      // A count can find more bars and less weight (or the reverse), and can be reversed.
      const anySign = input.type === MovementType.COUNT_ADJUST || input.type === MovementType.REVERSAL;
      if (!anySign && !sameSign && !(mayDiffer && oneOnly)) {
        throw new LedgerValidationError(
          "piece_quantity_mismatch",
          mayDiffer
            ? "Piece count must be zero or have the same sign as quantity"
            : "Piece count must match the sign of quantity and be non-zero",
        );
      }
    }

    let locationId: string;
    if (line.locationId) {
      const loc = locationById.get(line.locationId);
      if (!loc || loc.siteId !== line.siteId) {
        throw new LedgerNotFoundError(`Location ${line.locationId} not found at site ${line.siteId}`);
      }
      if (!loc.active) {
        throw new LedgerValidationError("location_inactive", `Location ${line.locationId} is inactive`);
      }
      locationId = loc.id;
    } else {
      const mainId = mainLocationBySiteId.get(line.siteId);
      if (!mainId) {
        throw new LedgerValidationError(
          "default_location_missing",
          `Site ${line.siteId} has no active MAIN location`,
        );
      }
      locationId = mainId;
    }

    return { ...line, locationId };
  });

  // Group deltas by stock bucket and sort deterministically so FOR UPDATE locks never deadlock.
  const bucketMap = new Map<
    string,
    {
      itemId: string;
      siteId: string;
      locationId: string;
      grade: StockGrade;
      lengthMm: number;
      tracksPieces: boolean;
      deltaQty: Decimal;
      deltaPieces: number;
      lineIndices: number[];
    }
  >();

  for (const [index, line] of resolvedLines.entries()) {
    const item = itemById.get(line.itemId)!;
    const key = bucketKey(line.itemId, line.siteId, line.locationId, line.grade, line.lengthMm);
    const existing = bucketMap.get(key);
    const linePieces = line.pieces ?? 0;
    if (existing) {
      existing.deltaQty = existing.deltaQty.plus(line.qty);
      existing.deltaPieces += linePieces;
      existing.lineIndices.push(index);
    } else {
      bucketMap.set(key, {
        itemId: line.itemId,
        siteId: line.siteId,
        locationId: line.locationId,
        grade: line.grade,
        lengthMm: line.lengthMm,
        tracksPieces: item.tracksPieces,
        deltaQty: line.qty,
        deltaPieces: linePieces,
        lineIndices: [index],
      });
    }
  }

  const sortedBuckets = [...bucketMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, bucket]) => bucket);

  const pendingBalanceUpdates: Array<{
    id: string;
    nextQty: string;
    nextPieces: number;
    nextCostValue: string;
  }> = [];

  for (const bucket of sortedBuckets) {
    // Ensure bucket row exists before locking with FOR UPDATE.
    await tx.$executeRaw`
      INSERT INTO "stock_balance" (
        "id", "company_id", "item_id", "site_id", "location_id",
        "grade", "length_mm", "tracks_pieces", "qty", "pieces", "version"
      )
      VALUES (
        ${randomUUID()}, ${ctx.companyId}, ${bucket.itemId}, ${bucket.siteId}, ${bucket.locationId},
        ${bucket.grade}::"StockGrade", ${bucket.lengthMm}, ${bucket.tracksPieces}, 0, 0, 0
      )
      ON CONFLICT ("company_id", "item_id", "site_id", "location_id", "grade", "length_mm")
      DO NOTHING
    `;

    const lockedRows = await tx.$queryRaw<LockedBalanceRow[]>`
      SELECT "id", "qty"::text AS "qty", "pieces", "tracks_pieces", "cost_value"::text AS "cost_value", "version"
      FROM "stock_balance"
      WHERE "company_id" = ${ctx.companyId}
        AND "item_id" = ${bucket.itemId}
        AND "site_id" = ${bucket.siteId}
        AND "location_id" = ${bucket.locationId}
        AND "grade" = ${bucket.grade}::"StockGrade"
        AND "length_mm" = ${bucket.lengthMm}
      FOR UPDATE
    `;

    const locked = lockedRows[0];
    if (!locked) {
      throw new Error("Expected locked stock_balance bucket row");
    }

    const currentQty = new Decimal(locked.qty);
    const nextQty = currentQty.plus(bucket.deltaQty);
    const nextPieces = locked.pieces + bucket.deltaPieces;

    if (nextQty.isNegative() || nextPieces < 0) {
      const blind = isBucketBlinded(await loadBlindScopes(tx, ctx), {
        siteId: bucket.siteId,
        locationId: bucket.locationId,
        categoryId: itemById.get(bucket.itemId)!.categoryId,
      });
      throw new InsufficientStockError({
        itemId: bucket.itemId,
        siteId: bucket.siteId,
        locationId: bucket.locationId,
        grade: bucket.grade,
        lengthMm: bucket.lengthMm,
        available: blind ? null : currentQty.toFixed(),
        requested: bucket.deltaQty.neg().toFixed(),
      });
    }

    // Stock reserved for a project may not leave by any other route (client change request).
    // A count records what is physically there, so it is not held back. Dispatching against
    // the reservation itself lowers the reserved figure first, in the same transaction.
    if (bucket.deltaQty.isNegative() && input.type !== MovementType.COUNT_ADJUST) {
      const reserved = await reservedQtyFor(tx, ctx.companyId, bucket);
      if (nextQty.lt(reserved)) {
        // Reserved and unreserved together give the system figure, which a counter must not see.
        const blind = isBucketBlinded(await loadBlindScopes(tx, ctx), {
          siteId: bucket.siteId,
          locationId: bucket.locationId,
          categoryId: itemById.get(bucket.itemId)!.categoryId,
        });
        throw new LedgerError(409, "stock_reserved", "Part of this stock is reserved for a project", {
          itemId: bucket.itemId,
          siteId: bucket.siteId,
          locationId: bucket.locationId,
          reserved: blind ? null : reserved.toFixed(),
          unreserved: blind ? null : Decimal.max(currentQty.minus(reserved), 0).toFixed(),
          requested: bucket.deltaQty.neg().toFixed(),
        });
      }
    }

    if (
      locked.tracks_pieces &&
      !SPLIT_WEIGHT_AND_PIECES.has(input.type) &&
      (nextPieces === 0) !== nextQty.isZero()
    ) {
      throw new LedgerValidationError(
        "piece_quantity_mismatch",
        "Weight and piece counts must reach zero together for piece-tracked items",
      );
    }

    // Maintain weighted-average bucket cost value (design.md §4.5, rule 4) atomically under the same row lock.
    let runningQty = currentQty;
    let runningCostValue = Decimal.max(new Decimal(locked.cost_value ?? "0"), 0);

    for (let position = 0; position < bucket.lineIndices.length; position += 1) {
      const lineIndex = bucket.lineIndices[position]!;
      const line = resolvedLines[lineIndex]!;
      const nextLineQty = runningQty.plus(line.qty);
      const isFinalBucketLine = position === bucket.lineIndices.length - 1;

      if (line.qty.isPositive()) {
        if (line.unitCost !== null) {
          runningCostValue = runningCostValue.plus(line.qty.mul(line.unitCost));
        }
        runningQty = nextLineQty;
      } else if (line.qty.isNegative()) {
        const outQty = line.qty.neg();
        const hasPositiveCost = runningQty.gt(0) && runningCostValue.gt(0);

        // Reversals of costed incoming receipts carry their original explicit unitCost unless emptying the bucket.
        if (input.type === MovementType.REVERSAL && line.unitCost !== null) {
          const deducted =
            nextLineQty.isZero() && isFinalBucketLine
              ? runningCostValue
              : Decimal.min(runningCostValue, outQty.mul(line.unitCost));
          runningCostValue = Decimal.max(runningCostValue.minus(deducted), 0);
        } else {
          const avgUnitCost = hasPositiveCost ? runningCostValue.div(runningQty) : new Decimal(0);
          if (hasPositiveCost && line.unitCost === null) {
            line.unitCost = avgUnitCost.toDecimalPlaces(COST_VALUE_SCALE, Decimal.ROUND_HALF_UP);
          }
          const deducted =
            nextLineQty.lte(0) && (isFinalBucketLine || nextQty.isZero())
              ? runningCostValue
              : Decimal.min(runningCostValue, outQty.mul(avgUnitCost));
          runningCostValue = Decimal.max(runningCostValue.minus(deducted), 0);
        }

        runningQty = nextLineQty;
      }
    }

    const nextCostValue = nextQty.isZero() ? new Decimal(0) : roundCost(runningCostValue);

    pendingBalanceUpdates.push({
      id: locked.id,
      nextQty: nextQty.toFixed(3),
      nextPieces,
      nextCostValue: nextCostValue.toFixed(COST_VALUE_SCALE),
    });
  }

  let created: MovementRecord;
  try {
    const header = await tx.movement.create({
      data: {
        companyId: ctx.companyId,
        type: input.type,
        reference: input.reference,
        idempotencyKey: input.idempotencyKey,
        reasonCode: input.reasonCode,
        note: input.note,
        userId: ctx.userId,
        approvedBy: input.approvedBy,
        reversesId: input.reversesId,
      },
    });
    const insertedLines = await tx.movementLine.createManyAndReturn({
      data: resolvedLines.map((line) => ({
        companyId: ctx.companyId,
        movementId: header.id,
        itemId: line.itemId,
        siteId: line.siteId,
        locationId: line.locationId,
        grade: line.grade,
        lengthMm: line.lengthMm,
        qty: line.qty.toFixed(3),
        pieces: line.pieces,
        unitCost: line.unitCost === null ? null : line.unitCost.toFixed(4),
      })),
    });
    insertedLines.sort((a, b) => a.id.localeCompare(b.id));
    created = { ...header, lines: insertedLines };
  } catch (err) {
    if (isPrismaError(err, "P2002")) {
      if (isConstraintTarget(err, "idempotency_key")) {
        throw new LedgerConflictError("idempotency_conflict", "Duplicate idempotency key");
      }
      if (isConstraintTarget(err, "reverses_id")) {
        throw new LedgerConflictError("already_reversed", "Movement has already been reversed");
      }
    }
    throw err;
  }

  for (const update of pendingBalanceUpdates) {
    await tx.stockBalance.update({
      where: { id: update.id },
      data: {
        qty: update.nextQty,
        pieces: update.nextPieces,
        costValue: update.nextCostValue,
        version: { increment: 1 },
      },
    });
  }

  const uniqueItemSites = new Map<string, StockChangedEvent>();
  for (const line of resolvedLines) {
    uniqueItemSites.set(`${line.itemId}:${line.siteId}`, {
      companyId: ctx.companyId,
      itemId: line.itemId,
      siteId: line.siteId,
    });
  }

  return {
    movement: formatMovement(created),
    replayed: false,
    changedEvents: [...uniqueItemSites.values()],
  };
}

/**
 * Creates a new REVERSAL movement that negates the original movement's lines.
 * Original movement and lines are never modified or deleted.
 */
export async function reverseMovement(
  tx: Prisma.TransactionClient,
  ctx: AuthContext,
  movementId: string,
  input: {
    reference?: string;
    idempotencyKey?: string;
    reasonCode?: ReasonCode;
    note?: string;
  } = {},
): Promise<PostMovementResult> {
  assertValidContext(ctx);
  // Checked here as well as in postMovement, so a replayed retry below is refused too.
  if (!MOVEMENT_ROLES[MovementType.REVERSAL].includes(ctx.role)) {
    throw new LedgerForbiddenError(
      "role_not_authorized",
      `Role ${ctx.role} cannot post ${MovementType.REVERSAL} movements`,
    );
  }

  // A retried reversal (same Idempotency-Key) returns the reversal it already made,
  // instead of failing with already_reversed.
  if (input.idempotencyKey) {
    const replay = await tx.movement.findUnique({
      where: {
        companyId_idempotencyKey: { companyId: ctx.companyId, idempotencyKey: input.idempotencyKey },
      },
      include: movementWithLinesInclude,
    });
    if (replay) {
      if (replay.reversesId !== movementId) {
        throw new LedgerConflictError(
          "idempotency_key_reused",
          "This Idempotency-Key was already used for a different request",
        );
      }
      return { movement: formatMovement(replay), replayed: true, changedEvents: [] };
    }
  }

  const original = await tx.movement.findUnique({
    where: { id_companyId: { id: movementId, companyId: ctx.companyId } },
    include: movementWithLinesInclude,
  });
  if (!original) {
    throw new LedgerNotFoundError(`Movement ${movementId} not found`);
  }
  if (original.type === MovementType.REVERSAL) {
    throw new LedgerConflictError("cannot_reverse_reversal", "A reversal movement cannot itself be reversed");
  }
  // Reversing one step would leave the transfer's own status and quantities wrong.
  if (
    original.type === MovementType.TRANSFER_OUT ||
    original.type === MovementType.TRANSFER_IN ||
    original.type === MovementType.TRANSFER_SHORT
  ) {
    throw new LedgerConflictError(
      "cannot_reverse_transfer",
      "A transfer cannot be reversed. Send the stock back with a new transfer, or correct it with a count",
    );
  }

  const existingReversal = await tx.movement.findUnique({
    where: { reversesId_companyId: { reversesId: original.id, companyId: ctx.companyId } },
    select: { id: true },
  });
  if (existingReversal) {
    throw new LedgerConflictError("already_reversed", "Movement has already been reversed");
  }

  return postMovement(tx, ctx, {
    type: MovementType.REVERSAL,
    reversesId: original.id,
    reference: input.reference ?? original.reference ?? undefined,
    idempotencyKey: input.idempotencyKey,
    reasonCode: input.reasonCode,
    note: input.note,
    lines: original.lines.map((line) => ({
      itemId: line.itemId,
      siteId: line.siteId,
      locationId: line.locationId,
      grade: line.grade,
      lengthMm: line.lengthMm,
      qty: new Decimal(line.qty.toString()).neg().toFixed(),
      pieces: line.pieces === null ? undefined : -line.pieces,
      unitCost: line.unitCost === null ? undefined : new Decimal(line.unitCost.toString()).toFixed(),
    })),
  });
}

/**
 * Derives stock on hand directly by summing signed movement_line quantities per bucket
 * (`SUM(qty)`), scoped strictly to `ctx.companyId` and separating GOOD, SECONDS, and SCRAP.
 * Per BRD R2, every authenticated user may view stock across all sites in their company;
 * foreign, nonexistent, or mismatched products/sites/locations return 404.
 */
export async function getStockOnHand(
  tx: Prisma.TransactionClient,
  ctx: AuthContext,
  query: StockQuery,
  options: StockReadOptions = {},
): Promise<StockOnHandResult> {
  assertValidContext(ctx);

  const item = await tx.item.findUnique({
    where: { id_companyId: { id: query.productId, companyId: ctx.companyId } },
    select: { id: true, code: true, name: true, baseUnit: true, tracksPieces: true, categoryId: true },
  });
  if (!item) {
    throw new LedgerNotFoundError(`Item ${query.productId} not found`);
  }
  const itemDto = {
    id: item.id,
    code: item.code,
    name: item.name,
    baseUnit: item.baseUnit,
    tracksPieces: item.tracksPieces,
  };

  if (query.siteId) {
    const targetSite = await tx.site.findUnique({
      where: { id_companyId: { id: query.siteId, companyId: ctx.companyId } },
      select: { id: true },
    });
    if (!targetSite) {
      throw new LedgerNotFoundError(`Site ${query.siteId} not found`);
    }
  }

  if (query.locationId) {
    const targetLocation = await tx.location.findUnique({
      where: { id_companyId: { id: query.locationId, companyId: ctx.companyId } },
      select: { id: true, siteId: true },
    });
    if (!targetLocation) {
      throw new LedgerNotFoundError(`Location ${query.locationId} not found`);
    }
    if (query.siteId && targetLocation.siteId !== query.siteId) {
      throw new LedgerNotFoundError(`Location ${query.locationId} not found at site ${query.siteId}`);
    }
  }

  const siteFilter = query.siteId
    ? Prisma.sql`AND "site_id" = ${query.siteId}`
    : Prisma.empty;
  const locationFilter = query.locationId
    ? Prisma.sql`AND "location_id" = ${query.locationId}`
    : Prisma.empty;
  const gradeFilter = query.grade
    ? Prisma.sql`AND "grade" = ${query.grade}::"StockGrade"`
    : Prisma.empty;

  const rows = await tx.$queryRaw<LedgerSumRow[]>`
    SELECT
      "item_id",
      "site_id",
      "location_id",
      "grade",
      "length_mm",
      SUM("qty")::text AS "qty",
      COALESCE(SUM("pieces"), 0)::int AS "pieces"
    FROM "movement_line"
    WHERE "company_id" = ${ctx.companyId}
      AND "item_id" = ${query.productId}
      ${siteFilter}
      ${locationFilter}
      ${gradeFilter}
    GROUP BY "item_id", "site_id", "location_id", "grade", "length_mm"
    ORDER BY "site_id", "location_id", "grade", "length_mm"
  `;

  const blindScopes = options.skipCountBlinding ? [] : await loadBlindScopes(tx, ctx);
  const siteIds = [...new Set(rows.map((r) => r.site_id))];
  const locationIds = [...new Set(rows.map((r) => r.location_id))];

  const [sites, locations] = await Promise.all([
    siteIds.length > 0
      ? tx.site.findMany({
          where: { companyId: ctx.companyId, id: { in: siteIds } },
          select: { id: true, code: true, name: true, kind: true },
        })
      : Promise.resolve([]),
    locationIds.length > 0
      ? tx.location.findMany({
          where: { companyId: ctx.companyId, id: { in: locationIds } },
          select: { id: true, code: true },
        })
      : Promise.resolve([]),
  ]);

  const siteById = new Map(sites.map((s) => [s.id, s]));
  const locationById = new Map(locations.map((l) => [l.id, l]));

  let available = new Decimal(0);
  let seconds = new Decimal(0);
  let scrap = new Decimal(0);
  let inTransit = new Decimal(0);
  let hiddenBuckets = 0;

  const siteSummaries = new Map<
    string,
    {
      siteId: string;
      siteCode: string;
      siteName: string;
      siteKind: SiteKind;
      good: Decimal;
      seconds: Decimal;
      scrap: Decimal;
    }
  >();

  const buckets: StockBucketDTO[] = [];

  for (const row of rows) {
    const qty = new Decimal(row.qty);
    const site = siteById.get(row.site_id);
    const location = locationById.get(row.location_id);
    if (!site || !location) continue;

    if (
      isBucketBlinded(blindScopes, {
        siteId: row.site_id,
        locationId: row.location_id,
        categoryId: item.categoryId,
      })
    ) {
      hiddenBuckets += 1;
      continue;
    }

    let siteAgg = siteSummaries.get(site.id);
    if (!siteAgg) {
      siteAgg = {
        siteId: site.id,
        siteCode: site.code,
        siteName: site.name,
        siteKind: site.kind,
        good: new Decimal(0),
        seconds: new Decimal(0),
        scrap: new Decimal(0),
      };
      siteSummaries.set(site.id, siteAgg);
    }

    if (row.grade === StockGrade.GOOD) {
      siteAgg.good = siteAgg.good.plus(qty);
      if (site.kind === SiteKind.TRANSIT) {
        inTransit = inTransit.plus(qty);
      } else {
        available = available.plus(qty);
      }
    } else if (row.grade === StockGrade.SECONDS) {
      siteAgg.seconds = siteAgg.seconds.plus(qty);
      seconds = seconds.plus(qty);
    } else {
      siteAgg.scrap = siteAgg.scrap.plus(qty);
      scrap = scrap.plus(qty);
    }

    buckets.push({
      siteId: site.id,
      siteCode: site.code,
      siteName: site.name,
      siteKind: site.kind,
      locationId: location.id,
      locationCode: location.code,
      grade: row.grade,
      lengthMm: row.length_mm,
      qty: qty.toFixed(),
      pieces: row.pieces,
    });
  }

  // Per design.md §4.5 (R35): only GOOD physical stock is ever reported as `available`;
  // SECONDS and SCRAP are always returned separately and never merged into `available`.
  const bySite: SiteStockSummaryDTO[] = [...siteSummaries.values()].map((s) => ({
    siteId: s.siteId,
    siteCode: s.siteCode,
    siteName: s.siteName,
    siteKind: s.siteKind,
    available: s.siteKind === SiteKind.TRANSIT ? "0" : s.good.toFixed(),
    good: s.good.toFixed(),
    seconds: s.seconds.toFixed(),
    scrap: s.scrap.toFixed(),
  }));

  return {
    companyId: ctx.companyId,
    productId: item.id,
    item: itemDto,
    available: available.toFixed(),
    seconds: seconds.toFixed(),
    scrap: scrap.toFixed(),
    inTransit: inTransit.toFixed(),
    bySite,
    buckets,
    hiddenBuckets,
  };
}

export async function listMovements(
  tx: Prisma.TransactionClient,
  ctx: AuthContext,
  filter: { itemId?: string; siteId?: string; type?: MovementType; limit?: number } = {},
): Promise<MovementDTO[]> {
  assertValidContext(ctx);
  const take = Math.min(Math.max(filter.limit ?? 50, 1), 200);

  let readableSiteIds: string[] | null = null;
  if (ctx.role !== UserRole.ADMINISTRATOR) {
    const allowedSites = new Set(ctx.allowedSiteIds ?? []);
    if (filter.siteId) {
      const targetSite = await tx.site.findUnique({
        where: { id_companyId: { id: filter.siteId, companyId: ctx.companyId } },
        select: { id: true, kind: true, active: true },
      });
      if (!targetSite) {
        return [];
      }
      if (!isSiteAuthorizedForActor(ctx, targetSite, allowedSites)) {
        throw new LedgerForbiddenError(
          "site_not_authorized",
          `User is not authorized for site ${filter.siteId}`,
        );
      }
    }
    readableSiteIds = await getReadableSiteIds(tx, ctx);
    if (readableSiteIds.length === 0) {
      return [];
    }
  }

  const lineFilters: Prisma.MovementWhereInput[] = [];
  if (readableSiteIds) {
    lineFilters.push({ lines: { every: { siteId: { in: readableSiteIds } } } });
  }
  if (filter.itemId || filter.siteId) {
    lineFilters.push({ lines: { some: { itemId: filter.itemId, siteId: filter.siteId } } });
  }
  const blindFilter = blindLineFilter(await loadBlindScopes(tx, ctx));
  if (blindFilter) {
    lineFilters.push({ NOT: { lines: { some: blindFilter } } });
  }
  const rows = await tx.movement.findMany({
    where: {
      companyId: ctx.companyId,
      type: filter.type,
      ...(lineFilters.length > 0 ? { AND: lineFilters } : {}),
    },
    include: movementWithLinesInclude,
    orderBy: { seq: "desc" },
    take,
  });
  return rows.map(formatMovement);
}

export async function getMovementById(
  tx: Prisma.TransactionClient,
  ctx: AuthContext,
  movementId: string,
): Promise<MovementDTO> {
  assertValidContext(ctx);
  const row = await tx.movement.findUnique({
    where: { id_companyId: { id: movementId, companyId: ctx.companyId } },
    include: movementWithLinesInclude,
  });
  if (!row) {
    throw new LedgerNotFoundError(`Movement ${movementId} not found`);
  }
  if (ctx.role !== UserRole.ADMINISTRATOR) {
    const allowedSites = new Set(ctx.allowedSiteIds ?? []);
    const lineSiteIds = [...new Set(row.lines.map((line) => line.siteId))];
    const sites =
      lineSiteIds.length > 0
        ? await tx.site.findMany({
            where: { companyId: ctx.companyId, id: { in: lineSiteIds } },
            select: { id: true, kind: true, active: true },
          })
        : [];
    const siteById = new Map(sites.map((s) => [s.id, s]));
    for (const siteId of lineSiteIds) {
      const site = siteById.get(siteId);
      if (!site || !isSiteAuthorizedForActor(ctx, site, allowedSites)) {
        throw new LedgerForbiddenError(
          "site_not_authorized",
          `User is not authorized for site ${siteId}`,
        );
      }
    }
  }

  const blindFilter = blindLineFilter(await loadBlindScopes(tx, ctx));
  if (blindFilter) {
    const hidden = await tx.movementLine.count({
      where: { companyId: ctx.companyId, movementId: row.id, ...blindFilter },
    });
    if (hidden > 0) {
      throw new LedgerNotFoundError(`Movement ${movementId} not found`);
    }
  }

  return formatMovement(row);
}

/**
 * Verifies that every bucket in `stock_balance` matches `SUM(movement_line)` for the company.
 */
export async function reconcileStockBalances(
  tx: Prisma.TransactionClient,
  companyId: string,
  itemId?: string,
): Promise<{
  matched: boolean;
  checkedBuckets: number;
  mismatches: Array<{
    itemId: string;
    siteId: string;
    locationId: string;
    grade: StockGrade;
    lengthMm: number;
    ledgerQty: string;
    balanceQty: string;
    ledgerPieces: number;
    balancePieces: number;
  }>;
}> {
  const itemFilter = itemId ? Prisma.sql`AND "item_id" = ${itemId}` : Prisma.empty;
  const ledgerRows = await tx.$queryRaw<LedgerSumRow[]>`
    SELECT
      "item_id",
      "site_id",
      "location_id",
      "grade",
      "length_mm",
      SUM("qty")::text AS "qty",
      COALESCE(SUM("pieces"), 0)::int AS "pieces"
    FROM "movement_line"
    WHERE "company_id" = ${companyId}
      ${itemFilter}
    GROUP BY "item_id", "site_id", "location_id", "grade", "length_mm"
  `;

  const balances = await tx.stockBalance.findMany({
    where: { companyId, itemId },
  });

  const ledgerByKey = new Map(
    ledgerRows.map((r) => [
      bucketKey(r.item_id, r.site_id, r.location_id, r.grade, r.length_mm),
      r,
    ]),
  );
  const balanceByKey = new Map(
    balances.map((b) => [
      bucketKey(b.itemId, b.siteId, b.locationId, b.grade, b.lengthMm),
      b,
    ]),
  );

  const allKeys = new Set([...ledgerByKey.keys(), ...balanceByKey.keys()]);
  const mismatches: Array<{
    itemId: string;
    siteId: string;
    locationId: string;
    grade: StockGrade;
    lengthMm: number;
    ledgerQty: string;
    balanceQty: string;
    ledgerPieces: number;
    balancePieces: number;
  }> = [];

  for (const key of allKeys) {
    const ledger = ledgerByKey.get(key);
    const balance = balanceByKey.get(key);
    const ledgerQty = ledger ? new Decimal(ledger.qty) : new Decimal(0);
    const balanceQty = balance ? new Decimal(balance.qty.toString()) : new Decimal(0);
    const ledgerPieces = ledger?.pieces ?? 0;
    const balancePieces = balance?.pieces ?? 0;

    if (!ledgerQty.eq(balanceQty) || ledgerPieces !== balancePieces) {
      mismatches.push({
        itemId: ledger?.item_id ?? balance!.itemId,
        siteId: ledger?.site_id ?? balance!.siteId,
        locationId: ledger?.location_id ?? balance!.locationId,
        grade: ledger?.grade ?? balance!.grade,
        lengthMm: ledger?.length_mm ?? balance!.lengthMm,
        ledgerQty: ledgerQty.toFixed(),
        balanceQty: balanceQty.toFixed(),
        ledgerPieces,
        balancePieces,
      });
    }
  }

  return {
    matched: mismatches.length === 0,
    checkedBuckets: allKeys.size,
    mismatches,
  };
}
