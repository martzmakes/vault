// Folder tree widget for the vault viewer (and, eventually, the web app).
// This module may use the DOM, but only from inside FolderTree's instance
// methods — never at module load time — so it stays safe to import into a
// bundle that is also built for Node (the Lambda side imports app/shared for
// its types and markdown rendering, not for this class, but the module-load
// rule is shared across app/shared/*).
import { escapeHtml, baseName } from "./markdown.js";
import type { ListDirectoryResult } from "./types.js";

export interface FolderTreeOptions {
  container: HTMLElement;
  list: (path: string) => Promise<ListDirectoryResult>;
  onOpenNote: (path: string) => void;
  onOpenFolder?: (path: string) => void;
  /** Called when an attachment row is clicked (attachments). Optional so
   * the vault viewer MCP App (which has no file route) can keep using
   * FolderTree unchanged. */
  onOpenAttachment?: (path: string) => void;
}

/**
 * Renders a flat, indented list of folder/note rows into `container` (App
 * Shell left-rail recipe: `.tree-row` rows whose indent comes from a
 * `--depth` custom property, not nested `<ul>`s). Folders are expandable —
 * `list(path)` is only called the first time a folder is opened, then
 * cached — and the currently open note can be highlighted via `setActive`.
 */
export class FolderTree {
  private readonly container: HTMLElement;
  private readonly list: (path: string) => Promise<ListDirectoryResult>;
  private readonly onOpenNote: (path: string) => void;
  private readonly onOpenFolder?: (path: string) => void;
  private readonly onOpenAttachment?: (path: string) => void;

  private readonly cache = new Map<string, ListDirectoryResult>();
  private readonly expanded = new Set<string>();
  private activePath: string | null = null;
  private rootLoaded = false;
  /** Bumped by `reset()`: a listing that was requested before a reset (for
   * the previous vault) is dropped instead of cached when it resolves. */
  private generation = 0;

  constructor(opts: FolderTreeOptions) {
    this.container = opts.container;
    this.list = opts.list;
    this.onOpenNote = opts.onOpenNote;
    this.onOpenFolder = opts.onOpenFolder;
    this.onOpenAttachment = opts.onOpenAttachment;
    this.container.addEventListener("click", this.handleClick);
  }

  private handleClick = (event: Event): void => {
    const target = event.target as HTMLElement | null;
    const button = target?.closest<HTMLButtonElement>("button[data-path]");
    if (!button) return;
    const path = button.dataset.path ?? "";
    if (button.classList.contains("note")) {
      this.onOpenNote(path);
    } else if (button.classList.contains("folder")) {
      void this.toggleFolder(path);
    } else if (button.classList.contains("attachment")) {
      this.onOpenAttachment?.(path);
    }
  };

  /** Forgets every cached listing, expanded folder and the active note --
   * for when `list` starts answering for a different vault, whose folders
   * may share names (and so cache keys) with the previous one's. */
  reset(): void {
    this.generation++;
    this.cache.clear();
    this.expanded.clear();
    this.activePath = null;
    this.rootLoaded = false;
    this.container.innerHTML = "";
  }

  async loadRoot(): Promise<void> {
    const gen = this.generation;
    const result = await this.list("");
    if (gen !== this.generation) return;
    this.cache.set("", result);
    this.rootLoaded = true;
    this.render();
  }

  async toggleFolder(path: string): Promise<void> {
    if (this.expanded.has(path)) {
      this.expanded.delete(path);
      this.render();
      return;
    }

    this.expanded.add(path);
    if (!this.cache.has(path)) {
      const gen = this.generation;
      try {
        const result = await this.list(path);
        if (gen !== this.generation) return;
        this.cache.set(path, result);
      } catch {
        // Leave the folder collapsed rather than surfacing a broken expand
        // state; callers that want a status message should wrap their own
        // `list` function and report failures there.
        this.expanded.delete(path);
        return;
      }
    }
    this.onOpenFolder?.(path);
    this.render();
  }

  /** Expands every ancestor folder of `notePath`, fetching any that aren't cached yet. */
  async expandTo(notePath: string): Promise<void> {
    const segments = notePath.split("/").filter((s) => s.length > 0);
    segments.pop(); // drop the note's own filename
    let current = "";
    const gen = this.generation;
    for (const segment of segments) {
      current = current.length > 0 ? `${current}/${segment}` : segment;
      this.expanded.add(current);
      if (!this.cache.has(current)) {
        const result = await this.list(current);
        if (gen !== this.generation) return;
        this.cache.set(current, result);
      }
    }
    this.render();
  }

  setActive(notePath: string | null): void {
    this.activePath = notePath;
    this.render();
  }

  /** Re-fetches one folder's listing (e.g. after a write/move/delete elsewhere) and re-renders. */
  async refresh(folder: string): Promise<void> {
    const gen = this.generation;
    const result = await this.list(folder);
    if (gen !== this.generation) return;
    this.cache.set(folder, result);
    this.render();
  }

  private render(): void {
    if (!this.rootLoaded) return;
    const root = this.cache.get("");
    if (root && root.folders.length === 0 && root.notes.length === 0 && root.attachments.length === 0) {
      this.container.innerHTML = `<div class="tree-row empty">No notes yet</div>`;
      return;
    }
    this.container.innerHTML = this.renderLevel("", 0);
  }

  private renderLevel(path: string, depth: number): string {
    const entry = this.cache.get(path);
    if (!entry) return "";

    const rows: string[] = [];

    for (const folder of entry.folders) {
      const expanded = this.expanded.has(folder);
      const caret = expanded ? "▾" : "▸";
      rows.push(
        `<button type="button" class="tree-row folder" data-path="${escapeHtml(folder)}" aria-expanded="${expanded}" style="--depth:${depth}"><span class="tree-caret">${caret}</span><span class="tree-label">${escapeHtml(baseName(folder))}</span></button>`,
      );
      if (expanded) {
        const children = this.cache.get(folder);
        if (children && children.folders.length === 0 && children.notes.length === 0 && children.attachments.length === 0) {
          rows.push(`<div class="tree-row empty" style="--depth:${depth + 1}">Empty folder</div>`);
        } else if (children) {
          rows.push(this.renderLevel(folder, depth + 1));
        }
      }
    }

    for (const note of entry.notes) {
      const active = this.activePath === note.path;
      rows.push(
        `<button type="button" class="tree-row note${active ? " active" : ""}" data-path="${escapeHtml(note.path)}" aria-current="${active}" style="--depth:${depth}"><span class="tree-label">${escapeHtml(baseName(note.path))}</span></button>`,
      );
    }

    for (const attachment of entry.attachments) {
      rows.push(
        `<button type="button" class="tree-row attachment" data-path="${escapeHtml(attachment.path)}" style="--depth:${depth}"><span class="tree-label">\u{1F4CE} ${escapeHtml(baseName(attachment.path))}</span></button>`,
      );
    }

    return rows.join("");
  }
}
