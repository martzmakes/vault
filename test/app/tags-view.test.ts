import { describe, expect, it } from "vitest";
import { formatDate, groupTags } from "../../app/web/views/tags.js";

describe("groupTags", () => {
  it("groups nested tags under their first segment, ordering groups by total count", () => {
    expect(
      groupTags([
        { tag: "project", count: 2 },
        { tag: "daily", count: 5 },
        { tag: "project/vault", count: 1 },
      ]),
    ).toEqual([
      { group: "daily", tags: [{ tag: "daily", count: 5 }] },
      { group: "project", tags: [{ tag: "project", count: 2 }, { tag: "project/vault", count: 1 }] },
    ]);
  });
  it("returns [] for no tags", () => {
    expect(groupTags([])).toEqual([]);
  });
});

describe("formatDate", () => {
  it("prints the date part and 'unknown' for the epoch", () => {
    expect(formatDate("2026-10-02T03:04:05.000Z")).toBe("2026-10-02");
    expect(formatDate("1970-01-01T00:00:00.000Z")).toBe("unknown");
  });
});
