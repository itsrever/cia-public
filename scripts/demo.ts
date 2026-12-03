// One-command demo: loads the examples/demo dataset into its own data folder
// (data/demo, separate from your real data) and starts the app on it.
//
//   bun run demo            # seed on first run, then start on http://localhost:3000
//   bun run demo --reset    # wipe data/demo and seed again
//
// Seeds 3 carriers (GLS, DHL Express, SEUR) with their rate cards and 9 invoices
// (Aug–Oct 2026), plus the original UPS demo invoice on the built-in card.
// GLS also gets its agreed extra-charge rates; DHL and SEUR are left without
// them so the app asks for them (the "set the agreed rates" prompt).
// The company DB is never used in demo mode.

import { rmSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEMO_DIR = process.env.DEMO_DIR ?? join(ROOT, "data", "demo");
const EX = join(ROOT, "examples", "demo");

if (process.argv.includes("--reset") && existsSync(DEMO_DIR)) {
  rmSync(DEMO_DIR, { recursive: true, force: true });
  console.log(`[demo] wiped ${DEMO_DIR}`);
}

// Everything the server reads at boot/import time must be set before importing it.
Object.assign(process.env, {
  RATES_DB_HOST: "",
  RATES_DB_URL: "",
  INVOICES_DIR: join(DEMO_DIR, "invoices"),
  BREAKDOWNS_DIR: join(DEMO_DIR, "breakdowns"),
  CARRIERS_DIR: join(DEMO_DIR, "carriers"),
  CONNECTION_FILE: join(DEMO_DIR, "connection.json"),
  CHARGE_TYPES_FILE: join(DEMO_DIR, "charge-types.json"),
  REVENUE_JSON: join(DEMO_DIR, "revenue.json"),
  DEFAULT_CARRIER_NAME: "UPS (demo card)",
  OVERCHARGE_TOLERANCE_CENTS: process.env.OVERCHARGE_TOLERANCE_CENTS ?? "5",
});

const { boot, createApp } = await import("../src/server.js");
const { importRateCard } = await import("../src/generic/rateCardImport.js");
const { readRawRows } = await import("../src/generic/tabular.js");
const { parseAnyInvoice } = await import("../src/generic/parseAny.js");
const { importSurchargeSchedule } = await import("../src/generic/surcharges.js");

const deps = await boot();
const { store, carriers } = deps;

const CARRIERS = [
  { id: "gls", name: "GLS Spain", tol: 5, rates: "gls/gls-rate-card-2026.csv", invoices: "gls", extras: "gls/gls-extra-charges-2026.csv" },
  { id: "dhl-express", name: "DHL Express", tol: 10, rates: "dhl/dhl-express-rates-2026.csv", invoices: "dhl" },
  { id: "seur", name: "SEUR", tol: 5, rates: "seur/seur-tarifa-2026.csv", invoices: "seur" },
];

if (store.list().length === 0 && carriers!.list().length === 0) {
  if (!existsSync(join(EX, "gls"))) {
    console.error("[demo] examples/demo is missing — run: bun run demo:generate");
    process.exit(1);
  }
  console.log("[demo] seeding demo data…");
  for (const c of CARRIERS) {
    await carriers!.create({ id: c.id, name: c.name, currency: "EUR", toleranceCents: c.tol });
    const file = join(EX, c.rates);
    const { rows } = await readRawRows(readFileSync(file), file);
    const imp = importRateCard(rows);
    await carriers!.setRateCard(c.id, imp, c.rates.split("/")[1]!);
    console.log(`  ${c.name}: rate card ${imp.format}, ${imp.stats.rows} rates`);
    if ("extras" in c && c.extras) {
      const ef = join(EX, c.extras);
      const { rules } = importSurchargeSchedule((await readRawRows(readFileSync(ef), ef)).rows);
      await carriers!.setSurcharges(c.id, rules, "replace");
      console.log(`  ${c.name}: ${rules.length} agreed extra-charge rates`);
    }
    for (const f of readdirSync(join(EX, c.invoices)).filter((x) => /invoice|factura/.test(x)).sort()) {
      const { parsed } = await parseAnyInvoice(readFileSync(join(EX, c.invoices, f)), f);
      const inv = await store.add(parsed, { carrier: c.id, sourceName: f });
      const s = inv.summary;
      console.log(`    ${inv.id}: ${s.trackingCount} shipments, overcharge €${(s.totalOverchargeCents / 100).toFixed(2)}`);
    }
  }
  // The original UPS sample, audited against the built-in demo card.
  const ups = join(ROOT, "examples", "demo-invoice.csv");
  if (existsSync(ups)) {
    try {
      const { parsed } = await parseAnyInvoice(readFileSync(ups), "demo-invoice.csv");
      const inv = await store.add(parsed, { sourceName: "demo-invoice.csv" });
      console.log(`  UPS (demo card): ${inv.id}, ${inv.summary.trackingCount} shipments`);
    } catch (e) {
      console.log(`  UPS sample skipped: ${(e as Error).message}`);
    }
  }
} else {
  console.log(`[demo] using existing demo data in ${DEMO_DIR} (run with --reset to start over)`);
}

const port = Number(process.env.PORT ?? 3000);
createApp(deps).listen(port, () => {
  console.log(`\n[demo] CIA running on http://localhost:${port}/#/setup`);
  console.log(`[demo] try: Setup → carrier scorecard → click a carrier → Metrics`);
});
