// Pure helpers for attachments (no I/O): path classification, content-type
// validation, and Obsidian-style bare-embed resolution. See
// docs/specs/2026-10-04-m4-attachments-design.md section 3.

/** Case-insensitive ".md" check, so "Note.MD" is refused by the attachment tools same as "note.md". */
export function isMarkdownPath(path: string): boolean {
  return /\.md$/i.test(path);
}

const CONTENT_TYPE_RE = /^[\w.+-]+\/[\w.+-]+$/;

/** Whether a declared content_type looks like "type/subtype" (no parameters, no whitespace). */
export function validateContentType(contentType: string): boolean {
  return CONTENT_TYPE_RE.test(contentType);
}

/** The image types an MCP `image` content block may carry for the clients that matter
 * (the Claude API accepts exactly these four; an SVG/BMP/AVIF/TIFF image block is
 * rejected with a 400 that fails the client's whole turn). Every other image type is
 * returned by read_attachment as base64 instead. */
const IMAGE_BLOCK_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export function isImageBlockType(contentType: string): boolean {
  return IMAGE_BLOCK_TYPES.has(contentType);
}

/** Types a browser runs script in when navigated to directly (the file view's Download
 * link opens the presigned URL in a new tab): served as an attachment, never inline. */
const ACTIVE_CONTENT_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "text/xml",
  "application/xml",
  "text/javascript",
  "application/javascript",
]);

/**
 * Response overrides for a presigned attachment GET. The object's stored Content-Type
 * is whatever the uploader declared (write_attachment/begin_attachment_upload only check
 * the "type/subtype" shape, and the web upload sends the browser's File.type), so a
 * ".pdf" can hold text/html and a ".html" is stored as text/html. Pinning the response
 * type to the extension-derived `contentType` (the same value the tools report) and
 * forcing a download for script-capable types means S3 never serves active content
 * inline from the bucket origin.
 */
export function downloadResponseOverrides(contentType: string): { contentType: string; disposition?: string } {
  const bare = contentType.split(";")[0]!.trim().toLowerCase();
  return ACTIVE_CONTENT_TYPES.has(bare) ? { contentType, disposition: "attachment" } : { contentType };
}

function folderOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

function basenameOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? path : path.slice(slash + 1);
}

/** Shortest path first, then alphabetical -- the tiebreak Obsidian itself uses for an ambiguous bare embed. */
function shortestThenAlphabetical(paths: string[]): string {
  return [...paths].sort((a, b) => a.length - b.length || a.localeCompare(b))[0]!;
}

/**
 * Resolves `wanted` against `candidates` (every attachment path in the
 * vault) the way Obsidian resolves a bare `![[embed]]`: the exact path
 * first; else, when `wanted` has no "/" (a bare filename), among the
 * candidates whose basename matches it exactly (case-sensitive), prefer one
 * in `from`'s folder, else the shortest path, then alphabetically. Returns
 * null when nothing matches (including when `wanted` has a "/" and isn't an
 * exact path -- a folder-qualified miss is not resolved by basename).
 */
export function resolveAttachmentPath(candidates: string[], wanted: string, from?: string): string | null {
  if (candidates.includes(wanted)) return wanted;
  if (wanted.includes("/")) return null;

  const matches = candidates.filter((c) => basenameOf(c) === wanted);
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0]!;

  if (from !== undefined) {
    const fromFolder = folderOf(from);
    const inFolder = matches.filter((m) => folderOf(m) === fromFolder);
    if (inFolder.length > 0) return shortestThenAlphabetical(inFolder);
  }

  return shortestThenAlphabetical(matches);
}
