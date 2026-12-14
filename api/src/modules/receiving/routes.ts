import { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import { PurchaseOrderStatus, type PrismaClient } from "../../generated/prisma/client.js";
import { HttpError } from "../../lib/http-errors.js";
import { LedgerError, type AuthContext, type OnStockChanged } from "../ledger/types.js";
import {
  CreatePurchaseOrderSchema,
  CreateReceiptSchema,
  createPurchaseOrder,
  getPurchaseOrder,
  listPurchaseOrders,
  receiveAgainstPurchaseOrder,
} from "./service.js";

export interface ReceivingRouterDeps {
  /** Restricted stockroom_app client; row-level security keeps each company to its own orders. */
  prisma: PrismaClient | null;
  /** JWT middleware that sets `res.locals.auth`. Without it the routes fail closed. */
  authenticate?: RequestHandler;
  /** Called after a receipt commits, so screens can show the new stock (live updates). */
  onStockChanged?: OnStockChanged;
}

const ListQuerySchema = z.object({
  status: z.enum([PurchaseOrderStatus.OPEN, PurchaseOrderStatus.CLOSED]).optional(),
});

function authOf(res: Response): AuthContext {
  return (res.locals as { auth: AuthContext }).auth;
}

function parse<T>(schema: z.ZodType<T>, value: unknown, code: string): T {
  const parsed = schema.safeParse(value ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw new HttpError(400, code, `${where}${issue?.message ?? "Invalid request"}`);
  }
  return parsed.data;
}

/** Ledger and receiving errors carry their own status and code; the rest go to the error handler. */
function toHttp(err: unknown): unknown {
  if (err instanceof LedgerError) return new HttpError(err.status, err.code, err.message, err.details);
  return err;
}

type AsyncHandler = (req: Request, res: Response) => Promise<void>;

function handle(fn: AsyncHandler): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch((err: unknown) => next(toHttp(err)));
  };
}

/**
 * Purchase orders and receiving (design.md section 4, R14 to R17):
 * - POST /api/v1/purchase-orders: raise an order (Administrator, Purchase)
 * - GET  /api/v1/purchase-orders?status=OPEN|CLOSED
 * - GET  /api/v1/purchase-orders/:id: each line with ordered, received and still open
 * - POST /api/v1/receipts: receive part or all of an order; an over-receipt answers 422
 */
export function createReceivingRouter(deps: ReceivingRouterDeps): Router {
  const router = Router();

  const signedIn: RequestHandler = (req, res, next) => {
    if (!deps.authenticate || !deps.prisma) {
      next(new HttpError(503, "authentication_not_configured"));
      return;
    }
    Promise.resolve(
      deps.authenticate(req, res, (err?: unknown) => {
        if (err) {
          next(err);
          return;
        }
        const auth = (res.locals as { auth?: Partial<AuthContext> }).auth;
        if (!auth?.companyId || !auth.userId || !auth.role) {
          next(new HttpError(401, "unauthorized"));
          return;
        }
        next();
      }),
    ).catch(next);
  };

  router.use(["/purchase-orders", "/receipts"], signedIn);

  router.post(
    "/purchase-orders",
    handle(async (req, res) => {
      const input = parse(CreatePurchaseOrderSchema, req.body, "invalid_purchase_order");
      const po = await createPurchaseOrder(deps.prisma!, authOf(res), input);
      res.status(201).json(po);
    }),
  );

  router.get(
    "/purchase-orders",
    handle(async (req, res) => {
      const { status } = parse(ListQuerySchema, req.query, "invalid_query");
      res.json({ purchaseOrders: await listPurchaseOrders(deps.prisma!, authOf(res), status) });
    }),
  );

  router.get(
    "/purchase-orders/:id",
    handle(async (req, res) => {
      res.json(await getPurchaseOrder(deps.prisma!, authOf(res), String(req.params.id)));
    }),
  );

  router.post(
    "/receipts",
    handle(async (req, res) => {
      const input = parse(CreateReceiptSchema, req.body, "invalid_receipt");
      const key = req.header("Idempotency-Key")?.trim() || undefined;
      const result = await receiveAgainstPurchaseOrder(deps.prisma!, authOf(res), input, key);
      if (!result.replayed && result.changedEvents.length > 0 && deps.onStockChanged) {
        await Promise.resolve(deps.onStockChanged(result.changedEvents)).catch((err: unknown) => {
          console.error("[receiving] failed to publish stock.changed", err);
        });
      }
      res.status(result.replayed ? 200 : 201).json({ receipt: result.receipt, purchaseOrder: result.purchaseOrder });
    }),
  );

  return router;
}
