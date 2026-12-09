# M2 Spec B: Web app as a complete human client (tags, tasks, account, raw editor, mobile)

Status: designed 2026-10-02 and built. Depends on Spec A (`list_notes`,
`list_tasks`, `complete_task`, `url`, `raw`), deployed 2026-10-02.

## Goal

Finish the web app's spec-section-3 list for a single-vault owner: tags, tasks,
account/settings (plan and usage) and connection management (which clients hold
tokens), with the editor editing the real note text and the layout usable on a phone.
After this spec the web app is the primary standalone client; Spec C (discovery assets)
and M3 (multi-vault, import) follow.

## Non-goals

Revoking a client's tokens (M7, with scopes), attachments (M5), source-modified
timestamps (M3), a framework (decision 7: dependency-free through M5), native apps.

## 1. Two small server additions

- **`list_tags`** (read-only, metered operation): from the cached graph, every tag with
  the number of notes carrying it, sorted by count descending then name, plus `total`
  notes that have at least one tag. Output `{ tags: Array<{ tag: string; count: number }>, total: number }`.
  Nested tags are reported as their full strings (`project/vault`); the web view groups
  by the first segment visually, the tool does not.
- **`list_clients`** (read-only, metered operation): the OAuth clients that hold a
  refresh token for the signed-in email. Output
  `{ clients: Array<{ clientId: string; name: string; scope: string; sessions: number; firstSeen: string; lastSeen: string; firstParty: boolean }> }`.
  Implemented by a new `ClientRegistryLike` dependency (`listClients(email)`) backed by
  `src/aws/oauth-clients.ts`: a filtered `Scan` of the OAuth table for `REFRESH#` rows
  with that email (the table holds tens of rows; a GSI arrives with M7), grouped by
  `clientId`; `name` is the `CLIENT#<id>` row's `clientName` when present, else for a
  CIMD URL id its host and path, else the id. The MCP role gains read access to the
  OAuth table and `OAUTH_TABLE` in its environment. No token values ever leave the
  server.

## 2. Routes and navigation

New routes in `app/web/router.ts`:

| Route | Path | View |
|---|---|---|
| `tags` | `/app/tags` | all tags |
| `tag` | `/app/tags/<encoded tag>` | notes with that tag |
| `tasks` | `/app/tasks?status=open|done|all&folder=<path>` | tasks |
| `account` | `/app/account` | account, usage, connected clients |

Navigation: a **view switcher** at the top of the left column (above "+ New note"):
three links `Notes` (home), `Tags`, `Tasks`, with the active one marked
(`aria-current="page"`). The account menu gains `Account & usage` above `Sign out`.
On narrow screens the switcher lives inside the tree drawer, so it stays reachable.

## 3. Views

**Tags** (`app/web/views/tags.ts`): a card per first-segment group (`project` holding
`project` and `project/vault`), each tag a chip with its count; click → `tag` route.
Empty state: "No tags yet". **Tag notes**: header `#tag · N notes`, rows from
`list_notes({ tag, sort: "modified", limit: 50 })` showing title, path, modified date and
open-task count; a "Load more" button while `nextCursor` is set; click → note route.

**Tasks** (`app/web/views/tasks.ts`): status chips `Open` / `Done` / `All` (route
query), an optional folder filter field (Enter applies, writes the query), rows grouped
by note (note title as group header, click → note) and within a note by heading. Each
row is a real `<input type="checkbox">` plus the task text; toggling calls
`complete_task(path, line, done, expect_text)`. Success: the row updates in place
(strikethrough when done) and the status line shows the usual indexing hint; the row
stays visible under the current filter until reload (no jumping lists).
`TASK_MISMATCH` → the row shows "This item changed; reload" with a reload link;
`ETAG_CONFLICT` → same message. "Load more" while `nextCursor` is set. Empty state per
status ("Nothing open", "Nothing done yet").

**Account** (`app/web/views/account.ts`): three cards. *Account*: signed-in email (from
the access token's `sub`), the plan name, a Sign out button. *Usage*: this month's
agent operations and semantic searches as `used / limit` with a progress bar (semantic
`limit: null` → "not limited on this plan"), the per-minute rate limit, the reset time,
and a line explaining that this web app's own calls are not counted. *Connected
clients*: one row per client with name, scope chips, sessions count, first and last
seen (relative), a "this app" badge for the first-party client; empty state "No AI
clients connected yet" with a link to the landing page's connect section; footnote
"Revoking a client arrives with scopes (M7); until then, sign out from the client
itself."

**Editor** (`app/web/views/edit.ts`): the textarea's initial value is `read_note.raw`
(full text, frontmatter byte for byte); the YAML reconstruction and its test are
removed. Reload-on-conflict uses `raw` too.

## 4. Mobile polish (≤ 639px, phone portrait)

- Opening a note from the tree closes the drawer.
- The view switcher and "+ New note" sit in the drawer header.
- Tags, tag-notes, tasks and account views are single column; task rows and chips have
  at least 44px touch targets.
- The header keeps the search field; the mode chips collapse to one toggle chip showing
  the active mode (tap cycles). Above 639px nothing changes.
- A Playwright run at 400×800 covers: open the drawer, pick a note (drawer closes),
  tasks view toggle, account view; screenshots saved under `docs/screenshots/app-mobile-*.png`
  when `WEB_E2E_SCREENSHOTS=1`.

## 5. Errors and states

Every view handles `AuthRequiredError` (sign-in prompt), `INDEX_UNAVAILABLE` (card
"Not ready yet, try again in a minute"), other `VaultToolError`s (card with code and
message), and loading skeletons, in the same shapes `search.ts` uses.

## 6. Testing

- Unit: router parse/build for the four routes (tag with `#`, space, `/`; tasks query
  defaults); pure helpers `groupTags(tags)`, `groupTasksByNote(tasks)`, `relativeTime(iso, now)`;
  tools tests for `list_tags` (counts, nested, sorting, empty) and `list_clients`
  (grouping, naming for DCR and CIMD ids, first-party flag, empty); CDK assertion for
  the OAuth table grant and env var.
- Playwright (harness gets a fake client registry and re-indexes after `complete_task`):
  tags view lists seeded tags and opens a tag's notes; tasks view lists seeded
  checkboxes, toggling one calls `complete_task` with the right line and shows done;
  account view shows plan `pro`, counters, and two fake clients; the editor's textarea
  equals the note's raw text including frontmatter; the mobile run above.
- Live (controller): deploy, sign in via magic link with the live browser walk
  extended for the four views, screenshots in `docs/screenshots/`, record in
  `docs/web-app.md`.

## Decisions recorded

- One account page (account + usage + clients) rather than three; fewer routes, same
  content.
- `list_clients` scans the small OAuth table rather than adding a GSI now (M7 adds it
  with revocation).
- Tasks are completed in place and never re-sorted until the next load, so a checkbox
  never moves under the finger.
- Mobile search mode becomes a single cycling chip below 640px; the tree drawer
  auto-closes on note open.
