import { describe, expect, it } from "vitest";
import { decodeCursor, encodeCursor } from "../../src/mcp/cursor.js";

describe("cursors", () => {
  const filters = { sort: "path", order: "asc", folder: "Projects", recursive: true, tag: null };
  it("round-trips an offset with its filters", () => {
    const c = encodeCursor({ offset: 50, ...filters });
    expect(decodeCursor(c, filters)).toEqual({ offset: 50 });
  });
  it("rejects garbage, a non-integer offset, and a cursor issued for different filters", () => {
    expect(decodeCursor("not-base64!", filters)).toBeNull();
    expect(decodeCursor(encodeCursor({ offset: -1, ...filters }), filters)).toBeNull();
    expect(decodeCursor(encodeCursor({ offset: 50, ...filters, tag: "other" }), filters)).toBeNull();
    expect(decodeCursor(encodeCursor({ offset: 50, ...filters }), { ...filters, recursive: false })).toBeNull();
  });
});
