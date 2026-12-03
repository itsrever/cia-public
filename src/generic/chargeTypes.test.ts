// The charge dictionary: rules that teach CIA charge names it doesn't
// recognise, on their own and through the HTTP API (upload -> unrecognised ->
// add a rule -> stored lines reclassified + re-audited).

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createApp, basicAuthFromEnv, type AppDeps } from "../server.js";
import { InvoiceStore } from "../store.js";
import { buildRateCard } from "../rates.js";
import { RevenueStore } from "../revenue.js";
import { CarrierRegistry } from "./carriers.js";
import { DbConnection } from "./connection.js";
import { ChargeTypeRegistry, unrecognisedCharges } from "./chargeTypes.js";
import { classifyCharge, setChargeClassifier } from "./invoiceImport.js";

describe("ChargeTypeRegistry", () => {
  afterEach(() => setChargeClassifier(null));

  it("matches a rule by whole words of the normalized description, or by charge code", async () => {
    const reg = new ChargeTypeRegistry();
    await reg.set([{ match: "Tasa Ecológica", class: "ACC" }, { match: "ZX9", class: "BRK" }]);
    expect(reg.classify(null, "TASA ECOLOGICA 2026")).toBe("ACC");
    expect(reg.classify(null, "Tasa ecologica (por bulto)")).toBe("ACC");
    expect(reg.classify("zx", "anything")).toBe("BRK"); // digits are stripped from codes too
    expect(reg.classify(null, "tasas ecologicas")).toBeNull(); // whole words only
    expect(reg.classify(null, "Freight")).toBeNull();
  });

  it("prefers the longest matching rule", async () => {
    const reg = new ChargeTypeRegistry();
    await reg.set([{ match: "handling", class: "ACC" }, { match: "customs handling", class: "BRK" }]);
    expect(reg.classify(null, "Customs handling fee")).toBe("BRK");
    expect(reg.classify(null, "Special handling")).toBe("ACC");
  });

  it("rejects a rule with an unknown class or an empty match, and saves none of the batch", async () => {
    const reg = new ChargeTypeRegistry();
    await expect(reg.set([{ match: "ok", class: "ACC" }, { match: "bad", class: "NOPE" as never }])).rejects.toThrow(/class must be one of/);
    await expect(reg.set([{ match: "123", class: "ACC" }])).rejects.toThrow(/at least one letter/);
    expect(reg.list()).toHaveLength(0);
  });

  it("persists to a JSON file a person or an LLM can edit, and reloads it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cia-ct-"));
    try {
      const file = join(dir, "charge-types.json");
      const reg = new ChargeTypeRegistry(file);
      expect(await reg.restore()).toBe(0); // missing file is fine
      await reg.set([{ match: "Eco tax", class: "ACC", label: "Eco tax" }]);
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ types: [{ match: "eco tax", class: "ACC", label: "Eco tax", source: "user" }] });

      // Hand-edited file: a bare array works too.
      await writeFile(file, JSON.stringify([{ match: "Peaje", class: "ACC" }]));
      const again = new ChargeTypeRegistry(file);
      expect(await again.restore()).toBe(1);
      expect(again.classify(null, "PEAJE AUTOPISTA")).toBe("ACC");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("overrides the built-in keywords once registered as the classifier", async () => {
    // "express" is a transport keyword, so this fee is misread as freight by default.
    expect(classifyCharge(null, "Express desk fee")).toBe("FRT");
    const reg = new ChargeTypeRegistry();
    await reg.set([{ match: "express desk fee", class: "ACC" }]);
    setChargeClassifier((c, d) => reg.classify(c, d));
    expect(classifyCharge(null, "Express desk fee")).toBe("ACC");
    expect(classifyCharge(null, "Express")).toBe("FRT");
  });
});

describe("unrecognisedCharges", () => {
  it("groups OTHER lines by normalized description, biggest spend first", () => {
    const line = (trackingNumber: string, description: string, amountNetCents: number, chargeClass: "OTHER" | "FRT" = "OTHER") => ({
      trackingNumber, description, amountNetCents, chargeClass, originIso2: null, destinationIso2: null, billedWeightKg: null, destinatarioCompany: null,
    });
    const out = unrecognisedCharges([
      { carrier: "gls", charges: [line("A", "Tasa ecológica", 50), line("B", "TASA ECOLOGICA", 50), line("A", "Freight", 900, "FRT")] },
      { charges: [line("C", "Cargo ZZ", 300)] },
    ]);
    expect(out).toEqual([
      { key: "cargo zz", label: "Cargo ZZ", lines: 1, shipments: 1, totalCents: 300, carriers: ["default"] },
      { key: "tasa ecologica", label: "Tasa ecológica", lines: 2, shipments: 2, totalCents: 100, carriers: ["gls"] },
    ]);
  });
});

const INVOICE = [
  "Invoice Number,Invoice Date,Tracking Number,Destination Country,Billed Weight,Charge Description,Net Amount",
  "X-1,2026-10-31,T1,FR,1,Freight,5.00",
  "X-1,2026-10-31,T1,FR,1,Tasa ecologica,0.40",
  "X-1,2026-10-31,T2,FR,1,Freight,5.00",
  "X-1,2026-10-31,T2,FR,1,Tasa ecologica,0.40",
].join("\n");

describe("charge-types API", () => {
  let server: Server;
  let base: string;
  const savedKey = { key: process.env.ANTHROPIC_API_KEY, token: process.env.ANTHROPIC_AUTH_TOKEN };

  const send = async (path: string, init?: RequestInit) => {
    const r = await fetch(`${base}${path}`, init);
    return { status: r.status, body: (await r.json()) as any };
  };
  const json = (method: string, body: unknown): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  beforeAll(async () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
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
      chargeTypes: new ChargeTypeRegistry(),
    };
    server = createApp(deps).listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const fd = new FormData();
    fd.append("file", new Blob([INVOICE]), "x.csv");
    expect((await fetch(`${base}/api/invoices/upload`, { method: "POST", body: fd })).status).toBe(200);
  });

  afterAll(() => {
    server.close();
    setChargeClassifier(null);
    if (savedKey.key) process.env.ANTHROPIC_API_KEY = savedKey.key;
    if (savedKey.token) process.env.ANTHROPIC_AUTH_TOKEN = savedKey.token;
  });

  it("lists the charges it could not classify", async () => {
    const r = await send("/api/charge-types");
    expect(r.body.types).toEqual([]);
    expect(r.body.unrecognised).toMatchObject([{ key: "tasa ecologica", lines: 2, shipments: 2, totalCents: 80, total: "0.80" }]);
    expect(Object.keys(r.body.classes)).toContain("ACC");
  });

  it("without Anthropic credentials, recognise says so and returns what needs classifying", async () => {
    const r = await send("/api/charge-types/recognise", { method: "POST" });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/ANTHROPIC_API_KEY/);
    expect(r.body.unrecognised).toHaveLength(1);
  });

  it("rejects a bad rule", async () => {
    expect((await send("/api/charge-types", json("PUT", { types: [{ match: "x", class: "WRONG" }] }))).status).toBe(400);
    expect((await send("/api/charge-types", json("PUT", {}))).status).toBe(400);
  });

  it("a new rule reclassifies the stored lines, so the charge shows up as an extra charge", async () => {
    const before = await send("/api/invoices/X-1/surcharges");
    const r = await send("/api/charge-types", json("PUT", { types: [{ match: "Tasa ecologica", class: "ACC", label: "Eco tax" }] }));
    expect(r.status).toBe(200);
    expect(r.body.reclassified).toEqual({ lines: 2, invoices: ["X-1"] });
    expect(r.body.unrecognised).toEqual([]);
    expect(r.body.types).toMatchObject([{ match: "tasa ecologica", class: "ACC", source: "user" }]);
    // Still one pending extra-charge type (no agreed rate yet), now classed ACC rather than OTHER.
    const after = await send("/api/invoices/X-1/surcharges");
    expect(after.body.pending.map((p: any) => p.key)).toEqual(before.body.pending.map((p: any) => p.key));
    const disc = await send("/api/carriers/default/surcharges");
    expect(disc.body.discovered).toMatchObject([{ key: "tasa ecologica", chargeClass: "ACC" }]);
  });

  it("deletes a rule", async () => {
    const r = await send("/api/charge-types/tasa%20ecologica", { method: "DELETE" });
    expect(r.body.deleted).toBe(true);
    expect(r.body.types).toEqual([]);
  });
});

describe("basicAuthFromEnv", () => {
  const saved = process.env.CIA_BASIC_AUTH;
  afterEach(() => {
    if (saved === undefined) delete process.env.CIA_BASIC_AUTH;
    else process.env.CIA_BASIC_AUTH = saved;
  });

  it("is off when CIA_BASIC_AUTH is unset, and refuses a value without a password", () => {
    delete process.env.CIA_BASIC_AUTH;
    expect(basicAuthFromEnv()).toBeNull();
    process.env.CIA_BASIC_AUTH = "justauser";
    expect(() => basicAuthFromEnv()).toThrow(/user:password/);
  });

  it("guards pages and API but leaves /api/health open", async () => {
    process.env.CIA_BASIC_AUTH = "ops:s3cret";
    const rateCard = buildRateCard([]);
    const server = createApp({ store: new InvoiceStore(rateCard, () => new Map()), rateCard, tier1RateCard: rateCard, revenue: new RevenueStore(new Map()), revenueSource: "test", mode: "test" }).listen(0);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const hdr = (v: string) => ({ headers: { authorization: `Basic ${Buffer.from(v).toString("base64")}` } });
      expect((await fetch(`${base}/api/health`)).status).toBe(200);
      const anon = await fetch(`${base}/api/invoices`);
      expect(anon.status).toBe(401);
      expect(anon.headers.get("www-authenticate")).toMatch(/^Basic/);
      expect((await fetch(`${base}/`)).status).toBe(401);
      expect((await fetch(`${base}/api/invoices`, hdr("ops:wrong1"))).status).toBe(401);
      expect((await fetch(`${base}/api/invoices`, hdr("ops:s3cret"))).status).toBe(200);
    } finally {
      server.close();
      setChargeClassifier(null);
    }
  });
});
