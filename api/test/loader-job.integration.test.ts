import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { createRedis } from "../src/lib/redis.js";
import { createItemFileWorker, loadItemFileAndWait, storeUpload } from "../src/modules/loader/job.js";
import { buildItemFile, SAMPLE_ROWS } from "./loader-fixture.js";

// Runs the whole job through real Redis and a real BullMQ worker.
const env = loadEnv();
const dir = mkdtempSync(path.join(tmpdir(), "stockroom-loader-"));
const folders = { uploadDir: path.join(dir, "uploads"), reportDir: path.join(dir, "reports") };
const workerConnection = createRedis(env.REDIS_URL, "bullmq");
const worker = createItemFileWorker(workerConnection, folders);
const connect = () => createRedis(env.REDIS_URL, "bullmq");
let fileName = "";

beforeAll(async () => {
  const source = path.join(dir, "items.xlsx");
  writeFileSync(source, await buildItemFile(SAMPLE_ROWS));
  fileName = await storeUpload(source, folders.uploadDir);
  await worker.waitUntilReady();
});

afterAll(async () => {
  await worker.close();
  await workerConnection.quit();
  rmSync(dir, { recursive: true, force: true });
});

describe("item file job", () => {
  it("loads through the queue and gives the same report when run twice", async () => {
    const first = await loadItemFileAndWait(connect, { fileName }, 30_000);
    const firstReport = readFileSync(first.reportPath, "utf8");
    const second = await loadItemFileAndWait(connect, { fileName }, 30_000);
    const secondReport = readFileSync(second.reportPath, "utf8");

    expect(first.summary.rows).toBe(SAMPLE_ROWS.length);
    expect(second.summary).toEqual(first.summary);
    expect(second.reportPath).toBe(first.reportPath);
    expect(path.dirname(first.reportPath)).toBe(folders.reportDir);
    expect(secondReport).toBe(firstReport);
  }, 60_000);

  it("refuses a job that names a path instead of an uploaded file", async () => {
    await expect(loadItemFileAndWait(connect, { fileName: "../../etc/passwd" }, 30_000)).rejects.toThrow(
      /Not an uploaded item file name/,
    );
  }, 60_000);
});
