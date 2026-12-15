import { SignJWT, errors as joseErrors, jwtVerify } from "jose";
import { loadEnv } from "../../config/env.js";
import { UserRole } from "../../generated/prisma/enums.js";

export const JWT_ALGORITHM = "HS256" as const;
export const DEFAULT_JWT_ISSUER = "stockroom-api" as const;
export const DEFAULT_JWT_AUDIENCE = "stockroom-web" as const;
export const DEFAULT_JWT_EXPIRES_IN = "8h" as const;

const VALID_ROLES: ReadonlySet<string> = new Set(Object.values(UserRole));
const MIN_SECRET_BYTES = 32;

export class JwtConfigurationError extends Error {
  readonly code = "jwt_not_configured";

  constructor(message: string) {
    super(message);
    this.name = "JwtConfigurationError";
  }
}

export class JwtVerificationError extends Error {
  readonly code: "invalid_token" | "token_expired" | "invalid_claims";

  constructor(code: "invalid_token" | "token_expired" | "invalid_claims", message: string) {
    super(message);
    this.name = "JwtVerificationError";
    this.code = code;
  }
}

export interface AccessTokenInput {
  userId: string;
  companyId: string;
  role: UserRole;
}

export interface VerifiedAccessTokenPayload {
  userId: string;
  companyId: string;
  role: UserRole;
  iat: number;
  exp: number;
  iss: string;
  aud: string | string[];
}

export interface JwtOptions {
  secret?: string;
  expiresIn?: string;
  issuer?: string;
  audience?: string;
  /** Optional clock override for deterministic verification/expiry tests. */
  currentDate?: Date;
}

function isValidRole(value: unknown): value is UserRole {
  return typeof value === "string" && VALID_ROLES.has(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function resolveSecretAndExpiry(options?: JwtOptions): {
  key: Uint8Array;
  expiresIn: string;
  issuer: string;
  audience: string;
} {
  let secret = options?.secret;
  let expiresIn = options?.expiresIn;

  if (secret === undefined) {
    if (process.env["DATABASE_URL"] && process.env["REDIS_URL"]) {
      const env = loadEnv();
      secret = env.JWT_SECRET;
      expiresIn ??= env.JWT_EXPIRES_IN;
    } else {
      secret = process.env["JWT_SECRET"];
      expiresIn ??= process.env["JWT_EXPIRES_IN"];
    }
  }

  if (!secret || Buffer.byteLength(secret, "utf8") < MIN_SECRET_BYTES) {
    throw new JwtConfigurationError(
      secret
        ? `JWT_SECRET must be at least ${MIN_SECRET_BYTES} bytes`
        : "JWT_SECRET is not configured",
    );
  }

  return {
    key: new TextEncoder().encode(secret),
    expiresIn: expiresIn ?? DEFAULT_JWT_EXPIRES_IN,
    issuer: options?.issuer ?? DEFAULT_JWT_ISSUER,
    audience: options?.audience ?? DEFAULT_JWT_AUDIENCE,
  };
}

/**
 * Signs a short-lived HS256 JWT access token for an authenticated user.
 * Future auth middleware still reloads user `active` status and site grants from DB/cache.
 */
export async function signAccessToken(
  input: AccessTokenInput,
  options?: JwtOptions,
): Promise<string> {
  if (!isNonEmptyString(input.userId)) {
    throw new JwtConfigurationError("Cannot sign access token without a valid userId");
  }
  if (!isNonEmptyString(input.companyId)) {
    throw new JwtConfigurationError("Cannot sign access token without a valid companyId");
  }
  if (!isValidRole(input.role)) {
    throw new JwtConfigurationError("Cannot sign access token with an invalid role");
  }

  const { key, expiresIn, issuer, audience } = resolveSecretAndExpiry(options);

  return new SignJWT({
    companyId: input.companyId,
    role: input.role,
  })
    .setProtectedHeader({ alg: JWT_ALGORITHM, typ: "JWT" })
    .setSubject(input.userId)
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(key);
}

/**
 * Verifies an incoming JWT signature, algorithm (HS256 only), issuer, audience,
 * expiration, and required StockRoom claims (`sub`, `companyId`, `role`).
 */
export async function verifyAccessToken(
  token: string,
  options?: JwtOptions,
): Promise<VerifiedAccessTokenPayload> {
  if (!isNonEmptyString(token)) {
    throw new JwtVerificationError("invalid_token", "Access token is missing or malformed");
  }

  const { key, issuer, audience } = resolveSecretAndExpiry(options);

  let verified;
  try {
    verified = await jwtVerify(token, key, {
      algorithms: [JWT_ALGORITHM],
      issuer,
      audience,
      typ: "JWT",
      requiredClaims: ["sub", "iat", "exp", "iss", "aud", "companyId", "role"],
      currentDate: options?.currentDate,
    });
  } catch (err) {
    if (err instanceof joseErrors.JWTExpired) {
      throw new JwtVerificationError("token_expired", "Access token has expired");
    }
    if (err instanceof joseErrors.JWTClaimValidationFailed) {
      throw new JwtVerificationError("invalid_claims", "Access token claims are invalid");
    }
    throw new JwtVerificationError("invalid_token", "Invalid access token");
  }

  if (verified.protectedHeader.alg !== JWT_ALGORITHM) {
    throw new JwtVerificationError("invalid_token", "Unexpected JWT signing algorithm");
  }

  const { payload } = verified;
  if (
    !isNonEmptyString(payload.sub) ||
    !isNonEmptyString(payload["companyId"]) ||
    !isValidRole(payload["role"]) ||
    typeof payload.iat !== "number" ||
    typeof payload.exp !== "number" ||
    typeof payload.iss !== "string" ||
    (typeof payload.aud !== "string" && !Array.isArray(payload.aud))
  ) {
    throw new JwtVerificationError("invalid_claims", "Access token is missing required claims");
  }

  return {
    userId: payload.sub,
    companyId: payload["companyId"],
    role: payload["role"],
    iat: payload.iat,
    exp: payload.exp,
    iss: payload.iss,
    aud: payload.aud,
  };
}
