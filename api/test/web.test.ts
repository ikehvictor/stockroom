import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createApp, type HealthProbe } from "../src/app.js";

const up: HealthProbe = async () => "ok";
const webDir = mkdtempSync(path.join(tmpdir(), "stockroom-web-"));
writeFileSync(path.join(webDir, "index.html"), "<!doctype html><title>StockRoom</title>");
writeFileSync(path.join(webDir, "favicon.svg"), "<svg/>");
mkdirSync(path.join(webDir, "assets"));
writeFileSync(path.join(webDir, "assets", "index-abc123.js"), "console.log('app');");

afterAll(() => rmSync(webDir, { recursive: true, force: true }));

function app(dir?: string) {
  return createApp({ corsOrigins: [], probes: { database: up, redis: up }, webDir: dir });
}

describe("serving the web app", () => {
  it("serves the home page", async () => {
    const res = await request(app(webDir)).get("/");
    expect(res.status).toBe(200);
    expect(res.text).toContain("<title>StockRoom</title>");
  });

  it("serves hashed assets with a long cache", async () => {
    const res = await request(app(webDir)).get("/assets/index-abc123.js");
    expect(res.status).toBe(200);
    expect(res.text).toContain("console.log");
    expect(res.headers["cache-control"]).toContain("immutable");
  });

  it("returns 404, not the web page, for an asset that no longer exists", async () => {
    const res = await request(app(webDir)).get("/assets/index-OLD.js");
    expect(res.status).toBe(404);
    expect(res.headers["content-type"]).not.toContain("text/html");
  });

  it("returns a JSON 404 for any missing file", async () => {
    const res = await request(app(webDir)).get("/missing.png");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "not_found" });
  });

  it("makes browsers recheck the home page and other top-level files", async () => {
    const home = await request(app(webDir)).get("/");
    expect(home.headers["cache-control"]).toBe("no-cache");
    const direct = await request(app(webDir)).get("/index.html");
    expect(direct.headers["cache-control"]).toBe("no-cache");
    const icon = await request(app(webDir)).get("/favicon.svg");
    expect(icon.status).toBe(200);
    expect(icon.headers["cache-control"]).toBe("no-cache");
  });

  it("serves the app for other page addresses", async () => {
    const res = await request(app(webDir)).get("/stock/123");
    expect(res.status).toBe(200);
    expect(res.text).toContain("<title>StockRoom</title>");
  });

  it("keeps unknown API routes as JSON 404s", async () => {
    const res = await request(app(webDir)).get("/api/v1/nope");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "not_found" });
  });

  it("still answers the health check", async () => {
    const res = await request(app(webDir)).get("/api/v1/health");
    expect(res.status).toBe(200);
  });

  it("serves nothing when the web app is not built", async () => {
    const res = await request(app(path.join(webDir, "missing"))).get("/");
    expect(res.status).toBe(404);
  });
});
