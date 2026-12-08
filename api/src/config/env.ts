import "dotenv/config";
import { z } from "zod";

const MIN_JWT_SECRET_BYTES = 32;

const WEAK_JWT_SECRETS = new Set([
  "secret",
  "password",
  "123456",
  "your-secret-here",
  "change-me",
  "changeme",
  "replace-with-a-random-secret-of-at-least-32-bytes",
  "jwt-secret",
  "default-secret",
]);

const PLACEHOLDER_PREFIXES = ["replace-with-", "your-secret", "change-me"];

const DURATION_MULTIPLIERS: Record<string, number> = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86400,
  w: 604800,
  y: 31557600,
};

// Matches positive duration strings compatible with jose's SetExpirationTime (no negative/ago values).
const JWT_DURATION_RE =
  /^(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|years?|yrs?|y)$/i;

function isWeakJwtSecret(secret: string): boolean {
  const normalized = secret.trim().toLowerCase();
  if (WEAK_JWT_SECRETS.has(normalized)) return true;
  if (PLACEHOLDER_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return true;
  if (new Set(secret).size < 4) return true;
  return false;
}

function isValidJwtExpiresIn(value: string): boolean {
  const trimmed = value.trim();
  const match = JWT_DURATION_RE.exec(trimmed);
  if (!match || !match[1] || !match[2]) return false;
  const amount = Number(match[1]);
  const unitKey = match[2][0]?.toLowerCase();
  const multiplier = unitKey ? DURATION_MULTIPLIERS[unitKey] : undefined;
  if (!Number.isFinite(amount) || amount <= 0 || !multiplier) return false;
  const seconds = Math.round(amount * multiplier);
  return Number.isFinite(seconds) && seconds > 0;
}

function isValidPostgresUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === "postgres:" || parsed.protocol === "postgresql:") &&
      parsed.hostname.length > 0 &&
      parsed.username.length > 0
    );
  } catch {
    return false;
  }
}

function validateJwtSecret(data: { NODE_ENV: string; JWT_SECRET?: string }, ctx: z.RefinementCtx): void {
  const rawSecret = data.JWT_SECRET;
  if (rawSecret === undefined || rawSecret === "") {
    if (data.NODE_ENV === "production") {
      ctx.addIssue({
        code: "custom",
        path: ["JWT_SECRET"],
        message: "JWT_SECRET is required in production",
      });
    }
    return;
  }

  if (Buffer.byteLength(rawSecret, "utf8") < MIN_JWT_SECRET_BYTES) {
    ctx.addIssue({
      code: "custom",
      path: ["JWT_SECRET"],
      message: `JWT_SECRET must be at least ${MIN_JWT_SECRET_BYTES} bytes`,
    });
    return;
  }

  if (isWeakJwtSecret(rawSecret)) {
    ctx.addIssue({
      code: "custom",
      path: ["JWT_SECRET"],
      message: "JWT_SECRET must not use a weak or placeholder value",
    });
  }
}

function validateAppDatabaseUrl(
  data: { NODE_ENV: string; DATABASE_URL: string; APP_DATABASE_URL?: string },
  ctx: z.RefinementCtx,
): void {
  const rawAppDb = data.APP_DATABASE_URL?.trim();
  if (rawAppDb === undefined || rawAppDb === "") {
    if (data.NODE_ENV === "production") {
      ctx.addIssue({
        code: "custom",
        path: ["APP_DATABASE_URL"],
        message: "APP_DATABASE_URL is required in production",
      });
    } else if (data.APP_DATABASE_URL !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["APP_DATABASE_URL"],
        message: "APP_DATABASE_URL must not be empty when set",
      });
    }
    return;
  }

  if (!isValidPostgresUrl(rawAppDb)) {
    ctx.addIssue({
      code: "custom",
      path: ["APP_DATABASE_URL"],
      message: "APP_DATABASE_URL must be a valid PostgreSQL connection URL",
    });
    return;
  }

  if (data.NODE_ENV === "production" && rawAppDb === data.DATABASE_URL.trim()) {
    ctx.addIssue({
      code: "custom",
      path: ["APP_DATABASE_URL"],
      message: "APP_DATABASE_URL must use the restricted application role rather than DATABASE_URL in production",
    });
  }
}

/**
 * On Render the owner connection string comes from the database, and only a generated
 * APP_DB_PASSWORD is configured. Build APP_DATABASE_URL from them: same host and database,
 * user stockroom_app. An explicit APP_DATABASE_URL always wins.
 */
export function withDerivedAppDatabaseUrl(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const explicit = source["APP_DATABASE_URL"]?.trim();
  const password = source["APP_DB_PASSWORD"];
  const databaseUrl = source["DATABASE_URL"]?.trim();
  if (explicit || !password || !databaseUrl) return source;
  try {
    const url = new URL(databaseUrl);
    url.username = "stockroom_app";
    url.password = encodeURIComponent(password);
    return { ...source, APP_DATABASE_URL: url.toString() };
  } catch {
    return source;
  }
}

const EnvSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().positive().default(4000),
    DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
    /** Restricted non-superuser, NOBYPASSRLS runtime DB connection (required in production). */
    APP_DATABASE_URL: z.string().trim().optional(),
    /** Password for stockroom_app; when APP_DATABASE_URL is unset, it is built from DATABASE_URL and this. */
    APP_DB_PASSWORD: z.string().optional(),
    REDIS_URL: z.string().min(1, "REDIS_URL is required"),
    CORS_ORIGIN: z.string().default("http://localhost:5173"),
    WEB_DIST_DIR: z.string().min(1).optional(),
    /** Reverse proxies in front of the API (1 on Render). Unset when reached directly. */
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).optional(),
    /** Folder for uploaded item files and folder for row reports (git-ignored). */
    UPLOAD_DIR: z.string().min(1).default("uploads"),
    REPORT_DIR: z.string().min(1).default("reports"),
    /** Signing secret for JWT access tokens (required and >= 32 UTF-8 bytes in production). */
    JWT_SECRET: z.string().optional(),
    /** Access token lifetime compatible with jose (default 8h). */
    JWT_EXPIRES_IN: z
      .string()
      .trim()
      .default("8h")
      .refine(isValidJwtExpiresIn, {
        message: "JWT_EXPIRES_IN must be a positive duration such as 8h, 30m, or 3600s",
      }),
  })
  .superRefine((data, ctx) => {
    validateJwtSecret(data, ctx);
    validateAppDatabaseUrl(data, ctx);
  });

export type Env = z.infer<typeof EnvSchema>;

/** Reads and validates environment variables once, failing fast with a clear message. */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = EnvSchema.safeParse(withDerivedAppDatabaseUrl(source));
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment: ${problems}`);
  }
  return parsed.data;
}
