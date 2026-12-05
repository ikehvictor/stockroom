import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadEnv } from "../src/config/env.js";
import { createPrisma } from "../src/lib/prisma.js";
import { createRedis } from "../src/lib/redis.js";

// Runs against the real PostgreSQL and Redis from docker-compose.yml
// (locally) or the service containers in CI. Needs migrations applied.
const env = loadEnv();
const prisma = createPrisma(env.DATABASE_URL);
const redis = createRedis(env.REDIS_URL);

afterAll(async () => {
  await prisma.$disconnect();
  await redis.quit();
});

describe("real services", () => {
  it("health check reports PostgreSQL and Redis up", async () => {
    const app = createApp({
      corsOrigins: [],
      probes: { database: () => prisma.$queryRaw`SELECT 1`, redis: () => redis.ping() },
    });
    const res = await request(app).get("/api/v1/health");
    expect(res.body).toMatchObject({ status: "ok", database: "up", redis: "up" });
  });

  it("can write and read a company through Prisma", async () => {
    const created = await prisma.company.create({ data: { name: "Test Company" } });
    try {
      const found = await prisma.company.findUnique({ where: { id: created.id } });
      expect(found?.name).toBe("Test Company");
      expect(found?.active).toBe(true);
    } finally {
      await prisma.company.delete({ where: { id: created.id } });
    }
  });
});
