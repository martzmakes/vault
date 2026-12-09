// The Vault mark, rendered two ways:
//  - `vaultMarkSvg` inlines the 32x32 tile with theme-following colours
//    (fill: var(--accent), stroke: var(--bg-0)) for use inside themed pages.
//  - `FAVICON_DATA_URI` is the fixed-colour 16x16 favicon (brass tile, dark
//    chevron) as a data: URI, for a <link rel="icon"> that has no CSS
//    variables to resolve.
// No `document`/`window` access here — this module is also bundled into the
// Lambda (Node) side.

export function vaultMarkSvg(size: number, opts?: { className?: string }): string {
  const classAttr = opts?.className ? ` class="${opts.className}"` : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="${size}" height="${size}"${classAttr} aria-hidden="true"><rect width="32" height="32" rx="7" fill="var(--accent)"></rect><path d="M8.5 9.5 16 22.5 23.5 9.5" fill="none" stroke="var(--bg-0)" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"></path></svg>`;
}

const FIXED_FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16"><rect width="16" height="16" rx="3.5" fill="#E3A64A"></rect><path d="M4 4.5 8 11.5 12 4.5" fill="none" stroke="#17110A" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"></path></svg>';

export const FAVICON_DATA_URI: string = `data:image/svg+xml,${encodeURIComponent(FIXED_FAVICON_SVG)}`;
