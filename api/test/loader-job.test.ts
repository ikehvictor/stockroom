import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ItemFileJobError, runItemFileLoad, storeUpload } from "../src/modules/loader/job.js";
import { buildItemFile, SAMPLE_ROWS } from "./loader-fixture.js";

const dir = mkdtempSync(path.join(tmpdir(), "stockroom-job-"));
const folders = { uploadDir: path.join(dir, "uploads"), reportDir: path.join(dir, "reports") };
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("runItemFileLoad", () => {
  it("only accepts a file name made of the file's own SHA-256", async () => {
    await expect(runItemFileLoad({ fileName: "items.xlsx" }, folders)).rejects.toBeInstanceOf(ItemFileJobError);
    await expect(runItemFileLoad({ fileName: `/tmp/${"a".repeat(64)}.xlsx` }, folders)).rejects.toBeInstanceOf(
      ItemFileJobError,
    );
  });

  it("refuses an uploaded file whose contents no longer match its name", async () => {
    const source = path.join(dir, "items.xlsx");
    writeFileSync(source, await buildItemFile(SAMPLE_ROWS));
    const fileName = await storeUpload(source, folders.uploadDir);
    writeFileSync(path.join(folders.uploadDir, fileName), await buildItemFile(SAMPLE_ROWS.slice(0, 2)));
    await expect(runItemFileLoad({ fileName }, folders)).rejects.toThrow(/changed since it was uploaded/);
  });
});
