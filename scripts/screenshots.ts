#!/usr/bin/env node
// Regenerates docs/screenshots/ from the synthetic sample vault. Nothing here
// touches a deployment: it serves the built web app and landing page from the
// local test harness (fake stores seeded with sample-vault/) and photographs
// them in headless Chromium. Screenshots in this repository must only ever
// come from here, so they can never show a real vault.
//
// Usage: npm run screenshots
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import { launchBrowser, startWebHarness } from "../test/app/web-harness.js";

const outDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../docs/screenshots");
const NOTE = "/app/note/Projects/Walnut%20Coffee%20Table.md";

async function main(): Promise<void> {
  const { browser, reason } = await launchBrowser();
  if (!browser) throw new Error(`cannot take screenshots: ${reason}`);
  mkdirSync(outDir, { recursive: true });
  const harness = await startWebHarness();
  try {
    const shoot = async (name: string, url: string, opts: { width?: number; height?: number; ready?: string; before?: (page: Page) => Promise<void>; signedIn?: boolean } = {}) => {
      const context = await browser.newContext({
        viewport: { width: opts.width ?? 1440, height: opts.height ?? 900 },
        deviceScaleFactor: 2,
        colorScheme: "dark",
      });
      const page = await context.newPage();
      if (opts.signedIn ?? true) {
        await page.addInitScript(() => sessionStorage.setItem("vault.refresh_token", "seed-refresh"));
      }
      await page.goto(`${harness.baseUrl}${url}`);
      if (opts.ready) await page.locator(opts.ready).first().waitFor({ timeout: 15_000 });
      if (opts.before) await opts.before(page);
      await page.waitForTimeout(600);
      await page.screenshot({ path: path.join(outDir, `${name}.png`) });
      await context.close();
      console.log(`wrote docs/screenshots/${name}.png`);
    };

    await shoot("landing", "/", { signedIn: false, ready: ".hero-title" });
    await shoot("app-note", NOTE, { ready: '[data-testid="rail-backlinks"] .rail-card, [data-testid="rail-backlinks"] .rail-empty' });
    await shoot("app-editor", "/app/edit/Projects/Walnut%20Coffee%20Table.md", { ready: "textarea" });
    await shoot("app-tasks", "/app/tasks", { ready: '[data-testid="task-row"], [data-testid="tasks-empty"]' });
    await shoot("app-tags", "/app/tags", { ready: '[data-testid="tag-chip"]' });
    await shoot("app-search", `/app/search?${new URLSearchParams({ q: "walnut", mode: "text" })}`, { ready: '[data-testid="search-results"] > *' });
    await shoot("app-account", "/app/account", { ready: '[data-testid="usage-bar"]' });
    await shoot("app-mobile-note", NOTE, { width: 400, height: 860, ready: '[data-testid="note-title"]' });
  } finally {
    await harness.close();
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
