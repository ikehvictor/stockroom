import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ItemSummary } from "../lib/api";
import { ItemSearchSelect } from "./pickers";

const item: ItemSummary = {
  id: "item-1",
  code: "TIL-VIT-600",
  name: "Vitrified tile",
  category: "Tiles",
  brand: "Test",
  sizeGrade: null,
  baseUnit: "BOX",
  lengthMm: null,
  tracksPieces: false,
  active: true,
};

describe("ItemSearchSelect", () => {
  it("shows the chosen item, and clears when the screen clears it (after saving a line)", () => {
    const view = render(<ItemSearchSelect label="Item" token="t" value={item} onChange={vi.fn()} />);
    expect(screen.getByLabelText("Item")).toHaveValue("TIL-VIT-600 · Vitrified tile");
    view.rerender(<ItemSearchSelect label="Item" token="t" value={null} onChange={vi.fn()} />);
    expect(screen.getByLabelText("Item")).toHaveValue("");
  });
});
