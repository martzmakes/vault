import { describe, expect, it } from "vitest";
import { isJobId, newJobId } from "../../src/jobs/ids.js";

describe("newJobId / isJobId", () => {
  it("formats a sortable job id", () => {
    const id = newJobId(new Date("2026-10-03T14:00:00.123Z"));
    expect(id).toMatch(/^20261003T140000Z-[0-9a-f]{8}$/);
    expect(isJobId(id)).toBe(true);
    expect(isJobId("nope")).toBe(false);
    expect(newJobId(new Date("2026-10-03T14:00:01Z")) > id).toBe(true);
  });

  it("defaults to the current time when no date is given", () => {
    const id = newJobId();
    expect(isJobId(id)).toBe(true);
  });

  it("rejects malformed ids", () => {
    expect(isJobId("20261003T140000Z-0000aaaa-extra")).toBe(false);
    expect(isJobId("20261003T140000-0000aaaa")).toBe(false);
    expect(isJobId("20261003T140000Z-ZZZZZZZZ")).toBe(false);
  });
});
