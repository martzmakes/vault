// Tags (all tags, grouped by first segment) and tag-notes (notes carrying one
// tag, newest first, "Load more" paging) views. Same shape as search.ts:
// synchronous container, async fill, shared error handling.
import { escapeHtml } from "../../shared/markdown.js";
import { AuthRequiredError, VaultToolError } from "../../shared/mcp-client.js";
import type { ListNotesResult } from "../../shared/types.js";
import { routeToPath } from "../router.js";
import type { ViewDeps } from "./browse.js";
import { renderSignInPrompt } from "./signin.js";

export function groupTags(
  tags: Array<{ tag: string; count: number }>,
): Array<{ group: string; tags: Array<{ tag: string; count: number }> }> {
  const groups = new Map<string, Array<{ tag: string; count: number }>>();
  for (const t of tags) {
    const group = t.tag.split("/")[0] ?? t.tag;
    const list = groups.get(group) ?? [];
    list.push(t);
    groups.set(group, list);
  }
  return [...groups.entries()]
    .map(([group, list]) => ({ group, tags: list, total: list.reduce((n, t) => n + t.count, 0) }))
    .sort((a, b) => b.total - a.total || a.group.localeCompare(b.group))
    .map(({ group, tags }) => ({ group, tags }));
}

export function formatDate(iso: string): string {
  return iso.startsWith("1970-01-01") ? "unknown" : iso.slice(0, 10);
}

function errorCardHtml(title: string, bodyHtml: string): string {
  return `<div class="card view-error"><h2>${title}</h2>${bodyHtml}</div>`;
}

function renderError(deps: ViewDeps, container: HTMLElement, err: unknown, returnTo: string): void {
  if (err instanceof AuthRequiredError) {
    container.replaceChildren(renderSignInPrompt(deps.session, returnTo));
    return;
  }
  if (err instanceof VaultToolError && err.code === "INDEX_UNAVAILABLE") {
    container.innerHTML = errorCardHtml("Not ready yet", "<p>The index isn't available yet. Try again in a minute.</p>");
    return;
  }
  const message = err instanceof Error ? err.message : String(err);
  const code = err instanceof VaultToolError ? `<p class="view-error-code chip">${escapeHtml(err.code)}</p>` : "";
  container.innerHTML = errorCardHtml("Couldn't load", `${code}<p>${escapeHtml(message)}</p>`);
}

export function renderTagsView(deps: ViewDeps): HTMLElement {
  const container = document.createElement("div");
  container.className = "tags-view";
  container.innerHTML = `<h1 class="view-title">Tags</h1><p class="search-status">Loading…</p>`;
  void (async () => {
    try {
      const result = await deps.client.listTags();
      if (result.tags.length === 0) {
        container.innerHTML = `<h1 class="view-title">Tags</h1><p class="search-empty" data-testid="tags-empty">No tags yet. Add <code>tags:</code> to a note's frontmatter or write <code>#tag</code> inline.</p>`;
        return;
      }
      const groups = groupTags(result.tags);
      container.innerHTML =
        `<h1 class="view-title">Tags <span class="rail-count">${result.tags.length}</span></h1>` +
        groups
          .map(
            (g) => `
          <section class="card tag-group" data-testid="tag-group">
            <h2 class="tag-group-title">${escapeHtml(g.group)}</h2>
            <div class="chip-row">${g.tags
              .map(
                (t) =>
                  `<button type="button" class="chip tag-chip" data-testid="tag-chip" data-tag="${escapeHtml(t.tag)}">${escapeHtml(t.tag)} <span class="tag-count">${t.count}</span></button>`,
              )
              .join("")}</div>
          </section>`,
          )
          .join("");
      container.addEventListener("click", (event) => {
        const chip = (event.target as HTMLElement).closest<HTMLElement>(".tag-chip");
        if (!chip) return;
        deps.router.navigate({ view: "tag", tag: chip.dataset.tag ?? "" });
      });
    } catch (err) {
      renderError(deps, container, err, routeToPath({ view: "tags" }, deps.router.getVault()));
    }
  })();
  return container;
}

function noteRowHtml(n: ListNotesResult["notes"][number]): string {
  const tasks = n.openTasks > 0 ? `<span class="chip">${n.openTasks} open task${n.openTasks === 1 ? "" : "s"}</span>` : "";
  return `
    <div class="result-row tag-note-row" data-testid="tag-note-row" data-path="${escapeHtml(n.path)}">
      <div class="result-row-head">
        <span class="result-row-path">${escapeHtml(n.title)}</span>
        <span class="result-row-heading">${escapeHtml(n.path)}</span>
        <span class="result-row-score">${formatDate(n.modified)}</span>
      </div>
      ${tasks}
    </div>`;
}

export function renderTagNotesView(deps: ViewDeps, tag: string): HTMLElement {
  const container = document.createElement("div");
  container.className = "tag-notes-view";
  container.innerHTML = `<h1 class="view-title">#${escapeHtml(tag)}</h1><div class="search-results" data-testid="tag-notes"></div>`;
  const list = container.querySelector<HTMLElement>('[data-testid="tag-notes"]')!;
  let cursor: string | null = null;

  const loadPage = async (): Promise<void> => {
    try {
      const result = await deps.client.listNotes({ tag, sort: "modified", limit: 50, ...(cursor ? { cursor } : {}) });
      container.querySelector(".view-title")!.innerHTML = `#${escapeHtml(tag)} <span class="rail-count">${result.total}</span>`;
      container.querySelector(".load-more")?.remove();
      list.insertAdjacentHTML("beforeend", result.notes.map(noteRowHtml).join(""));
      cursor = result.nextCursor;
      if (result.notes.length === 0 && list.childElementCount === 0) {
        list.innerHTML = `<p class="search-empty">No notes carry #${escapeHtml(tag)}.</p>`;
      }
      if (cursor) {
        container.insertAdjacentHTML(
          "beforeend",
          `<button type="button" class="btn btn-secondary load-more" data-testid="load-more">Load more</button>`,
        );
        container.querySelector<HTMLButtonElement>(".load-more")!.addEventListener("click", () => void loadPage());
      }
    } catch (err) {
      renderError(deps, container, err, routeToPath({ view: "tag", tag }, deps.router.getVault()));
    }
  };

  list.addEventListener("click", (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>(".tag-note-row");
    if (row) deps.router.navigate({ view: "note", path: row.dataset.path ?? "" });
  });
  void loadPage();
  return container;
}
