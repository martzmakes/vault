// The Search view (design/vault/README.md "Gaps the design does not cover"
// → "Search results view"): text/semantic search driven by the shared
// header field (app/web/shell.ts) and its active mode chip.
// `renderSearchView` returns its container synchronously and fills it in
// once the search tool call resolves, so switching modes never shows a
// blank pane while the request is in flight.
import { escapeHtml } from "../../shared/markdown.js";
import type { Citation, SearchResult } from "../../shared/types.js";
import { AuthRequiredError, VaultToolError } from "../../shared/mcp-client.js";
import type { ViewDeps } from "./browse.js";
import { routeToPath } from "../router.js";
import { renderSignInPrompt } from "./signin.js";

export type SearchMode = "text" | "semantic";

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Wraps each whitespace-separated query term in `<mark>`, case-insensitive,
 * over the already-HTML-escaped excerpt — search terms are plain words, so
 * matching post-escape is safe (contrast app/web/views/ask.ts, which has to
 * match citation tokens in the raw text before escaping). */
function highlightExcerptHtml(excerpt: string, query: string): string {
  const escaped = escapeHtml(excerpt);
  const terms = query
    .trim()
    .split(/\s+/)
    .filter((term) => term.length > 0)
    .map(escapeRegExp);
  if (terms.length === 0) return escaped;
  const re = new RegExp(`(${terms.join("|")})`, "gi");
  return escaped.replace(re, "<mark>$1</mark>");
}

function errorCardHtml(title: string, bodyHtml: string): string {
  return `<div class="card view-error"><h2>${title}</h2>${bodyHtml}</div>`;
}

function resultRowHtml(c: Citation, mode: SearchMode, query: string): string {
  const excerptHtml = mode === "text" ? highlightExcerptHtml(c.excerpt, query) : escapeHtml(c.excerpt);
  return `
    <div class="result-row" data-path="${escapeHtml(c.path)}" data-heading="${escapeHtml(c.heading ?? "")}">
      <div class="result-row-head">
        <span class="result-row-path">${escapeHtml(c.path)}</span>
        ${c.heading ? `<span class="result-row-heading">› ${escapeHtml(c.heading)}</span>` : ""}
        <span class="result-row-score">${c.score.toFixed(2)}</span>
      </div>
      <p class="result-row-excerpt">${excerptHtml}</p>
    </div>
  `;
}

function wireResultClicks(deps: ViewDeps, resultsEl: HTMLElement): void {
  resultsEl.addEventListener("click", (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>(".result-row");
    if (!row) return;
    const path = row.dataset.path ?? "";
    const heading = row.dataset.heading || undefined;
    deps.router.navigate(heading ? { view: "note", path, heading } : { view: "note", path });
  });
}

async function loadAndRender(deps: ViewDeps, container: HTMLElement, q: string, mode: SearchMode): Promise<void> {
  const resultsEl = container.querySelector<HTMLElement>('[data-testid="search-results"]')!;
  resultsEl.innerHTML = `<p class="search-status">Searching…</p>`;

  try {
    const result: SearchResult = mode === "semantic" ? await deps.client.semanticSearch(q) : await deps.client.searchText(q);

    if (result.results.length === 0) {
      resultsEl.innerHTML = `<p class="search-empty">No results for “${escapeHtml(q)}”.</p>`;
      return;
    }

    resultsEl.innerHTML = result.results.map((c) => resultRowHtml(c, mode, q)).join("");
    wireResultClicks(deps, resultsEl);
  } catch (err) {
    if (err instanceof AuthRequiredError) {
      const returnTo = routeToPath({ view: "search", q, mode }, deps.router.getVault());
      container.replaceChildren(renderSignInPrompt(deps.session, returnTo));
      return;
    }
    if (err instanceof VaultToolError && err.code === "INDEX_UNAVAILABLE") {
      resultsEl.innerHTML = errorCardHtml(
        "Search isn't ready",
        `<p>The index isn't available yet. Try again in a minute.</p>`,
      );
      return;
    }
    if (err instanceof VaultToolError) {
      resultsEl.innerHTML = errorCardHtml(
        "Search failed",
        `<p class="view-error-code chip">${escapeHtml(err.code)}</p><p>${escapeHtml(err.message)}</p>`,
      );
      return;
    }
    resultsEl.innerHTML = errorCardHtml(
      "Search failed",
      `<p>${escapeHtml(err instanceof Error ? err.message : String(err))}</p>`,
    );
  }
}

export function renderSearchView(deps: ViewDeps, q: string, mode: SearchMode): HTMLElement {
  const container = document.createElement("div");
  container.className = "search-view";
  container.innerHTML = `<div class="search-results" data-testid="search-results"></div>`;
  void loadAndRender(deps, container, q, mode);
  return container;
}
