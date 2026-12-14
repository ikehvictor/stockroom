import express from "express";
import type { Redis } from "ioredis";
import { SignJWT } from "jose";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../src/generated/prisma/client.js";
import { SiteKind, UserRole } from "../src/generated/prisma/enums.js";
import { signAccessToken } from "../src/modules/auth/jwt.js";
import { createAuthenticateMiddleware } from "../src/modules/auth/middleware.js";
import type { AuthContext } from "../src/modules/ledger/types.js";

const TEST_SECRET = "stage5_middleware_unit_test_secret_at_least_32_bytes";

function makeMemoryRedis(): Redis & { store: Map<string, string>; setCalls: Array<{ ttl: number }> } {
  const store = new Map<string, string>();
  const setCalls: Array<{ ttl: number }> = [];
  return {
    store,
    setCalls,
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(async (key: string, value: string, _mode?: string, ttl?: number) => {
      store.set(key, value);
      if (typeof ttl === "number") setCalls.push({ ttl });
      return "OK";
    }),
    del: vi.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
  } as unknown as Redis & { store: Map<string, string>; setCalls: Array<{ ttl: number }> };
}

function makeMockPrisma(opts: {
  user?: {
    id: string;
    name: string;
    login: string;
    role: UserRole;
    active: boolean;
    company: { active: boolean };
  } | null;
  sites?: Array<{
    id: string;
    code: string;
    name: string;
    kind: SiteKind;
    hasWeighbridge: boolean;
  }>;
  txError?: unknown;
}): PrismaClient {
  const fakeTx = {
    $queryRaw: vi.fn(async () => [{ set_config: "comp-1" }]),
    appUser: {
      findFirst: vi.fn(async () => (opts.user === undefined ? null : opts.user)),
    },
    userSite: {
      findMany: vi.fn(async () => (opts.sites ?? []).map((site) => ({ site }))),
    },
  };

  return {
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      if (opts.txError !== undefined) throw opts.txError;
      return fn(fakeTx);
    }),
  } as unknown as PrismaClient;
}

function buildProtectedTestApp(params: {
  appPrisma: PrismaClient | null;
  redis?: Redis | null;
  jwtSecret?: string;
  cacheTtlSeconds?: number;
  redisTimeoutMs?: number;
}) {
  const app = express();
  app.use(express.json());
  const authenticate = createAuthenticateMiddleware({
    appPrisma: params.appPrisma,
    redis: params.redis,
    jwtOptions:
      params.jwtSecret === undefined
        ? { secret: TEST_SECRET }
        : { secret: params.jwtSecret },
    cacheTtlSeconds: params.cacheTtlSeconds,
    redisTimeoutMs: params.redisTimeoutMs,
  });

  app.post("/protected", authenticate, (_req, res) => {
    const auth = (res.locals as { auth?: AuthContext }).auth;
    res.json({ auth });
  });
  return app;
}

describe("createAuthenticateMiddleware (unit tests)", () => {
  it("accepts a valid Bearer token, populates res.locals.auth from DB, and ignores spoofed inputs", async () => {
    const token = await signAccessToken(
      { userId: "user-1", companyId: "comp-1", role: UserRole.VIEWER },
      { secret: TEST_SECRET },
    );

    const mockPrisma = makeMockPrisma({
      user: {
        id: "user-1",
        name: "Alice",
        login: "alice",
        role: UserRole.YARD_SUPERVISOR,
        active: true,
        company: { active: true },
      },
      sites: [
        {
          id: "site-uk",
          code: "UK-01",
          name: "Ukkadam",
          kind: SiteKind.YARD,
          hasWeighbridge: true,
        },
      ],
    });

    const app = buildProtectedTestApp({ appPrisma: mockPrisma, redis: null });

    const res = await request(app)
      .post("/protected?companyId=evil-co&userId=evil-user")
      .set("Authorization", `Bearer ${token}`)
      .set("x-company-id", "evil-co")
      .send({
        companyId: "evil-co",
        userId: "evil-user",
        role: "ADMINISTRATOR",
        allowedSiteIds: ["evil-site"],
      });

    expect(res.status).toBe(200);
    expect(res.body.auth).toEqual({
      companyId: "comp-1",
      userId: "user-1",
      role: UserRole.YARD_SUPERVISOR,
      allowedSiteIds: ["site-uk"],
    });
  });

  it("rejects missing, malformed, and unsupported Authorization headers consistently", async () => {
    const app = buildProtectedTestApp({
      appPrisma: makeMockPrisma({}),
      redis: null,
    });

    const missing = await request(app).post("/protected").send({});
    expect(missing.status).toBe(401);
    expect(missing.body).toMatchObject({ error: "unauthorized", message: "Authentication required" });

    const invalidHeaders = [
      "",
      "   ",
      "Basic dXNlcjpwYXNz",
      "Token abc.def.ghi",
      "Bearer",
      "Bearer   ",
      "Bearer part1 part2",
    ];

    for (const header of invalidHeaders) {
      const res = await request(app)
        .post("/protected")
        .set("Authorization", header)
        .send({});
      expect(res.status).toBe(401);
      expect(res.body).toMatchObject({ error: "unauthorized", message: "Authentication required" });
    }
  });

  it("rejects invalid signature, expired JWT, wrong issuer/audience, missing sub, and invalid role with consistent 401", async () => {
    const app = buildProtectedTestApp({
      appPrisma: makeMockPrisma({}),
      redis: null,
    });

    const key = new TextEncoder().encode(TEST_SECRET);

    const nowSec = Math.floor(Date.now() / 1000);
    const expiredToken = await new SignJWT({
      companyId: "c1",
      role: UserRole.VIEWER,
    })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setSubject("u1")
      .setIssuer("stockroom-api")
      .setAudience("stockroom-web")
      .setIssuedAt(nowSec - 120)
      .setExpirationTime(nowSec - 60)
      .sign(key);

    const wrongIssuerToken = await signAccessToken(
      { userId: "u1", companyId: "c1", role: UserRole.VIEWER },
      { secret: TEST_SECRET, issuer: "other-issuer" },
    );

    const wrongAudienceToken = await signAccessToken(
      { userId: "u1", companyId: "c1", role: UserRole.VIEWER },
      { secret: TEST_SECRET, audience: "other-audience" },
    );

    const wrongSecretToken = await signAccessToken(
      { userId: "u1", companyId: "c1", role: UserRole.VIEWER },
      { secret: "different_secret_key_also_32_bytes_long_minimum" },
    );

    const missingSubToken = await new SignJWT({
      companyId: "c1",
      role: UserRole.VIEWER,
    })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuer("stockroom-api")
      .setAudience("stockroom-web")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(key);

    const invalidRoleToken = await new SignJWT({
      companyId: "c1",
      role: "SUPER_ADMIN",
    })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setSubject("u1")
      .setIssuer("stockroom-api")
      .setAudience("stockroom-web")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(key);

    for (const badToken of [
      "not-a-jwt",
      "a.b.c",
      expiredToken,
      wrongIssuerToken,
      wrongAudienceToken,
      wrongSecretToken,
      missingSubToken,
      invalidRoleToken,
    ]) {
      const res = await request(app)
        .post("/protected")
        .set("Authorization", `Bearer ${badToken}`)
        .send({});
      expect(res.status).toBe(401);
      expect(res.body).toMatchObject({ error: "unauthorized", message: "Authentication required" });
    }
  });

  it("falls back safely to PostgreSQL when Redis is unavailable and caches bounded authorization context when available", async () => {
    const token = await signAccessToken(
      { userId: "user-cache", companyId: "comp-cache", role: UserRole.PURCHASE },
      { secret: TEST_SECRET },
    );

    const dbUser = {
      id: "user-cache",
      name: "Purchase User",
      login: "purchase1",
      role: UserRole.PURCHASE,
      active: true,
      company: { active: true },
    };

    // 1. Redis down -> fallback to PostgreSQL succeeds
    const brokenRedis = {
      get: vi.fn(async () => {
        throw new Error("Redis ECONNREFUSED");
      }),
      set: vi.fn(async () => {
        throw new Error("Redis ECONNREFUSED");
      }),
    } as unknown as Redis;

    const prismaForFallback = makeMockPrisma({
      user: dbUser,
      sites: [
        {
          id: "site-1",
          code: "UK-01",
          name: "Yard",
          kind: SiteKind.YARD,
          hasWeighbridge: true,
        },
      ],
    });

    const fallbackApp = buildProtectedTestApp({
      appPrisma: prismaForFallback,
      redis: brokenRedis,
      cacheTtlSeconds: 60,
    });
    const fallbackRes = await request(fallbackApp)
      .post("/protected")
      .set("Authorization", `Bearer ${token}`)
      .send({});
    expect(fallbackRes.status).toBe(200);
    expect(fallbackRes.body.auth).toEqual({
      companyId: "comp-cache",
      userId: "user-cache",
      role: UserRole.PURCHASE,
      allowedSiteIds: ["site-1"],
    });
    expect(prismaForFallback.$transaction).toHaveBeenCalledTimes(1);

    // 2. Healthy Redis -> stores bounded 60s TTL entry and skips duplicate DB read on hit
    const memoryRedis = makeMemoryRedis();
    const prismaForCache = makeMockPrisma({
      user: dbUser,
      sites: [
        {
          id: "site-1",
          code: "UK-01",
          name: "Yard",
          kind: SiteKind.YARD,
          hasWeighbridge: true,
        },
      ],
    });
    const cachedApp = buildProtectedTestApp({
      appPrisma: prismaForCache,
      redis: memoryRedis,
      cacheTtlSeconds: 60,
    });

    const first = await request(cachedApp)
      .post("/protected")
      .set("Authorization", `Bearer ${token}`)
      .send({});
    const second = await request(cachedApp)
      .post("/protected")
      .set("Authorization", `Bearer ${token}`)
      .send({});

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.auth).toEqual(first.body.auth);
    expect(prismaForCache.$transaction).toHaveBeenCalledTimes(1);
    expect(memoryRedis.setCalls).toEqual([{ ttl: 60 }]);
    expect([...memoryRedis.store.values()].every((v) => !v.includes(token))).toBe(true);
  });

  it("fails closed when database or JWT config is unavailable and never logs Bearer tokens", async () => {
    const token = await signAccessToken(
      { userId: "u-log", companyId: "c-log", role: UserRole.VIEWER },
      { secret: TEST_SECRET },
    );

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      // Null appPrisma -> 503
      const noDbApp = buildProtectedTestApp({ appPrisma: null, redis: null });
      const resNoDb = await request(noDbApp)
        .post("/protected")
        .set("Authorization", `Bearer ${token}`)
        .send({});
      expect(resNoDb.status).toBe(503);
      expect(resNoDb.body.error).toBe("authentication_not_configured");

      // DB connectivity error -> 503
      const connDownPrisma = makeMockPrisma({
        txError: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), {
          code: "ECONNREFUSED",
        }),
      });
      const downApp = buildProtectedTestApp({ appPrisma: connDownPrisma, redis: null });
      const resDown = await request(downApp)
        .post("/protected")
        .set("Authorization", `Bearer ${token}`)
        .send({});
      expect(resDown.status).toBe(503);
      expect(resDown.body.error).toBe("service_unavailable");

      // Unexpected DB error -> 500 without leaking token or secret
      const unexpectedPrisma = makeMockPrisma({
        txError: new Error("unexpected PG internal dump"),
      });
      const unexpectedApp = buildProtectedTestApp({ appPrisma: unexpectedPrisma, redis: null });
      const resUnexpected = await request(unexpectedApp)
        .post("/protected")
        .set("Authorization", `Bearer ${token}`)
        .send({});
      expect(resUnexpected.status).toBe(500);
      expect(resUnexpected.body).toMatchObject({ error: "internal_error" });
      expect(JSON.stringify(resUnexpected.body)).not.toContain("unexpected PG");

      // Bad JWT config -> 503 without leaking secret
      const badJwtApp = buildProtectedTestApp({
        appPrisma: makeMockPrisma({}),
        redis: null,
        jwtSecret: "short",
      });
      const resBadJwt = await request(badJwtApp)
        .post("/protected")
        .set("Authorization", `Bearer ${token}`)
        .send({});
      expect(resBadJwt.status).toBe(503);
      expect(resBadJwt.body.error).toBe("authentication_not_configured");

      const allLoggedText = [
        ...errSpy.mock.calls.flat(),
        ...warnSpy.mock.calls.flat(),
        ...logSpy.mock.calls.flat(),
      ]
        .map((entry) => String(entry))
        .join("\n");
      expect(allLoggedText).not.toContain(token);
      expect(allLoggedText).not.toContain(TEST_SECRET);
    } finally {
      errSpy.mockRestore();
      warnSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});
