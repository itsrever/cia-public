import { describe, it, expect } from "vitest";
import { assertNotDuplicate, DuplicateInvoiceError } from "./dedupe.js";

describe("assertNotDuplicate", () => {
  it("throws on a known invoice number (Set)", () => {
    expect(() => assertNotDuplicate("123456789012", new Set(["123456789012"]))).toThrow(
      DuplicateInvoiceError,
    );
  });

  it("throws with the prior import date (list)", () => {
    try {
      assertNotDuplicate("INV1", [{ invoiceNumber: "INV1", importedAt: "2026-03-02" }]);
      throw new Error("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(DuplicateInvoiceError);
      expect((e as Error).message).toContain("2026-03-02");
    }
  });

  it("passes when not present", () => {
    expect(() => assertNotDuplicate("NEW", new Set(["OLD"]))).not.toThrow();
    expect(() => assertNotDuplicate("NEW", [])).not.toThrow();
  });
});
