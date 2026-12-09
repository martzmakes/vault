# Vault: Architecture

Status: written 2026-09-27 as the design before any code existed, then updated
section by section as features shipped (the dated headings). Where this document and
the code disagree, the code is right. Target region: us-east-1.

## 1. Goal

Expose an Obsidian vault stored in S3 to remote MCP clients (Claude, ChatGPT, other MCP-compatible agents) with file operations, lexical search, semantic search, RAG, and Obsidian-aware link navigation. Single tenant for the POC, with a layout and security model that extend to multiple tenants. No always-on infrastructure.

## 2. Where this design departs from the brief

The brief asked that conflicts with AWS reality be documented rather than worked around. There are four.

| Brief assumption | Finding | Decision |
|---|---|---|
| Use S3 Files where filesystem semantics help | Lambda can only mount S3 Files from inside a VPC with mount targets. Writes reach S3 after 60 seconds of write inactivity. Verified against AWS docs by two skeptics. | Not used. See ADR 0001. |
| Cognito/OAuth for authentication | Cognito has no dynamic client registration and no client ID metadata document support. It works only with a manually pre-registered client ID, and there are unresolved reports of PKCE failures caused by its discovery document. Verification was split. | Custom OAuth server adapted from the author's earlier projects. See ADR 0004. |
| API Gateway or Function URL | API Gateway HTTP API has a hard 30 second integration timeout and its JWT authorizer cannot return the 401 header MCP requires. | Lambda Function URL behind CloudFront. See ADR 0003. |
| "Without requiring a database server" | The OAuth server needs small transactional state (authorization codes, refresh tokens). | DynamoDB on-demand for OAuth state only. It is serverless and costs nothing when idle. Vault metadata stays in S3. |

## 3. Architecture

```mermaid
flowchart TB
    subgraph Clients
        C1[Claude]
        C2[ChatGPT]
        C3[Other MCP clients]
    end

    CF[CloudFront<br/>custom domain]
    WEB[("Static site bucket<br/>landing page + /app/* SPA<br/>OAC, SPA-rewrite function")]

    subgraph Compute["Lambda, arm64, Node.js 22, no VPC"]
        OA[OAuth Lambda<br/>discovery, authorize, token]
        MCP[MCP Lambda<br/>stateless JSON over HTTP]
        IDX[Indexer Lambda]
    end

    DDB[(DynamoDB on-demand<br/>OAuth codes and refresh tokens)]
    STS[STS AssumeRole<br/>session tag TenantID]

    subgraph Data["Per-tenant data, per vault"]
        S3V["S3 vault prefix<br/>tenants/{tenantId}/vaults/{vaultId}/vault/**"]
        S3I["S3 index prefix, same bucket<br/>tenants/{tenantId}/vaults/{vaultId}/index/**"]
        VEC["S3 Vectors<br/>one index per tenant, key-prefixed and filtered per vault"]
    end

    Q[SQS queue + DLQ]
    BR[Bedrock<br/>Titan Embeddings V2]

    C1 & C2 & C3 -->|HTTPS, Bearer token| CF
    CF -->|/.well-known, /oauth/*| OA
    CF -->|POST /mcp| MCP
    CF -->|/, /app/*| WEB
    OA --> DDB
    MCP -->|verify token, derive tenantId| STS
    STS -.->|tenant-scoped credentials| MCP
    MCP -->|read, write, list, move, delete| S3V
    MCP -->|load lexical index and link graph| S3I
    MCP -->|QueryVectors| VEC
    MCP -->|embed query, generate answer| BR
    S3V -->|ObjectCreated, ObjectRemoved on .md| Q
    Q --> IDX
    IDX -->|read note| S3V
    IDX -->|sidecar, graph, lexical index| S3I
    IDX -->|embed changed chunks| BR
    IDX -->|PutVectors, DeleteVectors| VEC
```

## 4. Components

| Component | Responsibility | Depends on |
|---|---|---|
| CloudFront distribution | Stable custom domain for the OAuth issuer and MCP endpoint. Forwards the `Authorization` header using the managed `AllViewerExceptHostHeader` origin request policy. Caching disabled. | ACM certificate, existing Route 53 zone |
| OAuth Lambda | Protected resource metadata, authorization server metadata, authorize, token, client ID metadata document resolution, refresh rotation | DynamoDB, signing secret in SSM Parameter Store |
| MCP Lambda | Verifies the bearer token, derives `tenantId` from it, obtains tenant-scoped credentials, runs tools | STS, S3, S3 Vectors, Bedrock |
| Indexer Lambda | Parses changed notes, maintains sidecars, link graph, lexical index and vectors | SQS, S3, S3 Vectors, Bedrock |
| Static site bucket | Serves the landing page (default behavior) and the `/app/*` single-page app as hashed static assets from a private S3 bucket (OAC, no public access). A CloudFront Function rewrites `/` to the landing page and every `/app/*` route that isn't a real static file (a hashed asset under `/app/assets/`, or one of the app's fixed top-level files) to the SPA shell's `index.html`, so a hard refresh or a direct/shared deep link into the client-side router survives. | CloudFront origin access control, `scripts/build-web.ts` output (`dist/web`) |
| `vault-core` library | Pure TypeScript: Obsidian parsing, chunking, chunk IDs, link resolution, path validation. No AWS calls, so it is unit-testable in isolation. | none |

## 5. Storage layout

A tenant holds one or more vaults (added 2026-10-02). Every object key and vector key
carries the vault id, so adding or migrating a vault never touches another vault's
data:

```
s3://{bucket}/tenants/{tenantId}/vaults/{vaultId}/vault/**                 notes and attachments, as in Obsidian
s3://{bucket}/tenants/{tenantId}/vaults/{vaultId}/index/notes/{id}.json    per-note sidecar
s3://{bucket}/tenants/{tenantId}/vaults/{vaultId}/index/graph.json.gz      vault-wide metadata and outgoing links
s3://{bucket}/tenants/{tenantId}/vaults/{vaultId}/index/lexical.json.gz    serialized MiniSearch index
S3 Vectors: bucket {vectors-bucket}, index "t-{tenantId}", keys "{vaultId}:{chunkId}"
```

`src/core/paths.ts`'s `vaultKey(tenantId, vaultId, kind, path)` is the only place that
builds these keys (it replaced the earlier `tenantKey`, which had no vault segment);
nothing else in the codebase concatenates a `tenants/` prefix. Index objects still end
in `.json` or `.json.gz`, and the event notification still filters on the `.md`
suffix, so index writes cannot trigger the indexer.

**Vectors stay in one index per tenant rather than one per vault**, to avoid adding an
IAM ARN per vault (see §10). Every vector's key is prefixed `{vaultId}:` on put and
delete, and its metadata carries `vault: {vaultId}`. `semantic_search` (and every other
`QueryVectors` call) always filters on `vault`, combined with the optional `path`
filter through `$and`, so one vault's query can never surface another vault's chunk
even though both share the same index.

**Vault registry** lives in the same `TenantsTable` as plans and usage counters (§14):

| Row | Fields | Purpose |
|---|---|---|
| `pk = TENANT#<t>`, `sk = VAULT#<vaultId>` | `{ vaultId, name, createdAt, updatedAt }` | One row per vault on the tenant |
| `pk = TENANT#<t>`, `sk = META` | existing plan/metering fields, plus `defaultVaultId: string \| null` | Which vault a tool call uses when it passes no `vault` argument |

Vault ids are `crypto.randomUUID()`. Names are 1 to 64 characters after trimming and
unique per tenant, compared case-insensitively.

**Per-note sidecar** (`{id}` is the SHA-256 of the note path):

```json
{
  "path": "Projects/Thornrail.md",
  "etag": "\"9b2c...\"",
  "title": "Thornrail",
  "aliases": ["Train Defense"],
  "tags": ["gamedev", "godot"],
  "frontmatter": { "status": "active" },
  "headings": [{ "level": 2, "text": "Swarm performance", "slug": "swarm-performance" }],
  "outlinks": [{ "target": "Godot", "heading": null, "embed": false, "resolved": "Resources/Godot.md" }],
  "attachments": ["Files/thornrail-map.png"],
  "chunks": [{ "id": "c_4f1a...", "headingPath": "Thornrail > Swarm performance", "hash": "sha256:..." }]
}
```

Backlinks are not stored. They are computed by inverting `outlinks` from `graph.json.gz` when the MCP Lambda loads it, which keeps a single writer for each fact.

## 6. Obsidian awareness

| Concept | Handling |
|---|---|
| YAML frontmatter | Parsed for metadata. On write, the original text is preserved byte for byte; the server never re-serialises YAML. |
| `[[wikilinks]]`, `[[note\|alias]]` | Extracted outside code blocks. Resolved the way Obsidian does: exact path, then note name, then alias. On ambiguity within a tier: a candidate that has the link's `#heading`, then one in the linking note's folder, then the shortest path, then alphabetical. |
| `[[note#heading]]`, `[[note#^block]]` | Heading stored with the link. `read_note` accepts a heading and returns that section. |
| `![[embeds]]` | Recorded as links with `embed: true`. Non-Markdown targets are listed as attachments. |
| Headings | Used for chunk boundaries and citations. |
| `#tags` | Inline and frontmatter tags merged, nested tags kept (`#a/b`). Code blocks excluded. |
| Aliases | From frontmatter `aliases`. Used in link resolution and lexical search. |

## 7. MCP tools

All paths are relative to a vault root within the authenticated tenant. No tool
accepts a tenant identifier; the tenant comes only from the token, as it did before multiple vaults.

A tenant may hold several vaults (§5). Every tool below except `get_usage`,
`list_clients`, `list_vaults` and `create_vault` takes an optional `vault` argument: a
vault id, or a vault name matched case-insensitively, from `list_vaults`. Omitted, it
resolves to the tenant's `defaultVaultId`, then to the tenant's one vault if it has
exactly one, else the call fails with `VAULT_NOT_FOUND` naming `list_vaults`. The web
app resolves the same way from its own `/app/v/<vaultId>/...` URL prefix.

| Tool | Behaviour |
|---|---|
| `list_directory(path)` | `ListObjectsV2` with delimiter. Returns folders and notes. |
| `read_note(path, heading?)` | Returns content, parsed frontmatter, ETag, `modified` (the object's last-write time) and `sourceModified` (from `write_note`'s `source_modified`, or `null`), a stable `url` to the note in the web app, `raw` (the unparsed file bytes), and `writtenBy` (the client id of the last write made through the server, from the object's `written-by` metadata, or `null`). |
| `write_note(path, content, if_match?, source_modified?)` | Conditional `PutObject`. `if_match` gives optimistic concurrency; omitted means create or overwrite. `source_modified` (ISO 8601, e.g. from an import) is stored as object metadata and surfaced by `read_note`; a write that omits it clears any value an earlier write stored. |
| `append_note(path, text, heading?, if_match?)` | Reads the note, adds `text` on its own line(s) at the end (or at the end of one heading's section) and writes it back under the etag it read. Creates the note when it does not exist and no `heading` is given. With no `if_match`, a concurrent write between the read and the write is retried against the new content (up to four attempts), so several clients can append to one log. |
| `edit_note(path, old_text, new_text, replace_all?, if_match?)` | Replaces an exact passage. `old_text` must occur exactly once unless `replace_all` is set; otherwise nothing is written and `EDIT_MISMATCH` carries `matches`. Etag-guarded. |
| `delete_note(path)` | `HeadObject`, then `DeleteObject`; `NOT_FOUND` when there is no note at the path (an S3 delete alone succeeds on a missing key). The bucket is versioned, so deletes are recoverable. |
| `move_note(from, to)` | `CopyObject` then `DeleteObject`, for a note or an attachment (a note stays `.md`, an attachment stays a non-`.md` file); `NOT_FOUND` when the source does not exist. Returns the moved note's new `url` and reports notes whose links now point at the old path; does not rewrite them in the POC. |
| `search_text(query)` | Lexical search over titles, aliases, tags, headings and body. Exact phrases are confirmed against note content. |
| `semantic_search(query, top_k?)` | Embeds the query, runs `QueryVectors`, returns chunks with citations. |
| `get_backlinks(path)` | From the inverted link graph; `index.status` says whether the target is indexed, pending, or absent. |
| `get_outgoing_links(path)` | From the link graph, with resolved targets and unresolved links flagged. A note the graph has not reached yet is resolved live from its content and flagged `index.status: "pending"`. |
| `get_index_status(path, etag?)` | `HeadObject` on the note plus its sidecar: `indexed` when the sidecar's etag matches the object, `pending` when a write or delete has not been indexed yet, `superseded` when the given etag is no longer current, `absent` when neither exists. The etag `write_note` returns is the operation id. |
| `get_related_notes(path)` | Combines shared links, shared tags, and vector similarity of the note's chunks. |
| `list_notes(folder?, recursive?, tag?, sort?, order?, limit?, cursor?)` | Reads the graph index. Filters by folder and tag, sorts by path, modified time or title, and pages with an opaque cursor; each result carries totals and a stable `url`. |
| `list_tasks(status?, folder?, tag?, limit?, cursor?)` | Reads the tasks index. Always recursive, ordered by note path then line; filters by open/done/all status, folder and tag, and pages the same way as `list_notes`. |
| `complete_task(path, line, done?, expect_text?, if_match?)` | Toggles one checkbox line (done by default, or reopened with `done: false`) by the body-relative line number `list_tasks` reports, then writes the note back with an etag-guarded `PutObject`. `expect_text` refuses the write if the line's text no longer matches. |
| `list_tags()` | Reads the graph index. Every tag in the vault with the number of notes carrying it, most used first. |
| `list_clients()` | Scans the OAuth table's `REFRESH#` rows for the signed-in email, grouped by client id, with a `firstParty` flag; never returns token values. |
| `list_vaults()` | Lists the tenant's vaults from the registry (§5), each with `id`, `name`, `createdAt` and `isDefault`, sorted by name. |
| `create_vault(name, make_default?)` | Creates a vault row (name 1 to 64 characters, unique per tenant case-insensitively). The tenant's first vault becomes the default automatically; pass `make_default` to switch any later one. Limited by plan (`maxVaults`: Free 1, Personal 5, Pro 25) unless the tenant is unmetered. |
| `import_begin(filename?)` | Returns a presigned PUT URL to upload a zip to, plus the `jobId` to pass to `import_commit`. |
| `import_commit(job_id)` | Validates the uploaded zip's size and queues it for background unpacking. |
| `export_begin()` | Queues a background zip export of the whole vault. |
| `get_job_status(job_id)` | An import or export job's status and counts; a finished export also carries a time-limited `downloadUrl`. |
| `list_jobs(limit?)` | The tenant's recent import/export jobs, newest first; pass `vault` to see only that vault's. |
| `list_attachments(folder?, recursive?, limit?, cursor?)` | The recursive, filterable, paged view of every non-`.md` object in the vault, from a per-vault listing cached 30 seconds; each result carries size, modified time, content type and a download url. |
| `get_attachment_url(path, from?)` | A 15-minute presigned download url for an attachment, resolved by exact path or by a bare filename the way Obsidian resolves an embed (§7a). Counted against the month's egress fair use. |
| `read_attachment(path, from?)` | An attachment inline, up to 4 MB: an MCP image content block for PNG/JPEG/GIF/WebP, base64 for everything else; `TOO_LARGE` above the cap. Counted against the month's egress fair use. |
| `begin_attachment_upload(path, size, content_type?)` | A presigned POST (exact key, content type, `content-length-range` bound to `size`) for an attachment too large to send inline, after the plan's per-file and storage caps are checked. |
| `write_attachment(path, base64, content_type?)` | Create or overwrite a small attachment, up to 4 MB, from base64, after the plan's per-file and storage caps are checked. |
| `delete_attachment(path)` | Delete an attachment (not a note) by its exact path. |

The server sends an `instructions` paragraph on initialize (`src/mcp/instructions.ts`); it is also published at `/llms.txt`.

**Who wrote a note**: every write through the MCP server (`write_note`, `append_note`,
`edit_note`, `complete_task`) stores the caller's OAuth client id as `written-by`
object metadata. The web app's writes carry the web app's own client id. Because the
bucket is versioned, each stored version keeps the author of that version. Imports
and writes made before 2026-11-20 carry none, and `read_note` returns `writtenBy: null`
for them.

**Citation shape**, returned by the search tools:

```json
{ "path": "Projects/Thornrail.md", "heading": "Swarm performance", "excerpt": "…", "score": 0.83 }
```

The server calls no generation model (the question-answering tool and its Bedrock
Converse call were removed 2026-10-02; see ADR 0009): clients synthesise answers
themselves from `semantic_search`/`get_related_notes` results.

## 7a. Attachments (added 2026-10-04)

No new storage: an attachment is any non-`.md` object already under a vault's `vault/`
prefix (§5). Uploads go one of two ways: `write_attachment` sends up to 4 MB inline as
base64, and `begin_attachment_upload` hands back a presigned POST (exact key, content
type, a `content-length-range` condition bound to the declared size) for anything
larger, valid up to an hour. Downloads are presigned GET links valid 15 minutes
(`get_attachment_url`, served with the extension's content type and, for SVG/HTML/XML,
as a download), or an inline read up to the same 4 MB cap (`read_attachment`,
an MCP image content block for image types). A bare `![[name.png]]` reference resolves
the way Obsidian resolves an embed: the exact path first, then among same-named
attachments the one in the linking note's folder, else the shortest path, then
alphabetically. Storage used (the plan's attachment-storage cap and `get_usage`'s
`attachmentStorage` figure) is computed by summing every non-`.md` object's size across
the tenant's vaults, not a maintained counter, cached 5 minutes and invalidated by this
container's own writes and deletes. Egress (a download link issued or an inline read
served) is metered by object size through the `egressBytes` counter (§14).

## 8. Indexing pipeline

1. S3 emits `ObjectCreated` or `ObjectRemoved` for keys under `tenants/` ending in `.md`.
2. The event goes to SQS. Failures retry, then land in a dead-letter queue.
3. The indexer derives `tenantId` and `vaultId` from the object key
   (`tenants/<t>/vaults/<v>/vault/<path>`), which S3 produced, and assumes the
   tenant-scoped role. A key outside `vaults/<v>/vault/` (an old-layout key, or
   anything under a vault's `index/` prefix) does not match and is ignored.
4. It reads the note and the existing sidecar, and skips the note if the ETag is unchanged.
5. It chunks at heading boundaries. A section longer than the chunk limit (6,000 characters) is split at paragraph boundaries, and a single paragraph that is still too long is hard-split at line breaks, then sentence ends, then a fixed length. Very short sections merge into their parent. As a last line of defence, `embedTexts` truncates any input to 8,000 characters.
6. It hashes each chunk and embeds only chunks whose hash is new.
7. It writes changed vectors with `PutVectors` and removes vanished chunk IDs with `DeleteVectors`.
8. It updates `lexical.json.gz`, then `graph.json.gz`, using `If-Match` and retrying on HTTP 412. It writes the sidecar last, so a failure at any earlier step makes the SQS retry redo the whole note instead of short-circuiting on the ETag.
9. For `ObjectRemoved`, it first checks whether the key exists. If it does, the event is stale (the queue is unordered) and is skipped; the `ObjectCreated` event for the current object covers it.

**Link resolution**: when a note is added, changed or removed, other notes' links are re-resolved if they are unresolved, point to a path no longer in the graph, point to the changed note, or could match it by path, basename or alias. A removed note's backlinks therefore fall through to another match, such as the new path after a move, instead of becoming unresolved.

**Frontmatter**: parsing never throws. Malformed YAML, an unsupported fence language such as `---toml`, and `---js` (whose evaluating engine is disabled) all yield empty frontmatter and the whole text as the body, with `frontmatterError` set.

**Chunk ID**: `c_` + SHA-256 of `path`, `headingPath` and the ordinal among same-named headings. The ID is stable when content changes, so an edit overwrites the same vector key.

**Moves**: the indexer sees a delete and a create. For chunks whose content hash matches a chunk from the deleted note, it copies the existing vector under the new key instead of calling Bedrock.

**Consistency**: file operations are strongly consistent. Search and link graph lag a write by a few seconds. `write_note` says so in its response.

**Tasks index and graph note fields**: each graph note also carries `size`, `modified`, `sourceModified`, `openTasks` and `doneTasks`, so `list_notes` can sort and summarise without a second read. Checkbox lines (`- [ ]`/`- [x]`) are extracted alongside the graph note into a parallel tasks index (`tasks.json.gz`), keyed by note path, each task carrying its body-relative line number, text, done state and enclosing heading; a note with no checkboxes and no prior entry is skipped rather than written. `list_tasks` reads this index directly instead of re-parsing every note on every call.

**Events**: every `note.changed` webhook payload (§10a) carries `vault`, the vault id the change happened in, so a subscriber watching more than one vault can tell them apart.

**Schema backfill**: the sidecar's `schemaVersion` records which of the above fields it has. The indexer restamps a note whenever `schemaVersion` is not the current value, even if the note's own ETag is unchanged, so the size/modified/task-count/tasks-index fields backfill without a real edit and without calling Bedrock (chunk hashes are unchanged, so no re-embedding happens). `npm run reindex` (`scripts/reindex.ts`) drives this for an already-deployed tenant: it lists every note under the tenant's vault prefix and re-queues one synthetic `ObjectCreated` SQS message per note, so the indexer's normal schema-backfill path does the rest. It never writes to S3 (it lists the vault prefix and sends SQS messages) and is safe to run repeatedly; a note whose content did not change gets no `note.changed` webhook.

## 8a. Jobs (import/export) (added 2026-10-03)

`import_begin`, `import_commit` and `export_begin` (§7) hand off to a separate
`JobsFunction` Lambda fed by its own `JobsQueue`, the same shape as the
indexing pipeline but on a longer, 15-minute-class timeout, since a large
zip can take longer than a tool call's own budget:

1. `import_begin` presigns a PUT to `tenants/<t>/vaults/<v>/imports/<jobId>.zip`
   and writes a `JOB#<jobId>` row (`uploading`) to `TenantsTable`; the
   browser or client PUTs the zip straight to S3.
2. `import_commit` checks the upload's size against the 2 GB zip cap, flips
   the row to `queued`, and sends a message (`tenantId`, `vaultId`, `jobId`,
   `type`) to `JobsQueue`. `export_begin` queues the same way, with no
   upload step.
3. `JobsFunction` assumes the tenant-scoped data role, like the MCP and
   indexer functions, flips the row to `running`, and either unpacks the
   zip (`src/jobs/import.ts`) or packs one (`src/jobs/export.ts`), updating
   the row's `counts` as it goes.
4. On success the row flips to `done` (an export's zip becomes
   downloadable); on failure it flips to `failed` with an `error`, the zip
   (if any) is tagged `ephemeral=true` and the temp file removed, and the
   error is rethrown once so the message redelivers and, after repeated
   failure, dead-letters (`JobsQueueDlq`) instead of retrying forever. A
   job still running 30 seconds before the Lambda's 15-minute deadline is
   marked `failed` ("timed out") first, since a killed invocation never
   reaches that error path; its redelivery then sees `failed` and skips.

**Import rules** (`src/jobs/import.ts`, `decideEntry`): a zip whose entries
all sit under one folder containing `.obsidian/` has that vault folder stripped (a plain folder is kept); entries under
`__MACOSX/` or a dot segment, and entries with an invalid path, are skipped
and counted, never written; a note over 50 MB is skipped; on the Free plan
every attachment is skipped (text only); on a paid plan an attachment over
its `maxFileSizeBytes` is skipped. Each written note's `source-modified`
object metadata comes from the zip entry's own modified time, the same
field `write_note`'s `source_modified` sets and `read_note` returns as
`sourceModified`.

**Export** (`src/jobs/export.ts`) streams every object under the vault
prefix into a zip, dating each entry from its `source-modified` metadata
(falling back to the object's own last-write time), so re-importing an
export round-trips the original dates.

**Keys and lifecycle**: both import and export zips live under a vault's
own prefix, never under `vault/` itself —
`tenants/<t>/vaults/<v>/imports/<jobId>.zip` and
`tenants/<t>/vaults/<v>/exports/<jobId>.zip` — tagged `ephemeral=true` so a
bucket lifecycle rule removes them after 2 days regardless of whether the
job succeeded. `VaultBucket`'s CORS rule allows a browser `PUT` from
`https://<publicHost>` so the web app can upload directly to a presigned
URL. Job rows carry a 7-day TTL in `TenantsTable`.

## 9. Authentication and tenant identity

1. The client discovers the authorization server from the `WWW-Authenticate` header on a 401 and the protected resource metadata document.
2. The client registers through a client ID metadata document, or uses a manually entered client ID.
3. Authorization code flow with PKCE (S256) and a resource indicator. Approval is by emailed magic link, locked to an allow-list.
4. The access token carries `sub`, `tenant_id`, `aud` and `iss`. The MCP Lambda verifies signature, expiry, issuer and audience on every request.
5. `tenant_id` comes only from the verified token.
6. The vault is not part of the token: it is a tool argument, resolved per call (§7). One token therefore reaches every vault on its tenant; see ADR 0011.

The MCP specification revision targeted is **2026-07-28**. That revision removed sessions and the initialize handshake, and made `server/discover` mandatory. ChatGPT is reported to fail outright against servers that lack it, so the MCP SDK must be pinned to a release that implements this revision.

## 10. Tenant isolation

Three layers. Detail is in `security-multitenancy.md`.

1. **Application**: path normalisation, rejection of `..` and absolute paths, tenant from token only.
2. **IAM**: the Lambda's own role has no data access. It assumes a data role with session tag `TenantID`, and the data role's policy uses `${aws:PrincipalTag/TenantID}` in S3 and S3 Vectors resource ARNs. A path validation bug therefore yields an access denied error, not another tenant's data.
3. **Resource**: one S3 Vectors index per tenant, so the tenant boundary is an ARN and not a query filter. Within a tenant's index, each vault's vectors are additionally isolated by key prefix and a `vault` metadata filter on every query (§5), an application-level check rather than IAM, since the index is shared across the tenant's vaults.

The POC implements all three with one tenant, and includes a test that attempts a cross-tenant read and expects a denial.

## 10a. ChatGPT surfaces (added 2026-09-30)

Detail in ADR 0010.

- `open_vault_viewer(path?, vault?)` binds the `ui://obsidian-vault/viewer` MCP App with `global`, `thread` and `file` (`.md`) entrypoints. Its result carries the resolved `vault` id, which the app passes on every `list_directory`/`read_note` it makes; it lists folders, renders notes, and follows wikilinks through `read_note`.
- `server/discover` advertises `extensions: { "openai/ui": {} }` and `events: {}`.

### Live viewer and the remaining OpenAI extensions (added 2026-11-06)

Detail in ADR 0012.

- The viewer follows edits made elsewhere, typically `write_note` from the main chat while the viewer is open in the side panel or sidebar. For vault notes, it checks the open note's etag with the app-only `get_note_version` while visible and re-renders in place. For `.md` host files, it subscribes to the resource and saves through `openai/resources/write`. Editing in the viewer uses `if_match`.
- `ui/update-model-context` tells the chat which note is open and its etag. An "Ask" button drafts the note into the composer through `ui/message`.
- New server surface: `openai/settings` (`get_settings`/`update_settings`, stored on a `SETTINGS` row), `openai/mentions` (`search_mentions` returning `vault://` resource links, served by the `vault_note` resource template), and `delete_note` confirmation through OpenAI form elicitation on 2026-07-28 clients that declare it.
- `open_vault_viewer` is titled "Vault" and carries `icons` for the global (sidebar) and thread entrypoints.
- `events/list`, `events/subscribe` and `events/unsubscribe` implement one event, `note.changed`, with webhook delivery signed per Standard Webhooks. Subscriptions live in DynamoDB. The indexer publishes after it has indexed a change.

## 10b. SDK and hosting details settled at implementation time

- SDK: `@modelcontextprotocol/server` 2.2.0 (`createMcpHandler` with `legacy: "stateless"`, `responseMode: "json"`), which implements 2026-07-28 and falls back to stateless 2025-era serving for older clients.
- Domain: `PUBLIC_HOST` (for example `vault.example.com`), a record in an existing Route 53 hosted zone (`PARENT_ZONE_NAME`).
- Models: `amazon.titan-embed-text-v2:0` at 512 dimensions for embeddings. (A generation model backed the removed question-answering tool; see ADR 0009.)
- Magic-link email from `SES_FROM_ADDRESS` through SES.

## 11. Error handling

| Failure | Behaviour |
|---|---|
| Missing or invalid token | 401 with `WWW-Authenticate` and `resource_metadata` |
| Path escapes the vault | Tool error, no AWS call made |
| `if_match` mismatch | Tool error with the current ETag so the client can re-read |
| Note not found | Tool error naming the path, with near matches from the link graph |
| Bedrock throttled or denied | `semantic_search` and `get_related_notes` return a tool error; file and lexical tools keep working |
| Indexer failure | SQS retry, then dead-letter queue. A CloudWatch alarm on queue depth. |
| Index object missing or corrupt | The MCP Lambda reports the index as unavailable; a rebuild command re-enqueues every note |

## 12. Testing

| Level | Covers |
|---|---|
| Unit (`vault-core`) | Frontmatter, wikilink and tag extraction, code block exclusion, link resolution, chunking, chunk ID stability, path validation |
| Handler tests with mocked AWS clients | Each tool, conditional write conflicts, indexer diffing (unchanged chunks are not re-embedded) |
| CDK assertions | No VPC, no NAT, Lambda role has no direct data access, data role policy uses the principal tag |
| Deployed end-to-end script | The ten success criteria from the brief, plus the cross-tenant denial test |

## 13. Risks and unverified items

| Item | Status | Mitigation |
|---|---|---|
| Size and load time of the lexical index at 10,000 notes | Measured 2026-09-30 with `scripts/bench-index.ts`: 1.34 MB gzipped, 337 ms build, 102 ms cold load | No action; well inside budget |
| Policy variables inside S3 resource ARNs | Verified 2026-09-30 by IAM policy simulation in `scripts/e2e.ts` (ghost tag denied, own tag allowed) | S3 Vectors ARN variable is exercised by every semantic search; the simulation covers S3 |
| Bedrock prices | Taken from the AWS price list API and secondary sources, not the rendered pricing table | Re-check before publishing the cost model |
| The adapted OAuth handler against the 2026-07-28 revision | Predates the revision | Compatibility review: issuer validation per RFC 9207, metadata flags Claude requires |
| Bedrock model access | This account had access denied errors on newer generation models; moot since the generation model and the question-answering tool it backed were removed 2026-10-02 (ADR 0009) | N/A — only the stable Titan embedding model remains |
| Raw Function URL is reachable directly | By design with `AuthType NONE` | Token validation happens in the Lambda, and the token audience is bound to the custom domain |
| Function URLs rename `WWW-Authenticate` | Found at deployment | Lambda@Edge origin-response function restores it (CloudFront Functions do not run on viewer-response for 4xx) |

## 14. Entitlements and metering (added 2026-10-02)

Plans are data in `lib/plans.ts` (`Entitlements` per plan; the values are the owner's
decisions in `docs/pricing.md`). The `TenantsTable` holds one `META` row per
tenant (`plan`, `unmetered`, `overrides`), one `USAGE#<yyyy-mm>` row of atomic counters
(`agentOperations`, `semanticSearches`) and short-lived `RATE#<client>#<window>`
rows for the per-minute limits. A tenant listed in `TENANTS` with no row is a
founder: pro and unmetered (counted, never blocked); any other tenant without a row is
free and metered.

Every metered tool call passes through `meter()` in `src/mcp/tools.ts`: resolve the
tenant (cached 60 s per container), bump the client's minute counter, ask the pure
`decide()` in `src/mcp/entitlements.ts` (rate limit, then the semantic-search quota,
then the operations quota; exhausted operations still allow one read a minute), then
increment the month's counters. Refusals are structured tool errors: `QUOTA_EXCEEDED`
(with `resetsAt`) and `RATE_LIMITED` (with `retryAfterSeconds`). The access token's
`client_id` claim identifies the client; the web app's CIMD id is first party and
skips only operation counting and the operations quota (humans aren't billed for
agent operations) plus gets a 4x rate-limit multiplier — the semantic-search quota
and its usage counter still apply to it. `get_usage` reports the plan, counters,
limits and reset time and is never counted. Metering fails open on a DynamoDB error.

Attachment storage, per-file size and egress fair use are enforced as of 2026-10-04 (§7a):
`UsageCounters` gained `egressBytes`, an atomic counter incremented by object size when
`get_attachment_url` or `read_attachment` succeeds, checked against the plan's
`monthlyEgressBytes` before the counter moves. Storage and per-file caps apply even to
an unmetered tenant (they are a product shape, not metering); only quotas (operations,
semantic searches, egress) are "counted, never blocked" for one. Still not enforced
(recorded in `lib/plans.ts`, not built): the recent-text semantic mode, the
progressive embedding budget, and version-history retention.
