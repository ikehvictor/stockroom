import { Decimal } from "decimal.js";
import type { RawRow } from "./item-file.js";

/**
 * Rules for turning one row of the client's item file into an item and opening
 * stock. Every rule here is our proposal in the correction table (design section 6,
 * client questions Q24 to Q42) and may change when the client answers. Each change
 * a rule makes is written into the row report, so Accounts can check it (BRD R39).
 */

export type Outcome = "LOADED" | "CORRECTED" | "SKIPPED";

export const SITE_COLUMNS = ["QTY_GP", "QTY_SC", "QTY_SN", "QTY_UK", "QTY_KP"] as const;
export type SiteColumn = (typeof SITE_COLUMNS)[number];
/** Ukkadam and Kalapatti are the two yards (BRD section 2; site codes to be confirmed, Q40). */
const YARD_COLUMNS: ReadonlySet<SiteColumn> = new Set(["QTY_UK", "QTY_KP"]);

/** Units counted in whole things. A fraction of one is doubtful (Q31). */
const COUNT_UNITS = new Set(["PCS", "BOX", "BAG", "PKT", "TIN", "COIL"]);
/** Units that measure an amount of something. */
const MEASURE_UNITS = new Set(["KG", "M", "SQFT", "LTR"]);

/** Spellings in the file mapped to one unit code. Same meaning, so not a correction. */
const UNIT_SPELLINGS: Record<string, string> = {
  NOS: "PCS",
  "NOS.": "PCS",
  PCS: "PCS",
  KG: "KG",
  KGS: "KG",
  BAG: "BAG",
  BAGS: "BAG",
  MTR: "M",
  RMT: "M",
  M: "M",
  BOX: "BOX",
  PKT: "PKT",
  TIN: "TIN",
  COIL: "COIL",
  SQFT: "SQFT",
  LTR: "LTR",
};

/** Group spellings and abbreviations mapped to one category (Q38). */
const GROUP_SPELLINGS: Record<string, string> = {
  HARDWARE: "Hardware",
  HW: "Hardware",
  HAR: "Hardware",
  FITTINGS: "Fittings",
  FIT: "Fittings",
  SANITARY: "Sanitary",
  SAN: "Sanitary",
  PAINT: "Paint",
  PAI: "Paint",
  ELECTRICAL: "Electrical",
  ELE: "Electrical",
  TILES: "Tiles",
  TILE: "Tiles",
  TIL: "Tiles",
  PIPES: "Pipes",
  PIP: "Pipes",
  STEEL: "Steel",
  STE: "Steel",
  CEMENT: "Cement",
  CEM: "Cement",
};

/** Brand spellings mapped to one brand: 31 spellings of 18 brands in the file (Q39). */
const BRAND_SPELLINGS: Record<string, string> = {
  "AQUA LINE": "Aqualine",
  AQUALINE: "Aqualine",
  ARUNA: "Aruna",
  "ARUNA STEELS": "Aruna",
  "CHERA CEMENT": "Chera",
  COLOURLINE: "Colourline",
  "DRAVIDA CEM": "Dravida",
  "DRAVIDA CEMENTS": "Dravida",
  KAVERI: "Kaveri",
  "KAVERI TMT": "Kaveri",
  LOCAL: "Local",
  MARUDHAM: "Marudham",
  "MARUTHAM TILES": "Marudham",
  MINNAL: "Minnal",
  "MINNAL CABLES": "Minnal",
  NEER: "Neer",
  "NEER SANITARY": "Neer",
  NILGIRI: "Nilgiri",
  "NILGIRI CEMENT": "Nilgiri",
  "OLI SWITCHGEAR": "Oli",
  SAKTHI: "Sakthi",
  "SHAKTHI BARS": "Sakthi",
  THENDRAL: "Thendral",
  "THENDRAL PIPES": "Thendral",
  URUDHI: "Urudhi",
  "URUDHI HARDWARE": "Urudhi",
  "VAANAVIL PAINTS": "Vaanavil",
  VANAVIL: "Vaanavil",
  "VAIGAI BATHWARE": "Vaigai",
  VARNAM: "Varnam",
  "VARNAM CERAMICS": "Varnam",
};

/** For a blank group, the first matching word in the item name suggests one (Q38). */
const GROUP_HINTS: ReadonlyArray<[RegExp, string]> = [
  [/\bTMT\b|\bSTEEL\b|\bROD\b/, "Steel"],
  [/\bCEMENT\b/, "Cement"],
  [/\bTILES?\b/, "Tiles"],
  [/\bELBOW\b|\bTEE\b|\bBEND\b|\bCOUPLER\b|\bSOCKET\b|\bVALVE\b|\bREDUCER\b|\bUNION\b/, "Fittings"],
  [/\bPIPE\b/, "Pipes"],
  [/\bEMULSION\b|\bPAINT\b|\bPRIMER\b|\bENAMEL\b|\bDISTEMPER\b/, "Paint"],
  [/\bWIRE\b|\bCABLE\b|\bMCB\b|\bSWITCH\b|\bLED\b|\bBULB\b/, "Electrical"],
  [/\bCLOSET\b|\bBASIN\b|\bTAP\b|\bSHOWER\b|\bSINK\b|\bCISTERN\b/, "Sanitary"],
  [/\bHINGE\b|\bSCREW\b|\bBOLT\b|\bDRILL\b|\bLOCK\b|\bNAIL\b|\bHANDLE\b/, "Hardware"],
];

/** numeric(18,3) holds at most 15 digits before the point. Anything this big is not a real quantity. */
const MAX_QUANTITY = new Decimal("1e15");

/** 10.76 is square feet in a square metre, not the coverage of a box (OP 3, Q32). */
const SQFT_PER_SQM = new Decimal("10.76");

export interface Conversion {
  /** The larger unit, e.g. PCS for a steel bar. */
  unit: string;
  /** How many of `of` make one `unit`. Exact, as text. */
  equals: string;
  /** The smaller unit, e.g. KG. */
  of: string;
}

export interface RowResult {
  rowNo: number;
  outcome: Outcome;
  /** Name and brand, upper-cased with spaces collapsed. Rows with the same key are one item (Q24). */
  itemKey: string | null;
  name: string | null;
  brand: string | null;
  unit: string | null;
  category: string | null;
  conversion: Conversion | null;
  /** Cost per unit as given, or null when blank. */
  rate: string | null;
  hsn: string | null;
  supplier: string | null;
  /** The earlier row this one was merged into, when it is a repeat of the same item. */
  mergedIntoRow: number | null;
  /** Quantities that will be loaded as opening stock, by site column, as exact text. */
  quantities: Partial<Record<SiteColumn, string>>;
  /** Changes of meaning made to this row. Any correction makes the row CORRECTED. */
  corrections: string[];
  /** Quantities not loaded, with the reason. Any held quantity makes the row CORRECTED. */
  held: string[];
  /** Facts worth knowing that change nothing, e.g. a missing cost. */
  notes: string[];
  /** Site columns where this row had negative stock. Used to hold the same item's stock at that site. */
  negativeAt: SiteColumn[];
}

function clean(text: string | null): string | null {
  if (text === null) return null;
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed === "" ? null : collapsed;
}

function keyPart(text: string | null): string {
  return (clean(text) ?? "").toUpperCase();
}

function decimalOrNull(text: string | null): Decimal | null {
  if (text === null) return null;
  try {
    const value = new Decimal(text);
    return value.isFinite() ? value : null;
  } catch {
    return null;
  }
}

function unitFor(raw: string | null): string | null {
  if (raw === null) return null;
  return UNIT_SPELLINGS[raw.toUpperCase()] ?? null;
}

function categoryFor(group: string | null, name: string, corrections: string[]): string | null {
  if (group !== null) {
    const known = GROUP_SPELLINGS[group.toUpperCase()];
    if (known) return known;
    corrections.push(`Group "${group}" is not a known group, so left blank`);
    return null;
  }
  const upperName = name.toUpperCase();
  for (const [pattern, category] of GROUP_HINTS) {
    if (pattern.test(upperName)) {
      corrections.push(`Group was blank, so set to ${category} from the item name`);
      return category;
    }
  }
  return null;
}

function conversionFor(
  baseUnit: string,
  altRaw: string | null,
  convRaw: string | null,
  corrections: string[],
): Conversion | null {
  if (altRaw === null && convRaw === null) return null;
  const altUnit = unitFor(altRaw);
  const factor = decimalOrNull(convRaw);
  if (altRaw === null || factor === null || factor.lte(0)) {
    corrections.push(`Second unit ignored: ALT_UOM "${altRaw ?? ""}" with CONV "${convRaw ?? ""}" is incomplete`);
    return null;
  }
  if (altUnit === null || altUnit === baseUnit) {
    corrections.push(`Second unit ignored: "${altRaw}" is not a usable second unit for ${baseUnit}`);
    return null;
  }
  if (altUnit === "SQFT" && factor.eq(SQFT_PER_SQM)) {
    corrections.push("Conversion held: 10.76 is square feet per square metre, not the coverage of one box (Q32)");
    return null;
  }

  const baseIsCount = COUNT_UNITS.has(baseUnit);
  const altIsCount = COUNT_UNITS.has(altUnit);
  if (baseIsCount === altIsCount || !(MEASURE_UNITS.has(baseUnit) || MEASURE_UNITS.has(altUnit))) {
    corrections.push(
      `Conversion between ${baseUnit} and ${altUnit} kept as "1 ${altUnit} = ${factor.toFixed()} ${baseUnit}" (direction to confirm, Q29)`,
    );
    return { unit: altUnit, equals: factor.toFixed(), of: baseUnit };
  }

  // One whole thing (a bar, a bag, a box) holds many of a measure (kg, m, sq ft, litres).
  const container = baseIsCount ? baseUnit : altUnit;
  const measure = baseIsCount ? altUnit : baseUnit;
  if (factor.gte(1)) {
    return { unit: container, equals: factor.toFixed(), of: measure };
  }
  // A factor below 1 was written the other way round, e.g. 0.02 bags per kg (Q29).
  const flipped = new Decimal(1).div(factor).toDecimalPlaces(3);
  corrections.push(
    `CONV ${factor.toFixed()} read as ${container} per ${measure}, so turned round to 1 ${container} = ${flipped.toFixed()} ${measure} (Q29)`,
  );
  return { unit: container, equals: flipped.toFixed(), of: measure };
}

/** Applies the rules to one row on its own. Merging repeats happens in `applyRules`. */
export function ruleRow(row: RawRow): RowResult {
  const c = row.cells;
  const corrections: string[] = [];
  const held: string[] = [];
  const notes: string[] = [];
  const name = clean(c.ITEM_NAME);
  const rawBrand = clean(c.BRAND);
  const brand = rawBrand === null ? null : (BRAND_SPELLINGS[rawBrand.toUpperCase()] ?? rawBrand);
  const result: RowResult = {
    rowNo: row.rowNo,
    outcome: "SKIPPED",
    itemKey: null,
    name,
    brand,
    unit: null,
    category: null,
    conversion: null,
    rate: null,
    hsn: null,
    supplier: clean(c.SUPP),
    mergedIntoRow: null,
    quantities: {},
    corrections,
    held,
    notes,
    negativeAt: [],
  };

  if (rawBrand !== null && !(rawBrand.toUpperCase() in BRAND_SPELLINGS)) {
    notes.push(`Brand "${rawBrand}" is not in the brand list`);
  }

  if (name === null) {
    notes.push("No item name");
    return result;
  }

  const category = categoryFor(clean(c.GRP), name, corrections);
  const isSteel = category === "Steel" || /\bTMT\b/.test(name.toUpperCase());

  let unit = unitFor(c.UOM);
  if (c.UOM !== null && c.UOM.toUpperCase() === "MT") {
    if (!isSteel) {
      notes.push(`Unit "MT" on an item that is not steel, so its meaning is unclear`);
      return result;
    }
    unit = "KG";
    corrections.push(`Unit "MT" read as KG: quantities like these cannot be tonnes (Q28)`);
  }
  if (unit === null) {
    notes.push(c.UOM === null ? "No unit" : `Unknown unit "${c.UOM}"`);
    return result;
  }

  result.itemKey = `${keyPart(name)}|${keyPart(brand)}`;
  result.unit = unit;
  result.category = category;
  result.conversion = conversionFor(unit, c.ALT_UOM, c.CONV, corrections);

  const rate = decimalOrNull(c.RATE);
  if (rate === null) notes.push("No cost: RATE is blank (Q36)");
  else if (rate.isZero()) notes.push("No cost: RATE is 0 (Q36)");
  result.rate = rate === null ? null : rate.toFixed();

  const hsn = clean(c.HSN);
  if (hsn !== null && !/^\d+$/.test(hsn)) notes.push(`HSN "${hsn}" is not a number`);
  result.hsn = hsn;

  let anyStock = false;
  for (const column of SITE_COLUMNS) {
    const raw = c[column];
    const qty = decimalOrNull(raw);
    if (raw !== null && qty === null) {
      held.push(`${column} "${raw}" is not a number`);
      continue;
    }
    if (qty === null || qty.isZero()) continue;
    anyStock = true;
    if (qty.abs().gte(MAX_QUANTITY)) {
      held.push(`${column} ${qty.toFixed()} not loaded: too large to be a real quantity`);
    } else if (qty.isNegative()) {
      result.negativeAt.push(column);
      held.push(`${column} ${qty.toFixed()} not loaded: stock cannot be negative (R11, Q34)`);
    } else if (isSteel && YARD_COLUMNS.has(column)) {
      const guess = qty.lt(200) ? "looks like bundles" : qty.gt(1000) ? "looks like kg" : "unclear";
      held.push(`${column} ${qty.toFixed()} not loaded: yard steel may be kg or bundles, ${guess} (OP 5, Q27)`);
    } else if (COUNT_UNITS.has(unit) && !qty.isInteger()) {
      held.push(`${column} ${qty.toFixed()} not loaded: part of a whole ${unit} (Q31)`);
    } else if (qty.decimalPlaces() > 3) {
      held.push(`${column} ${qty.toFixed()} not loaded: more than 3 decimal places (rule 1)`);
    } else {
      result.quantities[column] = qty.toFixed();
    }
  }
  if (!anyStock) notes.push("No stock at any site");

  result.outcome = corrections.length > 0 || held.length > 0 ? "CORRECTED" : "LOADED";
  return result;
}

/**
 * Applies the rules to every row, then merges repeated rows of the same item
 * into the first one (Q24). Always returns exactly one result per row, in row order.
 */
export function applyRules(rows: RawRow[]): RowResult[] {
  const results = [...rows].sort((a, b) => a.rowNo - b.rowNo).map(ruleRow);
  const firstByKey = new Map<string, RowResult>();
  for (const result of results) {
    if (result.itemKey === null) continue;
    const first = firstByKey.get(result.itemKey);
    if (!first) {
      firstByKey.set(result.itemKey, result);
      continue;
    }
    result.mergedIntoRow = first.rowNo;
    if (result.unit !== first.unit) {
      for (const [column, qty] of Object.entries(result.quantities)) {
        result.held.push(
          `${column} ${qty} not loaded: same item as row ${first.rowNo} but in ${result.unit}, not ${first.unit} (Q33)`,
        );
      }
      result.quantities = {};
      result.corrections.push(`Same item as row ${first.rowNo} but in a different unit, so its quantities are held`);
    } else {
      result.corrections.push(`Same item as row ${first.rowNo}, so its quantities are added to that item`);
      const differences: Array<[string, unknown, unknown]> = [
        ["RATE", result.rate, first.rate],
        ["HSN", result.hsn, first.hsn],
        ["group", result.category, first.category],
        ["conversion", JSON.stringify(result.conversion), JSON.stringify(first.conversion)],
      ];
      for (const [field, mine, theirs] of differences) {
        if (mine !== theirs) {
          result.corrections.push(
            `${field} ${String(mine ?? "blank")} differs from row ${first.rowNo} (${String(theirs ?? "blank")}), so row ${first.rowNo}'s is used`,
          );
        }
      }
    }
    result.outcome = "CORRECTED";
  }

  // If any row of an item shows negative stock at a site, the item's true stock there is
  // unknown, so hold that site's quantities on every row of the item (R11, Q34).
  const negativeRows = new Map<string, number>();
  for (const result of results) {
    if (result.itemKey === null) continue;
    for (const column of result.negativeAt) {
      const key = `${result.itemKey}#${column}`;
      if (!negativeRows.has(key)) negativeRows.set(key, result.rowNo);
    }
  }
  for (const result of results) {
    if (result.itemKey === null) continue;
    for (const column of SITE_COLUMNS) {
      const qty = result.quantities[column];
      const negativeRow = negativeRows.get(`${result.itemKey}#${column}`);
      if (qty === undefined || negativeRow === undefined) continue;
      delete result.quantities[column];
      result.held.push(`${column} ${qty} not loaded: row ${negativeRow} shows negative stock of this item at this site (Q34)`);
      result.outcome = "CORRECTED";
    }
  }
  return results;
}

export interface LoadSummary {
  rows: number;
  loaded: number;
  corrected: number;
  skipped: number;
  /** Different items after merging repeats. */
  items: number;
  /** Site quantities that will be loaded as opening stock. */
  quantitiesLoaded: number;
  /** Site quantities held back, waiting for the client. */
  quantitiesHeld: number;
}

export function summarise(results: RowResult[]): LoadSummary {
  const count = (outcome: Outcome) => results.filter((r) => r.outcome === outcome).length;
  return {
    rows: results.length,
    loaded: count("LOADED"),
    corrected: count("CORRECTED"),
    skipped: count("SKIPPED"),
    items: new Set(results.map((r) => r.itemKey).filter((k): k is string => k !== null)).size,
    quantitiesLoaded: results.reduce((n, r) => n + Object.keys(r.quantities).length, 0),
    quantitiesHeld: results.reduce((n, r) => n + r.held.length, 0),
  };
}
