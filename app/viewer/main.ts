// Vault Viewer MCP App — runs inside the host's sandboxed iframe.
//
// Bound to the server tool `open_vault_viewer({ path?, file?, vault? })`, whose
// structuredContent is `{ path: string | null, vault: string }` (`vault` is the
// resolved vault id). From here it drives more server tools via
// `app.callServerTool`, always passing that vault so the viewer never
// silently falls back to the tenant's default vault:
//   - list_directory({ path? }) -> { folders, notes, attachments }
//   - read_note({ path }) -> { path, etag, frontmatter, content, raw, headings, links }
//   - get_note_version({ path }) -> { path, exists, etag }   (live updates, app-only)
//   - write_note({ path, content, if_match })                 (Edit)
//   - get_settings({}) -> { values }                           (openai/settings)
//
// Live behaviour (docs/adr/0012-live-viewer-and-openai-extensions.md), all
// feature-detected so plain MCP Apps hosts keep the read-only viewer:
//   - A vault note re-renders in place when it changes elsewhere — typically
//     write_note from the main chat while this viewer sits in the thread's
//     side panel. The server is stateless (no push), so the viewer checks the
//     open note's etag with get_note_version every `refresh_seconds` while
//     the page is visible, and immediately when it becomes visible again.
//   - A host file opened through the `.md` file entrypoint is read as text
//     (`_meta["openai/resource"].representation`), kept current with
//     resources/subscribe → notifications/resources/updated, and saved with
//     openai/resources/write (ifMatch) when the host marks it writable.
//   - ui/update-model-context tells the chat which note is open and its etag,
//     so "edit this note" targets it without clobbering a newer version; the
//     user can remove that attachment, which the viewer respects.
//   - ui/message (send: false) puts the open note in the composer ("Ask").
//   - hostContext["openai/deepLink"] changes navigate in place.
//   - WebMCP (document.modelContext) exposes get_open_note / open_note.
import { App, PostMessageTransport } from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import { escapeHtml, breadcrumbText, noteDisplayName, renderFrontmatterTable, renderMarkdownBody, resolveWikilinkTarget } from "../shared/markdown.js";
import { FolderTree } from "../shared/tree.js";
import type { ListDirectoryResult, ReadNoteResult } from "../shared/types.js";
import {
  askAboutNoteMessage,
  deepLinkPath,
  DEFAULT_VIEWER_SETTINGS,
  hostResourceMeta,
  openNoteModelContext,
  parseResourceWriteResult,
  resourceText,
  splitFrontmatter,
  viewerSettingsFrom,
  type OpenNote,
  type ViewerSettings,
} from "./live.js";

interface OpenVaultViewerArgs {
  path?: string;
  file?: { name: string; resourceUri: string };
  vault?: string;
}

/** The vault every list_directory/read_note call targets: open_vault_viewer's
 * resolved id once its result arrives, its `vault` argument before that, and
 * null (no argument: the tenant's default vault) when neither was given. */
let currentVault: string | null = null;
/** The vault the folder tree was last loaded from, so a tool result naming a
 * different vault reloads it. */
let treeVault: string | null | undefined;

function vaultArg(): { vault: string } | Record<string, never> {
  return currentVault ? { vault: currentVault } : {};
}

// ---------------------------------------------------------------------------
// DOM handles
// ---------------------------------------------------------------------------

const sidebarEl = document.getElementById("sidebar") as HTMLElement;
const sidebarToggleEl = document.getElementById("sidebar-toggle") as HTMLButtonElement;
const breadcrumbEl = document.getElementById("breadcrumb") as HTMLElement;
const contentEl = document.getElementById("content") as HTMLElement;
const statusEl = document.getElementById("status") as HTMLElement;
const noticeEl = document.getElementById("notice") as HTMLElement;
const liveEl = document.getElementById("live") as HTMLElement;
const askEl = document.getElementById("ask") as HTMLButtonElement;
const editEl = document.getElementById("edit") as HTMLButtonElement;
const refreshEl = document.getElementById("refresh") as HTMLButtonElement;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** A host-owned file opened through the `.md` file entrypoint. */
interface HostFile {
  uri: string;
  name: string;
  text: string;
  etag: string | null;
  writable: boolean;
}

type Mode = { kind: "empty" } | { kind: "note"; note: ReadNoteResult } | { kind: "file"; file: HostFile } | { kind: "gone"; path: string };

let mode: Mode = { kind: "empty" };
let editing: { dirty: boolean; textarea: HTMLTextAreaElement } | null = null;
let settings: ViewerSettings = { ...DEFAULT_VIEWER_SETTINGS };
let bootstrapped = false;

function currentNote(): ReadNoteResult | null {
  return mode.kind === "note" ? mode.note : null;
}

function setStatus(message: string): void {
  statusEl.textContent = message;
}

function setBreadcrumb(text: string): void {
  breadcrumbEl.textContent = text;
}

function showNotice(message: string, actions: Array<{ label: string; primary?: boolean; run: () => void }> = []): void {
  noticeEl.innerHTML = `<span>${escapeHtml(message)}</span>`;
  for (const action of actions) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = action.primary ? "action primary" : "action";
    button.textContent = action.label;
    button.addEventListener("click", () => {
      hideNotice();
      action.run();
    });
    noticeEl.appendChild(button);
  }
  noticeEl.hidden = false;
}

function hideNotice(): void {
  noticeEl.hidden = true;
  noticeEl.innerHTML = "";
}

function timeOfDay(): string {
  return new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

// Set once, after the first successful render (a note, the folder tree, or
// the empty-state placeholder) — a single stable signal capture/e2e
// pipelines can wait on instead of fighting the outer host's DOM mutation
// timers (checklist §7).
function markWidgetReady(): void {
  document.body.dataset.testid = "widget-ready";
}

/** Keeps the reader's place across an in-place re-render (the scroller is the window or #content, depending on the host's frame). */
function preservingScroll(render: () => void): void {
  const windowY = window.scrollY;
  const contentY = contentEl.scrollTop;
  render();
  contentEl.scrollTop = contentY;
  window.scrollTo(0, windowY);
}

function flashUpdated(): void {
  const noteEl = contentEl.querySelector(".note");
  if (!noteEl) return;
  noteEl.classList.remove("just-updated");
  void (noteEl as HTMLElement).offsetWidth; // restart the animation
  noteEl.classList.add("just-updated");
}

// Content starts with the frontmatter table (if any, skipped entirely when
// there is none) then the markdown body. The note's path/name is shown
// exactly once, in the top-bar breadcrumb (setBreadcrumb below) — it does
// not repeat as a first line of content.
function renderNote(note: ReadNoteResult): void {
  const frontmatterHtml = renderFrontmatterTable(note.frontmatter);
  const bodyHtml = renderMarkdownBody(note.content ?? "");
  contentEl.innerHTML = `
    <div class="note" data-path="${escapeHtml(note.path)}" data-etag="${escapeHtml(note.etag ?? "")}">
      ${frontmatterHtml}
      <div class="note-body">${bodyHtml}</div>
    </div>
  `;
  setBreadcrumb(breadcrumbText(note));
  markWidgetReady();
}

function renderHostFile(file: HostFile): void {
  const { frontmatter, body } = splitFrontmatter(file.text);
  const isMarkdown = /\.(md|markdown)$/i.test(file.name);
  const frontmatterHtml = frontmatter !== null ? `<pre class="raw-resource">${escapeHtml(frontmatter)}</pre>` : "";
  const badge = file.writable ? "" : `<span class="badge">read-only</span>`;
  contentEl.innerHTML = `
    <div class="note host-file" data-etag="${escapeHtml(file.etag ?? "")}">
      <div class="note-path">${escapeHtml(file.name)}${badge}</div>
      ${
        isMarkdown
          ? `${frontmatterHtml}<div class="note-body">${renderMarkdownBody(body)}</div>`
          : `<pre class="raw-resource">${escapeHtml(file.text)}</pre>`
      }
    </div>
  `;
  setBreadcrumb(file.name);
  markWidgetReady();
}

function renderEmptyState(): void {
  setBreadcrumb("");
  contentEl.innerHTML = `<p class="placeholder">Select a note from the folder tree to begin.</p>`;
  markWidgetReady();
}

function renderGone(path: string): void {
  setBreadcrumb(path);
  contentEl.innerHTML = `<p class="placeholder">${escapeHtml(path)} no longer exists.</p>`;
}

/** Re-renders whatever is open and syncs every mode-dependent control. */
function render(): void {
  switch (mode.kind) {
    case "note":
      renderNote(mode.note);
      break;
    case "file":
      renderHostFile(mode.file);
      break;
    case "gone":
      renderGone(mode.path);
      break;
    default:
      renderEmptyState();
  }
  syncControls();
}

function syncControls(): void {
  const hostCaps = app.getHostCapabilities();
  const note = currentNote();
  askEl.hidden = !(hostCaps?.message && note);
  editEl.hidden = editing !== null || !(note || (mode.kind === "file" && mode.file.writable && hostSupportsResources()));
  liveEl.hidden = !(
    (mode.kind === "note" && settings.liveUpdates) ||
    (mode.kind === "file" && fileSubscribed)
  );
  liveEl.classList.toggle("paused", document.visibilityState !== "visible");
}

// ---------------------------------------------------------------------------
// Folder tree (left pane)
//
// Always populated from the vault root on connect, independent of whatever
// note `open_vault_viewer` was asked to open. If the root listing itself
// fails, the pane is hidden rather than left empty.
// ---------------------------------------------------------------------------

/**
 * A list_directory() result's `folders` entries are the real vault-store's
 * convention: full paths from the vault root (see src/aws/vault-store.ts),
 * but the in-memory test fakes instead return bare names relative to the
 * queried `parentPath` (see test/mcp/fakes.ts). Normalize either shape to a
 * full path so the tree cache has one consistent key space regardless of
 * which backend answered.
 */
function normalizeFolderPath(folder: string, parentPath: string): string {
  if (parentPath === "") return folder;
  const prefix = `${parentPath}/`;
  return folder.startsWith(prefix) ? folder : `${prefix}${folder}`;
}

async function listDirectory(path: string): Promise<ListDirectoryResult> {
  const result = await app.callServerTool({ name: "list_directory", arguments: { path, ...vaultArg() } });
  if (result.isError) {
    throw new Error(`list_directory failed for "${path}"`);
  }
  const dir = result.structuredContent as unknown as ListDirectoryResult;
  return { folders: dir.folders.map((f) => normalizeFolderPath(f, path)), notes: dir.notes, attachments: dir.attachments };
}

const tree = new FolderTree({
  container: sidebarEl,
  list: listDirectory,
  onOpenNote: (path) => void loadNote(path),
});

// Hidden until the root listing arrives, so a slow/failed load never shows
// as a blank pane — only a populated or absent one.
sidebarEl.hidden = true;

/** Hides the folder pane entirely (rather than an empty, broken-looking tree) and disables its toggle. */
function hideTreePane(): void {
  sidebarEl.hidden = true;
  sidebarEl.innerHTML = "";
  sidebarToggleEl.hidden = true;
}

async function loadTreeRoot(): Promise<void> {
  treeVault = currentVault;
  try {
    await tree.loadRoot();
    sidebarEl.hidden = false;
    sidebarToggleEl.hidden = false;
    const note = currentNote();
    if (note) tree.setActive(note.path);
    markWidgetReady();
  } catch {
    hideTreePane();
  }
}

function setSidebarCollapsed(collapsed: boolean): void {
  document.body.classList.toggle("sidebar-collapsed", collapsed);
  sidebarToggleEl.setAttribute("aria-pressed", String(collapsed));
  sidebarToggleEl.setAttribute("aria-expanded", String(!collapsed));
}

sidebarToggleEl.addEventListener("click", () => {
  setSidebarCollapsed(!document.body.classList.contains("sidebar-collapsed"));
});

// Inline display mode (a host embedding the app in a narrow panel, e.g.
// ChatGPT's inline card or a thread side panel) is approximated by viewport
// width: start collapsed under 640px so the tree doesn't crowd out the note.
if (window.matchMedia("(max-width: 639px)").matches) {
  setSidebarCollapsed(true);
}

// ---------------------------------------------------------------------------
// App / server-tool wiring
// ---------------------------------------------------------------------------

const app = new App({ name: "obsidian-vault-viewer", version: "0.2.0" }, {});

/** Generic result schema for host requests the App SDK has no typed helper for. */
const AnyResult = z.object({}).passthrough();

function hostSupportsResources(): boolean {
  return Boolean(app.getHostCapabilities()?.experimental?.["openai/resource"]);
}

/** Leaves edit mode (discarding the textarea) without touching what is open. */
function exitEditing(): void {
  editing = null;
}

async function readNote(path: string): Promise<ReadNoteResult | null> {
  const result = await app.callServerTool({ name: "read_note", arguments: { path, ...vaultArg() } });
  if (result.isError) return null;
  return result.structuredContent as unknown as ReadNoteResult;
}

async function loadNote(path: string): Promise<void> {
  if (editing?.dirty && !window.confirm("Discard your unsaved edits?")) return;
  exitEditing();
  hideNotice();
  setStatus(`Loading ${path}…`);
  try {
    const note = await readNote(path);
    if (!note) {
      setStatus(`Could not load ${path}`);
      return;
    }
    mode = { kind: "note", note };
    render();
    tree.setActive(note.path); // refresh the open-note highlight
    setStatus("");
    void publishModelContext();
    scheduleLiveCheck();
  } catch (err) {
    setStatus(`Failed to load note: ${String(err)}`);
  }
}

/** Re-reads the open note and re-renders it in place, keeping the reader's scroll position. */
async function reloadOpenNote(reason: "changed" | "manual"): Promise<void> {
  const note = currentNote();
  if (!note) return;
  const fresh = await readNote(note.path);
  if (!fresh || currentNote()?.path !== note.path) return;
  mode = { kind: "note", note: fresh };
  preservingScroll(render);
  if (reason === "changed") {
    flashUpdated();
    setStatus(`Updated ${timeOfDay()}`);
  }
  void publishModelContext();
}

// ---------------------------------------------------------------------------
// Live updates for vault notes: get_note_version polling while visible.
// ---------------------------------------------------------------------------

let liveTimer: ReturnType<typeof setTimeout> | undefined;
let liveChecking = false;

function scheduleLiveCheck(delaySeconds = settings.refreshSeconds): void {
  if (liveTimer !== undefined) clearTimeout(liveTimer);
  liveTimer = undefined;
  if (mode.kind !== "note" || !settings.liveUpdates || document.visibilityState !== "visible") return;
  liveTimer = setTimeout(() => void checkForChanges(), delaySeconds * 1000);
}

async function checkForChanges(): Promise<void> {
  const note = currentNote();
  if (!note || liveChecking) return;
  liveChecking = true;
  let nextDelay = settings.refreshSeconds;
  try {
    const result = await app.callServerTool({ name: "get_note_version", arguments: { path: note.path, ...vaultArg() } });
    const sc = (result.structuredContent ?? {}) as { exists?: boolean; etag?: string | null; code?: string; retryAfterSeconds?: number };
    if (currentNote()?.path !== note.path) return; // navigated meanwhile
    if (result.isError) {
      if (sc.code === "RATE_LIMITED") nextDelay = Math.max(nextDelay, sc.retryAfterSeconds ?? 30);
      return;
    }
    if (sc.exists === false) {
      onOpenNoteGone(note.path);
      return;
    }
    if (sc.etag && note.etag && sc.etag !== note.etag) await onOpenNoteChanged(note.path);
  } catch {
    // A transient host/transport failure: try again next tick.
  } finally {
    liveChecking = false;
    scheduleLiveCheck(nextDelay);
  }
}

async function onOpenNoteChanged(path: string): Promise<void> {
  if (editing?.dirty) {
    showNotice(`${path} changed elsewhere while you were editing.`, [
      { label: "Reload (discard my edits)", run: () => void loadNote(path).catch(() => undefined) },
      { label: "Keep editing", run: () => undefined },
    ]);
    return;
  }
  if (editing) {
    // Unchanged editor: follow the new version into the editor.
    exitEditing();
    await reloadOpenNote("changed");
    startEditing();
    return;
  }
  await reloadOpenNote("changed");
}

function onOpenNoteGone(path: string): void {
  if (editing?.dirty) {
    showNotice(`${path} was deleted or moved elsewhere. Saving will recreate it.`);
    return;
  }
  exitEditing();
  mode = { kind: "gone", path };
  render();
  showNotice(`${path} was deleted or moved.`, [{ label: "Refresh folders", run: () => void refreshAll() }]);
  void publishModelContext();
}

document.addEventListener("visibilitychange", () => {
  syncControls();
  if (document.visibilityState === "visible") {
    if (mode.kind === "note") void checkForChanges();
  } else if (liveTimer !== undefined) {
    clearTimeout(liveTimer);
    liveTimer = undefined;
  }
});

async function refreshAll(): Promise<void> {
  tree.reset();
  void loadTreeRoot();
  if (mode.kind === "note") await reloadOpenNote("manual");
  else if (mode.kind === "file") await loadHostFile(mode.file.uri, mode.file.name, false);
}

refreshEl.addEventListener("click", () => void refreshAll());

// ---------------------------------------------------------------------------
// Host files (the `.md` file entrypoint): read as text, subscribe, write.
// ---------------------------------------------------------------------------

let fileSubscribed = false;

async function loadHostFile(uri: string, name: string, subscribe = true): Promise<void> {
  setStatus(`Loading ${name}…`);
  try {
    const result = await app.readServerResource({ uri, _meta: { "openai/resource": { representation: "text" } } } as Parameters<App["readServerResource"]>[0]);
    const first = result.contents[0];
    const meta = hostResourceMeta(first);
    mode = { kind: "file", file: { uri, name, text: resourceText(first), etag: meta.etag, writable: meta.writable } };
    preservingScroll(render);
    setStatus("");
    void publishModelContext();
    if (subscribe && hostSupportsResources() && !fileSubscribed) {
      try {
        await app.request({ method: "resources/subscribe", params: { uri } }, AnyResult);
        fileSubscribed = true;
        syncControls();
      } catch {
        // The host does not offer subscriptions for this file: it stays a snapshot.
      }
    }
  } catch (err) {
    setStatus(`Failed to load ${name}: ${String(err)}`);
  }
}

app.setNotificationHandler("notifications/resources/updated", (notification) => {
  const uri = (notification as { params?: { uri?: string } }).params?.uri;
  if (mode.kind !== "file" || uri !== mode.file.uri) return;
  if (editing?.dirty) {
    const file = mode.file;
    showNotice(`${file.name} changed elsewhere while you were editing.`, [
      { label: "Reload (discard my edits)", run: () => { exitEditing(); void loadHostFile(file.uri, file.name, false); } },
      { label: "Keep editing", run: () => undefined },
    ]);
    return;
  }
  exitEditing();
  void loadHostFile(mode.file.uri, mode.file.name, false).then(() => {
    flashUpdated();
    setStatus(`Updated ${timeOfDay()}`);
  });
});

// ---------------------------------------------------------------------------
// Editing: write_note for vault notes, openai/resources/write for host files.
// ---------------------------------------------------------------------------

function startEditing(): void {
  const source = mode.kind === "note" ? mode.note.raw : mode.kind === "file" ? mode.file.text : null;
  if (source === null) return;
  hideNotice();
  contentEl.innerHTML = `
    <div class="editor">
      <textarea aria-label="Note source" spellcheck="true"></textarea>
      <div class="editor-bar">
        <button type="button" class="action primary" data-editor="save">Save</button>
        <button type="button" class="action" data-editor="cancel">Cancel</button>
      </div>
    </div>
  `;
  const textarea = contentEl.querySelector("textarea") as HTMLTextAreaElement;
  textarea.value = source;
  editing = { dirty: false, textarea };
  textarea.addEventListener("input", () => {
    if (editing) editing.dirty = textarea.value !== source;
  });
  syncControls();
  textarea.focus();
}

editEl.addEventListener("click", () => startEditing());

contentEl.addEventListener("click", (event) => {
  const button = (event.target as HTMLElement).closest<HTMLElement>("[data-editor]");
  if (!button || !editing) return;
  if (button.dataset.editor === "cancel") {
    exitEditing();
    hideNotice();
    render();
  } else if (button.dataset.editor === "save") {
    void saveEdits(editing.textarea.value, true);
  }
});

async function saveEdits(text: string, checkVersion: boolean): Promise<void> {
  if (mode.kind === "note" || mode.kind === "gone") {
    const path = mode.kind === "note" ? mode.note.path : mode.path;
    const ifMatch = checkVersion && mode.kind === "note" ? mode.note.etag : undefined;
    setStatus("Saving…");
    const result = await app.callServerTool({
      name: "write_note",
      arguments: { path, content: text, ...(ifMatch ? { if_match: ifMatch } : {}), ...vaultArg() },
    });
    const sc = (result.structuredContent ?? {}) as { code?: string; message?: string };
    if (result.isError) {
      setStatus("");
      if (sc.code === "ETAG_CONFLICT") {
        showNotice(`${path} changed since you started editing.`, [
          { label: "Overwrite with mine", primary: true, run: () => void saveEdits(text, false) },
          { label: "Reload (discard my edits)", run: () => { exitEditing(); void loadNote(path); } },
        ]);
      } else {
        showNotice(`Could not save: ${sc.message ?? "unknown error"}`);
      }
      return;
    }
    exitEditing();
    await loadNote(path);
    setStatus(`Saved ${timeOfDay()}`);
    return;
  }
  if (mode.kind === "file") {
    const file = mode.file;
    setStatus("Saving…");
    let outcome;
    try {
      const raw = await app.request(
        {
          method: "openai/resources/write",
          params: { uri: file.uri, text, ...(checkVersion && file.etag ? { ifMatch: file.etag } : {}) },
        },
        AnyResult,
      );
      outcome = parseResourceWriteResult(raw);
    } catch (err) {
      setStatus("");
      showNotice(`Could not save: ${String(err)}`);
      return;
    }
    setStatus("");
    if (!outcome) {
      showNotice("Could not save: the host returned an unexpected result.");
    } else if (outcome.outcome === "saved") {
      exitEditing();
      mode = { kind: "file", file: { ...file, text, etag: outcome.etag } };
      render();
      setStatus(`Saved ${timeOfDay()}`);
    } else if (outcome.outcome === "conflict") {
      showNotice(`${file.name} changed since you started editing.`, [
        { label: "Overwrite with mine", primary: true, run: () => void saveEdits(text, false) },
        { label: "Reload (discard my edits)", run: () => { exitEditing(); void loadHostFile(file.uri, file.name, false); } },
      ]);
    } else {
      showNotice(`Too large to save here (limit ${outcome.maxBytes} bytes).`);
    }
  }
}

// ---------------------------------------------------------------------------
// Model context (ui/update-model-context) and "Ask" (ui/message).
// ---------------------------------------------------------------------------

/** What was last sent, so an unchanged note is not re-sent; "" when the context is empty. */
let lastContextKey = "";
/** The note the user removed from the chat's context; not re-attached until they open another. */
let dismissedPath: string | null = null;

function openNoteFacts(): OpenNote | null {
  const note = currentNote();
  if (!note) return null;
  return { vault: currentVault, path: note.path, title: noteDisplayName(note), etag: note.etag ?? null };
}

async function publishModelContext(): Promise<void> {
  if (!app.getHostCapabilities()?.updateModelContext) return;
  const facts = settings.shareOpenNote ? openNoteFacts() : null;
  if (facts && dismissedPath !== null && dismissedPath !== facts.path) dismissedPath = null;
  const share = facts && dismissedPath !== facts.path ? facts : null;
  const key = share ? `${share.vault}|${share.path}|${share.etag}` : "";
  if (key === lastContextKey) return;
  lastContextKey = key;
  try {
    await app.updateModelContext(
      (share ? openNoteModelContext(share) : { content: [] }) as Parameters<App["updateModelContext"]>[0],
    );
  } catch {
    lastContextKey = ""; // the host refused (e.g. a content type it lacks); try again on the next change
  }
}

askEl.addEventListener("click", () => {
  const facts = openNoteFacts();
  if (!facts) return;
  void app.sendMessage(askAboutNoteMessage(facts) as Parameters<App["sendMessage"]>[0]).catch((err: unknown) => {
    setStatus(`Could not add to the chat: ${String(err)}`);
  });
});

app.addEventListener("hostcontextchanged", (params) => {
  const changed = params as Record<string, unknown>;
  // The user removed the open-note attachment from the composer: respect it.
  if ("openai/modelContext" in changed && changed["openai/modelContext"] === null && lastContextKey !== "") {
    dismissedPath = currentNote()?.path ?? null;
    lastContextKey = "";
  }
  // A deep link to another page of the viewer (?path=...) navigates in place.
  if ("openai/deepLink" in changed) {
    const path = deepLinkPath(changed["openai/deepLink"]);
    if (path && path !== currentNote()?.path) void loadNote(path);
  }
});

// ---------------------------------------------------------------------------
// Note-body clicks: wikilinks (including note embeds) call read_note through
// the resolved target; standard markdown links are opened through the host;
// attachment chips have no click action (the viewer cannot fetch binaries).
// ---------------------------------------------------------------------------

contentEl.addEventListener("click", (event) => {
  const target = event.target as HTMLElement;

  const wikiButton = target.closest<HTMLElement>(".wikilink");
  if (wikiButton) {
    event.preventDefault();
    const wikiTarget = wikiButton.dataset.target ?? "";
    const heading = wikiButton.dataset.heading ?? "";
    const resolved = resolveWikilinkTarget(wikiTarget, heading, currentNote()?.links ?? []);
    void loadNote(resolved);
    return;
  }

  const mdLink = target.closest<HTMLElement>(".md-link");
  if (mdLink) {
    event.preventDefault();
    const href = mdLink.dataset.href ?? "";
    if (href) void app.openLink({ url: href });
  }
});

// ---------------------------------------------------------------------------
// WebMCP: let an agent driving the expanded app read and steer it.
// ---------------------------------------------------------------------------

interface WebMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<{ content: Array<{ type: "text"; text: string }> }>;
}

function registerWebMcpTools(): void {
  const modelContext = ((document as unknown as { modelContext?: unknown }).modelContext ??
    (navigator as unknown as { modelContext?: unknown }).modelContext) as
    | { registerTool?: (tool: WebMcpTool) => unknown; provideContext?: (ctx: { tools: WebMcpTool[] }) => unknown }
    | undefined;
  if (!modelContext) return;
  const text = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });
  const tools: WebMcpTool[] = [
    {
      name: "get_open_note",
      description: "The note the Vault viewer is showing: vault, path, title, etag and Markdown source.",
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        const note = currentNote();
        if (mode.kind === "file") return text({ file: mode.file.name, etag: mode.file.etag, source: mode.file.text });
        return text(note ? { ...openNoteFacts(), source: note.raw } : { open: null });
      },
    },
    {
      name: "open_note",
      description: "Open a note in the Vault viewer by its vault path, e.g. Projects/Roadmap.md.",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      execute: async (args) => {
        await loadNote(String(args.path ?? ""));
        return text(openNoteFacts() ?? { open: null });
      },
    },
  ];
  try {
    if (typeof modelContext.registerTool === "function") for (const tool of tools) modelContext.registerTool(tool);
    else if (typeof modelContext.provideContext === "function") modelContext.provideContext({ tools });
  } catch {
    // WebMCP is best-effort.
  }
}

// ---------------------------------------------------------------------------
// Bootstrap: figure out what to show first.
//
// The folder tree (left pane) always loads from the vault root, in parallel
// with whatever note the opening tool call asked for — it no longer depends
// on that call's outcome.
//
// Content precedence:
//   1. If the tool call that opened this app carried `file.resourceUri`, read
//      that resource through the host (text representation), subscribe to it,
//      and render it — editable when the host marks it writable.
//   2. If the host context carries an `openai/deepLink` with a `?path=` query
//      parameter, open that note.
//   3. Otherwise use `open_vault_viewer`'s own tool result: a note `path` if
//      one was resolved, else an empty-state placeholder (the tree still
//      gives the user something to click into).
// ---------------------------------------------------------------------------

let pendingToolArgs: OpenVaultViewerArgs | undefined;

function markBootstrapped(): boolean {
  if (bootstrapped) return false;
  bootstrapped = true;
  return true;
}

app.addEventListener("toolinput", (params) => {
  pendingToolArgs = params.arguments as OpenVaultViewerArgs | undefined;
  if (typeof pendingToolArgs?.vault === "string" && pendingToolArgs.vault !== "") currentVault = pendingToolArgs.vault;
});

app.addEventListener("toolresult", (params) => {
  void handleToolResult(params);
});

async function handleToolResult(params: { structuredContent?: unknown; isError?: boolean }): Promise<void> {
  const resolvedVault = (params.structuredContent as { vault?: unknown } | undefined)?.vault;
  if (typeof resolvedVault === "string" && resolvedVault !== "") currentVault = resolvedVault;
  // The tree loads on connect, possibly before the tool input/result named a
  // vault: reload it from the vault this viewer was actually opened on.
  if (treeVault !== undefined && treeVault !== currentVault) {
    tree.reset();
    void loadTreeRoot();
  }

  const file = pendingToolArgs?.file;
  if (file?.resourceUri) {
    if (!markBootstrapped()) return;
    await loadHostFile(file.resourceUri, file.name || file.resourceUri);
    return;
  }

  const structured = params.structuredContent as { path?: string | null; vault?: string } | undefined;
  const path = structured?.path ?? null;
  if (!markBootstrapped()) return;
  if (path) {
    await loadNote(path);
  } else {
    render();
  }
}

/** get_settings' viewer preferences; defaults when the call fails (older server, host without serverTools). */
async function loadSettings(): Promise<void> {
  try {
    const result = await app.callServerTool({ name: "get_settings", arguments: {} });
    if (!result.isError) settings = viewerSettingsFrom((result.structuredContent as { values?: unknown } | undefined)?.values);
  } catch {
    // keep defaults
  }
  syncControls();
  scheduleLiveCheck();
  void publishModelContext();
}

async function bootstrap(): Promise<void> {
  setStatus("Connecting…");
  await app.connect(new PostMessageTransport(window.parent, window.parent));
  setStatus("");

  // Independent of note content: always fetch the root folder tree and the viewer settings.
  void loadTreeRoot();
  void loadSettings();
  registerWebMcpTools();

  const initialDeepLink = deepLinkPath((app.getHostContext() as Record<string, unknown> | undefined)?.["openai/deepLink"]);
  if (initialDeepLink && markBootstrapped()) {
    await loadNote(initialDeepLink);
    return;
  }

  // Fallback for hosts/tests that never deliver a toolinput/toolresult
  // notification: show the empty-state placeholder after a short grace
  // period. This does not mark the viewer bootstrapped, so a tool result
  // that arrives later (slow hosts) still opens the requested note.
  setTimeout(() => {
    if (!bootstrapped) render();
  }, 1500);
}

void bootstrap().catch((err) => {
  setStatus(`Failed to connect: ${String(err)}`);
});
