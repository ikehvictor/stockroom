import { describe, expect, it } from "vitest";
import { CountScope } from "../src/generated/prisma/client.js";
import { CountError } from "../src/modules/counts/service.js";
import {
  parseCountAdjustmentBody,
  parseCreateCountBody,
} from "../src/modules/counts/validator.js";

describe("parseCreateCountBody", () => {
  it("requires exactly the target matching the selected count scope", () => {
    expect(
      parseCreateCountBody({
        siteId: "site-1",
        scope: CountScope.LOCATION,
        locationId: "location-1",
      }),
    ).toEqual({
      siteId: "site-1",
      scope: CountScope.LOCATION,
      locationId: "location-1",
    });

    expect(
      parseCreateCountBody({
        siteId: "site-1",
        scope: CountScope.CATEGORY,
        categoryId: "category-1",
      }),
    ).toEqual({
      siteId: "site-1",
      scope: CountScope.CATEGORY,
      categoryId: "category-1",
    });

    for (const body of [
      { siteId: "site-1", scope: CountScope.LOCATION },
      { siteId: "site-1", scope: CountScope.CATEGORY },
      {
        siteId: "site-1",
        scope: CountScope.LOCATION,
        locationId: "location-1",
        categoryId: "category-1",
      },
      {
        siteId: "site-1",
        scope: CountScope.CATEGORY,
        locationId: "location-1",
        categoryId: "category-1",
      },
    ]) {
      expect(() => parseCreateCountBody(body)).toThrow(CountError);
    }
  });
});

describe("parseCountAdjustmentBody", () => {
  it("accepts optional adjustment metadata and requires a note for OTHER", () => {
    expect(parseCountAdjustmentBody(undefined)).toEqual({});
    expect(parseCountAdjustmentBody({ reasonCode: "MISCOUNT", note: "Recounted" })).toEqual({
      reasonCode: "MISCOUNT",
      note: "Recounted",
    });
    expect(() => parseCountAdjustmentBody({ reasonCode: "OTHER" })).toThrow(CountError);
  });
});
