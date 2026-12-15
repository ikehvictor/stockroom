import { Router, type RequestHandler } from "express";
import type { PrismaClient } from "../../generated/prisma/client.js";
import type { AuthContext, OnStockChanged } from "../ledger/types.js";
import { createTransferController } from "./controller.js";

export interface TransferRouterDeps {
  /** Restricted stockroom_app Prisma client. When null, transfer routes fail closed. */
  prisma: PrismaClient | null;
  /** JWT middleware that verifies the caller and sets res.locals.auth. */
  authenticate?: RequestHandler;
  /** Optional post-commit stock.changed publisher. */
  onStockChanged?: OnStockChanged;
}

/**
 * Mount once, next to the counts router:
 *
 *   app.use("/api/v1", createTransferRouter({ prisma, authenticate }));
 *
 * `authenticate` is the auth middleware that counts/routers.ts already uses.
 * The auth middleware is mounted only on the transfer and stock-request path
 * prefixes, so it cannot block /api/v1/auth/login or other API routers.
 *
 * POST /api/v1/transfers and POST /api/v1/transfers/{id}/receive are the two
 * addresses fixed by Annexure A.3; their behaviour must not change.
 * The fixed paths (shortfalls, in-transit) are registered before /transfers/:id.
 */
export function createTransferRouter(deps: TransferRouterDeps): Router {
  const router = Router();
  const controller = deps.prisma
    ? createTransferController(deps.prisma, deps.onStockChanged)
    : null;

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
        const auth = (res.locals as { auth?: AuthContext }).auth;
        if (!auth?.companyId || !auth.userId || !auth.role) {
          res.status(401).json({ error: "unauthorized" });
          return;
        }
        if (!controller) {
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

  router.use(["/transfers", "/stock-requests", "/reservations", "/stock-availability"], requireAuth);

  router.post("/transfers", controller ? controller.dispatchTransfer : unavailable);
  router.get("/transfers", controller ? controller.listTransfers : unavailable);
  router.get("/transfers/shortfalls", controller ? controller.listOpenShortfalls : unavailable);
  router.get("/transfers/in-transit", controller ? controller.getInTransit : unavailable);
  router.get("/transfers/:id", controller ? controller.getTransfer : unavailable);
  router.get("/transfers/:id/note", controller ? controller.getTransferNote : unavailable);
  router.post("/transfers/:id/receive", controller ? controller.receiveTransfer : unavailable);
  router.post("/transfers/:id/close", controller ? controller.closeTransfer : unavailable);

  router.post("/stock-requests", controller ? controller.createStockRequest : unavailable);
  router.get("/stock-requests", controller ? controller.listStockRequests : unavailable);
  router.post("/stock-requests/:id/fulfil", controller ? controller.fulfilStockRequest : unavailable);

  router.post("/reservations", controller ? controller.createReservation : unavailable);
  router.get("/reservations", controller ? controller.listReservations : unavailable);
  router.get("/reservations/:id", controller ? controller.getReservation : unavailable);
  router.post("/reservations/:id/release", controller ? controller.releaseReservation : unavailable);
  router.get("/stock-availability", controller ? controller.getStockAvailability : unavailable);

  return router;
}

const unavailable: RequestHandler = (_req, res) => {
  res.status(503).json({
    error: "authentication_not_configured",
    message: "Application database connection is not configured",
  });
};
