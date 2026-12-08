import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "../src/generated/prisma/client.js";
import { ItemFileJobError, runItemFileLoad, storeUpload } from "../src/modules/loader/job.js";
import { buildItemFile, SAMPLE_ROWS } from "./loader-fixture.js";

const dir = mkdtempSync(path.join(tmpdir(), "stockroom-job-"));
// These checks fail before the database is touched, so no database is needed.
const folders = { uploadDir: path.join(dir, "uploads"), reportDir: path.join(dir, "reports"), prisma: {} as PrismaClient };
const companyId = randomUUID();
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("runItemFileLoad", () => {
  it("only accepts a file name made of the file's own SHA-256", async () => {
    await expect(runItemFileLoad({ fileName: "items.xlsx", companyId }, folders)).rejects.toBeInstanceOf(ItemFileJobError);
    await expect(runItemFileLoad({ fileName: `/tmp/${"a".repeat(64)}.xlsx`, companyId }, folders)).rejects.toBeInstanceOf(
      ItemFileJobError,
    );
  });

  it("refuses an uploaded file whose contents no longer match its name", async () => {
    const source = path.join(dir, "items.xlsx");
    writeFileSync(source, await buildItemFile(SAMPLE_ROWS));
    const fileName = await storeUpload(source, folders.uploadDir);
    writeFileSync(path.join(folders.uploadDir, fileName), await buildItemFile(SAMPLE_ROWS.slice(0, 2)));
    await expect(runItemFileLoad({ fileName, companyId }, folders)).rejects.toThrow(/changed since it was uploaded/);
  });

  it("refuses a load that does not name a company", async () => {
    const fileName = `${"a".repeat(64)}.xlsx`;
    await expect(runItemFileLoad({ fileName, companyId: "" }, folders)).rejects.toThrow(/does not name a company/);
    await expect(runItemFileLoad({ fileName, companyId: "../x" }, folders)).rejects.toThrow(/does not name a company/);
  });
});
