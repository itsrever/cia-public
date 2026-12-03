import { describe, it, expect } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BreakdownStore, DuplicateBreakdownError } from "./breakdownStore.js";
import { RevenueStore, type RevenueEntry } from "./revenue.js";
import type { ParsedBreakdown } from "./ingest/breakdown.js";

const entry = (t: string, labelCents: number, adjustmentCents = 0): RevenueEntry => ({
  trackingNumber: t,
  labelCents,
  adjustmentCents,
  country: "ES",
  method: "DROP_OFF_POINT",
  sources: [{ merchant: "acme", period: "P1", customer: "c1", labelCents, adjustmentCents }],
});

/** A ParsedBreakdown whose single source is tagged with the given provenance. */
function parsed(prov: { merchant: string; period: string }, entries: Array<[string, number, number?]>): ParsedBreakdown {
  const es = entries.map(([t, label, adj = 0]): RevenueEntry => ({
    trackingNumber: t, labelCents: label, adjustmentCents: adj, country: "ES", method: "DROP_OFF_POINT",
    sources: [{ merchant: prov.merchant, period: prov.period, customer: "c1", labelCents: label, adjustmentCents: adj }],
  }));
  return { entries: es, lineCount: es.length, labelCents: es.reduce((s, e) => s + e.labelCents, 0), adjustmentCents: es.reduce((s, e) => s + e.adjustmentCents, 0) };
}

describe("BreakdownStore", () => {
  it("aggregates charged across uploaded breakdowns, keyed by tracking", async () => {
    const store = new BreakdownStore();
    await store.add(parsed({ merchant: "acme", period: "P1" }, [["1ZAAA", 1000]]), { merchant: "acme", period: "P1", customer: null });
    await store.add(parsed({ merchant: "beta", period: "P1" }, [["1ZBBB", 500, 200]]), { merchant: "beta", period: "P1", customer: null });
    expect(store.size).toBe(2);
    expect(store.chargedCents("1ZAAA")).toBe(1000);
    expect(store.chargedCents("1ZBBB")).toBe(700); // label + adjustment
    expect(store.chargedCents("1ZNOPE")).toBeNull();
    expect(store.breakdownCount).toBe(2);
  });

  it("rejects a duplicate merchant+period upload with DuplicateBreakdownError", async () => {
    const store = new BreakdownStore();
    await store.add(parsed({ merchant: "acme", period: "P1" }, [["1ZAAA", 1000]]), { merchant: "acme", period: "P1", customer: null });
    await expect(
      store.add(parsed({ merchant: "acme", period: "P1" }, [["1ZAAA", 999]]), { merchant: "acme", period: "P1", customer: null }),
    ).rejects.toThrow(DuplicateBreakdownError);
  });

  it("an uploaded (merchant, period) shadows the seed — no double count", async () => {
    const seed = new RevenueStore(new Map([
      ["1ZAAA", entry("1ZAAA", 1000)], // seed: acme / P1
      ["1ZC", { trackingNumber: "1ZC", labelCents: 300, adjustmentCents: 0, country: "ES", method: "X",
        sources: [{ merchant: "acme", period: "P2", customer: "c1", labelCents: 300, adjustmentCents: 0 }] }],
    ]));
    const store = new BreakdownStore(seed);
    // baseline: seed values visible before any upload
    expect(store.chargedCents("1ZAAA")).toBe(1000);
    expect(store.chargedCents("1ZC")).toBe(300);

    // Upload a corrected acme/P1 breakdown — replaces the seed's acme/P1, does not add to it.
    await store.add(parsed({ merchant: "acme", period: "P1" }, [["1ZAAA", 1500]]), { merchant: "acme", period: "P1", customer: null });
    expect(store.chargedCents("1ZAAA")).toBe(1500); // shadowed, not 2500
    expect(store.chargedCents("1ZC")).toBe(300); // acme/P2 untouched
  });

  it("partial shadow: only the re-supplied (merchant, period) source is dropped", async () => {
    // A tracking billed in two periods; re-uploading one period keeps the other.
    const seed = new RevenueStore(new Map([[
      "1ZT", { trackingNumber: "1ZT", labelCents: 900, adjustmentCents: 0, country: "ES", method: "X",
        sources: [
          { merchant: "acme", period: "P1", customer: "c1", labelCents: 400, adjustmentCents: 0 },
          { merchant: "acme", period: "P2", customer: "c1", labelCents: 500, adjustmentCents: 0 },
        ] },
    ]]));
    const store = new BreakdownStore(seed);
    expect(store.chargedCents("1ZT")).toBe(900);
    await store.add(parsed({ merchant: "acme", period: "P1" }, [["1ZT", 450]]), { merchant: "acme", period: "P1", customer: null });
    // P1 seed (400) dropped, replaced by upload (450); P2 seed (500) survives => 950
    expect(store.chargedCents("1ZT")).toBe(950);
  });

  it("the uploads-only view (REVER) excludes seed-only trackings the aggregate keeps", async () => {
    const seed = new RevenueStore(new Map([["1ZSEEDONLY1", entry("1ZSEEDONLY1", 800)]]));
    const store = new BreakdownStore(seed);
    await store.add(parsed({ merchant: "acme", period: "P9" }, [["1ZUPLOAD001", 1200]]), { merchant: "acme", period: "P9", customer: null });

    // Aggregate (feeds the UPS view) sees seed + upload.
    expect(store.size).toBe(2);
    expect(store.chargedCents("1ZSEEDONLY1")).toBe(800);
    // Uploads-only (feeds the REVER view) sees just what was uploaded.
    expect(store.uploadedSize).toBe(1);
    expect(store.uploadedGet("1ZUPLOAD001")!.labelCents).toBe(1200);
    expect(store.uploadedGet("1ZSEEDONLY1")).toBeUndefined();
    expect([...store.uploadedEntries()].map(([t]) => t)).toEqual(["1ZUPLOAD001"]);
  });

  it("persists to disk and reloads the aggregate on restore", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cia-bd-test-"));
    try {
      const a = new BreakdownStore(undefined, () => "2026-06-01T00:00:00Z", dir);
      await a.add(parsed({ merchant: "acme", period: "P1" }, [["1ZAAA", 1000, 250]]), { merchant: "acme", period: "P1", customer: "c1" });
      expect(a.chargedCents("1ZAAA")).toBe(1250);

      const b = new BreakdownStore(undefined, () => "x", dir);
      expect(b.chargedCents("1ZAAA")).toBeNull(); // not loaded yet
      const n = await b.restore();
      expect(n).toBe(1);
      expect(b.chargedCents("1ZAAA")).toBe(1250);
      expect(b.list()[0]!.merchant).toBe("acme");

      // delete removes the tracking from the aggregate and the disk file
      expect(b.delete("acme|P1")).toBe(true);
      expect(b.chargedCents("1ZAAA")).toBeNull();
      const c = new BreakdownStore(undefined, () => "x", dir);
      expect(await c.restore()).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
