import { randomBytes } from "node:crypto";
import { SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { UserRole } from "../src/generated/prisma/enums.js";
import {
  DEFAULT_JWT_AUDIENCE,
  DEFAULT_JWT_ISSUER,
  JWT_ALGORITHM,
  JwtConfigurationError,
  JwtVerificationError,
  signAccessToken,
  verifyAccessToken,
} from "../src/modules/auth/jwt.js";

function freshTestSecret(): string {
  return randomBytes(32).toString("hex");
}

describe("JWT utilities (jose)", () => {
  it("signs and verifies a valid access token with expected claims and 8h default lifetime", async () => {
    const secret = freshTestSecret();
    const token = await signAccessToken(
      { userId: "user-123", companyId: "comp-456", role: UserRole.YARD_SUPERVISOR },
      { secret },
    );

    expect(token.split(".")).toHaveLength(3);

    const verified = await verifyAccessToken(token, { secret });
    expect(verified.userId).toBe("user-123");
    expect(verified.companyId).toBe("comp-456");
    expect(verified.role).toBe(UserRole.YARD_SUPERVISOR);
    expect(verified.iss).toBe(DEFAULT_JWT_ISSUER);
    expect(verified.aud).toBe(DEFAULT_JWT_AUDIENCE);
    expect(verified.exp - verified.iat).toBe(8 * 3600);
  });

  it("accepts all six existing UserRole enum values", async () => {
    const secret = freshTestSecret();
    for (const role of Object.values(UserRole)) {
      const token = await signAccessToken({ userId: "u-1", companyId: "c-1", role }, { secret });
      const verified = await verifyAccessToken(token, { secret });
      expect(verified.role).toBe(role);
    }
  });

  it("respects custom expiresIn and rejects expired tokens using controlled verification clock", async () => {
    const secret = freshTestSecret();
    const token = await signAccessToken(
      { userId: "u-1", companyId: "c-1", role: UserRole.ADMINISTRATOR },
      { secret, expiresIn: "30m" },
    );

    const decoded = await verifyAccessToken(token, { secret });
    expect(decoded.exp - decoded.iat).toBe(30 * 60);

    // Just before expiry -> valid
    const beforeExpiry = new Date((decoded.exp - 5) * 1000);
    await expect(verifyAccessToken(token, { secret, currentDate: beforeExpiry })).resolves.toMatchObject({
      userId: "u-1",
    });

    // After expiry -> rejected
    const afterExpiry = new Date((decoded.exp + 5) * 1000);
    await expect(verifyAccessToken(token, { secret, currentDate: afterExpiry })).rejects.toMatchObject({
      name: "JwtVerificationError",
      code: "token_expired",
    });
  });

  it("rejects modified tokens and invalid signatures", async () => {
    const secret = freshTestSecret();
    const otherSecret = freshTestSecret();
    const token = await signAccessToken(
      { userId: "u-1", companyId: "c-1", role: UserRole.PURCHASE },
      { secret },
    );

    const parts = token.split(".");
    const tamperedPayload = Buffer.from(
      JSON.stringify({ sub: "u-admin", companyId: "c-1", role: UserRole.ADMINISTRATOR }),
    ).toString("base64url");
    const tampered = `${parts[0]}.${tamperedPayload}.${parts[2]}`;

    await expect(verifyAccessToken(tampered, { secret })).rejects.toBeInstanceOf(JwtVerificationError);
    await expect(verifyAccessToken(token, { secret: otherSecret })).rejects.toBeInstanceOf(
      JwtVerificationError,
    );
    await expect(verifyAccessToken("not.a.jwt", { secret })).rejects.toBeInstanceOf(
      JwtVerificationError,
    );
  });

  it("rejects tokens signed with an unexpected algorithm", async () => {
    const secret = freshTestSecret();
    const key = new TextEncoder().encode(secret);

    const hs512Token = await new SignJWT({ companyId: "c-1", role: UserRole.VIEWER })
      .setProtectedHeader({ alg: "HS512", typ: "JWT" })
      .setSubject("u-1")
      .setIssuer(DEFAULT_JWT_ISSUER)
      .setAudience(DEFAULT_JWT_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime("8h")
      .sign(key);

    await expect(verifyAccessToken(hs512Token, { secret })).rejects.toBeInstanceOf(
      JwtVerificationError,
    );

    const unsignedToken = `${Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")}.${Buffer.from(JSON.stringify({ sub: "u-1", companyId: "c-1", role: UserRole.VIEWER })).toString("base64url")}.`;
    await expect(verifyAccessToken(unsignedToken, { secret })).rejects.toBeInstanceOf(
      JwtVerificationError,
    );
  });

  it("rejects tokens with an invalid issuer or audience", async () => {
    const secret = freshTestSecret();
    const token = await signAccessToken(
      { userId: "u-1", companyId: "c-1", role: UserRole.SHOWROOM_MANAGER },
      { secret, issuer: "wrong-issuer" },
    );
    await expect(verifyAccessToken(token, { secret })).rejects.toMatchObject({
      code: "invalid_claims",
    });

    const wrongAudToken = await signAccessToken(
      { userId: "u-1", companyId: "c-1", role: UserRole.SHOWROOM_STAFF },
      { secret, audience: "wrong-audience" },
    );
    await expect(verifyAccessToken(wrongAudToken, { secret })).rejects.toMatchObject({
      code: "invalid_claims",
    });
  });

  it("rejects tokens missing sub, missing companyId, or carrying an invalid role", async () => {
    const secret = freshTestSecret();
    const key = new TextEncoder().encode(secret);

    const missingSub = await new SignJWT({ companyId: "c-1", role: UserRole.VIEWER })
      .setProtectedHeader({ alg: JWT_ALGORITHM, typ: "JWT" })
      .setIssuer(DEFAULT_JWT_ISSUER)
      .setAudience(DEFAULT_JWT_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime("8h")
      .sign(key);
    await expect(verifyAccessToken(missingSub, { secret })).rejects.toMatchObject({
      code: "invalid_claims",
    });

    const missingCompany = await new SignJWT({ role: UserRole.VIEWER })
      .setProtectedHeader({ alg: JWT_ALGORITHM, typ: "JWT" })
      .setSubject("u-1")
      .setIssuer(DEFAULT_JWT_ISSUER)
      .setAudience(DEFAULT_JWT_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime("8h")
      .sign(key);
    await expect(verifyAccessToken(missingCompany, { secret })).rejects.toMatchObject({
      code: "invalid_claims",
    });

    const invalidRole = await new SignJWT({ companyId: "c-1", role: "SUPERUSER" })
      .setProtectedHeader({ alg: JWT_ALGORITHM, typ: "JWT" })
      .setSubject("u-1")
      .setIssuer(DEFAULT_JWT_ISSUER)
      .setAudience(DEFAULT_JWT_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime("8h")
      .sign(key);
    await expect(verifyAccessToken(invalidRole, { secret })).rejects.toMatchObject({
      code: "invalid_claims",
    });
  });

  it("fails safely when JWT_SECRET is missing or too short without leaking secret material", async () => {
    const prevSecret = process.env["JWT_SECRET"];
    const prevDb = process.env["DATABASE_URL"];
    delete process.env["JWT_SECRET"];
    delete process.env["DATABASE_URL"];

    try {
      await expect(
        signAccessToken({ userId: "u-1", companyId: "c-1", role: UserRole.VIEWER }),
      ).rejects.toBeInstanceOf(JwtConfigurationError);

      await expect(verifyAccessToken("a.b.c")).rejects.toBeInstanceOf(JwtConfigurationError);

      const shortSecret = "too-short-secret";
      await expect(
        signAccessToken(
          { userId: "u-1", companyId: "c-1", role: UserRole.VIEWER },
          { secret: shortSecret },
        ),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof JwtConfigurationError && !err.message.includes(shortSecret),
      );
    } finally {
      if (prevSecret !== undefined) process.env["JWT_SECRET"] = prevSecret;
      if (prevDb !== undefined) process.env["DATABASE_URL"] = prevDb;
    }
  });
});
