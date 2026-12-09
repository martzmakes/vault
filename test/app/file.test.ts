import { describe, expect, it } from "vitest";
import { previewHtml } from "../../app/web/views/file.js";

describe("previewHtml (attachments file view)", () => {
  it("renders an image as a plain <img>", () => {
    const html = previewHtml("https://s3.test/a.png", "image/png");
    expect(html).toContain("<img");
    expect(html).toContain('src="https://s3.test/a.png"');
  });

  it("does not sandbox the PDF <iframe>: a sandboxed frame blocks the browser's PDF viewer (Chrome renders " +
    "a blocked page); safety comes from get_attachment_url pinning the response type to application/pdf " +
    "(see the downloadResponseOverrides tests in test/mcp/tools.test.ts)", () => {
    const html = previewHtml("https://s3.test/report.pdf", "application/pdf");
    expect(html).toContain("<iframe");
    expect(html).toContain('src="https://s3.test/report.pdf"');
    expect(html).not.toMatch(/\bsandbox\b/);
  });

  it("renders audio and video with their own elements, not an iframe", () => {
    expect(previewHtml("https://s3.test/a.mp3", "audio/mpeg")).toContain("<audio");
    expect(previewHtml("https://s3.test/a.mp4", "video/mp4")).toContain("<video");
  });

  it("falls back to a no-preview message for an unrecognized content type", () => {
    expect(previewHtml("https://s3.test/a.bin", "application/octet-stream")).toContain("No preview");
  });
});
