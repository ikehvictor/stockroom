import { Decimal } from "decimal.js";
import { z } from "zod";
import { MovementType, StockGrade, UserRole } from "../../generated/prisma/client.js";

/**
 * Trusted server-side authentication context populated by Module 1 JWT middleware.
 * Never read companyId, userId, or role from client request bodies.
 */
export interface AuthContext {
  companyId: string;
  userId: string;
  role: UserRole;
  /** Optional list of site IDs the actor may mutate. Enforced when provided for non-ADMIN users. */
  allowedSiteIds?: readonly string[];
}

export interface StockChangedEvent {
  companyId: string;
  itemId: string;
  siteId: string;
}

export type OnStockChanged = (events: StockChangedEvent[]) => void | Promise<void>;

/**
 * Which roles may post each movement type (design.md section 7). Enforced inside
 * postMovement, so every module that writes stock gets the same rule. Approval
 * limits (rules 6 and 7) are checked by the counts and regrade flows on top of this.
 */
export const MOVEMENT_ROLES: Readonly<Record<MovementType, readonly UserRole[]>> = {
  [MovementType.OPENING]: [UserRole.ADMINISTRATOR],
  [MovementType.RECEIPT]: [UserRole.ADMINISTRATOR, UserRole.YARD_SUPERVISOR, UserRole.SHOWROOM_MANAGER],
  [MovementType.ISSUE]: [
    UserRole.ADMINISTRATOR,
    UserRole.YARD_SUPERVISOR,
    UserRole.SHOWROOM_MANAGER,
    UserRole.SHOWROOM_STAFF,
  ],
  [MovementType.TRANSFER_OUT]: [UserRole.ADMINISTRATOR, UserRole.YARD_SUPERVISOR, UserRole.SHOWROOM_MANAGER],
  [MovementType.TRANSFER_IN]: [UserRole.ADMINISTRATOR, UserRole.YARD_SUPERVISOR, UserRole.SHOWROOM_MANAGER],
  [MovementType.TRANSFER_SHORT]: [UserRole.ADMINISTRATOR, UserRole.YARD_SUPERVISOR, UserRole.SHOWROOM_MANAGER],
  [MovementType.CUT]: [UserRole.ADMINISTRATOR, UserRole.YARD_SUPERVISOR],
  [MovementType.REGRADE]: [UserRole.ADMINISTRATOR, UserRole.YARD_SUPERVISOR, UserRole.SHOWROOM_MANAGER],
  [MovementType.DISPOSE]: [UserRole.ADMINISTRATOR, UserRole.YARD_SUPERVISOR],
  [MovementType.COUNT_ADJUST]: [UserRole.ADMINISTRATOR, UserRole.YARD_SUPERVISOR, UserRole.SHOWROOM_MANAGER],
  [MovementType.REVERSAL]: [UserRole.ADMINISTRATOR],
};

/** The fixed list of adjustment reasons (BRD rule 9). OTHER needs a note. */
export const REASON_CODES = [
  "BREAKAGE",
  "WASTAGE_IN_CUTTING",
  "MISCOUNT",
  "FOUND",
  "SAMPLE",
  "THEFT_SUSPECTED",
  "OTHER",
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

export class LedgerError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export class InsufficientStockError extends LedgerError {
  constructor(details: {
    itemId: string;
    siteId: string;
    locationId: string;
    grade: StockGrade;
    lengthMm: number;
    available: string | null;
    requested: string;
  }) {
    super(409, "insufficient_stock", "Insufficient stock for outgoing movement", details);
  }
}

export class LedgerNotFoundError extends LedgerError {
  constructor(message = "Resource not found") {
    super(404, "not_found", message);
  }
}

export class LedgerValidationError extends LedgerError {
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(400, code, message, details);
  }
}

export class LedgerForbiddenError extends LedgerError {
  constructor(code: string, message: string) {
    super(403, code, message);
  }
}

export class LedgerConflictError extends LedgerError {
  constructor(code: string, message: string) {
    super(409, code, message);
  }
}

export class LedgerBusyError extends LedgerError {
  constructor() {
    super(503, "busy_try_again", "Database busy, please retry");
  }
}

const MAX_QTY = new Decimal("1e15");

/** Parses a quantity using decimal.js without JavaScript floating-point arithmetic. */
export function parseExactDecimal(
  raw: string | number,
  options: { allowNegative: boolean; allowZero: boolean; maxScale: number; field: string },
): Decimal {
  let value: Decimal;
  try {
    value = new Decimal(typeof raw === "number" ? raw.toString() : raw.trim());
  } catch {
    throw new LedgerValidationError("invalid_quantity", `Invalid decimal for ${options.field}`);
  }
  if (!value.isFinite()) {
    throw new LedgerValidationError("invalid_quantity", `${options.field} must be finite`);
  }
  if (!options.allowZero && value.isZero()) {
    throw new LedgerValidationError("invalid_quantity", `${options.field} cannot be zero`);
  }
  if (!options.allowNegative && value.isNegative()) {
    throw new LedgerValidationError("invalid_quantity", `${options.field} cannot be negative`);
  }
  if (value.decimalPlaces() > options.maxScale) {
    throw new LedgerValidationError(
      "invalid_quantity",
      `${options.field} supports at most ${options.maxScale} decimal places`,
    );
  }
  if (value.abs().gte(MAX_QTY)) {
    throw new LedgerValidationError("invalid_quantity", `${options.field} exceeds numeric(18,3) capacity`);
  }
  return value;
}

const MovementTypeEnum = z.enum([
  MovementType.OPENING,
  MovementType.RECEIPT,
  MovementType.ISSUE,
  MovementType.TRANSFER_OUT,
  MovementType.TRANSFER_IN,
  MovementType.TRANSFER_SHORT,
  MovementType.CUT,
  MovementType.REGRADE,
  MovementType.DISPOSE,
  MovementType.COUNT_ADJUST,
  MovementType.REVERSAL,
]);

const StockGradeEnum = z.enum([StockGrade.GOOD, StockGrade.SECONDS, StockGrade.SCRAP]);

export const MovementLineInputSchema = z.object({
  itemId: z.string().min(1),
  siteId: z.string().min(1),
  locationId: z.string().min(1).optional(),
  grade: StockGradeEnum.default(StockGrade.GOOD),
  lengthMm: z.number().int().min(0).default(0),
  qty: z.union([z.string().min(1), z.number()]),
  pieces: z.number().int().optional(),
  unitCost: z.union([z.string().min(1), z.number()]).optional(),
});

export const PostMovementInputSchema = z.object({
  type: MovementTypeEnum,
  reference: z.string().trim().min(1).optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
  reasonCode: z.enum(REASON_CODES).optional(),
  note: z.string().trim().min(1).optional(),
  approvedBy: z.string().min(1).optional(),
  reversesId: z.string().min(1).optional(),
  lines: z.array(MovementLineInputSchema).min(1),
});

export type MovementLineInput = z.input<typeof MovementLineInputSchema>;
export type PostMovementInput = z.input<typeof PostMovementInputSchema>;

export interface MovementLineDTO {
  id: string;
  companyId: string;
  movementId: string;
  itemId: string;
  siteId: string;
  locationId: string;
  grade: StockGrade;
  lengthMm: number;
  qty: string;
  pieces: number | null;
  unitCost: string | null;
}

export interface MovementDTO {
  id: string;
  seq: string;
  companyId: string;
  type: MovementType;
  reference: string | null;
  idempotencyKey: string | null;
  reasonCode: string | null;
  note: string | null;
  userId: string;
  approvedBy: string | null;
  createdAt: string;
  reversesId: string | null;
  lines: MovementLineDTO[];
}

export interface PostMovementResult {
  movement: MovementDTO;
  replayed: boolean;
  changedEvents: StockChangedEvent[];
}

export interface StockBucketDTO {
  siteId: string;
  siteCode: string;
  siteName: string;
  siteKind: "YARD" | "SHOWROOM" | "TRANSIT";
  locationId: string;
  locationCode: string;
  grade: StockGrade;
  lengthMm: number;
  qty: string;
  pieces: number;
}

export interface SiteStockSummaryDTO {
  siteId: string;
  siteCode: string;
  siteName: string;
  siteKind: "YARD" | "SHOWROOM" | "TRANSIT";
  available: string;
  good: string;
  seconds: string;
  scrap: string;
}
export interface StockReadOptions {
  /** For server-side callers only (the counts module). Never set from a request. */
  skipCountBlinding?: boolean;
}
export interface StockOnHandResult {
  companyId: string;
  productId: string;
  item: {
    id: string;
    code: string;
    name: string;
    baseUnit: string;
    tracksPieces: boolean;

  };
  available: string;
  seconds: string;
  scrap: string;
  inTransit: string;
  bySite: SiteStockSummaryDTO[];
  buckets: StockBucketDTO[];
    /** Buckets left out of this result because the caller has an open count over them (R24). Totals exclude them. */
  hiddenBuckets: number;
}

export interface StockQuery {
  productId: string;
  siteId?: string;
  locationId?: string;
  grade?: StockGrade;
}
