// Shared loaders for the reference-data CSVs (rate card + process_info).
// These stand in for the company DB until the live DB is configured; the server and CLI both use them.

import { readFileSync } from "node:fs";
import { parseCsv } from "./ingest/csv.js";
import { buildRateCard, type RateCard } from "./rates.js";
import { buildMerchantMap, type ProcessInfoRow } from "./merchants.js";
import type { ShipmentMeta } from "./types.js";

function headerIndex(rows: string[][]): { header: string[]; col: (name: string) => number } {
  const header = (rows[0] ?? []).map((h) => h.trim().toLowerCase());
  return { header, col: (name: string) => header.indexOf(name) };
}

/** rate-card table CSV: origin,destination,[carrier,]method,kg,logistics_cost */
export function loadRateCard(path: string): RateCard {
  const rows = parseCsv(readFileSync(path, "utf8"));
  if (rows.length === 0) return buildRateCard([]);
  const { col } = headerIndex(rows);
  const ci = {
    origin: col("origin"),
    destination: col("destination"),
    carrier: col("carrier"),
    method: col("method"),
    kg: col("kg"),
    cost: col("logistics_cost"),
  };
  const mapped = rows.slice(1).map((r) => ({
    origin: r[ci.origin] ?? "",
    destination: r[ci.destination] ?? "",
    carrier: ci.carrier >= 0 ? (r[ci.carrier] ?? "ups") : "ups",
    method: r[ci.method] ?? "",
    kg: r[ci.kg] ?? "",
    logistics_cost: r[ci.cost] ?? "",
  }));
  return buildRateCard(mapped);
}

/** process_info CSV: tracking_id, ecommerce_id, return_method[, created_at] */
export function loadMerchantMap(path: string): Map<string, ShipmentMeta> {
  const rows = parseCsv(readFileSync(path, "utf8"));
  if (rows.length === 0) return new Map();
  const { col } = headerIndex(rows);
  const ti = col("tracking_id");
  const ei = col("ecommerce_id");
  const mi = col("return_method");
  const ci = col("created_at");
  const piRows: ProcessInfoRow[] = rows.slice(1).map((r) => ({
    trackingId: (r[ti] ?? "").trim(),
    ecommerceId: ei >= 0 ? (r[ei] ?? null) : null,
    returnMethod: mi >= 0 ? (r[mi] ?? null) : null,
    createdAt: ci >= 0 ? (r[ci] ?? null) : null,
  }));
  return buildMerchantMap(piRows.filter((r) => r.trackingId !== ""));
}
