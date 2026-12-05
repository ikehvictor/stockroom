import { describe, expect, it } from "vitest";
import { ITEM_FILE_COLUMNS, type RawCell, type RawRow } from "../src/modules/loader/item-file.js";
import { applyRules, ruleRow, summarise } from "../src/modules/loader/rules.js";

type Cells = Partial<Record<(typeof ITEM_FILE_COLUMNS)[number], RawCell>>;

function row(rowNo: number, cells: Cells): RawRow {
  const base = Object.fromEntries(ITEM_FILE_COLUMNS.map((c) => [c, null])) as RawRow["cells"];
  return {
    rowNo,
    cells: { ...base, ITEM_NAME: "Sample Item", BRAND: "Brand A", UOM: "NOS", RATE: "10", ...cells },
  };
}

describe("unit and group spellings", () => {
  it("maps spellings with the same meaning without calling it a correction", () => {
    const r = ruleRow(row(2, { UOM: "Nos.", GRP: "HW", QTY_GP: "4" }));
    expect(r).toMatchObject({ outcome: "LOADED", unit: "PCS", category: "Hardware", quantities: { QTY_GP: "4" } });
  });

  it("fills a blank group from the item name and reports it", () => {
    const r = ruleRow(row(2, { ITEM_NAME: "VIT TILE 600X600", QTY_GP: "1" }));
    expect(r.category).toBe("Tiles");
    expect(r.outcome).toBe("CORRECTED");
    expect(r.corrections.join()).toContain("from the item name");
  });

  it("reads MT on steel as kg", () => {
    const r = ruleRow(row(2, { ITEM_NAME: "TMT 16MM", GRP: "STEEL", UOM: "MT" }));
    expect(r.unit).toBe("KG");
    expect(r.corrections.join()).toContain("Q28");
  });

  it("maps brand spellings to one brand, so repeats merge (Q39)", () => {
    const results = applyRules([
      row(2, { ITEM_NAME: "WIRE 1.0SQMM BLU", BRAND: "MINNAL", QTY_GP: "1" }),
      row(3, { ITEM_NAME: "WIRE 1.0SQMM BLU", BRAND: "Minnal Cables", QTY_GP: "2" }),
    ]);
    expect(results[0]?.brand).toBe("Minnal");
    expect(results[1]).toMatchObject({ brand: "Minnal", mergedIntoRow: 2 });
  });

  it("keeps an unknown brand as written and notes it", () => {
    const r = ruleRow(row(2, { BRAND: "Some New Brand" }));
    expect(r.brand).toBe("Some New Brand");
    expect(r.notes.join()).toContain("not in the brand list");
  });

  it("skips a row whose unit is unknown, with the reason", () => {
    const r = ruleRow(row(2, { UOM: "DOZEN" }));
    expect(r.outcome).toBe("SKIPPED");
    expect(r.notes).toContain('Unknown unit "DOZEN"');
  });

  it("skips a row with no item name", () => {
    expect(ruleRow(row(2, { ITEM_NAME: null })).outcome).toBe("SKIPPED");
  });
});

describe("conversions", () => {
  it("keeps 10.66 kg per bar as given", () => {
    const r = ruleRow(row(2, { ITEM_NAME: "TMT 12MM", GRP: "STEEL", UOM: "KGS", ALT_UOM: "NOS", CONV: "10.66" }));
    expect(r.conversion).toEqual({ unit: "PCS", equals: "10.66", of: "KG" });
  });

  it("turns round a factor written the other way", () => {
    const r = ruleRow(row(2, { UOM: "BAGS", ALT_UOM: "KG", CONV: "0.02" }));
    expect(r.conversion).toEqual({ unit: "BAG", equals: "50", of: "KG" });
    expect(r.corrections.join()).toContain("turned round");
  });

  it("holds the 10.76 tile factor, which is sq ft per sq m", () => {
    const r = ruleRow(row(2, { UOM: "BOX", ALT_UOM: "SQFT", CONV: "10.76" }));
    expect(r.conversion).toBeNull();
    expect(r.corrections.join()).toContain("Q32");
  });
});

describe("site quantities", () => {
  it("loads exact decimals without floating point drift", () => {
    const r = ruleRow(row(2, { UOM: "KG", QTY_GP: "0.1", QTY_SC: "1234.567" }));
    expect(r.quantities).toEqual({ QTY_GP: "0.1", QTY_SC: "1234.567" });
  });

  it("holds negative stock", () => {
    const r = ruleRow(row(2, { QTY_GP: "-14", QTY_SC: "3" }));
    expect(r.quantities).toEqual({ QTY_SC: "3" });
    expect(r.held.join()).toContain("cannot be negative");
    expect(r.outcome).toBe("CORRECTED");
  });

  it("holds yard steel until the client says kg or bundles", () => {
    const r = ruleRow(row(2, { ITEM_NAME: "TMT 12MM", GRP: "STEEL", UOM: "KGS", QTY_UK: "18450.5", QTY_GP: "100" }));
    expect(r.quantities).toEqual({ QTY_GP: "100" });
    expect(r.held.join()).toContain("looks like kg");
  });

  it("holds part of a whole box", () => {
    const r = ruleRow(row(2, { UOM: "BOX", QTY_GP: "2.75" }));
    expect(r.quantities).toEqual({});
    expect(r.held.join()).toContain("part of a whole BOX");
  });

  it("notes a row with no stock but still loads the item", () => {
    const r = ruleRow(row(2, { QTY_GP: "0" }));
    expect(r.outcome).toBe("LOADED");
    expect(r.notes).toContain("No stock at any site");
  });
});

describe("unusual numbers", () => {
  it("holds a quantity too large to be real", () => {
    const r = ruleRow(row(2, { UOM: "KG", QTY_GP: "123456789012345680000" }));
    expect(r.quantities).toEqual({});
    expect(r.held.join()).toContain("too large");
  });

  it("writes numbers out in full, never in e-notation", () => {
    const r = ruleRow(row(2, { UOM: "KG", RATE: "1e-7", QTY_GP: "1e+3" }));
    expect(r.rate).toBe("0.0000001");
    expect(r.quantities).toEqual({ QTY_GP: "1000" });
  });
});

describe("repeated rows", () => {
  it("merges a repeat of the same name and brand into the first row", () => {
    const results = applyRules([
      row(2, { ITEM_NAME: "Sample Hinge", BRAND: "Brand A", QTY_GP: "2" }),
      row(3, { ITEM_NAME: "sample  hinge", BRAND: "brand a", QTY_GP: "5" }),
    ]);
    expect(results[1]).toMatchObject({ mergedIntoRow: 2, outcome: "CORRECTED", quantities: { QTY_GP: "5" } });
  });

  it("holds a repeat's quantities when its unit differs", () => {
    const results = applyRules([
      row(2, { ITEM_NAME: "Sample Hinge", QTY_GP: "2" }),
      row(3, { ITEM_NAME: "Sample Hinge", UOM: "KG", QTY_GP: "5" }),
    ]);
    expect(results[1]?.quantities).toEqual({});
    expect(results[1]?.held.join()).toContain("Q33");
  });

  it("reports a repeat whose cost differs from the first row", () => {
    const results = applyRules([
      row(2, { ITEM_NAME: "Sample Hinge", RATE: "25" }),
      row(3, { ITEM_NAME: "Sample Hinge", RATE: "30" }),
    ]);
    expect(results[1]?.corrections.join()).toContain("RATE 30 differs from row 2 (25)");
  });

  it("holds an item's stock at a site where any of its rows is negative", () => {
    const results = applyRules([
      row(2, { ITEM_NAME: "Sample Hinge", QTY_GP: "-5", QTY_SC: "4" }),
      row(3, { ITEM_NAME: "Sample Hinge", QTY_GP: "20" }),
    ]);
    expect(results[0]?.quantities).toEqual({ QTY_SC: "4" });
    expect(results[1]?.quantities).toEqual({});
    expect(results[1]?.held.join()).toContain("row 2 shows negative stock");
  });

  it("accounts for every row exactly once", () => {
    const results = applyRules([row(3, {}), row(2, { ITEM_NAME: null }), row(4, { UOM: "DOZEN" })]);
    expect(results.map((r) => r.rowNo)).toEqual([2, 3, 4]);
    const s = summarise(results);
    expect(s.loaded + s.corrected + s.skipped).toBe(3);
  });
});
