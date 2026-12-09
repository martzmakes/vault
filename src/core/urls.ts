// Stable web URL for a note, mirroring app/web/router.ts's note route
// (`/app/note/<segments>` with an optional `#<heading>` anchor). The router's
// encodeSegments is the reference; test/core/urls.test.ts asserts parity.
export function encodeNotePath(path: string): string {
  return path
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export function noteUrl(publicHost: string, vaultId: string, path: string, heading?: string | null): string {
  const base = `https://${publicHost}/app/v/${encodeURIComponent(vaultId)}/note/${encodeNotePath(path)}`;
  return heading ? `${base}#${encodeURIComponent(heading)}` : base;
}

/** Stable web URL for an attachment, mirroring the `file` route
 * (`/app/v/<vaultId>/file/<encoded path>`) the same way noteUrl mirrors `note`. */
export function attachmentUrl(publicHost: string, vaultId: string, path: string): string {
  return `https://${publicHost}/app/v/${encodeURIComponent(vaultId)}/file/${encodeNotePath(path)}`;
}
