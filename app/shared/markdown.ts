// Tiny Markdown renderer and related note-formatting helpers, shared between
// the vault viewer MCP App and the web app. Moved out of app/viewer/main.ts
// without changing any output HTML: class names (`wikilink`, `md-link`,
// `note-body`) and data attributes (`data-target`, `data-heading`) are
// unchanged. Attachments
// (docs/specs/2026-10-04-m4-attachments-design.md) replaced the old read-only `attachment-chip` span
// with `embed-image`/`attachment-link`, since `get_attachment_url` can now
// actually fetch the thing — see renderInline's wikilink/embed regex below.
//
// No `document`/`window` access at module load time (or anywhere in this
// file) — it is pure string-in, string-out so it can also run in the Lambda
// bundle.
import type { ReadNoteResult, VaultLink } from "./types.js";

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function baseName(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx === -1 ? path : path.slice(idx + 1);
}

export function parentPath(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx === -1 ? "" : path.slice(0, idx);
}

export function formatFrontmatterValue(value: unknown): string {
  if (Array.isArray(value)) return value.map((v) => formatFrontmatterValue(v)).join(", ");
  if (value === null || value === undefined) return "";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/**
 * The note's display name for the breadcrumb and tree: the frontmatter
 * title when it's a non-empty string, else the file stem (basename without
 * ".md"), mirroring the server's own title fallback in parseNote.
 */
export function noteDisplayName(note: ReadNoteResult): string {
  const title = note.frontmatter?.title;
  if (typeof title === "string" && title.trim().length > 0) return title.trim();
  return baseName(note.path).replace(/\.md$/i, "");
}

/** "Folder › Sub folder › Note name" — the note's path rendered once, in the top bar. */
export function breadcrumbText(note: ReadNoteResult): string {
  const folder = parentPath(note.path);
  const parts = folder.length > 0 ? folder.split("/").filter((p) => p.length > 0) : [];
  parts.push(noteDisplayName(note));
  return parts.join(" › ");
}

/** True when `target` (a wikilink/embed target, heading/alias already stripped) names something other than a note. */
export function isAttachmentTarget(target: string): boolean {
  const base = target.slice(target.lastIndexOf("/") + 1);
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0) return false; // no extension (or a dotfile-style name) -> treat as a note
  return base.slice(dotIdx + 1).toLowerCase() !== "md";
}

/** Image extensions that embed inline as `<img>` (attachments); every other
 * attachment (embed or plain wikilink) renders as a clickable attachment link
 * instead — see renderInline below. */
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "bmp"]);

function isImageAttachment(target: string): boolean {
  const base = target.slice(target.lastIndexOf("/") + 1);
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0) return false;
  return IMAGE_EXTENSIONS.has(base.slice(dotIdx + 1).toLowerCase());
}

/** Human-readable byte size (B/KB/MB/GB), for the file view and the account
 * page's usage bars (attachments). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes;
  let unitIndex = -1;
  do {
    value /= 1024;
    unitIndex++;
  } while (value >= 1024 && unitIndex < units.length - 1);
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unitIndex]}`;
}

export function resolveWikilinkTarget(target: string, heading: string, links: VaultLink[]): string {
  const exact = links.find((link) => link.target === target && (!heading || link.heading === heading));
  const match = exact ?? links.find((link) => link.target === target);
  if (match?.resolved) return match.resolved;
  return target.endsWith(".md") ? target : `${target}.md`;
}

/**
 * Deterministic heading anchor: lowercase, trimmed, spaces become hyphens,
 * then everything but `[a-z0-9-]` is stripped. Used to give every rendered
 * heading a stable `id` (see renderMarkdownBody).
 */
export function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9-]/g, "");
}

// ---------------------------------------------------------------------------
// Tiny Markdown renderer: headings, paragraphs, lists, fenced/inline code,
// bold, italic, standard links, [[wikilinks]] and ![[embeds]]. Input is
// escaped first; only the tags this renderer emits are ever introduced.
// ---------------------------------------------------------------------------

export function renderInline(escaped: string): string {
  const codeSpans: string[] = [];
  let text = escaped.replace(/`([^`]+)`/g, (_match, code: string) => {
    codeSpans.push(code);
    return `\u0000${codeSpans.length - 1}\u0000`;
  });

  text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/__([^_]+)__/g, "<strong>$1</strong>");
  text = text.replace(/\*([^*]+)\*/g, "<em>$1</em>");
  text = text.replace(/(?<![A-Za-z0-9])_([^_]+)_(?![A-Za-z0-9])/g, "<em>$1</em>");

  // Standard links: [text](url)
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_match, label: string, url: string) => {
    return `<a href="#" class="md-link" data-href="${url}">${label}</a>`;
  });

  // Wikilinks and embeds: [[target]], [[target#heading]], [[target|alias]],
  // [[target#heading|alias]], and their `![[...]]` embed form.
  //
  // A target naming an attachment (anything with a non-".md" extension) is
  // never rendered as an ordinary note wikilink, embed or not:
  // `read_attachment`/`get_attachment_url` can now fetch it, so
  // there's something useful to do with a click). An embed of an image
  // extension (`![[photo.png]]`) renders as an `<img>` with no `src` yet —
  // the web app's browse view resolves it to a presigned URL after render
  // (app/web/views/browse.ts); any other attachment, embedded or a plain
  // `[[file.pdf]]` reference, renders as a clickable attachment-link button
  // that navigates to the file route. An embed of a note (no extension, or
  // ".md") renders as an ordinary clickable wikilink button, labelled with a
  // "transclusion" arrow so it reads as an embed rather than a plain
  // reference. Plain `#tags` outside [[...]] are left as ordinary escaped
  // text — this renderer never touches them.
  text = text.replace(/(!)?\[\[([^\]]+)\]\]/g, (_match, bang: string | undefined, inner: string) => {
    let target = inner;
    let heading = "";
    let alias = "";
    const pipeIdx = target.indexOf("|");
    if (pipeIdx !== -1) {
      alias = target.slice(pipeIdx + 1).trim();
      target = target.slice(0, pipeIdx);
    }
    const hashIdx = target.indexOf("#");
    if (hashIdx !== -1) {
      heading = target.slice(hashIdx + 1).trim();
      target = target.slice(0, hashIdx);
    }
    target = target.trim();
    const isEmbed = bang === "!";

    if (isAttachmentTarget(target)) {
      const base = baseName(target);
      if (isEmbed && isImageAttachment(target)) {
        const alt = alias || base;
        return `<img class="embed-image" data-attachment="${target}" alt="${alt}">`;
      }
      return `<button type="button" class="attachment-link" data-attachment="${target}">\u{1F4CE} ${base}</button>`;
    }

    const label = alias || (heading ? `${target} > ${heading}` : target);
    const embedClass = isEmbed ? " embed-link" : "";
    const embedPrefix = isEmbed ? "⤵ " : "";
    return `<button type="button" class="wikilink${embedClass}" data-target="${target}" data-heading="${heading}">${embedPrefix}${label}</button>`;
  });

  text = text.replace(/\u0000(\d+)\u0000/g, (_match, i: string) => `<code>${codeSpans[Number(i)]}</code>`);

  return text;
}

export function renderMarkdownBody(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;

  // First occurrence of a heading's slug wins the bare id; repeats get
  // "-2", "-3", ... appended (slug counted across the whole document).
  const slugCounts = new Map<string, number>();
  const nextHeadingId = (text: string): string => {
    const base = slugifyHeading(text) || "section";
    const count = slugCounts.get(base) ?? 0;
    slugCounts.set(base, count + 1);
    return count === 0 ? base : `${base}-${count + 1}`;
  };

  const isBlockStart = (line: string): boolean =>
    /^```/.test(line) || /^#{1,6}\s+/.test(line) || /^\s*[-*+]\s+/.test(line) || /^\s*\d+[.)]\s+/.test(line);

  while (i < lines.length) {
    const line = lines[i];

    const fenceMatch = line.match(/^```(.*)$/);
    if (fenceMatch) {
      const lang = fenceMatch[1].trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      i++; // skip closing fence (if present)
      const langAttr = lang ? ` data-lang="${escapeHtml(lang)}"` : "";
      out.push(`<pre${langAttr}><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      continue;
    }

    const headingMatch = line.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const rawText = headingMatch[2].trim();
      const id = nextHeadingId(rawText);
      out.push(`<h${level} id="${id}">${renderInline(escapeHtml(rawText))}</h${level}>`);
      i++;
      continue;
    }

    if (line.trim() === "") {
      i++;
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(renderInline(escapeHtml(lines[i].replace(/^\s*[-*+]\s+/, ""))));
        i++;
      }
      out.push(`<ul>${items.map((item) => `<li>${item}</li>`).join("")}</ul>`);
      continue;
    }

    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(renderInline(escapeHtml(lines[i].replace(/^\s*\d+[.)]\s+/, ""))));
        i++;
      }
      out.push(`<ol>${items.map((item) => `<li>${item}</li>`).join("")}</ol>`);
      continue;
    }

    const paraLines: string[] = [];
    while (i < lines.length && lines[i].trim() !== "" && !isBlockStart(lines[i])) {
      paraLines.push(lines[i]);
      i++;
    }
    out.push(`<p>${renderInline(escapeHtml(paraLines.join(" ")))}</p>`);
  }

  return out.join("\n");
}

export function renderFrontmatterTable(frontmatter: Record<string, unknown> | null | undefined): string {
  if (!frontmatter || Object.keys(frontmatter).length === 0) return "";
  const rows = Object.entries(frontmatter)
    .map(
      ([key, value]) =>
        `<tr><th>${escapeHtml(key)}</th><td>${escapeHtml(formatFrontmatterValue(value))}</td></tr>`,
    )
    .join("");
  return `<table class="frontmatter"><tbody>${rows}</tbody></table>`;
}
