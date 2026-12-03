// Generates the demo dataset in examples/demo/ — three fictional carrier
// contracts and three months of invoices each, with realistic problems planted
// so every metric in the app has something to show:
//
//   overcharges (~10%) · undercharges (~2.5%) · reweighs (~6%) · lanes missing from
//   the contract · residential / remote / oversize surcharges · fuel % drifting up
//   month on month · a shipment billed again the next month · a repeated charge
//   line · credit notes · a shipment with no billed weight.
//
// Each carrier uses a different file shape on purpose (see README "Demo"):
//   GLS   long rate card + one-row-per-charge invoice (English, comma CSV)
//   DHL   weight × zone matrix + one-row-per-shipment invoice (semicolon, 1.234,56)
//   SEUR  destination × weight-band card + Spanish one-row-per-charge invoice
//
// Deterministic (seeded RNG): re-running produces identical files.
//   bun scripts/demo-generate.ts

import { mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "..", "examples", "demo");

// --- seeded RNG -------------------------------------------------------------
let seed = 20261102;
function rnd(): number {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const chance = (p: number) => rnd() < p;
const between = (a: number, b: number) => a + rnd() * (b - a);
const int = (a: number, b: number) => Math.floor(between(a, b + 1));
function pick<T>(items: Array<[T, number]>): T {
  const total = items.reduce((s, [, w]) => s + w, 0);
  let r = rnd() * total;
  for (const [v, w] of items) if ((r -= w) <= 0) return v;
  return items[items.length - 1]![0];
}
const r2 = (n: number) => Math.round(n * 100) / 100;

// --- shared world -----------------------------------------------------------
const MERCHANTS: Array<[string, number]> = [
  ["Lumen Living", 18], ["Nordic Threads", 16], ["Kaia Sports", 14], ["Olivo Gourmet", 10],
  ["Bravo Kids", 10], ["Atelier Rosa", 9], ["Pixel Gear", 13], ["Verde Cosmetics", 10],
];
const MONTHS = [
  { ym: "2026-08", last: 31, fuel: 0.135 },
  { ym: "2026-09", last: 30, fuel: 0.1425 },
  { ym: "2026-10", last: 31, fuel: 0.1575 },
];

/** Declared weight in kg: most parcels are light, a long tail is heavy. */
function declaredKg(): number {
  const r = rnd();
  if (r < 0.45) return r2(between(0.2, 1));
  if (r < 0.75) return r2(between(1, 3));
  if (r < 0.9) return r2(between(3, 6));
  if (r < 0.97) return r2(between(6, 15));
  return r2(between(15, 28));
}

/** Ceiling-band price: smallest band >= kg (mirrors the app's RateCard). */
function bandPrice(bands: number[], prices: number[], kg: number): number | null {
  const i = bands.findIndex((b) => kg <= b + 1e-9);
  return i < 0 ? null : prices[i]!;
}

type Outcome = "ok" | "over" | "under";
function outcome(): Outcome {
  const r = rnd();
  return r < 0.1 ? "over" : r < 0.125 ? "under" : "ok";
}
function applyOutcome(price: number, o: Outcome): number {
  if (o === "over") return r2(price * between(1.08, 1.4));
  if (o === "under") return r2(price * between(0.84, 0.95));
  return price;
}

const csv = (rows: Array<Array<string | number>>, sep = ",") =>
  rows.map((r) => r.map((c) => {
    const s = String(c);
    return s.includes(sep) || s.includes('"') ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(sep)).join("\n") + "\n";
const eu = (n: number) => n.toFixed(2).replace(".", ","); // 12,40
const euKg = (n: number) => String(r2(n)).replace(".", ",");
const shipDate = (ym: string, last: number) => `${ym}-${String(int(1, last - 2)).padStart(2, "0")}`;

function write(rel: string, body: string) {
  const p = join(OUT, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, body);
  console.log(`  ${rel}  (${body.split("\n").length - 2} rows)`);
}

// ============================================================================
// GLS — long-format rate card, one row per charge (English, comma, dot decimals)
// ============================================================================
function gls(sqlRates: string[]) {
  const bands = [1, 2, 3, 5, 10, 15, 20, 30];
  const mult = [1, 1.12, 1.25, 1.45, 1.95, 2.5, 3.1, 4.2];
  const base: Record<string, number> = { FR: 4.9, PT: 4.2, DE: 5.6, IT: 5.9, NL: 5.8, BE: 5.5 };
  const price = (d: string, kg: number) => {
    const p = base[d];
    return p === undefined ? null : bandPrice(bands, mult.map((m) => r2(p * m)), kg);
  };
  const rate: Array<Array<string | number>> = [["Origin", "Destination", "Service", "Max weight (kg)", "Price (EUR)"]];
  for (const d of Object.keys(base)) {
    bands.forEach((b, i) => {
      rate.push(["ES", d, "Business Parcel", b, r2(base[d]! * mult[i]!).toFixed(2)]);
      sqlRates.push(`('gls','ES','${d}','Business Parcel',${b},${r2(base[d]! * mult[i]!).toFixed(2)})`);
    });
  }
  write("gls/gls-rate-card-2026.csv", csv(rate));
  // Agreed extra charges. Two planted disputes: residential is agreed at 1.80
  // but billed at 2.10, and October's fuel index is agreed at 14.75% but billed at 15.75%.
  write("gls/gls-extra-charges-2026.csv", csv([
    ["Surcharge", "Rate", "Month"],
    ["Fuel surcharge", "13.5%", "2026-08"],
    ["Fuel surcharge", "14.25%", "2026-09"],
    ["Fuel surcharge", "14.75%", "2026-10"],
    ["Residential delivery surcharge", "1.80", ""],
    ["Remote area surcharge", "6.50", ""],
    ["Oversize surcharge", "9.90", ""],
    ["Credit - service failure", "at cost", ""],
  ]));

  const dests: Array<[string, number]> = [["FR", 30], ["PT", 22], ["DE", 16], ["IT", 14], ["NL", 7], ["BE", 6], ["AT", 5]]; // AT: not on the contract
  let carryOver: Array<Array<string | number>> = [];
  let seq = 40213370000;
  MONTHS.forEach((m, mi) => {
    const inv = `GLS-${m.ym.replace("-", "")}-${1180 + mi}`;
    const date = `${m.ym}-${m.last}`;
    const rows: Array<Array<string | number>> = [["Invoice Number", "Invoice Date", "Parcel Number", "Ship Date", "Product", "From Country", "To Country", "Declared Weight", "Billed Weight", "Charge", "Net Amount", "Currency", "Customer Reference"]];
    const fromLastMonth = carryOver; // shipments from last month that get billed again here
    carryOver = [];
    const n = int(170, 210);
    for (let i = 0; i < n; i++) {
      const tracking = String(seq++);
      const dest = pick(dests);
      const declared = declaredKg();
      const reweighed = chance(0.06);
      const billed = reweighed ? r2(declared + between(0.6, 3)) : declared;
      const merchant = pick(MERCHANTS);
      const contract = price(dest, billed) ?? r2(between(7, 14)); // uncovered lane: carrier's own list price
      const freight = applyOutcome(contract, dest === "AT" ? "ok" : outcome());
      const missingWeight = chance(0.005);
      const common = [inv, date, tracking, shipDate(m.ym, m.last), "Business Parcel", "ES", dest, declared, missingWeight ? "" : billed];
      const line = (charge: string, amt: number) => rows.push([...common, charge, amt.toFixed(2), "EUR", merchant]);
      const freightRow = rows.length;
      line("Freight", freight);
      if (chance(0.004)) line("Freight", freight); // repeated charge line
      line("Fuel surcharge", r2(freight * m.fuel));
      if (chance(0.12)) line("Residential delivery surcharge", 2.1);
      if (chance(0.03)) line("Remote area surcharge", 6.5);
      if (billed > 20) line("Oversize surcharge", 9.9);
      if (chance(0.01)) line("Credit - service failure", -freight);
      if (mi < 2 && chance(0.02)) carryOver.push(rows[freightRow]!.slice());
    }
    // double billing: last month's shipments billed again on this invoice
    for (const r of fromLastMonth) rows.push([inv, date, ...r.slice(2)]);
    write(`gls/gls-invoice-${m.ym}.csv`, csv(rows));
  });
}

// ============================================================================
// DHL Express — weight × zone matrix, one row per shipment, semicolon + EU decimals
// ============================================================================
const DHL_ZONE: Record<string, number> = { PT: 1, FR: 1, DE: 2, IT: 2, BE: 2, NL: 2, GB: 3, CH: 3, AT: 3, DK: 3, US: 4, CA: 4, AU: 5, JP: 5, BR: 6 };
function dhl(sqlMeta: string[]) {
  const bands = [0.5, 1, 2, 3, 5, 10, 20, 30];
  const mult = [1, 1.1, 1.3, 1.5, 1.9, 2.8, 4.5, 6.1];
  const zoneBase = [9.5, 12, 15.5, 21, 28]; // zones 1..5 (zone 6 isn't contracted)
  const rate: Array<Array<string | number>> = [["DHL Express Spain - export rates 2026 (EUR)"], [], ["Weight (kg)", "Zone 1", "Zone 2", "Zone 3", "Zone 4", "Zone 5"]];
  bands.forEach((b, i) => rate.push([euKg(b), ...zoneBase.map((z) => eu(r2(z * mult[i]!)))]));
  write("dhl/dhl-express-rates-2026.csv", csv(rate, ";"));
  // Not loaded by `bun run demo` on purpose: import it live from Setup → DHL → Extra charges.
  write("dhl/dhl-extra-charges-2026.csv", csv([
    ["Charge", "Value", "Month"],
    ["Fuel Surcharge", "24,5%", "2026-08"],
    ["Fuel Surcharge", "25,25%", "2026-09"],
    ["Fuel Surcharge", "26,75%", "2026-10"],
    ["Remote Area Surcharge", "19,50", ""],
    ["Duties & Taxes", "at cost", ""],
  ], ";"));
  const price = (zone: number, kg: number) => (zone > 5 ? null : bandPrice(bands, mult.map((m) => r2(zoneBase[zone - 1]! * m)), kg));

  const dests: Array<[string, number]> = [["FR", 14], ["PT", 8], ["DE", 16], ["IT", 12], ["BE", 5], ["NL", 6], ["GB", 12], ["CH", 6], ["AT", 4], ["DK", 3], ["US", 8], ["CA", 2], ["AU", 2], ["JP", 1], ["BR", 2]];
  let seq = 4417200000;
  MONTHS.forEach((m, mi) => {
    const inv = `DHL-ES-${m.ym.replace("-", "")}`;
    const rows: Array<Array<string | number>> = [["Invoice No", "Invoice Date", "AWB Number", "Shipment Date", "Product", "Origin", "Destination", "Zone", "Weight (kg)", "Declared Weight (kg)", "Freight", "Fuel Surcharge", "Remote Area Surcharge", "Duties & Taxes", "Total", "Currency"]];
    const n = int(110, 140);
    for (let i = 0; i < n; i++) {
      const awb = String(seq++);
      const dest = pick(dests);
      const zone = DHL_ZONE[dest]!;
      const declared = declaredKg();
      // DHL bills in 0.5 kg steps; ~7% get a heavier volumetric weight
      const reweighed = chance(0.07);
      const billed = Math.ceil((reweighed ? declared + between(0.8, 4) : declared) * 2) / 2;
      const contract = price(zone, billed) ?? r2(between(40, 70));
      const freight = applyOutcome(contract, zone > 5 ? "ok" : outcome());
      const fuel = r2(freight * (m.fuel + 0.11)); // express fuel runs higher
      const remote = chance(0.04) ? 22.5 : 0;
      const duties = zone >= 3 && !["AT", "DK"].includes(dest) && chance(0.55) ? r2(between(8, 95)) : 0;
      const total = r2(freight + fuel + remote + duties);
      rows.push([inv, `${m.ym}-${m.last}`, awb, shipDate(m.ym, m.last), "EXPRESS WORLDWIDE", "ES", dest, zone, euKg(billed), euKg(declared), eu(freight), eu(fuel), eu(remote), eu(duties), eu(total), "EUR"]);
      sqlMeta.push(`('${awb}','${pick(MERCHANTS).replace(/'/g, "''")}','EXPRESS WORLDWIDE')`);
      void mi;
    }
    write(`dhl/dhl-invoice-${m.ym}.csv`, csv(rows, ";"));
  });
}

// ============================================================================
// SEUR — destination × weight-band card, Spanish charge-line invoice
// ============================================================================
function seur() {
  const bands = [1, 3, 5, 10, 20];
  const bandHdr = ["0-1 kg", "1-3 kg", "3-5 kg", "5-10 kg", "10-20 kg"];
  const table: Record<string, number[]> = {
    "España": [3.85, 4.35, 5.1, 6.9, 9.8],
    "Portugal": [5.6, 6.3, 7.4, 9.6, 13.9],
    "Francia": [8.9, 10.2, 12.4, 15.9, 22.5],
    "Andorra": [9.5, 10.9, 12.9, 16.5, 23.9],
  };
  const iso: Record<string, string> = { "España": "ES", "Portugal": "PT", "Francia": "FR", "Andorra": "AD" };
  const rate: Array<Array<string | number>> = [["Destino", ...bandHdr]];
  for (const [d, p] of Object.entries(table)) rate.push([d, ...p.map(eu)]);
  write("seur/seur-tarifa-2026.csv", csv(rate, ";"));

  const dests: Array<[string, number]> = [["España", 70], ["Portugal", 14], ["Francia", 8], ["Andorra", 3], ["Italia", 5]]; // Italia: sin tarifa
  let seq = 0;
  MONTHS.forEach((m) => {
    const inv = `SEUR-${m.ym.slice(2).replace("-", "")}${m.last}`;
    const rows: Array<Array<string | number>> = [["Nº Factura", "Fecha Factura", "Nº Expedición", "Servicio", "País Origen", "País Destino", "Peso Declarado", "Peso Facturado", "Concepto", "Importe", "Moneda", "Referencia Cliente"]];
    const n = int(230, 280);
    for (let i = 0; i < n; i++) {
      const exp = `0${String(83100000000 + seq++)}`;
      const dest = pick(dests);
      const declared = declaredKg();
      const reweighed = chance(0.05);
      const billed = reweighed ? r2(declared + between(0.5, 2.5)) : Math.min(declared, 19.5);
      const p = table[dest];
      const contract = p ? (bandPrice(bands, p, billed) ?? 26) : r2(between(11, 18));
      const porte = applyOutcome(contract, p ? outcome() : "ok");
      const ref = pick(MERCHANTS);
      const common = [inv, `${m.ym}-${m.last}`.split("-").reverse().join("/"), exp, dest === "España" ? "SEUR 24" : "Classic", "España", dest, euKg(declared), euKg(billed)];
      const line = (c: string, a: number) => rows.push([...common, c, eu(a), "EUR", ref]);
      line("Porte", porte);
      line("Recargo combustible", r2(porte * (m.fuel - 0.02)));
      if (chance(0.06)) line("Recargo entrega sábado", 4.5);
      if (chance(0.02)) line("Recargo zona remota", 5.95);
      if (chance(0.008)) line("Abono incidencia", -porte);
    }
    write(`seur/seur-factura-${m.ym}.csv`, csv(rows, ";"));
  });
  void iso;
}

// ============================================================================
console.log(`Writing demo data to ${OUT}`);
const sqlRates: string[] = [];
const sqlMeta: string[] = [];
gls(sqlRates);
dhl(sqlMeta);
seur();

// Optional Postgres for the "connect a database" part of the demo: DHL's export
// has no merchant column, so the DB supplies it; GLS rates can be imported by SQL.
write(
  "demo-db.sql",
  `-- Demo company database for CIA. Load with:  psql "$DATABASE_URL" -f examples/demo/demo-db.sql
DROP SCHEMA IF EXISTS demo CASCADE;
CREATE SCHEMA demo;

-- Who each DHL shipment belongs to (the invoice itself doesn't say).
CREATE TABLE demo.shipments (tracking_number text PRIMARY KEY, merchant_name text NOT NULL, service text);
INSERT INTO demo.shipments VALUES
${sqlMeta.join(",\n")};

-- GLS contract, for "From database" rate-card import.
CREATE TABLE demo.carrier_rates (carrier text, origin text, destination text, service text, max_kg numeric, price_eur numeric);
INSERT INTO demo.carrier_rates VALUES
${sqlRates.join(",\n")};
`,
);
console.log("Done.");
