// HTTP-level tests for the REVER (breakdown) audit: a real listener, a UPS
// invoice uploaded on the UPS side, and a breakdown.xlsx uploaded on the REVER
// side — asserting the two cross-reference by tracking into unit economics.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import ExcelJS from "exceljs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createApp, type AppDeps } from "./server.js";
import { InvoiceStore } from "./store.js";
import { BreakdownStore } from "./breakdownStore.js";
import { buildRateCard } from "./rates.js";
import type { ShipmentMeta } from "./types.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

const rateCard = buildRateCard([
  { origin: "LU", destination: "ES", carrier: "ups", method: "DROP_OFF_POINT", kg: 1, logistics_cost: 2120 },
]);
const meta = new Map<string, ShipmentMeta>([
  ["1ZCOVAAAA01", { merchant: "acme", method: "DROP_OFF_POINT" }],
  ["1ZCOVAAAA02", { merchant: "acme", method: "DROP_OFF_POINT" }],
]);

const HEADER =
  "Número de seguimiento,País del remitente,País del destinatario,Peso facturado," +
  "Unidad de medida de peso facturado,Código de clasificación de cargo,Descripción de cargo," +
  "Cantidad neta,Cantidad de incentivo,Nombre de la empresa del destinatario,Número de factura,Fecha de factura";
const CSV_UPS = [
  HEADER,
  "1ZCOVAAAA01,LU,ES,1.0,K,FRT,Transporte,24.00,,ACME SL,880100,2026-06-10", // billed 24.00, expected 21.20 -> overcharge
  "1ZCOVAAAA02,LU,ES,1.0,K,FRT,Transporte,19.00,,ACME SL,,",                  // billed 19.00, expected 21.20 -> undercharge
].join("\n");

async function breakdownXlsx(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Invoiced Logistics");
  ws.addRow(["logistics tracking", "label cost", "country", "logistics method"]);
  ws.addRow(["1ZCOVAAAA01", 29.0, "ES", "DROP_OFF_POINT"]); // charged 29 > billed 24 -> +5 margin
  ws.addRow(["1ZCOVAAAA02", 14.0, "ES", "DROP_OFF_POINT"]); // charged 14 < billed 19 -> -5 (below cost)
  ws.addRow(["1ZUNCOVAA01", 10.0, "ES", "DROP_OFF_POINT"]); // no UPS invoice -> uncovered
  return Buffer.from(await wb.xlsx.writeBuffer());
}

let server: Server;
let base: string;

async function get(path: string): Promise<{ status: number; body: any }> {
  const r = await fetch(`${base}${path}`);
  return { status: r.status, body: await r.json() };
}

beforeAll(async () => {
  let seq = 0;
  const deps: AppDeps = {
    rateCard,
    tier1RateCard: buildRateCard([]),
    store: new InvoiceStore(rateCard, () => meta, () => `2026-06-2${++seq}T00:00:00Z`),
    breakdowns: new BreakdownStore(undefined, () => "2026-07-01T00:00:00Z"),
    revenue: undefined as any, // set below to the breakdown store (the live aggregate)
    revenueSource: "test",
    mode: "test",
  };
  deps.revenue = deps.breakdowns!;
  server = createApp(deps).listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // UPS side
  const up = new FormData();
  up.append("file", new File([CSV_UPS], "ups.csv", { type: "text/csv" }));
  expect((await fetch(`${base}/api/invoices/upload`, { method: "POST", body: up })).status).toBe(200);

  // REVER side
  const bd = new FormData();
  bd.append("file", new File([await breakdownXlsx()], "acme.xlsx"));
  bd.append("merchant", "acme");
  bd.append("period", "M 2026-06");
  const r = await fetch(`${base}/api/breakdowns/upload`, { method: "POST", body: bd });
  expect(r.status).toBe(200);
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
});

describe("breakdown upload", () => {
  it("stores the breakdown and reports it in health + list", async () => {
    expect((await get("/api/health")).body).toMatchObject({ breakdownCount: 1 });
    const list = (await get("/api/breakdowns")).body;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: "acme|M 2026-06", merchant: "acme", period: "M 2026-06", trackingCount: 3, charged: "53.00" });
  });

  it("rejects a duplicate merchant+period upload with 409", async () => {
    const bd = new FormData();
    bd.append("file", new File([await breakdownXlsx()], "acme.xlsx"));
    bd.append("merchant", "acme");
    bd.append("period", "M 2026-06");
    const r = await fetch(`${base}/api/breakdowns/upload`, { method: "POST", body: bd });
    expect(r.status).toBe(409);
  });
});

describe("breakdown unit economics", () => {
  it("joins charged (breakdown) to billed (all invoices) into margin", async () => {
    const { body } = await get("/api/breakdowns/unit-economics");
    expect(body).toMatchObject({
      breakdownCount: 1,
      trackingCount: 3,
      covered: 2,
      uncovered: 1,
      belowCost: 1,
      coveredRevenue: "43.00", // 29 + 14
      totalCost: "43.00", // 24 + 19
      // This fixture's UPS invoice has only FRT lines (no fuel/aduanas/etc), so
      // totalCharges equals totalCost exactly here -- see analytics.test.ts /
      // report.test.ts for cases where they actually diverge.
      totalCharges: "43.00",
      totalMargin: "0.00",
      uncoveredRevenue: "10.00",
      totalRevenue: "53.00",
      marginLostToOvercharge: "2.80", // covered overcharge: 01 billed 24 - expected 21.20
    });
    expect(body.byMerchant).toHaveLength(1);
    expect(body.byMerchant[0]).toMatchObject({ key: "acme", covered: 2, below: 1, margin: "0.00", totalCharges: "43.00", uncoveredRevenue: "10.00" });
  });

  it("lists trackings loss-makers first, uncovered last", async () => {
    const { body } = await get("/api/breakdowns/trackings");
    expect(body.total).toBe(3);
    expect(body.rows.map((r: any) => r.tracking)).toEqual(["1ZCOVAAAA02", "1ZCOVAAAA01", "1ZUNCOVAA01"]);
    expect(body.rows[0]).toMatchObject({ tracking: "1ZCOVAAAA02", charged: "14.00", billed: "19.00", totalCharges: "19.00", margin: "-5.00", covered: true });
    expect(body.rows[2]).toMatchObject({ tracking: "1ZUNCOVAA01", billed: null, totalCharges: null, margin: null, covered: false });
  });

  it("filters trackings by merchant", async () => {
    expect((await get("/api/breakdowns/trackings?merchant=acme")).body.total).toBe(3);
    expect((await get("/api/breakdowns/trackings?merchant=nobody")).body.total).toBe(0);
  });

  it("returns per-tracking detail with the UPS invoices it appears in", async () => {
    const { body } = await get("/api/breakdowns/tracking/1ZCOVAAAA01");
    expect(body).toMatchObject({
      tracking: "1ZCOVAAAA01", merchant: "acme", covered: true,
      charged: "29.00", billed: "24.00", totalCharges: "24.00", expected: "21.20",
      margin: "5.00", marginVsExpected: "7.80",
    });
    expect(body.invoices).toHaveLength(1);
    expect(body.invoices[0]).toMatchObject({ invoiceNumber: "880100", billed: "24.00", classification: "OVERCHARGE" });
    expect(body.revenueSources[0]).toMatchObject({ merchant: "acme", period: "M 2026-06" });
  });

  it("per-tracking detail for an uncovered tracking has no UPS side", async () => {
    const { body } = await get("/api/breakdowns/tracking/1ZUNCOVAA01");
    expect(body).toMatchObject({ tracking: "1ZUNCOVAA01", covered: false, charged: "10.00", billed: null, totalCharges: null, margin: null });
    expect(body.invoices).toHaveLength(0);
  });

  it("404s a tracking that is in no breakdown", async () => {
    expect((await get("/api/breakdowns/tracking/1ZNOPE00000")).status).toBe(404);
  });
});
