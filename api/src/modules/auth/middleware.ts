import { createHash } from "node:crypto";
import type { RequestHandler } from "express";
import type { Redis } from "ioredis";
import { UserRole, type PrismaClient } from "../../generated/prisma/client.js";
import {
  CompanyTransactionBusyError,
  InvalidCompanyIdError,
  withCompany,
} from "../../lib/with-company.js";
import type { AuthContext } from "../ledger/types.js";
import {
  AuthConfigurationError,
  AuthError,
  AuthServiceUnavailableError,
  UnauthorizedError,
  isDatabaseConnectivityError,
} from "./errors.js";
import {
  JwtConfigurationError,
  JwtVerificationError,
  verifyAccessToken,
  type JwtOptions,
} from "./jwt.js";
import { loadActiveUserProfileAndSites } from "./user-sites.js";

const DEFAULT_CACHE_TTL_SECONDS = 60;
const DEFAULT_REDIS_TIMEOUT_MS = 500;
const VALID_ROLES: ReadonlySet<string> = new Set(Object.values(UserRole));

export interface AuthMiddlewareDeps {
  /** Restricted stockroom_app Prisma client. When null, requests fail closed (503). */
  appPrisma: PrismaClient | null;
  /** Optional Redis client for bounded (60s default) authorization context caching. */
  redis?: Redis | null;
  jwtOptions?: JwtOptions;
  /** Authorization context cache TTL in seconds (default 60 when Redis is set; <= 0 disables caching). */
  cacheTtlSeconds?: number;
  /** Maximum wait before falling back to PostgreSQL when Redis is unresponsive. */
  redisTimeoutMs?: number;
}

interface CachedAuthContext {
  companyId: string;
  userId: string;
  role: UserRole;
  allowedSiteIds: string[];
}

function buildAuthCacheKey(companyId: string, userId: string): string {
  const digest = createHash("sha256")
    .update(`${companyId}\u0000${userId}`, "utf8")
    .digest("hex");
  return `auth:ctx:${digest}`;
}

function extractBearerToken(authorizationHeader: string | string[] | undefined): string | null {
  if (typeof authorizationHeader !== "string") return null;
  const trimmed = authorizationHeader.trim();
  const match = /^Bearer\s+(\S+)$/i.exec(trimmed);
  if (!match || !match[1]) return null;
  return match[1];
}

function parseCachedAuthContext(
  raw: string | null,
  expectedCompanyId: string,
  expectedUserId: string,
): AuthContext | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CachedAuthContext>;
    if (
      parsed.companyId !== expectedCompanyId ||
      parsed.userId !== expectedUserId ||
      typeof parsed.role !== "string" ||
      !VALID_ROLES.has(parsed.role) ||
      !Array.isArray(parsed.allowedSiteIds) ||
      !parsed.allowedSiteIds.every((id) => typeof id === "string" && id.length > 0)
    ) {
      return null;
    }
    return {
      companyId: parsed.companyId,
      userId: parsed.userId,
      role: parsed.role,
      allowedSiteIds: [...parsed.allowedSiteIds],
    };
  } catch {
    return null;
  }
}

async function withBoundedRedisTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Redis auth cache timeout")), timeoutMs);
    timer.unref();
  });
  try {
    return await Promise.race([operation, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function tryReadCachedAuthContext(
  redis: Redis | null | undefined,
  companyId: string,
  userId: string,
  ttlSeconds: number,
  timeoutMs: number,
): Promise<AuthContext | null> {
  if (!redis || ttlSeconds <= 0) return null;
  const key = buildAuthCacheKey(companyId, userId);
  try {
    const raw = await withBoundedRedisTimeout(redis.get(key), timeoutMs);
    return parseCachedAuthContext(raw, companyId, userId);
  } catch {
    // Redis unavailability must safely fall back to PostgreSQL rather than failing open or blocking.
    return null;
  }
}

async function tryWriteCachedAuthContext(
  redis: Redis | null | undefined,
  context: AuthContext,
  ttlSeconds: number,
  timeoutMs: number,
): Promise<void> {
  if (!redis || ttlSeconds <= 0) return;
  const key = buildAuthCacheKey(context.companyId, context.userId);
  const payload: CachedAuthContext = {
    companyId: context.companyId,
    userId: context.userId,
    role: context.role,
    allowedSiteIds: [...(context.allowedSiteIds ?? [])],
  };
  try {
    await withBoundedRedisTimeout(
      redis.set(key, JSON.stringify(payload), "EX", ttlSeconds),
      timeoutMs,
    );
  } catch {
    // Cache write errors do not invalidate an authoritative PostgreSQL verification.
  }
}

/** Purges any cached authorization context for a user after role, status, or site updates. */
export async function invalidateAuthContextCache(
  redis: Redis,
  companyId: string,
  userId: string,
): Promise<void> {
  await redis.del(buildAuthCacheKey(companyId, userId));
}

/**
 * Resolves and validates a Bearer JWT against the current PostgreSQL state via `appPrisma`
 * and `withCompany`, populating `res.locals.auth` (`AuthContext`) before calling `next()`.
 */
export function createAuthenticateMiddleware(deps: AuthMiddlewareDeps): RequestHandler {
  const cacheTtlSeconds = deps.cacheTtlSeconds ?? DEFAULT_CACHE_TTL_SECONDS;
  const redisTimeoutMs = deps.redisTimeoutMs ?? DEFAULT_REDIS_TIMEOUT_MS;

  return async (req, res, next) => {
    try {
      if (!deps.appPrisma) {
        throw new AuthConfigurationError(
          "authentication_not_configured",
          "Application database connection is not configured",
        );
      }

      const token = extractBearerToken(req.headers.authorization);
      if (!token) {
        throw new UnauthorizedError();
      }

      let verified;
      try {
        verified = await verifyAccessToken(token, deps.jwtOptions);
      } catch (err) {
        if (err instanceof JwtConfigurationError) {
          throw new AuthConfigurationError(
            "authentication_not_configured",
            "Authentication token verification is not configured",
          );
        }
        if (err instanceof JwtVerificationError) {
          // Return consistent 401 without disclosing signature, expiry, issuer, audience, or claims details.
          throw new UnauthorizedError();
        }
        throw err;
      }

      let authContext = await tryReadCachedAuthContext(
        deps.redis,
        verified.companyId,
        verified.userId,
        cacheTtlSeconds,
        redisTimeoutMs,
      );

      if (!authContext) {
        let profile;
        try {
          profile = await withCompany(deps.appPrisma, verified.companyId, (tx) =>
            loadActiveUserProfileAndSites(tx, verified.companyId, verified.userId),
          );
        } catch (err) {
          if (err instanceof InvalidCompanyIdError) {
            throw new UnauthorizedError();
          }
          if (err instanceof CompanyTransactionBusyError) {
            throw new AuthServiceUnavailableError("Database busy, please retry");
          }
          if (isDatabaseConnectivityError(err)) {
            throw new AuthServiceUnavailableError();
          }
          throw err;
        }

        if (!profile.user || !profile.user.active || !profile.user.companyActive) {
          throw new UnauthorizedError();
        }

        authContext = {
          companyId: verified.companyId,
          userId: profile.user.id,
          // Authoritative role comes from current DB row rather than stale JWT claims.
          role: profile.user.role,
          allowedSiteIds: profile.sites.map((site) => site.id),
        };

        await tryWriteCachedAuthContext(deps.redis, authContext, cacheTtlSeconds, redisTimeoutMs);
      }

      (res.locals as { auth?: AuthContext }).auth = authContext;
      next();
    } catch (err) {
      if (err instanceof AuthError) {
        res.status(err.status).json({
          error: err.code,
          message: err.message,
        });
        return;
      }

      // Log only safe error label; never log Authorization headers, Bearer tokens, secrets, or DB URLs.
      const errorLabel = err instanceof Error ? err.name : "UnknownError";
      console.error(`[auth] unexpected failure during request authentication (${errorLabel})`);
      res.status(500).json({ error: "internal_error" });
    }
  };
}
