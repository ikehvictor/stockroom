import { SITE_COLUMNS, type LoadSummary, type RowResult } from "./rules.js";

const HEADER = [
  "row",
  "outcome",
  "item_key",
  "item_name",
  "unit",
  "category",
  "merged_into_row",
  ...SITE_COLUMNS.map((column) => `loaded_${column}`),
  "corrections",
  "held",
  "notes",
];

function csvField(value: string | number | null | undefined): string {
  const text = value === null || value === undefined ? "" : String(value);
  // Quote anything that could break a CSV line, and stop spreadsheets running text as a formula.
  const safe = /^[=+\-@\t\r]/.test(text) && !/^-?\d+(\.\d+)?$/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/**
 * The row-by-row report Accounts checks against their stock-take (BRD R39).
 * One line per data row of the file, in row order, so loading the same file
 * twice gives a byte-for-byte identical report.
 */
export function toReportCsv(results: RowResult[], summary: LoadSummary): string {
  const lines = [HEADER.join(",")];
  for (const r of results) {
    lines.push(
      [
        r.rowNo,
        r.outcome,
        r.itemKey,
        r.name,
        r.unit,
        r.category,
        r.mergedIntoRow,
        ...SITE_COLUMNS.map((column) => r.quantities[column]),
        r.corrections.join("; "),
        r.held.join("; "),
        r.notes.join("; "),
      ]
        .map(csvField)
        .join(","),
    );
  }
  lines.push("");
  lines.push(`# rows ${summary.rows}, loaded ${summary.loaded}, corrected ${summary.corrected}, skipped ${summary.skipped}`);
  lines.push(
    `# items ${summary.items}, site quantities loaded ${summary.quantitiesLoaded}, held ${summary.quantitiesHeld}`,
  );
  return lines.join("\n") + "\n";
}
