import { Router, type RequestHandler } from "express";
import type { PrismaClient } from "../../generated/prisma/client.js";
import { createCountsController } from "./controller.js";

export interface CountsRouterDeps {
  appPrisma: PrismaClient | null;
  /** Output of createAuthenticateMiddleware(...). */
  authenticate: RequestHandler;
}

export function createCountsRouter(deps: CountsRouterDeps): Router {
  const router = Router();
  const { appPrisma } = deps;

  // Fail closed, like the auth middleware, when the restricted DB connection is missing.
  if (!appPrisma) {
    router.use((_req, res) => {
      res
        .status(503)
        .json({ error: "service_unavailable", message: "Database connection is not configured" });
    });
    return router;
  }

  const controller = createCountsController({ appPrisma });

  // POST /api/v1/counts: the authenticated user becomes the counter.
  router.post("/", deps.authenticate, controller.create);

  return router;
}