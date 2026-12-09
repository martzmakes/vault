// Shared result/value types for the vault viewer and (eventually) the web
// app. Bundled standalone into the viewer's sandboxed iframe and also into
// the Lambda side, so this module must stay dependency-free and must never
// touch `document`/`window`.
//
// `VaultHeading`, `VaultLink`, `ReadNoteResult`, `ListDirectoryEntry` and
// `ListDirectoryResult` are moved verbatim from the old `app/viewer/main.ts`.
// Everything else mirrors the `outputSchema` zod objects in `src/mcp/
// tools.ts` field-for-field (read those before changing this file).

export interface VaultHeading {
  level: number;
  text: string;
  slug: string;
}

export interface VaultLink {
  target: string;
  heading?: string | null;
  alias?: string | null;
  embed?: boolean;
  resolved?: string | null;
}

export interface ReadNoteResult {
  path: string;
  etag?: string;
  frontmatter?: Record<string, unknown> | null;
  content: string;
  headings: VaultHeading[];
  links: VaultLink[];
  url: string;
  raw: string;
}

export interface ListDirectoryEntry {
  path: string;
  size: number;
  modified: string;
}

export interface ListDirectoryResult {
  folders: string[];
  notes: ListDirectoryEntry[];
  /** Non-`.md` objects directly in the folder (attachments); ignored by the tree for now
   * (the file view renders them). */
  attachments: ListDirectoryEntry[];
}

/** One `list_attachments` entry, matching the outputSchema in src/mcp/tools.ts (attachments). */
export interface AttachmentSummary {
  path: string;
  size: number;
  modified: string;
  contentType: string;
  url: string;
}

/** `list_attachments` output. */
export interface ListAttachmentsResult {
  attachments: AttachmentSummary[];
  total: number;
  nextCursor: string | null;
}

/** `get_attachment_url` output. */
export interface AttachmentUrlResult {
  path: string;
  url: string;
  expiresAt: string;
  size: number;
  contentType: string;
}

/** `read_attachment` output: `base64` is present only for a non-image content type. */
export interface ReadAttachmentResult {
  path: string;
  size: number;
  contentType: string;
  url: string;
  base64?: string;
}

/** `begin_attachment_upload` output: a presigned S3 POST (exact key, content type, size-bound). */
export interface BeginAttachmentUploadResult {
  path: string;
  url: string;
  method: "POST";
  fields: Record<string, string>;
  expiresAt: string;
  maxBytes: number;
}

/** `write_attachment` output. */
export interface WriteAttachmentResult {
  path: string;
  size: number;
  etag: string;
  url: string;
}

/** `delete_attachment` output. */
export interface DeleteAttachmentResult {
  deleted: boolean;
}

/** One `search_text`/`semantic_search` result, matching `citationSchema` in src/mcp/tools.ts. */
export interface Citation {
  path: string;
  heading: string | null;
  excerpt: string;
  score: number;
  url: string;
}

/** `search_text` / `semantic_search` output. */
export interface SearchResult {
  results: Citation[];
}

/** `get_backlinks` output. */
export interface BacklinksResult {
  path: string;
  backlinks: string[];
  /** Whether the note is in the link graph yet (`pending` right after a write). */
  index: { status: "indexed" | "pending" | "absent" };
}

/** `get_outgoing_links` output. */
export interface OutgoingLinksResult {
  resolved: string[];
  unresolved: string[];
  /** `live` when the note is not indexed yet and its links were resolved from its current content. */
  index: { status: "indexed" | "pending" | "absent"; source: "index" | "live" };
}

/** `get_related_notes` output. */
export interface RelatedNotesResult {
  results: Array<{ path: string; score: number; reasons: string[] }>;
}

/** One `list_notes` entry, matching `noteSummarySchema` in src/mcp/tools.ts. */
export interface NoteSummary {
  path: string;
  title: string;
  tags: string[];
  size: number;
  modified: string;
  sourceModified: string | null;
  openTasks: number;
  doneTasks: number;
  url: string;
}

/** `list_notes` output. */
export interface ListNotesResult {
  notes: NoteSummary[];
  total: number;
  nextCursor: string | null;
}

/** One `list_tasks` entry, matching the `tasks` array in src/mcp/tools.ts' outputSchema. */
export interface TaskSummary {
  path: string;
  line: number;
  text: string;
  done: boolean;
  heading: string | null;
  url: string;
}

/** `list_tasks` output. */
export interface ListTasksResult {
  tasks: TaskSummary[];
  total: number;
  nextCursor: string | null;
}

/** The `index` field every write_note/delete_note/move_note success carries (indexQueuedSchema in src/mcp/tools.ts). */
export interface IndexInfo {
  status: "queued";
  expectedWithinSeconds: number;
  affects: string[];
  /** The tool that reports when the write has actually been indexed. */
  checkWith: "get_index_status";
}

/** `write_note` output. */
export interface WriteNoteResult {
  etag: string;
  index: IndexInfo;
}

/** `delete_note` output. */
export interface DeleteNoteResult {
  deleted: boolean;
  index: IndexInfo;
}

/** `move_note` output. */
export interface MoveNoteResult {
  from: string;
  to: string;
  /** The moved note's web-app URL, at its new path. */
  url: string;
  brokenLinksIn: string[];
  index: IndexInfo;
}

/** `complete_task` output. */
export interface CompleteTaskResult {
  path: string;
  line: number;
  done: boolean;
  text: string;
  etag: string;
  index: IndexInfo;
}

/** `list_tags` output, matching the outputSchema in src/mcp/tools.ts. */
export interface ListTagsResult {
  tags: Array<{ tag: string; count: number }>;
  total: number;
}

/** One `list_clients` entry, matching `ConnectedClient` in src/mcp/deps.ts plus the `firstParty` flag the tool adds. */
export interface ConnectedClientRow {
  clientId: string;
  name: string;
  scope: string;
  sessions: number;
  firstSeen: string;
  lastSeen: string;
  firstParty: boolean;
}

/** `list_clients` output. */
export interface ListClientsResult {
  clients: ConnectedClientRow[];
}

/** `get_usage` output (the usage page), mirroring the outputSchema in src/mcp/tools.ts. */
export interface UsageResult {
  plan: "free" | "personal" | "pro";
  unmetered: boolean;
  firstParty: boolean;
  client: string | null;
  period: { month: string; resetsAt: string };
  usage: {
    agentOperations: { used: number; limit: number };
    semanticSearches: { used: number; limit: number | null };
    /** Attachment storage used across every vault vs. the plan's cap (attachments). */
    attachmentStorage: { usedBytes: number; limitBytes: number };
    /** This month's download/inline-read bytes vs. the plan's fair-use cap (attachments). */
    egress: { usedBytes: number; limitBytes: number };
  };
  rateLimits: { operationsPerMinute: number };
  /** How many vaults this tenant's plan allows (the account view's "Vaults" card footer). */
  maxVaults: number;
  /** The plan's per-file size cap in bytes; 0 means attachments aren't on this plan (attachments). */
  maxFileSizeBytes: number;
}

/** One `list_vaults` entry, matching `vaultSummarySchema` in src/mcp/tools.ts. */
export interface VaultSummary {
  id: string;
  name: string;
  createdAt: string;
  isDefault: boolean;
}

/** `list_vaults` output. */
export interface ListVaultsResult {
  vaults: VaultSummary[];
  defaultVaultId: string | null;
}

/** `create_vault` output. */
export type CreateVaultResult = VaultSummary;

/** One `list_jobs`/`get_job_status` job row, matching `jobRecordSchema` in src/mcp/tools.ts (JobRecord in src/core/types.ts). */
export interface JobSummary {
  jobId: string;
  type: "import" | "export";
  vaultId: string;
  status: "uploading" | "queued" | "running" | "done" | "failed";
  createdAt: string;
  updatedAt: string;
  key: string;
  filename?: string;
  counts: { files: number; notes: number; attachments: number; skipped: number; bytes: number };
  error?: string;
  textOnly?: boolean;
}

/** `import_begin` output. */
export interface ImportBeginResult {
  jobId: string;
  uploadUrl: string;
  method: "PUT";
  headers: { "Content-Type": string };
  expiresAt: string;
  maxBytes: number;
}

/** `import_commit` / `export_begin` output. */
export interface JobQueuedResult {
  jobId: string;
  status: "queued";
}

/** `get_job_status` output: the job row plus a presigned download, present only for a done export. */
export interface JobStatusResult extends JobSummary {
  downloadUrl?: string;
  expiresAt?: string;
}

/** `list_jobs` output. */
export interface ListJobsResult {
  jobs: JobSummary[];
}
