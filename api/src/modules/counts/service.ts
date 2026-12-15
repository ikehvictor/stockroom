import { Decimal } from "decimal.js";
import {
  CountStatus,
  MovementType,
  StockGrade,
  UserRole,
  CountScope,
  type PrismaClient,
} from "../../generated/prisma/client.js";
import { withCompany } from "../../lib/with-company.js";
import { isBucketBlinded, loadBlindScopes } from "../ledger/count-scope.js";
import { getStockOnHand, postMovement } from "../ledger/service.js";
import {
  LedgerError,
  MOVEMENT_ROLES,
  parseExactDecimal,
  type AuthContext,
  type OnStockChanged,
  type PostMovementInput,
  type ReasonCode,
  type StockBucketDTO,
  type StockChangedEvent,
} from "../ledger/types.js";
import {
  countLinesByState,
  createOpenCount,
  findCountSummary,
  findItemsByIds,
  findLineAdjustedSince,
  findLocationsAtSite,
  insertCountLines,
  listBlindLines,
  listCountLineKeys,
  listCounts as listCountRows,
  listLineRecords,
  lockCountById,
  lockSiteCounts,
  markApprovedAndPosted,
  markPosted,
  markRejected,
  markSubmitted,
  type CountDTO,
  type CountLineDTO,
  type CountLineRecord,
  type CountSummaryDTO,
  type LockedCountRow,
} from "./repository.js";

export class CountError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "CountError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface CreateCountInput {
  siteId: string;
  scope: CountScope;
  locationId?: string;
  categoryId?: string;
}

export interface AddCountLineInput {
  itemId: string;
  locationId: string;
  grade?: StockGrade;
  lengthMm?: number;
  countedQty: string | number;
  countedPieces?: number;
}

export interface AddCountLinesInput {
  lines: AddCountLineInput[];
}

export interface ListCountsInput {
  status?: CountStatus;
  siteId?: string;
  limit?: number;
}

export interface RejectCountInput {
  reason: string;
}

export interface PostCountInput {
  reasonCode?: ReasonCode;
  note?: string;
}

export interface CountReviewLineDTO {
  id: string;
  itemId: string;
  itemCode: string;
  itemName: string;
  locationId: string;
  locationCode: string;
  grade: StockGrade;
  lengthMm: number;
  expectedQty: string;
  countedQty: string;
  varianceQty: string;
  expectedPieces: number | null;
  countedPieces: number | null;
  variancePieces: number | null;
  /** True when this line is more than 0.5% off expected, or expected is 0 (BRD R25, rule 6). */
  requiresAdministrator: boolean;
  countedAt: string | null;
}

export type CountDetail =
  | { view: "counter"; count: CountSummaryDTO; lines: CountLineDTO[] }
  | {
      view: "review";
      count: CountSummaryDTO;
      lines: CountReviewLineDTO[];
      totals: { lines: number; linesWithVariance: number };
    };

export interface PostCountResult {
  count: CountSummaryDTO;
  movementId: string | null;
  adjustedLines: number;
}

export interface CountServiceDeps {
  appPrisma: PrismaClient;
  /** Optional post-commit hook (e.g. the Socket.io stock.changed publisher). */
  onStockChanged?: OnStockChanged;
}

const MAX_LINES_PER_REQUEST = 200;
const DEFAULT_LIST_LIMIT = 50;

/** Roles that may review, approve, reject and post a count: the same roles the ledger lets post COUNT_ADJUST. */
const APPROVER_ROLES: readonly UserRole[] = MOVEMENT_ROLES[MovementType.COUNT_ADJUST];
const COUNTER_ROLES: readonly UserRole[] = [
  UserRole.ADMINISTRATOR,
  UserRole.YARD_SUPERVISOR,
  UserRole.SHOWROOM_MANAGER,
  UserRole.SHOWROOM_STAFF,
];

function requireCounterRole(auth: AuthContext): void {
  if (!COUNTER_ROLES.includes(auth.role)) {
    throw new CountError(403, "role_not_authorized", `Role ${auth.role} cannot access counts`);
  }
}

/** BRD R25 / rule 6 / acceptance 9: up to 0.5% of expected may be approved by a showroom manager or yard supervisor. */
const MANAGER_VARIANCE_RATIO = new Decimal("0.005");

/**
 * True when a line's adjustment needs an administrator: the variance is more than
 * 0.5% of expected, or expected is 0 and the count found something.
 * A line with no variance never needs one.
 */
function needsAdministrator(expectedQty: Decimal.Value, varianceQty: Decimal): boolean {
  if (varianceQty.isZero()) return false;
  const expected = new Decimal(expectedQty).abs();
  if (expected.isZero()) return true;
  return varianceQty.abs().gt(expected.times(MANAGER_VARIANCE_RATIO));
}

/** Bars count as much as weight: 5 bars missing needs an administrator even when the kilos match. */
function lineNeedsAdministrator(rec: CountLineRecord): boolean {
  const variance = lineVariance(rec);
  return (
    needsAdministrator(rec.expectedQty, variance.qty) ||
    needsAdministrator(rec.expectedPieces ?? 0, new Decimal(variance.pieces ?? 0))
  );
}

function assertWithinApprovalLimit(role: UserRole, records: CountLineRecord[]): void {
  if (role === UserRole.ADMINISTRATOR) return;
  const blocked = records.find(lineNeedsAdministrator);
  if (blocked) {
    throw new CountError(
      403,
      "administrator_approval_required",
      `Item ${blocked.itemCode} differs by more than 0.5% of expected (or expected is 0); an administrator must approve this count`,
    );
  }
}

interface ParsedLine {
  itemId: string;
  locationId: string;
  grade: StockGrade;
  lengthMm: number;
  countedQty: Decimal;
  countedPieces: number | null;
}

function lineKey(l: { itemId: string; locationId: string; grade: StockGrade; lengthMm: number }): string {
  return `${l.itemId}\u0000${l.locationId}\u0000${l.grade}\u0000${l.lengthMm}`;
}

/** Ledger errors keep their status, code and details, but leave this module as CountError. */
function asCountError(err: unknown): unknown {
  return err instanceof LedgerError ? new CountError(err.status, err.code, err.message, err.details) : err;
}

function canActOnSite(auth: AuthContext, siteId: string): boolean {
  return auth.role === UserRole.ADMINISTRATOR || !!auth.allowedSiteIds?.includes(siteId);
}

function requireApprover(auth: AuthContext, siteId: string): void {
  if (!APPROVER_ROLES.includes(auth.role)) {
    throw new CountError(403, "role_not_authorized", `Role ${auth.role} cannot review counts`);
  }
  if (!canActOnSite(auth, siteId)) {
    throw new CountError(403, "site_not_permitted", "You are not assigned to this site");
  }
}

function requireCountScopeTarget(count: LockedCountRow): void {
  const validTarget =
    (count.scope === CountScope.LOCATION && count.location_id !== null && count.category_id === null) ||
    (count.scope === CountScope.CATEGORY && count.category_id !== null && count.location_id === null);
  if (!validTarget) {
    throw new CountError(
      409,
      "count_scope_unconfigured",
      "This count has no valid location or category target; create a new count",
    );
  }
}

function parseLines(input: AddCountLinesInput): ParsedLine[] {
  if (input.lines.length === 0 || input.lines.length > MAX_LINES_PER_REQUEST) {
    throw new CountError(400, "invalid_lines", `Send between 1 and ${MAX_LINES_PER_REQUEST} lines`);
  }

  const seen = new Set<string>();
  return input.lines.map((line, i) => {
    let countedQty: Decimal;
    try {
      countedQty = parseExactDecimal(line.countedQty, {
        allowNegative: false,
        allowZero: true,
        maxScale: 3,
        field: `lines[${i}].countedQty`,
      });
    } catch (err) {
      throw asCountError(err);
    }

    const lengthMm = line.lengthMm ?? 0;
    if (!Number.isInteger(lengthMm) || lengthMm < 0) {
      throw new CountError(400, "invalid_length", `lines[${i}].lengthMm must be a whole number, 0 or more`);
    }
    if (
      line.countedPieces !== undefined &&
      (!Number.isInteger(line.countedPieces) || line.countedPieces < 0)
    ) {
      throw new CountError(400, "invalid_pieces", `lines[${i}].countedPieces must be a whole number, 0 or more`);
    }

    const parsed: ParsedLine = {
      itemId: line.itemId,
      locationId: line.locationId,
      grade: line.grade ?? StockGrade.GOOD,
      lengthMm,
      countedQty,
      countedPieces: line.countedPieces ?? null,
    };

    const key = lineKey(parsed);
    if (seen.has(key)) {
      throw new CountError(409, "duplicate_count_line", `lines[${i}] repeats an item, location, grade and length`);
    }
    seen.add(key);
    return parsed;
  });
}

/** Variance = counted - expected. Calculated here, never stored and never sent to the counter. */
function lineVariance(rec: CountLineRecord): { qty: Decimal; pieces: number | null } {
  if (rec.countedQty === null) {
    throw new CountError(409, "count_incomplete", `Line for item ${rec.itemCode} has no counted quantity`);
  }
  const qty = new Decimal(rec.countedQty).minus(rec.expectedQty);
  const pieces =
    rec.expectedPieces === null && rec.countedPieces === null
      ? null
      : (rec.countedPieces ?? 0) - (rec.expectedPieces ?? 0);
  return { qty, pieces };
}

function buildAdjustmentLines(
  records: CountLineRecord[],
  siteId: string,
): PostMovementInput["lines"] {
  const lines: PostMovementInput["lines"] = [];
  for (const rec of records) {
    const variance = lineVariance(rec);
    if (variance.qty.isZero() && (variance.pieces ?? 0) === 0) {
      continue;
    }
    lines.push({
      itemId: rec.itemId,
      siteId,
      locationId: rec.locationId,
      grade: rec.grade,
      lengthMm: rec.lengthMm,
      qty: variance.qty.toFixed(),
      pieces: rec.tracksPieces ? (variance.pieces ?? 0) : undefined,
    });
  }
  return lines;
}

function toReviewLine(rec: CountLineRecord): CountReviewLineDTO {
  const variance = lineVariance(rec);
  return {
    id: rec.id,
    itemId: rec.itemId,
    itemCode: rec.itemCode,
    itemName: rec.itemName,
    locationId: rec.locationId,
    locationCode: rec.locationCode,
    grade: rec.grade,
    lengthMm: rec.lengthMm,
    expectedQty: new Decimal(rec.expectedQty).toFixed(),
    countedQty: new Decimal(rec.countedQty!).toFixed(),
    varianceQty: variance.qty.toFixed(),
    expectedPieces: rec.expectedPieces,
    countedPieces: rec.countedPieces,
    variancePieces: variance.pieces,
    requiresAdministrator: lineNeedsAdministrator(rec),
    countedAt: rec.countedAt ? rec.countedAt.toISOString() : null,
  };
}

/**
 * A review shows the system figure, so someone still counting the same stock may not open or
 * approve another person's count of it (R24).
 */
async function assertNotCountingSameStock(
  tx: Parameters<typeof lockCountById>[0],
  auth: AuthContext,
  siteId: string,
  records: readonly CountLineRecord[],
): Promise<void> {
  const scopes = await loadBlindScopes(tx, auth);
  const blinded = records.some((r) =>
    isBucketBlinded(scopes, { siteId, locationId: r.locationId, categoryId: r.categoryId }),
  );
  if (blinded) {
    throw new CountError(
      403,
      "own_count_in_progress",
      "You are counting the same stock. Your own count must be decided before you can review this one",
    );
  }
}

async function loadLocked(
  tx: Parameters<typeof lockCountById>[0],
  auth: AuthContext,
  countId: string,
): Promise<LockedCountRow> {
  const count = await lockCountById(tx, auth.companyId, countId);
  if (!count) {
    throw new CountError(404, "count_not_found", "Count not found");
  }
  return count;
}

export function createCountService(deps: CountServiceDeps) {
  return {
    /** The authenticated user becomes the counter (self-assignment). */
    async createCount(auth: AuthContext, input: CreateCountInput): Promise<CountDTO> {
      requireCounterRole(auth);
      // Checked before touching the DB, so a foreign siteId never reaches Prisma.
      if (auth.role !== UserRole.ADMINISTRATOR && !auth.allowedSiteIds?.includes(input.siteId)) {
        throw new CountError(403, "site_not_permitted", "You are not assigned to this site");
      }

      return withCompany(deps.appPrisma, auth.companyId, async (tx) => {
        let locationId: string | null = null;
        let categoryId: string | null = null;

        if (input.scope === CountScope.LOCATION) {
          if (!input.locationId || input.categoryId) {
            throw new CountError(400, "invalid_count_scope", "A LOCATION count requires only locationId");
          }
          const location = await tx.location.findFirst({
            where: {
              id: input.locationId,
              companyId: auth.companyId,
              siteId: input.siteId,
              active: true,
            },
            select: { id: true },
          });
          if (!location) {
            throw new CountError(404, "location_not_found", "Location not found or inactive at this site");
          }
          locationId = location.id;
        } else {
          if (!input.categoryId || input.locationId) {
            throw new CountError(400, "invalid_count_scope", "A CATEGORY count requires only categoryId");
          }
          const category = await tx.category.findUnique({
            where: { id_companyId: { id: input.categoryId, companyId: auth.companyId } },
            select: { id: true },
          });
          if (!category) {
            throw new CountError(404, "category_not_found", "Category not found");
          }
          categoryId = category.id;
        }

        return createOpenCount(tx, {
          companyId: auth.companyId,
          siteId: input.siteId,
          scope: input.scope,
          locationId,
          categoryId,
          countedBy: auth.userId,
        });
      });
    },

    /**
     * Records what the counter physically counted. expectedQty is taken from the ledger
     * on the server; the request can never supply it, and the response never returns it.
     */
    async addLines(auth: AuthContext, countId: string, input: AddCountLinesInput): Promise<CountLineDTO[]> {
      requireCounterRole(auth);
      const lines = parseLines(input);

      return withCompany(deps.appPrisma, auth.companyId, async (tx) => {
        const count = await loadLocked(tx, auth, countId);
        if (count.counted_by !== auth.userId) {
          throw new CountError(403, "not_the_counter", "Only the counter of this count can add lines");
        }
        if (auth.role !== UserRole.ADMINISTRATOR && !auth.allowedSiteIds?.includes(count.site_id)) {
          throw new CountError(403, "site_not_permitted", "You are not assigned to this site");
        }
        if (count.status !== CountStatus.OPEN) {
          throw new CountError(409, "count_not_open", "Lines can only be added while the count is OPEN");
        }
        requireCountScopeTarget(count);

        // Items: must exist in this company and be active.
        const itemIds = [...new Set(lines.map((l) => l.itemId))];
        const items = await findItemsByIds(tx, auth.companyId, itemIds);
        const itemById = new Map(items.map((i) => [i.id, i]));
        for (const itemId of itemIds) {
          const item = itemById.get(itemId);
          if (!item) throw new CountError(404, "item_not_found", `Item ${itemId} not found`);
          if (!item.active) throw new CountError(400, "item_inactive", `Item ${itemId} is inactive`);
        }

        // Locations: must belong to the count's own site and be active.
        const locationIds = [...new Set(lines.map((l) => l.locationId))];
        const locations = await findLocationsAtSite(tx, auth.companyId, count.site_id, locationIds);
        const locationById = new Map(locations.map((l) => [l.id, l]));
        for (const locationId of locationIds) {
          const location = locationById.get(locationId);
          if (!location) {
            throw new CountError(404, "location_not_found", `Location ${locationId} not found at this site`);
          }
          if (!location.active) {
            throw new CountError(400, "location_inactive", `Location ${locationId} is inactive`);
          }
        }

        // Pieces must match how the item is tracked.
        for (const line of lines) {
          const item = itemById.get(line.itemId)!;
          if (count.scope === CountScope.LOCATION && line.locationId !== count.location_id) {
            throw new CountError(400, "line_outside_count_scope", "Line location is outside this count's scope");
          }
          if (count.scope === CountScope.CATEGORY && item.categoryId !== count.category_id) {
            throw new CountError(400, "line_outside_count_scope", "Line item is outside this count's category scope");
          }
          if (item.tracksPieces && line.countedPieces === null) {
            throw new CountError(400, "pieces_required", `Item ${line.itemId} tracks pieces, so countedPieces is required`);
          }
          if (!item.tracksPieces && line.countedPieces !== null && line.countedPieces !== 0) {
            throw new CountError(400, "pieces_not_tracked", `Item ${line.itemId} does not track pieces`);
          }
        }

        // A bucket can be counted once per count.
        const existingKeys = new Set((await listCountLineKeys(tx, auth.companyId, countId)).map(lineKey));
        for (const line of lines) {
          if (existingKeys.has(lineKey(line))) {
            throw new CountError(409, "duplicate_count_line", `Item ${line.itemId} is already counted for that location, grade and length`);
          }
        }

        // Expected stock comes from the ledger, read in this same transaction.
        await lockSiteCounts(tx, auth.companyId, count.site_id);
        const bucketsByItem = new Map<string, StockBucketDTO[]>();
        for (const itemId of itemIds) {
          try {
            const stock = await getStockOnHand(
              tx,
              auth,
              { productId: itemId, siteId: count.site_id },
              { skipCountBlinding: true },
            );
            bucketsByItem.set(itemId, stock.buckets);
          } catch (err) {
            throw asCountError(err);
          }
        }

        const countedAt = new Date();
        const rows = lines.map((line) => {
          const item = itemById.get(line.itemId)!;
          const bucket = (bucketsByItem.get(line.itemId) ?? []).find(
            (b) => b.locationId === line.locationId && b.grade === line.grade && b.lengthMm === line.lengthMm,
          );
          const expectedQty = bucket ? new Decimal(bucket.qty) : new Decimal(0);
          return {
            companyId: auth.companyId,
            countId,
            itemId: line.itemId,
            locationId: line.locationId,
            grade: line.grade,
            lengthMm: line.lengthMm,
            expectedQty: expectedQty.toFixed(3),
            countedQty: line.countedQty.toFixed(3),
            expectedPieces: item.tracksPieces ? (bucket?.pieces ?? 0) : null,
            countedPieces: item.tracksPieces ? line.countedPieces : null,
            countedAt,
          };
        });

        return insertCountLines(tx, rows);
      });
    },

    /**
     * Counts the caller may see. Approver roles see every count at their sites;
     * everyone else sees only the counts they are counting. Headers only, no quantities.
     */
    async listCounts(auth: AuthContext, input: ListCountsInput): Promise<CountSummaryDTO[]> {
      requireCounterRole(auth);
      const isApprover = APPROVER_ROLES.includes(auth.role);
      if (isApprover && input.siteId && !canActOnSite(auth, input.siteId)) {
        throw new CountError(403, "site_not_permitted", "You are not assigned to this site");
      }

      return withCompany(deps.appPrisma, auth.companyId, (tx) =>
        listCountRows(tx, auth.companyId, {
          status: input.status,
          siteId: input.siteId,
          limit: input.limit ?? DEFAULT_LIST_LIMIT,
          ...(isApprover
            ? auth.role === UserRole.ADMINISTRATOR
              ? {}
              : { siteIds: [...(auth.allowedSiteIds ?? [])] }
            : { countedBy: auth.userId }),
        }),
      );
    },

    /**
     * One count. The counter always gets the blind view, even if their role could approve.
     * An eligible approver gets expected, counted and variance for every line.
     */
    async getCount(auth: AuthContext, countId: string): Promise<CountDetail> {
      requireCounterRole(auth);
      return withCompany(deps.appPrisma, auth.companyId, async (tx) => {
        const count = await findCountSummary(tx, auth.companyId, countId);
        if (!count) {
          throw new CountError(404, "count_not_found", "Count not found");
        }

        if (count.countedBy === auth.userId) {
          return {
            view: "counter" as const,
            count,
            lines: await listBlindLines(tx, auth.companyId, countId),
          };
        }

        requireApprover(auth, count.siteId);
        const records = await listLineRecords(tx, auth.companyId, countId);
        await assertNotCountingSameStock(tx, auth, count.siteId, records);
        const lines = records.map(toReviewLine);
        return {
          view: "review" as const,
          count,
          lines,
          totals: {
            lines: lines.length,
            linesWithVariance: lines.filter((l) => !new Decimal(l.varianceQty).isZero() || (l.variancePieces ?? 0) !== 0).length,
          },
        };
      });
    },

    /** Step 4. Only the counter, only while OPEN, and only with at least one line. */
    async submitCount(auth: AuthContext, countId: string): Promise<CountSummaryDTO> {
      requireCounterRole(auth);
      return withCompany(deps.appPrisma, auth.companyId, async (tx) => {
        const count = await loadLocked(tx, auth, countId);
        if (count.counted_by !== auth.userId) {
          throw new CountError(403, "not_the_counter", "Only the counter of this count can submit it");
        }
        if (auth.role !== UserRole.ADMINISTRATOR && !auth.allowedSiteIds?.includes(count.site_id)) {
          throw new CountError(403, "site_not_permitted", "You are not assigned to this site");
        }
        if (count.status !== CountStatus.OPEN) {
          throw new CountError(409, "count_not_open", "Only an OPEN count can be submitted");
        }
        requireCountScopeTarget(count);

        const { total, uncounted } = await countLinesByState(tx, auth.companyId, countId);
        if (total === 0) {
          throw new CountError(400, "no_lines", "Add at least one counted line before submitting");
        }
        if (uncounted > 0) {
          throw new CountError(400, "count_incomplete", `${uncounted} line(s) have no counted quantity`);
        }

        // The response holds no quantities, so a blind counter learns nothing from it.
        return markSubmitted(tx, auth.companyId, countId);
      });
    },

    /**
     * Step 5. Approval, the COUNT_ADJUST movement, and the final POSTED state are atomic:
     * a failed ledger write rolls back the approval too (design.md §4.5).
     */
    async approveCount(
      auth: AuthContext,
      countId: string,
      input: PostCountInput = {},
    ): Promise<CountSummaryDTO> {
      const outcome = await withCompany(deps.appPrisma, auth.companyId, async (tx) => {
        const count = await loadLocked(tx, auth, countId);
        requireApprover(auth, count.site_id);
        if (count.counted_by === auth.userId) {
          throw new CountError(403, "cannot_approve_own_count", "The counter cannot approve their own count");
        }
        if (count.status !== CountStatus.SUBMITTED) {
          throw new CountError(409, "count_not_submitted", "Only a SUBMITTED count can be approved");
        }
        requireCountScopeTarget(count);

        await lockSiteCounts(tx, auth.companyId, count.site_id);
        const records = await listLineRecords(tx, auth.companyId, countId);
        await assertNotCountingSameStock(tx, auth, count.site_id, records);
        assertWithinApprovalLimit(auth.role, records);
        const changed = records.filter((rec) => {
          const variance = lineVariance(rec);
          return !variance.qty.isZero() || (variance.pieces ?? 0) !== 0;
        });
        const adjusted = await findLineAdjustedSince(tx, auth.companyId, countId, changed);
        if (adjusted) {
          throw new CountError(
            409,
            "already_adjusted",
            `Another count already corrected ${adjusted.itemCode} after it was counted here. Reject this count and count it again`,
          );
        }
        const movementLines = buildAdjustmentLines(records, count.site_id);

        let changedEvents: StockChangedEvent[] = [];
        if (movementLines.length > 0) {
          try {
            const result = await postMovement(tx, auth, {
              type: MovementType.COUNT_ADJUST,
              reference: `COUNT-${countId}`,
              idempotencyKey: `count-post:${countId}`,
              reasonCode: input.reasonCode ?? "MISCOUNT",
              note: input.note,
              approvedBy: auth.userId,
              lines: movementLines,
            });
            if (result.replayed) {
              throw new CountError(409, "already_posted", "The adjustment for this count was already recorded");
            }
            changedEvents = result.changedEvents;
          } catch (err) {
            throw asCountError(err);
          }
        }

        return {
          summary: await markApprovedAndPosted(tx, auth.companyId, countId, auth.userId),
          changedEvents,
        };
      });

      if (outcome.changedEvents.length > 0 && deps.onStockChanged) {
        await Promise.resolve(deps.onStockChanged(outcome.changedEvents)).catch((err) => {
          console.error("[counts] failed to publish stock.changed", err);
        });
      }

      return outcome.summary;
    },

    async rejectCount(auth: AuthContext, countId: string, input: RejectCountInput): Promise<CountSummaryDTO> {
      return withCompany(deps.appPrisma, auth.companyId, async (tx) => {
        const count = await loadLocked(tx, auth, countId);
        requireApprover(auth, count.site_id);
        if (count.counted_by === auth.userId) {
          throw new CountError(403, "cannot_reject_own_count", "The counter cannot review their own count");
        }
        if (count.status !== CountStatus.SUBMITTED) {
          throw new CountError(409, "count_not_submitted", "Only a SUBMITTED count can be rejected");
        }
        return markRejected(tx, auth.companyId, countId, auth.userId, input.reason);
      });
    },

    /**
     * Recovery path for counts approved before approval began posting atomically.
     * New approvals post through approveCount. It posts the difference, not "set stock
     * to the counted figure": sales continue during a count (R26), and those sales must stay.
     */
    async postCount(auth: AuthContext, countId: string, input: PostCountInput): Promise<PostCountResult> {
      const outcome = await withCompany(deps.appPrisma, auth.companyId, async (tx) => {
        const count = await loadLocked(tx, auth, countId);
        requireApprover(auth, count.site_id);
        if (count.status !== CountStatus.APPROVED || !count.approved_by) {
          throw new CountError(409, "count_not_approved", "Only an APPROVED count can be posted");
        }
        requireCountScopeTarget(count);

        const records = await listLineRecords(tx, auth.companyId, countId);
        const movementLines = buildAdjustmentLines(records, count.site_id);

        let movementId: string | null = null;
        let changedEvents: StockChangedEvent[] = [];
        if (movementLines.length > 0) {
          try {
            const result = await postMovement(tx, auth, {
              type: MovementType.COUNT_ADJUST,
              reference: `COUNT-${countId}`,
              idempotencyKey: `count-post:${countId}`,
              reasonCode: input.reasonCode ?? "MISCOUNT",
              note: input.note,
              approvedBy: count.approved_by,
              lines: movementLines,
            });
            movementId = result.movement.id;
            changedEvents = result.changedEvents;
          } catch (err) {
            throw asCountError(err);
          }
        }

        const summary = await markPosted(tx, auth.companyId, countId);
        return { summary, movementId, adjustedLines: movementLines.length, changedEvents };
      });

      if (outcome.changedEvents.length > 0 && deps.onStockChanged) {
        await Promise.resolve(deps.onStockChanged(outcome.changedEvents)).catch((err) => {
          console.error("[counts] failed to publish stock.changed", err);
        });
      }

      return {
        count: outcome.summary,
        movementId: outcome.movementId,
        adjustedLines: outcome.adjustedLines,
      };
    },
  };
}