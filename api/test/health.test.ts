import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp, type HealthProbe } from "../src/app.js";

const up: HealthProbe = async () => "ok";
const down: HealthProbe = async () => {
  throw new Error("unreachable");
};
const hangs: HealthProbe = () => new Promise(() => {});

function appWith(database: HealthProbe, redis: HealthProbe) {
  return createApp({ corsOrigins: ["http://localhost:5173"], probes: { database, redis } });
}

describe("GET /api/v1/health", () => {
  it("returns 200 when the database and Redis are up", async () => {
    const res = await request(appWith(up, up)).get("/api/v1/health");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "ok", database: "up", redis: "up" });
  });

  it("returns 503 and names the failing dependency", async () => {
    const res = await request(appWith(up, down)).get("/api/v1/health");
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ status: "degraded", database: "up", redis: "down" });
  });

  it("treats a probe that never answers as down", async () => {
    const res = await request(appWith(hangs, up)).get("/api/v1/health");
    expect(res.status).toBe(503);
    expect(res.body.database).toBe("down");
  }, 5000);
});

describe("unknown API routes", () => {
  it("return a JSON 404", async () => {
    const res = await request(appWith(up, up)).get("/api/v1/nope");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "not_found" });
  });
});

describe("errors", () => {
  it("answers malformed JSON with a JSON 400 and no stack trace", async () => {
    const res = await request(appWith(up, up))
      .post("/api/v1/health")
      .set("Content-Type", "application/json")
      .send("{bad");
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "invalid_json" });
    expect(res.text).not.toMatch(/at .*\.js/);
  });
});

describe("CORS", () => {
  it("allows the configured web origin", async () => {
    const res = await request(appWith(up, up))
      .get("/api/v1/health")
      .set("Origin", "http://localhost:5173");
    expect(res.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
  });

  it("does not allow other origins", async () => {
    const res = await request(appWith(up, up))
      .get("/api/v1/health")
      .set("Origin", "https://evil.example");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });
});
