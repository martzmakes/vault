// The Browse view's right rail (design/vault/README.md "App shell" → Right
// rail): Backlinks, Outgoing, Related. Each of the three `get_*` calls loads
// independently and renders into its own section as soon as it resolves, so
// a slow or failing one never blocks the other two.
import { baseName, escapeHtml } from "../../shared/markdown.js";
import { VaultToolError, type VaultClient } from "../../shared/mcp-client.js";
import type { Router } from "../router.js";

export interface RailDeps {
  client: VaultClient;
  router: Router;
}

function titleFor(path: string): string {
  return baseName(path).replace(/\.md$/i, "");
}

function errorText(err: unknown): string {
  if (err instanceof VaultToolError) {
    return err.code === "INDEX_UNAVAILABLE" ? "Index not ready" : err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

function sectionHtml(testid: string, title: string): string {
  return `
    <section class="rail-section" data-testid="${testid}">
      <div class="rail-section-head">
        <span class="eyebrow">${title}</span>
        <span class="rail-count eyebrow"></span>
      </div>
      <div class="rail-section-body"><div class="rail-row rail-loading">Loading…</div></div>
    </section>
  `;
}

function setSectionBody(section: HTMLElement, html: string, count?: number): void {
  section.querySelector<HTMLElement>(".rail-section-body")!.innerHTML = html;
  if (count !== undefined) section.querySelector<HTMLElement>(".rail-count")!.textContent = String(count);
}

function wireNavButtons(section: HTMLElement, router: Router): void {
  section.querySelectorAll<HTMLButtonElement>("button[data-path]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const path = btn.dataset.path ?? "";
      if (path) router.navigate({ view: "note", path });
    });
  });
}

async function loadBacklinks(deps: RailDeps, section: HTMLElement, path: string): Promise<void> {
  try {
    const result = await deps.client.getBacklinks(path);
    if (result.backlinks.length === 0) {
      const empty = result.index?.status === "pending" ? "Indexing… backlinks appear within about a minute" : "None yet";
      setSectionBody(section, `<div class="rail-row rail-empty">${empty}</div>`, 0);
      return;
    }
    const html = result.backlinks
      .map(
        (p) =>
          `<button type="button" class="rail-card" data-path="${escapeHtml(p)}"><span class="rail-card-title">${escapeHtml(titleFor(p))}</span></button>`,
      )
      .join("");
    setSectionBody(section, html, result.backlinks.length);
    wireNavButtons(section, deps.router);
  } catch (err) {
    setSectionBody(section, `<div class="rail-row rail-error">${escapeHtml(errorText(err))}</div>`);
  }
}

async function loadOutgoing(deps: RailDeps, section: HTMLElement, path: string): Promise<void> {
  try {
    const result = await deps.client.getOutgoingLinks(path);
    const total = result.resolved.length + result.unresolved.length;
    if (total === 0) {
      setSectionBody(section, `<div class="rail-row rail-empty">None yet</div>`, 0);
      return;
    }
    const resolvedHtml = result.resolved
      .map(
        (p) =>
          `<button type="button" class="rail-link" data-path="${escapeHtml(p)}">${escapeHtml(titleFor(p))}</button>`,
      )
      .join("");
    const unresolvedHtml = result.unresolved
      .map(
        (target) =>
          `<span class="rail-link rail-link-unresolved">${escapeHtml(target)} <span class="rail-unresolved-tag">unresolved</span></span>`,
      )
      .join("");
    setSectionBody(section, resolvedHtml + unresolvedHtml, total);
    wireNavButtons(section, deps.router);
  } catch (err) {
    setSectionBody(section, `<div class="rail-row rail-error">${escapeHtml(errorText(err))}</div>`);
  }
}

async function loadRelated(deps: RailDeps, section: HTMLElement, path: string): Promise<void> {
  try {
    const result = await deps.client.getRelatedNotes(path);
    if (result.results.length === 0) {
      setSectionBody(section, `<div class="rail-row rail-empty">None yet</div>`, 0);
      return;
    }
    const html = result.results
      .map(
        (r) =>
          `<button type="button" class="rail-related-row" data-path="${escapeHtml(r.path)}"><span class="rail-related-title">${escapeHtml(titleFor(r.path))}</span><span class="rail-score">${r.score.toFixed(2)}</span></button>`,
      )
      .join("");
    setSectionBody(section, html, result.results.length);
    wireNavButtons(section, deps.router);
  } catch (err) {
    setSectionBody(section, `<div class="rail-row rail-error">${escapeHtml(errorText(err))}</div>`);
  }
}

export function renderRail(deps: RailDeps, path: string): HTMLElement {
  const container = document.createElement("div");
  container.className = "rail";
  container.innerHTML =
    sectionHtml("rail-backlinks", "Backlinks") + sectionHtml("rail-outgoing", "Outgoing") + sectionHtml("rail-related", "Related");

  const backlinks = container.querySelector<HTMLElement>('[data-testid="rail-backlinks"]')!;
  const outgoing = container.querySelector<HTMLElement>('[data-testid="rail-outgoing"]')!;
  const related = container.querySelector<HTMLElement>('[data-testid="rail-related"]')!;

  void loadBacklinks(deps, backlinks, path);
  void loadOutgoing(deps, outgoing, path);
  void loadRelated(deps, related, path);

  return container;
}
