// The editor view (design/vault/README.md doesn't cover this screen — see
// docs/web-app.md): a plain `<textarea>` over the note's full raw content
// (frontmatter included), with save/cancel, etag-conflict handling, and the
// "new note already exists" guard for the `new` route. `renderEditView`
// returns its container synchronously (loading skeleton) and fills it in
// once the note (or, for a brand-new note, nothing) has loaded.
import { escapeHtml, parentPath } from "../../shared/markdown.js";
import { AuthRequiredError, VaultToolError } from "../../shared/mcp-client.js";
import type { ViewDeps } from "./browse.js";
import { routeToPath } from "../router.js";
import { renderSignInPrompt } from "./signin.js";
import { confirmDialog, conflictDialog } from "./dialogs.js";

function editSkeletonHtml(): string {
  return `
    <div class="skeleton-breadcrumb skeleton-block"></div>
    <div class="skeleton-block editor-skeleton"></div>
  `;
}

function errorCardHtml(title: string, bodyHtml: string): string {
  return `<div class="card view-error"><h2>${title}</h2>${bodyHtml}</div>`;
}

async function refreshAncestors(deps: ViewDeps, path: string): Promise<void> {
  const folders = [""];
  for (const segment of parentPath(path).split("/").filter((s) => s.length > 0)) {
    folders.push(folders.length === 1 ? segment : `${folders[folders.length - 1]}/${segment}`);
  }
  try {
    for (const folder of folders) await deps.tree.refresh(folder);
  } catch {
    // Best effort: the note is saved; the tree catches up on the next expand.
  }
}

function autoResize(textarea: HTMLTextAreaElement): void {
  textarea.style.height = "auto";
  textarea.style.height = `${textarea.scrollHeight}px`;
}

interface EditorState {
  etag: string | undefined;
  initialValue: string;
}

function editorHtml(breadcrumb: string): string {
  return `
    <div class="breadcrumb" data-testid="note-breadcrumb">${escapeHtml(breadcrumb)}</div>
    <p class="edit-error" data-testid="edit-error" hidden></p>
    <textarea class="input editor-textarea" data-testid="editor" spellcheck="false" autocomplete="off"></textarea>
    <div class="edit-actions">
      <button type="button" class="btn btn-primary" data-testid="save-button">Save</button>
      <button type="button" class="btn btn-ghost" data-testid="cancel-button">Cancel</button>
    </div>
  `;
}

function showEditError(container: HTMLElement, message: string): void {
  const el = container.querySelector<HTMLElement>('[data-testid="edit-error"]')!;
  el.textContent = message;
  el.hidden = false;
}

function clearEditError(container: HTMLElement): void {
  const el = container.querySelector<HTMLElement>('[data-testid="edit-error"]')!;
  el.hidden = true;
}

function wireEditor(deps: ViewDeps, container: HTMLElement, path: string, isNew: boolean, state: EditorState): void {
  const textarea = container.querySelector<HTMLTextAreaElement>('[data-testid="editor"]')!;
  const saveButton = container.querySelector<HTMLButtonElement>('[data-testid="save-button"]')!;
  const cancelButton = container.querySelector<HTMLButtonElement>('[data-testid="cancel-button"]')!;

  textarea.value = state.initialValue;
  requestAnimationFrame(() => autoResize(textarea));
  textarea.addEventListener("input", () => autoResize(textarea));

  // Cmd/Ctrl-S saves via the same code path as the Save button. Scoped to
  // the textarea itself (not `document`) so it needs no teardown: the
  // listener goes away with the element when the view is replaced, and it
  // only fires while focus is actually in the editor.
  textarea.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      saveButton.click();
    }
  });

  const isDirty = (): boolean => textarea.value !== state.initialValue;
  const leaveRoute = isNew ? { view: "home" as const } : { view: "note" as const, path };

  deps.router.setLeaveGuard(async () => {
    if (!isDirty()) return true;
    return confirmDialog({
      title: "Discard changes?",
      body: "Your edits haven't been saved.",
      confirmLabel: "Discard",
      danger: true,
    });
  });

  cancelButton.addEventListener("click", () => {
    void (async () => {
      if (isDirty()) {
        const discard = await confirmDialog({
          title: "Discard changes?",
          body: "Your edits haven't been saved.",
          confirmLabel: "Discard",
          danger: true,
        });
        if (!discard) return;
      }
      deps.router.setLeaveGuard(null);
      deps.router.navigate(leaveRoute);
    })();
  });

  saveButton.addEventListener("click", () => {
    void (async () => {
      clearEditError(container);
      const content = textarea.value;

      if (isNew) {
        try {
          await deps.client.readNote(path);
          showEditError(container, "A note already exists at this path");
          return;
        } catch (err) {
          if (!(err instanceof VaultToolError) || err.code !== "NOT_FOUND") {
            showEditError(container, err instanceof Error ? err.message : String(err));
            return;
          }
        }
      }

      try {
        const result = await deps.client.writeNote(path, content, state.etag);
        deps.status.indexing(result.index, "Saved");
        deps.router.setLeaveGuard(null);
        state.initialValue = content;
        deps.router.navigate({ view: "note", path });
        // A new note (possibly in a new folder) must show up in the tree:
        // re-list every ancestor folder, root included, the same way
        // rename/delete refresh the folders they touch.
        if (isNew) void refreshAncestors(deps, path);
      } catch (err) {
        if (err instanceof AuthRequiredError) {
          deps.router.setLeaveGuard(null);
          const returnTo = routeToPath({ view: "edit", path }, deps.router.getVault());
          container.replaceChildren(renderSignInPrompt(deps.session, returnTo));
          return;
        }
        if (err instanceof VaultToolError && err.code === "ETAG_CONFLICT") {
          const newEtag = typeof err.details.currentEtag === "string" ? err.details.currentEtag : "";
          const choice = await conflictDialog({ path, yourEtag: state.etag ?? "", currentEtag: newEtag });
          if (choice === "reload") {
            const fresh = await deps.client.readNote(path);
            const freshValue = fresh.raw;
            state.etag = fresh.etag;
            state.initialValue = freshValue;
            textarea.value = freshValue;
            autoResize(textarea);
          } else {
            state.etag = newEtag;
          }
          return;
        }
        showEditError(container, err instanceof VaultToolError ? err.message : err instanceof Error ? err.message : String(err));
      }
    })();
  });
}

async function mountEdit(deps: ViewDeps, container: HTMLElement, path: string): Promise<void> {
  // Captured synchronously, before the first `await` below (see
  // ViewDeps.renderToken in app/web/views/browse.ts): if a later navigation
  // has already mounted a different view by the time `readNote` resolves,
  // this call must not call `wireEditor` — that would set the router's leave
  // guard from this stale, never-touched editor (always "not dirty"),
  // silently clobbering the guard the currently-mounted editor already set
  // for its own real unsaved changes, and letting a back/forward navigation
  // through without the "Discard changes?" prompt it should show.
  const token = deps.renderToken.current;
  try {
    const note = await deps.client.readNote(path);
    if (deps.renderToken.current !== token) return;
    const breadcrumb = note.path.split("/").join(" / ");
    container.innerHTML = editorHtml(breadcrumb);
    wireEditor(deps, container, path, false, { etag: note.etag, initialValue: note.raw });
  } catch (err) {
    if (deps.renderToken.current !== token) return;
    if (err instanceof AuthRequiredError) {
      const returnTo = routeToPath({ view: "edit", path }, deps.router.getVault());
      container.replaceChildren(renderSignInPrompt(deps.session, returnTo));
      return;
    }
    const message = err instanceof VaultToolError ? err.message : err instanceof Error ? err.message : String(err);
    container.innerHTML = errorCardHtml("Couldn't load this note", `<p>${escapeHtml(message)}</p>`);
  }
}

function mountNew(deps: ViewDeps, container: HTMLElement, path: string, name: string): void {
  const breadcrumb = path.split("/").join(" / ");
  container.innerHTML = editorHtml(breadcrumb);
  wireEditor(deps, container, path, true, { etag: undefined, initialValue: `# ${name}\n` });
}

export function renderEditView(deps: ViewDeps, path: string, opts: { isNew?: boolean } = {}): HTMLElement {
  const container = document.createElement("div");
  container.className = "edit-view";
  container.innerHTML = editSkeletonHtml();

  if (opts.isNew) {
    const base = path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/i, "");
    mountNew(deps, container, path, base.length > 0 ? base : "Untitled");
  } else {
    void mountEdit(deps, container, path);
  }

  return container;
}
