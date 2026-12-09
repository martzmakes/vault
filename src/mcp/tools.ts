// Thirty-five tools total (see the end of this comment), registered on an McpServer instance: twenty-seven
// vault-scoped tools (list_directory, list_notes, list_tasks, complete_task,
// read_note, write_note, delete_note, move_note, search_text,
// semantic_search, get_backlinks, get_outgoing_links, get_index_status,
// get_related_notes, open_vault_viewer, list_tags, import_begin,
// import_commit, export_begin, get_job_status, list_jobs, list_attachments,
// get_attachment_url, read_attachment, begin_attachment_upload,
// write_attachment, delete_attachment), each taking an optional `vault`
// argument (id or name; defaults to the tenant's default vault) and running
// through withVault (which meters first, then resolves the vault); plus
// three tenant-level metered tools (list_clients, list_vaults, create_vault)
// via withMeter; plus get_usage, never metered; plus the live-viewer /
// OpenAI-extension tools (ADR 0012): get_note_version (app-only, the viewer's
// live-update check) and search_mentions (app-only, composer at-mentions),
// both rate-guarded by uiRateLimited but never metered, and get_settings /
// update_settings (openai/settings), never metered. Thirty-five in all. The
// `vault_note` resource template serves vault:// note URIs (metered as
// read_note).
// Every path-taking tool normalizes its input with normalizeVaultPath.
// import_begin/import_commit/export_begin/get_job_status/list_jobs (import/export
// jobs) only write JOB# rows, presign S3 URLs and enqueue a JobMessage for the
// jobs Lambda (src/jobs/handler.ts) to actually unpack or pack a zip — see
// docs/specs/2026-10-03-m3b-import-export-design.md.
// list_attachments/get_attachment_url/read_attachment/
// begin_attachment_upload/write_attachment/delete_attachment manage the
// non-`.md` objects already under the vault's `vault/` prefix, gated by the
// plan's attachment-feature, per-file and storage caps (lib/plans.ts via
// resolveEntitlements) and the monthly egress counter — see
// docs/specs/2026-10-04-m4-attachments-design.md. Every failure —
// a VaultPathError, a stale if_match, a move_note destination collision, AWS
// AccessDenied(Exception), an unreachable graph/lexical index, any other AWS
// failure, or a validation rule the input schema can't express — is turned
// into an isError tool result via the shared toolError/handleToolError
// helpers below, carrying a structuredContent.code (INVALID_PATH, NOT_FOUND,
// ETAG_CONFLICT, DESTINATION_EXISTS, HEADING_NOT_FOUND, ACCESS_DENIED,
// INDEX_UNAVAILABLE, UPSTREAM_ERROR, INVALID_ARGUMENT, QUOTA_EXCEEDED,
// RATE_LIMITED, TASK_MISMATCH, VAULT_NOT_FOUND, VAULT_EXISTS, JOB_NOT_FOUND,
// PLAN_REQUIRED, TOO_LARGE) plus any relevant fields, so AI clients can
// branch on the failure kind without parsing content[0].text. The text
// always starts with "<code>: " and still carries every substring older
// text-matching callers (scripts/e2e.ts logging, this file's own tests)
// relied on, e.g. "stale if_match", "note not found", "traverse",
// "AccessDenied".
import * as z from "zod";
import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import { inputRequired, inputResponse, ResourceTemplate, type McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { parseNote } from "../core/obsidian.js";
import { resolveLink } from "../core/links.js";
import { searchLexical } from "../core/lexical.js";
import { relatedNotes } from "../core/related.js";
import { toggleTaskLine } from "../core/tasks.js";
import { appendToNote, replaceInNote } from "../core/edits.js";
import { normalizeVaultPath, VaultPathError, vaultKey } from "../core/paths.js";
import type { AuthContext, Citation, Heading, JobRecord, Link, VaultRecord } from "../core/types.js";
import { attachmentUrl, noteUrl } from "../core/urls.js";
import { resolveEntitlements, type Entitlements } from "../../lib/plans.js";
import type { Deps, IndexStoreLike, TenantRecord, VaultStoreLike, VaultStores, VectorStoreLike } from "./deps.js";
import { decodeCursor, encodeCursor } from "./cursor.js";
import {
  decide,
  defaultTenantRecord,
  firstPartyClientId,
  minuteWindow,
  monthKey,
  monthResetsAt,
  type MeterKind,
  type MeterSpec,
} from "./entitlements.js";
import { isJobId, newJobId } from "../jobs/ids.js";
import { ATTACHMENT_URL_SECONDS, INLINE_ATTACHMENT_MAX_BYTES, MAX_ZIP_BYTES, PRESIGN_SECONDS } from "../jobs/limits.js";
import { contentTypeFor } from "../jobs/content-types.js";
import { downloadResponseOverrides, isImageBlockType, isMarkdownPath, resolveAttachmentPath, validateContentType } from "./attachments.js";
import { getAttachmentsList, getStorageUsed, invalidateAttachments, resetAttachmentCaches } from "./attachments-cache.js";
import { getTasksView, getVaultView, type VaultView } from "./vault-cache.js";
import { VIEWER_RESOURCE_URI, viewerIcons, viewerToolMeta } from "./widget-meta.js";
import { SETTINGS_READ_TOOL, SETTINGS_UPDATE_TOOL, parseSettingsUpdate, settingsReadResult, settingsValues, withDefaults } from "./settings.js";
import { MENTIONS_SEARCH_TOOL, NOTE_URI_TEMPLATE, noteResourceUri, parseNoteResourceUri, rankMentions } from "./mentions.js";

export { VIEWER_RESOURCE_URI };
export const VIEWER_MIME_TYPE = RESOURCE_MIME_TYPE;

const headingSchema = z.object({
  level: z.number(),
  text: z.string(),
  slug: z.string(),
  line: z.number(),
});

const linkSchema = z.object({
  target: z.string(),
  heading: z.string().nullable(),
  alias: z.string().nullable(),
  embed: z.boolean(),
  resolved: z.string().nullable(),
});

const citationSchema = z.object({
  path: z.string(),
  heading: z.string().nullable(),
  excerpt: z.string(),
  score: z.number(),
  url: z.string(),
});

/** Every index-backed tool whose results lag a just-completed write/delete/move by up to a minute. */
const INDEX_AFFECTS = [
  "search_text",
  "semantic_search",
  "get_backlinks",
  "get_outgoing_links",
  "get_related_notes",
  "list_notes",
  "list_tasks",
] as const;

const indexQueuedSchema = z.object({
  status: z.literal("queued"),
  expectedWithinSeconds: z.literal(60),
  affects: z.array(z.string()),
  checkWith: z.literal("get_index_status"),
});

/** The `index` field every write_note/delete_note/move_note success carries. */
function indexQueued() {
  return {
    status: "queued" as const,
    expectedWithinSeconds: 60 as const,
    affects: [...INDEX_AFFECTS],
    checkWith: "get_index_status" as const,
  };
}

/** A note's standing in the link graph: in it, saved but not yet in it, or nowhere. */
type GraphIndexState = "indexed" | "pending" | "absent";
const graphIndexStateSchema = z.enum(["indexed", "pending", "absent"]);

async function graphIndexState(view: VaultView, vault: VaultStoreLike, path: string): Promise<GraphIndexState> {
  if (view.graph.notes[path]) return "indexed";
  return (await vault.exists(path)) ? "pending" : "absent";
}

type ToolResult = {
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  structuredContent?: unknown;
  isError?: true;
};

function ok(text: string, structuredContent: unknown): ToolResult {
  return { content: [{ type: "text", text }], structuredContent };
}

/** Object-metadata key naming the client that made a write; read_note returns it as writtenBy. */
const WRITTEN_BY = "written-by";

/**
 * Metadata for a write made on behalf of `ctx`'s client. S3 user metadata is
 * ASCII, and a client id is a URL (client ID metadata document) or a UUID
 * (dynamic registration), so anything else is dropped rather than encoded.
 * Stored on the object, so each S3 version keeps its own author.
 */
function authorMetadata(ctx: AuthContext): Record<string, string> {
  const id = (ctx.clientId ?? "").replace(/[^\x21-\x7e]/g, "").slice(0, 512);
  return id.length > 0 ? { [WRITTEN_BY]: id } : {};
}

/** How many times append_note re-reads and retries when another write lands between its read and its write. */
const APPEND_ATTEMPTS = 4;

/** The single place every isError result is built: text starts with "<code>: ", structuredContent always carries { code, message, ...fields }. */
function toolError(code: string, message: string, fields: Record<string, unknown> = {}): ToolResult {
  return {
    content: [{ type: "text", text: `${code}: ${message}` }],
    isError: true,
    structuredContent: { code, message, ...fields },
  };
}

function isPreconditionFailed(err: unknown): err is { currentEtag: string } {
  return typeof err === "object" && err !== null && "currentEtag" in err;
}

function isDestinationExists(err: unknown): err is { name: string; message?: string } {
  if (typeof err !== "object" || err === null || !("name" in err)) return false;
  return (err as { name: unknown }).name === "DestinationExists";
}

function isAccessDenied(err: unknown): err is { name: string; message?: string } {
  if (typeof err !== "object" || err === null || !("name" in err)) return false;
  const name = (err as { name: unknown }).name;
  return name === "AccessDenied" || name === "AccessDeniedException";
}

/** Thrown by loadVaultView when the graph/lexical index fails to load for a reason other than AccessDenied. */
class IndexUnavailableError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "IndexUnavailableError";
  }
}

/** getVaultView, with a load failure classified as IndexUnavailableError (AccessDenied passes through as-is). */
async function loadVaultView(cacheKey: string, index: IndexStoreLike) {
  try {
    return await getVaultView(cacheKey, index);
  } catch (err) {
    if (isAccessDenied(err)) throw err;
    throw new IndexUnavailableError(err);
  }
}

/** getTasksView, with a load failure classified as IndexUnavailableError (AccessDenied passes through as-is). */
async function loadTasksView(cacheKey: string, index: IndexStoreLike) {
  try {
    return await getTasksView(cacheKey, index);
  } catch (err) {
    if (isAccessDenied(err)) throw err;
    throw new IndexUnavailableError(err);
  }
}

/** Per-call context handleToolError uses to fill in a code's fields; callers pass whatever they have in scope. */
interface ErrorContext {
  path?: string;
  from?: string;
  to?: string;
  service?: "bedrock" | "s3" | "s3vectors" | "dynamodb";
}

/** Shared error handling for every tool: VaultPathError, index-unavailable, stale if_match, move_note collisions, AWS AccessDenied, and everything else. */
function handleToolError(err: unknown, context: ErrorContext = {}): ToolResult {
  if (err instanceof VaultPathError) {
    const path = context.path ?? context.to ?? context.from ?? "";
    return toolError("INVALID_PATH", err.message, { path });
  }
  if (err instanceof IndexUnavailableError) {
    return toolError("INDEX_UNAVAILABLE", `vault index is unavailable: ${err.message}`);
  }
  if (isPreconditionFailed(err)) {
    return toolError("ETAG_CONFLICT", `write rejected: stale if_match (currentEtag: ${err.currentEtag})`, {
      path: context.path ?? "",
      currentEtag: err.currentEtag,
    });
  }
  if (isDestinationExists(err)) {
    return toolError("DESTINATION_EXISTS", (err as Error).message ?? "destination already exists", {
      from: context.from ?? "",
      to: context.to ?? "",
    });
  }
  if (isAccessDenied(err)) {
    const name = (err as { name: string }).name;
    const path = context.path ?? context.from;
    return toolError("ACCESS_DENIED", `${name}: ${(err as Error).message ?? "access denied"}`, path ? { path } : {});
  }
  const service = context.service ?? "s3";
  const name = err instanceof Error ? err.name : undefined;
  const message = name && name !== "Error" ? name : err instanceof Error ? err.message : String(err);
  return toolError("UPSTREAM_ERROR", message, { service });
}

/**
 * Extracts the section for a heading: the heading line through the line
 * before the next heading of the same or higher level (or end of body).
 * Returns null when no heading matches (case-insensitive text match).
 */
function extractHeadingSection(body: string, headings: Heading[], headingQuery: string): string | null {
  const target = headings.find((h) => h.text.trim().toLowerCase() === headingQuery.trim().toLowerCase());
  if (!target) return null;

  const lines = body.split("\n");
  let endLine = lines.length; // inclusive, 1-indexed
  for (const h of headings) {
    if (h.line > target.line && h.level <= target.level) {
      endLine = h.line - 1;
      break;
    }
  }

  return lines.slice(target.line - 1, endLine).join("\n");
}

/** ~`windowSize` characters of `body` centered on [matchIndex, matchIndex + matchLength). */
function excerptAround(body: string, matchIndex: number, matchLength: number, windowSize: number): string {
  const center = matchIndex + matchLength / 2;
  const half = windowSize / 2;
  let start = Math.max(0, Math.floor(center - half));
  const end = Math.min(body.length, start + windowSize);
  start = Math.max(0, end - windowSize);
  return body.slice(start, end);
}

// ---------------------------------------------------------------------------
// Text rendering (final review I9). Every tool's content[0].text carries the
// useful payload so a client that forwards only `content` to the model (common
// for plain MCP clients) still gets the data; structuredContent is unchanged.
// ---------------------------------------------------------------------------

const TEXT_EXCERPT_CHARS = 240;

/** Collapse whitespace and cap length so one hit stays on one line. */
function oneLine(text: string, max = TEXT_EXCERPT_CHARS): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function bulletList(items: string[], empty = "(none)"): string {
  return items.length === 0 ? empty : items.map((i) => `- ${i}`).join("\n");
}

/** A score to 3 decimals, the leading column of every ranked text line. */
function fmtScore(score: number): string {
  return score.toFixed(3);
}

/** `0.566  path — heading — excerpt` (heading omitted when null), one per line. */
function citationLines(citations: Citation[]): string {
  return citations
    .map((c) => {
      const parts = [c.path, ...(c.heading ? [c.heading] : []), oneLine(c.excerpt)];
      return `${fmtScore(c.score)}  ${parts.join(" — ")}`;
    })
    .join("\n");
}

/** `target#heading -> resolved path` (or `(unresolved)`), one bullet per outgoing link. */
function linkLines(links: Link[]): string {
  return bulletList(
    links.map((l) => {
      const target = `${l.embed ? "!" : ""}${l.target}${l.heading ? `#${l.heading}` : ""}`;
      return `${target} -> ${l.resolved ?? "(unresolved)"}`;
    }),
  );
}

function resultsText(citations: Citation[]): string {
  if (citations.length === 0) return "No results.";
  return `Found ${citations.length} result(s):\n${citationLines(citations)}`;
}

/** The last segment of a "Title > Section > Subsection" heading path, or null when it's just the title. */
function headingFromPath(headingPath: string): string | null {
  const idx = headingPath.lastIndexOf(" > ");
  if (idx === -1) return null;
  return headingPath.slice(idx + 3);
}

// ---------------------------------------------------------------------------
// list_notes / list_tasks helpers
// ---------------------------------------------------------------------------

const EPOCH = "1970-01-01T00:00:00.000Z";

/** The public host used to build note URLs, or "" when unset (e.g. in tests that don't set it). */
function host(): string {
  return process.env.PUBLIC_HOST ?? "";
}

/** Lower-case a tag and strip a leading "#", so "#Project" and "project" compare equal. */
function normalizeTag(tag: string): string {
  const lower = tag.toLowerCase();
  return lower.startsWith("#") ? lower.slice(1) : lower;
}

/** Whether any of `noteTags` matches `wanted` (already normalized), including a nested tag like "project/vault" matching "project". */
function tagMatches(noteTags: string[], wanted: string): boolean {
  return noteTags.some((t) => {
    const lower = t.toLowerCase();
    return lower === wanted || lower.startsWith(`${wanted}/`);
  });
}

/**
 * Normalize a `folder` filter for list_notes/list_tasks: `undefined`, `""`, `"."` and `"./"`
 * all mean the whole vault, and a trailing slash (or run of them, including a lone "/") is
 * stripped so "Projects/" matches the same notes as "Projects" instead of building an
 * "under Projects//" prefix that matches nothing.
 */
function normalizeFolderFilter(folder: string | undefined): string {
  if (folder === undefined) return "";
  const stripped = folder.replace(/\/+$/, "");
  if (stripped === "" || stripped === ".") return "";
  return normalizeVaultPath(stripped);
}

/** Whether `path` is under `folder` ("" matches everything); with `recursive: false`, only direct children. */
function underFolder(path: string, folder: string, recursive: boolean): boolean {
  if (folder === "") return true;
  const prefix = `${folder}/`;
  if (!path.startsWith(prefix)) return false;
  if (recursive) return true;
  return !path.slice(prefix.length).includes("/");
}

/** A GraphNote's list_notes projection: older fields default (size 0, epoch modified, no tasks), and a stable web URL. */
function noteSummary(note: { path: string; title: string; tags: string[]; size?: number; modified?: string; sourceModified?: string | null; openTasks?: number; doneTasks?: number }, vaultId: string) {
  return {
    path: note.path,
    title: note.title,
    tags: note.tags,
    size: note.size ?? 0,
    modified: note.modified ?? EPOCH,
    sourceModified: note.sourceModified ?? null,
    openTasks: note.openTasks ?? 0,
    doneTasks: note.doneTasks ?? 0,
    url: noteUrl(host(), vaultId, note.path),
  };
}

/** True when this request's client declares the form elicitation the OpenAI extension requires (core `elicitation.form` and `extensions["openai/elicitation"].form`). */
function supportsOpenAiFormElicitation(reqCtx: ServerContext | undefined): boolean {
  const envelope = (reqCtx?.mcpReq as { envelope?: Record<string, unknown> } | undefined)?.envelope ?? {};
  const caps = envelope["io.modelcontextprotocol/clientCapabilities"] as
    | { elicitation?: { form?: unknown }; extensions?: Record<string, { form?: unknown } | undefined> }
    | undefined;
  return Boolean(caps?.elicitation?.form && caps.extensions?.["openai/elicitation"]?.form);
}

export const DELETE_CONFIRM_KEY = "confirm_delete";

/**
 * delete_note's confirmation gate. Returns the input_required result (first
 * round), a "not deleted" result (declined, cancelled or unticked), or null to
 * go ahead (confirmed, or a client without OpenAI form elicitation). Per the
 * spec, the core requestedSchema is empty and the real form travels in
 * `_meta["openai/elicitation"].requestedSchema`.
 */
function deleteConfirmation(path: string, reqCtx: ServerContext | undefined): ToolResult | ReturnType<typeof inputRequired> | null {
  if (!supportsOpenAiFormElicitation(reqCtx)) return null;
  const answer = inputResponse((reqCtx?.mcpReq as { inputResponses?: Record<string, unknown> } | undefined)?.inputResponses, DELETE_CONFIRM_KEY);
  if (answer.kind === "missing") {
    return inputRequired({
      inputRequests: {
        [DELETE_CONFIRM_KEY]: inputRequired.elicit({
          mode: "form",
          message: `Delete "${path}"? Old versions are kept for 30 days.`,
          requestedSchema: { type: "object", properties: {} },
          _meta: {
            "openai/elicitation": {
              requestedSchema: {
                type: "object",
                properties: {
                  confirm: { type: "boolean", title: `Delete ${path}`, description: "Search and links stop returning it within about a minute.", default: false },
                },
                required: ["confirm"],
              },
            },
          },
        } as Parameters<typeof inputRequired.elicit>[0]),
      },
    });
  }
  if (answer.kind === "elicit" && answer.action === "accept" && answer.content?.confirm === true) return null;
  return ok(`Not deleted: the user did not confirm deleting ${path}.`, { deleted: false, index: indexQueued() });
}

/** Which counters each tool consumes. get_usage is deliberately absent: never metered. */
const METERS: Record<string, MeterSpec> = {
  list_directory: { readOnly: true, kinds: ["operation"] },
  read_note: { readOnly: true, kinds: ["operation"] },
  write_note: { readOnly: false, kinds: ["operation"] },
  delete_note: { readOnly: false, kinds: ["operation"] },
  move_note: { readOnly: false, kinds: ["operation"] },
  search_text: { readOnly: true, kinds: ["operation"] },
  semantic_search: { readOnly: true, kinds: ["operation", "semantic_search"] },
  get_backlinks: { readOnly: true, kinds: ["operation"] },
  get_outgoing_links: { readOnly: true, kinds: ["operation"] },
  get_index_status: { readOnly: true, kinds: ["operation"] },
  get_related_notes: { readOnly: true, kinds: ["operation", "semantic_search"] },
  open_vault_viewer: { readOnly: true, kinds: ["operation"] },
  list_notes: { readOnly: true, kinds: ["operation"] },
  list_tasks: { readOnly: true, kinds: ["operation"] },
  complete_task: { readOnly: false, kinds: ["operation"] },
  append_note: { readOnly: false, kinds: ["operation"] },
  edit_note: { readOnly: false, kinds: ["operation"] },
  list_tags: { readOnly: true, kinds: ["operation"] },
  list_clients: { readOnly: true, kinds: ["operation"] },
  list_vaults: { readOnly: true, kinds: ["operation"] },
  create_vault: { readOnly: false, kinds: ["operation"] },
  import_begin: { readOnly: false, kinds: ["operation"] },
  import_commit: { readOnly: false, kinds: ["operation"] },
  export_begin: { readOnly: false, kinds: ["operation"] },
  get_job_status: { readOnly: true, kinds: ["operation"] },
  list_jobs: { readOnly: true, kinds: ["operation"] },
  list_attachments: { readOnly: true, kinds: ["operation"] },
  get_attachment_url: { readOnly: true, kinds: ["operation"] },
  read_attachment: { readOnly: true, kinds: ["operation"] },
  begin_attachment_upload: { readOnly: false, kinds: ["operation"] },
  write_attachment: { readOnly: false, kinds: ["operation"] },
  delete_attachment: { readOnly: false, kinds: ["operation"] },
};

/**
 * UI-driven calls that must not spend the client's agent allowance or its
 * per-minute rate limit (which the model shares with the viewer it opened):
 * the viewer's live-update version checks (get_note_version) and composer
 * at-mention typeahead (search_mentions). An in-container sliding window
 * caps each tenant+client so a runaway page cannot hammer S3; it is a guard,
 * not a quota, so it is deliberately not shared across containers.
 */
export const UI_CALLS_PER_MINUTE = 120;
const uiCallWindows = new Map<string, number[]>();

function uiRateLimited(ctx: AuthContext, now: Date): ToolResult | null {
  const key = `${ctx.tenantId}#${ctx.clientId ?? "unknown"}`;
  const t = now.getTime();
  const recent = (uiCallWindows.get(key) ?? []).filter((at) => t - at < 60_000);
  if (recent.length >= UI_CALLS_PER_MINUTE) {
    uiCallWindows.set(key, recent);
    const retryAfterSeconds = Math.max(1, Math.ceil((recent[0]! + 60_000 - t) / 1000));
    return toolError("RATE_LIMITED", `too many viewer/mention calls; retry in ${retryAfterSeconds}s`, {
      limit: UI_CALLS_PER_MINUTE,
      window: "minute",
      retryAfterSeconds,
    });
  }
  recent.push(t);
  uiCallWindows.set(key, recent);
  return null;
}

const ENTITLEMENTS_CACHE_MS = 60_000;
const VAULTS_CACHE_MS = 30_000;
const RATE_TTL_SECONDS = 120;
const tenantCache = new Map<string, { record: TenantRecord; at: number }>();
const vaultsCache = new Map<string, { vaults: VaultRecord[]; at: number }>();

/** Test-only: drop every cached tenant record and vault list. */
export function resetEntitlementsCache(): void {
  tenantCache.clear();
  vaultsCache.clear();
  uiCallWindows.clear();
  resetAttachmentCaches();
}

async function loadTenant(deps: Deps, tenantId: string, now: Date): Promise<TenantRecord> {
  const cached = tenantCache.get(tenantId);
  if (cached && now.getTime() - cached.at < ENTITLEMENTS_CACHE_MS) return cached.record;
  const record = (await deps.tenants.getTenant(tenantId)) ?? defaultTenantRecord(tenantId);
  tenantCache.set(tenantId, { record, at: now.getTime() });
  return record;
}

/** The tenant's vault registry rows, cached for {@link VAULTS_CACHE_MS}
 * unless `fresh` (create_vault's checks, and resolveVault's retry on a miss:
 * another Lambda container may have created a vault this one hasn't seen). */
async function loadVaults(deps: Deps, tenantId: string, now: Date, fresh = false): Promise<VaultRecord[]> {
  const cached = vaultsCache.get(tenantId);
  if (!fresh && cached && now.getTime() - cached.at < VAULTS_CACHE_MS) return cached.vaults;
  const vaults = await deps.tenants.listVaults(tenantId);
  vaultsCache.set(tenantId, { vaults, at: now.getTime() });
  return vaults;
}

function findVault(vaults: VaultRecord[], wanted: string): VaultRecord | undefined {
  return vaults.find((v) => v.vaultId === wanted) ?? vaults.find((v) => v.name.toLowerCase() === wanted.toLowerCase());
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Resolves the vault a tool call should run against: the `vault` argument
 * (matched by id, then by case-insensitive name) when given, else the
 * tenant's default vault, else the tenant's single vault when it has
 * exactly one, else VAULT_NOT_FOUND naming list_vaults. A tenant with no
 * META row and no VAULT# rows (every tenant before the vault migration
 * runs) always lands on VAULT_NOT_FOUND here, never a 500 or a vault that
 * looks real but isn't.
 */
async function resolveVault(ctx: AuthContext, deps: Deps, arg: string | undefined, now: Date): Promise<{ vaultId: string } | ToolResult> {
  const vaults = await loadVaults(deps, ctx.tenantId, now);
  if (arg !== undefined) {
    const wanted = arg.trim();
    // A miss against the cached list is re-checked against the table once:
    // the vault may have just been created through another container.
    const hit = findVault(vaults, wanted) ?? findVault(await loadVaults(deps, ctx.tenantId, now, true), wanted);
    return hit ? { vaultId: hit.vaultId } : toolError("VAULT_NOT_FOUND", `vault not found: ${wanted}; call list_vaults`, { vault: wanted });
  }
  const tenant = await loadTenant(deps, ctx.tenantId, now);
  if (tenant.defaultVaultId && vaults.some((v) => v.vaultId === tenant.defaultVaultId)) return { vaultId: tenant.defaultVaultId };
  if (vaults.length === 1) return { vaultId: vaults[0]!.vaultId };
  return toolError("VAULT_NOT_FOUND", "no default vault; call list_vaults", {});
}

/** Every vault-scoped tool's `vault` input field: shared so the description stays identical everywhere. */
const vaultArgSchema = z.string().optional().describe("Vault id or name; defaults to the tenant's default vault.");

function isFirstParty(ctx: AuthContext): boolean {
  const host = process.env.PUBLIC_HOST;
  return host !== undefined && ctx.clientId === firstPartyClientId(host);
}

/** A human clicking through notes fires several calls per view; 4x the plan's per-minute rate is generous for a person and still stops a script. */
const FIRST_PARTY_RATE_MULTIPLIER = 4;

/**
 * Runs the metering gate for one tool call. Returns null to proceed, or the
 * isError tool result to return instead. Fails open: a metering-store
 * failure is logged and the call proceeds (pricing rule 2 says quotas must
 * never create a bill, not that an outage must block paying users; the
 * per-minute rate limit is the backstop and is itself best-effort here).
 *
 * First-party (Vault's own web app) is not exempt from metering: it skips
 * only operation counting and the operations quota (humans aren't billed
 * for agent operations), and gets a 4x rate-limit multiplier. The
 * semantic-search quota and its usage counter still apply, so the web app
 * can't be used to bypass what a plan sells.
 */
async function meter(ctx: AuthContext, deps: Deps, toolName: string): Promise<ToolResult | null> {
  const spec = METERS[toolName];
  if (!spec) return null;
  const now = (deps.now ?? (() => new Date()))();
  try {
    const tenant = await loadTenant(deps, ctx.tenantId, now);
    const firstParty = isFirstParty(ctx);
    const effectiveSpec: MeterSpec = firstParty ? { ...spec, kinds: spec.kinds.filter((k) => k !== "operation") } : spec;
    const base = resolveEntitlements(tenant.plan, tenant.overrides);
    const entitlements = resolveEntitlements(
      tenant.plan,
      tenant.overrides,
      firstParty ? { operationsPerMinute: base.operationsPerMinute * FIRST_PARTY_RATE_MULTIPLIER } : undefined,
    );
    const month = monthKey(now);
    const minute = minuteWindow(now);
    const clientKey = ctx.clientId ?? "unknown";
    const [usage, operations] = await Promise.all([
      deps.tenants.getUsage(ctx.tenantId, month),
      deps.tenants.incrementRate(ctx.tenantId, clientKey, `ops#${minute}`, RATE_TTL_SECONDS),
    ]);
    const exhausted = usage.agentOperations >= entitlements.monthlyAgentOperations;
    const trickle =
      exhausted && effectiveSpec.readOnly && !tenant.unmetered && effectiveSpec.kinds.includes("operation")
        ? await deps.tenants.incrementRate(ctx.tenantId, clientKey, `trickle#${minute}`, RATE_TTL_SECONDS)
        : 0;
    const decision = decide({ entitlements, usage, rates: { operations, trickle }, spec: effectiveSpec, now });
    const count: MeterKind[] = tenant.unmetered ? effectiveSpec.kinds : decision.allow ? decision.count : [];
    if (!decision.allow && !tenant.unmetered) {
      return toolError(decision.error.code, decision.error.message, decision.error.fields);
    }
    await Promise.all(
      count.map((kind) => {
        const field = kind === "operation" ? "agentOperations" : "semanticSearches";
        return deps.tenants.incrementUsage(ctx.tenantId, month, field);
      }),
    );
    return null;
  } catch (err) {
    console.error(`metering: failing open for ${ctx.tenantId}/${toolName}`, err);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Attachments: shared helpers for list_attachments, get_attachment_url,
// read_attachment, begin_attachment_upload, write_attachment and
// delete_attachment. See docs/specs/2026-10-04-m4-attachments-design.md.
// ---------------------------------------------------------------------------

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/** Decodes base64 strictly (Buffer.from's own decoder silently drops invalid characters instead of throwing). */
function decodeBase64Strict(input: string): Buffer {
  const trimmed = input.replace(/\s+/g, "");
  if (trimmed.length % 4 !== 0 || !BASE64_RE.test(trimmed)) {
    throw new Error("invalid base64");
  }
  return Buffer.from(trimmed, "base64");
}

async function collectStream(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/** Sums every non-`.md` object's size across every vault the tenant has (the storage cap and get_usage's attachmentStorage figure); fed to {@link getStorageUsed}'s 5-minute cache, never called directly from a tool. */
async function computeStorageUsed(deps: Deps, tenantId: string, now: Date): Promise<number> {
  const vaults = await loadVaults(deps, tenantId, now);
  let total = 0;
  for (const v of vaults) {
    const objects = await deps.stores(v.vaultId).vault.listObjects();
    for (const o of objects) {
      if (!o.path.toLowerCase().endsWith(".md")) total += o.size;
    }
  }
  return total;
}

/** PLAN_REQUIRED when the tenant's plan carries no attachment storage at all (Free). Checked before any size or S3 work. */
function planRequiredError(e: Entitlements): ToolResult | null {
  if (e.attachmentStorageBytes > 0) return null;
  return toolError("PLAN_REQUIRED", `attachments need a plan with storage, not ${e.plan}`, {
    feature: "attachments",
    plan: e.plan,
    requiredPlan: "personal",
  });
}

/**
 * Shared by get_attachment_url and read_attachment: resolves `path` (exact,
 * or by Obsidian-style bare-basename resolution against `from`) to an
 * attachment that exists, and its size and content type. NOT_FOUND when
 * nothing resolves or the resolved object no longer exists.
 *
 * The exact path is checked against S3 directly (one headObject call)
 * before ever consulting the attachments-cache's listing: that listing is
 * cached per container for 30s (src/mcp/attachments-cache.ts) and is never
 * invalidated by a presigned-POST upload, since that upload goes straight
 * to S3 and no Lambda container runs for it at all. Without this, a client
 * that uploads via begin_attachment_upload and then immediately asks for
 * that same exact path -- precisely the web app's own upload flow
 * (app/web/main.ts navigates straight to the file route after the POST
 * resolves) -- could get a false NOT_FOUND for up to 30s whenever the
 * request lands on a container whose cache predates the upload. The
 * listing is still needed, and still cached, for the one case it alone can
 * answer: resolving an ambiguous bare filename against every attachment in
 * the vault.
 */
async function resolveAttachmentForRead(
  ctx: AuthContext,
  vault: VaultStoreLike,
  vaultId: string,
  path: string,
  from: string | undefined,
): Promise<{ resolvedPath: string; size: number; contentType: string } | ToolResult> {
  let wanted: string;
  let fromNormalized: string | undefined;
  try {
    wanted = normalizeVaultPath(path);
    fromNormalized = from !== undefined ? normalizeVaultPath(from) : undefined;
  } catch (err) {
    return handleToolError(err, { path, from });
  }
  // The exact-path HEAD below would otherwise happily resolve a note (the real store HEADs
  // any key under vault/), handing out egress-counted links to Markdown the attachment
  // tools are not meant to serve; the bare-name listing already excludes `.md`.
  if (isMarkdownPath(wanted)) {
    return toolError("INVALID_ARGUMENT", "path is a note; use read_note", { path: wanted });
  }

  const directHead = await vault.headObject("vault", wanted);
  if (directHead !== null) {
    return { resolvedPath: wanted, size: directHead.size, contentType: contentTypeFor(wanted) };
  }
  if (wanted.includes("/")) {
    // A folder-qualified miss is never resolved by basename (resolveAttachmentPath's
    // own contract) -- and we already just asked S3 directly for this exact key.
    return toolError("NOT_FOUND", `attachment not found: ${wanted}`, { path: wanted });
  }

  const candidates = (await getAttachmentsList(`${ctx.tenantId}/${vaultId}`, vault)).map((a) => a.path);
  const resolvedPath = resolveAttachmentPath(candidates, wanted, fromNormalized);
  if (resolvedPath === null) {
    return toolError("NOT_FOUND", `attachment not found: ${wanted}`, { path: wanted });
  }

  const head = await vault.headObject("vault", resolvedPath);
  if (head === null) {
    return toolError("NOT_FOUND", `attachment not found: ${resolvedPath}`, { path: resolvedPath });
  }

  return { resolvedPath, size: head.size, contentType: contentTypeFor(resolvedPath) };
}

/**
 * Egress gate shared by get_attachment_url and read_attachment, run after
 * the attachment is resolved (so `size` is known): an unmetered tenant is
 * counted but never blocked, same as every other quota; a metered tenant at
 * or over its monthly `monthlyEgressBytes` gets QUOTA_EXCEEDED. On success
 * the egressBytes counter is incremented by `size` and null is returned.
 */
async function checkEgress(ctx: AuthContext, deps: Deps, tenant: TenantRecord, e: Entitlements, now: Date, size: number): Promise<ToolResult | null> {
  const month = monthKey(now);
  const usage = await deps.tenants.getUsage(ctx.tenantId, month);
  if (!tenant.unmetered && usage.egressBytes + size > e.monthlyEgressBytes) {
    const resetsAt = monthResetsAt(now);
    return toolError(
      "QUOTA_EXCEEDED",
      `monthly egress exhausted (${usage.egressBytes}/${e.monthlyEgressBytes} bytes on ${e.plan}); resets ${resetsAt}`,
      { quota: "egress", used: usage.egressBytes, limit: e.monthlyEgressBytes, resetsAt, plan: e.plan },
    );
  }
  await deps.tenants.incrementUsage(ctx.tenantId, month, "egressBytes", size);
  return null;
}

export function registerVaultTools(server: McpServer, ctx: AuthContext, deps: Deps): void {
  const withMeter =
    <A extends Record<string, unknown>>(name: string, cb: (args: A) => Promise<ToolResult>) =>
    async (args: A): Promise<ToolResult> =>
      (await meter(ctx, deps, name)) ?? cb(args);

  /** Meters first, then resolves the `vault` argument to a vault id and the matching stores before calling `cb`. */
  const withVault =
    <A extends { vault?: string }>(name: string, cb: (args: A, stores: VaultStores, vaultId: string) => Promise<ToolResult>) =>
    async (args: A): Promise<ToolResult> => {
      const metered = await meter(ctx, deps, name);
      if (metered) return metered;
      const now = (deps.now ?? (() => new Date()))();
      const resolved = await resolveVault(ctx, deps, args.vault, now);
      if ("vaultId" in resolved) return cb(args, deps.stores(resolved.vaultId), resolved.vaultId);
      return resolved;
    };

  server.registerTool(
    "list_directory",
    {
      title: "List directory",
      description:
        "Browse one folder: the subfolders and notes directly inside it. Use list_notes instead for a recursive, filtered or sorted listing of the whole vault.",
      inputSchema: z.object({ path: z.string().optional(), vault: vaultArgSchema }),
      outputSchema: z.object({
        folders: z.array(z.string()),
        notes: z.array(z.object({ path: z.string(), size: z.number(), modified: z.string() })),
        attachments: z.array(z.object({ path: z.string(), size: z.number(), modified: z.string() })),
      }),
      annotations: { readOnlyHint: true },
    },
    withVault("list_directory", async ({ path }, { vault }) => {
      try {
        const normalized = path && path.length > 0 ? normalizeVaultPath(path) : "";
        const result = await vault.list(normalized);
        const where = normalized === "" ? "/" : normalized;
        const text = [
          `Directory ${where}: ${result.folders.length} folder(s), ${result.notes.length} note(s)`,
          "Folders:",
          bulletList(result.folders.map((f) => `${f}/`)),
          "Notes:",
          bulletList(result.notes.map((n) => `${n.path} (${n.size} bytes, modified ${n.modified})`)),
        ].join("\n");
        return ok(text, result);
      } catch (err) {
        return handleToolError(err, { path: path ?? "", service: "s3" });
      }
    }),
  );

  const noteSummarySchema = z.object({
    path: z.string(),
    title: z.string(),
    tags: z.array(z.string()),
    size: z.number(),
    modified: z.string(),
    sourceModified: z.string().nullable(),
    openTasks: z.number(),
    doneTasks: z.number(),
    url: z.string(),
  });

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List notes across the vault to orient or inventory: recursive by default, filterable by folder and tag (nested tags included), sortable by path, modified time or title, paged with an opaque cursor, with totals and a url per note. Reads from an index that may lag a write by up to a minute.",
      inputSchema: z.object({
        folder: z.string().optional(),
        recursive: z.boolean().optional(),
        tag: z.string().optional(),
        sort: z.enum(["path", "modified", "title"]).optional(),
        order: z.enum(["asc", "desc"]).optional(),
        limit: z.number().int().optional(),
        cursor: z.string().optional(),
        vault: vaultArgSchema,
      }),
      outputSchema: z.object({
        notes: z.array(noteSummarySchema),
        total: z.number(),
        nextCursor: z.string().nullable(),
      }),
      annotations: { readOnlyHint: true },
    },
    withVault("list_notes", async ({ folder, recursive, tag, sort, order, limit: rawLimit, cursor }, { index }, vaultId) => {
      const limit = rawLimit ?? 50;
      if (limit < 1 || limit > 200) {
        return toolError("INVALID_ARGUMENT", "limit must be between 1 and 200", { limit });
      }

      let normalizedFolder: string;
      try {
        normalizedFolder = normalizeFolderFilter(folder);
      } catch (err) {
        return handleToolError(err, { path: folder });
      }

      const isRecursive = recursive ?? true;
      const normalizedTag = tag !== undefined ? normalizeTag(tag) : null;
      const effectiveSort = sort ?? "path";
      const effectiveOrder = order ?? (effectiveSort === "modified" ? "desc" : "asc");
      const cursorFilters = { sort: effectiveSort, order: effectiveOrder, folder: normalizedFolder, recursive: isRecursive, tag: normalizedTag };

      try {
        const view = await loadVaultView(`${ctx.tenantId}/${vaultId}`, index);
        let notes = Object.values(view.graph.notes).filter((n) => underFolder(n.path, normalizedFolder, isRecursive));
        if (normalizedTag !== null) notes = notes.filter((n) => tagMatches(n.tags, normalizedTag));

        const dir = effectiveOrder === "asc" ? 1 : -1;
        notes = [...notes].sort((a, b) => {
          let cmp: number;
          if (effectiveSort === "modified") cmp = (a.modified ?? EPOCH).localeCompare(b.modified ?? EPOCH);
          else if (effectiveSort === "title") cmp = a.title.localeCompare(b.title);
          else cmp = a.path.localeCompare(b.path);
          if (cmp !== 0) return cmp * dir;
          return a.path.localeCompare(b.path);
        });

        const total = notes.length;
        let offset = 0;
        if (cursor !== undefined) {
          const decoded = decodeCursor(cursor, cursorFilters);
          if (decoded === null) return toolError("INVALID_CURSOR", "cursor is invalid or was issued for different filters", { cursor });
          offset = decoded.offset;
        }

        const page = notes.slice(offset, offset + limit).map((n) => noteSummary(n, vaultId));
        const nextCursor = offset + limit < total ? encodeCursor({ offset: offset + limit, ...cursorFilters }) : null;

        const text = [
          `Notes under ${normalizedFolder || "/"}: ${page.length} of ${total}`,
          ...page.map((n) => `${n.path} — ${n.title} (modified ${n.modified.slice(0, 10)}, ${n.openTasks} open tasks)`),
          ...(nextCursor ? [`next cursor: ${nextCursor}`] : []),
        ].join("\n");
        return ok(text, { notes: page, total, nextCursor });
      } catch (err) {
        return handleToolError(err, { path: normalizedFolder, service: "s3" });
      }
    }),
  );

  server.registerTool(
    "list_tasks",
    {
      title: "List tasks",
      description:
        "Find checkbox tasks across the vault (open by default, or done, or all), filterable by folder and tag, ordered by note then line, with heading and url. Use the path and line with complete_task. Reads from an index that may lag a write by up to a minute.",
      inputSchema: z.object({
        folder: z.string().optional(),
        tag: z.string().optional(),
        status: z.enum(["open", "done", "all"]).optional(),
        limit: z.number().int().optional(),
        cursor: z.string().optional(),
        vault: vaultArgSchema,
      }),
      outputSchema: z.object({
        tasks: z.array(
          z.object({
            path: z.string(),
            line: z.number(),
            text: z.string(),
            done: z.boolean(),
            heading: z.string().nullable(),
            url: z.string(),
          }),
        ),
        total: z.number(),
        nextCursor: z.string().nullable(),
      }),
      annotations: { readOnlyHint: true },
    },
    withVault("list_tasks", async ({ folder, tag, status, limit: rawLimit, cursor }, { index }, vaultId) => {
      const limit = rawLimit ?? 50;
      if (limit < 1 || limit > 200) {
        return toolError("INVALID_ARGUMENT", "limit must be between 1 and 200", { limit });
      }

      let normalizedFolder: string;
      try {
        normalizedFolder = normalizeFolderFilter(folder);
      } catch (err) {
        return handleToolError(err, { path: folder });
      }

      const normalizedTag = tag !== undefined ? normalizeTag(tag) : null;
      const effectiveStatus = status ?? "open";
      const cursorFilters = { status: effectiveStatus, folder: normalizedFolder, tag: normalizedTag };

      try {
        const cacheKey = `${ctx.tenantId}/${vaultId}`;
        const view = await loadVaultView(cacheKey, index);
        const tasksIndex = await loadTasksView(cacheKey, index);

        const paths = Object.keys(tasksIndex.notes)
          .filter((p) => underFolder(p, normalizedFolder, true))
          .filter((p) => {
            if (normalizedTag === null) return true;
            const note = view.graph.notes[p];
            return note ? tagMatches(note.tags, normalizedTag) : false;
          })
          .sort((a, b) => a.localeCompare(b));

        const all: Array<{ path: string; line: number; text: string; done: boolean; heading: string | null }> = [];
        for (const path of paths) {
          for (const task of tasksIndex.notes[path] ?? []) {
            if (effectiveStatus === "open" && task.done) continue;
            if (effectiveStatus === "done" && !task.done) continue;
            all.push({ path, line: task.line, text: task.text, done: task.done, heading: task.heading });
          }
        }

        const total = all.length;
        let offset = 0;
        if (cursor !== undefined) {
          const decoded = decodeCursor(cursor, cursorFilters);
          if (decoded === null) return toolError("INVALID_CURSOR", "cursor is invalid or was issued for different filters", { cursor });
          offset = decoded.offset;
        }

        const page = all.slice(offset, offset + limit).map((t) => ({ ...t, url: noteUrl(host(), vaultId, t.path, t.heading) }));
        const nextCursor = offset + limit < total ? encodeCursor({ offset: offset + limit, ...cursorFilters }) : null;

        const text = [
          `Tasks (${effectiveStatus}) under ${normalizedFolder || "/"}: ${page.length} of ${total}`,
          ...page.map((t) => `- [${t.done ? "x" : " "}] ${t.text} — ${t.path} (line ${t.line}${t.heading ? `, under ${t.heading}` : ""})`),
          ...(nextCursor ? [`next cursor: ${nextCursor}`] : []),
        ].join("\n");
        return ok(text, { tasks: page, total, nextCursor });
      } catch (err) {
        return handleToolError(err, { path: normalizedFolder, service: "s3" });
      }
    }),
  );

  server.registerTool(
    "complete_task",
    {
      title: "Complete task",
      description:
        "Tick (or with done: false, untick) one checkbox task by note path and the line list_tasks reported. Pass expect_text so a changed line is refused (TASK_MISMATCH) instead of toggled; the write is etag-guarded.",
      inputSchema: z.object({
        path: z.string(),
        line: z.number().int(),
        done: z.boolean().optional(),
        expect_text: z.string().optional(),
        if_match: z.string().optional(),
        vault: vaultArgSchema,
      }),
      outputSchema: z.object({ path: z.string(), line: z.number(), done: z.boolean(), text: z.string(), etag: z.string(), index: indexQueuedSchema }),
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    withVault("complete_task", async ({ path, line, done, expect_text, if_match }, { vault }) => {
      try {
        const normalized = normalizeVaultPath(path);
        const file = await vault.read(normalized);
        if (!file) return toolError("NOT_FOUND", `note not found: ${normalized}`, { path: normalized });
        const target = done ?? true;
        const toggled = toggleTaskLine(file.content, line, target);
        if ("error" in toggled) {
          return toolError("TASK_MISMATCH", `line ${line} of ${normalized} is not a checkbox task`, { path: normalized, line, currentText: toggled.currentText });
        }
        if (expect_text !== undefined && expect_text.trim() !== toggled.taskText) {
          return toolError("TASK_MISMATCH", `line ${line} of ${normalized} reads "${toggled.taskText}", not "${expect_text}"`, { path: normalized, line, currentText: toggled.taskText });
        }
        const result = await vault.write(normalized, toggled.text, if_match ?? file.etag, authorMetadata(ctx));
        return ok(
          `Marked "${toggled.taskText}" ${target ? "done" : "open"} in ${normalized} (line ${line}, etag ${result.etag}). ` +
            "Search and link tools reflect this change within about a minute; call get_index_status to confirm.",
          { path: normalized, line, done: target, text: toggled.taskText, etag: result.etag, index: indexQueued() },
        );
      } catch (err) {
        return handleToolError(err, { path, service: "s3" });
      }
    }),
  );

  server.registerTool(
    "read_note",
    {
      title: "Read note",
      description:
        "Read a note: raw is the full file text, content is the body (or one heading's section when heading is given), plus frontmatter, headings, links and a url. Use this before editing to get the etag for if_match.",
      inputSchema: z.object({ path: z.string(), heading: z.string().optional(), vault: vaultArgSchema }),
      outputSchema: z.object({
        path: z.string(),
        etag: z.string(),
        frontmatter: z.record(z.string(), z.unknown()),
        content: z.string(),
        headings: z.array(headingSchema),
        links: z.array(linkSchema),
        url: z.string(),
        raw: z.string(),
        modified: z.string(),
        sourceModified: z.string().nullable(),
        writtenBy: z.string().nullable().describe("Client id of the last write made through this server, or null (imported, or written before this was recorded)."),
      }),
      annotations: { readOnlyHint: true },
    },
    withVault("read_note", async ({ path, heading }, { vault, index }, vaultId) => {
      try {
        const normalized = normalizeVaultPath(path);
        const file = await vault.read(normalized);
        if (!file) return toolError("NOT_FOUND", `note not found: ${normalized}`, { path: normalized });

        const parsed = parseNote(normalized, file.content);
        const view = await loadVaultView(`${ctx.tenantId}/${vaultId}`, index);
        const links = parsed.links.map((link) => ({
          ...link,
          resolved: resolveLink(link.target, view.graph.notes, { fromPath: normalized, heading: link.heading }),
        }));

        let content = parsed.body;
        if (heading) {
          const section = extractHeadingSection(parsed.body, parsed.headings, heading);
          if (section === null) {
            return toolError("HEADING_NOT_FOUND", `heading not found: ${heading}`, {
              path: normalized,
              heading,
              availableHeadings: parsed.headings.map((h) => h.text),
            });
          }
          content = section;
        }

        const header =
          `${normalized}${heading ? ` # ${heading}` : ""} (etag ${file.etag})` +
          (Object.keys(parsed.frontmatter).length > 0 ? ` frontmatter: ${JSON.stringify(parsed.frontmatter)}` : "");
        const footer = [
          "Links:",
          linkLines(links),
          `Tags: ${parsed.tags.length > 0 ? parsed.tags.map((t) => `#${t}`).join(", ") : "(none)"}`,
          `Headings: ${parsed.headings.length > 0 ? parsed.headings.map((h) => h.text).join(" | ") : "(none)"}`,
        ].join("\n");
        return ok(`${header}\n\n${content}\n\n---\n${footer}`, {
          path: normalized,
          etag: file.etag,
          frontmatter: parsed.frontmatter,
          content,
          headings: parsed.headings,
          links,
          url: noteUrl(host(), vaultId, normalized, heading ?? null),
          raw: file.content,
          modified: file.lastModified,
          sourceModified: file.metadata["source-modified"] ?? null,
          writtenBy: file.metadata[WRITTEN_BY] ?? null,
        });
      } catch (err) {
        return handleToolError(err, { path, service: "s3" });
      }
    }),
  );

  server.registerTool(
    "write_note",
    {
      title: "Write note",
      description:
        "Create or overwrite a Markdown note at a path. Pass if_match with the etag you last read to avoid overwriting a concurrent edit (ETAG_CONFLICT otherwise). The file is saved immediately; search and links reflect it within about a minute (check with get_index_status).",
      inputSchema: z.object({
        path: z.string(),
        content: z.string(),
        if_match: z.string().optional(),
        source_modified: z.string().optional().describe("ISO 8601 timestamp of the source's own last-modified time (e.g. from an import); omit to clear it."),
        vault: vaultArgSchema,
      }),
      outputSchema: z.object({ etag: z.string(), index: indexQueuedSchema }),
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    withVault("write_note", async ({ path, content, if_match, source_modified }, { vault }) => {
      try {
        const normalized = normalizeVaultPath(path);
        if (!normalized.endsWith(".md")) {
          return toolError("INVALID_ARGUMENT", "path must end in .md", { path: normalized });
        }
        const metadata = authorMetadata(ctx);
        if (source_modified !== undefined) {
          if (Number.isNaN(Date.parse(source_modified))) {
            return toolError("INVALID_ARGUMENT", "source_modified must be an ISO 8601 timestamp", { source_modified });
          }
          metadata["source-modified"] = new Date(source_modified).toISOString();
        }
        const result = await vault.write(normalized, content, if_match, metadata);
        return ok(
          `Wrote ${normalized} (etag ${result.etag}). Search and link tools reflect this change within about a minute; ` +
            "call get_index_status with this etag to confirm.",
          {
            etag: result.etag,
            index: indexQueued(),
          },
        );
      } catch (err) {
        return handleToolError(err, { path, service: "s3" });
      }
    }),
  );

  server.registerTool(
    "append_note",
    {
      title: "Append to note",
      description:
        "Add text to the end of a note, or of one heading's section, without resending the note. Best for logs and lists. Creates the note if missing (not with heading). Safe for several clients at once: the server re-reads and retries on a concurrent edit. Pass if_match only to refuse when the note changed.",
      inputSchema: z.object({
        path: z.string(),
        text: z.string().describe("Markdown to add, placed on its own line(s)."),
        heading: z.string().optional().describe("Append at the end of this heading's section instead of the end of the note."),
        if_match: z.string().optional(),
        vault: vaultArgSchema,
      }),
      outputSchema: z.object({ path: z.string(), etag: z.string(), created: z.boolean(), size: z.number(), index: indexQueuedSchema }),
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    withVault("append_note", async ({ path, text, heading, if_match }, { vault }) => {
      try {
        const normalized = normalizeVaultPath(path);
        if (!normalized.endsWith(".md")) {
          return toolError("INVALID_ARGUMENT", "path must end in .md", { path: normalized });
        }
        if (text.trim().length === 0) {
          return toolError("INVALID_ARGUMENT", "text is empty", { path: normalized });
        }
        for (let attempt = 1; ; attempt++) {
          const file = await vault.read(normalized);
          if (!file && (heading !== undefined || if_match !== undefined)) {
            return toolError("NOT_FOUND", `note not found: ${normalized}`, { path: normalized });
          }
          const appended = appendToNote(file?.content ?? "", text, file ? heading : undefined);
          if ("error" in appended) {
            return toolError("HEADING_NOT_FOUND", `heading not found: ${heading}`, {
              path: normalized,
              heading,
              availableHeadings: appended.availableHeadings,
            });
          }
          try {
            const result = await vault.write(normalized, appended.text, file ? (if_match ?? file.etag) : undefined, authorMetadata(ctx));
            const where = heading !== undefined ? ` under "${heading}"` : "";
            return ok(
              `${file ? "Appended to" : "Created"} ${normalized}${where} (etag ${result.etag}). ` +
                "Search and link tools reflect this change within about a minute; call get_index_status to confirm.",
              { path: normalized, etag: result.etag, created: !file, size: Buffer.byteLength(appended.text, "utf8"), index: indexQueued() },
            );
          } catch (err) {
            // Another write landed between the read and the write. The caller
            // pinned no etag, so re-read and append to what is there now.
            if (isPreconditionFailed(err) && if_match === undefined && attempt < APPEND_ATTEMPTS) continue;
            throw err;
          }
        }
      } catch (err) {
        return handleToolError(err, { path, service: "s3" });
      }
    }),
  );

  server.registerTool(
    "edit_note",
    {
      title: "Edit note",
      description:
        "Replace an exact passage in a note without resending the note. old_text must match exactly and, unless replace_all is true, exactly once; otherwise nothing is written and EDIT_MISMATCH reports the match count. Read the note first. The write is etag-guarded.",
      inputSchema: z.object({
        path: z.string(),
        old_text: z.string(),
        new_text: z.string(),
        replace_all: z.boolean().optional(),
        if_match: z.string().optional(),
        vault: vaultArgSchema,
      }),
      outputSchema: z.object({ path: z.string(), etag: z.string(), replacements: z.number(), index: indexQueuedSchema }),
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    withVault("edit_note", async ({ path, old_text, new_text, replace_all, if_match }, { vault }) => {
      try {
        const normalized = normalizeVaultPath(path);
        const file = await vault.read(normalized);
        if (!file) return toolError("NOT_FOUND", `note not found: ${normalized}`, { path: normalized });
        const replaced = replaceInNote(file.content, old_text, new_text, replace_all ?? false);
        if ("error" in replaced) {
          if (replaced.error === "empty") return toolError("INVALID_ARGUMENT", "old_text is empty", { path: normalized });
          const matches = replaced.error === "ambiguous" ? replaced.matches : 0;
          return toolError(
            "EDIT_MISMATCH",
            matches === 0
              ? `old_text does not occur in ${normalized}; read the note and copy the passage exactly`
              : `old_text occurs ${matches} times in ${normalized}; include more surrounding text, or pass replace_all`,
            { path: normalized, matches },
          );
        }
        const result = await vault.write(normalized, replaced.text, if_match ?? file.etag, authorMetadata(ctx));
        return ok(
          `Edited ${normalized}: ${replaced.replacements} replacement(s) (etag ${result.etag}). ` +
            "Search and link tools reflect this change within about a minute; call get_index_status to confirm.",
          { path: normalized, etag: result.etag, replacements: replaced.replacements, index: indexQueued() },
        );
      } catch (err) {
        return handleToolError(err, { path, service: "s3" });
      }
    }),
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete note",
      description:
        "Delete a note by path (old versions are kept for 30 days; there is no restore tool yet). Search and links stop returning it within about a minute.",
      inputSchema: z.object({ path: z.string(), vault: vaultArgSchema }),
      outputSchema: z.object({ deleted: z.boolean(), index: indexQueuedSchema }),
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async (args: { path: string; vault?: string }, reqCtx: ServerContext) => {
      // OpenAI form elicitation (multi-round-trip, 2026-07-28): a client that
      // declares both elicitation.form and extensions["openai/elicitation"].form
      // gets a native confirmation form first; nothing is metered or deleted
      // until the retried request carries an accepted answer. Every other
      // client deletes immediately, as before.
      const gate = deleteConfirmation(args.path, reqCtx);
      if (gate) return gate;
      return deleteNote(args);
    },
  );

  const deleteNote = withVault("delete_note", async ({ path }: { path: string; vault?: string }, { vault }) => {
      try {
        const normalized = normalizeVaultPath(path);
        // S3 deletes are idempotent, so a typo would otherwise read as success.
        if ((await vault.head(normalized)) === null) {
          return toolError("NOT_FOUND", `note not found: ${normalized}`, { path: normalized });
        }
        await vault.delete(normalized);
        return ok(`Deleted ${normalized}. Search and link tools reflect this change within about a minute; call get_index_status to confirm.`, {
          deleted: true,
          index: indexQueued(),
        });
      } catch (err) {
        return handleToolError(err, { path, service: "s3" });
      }
    });

  server.registerTool(
    "move_note",
    {
      title: "Move note",
      description:
        "Rename or move a note (or an attachment) to a new path and learn which notes still link to the old path so you can update them. A note stays a note and an attachment stays an attachment. Search and links follow within about a minute.",
      inputSchema: z.object({ from: z.string(), to: z.string(), vault: vaultArgSchema }),
      outputSchema: z.object({ from: z.string(), to: z.string(), url: z.string(), brokenLinksIn: z.array(z.string()), index: indexQueuedSchema }),
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    withVault("move_note", async ({ from, to }, { vault, index }, vaultId) => {
      let normalizedFrom: string;
      try {
        normalizedFrom = normalizeVaultPath(from);
      } catch (err) {
        return handleToolError(err, { path: from });
      }

      let normalizedTo: string;
      try {
        normalizedTo = normalizeVaultPath(to);
      } catch (err) {
        return handleToolError(err, { path: to });
      }

      const attachment = !isMarkdownPath(normalizedFrom);
      if (attachment !== !isMarkdownPath(normalizedTo)) {
        return toolError("INVALID_ARGUMENT", "a note must stay a .md note and an attachment must stay an attachment", {
          from: normalizedFrom,
          to: normalizedTo,
        });
      }

      try {
        const source = attachment ? await vault.headObject("vault", normalizedFrom) : await vault.head(normalizedFrom);
        if (source === null) {
          return toolError("NOT_FOUND", `${attachment ? "attachment" : "note"} not found: ${normalizedFrom}`, { path: normalizedFrom });
        }
        const view = await loadVaultView(`${ctx.tenantId}/${vaultId}`, index);
        const brokenLinksIn = view.backlinks[normalizedFrom] ?? [];
        await vault.move(normalizedFrom, normalizedTo);
        if (attachment) invalidateAttachments(ctx.tenantId, vaultId);
        const moveText =
          `Moved ${normalizedFrom} to ${normalizedTo}.` +
          (brokenLinksIn.length > 0
            ? `\nNotes that linked to the old path (check their links):\n${bulletList(brokenLinksIn)}`
            : "\nNo notes linked to the old path.") +
          "\nSearch and link tools reflect this change within about a minute; call get_index_status to confirm.";
        return ok(moveText, {
          from: normalizedFrom,
          to: normalizedTo,
          url: noteUrl(host(), vaultId, normalizedTo),
          brokenLinksIn,
          index: indexQueued(),
        });
      } catch (err) {
        return handleToolError(err, { from: normalizedFrom, to: normalizedTo, service: "s3" });
      }
    }),
  );

  server.registerTool(
    "search_text",
    {
      title: "Search text",
      description:
        "Find notes by keyword, or by exact phrase when the query is wrapped in double quotes, with an excerpt, score and url per hit. Best when you know the words; use semantic_search when you know the meaning. Reads from an index that may lag a write by up to a minute.",
      inputSchema: z.object({ query: z.string(), limit: z.number().optional(), vault: vaultArgSchema }),
      outputSchema: z.object({ results: z.array(citationSchema) }),
      annotations: { readOnlyHint: true },
    },
    withVault("search_text", async ({ query, limit }, { vault, index }, vaultId) => {
      try {
        const view = await loadVaultView(`${ctx.tenantId}/${vaultId}`, index);
        if (!view.lexical) return ok("No lexical index available yet; no results.", { results: [] });

        const effectiveLimit = limit ?? 20;
        const hits = searchLexical(view.lexical, query, effectiveLimit);
        const candidates = hits.slice(0, 20);

        const results: Citation[] = [];
        for (const hit of candidates) {
          const file = await vault.read(hit.path);
          if (!file) continue;
          const parsed = parseNote(hit.path, file.content);

          if (hits.phrase) {
            const idx = parsed.body.toLowerCase().indexOf(hits.phrase.toLowerCase());
            if (idx === -1) continue;
            const excerpt = excerptAround(parsed.body, idx, hits.phrase.length, 160);
            results.push({ path: hit.path, heading: null, excerpt, score: hit.score, url: noteUrl(host(), vaultId, hit.path, null) });
          } else {
            results.push({
              path: hit.path,
              heading: null,
              excerpt: parsed.body.slice(0, 160),
              score: hit.score,
              url: noteUrl(host(), vaultId, hit.path, null),
            });
          }

          if (results.length >= effectiveLimit) break;
        }

        return ok(resultsText(results), { results });
      } catch (err) {
        return handleToolError(err, { service: "s3" });
      }
    }),
  );

  server.registerTool(
    "semantic_search",
    {
      title: "Semantic search",
      description:
        "Find passages by meaning when you don't know the exact words. Returns the best-matching note sections with excerpts, scores and URLs; answer from these excerpts (there is no generation tool). Reads from an index that may lag a write by up to a minute.",
      inputSchema: z.object({ query: z.string(), top_k: z.number().optional(), vault: vaultArgSchema }),
      outputSchema: z.object({ results: z.array(citationSchema) }),
      annotations: { readOnlyHint: true },
    },
    withVault("semantic_search", async ({ query, top_k }, { vectors }, vaultId) => {
      let vecs: number[][];
      try {
        vecs = await deps.embed([query]);
      } catch (err) {
        return handleToolError(err, { service: "bedrock" });
      }
      const [vector] = vecs;

      try {
        const matches = await vectors.query(vector, top_k ?? 8);
        const results: Citation[] = matches.map((m) => {
          const heading = headingFromPath(m.metadata.headingPath);
          return {
            path: m.metadata.path,
            heading,
            excerpt: m.metadata.excerpt,
            score: m.score,
            url: noteUrl(host(), vaultId, m.metadata.path, heading),
          };
        });
        return ok(resultsText(results), { results });
      } catch (err) {
        return handleToolError(err, { service: "s3vectors" });
      }
    }),
  );

  server.registerTool(
    "get_backlinks",
    {
      title: "Get backlinks",
      description:
        "See which notes link to a given note. index.status says whether the note is indexed, pending or absent. Reads from an index that may lag a write by up to a minute.",
      inputSchema: z.object({ path: z.string(), vault: vaultArgSchema }),
      outputSchema: z.object({ path: z.string(), backlinks: z.array(z.string()), index: z.object({ status: graphIndexStateSchema }) }),
      annotations: { readOnlyHint: true },
    },
    withVault("get_backlinks", async ({ path }, { vault, index }, vaultId) => {
      try {
        const normalized = normalizeVaultPath(path);
        const view = await loadVaultView(`${ctx.tenantId}/${vaultId}`, index);
        const backlinks = view.backlinks[normalized] ?? [];
        const status = await graphIndexState(view, vault, normalized);
        const listing =
          backlinks.length === 0 ? null : `Backlinks to ${normalized} (${backlinks.length}):\n${backlinks.join("\n")}`;
        let backlinksText: string;
        if (status === "pending") {
          const pendingText =
            `${normalized} is not indexed yet; backlinks appear once indexing completes (within about a minute). ` +
            "Call get_index_status to confirm.";
          backlinksText = listing ? `${listing}\n${pendingText}` : pendingText;
        } else if (status === "absent") {
          backlinksText = listing ?? `No backlinks to ${normalized} (the note does not exist).`;
        } else {
          backlinksText = listing ?? `No backlinks to ${normalized}.`;
        }
        return ok(backlinksText, {
          path: normalized,
          backlinks,
          index: { status },
        });
      } catch (err) {
        return handleToolError(err, { path, service: "s3" });
      }
    }),
  );

  server.registerTool(
    "get_outgoing_links",
    {
      title: "Get outgoing links",
      description:
        "See where a note links to, split into resolved paths and unresolved targets. A note the index has not reached yet is resolved live from its content and flagged index.status = pending.",
      inputSchema: z.object({ path: z.string(), vault: vaultArgSchema }),
      outputSchema: z.object({
        resolved: z.array(z.string()),
        unresolved: z.array(z.string()),
        index: z.object({ status: graphIndexStateSchema, source: z.enum(["index", "live"]) }),
      }),
      annotations: { readOnlyHint: true },
    },
    withVault("get_outgoing_links", async ({ path }, { vault, index: indexStore }, vaultId) => {
      try {
        const normalized = normalizeVaultPath(path);
        const view = await loadVaultView(`${ctx.tenantId}/${vaultId}`, indexStore);
        const note = view.graph.notes[normalized];
        let links: Link[];
        let index: { status: GraphIndexState; source: "index" | "live" };
        if (note) {
          links = note.outlinks;
          index = { status: "indexed", source: "index" };
        } else {
          // Not in the graph yet (just written, or a bulk import still draining):
          // resolve the note's own links against what IS indexed rather than
          // answering "no links", and say so.
          const file = await vault.read(normalized);
          if (!file) return toolError("NOT_FOUND", `note not found: ${normalized}`, { path: normalized });
          links = parseNote(normalized, file.content).links.map((link) => ({
            ...link,
            resolved: resolveLink(link.target, view.graph.notes, { fromPath: normalized, heading: link.heading }),
          }));
          index = { status: "pending", source: "live" };
        }
        const resolved: string[] = [];
        const unresolved: string[] = [];
        for (const link of links) {
          if (link.resolved) resolved.push(link.resolved);
          else unresolved.push(link.target);
        }
        const linkText = [
          `Outgoing links from ${normalized}: ${resolved.length} resolved, ${unresolved.length} unresolved`,
          ...(index.status === "pending"
            ? [`${normalized} is not indexed yet; links were resolved from the note's current content.`]
            : []),
          "Resolved:",
          bulletList(resolved),
          "Unresolved:",
          bulletList(unresolved),
        ].join("\n");
        return ok(linkText, { resolved, unresolved, index });
      } catch (err) {
        return handleToolError(err, { path, service: "s3" });
      }
    }),
  );

  server.registerTool(
    "get_index_status",
    {
      title: "Get index status",
      description:
        "Tell whether a note's latest saved version is searchable yet. Pass the etag write_note returned to track that write: indexed, pending, superseded (written again since) or absent.",
      inputSchema: z.object({ path: z.string(), etag: z.string().optional(), vault: vaultArgSchema }),
      outputSchema: z.object({
        path: z.string(),
        status: z.enum(["indexed", "pending", "superseded", "absent"]),
        currentEtag: z.string().nullable(),
        indexedEtag: z.string().nullable(),
        indexedAt: z.string().nullable(),
      }),
      annotations: { readOnlyHint: true },
    },
    withVault("get_index_status", async ({ path, etag }, { vault, index }) => {
      try {
        const normalized = normalizeVaultPath(path);
        const [head, sidecar] = await Promise.all([vault.head(normalized), index.getSidecar(normalized)]);
        const currentEtag = head?.etag ?? null;
        const indexedEtag = sidecar?.etag ?? null;
        const indexedAt = sidecar?.indexedAt ?? null;
        const base = { path: normalized, currentEtag, indexedEtag, indexedAt };

        if (currentEtag === null && indexedEtag === null) {
          return ok(`${normalized} is not in the vault and not in the index.`, { ...base, status: "absent" });
        }
        if (currentEtag === null) {
          return ok(
            `${normalized} is deleted but still indexed (etag ${indexedEtag}); search and link tools stop returning it within about a minute.`,
            { ...base, status: "pending" },
          );
        }
        if (etag !== undefined && etag !== currentEtag) {
          return ok(
            `${normalized} has been written again since etag ${etag}; the current version is ${currentEtag}. ` +
              "Call get_index_status with the current etag to track it.",
            { ...base, status: "superseded" },
          );
        }
        if (indexedEtag === currentEtag) {
          return ok(
            `${normalized} is indexed (etag ${currentEtag}, indexed at ${indexedAt}). Search and link tools reflect this version.`,
            { ...base, status: "indexed" },
          );
        }
        const why = indexedEtag === null ? "the index has no entry for it" : `the index still has etag ${indexedEtag}`;
        return ok(
          `${normalized} is saved (etag ${currentEtag}) but not indexed yet; ${why}. ` +
            "Search and link tools catch up within about a minute; call get_index_status again to confirm.",
          { ...base, status: "pending" },
        );
      } catch (err) {
        return handleToolError(err, { path, service: "s3" });
      }
    }),
  );

  server.registerTool(
    "get_related_notes",
    {
      title: "Get related notes",
      description:
        "Discover notes related to a given one by shared links, shared tags and semantic similarity, ranked with reasons. Reads from an index that may lag a write by up to a minute.",
      inputSchema: z.object({ path: z.string(), limit: z.number().optional(), vault: vaultArgSchema }),
      outputSchema: z.object({
        results: z.array(z.object({ path: z.string(), score: z.number(), reasons: z.array(z.string()) })),
      }),
      annotations: { readOnlyHint: true },
    },
    withVault("get_related_notes", async ({ path, limit }, { vault, index, vectors }, vaultId) => {
      let normalized: string;
      try {
        normalized = normalizeVaultPath(path);
      } catch (err) {
        return handleToolError(err, { path });
      }

      let file: Awaited<ReturnType<VaultStoreLike["read"]>>;
      try {
        file = await vault.read(normalized);
      } catch (err) {
        return handleToolError(err, { path: normalized, service: "s3" });
      }
      if (!file) return toolError("NOT_FOUND", `note not found: ${normalized}`, { path: normalized });

      let embedding: number[][];
      try {
        embedding = await deps.embed([file.content.slice(0, 2000)]);
      } catch (err) {
        return handleToolError(err, { service: "bedrock" });
      }
      const [vector] = embedding;

      let matches: Awaited<ReturnType<VectorStoreLike["query"]>>;
      try {
        matches = await vectors.query(vector, 10);
      } catch (err) {
        return handleToolError(err, { service: "s3vectors" });
      }

      try {
        const grouped = new Map<string, number>();
        for (const m of matches) {
          const prev = grouped.get(m.metadata.path);
          if (prev === undefined || m.score > prev) grouped.set(m.metadata.path, m.score);
        }
        const vectorNeighbors = Array.from(grouped.entries()).map(([p, score]) => ({ path: p, score }));

        const view = await loadVaultView(`${ctx.tenantId}/${vaultId}`, index);
        const results = relatedNotes(normalized, view.graph, view.backlinks, vectorNeighbors, limit ?? 10);
        const relatedText =
          results.length === 0
            ? `No notes related to ${normalized}.`
            : `${results.length} note(s) related to ${normalized}:\n` +
              results
                .map((r) => `${fmtScore(r.score)}  ${r.path} — ${r.reasons.join(", ")}`)
                .join("\n");
        return ok(relatedText, { results });
      } catch (err) {
        return handleToolError(err, { path: normalized, service: "s3" });
      }
    }),
  );

  const viewerTool = registerAppTool(
    server,
    "open_vault_viewer",
    {
      // The title and icons are what the OpenAI global (sidebar navigation)
      // and thread (side-panel tab) entrypoints show for this app.
      title: "Vault",
      description: "Show the vault in an interactive viewer UI (MCP Apps hosts only), optionally focused on a path or an attached Markdown file.",
      // `file` is the ChatGPT file-entrypoint shape (ADR 0010): the tool
      // receives { file: { name, resourceUri } } for an attached .md file.
      inputSchema: z.object({
        path: z.string().optional(),
        file: z.object({ name: z.string(), resourceUri: z.string() }).optional(),
        vault: vaultArgSchema,
      }),
      // `vault` is the resolved vault id: the viewer passes it on every
      // list_directory/read_note it makes, so it shows the vault asked for.
      outputSchema: z.object({ path: z.string().nullable(), vault: z.string() }),
      annotations: { readOnlyHint: true },
      // registerAppTool mirrors ui.resourceUri into the legacy "ui/resourceUri"
      // key that MCP Apps hosts also look for. viewerToolMeta() (src/mcp/
      // widget-meta.ts) is the single source of truth for this tool's
      // metadata shape, shared with the resource registration and the tests.
      _meta: viewerToolMeta(),
    },
    withVault("open_vault_viewer", async ({ path, file }, _stores, vaultId) => {
      const target = path ? ` at ${path}` : file ? ` for file ${file.name}` : "";
      // No resource_link block: hosts reject it ("Resource links are not
      // currently supported"); rendering is driven by the tool's _meta.ui.
      return ok(`Opening vault viewer${target}.`, { path: path ?? null, vault: vaultId });
    }),
  );
  // registerAppTool's config type has no `icons` (the core registerTool's
  // does): set them on the registered tool, which tools/list reads. They are
  // the first source the OpenAI spec checks for an entrypoint's icon.
  (viewerTool as unknown as { icons?: unknown }).icons = viewerIcons();

  server.registerTool(
    "list_tags",
    {
      title: "List tags",
      description: "See every tag in the vault with how many notes carry it, most used first; pass a tag to list_notes to open them. Reads from an index that may lag a write by up to a minute.",
      inputSchema: z.object({ vault: vaultArgSchema }),
      outputSchema: z.object({ tags: z.array(z.object({ tag: z.string(), count: z.number() })), total: z.number() }),
      annotations: { readOnlyHint: true },
    },
    withVault("list_tags", async (_args, { index }, vaultId) => {
      try {
        const view = await loadVaultView(`${ctx.tenantId}/${vaultId}`, index);
        const counts = new Map<string, number>();
        let total = 0;
        for (const note of Object.values(view.graph.notes)) {
          if (note.tags.length > 0) total += 1;
          // Lower-cased so the counts agree with list_notes' case-insensitive tag filter.
          for (const tag of new Set(note.tags.map((t) => t.toLowerCase()))) counts.set(tag, (counts.get(tag) ?? 0) + 1);
        }
        const tags = [...counts.entries()]
          .map(([tag, count]) => ({ tag, count }))
          .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
        const text = tags.length === 0 ? "No tags in the vault." : `${tags.length} tag(s) across ${total} note(s):\n${bulletList(tags.map((t) => `${t.tag} (${t.count})`))}`;
        return ok(text, { tags, total });
      } catch (err) {
        return handleToolError(err, { service: "s3" });
      }
    }),
  );

  server.registerTool(
    "list_clients",
    {
      title: "List connected clients",
      description: "See which AI clients and apps currently hold a sign-in to this vault: name, scope, sessions, first and last seen. Never includes tokens.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        clients: z.array(z.object({ clientId: z.string(), name: z.string(), scope: z.string(), sessions: z.number(), firstSeen: z.string(), lastSeen: z.string(), firstParty: z.boolean() })),
      }),
      annotations: { readOnlyHint: true },
    },
    withMeter("list_clients", async () => {
      try {
        const host = process.env.PUBLIC_HOST ?? "";
        const clients = (await deps.clients.listClients(ctx.subject)).map((c) => ({ ...c, firstParty: host !== "" && c.clientId === firstPartyClientId(host) }));
        const text = clients.length === 0 ? "No clients are connected." : `${clients.length} connected client(s):\n${bulletList(clients.map((c) => `${c.name}${c.firstParty ? " (this web app)" : ""} — ${c.scope || "no scope"}, ${c.sessions} session(s), last seen ${c.lastSeen}`))}`;
        return ok(text, { clients });
      } catch (err) {
        return handleToolError(err, { service: "dynamodb" });
      }
    }),
  );

  const vaultSummarySchema = z.object({ id: z.string(), name: z.string(), createdAt: z.string(), isDefault: z.boolean() });

  server.registerTool(
    "list_vaults",
    {
      title: "List vaults",
      description: "List the vaults on this tenant, with the default one flagged. Every other tool's optional vault argument accepts an id or name from here.",
      inputSchema: z.object({}),
      outputSchema: z.object({ vaults: z.array(vaultSummarySchema), defaultVaultId: z.string().nullable() }),
      annotations: { readOnlyHint: true },
    },
    withMeter("list_vaults", async () => {
      const now = (deps.now ?? (() => new Date()))();
      try {
        const [vaults, tenant] = await Promise.all([loadVaults(deps, ctx.tenantId, now), loadTenant(deps, ctx.tenantId, now)]);
        const summaries = vaults.map((v) => ({ id: v.vaultId, name: v.name, createdAt: v.createdAt, isDefault: v.vaultId === tenant.defaultVaultId }));
        const text = summaries.length === 0 ? "No vaults yet; call create_vault." : `${summaries.length} vault(s):\n${bulletList(summaries.map((v) => `${v.name} (${v.id})${v.isDefault ? " [default]" : ""}`))}`;
        return ok(text, { vaults: summaries, defaultVaultId: tenant.defaultVaultId });
      } catch (err) {
        return handleToolError(err, { service: "dynamodb" });
      }
    }),
  );

  server.registerTool(
    "create_vault",
    {
      title: "Create vault",
      description: "Create a new vault on this tenant (name must be 1-64 characters and unique case-insensitively); the first vault created becomes the default, or pass make_default to set any vault as the default.",
      inputSchema: z.object({ name: z.string(), make_default: z.boolean().optional() }),
      outputSchema: vaultSummarySchema,
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    withMeter("create_vault", async ({ name: raw, make_default }) => {
      const now = (deps.now ?? (() => new Date()))();
      try {
        const name = raw.trim();
        if (name.length < 1 || name.length > 64) {
          return toolError("INVALID_ARGUMENT", "name must be 1 to 64 characters", { name: raw });
        }
        if (UUID_RE.test(name)) {
          // The vault argument matches ids before names, so a vault named like
          // an id could never be reached by name (and could shadow another).
          return toolError("INVALID_ARGUMENT", "name must not look like a vault id", { name: raw });
        }
        // Fresh, not the 30-second cache: uniqueness, quota and "first vault
        // becomes the default" must see vaults created through other containers.
        const vaults = await loadVaults(deps, ctx.tenantId, now, true);
        if (vaults.some((v) => v.name.toLowerCase() === name.toLowerCase())) {
          return toolError("VAULT_EXISTS", `a vault named ${name} already exists`, { name });
        }
        const tenant = await loadTenant(deps, ctx.tenantId, now);
        const limit = resolveEntitlements(tenant.plan, tenant.overrides).maxVaults;
        if (!tenant.unmetered && vaults.length >= limit) {
          return toolError("QUOTA_EXCEEDED", `this plan allows ${limit} vault(s)`, { limit, used: vaults.length });
        }
        const record: VaultRecord = { vaultId: randomUUID(), name, createdAt: now.toISOString(), updatedAt: now.toISOString() };
        await deps.tenants.putVault(ctx.tenantId, record);
        const isDefault = vaults.length === 0 || make_default === true;
        if (isDefault) await deps.tenants.setDefaultVault(ctx.tenantId, record.vaultId);
        vaultsCache.delete(ctx.tenantId);
        tenantCache.delete(ctx.tenantId);
        return ok(
          `Created vault ${name} (${record.vaultId})${isDefault ? ", now the default" : ""}.`,
          { id: record.vaultId, name, createdAt: record.createdAt, isDefault },
        );
      } catch (err) {
        return handleToolError(err, { service: "dynamodb" });
      }
    }),
  );

  // ---------------------------------------------------------------------------
  // Import/export jobs. These five tools only write JOB# rows,
  // presign S3 PUT/GET URLs and enqueue a JobMessage; the jobs Lambda
  // (src/jobs/handler.ts) does the actual unzip/zip work. See
  // docs/specs/2026-10-03-m3b-import-export-design.md §3-5.
  // ---------------------------------------------------------------------------

  const jobCountsSchema = z.object({
    files: z.number(),
    notes: z.number(),
    attachments: z.number(),
    skipped: z.number(),
    bytes: z.number(),
  });

  const jobRecordSchema = z.object({
    jobId: z.string(),
    type: z.enum(["import", "export"]),
    vaultId: z.string(),
    status: z.enum(["uploading", "queued", "running", "done", "failed"]),
    createdAt: z.string(),
    updatedAt: z.string(),
    key: z.string(),
    filename: z.string().optional(),
    counts: jobCountsSchema,
    error: z.string().optional(),
    textOnly: z.boolean().optional(),
  });

  server.registerTool(
    "import_begin",
    {
      title: "Import begin",
      description:
        "Start a zip import: returns a presigned PUT URL to upload an Obsidian-vault zip to. Upload the zip to uploadUrl, then call import_commit with the returned jobId.",
      inputSchema: z.object({ filename: z.string().optional(), vault: vaultArgSchema }),
      outputSchema: z.object({
        jobId: z.string(),
        uploadUrl: z.string(),
        method: z.literal("PUT"),
        headers: z.object({ "Content-Type": z.literal("application/zip") }),
        expiresAt: z.string(),
        maxBytes: z.number(),
      }),
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    withVault("import_begin", async ({ filename }, { vault }, vaultId) => {
      const now = (deps.now ?? (() => new Date()))();
      const jobId = newJobId(now);
      const name = `${jobId}.zip`;
      try {
        const { url, expiresAt } = await vault.presignUpload("imports", name, "application/zip", PRESIGN_SECONDS);
        const record: JobRecord = {
          jobId,
          type: "import",
          vaultId,
          status: "uploading",
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
          key: vaultKey(ctx.tenantId, vaultId, "imports", name),
          counts: { files: 0, notes: 0, attachments: 0, skipped: 0, bytes: 0 },
          ...(filename !== undefined ? { filename } : {}),
        };
        await deps.tenants.putJob(ctx.tenantId, record);
        return ok(`Started import ${jobId}. PUT the zip to uploadUrl, then call import_commit with this jobId.`, {
          jobId,
          uploadUrl: url,
          method: "PUT" as const,
          headers: { "Content-Type": "application/zip" as const },
          expiresAt,
          maxBytes: MAX_ZIP_BYTES,
        });
      } catch (err) {
        return handleToolError(err, { service: "s3" });
      }
    }),
  );

  server.registerTool(
    "import_commit",
    {
      title: "Import commit",
      description:
        "Finish a zip import once the upload PUT has succeeded: validates the uploaded zip's size and queues it for background unpacking. Poll with get_job_status.",
      inputSchema: z.object({ job_id: z.string(), vault: vaultArgSchema }),
      outputSchema: z.object({ jobId: z.string(), status: z.literal("queued") }),
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    withVault("import_commit", async ({ job_id }) => {
      if (!isJobId(job_id)) return toolError("INVALID_ARGUMENT", "job_id is not a valid job id", { job_id });
      try {
        const job = await deps.tenants.getJob(ctx.tenantId, job_id);
        if (!job) return toolError("JOB_NOT_FOUND", `job not found: ${job_id}`, { jobId: job_id });
        if (job.status !== "uploading") {
          return toolError("INVALID_ARGUMENT", `job is ${job.status}`, { jobId: job_id, status: job.status });
        }
        const { vault } = deps.stores(job.vaultId);
        const name = `${job_id}.zip`;
        const head = await vault.headObject("imports", name);
        if (!head) return toolError("INVALID_ARGUMENT", "upload not found", { jobId: job_id });
        if (head.size > MAX_ZIP_BYTES) {
          const error = `upload exceeds the ${MAX_ZIP_BYTES} byte limit`;
          await deps.tenants.updateJob(ctx.tenantId, job_id, { status: "failed", error });
          return toolError("INVALID_ARGUMENT", error, { jobId: job_id, size: head.size, maxBytes: MAX_ZIP_BYTES });
        }
        await deps.tenants.updateJob(ctx.tenantId, job_id, { status: "queued", counts: { ...job.counts, bytes: head.size } });
        await deps.jobs.enqueue({ tenantId: ctx.tenantId, vaultId: job.vaultId, jobId: job_id, type: "import" });
        return ok(`Import ${job_id} queued.`, { jobId: job_id, status: "queued" as const });
      } catch (err) {
        return handleToolError(err, { service: "s3" });
      }
    }),
  );

  server.registerTool(
    "export_begin",
    {
      title: "Export begin",
      description: "Start a zip export of the whole vault in the background; poll with get_job_status and download the zip once done.",
      inputSchema: z.object({ vault: vaultArgSchema }),
      outputSchema: z.object({ jobId: z.string(), status: z.literal("queued") }),
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    withVault("export_begin", async (_args, _stores, vaultId) => {
      const now = (deps.now ?? (() => new Date()))();
      const jobId = newJobId(now);
      try {
        const record: JobRecord = {
          jobId,
          type: "export",
          vaultId,
          status: "queued",
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
          key: vaultKey(ctx.tenantId, vaultId, "exports", `${jobId}.zip`),
          counts: { files: 0, notes: 0, attachments: 0, skipped: 0, bytes: 0 },
        };
        await deps.tenants.putJob(ctx.tenantId, record);
        await deps.jobs.enqueue({ tenantId: ctx.tenantId, vaultId, jobId, type: "export" });
        return ok(`Export ${jobId} queued.`, { jobId, status: "queued" as const });
      } catch (err) {
        return handleToolError(err, { service: "dynamodb" });
      }
    }),
  );

  server.registerTool(
    "get_job_status",
    {
      title: "Get job status",
      description: "Check an import or export job's status and counts; a finished export also carries a time-limited downloadUrl.",
      inputSchema: z.object({ job_id: z.string(), vault: vaultArgSchema }),
      outputSchema: jobRecordSchema.extend({ downloadUrl: z.string().optional(), expiresAt: z.string().optional() }),
      annotations: { readOnlyHint: true },
    },
    withVault("get_job_status", async ({ job_id }) => {
      if (!isJobId(job_id)) return toolError("INVALID_ARGUMENT", "job_id is not a valid job id", { job_id });
      try {
        const job = await deps.tenants.getJob(ctx.tenantId, job_id);
        if (!job) return toolError("JOB_NOT_FOUND", `job not found: ${job_id}`, { jobId: job_id });
        let downloadUrl: string | undefined;
        let expiresAt: string | undefined;
        if (job.type === "export" && job.status === "done") {
          const { vault } = deps.stores(job.vaultId);
          const presigned = await vault.presignDownload("exports", `${job_id}.zip`, PRESIGN_SECONDS);
          downloadUrl = presigned.url;
          expiresAt = presigned.expiresAt;
        }
        return ok(`Job ${job_id} (${job.type}) is ${job.status}.`, {
          ...job,
          ...(downloadUrl !== undefined ? { downloadUrl, expiresAt } : {}),
        });
      } catch (err) {
        return handleToolError(err, { service: "dynamodb" });
      }
    }),
  );

  server.registerTool(
    "list_jobs",
    {
      title: "List jobs",
      description: "List the tenant's recent import/export jobs, newest first; pass vault to see only that vault's jobs.",
      inputSchema: z.object({ limit: z.number().int().optional(), vault: vaultArgSchema }),
      outputSchema: z.object({ jobs: z.array(jobRecordSchema) }),
      annotations: { readOnlyHint: true },
    },
    withVault("list_jobs", async ({ vault: vaultArg, limit: rawLimit }, _stores, vaultId) => {
      const limit = rawLimit ?? 10;
      if (limit < 1 || limit > 50) {
        return toolError("INVALID_ARGUMENT", "limit must be between 1 and 50", { limit });
      }
      try {
        // vault is still resolved (and metered) by withVault even when omitted
        // from the call; it is used to filter only when the caller passed one.
        const filterByVault = vaultArg !== undefined;
        const jobs = await deps.tenants.listJobs(ctx.tenantId, filterByVault ? 200 : limit);
        const filtered = filterByVault ? jobs.filter((j) => j.vaultId === vaultId).slice(0, limit) : jobs;
        const text =
          filtered.length === 0
            ? "No jobs yet."
            : `${filtered.length} job(s):\n${bulletList(filtered.map((j) => `${j.jobId} ${j.type} ${j.status}`))}`;
        return ok(text, { jobs: filtered });
      } catch (err) {
        return handleToolError(err, { service: "dynamodb" });
      }
    }),
  );

  // ---------------------------------------------------------------------------
  // Attachments. Attachments are the non-`.md` objects already under the
  // vault's `vault/` prefix; see docs/specs/2026-10-04-m4-attachments-design.md.
  // ---------------------------------------------------------------------------

  const attachmentEntrySchema = z.object({ path: z.string(), size: z.number(), modified: z.string(), contentType: z.string(), url: z.string() });

  server.registerTool(
    "list_attachments",
    {
      title: "List attachments",
      description:
        "List attachments (non-note files) across the vault: recursive by default, filterable by folder, paged with an opaque cursor, each with its size, modified time, content type and a download url.",
      inputSchema: z.object({
        folder: z.string().optional(),
        recursive: z.boolean().optional(),
        limit: z.number().int().optional(),
        cursor: z.string().optional(),
        vault: vaultArgSchema,
      }),
      outputSchema: z.object({
        attachments: z.array(attachmentEntrySchema),
        total: z.number(),
        nextCursor: z.string().nullable(),
      }),
      annotations: { readOnlyHint: true },
    },
    withVault("list_attachments", async ({ folder, recursive, limit: rawLimit, cursor }, { vault }, vaultId) => {
      const limit = rawLimit ?? 50;
      if (limit < 1 || limit > 200) {
        return toolError("INVALID_ARGUMENT", "limit must be between 1 and 200", { limit });
      }

      let normalizedFolder: string;
      try {
        normalizedFolder = normalizeFolderFilter(folder);
      } catch (err) {
        return handleToolError(err, { path: folder });
      }

      const isRecursive = recursive ?? true;
      const cursorFilters = { folder: normalizedFolder, recursive: isRecursive };

      try {
        const all = await getAttachmentsList(`${ctx.tenantId}/${vaultId}`, vault);
        const filtered = all.filter((a) => underFolder(a.path, normalizedFolder, isRecursive));
        const total = filtered.length;

        let offset = 0;
        if (cursor !== undefined) {
          const decoded = decodeCursor(cursor, cursorFilters);
          if (decoded === null) return toolError("INVALID_CURSOR", "cursor is invalid or was issued for different filters", { cursor });
          offset = decoded.offset;
        }

        const page = filtered.slice(offset, offset + limit).map((a) => ({
          ...a,
          contentType: contentTypeFor(a.path),
          url: attachmentUrl(host(), vaultId, a.path),
        }));
        const nextCursor = offset + limit < total ? encodeCursor({ offset: offset + limit, ...cursorFilters }) : null;

        const text = [
          `Attachments under ${normalizedFolder || "/"}: ${page.length} of ${total}`,
          ...page.map((a) => `${a.path} (${a.size} bytes, ${a.contentType}, modified ${a.modified})`),
          ...(nextCursor ? [`next cursor: ${nextCursor}`] : []),
        ].join("\n");
        return ok(text, { attachments: page, total, nextCursor });
      } catch (err) {
        return handleToolError(err, { path: normalizedFolder, service: "s3" });
      }
    }),
  );

  server.registerTool(
    "get_attachment_url",
    {
      title: "Get attachment url",
      description:
        "Resolve an attachment by path (or a bare filename, optionally relative to the note it was embedded from, Obsidian-style) and return a 15-minute presigned download url. Counted against this month's egress fair use.",
      inputSchema: z.object({ path: z.string(), from: z.string().optional(), vault: vaultArgSchema }),
      outputSchema: z.object({ path: z.string(), url: z.string(), expiresAt: z.string(), size: z.number(), contentType: z.string() }),
      annotations: { readOnlyHint: true },
    },
    withVault("get_attachment_url", async ({ path, from }, { vault }, vaultId) => {
      try {
        const resolved = await resolveAttachmentForRead(ctx, vault, vaultId, path, from);
        if (!("resolvedPath" in resolved)) return resolved;
        const { resolvedPath, size, contentType } = resolved;

        const now = (deps.now ?? (() => new Date()))();
        const tenant = await loadTenant(deps, ctx.tenantId, now);
        const e = resolveEntitlements(tenant.plan, tenant.overrides);
        const egressError = await checkEgress(ctx, deps, tenant, e, now, size);
        if (egressError) return egressError;

        const { url, expiresAt } = await vault.presignDownload("vault", resolvedPath, ATTACHMENT_URL_SECONDS, downloadResponseOverrides(contentType));
        return ok(`Download url for ${resolvedPath} (${size} bytes, expires ${expiresAt}).`, { path: resolvedPath, url, expiresAt, size, contentType });
      } catch (err) {
        return handleToolError(err, { path, service: "s3" });
      }
    }),
  );

  server.registerTool(
    "read_attachment",
    {
      title: "Read attachment",
      description:
        "Read a small attachment inline (up to 4 MB): an image content block for PNG, JPEG, GIF and WebP, base64 for everything else. Larger attachments: use get_attachment_url instead. Counted against this month's egress fair use.",
      inputSchema: z.object({ path: z.string(), from: z.string().optional(), vault: vaultArgSchema }),
      outputSchema: z.object({ path: z.string(), size: z.number(), contentType: z.string(), url: z.string(), base64: z.string().optional() }),
      annotations: { readOnlyHint: true },
    },
    withVault("read_attachment", async ({ path, from }, { vault }, vaultId) => {
      try {
        const resolved = await resolveAttachmentForRead(ctx, vault, vaultId, path, from);
        if (!("resolvedPath" in resolved)) return resolved;
        const { resolvedPath, size, contentType } = resolved;

        if (size > INLINE_ATTACHMENT_MAX_BYTES) {
          return toolError(
            "TOO_LARGE",
            `attachment is ${size} bytes, over the ${INLINE_ATTACHMENT_MAX_BYTES} byte inline limit; use get_attachment_url`,
            { size, maxBytes: INLINE_ATTACHMENT_MAX_BYTES },
          );
        }

        const now = (deps.now ?? (() => new Date()))();
        const tenant = await loadTenant(deps, ctx.tenantId, now);
        const e = resolveEntitlements(tenant.plan, tenant.overrides);
        const egressError = await checkEgress(ctx, deps, tenant, e, now, size);
        if (egressError) return egressError;

        const stream = await vault.getObjectStream("vault", resolvedPath);
        if (stream === null) return toolError("NOT_FOUND", `attachment not found: ${resolvedPath}`, { path: resolvedPath });
        // The size check above came from a HEAD; the object can be overwritten (by a
        // presigned POST up to the plan's per-file cap) before this GET. Never buffer more
        // than the inline cap into the Lambda's memory on the strength of a stale HEAD.
        if (stream.size > INLINE_ATTACHMENT_MAX_BYTES) {
          stream.body.destroy();
          return toolError(
            "TOO_LARGE",
            `attachment is ${stream.size} bytes, over the ${INLINE_ATTACHMENT_MAX_BYTES} byte inline limit; use get_attachment_url`,
            { size: stream.size, maxBytes: INLINE_ATTACHMENT_MAX_BYTES },
          );
        }
        const buffer = await collectStream(stream.body);
        const base64 = buffer.toString("base64");
        const url = attachmentUrl(host(), vaultId, resolvedPath);
        const isImage = isImageBlockType(contentType);

        if (isImage) {
          return {
            content: [
              { type: "image" as const, data: base64, mimeType: contentType },
              { type: "text" as const, text: `${resolvedPath} (${size} bytes, ${contentType})` },
            ],
            structuredContent: { path: resolvedPath, size, contentType, url },
          };
        }
        return ok(`${resolvedPath} (${size} bytes, ${contentType}).`, { path: resolvedPath, size, contentType, url, base64 });
      } catch (err) {
        return handleToolError(err, { path, service: "s3" });
      }
    }),
  );

  server.registerTool(
    "begin_attachment_upload",
    {
      title: "Begin attachment upload",
      description:
        "Start uploading an attachment too large for write_attachment: returns a presigned POST (exact key, content type and a content-length-range bound to size) to upload the file to directly. The plan's per-file and storage caps are checked up front.",
      inputSchema: z.object({ path: z.string(), size: z.number(), content_type: z.string().optional(), vault: vaultArgSchema }),
      outputSchema: z.object({
        path: z.string(),
        url: z.string(),
        method: z.literal("POST"),
        fields: z.record(z.string(), z.string()),
        expiresAt: z.string(),
        maxBytes: z.number(),
      }),
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    withVault("begin_attachment_upload", async ({ path, size, content_type }, { vault }, vaultId) => {
      let normalized: string;
      try {
        normalized = normalizeVaultPath(path);
      } catch (err) {
        return handleToolError(err, { path });
      }
      if (isMarkdownPath(normalized)) {
        return toolError("INVALID_ARGUMENT", "path is a note; use write_note / delete_note", { path: normalized });
      }

      const now = (deps.now ?? (() => new Date()))();
      const tenant = await loadTenant(deps, ctx.tenantId, now);
      const e = resolveEntitlements(tenant.plan, tenant.overrides);
      const planError = planRequiredError(e);
      if (planError) return planError;

      if (!Number.isInteger(size) || size <= 0) {
        return toolError("INVALID_ARGUMENT", "size must be a positive integer", { size });
      }
      if (size > e.maxFileSizeBytes) {
        return toolError("QUOTA_EXCEEDED", `file exceeds this plan's ${e.maxFileSizeBytes} byte per-file limit`, {
          quota: "fileSize",
          size,
          limit: e.maxFileSizeBytes,
        });
      }

      let contentType: string;
      if (content_type !== undefined) {
        if (!validateContentType(content_type)) {
          return toolError("INVALID_ARGUMENT", "content_type must look like type/subtype", { content_type });
        }
        contentType = content_type;
      } else {
        contentType = contentTypeFor(normalized);
      }

      try {
        const used = await getStorageUsed(ctx.tenantId, () => computeStorageUsed(deps, ctx.tenantId, now));
        if (used + size > e.attachmentStorageBytes) {
          return toolError("QUOTA_EXCEEDED", `attachment storage exceeds this plan's ${e.attachmentStorageBytes} byte limit`, {
            quota: "attachmentStorage",
            used,
            limit: e.attachmentStorageBytes,
            size,
          });
        }
        const { url, fields, expiresAt } = await vault.presignPost("vault", normalized, contentType, size, 3600);
        invalidateAttachments(ctx.tenantId, vaultId);
        return ok(`Presigned upload for ${normalized} (${size} bytes, expires ${expiresAt}).`, {
          path: normalized,
          url,
          method: "POST" as const,
          fields,
          expiresAt,
          maxBytes: size,
        });
      } catch (err) {
        return handleToolError(err, { path: normalized, service: "s3" });
      }
    }),
  );

  server.registerTool(
    "write_attachment",
    {
      title: "Write attachment",
      description:
        "Create or overwrite a small attachment (up to 4 MB) from base64. Larger files: use begin_attachment_upload instead. The plan's per-file and storage caps are checked before the write.",
      inputSchema: z.object({ path: z.string(), base64: z.string(), content_type: z.string().optional(), vault: vaultArgSchema }),
      outputSchema: z.object({ path: z.string(), size: z.number(), etag: z.string(), url: z.string() }),
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    withVault("write_attachment", async ({ path, base64, content_type }, { vault }, vaultId) => {
      let normalized: string;
      try {
        normalized = normalizeVaultPath(path);
      } catch (err) {
        return handleToolError(err, { path });
      }

      let buffer: Buffer;
      try {
        buffer = decodeBase64Strict(base64);
      } catch {
        return toolError("INVALID_ARGUMENT", "base64 is not valid base64", { path: normalized });
      }
      const size = buffer.length;

      if (isMarkdownPath(normalized)) {
        return toolError("INVALID_ARGUMENT", "path is a note; use write_note / delete_note", { path: normalized });
      }

      const now = (deps.now ?? (() => new Date()))();
      const tenant = await loadTenant(deps, ctx.tenantId, now);
      const e = resolveEntitlements(tenant.plan, tenant.overrides);
      const planError = planRequiredError(e);
      if (planError) return planError;

      if (size > INLINE_ATTACHMENT_MAX_BYTES) {
        return toolError(
          "INVALID_ARGUMENT",
          `attachment is ${size} bytes, over the ${INLINE_ATTACHMENT_MAX_BYTES} byte inline limit; use begin_attachment_upload`,
          { size, maxBytes: INLINE_ATTACHMENT_MAX_BYTES },
        );
      }
      if (size > e.maxFileSizeBytes) {
        return toolError("QUOTA_EXCEEDED", `file exceeds this plan's ${e.maxFileSizeBytes} byte per-file limit`, {
          quota: "fileSize",
          size,
          limit: e.maxFileSizeBytes,
        });
      }

      let contentType: string;
      if (content_type !== undefined) {
        if (!validateContentType(content_type)) {
          return toolError("INVALID_ARGUMENT", "content_type must look like type/subtype", { content_type });
        }
        contentType = content_type;
      } else {
        contentType = contentTypeFor(normalized);
      }

      try {
        const used = await getStorageUsed(ctx.tenantId, () => computeStorageUsed(deps, ctx.tenantId, now));
        if (used + size > e.attachmentStorageBytes) {
          return toolError("QUOTA_EXCEEDED", `attachment storage exceeds this plan's ${e.attachmentStorageBytes} byte limit`, {
            quota: "attachmentStorage",
            used,
            limit: e.attachmentStorageBytes,
            size,
          });
        }
        const result = await vault.putObject("vault", normalized, buffer, contentType);
        invalidateAttachments(ctx.tenantId, vaultId);
        return ok(`Wrote attachment ${normalized} (${size} bytes, etag ${result.etag}).`, {
          path: normalized,
          size,
          etag: result.etag,
          url: attachmentUrl(host(), vaultId, normalized),
        });
      } catch (err) {
        return handleToolError(err, { path: normalized, service: "s3" });
      }
    }),
  );

  server.registerTool(
    "delete_attachment",
    {
      title: "Delete attachment",
      description: "Delete an attachment (not a note) by its exact path.",
      inputSchema: z.object({ path: z.string(), vault: vaultArgSchema }),
      outputSchema: z.object({ deleted: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    withVault("delete_attachment", async ({ path }, { vault }, vaultId) => {
      let normalized: string;
      try {
        normalized = normalizeVaultPath(path);
      } catch (err) {
        return handleToolError(err, { path });
      }
      if (isMarkdownPath(normalized)) {
        return toolError("INVALID_ARGUMENT", "path is a note; use write_note / delete_note", { path: normalized });
      }

      try {
        const head = await vault.headObject("vault", normalized);
        if (head === null) return toolError("NOT_FOUND", `attachment not found: ${normalized}`, { path: normalized });
        await vault.delete(normalized);
        invalidateAttachments(ctx.tenantId, vaultId);
        return ok(`Deleted attachment ${normalized}.`, { deleted: true });
      } catch (err) {
        return handleToolError(err, { path: normalized, service: "s3" });
      }
    }),
  );

  // -------------------------------------------------------------------------
  // Live viewer + OpenAI extensions (docs/adr/0012-live-viewer-and-openai-extensions.md)
  // -------------------------------------------------------------------------

  /** Resolves `vault` for a UI-driven call: rate-guarded by uiRateLimited, never metered. */
  const withUiVault =
    <A extends { vault?: string }>(cb: (args: A, stores: VaultStores, vaultId: string) => Promise<ToolResult>) =>
    async (args: A): Promise<ToolResult> => {
      const now = (deps.now ?? (() => new Date()))();
      const limited = uiRateLimited(ctx, now);
      if (limited) return limited;
      const resolved = await resolveVault(ctx, deps, args.vault, now);
      if ("vaultId" in resolved) return cb(args, deps.stores(resolved.vaultId), resolved.vaultId);
      return resolved;
    };

  server.registerTool(
    "get_note_version",
    {
      title: "Get note version",
      description:
        "The vault viewer's live-update check: a note's current etag (no body), or exists=false once it is deleted or moved. Called by the viewer app, not the model.",
      inputSchema: z.object({ path: z.string(), vault: vaultArgSchema }),
      outputSchema: z.object({ path: z.string(), exists: z.boolean(), etag: z.string().nullable() }),
      annotations: { readOnlyHint: true },
      _meta: { ui: { visibility: ["app"] } },
    },
    withUiVault(async ({ path }, { vault }) => {
      let normalized: string;
      try {
        normalized = normalizeVaultPath(path);
      } catch (err) {
        return handleToolError(err, { path });
      }
      try {
        const head = await vault.head(normalized);
        return ok(head ? `${normalized} (etag ${head.etag})` : `${normalized} does not exist`, {
          path: normalized,
          exists: head !== null,
          etag: head?.etag ?? null,
        });
      } catch (err) {
        return handleToolError(err, { path: normalized, service: "s3" });
      }
    }),
  );

  server.registerTool(
    MENTIONS_SEARCH_TOOL,
    {
      title: "Mention a note",
      description:
        "Composer at-mention search: notes whose title, alias or path match the typed text (recent notes for an empty query), as vault:// resource links.",
      inputSchema: z.object({ query: z.string(), vault: vaultArgSchema }),
      outputSchema: z.object({
        items: z.array(
          z.object({
            type: z.literal("resource_link"),
            uri: z.string(),
            name: z.string(),
            title: z.string(),
            description: z.string(),
            mimeType: z.string(),
          }),
        ),
      }),
      annotations: { readOnlyHint: true },
      _meta: { ui: { visibility: ["app"] } },
    },
    withUiVault(async ({ query }, { index }, vaultId) => {
      try {
        const view = await loadVaultView(`${ctx.tenantId}/${vaultId}`, index);
        const items = rankMentions(Object.values(view.graph.notes), query).map((note) => ({
          type: "resource_link" as const,
          uri: noteResourceUri(vaultId, note.path),
          name: note.title,
          title: note.title,
          description: note.path,
          mimeType: "text/markdown",
        }));
        const text = items.length === 0 ? "No matching notes." : bulletList(items.map((i) => `${i.title} (${i.description})`));
        return ok(text, { items });
      } catch (err) {
        return handleToolError(err, { service: "s3" });
      }
    }),
  );

  // Notes as MCP resources, so a mentioned vault:// link (or any host that
  // reads resource links) resolves to the note's Markdown. Metered as a
  // read_note. No list callback: the vault is browsed with tools.
  server.registerResource(
    "vault_note",
    new ResourceTemplate(NOTE_URI_TEMPLATE, { list: undefined }),
    { title: "Vault note", description: "A note in the vault, by vault id and path.", mimeType: "text/markdown" },
    async (uri) => {
      const parsed = parseNoteResourceUri(uri.href);
      if (!parsed) throw new Error(`not a vault note URI: ${uri.href}`);
      const metered = await meter(ctx, deps, "read_note");
      if (metered) throw new Error(metered.content[0]?.type === "text" ? metered.content[0].text : "metered");
      const now = (deps.now ?? (() => new Date()))();
      const resolved = await resolveVault(ctx, deps, parsed.vaultId, now);
      if (!("vaultId" in resolved)) throw new Error(`vault not found: ${parsed.vaultId}`);
      const normalized = normalizeVaultPath(parsed.path);
      const file = await deps.stores(resolved.vaultId).vault.read(normalized);
      if (!file) throw new Error(`note not found: ${normalized}`);
      return {
        contents: [
          {
            uri: noteResourceUri(resolved.vaultId, normalized),
            mimeType: "text/markdown",
            text: file.content,
            _meta: { "openai/resource": { etag: file.etag, writable: false } },
          },
        ],
      };
    },
  );

  server.registerTool(
    SETTINGS_READ_TOOL,
    {
      title: "Vault settings",
      description: "Read the vault's settings (viewer live updates, sharing the open note with chat, default vault): schema, current values and layout.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        schema: z.object({ type: z.literal("object"), properties: z.record(z.string(), z.record(z.string(), z.unknown())) }),
        values: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
        layout: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const now = (deps.now ?? (() => new Date()))();
      try {
        const [stored, tenant, vaults] = await Promise.all([
          deps.tenants.getSettings(ctx.tenantId),
          loadTenant(deps, ctx.tenantId, now),
          loadVaults(deps, ctx.tenantId, now),
        ]);
        const result = settingsReadResult(withDefaults(stored), vaults, tenant.defaultVaultId);
        const text = Object.entries(result.values)
          .map(([k, v]) => `${k}: ${v}`)
          .join("\n");
        return ok(text, result);
      } catch (err) {
        return handleToolError(err, { service: "dynamodb" });
      }
    },
  );

  server.registerTool(
    SETTINGS_UPDATE_TOOL,
    {
      title: "Update vault settings",
      description: "Change one or more settings returned by get_settings; pass only the changed keys in set. Returns every current value.",
      inputSchema: z
        .object({
          set: z
            .object({
              live_updates: z.boolean().optional(),
              refresh_seconds: z.number().int().optional(),
              share_open_note: z.boolean().optional(),
              default_vault: z.string().optional(),
            })
            .strict(),
        })
        .strict(),
      outputSchema: z.object({ values: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])) }),
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    async ({ set }) => {
      const now = (deps.now ?? (() => new Date()))();
      try {
        const vaults = await loadVaults(deps, ctx.tenantId, now, true);
        const parsed = parseSettingsUpdate(set, vaults);
        if ("error" in parsed) return toolError("INVALID_ARGUMENT", parsed.error, { set });
        if (Object.keys(parsed.patch).length > 0) await deps.tenants.updateSettings(ctx.tenantId, parsed.patch);
        if (parsed.defaultVaultId) {
          await deps.tenants.setDefaultVault(ctx.tenantId, parsed.defaultVaultId);
          tenantCache.delete(ctx.tenantId);
        }
        const [stored, tenant] = await Promise.all([deps.tenants.getSettings(ctx.tenantId), loadTenant(deps, ctx.tenantId, now)]);
        const values = settingsValues(withDefaults(stored), vaults, parsed.defaultVaultId ?? tenant.defaultVaultId);
        return ok(`Saved ${Object.keys(set).join(", ") || "nothing"}.`, { values });
      } catch (err) {
        return handleToolError(err, { service: "dynamodb" });
      }
    },
  );

  server.registerTool(
    "get_usage",
    {
      title: "Get usage",
      description:
        "See how much of this month's agent allowance is left and when it resets: plan, agent operations and semantic searches used against their limits, and the per-minute rate limit. Never counts against any quota.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        plan: z.enum(["free", "personal", "pro"]),
        unmetered: z.boolean(),
        firstParty: z.boolean(),
        client: z.string().nullable(),
        period: z.object({ month: z.string(), resetsAt: z.string() }),
        usage: z.object({
          agentOperations: z.object({ used: z.number(), limit: z.number() }),
          semanticSearches: z.object({ used: z.number(), limit: z.number().nullable() }),
          attachmentStorage: z.object({ usedBytes: z.number(), limitBytes: z.number() }),
          egress: z.object({ usedBytes: z.number(), limitBytes: z.number() }),
        }),
        rateLimits: z.object({ operationsPerMinute: z.number() }),
        maxVaults: z.number(),
        maxFileSizeBytes: z.number(),
      }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const now = (deps.now ?? (() => new Date()))();
      try {
        const tenant = await loadTenant(deps, ctx.tenantId, now);
        const firstParty = isFirstParty(ctx);
        const base = resolveEntitlements(tenant.plan, tenant.overrides);
        // Report the limits this client actually gets: the web app runs at the
        // first-party rate multiplier (see meter()).
        const e = firstParty
          ? resolveEntitlements(tenant.plan, tenant.overrides, {
              operationsPerMinute: base.operationsPerMinute * FIRST_PARTY_RATE_MULTIPLIER,
            })
          : base;
        const month = monthKey(now);
        const usage = await deps.tenants.getUsage(ctx.tenantId, month);
        const usedStorageBytes = await getStorageUsed(ctx.tenantId, () => computeStorageUsed(deps, ctx.tenantId, now));
        const resetsAt = monthResetsAt(now);
        const structured = {
          plan: e.plan,
          unmetered: tenant.unmetered,
          firstParty,
          client: ctx.clientId,
          period: { month, resetsAt },
          usage: {
            agentOperations: { used: usage.agentOperations, limit: e.monthlyAgentOperations },
            semanticSearches: { used: usage.semanticSearches, limit: e.monthlySemanticSearches },
            attachmentStorage: { usedBytes: usedStorageBytes, limitBytes: e.attachmentStorageBytes },
            egress: { usedBytes: usage.egressBytes, limitBytes: e.monthlyEgressBytes },
          },
          rateLimits: { operationsPerMinute: e.operationsPerMinute },
          maxVaults: e.maxVaults,
          maxFileSizeBytes: e.maxFileSizeBytes,
        };
        const text = [
          `Plan ${e.plan}${tenant.unmetered ? " (unmetered: counted, never blocked)" : ""}${structured.firstParty ? "; this client is Vault's own web app; its operations are not counted" : ""}.`,
          `${month}: ${usage.agentOperations} of ${e.monthlyAgentOperations} agent operations, ${usage.semanticSearches} semantic searches${e.monthlySemanticSearches === null ? "" : ` of ${e.monthlySemanticSearches}`}.`,
          `Resets ${resetsAt}. Rate limit: ${e.operationsPerMinute} operations per minute per client.`,
        ].join("\n");
        return ok(text, structured);
      } catch (err) {
        return handleToolError(err, { service: "dynamodb" });
      }
    },
  );
}
