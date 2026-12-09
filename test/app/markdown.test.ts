import { describe, expect, it } from "vitest";
import { formatBytes, renderMarkdownBody, resolveWikilinkTarget, slugifyHeading } from "../../app/shared/markdown.js";
import type { VaultLink } from "../../app/shared/types.js";

describe("shared markdown", () => {
  it("gives headings stable ids and dedupes repeats", () => {
    const html = renderMarkdownBody("# Finishing\n\n## Wipe-on Poly\n\n## Wipe-on Poly\n");
    expect(html).toContain('<h1 id="finishing">');
    expect(html).toContain('<h2 id="wipe-on-poly">');
    expect(html).toContain('<h2 id="wipe-on-poly-2">');
    expect(slugifyHeading("  Wood Species: Notes! ")).toBe("wood-species-notes");
  });
  it("renders wikilinks with target and heading data attributes", () => {
    const html = renderMarkdownBody("See [[Wood Species Notes#Walnut|walnut]].");
    expect(html).toContain('class="wikilink"');
    expect(html).toContain('data-target="Wood Species Notes"');
    expect(html).toContain('data-heading="Walnut"');
    expect(html).toContain(">walnut<");
  });
  it("resolves a link through the note's resolved links", () => {
    const links: VaultLink[] = [{ target: "Finishing", heading: null, embed: false, resolved: "Resources/Finishing.md" }];
    expect(resolveWikilinkTarget("Finishing", "", links)).toBe("Resources/Finishing.md");
  });

  it("renders an image embed as an <img> with no src yet, using the alias or basename as alt (attachments)", () => {
    const html = renderMarkdownBody("![[Files/map.png]]\n\n![[Files/map.png|Shop layout]]");
    expect(html).toContain('<img class="embed-image" data-attachment="Files/map.png" alt="map.png">');
    expect(html).toContain('<img class="embed-image" data-attachment="Files/map.png" alt="Shop layout">');
    expect(html).not.toContain("attachment-chip");
  });

  it("renders a non-image embed and a plain wikilink to an attachment as attachment-link buttons (attachments)", () => {
    const html = renderMarkdownBody("![[Notes/Minutes.pdf]]\n\nSee [[Notes/Minutes.pdf]] for details.");
    expect(html).toContain('<button type="button" class="attachment-link" data-attachment="Notes/Minutes.pdf">\u{1F4CE} Minutes.pdf</button>');
    expect(html).not.toContain("attachment-chip");
    expect(html).not.toContain('class="wikilink" data-target="Notes/Minutes.pdf"');
  });

  it("still renders a note embed/wikilink (no extension, or .md) as an ordinary wikilink button", () => {
    const html = renderMarkdownBody("![[Finishing]] and [[Finishing.md]]");
    expect(html).toContain('<button type="button" class="wikilink embed-link" data-target="Finishing" data-heading="">⤵ Finishing</button>');
    expect(html).toContain('<button type="button" class="wikilink" data-target="Finishing.md" data-heading="">Finishing.md</button>');
  });
});

describe("formatBytes", () => {
  it("formats bytes, KB, MB and GB", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
    expect(formatBytes(1024 * 1024 * 1024)).toBe("1.0 GB");
    expect(formatBytes(12.4 * 1024 * 1024)).toBe("12 MB");
  });
});
