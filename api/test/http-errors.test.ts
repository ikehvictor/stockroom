import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { accessLog, errorHandler, HttpError, requestContext } from "../src/lib/http-errors.js";

const probes = { database: async () => 1, redis: async () => 1 };

/** A small app with the same request context and error handler as the real one. */
function appWith(route: express.RequestHandler) {
  const app = express();
  app.use(requestContext());
  app.use(express.json());
  app.post("/api/x", route);
  app.get("/api/x", route);
  app.use(errorHandler((err) => (err as { code?: string }).code === "P1001"));
  return app;
}

describe("error format", () => {
  it("gives every answer a request id, and puts it in error bodies", async () => {
    const app = createApp({ corsOrigins: [], probes });
    const ok = await request(app).get("/api/v1/health");
    expect(ok.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);

    const missing = await request(app).get("/api/v1/nothing-here");
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({
      error: "not_found",
      message: "Nothing was found at this address.",
      requestId: missing.headers["x-request-id"],
    });
  });

  it("keeps a safe X-Request-Id from the caller and replaces an unsafe one", async () => {
    const app = createApp({ corsOrigins: [], probes });
    const kept = await request(app).get("/api/v1/nope").set("X-Request-Id", "caller-id-1234");
    expect(kept.headers["x-request-id"]).toBe("caller-id-1234");
    expect(kept.body.requestId).toBe("caller-id-1234");
    const replaced = await request(app).get("/api/v1/nope").set("X-Request-Id", "bad id with spaces and <tags>");
    expect(replaced.headers["x-request-id"]).not.toContain("bad");
  });

  it("answers an unknown /api path with 404 even with the ledger mounted (no token needed)", async () => {
    const app = createApp({ corsOrigins: [], probes, ledger: { prisma: null, authenticate: (_q, _s, next) => next() } });
    const res = await request(app).get("/api/v1/does-not-exist");
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("not_found");
  });

  it("turns an HttpError into its status, code, message and details", async () => {
    const res = await request(
      appWith(() => {
        throw new HttpError(409, "conflict", "Already there.", { field: "code" });
      }),
    ).get("/api/x");
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: "conflict", message: "Already there.", details: { field: "code" } });
  });

  it("hides unexpected errors behind a plain 500, and logs them with the request id", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await request(
      appWith(async () => {
        throw new Error("secret connection string postgres://user:pw@host");
      }),
    ).get("/api/x");
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("internal_error");
    expect(JSON.stringify(res.body)).not.toContain("secret");
    expect(log.mock.calls[0]?.[0]).toContain(res.body.requestId);
    log.mockRestore();
  });

  it("answers 503 when the database cannot be reached", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await request(
      appWith(async () => {
        throw Object.assign(new Error("connect ECONNREFUSED"), { code: "P1001" });
      }),
    ).get("/api/x");
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ error: "service_unavailable", message: expect.stringMatching(/temporarily unavailable/) });
    log.mockRestore();
  });

  it("answers bad JSON with 400 and an oversized body with 413", async () => {
    const app = appWith((_req, res) => {
      res.json({ ok: true });
    });
    const bad = await request(app).post("/api/x").set("Content-Type", "application/json").send("{oops");
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ error: "invalid_json", message: expect.any(String), requestId: expect.any(String) });
    const big = await request(app).post("/api/x").set("Content-Type", "application/json").send(JSON.stringify({ a: "x".repeat(200_000) }));
    expect(big.status).toBe(413);
    expect(big.body.error).toBe("payload_too_large");
  });

  it("logs one line per API request without the query string", async () => {
    const lines: string[] = [];
    const app = express();
    app.use(requestContext());
    app.use(accessLog((line) => lines.push(line)));
    app.get("/api/y", (_req, res) => {
      res.status(204).end();
    });
    await request(app).get("/api/y?search=private");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^[0-9a-f-]{36} GET \/api\/y 204 \d+ms$/);
  });
});
