import { describe, expect, it } from "vitest";
import { loadEnv, withDerivedAppDatabaseUrl } from "../src/config/env.js";
import { createAppPrisma, createOptionalAppPrisma } from "../src/lib/prisma.js";

const BASE_ENV = {
  DATABASE_URL: "postgresql://stockroom:admin_secret_pw@localhost:5432/stockroom?schema=public",
  REDIS_URL: "redis://localhost:6379",
};

describe("APP_DATABASE_URL environment & client separation", () => {
  it("allows APP_DATABASE_URL to be omitted in development and test", () => {
    const devEnv = loadEnv({ ...BASE_ENV, NODE_ENV: "development" });
    expect(devEnv.APP_DATABASE_URL).toBeUndefined();
    expect(createOptionalAppPrisma(devEnv)).toBeNull();

    const testEnv = loadEnv({ ...BASE_ENV, NODE_ENV: "test" });
    expect(testEnv.APP_DATABASE_URL).toBeUndefined();
    expect(createOptionalAppPrisma(testEnv)).toBeNull();
  });

  it("requires APP_DATABASE_URL in production and never falls back to DATABASE_URL", () => {
    expect(() =>
      loadEnv({
        ...BASE_ENV,
        NODE_ENV: "production",
        JWT_SECRET: "a_very_strong_random_jwt_secret_value_32_bytes_plus",
      }),
    ).toThrow(/APP_DATABASE_URL/i);

    expect(() =>
      createOptionalAppPrisma({
        NODE_ENV: "production",
        APP_DATABASE_URL: undefined,
      }),
    ).toThrow(/APP_DATABASE_URL/i);

    expect(() => createAppPrisma("")).toThrow(/APP_DATABASE_URL/i);
  });

  it("rejects production APP_DATABASE_URL that reuses DATABASE_URL", () => {
    expect(() =>
      loadEnv({
        ...BASE_ENV,
        NODE_ENV: "production",
        JWT_SECRET: "a_very_strong_random_jwt_secret_value_32_bytes_plus",
        APP_DATABASE_URL: BASE_ENV.DATABASE_URL,
      }),
    ).toThrow(/APP_DATABASE_URL/);
  });

  it("rejects malformed APP_DATABASE_URL without leaking secret strings in error messages", () => {
    const secretLikeToken = "super_secret_leaked_token_12345";
    let caught: unknown;
    try {
      loadEnv({
        ...BASE_ENV,
        NODE_ENV: "development",
        APP_DATABASE_URL: `mysql://user:${secretLikeToken}@localhost:3306/db`,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    const msg = (caught as Error).message;
    expect(msg).toContain("APP_DATABASE_URL");
    expect(msg).not.toContain(secretLikeToken);
  });

  it("accepts a distinct valid APP_DATABASE_URL in production", async () => {
    const prodEnv = loadEnv({
      ...BASE_ENV,
      NODE_ENV: "production",
      JWT_SECRET: "a_very_strong_random_jwt_secret_value_32_bytes_plus",
      APP_DATABASE_URL:
        "postgresql://stockroom_app:distinct_app_secret@localhost:5432/stockroom?schema=public",
    });

    const appPrisma = createOptionalAppPrisma(prodEnv);
    expect(appPrisma).not.toBeNull();
    await appPrisma?.$disconnect();
  });
});

describe("APP_DB_PASSWORD (Render) builds APP_DATABASE_URL from DATABASE_URL", () => {
  const STRONG_JWT = "a_very_strong_random_jwt_secret_value_32_bytes_plus";

  it("uses the owner's host and database with user stockroom_app and an encoded password", () => {
    const env = loadEnv({
      ...BASE_ENV,
      NODE_ENV: "production",
      JWT_SECRET: STRONG_JWT,
      APP_DB_PASSWORD: "p@ss/w+rd=with:odd#chars",
    });
    const url = new URL(env.APP_DATABASE_URL ?? "");
    expect(url.username).toBe("stockroom_app");
    expect(decodeURIComponent(url.password)).toBe("p@ss/w+rd=with:odd#chars");
    expect(url.host).toBe("localhost:5432");
    expect(url.pathname).toBe("/stockroom");
    expect(env.APP_DATABASE_URL).not.toBe(BASE_ENV.DATABASE_URL);
  });

  it("never overrides an explicit APP_DATABASE_URL", () => {
    const explicit = "postgresql://other_app:pw@db:5432/stockroom";
    const out = withDerivedAppDatabaseUrl({ ...BASE_ENV, APP_DATABASE_URL: explicit, APP_DB_PASSWORD: "x".repeat(30) });
    expect(out["APP_DATABASE_URL"]).toBe(explicit);
  });

  it("still requires one of them in production", () => {
    expect(() => loadEnv({ ...BASE_ENV, NODE_ENV: "production", JWT_SECRET: STRONG_JWT })).toThrow(/APP_DATABASE_URL/);
  });
});
