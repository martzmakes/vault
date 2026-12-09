// Modal dialogs (design/vault/README.md doesn't cover these — see
// docs/web-app.md "Where the design was extended"): confirm, prompt, and
// the etag-conflict dialog shown when a save collides with a concurrent
// write. Built on the native <dialog> element, mounted into `document.body`
// and torn down once settled, so each call is a one-shot: no state survives
// between invocations. DOM-only from inside each function's own call, never
// at module load time.
import { escapeHtml } from "../../shared/markdown.js";
import type { VaultSummary } from "../../shared/types.js";

function mountDialog(testid: string, bodyHtml: string): HTMLDialogElement {
  const dialog = document.createElement("dialog");
  dialog.className = "dialog";
  dialog.setAttribute("data-testid", testid);
  dialog.innerHTML = `<div class="dialog-card card">${bodyHtml}</div>`;
  document.body.appendChild(dialog);
  dialog.showModal();
  return dialog;
}

function teardown(dialog: HTMLDialogElement): void {
  dialog.close();
  dialog.remove();
}

export interface ConfirmDialogOptions {
  title: string;
  body: string;
  confirmLabel: string;
  danger?: boolean;
}

/** Resolves `true` on confirm, `false` on Cancel/Escape. */
export function confirmDialog(opts: ConfirmDialogOptions): Promise<boolean> {
  return new Promise((resolve) => {
    const dialog = mountDialog(
      "confirm-dialog",
      `
        <h2 class="dialog-title">${escapeHtml(opts.title)}</h2>
        <p class="dialog-body">${escapeHtml(opts.body)}</p>
        <div class="dialog-actions">
          <button type="button" class="btn btn-ghost" data-testid="confirm-cancel">Cancel</button>
          <button type="button" class="btn ${opts.danger ? "btn-danger" : "btn-primary"}" data-testid="confirm-ok">${escapeHtml(opts.confirmLabel)}</button>
        </div>
      `,
    );

    let settled = false;
    const finish = (result: boolean): void => {
      if (settled) return;
      settled = true;
      teardown(dialog);
      resolve(result);
    };

    dialog.querySelector<HTMLButtonElement>('[data-testid="confirm-ok"]')!.addEventListener("click", () => finish(true));
    dialog.querySelector<HTMLButtonElement>('[data-testid="confirm-cancel"]')!.addEventListener("click", () => finish(false));
    dialog.addEventListener("cancel", () => finish(false)); // Escape key
  });
}

export interface PromptDialogOptions {
  title: string;
  label: string;
  initial: string;
  confirmLabel: string;
  /** An inline error from a previous attempt (e.g. DESTINATION_EXISTS), shown above the actions. */
  error?: string;
}

/** Resolves the entered string on confirm, `null` on Cancel/Escape. */
export function promptDialog(opts: PromptDialogOptions): Promise<string | null> {
  return new Promise((resolve) => {
    const dialog = mountDialog(
      "prompt-dialog",
      `
        <h2 class="dialog-title">${escapeHtml(opts.title)}</h2>
        <label class="label" for="prompt-dialog-input">${escapeHtml(opts.label)}</label>
        <input type="text" class="input" id="prompt-dialog-input" data-testid="prompt-input" autocomplete="off" />
        ${opts.error ? `<p class="dialog-error" data-testid="prompt-error">${escapeHtml(opts.error)}</p>` : ""}
        <div class="dialog-actions">
          <button type="button" class="btn btn-ghost" data-testid="prompt-cancel">Cancel</button>
          <button type="button" class="btn btn-primary" data-testid="prompt-ok">${escapeHtml(opts.confirmLabel)}</button>
        </div>
      `,
    );

    const input = dialog.querySelector<HTMLInputElement>('[data-testid="prompt-input"]')!;
    input.value = opts.initial;

    let settled = false;
    const finish = (result: string | null): void => {
      if (settled) return;
      settled = true;
      teardown(dialog);
      resolve(result);
    };

    dialog.querySelector<HTMLButtonElement>('[data-testid="prompt-ok"]')!.addEventListener("click", () => finish(input.value));
    dialog.querySelector<HTMLButtonElement>('[data-testid="prompt-cancel"]')!.addEventListener("click", () => finish(null));
    dialog.addEventListener("cancel", () => finish(null));
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        finish(input.value);
      }
    });

    input.focus();
    input.select();
  });
}

export interface ConflictDialogOptions {
  path: string;
  yourEtag: string;
  currentEtag: string;
}

/** Resolves `"reload"` or `"keep"` — never rejects, Escape behaves like "keep editing". */
export function conflictDialog(opts: ConflictDialogOptions): Promise<"reload" | "keep"> {
  return new Promise((resolve) => {
    const dialog = mountDialog(
      "conflict-dialog",
      `
        <h2 class="dialog-title">This note changed elsewhere</h2>
        <p class="dialog-body">${escapeHtml(opts.path)} was saved with different content since you started editing.</p>
        <p class="dialog-etag">Your version: <code>${escapeHtml(opts.yourEtag)}</code></p>
        <p class="dialog-etag">Current version: <code>${escapeHtml(opts.currentEtag)}</code></p>
        <div class="dialog-actions">
          <button type="button" class="btn btn-secondary" data-testid="conflict-keep">Keep editing</button>
          <button type="button" class="btn btn-primary" data-testid="conflict-reload">Reload note</button>
        </div>
      `,
    );

    let settled = false;
    const finish = (result: "reload" | "keep"): void => {
      if (settled) return;
      settled = true;
      teardown(dialog);
      resolve(result);
    };

    dialog.querySelector<HTMLButtonElement>('[data-testid="conflict-reload"]')!.addEventListener("click", () => finish("reload"));
    dialog.querySelector<HTMLButtonElement>('[data-testid="conflict-keep"]')!.addEventListener("click", () => finish("keep"));
    dialog.addEventListener("cancel", () => finish("keep"));
  });
}

export interface ImportDialogOptions {
  /** Every vault the tenant has, for the target picker. */
  vaults: VaultSummary[];
  /** Pre-selected target: the vault the account page was showing when the
   * file was picked (or `null` to just default to the first option). */
  current: string | null;
}

export type ImportTarget = { kind: "existing"; id: string } | { kind: "new"; name: string };

const NEW_VAULT_OPTION = "__new__";

/**
 * A `<select>` of every vault plus "New vault…", which reveals a name
 * field when picked. Resolves `{ target }` on Import, `null` on
 * Cancel/Escape — never rejects, and starts no network call itself (the
 * caller decides what `createVault`/`import_begin` to run next, per
 * app/web/views/account.ts a `QUOTA_EXCEEDED` creating the
 * new vault must show in the Jobs card without ever starting an upload).
 */
export function importDialog(opts: ImportDialogOptions): Promise<{ target: ImportTarget } | null> {
  return new Promise((resolve) => {
    const options = opts.vaults
      .map(
        (v) =>
          `<option value="${escapeHtml(v.id)}"${v.id === opts.current ? " selected" : ""}>${escapeHtml(v.name)}</option>`,
      )
      .join("");
    const dialog = mountDialog(
      "import-dialog",
      `
        <h2 class="dialog-title">Import zip</h2>
        <label class="label" for="import-dialog-target">Import into</label>
        <select class="input" id="import-dialog-target" data-testid="import-target">
          ${options}
          <option value="${NEW_VAULT_OPTION}">New vault&hellip;</option>
        </select>
        <input type="text" class="input" data-testid="import-new-name" placeholder="Vault name" autocomplete="off" hidden />
        <div class="dialog-actions">
          <button type="button" class="btn btn-ghost" data-testid="import-cancel">Cancel</button>
          <button type="button" class="btn btn-primary" data-testid="import-confirm">Import</button>
        </div>
      `,
    );

    const select = dialog.querySelector<HTMLSelectElement>('[data-testid="import-target"]')!;
    const nameInput = dialog.querySelector<HTMLInputElement>('[data-testid="import-new-name"]')!;

    const syncNameField = (): void => {
      nameInput.hidden = select.value !== NEW_VAULT_OPTION;
      if (!nameInput.hidden) nameInput.focus();
    };
    select.addEventListener("change", syncNameField);

    let settled = false;
    const finish = (result: { target: ImportTarget } | null): void => {
      if (settled) return;
      settled = true;
      teardown(dialog);
      resolve(result);
    };

    dialog.querySelector<HTMLButtonElement>('[data-testid="import-confirm"]')!.addEventListener("click", () => {
      if (select.value === NEW_VAULT_OPTION) {
        const name = nameInput.value.trim();
        if (!name) {
          nameInput.focus();
          return;
        }
        finish({ target: { kind: "new", name } });
      } else {
        finish({ target: { kind: "existing", id: select.value } });
      }
    });
    dialog.querySelector<HTMLButtonElement>('[data-testid="import-cancel"]')!.addEventListener("click", () => finish(null));
    dialog.addEventListener("cancel", () => finish(null));
  });
}
