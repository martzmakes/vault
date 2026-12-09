// Builds the static web app (app/web/*) into `${outDir}/app/`, the static
// landing page (app/landing/*) into `${outDir}/index.html`, and the public
// docs page (app/docs/*) into `${outDir}/docs/index.html` — plus, from the
// same app/docs/content.ts data, `${outDir}/llms.txt` and
// `${outDir}/icon-512.svg`. Run via `npx tsx scripts/build-web.ts` (also
// `npm run build:web`). Unlike scripts/build-app.ts (which inlines the
// vault viewer into one self-contained HTML document for an MCP App host),
// this produces ordinary hashed static assets served from S3/CloudFront, so
// esbuild writes real files instead of one inline <script>.
import { build } from "esbuild";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { THEME_BOOT_SCRIPT } from "../app/shared/theme.js";
import { clientMetadata } from "../app/web/oauth-client.json.js";
import { renderLanding } from "../app/landing/content.js";
import { ICON_512_SVG, renderDocsPage, renderLlmsTxt } from "../app/docs/content.js";
import { escapeHtml } from "../app/shared/markdown.js";
import { siteSettingsFromEnv, type SiteSettings } from "../lib/site.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const entryPoint = path.join(rootDir, "app/web/main.ts");
const templatePath = path.join(rootDir, "app/web/index.html");
const faviconSvgPath = path.join(rootDir, "app/shared/assets/favicon.svg");
const markSvgPath = path.join(rootDir, "app/shared/assets/vault-mark.svg");
const landingEntryPoint = path.join(rootDir, "app/landing/main.ts");
const landingTemplatePath = path.join(rootDir, "app/landing/index.html");
const docsEntryPoint = path.join(rootDir, "app/docs/main.ts");
const docsTemplatePath = path.join(rootDir, "app/docs/index.html");

export interface BuildWebOptions {
  outDir: string;
  host: string;
  /** Optional contact, support and source links (lib/site.ts); each is left off the pages when unset. */
  site?: SiteSettings;
}

/** Bundles app/landing/* with esbuild and writes the rendered page to `${outDir}/index.html`. */
async function buildLanding(outDir: string, host: string, site: SiteSettings): Promise<void> {
  const result = await build({
    entryPoints: [landingEntryPoint],
    bundle: true,
    minify: true,
    format: "esm",
    target: "es2022",
    platform: "browser",
    entryNames: "assets/landing-[hash]",
    outdir: outDir,
    metafile: true,
    write: false,
  });

  let jsFile: string | undefined;
  let cssFile: string | undefined;
  for (const file of result.outputFiles) {
    const rel = path.relative(outDir, file.path).split(path.sep).join("/");
    if (rel.endsWith(".js")) jsFile = rel;
    else if (rel.endsWith(".css")) cssFile = rel;
    else if (rel.endsWith(".map")) continue; // no source maps requested, but be defensive
    mkdirSync(path.dirname(file.path), { recursive: true });
    writeFileSync(file.path, file.contents);
  }
  if (!jsFile) {
    throw new Error("esbuild produced no JS output for app/landing/main.ts");
  }

  let template = readFileSync(landingTemplatePath, "utf8");
  for (const marker of ["<!--STYLE-->", "<!--THEME-->", "<!--CONTENT-->", "<!--SCRIPT-->"]) {
    if (!template.includes(marker)) {
      throw new Error(`${landingTemplatePath} is missing the ${marker} marker`);
    }
  }
  // Replacer functions, never replacement strings: see scripts/build-app.ts
  // for why ($`/$' expansion risk). Asset hrefs are root-absolute
  // ("/assets/...") since this page is served at "/" itself.
  template = template.replace("<!--STYLE-->", () => (cssFile ? `<link rel="stylesheet" href="/${cssFile}">` : ""));
  template = template.replace("<!--THEME-->", () => `<script id="theme-boot">${THEME_BOOT_SCRIPT}</script>`);
  template = template.replace("<!--CONTENT-->", () => renderLanding(host, site));
  template = template.replace("<!--SCRIPT-->", () => `<script type="module" src="/${jsFile}"></script>`);
  writeFileSync(path.join(outDir, "index.html"), template, "utf8");
}

/** Bundles app/docs/* with esbuild and writes the rendered page to `${outDir}/docs/index.html`, plus the `llms.txt` and `icon-512.svg` the same content module produces. */
async function buildDocs(outDir: string, host: string, site: SiteSettings): Promise<void> {
  const result = await build({
    entryPoints: [docsEntryPoint],
    bundle: true,
    minify: true,
    format: "esm",
    target: "es2022",
    platform: "browser",
    entryNames: "assets/docs-[hash]",
    outdir: outDir,
    metafile: true,
    write: false,
  });

  let jsFile: string | undefined;
  let cssFile: string | undefined;
  for (const file of result.outputFiles) {
    const rel = path.relative(outDir, file.path).split(path.sep).join("/");
    if (rel.endsWith(".js")) jsFile = rel;
    else if (rel.endsWith(".css")) cssFile = rel;
    else if (rel.endsWith(".map")) continue; // no source maps requested, but be defensive
    mkdirSync(path.dirname(file.path), { recursive: true });
    writeFileSync(file.path, file.contents);
  }
  if (!jsFile) {
    throw new Error("esbuild produced no JS output for app/docs/main.ts");
  }

  let template = readFileSync(docsTemplatePath, "utf8");
  for (const marker of ["<!--STYLE-->", "<!--THEME-->", "<!--CONTENT-->", "<!--SCRIPT-->"]) {
    if (!template.includes(marker)) {
      throw new Error(`${docsTemplatePath} is missing the ${marker} marker`);
    }
  }
  // Replacer functions, never replacement strings: see scripts/build-app.ts
  // for why ($`/$' expansion risk). Asset hrefs are root-absolute
  // ("/assets/...") even though the page itself is served at "/docs/".
  template = template.replace("<!--STYLE-->", () => (cssFile ? `<link rel="stylesheet" href="/${cssFile}">` : ""));
  template = template.replace("<!--THEME-->", () => `<script id="theme-boot">${THEME_BOOT_SCRIPT}</script>`);
  template = template.replace("<!--CONTENT-->", () => renderDocsPage(host, site));
  template = template.replace("<!--SCRIPT-->", () => `<script type="module" src="/${jsFile}"></script>`);

  const docsOutDir = path.join(outDir, "docs");
  mkdirSync(docsOutDir, { recursive: true });
  writeFileSync(path.join(docsOutDir, "index.html"), template, "utf8");

  writeFileSync(path.join(outDir, "llms.txt"), renderLlmsTxt(host), "utf8");
  writeFileSync(path.join(outDir, "icon-512.svg"), ICON_512_SVG, "utf8");
}

/** Builds app/web/* with esbuild and writes the finished static site into `opts.outDir`. */
export async function buildWeb(opts: BuildWebOptions): Promise<void> {
  // esbuild's `entryNames: ".../[hash]"` only overwrites a file whose
  // content hash is unchanged; any source edit produces a new hashed
  // filename and leaves the previous build's file behind. Without this,
  // every local `npm run build:web` (and every `npm run deploy`, and every
  // `test/infra/stack.test.ts` run that has to (re)build `dist/web`) adds to
  // `app/assets/*`/`assets/*` instead of replacing it, and `lib/stack.ts`'s
  // two `BucketDeployment`s (`Source.asset(dist/web)`, both `prune: false`
  // by design so neither deletes what the other owns) would then upload
  // every stale hash that ever accumulated in this directory, not just the
  // current build's. Clean the whole output directory first so each build
  // is deterministic and self-contained.
  rmSync(opts.outDir, { recursive: true, force: true });
  const appOutDir = path.join(opts.outDir, "app");
  mkdirSync(appOutDir, { recursive: true });

  const result = await build({
    entryPoints: [entryPoint],
    bundle: true,
    minify: true,
    format: "esm",
    target: "es2022",
    platform: "browser",
    entryNames: "assets/app-[hash]",
    outdir: appOutDir,
    metafile: true,
    write: false,
  });

  let jsFile: string | undefined;
  let cssFile: string | undefined;
  for (const file of result.outputFiles) {
    const rel = path.relative(appOutDir, file.path).split(path.sep).join("/");
    if (rel.endsWith(".js")) jsFile = rel;
    else if (rel.endsWith(".css")) cssFile = rel;
    else if (rel.endsWith(".map")) continue; // no source maps requested, but be defensive
    mkdirSync(path.dirname(file.path), { recursive: true });
    writeFileSync(file.path, file.contents);
  }
  if (!jsFile) {
    throw new Error("esbuild produced no JS output for app/web/main.ts");
  }

  let template = readFileSync(templatePath, "utf8");
  for (const marker of ["<!--SCRIPT-->", "<!--STYLE-->", "<!--THEME-->", "<!--META-->"]) {
    if (!template.includes(marker)) {
      throw new Error(`${templatePath} is missing the ${marker} marker`);
    }
  }
  // Replacer functions, never replacement strings: see scripts/build-app.ts
  // for why ($`/$' expansion risk). Asset hrefs are absolute ("/app/assets/
  // ...") rather than relative: every route under /app/* (e.g.
  // /app/note/Projects/Walnut Coffee Table.md) serves this same index.html
  // at a deep path, and a relative href would resolve against THAT path,
  // not /app/.
  template = template.replace("<!--STYLE-->", () => (cssFile ? `<link rel="stylesheet" href="/app/${cssFile}">` : ""));
  template = template.replace("<!--THEME-->", () => `<script id="theme-boot">${THEME_BOOT_SCRIPT}</script>`);
  template = template.replace("<!--SCRIPT-->", () => `<script type="module" src="/app/${jsFile}"></script>`);
  // app/web/views/signin.ts reads this for its "Request access" link.
  const contact = opts.site?.contactEmail;
  template = template.replace("<!--META-->", () =>
    contact ? `<meta name="vault-contact-email" content="${escapeHtml(contact)}" />` : "",
  );
  writeFileSync(path.join(appOutDir, "index.html"), template, "utf8");

  writeFileSync(
    path.join(appOutDir, "oauth-client.json"),
    JSON.stringify(clientMetadata(opts.host), null, 2),
    "utf8",
  );

  copyFileSync(faviconSvgPath, path.join(appOutDir, "favicon.svg"));
  copyFileSync(markSvgPath, path.join(appOutDir, "vault-mark.svg"));
  copyFileSync(faviconSvgPath, path.join(opts.outDir, "favicon.svg"));
  copyFileSync(markSvgPath, path.join(opts.outDir, "vault-mark.svg"));

  await buildLanding(opts.outDir, opts.host, opts.site ?? {});
  await buildDocs(opts.outDir, opts.host, opts.site ?? {});
}

async function main(): Promise<void> {
  const outDir = path.join(rootDir, "dist/web");
  const host = process.env.PUBLIC_HOST;
  if (!host) throw new Error("PUBLIC_HOST is not set. Copy .env.example to .env and fill it in (see docs/deploy.md).");
  await buildWeb({ outDir, host, site: siteSettingsFromEnv() });
  console.log(`Built the web app into ${path.relative(rootDir, outDir)} for host ${host}`);
}

const invokedDirectly = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
