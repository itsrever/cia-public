import { describe, it, expect } from "vitest";
import { buildMerchantMap } from "./merchants.js";

describe("buildMerchantMap (process_info dedup 1:1)", () => {
  it("keeps the latest row per tracking by createdAt", () => {
    const map = buildMerchantMap([
      { trackingId: "T1", ecommerceId: "old", returnMethod: "DROP_OFF_POINT", processId: "retp_old", createdAt: "2024-01-01T00:00:00Z" },
      { trackingId: "T1", ecommerceId: "new", returnMethod: "HOME_PICK_UP", processId: "retp_new", createdAt: "2025-06-01T00:00:00Z" },
      { trackingId: "T2", ecommerceId: "acme", returnMethod: "DROP_OFF_POINT", createdAt: "2024-01-01T00:00:00Z" },
    ]);
    expect(map.size).toBe(2);
    expect(map.get("T1")).toEqual({ merchant: "new", method: "HOME_PICK_UP", processId: "retp_new" });
    expect(map.get("T2")).toEqual({ merchant: "acme", method: "DROP_OFF_POINT", processId: null });
  });

  it("first-seen wins when timestamps are absent", () => {
    const map = buildMerchantMap([
      { trackingId: "T1", ecommerceId: "first", returnMethod: "DROP_OFF_POINT" },
      { trackingId: "T1", ecommerceId: "second", returnMethod: "HOME_PICK_UP" },
    ]);
    expect(map.get("T1")!.merchant).toBe("first");
  });
});
