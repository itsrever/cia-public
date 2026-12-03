// Flatten data/revenue.json into a CSV ready to \copy into
// the revenue table (`REVENUE_TABLE`) (one row per label / weight-adjustment line).
//   bun scripts/revenue-to-csv.ts [revenue.json] [out.csv]

import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { RevenueEntry } from "../src/revenue.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const inPath = process.argv[2] ?? join(ROOT, "data", "revenue.json");
const outPath = process.argv[3] ?? join(ROOT, "data", "revenue-load.csv");

const csv = (v: unknown) => {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const obj = JSON.parse(readFileSync(inPath, "utf8")) as Record<string, RevenueEntry>;
const lines = ["tracking_id,merchant,customer_id,period,country,method,charge_type,amount_cents,currency"];
let rows = 0;
for (const e of Object.values(obj)) {
  for (const s of e.sources) {
    if (s.labelCents) {
      lines.push([e.trackingNumber, s.merchant, s.customer, s.period, e.country, e.method, "label", s.labelCents, "EUR"].map(csv).join(","));
      rows++;
    }
    if (s.adjustmentCents) {
      lines.push([e.trackingNumber, s.merchant, s.customer, s.period, e.country, e.method, "weight_adjustment", s.adjustmentCents, "EUR"].map(csv).join(","));
      rows++;
    }
  }
}
writeFileSync(outPath, lines.join("\n") + "\n");
console.log(`wrote ${rows} rows for ${Object.keys(obj).length} trackings -> ${outPath}`);
