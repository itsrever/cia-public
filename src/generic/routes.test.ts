// End-to-end HTTP test of the generic workflow: create a carrier, upload its
// rate card, preview + upload an invoice for it, and read back the metrics.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createApp, type AppDeps } from "../server.js";
import { InvoiceStore } from "../store.js";
import { buildRateCard } from "../rates.js";
import { RevenueStore } from "../revenue.js";
import { CarrierRegistry } from "./carriers.js";
import { DbConnection } from "./connection.js";

const RATES = "Destination,0-1 kg,1-2 kg,2-5 kg\nFrance,5.00,6.00,8.00\nGermany,5.50,6.50,9.00\n";

const INVOICE = [
  "Invoice Number,Invoice Date,Tracking Number,Service,Origin Country,Destination Country,Declared Weight,Billed Weight,Charge Description,Net Amount,Currency",
  "GLS-1001,2026-10-31,G001,Business Parcel,ES,FR,0.8,0.8,Freight,5.00,EUR",
  "GLS-1001,2026-10-31,G001,Business Parcel,ES,FR,0.8,0.8,Fuel surcharge,0.60,EUR",
  "GLS-1001,2026-10-31,G002,Business Parcel,ES,FR,1.0,1.8,Freight,7.50,EUR", // reweighed + overcharged by 1.50
  "GLS-1001,2026-10-31,G002,Business Parcel,ES,FR,1.0,1.8,Fuel surcharge,0.90,EUR",
  "GLS-1001,2026-10-31,G003,Business Parcel,ES,DE,3,3,Freight,9.00,EUR",
  "GLS-1001,2026-10-31,G003,Business Parcel,ES,DE,3,3,Remote area surcharge,4.00,EUR",
  "GLS-1001,2026-10-31,G004,Business Parcel,ES,IT,1,1,Freight,6.00,EUR", // no contract lane
].join("\n");

let server: Server;
let base: string;

async function send(path: string, init?: RequestInit) {
  const r = await fetch(`${base}${path}`, init);
  const text = await r.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* csv */
  }
  return { status: r.status, body };
}

function form(fields: Record<string, string>, file?: [string, string]) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  if (file) fd.append("file", new Blob([file[1]]), file[0]);
  return fd;
}

beforeAll(async () => {
  const rateCard = buildRateCard([]);
  const deps: AppDeps = {
    store: new InvoiceStore(rateCard, () => new Map()),
    rateCard,
    tier1RateCard: rateCard,
    revenue: new RevenueStore(new Map()),
    revenueSource: "test",
    mode: "test",
    carriers: new CarrierRegistry(),
    connection: new DbConnection(),
    defaultCarrierName: "Default",
  };
  server = createApp(deps).listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => server.close());

describe("generic carrier workflow", () => {
  it("creates a carrier and imports its rate card (preview, then save)", async () => {
    const c = await send("/api/carriers", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "GLS Spain", toleranceCents: 1 }) });
    expect(c.status).toBe(201);
    expect(c.body.id).toBe("gls-spain");

    const prev = await send("/api/carriers/gls-spain/rate-card/preview", { method: "POST", body: form({}, ["gls.csv", RATES]) });
    expect(prev.status).toBe(200);
    expect(prev.body.format).toBe("transposed");
    expect(prev.body.stats.rows).toBe(6);

    const saved = await send("/api/carriers/gls-spain/rate-card", { method: "POST", body: form({}, ["gls.csv", RATES]) });
    expect(saved.status).toBe(200);
    expect(saved.body.rateCard.stats.lanes).toBe(2);

    const quote = await send("/api/carriers/gls-spain/quote?destination=FR&kg=1.5");
    expect(quote.body).toMatchObject({ cents: 600, found: true });
  });

  it("previews an invoice's detected mapping without storing it", async () => {
    const p = await send("/api/invoices/preview", { method: "POST", body: form({}, ["gls-oct.csv", INVOICE]) });
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({ parser: "generic", layout: "lines", invoiceNumber: "GLS-1001", shipments: 4, chargeLines: 7 });
    expect(p.body.mapping).toMatchObject({ tracking: "Tracking Number", billedWeight: "Billed Weight", amount: "Net Amount" });
    expect((await send("/api/invoices")).body).toHaveLength(0);
  });

  it("rejects an unknown carrier", async () => {
    const r = await send("/api/invoices/upload", { method: "POST", body: form({ carrier: "nope" }, ["x.csv", INVOICE]) });
    expect(r.status).toBe(400);
  });

  it("uploads the invoice against the carrier's card and returns the metrics", async () => {
    const up = await send("/api/invoices/upload", { method: "POST", body: form({ carrier: "gls-spain" }, ["gls-oct.csv", INVOICE]) });
    expect(up.status).toBe(200);
    expect(up.body).toMatchObject({ id: "GLS-1001", carrier: "gls-spain", parser: "generic" });
    expect(up.body.byClassification).toMatchObject({ MATCH: 2, OVERCHARGE: 1, NO_CONTRACT_RATE: 1 });
    expect(up.body.totalOverchargeCents).toBe(150);
    // UPS-only "no tier discount" signal must not fire when the invoice has no discount data
    expect(up.body.noDiscount).toBe(0);

    const m = (await send("/api/invoices/GLS-1001/metrics")).body;
    expect(m.carrierName).toBe("GLS Spain");
    expect(m.overview).toMatchObject({ shipments: 4, chargeLines: 7, totalSpendCents: 3300, avgCostPerShipmentCents: 825, destinations: 3 });
    expect(m.audit).toMatchObject({ pricedShipments: 3, coveragePct: 75, accuracyPct: 66.7, overchargeCents: 150, recoverable: "1.50" });
    expect(m.charges.byCategory.find((c: any) => c.category === "fuel").amountCents).toBe(150);
    expect(m.charges.byCategory.find((c: any) => c.category === "surcharges").amountCents).toBe(400);
    expect(m.weight).toMatchObject({ reweighedShipments: 1, extraKg: 0.8, reweighImpactCents: 100 });
    expect(m.exceptions.uncoveredLanes[0]).toMatchObject({ lane: "ES->IT · BUSINESS PARCEL", shipments: 1 });
    expect(m.exceptions.topOvercharges[0]).toMatchObject({ tracking: "G002", deltaCents: 150 });
    expect(m.score.value).toBeLessThan(100);

    const csv = await send("/api/invoices/GLS-1001/dispute.csv");
    expect(csv.body).toContain("G002");

    const sc = (await send("/api/metrics/carriers")).body;
    expect(sc[0]).toMatchObject({ carrier: "gls-spain", name: "GLS Spain", invoices: 1, overchargeCents: 150 });

    // carrier rollup works through the existing per-invoice endpoints too
    expect((await send("/api/invoices/carrier:gls-spain/summary")).status).toBe(200);
  });

  it("re-audits after a rate-card change", async () => {
    await send("/api/carriers/gls-spain/rate-card", { method: "POST", body: form({}, ["gls.csv", RATES.replace("6.00", "7.50")]) });
    const r = await send("/api/invoices/GLS-1001/reaudit", { method: "POST" });
    expect(r.body.totalOverchargeCents).toBe(0);
  });

  it("reports a disconnected database clearly", async () => {
    const s = (await send("/api/setup")).body;
    expect(s.connection.configured).toBe(false);
    expect(s.steps).toMatchObject({ carrier: true, invoice: true });
    const t = await send("/api/connection/tables");
    expect(t.status).toBe(400);
    expect(t.body.error).toMatch(/No database connected/);
  });
});

describe("extra charges + Ask CIA", () => {
  let savedKey: string | undefined;
  beforeAll(() => {
    savedKey = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY; // exercise the built-in answer path
    delete process.env.ANTHROPIC_AUTH_TOKEN;
  });
  afterAll(() => {
    if (savedKey !== undefined) process.env.ANTHROPIC_API_KEY = savedKey;
  });
  const json = (body: unknown) => ({ method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("discovers the carrier's extra charges and suggests how each is charged", async () => {
    const d = (await send("/api/carriers/gls-spain/surcharges")).body;
    const fuel = d.discovered.find((x: any) => x.key === "fuel surcharge");
    expect(fuel.suggestion).toMatchObject({ basis: "percent_of_freight", value: 12 });
    expect(d.discovered.find((x: any) => x.key === "remote area surcharge")).toMatchObject({ lines: 1, total: "4.00", agreed: false });
    expect(d.pendingCount).toBe(2);
  });

  it("asks for the missing rates on the metrics page, then audits against them", async () => {
    let m = (await send("/api/invoices/GLS-1001/metrics")).body;
    expect(m.surcharges.pending.map((p: any) => p.key).sort()).toEqual(["fuel surcharge", "remote area surcharge"]);
    expect(m.score.drivers.join(" ")).toMatch(/no agreed rate/);

    const saved = await send("/api/carriers/gls-spain/surcharges", json({ rules: [
      { label: "Fuel surcharge", basis: "percent_of_freight", value: 10 },
      { label: "Remote area surcharge", basis: "fixed", value: 350 },
    ] }));
    expect(saved.body.rules).toHaveLength(2);

    m = (await send("/api/invoices/GLS-1001/metrics")).body;
    // fuel: 0.60 vs 0.50 and 0.90 vs 0.75 -> 0.25 over; remote 4.00 vs 3.50 -> 0.50 over
    expect(m.surcharges).toMatchObject({ auditedLines: 3, overchargeCents: 75, pending: [] });
    expect(m.audit.recoverableCents).toBe(75); // transport now matches after the earlier re-audit test
    const csv = (await send("/api/invoices/GLS-1001/dispute.csv")).body as string;
    expect(csv).toContain("Remote area surcharge");
  });

  it("imports an extra-charge price list", async () => {
    const fd = new FormData();
    fd.append("file", new Blob(["Charge;Rate\nFuel surcharge;12%\nSaturday delivery;not allowed\n"]), "gls-surcharges.csv");
    const r = await send("/api/carriers/gls-spain/surcharges/import", { method: "POST", body: fd });
    expect(r.body.imported).toBe(2);
    expect(r.body.rules.find((x: any) => x.key === "fuel surcharge")).toMatchObject({ basis: "percent_of_freight", value: 12 });
  });

  it("answers questions in the chat without an API key", async () => {
    expect((await send("/api/ai/status")).body).toEqual({ configured: false, model: null });
    const r = await send("/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scope: "GLS-1001", messages: [{ role: "user", content: "How much can I recover?" }] }) });
    expect(r.body.source).toBe("built-in");
    expect(r.body.answer).toMatch(/Recoverable/);
    const all = await send("/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "compare carriers" }] }) });
    expect(all.body.answer).toMatch(/GLS Spain/);
  });
});
