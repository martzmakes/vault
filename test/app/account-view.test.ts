import { describe, expect, it } from "vitest";
import { byteUsageBar, relativeTime, usageBar } from "../../app/web/views/account.js";

describe("relativeTime", () => {
  const now = new Date("2026-10-02T12:00:00.000Z");
  it("formats recent times relatively and older ones as dates", () => {
    expect(relativeTime("2026-10-02T11:59:40.000Z", now)).toBe("just now");
    expect(relativeTime("2026-10-02T11:55:00.000Z", now)).toBe("5 minutes ago");
    expect(relativeTime("2026-10-02T09:00:00.000Z", now)).toBe("3 hours ago");
    expect(relativeTime("2026-09-30T12:00:00.000Z", now)).toBe("2 days ago");
    expect(relativeTime("2026-08-01T12:00:00.000Z", now)).toBe("2026-08-01");
  });
});

describe("usageBar", () => {
  it("computes a capped percent and a label, and handles an unlimited quota", () => {
    expect(usageBar(250, 500)).toEqual({ percent: 50, label: "250 of 500" });
    expect(usageBar(700, 500)).toEqual({ percent: 100, label: "700 of 500" });
    expect(usageBar(42, null)).toEqual({ percent: 0, label: "42 · not limited on this plan" });
  });
});

describe("byteUsageBar (attachment storage / downloads)", () => {
  it("formats bytes against a real limit", () => {
    expect(byteUsageBar(512 * 1024 * 1024, 1024 * 1024 * 1024)).toEqual({ percent: 50, label: "512 MB of 1.0 GB" });
  });

  it("shows an empty 'not on this plan' bar for a 0 limit (Free), not a full '0 B of 0 B' one", () => {
    expect(byteUsageBar(0, 0)).toEqual({ percent: 0, label: "Not on this plan" });
  });
});
