// Typed JSON-RPC client for the vault's `/mcp` endpoint, shared between the
// browser app and tests. Pure: no DOM, no storage; the request envelope
// (headers + params._meta) is copied exactly from `scripts/e2e.ts`, and tool
// argument names match the `inputSchema` keys in `src/mcp/tools.ts`.

import type {
  AttachmentUrlResult,
  BacklinksResult,
  BeginAttachmentUploadResult,
  CompleteTaskResult,
  CreateVaultResult,
  DeleteAttachmentResult,
  DeleteNoteResult,
  ImportBeginResult,
  JobQueuedResult,
  JobStatusResult,
  ListAttachmentsResult,
  ListClientsResult,
  ListDirectoryResult,
  ListJobsResult,
  ListNotesResult,
  ListTagsResult,
  ListTasksResult,
  ListVaultsResult,
  MoveNoteResult,
  OutgoingLinksResult,
  ReadAttachmentResult,
  ReadNoteResult,
  RelatedNotesResult,
  SearchResult,
  UsageResult,
  WriteAttachmentResult,
  WriteNoteResult,
} from "./types.js";

const PROTOCOL_VERSION = "2026-07-28";

export interface ToolResult {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}

export type CallTool = (name: string, args: Record<string, unknown>) => Promise<ToolResult>;

/** `structuredContent.code` values documented in docs/client-config.md "Errors". */
export type VaultErrorCode =
  | "INVALID_PATH"
  | "NOT_FOUND"
  | "ETAG_CONFLICT"
  | "DESTINATION_EXISTS"
  | "HEADING_NOT_FOUND"
  | "ACCESS_DENIED"
  | "INDEX_UNAVAILABLE"
  | "UPSTREAM_ERROR"
  | "INVALID_ARGUMENT"
  | "QUOTA_EXCEEDED"
  | "RATE_LIMITED"
  | "INVALID_CURSOR"
  | "TASK_MISMATCH"
  | "VAULT_NOT_FOUND"
  | "VAULT_EXISTS"
  | "JOB_NOT_FOUND"
  | "PLAN_REQUIRED"
  | "TOO_LARGE"
  | "UNKNOWN";

/** A tool call that came back with `isError: true`, or a JSON-RPC `error`. */
export class VaultToolError extends Error {
  readonly code: VaultErrorCode;
  readonly details: Record<string, unknown>;
  constructor(code: VaultErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "VaultToolError";
    this.code = code;
    this.details = details;
  }
}

/** The access token was missing/expired and a refresh did not recover it. */
export class AuthRequiredError extends Error {
  constructor(message = "Authentication is required.") {
    super(message);
    this.name = "AuthRequiredError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Turns an `isError: true` ToolResult into the VaultToolError the brief specifies. */
function toVaultToolError(result: ToolResult): VaultToolError {
  const structured = isRecord(result.structuredContent) ? result.structuredContent : {};
  const code = (typeof structured.code === "string" ? structured.code : "UNKNOWN") as VaultErrorCode;
  const message =
    typeof structured.message === "string"
      ? structured.message
      : result.content?.[0]?.text ?? "The vault tool call failed.";
  return new VaultToolError(code, message, structured);
}

let nextRequestId = 1;

export function createFetchCallTool(opts: {
  mcpUrl: string;
  getAccessToken: () => string | null;
  refreshAccessToken: () => Promise<string | null>;
  fetchImpl?: typeof fetch;
}): CallTool {
  // `fetch` is a method of the global object in browsers (it reads an
  // internal slot of `this`), so a bare reference to it throws "Illegal
  // invocation" once called through anything other than `window.fetch(...)`
  // — bind it once here rather than relying on every call site to do so.
  const fetchImpl = opts.fetchImpl ?? fetch.bind(globalThis);

  async function send(name: string, args: Record<string, unknown>, token: string | null): Promise<Response> {
    const body = {
      jsonrpc: "2.0",
      id: nextRequestId++,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    };
    return fetchImpl(opts.mcpUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${token ?? ""}`,
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": "tools/call",
        "Mcp-Name": name,
      },
      body: JSON.stringify(body),
    });
  }

  return async function callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    let token = opts.getAccessToken();
    let res = await send(name, args, token);

    if (res.status === 401) {
      token = await opts.refreshAccessToken();
      if (token === null) {
        throw new AuthRequiredError();
      }
      res = await send(name, args, token);
      if (res.status === 401) {
        throw new AuthRequiredError();
      }
    }

    // A gateway error (CloudFront 502/504 when a call outlives the origin
    // timeout, a Lambda crash) has an HTML/plain body; surface the status as
    // a VaultToolError instead of a raw JSON SyntaxError.
    let json: { error?: { message?: string }; result?: unknown };
    try {
      json = await res.json();
    } catch {
      throw new VaultToolError("UPSTREAM_ERROR", `The vault returned HTTP ${res.status} with no usable response.`);
    }
    if (json.error) {
      throw new VaultToolError("UNKNOWN", json.error.message ?? "The vault tool call failed.");
    }
    const result = (json.result ?? {}) as ToolResult;
    if (result.isError === true) {
      throw toVaultToolError(result);
    }
    return result;
  };
}

export class VaultClient {
  /** The vault id (or name) to send with every vault-scoped call, set by
   * `setVault` (the vault switcher, main.ts's boot/onChange). `null` means
   * no `vault` argument at all — the server resolves the tenant's default. */
  private vault: string | null = null;

  constructor(private readonly call: CallTool) {}

  setVault(vault: string | null): void {
    this.vault = vault;
  }

  getVault(): string | null {
    return this.vault;
  }

  private vaultArg(): { vault: string } | Record<string, never> {
    return this.vault ? { vault: this.vault } : {};
  }

  private vaultArgOr(vault: string | undefined): { vault: string } | Record<string, never> {
    return vault !== undefined ? { vault } : this.vaultArg();
  }

  private async callStructured<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const result = await this.call(name, args);
    return result.structuredContent as T;
  }

  listDirectory(path: string): Promise<ListDirectoryResult> {
    return this.callStructured("list_directory", { path, ...this.vaultArg() });
  }

  readNote(path: string, heading?: string): Promise<ReadNoteResult> {
    return this.callStructured("read_note", { path, ...(heading !== undefined ? { heading } : {}), ...this.vaultArg() });
  }

  writeNote(path: string, content: string, ifMatch?: string): Promise<WriteNoteResult> {
    return this.callStructured("write_note", {
      path,
      content,
      ...(ifMatch !== undefined ? { if_match: ifMatch } : {}),
      ...this.vaultArg(),
    });
  }

  deleteNote(path: string): Promise<DeleteNoteResult> {
    return this.callStructured("delete_note", { path, ...this.vaultArg() });
  }

  moveNote(from: string, to: string): Promise<MoveNoteResult> {
    return this.callStructured("move_note", { from, to, ...this.vaultArg() });
  }

  searchText(query: string): Promise<SearchResult> {
    return this.callStructured("search_text", { query, ...this.vaultArg() });
  }

  semanticSearch(query: string, topK?: number): Promise<SearchResult> {
    return this.callStructured("semantic_search", { query, ...(topK !== undefined ? { top_k: topK } : {}), ...this.vaultArg() });
  }

  getBacklinks(path: string): Promise<BacklinksResult> {
    return this.callStructured("get_backlinks", { path, ...this.vaultArg() });
  }

  getOutgoingLinks(path: string): Promise<OutgoingLinksResult> {
    return this.callStructured("get_outgoing_links", { path, ...this.vaultArg() });
  }

  getRelatedNotes(path: string): Promise<RelatedNotesResult> {
    return this.callStructured("get_related_notes", { path, ...this.vaultArg() });
  }

  getUsage(): Promise<UsageResult> {
    return this.callStructured("get_usage", {});
  }

  listNotes(
    args: {
      folder?: string;
      recursive?: boolean;
      tag?: string;
      sort?: "path" | "modified" | "title";
      order?: "asc" | "desc";
      limit?: number;
      cursor?: string;
    } = {},
  ): Promise<ListNotesResult> {
    return this.callStructured("list_notes", { ...args, ...this.vaultArg() });
  }

  listTasks(
    args: { folder?: string; tag?: string; status?: "open" | "done" | "all"; limit?: number; cursor?: string } = {},
  ): Promise<ListTasksResult> {
    return this.callStructured("list_tasks", { ...args, ...this.vaultArg() });
  }

  completeTask(args: { path: string; line: number; done?: boolean; expect_text?: string; if_match?: string }): Promise<CompleteTaskResult> {
    return this.callStructured("complete_task", { ...args, ...this.vaultArg() });
  }

  listTags(): Promise<ListTagsResult> {
    return this.callStructured("list_tags", { ...this.vaultArg() });
  }

  listClients(): Promise<ListClientsResult> {
    return this.callStructured("list_clients", {});
  }

  listVaults(): Promise<ListVaultsResult> {
    return this.callStructured("list_vaults", {});
  }

  createVault(name: string, makeDefault?: boolean): Promise<CreateVaultResult> {
    return this.callStructured("create_vault", makeDefault !== undefined ? { name, make_default: makeDefault } : { name });
  }

  /** `vault` targets that vault for this one call instead of the selected
   * one, without touching the client's selection (an import/export started
   * from the account page names its own vault, and the user may switch
   * vaults while its upload runs). */
  importBegin(filename?: string, vault?: string): Promise<ImportBeginResult> {
    return this.callStructured("import_begin", { ...(filename !== undefined ? { filename } : {}), ...this.vaultArgOr(vault) });
  }

  importCommit(jobId: string, vault?: string): Promise<JobQueuedResult> {
    return this.callStructured("import_commit", { job_id: jobId, ...this.vaultArgOr(vault) });
  }

  exportBegin(vault?: string): Promise<JobQueuedResult> {
    return this.callStructured("export_begin", { ...this.vaultArgOr(vault) });
  }

  getJobStatus(jobId: string): Promise<JobStatusResult> {
    return this.callStructured("get_job_status", { job_id: jobId, ...this.vaultArg() });
  }

  /** `allVaults: true` omits the `vault` argument even when one is selected,
   * listing the tenant's jobs across every vault (the account page's Jobs
   * card, whose rows each name their vault). */
  listJobs(limit?: number, opts: { allVaults?: boolean } = {}): Promise<ListJobsResult> {
    return this.callStructured("list_jobs", { ...(limit !== undefined ? { limit } : {}), ...(opts.allVaults ? {} : this.vaultArg()) });
  }

  // ---------------------------------------------------------------------------
  // Attachments: docs/specs/2026-10-04-m4-attachments-design.md section 3.
  // ---------------------------------------------------------------------------

  listAttachments(
    args: { folder?: string; recursive?: boolean; limit?: number; cursor?: string } = {},
  ): Promise<ListAttachmentsResult> {
    return this.callStructured("list_attachments", { ...args, ...this.vaultArg() });
  }

  getAttachmentUrl(path: string, from?: string): Promise<AttachmentUrlResult> {
    return this.callStructured("get_attachment_url", { path, ...(from !== undefined ? { from } : {}), ...this.vaultArg() });
  }

  readAttachment(path: string, from?: string): Promise<ReadAttachmentResult> {
    return this.callStructured("read_attachment", { path, ...(from !== undefined ? { from } : {}), ...this.vaultArg() });
  }

  beginAttachmentUpload(path: string, size: number, contentType?: string): Promise<BeginAttachmentUploadResult> {
    return this.callStructured("begin_attachment_upload", {
      path,
      size,
      ...(contentType !== undefined ? { content_type: contentType } : {}),
      ...this.vaultArg(),
    });
  }

  writeAttachment(path: string, base64: string, contentType?: string): Promise<WriteAttachmentResult> {
    return this.callStructured("write_attachment", {
      path,
      base64,
      ...(contentType !== undefined ? { content_type: contentType } : {}),
      ...this.vaultArg(),
    });
  }

  deleteAttachment(path: string): Promise<DeleteAttachmentResult> {
    return this.callStructured("delete_attachment", { path, ...this.vaultArg() });
  }
}
