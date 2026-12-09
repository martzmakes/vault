// Theme resolution and persistence shared between the browser app and the
// Lambda-rendered boot script. Must not touch `document`/`window` at module
// load time — only inside functions, and only when a DOM is actually present
// — so this module can also be imported into a Node (Lambda) bundle.

export const THEME_STORAGE_KEY = "vault.theme";

export type Theme = "dark" | "light";

function isTheme(value: unknown): value is Theme {
  return value === "dark" || value === "light";
}

export function resolveInitialTheme(storage: Pick<Storage, "getItem"> | null, prefersLight: boolean): Theme {
  const stored = storage?.getItem(THEME_STORAGE_KEY);
  if (isTheme(stored)) {
    return stored;
  }
  return prefersLight ? "light" : "dark";
}

function resolveRoot(root?: HTMLElement): HTMLElement | undefined {
  if (root) {
    return root;
  }
  return typeof document !== "undefined" ? document.documentElement : undefined;
}

export function applyTheme(theme: Theme, root?: HTMLElement): void {
  const el = resolveRoot(root);
  if (el) {
    el.dataset.theme = theme;
  }
}

export function toggleTheme(root?: HTMLElement, storage?: Storage): Theme {
  const el = resolveRoot(root);
  const current: Theme = isTheme(el?.dataset.theme) ? (el!.dataset.theme as Theme) : "dark";
  const next: Theme = current === "dark" ? "light" : "dark";
  applyTheme(next, el);
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  store?.setItem(THEME_STORAGE_KEY, next);
  return next;
}

// A one-line inline script, safe to splice verbatim into a <head>, that sets
// data-theme on <html> before first paint: stored preference, else OS
// preference, else dark. Wrapped in try/catch so a blocked/unavailable
// localStorage or matchMedia never breaks page boot.
export const THEME_BOOT_SCRIPT = `try{var s=localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)});document.documentElement.dataset.theme=(s==="light"||s==="dark")?s:(matchMedia("(prefers-color-scheme: light)").matches?"light":"dark");}catch(e){}`;
