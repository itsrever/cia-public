// Generic carrier rate-card importer. Carriers publish rate cards in three
// common shapes; all three are auto-detected and normalized to RateRow[]:
//
//   long       one row per (origin?, destination?, service?, weight, price)
//   matrix     rows = weight bands, columns = destinations / zones
//   transposed rows = destinations / zones, columns = weight bands
//
// Missing dimensions become "*" wildcards (e.g. a card priced by destination +
// weight only applies to every origin and service). Weights are tier CEILINGS
// ("0-1 kg" -> 1, "up to 5" -> 5) to match RateCard's ceiling lookup.
// Prices are converted to integer cents.

import { countryToIso2, parseAmountToCents } from "../normalize.js";
import type { RateRow } from "../types.js";
import { applyOverride, detectColumns, headerScore, mappingByName, normHeader, type Synonyms } from "./fields.js";
import { toTable, type Table } from "./tabular.js";

export type RateField = "origin" | "destination" | "zone" | "service" | "weight" | "price" | "currency" | "carrier";
export type PriceUnit = "auto" | "cents" | "major";
export type RateCardFormat = "long" | "matrix" | "transposed";

export const RATE_SYNONYMS: Synonyms<RateField> = {
  origin: ["origin", "origin country", "from", "from country", "ship from", "sender country", "origen", "pais origen", "pais de origen", "pais del remitente", "pays origine", "pays d origine", "herkunft", "herkunftsland", "versandland", "paese origine", "origem"],
  destination: ["destination", "destination country", "dest", "to", "to country", "ship to", "country", "destino", "pais destino", "pais de destino", "pais", "pais del destinatario", "pays", "pays destination", "land", "zielland", "paese", "paese destinazione"],
  zone: ["zone", "zona", "zonen", "price zone", "tariff zone", "rate zone", "zone code"],
  service: ["service", "service level", "service type", "method", "shipping method", "return method", "return_method", "product", "mode", "servicio", "metodo", "produit", "produkt", "prodotto", "servizio"],
  weight: ["kg", "weight", "weight kg", "weight (kg)", "max weight", "max kg", "weight to", "kg to", "to kg", "up to kg", "upto", "weight tier", "weight band", "peso", "peso max", "peso hasta", "hasta kg", "poids", "poids max", "gewicht", "gewicht bis", "bis kg", "lb", "lbs", "weight lb", "weight lbs"],
  price: ["price", "rate", "cost", "amount", "tariff", "net rate", "net price", "base rate", "freight", "charge", "logistics_cost", "logistics cost", "tarifa", "precio", "coste", "importe", "prix", "tarif", "preis", "kosten", "prezzo", "tariffa", "price eur", "rate eur"],
  currency: ["currency", "moneda", "divisa", "devise", "wahrung", "valuta"],
  carrier: ["carrier", "courier", "transportista", "transporteur", "spediteur", "corriere"],
};

const RATE_EXCLUDE: Partial<Record<RateField, string[]>> = {
  weight: ["from", "min", "desde", "von", "da", "de kg", "min kg"],
};

const WILDCARDS = new Set(["", "*", "ALL", "ANY", "TODOS", "TODAS", "TOUS", "ALLE", "TUTTI", "-"]);

/** Normalize a zone label: "Zone 3" / "zona 3" / "3" -> "3"; upper-cased. */
export function normalizeZone(v: string): string {
  return v.trim().replace(/^(zone|zona|zonen|zon)\s*[:#-]?\s*/i, "").toUpperCase();
}

/** Destination/origin cell -> ISO-2 when it's a country, else a normalized zone label, else "*". */
export function normalizePlace(v: string | undefined | null): string {
  const s = (v ?? "").trim();
  if (WILDCARDS.has(s.toUpperCase())) return "*";
  return countryToIso2(s) ?? normalizeZone(s);
}

export function normalizeService(v: string | undefined | null): string {
  const s = (v ?? "").trim().toUpperCase();
  return WILDCARDS.has(s) ? "*" : s;
}

/**
 * Upper bound of a weight-band label, in the label's own unit:
 * "1" -> 1, "0-1" -> 1, "0,5 - 1 kg" -> 1, "<= 5" -> 5, "up to 2kg" -> 2, "hasta 10" -> 10.
 * Returns null when there's no number (or for "+"/"over" open-ended bands).
 */
export function parseWeightBound(raw: string): number | null {
  const s = raw.trim().toLowerCase();
  if (s === "") return null;
  if (/(\+|>|over|more than|mas de|plus de|uber|ab )\s*\d|\d\s*\+\s*$/.test(s)) return null; // open-ended
  const nums = [...s.matchAll(/\d+(?:[.,]\d+)?/g)].map((m) => Number(m[0].replace(",", ".")));
  if (nums.length === 0) return null;
  // Reject things that are clearly not weights (dates, long ids).
  if (nums.some((n) => !Number.isFinite(n))) return null;
  return Math.max(...nums);
}

function isNumericCell(v: string): boolean {
  const s = v.trim();
  return s !== "" && /^[^\d-]*-?\d[\d.,\s]*[^\d]*$/.test(s) && /\d/.test(s);
}

function priceToCents(raw: string, unit: "cents" | "major"): number | null {
  const s = raw.trim();
  if (s === "" || s === "-" || /n\/?a/i.test(s)) return null;
  try {
    if (unit === "cents") {
      const n = Number(s.replace(/[^\d.-]/g, ""));
      return Number.isFinite(n) ? Math.round(n) : null;
    }
    return parseAmountToCents(s);
  } catch {
    return null;
  }
}

export interface RateCardImportOptions {
  priceUnit?: PriceUnit;
  format?: RateCardFormat | "auto";
  mapping?: Partial<Record<RateField, string | number | null>>;
  /** Default for a missing origin column (else "*"). */
  defaultOrigin?: string;
  /** Default for a missing service column (else "*"). */
  defaultService?: string;
  /** Keep only rows whose carrier column matches this (when a carrier column exists). */
  carrierFilter?: string;
}

export interface RateCardImportResult {
  rows: RateRow[];
  format: RateCardFormat;
  priceUnit: "cents" | "major";
  weightUnit: "kg" | "lb";
  header: string[];
  mapping: Partial<Record<RateField, string>>;
  currency: string | null;
  warnings: string[];
  stats: { rows: number; lanes: number; origins: string[]; destinations: string[]; services: string[]; minKg: number | null; maxKg: number | null; minCents: number | null; maxCents: number | null };
}

const LB_TO_KG = 0.45359237;

/** Import a rate card from raw rows (header row auto-located). */
export function importRateCard(raw: string[][], opts: RateCardImportOptions = {}): RateCardImportResult {
  const table = toTable(raw, (cells) => headerScore(cells, RATE_SYNONYMS) + weightHeaderCount(cells));
  return importRateTable(table, opts);
}

function weightHeaderCount(cells: string[]): number {
  return cells.filter((c) => /kg|lb|^\s*\d+([.,]\d+)?\s*$|^\s*\d+\s*-\s*\d+/.test(c.toLowerCase()) && parseWeightBound(c) !== null).length >= 3 ? 3 : 0;
}

export function importRateTable(table: Table, opts: RateCardImportOptions = {}): RateCardImportResult {
  const { header, rows } = table;
  const warnings: string[] = [];
  const mapping = applyOverride(header, detectColumns(header, RATE_SYNONYMS, RATE_EXCLUDE), opts.mapping);

  const priceHeader = mapping.price !== undefined ? normHeader(header[mapping.price] ?? "") : "";
  const priceUnit: "cents" | "major" =
    opts.priceUnit && opts.priceUnit !== "auto"
      ? opts.priceUnit
      : /\bcent|centimo|centime|\bct\b/.test(priceHeader) || priceHeader === "logistics cost"
        ? "cents"
        : "major";

  const weightHeader = mapping.weight !== undefined ? normHeader(header[mapping.weight] ?? "") : "";
  const weightUnit: "kg" | "lb" = /\blbs?\b|pound/.test(weightHeader) ? "lb" : "kg";
  const toKg = (n: number) => (weightUnit === "lb" ? Math.round(n * LB_TO_KG * 1000) / 1000 : n);

  // Which layout?
  const isNumericCol = (i: number) => {
    const vals = rows.map((r) => r[i] ?? "").filter((v) => v.trim() !== "");
    return vals.length > 0 && vals.filter(isNumericCell).length / vals.length >= 0.8;
  };
  // Without a price column, a "Zone 1" / "Spain" header is a matrix price column,
  // not a dimension column -- un-map numeric columns grabbed by place/service fields.
  if (mapping.price === undefined && !(opts.mapping && Object.keys(opts.mapping).length)) {
    for (const f of ["destination", "zone", "origin", "service", "currency", "carrier"] as RateField[]) {
      if (mapping[f] !== undefined && isNumericCol(mapping[f]!)) delete mapping[f];
    }
  }
  const WEIGHT_BAND = /^[\s<=≤]*(up to|hasta|bis|jusqu a)?[\s\d.,\-–to]*(kg|kgs|lb|lbs)?\s*$/i;
  const weightLikeHeaders = header
    .map((h, i) => ({ h, i, w: parseWeightBound(h) }))
    .filter((x) => x.w !== null && WEIGHT_BAND.test(x.h) && /\d/.test(x.h))
    .filter((x) => x.i === mapping.weight || !(Object.values(mapping) as number[]).includes(x.i));
  if (mapping.price === undefined && weightLikeHeaders.length >= 2 && mapping.weight !== undefined && weightLikeHeaders.some((w) => w.i === mapping.weight)) {
    delete mapping.weight; // "1 kg" is a weight-band HEADER (transposed layout), not a weight column
  }
  const knownCols = new Set(Object.values(mapping) as number[]);
  let format: RateCardFormat;
  if (opts.format && opts.format !== "auto") format = opts.format;
  else if (mapping.weight !== undefined && mapping.price !== undefined) format = "long";
  else if (weightLikeHeaders.length >= 2) format = "transposed";
  else if (mapping.weight !== undefined) format = "matrix";
  else {
    throw new Error(
      `Could not recognise the rate card layout. Found columns: ${header.join(", ")}. ` +
        `Need a weight column + a price column, or a weight × destination/zone matrix.`,
    );
  }

  const get = (r: string[], f: RateField) => (mapping[f] !== undefined ? (r[mapping[f]!] ?? "") : undefined);
  const out: RateRow[] = [];
  let skipped = 0;
  const currencies = new Set<string>();
  const carrierOk = (r: string[]) => {
    if (!opts.carrierFilter || mapping.carrier === undefined) return true;
    return (get(r, "carrier") ?? "").trim().toLowerCase() === opts.carrierFilter.trim().toLowerCase();
  };
  const originOf = (r: string[]) => (mapping.origin !== undefined ? normalizePlace(get(r, "origin")) : normalizePlace(opts.defaultOrigin ?? "*"));
  const serviceOf = (r: string[]) => (mapping.service !== undefined ? normalizeService(get(r, "service")) : normalizeService(opts.defaultService ?? "*"));
  const destOf = (r: string[]) => {
    if (mapping.destination !== undefined) {
      const d = normalizePlace(get(r, "destination"));
      if (d !== "*" || mapping.zone === undefined) return d;
    }
    if (mapping.zone !== undefined) return normalizePlace(get(r, "zone"));
    return "*";
  };
  const push = (origin: string, destination: string, method: string, kgRaw: number | null, cents: number | null) => {
    if (kgRaw === null || cents === null || kgRaw <= 0) {
      skipped++;
      return;
    }
    out.push({ origin, destination, method, kg: toKg(kgRaw), logisticsCostCents: cents });
  };

  if (format === "long") {
    for (const r of rows) {
      if (!carrierOk(r)) continue;
      const cur = (get(r, "currency") ?? "").trim().toUpperCase();
      if (cur) currencies.add(cur);
      push(originOf(r), destOf(r), serviceOf(r), parseWeightBound(get(r, "weight") ?? ""), priceToCents(get(r, "price") ?? "", priceUnit));
    }
  } else if (format === "matrix") {
    // rows = weights; every other mostly-numeric column = a destination/zone
    const wcol = mapping.weight!;
    const priceCols = header
      .map((h, i) => ({ h, i }))
      .filter(({ i }) => !knownCols.has(i) && isNumericCol(i));
    if (priceCols.length === 0) throw new Error("Matrix rate card: no numeric destination/zone columns found next to the weight column.");
    for (const r of rows) {
      if (!carrierOk(r)) continue;
      const kg = parseWeightBound(r[wcol] ?? "");
      for (const { h, i } of priceCols) push(originOf(r), normalizePlace(h), serviceOf(r), kg, priceToCents(r[i] ?? "", priceUnit));
    }
  } else {
    // transposed: rows = destinations/zones; weight-band headers
    const destCol =
      mapping.destination ?? mapping.zone ?? header.findIndex((_, i) => !knownCols.has(i) && !weightLikeHeaders.some((w) => w.i === i));
    if (destCol === undefined || destCol < 0) throw new Error("Transposed rate card: no destination/zone column found.");
    const wUnitLb = weightLikeHeaders.some((w) => /lb/i.test(w.h));
    for (const r of rows) {
      if (!carrierOk(r)) continue;
      const dest = normalizePlace(r[destCol]);
      for (const w of weightLikeHeaders) {
        const kg = w.w === null ? null : wUnitLb ? Math.round(w.w * LB_TO_KG * 1000) / 1000 : w.w;
        push(originOf(r), dest, serviceOf(r), kg, priceToCents(r[w.i] ?? "", priceUnit));
      }
    }
  }

  if (skipped > 0) warnings.push(`${skipped} cell(s)/row(s) skipped (no weight or no price).`);
  if (out.length === 0) throw new Error("Rate card import produced 0 rates — check the column mapping.");
  if (currencies.size > 1) warnings.push(`Multiple currencies in the card (${[...currencies].join(", ")}); prices are compared as-is.`);
  if (priceUnit === "major" && out.every((r) => r.logisticsCostCents % 100 === 0) && out.some((r) => r.logisticsCostCents >= 100_000)) {
    warnings.push("All prices are large whole numbers — if the card is in cents, re-import with priceUnit=cents.");
  }
  // Duplicate lane+kg rows: last wins, but tell the user.
  const seen = new Map<string, number>();
  for (const r of out) {
    const k = `${r.origin}|${r.destination}|${r.method}|${r.kg}`;
    seen.set(k, (seen.get(k) ?? 0) + 1);
  }
  const dups = [...seen.values()].filter((n) => n > 1).length;
  if (dups > 0) warnings.push(`${dups} lane/weight combination(s) appear more than once — the last price wins.`);

  const uniq = (xs: string[]) => [...new Set(xs)].sort();
  const kgs = out.map((r) => r.kg);
  const cents = out.map((r) => r.logisticsCostCents);
  return {
    rows: out,
    format,
    priceUnit,
    weightUnit,
    header,
    mapping: mappingByName(header, mapping),
    currency: currencies.size === 1 ? [...currencies][0]! : null,
    warnings,
    stats: {
      rows: out.length,
      lanes: new Set(out.map((r) => `${r.origin}|${r.destination}|${r.method}`)).size,
      origins: uniq(out.map((r) => r.origin)),
      destinations: uniq(out.map((r) => r.destination)),
      services: uniq(out.map((r) => r.method)),
      minKg: kgs.length ? Math.min(...kgs) : null,
      maxKg: kgs.length ? Math.max(...kgs) : null,
      minCents: cents.length ? Math.min(...cents) : null,
      maxCents: cents.length ? Math.max(...cents) : null,
    },
  };
}
