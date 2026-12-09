# M2 Spec A: Query layer (list_notes, list_tasks, complete_task, url and raw fields)

Status: design approved by the owner 2026-10-02 and built. M2 was cut into three
specs, server first; this is the first.

## Goal

Give agents (and, in Spec B, the web app) scalable browsing primitives over a vault:
list notes recursively with filters, totals and cursors; list and complete checkbox
tasks; and carry a stable web URL on every result. Nothing here changes how notes are
stored or how existing tools behave on their success paths, except two additive fields.

## Non-goals

Due dates or any Obsidian Tasks plugin syntax (plain checkboxes are the target);
path-independent note ids (M3, with the multi-vault layout); any web view (Spec B);
discovery assets (Spec C); importing source mtimes (M3; this spec only exposes the field).

## 1. Index changes

### 1.1 Graph note fields

`GraphNote` (`src/core/types.ts`) gains:

| Field | Type | Source |
|---|---|---|
| `size` | number | S3 `ContentLength` of the note at index time |
| `modified` | string (ISO 8601) | S3 `LastModified` at index time |
| `sourceModified` | string \| null | object metadata `x-amz-meta-source-modified` when present (importers set it in M3), else null |
| `openTasks` | number | count of `- [ ]` items in the note |
| `doneTasks` | number | count of `- [x]` items in the note |

`VaultStore.read` (and `VaultStoreLike.read`, `FakeVaultStore.read`) returns
`{ content, etag, size, lastModified, metadata }` where `metadata` is the S3 user
metadata map (lower-cased keys without the `x-amz-meta-` prefix, as the SDK returns it).
Existing callers ignore the new members.

### 1.2 Tasks index

A new per-tenant object `tenants/<t>/index/tasks.json.gz`:

```ts
interface Task { line: number; text: string; done: boolean; heading: string | null; indent: number }
interface TasksIndex { version: 1; notes: Record<string, Task[]> }   // only notes with at least one task
```

`extractTasks(body: string, headings: Heading[]): Task[]` in `src/core/tasks.ts`: a task
is a line matching `^(\s*)[-*+] \[( |x|X)\] (.*)$` outside fenced code blocks
(``` or ~~~). `line` is 1-based within the body (same convention as `Heading.line`);
`text` is the trimmed remainder; `done` is true for `x`/`X`; `heading` is the text of the
nearest preceding heading or null; `indent` is the leading-whitespace length.

The indexer maintains the tasks index exactly as it maintains the lexical index
(`loadTasks`/`saveTasks` on `IndexerIndexStore` with ETag-conditional writes and
`withRetry`): upsert the note's task list (or delete the key when the note has none)
on index, delete on removal. Ordering: lexical → tasks → graph → sidecar, so the graph
write (which drives the MCP view cache) is still what makes a change visible.

### 1.3 Sidecar schema and backfill

`Sidecar` gains `schemaVersion: 2`. In `indexNote`, the "unchanged" short-circuit
becomes: unchanged only when `existingSidecar.etag === object.etag` AND
`existingSidecar.schemaVersion === CURRENT_SIDECAR_SCHEMA`. An old-schema sidecar with a
matching etag is reprocessed: parse, chunk, `diffChunks` (which finds nothing to embed
because every chunk hash is unchanged), lexical upsert, tasks upsert, graph upsert with
the new fields, sidecar rewritten at schema 2. No Bedrock call is made on that path; a
test asserts `embed` is not called.

`scripts/reindex.ts` (`npm run reindex -- [--tenant <id>] [--prefix <folder/>]`) lists
every `.md` under the tenant's vault prefix and sends one SQS message per note to the
index queue, shaped like an S3 `ObjectCreated:Put` notification (`Records[0].s3.object.key`
URL-encoded the way S3 encodes it, so `parseVaultKey` decodes it). The queue URL comes
from the `IndexQueueUrl` stack output. It prints the count sent. Running it twice is
harmless (the second pass short-circuits as unchanged).

### 1.4 MCP read side

`IndexStoreLike` gains `loadTasks(): Promise<{ index: TasksIndex | null; etag: string | null }>`
and `headTasksEtag()`. `src/mcp/vault-cache.ts` gains `getTasksView(tenantId, index)`
with the same 30-second ETag re-check as the graph view, cached separately so tools that
never touch tasks never load them. `FakeIndexStore` and the web harness's
`SharedIndexStore` implement both; the fake builds its tasks index from the seed with
`extractTasks`.

## 2. Tools

All three are registered in `src/mcp/tools.ts`, wrapped by `withMeter`, with the usual
structured errors. Paths in inputs go through `normalizeVaultPath`; a `folder` filter of
`""` or omitted means the whole vault.

### 2.1 `list_notes`

Input: `{ folder?: string, recursive?: boolean (default true), tag?: string, sort?: "path" | "modified" | "title" (default "path"), order?: "asc" | "desc" (default "asc" for path and title, "desc" for modified), limit?: number (default 50, max 200), cursor?: string }`.

Semantics: candidates are the graph's notes whose path is under `folder` (direct
children only when `recursive` is false); `tag` matches a note whose `tags` contains the
value exactly or as a parent of a nested tag (`project` matches `project/vault`), compared
case-insensitively and without a leading `#`. Sort by the chosen key with path as the
tie-break. `total` is the count after filtering. The cursor is `base64url(JSON{ offset, sort, order, folder, recursive, tag })`;
a cursor whose embedded filters differ from the call's arguments, or that fails to
decode, is `INVALID_CURSOR`. Because the view can change between pages, a page may
repeat or skip a note when the vault changed; the description says so.

Output: `{ notes: Array<{ path, title, tags, size, modified, sourceModified, openTasks, doneTasks, url }>, total, nextCursor: string | null }`.
Text: one line per note, `path — title (modified YYYY-MM-DD, N open tasks)`, headed by
`Notes under <folder or />: <page> of <total>` and a trailing `next cursor: …` line when
there is one.

### 2.2 `list_tasks`

Input: `{ status?: "open" | "done" | "all" (default "open"), folder?: string, tag?: string, limit?: number (default 50, max 200), cursor?: string }`.

Semantics: notes filtered as in `list_notes` (always recursive), then their tasks from
the tasks view filtered by status; order is by note path then line. Same cursor rules
(`INVALID_CURSOR`).

Output: `{ tasks: Array<{ path, line, text, done, heading, url }>, total, nextCursor }`.
`url` points at the note and its heading when there is one. Text: `- [ ] text — path (line N, under Heading)` per task with the same page header and cursor footer.

### 2.3 `complete_task`

Input: `{ path: string, line: number, done?: boolean (default true), expect_text?: string, if_match?: string }`.

Semantics: read the note (NOT_FOUND if missing); locate `line` in the body (1-based,
after frontmatter, same convention as the parser); if that line is not a checkbox item,
or `expect_text` is given and differs from the item's trimmed text, return
`TASK_MISMATCH` with `{ path, line, currentText }` (`currentText` null when the line is
not a task). Otherwise rewrite the marker to `[x]` (or `[ ]` when `done: false`), leaving
every other byte of the note untouched (frontmatter block included, byte for byte), and
write with `if_match` when given, else with the etag just read (so a concurrent edit
between read and write is an `ETAG_CONFLICT`, never a lost update).

Output: `{ path, line, done, text, etag, index: indexQueued() }`. Text: `Marked "<text>" done in <path> (line N, etag …). Search and link tools reflect this change within about a minute; call get_index_status to confirm.`

Metering: `complete_task` is `{ readOnly: false, kinds: ["operation"] }`; the two list tools are read-only operations.

### 2.4 `url` and `raw`

`src/core/urls.ts`: `noteUrl(publicHost, path, heading?)` →
`https://<host>/app/note/<encoded path>` plus `#<encodeURIComponent(heading)>` when a
heading is given, where the path is encoded segment by segment exactly as
`app/web/router.ts`'s `encodeSegments` does. A test imports both and asserts parity on
paths with spaces, `#`, `%`, unicode and nested folders. `PUBLIC_HOST` comes from the
environment, as elsewhere; when unset (unit tests), `url` is still produced with the host
the test sets.

`url` is added to: `read_note` (note URL; with `heading` when the call asked for one),
`search_text` and `semantic_search` results (note + heading when the hit has one),
`list_notes` and `list_tasks`. `raw` is added to `read_note`: the complete original
object text, frontmatter included. Both are additive; every existing assertion on these
tools' output keeps passing.

## 3. Errors and metering

New codes in `handleToolError`/`toolError`, documented in `docs/client-config.md` and
added to the web client's `VaultErrorCode` union:

| Code | Fields | When |
|---|---|---|
| `INVALID_CURSOR` | `cursor` | The cursor does not decode or was issued for different filters |
| `TASK_MISMATCH` | `path`, `line`, `currentText` | The line is not a checkbox item, or `expect_text` differs |

`INVALID_ARGUMENT` covers `limit` out of range and unknown `sort`/`status` values the
schema cannot express (the zod schemas express most of them; the handler clamps nothing
silently).

## 4. Documentation and discovery

`docs/architecture.md` section 7 (tool table) and a new paragraph in section 8 (tasks
index, sidecar schema, backfill); `docs/client-config.md` (errors, a "Browsing at scale"
paragraph with the cursor contract); `README.md` try-list lines for `list_notes` and
`list_tasks`; landing tool cards for the three tools (test list updated);
`scripts/e2e.ts` criteria for `list_notes` totals and `list_tasks`; `docs/deploy.md` for
`npm run reindex` after this deploy.

## 5. Testing

- `test/core/tasks.test.ts`: checkbox variants (`-`, `*`, `+`, `[x]`, `[X]`), indentation,
  nearest heading, lines inside fences ignored, line numbering after frontmatter.
- `test/core/urls.test.ts`: parity with the router's encoding; heading anchors.
- `test/indexer/handler.test.ts`: new graph fields; tasks index upsert/delete; old-schema
  sidecar with matching etag is reprocessed without `embed`; new-schema unchanged
  short-circuits.
- `test/aws/vault-store.test.ts`: `read` returns size, lastModified, metadata.
- `test/mcp/tools.test.ts`: `list_notes` (recursive and direct, tag incl. nested, each
  sort and order, totals, two-page walk with a cursor, `INVALID_CURSOR` on tampering and
  on filter change, `limit` bounds); `list_tasks` (status filter, folder, totals, paging,
  url with heading); `complete_task` (done, reopen, `expect_text` mismatch, non-task line,
  NOT_FOUND, etag conflict, frontmatter preserved byte for byte, index hint); `url` on
  `read_note` and both searches; `raw` on `read_note`; metering kinds of the three tools.
- `test/app/landing.test.ts`: tool ids.
- Live (controller): deploy, `npm run reindex`, then `list_notes` total equals the vault's
  note count, `list_tasks` finds the project checklists, `complete_task` round-trips
  on a scratch note (created and deleted by the probe), `read_note` carries
  `url` and `raw`. Record in the live verification record.

## 6. Rollout

Deploy; run `npm run reindex` once per tenant (one message per note; the
indexer processes them without Bedrock calls, so minutes, not hours); verify. Until the
backfill finishes, `list_notes` shows `size`/`modified` as `0`/epoch for notes not yet
reprocessed and `list_tasks` only sees reprocessed notes; the tool descriptions do not
need to say this because it is a one-time migration.

## Decisions recorded

- Read from the graph, not S3 listings (owner approved 2026-10-02).
- Tasks in a separate index object so the graph (reloaded on every note change) stays small.
- Tasks are checkboxes only; `list_tasks` + `complete_task`, no due dates (owner).
- Cursors are stateless and filter-bound; pages are not snapshot-isolated.
- `complete_task` edits one marker and nothing else, and always writes conditionally.
