import writeExcelFile from "write-excel-file/node";
import { ITEM_FILE_COLUMNS } from "../src/modules/loader/item-file.js";

type Cell = string | number | null;

/** Builds a small item file in the same layout as the client's export. Names are made up. */
export async function buildItemFile(rows: Cell[][], header: string[] = [...ITEM_FILE_COLUMNS]): Promise<Buffer> {
  const data = [header, ...rows].map((row) => row.map((value) => (value === null ? null : { value })));
  return writeExcelFile(data as never).toBuffer();
}

// ITEM_NAME, GRP, BRAND, UOM, ALT_UOM, CONV, QTY_GP, QTY_SC, QTY_SN, QTY_UK, QTY_KP, RATE, HSN, SUPP
export const SAMPLE_ROWS: Cell[][] = [
  ["Sample Hinge 4IN", "HW", "Brand A", "NOS", null, null, 10, 0, 5, 0, 0, 25, 8302, "Supplier A"],
  ["TMT 12MM FE500D", "STEEL", "Brand B", "KGS", "NOS", 10.66, 0, 0, 0, 18450.5, 0, 58.4, 7214, "Supplier B"],
  ["CEMENT PPC 50KG", "CEM", "Brand C", "BAGS", "KG", 50, 40, 0, 0, 640, 0, 385, 2523, "Supplier C"],
  ["PVC PIPE 1IN 6M", "PIPES", "Brand D", "Nos.", "MTR", 6, -14, 3, 0, 0, 0, 310, 3917, "Supplier D"],
  ["VIT TILE 600X600", null, "Brand E", "BOX", "SQFT", 10.76, 2.75, 0, 0, 0, 0, 0, 6907, "Supplier E"],
  ["sample hinge 4in", "Hardware", "brand a", "PCS", null, null, 3, 0, 0, 0, 0, 25, 8302, "Supplier A"],
  [null, "HW", "Brand F", "NOS", null, null, 1, 0, 0, 0, 0, 5, null, "Supplier F"],
];
