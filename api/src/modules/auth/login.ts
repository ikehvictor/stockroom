import { randomBytes } from "node:crypto";
import { z } from "zod";
import { UserRole, type PrismaClient } from "../../generated/prisma/client.js";
import { CompanyTransactionBusyError, withCompany } from "../../lib/with-company.js";
import {
  AuthConfigurationError,
  AuthServiceUnavailableError,
  AuthValidationError,
  InvalidCredentialsError,
  isDatabaseConnectivityError,
} from "./errors.js";
import { DEFAULT_JWT_EXPIRES_IN, JwtConfigurationError, signAccessToken, type JwtOptions } from "./jwt.js";
import { hashPassword, verifyPassword } from "./password.js";
import { loadActiveUserProfileAndSites, type PermittedSiteDTO } from "./user-sites.js";

/**
 * Ambiguity note (docs/design.md §11 & docs/nithiya-implementation-checklist.md §13):
 * Exact LogicVeda Annexure A.3 payload field names live in git-ignored docs/private/.
 * Following schema.prisma (`AppUser.login`), docs/design.md §7, and ledger/routes.ts conventions,
 * this endpoint accepts strictly `{ login, password }` and returns `{ token, tokenType, expiresIn, user }`.
 */
export const LoginRequestSchema = z.strictObject({
  login: z
    .string({ error: "login must be a string" })
    .trim()
    .min(1, "login is required")
    .max(255, "login is too long")
    .refine((value) => !value.includes("\u0000"), "login contains invalid characters"),
  // Password is validated for presence and bounds without trimming or normalizing characters.
  password: z
    .string({ error: "password must be a string" })
    .min(1, "password is required")
    .max(1024, "password is too long")
    .refine((value) => !value.includes("\u0000"), "password contains invalid characters"),
});

export type LoginRequest = z.infer<typeof LoginRequestSchema>;

export type { PermittedSiteDTO } from "./user-sites.js";
export {
  AuthConfigurationError,
  AuthError,
  AuthServiceUnavailableError,
  AuthValidationError,
  InvalidCredentialsError,
} from "./errors.js";

export interface LoginResponseDTO {
  token: string;
  tokenType: "Bearer";
  expiresIn: string;
  user: {
    id: string;
    companyId: string;
    name: string;
    login: string;
    role: UserRole;
    siteIds: string[];
    sites: PermittedSiteDTO[];
  };
}

interface AuthLookupRow {
  user_id: string;
  company_id: string;
  password_hash: string;
  user_active: boolean;
  company_active: boolean;
  role: UserRole;
}

let dummyHashPromise: Promise<string> | null = null;

function getDummyPasswordHash(): Promise<string> {
  if (!dummyHashPromise) {
    dummyHashPromise = hashPassword(randomBytes(32).toString("hex"));
  }
  return dummyHashPromise;
}

/**
 * Validates raw login request body strictly without trimming or transforming the password.
 */
export function parseLoginRequest(body: unknown): LoginRequest {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new AuthValidationError("Request body must be a JSON object");
  }
  const parsed = LoginRequestSchema.safeParse(body);
  if (!parsed.success) {
    const first = parsed.error.issues[0]?.message ?? "Invalid login request";
    throw new AuthValidationError(first);
  }
  return parsed.data;
}

export interface AuthenticateUserDeps {
  appPrisma: PrismaClient;
  jwtOptions?: JwtOptions;
}

/**
 * Authenticates a user strictly through:
 * 1. Parameterized `public.auth_lookup(p_login)` via the restricted `appPrisma` (`stockroom_app`) role.
 * 2. Constant-time Argon2id `verifyPassword` (always executed against a dummy hash when absent to mitigate timing enumeration).
 * 3. Active user & active company verification (returning identical generic 401 on any auth failure).
 * 4. JWT signing via `signAccessToken`.
 * 5. `withCompany(appPrisma, companyId, ...)` transaction for profile and active `UserSite` lookup.
 */
export async function authenticateUser(
  deps: AuthenticateUserDeps,
  rawRequest: LoginRequest,
): Promise<LoginResponseDTO> {
  const { appPrisma, jwtOptions } = deps;

  let rows: AuthLookupRow[];
  try {
    rows = await appPrisma.$queryRaw<AuthLookupRow[]>`
      SELECT user_id, company_id, password_hash, user_active, company_active, role
      FROM public.auth_lookup(${rawRequest.login})
    `;
  } catch (err) {
    if (isDatabaseConnectivityError(err)) {
      throw new AuthServiceUnavailableError();
    }
    throw err;
  }

  const candidate = rows[0];
  // Run Argon2id verification even when the login does not exist so timing does not leak account existence.
  const hashToVerify = candidate ? candidate.password_hash : await getDummyPasswordHash();
  const passwordValid = await verifyPassword(rawRequest.password, hashToVerify);

  if (
    !candidate ||
    !passwordValid ||
    !candidate.user_active ||
    !candidate.company_active
  ) {
    throw new InvalidCredentialsError();
  }

  let token: string;
  try {
    token = await signAccessToken(
      {
        userId: candidate.user_id,
        companyId: candidate.company_id,
        role: candidate.role,
      },
      jwtOptions,
    );
  } catch (err) {
    if (err instanceof JwtConfigurationError) {
      throw new AuthConfigurationError(
        "authentication_not_configured",
        "Authentication token signing is not configured",
      );
    }
    throw err;
  }

  const envExpires = process.env["JWT_EXPIRES_IN"]?.trim();
  const expiresIn = jwtOptions?.expiresIn || envExpires || DEFAULT_JWT_EXPIRES_IN;

  let scopedProfile;

  try {
    scopedProfile = await withCompany(appPrisma, candidate.company_id, (tx) =>
      loadActiveUserProfileAndSites(tx, candidate.company_id, candidate.user_id),
    );
  } catch (err) {
    if (err instanceof CompanyTransactionBusyError) {
      throw new AuthServiceUnavailableError("Database busy, please retry");
    }
    if (isDatabaseConnectivityError(err)) {
      throw new AuthServiceUnavailableError();
    }
    throw err;
  }

  if (!scopedProfile.user || !scopedProfile.user.active || !scopedProfile.user.companyActive) {
    throw new InvalidCredentialsError();
  }

  return {
    token,
    tokenType: "Bearer",
    expiresIn,
    user: {
      id: scopedProfile.user.id,
      companyId: candidate.company_id,
      name: scopedProfile.user.name,
      login: scopedProfile.user.login,
      role: scopedProfile.user.role,
      siteIds: scopedProfile.sites.map((site) => site.id),
      sites: scopedProfile.sites,
    },
  };
}
