// The signed-in App Shell (design/vault/README.md "App shell"): a 52px
// header (mark, centre search + mode chips, status + account menu) over a
// 260px / 1fr / 300px body (folder tree, note, right rail). Below 1080px —
// the design's own `min-width: 1080px` floor — the rail stacks under the
// note and the tree collapses behind a toggle button in the header; see
// docs/web-app.md "Narrow layout" for why this wasn't in the source design.
//
// DOM-only from inside mountShell()/Shell's methods, never at module load
// time.
import { FolderTree } from "../shared/tree.js";
import { vaultMarkSvg } from "../shared/mark.js";
import { baseName, escapeHtml, parentPath } from "../shared/markdown.js";
import type { VaultClient } from "../shared/mcp-client.js";
import type { VaultSummary } from "../shared/types.js";
import type { Session } from "./auth/session.js";
import type { Router, Route } from "./router.js";
import { StatusLine } from "./status.js";
import { promptDialog } from "./views/dialogs.js";

export interface ShellDeps {
  client: VaultClient;
  session: Session;
  router: Router;
}

export type SearchMode = "text" | "semantic";
const SEARCH_MODES: SearchMode[] = ["text", "semantic"];

export function decodeAccessTokenSub(token: string | null): string | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const padded = parts[1].replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(parts[1].length / 4) * 4, "=");
    const payload = JSON.parse(atob(padded)) as { sub?: unknown };
    return typeof payload.sub === "string" && payload.sub.length > 0 ? payload.sub : null;
  } catch {
    return null;
  }
}

function avatarInitial(session: Session): string {
  const sub = decodeAccessTokenSub(session.getAccessToken());
  return sub ? sub[0]!.toUpperCase() : "V";
}

const SHELL_HTML = `
  <header class="shell-header">
    <div class="shell-header-cell shell-header-left">
      <button type="button" class="tree-toggle" data-testid="tree-toggle" aria-label="Toggle folder tree" aria-pressed="false">&#9776;</button>
      <a href="/app/" class="shell-brand">${vaultMarkSvg(22)}<span class="shell-brand-name">vault</span></a>
      <div class="vault-switcher">
        <button type="button" class="vault-switcher-button" data-testid="vault-switcher" aria-haspopup="true" aria-expanded="false">Vault</button>
        <div class="vault-menu popover-menu" hidden></div>
      </div>
    </div>
    <div class="shell-header-cell shell-header-center">
      <div class="shell-search">
        <svg viewBox="0 0 24 24" width="16" height="16" class="shell-search-icon" aria-hidden="true"><circle cx="11" cy="11" r="8"></circle><path d="m21 21-4.3-4.3"></path></svg>
        <input type="text" class="shell-search-input" data-testid="search-input" placeholder="Search notes" autocomplete="off" />
        <div class="shell-search-modes" role="group" aria-label="Search mode">
          <button type="button" class="chip search-mode active" data-testid="search-mode-text" data-mode="text" aria-pressed="true">text</button>
          <button type="button" class="chip search-mode" data-testid="search-mode-semantic" data-mode="semantic" aria-pressed="false">semantic</button>
          <button type="button" class="chip search-mode-cycle" data-testid="search-mode-cycle" data-mode="text" aria-label="Search mode">text</button>
        </div>
        <span class="kbd shell-search-kbd">&#8984;K</span>
      </div>
    </div>
    <div class="shell-header-cell shell-header-right">
      <span class="status-line" data-testid="status-line"></span>
      <div class="account">
        <button type="button" class="account-avatar" data-testid="account-menu" aria-haspopup="true" aria-expanded="false"></button>
        <div class="account-menu popover-menu" hidden>
          <button type="button" class="account-menu-item popover-menu-item" data-testid="account-link">Account &amp; usage</button>
          <button type="button" class="account-menu-item popover-menu-item" data-testid="signout-button">Sign out</button>
        </div>
      </div>
    </div>
  </header>
  <div class="shell-body">
    <nav class="shell-tree" data-testid="tree" aria-label="Vault folders">
      <div class="shell-tree-header">
        <nav class="view-switcher" aria-label="Views">
          <a href="/app/" class="view-link" data-testid="view-notes" data-view="notes">Notes</a>
          <a href="/app/tags" class="view-link" data-testid="view-tags" data-view="tags">Tags</a>
          <a href="/app/tasks" class="view-link" data-testid="view-tasks" data-view="tasks">Tasks</a>
        </nav>
        <button type="button" class="btn btn-ghost shell-tree-new" data-testid="new-note-button">+ New note</button>
        <button type="button" class="btn btn-ghost shell-tree-new shell-tree-upload" data-testid="upload-file">Upload file&hellip;</button>
        <input type="file" data-testid="upload-input" hidden />
      </div>
      <div class="tree-rows"></div>
    </nav>
    <main class="shell-main"></main>
    <aside class="shell-rail"></aside>
  </div>
`;

export class Shell {
  readonly tree: FolderTree;
  readonly status: StatusLine;

  private readonly mainEl: HTMLElement;
  private readonly railEl: HTMLElement;
  private readonly searchInput: HTMLInputElement;
  private searchMode: SearchMode = "text";
  private readonly vaultSwitcherButton: HTMLButtonElement;
  private readonly vaultMenu: HTMLElement;
  private vaults: VaultSummary[] = [];
  private currentVaultId: string | null = null;
  /** Set by main.ts via setUploadHandler (attachments): invoked with the
   * file picked through the hidden upload-input. */
  private uploadHandler: ((file: File) => Promise<void>) | null = null;

  constructor(
    private readonly root: HTMLElement,
    private readonly deps: ShellDeps,
  ) {
    root.innerHTML = SHELL_HTML;
    root.classList.add("shell");

    this.mainEl = root.querySelector(".shell-main")!;
    this.railEl = root.querySelector(".shell-rail")!;
    this.searchInput = root.querySelector('[data-testid="search-input"]')!;
    this.vaultSwitcherButton = root.querySelector('[data-testid="vault-switcher"]')!;
    this.vaultMenu = root.querySelector(".vault-menu")!;
    this.status = new StatusLine(root.querySelector('[data-testid="status-line"]')!);
    this.tree = new FolderTree({
      container: root.querySelector('.tree-rows')!,
      list: (path) => deps.client.listDirectory(path),
      onOpenNote: (path) => {
        // Closing the drawer before navigating matches the view switcher
        // (below) and keeps a note opened from the narrow-layout slide-over
        // tree from leaving the drawer open over the note.
        this.closeTree();
        deps.router.navigate({ view: "note", path });
      },
      onOpenAttachment: (path) => {
        this.closeTree();
        deps.router.navigate({ view: "file", path });
      },
    });
    void this.tree.loadRoot();

    this.wireBrand();
    this.wireSearch();
    this.wireAccountMenu();
    this.wireVaultSwitcher();
    // Render the (still empty) menu now, so "New vault…" is there even if
    // list_vaults fails or the tenant has no vaults yet.
    this.renderVaultMenu();
    this.wireTreeToggle();
    this.wireNewNote();
    this.wireUpload();
    this.wireViewSwitcher();

    const avatar = root.querySelector<HTMLButtonElement>('[data-testid="account-menu"]')!;
    avatar.textContent = avatarInitial(deps.session);
  }

  setMain(el: HTMLElement): void {
    this.mainEl.replaceChildren(el);
  }

  /** Registers the callback invoked with the file picked through the tree
   * header's hidden upload input (attachments); main.ts wires the actual
   * upload flow (prompt for a folder, begin_attachment_upload, PUT/POST,
   * reload the tree, navigate to the file route) here so Shell itself stays
   * free of tool-call logic, same division as the New-note button. */
  setUploadHandler(fn: (file: File) => Promise<void>): void {
    this.uploadHandler = fn;
  }

  setRail(el: HTMLElement | null): void {
    this.railEl.replaceChildren();
    if (el) this.railEl.appendChild(el);
  }

  focusSearch(): void {
    this.searchInput.focus();
    this.searchInput.select();
  }

  /** Syncs the header field + active mode chip to the current route, without
   * triggering a navigation itself (called from main.ts's `renderRoute` when
   * rendering the `search`/`ask` views, so the field shows `q` and the right
   * chip is active even when the view was reached by a direct URL/back-
   * forward navigation, not by typing into the field). */
  setSearchQuery(q: string, mode: SearchMode): void {
    this.searchInput.value = q;
    this.setSearchMode(mode);
  }

  /** Highlights the matching `.view-link` in the view switcher with
   * `aria-current="page"` (`null` for views the switcher has no link for,
   * e.g. `account`, which clears all of them). Called from main.ts's
   * `renderRoute` on every navigation. */
  setActiveView(view: "notes" | "tags" | "tasks" | null): void {
    for (const link of this.root.querySelectorAll<HTMLAnchorElement>(".view-link")) {
      if (link.dataset.view === view) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
  }

  /** Stores the tenant's vault list (from `client.listVaults()`) and
   * re-renders the switcher's label and menu. Called once after mount
   * (main.ts) and again after creating a new vault. */
  setVaults(vaults: VaultSummary[], current: string | null): void {
    this.vaults = vaults;
    this.currentVaultId = current;
    this.renderVaultMenu();
  }

  /** Re-renders the switcher's label and the menu's `aria-current` from the
   * vault list already held (no new tool call) — called by main.ts's router
   * `onChange` whenever the held vault id changes, e.g. from a deep link or
   * browser back/forward into a different `/app/v/<id>/...` URL. */
  setCurrentVault(current: string | null): void {
    this.currentVaultId = current;
    this.renderVaultMenu();
  }

  /** The switcher's label is the current vault's name; when no vault is
   * explicitly held (`currentVaultId === null`, a plain `/app/...` URL) it
   * falls back to the default vault's name; until the vault list has
   * loaded (or if it failed to) it stays "Vault". */
  private renderVaultMenu(): void {
    const effectiveId = this.currentVaultId ?? this.vaults.find((v) => v.isDefault)?.id ?? null;
    const current = this.vaults.find((v) => v.id === effectiveId);
    this.vaultSwitcherButton.textContent = current ? current.name : "Vault";

    const items = this.vaults
      .map((v) => {
        const attrs = v.id === effectiveId ? ' aria-current="true"' : "";
        const badge = v.isDefault ? ' <span class="badge">default</span>' : "";
        return `<button type="button" class="vault-menu-item popover-menu-item" data-vault-id="${escapeHtml(v.id)}"${attrs}>${escapeHtml(v.name)}${badge}</button>`;
      })
      .join("");
    this.vaultMenu.innerHTML = `${items}<div class="vault-menu-separator"></div><button type="button" class="vault-menu-item popover-menu-item" data-testid="new-vault">New vault&hellip;</button>`;
  }

  private wireVaultSwitcher(): void {
    const closeMenu = (): void => {
      this.vaultMenu.hidden = true;
      this.vaultSwitcherButton.setAttribute("aria-expanded", "false");
    };

    this.vaultSwitcherButton.addEventListener("click", (event) => {
      event.stopPropagation();
      const willOpen = this.vaultMenu.hidden;
      this.vaultMenu.hidden = !willOpen;
      this.vaultSwitcherButton.setAttribute("aria-expanded", String(willOpen));
    });
    document.addEventListener("click", closeMenu);
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") closeMenu();
    });

    this.vaultMenu.addEventListener("click", (event) => {
      const target = event.target as HTMLElement;
      if (target.closest('[data-testid="new-vault"]')) {
        closeMenu();
        void this.createVaultFlow();
        return;
      }
      const item = target.closest<HTMLButtonElement>(".vault-menu-item[data-vault-id]");
      if (!item) return;
      closeMenu();
      const id = item.dataset.vaultId!;
      this.deps.router.setVault(id);
      this.deps.router.navigate({ view: "home" });
    });
  }

  /** Prompts for a name, creates the vault, adds it to the switcher's own
   * list (no extra `list_vaults` round trip) and switches to it. A
   * `VAULT_EXISTS`/`QUOTA_EXCEEDED` (or any other) failure surfaces through
   * the status line, same as the other views' tool-call errors. */
  private async createVaultFlow(): Promise<void> {
    const name = await promptDialog({ title: "New vault", label: "Name", initial: "", confirmLabel: "Create" });
    if (!name) return;
    try {
      const created = await this.deps.client.createVault(name);
      this.vaults = [...this.vaults, created];
      this.currentVaultId = created.id;
      this.renderVaultMenu();
      this.deps.router.setVault(created.id);
      this.deps.router.navigate({ view: "home" });
    } catch (err) {
      this.status.error(`Create vault failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Closes the narrow-layout slide-over folder tree and resets the
   * header toggle button to match. Called before any in-app navigation
   * that should leave the drawer closed (the view switcher, the tree's
   * own `onOpenNote`; the views reuse it for the tag/task picks that also
   * navigate away). A no-op when the drawer is already closed. */
  closeTree(): void {
    this.root.classList.remove("tree-open");
    this.root.querySelector<HTMLButtonElement>(".tree-toggle")!.setAttribute("aria-pressed", "false");
  }

  private wireBrand(): void {
    const brand = this.root.querySelector<HTMLAnchorElement>(".shell-brand")!;
    brand.addEventListener("click", (event) => {
      event.preventDefault();
      this.deps.router.navigate({ view: "home" });
    });
  }

  private wireSearch(): void {
    for (const mode of SEARCH_MODES) {
      const chip = this.root.querySelector<HTMLButtonElement>(`[data-testid="search-mode-${mode}"]`)!;
      chip.addEventListener("click", () => {
        this.setSearchMode(mode);
        // Changing the chip while a query is already in the field re-runs
        // the search with the other mode, replacing the current history
        // entry rather than pushing a new one (docs/web-app.md, search.ts's
        // Interfaces). A click with an empty field is just a mode pick for
        // the next Enter — nothing to re-run.
        const q = this.searchInput.value.trim();
        if (q.length === 0) return;
        this.deps.router.navigate({ view: "search", q, mode }, { replace: true });
      });
    }
    // Below 640px (docs/web-app.md "Narrow layout") the two chips are
    // replaced by this single cycling chip — there's only room for one —
    // showing the active mode and advancing to the other on each click,
    // same re-run-with-replace behaviour as the two chips above.
    const cycleChip = this.root.querySelector<HTMLButtonElement>('[data-testid="search-mode-cycle"]')!;
    cycleChip.addEventListener("click", () => {
      const next = SEARCH_MODES[(SEARCH_MODES.indexOf(this.searchMode) + 1) % SEARCH_MODES.length]!;
      this.setSearchMode(next);
      const q = this.searchInput.value.trim();
      if (q.length === 0) return;
      this.deps.router.navigate({ view: "search", q, mode: next }, { replace: true });
    });
    this.searchInput.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        this.searchInput.blur();
        return;
      }
      if (event.key !== "Enter") return;
      const q = this.searchInput.value.trim();
      if (q.length === 0) return;
      const route: Route = { view: "search", q, mode: this.searchMode };
      this.deps.router.navigate(route);
    });
  }

  private setSearchMode(mode: SearchMode): void {
    this.searchMode = mode;
    for (const m of SEARCH_MODES) {
      const chip = this.root.querySelector<HTMLButtonElement>(`[data-testid="search-mode-${m}"]`)!;
      chip.classList.toggle("active", m === mode);
      chip.setAttribute("aria-pressed", String(m === mode));
    }
    const cycleChip = this.root.querySelector<HTMLButtonElement>('[data-testid="search-mode-cycle"]')!;
    cycleChip.textContent = mode;
    cycleChip.dataset.mode = mode;
  }

  private wireAccountMenu(): void {
    const avatar = this.root.querySelector<HTMLButtonElement>('[data-testid="account-menu"]')!;
    const menu = this.root.querySelector<HTMLElement>(".account-menu")!;
    const accountLink = this.root.querySelector<HTMLButtonElement>('[data-testid="account-link"]')!;
    const signOut = this.root.querySelector<HTMLButtonElement>('[data-testid="signout-button"]')!;

    const closeMenu = (): void => {
      menu.hidden = true;
      avatar.setAttribute("aria-expanded", "false");
    };

    avatar.addEventListener("click", (event) => {
      event.stopPropagation();
      const willOpen = menu.hidden;
      menu.hidden = !willOpen;
      avatar.setAttribute("aria-expanded", String(willOpen));
    });
    document.addEventListener("click", closeMenu);
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") closeMenu();
    });
    accountLink.addEventListener("click", () => {
      closeMenu();
      this.deps.router.navigate({ view: "account" });
    });
    signOut.addEventListener("click", () => {
      this.deps.session.signOut();
      location.assign("/app/");
    });
  }

  /** Prompts for a path, then navigates to the `new` route for it the same
   * way the note view's NOT_FOUND "Create this note" button does (the
   * `Route` for `new` only carries `folder` — the filename rides along as
   * `?name=` in the URL, read back by main.ts's `renderRoute`). */
  private wireNewNote(): void {
    const button = this.root.querySelector<HTMLButtonElement>('[data-testid="new-note-button"]')!;
    button.addEventListener("click", () => {
      void (async () => {
        const path = await promptDialog({
          title: "New note",
          label: "Path",
          initial: "Untitled.md",
          confirmLabel: "Create",
        });
        if (!path) return;
        const folder = parentPath(path);
        this.deps.router.navigate({ view: "new", folder }, { query: { name: baseName(path) } });
      })();
    });
  }

  private wireUpload(): void {
    const button = this.root.querySelector<HTMLButtonElement>('[data-testid="upload-file"]')!;
    const input = this.root.querySelector<HTMLInputElement>('[data-testid="upload-input"]')!;
    button.addEventListener("click", () => input.click());
    input.addEventListener("change", () => {
      const file = input.files?.[0] ?? null;
      input.value = ""; // let the same file be picked again next time
      if (file) void this.uploadHandler?.(file);
    });
  }

  private wireTreeToggle(): void {
    const toggle = this.root.querySelector<HTMLButtonElement>(".tree-toggle")!;
    toggle.addEventListener("click", () => {
      const open = !this.root.classList.contains("tree-open");
      if (open) {
        this.root.classList.add("tree-open");
        toggle.setAttribute("aria-pressed", "true");
      } else {
        this.closeTree();
      }
    });
  }

  /** Intercepts clicks on the Notes/Tags/Tasks links in the folder-tree
   * header (plain `<a href>`s, so a real page would already navigate
   * correctly without JS — this keeps the SPA from reloading) and routes
   * them through the router instead, closing the narrow-layout drawer the
   * same way picking a note from the tree does. */
  private wireViewSwitcher(): void {
    const switcher = this.root.querySelector<HTMLElement>(".view-switcher")!;
    switcher.addEventListener("click", (event) => {
      const link = (event.target as HTMLElement).closest<HTMLAnchorElement>(".view-link");
      if (!link) return;
      event.preventDefault();
      const route: Route =
        link.dataset.view === "tags"
          ? { view: "tags" }
          : link.dataset.view === "tasks"
            ? { view: "tasks", status: "open", folder: "" }
            : { view: "home" };
      this.closeTree();
      this.deps.router.navigate(route);
    });
  }
}

export function mountShell(root: HTMLElement, deps: ShellDeps): Shell {
  return new Shell(root, deps);
}
