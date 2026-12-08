import type { Redis } from "ioredis";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { PrismaClient } from "../src/generated/prisma/client.js";
import { SiteKind, UserRole } from "../src/generated/prisma/enums.js";
import { verifyAccessToken } from "../src/modules/auth/jwt.js";
import { hashPassword } from "../src/modules/auth/password.js";
import { enforceLoginRateLimit, RateLimitExceededError, RateLimitUnavailableError } from "../src/modules/auth/rate-limit.js";

const TEST_JWT_SECRET = "stage4_unit_test_jwt_secret_at_least_32_bytes_long";

function makeAllowingRedis(): Redis {
  const counts = new Map<string, number>();
  return {
    eval: vi.fn(async (_script: string, _numKeys: number, key: string, windowMs: string) => {
      const next = (counts.get(key) ?? 0) + 1;
      counts.set(key, next);
      return [next, Number(windowMs)];
    }),
  } as unknown as Redis;
}

function makeMockAppPrisma(params: {
  lookupRow?: {
    user_id: string;
    company_id: string;
    password_hash: string;
    user_active: boolean;
    company_active: boolean;
    role: UserRole;
  } | null;
  userRecord?: {
    id: string;
    name: string;
    login: string;
    role: UserRole;
    active: boolean;
  } | null;
  sites?: Array<{
    id: string;
    code: string;
    name: string;
    kind: SiteKind;
    hasWeighbridge: boolean;
  }>;
  lookupError?: unknown;
  txError?: unknown;
}): PrismaClient {
  const fakeTx = {
    $queryRaw: vi.fn(async () => [{ set_config: params.lookupRow?.company_id ?? "" }]),
    appUser: {
      findFirst: vi.fn(async () =>
        params.userRecord
          ? {
              ...params.userRecord,
              company: { active: params.lookupRow?.company_active ?? true },
            }
          : null,
      ),
    },
    userSite: {
      findMany: vi.fn(async () => (params.sites ?? []).map((site) => ({ site }))),
    },
  };

  return {
    $queryRaw: vi.fn(async () => {
      if (params.lookupError !== undefined) throw params.lookupError;
      return params.lookupRow ? [params.lookupRow] : [];
    }),
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      if (params.txError !== undefined) throw params.txError;
      return fn(fakeTx);
    }),
  } as unknown as PrismaClient;
}

function makeTestApp(appPrisma: PrismaClient | null, redis: Redis = makeAllowingRedis(), jwtSecret = TEST_JWT_SECRET) {
  return createApp({
    corsOrigins: [],
    probes: { database: async () => 1, redis: async () => "PONG" },
    auth: {
      appPrisma,
      redis,
      jwtOptions: jwtSecret ? { secret: jwtSecret, expiresIn: "8h" } : { secret: "", expiresIn: "8h" },
    },
  });
}

describe("POST /api/v1/auth/login (unit tests)", () => {
  it("authenticates valid credentials without trimming password, emits compliant JWT claims, and returns only expected fields", async () => {
    const rawPassword = "  Exact Password With Spaces!  ";
    const passwordHash = await hashPassword(rawPassword);

    const mockPrisma = makeMockAppPrisma({
      lookupRow: {
        user_id: "user-1",
        company_id: "comp-1",
        password_hash: passwordHash,
        user_active: true,
        company_active: true,
        role: UserRole.YARD_SUPERVISOR,
      },
      userRecord: {
        id: "user-1",
        name: "Murugan",
        login: "murugan",
        role: UserRole.YARD_SUPERVISOR,
        active: true,
      },
      sites: [
        {
          id: "site-1",
          code: "UK-01",
          name: "Ukkadam Yard",
          kind: SiteKind.YARD,
          hasWeighbridge: true,
        },
      ],
    });

    const app = makeTestApp(mockPrisma);

    // Leading/trailing whitespace in password must NOT be trimmed; stripped password must fail.
    const trimmedRes = await request(app)
      .post("/api/v1/auth/login")
      .send({ login: "murugan", password: rawPassword.trim() });
    expect(trimmedRes.status).toBe(401);
    expect(trimmedRes.body).toMatchObject({
      error: "invalid_credentials",
      message: "Invalid login or password",
    });

    // Exact password succeeds; login identifier whitespace is trimmed cleanly.
    const okRes = await request(app)
      .post("/api/v1/auth/login")
      .send({ login: "  murugan  ", password: rawPassword });

    expect(okRes.status).toBe(200);
    expect(okRes.body.tokenType).toBe("Bearer");
    expect(okRes.body.expiresIn).toBe("8h");
    expect(okRes.body.user).toEqual({
      id: "user-1",
      companyId: "comp-1",
      name: "Murugan",
      login: "murugan",
      role: UserRole.YARD_SUPERVISOR,
      siteIds: ["site-1"],
      sites: [
        {
          id: "site-1",
          code: "UK-01",
          name: "Ukkadam Yard",
          kind: SiteKind.YARD,
          hasWeighbridge: true,
        },
      ],
    });
    expect(JSON.stringify(okRes.body)).not.toContain("passwordHash");
    expect(JSON.stringify(okRes.body)).not.toContain(passwordHash);

    const claims = await verifyAccessToken(okRes.body.token, { secret: TEST_JWT_SECRET });
    expect(claims.userId).toBe("user-1");
    expect(claims.companyId).toBe("comp-1");
    expect(claims.role).toBe(UserRole.YARD_SUPERVISOR);
    expect(claims.iss).toBe("stockroom-api");
    expect(claims.aud).toBe("stockroom-web");
    expect(claims.exp - claims.iat).toBe(8 * 3600);
  });

  it("rejects missing, empty, malformed, and unexpected fields with 400", async () => {
    const app = makeTestApp(makeMockAppPrisma({ lookupRow: null }));

    const invalidPayloads: unknown[] = [
      {},
      { login: "", password: "secret" },
      { login: "   ", password: "secret" },
      { login: "alice", password: "" },
      { login: 123, password: "secret" },
      { login: "alice", password: 123 },
      { login: "alice", password: "secret", companyId: "comp-evil" },
      { login: "alice", password: "secret", role: "ADMINISTRATOR" },
      ["alice", "secret"],
    ];

    for (const payload of invalidPayloads) {
      const res = await request(app).post("/api/v1/auth/login").send(payload as object);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_request");
    }

    const badJson = await request(app)
      .post("/api/v1/auth/login")
      .set("Content-Type", "application/json")
      .send("{invalid-json");
    expect(badJson.status).toBe(400);
    expect(badJson.body).toMatchObject({ error: "invalid_json" });
  });

  it("fails closed with 503 when APP_DATABASE_URL (appPrisma) or JWT configuration is invalid", async () => {
    const noAppDb = makeTestApp(null);
    const resNoDb = await request(noAppDb)
      .post("/api/v1/auth/login")
      .send({ login: "alice", password: "secret" });
    expect(resNoDb.status).toBe(503);
    expect(resNoDb.body.error).toBe("authentication_not_configured");

    const hash = await hashPassword("correct-horse-battery-staple");
    const badJwtApp = makeTestApp(
      makeMockAppPrisma({
        lookupRow: {
          user_id: "u1",
          company_id: "c1",
          password_hash: hash,
          user_active: true,
          company_active: true,
          role: UserRole.VIEWER,
        },
      }),
      makeAllowingRedis(),
      "short",
    );

    const resBadJwt = await request(badJwtApp)
      .post("/api/v1/auth/login")
      .send({ login: "alice", password: "correct-horse-battery-staple" });
    expect(resBadJwt.status).toBe(503);
    expect(resBadJwt.body.error).toBe("authentication_not_configured");
    expect(JSON.stringify(resBadJwt.body)).not.toContain("short");
  });

  it("maps connectivity vs unexpected database errors safely without leaking internals", async () => {
    const connDownPrisma = makeMockAppPrisma({
      lookupError: Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:5432"), {
        code: "ECONNREFUSED",
      }),
    });
    const resDown = await request(makeTestApp(connDownPrisma))
      .post("/api/v1/auth/login")
      .send({ login: "alice", password: "password123" });
    expect(resDown.status).toBe(503);
    expect(resDown.body.error).toBe("service_unavailable");
    expect(JSON.stringify(resDown.body)).not.toContain("10.0.0.5");

    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const unexpectedPrisma = makeMockAppPrisma({
        lookupError: new Error("syntax error at internal_secret_table"),
      });
      const resUnexpected = await request(makeTestApp(unexpectedPrisma))
        .post("/api/v1/auth/login")
        .send({ login: "alice", password: "password123" });
      expect(resUnexpected.status).toBe(500);
      expect(resUnexpected.body).toMatchObject({ error: "internal_error" });
      expect(JSON.stringify(resUnexpected.body)).not.toContain("internal_secret_table");
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("enforces per-IP and per-login Redis rate limiting and fails closed when Redis fails", async () => {
    const redis = makeAllowingRedis();
    const evalSpy = redis.eval as unknown as ReturnType<typeof vi.fn>;

    for (let i = 0; i < 3; i++) {
      await enforceLoginRateLimit(
        redis,
        { ip: "127.0.0.1", login: "Alice" },
        {
          perIp: { windowMs: 60_000, maxAttempts: 10 },
          perLogin: { windowMs: 60_000, maxAttempts: 3 },
        },
      );
    }

    // Raw login must not be stored verbatim in Redis keys.
    const keysUsed = evalSpy.mock.calls.map((call) => String(call[2]));
    expect(keysUsed.every((key) => !key.toLowerCase().includes("alice"))).toBe(true);

    await expect(
      enforceLoginRateLimit(
        redis,
        { ip: "127.0.0.2", login: "alice" },
        {
          perIp: { windowMs: 60_000, maxAttempts: 10 },
          perLogin: { windowMs: 60_000, maxAttempts: 3 },
        },
      ),
    ).rejects.toBeInstanceOf(RateLimitExceededError);

    const brokenRedis = {
      eval: vi.fn(async () => {
        throw new Error("Connection is closed");
      }),
    } as unknown as Redis;

    await expect(
      enforceLoginRateLimit(brokenRedis, { ip: "127.0.0.1", login: "alice" }),
    ).rejects.toBeInstanceOf(RateLimitUnavailableError);
  });
});
