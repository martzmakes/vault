// Restyled OAuth Lambda pages (Vault tokens). These tests pin the form
// skeleton (every form/input/button/a tag, attributes verbatim) so a future
// visual edit can't silently drop a field name, action URL or hidden input —
// those are security-relevant (src/oauth/handler.ts owns the actual checks;
// this file only renders markup). They also check the shared layout wiring
// (tokens inlined, theme boot script present) and that user-supplied text is
// escaped.
import { describe, expect, it } from "vitest";
import {
  renderConsentPage,
  renderEmailSentPage,
  renderExpiredLinkPage,
  renderInvalidRequestPage,
  renderPrivateVaultPage,
  renderSignInPage,
} from "../../src/oauth/pages.js";

// senderAddress() reads this lazily (per render call), not at module load.
process.env.SES_FROM_ADDRESS = "Vault <no-reply@example.com>";
// requestAccessLink() reads CONTACT_EMAIL the same way; one test below unsets it.
process.env.CONTACT_EMAIL = "hello@example.com";

/** Extracts every <form>, <input>, <button> and <a> opening tag, attributes
 * verbatim and in source order, dropping everything else (inner text,
 * closing tags, other elements) — a compact fingerprint of a page's forms. */
function formSkeleton(html: string): string {
  const matches = html.match(/<(?:form|input|button|a)\b[^>]*>/gi) ?? [];
  return matches.join("\n");
}

describe("renderSignInPage", () => {
  const html = renderSignInPage({ clientName: "Claude", redirectHost: "claude.ai", requestId: "req-123" });

  it("has the expected form skeleton", () => {
    expect(formSkeleton(html)).toMatchInlineSnapshot(`
      "<form method="POST" action="/oauth/email">
      <input type="hidden" name="oauth_code" value="req-123" />
      <input id="email" name="email" type="email" required autocomplete="email" placeholder="you@example.com" class="input" />
      <button type="submit" class="btn-primary" style="margin-top:12px;">
      <a href="mailto:hello@example.com" class="link">"
    `);
  });

  it("posts to /oauth/email with the oauth_code and email fields", () => {
    expect(html).toContain('action="/oauth/email"');
    expect(html).toContain('name="oauth_code" value="req-123"');
    expect(html).toContain('name="email"');
    expect(html).toContain('type="email"');
  });

  it("carries the vault tokens and theme boot script", () => {
    expect(html).toContain("--accent");
    expect(html).toContain("vault.theme");
  });

  it("has no external resources", () => {
    expect(html).not.toContain('src="http');
    expect(html).not.toContain('href="http');
  });

  it("escapes a hostile client name", () => {
    // The page legitimately contains a real <script> tag (the theme boot
    // script), so assert on the specific injected payload, not on "<script>"
    // appearing anywhere in the document.
    const hostile = renderSignInPage({ clientName: "<script>alert(1)</script>", redirectHost: "claude.ai", requestId: "r" });
    expect(hostile).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(hostile).not.toContain("<script>alert(1)");
  });
});

describe("renderConsentPage", () => {
  const html = renderConsentPage({
    clientName: "Claude",
    redirectHost: "claude.ai",
    email: "owner@example.com",
    requestId: "req-123",
    csrfToken: "csrf-abc",
  });

  it("has the expected form skeleton", () => {
    expect(formSkeleton(html)).toMatchInlineSnapshot(`
      "<form method="POST" action="/oauth/approve">
      <input type="hidden" name="oauth_code" value="req-123" />
      <input type="hidden" name="csrf_token" value="csrf-abc" />
      <button type="submit" name="decision" value="deny" class="btn-secondary">
      <button type="submit" name="decision" value="approve" class="btn-primary">"
    `);
  });

  it("posts to /oauth/approve with oauth_code, csrf_token and both decision buttons", () => {
    expect(html).toContain('action="/oauth/approve"');
    expect(html).toContain('name="oauth_code" value="req-123"');
    expect(html).toContain('name="csrf_token" value="csrf-abc"');
    expect(html).toContain('name="decision" value="approve"');
    expect(html).toContain('name="decision" value="deny"');
  });

  it("renders the permissions as a static list (no write-scope toggle)", () => {
    expect(html).toContain("Read notes");
    expect(html).toContain("required");
    expect(html).toContain("Write notes");
    expect(html).not.toContain("toggleWrite");
    expect(html).not.toContain('type="checkbox"');
  });

  it("carries the vault tokens and theme boot script, no external resources", () => {
    expect(html).toContain("--accent");
    expect(html).toContain("vault.theme");
    expect(html).not.toContain('src="http');
    expect(html).not.toContain('href="http');
  });

  it("escapes a hostile client name", () => {
    const hostile = renderConsentPage({
      clientName: "<script>evil</script>",
      redirectHost: "claude.ai",
      email: "owner@example.com",
      requestId: "r",
      csrfToken: "c",
    });
    expect(hostile).toContain("&lt;script&gt;evil&lt;/script&gt;");
    expect(hostile).not.toContain("<script>evil");
  });
});

describe("renderEmailSentPage", () => {
  const html = renderEmailSentPage("owner@example.com");

  it("has the expected form skeleton (no resend button)", () => {
    expect(formSkeleton(html)).toMatchInlineSnapshot(`"<a href="/" class="link" onclick="if(history.length!==1){history.back();return false}">"`);
  });

  it("shows the email and the configured sender address, not a resend affordance", () => {
    expect(html).toContain("owner@example.com");
    expect(html).toContain("no-reply@example.com");
    expect(html).not.toContain("Resend");
    expect(html).not.toContain("resend");
  });

  it("carries the vault tokens and theme boot script, no external resources", () => {
    expect(html).toContain("--accent");
    expect(html).toContain("vault.theme");
    expect(html).not.toContain('src="http');
    expect(html).not.toContain('href="http');
  });

  it("escapes a hostile email", () => {
    const hostile = renderEmailSentPage("<script>@example.com");
    expect(hostile).toContain("&lt;script&gt;@example.com");
    expect(hostile).not.toContain("<script>@example.com");
  });
});

describe("renderPrivateVaultPage", () => {
  it("has the expected form skeleton with an email", () => {
    const html = renderPrivateVaultPage("sam@example.com");
    expect(formSkeleton(html)).toMatchInlineSnapshot(`
      "<a href="/" class="btn-secondary" onclick="if(history.length!==1){history.back();return false}">
      <a href="mailto:hello@example.com" class="link">"
    `);
    expect(html).toContain("sam@example.com");
  });

  it("renders without an email too", () => {
    const html = renderPrivateVaultPage();
    expect(html).toContain("This vault is private");
  });

  it("carries the vault tokens and theme boot script, no external resources", () => {
    const html = renderPrivateVaultPage("sam@example.com");
    expect(html).toContain("--accent");
    expect(html).toContain("vault.theme");
    expect(html).not.toContain('src="http');
    expect(html).not.toContain('href="http');
  });

  it("escapes a hostile email", () => {
    const hostile = renderPrivateVaultPage("<script>@example.com");
    expect(hostile).toContain("&lt;script&gt;@example.com");
    expect(hostile).not.toContain("<script>@example.com");
  });

  it("escapes the email exactly once (body and top bar)", () => {
    const html = renderPrivateVaultPage("o'neil&co@example.com");
    expect(html).toContain('<span class="topbar-email">o&#39;neil&amp;co@example.com</span>');
    expect(html).not.toContain("&amp;amp;");
    expect(html).not.toContain("&amp;#39;");
  });
});

describe('"Use a different email" never links to a bare /oauth/authorize', () => {
  it("goes back to the sign-in page instead (a bare authorize URL is a JSON error)", () => {
    for (const html of [renderEmailSentPage("a@example.com"), renderPrivateVaultPage("a@example.com")]) {
      expect(html).not.toContain('href="/oauth/authorize"');
      expect(html).toContain("history.back()");
    }
  });
});

describe("renderExpiredLinkPage", () => {
  const html = renderExpiredLinkPage();

  it("has the expected form skeleton (no resend button, Back to Vault)", () => {
    expect(formSkeleton(html)).toMatchInlineSnapshot(`"<a href="/" class="btn-secondary">"`);
  });

  it("links back to / and has no resend affordance (no email known server-side)", () => {
    expect(html).toContain('href="/"');
    expect(html).not.toContain("Resend");
  });

  it("exposes the error code for tests/observability", () => {
    expect(html).toContain('data-error="invalid_grant"');
  });

  it("carries the vault tokens and theme boot script, no external resources", () => {
    expect(html).toContain("--accent");
    expect(html).toContain("vault.theme");
    expect(html).not.toContain('src="http');
    expect(html).not.toContain('href="http');
  });
});

describe("renderInvalidRequestPage", () => {
  const html = renderInvalidRequestPage({ error: "invalid_request", description: "redirect_uri not registered" });

  it("has the expected form skeleton (Back to Vault)", () => {
    expect(formSkeleton(html)).toMatchInlineSnapshot(`"<a href="/" class="btn-secondary">"`);
  });

  it("links back to /", () => {
    expect(html).toContain('href="/"');
  });

  it("shows the error and description in the pre block and as data-error", () => {
    expect(html).toContain('data-error="invalid_request"');
    expect(html).toContain("invalid_request");
    expect(html).toContain("redirect_uri not registered");
  });

  it("carries the vault tokens and theme boot script, no external resources", () => {
    expect(html).toContain("--accent");
    expect(html).toContain("vault.theme");
    expect(html).not.toContain('src="http');
    expect(html).not.toContain('href="http');
  });

  it("escapes a hostile error/description", () => {
    // As above: a real <script> tag (theme boot) is always present, so check
    // the specific injected payload rather than "<script>" in general.
    const hostile = renderInvalidRequestPage({ error: "<script>alert(1)</script>", description: "<img onerror=1>" });
    expect(hostile).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(hostile).toContain("&lt;img onerror=1&gt;");
    expect(hostile).not.toContain("<script>alert(1)");
    expect(hostile).not.toContain("<img onerror=1>");
  });
});

describe("Request access links without CONTACT_EMAIL", () => {
  it("leaves the link out of the sign-in and private-vault pages instead of naming an address", () => {
    const saved = process.env.CONTACT_EMAIL;
    delete process.env.CONTACT_EMAIL;
    try {
      const signIn = renderSignInPage({ clientName: "Claude", redirectHost: "claude.ai", requestId: "req-123" });
      expect(signIn).toContain('<p class="hint">Vault is private while in beta.</p>');
      expect(signIn).not.toContain("mailto:");
      const privatePage = renderPrivateVaultPage("sam@example.com");
      expect(privatePage).toContain("This vault is private");
      expect(privatePage).not.toContain("mailto:");
      expect(privatePage).not.toContain("Request access");
    } finally {
      process.env.CONTACT_EMAIL = saved;
    }
  });
});
