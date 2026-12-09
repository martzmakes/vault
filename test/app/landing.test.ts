// Builds the static landing page (scripts/build-web.ts) into a temp dir and
// checks its copy against the real server and the honesty rules of the
// 2026-12 redesign (app/landing/content.ts): the hero headline and its
// waitlist CTA, a compact tool summary derived from TOOL_GROUPS (the full
// tool list lives on /docs/, see test/app/docs.test.ts), the server URL,
// the "Sign in" link pointing at /app/, the theme boot script still being
// injected, nothing loaded from an external host (the landing page must
// stay self-hosted, same rule as the viewer and the web app), the plan
// names, prices and limits read from lib/plans.ts, and that no copy
// overclaims: only Claude, ChatGPT and Codex are named as working clients,
// Muse appears once as in progress, Cursor is not named, and unshipped
// features are not advertised. The source link and contact address are
// deployment settings (lib/site.ts), tested both unset and set. Vault sells no generated answers (owner
// decision 2026-10-02; the question-answering tool was removed entirely),
// so the page never names it.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildWeb } from "../../scripts/build-web.js";
import { messageFor } from "../../app/landing/waitlist.js";
import { PRODUCT_NAME, TOOL_GROUPS, planLines } from "../../app/landing/content.js";
import { PLANS } from "../../lib/plans.js";

describe("landing page", () => {
  let outDir: string | undefined;

  afterEach(() => {
    if (outDir) rmSync(outDir, { recursive: true, force: true });
    outDir = undefined;
  });

  it("renders the hero, tool summary, server URL and theme boot, with no external resources", async () => {
    outDir = mkdtempSync(path.join(tmpdir(), "vault-landing-"));
    await buildWeb({ outDir, host: "vault.example" });

    const html = readFileSync(path.join(outDir, "index.html"), "utf8");

    expect(html).toContain("One notebook.<br><span>Every assistant.</span>");
    expect(html).toContain("A shared notebook for your AI");

    // The tool summary is derived from TOOL_GROUPS, not hand-typed.
    const toolCount = TOOL_GROUPS.reduce((sum, g) => sum + g.tools.length, 0);
    expect(html).toContain(`${toolCount} tools in ${TOOL_GROUPS.length} groups`);
    for (const g of TOOL_GROUPS) expect(html).toContain(`<span>${g.name}</span><b>${g.tools.length}</b>`);
    expect(html).toContain('href="/docs/#tools"');

    // The one URL a client needs, with a copy button bound by main.ts.
    expect(html).toContain('data-copy="https://vault.example/mcp"');

    // The nav keeps a small "Sign in" link to the web app.
    expect((html.match(/href="\/app\/"/g) ?? []).length).toBeGreaterThanOrEqual(1);

    // The inline theme boot script is still injected by scripts/build-web.ts
    // (the page itself has one fixed look and no toggle).
    expect(html).toContain('id="theme-boot"');
    expect(html).not.toContain('id="theme-toggle"');

    expect(html).not.toMatch(/src="http/);
    expect(html).not.toMatch(/<link[^>]*href="http/);

    expect(html).not.toContain("AI answers");
  }, 30_000);

  it("keeps the waitlist form, honest plan copy and client claims", async () => {
    outDir = mkdtempSync(path.join(tmpdir(), "vault-landing-"));
    await buildWeb({ outDir, host: "vault.example" });

    const html = readFileSync(path.join(outDir, "index.html"), "utf8");

    // The form main.ts binds to: test id, email + honeypot fields, status line.
    expect(html).toContain('data-testid="waitlist-form"');
    expect(html).toContain('id="waitlist"');
    expect(html).toMatch(/<input[^>]*name="email"[^>]*>/);
    // The honeypot: a real text input (not display:none, which bots skip),
    // never autofilled, invisible to assistive tech and the tab order.
    expect(html).toMatch(/<input[^>]*name="website"[^>]*tabindex="-1"[^>]*aria-hidden="true"[^>]*>/);
    expect(html).toContain("data-waitlist-status");

    // Plans: names, prices, and limits that come from lib/plans.ts.
    expect(html).toContain("<h3>Free</h3>");
    expect(html).toContain("<h3>Personal</h3>");
    expect(html).toContain("<h3>Self-host</h3>");
    expect(html).toContain("$0");
    expect(html).toContain("$8 <span>/ month</span>");
    expect(html).toContain("$80 billed annually, if you prefer");
    expect(html).toContain("Pro is $20 / month");
    expect(html).not.toContain("$15");
    for (const line of planLines(PLANS.free)) expect(html).toContain(line);
    for (const line of planLines(PLANS.personal)) expect(html).toContain(line);
    expect(html).toContain("Text only, no attachments");
    expect(html).toContain(`${PLANS.free.monthlyAgentOperations} agent operations a month`);
    expect(html).toContain("10,000 agent operations a month");
    expect(html).toContain("Hosted plans are waitlist-only while billing is finished.");
    expect(html).not.toMatch(/\bprocessing credits?\b/i);
    expect(html).not.toMatch(/credit balance/i);
    expect(html).not.toContain("overage");
    expect(html).not.toContain("unlimited vaults");

    // The hero's primary CTA is the waitlist, never "Sign in".
    const hero = html.match(/<section class="hero"[\s\S]*?<\/section>/)?.[0] ?? "";
    expect(hero).not.toBe("");
    expect(hero).not.toContain("Sign in");
    expect(hero).toContain("Join the waitlist");
    expect(hero).toContain("Claude, ChatGPT and Codex");

    // Client honesty: Muse once, as in progress; Cursor not named; no
    // unshipped features presented as available.
    expect(html.match(/Muse/g) ?? []).toHaveLength(1);
    expect(html).toContain("Muse support is in progress.");
    expect(html).not.toContain("Cursor");
    expect(html).not.toMatch(/audit trail|per-client permission|restore/i);

    // No REPO_URL: licence named, no dead GitHub link.
    expect(html).toContain("AGPL-3.0");
    expect(html).toContain("Source release is in preparation.");
    expect(html).not.toContain("github.com");
    // No CONTACT_EMAIL: no Contact link and no address on the waitlist form.
    expect(html).not.toContain("mailto:");
    expect(html).not.toContain("data-contact-email");

    // Animated visuals are rendered in their finished state: the hero story
    // ends with Codex's completion, the pause control stays hidden until
    // main.ts runs, and each demo is one labelled image to assistive tech.
    expect(hero).toContain("Completed by Codex");
    expect(hero).toContain("<code>complete_task</code>");
    expect(hero).toMatch(/<button[^>]*data-story-toggle[^>]*hidden>/);
    expect(html).toMatch(/data-hero-story role="img" aria-label="[^"]+"/);
    expect(html).toMatch(/data-saves role="img" aria-label="[^"]+"/);
    expect(html).toContain("Stale copy rejected. Codex re-read the note and saved again.");

    // Live widgets: placed between the overview and how it works, rendered
    // in its finished state (the widget open, ChatGPT's append and Codex's
    // tick both applied), one labelled image, its own hidden pause control,
    // and only real tool names.
    const widgets = html.match(/<section class="widgets"[\s\S]*?<\/section>/)?.[0] ?? "";
    expect(widgets).not.toBe("");
    expect(html.indexOf('id="overview-title"')).toBeLessThan(html.indexOf('id="widgets-title"'));
    expect(html.indexOf('id="widgets-title"')).toBeLessThan(html.indexOf('id="how-title"'));
    expect(widgets).toContain("Not just text.<br>A live view.");
    expect(widgets).toMatch(/data-widget-story role="img" aria-label="[^"]+"/);
    expect(widgets).toMatch(/<button[^>]*data-widget-toggle[^>]*hidden>/);
    expect(widgets).toContain("Widget · rendered in chat");
    for (const tool of ["open_vault_viewer", "append_note", "complete_task"]) expect(widgets).toContain(`<code>${tool}</code>`);
    expect(widgets).toContain("Updated live · ChatGPT");
    expect(widgets).toContain("Updated live · Codex");
    expect(widgets).toContain("<b>[x]</b>");

    // The product name comes from one constant.
    expect(html).toContain(`<span>${PRODUCT_NAME}</span>`);
  }, 30_000);

  it("links the source repository and the contact address when the deployment sets them", async () => {
    outDir = mkdtempSync(path.join(tmpdir(), "vault-landing-"));
    const repoUrl = "https://github.com/example/vault";
    await buildWeb({ outDir, host: "vault.example", site: { repoUrl, contactEmail: "hello@example.com" } });

    const html = readFileSync(path.join(outDir, "index.html"), "utf8");
    const source = html.match(/<section class="source"[\s\S]*?<\/section>/)?.[0] ?? "";
    expect(source).toContain(`<a class="text-link" href="${repoUrl}">${PRODUCT_NAME} on GitHub`);
    expect(source).toContain("AGPL-3.0");
    expect(html).not.toContain("Source release is in preparation.");
    expect(html).toContain('<a href="mailto:hello@example.com">Contact</a>');
    expect(html).toContain('data-contact-email="hello@example.com"');
    // The client-honesty rule still holds with the links on.
    expect(html.match(/Muse/g) ?? []).toHaveLength(1);

    // The web app's sign-in prompt reads the same address from a meta tag.
    const app = readFileSync(path.join(outDir, "app", "index.html"), "utf8");
    expect(app).toContain('<meta name="vault-contact-email" content="hello@example.com" />');
  }, 30_000);

  it("cleans stale hashed assets left over from a previous build", async () => {
    outDir = mkdtempSync(path.join(tmpdir(), "vault-landing-"));

    // Simulate what a prior `buildWeb` call (with different source content,
    // so esbuild's content hash differed) would have left behind: stale
    // hashed files under both asset directories scripts/build-web.ts writes
    // to, plus a stale top-level file. A real `lib/stack.ts` BucketDeployment
    // uploads `Source.asset(dist/web)` wholesale, so anything buildWeb
    // doesn't clean up here would be re-uploaded on every deploy forever
    // (both BucketDeployments set `prune: false`).
    const staleAppAssets = path.join(outDir, "app", "assets");
    const staleLandingAssets = path.join(outDir, "assets");
    mkdirSync(staleAppAssets, { recursive: true });
    mkdirSync(staleLandingAssets, { recursive: true });
    writeFileSync(path.join(staleAppAssets, "app-STALE0000.js"), "stale");
    writeFileSync(path.join(staleLandingAssets, "landing-STALE0000.js"), "stale");
    writeFileSync(path.join(outDir, "stale-top-level.txt"), "stale");

    await buildWeb({ outDir, host: "vault.example" });

    expect(existsSync(path.join(staleAppAssets, "app-STALE0000.js"))).toBe(false);
    expect(existsSync(path.join(staleLandingAssets, "landing-STALE0000.js"))).toBe(false);
    expect(existsSync(path.join(outDir, "stale-top-level.txt"))).toBe(false);
    // The build itself still produced real output.
    expect(existsSync(path.join(outDir, "index.html"))).toBe(true);
    expect(existsSync(path.join(outDir, "app", "index.html"))).toBe(true);
  }, 30_000);
});

describe("waitlist form state mapping (app/landing/waitlist.ts)", () => {
  it("maps a successful signup", () => {
    expect(messageFor(200, { ok: true })).toEqual({
      ok: true,
      text: "You're on the list. We'll email you when billing opens.",
    });
  });

  it("maps an already-on-the-list signup", () => {
    expect(messageFor(200, { ok: true, already: true })).toEqual({
      ok: true,
      text: "You're already on the list.",
    });
  });

  it("maps a 400 to an email-address error", () => {
    expect(messageFor(400, { error: "invalid_email" })).toEqual({
      ok: false,
      text: "Check the email address.",
    });
  });

  it("maps a 429 to a rate-limit error", () => {
    expect(messageFor(429, undefined)).toEqual({
      ok: false,
      text: "Too many signups from this network; try again in an hour.",
    });
  });

  it("maps anything else, including a network failure reported as status 0, to the generic error", () => {
    const generic = { ok: false, text: "Something went wrong; try again in a few minutes." };
    expect(messageFor(500, undefined)).toEqual(generic);
    expect(messageFor(0, undefined)).toEqual(generic);
  });

  it("names the deployment's contact address in the generic error when it has one", () => {
    const generic = { ok: false, text: "Something went wrong; email hello@example.com and we'll add you." };
    expect(messageFor(500, undefined, "hello@example.com")).toEqual(generic);
    expect(messageFor(0, undefined, "hello@example.com")).toEqual(generic);
  });
});
