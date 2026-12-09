# Connecting a client to Vault

Examples use `vault.example.com`; substitute your deployment's `PUBLIC_HOST`.

The server is a single stateless MCP endpoint at `https://vault.example.com/mcp`,
protected by OAuth 2.1 with dynamic client registration and PKCE — no manual API key
handling for any of the clients below. Authorization is by emailed magic link, locked
to the allow-list in `ALLOWED_EMAILS` and `TENANTS`. The public docs page is
`https://vault.example.com/docs/` and the machine-readable summary
`https://vault.example.com/llms.txt`.

## Claude (claude.ai custom connector)

1. In Claude, go to **Settings → Connectors → Add custom connector**.
2. Enter the server URL: `https://vault.example.com/mcp`
3. Claude discovers the OAuth metadata automatically (via the `WWW-Authenticate`
   header on an unauthenticated request) and walks you through the magic-link
   approval flow for an allow-listed email.
4. Once connected, tools like `read_note`, `search_text`, and `semantic_search` are
   available in chat, and `open_vault_viewer` opens the vault viewer MCP App inline.

## Claude Code (CLI)

```bash
claude mcp add --transport http vault https://vault.example.com/mcp
```

Claude Code will open a browser for the OAuth authorization step the first time it
connects; after that the token is cached locally and refreshed automatically. Verify
the connection and see the discovered tools with:

```bash
claude mcp list
```

## ChatGPT

1. In ChatGPT, go to **Settings → Connectors → Add connector** (or **Create** under
   the developer/MCP section, depending on your workspace's rollout).
2. Enter the connector URL: `https://vault.example.com/mcp`
3. Approve the OAuth flow via the magic-link email.
4. The vault viewer app (`open_vault_viewer`) surfaces as an inline/fullscreen UI
   panel inside the conversation — ChatGPT renders it directly from the
   `ui://obsidian-vault/viewer` MCP App resource once a tool call returns it, no
   separate install step.
5. `note.changed` webhook subscriptions (`events/subscribe`) show up wherever your
   ChatGPT connector setup surfaces active event subscriptions for a connector (this
   is a newer, still-evolving part of the connector UI as of this writing — if you
   don't see a dedicated events panel, the subscription is still live server-side;
   confirm with `events/list`/`events/subscribe` calls directly, per the `curl`
   example below).

## OpenAI Dots

Dots (OpenAI's always-on agents, launched at DevDay on 2026-09-29) run inside ChatGPT
and use ChatGPT's connectors. Nothing extra to set up: once Vault is a connector on
your ChatGPT account (above), a Dot you message or call can read and write the same
notes.

## Muse (Meta's assistant app)

Muse has two "custom/native" paths and no SDK (as Muse itself described them,
2026-10-02):

1. **Custom connector (per user, unreviewed; works today).** Ask Muse to create a custom
   connector for `https://vault.example.com/mcp` (a remote MCP server over streamable
   HTTP). Muse can hold exactly one secret per connector, either an API key or one OAuth
   sign-in; Vault's OAuth sign-in is that one secret. Approve the magic-link email when
   it arrives. Muse then scaffolds a workspace skill with a CLI (`status`,
   `authorize-url`, `list-tools`, `call-tool`) that calls Vault with the stored token and
   refreshes it silently, so refresh tokens must keep working.
2. **Directory connector (reviewed, listed in Muse's directory).** Submitted at
   `muse.ai/platform` with connection type "Existing MCP"; Meta reviews and tests end to
   end. Submitter-reported form fields (no Meta spec exists): name, developer, product
   website, example prompts, a 512x512 icon under 256 KiB, payments yes/no, work and
   support email, privacy-policy and terms URLs, the hosted MCP endpoint, an API/MCP
   documentation URL, and attestations. Discovery is driven by tool names, descriptions
   and the server's `instructions`, not a manifest. Vault had not been submitted when this was written.

## Muse Code (Meta's terminal agent)

Muse Code reads MCP servers from the `mcp_servers` block of `~/.config/muse/settings.json`
and authenticates remote servers with OAuth 2.1 via `muse mcp login`:

```json
{
  "schema_version": 1,
  "mcp_servers": {
    "vault": { "transport": "streamable_http", "url": "https://vault.example.com/mcp", "mode": "optional" }
  }
}
```

Then `muse mcp login vault` opens the consent screen (magic-link email), and `/mcp`
inside a session lists the connected tools. Vault's endpoint is the same streamable
HTTP + OAuth 2.1 (PKCE, dynamic registration or CIMD) path Claude Code uses, so this
should work as-is, but **we have not exercised Muse Code ourselves yet**; the first
report either way goes in this section.

## Raw `curl` example

Useful for debugging independent of any client. Requires a bearer token — see
`docs/deploy.md` step 4 for minting one with `scripts/mint-token.ts`.

```bash
export TOKEN=$(npm run -s mint -- --email owner@example.com)

curl -s https://vault.example.com/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json" \
  -H "Authorization: Bearer $TOKEN" \
  -H "MCP-Protocol-Version: 2026-07-28" \
  -H "Mcp-Method: tools/call" \
  -H "Mcp-Name: search_text" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/call",
    "params": {
      "name": "search_text",
      "arguments": { "query": "dust collection" },
      "_meta": {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {}
      }
    }
  }' | jq .
```

A successful call returns a JSON-RPC result whose `structuredContent.results` is an
array of `{ path, heading, excerpt, score }` citations. A tool-level failure (bad
path, stale `if_match`, cross-tenant denial, etc.) comes back as `result.isError:
true` with a human-readable message in `result.content[0].text` — the JSON-RPC
envelope itself still reports HTTP 200, so check `isError`, not just the status code.
Every failure also carries a machine-readable `result.structuredContent.code` (plus
whatever fields are relevant to that failure) so a client can branch on the kind of
error without parsing the text — see [Errors](#errors) below.

## Errors

Every tool result with `isError: true` carries `structuredContent: { code, message,
...fields }` in addition to the human-readable `content[0].text`, which always starts
with `"<code>: "`. Branch on `code`, not the text.

| Code | Fields | When |
|------|--------|------|
| `INVALID_PATH` | `path` | A supplied path fails validation (absolute, `..` traversal, control characters, too long, etc.) |
| `NOT_FOUND` | `path` | The note at `path` doesn't exist |
| `ETAG_CONFLICT` | `path`, `currentEtag` | `write_note`'s `if_match` is stale — retry with `currentEtag` |
| `EDIT_MISMATCH` | `path`, `matches` | `edit_note`'s `old_text` occurred `matches` times (0, or more than 1 without `replace_all`); nothing was written |
| `DESTINATION_EXISTS` | `from`, `to` | `move_note`'s destination path already has a note |
| `HEADING_NOT_FOUND` | `path`, `heading`, `availableHeadings` | `read_note`'s requested heading isn't in the note |
| `ACCESS_DENIED` | `path?` | The vault's AWS credentials were denied access to this tenant's data |
| `INDEX_UNAVAILABLE` | — | The graph/lexical index couldn't be loaded; retry shortly |
| `UPSTREAM_ERROR` | `service` (`"bedrock"` \| `"s3"` \| `"s3vectors"`) | An unexpected failure from the named AWS-backed service; `message` carries the AWS error name |
| `INVALID_ARGUMENT` | `path` or `limit` | An argument failed a rule the input schema can't express (e.g. `write_note`'s path must end in `.md`; a list `limit` outside 1 to 200) |
| `QUOTA_EXCEEDED` | `quota` (`agentOperations` \| `semanticSearches` \| `fileSize` \| `attachmentStorage` \| `egress`), plus whichever of `used`, `limit`, `size`, `resetsAt`, `plan` apply to that quota | The month's allowance is used up (reads continue at one per minute, writes resume at `resetsAt`); an attachment is over the plan's per-file (`fileSize`) or total (`attachmentStorage`) cap; or this month's egress fair use (`egress`) is exhausted, resuming at `resetsAt` |
| `RATE_LIMITED` | `limit`, `window`, `retryAfterSeconds` | More than 60 operations in a minute from one client |
| `INVALID_CURSOR` | `cursor` | `list_notes`/`list_tasks`'s `cursor` is malformed, expired, or was issued for different filters than this call passed |
| `TASK_MISMATCH` | `path`, `line`, `currentText` | `complete_task`'s `line` isn't a checkbox task, or `expect_text` no longer matches the line's current text (`currentText` shows what's actually there) |
| `VAULT_NOT_FOUND` | `vault?` | A tool's `vault` argument matches no vault, or no `vault` was given and the tenant has no default vault with more than one (or zero) to choose from; call `list_vaults` |
| `VAULT_EXISTS` | `name` | `create_vault`'s `name` is already used by another vault on this tenant, compared case-insensitively |
| `JOB_NOT_FOUND` | `jobId` | `import_commit`, `get_job_status` or `list_jobs`' `job_id` matches no job on this tenant (job rows also expire after 7 days) |
| `PLAN_REQUIRED` | `feature`, `plan`, `requiredPlan` | An attachment tool was called on a plan with no attachment storage at all (Free is text only); upgrade to `requiredPlan` |
| `TOO_LARGE` | `size`, `maxBytes` | `read_attachment`'s attachment is over the 4 MB inline cap; use `get_attachment_url` instead |

`write_note`, `delete_note`, and `move_note` also report indexing lag on success:
`structuredContent.index` is `{ status: "queued", expectedWithinSeconds: 60, affects:
[...], checkWith: "get_index_status" }`, where `affects` lists the index-backed tools
(`search_text`, `semantic_search`, `get_backlinks`, `get_outgoing_links`,
`get_related_notes`) whose results may not reflect the change for up to a
minute.

To tell "saved" from "searchable", call `get_index_status(path, etag?)` with the etag
`write_note` returned. `status` is `indexed` (the index holds exactly that version),
`pending` (the write or delete has not been indexed yet; `indexedEtag` shows what the
index still has), `superseded` (the note was written again; `currentEtag` is the version
to track), or `absent`. `get_backlinks` and `get_outgoing_links` also carry
`index.status` (`indexed` / `pending` / `absent`), and `get_outgoing_links` resolves a
not-yet-indexed note's links live from its content (`index.source: "live"`) rather
than answering with empty lists.
The link tools read a graph cached for up to 30 seconds per container, so their
`index.status` can trail `get_index_status` by that much; treat `get_index_status` as
authoritative.

`get_usage` returns the plan and this month's counters with limits and the reset time;
it is never counted. Calls from Vault's own web app skip operation counting and the
operations quota (humans aren't billed for agent operations), but the semantic-search
quota and a 4x rate limit still apply. Vault sells no generated answers; agents
synthesise from `semantic_search` results.

`list_clients` lists the clients holding a sign-in for your email (name, scope,
sessions, first/last seen); revoking arrives with scopes.

## Vaults

A tenant may hold more than one vault. Every tool above except `list_vaults`,
`create_vault`, `list_clients` and `get_usage` takes an optional `vault` argument: a
vault id, or a vault name matched case-insensitively, from `list_vaults`. Leave it out
and the call uses the tenant's default vault, or its one vault when it has exactly one
and no default is set; a `vault` that matches nothing, or a tenant with no default and
more than one (or zero) vaults, comes back `VAULT_NOT_FOUND`.

`list_vaults()` names every vault with the default flagged. `create_vault(name,
make_default?)` adds one: the name must be 1 to 64 characters and unique per tenant
case-insensitively; the first vault created becomes the default automatically, and
`make_default` switches any later one. Vault counts are limited by plan (`maxVaults`:
Free 1, Personal 5, Pro 25) unless the tenant is unmetered.

Every server-emitted `url` is vault-prefixed:
`https://<host>/app/v/<vaultId>/note/<path>[#heading]`. (The web app's own address for
a tenant's default vault stays unprefixed, `/app/...`; a `url` a tool returns always
carries the vault id so it opens the right vault regardless of where you start.)

`write_note` accepts an optional `source_modified`, an ISO 8601 timestamp (e.g. from an
import), stored as object metadata and returned by `read_note` as `sourceModified`
alongside `modified` (Vault's own last-write time). A `write_note` call that omits
`source_modified` clears any value an earlier write stored for that note.

**Browsing at scale**: `list_notes` and `list_tasks` page the vault instead of
returning everything at once. `cursor` is opaque — treat it as a token, not a format —
and is bound to the filters (folder, tag, status, sort, order) it was issued for; call
either tool again with different filters and a `nextCursor` from a different call, and
you get `INVALID_CURSOR` rather than a wrong page. Pages are not snapshot-isolated: a
write between two pages of the same listing can shift which notes or tasks land on
which page. `limit` ranges from 1 to 200 (default 50). Every note and task result
carries a `url` that opens the note in the web app, with a heading anchor where one is
known (e.g. the task's enclosing heading), so an agent can hand a human a link instead
of a path.

## Import and export

Move a whole vault in or out as a zip, in three calls: start, upload, finish
(import), or just start and poll (export).

**Import:**

1. `import_begin(filename?)` returns `{ jobId, uploadUrl, method: "PUT",
   headers: { "Content-Type": "application/zip" }, expiresAt, maxBytes }`.
2. `PUT` the zip bytes to `uploadUrl` yourself, with `Content-Type:
   application/zip` and no other headers. The URL is valid for up to an
   hour (`expiresAt` may be sooner, bound by the server's own credentials),
   and the zip must be no larger than `maxBytes` (2 GB).
3. `import_commit(job_id)` checks the upload and queues it; poll
   `get_job_status(job_id)` until `status` is `done` or `failed`.

**Export:**

1. `export_begin()` returns `{ jobId, status: "queued" }`.
2. Poll `get_job_status(job_id)` until `status` is `done`; the result then
   carries `downloadUrl` (valid up to an hour) and `expiresAt`. `GET` it to
   download the zip.

`list_jobs(limit?, vault?)` lists the tenant's recent jobs, newest first,
each with `type`, `status`, `counts` and, for a done export, nothing more
than `get_job_status` already gives you (call it directly for the download
link).

**What an import skips**, counted in `counts.skipped` but never written:
entries under `__MACOSX/` or a dot segment (editor and OS cruft), an entry
whose path is otherwise invalid (absolute, `..` traversal), a note over
50 MB, and every attachment on the Free plan (text only); on a paid plan,
an attachment over its plan's file-size cap. A zip made by compressing a
vault folder (its entries all sit under one folder that contains
`.obsidian/`) has that folder stripped, so `MyVault/Projects/a.md` imports as
`Projects/a.md`; a zip of a plain folder keeps it. Importing never
deletes: a note at the same path is overwritten, nothing else is touched.

Each imported note's modified time from the zip is stored as
`source_modified` (§Vaults) and returned by `read_note` as
`sourceModified`; exporting re-dates each zip entry from that same field, so
an export-then-import round trip keeps the original dates.

## Attachments

Attachments are every non-note file in the vault (images, PDFs, audio, anything that
isn't `.md`), listed, read, uploaded and deleted with six tools:

- `list_attachments(folder?, recursive?, limit?, cursor?)` lists attachments, recursive
  by default, each with `path`, `size`, `modified`, `contentType` and a download `url`.
- `get_attachment_url(path, from?)` returns a presigned download `url` valid 15
  minutes, plus `size` and `contentType`.
- `read_attachment(path, from?)` returns the attachment inline when it is 4 MB or
  under: an MCP image content block for PNG, JPEG, GIF and WebP, `base64` for
  everything else (SVG included); `TOO_LARGE` above that.
- `begin_attachment_upload(path, size, content_type?)` returns a presigned POST
  (`url`, `fields`, `method: "POST"`) for an attachment too large to send inline.
- `write_attachment(path, base64, content_type?)` creates or overwrites a small
  attachment, up to 4 MB, from base64, in one call.
- `delete_attachment(path)` deletes an attachment by its exact path.

`path` for `get_attachment_url` and `read_attachment` resolves the way Obsidian
resolves a bare `![[embed]]`: the exact path first, then, when `path` has no `/`,
among every attachment with that basename, the one in `from`'s folder (when `from`,
the note the reference came from, is given), else the shortest path, then
alphabetically. Every attachment tool refuses a `.md` path with `INVALID_ARGUMENT`
(use `read_note`/`write_note`/`delete_note` instead). A download `url` is served with
the content type its extension implies (not whatever type it was uploaded with), and
script-capable types (SVG, HTML, XML) download as a file rather than opening inline.

**Uploading a large file:**

1. `begin_attachment_upload(path, size, content_type?)` returns `{ url, method:
   "POST", fields, expiresAt, maxBytes }`. `fields` is the presigned POST's form
   fields, bound to the exact key, the content type and a `content-length-range`
   condition of `0..size`; the link is valid up to an hour.
2. POST a `multipart/form-data` body to `url` with every entry of `fields` added
   first, then the file itself added last under the field name `file` — S3's
   presigned POST requires the file part to come after every other field:
   ```js
   const form = new FormData();
   for (const [key, value] of Object.entries(fields)) form.set(key, value);
   form.set("file", new Blob([bytes], { type: contentType }), "photo.png");
   await fetch(url, { method: "POST", body: form });
   ```
   A body larger than the declared `size`, or a different key or content type, is
   rejected by S3 (400) before anything is written.
3. The attachment now appears in `list_attachments` and `list_directory.attachments`.

**Plan rules:** Free has no attachment storage at all: `begin_attachment_upload` and
`write_attachment` on Free fail with `PLAN_REQUIRED { feature: "attachments", plan:
"free", requiredPlan: "personal" }`, and since Free's egress allowance is 0,
`get_attachment_url` and `read_attachment` fail with `QUOTA_EXCEEDED { quota: "egress" }`
(listing and deleting still work, e.g. for files kept from a paid plan). On a paid plan, an attachment over the plan's per-file cap fails with
`QUOTA_EXCEEDED { quota: "fileSize", size, limit }`; one that would push the tenant's
total attachment storage over the plan's cap fails with `QUOTA_EXCEEDED { quota:
"attachmentStorage", used, limit, size }`. A download link issued or an inline read
served counts its object's size against the month's egress fair use; past that,
`get_attachment_url` and `read_attachment` fail with `QUOTA_EXCEEDED { quota:
"egress", used, limit, resetsAt }` instead of serving the file. `read_attachment` and
`write_attachment` additionally cap at 4 MB each way regardless of plan (`TOO_LARGE`
reading, `INVALID_ARGUMENT` writing); larger files go through
`get_attachment_url`/`begin_attachment_upload`.

`list_directory` lists each folder's attachments alongside its notes, and `get_usage`
reports `usage.attachmentStorage { usedBytes, limitBytes }`, `usage.egress {
usedBytes, limitBytes }` and `maxFileSizeBytes` next to the agent-operations and
semantic-search figures.

## Discovery documents

Useful for confirming the server is answering correctly before wiring up a client:

```bash
curl -s https://vault.example.com/.well-known/oauth-protected-resource | jq .
curl -s https://vault.example.com/.well-known/oauth-authorization-server | jq .
```
