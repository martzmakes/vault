# M3 Spec B: Zip import and export as background jobs

Status: designed 2026-10-03 and built: import via a presigned upload, export as a
server-side zip job. Builds on Spec A (per-vault layout, `vault` argument, registry),
live since 2026-10-03.

## Goal

A vault can be filled from an Obsidian folder zip and downloaded as one, from the web app or
over MCP, without going through the MCP Lambda's payload and time limits: the browser uploads
the zip straight to S3 with a presigned URL, a jobs Lambda unpacks it (or packs the vault) in
the background, and a job row reports progress and the result. Imported notes carry the zip
entry's modification time as `source-modified`, which Spec A already exposes as
`sourceModified` (agent feedback item 3).

## Non-goals (and where they went)

- Importing from a folder via the File System Access API: later, if the zip
  path proves annoying; a zip is what Obsidian users already know how to make. *Assumption.*
- Sync, incremental import, conflict handling: M8. An import **overwrites** notes at the same
  path and never deletes anything. *Owner to confirm.*
- Attachment viewing, listing and per-file upload: M4 (attachments). Imports do store
  attachments on plans that allow them, because a vault zip contains them and losing them
  would surprise people. Free (text only) skips them and reports the count. *Assumption.*
- Deleting a vault, deleting attachments over MCP: M4/M5.
- Faster indexing of a fresh import (the indexer still handles one note per message, about
  8 notes a minute for new notes because of embedding): the "indexer batching" follow-up.
  The import itself is fast; search and links catch up over time, and `get_index_status`
  tells the truth meanwhile. *Flagged.*

## 1. Jobs

- Row `pk = TENANT#<t>`, `sk = JOB#<jobId>` in the TenantsTable, `ttl` 7 days:
  `{ jobId, type: "import" | "export", vaultId, status, createdAt, updatedAt, key, filename?,
  counts: { files, notes, attachments, skipped, bytes }, error?, textOnly? }`.
- `status`: `uploading` (import row created, zip not committed) → `queued` → `running` →
  `done` | `failed`.
- `jobId` is time-prefixed so the sort key lists newest last:
  `<yyyyMMddTHHmmssZ>-<8 hex>` (for example `20261003T140000Z-1a2b3c4d`).
- `TenantStoreLike` gains `putJob`, `getJob`, `updateJob(tenantId, jobId, patch)` and
  `listJobs(tenantId, limit)` (newest first).
- Queue `JobsQueue` (+ `JobsQueueDlq`, `maxReceiveCount: 2`, visibility 16 minutes) carries
  `{ tenantId, vaultId, jobId, type }`.
- Lambda `JobsFunction` (`src/jobs/handler.ts`): arm64, 2048 MB, 15 minute timeout, 4 GB
  ephemeral storage, SQS batch size 1, `maxConcurrency` 2, `reportBatchItemFailures`. Its
  role `JobsFunctionRole` joins the data role's trust policy and assume-role loop, gets
  read/write on the TenantsTable, and the environment `BUCKET`, `DATA_ROLE_ARN`,
  `TENANTS_TABLE`, `PUBLIC_HOST`. The MCP function gets `JOBS_QUEUE_URL` and `sendMessages`.
- A job that fails twice lands in the DLQ with its row marked `failed` by the handler on the
  first failure (the handler writes `failed` + `error` before rethrowing), so the UI never
  waits on a dead job.

## 2. Storage

- Zips live under the vault: `tenants/<t>/vaults/<v>/imports/<jobId>.zip` and
  `tenants/<t>/vaults/<v>/exports/<jobId>.zip` (`vaultKey` kinds `"imports" | "exports"`).
  They are inside the tenant prefix (IAM unchanged) and outside `vault/` (the indexer ignores
  them; `list_directory` and the graph never see them).
- Bucket CORS: `PUT` from `https://<publicHost>` with any headers, exposing `ETag`.
- Lifecycle: objects tagged `ephemeral=true` expire after 2 days. The jobs Lambda tags an
  import zip when it finishes (success or failure) and writes export zips with that tag. A
  zip uploaded but never committed is cleaned by `import_commit`'s absence: the row expires
  by TTL and the object is tagged by a daily sweep... **no**: keep it simple, `import_begin`
  rows older than a day are ignored and the zip is tagged by the next `import_commit` attempt
  or stays until the owner deletes it. *Assumption; cheap at current scale.*
- `VaultStore` gains object-level helpers the jobs need: `putObject(kind, name, body,
  contentType, metadata?)`, `getObjectStream(kind, name)`, `headObject(kind, name)`,
  `listObjects(kind)` (every key under the vault's `vault/` prefix with size, lastModified,
  etag), `tagEphemeral(kind, name)`, `presignUpload(kind, name, contentType, seconds)`,
  `presignDownload(kind, name, seconds)`; presigning uses the tenant's assumed-role client,
  so a URL lives at most until those credentials expire (one hour session, role chained):
  the store clamps `seconds` to the credentials' remaining lifetime minus 60 s.

## 3. Tools (all vault-scoped through `withVault`, metered as operations)

| Tool | Input | Output | Notes |
|---|---|---|---|
| `import_begin` | `vault?`, `filename?` | `{ jobId, uploadUrl, method: "PUT", headers: { "Content-Type": "application/zip" }, expiresAt, maxBytes }` | row `uploading`; `maxBytes` = 2 GB |
| `import_commit` | `job_id` | `{ jobId, status: "queued" }` | HeadObject must find the zip (else `INVALID_ARGUMENT` "upload not found"); size over `maxBytes` → row `failed`, error `INVALID_ARGUMENT`; then enqueue |
| `export_begin` | `vault?` | `{ jobId, status: "queued" }` | row `queued`, enqueue |
| `get_job_status` | `job_id` | the row plus `downloadUrl` and `expiresAt` for a done export | `JOB_NOT_FOUND` otherwise |
| `list_jobs` | `vault?`, `limit?` (≤50, default 10) | `{ jobs: [...] }` newest first | tenant-level listing filtered by vault when given |

Metering: `import_begin`, `import_commit`, `export_begin` `{ readOnly: false, kinds: ["operation"] }`;
`get_job_status`, `list_jobs` `{ readOnly: true, kinds: ["operation"] }`. `Deps` gains
`jobs: { enqueue(message): Promise<void> }` (SQS in production, a fake in tests).

## 4. Import processing (`src/jobs/import.ts`)

1. Stream the zip from S3 to `/tmp/<jobId>.zip`; open with `yauzl` (lazy entries).
2. First pass over the central directory: collect entry names; if every file entry shares one
   top-level folder that contains `.obsidian/`, strip it (a compressed vault folder); a zip of
   one plain folder keeps the folder. *Changed 2026-10-03 after Task 6 found the original rule
   would flatten a zipped subfolder.*
3. Second pass: for each file entry decide `note` | `attachment` | `skip` with a reason:
   - skip directories, `__MACOSX/`, any path segment starting with `.` (`.obsidian`,
     `.trash`, `.git`, `.DS_Store`), paths `normalizeVaultPath` rejects, notes over 50 MB;
   - skip attachments when the plan's `attachmentStorageBytes` is 0 (`textOnly: true` on the
     job) or the entry exceeds `maxFileSizeBytes`;
   - everything else: `.md` → note (`text/markdown; charset=utf-8`), else attachment with a
     content type from a small extension map, `application/octet-stream` otherwise.
4. Write with `putObject` under `vault/`, metadata `source-modified` = the entry's
   last-modified time as ISO (DOS time, 2 s resolution, local time of the zipping machine;
   *flagged*). Eight writes in flight; the job row's counts update every 100 entries.
5. Finish: `done` with counts; tag the zip `ephemeral`; remove the temp file. Any throw:
   `failed` with the message, zip tagged, then rethrow once so SQS retries (a second failure
   dead-letters).

Entitlements come from `resolveEntitlements(tenant.plan, tenant.overrides)` through the
TenantsStore in the jobs Lambda. Unmetered tenants still get their plan's file-size rule.

## 5. Export processing (`src/jobs/export.ts`)

List every object under `vault/`, stream each into an `archiver` zip (entry name = vault
path, entry date = `source-modified` metadata when present, else `LastModified`), piped into
an S3 multipart upload (`@aws-sdk/lib-storage`) at the export key with tag `ephemeral=true`
and `application/zip`. Counts: files and bytes. `get_job_status` presigns a GET for a done
export (one hour at most).

## 6. Web

- Account page, Vaults card: an **Export** button per vault and one **Import zip…** button.
- A **Jobs** card (`data-testid="jobs-card"`) under it: the last ten jobs (`list_jobs`), each
  with type, vault name, status, counts, relative time, and for a done export a
  **Download** link (presigned URL, `target=_blank`); a job in `queued`/`running` polls
  `get_job_status` every 3 s until it settles.
- Import flow: a file input (`accept=".zip"`), then a small dialog to pick the target vault
  (the current one by default, or "New vault…" with a name). `import_begin` → `PUT` with
  `XMLHttpRequest` for a progress bar → `import_commit` → the job appears in the Jobs card
  and polls. Errors (`QUOTA_EXCEEDED` on new vault, `INVALID_ARGUMENT`, upload failures)
  show in the Jobs card row.
- The harness serves a fake upload endpoint so the Playwright run exercises the whole flow
  with a real zip built in the test.

## 7. Scripts and verification

- `scripts/e2e.ts`: criterion 10 export: `export_begin` → poll ≤ 5 minutes → `downloadUrl`
  answers a ranged `GET` with `application/zip` and a zip signature (the URL is presigned for GET only, so HEAD is refused); criterion 11 import: build a
  text-only zip with two notes under `_e2e-import/` in memory, `import_begin` → PUT →
  `import_commit` → poll → `counts.notes === 2`, `read_note` returns the note with
  `sourceModified` set → delete both notes.
- the live browser walk: step "export" clicks Export on the vault, waits for Download; step
  "import" uploads a one-note zip through the UI into the current vault and waits for done,
  then deletes the note over MCP.
- Live record the live verification record.

## 8. Testing

- Unit: `jobId` format and ordering; `planEntries` (root stripping, skip rules, plan rules);
  `importZip` end to end against an in-memory vault store with a zip built by `archiver`
  (notes and attachments written with the right content types and `source-modified`;
  counts; text-only plan skips attachments); `exportVault` round trip (export a seeded vault
  to a buffer, re-open with `yauzl`, entries and dates match); handler: a failing import marks
  the row `failed` and rethrows; `TenantsStore` job rows; `VaultStore` presign clamps to the
  credentials' remaining lifetime; tools: `import_begin` row + URL shape, `import_commit`
  missing upload, oversize, enqueue message shape, `get_job_status` `JOB_NOT_FOUND` and
  `downloadUrl` only for done exports, `list_jobs` order and vault filter.
- CDK: nine application functions, the jobs queue and DLQ, CORS rule, lifecycle tag rule,
  the jobs role in the data role trust policy, `JOBS_QUEUE_URL` on the MCP function.
- Playwright: export shows a Download link; import with progress completes and the note
  appears in the tree.

## Decisions recorded (owner to confirm later)

1. Zip upload only (no folder picker) for now.
2. Import overwrites same-path notes, never deletes.
3. Free plan imports skip attachments and say so; paid plans honour `maxFileSizeBytes`.
4. Zips are kept under the vault prefix and expire after 2 days via a tag-filtered lifecycle rule.
5. Presigned URLs live at most one hour (role-chained credentials).
6. Import speed is bounded by the indexer (about 8 new notes a minute); indexer batching is a separate follow-up.
