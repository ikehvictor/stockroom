export class AuthError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "AuthError";
    this.status = status;
    this.code = code;
  }
}

export class AuthValidationError extends AuthError {
  constructor(message: string) {
    super(400, "invalid_request", message);
    this.name = "AuthValidationError";
  }
}

export class InvalidCredentialsError extends AuthError {
  constructor() {
    super(401, "invalid_credentials", "Invalid login or password");
    this.name = "InvalidCredentialsError";
  }
}

export class UnauthorizedError extends AuthError {
  constructor() {
    super(401, "unauthorized", "Authentication required");
    this.name = "UnauthorizedError";
  }
}

export class AuthConfigurationError extends AuthError {
  constructor(code: "authentication_not_configured", message: string) {
    super(503, code, message);
    this.name = "AuthConfigurationError";
  }
}

export class AuthServiceUnavailableError extends AuthError {
  constructor(message = "Authentication service temporarily unavailable") {
    super(503, "service_unavailable", message);
    this.name = "AuthServiceUnavailableError";
  }
}

const DB_CONNECTIVITY_CODES = new Set([
  "P1000",
  "P1001",
  "P1002",
  "P1017",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "08001",
  "08006",
  "28P01",
  "57P01",
  "57P03",
]);

/** Detects Prisma/PostgreSQL transport or pool unavailability without leaking raw details. */
export function isDatabaseConnectivityError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const record = err as {
    code?: unknown;
    name?: unknown;
    cause?: { code?: unknown };
    meta?: { driverAdapterError?: { cause?: { code?: unknown; originalCode?: unknown } } };
  };
  const candidates = [
    record.code,
    record.cause?.code,
    record.meta?.driverAdapterError?.cause?.code,
    record.meta?.driverAdapterError?.cause?.originalCode,
  ];
  if (candidates.some((code) => typeof code === "string" && DB_CONNECTIVITY_CODES.has(code))) {
    return true;
  }
  if (record.name === "PrismaClientInitializationError") return true;
  // node-postgres reports a slow or dropped connection as a plain Error with one of these messages.
  const message = err instanceof Error ? err.message : "";
  return /timeout exceeded when trying to connect|Connection terminated (due to connection timeout|unexpectedly)/i.test(message);
}
