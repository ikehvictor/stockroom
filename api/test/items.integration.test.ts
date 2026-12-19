import { randomBytes, randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadEnv } from "../src/config/env.js";
import { UserRole, type PrismaClient } from "../src/generated/prisma/client.js";
import { createAdminPrisma, createAppPrisma } from "../src/lib/prisma.js";
import { createRedis } from "../src/lib/redis.js";
import { signAccessToken } from "../src/modules/auth/jwt.js";
import { createAuthenticateMiddleware } from "../src/modules/auth/middleware.js";
import { hashPassword } from "../src/modules/auth/password.js";

// GET /api/v1/items through the restricted stockroom_app role: a user sees only their own
// company's items, can search by code or name, and must be signed in.

const SECRET = "items_integration_jwt_secret_at_least_32_bytes_long";
const env = loadEnv();
const adminPrisma = createAdminPrisma(env.DATABASE_URL);
const redis = createRedis(env.REDIS_URL);
let appPrisma!: PrismaClient;
let tempRole: string | null = null;
const companies: string[] = [];
const units: string[] = [];
let tokenA = "";
let tokenB = "";

async function seedCompany(tag: string, itemNames: string[]) {
  const company = await adminPrisma.company.create({ data: { name: `Items-${tag}-${randomUUID()}` } });
  companies.push(company.id);
  const unit = `U_${tag}_${randomBytes(3).toString("hex")}`;
  units.push(unit);
  await adminPrisma.unit.create({ data: { code: unit, name: "Piece" } });
  const category = await adminPrisma.category.create({ data: { companyId: company.id, name: `Cat-${tag}` } });
  const brand = await adminPrisma.brand.create({ data: { companyId: company.id, name: `Brand-${tag}` } });
  for (const [i, name] of itemNames.entries()) {
    await adminPrisma.item.create({
      data: {
        companyId: company.id,
        code: `${tag}-${String(i + 1).padStart(3, "0")}`,
        name,
        categoryId: category.id,
        brandId: brand.id,
        baseUnit: unit,
      },
    });
  }
  const user = await adminPrisma.appUser.create({
    data: {
      companyId: company.id,
      name: `Viewer ${tag}`,
      login: `items-${tag.toLowerCase()}-${randomUUID()}`,
      passwordHash: await hashPassword("Items!Check1"),
      role: UserRole.VIEWER,
    },
  });
  return signAccessToken({ userId: user.id, companyId: company.id, role: UserRole.VIEWER }, { secret: SECRET });
}

function makeApp() {
  const authenticate = createAuthenticateMiddleware({
    appPrisma,
    redis,
    jwtOptions: { secret: SECRET },
    cacheTtlSeconds: 0,
  });
  return createApp({
    corsOrigins: [],
    probes: { database: async () => 1, redis: async () => 1 },
    items: { prisma: appPrisma, authenticate },
  });
}

beforeAll(async () => {
  let appUrl = env.APP_DATABASE_URL?.trim();
  if (!appUrl) {
    const pw = randomBytes(24).toString("hex");
    tempRole = `stockroom_app_items_${randomBytes(6).toString("hex")}`;
    await adminPrisma.$executeRawUnsafe(
      `CREATE ROLE "${tempRole}" LOGIN PASSWORD '${pw}' NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOBYPASSRLS IN ROLE stockroom_app`,
    );
    const u = new URL(env.DATABASE_URL);
    u.username = tempRole;
    u.password = pw;
    appUrl = u.toString();
  }
  appPrisma = createAppPrisma(appUrl);
  tokenA = await seedCompany("IA", ["TMT Bar 12mm", "Cement OPC 53", "Vitrified Tile 600x600"]);
  tokenB = await seedCompany("IB", ["Secret Item Of Company B"]);
});

afterAll(async () => {
  for (const id of companies) {
    await adminPrisma.appUser.deleteMany({ where: { companyId: id } });
    await adminPrisma.item.deleteMany({ where: { companyId: id } });
    await adminPrisma.category.deleteMany({ where: { companyId: id } });
    await adminPrisma.brand.deleteMany({ where: { companyId: id } });
    await adminPrisma.company.deleteMany({ where: { id } });
  }
  await adminPrisma.unit.deleteMany({ where: { code: { in: units } } });
  await appPrisma?.$disconnect();
  if (tempRole) await adminPrisma.$executeRawUnsafe(`DROP ROLE IF EXISTS "${tempRole}"`);
  await adminPrisma.$disconnect();
  await redis.quit();
});

describe("GET /api/v1/items", () => {
  it("needs a valid token", async () => {
    const res = await request(makeApp()).get("/api/v1/items");
    expect(res.status).toBe(401);
  });

  it("lists only the caller's company items, in code order, with category and brand", async () => {
    const res = await request(makeApp()).get("/api/v1/items").set("Authorization", `Bearer ${tokenA}`);
    expect(res.body).not.toHaveProperty("error");
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(3);
    expect(res.body.items.map((i: { code: string }) => i.code)).toEqual(["IA-001", "IA-002", "IA-003"]);
    expect(res.body.items[0]).toMatchObject({ name: "TMT Bar 12mm", category: "Cat-IA", brand: "Brand-IA", active: true });

    const other = await request(makeApp()).get("/api/v1/items").set("Authorization", `Bearer ${tokenB}`);
    expect(other.body.items.map((i: { name: string }) => i.name)).toEqual(["Secret Item Of Company B"]);
  });

  it("searches code and name without case, and pages", async () => {
    const app = makeApp();
    const byName = await request(app).get("/api/v1/items?search=cement").set("Authorization", `Bearer ${tokenA}`);
    expect(byName.body.items.map((i: { code: string }) => i.code)).toEqual(["IA-002"]);

    const otherCompanyTerm = await request(app).get("/api/v1/items?search=secret").set("Authorization", `Bearer ${tokenA}`);
    expect(otherCompanyTerm.body).toMatchObject({ items: [], total: 0 });

    const page = await request(app).get("/api/v1/items?limit=2&offset=2").set("Authorization", `Bearer ${tokenA}`);
    expect(page.body).toMatchObject({ total: 3, limit: 2, offset: 2 });
    expect(page.body.items).toHaveLength(1);

    const bad = await request(app).get("/api/v1/items?limit=1000").set("Authorization", `Bearer ${tokenA}`);
    expect(bad.status).toBe(400);
  });

  it("filters by group and brand", async () => {
    const app = makeApp();
    const facets = await request(app).get("/api/v1/items/facets").set("Authorization", `Bearer ${tokenA}`);
    const categoryId = facets.body.categories[0].id as string;
    const brandId = facets.body.brands[0].id as string;
    const byCategory = await request(app).get(`/api/v1/items?categoryId=${categoryId}`).set("Authorization", `Bearer ${tokenA}`);
    expect(byCategory.body.total).toBe(3);
    const both = await request(app)
      .get(`/api/v1/items?categoryId=${categoryId}&brandId=${brandId}&search=cement`)
      .set("Authorization", `Bearer ${tokenA}`);
    expect(both.body.items.map((i: { code: string }) => i.code)).toEqual(["IA-002"]);
    // Another company's group id finds nothing, not an error.
    const other = await request(app).get(`/api/v1/items?categoryId=${categoryId}`).set("Authorization", `Bearer ${tokenB}`);
    expect(other.body).toMatchObject({ items: [], total: 0 });
  });
});

describe("GET /api/v1/items/facets", () => {
  it("needs a valid token", async () => {
    const res = await request(makeApp()).get("/api/v1/items/facets");
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ error: "unauthorized", requestId: expect.any(String) });
  });

  it("counts the caller's items by group, brand and unit, and nothing of other companies", async () => {
    const res = await request(makeApp()).get("/api/v1/items/facets").set("Authorization", `Bearer ${tokenA}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      total: 3,
      inactive: 0,
      categories: [{ name: "Cat-IA", items: 3 }],
      brands: [{ name: "Brand-IA", items: 3 }],
      units: [{ items: 3 }],
    });
    const other = await request(makeApp()).get("/api/v1/items/facets").set("Authorization", `Bearer ${tokenB}`);
    expect(other.body).toMatchObject({ total: 1, categories: [{ name: "Cat-IB", items: 1 }] });
  });
});
