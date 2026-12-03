// HTTP-level tests for the API: createApp() with injected deps (no env, no DB,
// no disk persistence), a real listener on an ephemeral port, and multipart
// uploads through the real ingest path. Pins every endpoint's numbers + shapes
// so refactors of server.ts / store.ts have a safety net.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createApp, type AppDeps } from "./server.js";
import { InvoiceStore } from "./store.js";
import { buildRateCard } from "./rates.js";
import { RevenueStore, type RevenueEntry } from "./revenue.js";
import type { ShipmentMeta } from "./types.js";

// --- fixtures ---------------------------------------------------------------
// Lane LU->ES DROP_OFF_POINT 1kg = €21.20. One tracking per classification.

const rateCard = buildRateCard([
  { origin: "LU", destination: "ES", carrier: "ups", method: "DROP_OFF_POINT", kg: 1, logistics_cost: 2120 },
  { origin: "ES", destination: "FR", carrier: "ups", method: "HOME_PICKUP", kg: 2, logistics_cost: 1000 },
]);

// UPS's standard published TIER1 card -- benchmark reference, distinct numbers from rateCard.
const tier1RateCard = buildRateCard([
  { origin: "LU", destination: "ES", carrier: "ups", method: "DROP_OFF_POINT", kg: 1, logistics_cost: 4500 },
]);

const meta = new Map<string, ShipmentMeta>([
  ["TOVER1234", { merchant: "acme", method: "DROP_OFF_POINT", processId: "retp_1" }],
  ["TMATCH567", { merchant: "acme", method: "DROP_OFF_POINT" }],
  ["TUNDER890", { merchant: "beta", method: "DROP_OFF_POINT" }],
  ["TNORATE11", { merchant: "beta", method: "DROP_OFF_POINT" }],
  // TMISS0001 intentionally absent -> MISSING_FIELDS
]);

const revenueEntry = (t: string, labelCents: number): [string, RevenueEntry] => [
  t,
  { trackingNumber: t, labelCents, adjustmentCents: 0, country: "ES", method: "DROP_OFF_POINT",
    sources: [{ merchant: "acme", period: "M 2024-10", customer: "c1", labelCents, adjustmentCents: 0 }] },
];
const revenue = new RevenueStore(new Map([revenueEntry("TOVER1234", 2900), revenueEntry("TMATCH567", 1900)]));

const HEADER =
  "Número de seguimiento,País del remitente,País del destinatario,Peso facturado," +
  "Unidad de medida de peso facturado,Código de clasificación de cargo,Descripción de cargo," +
  "Cantidad neta,Cantidad de incentivo,Nombre de la empresa del destinatario,Número de factura,Fecha de factura";

// Invoice 990100 (2024-10-15): OVERCHARGE / MATCH (with tier discount) / UNDERCHARGE /
// NO_CONTRACT_RATE (DE->ES) / MISSING_FIELDS (no process_info), plus one fuel line.
const CSV_A = [
  HEADER,
  "TOVER1234,LU,ES,1.0,K,FRT,Transporte,24.00,,ACME SL,990100,2024-10-15",
  "TOVER1234,LU,ES,1.0,K,FSC,Cargo Combustible,3.00,,ACME SL,,",
  "TMATCH567,LU,ES,1.0,K,FRT,Transporte,21.20,1.00,ACME SL,,",
  "TUNDER890,LU,ES,1.0,K,FRT,Transporte,19.00,,BETA SL,,",
  "TNORATE11,DE,ES,1.0,K,FRT,Transporte,10.00,,BETA SL,,",
  "TMISS0001,LU,ES,1.0,K,FRT,Transporte,5.00,,GAMMA SL,,",
].join("\n");

// Invoice 990200, same month: the same tracking billed again (overcharged by €7.80).
const CSV_B = [HEADER, "TOVER1234,LU,ES,1.0,K,FRT,Transporte,29.00,,ACME SL,990200,2024-10-20"].join("\n");

// --- server -----------------------------------------------------------------

let server: Server;
let base: string;
let savedKey: string | undefined;

// body is `any` on purpose: these tests assert response shapes dynamically.
/* eslint-disable @typescript-eslint/no-explicit-any */
async function get(path: string): Promise<{ status: number; headers: Headers; body: any }> {
  const r = await fetch(`${base}${path}`);
  return { status: r.status, headers: r.headers, body: await (r.headers.get("content-type")?.includes("json") ? r.json() : r.text()) };
}
async function upload(name: string, content: string): Promise<{ status: number; body: any }> {
  const fd = new FormData();
  fd.append("file", new File([content], name, { type: "text/csv" }));
  const r = await fetch(`${base}/api/invoices/upload`, { method: "POST", body: fd });
  return { status: r.status, body: (await r.json()) as any };
}

beforeAll(async () => {
  process.env.BACKOFFICE_BASE = "https://backoffice.example.com/process?pid=";
  savedKey = process.env.ANTHROPIC_API_KEY; // /ask must take the heuristic path
  delete process.env.ANTHROPIC_API_KEY;
  let seq = 0;
  const deps: AppDeps = {
    rateCard,
    tier1RateCard,
    revenue,
    revenueSource: "test",
    mode: "test",
    store: new InvoiceStore(rateCard, () => meta, () => `2024-10-2${++seq}T00:00:00Z`),
  };
  server = createApp(deps).listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  expect((await upload("invoice-a.csv", CSV_A)).status).toBe(200);
  expect((await upload("invoice-b.csv", CSV_B)).status).toBe(200);
});

afterAll(async () => {
  if (savedKey !== undefined) process.env.ANTHROPIC_API_KEY = savedKey;
  await new Promise((r) => server.close(r));
});

// --- tests -------------------------------------------------------------------

describe("health + upload", () => {
  it("reports mode and loaded data", async () => {
    const { status, body } = await get("/api/health");
    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: true, mode: "test", rateLanes: 2, revenueTrackings: 2, revenueSource: "test" });
  });

  it("serves the dashboard", async () => {
    const { status, body } = await get("/");
    expect(status).toBe(200);
    expect(String(body)).toContain("Invoice Audit");
  });

  it("upload returns the summary view; re-upload of the same invoice number is a 409", async () => {
    const dup = await upload("again.csv", CSV_A);
    expect(dup.status).toBe(409);
    expect(dup.body.error).toMatch(/990100/);
  });

  it("rejects a missing file and an unsupported format with 400", async () => {
    const noFile = await fetch(`${base}/api/invoices/upload`, { method: "POST", body: new FormData() });
    expect(noFile.status).toBe(400);
    expect((await upload("notes.txt", "hello")).status).toBe(400);
  });

  it("lists invoices newest first, without heavy fields", async () => {
    const { body } = await get("/api/invoices");
    expect(body.map((i: { id: string }) => i.id)).toEqual(["990200", "990100"]);
    expect(body[0].results).toBeUndefined();
    expect(body[0].charges).toBeUndefined();
  });
});

describe("summary + groups", () => {
  it("summary numbers cross-foot (priced = OVER+MATCH+UNDER)", async () => {
    const { body: s } = await get("/api/invoices/990100/summary");
    expect(s.byClassification).toEqual({ OVERCHARGE: 1, MATCH: 1, UNDERCHARGE: 1, NO_CONTRACT_RATE: 1, CUSTOMS: 0, MISSING_FIELDS: 1 });
    expect(s.trackingCount).toBe(5);
    expect(s.totalBilled).toBe("64.20"); // 24.00 + 21.20 + 19.00
    expect(s.totalExpected).toBe("63.60"); // 3 × 21.20
    expect(s.totalOvercharge).toBe("2.80");
    expect(s.totalOverchargeCents).toBe(280);
    expect(s.noDiscount).toBe(4); // every FRT tracking except TMATCH567 (€1.00 incentive)
    expect(s.chargeSplit.ratesCents).toBe(7920); // sum of all 5 FRT lines
    expect(s.chargeSplit.fuelCents).toBe(300); // TOVER1234's one FSC line
    expect(s.chargeSplit.aduanasCents).toBe(0);
    // TOVER1234 is the only OVERCHARGE tracking, and it's billed with €0 tier discount.
    expect(s.overchargeSplit).toEqual({
      noDiscount: { amount: "2.80", cents: 280, count: 1 },
      other: { amount: "0.00", cents: 0, count: 0 },
    });
    // None of this fixture's tracking numbers are real "1Z..." UPS format, so no
    // account is derivable -- account compliance can't flag a false positive.
    expect(s.accountMismatch).toBe(0);
    expect(s.accountSplit).toEqual({
      mismatch: { amount: "0.00", cents: 0, count: 0 },
      other: { amount: "2.80", cents: 280, count: 1 },
    });
  });

  it("unknown invoice is a 404", async () => {
    expect((await get("/api/invoices/nope/summary")).status).toBe(404);
  });

  it("by-merchant groups cross-foot with the summary total", async () => {
    const { body: groups } = await get("/api/invoices/990100/by-merchant");
    const acme = groups.find((g: { key: string }) => g.key === "acme");
    // TOVER1234 billed with €0 discount, TMATCH567 got its €1.00 tier discount applied.
    // totalCharges = every charge line, not just transport: TOVER1234 24.00 FRT + 3.00 FSC = 27.00, TMATCH567 21.20 FRT -> 48.20.
    expect(acme).toMatchObject({ trackings: 2, overcharged: 1, overcharge: "2.80", overchargeCents: 280, noDiscount: 1, totalCharges: "48.20", services: [] }); // CSV-sourced -- no service level parsed
    const total = groups.reduce((s: number, g: { overcharge: string }) => s + parseFloat(g.overcharge), 0);
    expect(total).toBeCloseTo(2.8);
  });

  it("by-route groups by origin->destination", async () => {
    const { body: groups } = await get("/api/invoices/990100/by-route");
    const ades = groups.find((g: { key: string }) => g.key === "LU->ES");
    // TOVER1234, TUNDER890, TMISS0001 all €0 discount; only TMATCH567 got one.
    expect(ades).toMatchObject({ trackings: 4, overcharged: 1, overcharge: "2.80", noDiscount: 3, services: [] });
  });

  it("by-merchant/by-route accept the same filters as /trackings (for the breakdown-chart click-through)", async () => {
    // Only TOVER1234 (acme) is OVERCHARGE -- beta has no OVERCHARGE tracking at all, so it drops out entirely.
    const { body: byMer } = await get("/api/invoices/990100/by-merchant?classification=OVERCHARGE");
    expect(byMer).toHaveLength(1);
    expect(byMer[0]).toMatchObject({ key: "acme", trackings: 1 });

    // Only TOVER1234 carries a fuel (FSC) line.
    const { body: byRoute } = await get("/api/invoices/990100/by-route?chargeCategory=fuel");
    expect(byRoute).toHaveLength(1);
    expect(byRoute[0]).toMatchObject({ key: "LU->ES", trackings: 1 });

    // noDiscount=0 excludes TOVER1234 (no-discount) but keeps TMATCH567 (got its discount).
    const { body: byMerExcl } = await get("/api/invoices/990100/by-merchant?noDiscount=0");
    expect(byMerExcl).toHaveLength(1);
    expect(byMerExcl[0]).toMatchObject({ key: "acme", trackings: 1 });
  });

  it("month:YYYY-MM aggregates every invoice in the month", async () => {
    const { body: s } = await get("/api/invoices/month:2024-10/summary");
    expect(s.invoiceNumber).toBe("October 2024");
    expect(s.trackingCount).toBe(6); // 5 from 990100 + TOVER1234 again in 990200
    expect(s.totalOvercharge).toBe("10.60"); // 2.80 + 7.80
  });

  it("year:YYYY aggregates every invoice in the year (both fixtures are 2024)", async () => {
    const { body: s } = await get("/api/invoices/year:2024/summary");
    expect(s.invoiceNumber).toBe("2024");
    expect(s.trackingCount).toBe(6);
    expect(s.totalOvercharge).toBe("10.60");
  });

  it("unknown year is a 404", async () => {
    expect((await get("/api/invoices/year:1999/summary")).status).toBe(404);
  });
});

describe("trackings + detail", () => {
  it("filters by classification and sorts by delta desc; returns {total, rows}", async () => {
    const { body } = await get("/api/invoices/990100/trackings?classification=OVERCHARGE");
    expect(body.total).toBe(1);
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0]).toMatchObject({
      tracking: "TOVER1234", merchant: "acme", route: "LU->ES", method: "DROP_OFF_POINT",
      billed: "24.00", expected: "21.20", delta: "2.80", classification: "OVERCHARGE",
      charged: "29.00", margin: "5.00", marginPct: 17,
      service: null, // CSV-sourced fixture -- no service-level column exists on that path
    });
    const { body: all } = await get("/api/invoices/990100/trackings");
    expect(all.rows.map((r: { tracking: string }) => r.tracking).slice(0, 3)).toEqual(["TOVER1234", "TMATCH567", "TUNDER890"]);
  });

  it("caps rows at ?limit= while reporting the true total (delta-desc, so worst survive)", async () => {
    const { body } = await get("/api/invoices/990100/trackings?limit=2");
    expect(body.total).toBe(5); // all five trackings match
    expect(body.rows).toHaveLength(2); // but only the top 2 by delta are returned
    expect(body.rows.map((r: { tracking: string }) => r.tracking)).toEqual(["TOVER1234", "TMATCH567"]);
  });

  it("filters by merchant, route and noDiscount", async () => {
    expect((await get("/api/invoices/990100/trackings?merchant=acme")).body.total).toBe(2);
    expect((await get("/api/invoices/990100/trackings?route=LU-%3EES")).body.total).toBe(4);
    expect((await get("/api/invoices/990100/trackings?noDiscount=1")).body.total).toBe(4);
  });

  it("noDiscount=0 explicitly excludes no-discount trackings (Overcharge breakdown's 'other' slice)", async () => {
    // Only TMATCH567 got its tier discount applied; the other 4 were billed at €0 discount.
    expect((await get("/api/invoices/990100/trackings?noDiscount=0")).body.total).toBe(1);
    expect((await get("/api/invoices/990100/trackings?noDiscount=0")).body.rows[0].tracking).toBe("TMATCH567");
    // The invoice's one OVERCHARGE tracking (TOVER1234) is itself no-discount, so combined with
    // classification=OVERCHARGE there's nothing left in the "other overcharge" slice.
    expect((await get("/api/invoices/990100/trackings?classification=OVERCHARGE&noDiscount=0")).body.total).toBe(0);
  });

  it("accountMismatch filters gracefully when no tracking has a derivable UPS account", async () => {
    // None of this fixture's tracking numbers are real "1Z..." format, so isAccountMismatch
    // is false for all of them (not a false positive) -- see reconcile.test.ts for the
    // account-derivation logic itself, tested directly against real "1Z..." numbers.
    expect((await get("/api/invoices/990100/trackings?accountMismatch=1")).body.total).toBe(0);
    expect((await get("/api/invoices/990100/trackings?accountMismatch=0")).body.total).toBe(5);
  });

  it("filters by chargeCategory (Cost breakdown chart's click-through)", async () => {
    expect((await get("/api/invoices/990100/trackings?chargeCategory=rates")).body.total).toBe(5); // every tracking has an FRT line
    const { body: fuel } = await get("/api/invoices/990100/trackings?chargeCategory=fuel");
    expect(fuel.total).toBe(1);
    expect(fuel.rows[0].tracking).toBe("TOVER1234"); // the only tracking with a Cargo Combustible (FSC) line
    expect((await get("/api/invoices/990100/trackings?chargeCategory=label")).body.total).toBe(0);
  });

  it("filters by method and kg (ceiling-bucketed, matching the rate-lookup click-through)", async () => {
    // TMISS0001 has no process_info entry -> meta.method is null, so it's excluded here (unlike the route filter, which doesn't depend on meta).
    expect((await get("/api/invoices/990100/trackings?method=DROP_OFF_POINT")).body.total).toBe(4);
    expect((await get("/api/invoices/990100/trackings?method=HOME_PICK_UP")).body.total).toBe(0);
    expect((await get("/api/invoices/990100/trackings?kg=1")).body.total).toBe(5); // all billed at 1.0kg
    expect((await get("/api/invoices/990100/trackings?kg=2")).body.total).toBe(0);
  });

  it("tracking detail: all charge lines + audit + unit economics + backoffice link", async () => {
    const { body: d } = await get("/api/invoices/990100/tracking/TOVER1234");
    expect(d).toMatchObject({
      tracking: "TOVER1234", merchant: "acme", processId: "retp_1", route: "LU->ES",
      billedKg: 1, reweighed: false, classification: "OVERCHARGE",
      transportBilled: "24.00", transportExpected: "21.20", transportDelta: "2.80",
      totalBilled: "27.00", // FRT 24.00 + FSC 3.00
      charged: "29.00", chargedLabel: "29.00", margin: "5.00", marginVsExpected: "7.80",
      service: null, // CSV-sourced fixture -- no service-level column exists on that path
    });
    expect(d.backofficeUrl).toContain("retp_1");
    expect(d.lines).toHaveLength(2);
    expect(d.lines.filter((l: { audited: boolean }) => l.audited)).toHaveLength(1);
  });

  it("unknown tracking is a 404", async () => {
    expect((await get("/api/invoices/990100/tracking/NOPE99999")).status).toBe(404);
  });
});

describe("global trackings (/api/trackings)", () => {
  it("scans every invoice, filtered by route/method/kg", async () => {
    // LU->ES, method=DROP_OFF_POINT, kg=1: TOVER1234 (990100+990200), TMATCH567, TUNDER890 -- 4.
    // TMISS0001 has no process_info entry -> meta.method is null, so the method filter excludes it.
    const { body } = await get("/api/trackings?route=LU-%3EES&method=DROP_OFF_POINT&kg=1");
    expect(body.total).toBe(4);
    expect(body.rows.map((r: { tracking: string }) => r.tracking)).toEqual(
      expect.arrayContaining(["TOVER1234", "TMATCH567", "TUNDER890"]),
    );
  });

  it("route filter excludes other routes", async () => {
    const { body } = await get("/api/trackings?route=DE-%3EES");
    expect(body.total).toBe(1);
    expect(body.rows[0].tracking).toBe("TNORATE11");
  });

  it("no filters returns every occurrence across every invoice (TOVER1234's re-bill counted separately)", async () => {
    const { body } = await get("/api/trackings");
    expect(body.total).toBe(6); // 5 in CSV_A + TOVER1234's re-bill in CSV_B
  });

  it("filters by chargeCategory across every invoice", async () => {
    // TOVER1234's fuel line only exists on invoice 990100, but the tracking-number match
    // isn't invoice-scoped, so both of its occurrences (990100 + its 990200 re-bill) match.
    const { body } = await get("/api/trackings?chargeCategory=fuel");
    expect(body.total).toBe(2);
    expect(body.rows.every((r: { tracking: string }) => r.tracking === "TOVER1234")).toBe(true);
  });
});

describe("search", () => {
  it("finds a tracking across all invoices, newest first, with revenue provenance", async () => {
    const { body: d } = await get("/api/search?tracking=TOVER");
    expect(d.trackingCount).toBe(1);
    expect(d.appearanceCount).toBe(2);
    expect(d.appearances.map((a: { invoiceId: string }) => a.invoiceId)).toEqual(["990200", "990100"]);
    expect(d.trackings[0]).toMatchObject({ tracking: "TOVER1234", invoiceCount: 2, charged: "29.00" });
    expect(d.trackings[0].revenueSources).toHaveLength(1);
  });

  it("rejects queries under 4 characters", async () => {
    expect((await get("/api/search?tracking=TOV")).status).toBe(400);
  });
});

describe("insights, ask, unit economics, exports", () => {
  it("insights derive from the audit", async () => {
    const { body: d } = await get("/api/invoices/990100/insights");
    expect(d).toMatchObject({ totalOvercharge: "2.80", overchargeCount: 1, noDiscount: 4, reweigh: 0 });
    expect(d.findings.length).toBeGreaterThan(0);
    expect(d.topMerchants[0]).toMatchObject({ key: "acme", overcharge: "2.80" });
  });

  it("ask falls back to the heuristic answer without an API key", async () => {
    const r = await fetch(`${base}/api/invoices/990100/ask`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "how much is the total overcharge?" }),
    });
    const d = (await r.json()) as { mode: string; answer: string };
    expect(d.mode).toBe("heuristic");
    expect(d.answer).toContain("2.80");
    const empty = await fetch(`${base}/api/invoices/990100/ask`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question: "" }),
    });
    expect(empty.status).toBe(400);
  });

  it("unit economics: margin math over covered trackings, loss-makers first", async () => {
    const { body: d } = await get("/api/invoices/990100/unit-economics");
    // totalCharges = every charge line (not just FRT): TOVER1234 24.00 FRT + 3.00 FSC = 27.00, TMATCH567 21.20 FRT -> 48.20.
    expect(d).toMatchObject({
      trackingCount: 5, covered: 2, uncovered: 3, belowCost: 1, // TMATCH567 charged 19.00 < cost 21.20
      totalRevenue: "48.00", totalCost: "45.20", totalCharges: "48.20", totalMargin: "2.80", marginPct: 6,
      marginLostToOvercharge: "2.80",
    });
    expect(d.byMerchant).toHaveLength(1); // only acme has covered trackings
    expect(d.byMerchant[0]).toMatchObject({ key: "acme", covered: 2, below: 1, margin: "2.80", totalCharges: "48.20" });
    // Both covered trackings (TOVER1234, TMATCH567) happen to share the same route.
    expect(d.byRoute).toHaveLength(1); // TNORATE11 (DE->ES) has no revenue match -> not covered -> excluded
    expect(d.byRoute[0]).toMatchObject({ key: "LU->ES", covered: 2, below: 1, margin: "2.80", totalCharges: "48.20" });
  });

  it("exports CSV per level and the XLSX workbook", async () => {
    const t = await get("/api/invoices/990100/export.csv?level=tracking");
    expect(t.headers.get("content-type")).toContain("text/csv");
    expect(String(t.body)).toContain("TOVER1234");
    const m = await get("/api/invoices/990100/export.csv?level=merchant");
    expect(String(m.body)).toContain("acme");
    const x = await get("/api/invoices/990100/export.xlsx");
    expect(x.status).toBe(200);
    expect(x.headers.get("content-type")).toContain("spreadsheetml");
  });

  it("export.csv honors the same filters as /trackings -- an export matches the (filtered) view it was opened from", async () => {
    const over = await get("/api/invoices/990100/export.csv?level=tracking&classification=OVERCHARGE");
    expect(String(over.body)).toContain("TOVER1234");
    expect(String(over.body)).not.toContain("TMATCH567");
    expect(String(over.body)).not.toContain("TUNDER890");

    // classification=OVERCHARGE + noDiscount=0 (excl.) leaves nothing -- TOVER1234 is itself no-discount.
    const empty = await get("/api/invoices/990100/export.csv?level=tracking&classification=OVERCHARGE&noDiscount=0");
    const emptyLines = String(empty.body).trim().split("\n");
    expect(emptyLines).toHaveLength(1); // header row only

    const merByCls = await get("/api/invoices/990100/export.csv?level=merchant&classification=OVERCHARGE");
    const merLines = String(merByCls.body).trim().split("\n");
    expect(merLines).toHaveLength(2); // header + acme only (beta has no OVERCHARGE tracking)
    expect(merLines[1]).toContain("acme");
  });
});

describe("analytics", () => {
  it("aggregates across every stored invoice: overall, by-month/year, by-invoice, by-merchant/route", async () => {
    const { body: a } = await get("/api/analytics");
    expect(a.invoiceCount).toBe(2); // 990100 + 990200

    // overall cross-foots with the existing month:2024-10 total (2.80 + 7.80)
    expect(a.overall.totalOverchargeCents).toBe(1060);
    expect(a.overall.totalUnderchargeCents).toBe(220); // TUNDER890: billed 19.00 vs expected 21.20
    expect(a.overall.noDiscount).toBe(5); // 4 from 990100 + TOVER1234 again in 990200, all except TMATCH567

    // both invoices are Oct 2024 -> one month bucket, one year bucket
    expect(a.byMonth).toHaveLength(1);
    expect(a.byMonth[0]).toMatchObject({ key: "2024-10", label: "October 2024", invoiceCount: 2, trackingCount: 6, noDiscount: 5 });
    expect(a.byMonth[0].overchargeCents).toBe(1060);
    expect(a.byMonth[0].underchargeCents).toBe(220);
    expect(a.byYear).toHaveLength(1);
    expect(a.byYear[0]).toMatchObject({ key: "2024" });

    // per-invoice, sorted chronologically
    expect(a.byInvoice.map((i: { id: string }) => i.id)).toEqual(["990100", "990200"]);
    expect(a.byInvoice[0].overchargeCents).toBe(280);
    expect(a.byInvoice[0].underchargeCents).toBe(220);
    expect(a.byInvoice[0].noDiscount).toBe(4);
    expect(a.byInvoice[1].overchargeCents).toBe(780);
    expect(a.byInvoice[1].noDiscount).toBe(1);

    // merchant/route concentration, summed across BOTH invoices
    const acme = a.byMerchant.find((g: { key: string }) => g.key === "acme");
    expect(acme.overchargeCents).toBe(1060); // TOVER1234 in both invoices
    expect(acme.noDiscount).toBe(2); // TOVER1234 (both invoices) €0 discount; TMATCH567 got its tier discount
    const beta = a.byMerchant.find((g: { key: string }) => g.key === "beta");
    expect(beta.underchargeCents).toBe(220); // TUNDER890
    const adEs = a.byRoute.find((g: { key: string }) => g.key === "LU->ES");
    expect(adEs.overchargeCents).toBe(1060);
    expect(adEs.underchargeCents).toBe(220);
  });
});

describe("unit-economics-analytics", () => {
  it("revenue vs UPS cost -> margin, by month/route/merchant, revenue never double-counted on a re-bill", async () => {
    const { body: a } = await get("/api/unit-economics-analytics");

    // TOVER1234 costs 2400 (990100) + 2900 (990200) = 5300, charged once (2900, fixed revenue fixture).
    // TMATCH567 costs 2120, charged 1900. TUNDER890/TNORATE11/TMISS0001 have no revenue entry -> uncovered.
    expect(a.overall.trackingCount).toBe(5);
    expect(a.overall.covered).toBe(2);
    expect(a.overall.uncovered).toBe(3);
    expect(a.overall.revenueCents).toBe(2900 + 1900);
    expect(a.overall.costCents).toBe(5300 + 2120);
    expect(a.overall.marginCents).toBe(2900 + 1900 - (5300 + 2120));
    expect(a.overall.belowCost).toBe(2); // both covered trackings lose money

    // both invoices are Oct 2024 -> one month bucket
    expect(a.byMonth).toHaveLength(1);
    expect(a.byMonth[0]).toMatchObject({ key: "2024-10", label: "October 2024", invoiceCount: 2, trackingCount: 5, covered: 2, uncovered: 3 });
    expect(a.byMonth[0].marginCents).toBe(a.overall.marginCents);

    const acme = a.byMerchant.find((g: { key: string }) => g.key === "acme");
    expect(acme).toMatchObject({ trackingCount: 2, covered: 2, uncovered: 0, belowCost: 2 });
    expect(acme.marginCents).toBe(a.overall.marginCents); // only acme's trackings are covered

    const adEs = a.byRoute.find((g: { key: string }) => g.key === "LU->ES");
    expect(adEs.covered).toBe(2); // TOVER1234 + TMATCH567; TUNDER890/TMISS0001 on this route are uncovered
    expect(adEs.marginCents).toBe(a.overall.marginCents);
  });
});

describe("rate-lookup", () => {
  it("kg=1: contracted vs the mode of actual billed amounts, across every invoice", async () => {
    const { body } = await get("/api/rate-lookup?origin=LU&destination=ES&method=DROP_OFF_POINT&maxKg=3");
    expect(body).toMatchObject({ origin: "LU", destination: "ES", method: "DROP_OFF_POINT" });
    expect(body.tiers.map((t: { kg: number }) => t.kg)).toEqual([1, 2, 3]);

    // kg=1: TOVER1234 (24.00 @990100, 29.00 @990200), TMATCH567 (21.20), TUNDER890 (19.00) -- 4 samples, all distinct
    const t1 = body.tiers[0];
    expect(t1.contractedCents).toBe(2120);
    expect(t1.sampleCount).toBe(4);
    expect(t1.min).toBe("19.00");
    expect(t1.max).toBe("29.00");
    expect(t1.modeCount).toBe(1); // no repeats -> every value ties at 1
    expect(t1.modePct).toBe(25);
    expect(t1.mode).toBe("19.00"); // tie-break: smallest amount wins deterministically

    // kg 2/3: no contract on the card, no shipments either
    expect(body.tiers[1]).toMatchObject({ kg: 2, contractedCents: null, sampleCount: 0, mode: null });
  });

  it("a different route (no contract rate at all) still reports the real billed distribution", async () => {
    const { body } = await get("/api/rate-lookup?origin=DE&destination=ES&method=DROP_OFF_POINT&maxKg=1");
    const t1 = body.tiers[0];
    expect(t1.contractedCents).toBeNull(); // DE->ES isn't on the test rate card
    expect(t1.sampleCount).toBe(1); // TNORATE11, billed 10.00
    expect(t1.mode).toBe("10.00");
    expect(t1.modePct).toBe(100);
    expect(t1.delta).toBeNull(); // can't diff against an unknown contract price
  });

  it("rejects a malformed route", async () => {
    const r = await get("/api/rate-lookup?origin=A&destination=ES");
    expect(r.status).toBe(400);
  });

  it("scoped to one invoice sees only that invoice's shipments, not every invoice", async () => {
    // 990100 alone: TOVER1234 (24.00), TMATCH567 (21.20), TUNDER890 (19.00) -- NOT 990200's TOVER1234 re-bill.
    const { body: only100 } = await get("/api/invoices/990100/rate-lookup?origin=LU&destination=ES&maxKg=1");
    expect(only100.tiers[0].sampleCount).toBe(3);
    expect(only100.tiers[0].max).toBe("24.00"); // 990200's 29.00 correctly excluded

    // 990200 alone: just TOVER1234's re-bill at 29.00.
    const { body: only200 } = await get("/api/invoices/990200/rate-lookup?origin=LU&destination=ES&maxKg=1");
    expect(only200.tiers[0].sampleCount).toBe(1);
    expect(only200.tiers[0].mode).toBe("29.00");

    // the month rollup combines both, matching the global (only-two-invoices) result.
    const { body: month } = await get("/api/invoices/month:2024-10/rate-lookup?origin=LU&destination=ES&maxKg=1");
    expect(month.tiers[0].sampleCount).toBe(4);
  });

  it("unknown invoice is a 404", async () => {
    const r = await get("/api/invoices/nope/rate-lookup?origin=LU&destination=ES");
    expect(r.status).toBe(404);
  });

  it("tier1 shows UPS's standard published benchmark, distinct from our negotiated contract", async () => {
    const { body } = await get("/api/rate-lookup?origin=LU&destination=ES&method=DROP_OFF_POINT&maxKg=1");
    expect(body.tiers[0].contractedCents).toBe(2120); // our negotiated INTERNAL rate
    expect(body.tiers[0].tier1Cents).toBe(4500); // UPS's TIER1 card, from the test fixture above
    expect(body.tiers[0].tier1).toBe("45.00");
  });

  it("breakdown composes the full charge-type split (not just the FRT/mode amount) for shipments in each bucket", async () => {
    const { body } = await get("/api/rate-lookup?origin=LU&destination=ES&method=DROP_OFF_POINT&maxKg=2");
    const t1 = body.tiers[0]; // 4 shipments, one (TOVER1234@990100) also carries an FSC fuel line
    const asNum = (s: string) => Number(s);
    expect(asNum(t1.breakdown.total)).toBeCloseTo(
      asNum(t1.breakdown.rates) + asNum(t1.breakdown.fuel) + asNum(t1.breakdown.aduanas) + asNum(t1.breakdown.labelFee) + asNum(t1.breakdown.surcharges) + asNum(t1.breakdown.other),
      2,
    );
    expect(asNum(t1.breakdown.fuel)).toBeGreaterThan(0); // the FSC line on TOVER1234@990100
    expect(t1.fullCostCents).toBe(Math.round(t1.breakdown.totalCents / t1.sampleCount)); // avg FULL cost per shipment, not just transport

    const t2 = body.tiers[1]; // no shipments at kg=2
    expect(t2.breakdown).toMatchObject({ rates: "0.00", fuel: "0.00", aduanas: "0.00", other: "0.00", total: "0.00", totalCents: 0 });
  });
});

describe("rate-lookup-by-destination", () => {
  it("lists every origin into a destination at kg=1 (default), contracted and uncontracted alike", async () => {
    const { body } = await get("/api/rate-lookup-by-destination?destination=ES&method=DROP_OFF_POINT");
    expect(body).toMatchObject({ destination: "ES", method: "DROP_OFF_POINT", kg: 1 });
    const origins = body.origins.map((o: { origin: string }) => o.origin);
    expect(origins).toEqual(expect.arrayContaining(["LU", "DE"]));

    const ad = body.origins.find((o: { origin: string }) => o.origin === "LU");
    expect(ad.contractedCents).toBe(2120);
    expect(ad.tier1Cents).toBe(4500);
    expect(ad.sampleCount).toBe(4); // TOVER1234 x2 (990100+990200), TMATCH567, TUNDER890

    const de = body.origins.find((o: { origin: string }) => o.origin === "DE");
    expect(de.contractedCents).toBeNull(); // DE->ES isn't on the test rate card
    expect(de.sampleCount).toBe(1); // TNORATE11
    expect(de.mode).toBe("10.00");
    expect(de.delta).toBeNull();
  });

  it("sorts by sample count descending -- LU (4 samples) before DE (1 sample)", async () => {
    const { body } = await get("/api/rate-lookup-by-destination?destination=ES&method=DROP_OFF_POINT");
    const idxAD = body.origins.findIndex((o: { origin: string }) => o.origin === "LU");
    const idxDE = body.origins.findIndex((o: { origin: string }) => o.origin === "DE");
    expect(idxAD).toBeLessThan(idxDE);
  });

  it("rejects a malformed destination", async () => {
    const r = await get("/api/rate-lookup-by-destination?destination=E");
    expect(r.status).toBe(400);
  });

  it("scoped to one invoice sees only that invoice's shipments", async () => {
    const { body: only100 } = await get("/api/invoices/990100/rate-lookup-by-destination?destination=ES&method=DROP_OFF_POINT");
    const ad100 = only100.origins.find((o: { origin: string }) => o.origin === "LU");
    expect(ad100.sampleCount).toBe(3); // NOT 990200's TOVER1234 re-bill

    const { body: month } = await get("/api/invoices/month:2024-10/rate-lookup-by-destination?destination=ES&method=DROP_OFF_POINT");
    const adMonth = month.origins.find((o: { origin: string }) => o.origin === "LU");
    expect(adMonth.sampleCount).toBe(4); // combines both invoices
  });

  it("unknown invoice is a 404", async () => {
    const r = await get("/api/invoices/nope/rate-lookup-by-destination?destination=ES");
    expect(r.status).toBe(404);
  });

  it("CSV export: one row per origin, same numbers as the JSON view", async () => {
    const r = await fetch(`${base}/api/rate-lookup-by-destination.csv?destination=ES&method=DROP_OFF_POINT`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/csv");
    expect(r.headers.get("content-disposition")).toContain("rate-lookup-ES-kg1.csv");
    const csv = await r.text();
    const lines = csv.trim().split("\n");
    expect(lines[0]).toBe("origin,contracted_eur,tier1_eur,actual_mode_eur,sample_count,consistency_pct,min_eur,max_eur,delta_eur,full_cost_avg_eur,rates_eur,aduanas_eur,fuel_eur,label_eur,surcharges_eur,other_eur");
    expect(lines.some((l) => l.startsWith("LU,21.20,45.00,"))).toBe(true);
    expect(lines.some((l) => l.startsWith("DE,,,10.00,"))).toBe(true); // no contract, no tier1 -> blank cells
  });
});

describe("charge-analytics", () => {
  it("splits billed cost by charge type — rates vs fuel vs aduanas vs other — per invoice/month/route", async () => {
    const { body: a } = await get("/api/charge-analytics");

    // overall: 990100 (5 FRT lines totalling 7920c + one 300c FSC line) + 990200 (one 2900c FRT line)
    expect(a.overall.ratesCents).toBe(10820);
    expect(a.overall.fuelCents).toBe(300);
    expect(a.overall.aduanasCents).toBe(0);
    expect(a.overall.totalCents).toBe(11120);

    expect(a.byInvoice.map((i: { id: string }) => i.id)).toEqual(["990100", "990200"]);
    expect(a.byInvoice[0].ratesCents).toBe(7920);
    expect(a.byInvoice[0].fuelCents).toBe(300);
    expect(a.byInvoice[1].ratesCents).toBe(2900);
    expect(a.byInvoice[1].fuelCents).toBe(0);

    expect(a.byMonth).toHaveLength(1);
    expect(a.byMonth[0]).toMatchObject({ key: "2024-10", invoiceCount: 2 });
    expect(a.byMonth[0].ratesCents).toBe(10820);
    expect(a.byMonth[0].fuelCents).toBe(300);

    // LU->ES: TOVER1234 (both invoices, counted twice), TMATCH567, TUNDER890, TMISS0001 = 5 occurrences.
    // Only TOVER1234@990100 carries a fuel line -> 1 of 5 -> flagged inconsistent.
    const adEs = a.byRoute.find((g: { key: string }) => g.key === "LU->ES");
    expect(adEs.trackingCount).toBe(5);
    expect(adEs.ratesCents).toBe(9820);
    expect(adEs.fuelCents).toBe(300);
    expect(adEs.presence.fuel).toEqual({ count: 1, pct: 20 });
    expect(adEs.presence.rates).toEqual({ count: 5, pct: 100 });

    const flagged = a.inconsistentRoutes.find((r: { route: string; category: string }) => r.route === "LU->ES" && r.category === "fuel");
    expect(flagged).toMatchObject({ trackingCount: 5, withCharge: 1, withoutCharge: 4, withPct: 20 });
  });
});

describe("reaudit", () => {
  it("recomputes an invoice against the current rate card (idempotent here: same card, same numbers)", async () => {
    const before = (await get("/api/invoices/990100/summary")).body;
    const r = await fetch(`${base}/api/invoices/990100/reaudit`, { method: "POST" });
    expect(r.status).toBe(200);
    const after = (await r.json()) as typeof before;
    expect(after.totalOverchargeCents).toBe(before.totalOverchargeCents);
    expect(after.byClassification).toEqual(before.byClassification);
  });

  it("unknown invoice is a 404", async () => {
    const r = await fetch(`${base}/api/invoices/nope/reaudit`, { method: "POST" });
    expect(r.status).toBe(404);
  });

  it("reaudit-all reports every stored invoice's before/after overcharge total", async () => {
    const r = await fetch(`${base}/api/reaudit-all`, { method: "POST" });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { reaudited: number; results: Array<{ id: string; beforeOverchargeCents: number; afterOverchargeCents: number }> };
    expect(body.reaudited).toBe(2);
    expect(body.results.map((x) => x.id).sort()).toEqual(["990100", "990200"]);
    for (const x of body.results) expect(x.afterOverchargeCents).toBe(x.beforeOverchargeCents);
  });
});

describe("delete (runs last)", () => {
  it("deletes an invoice and its search hits; unknown ids report deleted:false", async () => {
    const del = (u: string) => fetch(u, { method: "DELETE" }).then((r) => r.json() as Promise<{ deleted: boolean }>);
    expect((await del(`${base}/api/invoices/990200`)).deleted).toBe(true);
    expect((await get("/api/invoices/990200/summary")).status).toBe(404);
    expect((await get("/api/search?tracking=TOVER")).body.appearanceCount).toBe(1);
    expect((await del(`${base}/api/invoices/990200`)).deleted).toBe(false);
  });
});
