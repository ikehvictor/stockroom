import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadEnv } from "../src/config/env.js";
import { UserRole } from "../src/generated/prisma/client.js";
import { createAdminPrisma } from "../src/lib/prisma.js";
import { createRedis } from "../src/lib/redis.js";
import type { AuthContext } from "../src/modules/ledger/types.js";
import { createItemFileQueue, createItemFileWorker, loadItemFileAndWait, storeUpload } from "../src/modules/loader/job.js";
import { buildItemFile, SAMPLE_ROWS } from "./loader-fixture.js";

// Runs the whole load through real Redis, a real BullMQ worker and a real database:
// the queue, saving the items, and the Administrator upload route. Every test that uses
// the item-file queue lives in this file, so no other worker can take these jobs.
const env = loadEnv();
const prisma = createAdminPrisma(env.DATABASE_URL);
const dir = mkdtempSync(path.join(tmpdir(), "stockroom-loader-"));
const folders = { uploadDir: path.join(dir, "uploads"), reportDir: path.join(dir, "reports") };
const workerConnection = createRedis(env.REDIS_URL, "bullmq");
// A queue of our own, so a running API (npm run dev) on the same Redis never takes these jobs.
const queuePrefix = `test-loader-${randomUUID()}`;
const worker = createItemFileWorker(workerConnection, { ...folders, prisma, queuePrefix });
const connect = () => createRedis(env.REDIS_URL, "bullmq");
const companies: string[] = [];
let fileName = "";
let xlsx: Buffer = Buffer.alloc(0);

async function newCompany(tag: string): Promise<string> {
  const company = await prisma.company.create({ data: { name: `Loader-${tag}-${randomUUID()}` } });
  companies.push(company.id);
  return company.id;
}

async function countsFor(companyId: string) {
  const where = { companyId };
  return {
    items: await prisma.item.count({ where }),
    sourceKeys: await prisma.itemSourceKey.count({ where }),
    itemUnits: await prisma.itemUnit.count({ where }),
    categories: await prisma.category.count({ where }),
    brands: await prisma.brand.count({ where }),
    suppliers: await prisma.supplier.count({ where }),
    movements: await prisma.movement.count({ where }),
  };
}

beforeAll(async () => {
  xlsx = await buildItemFile(SAMPLE_ROWS);
  const source = path.join(dir, "items.xlsx");
  writeFileSync(source, xlsx);
  fileName = await storeUpload(source, folders.uploadDir);
  await worker.waitUntilReady();
});

afterAll(async () => {
  await worker.close();
  // Remove this run's queue keys from Redis.
  const cleanupConnection = connect();
  const queue = createItemFileQueue(cleanupConnection, queuePrefix);
  await queue.obliterate({ force: true });
  await queue.close();
  await cleanupConnection.quit();
  await workerConnection.quit();
  for (const id of companies) {
    await prisma.appUser.deleteMany({ where: { companyId: id } });
    await prisma.itemUnit.deleteMany({ where: { companyId: id } });
    await prisma.itemSourceKey.deleteMany({ where: { companyId: id } });
    await prisma.item.deleteMany({ where: { companyId: id } });
    await prisma.category.deleteMany({ where: { companyId: id } });
    await prisma.brand.deleteMany({ where: { companyId: id } });
    await prisma.supplier.deleteMany({ where: { companyId: id } });
    await prisma.company.deleteMany({ where: { id } });
  }
  await prisma.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

describe("item file job", () => {
  it("saves the items once: a second load of the same file changes nothing", async () => {
    const companyId = await newCompany("job");
    const first = await loadItemFileAndWait(connect, { fileName, companyId }, 30_000, queuePrefix);
    const firstReport = readFileSync(first.reportPath, "utf8");
    const afterFirst = await countsFor(companyId);
    const second = await loadItemFileAndWait(connect, { fileName, companyId }, 30_000, queuePrefix);
    const secondReport = readFileSync(second.reportPath, "utf8");

    expect(first.summary.rows).toBe(SAMPLE_ROWS.length);
    // 7 rows: one repeat of the hinge is merged, one row has no name, so 5 items.
    expect(first.saved).toMatchObject({ itemsCreated: 5, itemsAlreadyThere: 0, openingStock: "held" });
    expect(afterFirst).toMatchObject({ items: 5, sourceKeys: 5, movements: 0 });
    expect(second.saved).toMatchObject({ itemsCreated: 0, itemsAlreadyThere: 5, conversionsSaved: 0 });
    expect(await countsFor(companyId)).toEqual(afterFirst);
    expect(second.summary).toEqual(first.summary);
    expect(second.reportPath).toBe(first.reportPath);
    expect(path.dirname(first.reportPath)).toBe(path.join(folders.reportDir, companyId));
    expect(secondReport).toBe(firstReport);

    const items = await prisma.item.findMany({
      where: { companyId },
      orderBy: { code: "asc" },
      select: {
        code: true,
        name: true,
        baseUnit: true,
        hsn: true,
        category: { select: { name: true } },
        brand: { select: { name: true } },
        units: { select: { unitCode: true, basePerUnit: true } },
      },
    });
    expect(items.map((i) => [i.code, i.name, i.baseUnit, i.category.name])).toEqual([
      ["ITM-00001", "Sample Hinge 4IN", "PCS", "Hardware"],
      ["ITM-00002", "TMT 12MM FE500D", "KG", "Steel"],
      ["ITM-00003", "CEMENT PPC 50KG", "BAG", "Cement"],
      ["ITM-00004", "PVC PIPE 1IN 6M", "PCS", "Pipes"],
      ["ITM-00005", "VIT TILE 600X600", "BOX", "Tiles"],
    ]);
    expect(items[0]).toMatchObject({ hsn: "8302", brand: { name: "Brand A" } });
    // 1 bar = 10.66 kg; 1 kg = 0.02 bag. 1/6 m per piece does not fit 6 places, so it is skipped.
    expect(items[1]?.units.map((u) => [u.unitCode, u.basePerUnit?.toString()])).toEqual([["PCS", "10.66"]]);
    expect(items[2]?.units.map((u) => [u.unitCode, u.basePerUnit?.toString()])).toEqual([["KG", "0.02"]]);
    expect(items[3]?.units).toEqual([]);
    expect(first.saved.conversionsSkipped).toEqual([expect.stringMatching(/^row 5: 1 M = /)]);
  }, 60_000);

  it("keeps companies apart and continues item codes after the highest one", async () => {
    const companyId = await newCompany("codes");
    const other = await newCompany("other");
    const category = await prisma.category.create({ data: { companyId, name: "Hardware" } });
    const brand = await prisma.brand.create({ data: { companyId, name: "Brand A" } });
    await prisma.unit.createMany({ data: [{ code: "PCS", name: "Pieces" }], skipDuplicates: true });
    await prisma.item.create({
      data: { companyId, code: "ITM-00041", name: "Made by hand", categoryId: category.id, brandId: brand.id, baseUnit: "PCS" },
    });

    const result = await loadItemFileAndWait(connect, { fileName, companyId }, 30_000, queuePrefix);
    expect(result.saved).toMatchObject({ itemsCreated: 5, categoriesCreated: 4, brandsCreated: 4 });
    const codes = (await prisma.item.findMany({ where: { companyId }, select: { code: true } })).map((i) => i.code);
    expect(codes.sort()).toEqual(["ITM-00041", "ITM-00042", "ITM-00043", "ITM-00044", "ITM-00045", "ITM-00046"]);
    expect(await countsFor(other)).toMatchObject({ items: 0, categories: 0 });
  }, 60_000);

  it("refuses a job that names a path instead of an uploaded file", async () => {
    await expect(loadItemFileAndWait(connect, { fileName: "../../etc/passwd", companyId: randomUUID() }, 30_000, queuePrefix)).rejects.toThrow(
      /Not an uploaded item file name/,
    );
  }, 60_000);

  it("refuses a company that does not exist, and leaves no report behind", async () => {
    const companyId = randomUUID();
    await expect(loadItemFileAndWait(connect, { fileName, companyId }, 30_000, queuePrefix)).rejects.toThrow(
      /No company with id/,
    );
    expect(existsSync(path.join(folders.reportDir, companyId))).toBe(false);
  }, 60_000);
});

describe("POST /api/v1/imports/item-file", () => {
  // Stands in for the JWT middleware: the route only reads res.locals.auth.
  const tokens = new Map<string, AuthContext>();
  function makeApp() {
    return createApp({
      corsOrigins: [],
      probes: { database: async () => 1, redis: async () => 1 },
      imports: {
        authenticate: (req, res, next) => {
          const auth = tokens.get(req.headers.authorization ?? "");
          if (!auth) {
            res.status(401).json({ error: "unauthorized" });
            return;
          }
          res.locals.auth = auth;
          next();
        },
        connect,
        ...folders,
        timeoutMs: 30_000,
        queuePrefix,
      },
    });
  }
  async function tokenFor(companyId: string, role: UserRole): Promise<string> {
    const token = `Bearer ${randomUUID()}`;
    tokens.set(token, { companyId, userId: randomUUID(), role });
    return token;
  }

  it("lets an Administrator load the file and download the report; nobody else", async () => {
    const companyId = await newCompany("route");
    const otherId = await newCompany("route-other");
    const admin = await tokenFor(companyId, UserRole.ADMINISTRATOR);
    const viewer = await tokenFor(companyId, UserRole.VIEWER);
    const otherAdmin = await tokenFor(otherId, UserRole.ADMINISTRATOR);
    const app = makeApp();

    const send = (token: string | null, body: Buffer) => {
      const req = request(app).post("/api/v1/imports/item-file").set("Content-Type", "application/octet-stream");
      if (token) req.set("Authorization", token);
      return req.send(body);
    };

    expect((await send(null, xlsx)).status).toBe(401);
    expect((await send(viewer, xlsx)).status).toBe(403);
    expect((await send(admin, Buffer.from("name,brand\nnot,excel\n"))).status).toBe(400);
    expect(await countsFor(companyId)).toMatchObject({ items: 0 });

    const res = await send(admin, xlsx);
    expect(res.status).toBe(200);
    expect(res.body.saved).toMatchObject({ itemsCreated: 5, openingStock: "held" });
    expect(res.body.summary.rows).toBe(SAMPLE_ROWS.length);
    expect(JSON.stringify(res.body)).not.toContain(dir);

    const report = await request(app).get(res.body.report).set("Authorization", admin);
    expect(report.status).toBe(200);
    expect(report.headers["content-type"]).toMatch(/^text\/csv/);
    expect(report.text.split("\n").length).toBeGreaterThan(SAMPLE_ROWS.length);
    expect((await request(app).get(res.body.report).set("Authorization", viewer)).status).toBe(403);
    expect((await request(app).get(res.body.report).set("Authorization", otherAdmin)).status).toBe(404);

    const again = await send(admin, xlsx);
    expect(again.body.saved).toMatchObject({ itemsCreated: 0, itemsAlreadyThere: 5 });
  }, 60_000);

  it("refuses a file over 10 MB with 413", async () => {
    const companyId = await newCompany("route-big");
    const admin = await tokenFor(companyId, UserRole.ADMINISTRATOR);
    const big = Buffer.concat([xlsx, Buffer.alloc(11 * 1024 * 1024)]);
    const res = await request(makeApp())
      .post("/api/v1/imports/item-file")
      .set("Authorization", admin)
      .set("Content-Type", "application/octet-stream")
      .send(big);
    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({ error: "payload_too_large" });
  }, 60_000);

  it("shows the file's problem when the workbook is not the item file", async () => {
    const companyId = await newCompany("route-bad");
    const admin = await tokenFor(companyId, UserRole.ADMINISTRATOR);
    const wrong = await buildItemFile([["a", "b"]], ["NAME", "OTHER"]);
    const res = await request(makeApp())
      .post("/api/v1/imports/item-file")
      .set("Authorization", admin)
      .set("Content-Type", "application/octet-stream")
      .send(wrong);
    expect(res.status).toBe(422);
    expect(res.body.error).toBe("load_failed");
    expect(res.body.message).toMatch(/column/i);
    expect(await countsFor(companyId)).toMatchObject({ items: 0 });
  }, 60_000);
});
