// Pure helpers for the vault viewer's live behaviour (ADR 0012), kept free of
// DOM and App state so test/app/viewer-live.test.ts can pin the shapes the
// OpenAI MCP extensions spec defines.

export interface OpenNote {
  vault: string | null;
  path: string;
  title: string;
  etag: string | null;
}

export interface ViewerSettings {
  liveUpdates: boolean;
  refreshSeconds: number;
  shareOpenNote: boolean;
}

export const DEFAULT_VIEWER_SETTINGS: ViewerSettings = { liveUpdates: true, refreshSeconds: 5, shareOpenNote: true };

/** Maps get_settings' `values` (wire names) onto ViewerSettings, keeping defaults for anything missing or mistyped. */
export function viewerSettingsFrom(values: unknown): ViewerSettings {
  const v = (values && typeof values === "object" ? values : {}) as Record<string, unknown>;
  const secs = v.refresh_seconds;
  return {
    liveUpdates: typeof v.live_updates === "boolean" ? v.live_updates : DEFAULT_VIEWER_SETTINGS.liveUpdates,
    refreshSeconds:
      typeof secs === "number" && Number.isFinite(secs) && secs >= 2 && secs <= 60 ? Math.round(secs) : DEFAULT_VIEWER_SETTINGS.refreshSeconds,
    shareOpenNote: typeof v.share_open_note === "boolean" ? v.share_open_note : DEFAULT_VIEWER_SETTINGS.shareOpenNote,
  };
}

const GROUP = { title: "Vault viewer" };

/** The Vault mark as a data-URI MCP.Icon, for `openai/thumbnail` (no network fetch, works under the widget CSP). */
export const VAULT_THUMBNAIL = {
  src:
    "data:image/svg+xml;base64," +
    btoa(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#E3A64A"/><path d="M8.5 9.5 16 22.5 23.5 9.5" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    ),
  mimeType: "image/svg+xml",
};

/**
 * `ui/update-model-context` params for the note the viewer has open:
 *  - one visible, titled text attachment (removable by the user, which is how
 *    they withdraw the note from the chat), grouped under "Vault viewer" with
 *    the Vault mark as its thumbnail;
 *  - one background block (`annotations.audience: ["assistant"]`) telling the
 *    model how to edit this exact note without clobbering a newer version;
 *  - structuredContent with the same facts for hosts that forward it.
 */
export function openNoteModelContext(note: OpenNote) {
  const where = note.vault ? `vault "${note.vault}", ` : "";
  const instructions = [
    `The user has the note "${note.title}" open in the Vault viewer (${where}path "${note.path}"${note.etag ? `, etag ${note.etag}` : ""}).`,
    `When they say "this note", they mean it. To change it, call write_note with path "${note.path}"${note.vault ? ` and vault "${note.vault}"` : ""}` +
      (note.etag ? ` and if_match "${note.etag}"` : "") +
      " (read_note first if you need the current text; on ETAG_CONFLICT, re-read and retry).",
    "The open viewer re-renders the note in place after the write; there is no need to reopen it.",
  ].join(" ");
  return {
    content: [
      {
        type: "text" as const,
        text: note.path,
        _meta: { "openai/title": note.title, "openai/group": GROUP, "openai/thumbnail": VAULT_THUMBNAIL },
      },
      {
        type: "text" as const,
        text: instructions,
        annotations: { audience: ["assistant" as const] },
        _meta: { "openai/group": GROUP },
      },
    ],
    structuredContent: { vaultViewer: { vault: note.vault, path: note.path, title: note.title, etag: note.etag } },
  };
}

/** `ui/message` params that drop the open note into the composer as a titled, removable item, without sending.
 * The vault is not repeated here: the open-note model context already carries it. */
export function askAboutNoteMessage(note: OpenNote) {
  return {
    role: "user" as const,
    content: [
      {
        type: "text" as const,
        text: `[[${note.path}]]`,
        _meta: { "openai/title": note.title },
      },
    ],
    _meta: { "openai/message": { target: "active" as const, send: false } },
  };
}

/** Splits leading YAML frontmatter from a Markdown file; the viewer shows the block raw and renders the body. */
export function splitFrontmatter(text: string): { frontmatter: string | null; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return { frontmatter: null, body: text };
  return { frontmatter: match[1] ?? "", body: text.slice(match[0].length) };
}

export interface HostResourceMeta {
  etag: string | null;
  writable: boolean;
}

/** `_meta["openai/resource"]` on a file-entrypoint `resources/read` content item. */
export function hostResourceMeta(content: unknown): HostResourceMeta {
  const meta = (content as { _meta?: Record<string, unknown> } | undefined)?._meta?.["openai/resource"] as
    | { etag?: unknown; writable?: unknown }
    | undefined;
  return {
    etag: typeof meta?.etag === "string" && meta.etag !== "" ? meta.etag : null,
    writable: meta?.writable === true,
  };
}

/** Text of a resources/read content item, decoding a base64 blob as UTF-8 when the host returned one. */
export function resourceText(content: unknown): string {
  const c = (content ?? {}) as { text?: unknown; blob?: unknown };
  if (typeof c.text === "string") return c.text;
  if (typeof c.blob === "string") {
    const bytes = Uint8Array.from(atob(c.blob), (ch) => ch.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  }
  return "";
}

export type ResourceWriteOutcome =
  | { outcome: "saved"; etag: string }
  | { outcome: "conflict"; etag: string }
  | { outcome: "too-large"; maxBytes: number };

/** Validates an `openai/resources/write` result; anything else is reported as an error by the caller. */
export function parseResourceWriteResult(result: unknown): ResourceWriteOutcome | null {
  const r = (result ?? {}) as Record<string, unknown>;
  if ((r.outcome === "saved" || r.outcome === "conflict") && typeof r.etag === "string") return { outcome: r.outcome, etag: r.etag };
  if (r.outcome === "too-large" && typeof r.maxBytes === "number") return { outcome: "too-large", maxBytes: r.maxBytes };
  return null;
}

/** The note path a deep link (`hostContext["openai/deepLink"].url`, e.g. "/?path=Projects%2FA.md") points at, or null. */
export function deepLinkPath(deepLink: unknown): string | null {
  const url = (deepLink as { url?: unknown } | undefined)?.url;
  if (typeof url !== "string" || url === "") return null;
  try {
    return new URL(url, "https://vault-viewer.local/").searchParams.get("path");
  } catch {
    return null;
  }
}
