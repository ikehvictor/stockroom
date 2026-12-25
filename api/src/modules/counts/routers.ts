import { Router, type RequestHandler } from "express";
import type { PrismaClient } from "../../generated/prisma/client.js";
import type { AuthContext, OnStockChanged } from "../ledger/types.js";
import { createCountController } from "./controller.js";
import { createCountService } from "./service.js";
import { UserRole } from "../../generated/prisma/client.js";
import { withCompany } from "../../lib/with-company.js";

export interface CountsRouterDeps {
  /** Restricted stockroom_app Prisma client. When null, the count routes fail closed. */
  prisma: PrismaClient | null;
  /**
   * JWT middleware that verifies the caller and sets `res.locals.auth: AuthContext`.
   * When omitted, the count routes fail closed instead of running unauthenticated.
   */
  authenticate?: RequestHandler;
  /** Optional post-commit hook (e.g. the Socket.io stock.changed publisher). */
  onStockChanged?: OnStockChanged;
}

export function createCountsRouter(deps: CountsRouterDeps): Router {
  const router = Router();

  const controller = deps.prisma
    ? createCountController(
        createCountService({ appPrisma: deps.prisma, onStockChanged: deps.onStockChanged }),
      )
    : null;

  type HandlerName = keyof NonNullable<typeof controller>;
  const handle =
    (name: HandlerName): RequestHandler =>
    (req, res, next) =>
      controller![name](req, res, next);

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
const listLocations: RequestHandler = async (req, res, next) => {
    try {
      if (!deps.prisma) {
        res.status(503).json({ error: "database_unavailable" });
        return;
      }

      const auth = (res.locals as { auth?: AuthContext }).auth;

      if (!auth) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }

      const siteId =
        typeof req.query.siteId === "string"
          ? req.query.siteId.trim()
          : "";

      if (!siteId) {
        res.status(400).json({ error: "site_id_required" });
        return;
      }

      if (
        auth.role !== UserRole.ADMINISTRATOR &&
        !auth.allowedSiteIds?.includes(siteId)
      ) {
        res.status(403).json({ error: "site_not_permitted" });
        return;
      }

      const locations = await withCompany(
        deps.prisma,
        auth.companyId,
        (tx) =>
          tx.location.findMany({
            where: {
              companyId: auth.companyId,
              siteId,
              active: true,
            },
            select: {
              id: true,
              code: true,
              siteId: true,
            },
            orderBy: {
              code: "asc",
            },
          }),
      );

      res.json({ locations });
    } catch (err) {
      next(err);
    }
  };
  // Only the counts paths need a token, so an unknown /api path still answers 404.
  router.get("/locations", requireAuth, listLocations);
  router.use("/counts", requireAuth);

  router.post("/counts", handle("createCount"));
  router.get("/counts", handle("listCounts"));
  router.get("/counts/:countId", handle("getCount"));
  router.post("/counts/:countId/lines", handle("addLines"));
  router.post("/counts/:countId/submit", handle("submitCount"));
  router.post("/counts/:countId/approve", handle("approveCount"));
  router.post("/counts/:countId/reject", handle("rejectCount"));
  router.post("/counts/:countId/post", handle("postCount"));

  return router;
}