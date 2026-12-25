import { Decimal } from "decimal.js";
import type { RequestHandler } from "express";
import {
  MovementType,
  RegradeStatus,
  StockGrade,
  UserRole,
  type PrismaClient,
} from "../../generated/prisma/client.js";
import {
  MOVEMENT_ROLES,
  type MovementDTO,
  type OnStockChanged,
  type ReasonCode,
  type StockChangedEvent,
} from "../ledger/types.js";

/** BRD rule 7 thresholds: strict greater-than triggers administrator approval. */
export const REGRADE_BOX_THRESHOLD = new Decimal(20);
export const REGRADE_KG_THRESHOLD = new Decimal(100);
export const REGRADE_COST_THRESHOLD = new Decimal(10_000);

export const REGRADE_CREATE_ROLES: readonly UserRole[] = MOVEMENT_ROLES[MovementType.REGRADE];
export const REGRADE_APPROVE_ROLES: readonly UserRole[] = [UserRole.ADMINISTRATOR];
export const REGRADE_READ_ROLES: readonly UserRole[] = [
  UserRole.ADMINISTRATOR,
  UserRole.YARD_SUPERVISOR,
  UserRole.SHOWROOM_MANAGER,
  UserRole.VIEWER,
];

export class RegradeError extends Error {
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

export interface RegradesRouterDeps {
  /** Restricted stockroom_app Prisma client; fails closed when null. */
  prisma: PrismaClient | null;
  /** JWT middleware populating `res.locals.auth: AuthContext`. */
  authenticate?: RequestHandler;
  /** Post-commit callback for Socket.io `stock.changed` live updates. */
  onStockChanged?: OnStockChanged;
}

export interface CreateRegradeInput {
  itemId: string;
  siteId: string;
  locationId?: string;
  fromGrade?: StockGrade;
  toGrade: StockGrade;
  lengthMm?: number;
  unit?: string;
  qty: string | number;
  pieces?: number;
  reasonCode: ReasonCode;
  note?: string;
  idempotencyKey?: string;
}

export interface ListRegradesInput {
  status?: RegradeStatus;
  siteId?: string;
  itemId?: string;
  limit?: number;
}

export interface RejectRegradeInput {
  reason: string;
}

export interface RegradeRequestDTO {
  id: string;
  companyId: string;
  siteId: string;
  siteCode: string;
  siteName: string;
  locationId: string;
  locationCode: string;
  itemId: string;
  itemCode: string;
  itemName: string;
  baseUnit: string;
  tracksPieces: boolean;
  fromGrade: StockGrade;
  toGrade: StockGrade;
  lengthMm: number;
  qty: string;
  pieces: number | null;
  reasonCode: string;
  note: string | null;
  boxQty: string | null;
  kgQty: string | null;
  costValue: string;
  requiresAdminApproval: boolean;
  status: RegradeStatus;
  requestedBy: string;
  requestedByName: string;
  approvedBy: string | null;
  approvedByName: string | null;
  rejectedBy: string | null;
  rejectedByName: string | null;
  approvedAt: string | null;
  rejectedAt: string | null;
  rejectionReason: string | null;
  movementId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateRegradeResult {
  regrade: RegradeRequestDTO;
  movement: MovementDTO | null;
  replayed: boolean;
  changedEvents: StockChangedEvent[];
}

export interface ApproveRegradeResult {
  regrade: RegradeRequestDTO;
  movement: MovementDTO;
  replayed: boolean;
  changedEvents: StockChangedEvent[];
}
