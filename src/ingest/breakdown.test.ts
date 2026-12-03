import { describe, it, expect } from "vitest";
import ExcelJS from "exceljs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseBreakdown } from "./breakdown.js";

/** Build a minimal breakdown.xlsx (the two sheets the parser reads) to a tmp file. */
async function writeBreakdown(
  dir: string,
  logistics: Array<[string, number, string?, string?]>,
  adjustments: Array<[string, number]> = [],
): Promise<string> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Invoiced Logistics");
  ws.addRow(["logistics tracking", "label cost", "country", "logistics method"]);
  for (const [t, cost, country = "ES", method = "DROP_OFF_POINT"] of logistics) ws.addRow([t, cost, country, method]);
  const ws2 = wb.addWorksheet("Logistics Weight Adjustments");
  ws2.addRow(["logistics tracking", "adjusted amount"]);
  for (const [t, amt] of adjustments) ws2.addRow([t, amt]);
  const path = join(dir, "breakdown.xlsx");
  await writeFile(path, Buffer.from(await wb.xlsx.writeBuffer()));
  return path;
}

const prov = { merchant: "acme", period: "M 2026-06", customer: "cus_1" };

describe("parseBreakdown", () => {
  it("reads label cost + weight adjustment into cents, tagged with provenance", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cia-ingest-"));
    try {
      const path = await writeBreakdown(dir, [["1ZAAAAAAAA1", 9.05, "GB", "HOME_PICK_UP"]], [["1ZAAAAAAAA1", 1.5]]);
      const r = await parseBreakdown(path, prov);
      expect(r.entries).toHaveLength(1);
      const e = r.entries[0]!;
      expect(e.trackingNumber).toBe("1ZAAAAAAAA1");
      expect(e.labelCents).toBe(905);
      expect(e.adjustmentCents).toBe(150);
      expect(e.country).toBe("GB");
      expect(e.method).toBe("HOME_PICK_UP");
      expect(e.sources).toEqual([{ merchant: "acme", period: "M 2026-06", customer: "cus_1", labelCents: 905, adjustmentCents: 150 }]);
      expect(r.labelCents).toBe(905);
      expect(r.adjustmentCents).toBe(150);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("ignores non-1Z reference rows and sums duplicate tracking rows", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cia-ingest-"));
    try {
      const path = await writeBreakdown(dir, [
        ["1ZDUP0000001", 5.0],
        ["1ZDUP0000001", 2.5], // same tracking again -> summed
        ["NOTATRACKING", 99.0], // not 1Z -> ignored
      ]);
      const r = await parseBreakdown(path, prov);
      expect(r.entries).toHaveLength(1);
      expect(r.entries[0]!.labelCents).toBe(750);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("throws when no shipments are found", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cia-ingest-"));
    try {
      const path = await writeBreakdown(dir, [["NOPE", 1.0]]);
      await expect(parseBreakdown(path, prov)).rejects.toThrow(/No shipments/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
