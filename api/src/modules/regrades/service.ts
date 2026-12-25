import { randomUUID } from "node:crypto";
import { Decimal } from "decimal.js";
import {
  MovementType,
  Prisma,
  RegradeStatus,
  SiteKind,
  StockGrade,
  UserRole,
  type PrismaClient,
} from "../../generated/prisma/client.js";
import { isBucketBlinded, loadBlindScopes } from "../ledger/count-scope.js";
import {
  postMovement,
  reservedQtyFor,
  runLedgerTransaction,
} from "../ledger/service.js";
import {
  InsufficientStockError,
  LedgerError,
  parseExactDecimal,
  type AuthContext,
  type MovementDTO,
  type ReasonCode,
} from "../ledger/types.js";
import {
  REGRADE_APPROVE_ROLES,
  REGRADE_BOX_THRESHOLD,
  REGRADE_COST_THRESHOLD,
  REGRADE_CREATE_ROLES,
  REGRADE_KG_THRESHOLD,
  REGRADE_READ_ROLES,
  RegradeError,
  type ApproveRegradeResult,
  type CreateRegradeInput,
  type CreateRegradeResult,
  type ListRegradesInput,
  type RegradeRequestDTO,
  type RejectRegradeInput,
} from "./types.js";

const COST_SCALE = 4;
const QTY_SCALE = 3;

const regradeInclude = {
  site: { select: { code: true, name: true } },
  location: { select: { code: true } },
  item: { select: { code: true, name: true, baseUnit: true, tracksPieces: true } },
  requester: { select: { name: true } },
  approver: { select: { name: true } },
  rejecter: { select: { name: true } },
} satisfies Prisma.RegradeRequestInclude;

type RegradeRecord = Prisma.RegradeRequestGetPayload<{ include: typeof regradeInclude }>;

interface LockedRegradeRow {
  id: string;
  company_id: string;
  site_id: string;
  location_id: string;
  item_id: string;
  from_grade: StockGrade;
  to_grade: StockGrade;
  length_mm: number;
  qty: string;
  pieces: number | null;
  reason_code: string;
  note: string | null;
  status: RegradeStatus;
}

interface LockedGoodBalanceRow {
  id: string;
  qty: string;
  pieces: number;
  cost_value: string;
}

type ItemWithUnits = Prisma.ItemGetPayload<{
  include: { units: true };
}>;

function asRegradeError(err: unknown): unknown {
  return err instanceof LedgerError
    ? new RegradeError(err.status, err.code, err.message, err.details)
    : err;
}

function assertValidContext(ctx: AuthContext): void {
  if (!ctx.companyId || !ctx.userId || !ctx.role) {
    throw new RegradeError(401, "unauthorized", "Authentication context is incomplete");
  }
}

function exceedsAnyThreshold(
  boxQty: Decimal | null,
  kgQty: Decimal | null,
  costValue: Decimal,
): boolean {
  return (
    (boxQty !== null && boxQty.gt(REGRADE_BOX_THRESHOLD)) ||
    (kgQty !== null && kgQty.gt(REGRADE_KG_THRESHOLD)) ||
    costValue.gt(REGRADE_COST_THRESHOLD)
  );
}

function formatRegrade(row: RegradeRecord): RegradeRequestDTO {
  const boxDec = row.boxQty === null ? null : new Decimal(row.boxQty.toString());
  const kgDec = row.kgQty === null ? null : new Decimal(row.kgQty.toString());
  const costDec = new Decimal(row.costValue.toString());
  return {
    id: row.id,
    companyId: row.companyId,
    siteId: row.siteId,
    siteCode: row.site.code,
    siteName: row.site.name,
    locationId: row.locationId,
    locationCode: row.location.code,
    itemId: row.itemId,
    itemCode: row.item.code,
    itemName: row.item.name,
    baseUnit: row.item.baseUnit,
    tracksPieces: row.item.tracksPieces,
    fromGrade: row.fromGrade,
    toGrade: row.toGrade,
    lengthMm: row.lengthMm,
    qty: new Decimal(row.qty.toString()).toFixed(),
    pieces: row.pieces,
    reasonCode: row.reasonCode,
    note: row.note,
    boxQty: boxDec === null ? null : boxDec.toFixed(),
    kgQty: kgDec === null ? null : kgDec.toFixed(),
    costValue: costDec.toFixed(COST_SCALE),
    requiresAdminApproval: exceedsAnyThreshold(boxDec, kgDec, costDec),
    status: row.status,
    requestedBy: row.requestedBy,
    requestedByName: row.requester.name,
    approvedBy: row.approvedBy,
    approvedByName: row.approver?.name ?? null,
    rejectedBy: row.rejectedBy,
    rejectedByName: row.rejecter?.name ?? null,
    approvedAt: row.approvedAt ? row.approvedAt.toISOString() : null,
    rejectedAt: row.rejectedAt ? row.rejectedAt.toISOString() : null,
    rejectionReason: row.rejectionReason,
    movementId: row.movementId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Converts user-entered quantity/unit to base units and computes applicable
 * BOX and KG quantities for Rule 7 threshold evaluation without premature rounding.
 */
export function resolveQuantityAndThresholds(
  item: ItemWithUnits,
  rawQty: string | number,
  unitCode: string | undefined,
  rawPieces: number | undefined,
  lengthMm: number,
): {
  baseQty: Decimal;
  pieces: number | null;
  boxQty: Decimal | null;
  kgQty: Decimal | null;
} {
  let parsedQty: Decimal;
  try {
    parsedQty = parseExactDecimal(rawQty, {
      allowNegative: false,
      allowZero: false,
      maxScale: QTY_SCALE,
      field: "qty",
    });
  } catch (err) {
    throw asRegradeError(err);
  }

  if (rawPieces !== undefined && (!Number.isInteger(rawPieces) || rawPieces <= 0)) {
    throw new RegradeError(400, "invalid_pieces", "pieces must be a positive whole number");
  }
  if (!Number.isInteger(lengthMm) || lengthMm < 0) {
    throw new RegradeError(400, "invalid_length", "lengthMm must be a non-negative integer");
  }

  const enteredUnit = unitCode?.trim().toUpperCase() || item.baseUnit;
  let baseQty: Decimal;
  let resolvedPieces: number | null = rawPieces ?? null;

  if (enteredUnit === item.baseUnit) {
    baseQty = parsedQty;
  } else {
    const itemUnit = item.units.find((u) => u.unitCode === enteredUnit);
    if (!itemUnit) {
      throw new RegradeError(422, "unit_not_allowed", `${enteredUnit} is not a unit of item ${item.code}`);
    }
    if (itemUnit.basePerUnit !== null) {
      baseQty = parsedQty.mul(itemUnit.basePerUnit.toString());
    } else if (itemUnit.piecesPerUnit !== null) {
      const convertedPieces = parsedQty.mul(itemUnit.piecesPerUnit);
      const effectiveLength = lengthMm || item.lengthMm;
      if (
        !convertedPieces.isInteger() ||
        !item.tracksPieces ||
        item.kgPerM === null ||
        !effectiveLength
      ) {
        throw new RegradeError(
          422,
          "unit_not_convertible",
          `Cannot convert ${enteredUnit} for item ${item.code}; enter it in ${item.baseUnit}`,
        );
      }
      if (rawPieces !== undefined && rawPieces !== convertedPieces.toNumber()) {
        throw new RegradeError(422, "pieces_mismatch", "pieces do not match the unit entered");
      }
      baseQty = convertedPieces.mul(item.kgPerM.toString()).mul(effectiveLength).div(1000);
      resolvedPieces = convertedPieces.toNumber();
    } else {
      throw new RegradeError(
        422,
        "unit_not_convertible",
        `Cannot convert ${enteredUnit} for item ${item.code}; enter it in ${item.baseUnit}`,
      );
    }
  }

  if (baseQty.decimalPlaces() > QTY_SCALE) {
    throw new RegradeError(
      422,
      "rounding_not_allowed",
      `That quantity needs rounding; enter it in ${item.baseUnit}`,
    );
  }
  if (!baseQty.gt(0)) {
    throw new RegradeError(400, "invalid_quantity", "Quantity must be more than 0");
  }

  if (!item.tracksPieces && resolvedPieces !== null) {
    throw new RegradeError(400, "piece_quantity_mismatch", `Item ${item.id} does not track pieces`);
  }
  if (item.tracksPieces && resolvedPieces === null) {
    throw new RegradeError(
      400,
      "pieces_required",
      `Item ${item.id} is counted in pieces as well as weight, so pieces is required`,
    );
  }

  let boxQty: Decimal | null = null;
  if (item.baseUnit === "BOX") {
    boxQty = baseQty;
  } else if (enteredUnit === "BOX") {
    boxQty = parsedQty;
  } else {
    const boxUnit = item.units.find((u) => u.unitCode === "BOX");
    if (boxUnit?.basePerUnit !== null && boxUnit?.basePerUnit !== undefined) {
      const factor = new Decimal(boxUnit.basePerUnit.toString());
      if (factor.gt(0)) boxQty = baseQty.div(factor);
    } else if (
      boxUnit?.piecesPerUnit !== null &&
      boxUnit?.piecesPerUnit !== undefined &&
      boxUnit.piecesPerUnit > 0 &&
      resolvedPieces !== null
    ) {
      boxQty = new Decimal(resolvedPieces).div(boxUnit.piecesPerUnit);
    }
  }

  let kgQty: Decimal | null = null;
  if (item.baseUnit === "KG") {
    kgQty = baseQty;
  } else if (enteredUnit === "KG") {
    kgQty = parsedQty;
  } else {
    const kgUnit = item.units.find((u) => u.unitCode === "KG");
    if (kgUnit?.basePerUnit !== null && kgUnit?.basePerUnit !== undefined) {
      const factor = new Decimal(kgUnit.basePerUnit.toString());
      if (factor.gt(0)) kgQty = baseQty.div(factor);
    } else if (
      kgUnit?.piecesPerUnit !== null &&
      kgUnit?.piecesPerUnit !== undefined &&
      kgUnit.piecesPerUnit > 0 &&
      resolvedPieces !== null
    ) {
      kgQty = new Decimal(resolvedPieces).div(kgUnit.piecesPerUnit);
    } else if (item.baseUnit === "M" && item.kgPerM !== null) {
      const weightPerMetre = new Decimal(item.kgPerM.toString());
      if (weightPerMetre.gt(0)) kgQty = baseQty.mul(weightPerMetre);
    }
  }

  return { baseQty, pieces: resolvedPieces, boxQty, kgQty };
}

async function lockGoodBucketAndEvaluateCost(
  tx: Prisma.TransactionClient,
  ctx: AuthContext,
  bucket: {
    itemId: string;
    categoryId: string;
    siteId: string;
    locationId: string;
    lengthMm: number;
    tracksPieces: boolean;
  },
  baseQty: Decimal,
  pieces: number | null,
): Promise<{
  affectedCostValue: Decimal;
  carriedUnitCost: Decimal | null;
}> {
  const rows = await tx.$queryRaw<LockedGoodBalanceRow[]>`
    SELECT "id", "qty"::text AS "qty", "pieces", "cost_value"::text AS "cost_value"
    FROM "stock_balance"
    WHERE "company_id" = ${ctx.companyId}
      AND "item_id" = ${bucket.itemId}
      AND "site_id" = ${bucket.siteId}
      AND "location_id" = ${bucket.locationId}
      AND "grade" = 'GOOD'::"StockGrade"
      AND "length_mm" = ${bucket.lengthMm}
    FOR UPDATE
  `;
  const locked = rows[0];
  const currentQty = new Decimal(locked?.qty ?? "0");
  const currentPieces = locked?.pieces ?? 0;

  if (!locked || currentQty.lt(baseQty) || (bucket.tracksPieces && currentPieces < (pieces ?? 0))) {
    const blind = isBucketBlinded(await loadBlindScopes(tx, ctx), {
      siteId: bucket.siteId,
      locationId: bucket.locationId,
      categoryId: bucket.categoryId,
    });
    throw asRegradeError(
      new InsufficientStockError({
        itemId: bucket.itemId,
        siteId: bucket.siteId,
        locationId: bucket.locationId,
        grade: StockGrade.GOOD,
        lengthMm: bucket.lengthMm,
        available: blind ? null : currentQty.toFixed(),
        requested: baseQty.toFixed(),
      }),
    );
  }

  const nextQty = currentQty.minus(baseQty);
  const nextPieces = currentPieces - (pieces ?? 0);

  const reserved = await reservedQtyFor(tx, ctx.companyId, {
    itemId: bucket.itemId,
    siteId: bucket.siteId,
    locationId: bucket.locationId,
    grade: StockGrade.GOOD,
    lengthMm: bucket.lengthMm,
  });
  if (nextQty.lt(reserved)) {
    const blind = isBucketBlinded(await loadBlindScopes(tx, ctx), {
      siteId: bucket.siteId,
      locationId: bucket.locationId,
      categoryId: bucket.categoryId,
    });
    throw new RegradeError(409, "stock_reserved", "Part of this stock is reserved for a project", {
      itemId: bucket.itemId,
      siteId: bucket.siteId,
      locationId: bucket.locationId,
      reserved: blind ? null : reserved.toFixed(),
      unreserved: blind ? null : Decimal.max(currentQty.minus(reserved), 0).toFixed(),
      requested: baseQty.toFixed(),
    });
  }

  if (bucket.tracksPieces && (nextPieces === 0) !== nextQty.isZero()) {
    throw new RegradeError(
      400,
      "piece_quantity_mismatch",
      "Weight and piece counts must reach zero together for piece-tracked items",
    );
  }

  const currentCostValue = Decimal.max(new Decimal(locked.cost_value ?? "0"), 0);
  const hasPositiveCost = currentQty.gt(0) && currentCostValue.gt(0);
  const avgUnitCost = hasPositiveCost ? currentCostValue.div(currentQty) : new Decimal(0);
  const affectedCostValue = !hasPositiveCost
    ? new Decimal(0)
    : nextQty.isZero()
      ? currentCostValue
      : baseQty.mul(avgUnitCost).toDecimalPlaces(COST_SCALE, Decimal.ROUND_HALF_UP);
  const carriedUnitCost = hasPositiveCost
    ? (nextQty.isZero() ? currentCostValue.div(baseQty) : avgUnitCost).toDecimalPlaces(
        COST_SCALE,
        Decimal.ROUND_HALF_UP,
      )
    : null;

  return { affectedCostValue, carriedUnitCost };
}

async function assertActiveActor(tx: Prisma.TransactionClient, ctx: AuthContext): Promise<void> {
  const actor = await tx.appUser.findUnique({
    where: { id_companyId: { id: ctx.userId, companyId: ctx.companyId } },
    select: { id: true, active: true },
  });
  if (!actor) throw new RegradeError(404, "actor_not_found", "Actor not found");
  if (!actor.active) throw new RegradeError(403, "user_inactive", "Inactive users cannot access regrades");
}

function buildPairedRegradeLines(params: {
  itemId: string;
  siteId: string;
  locationId: string;
  toGrade: StockGrade;
  lengthMm: number;
  qty: Decimal;
  pieces: number | null;
  carriedUnitCost: Decimal | null;
}) {
  return [
    {
      itemId: params.itemId,
      siteId: params.siteId,
      locationId: params.locationId,
      grade: StockGrade.GOOD,
      lengthMm: params.lengthMm,
      qty: params.qty.neg().toFixed(QTY_SCALE),
      pieces: params.pieces === null ? undefined : -params.pieces,
    },
    {
      itemId: params.itemId,
      siteId: params.siteId,
      locationId: params.locationId,
      grade: params.toGrade,
      lengthMm: params.lengthMm,
      qty: params.qty.toFixed(QTY_SCALE),
      pieces: params.pieces === null ? undefined : params.pieces,
      unitCost: params.carriedUnitCost ? params.carriedUnitCost.toFixed(COST_SCALE) : undefined,
    },
  ];
}

export async function createRegradeRequest(
  prisma: PrismaClient,
  ctx: AuthContext,
  input: CreateRegradeInput,
): Promise<CreateRegradeResult> {
  assertValidContext(ctx);
  if (!REGRADE_CREATE_ROLES.includes(ctx.role)) {
    throw new RegradeError(
      403,
      "role_not_authorized",
      `Role ${ctx.role} cannot submit regrade requests`,
    );
  }
  if (input.fromGrade && input.fromGrade !== StockGrade.GOOD) {
    throw new RegradeError(400, "invalid_grade", "Regrades must start from GOOD stock");
  }
  if (input.toGrade !== StockGrade.SECONDS && input.toGrade !== StockGrade.SCRAP) {
    throw new RegradeError(400, "invalid_grade", "Target grade must be SECONDS or SCRAP");
  }
  if (input.reasonCode === "OTHER" && !input.note?.trim()) {
    throw new RegradeError(400, "note_required", 'Reason "OTHER" needs a note (BRD rule 9)');
  }

  const lengthMm = input.lengthMm ?? 0;

  return runLedgerTransaction(prisma, ctx.companyId, async (tx) => {
    await assertActiveActor(tx, ctx);

    const site = await tx.site.findUnique({
      where: { id_companyId: { id: input.siteId, companyId: ctx.companyId } },
      select: { id: true, kind: true, active: true },
    });
    const item = await tx.item.findUnique({
      where: { id_companyId: { id: input.itemId, companyId: ctx.companyId } },
      include: { units: true },
    });

    if (!site) throw new RegradeError(404, "site_not_found", `Site ${input.siteId} not found`);
    if (!site.active) throw new RegradeError(400, "site_inactive", `Site ${input.siteId} is inactive`);
    if (site.kind === SiteKind.TRANSIT) {
      throw new RegradeError(400, "invalid_site", "Transit stock cannot be regraded");
    }
    if (ctx.role !== UserRole.ADMINISTRATOR && !ctx.allowedSiteIds?.includes(site.id)) {
      throw new RegradeError(403, "site_not_authorized", `User is not authorized for site ${site.id}`);
    }

    if (!item) throw new RegradeError(404, "item_not_found", `Item ${input.itemId} not found`);
    if (!item.active) throw new RegradeError(400, "item_inactive", `Item ${input.itemId} is inactive`);

    let locationId: string;
    if (input.locationId) {
      const loc = await tx.location.findUnique({
        where: { id_companyId: { id: input.locationId, companyId: ctx.companyId } },
        select: { id: true, siteId: true, active: true },
      });
      if (!loc || loc.siteId !== site.id) {
        throw new RegradeError(404, "location_not_found", `Location ${input.locationId} not found at site ${site.id}`);
      }
      if (!loc.active) {
        throw new RegradeError(400, "location_inactive", `Location ${input.locationId} is inactive`);
      }
      locationId = loc.id;
    } else {
      const mainLoc = await tx.location.findFirst({
        where: { companyId: ctx.companyId, siteId: site.id, code: "MAIN", active: true },
        select: { id: true },
      });
      if (!mainLoc) {
        throw new RegradeError(400, "default_location_missing", `Site ${site.id} has no active MAIN location`);
      }
      locationId = mainLoc.id;
    }

    const { baseQty, pieces, boxQty, kgQty } = resolveQuantityAndThresholds(
      item,
      input.qty,
      input.unit,
      input.pieces,
      lengthMm,
    );

    if (input.idempotencyKey) {
      const existing = await tx.regradeRequest.findUnique({
        where: {
          companyId_idempotencyKey: {
            companyId: ctx.companyId,
            idempotencyKey: input.idempotencyKey,
          },
        },
        include: regradeInclude,
      });
      if (existing) {
        const matches =
          existing.itemId === item.id &&
          existing.siteId === site.id &&
          existing.locationId === locationId &&
          existing.toGrade === input.toGrade &&
          existing.lengthMm === lengthMm &&
          new Decimal(existing.qty.toString()).eq(baseQty) &&
          existing.pieces === pieces &&
          existing.reasonCode === input.reasonCode &&
          (existing.note ?? null) === (input.note?.trim() ?? null);
        if (!matches) {
          throw new RegradeError(
            409,
            "idempotency_conflict",
            "This Idempotency-Key was already used for a different regrade request",
          );
        }
        return {
          regrade: formatRegrade(existing),
          movement: null,
          replayed: true,
          changedEvents: [],
        };
      }
    }

    const { affectedCostValue, carriedUnitCost } = await lockGoodBucketAndEvaluateCost(
      tx,
      ctx,
      {
        itemId: item.id,
        categoryId: item.categoryId,
        siteId: site.id,
        locationId,
        lengthMm,
        tracksPieces: item.tracksPieces,
      },
      baseQty,
      pieces,
    );

    const requiresAdminApproval = exceedsAnyThreshold(boxQty, kgQty, affectedCostValue);
    const autoApprove = ctx.role === UserRole.ADMINISTRATOR || !requiresAdminApproval;
    const regradeId = randomUUID();
    const trimmedNote = input.note?.trim() ?? null;

    let movement: MovementDTO | null = null;
    let changedEvents: CreateRegradeResult["changedEvents"] = [];
    let approvedAt: Date | null = null;

    if (autoApprove) {
      try {
        const posted = await postMovement(tx, ctx, {
          type: MovementType.REGRADE,
          reference: `REGRADE-${regradeId}`,
          idempotencyKey: `regrade:${regradeId}`,
          reasonCode: input.reasonCode,
          note: trimmedNote ?? undefined,
          approvedBy: ctx.userId,
          lines: buildPairedRegradeLines({
            itemId: item.id,
            siteId: site.id,
            locationId,
            toGrade: input.toGrade,
            lengthMm,
            qty: baseQty,
            pieces,
            carriedUnitCost,
          }),
        });
        movement = posted.movement;
        changedEvents = posted.changedEvents;
        approvedAt = new Date();
      } catch (err) {
        throw asRegradeError(err);
      }
    }

    const created = await tx.regradeRequest.create({
      data: {
        id: regradeId,
        companyId: ctx.companyId,
        siteId: site.id,
        locationId,
        itemId: item.id,
        fromGrade: StockGrade.GOOD,
        toGrade: input.toGrade,
        lengthMm,
        qty: baseQty.toFixed(QTY_SCALE),
        pieces,
        reasonCode: input.reasonCode,
        note: trimmedNote,
        boxQty: boxQty === null ? null : boxQty.toDecimalPlaces(QTY_SCALE, Decimal.ROUND_HALF_UP).toFixed(QTY_SCALE),
        kgQty: kgQty === null ? null : kgQty.toDecimalPlaces(QTY_SCALE, Decimal.ROUND_HALF_UP).toFixed(QTY_SCALE),
        costValue: affectedCostValue.toFixed(COST_SCALE),
        status: autoApprove ? RegradeStatus.APPROVED : RegradeStatus.PENDING,
        requestedBy: ctx.userId,
        approvedBy: autoApprove ? ctx.userId : null,
        approvedAt,
        movementId: movement?.id ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
      },
      include: regradeInclude,
    });

    return {
      regrade: formatRegrade(created),
      movement,
      replayed: false,
      changedEvents,
    };
  }).catch((err) => {
    throw asRegradeError(err);
  });
}

export async function listRegrades(
  prisma: PrismaClient,
  ctx: AuthContext,
  filter: ListRegradesInput = {},
): Promise<RegradeRequestDTO[]> {
  assertValidContext(ctx);
  if (!REGRADE_READ_ROLES.includes(ctx.role)) {
    throw new RegradeError(403, "role_not_authorized", `Role ${ctx.role} cannot read regrade requests`);
  }

  const isCompanyWideReader = ctx.role === UserRole.ADMINISTRATOR || ctx.role === UserRole.VIEWER;
  const allowedSites = ctx.allowedSiteIds ?? [];

  return runLedgerTransaction(prisma, ctx.companyId, async (tx) => {
    if (filter.siteId) {
      const targetSite = await tx.site.findUnique({
        where: { id_companyId: { id: filter.siteId, companyId: ctx.companyId } },
        select: { id: true },
      });
      if (!targetSite) {
        throw new RegradeError(404, "site_not_found", `Site ${filter.siteId} not found`);
      }
      if (!isCompanyWideReader && !allowedSites.includes(targetSite.id)) {
        throw new RegradeError(403, "site_not_authorized", `User is not authorized for site ${filter.siteId}`);
      }
    } else if (!isCompanyWideReader && allowedSites.length === 0) {
      return [];
    }

    const rows = await tx.regradeRequest.findMany({
      where: {
        companyId: ctx.companyId,
        ...(filter.status ? { status: filter.status } : {}),
        ...(filter.itemId ? { itemId: filter.itemId } : {}),
        ...(filter.siteId
          ? { siteId: filter.siteId }
          : !isCompanyWideReader
            ? { siteId: { in: [...allowedSites] } }
            : {}),
      },
      include: regradeInclude,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: filter.limit ?? 50,
    });
    return rows.map(formatRegrade);
  }).catch((err) => {
    throw asRegradeError(err);
  });
}

export async function getRegradeById(
  prisma: PrismaClient,
  ctx: AuthContext,
  regradeId: string,
): Promise<RegradeRequestDTO> {
  assertValidContext(ctx);
  if (!REGRADE_READ_ROLES.includes(ctx.role)) {
    throw new RegradeError(403, "role_not_authorized", `Role ${ctx.role} cannot read regrade requests`);
  }

  return runLedgerTransaction(prisma, ctx.companyId, async (tx) => {
    const row = await tx.regradeRequest.findUnique({
      where: { id_companyId: { id: regradeId, companyId: ctx.companyId } },
      include: regradeInclude,
    });
    if (!row) {
      throw new RegradeError(404, "regrade_not_found", `Regrade request ${regradeId} not found`);
    }
    const isCompanyWideReader = ctx.role === UserRole.ADMINISTRATOR || ctx.role === UserRole.VIEWER;
    if (!isCompanyWideReader && !ctx.allowedSiteIds?.includes(row.siteId)) {
      throw new RegradeError(403, "site_not_authorized", `User is not authorized for site ${row.siteId}`);
    }
    return formatRegrade(row);
  }).catch((err) => {
    throw asRegradeError(err);
  });
}

async function lockPendingRegrade(
  tx: Prisma.TransactionClient,
  companyId: string,
  regradeId: string,
): Promise<LockedRegradeRow> {
  const rows = await tx.$queryRaw<LockedRegradeRow[]>`
    SELECT
      "id", "company_id", "site_id", "location_id", "item_id",
      "from_grade", "to_grade", "length_mm", "qty"::text AS "qty", "pieces",
      "reason_code", "note", "status"
    FROM "regrade_request"
    WHERE "id" = ${regradeId} AND "company_id" = ${companyId}
    FOR UPDATE
  `;
  const row = rows[0];
  if (!row) {
    throw new RegradeError(404, "regrade_not_found", `Regrade request ${regradeId} not found`);
  }
  return row;
}

export async function approveRegrade(
  prisma: PrismaClient,
  ctx: AuthContext,
  regradeId: string,
): Promise<ApproveRegradeResult> {
  assertValidContext(ctx);
  if (!REGRADE_APPROVE_ROLES.includes(ctx.role)) {
    throw new RegradeError(
      403,
      "role_not_authorized",
      "Only an administrator can approve pending regrade requests",
    );
  }

  return runLedgerTransaction(prisma, ctx.companyId, async (tx) => {
    await assertActiveActor(tx, ctx);
    const reqRow = await lockPendingRegrade(tx, ctx.companyId, regradeId);

    if (reqRow.status !== RegradeStatus.PENDING) {
      throw new RegradeError(
        409,
        "regrade_not_pending",
        `Regrade request ${regradeId} is already ${reqRow.status}`,
      );
    }

    const site = await tx.site.findUnique({
      where: { id_companyId: { id: reqRow.site_id, companyId: ctx.companyId } },
      select: { id: true, kind: true, active: true },
    });
    const location = await tx.location.findUnique({
      where: { id_companyId: { id: reqRow.location_id, companyId: ctx.companyId } },
      select: { id: true, siteId: true, active: true },
    });
    const item = await tx.item.findUnique({
      where: { id_companyId: { id: reqRow.item_id, companyId: ctx.companyId } },
      select: { id: true, active: true, categoryId: true, tracksPieces: true },
    });

    if (!site || !site.active || site.kind === SiteKind.TRANSIT) {
      throw new RegradeError(400, "site_inactive", `Site ${reqRow.site_id} is inactive or invalid`);
    }
    if (!location || location.siteId !== site.id || !location.active) {
      throw new RegradeError(400, "location_inactive", `Location ${reqRow.location_id} is inactive or invalid`);
    }
    if (!item || !item.active) {
      throw new RegradeError(400, "item_inactive", `Item ${reqRow.item_id} is inactive`);
    }
    if (item.tracksPieces !== (reqRow.pieces !== null)) {
      throw new RegradeError(
        409,
        "item_configuration_changed",
        "Item piece-tracking configuration changed since request was created",
      );
    }

    const baseQty = new Decimal(reqRow.qty);
    const { carriedUnitCost } = await lockGoodBucketAndEvaluateCost(
      tx,
      ctx,
      {
        itemId: item.id,
        categoryId: item.categoryId,
        siteId: site.id,
        locationId: location.id,
        lengthMm: reqRow.length_mm,
        tracksPieces: item.tracksPieces,
      },
      baseQty,
      reqRow.pieces,
    );

    let posted;
    try {
      posted = await postMovement(tx, ctx, {
        type: MovementType.REGRADE,
        reference: `REGRADE-${reqRow.id}`,
        idempotencyKey: `regrade:${reqRow.id}`,
        reasonCode: reqRow.reason_code as ReasonCode,
        note: reqRow.note ?? undefined,
        approvedBy: ctx.userId,
        lines: buildPairedRegradeLines({
          itemId: item.id,
          siteId: site.id,
          locationId: location.id,
          toGrade: reqRow.to_grade,
          lengthMm: reqRow.length_mm,
          qty: baseQty,
          pieces: reqRow.pieces,
          carriedUnitCost,
        }),
      });
    } catch (err) {
      throw asRegradeError(err);
    }

    if (posted.replayed) {
      throw new RegradeError(409, "regrade_already_posted", "Movement for this regrade was already recorded");
    }

    const updated = await tx.regradeRequest.update({
      where: { id_companyId: { id: reqRow.id, companyId: ctx.companyId } },
      data: {
        status: RegradeStatus.APPROVED,
        approvedBy: ctx.userId,
        approvedAt: new Date(),
        movementId: posted.movement.id,
      },
      include: regradeInclude,
    });

    return {
      regrade: formatRegrade(updated),
      movement: posted.movement,
      replayed: false,
      changedEvents: posted.changedEvents,
    };
  }).catch((err) => {
    throw asRegradeError(err);
  });
}

export async function rejectRegrade(
  prisma: PrismaClient,
  ctx: AuthContext,
  regradeId: string,
  input: RejectRegradeInput,
): Promise<RegradeRequestDTO> {
  assertValidContext(ctx);
  if (!REGRADE_APPROVE_ROLES.includes(ctx.role)) {
    throw new RegradeError(
      403,
      "role_not_authorized",
      "Only an administrator can reject pending regrade requests",
    );
  }
  const reason = input.reason.trim();
  if (!reason) {
    throw new RegradeError(400, "invalid_regrade_rejection", "Rejection reason is required");
  }

  return runLedgerTransaction(prisma, ctx.companyId, async (tx) => {
    await assertActiveActor(tx, ctx);
    const reqRow = await lockPendingRegrade(tx, ctx.companyId, regradeId);

    if (reqRow.status !== RegradeStatus.PENDING) {
      throw new RegradeError(
        409,
        "regrade_not_pending",
        `Regrade request ${regradeId} is already ${reqRow.status}`,
      );
    }

    const updated = await tx.regradeRequest.update({
      where: { id_companyId: { id: reqRow.id, companyId: ctx.companyId } },
      data: {
        status: RegradeStatus.REJECTED,
        rejectedBy: ctx.userId,
        rejectedAt: new Date(),
        rejectionReason: reason,
      },
      include: regradeInclude,
    });

    return formatRegrade(updated);
  }).catch((err) => {
    throw asRegradeError(err);
  });
}
