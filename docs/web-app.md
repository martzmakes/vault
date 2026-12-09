# Vault web app

The signed-in owner's browser UI for the vault, served as static files from
`https://<PUBLIC_HOST>/app/`, with the landing page at `/`. It is a client of
the existing authorization server (`src/oauth/`) and the MCP endpoint (`/mcp`); it
changes neither. Design source: `design/vault/` (imported from the Claude Design
project; see `design/vault/README.md`).

## Layout of the code

| Path | What |
|---|---|
| `app/shared/vault-tokens.css` | The one token stylesheet. `scripts/build-tokens.ts` generates `src/generated/vault-tokens.ts` so the OAuth Lambda pages and the sandboxed MCP App viewer inline it; the static site bundles it. |
| `app/shared/` | `markdown.ts` (renderer, wikilinks, heading ids), `tree.ts` (`FolderTree`), `types.ts` (tool result shapes), `mcp-client.ts` (`VaultClient` over a `CallTool`, JSON-RPC 2026-07-28 envelope, structured error codes, refresh-on-401), `theme.ts`, `mark.ts`, `styles.css` (component classes). Shared by the viewer (`app/viewer/`) and the web app. |
| `app/web/` | The SPA: `main.ts` boot, `router.ts`, `shell.ts`, `status.ts`, `auth/pkce.ts`, `auth/session.ts`, `views/{browse,rail,edit,dialogs,search,signin,callback}.ts`, `oauth-client.json.ts` (the CIMD). |
| `app/landing/` | The landing page (`content.ts` holds the copy, rendered at build time). |
| `scripts/build-web.ts` | esbuild → `dist/web/` (`index.html`, `assets/landing-<hash>.*`, `app/index.html`, `app/assets/app-<hash>.*`, `app/oauth-client.json`, the SVG marks). `bin/app.ts` runs it before synth. |
| `lib/stack.ts` | `WebBucket` (private, OAC) behind the existing CloudFront distribution: default and `/app/*` behaviours → bucket with the `lib/cloudfront/spa-rewrite.js` viewer-request function; `/oauth/*`, `/.well-known/*` → OAuth Lambda; `/mcp*` → MCP Lambda. Two bucket deployments: hashed assets `public, max-age=31536000, immutable`, everything else `no-cache` with a `/*` invalidation. |

## Routes

`/app/` home · `/app/note/<path>[#heading]` · `/app/edit/<path>` · `/app/new/<folder>?name=<file.md>` · `/app/search?q=&mode=text|semantic` · `/app/callback` (OAuth redirect). Path segments are `encodeURIComponent`-encoded; the SPA rewrite serves `app/index.html` for every `/app/*` URI except `/app/assets/*` and the four static files.

## Auth

Authorization-code flow with PKCE (S256) in the browser. The client identity is the Client ID Metadata Document the app serves at `/app/oauth-client.json` (`client_name` "Vault Web", redirect `/app/callback`), so no registration step exists. Access token in memory only; refresh token in `sessionStorage["vault.refresh_token"]`; a 401 from `/mcp` triggers one refresh and retry; a failed refresh clears both tokens and shows the sign-in prompt; sign out clears both. Scope `mcp:read mcp:tools`, resource `/mcp`.

# Design extensions

The source design (`design/vault/`) covers the App Shell, the sign-in flow
screens, and the design-system component recipes, but is explicitly silent
on several states the real app needs (`design/vault/README.md` "Gaps the
design does not cover"). This doc records what Task 5 added, in the same
token system, and why.

## Signed-out `/app/` (`app/web/views/signin.ts`)

Adapted from sign-in flow screen **a** (`Vault Sign-in.dc.html`), but with a
single "Continue with email" button instead of an email-entry form: the web
app is a PKCE client of the existing authorization server, so the actual
email form lives on the OAuth server's own page a (`src/oauth/pages.ts`,
Task 4). Clicking the button calls `session.beginSignIn(returnTo)` directly.

Structurally this (and the callback screen below) follow the *implemented*
OAuth Lambda page pattern from `src/oauth/pages.ts` — a full-page
`background: var(--bg-0)`, a 56px top bar with the mark, and a centred
`max-width: 360px` column — rather than the `.dc.html` mockup's nested
"simulated browser window" card chrome, since that chrome is the design
canvas's way of showing a screen, not something to render as a UI element.

## `/app/callback` (`app/web/views/callback.ts`)

The loading state is screen **c** verbatim (three-row checklist: Link
verified / Session created / Redirecting). The design has no screen for "the
code exchange itself failed" — that failure state borrows screen **f2**'s
chrome (danger icon tile, mono error copy) but shows `completeSignIn`'s own
error message and a "Back to Vault" link to `/` instead of the OAuth
server's own invalid-request copy, since the two failure causes are
different (this one is the web app's own token exchange, not a malformed
authorize request the server rejected).

## App Shell gaps

- **Loading skeleton** (`renderNoteView`): a handful of pulsing
  `.skeleton-block` bars in the note's position while `read_note` is in
  flight, so navigation never shows a blank pane.
- **Errors**: a `.card` with the tool's `code` and `message` for any
  `VaultToolError`, a dedicated "Note not found" card with a "Create this
  note" button for `NOT_FOUND`, and the sign-in prompt itself for
  `AuthRequiredError` (session expired mid-browse).
- **Right rail loading/empty/error**: each of Backlinks/Outgoing/Related
  loads independently; a `None yet` row for an empty result, an inline error
  row otherwise, and `Index not ready` specifically for `INDEX_UNAVAILABLE`
  (per the brief's Review Focus and the rail's own data-testid hooks).
- **Empty folder / empty vault root**: already handled by
  `app/shared/tree.ts`'s `FolderTree` (`Empty folder` / `No notes yet` rows)
  from Task 2 — Task 5 doesn't add anything here, just exercises it through
  `startWebHarness({ seed: {} })` in `test/app/web.e2e.test.ts`.
- **Account menu / sign out**: not in the design at all. A 28px avatar
  button (initial from the access token's decoded `sub` claim, falling back
  to "V") opens a small menu (`.account-menu`, the same card/shadow recipe as
  everything else) with a single "Sign out" item that clears the session and
  reloads `/app/`.

## Narrow layout (below the design's own `min-width: 1080px` floor)

The App Shell screen declares `min-width: 1080px` and doesn't describe
anything narrower. Below 1080px:

- `.shell-header`/`.shell-body` collapse from `260px 1fr 300px` to a single
  column; the rail renders *under* the note instead of beside it (the main
  content area stops being narrower than the viewport, so the rail's three
  sections just continue in normal document flow below the note).
- The 260px folder tree becomes a slide-over panel (`position: fixed`,
  `transform: translateX(-100%)` when closed) toggled by a `☰` button in the
  header (`data-testid="tree-toggle"`, hidden above 1080px) — the same idea
  as the vault viewer's own `sidebar-collapsed` pattern (`app/viewer/
  main.ts`), adapted to a toggle button instead of auto-collapsing by
  viewport width, since the App Shell header has room for one.
- Below 640px the `⌘K` hint is dropped from the search field (no room) and
  the note's title/toolbar row stacks instead of staying side by side.
- Below 640px (`@media (max-width: 639px)`) the header's two search-mode
  chips (`search-mode-text`/`search-mode-semantic`) are hidden and a single
  cycling chip (`data-testid="search-mode-cycle"`) takes their place,
  showing the active mode and advancing to the other on each click — the
  same `setSearchMode`/re-run-with-`replace` behaviour as the two chips,
  just with one control instead of two side by side. Task rows, view-switcher
  links and tag chips get a 44px `min-height` (touch-target guidance), and
  the tags view's chip rows and the tasks view's controls row stack
  vertically instead of wrapping.
- Picking a note from the narrow-layout slide-over tree, or following a
  Notes/Tags/Tasks link in its header, closes the drawer (`Shell.closeTree()`)
  before navigating, so the tree never covers the view it just opened.

This is a design extension in the strict sense ("extend the design where it
is silent, in the same system") — no new tokens or component recipes, only a
media-query-driven layout for an existing set of elements.

## Harness notes (`test/app/web-harness.ts`)

- `test/mcp/fakes.ts`'s `FakeIndexStore`/`FakeVectorStore` are read-only
  fakes for the MCP server's own deps (`IndexStoreLike`/`VectorStoreLike`)
  with no mutation methods and private state, so they can't double as the
  indexer's `IndexerIndexStore`/vectors (which need `saveGraph`/
  `saveLexical`/`putSidecar`/`withRetry`/`put`/`delete`). Rather than change
  that shared helper (used by every MCP test), the harness defines its own
  `SharedIndexStore`/`SharedVectorStore` that satisfy both interfaces at
  once, so the MCP server's `deps.index`/`deps.vectors` and the indexer's
  `deps.index`/`deps.vectors` really are the same instances. `FakeVaultStore`
  needed no shim — it already satisfies both `VaultStoreLike` and
  `Pick<VaultStore, "read" | "exists">` as-is.
- The harness seeds its graph/lexical/sidecar state by running the real
  `indexNote` over every seeded path at startup (not by duplicating
  `test/mcp/fakes.ts`'s private `buildGraph`/`buildLexical` helpers, which
  aren't exported), and re-runs `indexNote`/`removeNote` after every
  `write_note`/`delete_note`/`move_note` tools/call, so the harness is
  exercising the production indexing code path end-to-end, not a parallel
  approximation of it.
- The static file server resolves a request against the real build output
  first and only falls back to `index.html` (app or landing) when nothing
  exists at that exact path — not by sniffing for a "." in the last path
  segment, since a note path like `/app/note/Projects/Walnut Coffee
  Table.md` has a "." in it too and would otherwise 404 as if it were a
  missing static file.
- `app/web/index.html`'s asset `<link>`/`<script>` hrefs are absolute
  (`/app/assets/...`) rather than relative: every `/app/*` route serves this
  same `index.html` at a deep path (e.g. `/app/note/Projects/...`), and a
  relative href would resolve against that path's "directory", not `/app/`.

## Bug fixes to earlier tasks' files found while writing the Playwright tests

`app/shared/mcp-client.ts`'s `createFetchCallTool` and `app/web/auth/
session.ts`'s `Session` both defaulted their injectable `fetchImpl` to the
bare global `fetch` reference. `fetch` is a method of the global object in
real browsers (it reads an internal slot of `this`), so a detached reference
called through `this.fetchImpl(...)` (session.ts) or a plain variable call
(mcp-client.ts, in strict-mode ESM) throws `TypeError: Failed to execute
'fetch' on 'Window': Illegal invocation`. Every existing unit test for both
files always passes an explicit `fetchImpl` mock, so this never surfaced
until Task 5's Playwright tests ran the real code path in a real browser.
Fixed by defaulting to `fetch.bind(globalThis)` instead — same behaviour,
just bound. No existing test asserted the un-bound default, so nothing else
changed.


## Known limitations and deliberate omissions

- **New note names get `.md` appended.** `write_note` only accepts `.md` paths, so the `new` route appends `.md` to a bare name ("Groceries" → "Groceries.md"); other extensions are not supported.
- **Consent permissions are static.** The design shows a "Write notes" toggle; the server has no scope model, so both permissions are listed and always granted.
- **No "Resend link" on Check your email.** The server has no resend route; the page omits the button the design shows.
- **The Lambda's magic-link callback keeps its 302**; the design's "Signing you in" interstitial is used for the app's own `/app/callback` page.
- **The viewer has no favicon** (its host CSP may block `data:` images); it carries the inline mark instead.
- **Rename has no Playwright case** (covered by a live walk). **Mobile-native layout** beyond the narrow fallback, offline editing, rich-text editing, multi-user sign-up and billing are out of scope per the spec.

## Landing refit and waitlist — 2026-10-02

The landing page then carried the product positioning of the time
("One brain for you and your AI."; replaced by the 2026-12 redesign), the planned pricing from `docs/pricing.md`,
and a waitlist form instead of sign-up; the beta owner's "Sign in" stays as a small link.
Signups POST to `/api/waitlist` (`src/waitlist/handler.ts`: honeypot, email validation,
5 per hour per viewer IP taken from `X-Forwarded-For`, conditional put, one SESv2
confirmation email, hashed IPs only) into a retained DynamoDB table; `npm run
waitlist:export` prints a CSV.

Verified live after deploy: the page copy and form render; a signup returned
`{ok:true}`, wrote the row and delivered the "You're on the Vault waitlist" email;
a repeat returned `{ok:true, already:true}` with no second
email; the honeypot returned 200 and stored nothing; an invalid address got 400; a foreign
`Origin` got 403; `GET` got 405. The first deploy keyed the rate limit on the CloudFront
edge address and never tripped; fixed to the viewer's `X-Forwarded-For` hop and re-verified.

## Spec B views (2026-10-02)

Routes grew beyond the set in "Routes" above: `/app/tags` (`view: "tags"`) and
`/app/tags/<tag>` (`view: "tag"`, `app/web/views/tags.ts`) for the all-tags and
one-tag-notes screens; `/app/tasks?status=open|done|all&folder=<folder>`
(`view: "tasks"`, `app/web/views/tasks.ts`) for the open-checkbox task list,
completed through `complete_task` with a per-row error on `TASK_MISMATCH`
instead of flipping anything optimistically; and `/app/account` (`view:
"account"`, `app/web/views/account.ts`) for the plan, `get_usage` bars and
`list_clients` (rendering independently of each other, so a `list_clients`
failure still leaves the usage card up). All three are listed in
`app/web/router.ts`'s `Route` union and `parseRoute`/`routeToPath`.

The folder tree's header carries a view switcher (`.view-switcher`,
`data-testid="view-notes"/"view-tags"/"view-tasks"`) alongside the tree
itself — plain `<a href>`s intercepted by `Shell`'s `wireViewSwitcher` so the
SPA routes them instead of reloading, with the matching link marked
`aria-current="page"` by `Shell.setActiveView` on every navigation. Account
has no link there (it hangs off the header's avatar menu instead), so
`setActiveView(null)` clears all of them when it's the active view.

The editor (`app/web/views/edit.ts`) now edits `read_note`'s `raw` field
directly: no reconstruction, no frontmatter parsing, byte-for-byte including
comments, quoting and key order. `renderEditView`'s only job is to load
`raw` into the textarea and, on save and on an etag-conflict "Reload", write
the textarea's value straight back as `write_note`'s `content` — an
unmodified save round-trips through the server unchanged. The old
dependency-free YAML writer (`reconstructRawContent`/`yamlValue`/
`yamlScalar`) is gone along with its test file, now that the server can hand
the view the real bytes instead of asking it to rebuild them.

Mobile polish: the folder tree's `onOpenNote` and the view switcher both
call `Shell.closeTree()` before navigating, so picking a note or a view from
the narrow-layout slide-over drawer always leaves it closed over whatever it
opened. Below 640px (`@media (max-width: 639px)` in `app/web/app.css`) task
rows, view-switcher links and tag chips get a 44px `min-height`; the tags
view's chip rows and the tasks view's controls row switch from wrapping to a
stacked column; the account page's definition-list grid drops to one column;
and the header's search-mode chips collapse from two side-by-side buttons
(`search-mode-text`/`search-mode-semantic`) to one cycling chip
(`data-testid="search-mode-cycle"`, wired in `Shell.wireSearch`) that shows
the active mode and advances to the other on each click, re-running an
in-flight query with `replace: true` exactly like the two chips do above
640px.
