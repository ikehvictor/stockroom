import {
  Router,
  type RequestHandler,
  type Response,
} from "express";
import { z } from "zod";
import { MovementType, StockGrade, type PrismaClient } from "../../generated/prisma/client.js";
import { isDatabaseConnectivityError } from "../auth/errors.js";
import {
  getMovementById,
  getStockOnHand,
  listMovements,
  postMovementWithRetry,
  reverseMovement,
  runLedgerTransaction,
} from "./service.js";
import {
  LedgerError,
  LedgerValidationError,
  REASON_CODES,
  type AuthContext,
  type OnStockChanged,
  type PostMovementInput,
} from "./types.js";

export interface LedgerRouterDeps {
  /** Restricted stockroom_app Prisma client. When null in non-production, ledger fails closed. */
  prisma: PrismaClient | null;
  /**
   * Module 1 JWT middleware that verifies the caller and sets `res.locals.auth: AuthContext`.
   * When omitted, ledger endpoints fail closed instead of exposing unauthenticated routes.
   */
  authenticate?: RequestHandler;
  /** Optional post-commit hook (e.g., Socket.io stock.changed publisher). */
  onStockChanged?: OnStockChanged;
}

// approvedBy is set only by server-side approval flows (counts, regrades), never by a request body.
const SPOOFED_BODY_FIELDS = ["userId", "actorId", "actor", "companyId", "createdAt", "seq", "approvedBy"] as const;

function getAuthContext(res: Response): AuthContext | undefined {
  return (res.locals as { auth?: AuthContext }).auth;
}

function rejectSpoofedFields(body: unknown): void {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return;
  const record = body as Record<string, unknown>;
  for (const field of SPOOFED_BODY_FIELDS) {
    if (field in record && record[field] !== undefined) {
      throw new LedgerValidationError(
        "spoofed_field_not_allowed",
        `Client cannot supply server-managed field "${field}"`,
      );
    }
  }
}

function normalizeMovementBody(body: unknown, idempotencyKey?: string): PostMovementInput {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new LedgerValidationError("invalid_movement", "Request body must be a JSON object");
  }
  rejectSpoofedFields(body);
  const raw = body as Record<string, unknown>;

  if ("lines" in raw) {
    return {
      ...(raw as unknown as PostMovementInput),
      idempotencyKey: idempotencyKey ?? (typeof raw.idempotencyKey === "string" ? raw.idempotencyKey : undefined),
    };
  }

  // Support single-line payload shorthand: { type, itemId, siteId, locationId?, grade?, lengthMm?, qty, pieces?, unitCost?, reference?, reasonCode?, note? }
  const singleLine = {
    itemId: raw.itemId,
    siteId: raw.siteId,
    locationId: raw.locationId,
    grade: raw.grade,
    lengthMm: raw.lengthMm,
    qty: raw.qty,
    pieces: raw.pieces,
    unitCost: raw.unitCost,
  };
  return {
    type: raw.type as MovementType,
    reference: typeof raw.reference === "string" ? raw.reference : undefined,
    reasonCode: typeof raw.reasonCode === "string" ? (raw.reasonCode as PostMovementInput["reasonCode"]) : undefined,
    note: typeof raw.note === "string" ? raw.note : undefined,
    reversesId: typeof raw.reversesId === "string" ? raw.reversesId : undefined,
    idempotencyKey: idempotencyKey ?? (typeof raw.idempotencyKey === "string" ? raw.idempotencyKey : undefined),
    lines: [singleLine as PostMovementInput["lines"][number]],
  };
}

const StockQuerySchema = z.object({
  productId: z.string().min(1, "productId query parameter is required"),
  siteId: z.string().min(1).optional(),
  locationId: z.string().min(1).optional(),
  grade: z.enum([StockGrade.GOOD, StockGrade.SECONDS, StockGrade.SCRAP]).optional(),
});

const ListMovementsQuerySchema = z.object({
  itemId: z.string().min(1).optional(),
  siteId: z.string().min(1).optional(),
  type: z
    .enum([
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
    ])
    .optional(),
  limit: z.coerce.number().int().positive().max(200).optional(),
});

const ReverseMovementBodySchema = z.object({
  reference: z.string().trim().min(1).optional(),
  reasonCode: z.enum(REASON_CODES).optional(),
  note: z.string().trim().min(1).optional(),
});

/**
 * Append-only Stock Movement Ledger & Stock-on-Hand Express router.
 * Exposes NO PUT, PATCH, or DELETE routes for movements.
 */
const TRANSFER_TYPES: ReadonlySet<MovementType> = new Set([
  MovementType.TRANSFER_OUT,
  MovementType.TRANSFER_IN,
  MovementType.TRANSFER_SHORT,
]);

/** Transfers, counts, and regrades build their own keys; a caller using one could replay or bypass workflows. */
const INTERNAL_KEY = /^(transfer|count-post|regrade):/i;

function rejectInternalKey(key: string | undefined): void {
  if (key && INTERNAL_KEY.test(key)) {
    throw new LedgerValidationError("invalid_idempotency_key", "This Idempotency-Key is reserved");
  }
}

export function createLedgerRouter(deps: LedgerRouterDeps): Router {
  const router = Router();

  const requireAuth: RequestHandler = (req, res, next) => {
    if (!deps.authenticate) {
      res.status(501).json({ error: "authentication_not_configured" });
      return;
    }
    Promise.resolve(
      deps.authenticate(req, res, (err?: unknown) => {
        if (err) {
          next(err);
          return;
        }
        const auth = getAuthContext(res);
        if (!auth?.companyId || !auth.userId || !auth.role) {
          res.status(401).json({ error: "unauthorized" });
          return;
        }
        if (!deps.prisma) {
          res.status(503).json({
            error: "authentication_not_configured",
            message: "Application database connection is not configured",
          });
          return;
        }
        next();
      }),
    ).catch(next);
  };

  function handleRouteError(err: unknown, res: Response): void {
    if (err instanceof LedgerError) {
      res.status(err.status).json({
        error: err.code,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
      });
      return;
    }
    if (isDatabaseConnectivityError(err)) {
      res.status(503).json({
        error: "service_unavailable",
        message: "Database service temporarily unavailable",
      });
      return;
    }
    const errorLabel = err instanceof Error ? err.name : "UnknownError";
    console.error(`[ledger] unexpected failure (${errorLabel})`);
    res.status(500).json({ error: "internal_error" });
  }

  // Only the ledger's own paths need a token, so an unknown /api path still answers 404.
  router.use(["/movements", "/stock"], requireAuth);

  // Append-only movement creation.
  router.post("/movements", async (req, res) => {
    try {
      const auth = getAuthContext(res)!;
      const headerKey = req.header("Idempotency-Key")?.trim();
      const input = normalizeMovementBody(req.body, headerKey || undefined);
      rejectInternalKey(input.idempotencyKey);

      // Count adjustments are posted only by approving and posting a count (counts module).
      if (input.type === MovementType.COUNT_ADJUST) {
        throw new LedgerValidationError(
          "count_adjust_via_counts_only",
          "COUNT_ADJUST movements are posted only by approving and posting a count",
        );
      }
      // Truck stock moves only through a transfer, which checks what was sent and received (R18 to R20).
      if (TRANSFER_TYPES.has(input.type)) {
        throw new LedgerValidationError(
          "transfer_via_transfers_only",
          `${input.type} movements are posted only by dispatching, receiving or closing a transfer`,
        );
      }
      // Regrades must go through /api/v1/regrades so Rule 7 thresholds and approval controls are enforced.
      if (input.type === MovementType.REGRADE) {
        throw new LedgerValidationError(
          "regrade_via_regrades_only",
          "REGRADE movements are posted only through /api/v1/regrades",
        );
      }

      const result = await postMovementWithRetry(deps.prisma!, auth, input);

      if (!result.replayed && result.changedEvents.length > 0 && deps.onStockChanged) {
        await Promise.resolve(deps.onStockChanged(result.changedEvents)).catch((err) => {
          console.error("[ledger] failed to publish stock.changed", err);
        });
      }

      res.status(result.replayed ? 200 : 201).json(result.movement);
    } catch (err) {
      handleRouteError(err, res);
    }
  });

  // Read-only movement history.
  router.get("/movements", async (req, res) => {
    try {
      const auth = getAuthContext(res)!;
      const parsed = ListMovementsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({ error: "invalid_query", message: parsed.error.issues[0]?.message ?? "Invalid query" });
        return;
      }
      const movements = await runLedgerTransaction(deps.prisma!, auth.companyId, (tx) =>
        listMovements(tx, auth, parsed.data),
      );
      res.json({ movements });
    } catch (err) {
      handleRouteError(err, res);
    }
  });

  router.get("/movements/:id", async (req, res) => {
    try {
      const auth = getAuthContext(res)!;
      const movement = await runLedgerTransaction(deps.prisma!, auth.companyId, (tx) =>
        getMovementById(tx, auth, req.params.id),
      );
      res.json(movement);
    } catch (err) {
      handleRouteError(err, res);
    }
  });

  // Corrections append a new REVERSAL movement referencing the original; original is never mutated.
  router.post("/movements/:id/reverse", async (req, res) => {
    try {
      const auth = getAuthContext(res)!;
      rejectSpoofedFields(req.body);
      const parsed = ReverseMovementBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: "invalid_movement", message: parsed.error.issues[0]?.message ?? "Invalid input" });
        return;
      }
      const headerKey = req.header("Idempotency-Key")?.trim();
      rejectInternalKey(headerKey);
      const result = await runLedgerTransaction(deps.prisma!, auth.companyId, (tx) =>
        reverseMovement(tx, auth, req.params.id, {
          ...parsed.data,
          idempotencyKey: headerKey || undefined,
        }),
      );

      if (!result.replayed && result.changedEvents.length > 0 && deps.onStockChanged) {
        await Promise.resolve(deps.onStockChanged(result.changedEvents)).catch((err) => {
          console.error("[ledger] failed to publish stock.changed", err);
        });
      }

      res.status(result.replayed ? 200 : 201).json(result.movement);
    } catch (err) {
      handleRouteError(err, res);
    }
  });

  // Fixed BRD Annexure A.3 address: GET /api/v1/stock?productId=
  router.get("/stock", async (req, res) => {
    try {
      const auth = getAuthContext(res)!;
      const parsed = StockQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          error: "invalid_query",
          message: parsed.error.issues[0]?.message ?? "productId is required",
        });
        return;
      }
      const stock = await runLedgerTransaction(deps.prisma!, auth.companyId, (tx) =>
        getStockOnHand(tx, auth, parsed.data),
      );
      res.json(stock);
    } catch (err) {
      handleRouteError(err, res);
    }
  });

  return router;
}
