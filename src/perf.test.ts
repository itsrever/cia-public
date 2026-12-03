import { describe, it, expect } from "vitest";
import { parseCsv, chargesFromRows } from "./ingest/csv.js";
import { buildRateCard } from "./rates.js";
import { reconcileInvoice, summarize } from "./reconcile.js";
import type { ShipmentMeta } from "./types.js";

// AC: a 100k-line invoice ingests + reconciles in well under 60s.
// We synthesize 100k FRT charge rows in the real billing-export CSV shape,
// parse them, and reconcile against a rate card. Assert a generous 30s bound
// (real runs are a couple seconds) so CI stays stable across machines.

const N = 100_000;

function makeCsv(n: number): string {
  const header =
    "Número de seguimiento,País del remitente,País del destinatario,Peso facturado," +
    "Unidad de medida de peso facturado,Código de clasificación de cargo,Cantidad neta," +
    "Nombre de la empresa del destinatario,Número de factura,Fecha de factura";
  const rows: string[] = [header];
  for (let i = 0; i < n; i++) {
    // every 5th tracking is overcharged (24.00 vs 21.20 expected)
    const net = i % 5 === 0 ? "24.00" : "21.20";
    const inv = i === 0 ? "990100" : "";
    const date = i === 0 ? "46083.0" : "";
    rows.push(`1Z${String(i).padStart(16, "0")},LU,ES,1.0,K,FRT,${net},ACME SL,${inv},${date}`);
  }
  return rows.join("\n");
}

describe("performance", () => {
  it(
    "ingests + reconciles 100k lines under 30s",
    () => {
      const card = buildRateCard([
        { origin: "LU", destination: "ES", carrier: "ups", method: "DROP_OFF_POINT", kg: 1, logistics_cost: 2120 },
      ]);
      const meta = new Map<string, ShipmentMeta>();
      for (let i = 0; i < N; i++) {
        meta.set(`1Z${String(i).padStart(16, "0")}`, { merchant: "acme", method: "DROP_OFF_POINT" });
      }

      const t0 = Date.now();
      const parsed = chargesFromRows(parseCsv(makeCsv(N)));
      const results = reconcileInvoice(parsed.charges, meta, card);
      const summary = summarize(results);
      const ms = Date.now() - t0;

      expect(parsed.charges).toHaveLength(N);
      expect(results).toHaveLength(N);
      expect(summary.byClassification.OVERCHARGE).toBe(N / 5);
      // 20,000 overcharged trackings x €2.80 = €56,000 => 5,600,000 cents
      expect(summary.totalOverchargeCents).toBe((N / 5) * 280);
      expect(ms).toBeLessThan(30_000);
      // eslint-disable-next-line no-console
      console.log(`[perf] 100k lines: parse+reconcile in ${ms}ms`);
    },
    60_000,
  );
});
