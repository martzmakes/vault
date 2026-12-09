// Shared types for the vault core, AWS layer, MCP handler and indexer.
// Every task uses these exact names; do not redefine them elsewhere.

export interface Heading { level: number; text: string; slug: string; line: number }

export interface Link {
  target: string;
  heading: string | null;
  alias: string | null;
  embed: boolean;
  resolved: string | null;
}

export interface ParsedNote {
  path: string;
  title: string;
  frontmatter: Record<string, unknown>;
  frontmatterRaw: string | null;
  body: string;
  aliases: string[];
  tags: string[];
  headings: Heading[];
  links: Link[];
  attachments: string[];
  /** Set when the frontmatter block could not be parsed (malformed YAML, an
   * unsupported fence language such as `---toml`, or the disabled `---js`
   * engine). `frontmatter` is then `{}` and `body` is the whole note text. */
  frontmatterError?: string;
}

export interface Chunk {
  id: string;
  path: string;
  headingPath: string;
  heading: string | null;
  ordinal: number;
  text: string;
  hash: string;
}

/**
 * Bump when the indexer must reprocess existing notes to fill new index fields (see indexNote).
 * 3: inline tags are no longer read out of URLs and Markdown link destinations, so a reindex
 * drops the bogus tags already stored in sidecars, the graph and the lexical index.
 */
export const CURRENT_SIDECAR_SCHEMA = 3;

export interface Sidecar {
  path: string;
  etag: string;
  title: string;
  aliases: string[];
  tags: string[];
  frontmatter: Record<string, unknown>;
  headings: Heading[];
  outlinks: Link[];
  attachments: string[];
  chunks: Array<{ id: string; headingPath: string; hash: string }>;
  indexedAt: string;
  /** Absent on sidecars written before schema 2. */
  schemaVersion?: number;
}

export interface GraphNote {
  path: string;
  title: string;
  aliases: string[];
  tags: string[];
  headings: string[];
  outlinks: Link[];
  /** Added with the query layer; absent on graphs written before it (list_notes defaults them). */
  size?: number;
  modified?: string;
  sourceModified?: string | null;
  openTasks?: number;
  doneTasks?: number;
}

export interface Graph { version: 1; notes: Record<string, GraphNote> }

export interface Citation { path: string; heading: string | null; excerpt: string; score: number; url: string }

export interface VaultRecord { vaultId: string; name: string; createdAt: string; updatedAt: string }

/** A non-`.md` object directly in a folder, as returned by `VaultStore.list` and `list_attachments`. */
export interface AttachmentEntry { path: string; size: number; modified: string }

export interface AuthContext {
  tenantId: string;
  subject: string;
  scopes: string[];
  /** OAuth client_id the bearer token was issued to; null for tokens without the claim. */
  clientId: string | null;
}

/** One checkbox list item. `line` is 1-based and body-relative (after frontmatter), like Heading.line. */
export interface Task {
  line: number;
  text: string;
  done: boolean;
  heading: string | null;
  indent: number;
}

/** Per-tenant tasks index object (`index/tasks.json.gz`): only notes with at least one task appear. */
export interface TasksIndex {
  version: 1;
  notes: Record<string, Task[]>;
}

export type JobType = "import" | "export";
export type JobStatus = "uploading" | "queued" | "running" | "done" | "failed";

export interface JobCounts {
  files: number;
  notes: number;
  attachments: number;
  skipped: number;
  bytes: number;
}

/** A `JOB#<jobId>` row under `TENANT#<t>` (import/export jobs). */
export interface JobRecord {
  jobId: string;
  type: JobType;
  vaultId: string;
  status: JobStatus;
  createdAt: string;
  updatedAt: string;
  key: string;
  filename?: string;
  counts: JobCounts;
  error?: string;
  textOnly?: boolean;
}

/** Body of a `JobsQueue` message, enqueued by the MCP Lambda and consumed by `JobsFunction`. */
export interface JobMessage {
  tenantId: string;
  vaultId: string;
  jobId: string;
  type: JobType;
}

export type NoteChangeKind = "created" | "updated" | "deleted";

export interface NoteChangedPayload {
  path: string;
  kind: NoteChangeKind;
  vault: string;
  title?: string;
  tags?: string[];
  summary?: string;
}
