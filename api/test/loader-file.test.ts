import { describe, expect, it } from "vitest";
import { ItemFileError, readItemFile } from "../src/modules/loader/item-file.js";
import { toReportCsv } from "../src/modules/loader/report.js";
import { applyRules, summarise } from "../src/modules/loader/rules.js";
import { buildItemFile, SAMPLE_ROWS } from "./loader-fixture.js";

describe("reading the item file", () => {
  it("reads every data row with its Excel row number and keeps numbers exact", async () => {
    const rows = await readItemFile(await buildItemFile(SAMPLE_ROWS));
    expect(rows).toHaveLength(SAMPLE_ROWS.length);
    expect(rows[0]?.rowNo).toBe(2);
    expect(rows[1]?.cells).toMatchObject({ ITEM_NAME: "TMT 12MM FE500D", CONV: "10.66", QTY_UK: "18450.5" });
  });

  it("reads formula leftovers the way Excel shows them", async () => {
    const rows = await readItemFile(
      await buildItemFile([["Sample", "HW", "Brand A", "KG", null, null, 0.1 + 0.2, 0, 0, 0, 0, 1e21, null, "S"]]),
    );
    expect(rows[0]?.cells.QTY_GP).toBe("0.3");
    expect(rows[0]?.cells.RATE).toBe("1000000000000000000000");
  });

  it("refuses a file whose columns are different", async () => {
    const file = await buildItemFile([["x"]], ["NAME", "GROUP"]);
    await expect(readItemFile(file)).rejects.toBeInstanceOf(ItemFileError);
  });

  it("refuses something that is not a workbook", async () => {
    await expect(readItemFile(Buffer.from("not a spreadsheet"))).rejects.toBeInstanceOf(ItemFileError);
  });
});

describe("the row report", () => {
  it("has one line per row and totals that add up", async () => {
    const results = applyRules(await readItemFile(await buildItemFile(SAMPLE_ROWS)));
    const summary = summarise(results);
    const csv = toReportCsv(results, summary);
    const dataLines = csv.split("\n").filter((line) => /^\d+,/.test(line));
    expect(dataLines).toHaveLength(SAMPLE_ROWS.length);
    expect(summary).toMatchObject({ rows: 7, skipped: 1 });
    expect(summary.loaded + summary.corrected + summary.skipped).toBe(7);
    expect(csv).toContain("# rows 7,");
  });

  it("never uses the list separator inside a single message", async () => {
    const results = applyRules(await readItemFile(await buildItemFile(SAMPLE_ROWS)));
    for (const r of results) {
      for (const message of [...r.corrections, ...r.held, ...r.notes]) expect(message).not.toContain("; ");
    }
  });

  it("stops a spreadsheet from running a name as a formula", async () => {
    const results = applyRules(
      await readItemFile(await buildItemFile([["-1+HYPERLINK(1)", "HW", "Brand A", "NOS", null, null, 1, 0, 0, 0, 0, 5, null, "S"]])),
    );
    const csv = toReportCsv(results, summarise(results));
    expect(csv).toContain(",'-1+HYPERLINK(1),");
  });

  it("quotes commas and quotes inside fields", async () => {
    const results = applyRules(await readItemFile(await buildItemFile(SAMPLE_ROWS)));
    const csv = toReportCsv(results, summarise(results));
    // The pipe row has a held quantity and a correction, both containing commas.
    const pipe = csv.split("\n").find((line) => line.startsWith("5,"));
    expect(pipe).toMatch(/"QTY_GP -14 not loaded: stock cannot be negative \(R11, Q34\)"/);
  });
});
