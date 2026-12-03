// CLI: audit a UPS invoice against the rate card and print overcharges.
//
//   bun run audit <invoice.xlsx|csv> [--rates rates.csv] [--process-info pi.csv]
//
// Without --rates / --process-info the pipeline still runs end-to-end; trackings
// just resolve to NO_CONTRACT_RATE / MISSING_FIELDS — proving the machine works
// on real data before the live DB lands (M5).

import { parseInvoice } from "./ingest/source.js";
import { buildRateCard } from "./rates.js";
import { reconcileInvoice, summarize } from "./reconcile.js";
import { centsToEuroString } from "./normalize.js";
import { loadRateCard, loadMerchantMap } from "./load.js";
import type { ShipmentMeta } from "./types.js";

function arg(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const invoicePath = process.argv[2];
  if (!invoicePath || invoicePath.startsWith("--")) {
    console.error("usage: audit <invoice.xlsx|csv> [--rates r.csv] [--process-info pi.csv]");
    process.exit(1);
  }

  const t0 = Date.now();
  const parsed = await parseInvoice(invoicePath);
  const parseMs = Date.now() - t0;

  const ratesPath = arg("--rates");
  const piPath = arg("--process-info");
  const rateCard = ratesPath ? loadRateCard(ratesPath) : buildRateCard([]);
  const meta = piPath ? loadMerchantMap(piPath) : new Map<string, ShipmentMeta>();

  const results = reconcileInvoice(parsed.charges, meta, rateCard);
  const s = summarize(results);
  const eur = (c: number) => `€${centsToEuroString(c)}`;

  console.log("─".repeat(64));
  console.log(`Invoice ${parsed.invoiceNumber ?? "?"}  (${parsed.invoiceDate ?? "?"})  [${parsed.sourceFormat}]`);
  console.log(`Parsed ${parsed.charges.length} charge lines, ${results.length} trackings in ${parseMs}ms`);
  console.log(`Rate-card lanes loaded: ${rateCard.laneCount} | process_info rows: ${meta.size}`);
  console.log("─".repeat(64));
  console.log("By classification:");
  for (const [k, v] of Object.entries(s.byClassification)) {
    if (v > 0) console.log(`  ${k.padEnd(18)} ${v}`);
  }
  console.log("─".repeat(64));
  console.log(`Total billed (priced):   ${eur(s.totalBilledCents)}`);
  console.log(`Total expected:          ${eur(s.totalExpectedCents)}`);
  console.log(`TOTAL OVERCHARGE:        ${eur(s.totalOverchargeCents)}`);

  const overs = results
    .filter((r) => r.classification === "OVERCHARGE")
    .sort((a, b) => (b.deltaCents ?? 0) - (a.deltaCents ?? 0))
    .slice(0, 15);
  if (overs.length) {
    console.log("─".repeat(64));
    console.log("Top overcharges:");
    for (const r of overs) {
      console.log(
        `  ${r.trackingNumber}  ${r.originIso2}->${r.destinationIso2} ${r.method ?? "?"} ${r.billedWeightKg ?? "?"}kg` +
          `  billed ${eur(r.billedNetCents)} vs ${eur(r.expectedCents ?? 0)}  Δ ${eur(r.deltaCents ?? 0)}  [${r.merchant ?? "?"}]`,
      );
    }
  }
  console.log("─".repeat(64));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
