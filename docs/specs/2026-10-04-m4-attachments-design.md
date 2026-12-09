# M4: Attachments in the web app and over MCP

Status: designed 2026-10-04 and built. Builds on M3
(per-vault layout, `VaultStore` object helpers, presigned URLs, zip import already stores
attachments).

## Goal

Attachments become first-class: listed, previewed, downloaded, uploaded and deleted from the web
app, and listed, read, fetched, written and deleted by agents over MCP, with the plan rules from
`docs/pricing.md` enforced (Free is text only, per-file cap, storage cap, egress fair use).

## Non-goals (and where they went)

- Content extraction, OCR, embeddings for attachments, page-level citations: M6.
- Renaming or moving an attachment, and rewriting `![[...]]` links on move: later (M8 sync owns
  renames). *Owner to confirm.*
- "Referenced by" for an attachment (which notes embed it): M6, when attachments enter the index.
- Drag-and-drop upload onto a note, pasting images into the editor: a follow-up in the web app
  once uploads exist. *Flagged.*
- Nightly reconciliation of storage from S3 Inventory: not needed yet; usage is
  computed from a listing and cached. *Assumption; revisit at M5 with real tenants.*
- Egress from CloudFront logs: egress is counted at the moment a download URL or an inline read
  is issued, by object size (an upper bound; a link that is never opened still counts).
  *Assumption; it is the only enforcement point that does not need a log pipeline.*
- Version history UI and per-plan retention: M9.

## 1. Storage and listing

- Attachments stay where they are: any non-`.md` object under `tenants/<t>/vaults/<v>/vault/`
  at its Obsidian path. No new prefix, no index object.
- `VaultStore.list(path)` (behind `list_directory`) returns `attachments` next to `notes`: the
  non-`.md` objects directly in that folder, `{ path, size, modified }`. Additive.
- `list_attachments` (new tool) is the recursive, filterable, paged view, from
  `VaultStore.listObjects()` filtered to non-`.md`, cached per `${tenantId}/${vaultId}` for 30 s in
  the MCP container (invalidated by this container's own uploads and deletes). Content type is
  inferred from the extension (`src/jobs/content-types.ts`).
- Web URL for an attachment: `https://<host>/app/v/<vaultId>/file/<encoded path>`
  (`attachmentUrl` next to `noteUrl`).

## 2. Entitlements and metering

From `lib/plans.ts` through `resolveEntitlements`, no new constants:

| Rule | Field | Error |
|---|---|---|
| Attachments at all | `attachmentStorageBytes > 0` | `PLAN_REQUIRED { feature: "attachments", plan, requiredPlan: "personal" }` |
| Per-file size | `maxFileSizeBytes` | `QUOTA_EXCEEDED { quota: "fileSize", size, limit }` |
| Storage | `attachmentStorageBytes` vs. used + new size | `QUOTA_EXCEEDED { quota: "attachmentStorage", used, limit, size }` |
| Egress fair use | `monthlyEgressBytes` vs. month's `egressBytes` + object size | `QUOTA_EXCEEDED { quota: "egress", used, limit, resetsAt }` |

- Storage used = sum of non-`.md` object sizes across all the tenant's vaults, computed by
  listing, cached per tenant for 5 minutes, invalidated by this container's writes/deletes.
- `UsageCounters` gains `egressBytes` (atomic ADD by object size when `get_attachment_url` or
  `read_attachment` succeeds).
- Unmetered tenants: egress and operation quotas are counted, never blocked (as today); the
  plan-feature gate and the per-file and storage caps apply to everyone (they are product
  shape, not metering). An unmetered tenant is unaffected.
- The inline MCP size limit is 5 MB each way (`INLINE_ATTACHMENT_MAX_BYTES` in
  `src/jobs/limits.ts`): `read_attachment` returns `TOO_LARGE` above it and points at
  `get_attachment_url`; `write_attachment` rejects above it and points at
  `begin_attachment_upload`.
- `get_usage` adds `usage.attachmentStorage { usedBytes, limitBytes }`, `usage.egress
  { usedBytes, limitBytes }` and `maxFileSizeBytes`.

## 3. Tools (vault-scoped through `withVault`)

| Tool | Input | Output | Meter |
|---|---|---|---|
| `list_attachments` | `vault?`, `folder?`, `recursive?` (default true), `limit?` (≤200, default 50), `cursor?` | `{ attachments: [{ path, size, modified, contentType, url }], total, nextCursor }` | read op |
| `get_attachment_url` | `path`, `vault?`, `from?` (the note the reference came from) | `{ path, url, expiresAt, size, contentType }` | read op + egress |
| `read_attachment` | `path`, `vault?`, `from?` | images ≤ 5 MB: an MCP `image` content block (base64, mimeType) plus `{ path, size, contentType, url }`; other types ≤ 5 MB: `{ ..., base64 }`; larger: `TOO_LARGE { size, maxBytes }` | read op + egress |
| `begin_attachment_upload` | `path`, `size`, `content_type?`, `vault?` | `{ path, url, method: "POST", fields, expiresAt, maxBytes }` (presigned POST, `content-length-range` 0..size, exact key, `Content-Type`) | write op |
| `write_attachment` | `path`, `base64`, `content_type?`, `vault?` | `{ path, size, etag, url }` | write op |
| `delete_attachment` | `path`, `vault?` | `{ deleted: true }` | write op |

- `path` resolution for `get_attachment_url` and `read_attachment`: the exact object first; else,
  when `path` has no `/`, resolve the way Obsidian resolves a bare embed: among all attachments
  with that basename, prefer one in `from`'s folder, else the shortest path, else alphabetical.
  The result reports the resolved `path`.
- `begin_attachment_upload`, `write_attachment` and `delete_attachment` refuse `.md` paths
  (`INVALID_ARGUMENT`, "use write_note / delete_note").
- `content_type` defaults from the extension; a declared one is validated as `type/subtype`.
- Presigned POST (`@aws-sdk/s3-presigned-post`) with the tenant's credentials, one hour at
  most, clamped like the existing presigns. The bucket CORS gains `POST`.
- Download URLs live 15 minutes (`ATTACHMENT_URL_SECONDS = 900`).

## 4. Web

- **Tree**: attachments appear under their folder after the notes, with a paperclip glyph;
  clicking opens the file route. A **"Upload file…"** button in the tree header: picks a file,
  asks for the target folder (prefilled with the open note's folder, or the root), calls
  `begin_attachment_upload`, POSTs with progress in the status line, then reloads the tree and
  opens the file. On a text-only plan the status line says "Attachments need Personal or Pro".
- **File route** `/app/file/<path>` (vault-prefixed like notes), `app/web/views/file.ts`: name,
  folder breadcrumb, size, modified, content type; a preview by type (image `<img>`, PDF
  `<iframe>`, audio/video elements, otherwise none), all through a fresh download URL; buttons
  **Download** (new tab) and **Delete** (confirm dialog, then back to the home view). An
  expired preview URL is refreshed on demand.
- **Note view**: `![[image]]` embeds render inline (`<img>` with the resolved URL, loaded lazily
  through `get_attachment_url` with `from` set to the note); other embeds and attachment
  wikilinks become links to the file route instead of inert chips.
- **Account page**: the Usage card gains "Attachment storage" and "Downloads this month"
  bars from `get_usage`.
- Helpers in `app/web/jobs.ts` generalise to `uploadWithProgress({ url, method, fields?, file })`.

## 5. Scripts and verification

- `scripts/e2e.ts`: criteria 3 to 7b stop assuming the synthetic sample vault: they pick a real
  note with `list_notes` and assert shapes, not names. New criterion "8f attachments": write a
  small PNG with `write_attachment` under `_e2e-files/`, see it in `list_attachments` and in
  `list_directory.attachments`, `get_attachment_url` serves it (ranged GET, image content type),
  `read_attachment` returns an image block, `delete_attachment` removes it; also a
  `begin_attachment_upload` + multipart POST from Node for a second file, then delete.
- the live browser walk: step "attachments": upload a PNG through the tree button, the file
  view shows the image preview, Delete removes it; step "embed": a note with `![[...]]` renders an
  `<img>` (the walk writes a probe note referencing the uploaded file first).
- Live record the live verification record.

## 6. Testing

- Unit: `VaultStore.list` attachments; `presignPost` conditions and clamp; usage counters with
  `egressBytes`; attachment resolution by basename (same folder, shortest, alphabetical); every
  tool's happy path and each error row above; `list_directory.attachments`; `get_usage` fields;
  `attachmentUrl` ↔ router parity for the `file` route.
- CDK: CORS allows POST and PUT.
- Playwright: tree shows a seeded attachment and opens the file view with an image preview;
  upload through the tree button reaches the file view; a note with an image embed renders an
  `<img>` whose `src` is the harness download URL; Delete removes the row; a free-plan tenant
  sees the plan message and no upload request.

## Decisions recorded (owner to confirm later)

1. Egress is counted when a download URL or inline read is issued, by object size.
2. Storage used is computed from a listing (cached 5 min), not a maintained counter.
3. Inline MCP reads and writes cap at 5 MB; larger files go through URLs.
   *Amended at the final review gate: 4 MB (`INLINE_ATTACHMENT_MAX_BYTES = 4_000_000`). The MCP
   Lambda's Function URL is buffered (6 MB request and response payloads), and 5 MB of bytes is
   about 6.67 MB of base64, so 5 MB could never be served or accepted.*
4. Plan-feature and size caps apply to unmetered tenants too; only quotas are "counted, never blocked".
5. Bare `![[name.png]]` references resolve like Obsidian (same folder, then shortest path).
6. No rename/move for attachments yet; no drag-and-drop yet.
