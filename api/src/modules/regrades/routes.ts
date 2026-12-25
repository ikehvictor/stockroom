import { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { HttpError } from "../../lib/http-errors.js";
import type { AuthContext } from "../ledger/types.js";
import {
  approveRegrade,
  createRegradeRequest,
  getRegradeById,
  listRegrades,
  rejectRegrade,
} from "./service.js";
import { RegradeError, type RegradesRouterDeps } from "./types.js";
export type { RegradesRouterDeps } from "./types.js";
import {
  parseRegradeId,
  validateCreateRegradeBody,
  validateListRegradesQuery,
  validateRejectRegradeBody,
} from "./validator.js";

function authOf(res: Response): AuthContext {
  return (res.locals as { auth: AuthContext }).auth;
}

function toHttp(err: unknown): unknown {
  if (err instanceof RegradeError) {
    return new HttpError(err.status, err.code, err.message, err.details);
  }
  return err;
}

type AsyncHandler = (req: Request, res: Response) => Promise<void>;

function handle(fn: AsyncHandler): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch((err: unknown) => next(toHttp(err)));
  };
}

/**
 * Damaged stock regrades & approval queue (BRD R36, rule 7):
 * - POST /api/v1/regrades            Submit a GOOD -> SECONDS|SCRAP regrade request
 * - GET  /api/v1/regrades            List company regrade requests
 * - GET  /api/v1/regrades/:id        Retrieve one regrade request
 * - POST /api/v1/regrades/:id/approve Administrator approves a PENDING request
 * - POST /api/v1/regrades/:id/reject  Administrator rejects a PENDING request
 */
export function createRegradesRouter(deps: RegradesRouterDeps): Router {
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
        const auth = (res.locals as { auth?: Partial<AuthContext> }).auth;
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

  router.use("/regrades", requireAuth);

  router.post(
    "/regrades",
    handle(async (req, res) => {
      const headerKey = req.header("Idempotency-Key")?.trim() || undefined;
      const input = validateCreateRegradeBody(req.body, headerKey);
      const result = await createRegradeRequest(deps.prisma!, authOf(res), input);
      if (!result.replayed && result.changedEvents.length > 0 && deps.onStockChanged) {
        await Promise.resolve(deps.onStockChanged(result.changedEvents)).catch((err: unknown) => {
          console.error("[regrades] failed to publish stock.changed", err);
        });
      }
      res.status(result.replayed ? 200 : 201).json({
        regrade: result.regrade,
        movement: result.movement,
      });
    }),
  );

  router.get(
    "/regrades",
    handle(async (req, res) => {
      const query = validateListRegradesQuery(req.query);
      const regrades = await listRegrades(deps.prisma!, authOf(res), query);
      res.json({ regrades });
    }),
  );

  router.get(
    "/regrades/:id",
    handle(async (req, res) => {
      const id = parseRegradeId(req.params.id);
      const regrade = await getRegradeById(deps.prisma!, authOf(res), id);
      res.json({ regrade });
    }),
  );

  router.post(
    "/regrades/:id/approve",
    handle(async (req, res) => {
      const id = parseRegradeId(req.params.id);
      const result = await approveRegrade(deps.prisma!, authOf(res), id);
      if (!result.replayed && result.changedEvents.length > 0 && deps.onStockChanged) {
        await Promise.resolve(deps.onStockChanged(result.changedEvents)).catch((err: unknown) => {
          console.error("[regrades] failed to publish stock.changed", err);
        });
      }
      res.status(200).json({
        regrade: result.regrade,
        movement: result.movement,
      });
    }),
  );

  router.post(
    "/regrades/:id/reject",
    handle(async (req, res) => {
      const id = parseRegradeId(req.params.id);
      const input = validateRejectRegradeBody(req.body);
      const regrade = await rejectRegrade(deps.prisma!, authOf(res), id, input);
      res.status(200).json({ regrade });
    }),
  );

  return router;
}
