import argon2 from "argon2";

/**
 * Explicit Argon2id parameters aligned with OWASP recommendations and argon2 defaults:
 * - type: argon2id (side-channel and GPU/ASIC resistance)
 * - memoryCost: 65536 KiB (64 MiB)
 * - timeCost: 3 iterations
 * - parallelism: 4 lanes
 * - hashLength: 32 bytes (256-bit derived key)
 * Each hash uses a unique 16-byte cryptographic random salt generated internally by argon2.
 */
export const ARGON2ID_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 65536,
  timeCost: 3,
  parallelism: 4,
  hashLength: 32,
} as const;

export class PasswordValidationError extends Error {
  readonly code = "invalid_password";

  constructor(message: string) {
    super(message);
    this.name = "PasswordValidationError";
  }
}

/**
 * Hashes a plaintext password with Argon2id without trimming or transforming the input.
 * Rejects empty passwords explicitly; never logs or returns the plaintext password.
 */
export async function hashPassword(password: string): Promise<string> {
  if (typeof password !== "string" || password.length === 0) {
    throw new PasswordValidationError("Password must be a non-empty string");
  }
  return argon2.hash(password, ARGON2ID_OPTIONS);
}

/**
 * Verifies a plaintext password against a stored Argon2 encoded hash using constant-time verification.
 * Returns false safely for empty inputs or malformed/corrupted stored hashes without throwing internal errors.
 */
export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  if (
    typeof password !== "string" ||
    password.length === 0 ||
    typeof storedHash !== "string" ||
    !storedHash.startsWith("$argon2")
  ) {
    return false;
  }

  try {
    return await argon2.verify(storedHash, password);
  } catch {
    return false;
  }
}
