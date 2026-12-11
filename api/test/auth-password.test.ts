import { describe, expect, it } from "vitest";
import {
  ARGON2ID_OPTIONS,
  PasswordValidationError,
  hashPassword,
  verifyPassword,
} from "../src/modules/auth/password.js";

describe("Argon2id password utilities", () => {
  it("hashes a password into an encoded Argon2id PHC string", async () => {
    const hash = await hashPassword("YardPass!2026");
    expect(hash.startsWith("$argon2id$")).toBe(true);
    expect(hash).toContain(
      `m=${ARGON2ID_OPTIONS.memoryCost},t=${ARGON2ID_OPTIONS.timeCost},p=${ARGON2ID_OPTIONS.parallelism}`,
    );
  });

  it("uses a unique cryptographic salt so identical passwords produce different hashes", async () => {
    const first = await hashPassword("SamePassword#99");
    const second = await hashPassword("SamePassword#99");
    expect(first).not.toBe(second);
    expect(await verifyPassword("SamePassword#99", first)).toBe(true);
    expect(await verifyPassword("SamePassword#99", second)).toBe(true);
  });

  it("returns true for a matching password and false for an incorrect password", async () => {
    const hash = await hashPassword("Kovai@BuildMart1");
    expect(await verifyPassword("Kovai@BuildMart1", hash)).toBe(true);
    expect(await verifyPassword("Kovai@BuildMart2", hash)).toBe(false);
  });

  it("preserves exact whitespace without trimming passwords", async () => {
    const hash = await hashPassword("  spaced-pass  ");
    expect(await verifyPassword("  spaced-pass  ", hash)).toBe(true);
    expect(await verifyPassword("spaced-pass", hash)).toBe(false);
  });

  it("handles malformed or non-Argon2 stored hashes safely by returning false", async () => {
    expect(await verifyPassword("anything", "not-an-argon2-hash")).toBe(false);
    expect(await verifyPassword("anything", "$argon2id$v=19$m=65536,t=3,p=4$bad")).toBe(false);
    expect(await verifyPassword("anything", "")).toBe(false);
  });

  it("rejects empty passwords explicitly on hash and returns false on verify", async () => {
    await expect(hashPassword("")).rejects.toBeInstanceOf(PasswordValidationError);
    const validHash = await hashPassword("NonEmpty1!");
    expect(await verifyPassword("", validHash)).toBe(false);
  });
});
