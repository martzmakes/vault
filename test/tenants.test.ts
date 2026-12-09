import { describe, expect, it } from "vitest";
import { tenantIdForEmail, TENANT_IDS } from "../lib/tenants.js";

describe("tenantIdForEmail", () => {
  it("maps the allow-listed email", () => {
    expect(tenantIdForEmail("owner@example.com")).toBe("11111111-1111-4111-8111-111111111111");
  });
  it("is case-insensitive and trims", () => {
    expect(tenantIdForEmail("  OWNER@example.com ")).toBe("11111111-1111-4111-8111-111111111111");
  });
  it("returns null for unknown emails", () => {
    expect(tenantIdForEmail("someone@example.com")).toBeNull();
  });
  it("lists tenant ids once", () => {
    expect(TENANT_IDS).toEqual(["11111111-1111-4111-8111-111111111111"]);
  });
});
