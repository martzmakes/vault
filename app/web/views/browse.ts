// The Browse view's note pane (design/vault/README.md "App shell" → Main).
// `renderNoteView` returns its container synchronously (showing a loading
// skeleton) and fills it in once `read_note` resolves, so navigation never
// shows a blank pane while the network round trip is in flight.
import {
  baseName,
  escapeHtml,
  formatFrontmatterValue,
  noteDisplayName,
  parentPath,
  renderFrontmatterTable,
  renderMarkdownBody,
  resolveWikilinkTarget,
  slugifyHeading,
} from "../../shared/markdown.js";
import type { ReadNoteResult } from "../../shared/types.js";
import { AuthRequiredError, VaultToolError, type VaultClient } from "../../shared/mcp-client.js";
import type { FolderTree } from "../../shared/tree.js";
import type { Session } from "../auth/session.js";
import type { Router } from "../router.js";
import { routeToPath } from "../router.js";
import type { Shell } from "../shell.js";
import type { StatusLine } from "../status.js";
import { confirmDialog, promptDialog } from "./dialogs.js";
import { renderSignInPrompt } from "./signin.js";

export interface ViewDeps {
  client: VaultClient;
  session: Session;
  router: Router;
  tree: FolderTree;
  status: StatusLine;
  /** The mounted Shell (so a view can update the vault switcher
   * after creating a vault itself — the account page's "Import zip… → New
   * vault…" flow — without duplicating Shell's own vault-list state via
   * another list_vaults round trip). */
  shell: Shell;
  /** Bumped by main.ts's `renderRoute` on every navigation. A view that
   * starts an async load captures the value at mount time and compares it
   * once the load resolves: if it no longer matches, a *later* navigation
   * has already mounted a different view, so this response is stale and
   * must not mutate shared state it no longer owns (the tree's active-note
   * highlight here; the editor's leave guard in app/web/views/edit.ts) —
   * otherwise an older, slower `read_note` that resolves after a newer one
   * would clobber whatever the current view already set. */
  renderToken: { current: number };
}

function noteSkeletonHtml(): string {
  return `
    <div class="skeleton-breadcrumb skeleton-block"></div>
    <div class="skeleton-title skeleton-block"></div>
    <div class="skeleton-line skeleton-block"></div>
    <div class="skeleton-line skeleton-block"></div>
    <div class="skeleton-line skeleton-block" style="width:70%"></div>
  `;
}

function errorCardHtml(title: string, bodyHtml: string, actionsHtml = ""): string {
  return `
    <div class="card view-error">
      <h2>${title}</h2>
      ${bodyHtml}
      ${actionsHtml}
    </div>
  `;
}


function renderNotFound(container: HTMLElement, deps: ViewDeps, path: string): void {
  const folder = parentPath(path);
  const name = baseName(path);
  container.innerHTML = errorCardHtml(
    "Note not found",
    `<p class="view-error-path">${escapeHtml(path)}</p>`,
    `<button type="button" class="btn btn-primary" data-testid="create-note-button">Create this note</button>`,
  );
  container.querySelector<HTMLButtonElement>('[data-testid="create-note-button"]')?.addEventListener("click", () => {
    deps.router.navigate({ view: "new", folder }, { query: { name } });
  });
}

function renderToolError(container: HTMLElement, err: VaultToolError): void {
  container.innerHTML = errorCardHtml(
    "Couldn't load this note",
    `<p class="view-error-code chip">${escapeHtml(err.code)}</p><p>${escapeHtml(err.message)}</p>`,
  );
}

function tagChipsHtml(frontmatter: Record<string, unknown> | null | undefined): string {
  const tags = frontmatter?.tags;
  const list = Array.isArray(tags) ? tags : typeof tags === "string" ? [tags] : [];
  return list.map((tag) => `<span class="chip chip-accent">#${escapeHtml(String(tag))}</span>`).join("");
}

function frontmatterChipsHtml(frontmatter: Record<string, unknown> | null | undefined): string {
  if (!frontmatter) return "";
  return Object.entries(frontmatter)
    .filter(([key]) => key !== "title" && key !== "tags")
    .map(([key, value]) => `<span class="chip">${escapeHtml(key)}: ${escapeHtml(formatFrontmatterValue(value))}</span>`)
    .join("");
}

function wireNoteBodyLinks(container: HTMLElement, deps: ViewDeps, note: ReadNoteResult): void {
  container.addEventListener("click", (event) => {
    const el = event.target as HTMLElement;

    const wikilink = el.closest<HTMLElement>(".wikilink");
    if (wikilink) {
      event.preventDefault();
      const wikiTarget = wikilink.dataset.target ?? "";
      const heading = wikilink.dataset.heading ?? "";
      // `[[#Heading]]` is a link within this note (the server's link parser
      // skips it, so it never appears in `note.links`); without this it
      // resolved to a note literally named ".md".
      const resolved = wikiTarget === "" ? note.path : resolveWikilinkTarget(wikiTarget, heading, note.links);
      deps.router.navigate(heading ? { view: "note", path: resolved, heading } : { view: "note", path: resolved });
      return;
    }

    const attachmentLink = el.closest<HTMLElement>(".attachment-link");
    if (attachmentLink) {
      event.preventDefault();
      const target = attachmentLink.dataset.attachment ?? "";
      void (async () => {
        try {
          const result = await deps.client.getAttachmentUrl(target, note.path);
          deps.router.navigate({ view: "file", path: result.path });
        } catch (err) {
          deps.status.error(err instanceof VaultToolError ? err.message : err instanceof Error ? err.message : String(err));
        }
      })();
      return;
    }

    const mdLink = el.closest<HTMLElement>(".md-link");
    if (mdLink) {
      event.preventDefault();
      const href = mdLink.dataset.href ?? "";
      if (href && isOpenableUrl(href)) window.open(href, "_blank", "noopener");
    }
  });
}

/** Resolves every `![[image]]` embed's presigned URL after
 * the note body is in the DOM — `renderMarkdownBody` leaves `src` empty
 * (app/shared/markdown.ts), since resolving it needs a tool call the pure
 * renderer can't make. A failure just leaves that one image broken; it
 * never blocks the rest of the note.
 *
 * Resolved once per distinct `data-attachment` target, not once per `<img>`:
 * the same image embedded twice in one note (`![[map.png]]` appearing
 * twice, or once directly and once through an alias) would otherwise fire
 * one `get_attachment_url` call per occurrence, and that tool counts
 * egress by the object's size on every success — so N embeds of the same
 * file would charge the tenant's egress budget N times for one piece of
 * content, as well as costing N round trips instead of one. */
async function resolveEmbeddedImages(container: HTMLElement, deps: ViewDeps, note: ReadNoteResult): Promise<void> {
  const images = Array.from(container.querySelectorAll<HTMLImageElement>("img.embed-image[data-attachment]"));
  const byTarget = new Map<string, HTMLImageElement[]>();
  for (const img of images) {
    const target = img.dataset.attachment ?? "";
    const group = byTarget.get(target);
    if (group) group.push(img);
    else byTarget.set(target, [img]);
  }
  await Promise.all(
    Array.from(byTarget.entries()).map(async ([target, els]) => {
      try {
        const result = await deps.client.getAttachmentUrl(target, note.path);
        for (const img of els) img.src = result.url;
      } catch {
        // Leave the image(s) without a src rather than surfacing an error
        // for every broken embed in a note.
      }
    }),
  );
}

/** Only `http(s):`/`mailto:` targets are opened. A note's rendered Markdown
 * link href is attacker-controllable (vault content isn't trusted input), and
 * `window.open("javascript:...")` executes script in the new window's
 * context, so an unguarded open would be an XSS vector a malicious or
 * compromised note could trigger on click. */
function isOpenableUrl(href: string): boolean {
  try {
    const url = new URL(href, location.origin);
    return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:";
  } catch {
    return false;
  }
}

function scrollToHeading(container: HTMLElement, heading: string): void {
  const id = slugifyHeading(heading);
  const target = container.querySelector<HTMLElement>(`.note-body #${CSS.escape(id)}`);
  if (!target) return;
  target.classList.add("heading-target");
  target.scrollIntoView({ block: "start" });
}

/** Rename → prompt for the new path → `move_note`; a destination that
 * already exists re-opens the prompt with the same input and an inline
 * error, rather than losing what the user typed. */
async function handleRename(deps: ViewDeps, note: ReadNoteResult): Promise<void> {
  let initial = note.path;
  let error: string | undefined;
  for (;;) {
    const to = await promptDialog({ title: "Rename note", label: "New path", initial, confirmLabel: "Rename", error });
    if (to === null || to === note.path) return;
    try {
      const result = await deps.client.moveNote(note.path, to);
      deps.status.indexing(result.index, "Moved");
      deps.router.navigate({ view: "note", path: result.to });
      // Refresh whichever folder listing(s) the tree has cached so the old
      // name/path disappears and the new one appears without waiting for
      // the user to manually collapse/re-expand the folder (the same thing
      // handleDelete's tree.refresh(parentPath(...)) already does below).
      void deps.tree.refresh(parentPath(note.path));
      if (parentPath(result.to) !== parentPath(note.path)) {
        void deps.tree.refresh(parentPath(result.to));
      }
      return;
    } catch (err) {
      initial = to;
      if (err instanceof VaultToolError && err.code === "DESTINATION_EXISTS") {
        error = "A note already exists at this path";
        continue;
      }
      error = err instanceof VaultToolError ? err.message : err instanceof Error ? err.message : String(err);
    }
  }
}

/** Delete → confirm (the bucket is versioned, so this is recoverable) →
 * `delete_note`, then back home with the parent folder's tree listing
 * refreshed so the deleted note disappears from it immediately. */
async function handleDelete(deps: ViewDeps, note: ReadNoteResult): Promise<void> {
  const confirmed = await confirmDialog({
    title: "Delete this note?",
    body: "The bucket is versioned, so this is recoverable from S3.",
    confirmLabel: "Delete",
    danger: true,
  });
  if (!confirmed) return;
  let result: Awaited<ReturnType<VaultClient["deleteNote"]>>;
  try {
    result = await deps.client.deleteNote(note.path);
  } catch (err) {
    // Without this a failed delete (expired session, network) did nothing visible at all.
    deps.status.error(`Delete failed: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  deps.status.indexing(result.index, "Deleted");
  deps.router.navigate({ view: "home" });
  void deps.tree.refresh(parentPath(note.path));
}

function renderLoadedNote(container: HTMLElement, deps: ViewDeps, note: ReadNoteResult, heading?: string): void {
  const frontmatterTable = renderFrontmatterTable(note.frontmatter);
  container.innerHTML = `
    <div class="breadcrumb" data-testid="note-breadcrumb">${escapeHtml(note.path.split("/").join(" / "))}</div>
    <div class="note-heading-row">
      <h1 data-testid="note-title">${escapeHtml(noteDisplayName(note))}</h1>
      <div class="note-toolbar">
        <button type="button" class="btn btn-secondary" data-testid="edit-button">Edit</button>
        <button type="button" class="btn btn-secondary" data-testid="rename-button">Rename</button>
        <button type="button" class="btn btn-danger" data-testid="delete-button">Delete</button>
      </div>
    </div>
    <div class="chip-row">${tagChipsHtml(note.frontmatter)}${frontmatterChipsHtml(note.frontmatter)}</div>
    ${frontmatterTable ? `<details class="frontmatter-details"><summary>Frontmatter</summary>${frontmatterTable}</details>` : ""}
    <div class="note-body" data-testid="note-body">${renderMarkdownBody(note.content)}</div>
  `;

  container.querySelector<HTMLButtonElement>('[data-testid="edit-button"]')?.addEventListener("click", () => {
    deps.router.navigate({ view: "edit", path: note.path });
  });
  container.querySelector<HTMLButtonElement>('[data-testid="rename-button"]')?.addEventListener("click", () => {
    void handleRename(deps, note);
  });
  container.querySelector<HTMLButtonElement>('[data-testid="delete-button"]')?.addEventListener("click", () => {
    void handleDelete(deps, note);
  });

  wireNoteBodyLinks(container, deps, note);
  void resolveEmbeddedImages(container, deps, note);
  deps.tree.setActive(note.path);
  // `setActive` alone only highlights the note's row if its folder already
  // happens to be expanded. Most ways of landing on a note (a direct URL, a
  // wikilink, a search result, a deep link) don't expand anything first,
  // so without this the sidebar never reveals where the open note actually
  // lives — `FolderTree.expandTo` existed but nothing called it.
  void deps.tree.expandTo(note.path);

  if (heading) scrollToHeading(container, heading);
}

async function loadAndRender(deps: ViewDeps, container: HTMLElement, path: string, heading?: string): Promise<void> {
  // Captured synchronously, before the first `await` below, so it reflects
  // whichever navigation was current when this view was mounted. See
  // ViewDeps.renderToken.
  const token = deps.renderToken.current;
  try {
    const note = await deps.client.readNote(path);
    if (deps.renderToken.current !== token) return; // superseded by a later navigation
    renderLoadedNote(container, deps, note, heading);
  } catch (err) {
    if (deps.renderToken.current !== token) return;
    if (err instanceof AuthRequiredError) {
      const returnTo = routeToPath(heading ? { view: "note", path, heading } : { view: "note", path }, deps.router.getVault());
      container.replaceChildren(renderSignInPrompt(deps.session, returnTo));
      return;
    }
    if (err instanceof VaultToolError && err.code === "NOT_FOUND") {
      renderNotFound(container, deps, path);
      return;
    }
    if (err instanceof VaultToolError) {
      renderToolError(container, err);
      return;
    }
    renderToolError(container, new VaultToolError("UNKNOWN", err instanceof Error ? err.message : String(err)));
  }
}

export function renderNoteView(deps: ViewDeps, path: string, heading?: string): HTMLElement {
  const container = document.createElement("article");
  container.className = "note-view";
  container.innerHTML = noteSkeletonHtml();
  void loadAndRender(deps, container, path, heading);
  return container;
}
