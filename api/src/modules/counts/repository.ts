import {
  CountStatus,
  type CountScope,
  type Prisma,
  type StockGrade,
} from "../../generated/prisma/client.js";

export interface CreateCountData {
  companyId: string;
  siteId: string;
  scope: CountScope;
  locationId: string | null;
  categoryId: string | null;
  countedBy: string;
}

export interface CountDTO {
  id: string;
  siteId: string;
  scope: CountScope;
  locationId: string | null;
  categoryId: string | null;
  status: CountStatus;
  countedBy: string;
}

/** Count header. Holds no quantities, so it is safe to show to the counter. */
export interface CountSummaryDTO {
  id: string;
  siteId: string;
  scope: CountScope;
  locationId: string | null;
  categoryId: string | null;
  status: CountStatus;
  countedBy: string;
  approvedBy: string | null;
  rejectedBy: string | null;
  rejectionReason: string | null;
  createdAt: string;
  submittedAt: string | null;
  approvedAt: string | null;
  rejectedAt: string | null;
  postedAt: string | null;
}

/** What the counter is allowed to see. expectedQty and expectedPieces are never part of it (blind count, R24). */
export interface CountLineDTO {
  id: string;
  countId: string;
  itemId: string;
  locationId: string;
  grade: StockGrade;
  lengthMm: number;
  countedQty: string;
  countedPieces: number | null;
  countedAt: string;
}

/** Full line, including expected quantities. For approvers and for posting only. */
export interface CountLineRecord {
  id: string;
  itemId: string;
  categoryId: string;
  itemCode: string;
  itemName: string;
  tracksPieces: boolean;
  locationId: string;
  locationCode: string;
  grade: StockGrade;
  lengthMm: number;
  expectedQty: string;
  countedQty: string | null;
  expectedPieces: number | null;
  countedPieces: number | null;
  countedAt: Date | null;
}

export interface NewCountLine {
  companyId: string;
  countId: string;
  itemId: string;
  locationId: string;
  grade: StockGrade;
  lengthMm: number;
  expectedQty: string;
  countedQty: string;
  expectedPieces: number | null;
  countedPieces: number | null;
  countedAt: Date;
}

export interface LockedCountRow {
  id: string;
  site_id: string;
  scope: CountScope;
  location_id: string | null;
  category_id: string | null;
  status: CountStatus;
  counted_by: string;
  approved_by: string | null;
}

export interface CountLineKey {
  itemId: string;
  locationId: string;
  grade: StockGrade;
  lengthMm: number;
}

export interface CountListFilter {
  status?: CountStatus;
  siteId?: string;
  countedBy?: string;
  /** Restrict to these sites. Leave undefined for no site restriction. */
  siteIds?: string[];
  limit: number;
}

const summarySelect = {
  id: true,
  siteId: true,
  scope: true,
  locationId: true,
  categoryId: true,
  status: true,
  countedBy: true,
  approvedBy: true,
  rejectedBy: true,
  rejectionReason: true,
  createdAt: true,
  submittedAt: true,
  approvedAt: true,
  rejectedAt: true,
  postedAt: true,
} satisfies Prisma.CountSelect;

type SummaryRow = Prisma.CountGetPayload<{ select: typeof summarySelect }>;

function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

function lengthToInt(value: { toString(): string } | null): number {
  return value === null ? 0 : Number(value.toString());
}

function toSummary(row: SummaryRow): CountSummaryDTO {
  return {
    id: row.id,
    siteId: row.siteId,
    scope: row.scope,
    locationId: row.locationId,
    categoryId: row.categoryId,
    status: row.status,
    countedBy: row.countedBy,
    approvedBy: row.approvedBy,
    rejectedBy: row.rejectedBy,
    rejectionReason: row.rejectionReason,
    createdAt: row.createdAt.toISOString(),
    submittedAt: iso(row.submittedAt),
    approvedAt: iso(row.approvedAt),
    rejectedAt: iso(row.rejectedAt),
    postedAt: iso(row.postedAt),
  };
}

/** Inserts a new OPEN count. Must run inside `withCompany(...)`. No stock ledger writes happen here. */
export async function createOpenCount(
  tx: Prisma.TransactionClient,
  data: CreateCountData,
): Promise<CountDTO> {
  return tx.count.create({
    data: {
      companyId: data.companyId,
      siteId: data.siteId,
      scope: data.scope,
      locationId: data.locationId,
      categoryId: data.categoryId,
      countedBy: data.countedBy,
      status: CountStatus.OPEN,
    },
    select: {
      id: true,
      siteId: true,
      scope: true,
      locationId: true,
      categoryId: true,
      status: true,
      countedBy: true,
    },
  });
}

/**
 * Loads a count of this company and locks its row until the transaction ends,
 * so two requests can never change the same count at once.
 */
export async function lockCountById(
  tx: Prisma.TransactionClient,
  companyId: string,
  countId: string,
): Promise<LockedCountRow | null> {
  const rows = await tx.$queryRaw<LockedCountRow[]>`
    SELECT
      "id",
      "site_id",
      "scope"::text AS "scope",
      "location_id",
      "category_id",
      "status"::text AS "status",
      "counted_by",
      "approved_by"
    FROM "count"
    WHERE "id" = ${countId}
      AND "company_id" = ${companyId}
    FOR UPDATE
  `;
  return rows[0] ?? null;
}

export async function findCountSummary(
  tx: Prisma.TransactionClient,
  companyId: string,
  countId: string,
): Promise<CountSummaryDTO | null> {
  const row = await tx.count.findUnique({
    where: { id_companyId: { id: countId, companyId } },
    select: summarySelect,
  });
  return row ? toSummary(row) : null;
}

export async function listCounts(
  tx: Prisma.TransactionClient,
  companyId: string,
  filter: CountListFilter,
): Promise<CountSummaryDTO[]> {
  const where: Prisma.CountWhereInput = { companyId };
  if (filter.status) where.status = filter.status;
  if (filter.siteId) where.siteId = filter.siteId;
  if (filter.countedBy) where.countedBy = filter.countedBy;
  if (filter.siteIds) where.AND = [{ siteId: { in: filter.siteIds } }];

  const rows = await tx.count.findMany({
    where,
    select: summarySelect,
    orderBy: { createdAt: "desc" },
    take: filter.limit,
  });
  return rows.map(toSummary);
}

export async function findItemsByIds(
  tx: Prisma.TransactionClient,
  companyId: string,
  itemIds: string[],
): Promise<Array<{ id: string; active: boolean; tracksPieces: boolean; categoryId: string }>> {
  return tx.item.findMany({
    where: { companyId, id: { in: itemIds } },
    select: { id: true, active: true, tracksPieces: true, categoryId: true },
  });
}

/** Only locations that belong to the given site are returned. */
export async function findLocationsAtSite(
  tx: Prisma.TransactionClient,
  companyId: string,
  siteId: string,
  locationIds: string[],
): Promise<Array<{ id: string; active: boolean }>> {
  return tx.location.findMany({
    where: { companyId, siteId, id: { in: locationIds } },
    select: { id: true, active: true },
  });
}

export async function listCountLineKeys(
  tx: Prisma.TransactionClient,
  companyId: string,
  countId: string,
): Promise<CountLineKey[]> {
  const rows = await tx.countLine.findMany({
    where: { companyId, countId },
    select: { itemId: true, locationId: true, grade: true, lengthMm: true },
  });
  return rows.map((r) => ({
    itemId: r.itemId,
    locationId: r.locationId,
    grade: r.grade,
    lengthMm: lengthToInt(r.lengthMm),
  }));
}

const blindLineSelect = {
  id: true,
  countId: true,
  itemId: true,
  locationId: true,
  grade: true,
  lengthMm: true,
  countedQty: true,
  countedPieces: true,
  countedAt: true,
} satisfies Prisma.CountLineSelect;

type BlindLineRow = Prisma.CountLineGetPayload<{ select: typeof blindLineSelect }>;

function toBlindLine(l: BlindLineRow): CountLineDTO {
  return {
    id: l.id,
    countId: l.countId,
    itemId: l.itemId,
    locationId: l.locationId,
    grade: l.grade,
    lengthMm: lengthToInt(l.lengthMm),
    countedQty: l.countedQty === null ? "0" : l.countedQty.toString(),
    countedPieces: l.countedPieces,
    countedAt: (l.countedAt ?? new Date()).toISOString(),
  };
}

/** Inserts count lines and returns them WITHOUT the expected quantities. */
export async function insertCountLines(
  tx: Prisma.TransactionClient,
  rows: NewCountLine[],
): Promise<CountLineDTO[]> {
  const created = await tx.countLine.createManyAndReturn({
    data: rows.map((r) => ({
      companyId: r.companyId,
      countId: r.countId,
      itemId: r.itemId,
      locationId: r.locationId,
      grade: r.grade,
      lengthMm: r.lengthMm === 0 ? null : r.lengthMm,
      expectedQty: r.expectedQty,
      countedQty: r.countedQty,
      expectedPieces: r.expectedPieces,
      countedPieces: r.countedPieces,
      countedAt: r.countedAt,
    })),
    select: blindLineSelect,
  });
  return created.map(toBlindLine);
}

/** The counter's view of the lines. Never selects the expected columns. */
export async function listBlindLines(
  tx: Prisma.TransactionClient,
  companyId: string,
  countId: string,
): Promise<CountLineDTO[]> {
  const rows = await tx.countLine.findMany({
    where: { companyId, countId },
    select: blindLineSelect,
    orderBy: [{ countedAt: "asc" }, { id: "asc" }],
  });
  return rows.map(toBlindLine);
}

/** Lines with expected quantities. Only approvers and the posting step may call this. */
export async function listLineRecords(
  tx: Prisma.TransactionClient,
  companyId: string,
  countId: string,
): Promise<CountLineRecord[]> {
  const rows = await tx.countLine.findMany({
    where: { companyId, countId },
    select: {
      id: true,
      itemId: true,
      locationId: true,
      grade: true,
      lengthMm: true,
      expectedQty: true,
      countedQty: true,
      expectedPieces: true,
      countedPieces: true,
      countedAt: true,
      item: { select: { code: true, name: true, tracksPieces: true, categoryId: true } },
      location: { select: { code: true } },
    },
    orderBy: [{ countedAt: "asc" }, { id: "asc" }],
  });
  return rows.map((r) => ({
    id: r.id,
    itemId: r.itemId,
    categoryId: r.item.categoryId,
    itemCode: r.item.code,
    itemName: r.item.name,
    tracksPieces: r.item.tracksPieces,
    locationId: r.locationId,
    locationCode: r.location.code,
    grade: r.grade,
    lengthMm: lengthToInt(r.lengthMm),
    expectedQty: r.expectedQty.toString(),
    countedQty: r.countedQty === null ? null : r.countedQty.toString(),
    expectedPieces: r.expectedPieces,
    countedPieces: r.countedPieces,
    countedAt: r.countedAt,
  }));
}

/**
 * Makes counting and approving at one site take turns until the transaction ends, so a line's
 * expected figure can never be read while another count's adjustment is being posted.
 */
export async function lockSiteCounts(tx: Prisma.TransactionClient, companyId: string, siteId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`count:${companyId}:${siteId}`}, 0))`;
}

/**
 * The first of these lines whose stock was already adjusted by another count posted after the
 * line was counted. Posting this line too would take the same difference off twice.
 */
export async function findLineAdjustedSince(
  tx: Prisma.TransactionClient,
  companyId: string,
  countId: string,
  records: readonly CountLineRecord[],
): Promise<CountLineRecord | null> {
  if (records.length === 0) return null;
  const others = await tx.countLine.findMany({
    where: {
      companyId,
      countId: { not: countId },
      itemId: { in: [...new Set(records.map((r) => r.itemId))] },
      locationId: { in: [...new Set(records.map((r) => r.locationId))] },
      count: { status: CountStatus.POSTED, postedAt: { not: null } },
    },
    select: {
      itemId: true,
      locationId: true,
      grade: true,
      lengthMm: true,
      expectedQty: true,
      countedQty: true,
      expectedPieces: true,
      countedPieces: true,
      count: { select: { postedAt: true } },
    },
  });
  return (
    records.find((r) =>
      others.some(
        (o) =>
          o.itemId === r.itemId &&
          o.locationId === r.locationId &&
          o.grade === r.grade &&
          lengthToInt(o.lengthMm) === r.lengthMm &&
          r.countedAt !== null &&
          o.count.postedAt! >= r.countedAt &&
          (!o.expectedQty.equals(o.countedQty ?? 0) || (o.expectedPieces ?? 0) !== (o.countedPieces ?? 0)),
      ),
    ) ?? null
  );
}

export async function countLinesByState(
  tx: Prisma.TransactionClient,
  companyId: string,
  countId: string,
): Promise<{ total: number; uncounted: number }> {
  const [total, uncounted] = await Promise.all([
    tx.countLine.count({ where: { companyId, countId } }),
    tx.countLine.count({ where: { companyId, countId, countedQty: null } }),
  ]);
  return { total, uncounted };
}

export async function markSubmitted(
  tx: Prisma.TransactionClient,
  companyId: string,
  countId: string,
): Promise<CountSummaryDTO> {
  const row = await tx.count.update({
    where: { id_companyId: { id: countId, companyId } },
    data: { status: CountStatus.SUBMITTED, submittedAt: new Date() },
    select: summarySelect,
  });
  return toSummary(row);
}

export async function markApprovedAndPosted(
  tx: Prisma.TransactionClient,
  companyId: string,
  countId: string,
  approverId: string,
): Promise<CountSummaryDTO> {
  const row = await tx.count.update({
    where: { id_companyId: { id: countId, companyId } },
    data: {
      status: CountStatus.POSTED,
      approvedBy: approverId,
      approvedAt: new Date(),
      postedAt: new Date(),
    },
    select: summarySelect,
  });
  return toSummary(row);
}

export async function markRejected(
  tx: Prisma.TransactionClient,
  companyId: string,
  countId: string,
  rejecterId: string,
  reason: string,
): Promise<CountSummaryDTO> {
  const row = await tx.count.update({
    where: { id_companyId: { id: countId, companyId } },
    data: {
      status: CountStatus.REJECTED,
      rejectedBy: rejecterId,
      rejectedAt: new Date(),
      rejectionReason: reason,
    },
    select: summarySelect,
  });
  return toSummary(row);
}

export async function markPosted(
  tx: Prisma.TransactionClient,
  companyId: string,
  countId: string,
): Promise<CountSummaryDTO> {
  const row = await tx.count.update({
    where: { id_companyId: { id: countId, companyId } },
    data: { status: CountStatus.POSTED, postedAt: new Date() },
    select: summarySelect,
  });
  return toSummary(row);
}