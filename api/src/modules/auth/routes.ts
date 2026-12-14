import { Router } from "express";
import type { Redis } from "ioredis";
import type { PrismaClient } from "../../generated/prisma/client.js";
import { isDatabaseConnectivityError } from "./errors.js";
import type { JwtOptions } from "./jwt.js";
import {
  AuthError,
  authenticateUser,
  parseLoginRequest,
} from "./login.js";
import {
  RateLimitExceededError,
  RateLimitUnavailableError,
  enforceLoginRateLimit,
  type LoginRateLimitConfig,
} from "./rate-limit.js";

export interface AuthRouterDeps {
  /** Restricted stockroom_app Prisma client. When null in non-production, login fails closed (503). */
  appPrisma: PrismaClient | null;
  redis: Redis;
  jwtOptions?: JwtOptions;
  rateLimitConfig?: LoginRateLimitConfig;
}

/**
 * Mounts Stage 4 authentication endpoints under `/api/v1`.
 * Fails closed when APP_DATABASE_URL (`appPrisma`) or Redis rate limiting is unavailable.
 */
export function createAuthRouter(deps: AuthRouterDeps): Router {
  const router = Router();

  router.post("/auth/login", async (req, res) => {
    try {
      if (!deps.appPrisma) {
        res.status(503).json({
          error: "authentication_not_configured",
          message: "Application database connection is not configured",
        });
        return;
      }

      const credentials = parseLoginRequest(req.body);
      const clientIp = req.ip || req.socket.remoteAddress || "unknown";

      await enforceLoginRateLimit(
        deps.redis,
        { ip: clientIp, login: credentials.login },
        deps.rateLimitConfig,
      );

      const response = await authenticateUser(
        { appPrisma: deps.appPrisma, jwtOptions: deps.jwtOptions },
        credentials,
      );

      res.status(200).json(response);
    } catch (err) {
      if (err instanceof RateLimitExceededError) {
        res.setHeader("Retry-After", String(err.retryAfterSeconds));
        res.status(err.status).json({
          error: err.code,
          message: err.message,
        });
        return;
      }
      if (err instanceof RateLimitUnavailableError) {
        res.status(err.status).json({
          error: err.code,
          message: err.message,
        });
        return;
      }
      if (err instanceof AuthError) {
        res.status(err.status).json({
          error: err.code,
          message: err.message,
        });
        return;
      }
      if (isDatabaseConnectivityError(err)) {
        res.status(503).json({ error: "service_unavailable", message: "Sign-in is temporarily unavailable. Try again in a minute." });
        return;
      }
      // Log only error type/safe label; never log credentials, hashes, tokens, or connection strings.
      const errorLabel = err instanceof Error ? err.name : "UnknownError";
      console.error(`[auth] unexpected failure during login (${errorLabel})`);
      res.status(500).json({ error: "internal_error" });
    }
  });

  return router;
}
