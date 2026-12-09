import { describe, expect, it } from "vitest";
import { parseRoute, routeToPath, type Route } from "../../app/web/router.js";

const ORIGIN = "https://x";

describe("parseRoute", () => {
  it("parses a note route with a space in the path and a heading fragment", () => {
    const route = parseRoute(new URL(`${ORIGIN}/app/note/Projects/Walnut Coffee Table.md#wipe-on-poly`));
    expect(route).toEqual({
      route: { view: "note", path: "Projects/Walnut Coffee Table.md", heading: "wipe-on-poly" },
      vault: null,
    });
  });

  it("never throws on a malformed percent-escape (keeps the raw segment)", () => {
    expect(parseRoute(new URL(`${ORIGIN}/app/note/Daily/100%.md#50%`))).toEqual({
      route: {
        view: "note",
        path: "Daily/100%.md",
        heading: "50%",
      },
      vault: null,
    });
  });

  it("parses the app root as home", () => {
    expect(parseRoute(new URL(`${ORIGIN}/app/`))).toEqual({ route: { view: "home" }, vault: null });
    expect(parseRoute(new URL(`${ORIGIN}/app`))).toEqual({ route: { view: "home" }, vault: null });
  });

  it("parses the callback route, ignoring its query string", () => {
    expect(parseRoute(new URL(`${ORIGIN}/app/callback?code=x`))).toEqual({ route: { view: "callback" }, vault: null });
  });

  it("parses a search route with an encoded query and mode", () => {
    expect(parseRoute(new URL(`${ORIGIN}/app/search?q=a%20b&mode=semantic`))).toEqual({
      route: {
        view: "search",
        q: "a b",
        mode: "semantic",
      },
      vault: null,
    });
  });

  it("defaults search mode to text when absent or unrecognized", () => {
    expect(parseRoute(new URL(`${ORIGIN}/app/search?q=a`))).toEqual({
      route: { view: "search", q: "a", mode: "text" },
      vault: null,
    });
    expect(parseRoute(new URL(`${ORIGIN}/app/search?q=a&mode=bogus`))).toEqual({
      route: {
        view: "search",
        q: "a",
        mode: "text",
      },
      vault: null,
    });
  });

  it("parses and builds the file route", () => {
    expect(parseRoute(new URL(`${ORIGIN}/app/file/Files/map.png`))).toEqual({
      route: { view: "file", path: "Files/map.png" },
      vault: null,
    });
    expect(routeToPath({ view: "file", path: "Files/map.png" })).toBe("/app/file/Files/map.png");
  });

  it("parses edit and new routes", () => {
    expect(parseRoute(new URL(`${ORIGIN}/app/edit/Projects/Foo.md`))).toEqual({
      route: {
        view: "edit",
        path: "Projects/Foo.md",
      },
      vault: null,
    });
    expect(parseRoute(new URL(`${ORIGIN}/app/new/Projects`))).toEqual({
      route: { view: "new", folder: "Projects" },
      vault: null,
    });
  });

  it("falls back to home for an unrecognized first segment", () => {
    expect(parseRoute(new URL(`${ORIGIN}/app/bogus/thing`))).toEqual({ route: { view: "home" }, vault: null });
  });
});

describe("routeToPath / parseRoute round trip", () => {
  const cases: Route[] = [
    { view: "home" },
    { view: "callback" },
    { view: "note", path: "Projects/Walnut Coffee Table.md" },
    { view: "note", path: "Projects/Walnut Coffee Table.md", heading: "wipe-on-poly" },
    { view: "file", path: "Files/map.png" },
    // A path and heading containing "/", "#", "?" and a non-ASCII "é".
    { view: "note", path: "Weird/Note #1? café.md", heading: "Section #2?" },
    { view: "edit", path: "Projects/Walnut Coffee Table.md" },
    { view: "new", folder: "Projects/Sub Folder" },
    { view: "new", folder: "" },
    { view: "search", q: "a b café", mode: "semantic" },
  ];

  it.each(cases)("round-trips %j", (route) => {
    const path = routeToPath(route);
    expect(parseRoute(new URL(ORIGIN + path))).toEqual({ route, vault: null });
  });

  it("encodes every path segment, not the path as a whole", () => {
    expect(routeToPath({ view: "note", path: "Projects/Walnut Coffee Table.md" })).toBe(
      "/app/note/Projects/Walnut%20Coffee%20Table.md",
    );
    expect(
      routeToPath({ view: "note", path: "Projects/Walnut Coffee Table.md", heading: "wipe-on-poly" }),
    ).toBe("/app/note/Projects/Walnut%20Coffee%20Table.md#wipe-on-poly");
  });
});

describe("web view routes", () => {
  it("parses and builds the tags, tag, tasks and account routes", () => {
    expect(parseRoute(new URL(`${ORIGIN}/app/tags`))).toEqual({ route: { view: "tags" }, vault: null });
    expect(parseRoute(new URL(`${ORIGIN}/app/tags/project%2Fvault`))).toEqual({
      route: { view: "tag", tag: "project/vault" },
      vault: null,
    });
    expect(parseRoute(new URL(`${ORIGIN}/app/tags/c%23%20sharp`))).toEqual({
      route: { view: "tag", tag: "c# sharp" },
      vault: null,
    });
    expect(parseRoute(new URL(`${ORIGIN}/app/tasks`))).toEqual({
      route: { view: "tasks", status: "open", folder: "" },
      vault: null,
    });
    expect(parseRoute(new URL(`${ORIGIN}/app/tasks?status=done&folder=Projects`))).toEqual({
      route: { view: "tasks", status: "done", folder: "Projects" },
      vault: null,
    });
    expect(parseRoute(new URL(`${ORIGIN}/app/tasks?status=bogus`))).toEqual({
      route: { view: "tasks", status: "open", folder: "" },
      vault: null,
    });
    expect(parseRoute(new URL(`${ORIGIN}/app/account`))).toEqual({ route: { view: "account" }, vault: null });

    expect(routeToPath({ view: "tags" })).toBe("/app/tags");
    expect(routeToPath({ view: "tag", tag: "project/vault" })).toBe("/app/tags/project%2Fvault");
    expect(routeToPath({ view: "tasks", status: "open", folder: "" })).toBe("/app/tasks");
    expect(routeToPath({ view: "tasks", status: "all", folder: "Projects/Sub" })).toBe("/app/tasks?status=all&folder=Projects%2FSub");
    expect(routeToPath({ view: "account" })).toBe("/app/account");
  });

  it("round-trips every new route", () => {
    const routes: Route[] = [
      { view: "tags" },
      { view: "tag", tag: "a b/c#d" },
      { view: "tasks", status: "done", folder: "X/Y" },
      { view: "account" },
    ];
    for (const r of routes) expect(parseRoute(new URL(`${ORIGIN}${routeToPath(r)}`))).toEqual({ route: r, vault: null });
  });
});

describe("vault prefix", () => {
  it("parses v/<id> before every route and strips it", () => {
    expect(parseRoute(new URL(`${ORIGIN}/app/v/abc/`))).toEqual({ route: { view: "home" }, vault: "abc" });
    expect(parseRoute(new URL(`${ORIGIN}/app/v/abc`))).toEqual({ route: { view: "home" }, vault: "abc" });
    expect(parseRoute(new URL(`${ORIGIN}/app/v/abc/note/A/B.md#h`))).toEqual({
      route: { view: "note", path: "A/B.md", heading: "h" },
      vault: "abc",
    });
    expect(parseRoute(new URL(`${ORIGIN}/app/v/abc/tags/project%2Fvault`))).toEqual({
      route: { view: "tag", tag: "project/vault" },
      vault: "abc",
    });
    expect(parseRoute(new URL(`${ORIGIN}/app/v/abc/tasks?status=done`))).toEqual({
      route: { view: "tasks", status: "done", folder: "" },
      vault: "abc",
    });
    expect(parseRoute(new URL(`${ORIGIN}/app/v/abc/account`))).toEqual({ route: { view: "account" }, vault: "abc" });
  });
  it("treats a bare v/ with no id as home with no vault", () => {
    expect(parseRoute(new URL(`${ORIGIN}/app/v/`))).toEqual({ route: { view: "home" }, vault: null });
  });
  it("routeToPath prefixes only when a vault is given", () => {
    expect(routeToPath({ view: "home" }, "abc")).toBe("/app/v/abc/");
    expect(routeToPath({ view: "home" }, null)).toBe("/app/");
    expect(routeToPath({ view: "tags" }, "abc")).toBe("/app/v/abc/tags");
    expect(routeToPath({ view: "note", path: "A/B.md" }, "abc")).toBe("/app/v/abc/note/A/B.md");
    expect(routeToPath({ view: "callback" }, "abc")).toBe("/app/callback"); // callback is never vault-scoped
  });
  it("round-trips every route with a vault", () => {
    const vault = "0a1b";
    const routes: Route[] = [
      { view: "home" }, { view: "note", path: "A/B.md", heading: "h#1" }, { view: "file", path: "A/map.png" }, { view: "edit", path: "A.md" },
      { view: "new", folder: "F" }, { view: "search", q: "x y", mode: "semantic" }, { view: "tags" },
      { view: "tag", tag: "a/b" }, { view: "tasks", status: "all", folder: "F" }, { view: "account" },
    ];
    for (const route of routes) {
      expect(parseRoute(new URL(`${ORIGIN}${routeToPath(route, vault)}`))).toEqual({ route, vault });
    }
  });
});
