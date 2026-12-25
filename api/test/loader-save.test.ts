import { describe, expect, it } from "vitest";
import type { RowResult } from "../src/modules/loader/rules.js";
import { itemUnitFor } from "../src/modules/loader/save.js";

function row(patch: Partial<RowResult>): RowResult {
  return {
    rowNo: 2,
    outcome: "LOADED",
    itemKey: "X|Y",
    name: "X",
    brand: "Y",
    unit: "KG",
    category: "Steel",
    conversion: null,
    rate: null,
    hsn: null,
    supplier: null,
    mergedIntoRow: null,
    quantities: {},
    corrections: [],
    held: [],
    notes: [],
    negativeAt: [],
    ...patch,
  };
}

describe("itemUnitFor", () => {
  it("stores the other unit as base units per that unit, either way round", () => {
    expect(itemUnitFor(row({ unit: "KG", conversion: { unit: "PCS", equals: "10.66", of: "KG" } }))).toEqual({
      unitCode: "PCS",
      basePerUnit: "10.66",
    });
    expect(itemUnitFor(row({ unit: "BAG", conversion: { unit: "BAG", equals: "50", of: "KG" } }))).toEqual({
      unitCode: "KG",
      basePerUnit: "0.02",
    });
  });

  it("has nothing to store without a conversion", () => {
    expect(itemUnitFor(row({}))).toBeNull();
  });

  it("skips what would lose precision or does not use the item's unit", () => {
    expect(itemUnitFor(row({ unit: "PCS", conversion: { unit: "PCS", equals: "6", of: "M" } }))).toEqual({
      skipped: expect.stringMatching(/does not fit 6 decimal places/),
    });
    expect(itemUnitFor(row({ unit: "KG", conversion: { unit: "BOX", equals: "4", of: "M" } }))).toEqual({
      skipped: expect.stringMatching(/does not use the item's unit KG/),
    });
  });

  it("never stores tile coverage per box on the item (D-011)", () => {
    expect(
      itemUnitFor(row({ unit: "BOX", category: "Tiles", conversion: { unit: "BOX", equals: "15.5", of: "SQFT" } })),
    ).toEqual({ skipped: expect.stringMatching(/D-011/) });
  });
});
