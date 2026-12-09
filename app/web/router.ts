// Client-side router for the web app's single page: translates between the
// app's URL space (served under /app/*) and a small closed `Route` union,
// and drives `history.pushState`/`popstate` navigation. Pure aside from the
// `Router` class's use of `history`/`window`/`location` from its own
// instance methods (never at module load time), so `parseRoute`/`routeToPath`
// can be unit tested without a DOM.
//
// A note `path` (and a wikilink's `heading`, which is raw heading text, not
// a slug — see app/web/views/browse.ts) round-trips through the URL by
// percent-encoding each "/"-delimited segment independently with
// `encodeURIComponent`, so a path containing "/", "#", "?" or non-ASCII
// characters survives, and a literal "#" in a path is never confused with
// the heading fragment that follows it.

export type Route =
  | { view: "home" }
  | { view: "note"; path: string; heading?: string }
  | { view: "file"; path: string }
  | { view: "edit"; path: string }
  | { view: "new"; folder: string }
  | { view: "search"; q: string; mode: "text" | "semantic" }
  | { view: "tags" }
  | { view: "tag"; tag: string }
  | { view: "tasks"; status: "open" | "done" | "all"; folder: string }
  | { view: "account" }
  | { view: "callback" };

// Exported so src/core/urls.ts can mirror this exact encoding for the
// server-side noteUrl helper; test/core/urls.test.ts asserts they stay
// in step.
export function encodeSegments(path: string): string {
  return path
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/** `decodeURIComponent` throws on a malformed escape (a hand-typed
 * "/app/note/100%.md"); keep the raw text instead so parseRoute never throws
 * (it runs at boot, where a throw leaves a blank page). */
function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function decodeSegments(raw: string): string {
  return raw
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => safeDecode(segment))
    .join("/");
}

/** The part of `url.pathname` after the leading "/app" prefix, with any
 * leading/trailing slashes stripped (so "/app/", "/app" and "/app/x/" all
 * behave consistently). */
function appSubPath(url: URL): string {
  const pathname = url.pathname;
  const rest = pathname.startsWith("/app") ? pathname.slice(4) : pathname;
  return rest.replace(/^\/+/, "").replace(/\/+$/, "");
}

/** Strips a leading `v/<id>` segment (if present) from `sub`, returning the
 * decoded vault id (`null` when absent, or when the id itself is empty —
 * a bare "v/") alongside whatever remains for the ordinary route parse. */
function splitVault(sub: string): { vault: string | null; rest: string } {
  if (sub !== "v" && !sub.startsWith("v/")) return { vault: null, rest: sub };
  const afterV = sub === "v" ? "" : sub.slice(2);
  const slash = afterV.indexOf("/");
  const rawVault = slash === -1 ? afterV : afterV.slice(0, slash);
  const rest = slash === -1 ? "" : afterV.slice(slash + 1);
  return { vault: rawVault === "" ? null : safeDecode(rawVault), rest };
}

function parseRouteBody(sub: string, url: URL): Route {
  const slash = sub.indexOf("/");
  const head = slash === -1 ? sub : sub.slice(0, slash);
  const tail = slash === -1 ? "" : sub.slice(slash + 1);

  switch (head) {
    case "":
      return { view: "home" };
    case "callback":
      return { view: "callback" };
    case "note": {
      const path = decodeSegments(tail);
      const rawHeading = url.hash.startsWith("#") ? url.hash.slice(1) : "";
      if (rawHeading.length === 0) return { view: "note", path };
      return { view: "note", path, heading: safeDecode(rawHeading) };
    }
    case "file":
      return { view: "file", path: decodeSegments(tail) };
    case "edit":
      return { view: "edit", path: decodeSegments(tail) };
    case "new":
      return { view: "new", folder: decodeSegments(tail) };
    case "search":
      return {
        view: "search",
        q: url.searchParams.get("q") ?? "",
        mode: url.searchParams.get("mode") === "semantic" ? "semantic" : "text",
      };
    case "tags":
      // A tag is ONE URL segment (it may itself contain "/", e.g.
      // "project/vault"), so decode the raw remainder whole with
      // `safeDecode` rather than splitting it with `decodeSegments`.
      return tail === "" ? { view: "tags" } : { view: "tag", tag: safeDecode(tail) };
    case "tasks": {
      const s = url.searchParams.get("status");
      const status = s === "done" || s === "all" ? s : "open";
      return { view: "tasks", status, folder: url.searchParams.get("folder") ?? "" };
    }
    case "account":
      return { view: "account" };
    default:
      return { view: "home" };
  }
}

export function parseRoute(url: URL): { route: Route; vault: string | null } {
  const { vault, rest } = splitVault(appSubPath(url));
  return { route: parseRouteBody(rest, url), vault };
}

/** Rewrites a vault-less `/app/...` path (as produced by `routeToPathBody`)
 * to carry a `v/<vault>` prefix. `callback` is never vault-scoped (see
 * `routeToPath`), so this is never called for it. */
function withVaultPrefix(path: string, vault: string): string {
  const prefix = `/app/v/${encodeURIComponent(vault)}`;
  if (path === "/app" || path === "/app/") return `${prefix}/`;
  if (path.startsWith("/app/")) return `${prefix}/${path.slice("/app/".length)}`;
  return path;
}

function routeToPathBody(route: Route): string {
  switch (route.view) {
    case "home":
      return "/app/";
    case "callback":
      return "/app/callback";
    case "note": {
      const base = `/app/note/${encodeSegments(route.path)}`;
      return route.heading ? `${base}#${encodeURIComponent(route.heading)}` : base;
    }
    case "file":
      return `/app/file/${encodeSegments(route.path)}`;
    case "edit":
      return `/app/edit/${encodeSegments(route.path)}`;
    case "new":
      return `/app/new/${encodeSegments(route.folder)}`;
    case "search":
      return `/app/search?${new URLSearchParams({ q: route.q, mode: route.mode }).toString()}`;
    case "tags":
      return "/app/tags";
    case "tag":
      // One segment, encoded whole (never `encodeSegments`) so a "/" inside
      // the tag survives as a literal "%2F" rather than being read back as
      // a path separator.
      return `/app/tags/${encodeURIComponent(route.tag)}`;
    case "tasks": {
      if (route.status === "open" && route.folder === "") return "/app/tasks";
      const params = new URLSearchParams({ status: route.status });
      if (route.folder !== "") params.set("folder", route.folder);
      return `/app/tasks?${params.toString()}`;
    }
    case "account":
      return "/app/account";
  }
}

/** `vault`, when given, prefixes the path with `/app/v/<vault>/` — except
 * for `callback`, which is never vault-scoped (an OAuth redirect URI is
 * registered once, not per vault). */
export function routeToPath(route: Route, vault: string | null = null): string {
  const path = routeToPathBody(route);
  if (vault === null || route.view === "callback") return path;
  return withVaultPrefix(path, vault);
}

/** Thin wrapper over `history.pushState`/`popstate`; `parseRoute`/`routeToPath`
 * above do all the real work so they can be tested without a DOM. */
export class Router {
  /** Set by the currently-mounted view (the editor) to veto a browser
   * back/forward navigation when there are unsaved changes. Resolving
   * `true` lets the navigation proceed; `false` leaves the user on the
   * current view (the URL, already moved by the browser, is pushed back).
   * Cleared by main.ts's `renderRoute` on every navigation so a stale guard
   * never outlives the view that set it. */
  private leaveGuard: (() => Promise<boolean>) | null = null;
  private currentPath: string;
  /** The vault id currently held by the router, prefixed onto every path
   * `go()` builds; `null` means no vault prefix. Set explicitly (on boot,
   * and by the vault switcher) and kept in sync with the URL by
   * `start()`'s popstate handler. */
  private vault: string | null = null;

  constructor(private readonly onChange: (route: Route, vault: string | null) => void) {
    this.currentPath = typeof location !== "undefined" ? location.pathname + location.search + location.hash : "/app/";
  }

  setLeaveGuard(guard: (() => Promise<boolean>) | null): void {
    this.leaveGuard = guard;
  }

  setVault(vault: string | null): void {
    this.vault = vault;
  }

  getVault(): string | null {
    return this.vault;
  }

  /** `opts.query` appends search params onto the route's own URL (e.g. the
   * `new` route's filename, which the typed `Route` union has no field
   * for — see app/web/views/browse.ts's NOT_FOUND "Create this note"
   * button). It's folded into the SAME `pushState`/`replaceState` call, not
   * a follow-up one, so the URL `onChange`'s view reads from is already
   * complete the first time it runs. */
  navigate(route: Route, opts?: { replace?: boolean; query?: Record<string, string> }): void {
    // An in-app navigation (tree click, search, a wikilink, the brand link)
    // away from a guarded view asks the same question a back/forward does;
    // without this, clicking any note in the tree while editing silently
    // discarded unsaved changes. Views that leave on purpose (the editor's
    // Save/Cancel) clear the guard before navigating.
    const guard = this.leaveGuard;
    if (guard) {
      void guard().then((proceed) => {
        if (proceed) this.go(route, opts);
      });
      return;
    }
    this.go(route, opts);
  }

  private go(route: Route, opts?: { replace?: boolean; query?: Record<string, string> }): void {
    let path = routeToPath(route, this.vault);
    if (opts?.query) {
      const url = new URL(path, location.origin);
      for (const [key, value] of Object.entries(opts.query)) url.searchParams.set(key, value);
      path = url.pathname + url.search + url.hash;
    }
    if (opts?.replace) {
      history.replaceState(history.state, "", path);
    } else {
      history.pushState(history.state ?? {}, "", path);
    }
    this.currentPath = path;
    this.onChange(route, this.vault);
  }

  start(): void {
    window.addEventListener("popstate", () => {
      const newPath = location.pathname + location.search + location.hash;
      const guard = this.leaveGuard;
      if (!guard) {
        this.currentPath = newPath;
        const parsed = parseRoute(new URL(location.href));
        this.setVault(parsed.vault);
        this.onChange(parsed.route, parsed.vault);
        return;
      }

      const revertPath = this.currentPath;
      void guard().then((proceed) => {
        if (proceed) {
          this.currentPath = newPath;
          const parsed = parseRoute(new URL(location.href));
          this.setVault(parsed.vault);
          this.onChange(parsed.route, parsed.vault);
        } else {
          // Stay on the guarded view: the browser already moved
          // location.href to `newPath` before dispatching this event, so
          // push the previous URL back on top of it.
          history.pushState(history.state ?? {}, "", revertPath);
        }
      });
    });
  }
}
