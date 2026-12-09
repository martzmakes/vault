import { describe, expect, it } from "vitest";
import { attachmentUrl, noteUrl, encodeNotePath } from "../../src/core/urls.js";
import { encodeSegments, parseRoute, routeToPath } from "../../app/web/router.js";

describe("noteUrl", () => {
  it("noteUrl carries the vault id and mirrors the router", () => {
    const path = "Projects/Walnut Coffee Table.md";
    const url = noteUrl("vault.example", "v-1", path, "Wipe-on poly");
    expect(url).toBe("https://vault.example/app/v/v-1/note/Projects/Walnut%20Coffee%20Table.md#Wipe-on%20poly");
    expect(encodeNotePath(path)).toBe(encodeSegments(path));
    const parsed = parseRoute(new URL(url));
    expect(parsed).toEqual({ route: { view: "note", path, heading: "Wipe-on poly" }, vault: "v-1" });
    expect(`https://vault.example${routeToPath(parsed.route, parsed.vault)}`).toBe(url);
  });
});

describe("attachmentUrl", () => {
  it("carries the vault id and encodes segments like noteUrl, under /file/ instead of /note/", () => {
    const path = "Trips/Rome Photos/beach.png";
    const url = attachmentUrl("vault.example", "v-1", path);
    expect(url).toBe("https://vault.example/app/v/v-1/file/Trips/Rome%20Photos/beach.png");
    expect(encodeNotePath(path)).toBe(encodeSegments(path));
  });

  it("round-trips through the router's file route", () => {
    const parsed = parseRoute(new URL(attachmentUrl("h", "v-1", "Files/a b.png")));
    expect(parsed).toEqual({ route: { view: "file", path: "Files/a b.png" }, vault: "v-1" });
  });
});
