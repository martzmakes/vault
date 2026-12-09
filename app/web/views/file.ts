// The Attachment file view (attachments,
// docs/specs/2026-10-04-m4-attachments-design.md): breadcrumb, size/modified/content
// type, a preview by content type, Download and Delete. Mirrors browse.ts's
// renderNoteView shape (synchronous skeleton, filled in once the tool calls
// resolve) so navigation never shows a blank pane while the network round
// trip is in flight.
import { baseName, escapeHtml, formatBytes, parentPath } from "../../shared/markdown.js";
import type { AttachmentUrlResult } from "../../shared/types.js";
import { AuthRequiredError, VaultToolError } from "../../shared/mcp-client.js";
import { routeToPath } from "../router.js";
import type { ViewDeps } from "./browse.js";
import { confirmDialog } from "./dialogs.js";
import { renderSignInPrompt } from "./signin.js";

function fileSkeletonHtml(): string {
  return `
    <div class="skeleton-breadcrumb skeleton-block"></div>
    <div class="skeleton-title skeleton-block"></div>
    <div class="skeleton-line skeleton-block" style="width:70%"></div>
  `;
}

function errorCardHtml(title: string, bodyHtml: string): string {
  return `
    <div class="card view-error">
      <h2>${title}</h2>
      ${bodyHtml}
    </div>
  `;
}

function renderToolError(container: HTMLElement, err: VaultToolError): void {
  container.innerHTML = errorCardHtml(
    "Couldn't load this file",
    `<p class="view-error-code chip">${escapeHtml(err.code)}</p><p>${escapeHtml(err.message)}</p>`,
  );
}

/** The preview element by content type prefix, each tagged `data-testid="file-preview"`
 * so the Playwright suite can find whichever one rendered.
 *
 * `contentType` is inferred server-side from the path's extension
 * (`contentTypeFor`, src/jobs/content-types.ts), and `get_attachment_url`
 * pins S3's response to that same type (`response-content-type`, plus
 * `response-content-disposition: attachment` for script-capable types --
 * `downloadResponseOverrides` in src/mcp/attachments.ts). So whatever
 * Content-Type the object was stored with, a ".pdf" URL is always served as
 * application/pdf and can never come back as text/html into this iframe.
 * The iframe is deliberately NOT sandboxed: a sandboxed frame always carries
 * the "sandboxed plugins" flag, and Chrome refuses to load its built-in PDF
 * viewer there (the preview renders as a blocked page). The frame is also
 * cross-origin (the bucket's S3 host), so it never shares the app's origin. */
export function previewHtml(url: string, contentType: string): string {
  if (contentType.startsWith("image/")) {
    return `<img class="file-preview-media" data-testid="file-preview" src="${escapeHtml(url)}" alt="" />`;
  }
  if (contentType === "application/pdf") {
    return `<iframe class="file-preview-media" data-testid="file-preview" title="PDF preview" src="${escapeHtml(url)}"></iframe>`;
  }
  if (contentType.startsWith("audio/")) {
    return `<audio data-testid="file-preview" controls src="${escapeHtml(url)}"></audio>`;
  }
  if (contentType.startsWith("video/")) {
    return `<video class="file-preview-media" data-testid="file-preview" controls src="${escapeHtml(url)}"></video>`;
  }
  return `<p class="file-no-preview" data-testid="file-preview">No preview for this file type</p>`;
}

/** Delete -> confirm -> delete_attachment, then back home with the tree
 * reloaded so the row disappears from it immediately (mirrors browse.ts's
 * handleDelete for notes). */
async function handleDelete(deps: ViewDeps, path: string): Promise<void> {
  const confirmed = await confirmDialog({
    title: "Delete this file?",
    body: "This removes the file from the vault.",
    confirmLabel: "Delete",
    danger: true,
  });
  if (!confirmed) return;
  try {
    await deps.client.deleteAttachment(path);
  } catch (err) {
    deps.status.error(`Delete failed: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  deps.router.navigate({ view: "home" });
  void deps.tree.loadRoot();
}

function renderLoadedFile(
  container: HTMLElement,
  deps: ViewDeps,
  path: string,
  urlResult: AttachmentUrlResult,
  modified: string | null,
): void {
  // Mutable so the Download link's click handler can refresh an expired URL
  // in place (attachments: presigned GETs last 15 minutes) without a
  // second render pass.
  let current = urlResult;

  container.innerHTML = `
    <div class="breadcrumb" data-testid="file-breadcrumb">${escapeHtml(path.split("/").join(" / "))}</div>
    <div class="note-heading-row">
      <h1 data-testid="file-title">${escapeHtml(baseName(path))}</h1>
      <div class="note-toolbar">
        <a class="btn btn-secondary" data-testid="file-download" href="${escapeHtml(current.url)}" target="_blank" rel="noopener">Download</a>
        <button type="button" class="btn btn-danger" data-testid="file-delete">Delete</button>
      </div>
    </div>
    <dl class="account-dl file-meta">
      <dt>Size</dt><dd data-testid="file-size">${escapeHtml(formatBytes(current.size))}</dd>
      <dt>Modified</dt><dd data-testid="file-modified">${modified ? escapeHtml(modified.slice(0, 10)) : "—"}</dd>
      <dt>Type</dt><dd data-testid="file-content-type">${escapeHtml(current.contentType)}</dd>
    </dl>
    <div class="file-preview-wrap">${previewHtml(current.url, current.contentType)}</div>
  `;

  const downloadLink = container.querySelector<HTMLAnchorElement>('[data-testid="file-download"]')!;
  downloadLink.addEventListener("click", (event) => {
    if (Date.parse(current.expiresAt) >= Date.now()) return; // still fresh
    event.preventDefault();
    void (async () => {
      try {
        current = await deps.client.getAttachmentUrl(path);
        downloadLink.href = current.url;
        downloadLink.click();
      } catch (err) {
        deps.status.error(err instanceof Error ? err.message : String(err));
      }
    })();
  });

  container.querySelector<HTMLButtonElement>('[data-testid="file-delete"]')!.addEventListener("click", () => {
    void handleDelete(deps, path);
  });
}

async function loadAndRenderFile(deps: ViewDeps, container: HTMLElement, path: string): Promise<void> {
  // See ViewDeps.renderToken: dropped if a later navigation has already
  // mounted a different view by the time this resolves.
  const token = deps.renderToken.current;
  try {
    const [urlResult, dirResult] = await Promise.all([
      deps.client.getAttachmentUrl(path),
      deps.client.listDirectory(parentPath(path)),
    ]);
    if (deps.renderToken.current !== token) return;
    const meta = dirResult.attachments.find((a) => a.path === path);
    renderLoadedFile(container, deps, path, urlResult, meta?.modified ?? null);
  } catch (err) {
    if (deps.renderToken.current !== token) return;
    if (err instanceof AuthRequiredError) {
      container.replaceChildren(renderSignInPrompt(deps.session, routeToPath({ view: "file", path }, deps.router.getVault())));
      return;
    }
    if (err instanceof VaultToolError) {
      renderToolError(container, err);
      return;
    }
    renderToolError(container, new VaultToolError("UNKNOWN", err instanceof Error ? err.message : String(err)));
  }
}

export function renderFileView(deps: ViewDeps, path: string): HTMLElement {
  const container = document.createElement("article");
  container.className = "file-view";
  container.setAttribute("data-testid", "file-view");
  container.innerHTML = fileSkeletonHtml();
  void loadAndRenderFile(deps, container, path);
  return container;
}
