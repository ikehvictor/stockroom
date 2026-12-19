import type { Prisma, PrismaClient } from "../generated/prisma/client.js";

export const COMPANY_TX_OPTIONS = {
  maxWait: 10_000,
  timeout: 15_000,
} as const;

export class InvalidCompanyIdError extends Error {
  readonly status = 400;
  readonly code = "invalid_company_id";

  constructor(message = "A valid non-empty companyId is required") {
    super(message);
    this.name = "InvalidCompanyIdError";
  }
}

export class CompanyTransactionBusyError extends Error {
  readonly status = 503;
  readonly code = "busy_try_again";

  constructor(message = "Database busy, please retry") {
    super(message);
    this.name = "CompanyTransactionBusyError";
  }
}

function assertValidCompanyId(companyId: string): void {
  if (
    typeof companyId !== "string" ||
    companyId.trim().length === 0 ||
    companyId.includes("\u0000")
  ) {
    throw new InvalidCompanyIdError();
  }
}

function isContentionTimeoutError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const record = err as {
    code?: unknown;
    meta?: { driverAdapterError?: { cause?: { code?: unknown } } };
  };
  if (record.code === "P2028") return true;
  if (record.meta?.driverAdapterError?.cause?.code === "55P03") return true;
  return false;
}

/**
 * Executes `callback` inside a Prisma interactive transaction with PostgreSQL's
 * transaction-local `app.company_id` setting (`set_config(..., true)`).
 *
 * Reuses the caller's existing `PrismaClient` pool; never opens an independent
 * client or sets session-level state that could leak across pooled connections.
 */
export async function withCompany<T>(
  prisma: PrismaClient,
  companyId: string,
  callback: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  assertValidCompanyId(companyId);

  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('app.company_id', ${companyId}, true)`;
      return callback(tx);
    }, COMPANY_TX_OPTIONS);
  } catch (err) {
    if (isContentionTimeoutError(err)) {
      throw new CompanyTransactionBusyError();
    }
    throw err;
  }
}

/**
 * Binds `withCompany` to a single shared `PrismaClient` instance so services can
 * call `withCompanyBound(companyId, tx => ...)` without passing `prisma` repeatedly.
 */
export function createWithCompany(prisma: PrismaClient) {
  return <T>(
    companyId: string,
    callback: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> => withCompany(prisma, companyId, callback);
}
