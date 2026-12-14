import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";

const app = createApp({
  corsOrigins: [],
  probes: {
    database: async () => undefined,
    redis: async () => undefined,
  },
  items: { prisma: null },
});

describe("fixed A.3 API routes", () => {
  it("recognizes the products search address", async () => {
    await request(app)
      .get("/api/v1/products?search=bar")
      .expect(503)
      .expect((res) => expect(res.body.error).toBe("authentication_not_configured"));
  });

  it("returns not found for an unknown product route", async () => {
    await request(app)
      .get("/api/v1/productz?search=bar")
      .expect(404)
      .expect((res) => expect(res.body.error).toBe("not_found"));
  });
});
