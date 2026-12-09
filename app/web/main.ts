// Boot entry point for /app/*, bundled by scripts/build-web.ts. Figures out
// whether to show the callback screen, the sign-in prompt, or the signed-in
// App Shell, then mounts it and drives further navigation through `Router`.
import "./app.css";
import "../shared/styles.css";
import "../shared/vault-tokens.css";

import { applyTheme, resolveInitialTheme } from "../shared/theme.js";
import { parentPath } from "../shared/markdown.js";
import { createFetchCallTool, VaultClient, VaultToolError } from "../shared/mcp-client.js";
import { Session } from "./auth/session.js";
import { attachmentUploadPath, uploadWithProgress } from "./jobs.js";
import { mountShell, type Shell } from "./shell.js";
import { parseRoute, Router, routeToPath, type Route } from "./router.js";
import { renderSignInPrompt } from "./views/signin.js";
import { renderCallbackView } from "./views/callback.js";
import { renderAccountView } from "./views/account.js";
import { renderNoteView, type ViewDeps } from "./views/browse.js";
import { renderEditView } from "./views/edit.js";
import { renderFileView } from "./views/file.js";
import { renderRail } from "./views/rail.js";
import { renderSearchView } from "./views/search.js";
import { renderTagNotesView, renderTagsView } from "./views/tags.js";
import { renderTasksView } from "./views/tasks.js";
import { promptDialog } from "./views/dialogs.js";

function safeLocalStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function prefersLight(): boolean {
  try {
    return window.matchMedia("(prefers-color-scheme: light)").matches;
  } catch {
    return false;
  }
}

function renderComingSoon(title: string): HTMLElement {
  const el = document.createElement("div");
  el.className = "card view-placeholder";
  el.innerHTML = `<h2>${title}</h2><p>Pick a note from the folder tree, or search above.</p>`;
  return el;
}

let shell: Shell | null = null;
let viewDeps: ViewDeps | null = null;

// Bumped on every navigation (see ViewDeps.renderToken, app/web/views/
// browse.ts) so a view whose async load resolves after a *later* navigation
// has already mounted a different view can tell it's stale and skip
// mutating shared state (the tree's active-note highlight, the editor's
// leave guard) instead of clobbering what the current view already set.
const renderToken = { current: 0 };

/** The most recently rendered route, so the upload flow (wireUploadHandler
 * below) can prefill the target-folder prompt from the currently open
 * note's folder (attachments). */
let lastRoute: Route | null = null;

function renderRoute(route: Route): void {
  if (!shell || !viewDeps) return;

  lastRoute = route;
  renderToken.current++;

  // Every navigation leaves whatever view was previously mounted — clear
  // its back/forward guard (set only by the editor; see router.ts) so a
  // stale one never outlives the view that registered it. The editor sets
  // its own guard again once it finishes loading, below.
  viewDeps.router.setLeaveGuard(null);

  switch (route.view) {
    case "home":
      shell.setActiveView("notes");
      shell.setMain(renderComingSoon("Select a note"));
      shell.setRail(null);
      return;
    case "note":
      shell.setActiveView("notes");
      shell.setMain(renderNoteView(viewDeps, route.path, route.heading));
      shell.setRail(renderRail({ client: viewDeps.client, router: viewDeps.router }, route.path));
      return;
    case "file":
      shell.setActiveView("notes");
      shell.setMain(renderFileView(viewDeps, route.path));
      shell.setRail(null);
      return;
    case "edit":
      shell.setActiveView("notes");
      shell.setMain(renderEditView(viewDeps, route.path));
      shell.setRail(null);
      return;
    case "new": {
      // write_note only accepts paths ending in ".md"; a bare name typed into
      // the New-note dialog ("Groceries") would otherwise fail only at Save,
      // after the user has written the note, with a path they can't change.
      const rawName = (new URL(location.href).searchParams.get("name") ?? "").trim();
      const name = `${rawName.replace(/\.md$/i, "") || "Untitled"}.md`;
      const path = route.folder ? `${route.folder}/${name}` : name;
      shell.setActiveView("notes");
      shell.setMain(renderEditView(viewDeps, path, { isNew: true }));
      shell.setRail(null);
      return;
    }
    case "search":
      shell.setActiveView("notes");
      shell.setSearchQuery(route.q, route.mode);
      shell.setMain(renderSearchView(viewDeps, route.q, route.mode));
      shell.setRail(null);
      return;
    case "tags":
      shell.setActiveView("tags");
      shell.setMain(renderTagsView(viewDeps));
      shell.setRail(null);
      return;
    case "tag":
      shell.setActiveView("tags");
      shell.setMain(renderTagNotesView(viewDeps, route.tag));
      shell.setRail(null);
      return;
    case "tasks":
      shell.setActiveView("tasks");
      shell.setMain(renderTasksView(viewDeps, route.status, route.folder));
      shell.setRail(null);
      return;
    case "account":
      shell.setActiveView(null);
      shell.setMain(renderAccountView(viewDeps));
      shell.setRail(null);
      return;
    case "callback":
      return; // unreachable once the shell is mounted
  }
}

/**
 * The tree header's "Upload file…" flow (attachments): prompts for a
 * target folder (prefilled from the currently open note's folder, or the
 * vault root), begins a presigned POST, uploads with progress reported on
 * the status line, reloads the tree, then opens the uploaded file. A Free
 * tenant's `PLAN_REQUIRED` (from `begin_attachment_upload`, before any
 * upload request is ever sent) surfaces as the plan message; any other
 * failure surfaces as its own message — neither ever throws back to the
 * hidden input's change handler.
 */
async function handleUpload(shell: Shell, client: VaultClient, router: Router, file: File): Promise<void> {
  const currentFolder = lastRoute && lastRoute.view === "note" ? parentPath(lastRoute.path) : "";
  const folder = await promptDialog({
    title: "Upload to folder",
    label: "Folder",
    initial: currentFolder,
    confirmLabel: "Upload",
  });
  if (folder === null) return;
  const path = attachmentUploadPath(folder, file.name);

  try {
    const begin = await client.beginAttachmentUpload(path, file.size, file.type || undefined);
    await uploadWithProgress({
      url: begin.url,
      method: begin.method,
      fields: begin.fields,
      file,
      onProgress: (fraction) => shell.status.uploading(fraction),
    });
    shell.status.synced();
    await shell.tree.loadRoot();
    router.navigate({ view: "file", path: begin.path });
  } catch (err) {
    if (err instanceof VaultToolError && err.code === "PLAN_REQUIRED") {
      shell.status.error("Attachments need Personal or Pro");
    } else {
      shell.status.error(err instanceof Error ? err.message : String(err));
    }
  }
}

function mountApp(session: Session, router: Router, initialRoute: Route): void {
  const appRoot = document.getElementById("app");
  if (!appRoot) throw new Error("#app root element is missing");

  const callTool = createFetchCallTool({
    mcpUrl: session.mcpUrl,
    getAccessToken: () => session.getAccessToken(),
    refreshAccessToken: () => session.refresh(),
  });
  const client = new VaultClient(callTool);
  client.setVault(router.getVault());

  shell = mountShell(appRoot, { client, session, router });
  viewDeps = {
    client,
    session,
    router,
    tree: shell.tree,
    status: shell.status,
    shell,
    renderToken,
  };
  shell.setUploadHandler((file) => handleUpload(shell!, client, router, file));
  renderRoute(initialRoute);

  // Loads the tenant's vault list once, so the switcher's label shows the
  // current (or default) vault's name instead of the "Vault" placeholder.
  // A VaultToolError here (metering outage, etc.) just leaves the
  // placeholder label — it must never crash the rest of the app.
  void (async () => {
    try {
      const { vaults } = await client.listVaults();
      shell?.setVaults(vaults, router.getVault());
    } catch {
      // leave the switcher label at its "Vault" placeholder
    }
  })();
}

async function main(): Promise<void> {
  applyTheme(resolveInitialTheme(safeLocalStorage(), prefersLight()));

  const appRoot = document.getElementById("app");
  if (!appRoot) throw new Error("#app root element is missing");

  const session = new Session({ origin: location.origin, storage: sessionStorage });
  const initial = parseRoute(new URL(location.href));
  const initialRoute = initial.route;

  const router = new Router((route, vault) => {
    if (shell && viewDeps) {
      if (vault !== viewDeps.client.getVault()) {
        viewDeps.client.setVault(vault);
        // Drop the previous vault's cached folder listings: a same-named
        // folder in this vault must not show the other vault's notes.
        shell.tree.reset();
        void shell.tree.loadRoot();
        shell.setCurrentVault(vault);
      }
      renderRoute(route);
    } else {
      // Only reached once, right after the callback screen exchanges the
      // code and navigates away: go straight to the shell without another
      // refresh() round trip (the access token is already in memory).
      mountApp(session, router, route);
    }
  });
  router.setVault(initial.vault);

  document.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      shell?.focusSearch();
    }
  });

  if (initialRoute.view === "callback") {
    appRoot.replaceChildren(renderCallbackView({ session, router }));
    router.start();
    return;
  }

  // Keep the vault prefix through sign-in, so a deep link into a
  // non-default vault lands back in that vault.
  const returnTo = routeToPath(initialRoute, initial.vault);

  if (!session.hasRefreshToken()) {
    appRoot.replaceChildren(renderSignInPrompt(session, returnTo));
    return;
  }

  const token = await session.refresh();
  if (token === null) {
    appRoot.replaceChildren(renderSignInPrompt(session, returnTo));
    return;
  }

  mountApp(session, router, initialRoute);
  router.start();
}

void main();
