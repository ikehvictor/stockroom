import { PrismaPg } from "@prisma/adapter-pg";
import type { Env } from "../config/env.js";
import { PrismaClient } from "../generated/prisma/client.js";

/** One client per process: each PrismaClient owns a connection pool. */
export function createPrisma(databaseUrl: string): PrismaClient {
  const adapter = new PrismaPg({ connectionString: databaseUrl });
  return new PrismaClient({ adapter });
}

/**
 * Creates a Prisma client for administrative, migration, and privileged setup
 * work using DATABASE_URL. Never pass this client into tenant request handlers.
 */
export function createAdminPrisma(databaseUrl: string): PrismaClient {
  return createPrisma(databaseUrl);
}

/**
 * Creates a Prisma client for runtime application queries using APP_DATABASE_URL
 * (restricted stockroom_app role subject to PostgreSQL Row-Level Security).
 */
export function createAppPrisma(appDatabaseUrl: string): PrismaClient {
  const trimmed = appDatabaseUrl.trim();
  if (trimmed.length === 0) {
    throw new Error("APP_DATABASE_URL must be configured for the restricted application Prisma client");
  }
  return createPrisma(trimmed);
}

/**
 * Resolves the restricted application Prisma client from validated environment variables.
 * Never falls back to DATABASE_URL in production. In development/test, returns null when
 * APP_DATABASE_URL is not configured so callers can fail closed or document non-RLS dev mode explicitly.
 */
export function createOptionalAppPrisma(
  env: Pick<Env, "APP_DATABASE_URL" | "NODE_ENV">,
): PrismaClient | null {
  const appUrl = env.APP_DATABASE_URL?.trim();
  if (!appUrl) {
    if (env.NODE_ENV === "production") {
      throw new Error("APP_DATABASE_URL is required in production");
    }
    return null;
  }
  return createAppPrisma(appUrl);
}
