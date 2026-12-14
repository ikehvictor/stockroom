import { Decimal } from "decimal.js";
import { readSheet } from "read-excel-file/node";

/** The columns of the client's item master export, in order (BRD section 8). */
export const ITEM_FILE_COLUMNS = [
  "ITEM_NAME",
  "GRP",
  "BRAND",
  "UOM",
  "ALT_UOM",
  "CONV",
  "QTY_GP",
  "QTY_SC",
  "QTY_SN",
  "QTY_UK",
  "QTY_KP",
  "RATE",
  "HSN",
  "SUPP",
] as const;

export type ItemFileColumn = (typeof ITEM_FILE_COLUMNS)[number];

/** A cell exactly as the spreadsheet holds it. Numbers are kept as text so no precision is lost. */
export type RawCell = string | null;

export interface RawRow {
  /** The row number shown in Excel. The header is row 1, so data starts at row 2. */
  rowNo: number;
  cells: Record<ItemFileColumn, RawCell>;
}

export class ItemFileError extends Error {}

function toRawCell(value: unknown): RawCell {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    // Excel keeps 15 significant digits, so 0.30000000000000004 left by a formula reads as 0.3.
    // toFixed() writes the number out in full, never as 1e+21 or 1e-7.
    return new Decimal(value.toPrecision(15)).toFixed();
  }
  if (value instanceof Date) return value.toISOString();
  const text = String(value).trim();
  return text === "" ? null : text;
}

/**
 * Reads the first sheet of the item file. The header must match the expected
 * columns exactly, so a changed export fails loudly instead of loading wrong data.
 */
export async function readItemFile(file: Buffer): Promise<RawRow[]> {
  let data: unknown[][];
  try {
    data = (await readSheet(file)) as unknown[][];
  } catch (err) {
    // The parser's own message stays in the server log; the caller gets a plain one.
    console.error(`[item-file] could not read workbook: ${(err as Error).message}`);
    throw new ItemFileError("Could not read the file as an Excel workbook (.xlsx).");
  }
  const [header, ...body] = data;
  const found = (header ?? []).map((cell) => toRawCell(cell) ?? "");
  const expected = [...ITEM_FILE_COLUMNS];
  if (found.length < expected.length || expected.some((name, i) => found[i] !== name)) {
    throw new ItemFileError(
      `Unexpected columns. Expected ${expected.join(", ")}; found ${found.join(", ") || "nothing"}.`,
    );
  }

  return body.map((values, index) => {
    const cells = {} as Record<ItemFileColumn, RawCell>;
    ITEM_FILE_COLUMNS.forEach((name, i) => {
      cells[name] = toRawCell(values[i]);
    });
    return { rowNo: index + 2, cells };
  });
}
