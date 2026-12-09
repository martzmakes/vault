// Headless end-to-end check of the web app (/app/*) against the in-process
// fake MCP endpoint in test/app/web-harness.ts. Browser: Playwright
// Chromium, same discovery/skip behaviour as test/app/viewer.e2e.test.ts —
// the suite skips (never fails) when no Chromium is available.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { ZipArchive } from "archiver";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { harnessPngBuffer, launchBrowser, startWebHarness, TENANT_ID, type WebHarness } from "./web-harness.js";
import { chunkMatch, sampleVaultSeed } from "../mcp/fakes.js";

/** Builds a zip (as a Buffer, for `page.setInputFiles`'s `buffer` option)
 * with one entry per `name`/`content` pair — mirrors test/jobs/handler.test.ts's
 * buildZipBuffer. */
async function buildZipBuffer(entries: Array<{ name: string; content: string }>): Promise<Buffer> {
  const archive = new ZipArchive({ zlib: { level: 6 } });
  const pass = new PassThrough();
  const chunks: Buffer[] = [];
  pass.on("data", (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<void>((resolve, reject) => {
    pass.once("end", resolve);
    archive.once("error", reject);
  });
  archive.pipe(pass);
  for (const e of entries) archive.append(Buffer.from(e.content, "utf8"), { name: e.name, date: new Date("2025-01-02T03:04:05Z") });
  await archive.finalize();
  await done;
  return Buffer.concat(chunks);
}

/** The etag FakeVaultStore computes for a sample-vault file's on-disk
 * content (sha256 hex, first 16 chars — see test/mcp/fakes.ts's `etagFor`),
 * so a test can assert a save's `if_match` without reading it back off the
 * fake MCP endpoint's response. */
function sampleVaultEtag(relPath: string): string {
  const root = fileURLToPath(new URL("../../sample-vault/", import.meta.url));
  const text = readFileSync(`${root}${relPath}`, "utf8");
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

let browser: Browser | null = null;
let skipReason = "";

beforeEach(async () => {
  ({ browser, reason: skipReason } = await launchBrowser());
  if (!browser) console.warn(`[web.e2e] skipping: ${skipReason}`);
}, 60_000);

afterEach(async () => {
  await browser?.close();
  browser = null;
});

function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(String(err)));
  return errors;
}

describe("web app (headless browser)", () => {
  it("renders a signed-in note, loads the rail, and follows a wikilink", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness();
    try {
      const page = await browser.newPage();
      const pageErrors = collectPageErrors(page);
      try {
        await page.addInitScript(() => {
          sessionStorage.setItem("vault.refresh_token", "seed-refresh");
        });

        await page.goto(`${harness.baseUrl}/app/note/Projects/Walnut%20Coffee%20Table.md`);

        await expect
          .poll(() => page.locator('[data-testid="note-title"]').textContent(), { timeout: 15_000 })
          .toBe("Walnut Coffee Table");

        await expect
          .poll(
            () => page.locator('[data-testid="rail-backlinks"] .rail-card, [data-testid="rail-backlinks"] .rail-empty').count(),
            { timeout: 15_000 },
          )
          .toBeGreaterThan(0);

        await page.locator('.wikilink[data-target="Wood Species Notes"]').first().click();

        await expect
          .poll(() => page.locator('[data-testid="note-title"]').textContent(), { timeout: 15_000 })
          .toBe("Wood Species Notes");
        expect(page.url()).toContain("/app/note/Resources/Wood%20Species%20Notes.md");

        const readNotePaths = harness.calls.filter((c) => c.name === "read_note").map((c) => (c.args as { path?: string }).path);
        expect(readNotePaths).toEqual(["Projects/Walnut Coffee Table.md", "Resources/Wood Species Notes.md"]);
        expect(pageErrors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 60_000);

  it("shows the sign-in prompt and makes no /mcp call when there is no refresh token", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness = await startWebHarness();
    try {
      const page = await browser.newPage();
      const pageErrors = collectPageErrors(page);
      try {
        await page.goto(`${harness.baseUrl}/app/`);

        await expect
          .poll(() => page.locator('[data-testid="signin-prompt"]').isVisible(), { timeout: 15_000 })
          .toBe(true);
        await expect
          .poll(() => page.locator('[data-testid="signin-prompt"]').textContent())
          .toContain("Sign in to Vault");

        expect(harness.calls.filter((c) => c.name !== "oauth/token")).toEqual([]);
        expect(pageErrors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("falls back to the sign-in prompt and clears the refresh token when it is rejected", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness = await startWebHarness({ tokenStatus: 400 });
    try {
      const page = await browser.newPage();
      try {
        await page.addInitScript(() => {
          sessionStorage.setItem("vault.refresh_token", "seed-refresh");
        });

        await page.goto(`${harness.baseUrl}/app/`);

        await expect
          .poll(() => page.locator('[data-testid="signin-prompt"]').isVisible(), { timeout: 15_000 })
          .toBe(true);
        await expect
          .poll(() => page.evaluate(() => sessionStorage.getItem("vault.refresh_token")))
          .toBeNull();
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("completes the OAuth callback and lands on the shell", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness = await startWebHarness();
    try {
      const page = await browser.newPage();
      const pageErrors = collectPageErrors(page);
      try {
        await page.addInitScript(() => {
          sessionStorage.setItem("vault.pkce", JSON.stringify({ verifier: "v", state: "s", returnTo: "/app/" }));
        });

        await page.goto(`${harness.baseUrl}/app/callback?code=abc&state=s`);

        await expect.poll(() => page.url(), { timeout: 15_000 }).toContain("/app/");
        await expect
          .poll(() => page.locator('[data-testid="tree"]').isVisible(), { timeout: 15_000 })
          .toBe(true);

        const tokenCall = harness.calls.find(
          (c) => c.name === "oauth/token" && (c.args as Record<string, string>).grant_type === "authorization_code",
        );
        expect(tokenCall).toBeDefined();
        expect((tokenCall!.args as Record<string, string>).code_verifier).toBe("v");
        expect(pageErrors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("shows 'No notes yet' for an empty vault root", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness = await startWebHarness({ seed: {}, seedMapPng: false });
    try {
      const page = await browser.newPage();
      try {
        await page.addInitScript(() => {
          sessionStorage.setItem("vault.refresh_token", "seed-refresh");
        });

        await page.goto(`${harness.baseUrl}/app/`);

        await expect
          .poll(() => page.locator('[data-testid="tree"] .tree-row.empty').textContent(), { timeout: 15_000 })
          .toBe("No notes yet");
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("edits and saves a note with the etag from read_note, and the new link shows up as a backlink", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness();
    try {
      const page = await browser.newPage();
      try {
        await page.addInitScript(() => {
          sessionStorage.setItem("vault.refresh_token", "seed-refresh");
        });

        await page.goto(`${harness.baseUrl}/app/note/Projects/Walnut%20Coffee%20Table.md`);
        await expect
          .poll(() => page.locator('[data-testid="note-title"]').textContent(), { timeout: 15_000 })
          .toBe("Walnut Coffee Table");

        await page.locator('[data-testid="edit-button"]').click();
        await expect
          .poll(() => page.locator('[data-testid="editor"]').inputValue(), { timeout: 15_000 })
          .toContain("# Walnut Coffee Table");

        const original = await page.locator('[data-testid="editor"]').inputValue();
        await page.locator('[data-testid="editor"]').fill(`${original}\n\nSee also [[Shop Dust Collection Upgrade]].\n`);
        await page.locator('[data-testid="save-button"]').click();

        await expect.poll(() => page.url(), { timeout: 15_000 }).toContain("/app/note/Projects/Walnut%20Coffee%20Table.md");
        await expect
          .poll(() => page.locator('[data-testid="status-line"]').textContent(), { timeout: 15_000 })
          .toContain("search and links update within about a minute");

        const writeCall = harness.calls.find((c) => c.name === "write_note");
        expect(writeCall).toBeDefined();
        expect((writeCall!.args as Record<string, string>).if_match).toBe(
          sampleVaultEtag("Projects/Walnut Coffee Table.md"),
        );

        await page.goto(`${harness.baseUrl}/app/note/Projects/Shop%20Dust%20Collection%20Upgrade.md`);
        await expect
          .poll(() => page.locator('[data-testid="rail-backlinks"]').textContent(), { timeout: 15_000 })
          .toContain("Walnut Coffee Table");
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 60_000);

  it("shows the conflict dialog on a stale save and reloads the behind-the-back content", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness();
    try {
      const page = await browser.newPage();
      try {
        await page.addInitScript(() => {
          sessionStorage.setItem("vault.refresh_token", "seed-refresh");
        });

        await page.goto(`${harness.baseUrl}/app/note/Projects/Walnut%20Coffee%20Table.md`);
        await page.locator('[data-testid="edit-button"]').click();
        await expect
          .poll(() => page.locator('[data-testid="editor"]').inputValue(), { timeout: 15_000 })
          .toContain("# Walnut Coffee Table");

        const behindTheBack = "# Walnut Coffee Table\n\nSomeone else changed this while you were editing.\n";
        const { etag: newEtag } = await harness.deps.vault.write("Projects/Walnut Coffee Table.md", behindTheBack);

        await page.locator('[data-testid="save-button"]').click();

        await expect
          .poll(() => page.locator('[data-testid="conflict-dialog"]').isVisible(), { timeout: 15_000 })
          .toBe(true);
        await expect
          .poll(() => page.locator('[data-testid="conflict-dialog"]').textContent())
          .toContain(newEtag);

        await page.locator('[data-testid="conflict-reload"]').click();
        await expect
          .poll(() => page.locator('[data-testid="editor"]').inputValue(), { timeout: 15_000 })
          .toContain("Someone else changed this while you were editing.");
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 60_000);

  it("creates a note from the not-found card without an if_match", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness();
    try {
      const page = await browser.newPage();
      try {
        await page.addInitScript(() => {
          sessionStorage.setItem("vault.refresh_token", "seed-refresh");
        });

        await page.goto(`${harness.baseUrl}/app/note/Projects/Nope.md`);
        await expect
          .poll(() => page.locator('[data-testid="create-note-button"]').isVisible(), { timeout: 15_000 })
          .toBe(true);
        await expect.poll(() => page.locator(".view-error").textContent()).toContain("Note not found");

        await page.locator('[data-testid="create-note-button"]').click();
        await expect
          .poll(() => page.locator('[data-testid="editor"]').isVisible(), { timeout: 15_000 })
          .toBe(true);

        await page.locator('[data-testid="save-button"]').click();

        await expect
          .poll(() => page.locator('[data-testid="note-title"]').textContent(), { timeout: 15_000 })
          .toBe("Nope");

        const writeCall = harness.calls.find((c) => c.name === "write_note");
        expect(writeCall).toBeDefined();
        expect((writeCall!.args as Record<string, string>).path).toBe("Projects/Nope.md");
        expect((writeCall!.args as Record<string, unknown>).if_match).toBeUndefined();
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 60_000);

  it("deletes a note after confirming, and navigates home", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness();
    try {
      const page = await browser.newPage();
      try {
        await page.addInitScript(() => {
          sessionStorage.setItem("vault.refresh_token", "seed-refresh");
        });

        await page.goto(`${harness.baseUrl}/app/new/Projects?name=Scratch.md`);
        await expect
          .poll(() => page.locator('[data-testid="editor"]').isVisible(), { timeout: 15_000 })
          .toBe(true);
        await page.locator('[data-testid="save-button"]').click();
        await expect
          .poll(() => page.locator('[data-testid="note-title"]').textContent(), { timeout: 15_000 })
          .toBe("Scratch");

        await page.locator('[data-testid="delete-button"]').click();
        await expect
          .poll(() => page.locator('[data-testid="confirm-dialog"]').isVisible(), { timeout: 15_000 })
          .toBe(true);
        await page.locator('[data-testid="confirm-ok"]').click();

        await expect.poll(() => page.url(), { timeout: 15_000 }).toMatch(/\/app\/?$/);
        const deleteCall = harness.calls.find((c) => c.name === "delete_note");
        expect(deleteCall).toBeDefined();
        expect((deleteCall!.args as Record<string, string>).path).toBe("Projects/Scratch.md");
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 60_000);

  it("prompts to discard unsaved changes on browser back from the editor", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness();
    try {
      const page = await browser.newPage();
      try {
        await page.addInitScript(() => {
          sessionStorage.setItem("vault.refresh_token", "seed-refresh");
        });

        await page.goto(`${harness.baseUrl}/app/note/Projects/Walnut%20Coffee%20Table.md`);
        await page.locator('[data-testid="edit-button"]').click();
        await expect
          .poll(() => page.locator('[data-testid="editor"]').inputValue(), { timeout: 15_000 })
          .toContain("# Walnut Coffee Table");

        await page.locator('[data-testid="editor"]').fill("unsaved scratch text");
        await page.goBack();

        await expect
          .poll(() => page.locator('[data-testid="confirm-dialog"]').isVisible(), { timeout: 15_000 })
          .toBe(true);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 60_000);

  it("focuses and selects the search field on Cmd/Ctrl-K, and Escape blurs it", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness = await startWebHarness();
    try {
      const page = await browser.newPage();
      try {
        await page.addInitScript(() => {
          sessionStorage.setItem("vault.refresh_token", "seed-refresh");
        });

        await page.goto(`${harness.baseUrl}/app/`);
        await expect.poll(() => page.locator('[data-testid="tree"]').isVisible(), { timeout: 15_000 }).toBe(true);

        // Sent sequentially so the test works whether the harness resolves
        // Meta or Control as "the" platform shortcut — both land on the same
        // keydown handler (app/web/main.ts checks metaKey || ctrlKey), so
        // pressing both is idempotent, not a double-trigger.
        await page.keyboard.press("Control+k");
        await page.keyboard.press("Meta+k");
        await expect
          .poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? null), { timeout: 15_000 })
          .toBe("search-input");

        await page.keyboard.press("Escape");
        await expect
          .poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? null))
          .not.toBe("search-input");
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("searches text and opens a result; the semantic chip re-runs with the seeded vector match", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const finishingContent = readFileSync(
      fileURLToPath(new URL("../../sample-vault/Resources/Finishing.md", import.meta.url)),
      "utf8",
    );
    const vectorMatch = chunkMatch("Resources/Finishing.md", finishingContent, "Wipe-on Poly", 0.83);

    const harness: WebHarness = await startWebHarness({ vectorMatches: [vectorMatch] });
    try {
      const page = await browser.newPage();
      const pageErrors = collectPageErrors(page);
      try {
        await page.addInitScript(() => {
          sessionStorage.setItem("vault.refresh_token", "seed-refresh");
        });

        await page.goto(`${harness.baseUrl}/app/`);
        await expect.poll(() => page.locator('[data-testid="tree"]').isVisible(), { timeout: 15_000 }).toBe(true);

        // (a) text search: Enter navigates to /app/search, results show the
        // expected note, and clicking the row opens it.
        await page.locator('[data-testid="search-input"]').fill("walnut");
        await page.locator('[data-testid="search-input"]').press("Enter");

        await expect.poll(() => page.url(), { timeout: 15_000 }).toContain("/app/search?q=walnut&mode=text");
        await expect
          .poll(() => page.locator('[data-testid="search-results"]').textContent(), { timeout: 15_000 })
          .toContain("Projects/Walnut Coffee Table.md");

        await page.locator(".result-row", { hasText: "Projects/Walnut Coffee Table.md" }).first().click();
        await expect
          .poll(() => page.locator('[data-testid="note-title"]').textContent(), { timeout: 15_000 })
          .toBe("Walnut Coffee Table");

        // (b) switching to the semantic chip (the header field still holds
        // "walnut") re-runs with semantic_search and shows the seeded match.
        // Desktop width: the mobile cycling chip must stay hidden (it once leaked through the cascade).
        expect(await page.locator('[data-testid="search-mode-cycle"]').isVisible()).toBe(false);
        await page.locator('[data-testid="search-mode-semantic"]').click();

        await expect.poll(() => page.url(), { timeout: 15_000 }).toContain("mode=semantic");
        await expect
          .poll(() => page.locator('[data-testid="search-results"]').textContent(), { timeout: 15_000 })
          .toContain("Resources/Finishing.md");
        await expect
          .poll(() => page.locator('[data-testid="search-results"]').textContent())
          .toContain("0.83");
        expect(harness.calls.some((c) => c.name === "semantic_search")).toBe(true);

        expect(pageErrors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 60_000);

  it("saves the editor with Cmd/Ctrl-S", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness();
    try {
      const page = await browser.newPage();
      try {
        await page.addInitScript(() => {
          sessionStorage.setItem("vault.refresh_token", "seed-refresh");
        });

        await page.goto(`${harness.baseUrl}/app/note/Projects/Walnut%20Coffee%20Table.md`);
        await page.locator('[data-testid="edit-button"]').click();
        await expect
          .poll(() => page.locator('[data-testid="editor"]').inputValue(), { timeout: 15_000 })
          .toContain("# Walnut Coffee Table");

        const original = await page.locator('[data-testid="editor"]').inputValue();
        await page.locator('[data-testid="editor"]').fill(`${original}\n\nSaved via the keyboard shortcut.\n`);
        await page.locator('[data-testid="editor"]').press("ControlOrMeta+s");

        await expect.poll(() => page.url(), { timeout: 15_000 }).toContain("/app/note/Projects/Walnut%20Coffee%20Table.md");
        await expect
          .poll(() => page.locator('[data-testid="note-body"]').textContent(), { timeout: 15_000 })
          .toContain("Saved via the keyboard shortcut.");

        const writeCall = harness.calls.find((c) => c.name === "write_note");
        expect(writeCall).toBeDefined();
        expect((writeCall!.args as Record<string, string>).content).toContain("Saved via the keyboard shortcut.");
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 60_000);

  it("opens an http(s) markdown link but refuses to open a javascript: one (review finding: unguarded window.open)", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    // Vault content is not trusted input (a note could have been written by
    // anyone with write access, or synced from elsewhere), so a markdown
    // link's href must be scheme-checked before app/web/views/browse.ts
    // hands it to window.open — a bare "javascript:" URL executes in the
    // opened window's context, not merely navigates to it.
    const harness: WebHarness = await startWebHarness({
      seed: {
        "Test/Links.md": [
          "# Links",
          "",
          "[safe link](https://example.com/page)",
          "",
          "[dangerous link](javascript:window.__xss=true)",
          "",
        ].join("\n"),
      },
    });
    try {
      const page = await browser.newPage();
      const pageErrors = collectPageErrors(page);
      try {
        await page.addInitScript(() => {
          sessionStorage.setItem("vault.refresh_token", "seed-refresh");
        });

        await page.goto(`${harness.baseUrl}/app/note/Test/Links.md`);
        await expect
          .poll(() => page.locator('[data-testid="note-title"]').textContent(), { timeout: 15_000 })
          .toBe("Links");

        const popupPromise = page.waitForEvent("popup", { timeout: 5_000 });
        await page.locator('.md-link:has-text("safe link")').click();
        const popup = await popupPromise;
        expect(popup.url()).toBe("https://example.com/page");
        await popup.close();

        let sawPopup = false;
        page.once("popup", () => {
          sawPopup = true;
        });
        await page.locator('.md-link:has-text("dangerous link")').click();
        // Give a would-be popup/navigation a moment to show up before asserting its absence.
        await page.waitForTimeout(300);
        expect(sawPopup).toBe(false);
        expect(await page.evaluate(() => (window as unknown as { __xss?: boolean }).__xss)).toBeUndefined();
        expect(pageErrors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("doesn't let a slower note load overwrite the tree's active highlight set by a later, faster navigation (review finding: stale-response race)", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    // Projects/Walnut Coffee Table.md's read_note is artificially slow; the
    // test navigates to it and then immediately away again, so its response
    // lands well after the second (fast) navigation has already rendered a
    // different note and highlighted it in the tree.
    const harness: WebHarness = await startWebHarness({
      readNoteDelayMs: { "Projects/Walnut Coffee Table.md": 700 },
    });
    try {
      const page = await browser.newPage();
      const pageErrors = collectPageErrors(page);
      try {
        await page.addInitScript(() => {
          sessionStorage.setItem("vault.refresh_token", "seed-refresh");
        });

        await page.goto(`${harness.baseUrl}/app/note/Projects/Finishing.md`);
        await expect
          .poll(() => page.locator('[data-testid="note-title"]').textContent(), { timeout: 15_000 })
          .toBe("Finishing");
        // Opening a note auto-expands its ancestor folder in the tree
        // (app/shared/tree.ts's FolderTree.expandTo), so the sibling note's
        // row is already visible without any manual expand click.
        await expect
          .poll(() => page.locator('.tree-row.note[data-path="Projects/Walnut Coffee Table.md"]').count(), { timeout: 15_000 })
          .toBe(1);

        await page.locator('.tree-row.note[data-path="Projects/Walnut Coffee Table.md"]').click();
        await page.locator('.tree-row.note[data-path="Projects/Finishing.md"]').click();

        await expect
          .poll(() => page.locator('[data-testid="note-title"]').textContent(), { timeout: 15_000 })
          .toBe("Finishing");

        // Give the slow Walnut Coffee Table read_note (started first, with a
        // 700ms artificial delay) time to resolve in the background.
        await page.waitForTimeout(1_100);

        expect(await page.locator('.tree-row.note.active').count()).toBe(1);
        expect(await page.locator('.tree-row.note.active').getAttribute("data-path")).toBe("Projects/Finishing.md");
        expect(pageErrors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 45_000);

  it("doesn't let a slower edit load clobber a different, later edit view's unsaved-changes guard (review finding: stale-response race)", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness({
      readNoteDelayMs: { "Projects/Walnut Coffee Table.md": 700 },
    });
    try {
      const page = await browser.newPage();
      try {
        await page.addInitScript(() => {
          sessionStorage.setItem("vault.refresh_token", "seed-refresh");
        });

        await page.goto(`${harness.baseUrl}/app/note/Projects/Finishing.md`);
        await expect
          .poll(() => page.locator('[data-testid="note-title"]').textContent(), { timeout: 15_000 })
          .toBe("Finishing");
        await expect
          .poll(() => page.locator('.tree-row.note[data-path="Projects/Walnut Coffee Table.md"]').count(), { timeout: 15_000 })
          .toBe(1);

        // Start editing the slow note, then leave before its editor finishes
        // loading (its read_note is delayed) and edit a different, fast note
        // instead.
        await page.locator('.tree-row.note[data-path="Projects/Walnut Coffee Table.md"]').click();
        await expect
          .poll(() => page.locator('[data-testid="note-title"]').textContent(), { timeout: 15_000 })
          .toBe("Walnut Coffee Table");
        await page.locator('[data-testid="edit-button"]').click(); // starts a slow mountEdit for Walnut Coffee Table

        await page.locator('.tree-row.note[data-path="Projects/Finishing.md"]').click();
        await expect
          .poll(() => page.locator('[data-testid="note-title"]').textContent(), { timeout: 15_000 })
          .toBe("Finishing");
        await page.locator('[data-testid="edit-button"]').click();
        await expect
          .poll(() => page.locator('[data-testid="editor"]').isVisible(), { timeout: 15_000 })
          .toBe(true);

        await page.locator('[data-testid="editor"]').fill("unsaved scratch text for Finishing");

        // Give the slow Walnut Coffee Table mountEdit (started earlier, with
        // a 700ms artificial delay on its own read_note) time to resolve.
        await page.waitForTimeout(1_100);

        await page.goBack();
        await expect
          .poll(() => page.locator('[data-testid="confirm-dialog"]').isVisible(), { timeout: 15_000 })
          .toBe(true);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 45_000);

  it("renaming a note refreshes the tree so the old entry disappears and the new one appears (review finding: tree never refreshed after move_note)", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness();
    try {
      const page = await browser.newPage();
      try {
        await page.addInitScript(() => {
          sessionStorage.setItem("vault.refresh_token", "seed-refresh");
        });

        await page.goto(`${harness.baseUrl}/app/note/Projects/Walnut%20Coffee%20Table.md`);
        await expect
          .poll(() => page.locator('[data-testid="note-title"]').textContent(), { timeout: 15_000 })
          .toBe("Walnut Coffee Table");
        await expect
          .poll(() => page.locator('.tree-row.note[data-path="Projects/Walnut Coffee Table.md"]').count(), { timeout: 15_000 })
          .toBe(1);

        await page.locator('[data-testid="rename-button"]').click();
        await expect
          .poll(() => page.locator('[data-testid="prompt-dialog"]').isVisible(), { timeout: 15_000 })
          .toBe(true);
        await page.locator('[data-testid="prompt-input"]').fill("Projects/Walnut Table Renamed.md");
        await page.locator('[data-testid="prompt-ok"]').click();

        await expect.poll(() => page.url(), { timeout: 15_000 }).toContain("Walnut%20Table%20Renamed.md");

        await expect
          .poll(() => page.locator('.tree-row.note[data-path="Projects/Walnut Table Renamed.md"]').count(), { timeout: 15_000 })
          .toBe(1);
        expect(await page.locator('.tree-row.note[data-path="Projects/Walnut Coffee Table.md"]').count()).toBe(0);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("prompts before an in-app navigation (tree click) discards unsaved editor changes (final review)", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness();
    try {
      const page = await browser.newPage();
      try {
        await page.addInitScript(() => {
          sessionStorage.setItem("vault.refresh_token", "seed-refresh");
        });

        await page.goto(`${harness.baseUrl}/app/edit/Projects/Walnut%20Coffee%20Table.md`);
        await expect
          .poll(() => page.locator('[data-testid="editor"]').inputValue(), { timeout: 15_000 })
          .toContain("# Walnut Coffee Table");
        await page.locator('[data-testid="editor"]').fill("unsaved scratch text");

        await page.locator('.tree-row.folder[data-path="People"]').click();
        await expect
          .poll(() => page.locator('.tree-row.note[data-path="People/Lena Fischer.md"]').count(), { timeout: 15_000 })
          .toBe(1);
        await page.locator('.tree-row.note[data-path="People/Lena Fischer.md"]').click();

        await expect
          .poll(() => page.locator('[data-testid="confirm-dialog"]').isVisible(), { timeout: 15_000 })
          .toBe(true);
        await page.locator('[data-testid="confirm-cancel"]').click();

        expect(page.url()).toContain("/app/edit/Projects/Walnut%20Coffee%20Table.md");
        expect(await page.locator('[data-testid="editor"]').inputValue()).toBe("unsaved scratch text");

        // Confirming the discard does navigate.
        await page.locator('.tree-row.note[data-path="People/Lena Fischer.md"]').click();
        await page.locator('[data-testid="confirm-ok"]').click();
        await expect
          .poll(() => page.locator('[data-testid="note-title"]').textContent(), { timeout: 15_000 })
          .toBe("Lena Fischer");
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("follows a same-note [[#Heading]] link within the open note (final review)", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness({
      seed: {
        "Test/Self.md": ["# Self", "", "Jump to [[#Details]].", "", "## Details", "", "Here."].join("\n"),
      },
    });
    try {
      const page = await browser.newPage();
      const pageErrors = collectPageErrors(page);
      try {
        await page.addInitScript(() => {
          sessionStorage.setItem("vault.refresh_token", "seed-refresh");
        });

        await page.goto(`${harness.baseUrl}/app/note/Test/Self.md`);
        await expect
          .poll(() => page.locator('[data-testid="note-title"]').textContent(), { timeout: 15_000 })
          .toBe("Self");

        await page.locator(".wikilink").first().click();
        await expect.poll(() => page.url(), { timeout: 15_000 }).toContain("/app/note/Test/Self.md#Details");
        await expect.poll(() => page.locator(".heading-target").count(), { timeout: 15_000 }).toBe(1);
        expect(await page.locator('[data-testid="note-title"]').textContent()).toBe("Self");
        expect(pageErrors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("New note appends .md to a bare name and the new note shows up in the tree (final review)", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness();
    try {
      const page = await browser.newPage();
      try {
        await page.addInitScript(() => {
          sessionStorage.setItem("vault.refresh_token", "seed-refresh");
        });

        await page.goto(`${harness.baseUrl}/app/`);
        await expect
          .poll(() => page.locator('.tree-row.folder[data-path="Projects"]').count(), { timeout: 15_000 })
          .toBe(1);
        await page.locator('.tree-row.folder[data-path="Projects"]').click();
        await expect
          .poll(() => page.locator('.tree-row.note[data-path="Projects/Finishing.md"]').count(), { timeout: 15_000 })
          .toBe(1);

        await page.locator('[data-testid="new-note-button"]').click();
        await page.locator('[data-testid="prompt-input"]').fill("Projects/Groceries");
        await page.locator('[data-testid="prompt-ok"]').click();
        await expect
          .poll(() => page.locator('[data-testid="editor"]').isVisible(), { timeout: 15_000 })
          .toBe(true);
        await page.locator('[data-testid="save-button"]').click();

        await expect
          .poll(() => page.locator('[data-testid="note-title"]').textContent(), { timeout: 15_000 })
          .toBe("Groceries");
        const writeCall = harness.calls.find((c) => c.name === "write_note");
        expect((writeCall!.args as Record<string, string>).path).toBe("Projects/Groceries.md");
        await expect
          .poll(() => page.locator('.tree-row.note[data-path="Projects/Groceries.md"]').count(), { timeout: 15_000 })
          .toBe(1);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("tags view lists the sample vault's tags grouped and opens a tag's notes", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness();
    try {
      const page = await browser.newPage();
      const pageErrors = collectPageErrors(page);
      try {
        await page.addInitScript(() => {
          sessionStorage.setItem("vault.refresh_token", "seed-refresh");
        });

        await page.goto(`${harness.baseUrl}/app/tags`);
        await page.waitForSelector('[data-testid="view-tags"][aria-current="page"]');
        await page.waitForSelector('[data-testid="tag-chip"]');
        const chips = await page.$$eval('[data-testid="tag-chip"]', (els) => els.map((e) => e.textContent?.trim()));
        expect(chips.some((c) => c?.startsWith("woodworking"))).toBe(true);

        await page.click('[data-testid="tag-chip"][data-tag="woodworking"]');
        await page.waitForSelector('[data-testid="tag-note-row"]');
        expect(page.url()).toContain("/app/tags/woodworking");
        const rows = await page.$$('[data-testid="tag-note-row"]');
        expect(rows.length).toBeGreaterThan(0);

        await rows[0]!.click();
        await page.waitForSelector(".note-view");
        expect(pageErrors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("tasks view lists open checkboxes and completes one through complete_task, updating the row in place", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness({
      seed: {
        "Projects/Plan.md": "---\ntitle: Plan\n---\n# Plan\n\n## Today\n- [ ] write tests\n- [x] read spec\n\n## Later\n- [ ] ship\n",
        "Journal/Day.md": "# Day\n\n- [ ] walk\n",
      },
    });
    try {
      const page = await browser.newPage();
      const errors = collectPageErrors(page);
      try {
        await page.addInitScript(() => sessionStorage.setItem("vault.refresh_token", "seed-refresh"));
        await page.goto(`${harness.baseUrl}/app/tasks`);
        await page.waitForSelector('[data-testid="task-row"]');
        expect(await page.$$eval('[data-testid="task-row"]', (els) => els.length)).toBe(3);
        await page.click('[data-testid="task-row"][data-path="Projects/Plan.md"][data-line="4"] input[type="checkbox"]');
        await page.waitForSelector('[data-testid="task-row"][data-line="4"].task-done');
        const completeCall = harness.calls.find((c) => c.name === "complete_task");
        expect(completeCall?.args).toMatchObject({ path: "Projects/Plan.md", line: 4, done: true, expect_text: "write tests" });
        expect(await page.$$eval('[data-testid="task-row"]', (els) => els.length)).toBe(3); // no re-sort, row stays
        await page.click('[data-testid="status-done"]');
        await page.waitForSelector('[data-testid="task-row"][data-line="5"]');
        expect(page.url()).toContain("status=done");
        const doneRows = await page.$$eval('[data-testid="task-row"]', (els) => els.map((e) => e.getAttribute("data-line")));
        expect(doneRows).toEqual(["4", "5"]);

        // Reopen the originally-done row ("read spec", line 5): unchecking it
        // sends done:false and drops the strikethrough, but the row stays put
        // under the still-active "done" filter until the next load.
        await page.click('[data-testid="task-row"][data-line="5"] input[type="checkbox"]');
        await page.waitForSelector('[data-testid="task-row"][data-line="5"]:not(.task-done)');
        const reopenCall = harness.calls.filter((c) => c.name === "complete_task").at(-1);
        expect(reopenCall?.args).toMatchObject({ path: "Projects/Plan.md", line: 5, done: false, expect_text: "read spec" });
        expect(await page.$$eval('[data-testid="task-row"]', (els) => els.map((e) => e.getAttribute("data-line")))).toEqual(["4", "5"]);

        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("tasks view shows a per-row message on TASK_MISMATCH instead of flipping anything", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness({ seed: { "Projects/Plan.md": "# Plan\n\n- [ ] write tests\n" } });
    try {
      const page = await browser.newPage();
      try {
        await page.addInitScript(() => sessionStorage.setItem("vault.refresh_token", "seed-refresh"));
        await page.goto(`${harness.baseUrl}/app/tasks`);
        await page.waitForSelector('[data-testid="task-row"]');
        // Change the note behind the view's back (index still has line 3 = "write tests").
        await harness.deps.vault.write("Projects/Plan.md", "# Plan\n\nnew intro line\n- [ ] write tests\n");
        await page.click('[data-testid="task-row"] input[type="checkbox"]');
        await page.waitForSelector('[data-testid="task-row-error"]');
        expect(await page.textContent('[data-testid="task-row-error"]')).toContain("changed");
        // Beside the label, not inside it: tapping the message must not fire another toggle.
        expect(await page.$('.task-row [data-testid="task-row-error"]')).toBeNull();
        expect((await harness.deps.vault.read("Projects/Plan.md"))?.content).toContain("- [ ] write tests");
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("vault switcher shows the vault, creating one navigates to its prefixed home, and deep links pass the vault", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness();
    try {
      const page = await browser.newPage();
      const errors = collectPageErrors(page);
      try {
        await page.addInitScript(() => sessionStorage.setItem("vault.refresh_token", "seed-refresh"));

        await page.goto(`${harness.baseUrl}/app/`);
        await expect
          .poll(() => page.locator('[data-testid="vault-switcher"]').textContent(), { timeout: 15_000 })
          .toContain("Main");

        await page.locator('[data-testid="vault-switcher"]').click();
        await page.locator('[data-testid="new-vault"]').click();
        await page.locator('[data-testid="prompt-input"]').fill("Work");
        await page.locator('[data-testid="prompt-ok"]').click();

        await expect.poll(() => page.url(), { timeout: 15_000 }).toMatch(/\/app\/v\/[0-9a-f-]{36}\/$/);
        await expect
          .poll(() => page.locator('[data-testid="vault-switcher"]').textContent())
          .toContain("Work");

        // The menu now lists both vaults, the seeded one badged "default",
        // and the newly-created one marked current.
        await page.locator('[data-testid="vault-switcher"]').click();
        await expect
          .poll(() => page.locator('.vault-menu-item[aria-current="true"]').textContent())
          .toContain("Work");
        expect(await page.locator(".vault-menu-item .badge").count()).toBe(1);
        await page.keyboard.press("Escape");
        expect(await page.locator(".vault-menu").isVisible()).toBe(false);

        // A deep link into the seeded vault calls every tool with its id.
        const seen: string[] = [];
        page.on("request", (r) => {
          if (r.url().endsWith("/mcp") && r.postData()?.includes('"read_note"')) seen.push(r.postData()!);
        });
        await page.goto(`${harness.baseUrl}/app/v/vault-1/note/Projects/Walnut%20Coffee%20Table.md`);
        await expect
          .poll(() => page.locator('[data-testid="note-title"]').textContent(), { timeout: 15_000 })
          .toBe("Walnut Coffee Table");
        expect(seen.some((b) => b.includes('"vault":"vault-1"'))).toBe(true);
        // And a plain, vault-less deep link sends no vault argument at all.
        const plainSeen: string[] = [];
        page.on("request", (r) => {
          if (r.url().endsWith("/mcp") && r.postData()?.includes('"read_note"')) plainSeen.push(r.postData()!);
        });
        await page.goto(`${harness.baseUrl}/app/note/Projects/Walnut%20Coffee%20Table.md`);
        await expect
          .poll(() => page.locator('[data-testid="note-title"]').textContent(), { timeout: 15_000 })
          .toBe("Walnut Coffee Table");
        expect(plainSeen.some((b) => !b.includes('"vault"'))).toBe(true);

        // The account view now lists both vaults against the plan's limit.
        await page.goto(`${harness.baseUrl}/app/account`);
        await page.waitForSelector('[data-testid="vault-row"]');
        expect(await page.$$eval('[data-testid="vault-row"]', (els) => els.length)).toBe(2);
        expect(await page.$$eval('[data-testid="vaults-card"] .badge', (els) => els.length)).toBe(1);
        expect(await page.textContent('[data-testid="vaults-card"]')).toContain("2 of 25 vaults");

        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("switching vaults drops the previous vault's folder listings (no cross-vault tree rows)", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness({
      extraVaults: { "vault-2": { name: "Work", seed: { "Projects/Only In Work.md": "# Only In Work\n" } } },
    });
    try {
      const page = await browser.newPage();
      const errors = collectPageErrors(page);
      try {
        await page.addInitScript(() => sessionStorage.setItem("vault.refresh_token", "seed-refresh"));
        await page.goto(`${harness.baseUrl}/app/`);
        await page.locator('.tree-row.folder[data-path="Projects"]').click({ timeout: 15_000 });
        await expect
          .poll(() => page.locator('.tree-row.note[data-path="Projects/Walnut Coffee Table.md"]').count(), { timeout: 15_000 })
          .toBe(1);

        await expect.poll(() => page.locator('[data-testid="vault-switcher"]').textContent(), { timeout: 15_000 }).toContain("Main");
        await page.locator('[data-testid="vault-switcher"]').click();
        await page.locator('.vault-menu-item[data-vault-id="vault-2"]').click();
        await expect.poll(() => page.url(), { timeout: 15_000 }).toMatch(/\/app\/v\/vault-2\/$/);
        await expect
          .poll(() => harness.calls.some((c) => c.name === "list_directory" && (c.args as { vault?: string }).vault === "vault-2"), { timeout: 15_000 })
          .toBe(true);
        await page.locator('.tree-row.folder[data-path="Projects"]').waitFor({ timeout: 15_000 });
        expect(await page.locator('.tree-row.note[data-path="Projects/Walnut Coffee Table.md"]').count()).toBe(0);

        await page.locator('.tree-row.folder[data-path="Projects"]').click();
        await expect
          .poll(() => page.locator('.tree-row.note[data-path="Projects/Only In Work.md"]').count(), { timeout: 15_000 })
          .toBe(1);
        expect(await page.locator('.tree-row.note[data-path="Projects/Walnut Coffee Table.md"]').count()).toBe(0);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 45_000);

  it("a signed-out deep link into a vault keeps the vault prefix through sign-in", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness = await startWebHarness();
    try {
      const page = await browser.newPage();
      try {
        await page.route("**/oauth/authorize**", (route) => route.fulfill({ status: 200, contentType: "text/plain", body: "authorize" }));
        const deepLink = "/app/v/vault-1/note/Projects/Walnut%20Coffee%20Table.md";
        await page.goto(`${harness.baseUrl}${deepLink}`);
        await page.locator('[data-testid="signin-button"]').click({ timeout: 15_000 });
        await page.waitForURL(/\/oauth\/authorize/, { timeout: 15_000 });
        const pending = await page.evaluate(() => sessionStorage.getItem("vault.pkce"));
        expect(JSON.parse(pending ?? "{}").returnTo).toBe(deepLink);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("the vault switcher still offers New vault when list_vaults fails, and its menu stays on screen on a phone", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness = await startWebHarness({ listVaultsFails: true });
    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 740 } });
      const errors = collectPageErrors(page);
      try {
        await page.addInitScript(() => sessionStorage.setItem("vault.refresh_token", "seed-refresh"));
        await page.goto(`${harness.baseUrl}/app/`);
        await expect
          .poll(() => harness.calls.some((c) => c.name === "list_vaults"), { timeout: 15_000 })
          .toBe(true);
        await page.locator('[data-testid="vault-switcher"]').click();
        await expect.poll(() => page.locator('[data-testid="new-vault"]').isVisible(), { timeout: 15_000 }).toBe(true);
        const box = await page.locator(".vault-menu").boundingBox();
        expect(box).not.toBeNull();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(375);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("a long vault name keeps the switcher menu inside a phone viewport", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const longName = "A very long vault name that fills all sixty-four characters ok";
    const harness = await startWebHarness({ extraVaults: { "vault-2": { name: longName, seed: {} } } });
    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 740 } });
      try {
        await page.addInitScript(() => sessionStorage.setItem("vault.refresh_token", "seed-refresh"));
        await page.goto(`${harness.baseUrl}/app/`);
        await expect.poll(() => page.locator('[data-testid="vault-switcher"]').textContent(), { timeout: 15_000 }).toContain("Main");
        await page.locator('[data-testid="vault-switcher"]').click();
        await page.locator('.vault-menu-item[data-vault-id="vault-2"]').waitFor({ timeout: 15_000 });
        const box = await page.locator(".vault-menu").boundingBox();
        expect(box).not.toBeNull();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(375);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("account view shows the plan, usage bars, vaults and connected clients, and survives a clients failure", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness();
    try {
      const page = await browser.newPage();
      const errors = collectPageErrors(page);
      try {
        await page.addInitScript(() => sessionStorage.setItem("vault.refresh_token", "seed-refresh"));
        await page.goto(`${harness.baseUrl}/app/`);
        await page.click('[data-testid="account-menu"]');
        await page.click('[data-testid="account-link"]');
        await page.waitForSelector('[data-testid="usage-card"]');
        expect(page.url()).toContain("/app/account");
        // The badge renders a placeholder until getUsage resolves; poll instead of reading once.
        await expect.poll(() => page.textContent('[data-testid="plan-badge"]'), { timeout: 15_000 }).toContain("pro");
        expect(await page.$$eval('[data-testid="usage-bar"]', (els) => els.length)).toBe(4);
        await page.waitForSelector('[data-testid="vault-row"]');
        expect(await page.$$eval('[data-testid="vault-row"]', (els) => els.length)).toBe(1);
        expect(await page.$$eval('[data-testid="vaults-card"] .badge', (els) => els.length)).toBe(1); // the seeded vault is the default
        expect(await page.textContent('[data-testid="vaults-card"]')).toContain("1 of 25 vaults");
        await page.waitForSelector('[data-testid="client-row"]');
        const names = await page.$$eval('[data-testid="client-row"] .client-name', (els) => els.map((e) => e.textContent?.trim()));
        expect(names).toContain("Claude");
        expect(await page.$$eval('[data-testid="client-row"] .chip-success', (els) => els.length)).toBe(1); // the first-party badge
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("account view still renders the usage card when list_clients fails", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness({ clientsFail: true });
    try {
      const page = await browser.newPage();
      const errors = collectPageErrors(page);
      try {
        await page.addInitScript(() => sessionStorage.setItem("vault.refresh_token", "seed-refresh"));
        await page.goto(`${harness.baseUrl}/app/account`);
        await page.waitForSelector('[data-testid="usage-card"] [data-testid="usage-bar"]');
        await page.waitForSelector('[data-testid="clients-error"]');
        expect(await page.$$eval('[data-testid="usage-bar"]', (els) => els.length)).toBe(4);
        expect(await page.$$eval('[data-testid="client-row"]', (els) => els.length)).toBe(0);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("the editor shows the note's raw text verbatim, frontmatter and comments included, and saves it unchanged", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const raw = "---\n# a comment\ntitle: 'Quoted: title'\ndate: 2026-10-02\ntags:\n  - a\n  - b\n---\n\n# Body\n";
    const harness: WebHarness = await startWebHarness({ seed: { "Test/Raw.md": raw } });
    try {
      const page = await browser.newPage();
      try {
        await page.addInitScript(() => sessionStorage.setItem("vault.refresh_token", "seed-refresh"));
        await page.goto(`${harness.baseUrl}/app/edit/Test/Raw.md`);
        await page.waitForSelector(".editor-textarea");
        expect(await page.inputValue(".editor-textarea")).toBe(raw);
        await page.click('[data-testid="save-button"]');
        await page.waitForSelector(".note-view");
        const write = harness.calls.find((c) => c.name === "write_note");
        expect((write?.args as { content: string }).content).toBe(raw);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("on a 400px viewport the tree drawer closes after picking a note, and the tasks view's checkboxes are tappable", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness({ seed: { "Projects/Plan.md": "# Plan\n\n- [ ] write tests\n" } });
    try {
      const page = await browser.newPage({ viewport: { width: 400, height: 800 } });
      try {
        await page.addInitScript(() => sessionStorage.setItem("vault.refresh_token", "seed-refresh"));
        await page.goto(`${harness.baseUrl}/app/`);
        await page.click('[data-testid="tree-toggle"]');
        await page.waitForSelector(".shell.tree-open");
        await page.click(".tree-row[data-path='Projects']");
        await page.click(".tree-row[data-path='Projects/Plan.md']");
        await page.waitForSelector(".note-view");
        expect(await page.$(".shell.tree-open")).toBeNull();
        if (process.env.WEB_E2E_SCREENSHOTS) await page.screenshot({ path: "docs/screenshots/app-mobile-note.png" });
        await page.goto(`${harness.baseUrl}/app/tasks`);
        await page.waitForSelector('[data-testid="task-row"]');
        const box = await page.locator('[data-testid="task-row"]').first().boundingBox();
        expect((box?.height ?? 0) >= 44).toBe(true);
        if (process.env.WEB_E2E_SCREENSHOTS) await page.screenshot({ path: "docs/screenshots/app-mobile-tasks.png" });
        await page.goto(`${harness.baseUrl}/app/account`);
        await page.waitForSelector('[data-testid="usage-bar"]');
        if (process.env.WEB_E2E_SCREENSHOTS) await page.screenshot({ path: "docs/screenshots/app-mobile-account.png", fullPage: true });
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("on a 400px viewport the two search-mode chips collapse into one cycling chip that toggles mode and re-runs a pending query", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness();
    try {
      const page = await browser.newPage({ viewport: { width: 400, height: 800 } });
      try {
        await page.addInitScript(() => sessionStorage.setItem("vault.refresh_token", "seed-refresh"));
        await page.goto(`${harness.baseUrl}/app/`);
        await page.waitForSelector('[data-testid="tree"]');

        expect(await page.locator('[data-testid="search-mode-cycle"]').isVisible()).toBe(true);
        expect(await page.locator('[data-testid="search-mode-text"]').isVisible()).toBe(false);
        expect(await page.locator('[data-testid="search-mode-semantic"]').isVisible()).toBe(false);
        expect((await page.locator('[data-testid="search-mode-cycle"]').textContent())?.trim()).toBe("text");

        // No query yet: clicking just advances the label, no navigation.
        await page.click('[data-testid="search-mode-cycle"]');
        expect((await page.locator('[data-testid="search-mode-cycle"]').textContent())?.trim()).toBe("semantic");
        expect(page.url()).not.toContain("/app/search");

        // With a query in the field, the next click both flips the label
        // back and navigates/re-runs with the new (now "text") mode.
        await page.locator('[data-testid="search-input"]').fill("walnut");
        await page.click('[data-testid="search-mode-cycle"]');
        expect((await page.locator('[data-testid="search-mode-cycle"]').textContent())?.trim()).toBe("text");
        await expect.poll(() => page.url(), { timeout: 15_000 }).toContain("/app/search?q=walnut&mode=text");
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("exports the current vault from the account page and shows a Download link once the job finishes", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness();
    try {
      const page = await browser.newPage();
      const errors = collectPageErrors(page);
      try {
        await page.addInitScript(() => sessionStorage.setItem("vault.refresh_token", "seed-refresh"));
        await page.goto(`${harness.baseUrl}/app/account`);
        await page.waitForSelector('[data-testid="vault-row"]');

        await page.click('[data-testid="export-vault"]');

        await expect
          .poll(() => page.locator('li[data-job-id] [data-testid="download-export"]').count(), { timeout: 15_000 })
          .toBe(1);
        expect(await page.locator('li[data-job-id] [data-testid="job-status"]').first().textContent()).toBe("done");

        const href = await page.locator('[data-testid="download-export"]').getAttribute("href");
        expect(href).not.toBeNull();
        expect(href!.startsWith(`${harness.baseUrl}/fake-upload/exports/`)).toBe(true);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("imports a zip into the current vault; the Jobs card reaches done and the tree shows the new folder", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness();
    try {
      const page = await browser.newPage();
      const errors = collectPageErrors(page);
      try {
        await page.addInitScript(() => sessionStorage.setItem("vault.refresh_token", "seed-refresh"));
        await page.goto(`${harness.baseUrl}/app/account`);
        await page.waitForSelector('[data-testid="vault-row"]');

        const zip = await buildZipBuffer([
          { name: "Imported/One.md", content: "# One\n" },
          { name: "Imported/Two.md", content: "# Two\n" },
        ]);
        await page.setInputFiles('[data-testid="import-file"]', { name: "vault.zip", mimeType: "application/zip", buffer: zip });

        await page.waitForSelector('[data-testid="import-dialog"]', { timeout: 15_000 });
        await page.click('[data-testid="import-confirm"]'); // default target: the current (only) vault

        await expect
          .poll(() => page.locator('li[data-job-id] [data-testid="job-status"]').first().textContent(), { timeout: 15_000 })
          .toBe("done");
        expect(await page.textContent(".jobs-list")).toContain("2 notes");

        await page.locator('.tree-row.folder[data-path="Imported"]').waitFor({ timeout: 15_000 });
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it('the import dialog\'s "New vault…" path creates the vault, imports into it, and the switcher lists it', async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness();
    try {
      const page = await browser.newPage();
      const errors = collectPageErrors(page);
      try {
        await page.addInitScript(() => sessionStorage.setItem("vault.refresh_token", "seed-refresh"));
        await page.goto(`${harness.baseUrl}/app/account`);
        await page.waitForSelector('[data-testid="vault-row"]');

        const zip = await buildZipBuffer([{ name: "Note.md", content: "# Note\n" }]);
        await page.setInputFiles('[data-testid="import-file"]', { name: "vault.zip", mimeType: "application/zip", buffer: zip });

        await page.waitForSelector('[data-testid="import-dialog"]', { timeout: 15_000 });
        await page.selectOption('[data-testid="import-target"]', "__new__");
        await page.fill('[data-testid="import-new-name"]', "Imported Vault");
        await page.click('[data-testid="import-confirm"]');

        await expect
          .poll(() => page.locator('li[data-job-id] [data-testid="job-status"]').first().textContent(), { timeout: 15_000 })
          .toBe("done");

        await page.locator('[data-testid="vault-switcher"]').click();
        await expect
          .poll(() => page.locator(".vault-menu-item").allTextContents(), { timeout: 15_000 })
          .toEqual(expect.arrayContaining([expect.stringContaining("Imported Vault")]));
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it('shows QUOTA_EXCEEDED in the Jobs card without starting an upload when "New vault…" exceeds a free-plan tenant\'s vault limit', async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness();
    harness.deps.tenants.setTenant(TENANT_ID, { plan: "free", unmetered: false }); // already at the free plan's 1-vault cap (the seeded vault)
    try {
      const page = await browser.newPage();
      const errors = collectPageErrors(page);
      const uploadRequests: string[] = [];
      page.on("request", (r) => {
        if (r.url().includes("/fake-upload/")) uploadRequests.push(r.url());
      });
      try {
        await page.addInitScript(() => sessionStorage.setItem("vault.refresh_token", "seed-refresh"));
        await page.goto(`${harness.baseUrl}/app/account`);
        await page.waitForSelector('[data-testid="vault-row"]');

        const zip = await buildZipBuffer([{ name: "Note.md", content: "# Note\n" }]);
        await page.setInputFiles('[data-testid="import-file"]', { name: "vault.zip", mimeType: "application/zip", buffer: zip });

        await page.waitForSelector('[data-testid="import-dialog"]', { timeout: 15_000 });
        await page.selectOption('[data-testid="import-target"]', "__new__");
        await page.fill('[data-testid="import-new-name"]', "Too Many");
        await page.click('[data-testid="import-confirm"]');

        await page.waitForSelector('[data-testid="job-error"]', { timeout: 15_000 });
        expect(await page.textContent('[data-testid="job-error"]')).toContain("QUOTA_EXCEEDED");
        expect(uploadRequests).toEqual([]);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);
  it("the Jobs card lists every vault's jobs even while another vault is selected", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness({ extraVaults: { "vault-2": { name: "Work", seed: {} } } });
    try {
      const page = await browser.newPage();
      const errors = collectPageErrors(page);
      try {
        await page.addInitScript(() => sessionStorage.setItem("vault.refresh_token", "seed-refresh"));
        await page.goto(`${harness.baseUrl}/app/v/vault-2/account`);
        await page.waitForSelector('[data-testid="export-vault"][data-vault-id="vault-1"]');

        // Export the vault that is NOT the selected one.
        await page.click('[data-testid="export-vault"][data-vault-id="vault-1"]');

        await expect
          .poll(() => page.locator('li[data-job-id] [data-testid="download-export"]').count(), { timeout: 15_000 })
          .toBe(1);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("polls a running job once, however many times the Jobs card refreshes", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness();
    const runningId = "20261003T120000Z-0000beef";
    await harness.deps.tenants.putJob(TENANT_ID, {
      jobId: runningId,
      type: "import",
      vaultId: "vault-1",
      status: "running",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      key: `tenants/${TENANT_ID}/vaults/vault-1/imports/${runningId}.zip`,
      counts: { files: 10, notes: 10, attachments: 0, skipped: 0, bytes: 100 },
    });
    try {
      const page = await browser.newPage();
      const errors = collectPageErrors(page);
      try {
        await page.addInitScript(() => sessionStorage.setItem("vault.refresh_token", "seed-refresh"));
        await page.goto(`${harness.baseUrl}/app/account`);
        await page.waitForSelector(`li[data-job-id="${runningId}"]`);

        // Each Export finishes at once in the harness and refreshes the Jobs card.
        for (let i = 0; i < 3; i += 1) {
          await page.click('[data-testid="export-vault"]');
          await expect
            .poll(() => page.locator('li[data-job-id] [data-testid="download-export"]').count(), { timeout: 15_000 })
            .toBe(i + 1);
        }

        const statusCalls = () => harness.calls.filter((c) => c.name === "get_job_status" && (c.args as { job_id?: string }).job_id === runningId).length;
        const before = statusCalls();
        await page.waitForTimeout(6_500); // two 3-second poll intervals
        expect(statusCalls() - before).toBeLessThanOrEqual(3);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 45_000);

  it("a failed upload shows the error and stops polling its job", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness();
    try {
      const page = await browser.newPage();
      const errors = collectPageErrors(page);
      try {
        await page.route("**/fake-upload/imports/**", (route) => route.fulfill({ status: 403, body: "Request has expired" }));
        await page.addInitScript(() => sessionStorage.setItem("vault.refresh_token", "seed-refresh"));
        await page.goto(`${harness.baseUrl}/app/account`);
        await page.waitForSelector('[data-testid="vault-row"]');

        const zip = await buildZipBuffer([{ name: "Note.md", content: "# Note\n" }]);
        await page.setInputFiles('[data-testid="import-file"]', { name: "vault.zip", mimeType: "application/zip", buffer: zip });
        await page.waitForSelector('[data-testid="import-dialog"]', { timeout: 15_000 });
        await page.click('[data-testid="import-confirm"]');

        await page.waitForSelector('[data-testid="job-error"]', { timeout: 15_000 });
        expect(await page.textContent('[data-testid="job-error"]')).toContain("403");

        const jobId = (await page.locator("li[data-job-id]").first().getAttribute("data-job-id"))!;
        const statusCalls = () => harness.calls.filter((c) => c.name === "get_job_status" && (c.args as { job_id?: string }).job_id === jobId).length;
        await page.waitForTimeout(500);
        const before = statusCalls();
        await page.waitForTimeout(6_500);
        expect(statusCalls() - before).toBeLessThanOrEqual(1); // at most the in-flight poll; never every 3 s
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 45_000);
  it("switching vaults while an import uploads is not undone when the import commits", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness({ extraVaults: { "vault-2": { name: "Work", seed: {} } } });
    try {
      const page = await browser.newPage();
      const errors = collectPageErrors(page);
      let releaseUpload: () => void = () => undefined;
      const uploadReleased = new Promise<void>((resolve) => {
        releaseUpload = resolve;
      });
      let uploadStarted = false;
      try {
        await page.route("**/fake-upload/imports/**", async (route) => {
          uploadStarted = true;
          await uploadReleased; // a slow upload of a big vault
          await route.continue();
        });
        await page.addInitScript(() => sessionStorage.setItem("vault.refresh_token", "seed-refresh"));
        await page.goto(`${harness.baseUrl}/app/account`);
        await page.waitForSelector('[data-testid="vault-row"]');

        const zip = await buildZipBuffer([{ name: "Note.md", content: "# Note\n" }]);
        await page.setInputFiles('[data-testid="import-file"]', { name: "vault.zip", mimeType: "application/zip", buffer: zip });
        await page.waitForSelector('[data-testid="import-dialog"]', { timeout: 15_000 });
        await page.click('[data-testid="import-confirm"]'); // into the current (default) vault
        await expect.poll(() => uploadStarted, { timeout: 15_000 }).toBe(true);

        // Meanwhile, the user switches to the other vault.
        await page.locator('[data-testid="vault-switcher"]').click();
        await page.locator('.vault-menu-item[data-vault-id="vault-2"]').click();
        await expect.poll(() => page.url(), { timeout: 15_000 }).toMatch(/\/app\/v\/vault-2\/$/);

        const commitIndex = () => harness.calls.findIndex((c) => c.name === "import_commit");
        releaseUpload();
        await expect.poll(commitIndex, { timeout: 15_000 }).toBeGreaterThanOrEqual(0);

        // Anything the app asks for after the commit must still be about vault-2.
        await page.locator('[data-testid="search-input"]').fill("walnut");
        await page.locator('[data-testid="search-input"]').press("Enter");
        await expect
          .poll(() => harness.calls.slice(commitIndex()).some((c) => c.name === "search_text"), { timeout: 15_000 })
          .toBe(true);
        const after = harness.calls.slice(commitIndex() + 1).filter((c) => ["search_text", "list_directory"].includes(c.name));
        expect(after.length).toBeGreaterThan(0);
        for (const call of after) expect((call.args as { vault?: string }).vault).toBe("vault-2");
        expect(errors).toEqual([]);
      } finally {
        releaseUpload();
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 45_000);
  it("an import that runs in the background refreshes the tree once it finishes", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    // Like production: import_commit only queues the job; it runs a little later.
    const harness: WebHarness = await startWebHarness({ jobDelayMs: 1_000 });
    try {
      const page = await browser.newPage();
      const errors = collectPageErrors(page);
      try {
        await page.addInitScript(() => sessionStorage.setItem("vault.refresh_token", "seed-refresh"));
        await page.goto(`${harness.baseUrl}/app/account`);
        await page.waitForSelector('[data-testid="vault-row"]');

        const zip = await buildZipBuffer([{ name: "Later/One.md", content: "# One\n" }]);
        await page.setInputFiles('[data-testid="import-file"]', { name: "vault.zip", mimeType: "application/zip", buffer: zip });
        await page.waitForSelector('[data-testid="import-dialog"]', { timeout: 15_000 });
        await page.click('[data-testid="import-confirm"]');

        await expect
          .poll(() => page.locator('li[data-job-id] [data-testid="job-status"]').first().textContent(), { timeout: 15_000 })
          .toBe("done");
        await page.locator('.tree-row.folder[data-path="Later"]').waitFor({ timeout: 10_000 });
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 45_000);

  // Attachments.

  it("attachments: a seeded file appears in the tree, opens the file view with an image preview, and Delete removes it", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness();
    try {
      const page = await browser.newPage();
      const errors = collectPageErrors(page);
      try {
        await page.addInitScript(() => sessionStorage.setItem("vault.refresh_token", "seed-refresh"));
        await page.goto(`${harness.baseUrl}/app/`);

        await page.waitForSelector('.tree-row.folder[data-path="Files"]');
        await page.click('.tree-row.folder[data-path="Files"]');
        await page.waitForSelector('.tree-row.attachment[data-path="Files/map.png"]');
        await page.click('.tree-row.attachment[data-path="Files/map.png"]');

        await expect.poll(() => page.url(), { timeout: 15_000 }).toContain("/app/file/Files/map.png");
        await page.waitForSelector('[data-testid="file-preview"]');
        expect(await page.locator('[data-testid="file-preview"]').evaluate((el) => el.tagName)).toBe("IMG");
        const src = await page.getAttribute('[data-testid="file-preview"]', "src");
        expect(src).toContain(harness.baseUrl);
        expect(await page.textContent('[data-testid="file-content-type"]')).toBe("image/png");

        await page.click('[data-testid="file-delete"]');
        await page.waitForSelector('[data-testid="confirm-dialog"]');
        await page.click('[data-testid="confirm-ok"]');

        await expect.poll(() => page.url(), { timeout: 15_000 }).not.toContain("/app/file/");
        await expect
          .poll(() => page.locator('.tree-row.attachment[data-path="Files/map.png"]').count(), { timeout: 15_000 })
          .toBe(0);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("attachments: uploading a file through the tree header's button opens its file view", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness();
    try {
      const page = await browser.newPage();
      const errors = collectPageErrors(page);
      const uploadRequests: string[] = [];
      page.on("request", (r) => {
        if (r.url().includes("/fake-upload/post/")) uploadRequests.push(r.url());
      });
      try {
        await page.addInitScript(() => sessionStorage.setItem("vault.refresh_token", "seed-refresh"));
        await page.goto(`${harness.baseUrl}/app/`);
        await page.waitForSelector('[data-testid="tree"]');

        await page.setInputFiles('[data-testid="upload-input"]', {
          name: "photo.png",
          mimeType: "image/png",
          buffer: harnessPngBuffer(),
        });
        await page.waitForSelector('[data-testid="prompt-dialog"]', { timeout: 15_000 });
        expect(await page.textContent('[data-testid="prompt-dialog"] .dialog-title')).toBe("Upload to folder");
        await page.click('[data-testid="prompt-ok"]');

        await expect.poll(() => page.url(), { timeout: 15_000 }).toContain("/app/file/photo.png");
        await page.waitForSelector('[data-testid="file-preview"]');
        expect(await page.locator('[data-testid="file-preview"]').evaluate((el) => el.tagName)).toBe("IMG");
        expect(uploadRequests.length).toBe(1);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("attachments: a note's ![[...]] image embed resolves to a presigned URL", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness({
      seed: { ...sampleVaultSeed(), "Embeds/Photo Note.md": "# Photo\n\n![[map.png]]\n" },
    });
    try {
      const page = await browser.newPage();
      const errors = collectPageErrors(page);
      try {
        await page.addInitScript(() => sessionStorage.setItem("vault.refresh_token", "seed-refresh"));
        await page.goto(`${harness.baseUrl}/app/note/Embeds/Photo%20Note.md`);

        await page.waitForSelector('[data-testid="note-body"] .embed-image');
        await expect
          .poll(() => page.getAttribute('[data-testid="note-body"] .embed-image', "src"), { timeout: 15_000 })
          .toContain(harness.baseUrl);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("attachments: the same image embedded twice in one note resolves get_attachment_url once, not once per embed", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    // Two `![[map.png]]` embeds of the same attachment. Each success of
    // get_attachment_url counts egress by the object's size, so resolving
    // both separately would charge the tenant's egress budget twice for one
    // piece of content, on top of the wasted round trip.
    const harness: WebHarness = await startWebHarness({
      seed: { ...sampleVaultSeed(), "Embeds/Twice.md": "# Twice\n\n![[map.png]]\n\n![[map.png]]\n" },
    });
    try {
      const page = await browser.newPage();
      const errors = collectPageErrors(page);
      const getAttachmentUrlCalls: string[] = [];
      page.on("request", (r) => {
        if (r.url().endsWith("/mcp") && r.postData()?.includes('"get_attachment_url"')) {
          getAttachmentUrlCalls.push(r.postData()!);
        }
      });
      try {
        await page.addInitScript(() => sessionStorage.setItem("vault.refresh_token", "seed-refresh"));
        await page.goto(`${harness.baseUrl}/app/note/Embeds/Twice.md`);

        await page.waitForFunction(
          () => document.querySelectorAll('[data-testid="note-body"] .embed-image[src]').length === 2,
          { timeout: 15_000 },
        );
        expect(getAttachmentUrlCalls.length).toBe(1);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);

  it("attachments: a free-plan tenant sees the plan-required message and sends no upload request", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    const harness: WebHarness = await startWebHarness();
    harness.deps.tenants.setTenant(TENANT_ID, { plan: "free", unmetered: false });
    try {
      const page = await browser.newPage();
      const errors = collectPageErrors(page);
      const uploadRequests: string[] = [];
      page.on("request", (r) => {
        if (r.url().includes("/fake-upload/post/")) uploadRequests.push(r.url());
      });
      try {
        await page.addInitScript(() => sessionStorage.setItem("vault.refresh_token", "seed-refresh"));
        await page.goto(`${harness.baseUrl}/app/`);
        await page.waitForSelector('[data-testid="tree"]');

        await page.setInputFiles('[data-testid="upload-input"]', {
          name: "photo.png",
          mimeType: "image/png",
          buffer: harnessPngBuffer(),
        });
        await page.waitForSelector('[data-testid="prompt-dialog"]', { timeout: 15_000 });
        await page.click('[data-testid="prompt-ok"]');

        await expect
          .poll(() => page.textContent('[data-testid="status-line"]'), { timeout: 15_000 })
          .toContain("Attachments need Personal or Pro");
        expect(uploadRequests).toEqual([]);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await harness.close();
    }
  }, 30_000);
});
