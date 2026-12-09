// HTML pages served by the OAuth Lambda (src/oauth/handler.ts), restyled
// with the Vault design tokens (docs/web-app.md).
// This module only renders markup — every form field name, hidden
// input, action URL and status code is owned by handler.ts, which is what
// actually enforces the security properties (CSRF, allow-list, redirect
// validation, single-use codes, …). Nothing here changes that; this file
// never reads `process.env` for anything except the sender address shown on
// the "check your email" page and the optional CONTACT_EMAIL behind the
// "Request access" links (left out when unset).
//
// Bundled by esbuild into the Lambda (Node), so this module must never touch
// `document`/`window` — same constraint as `app/shared/theme.ts` and
// `app/shared/mark.ts`, which it imports.
import { FAVICON_SVG, VAULT_TOKENS_CSS } from "../generated/vault-tokens.js";
import { THEME_BOOT_SCRIPT } from "../../app/shared/theme.js";
import { vaultMarkSvg } from "../../app/shared/mark.js";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** The address part of SES_FROM_ADDRESS ("Vault <no-reply@example.com>"
 * -> "no-reply@example.com"), for copy that names the real sender. Falls
 * back to the whole value if it isn't in display-name form. */
function senderAddress(): string {
  const raw = process.env.SES_FROM_ADDRESS || "";
  const match = /<([^>]+)>/.exec(raw);
  return match ? match[1] : raw;
}

/** The deployment's CONTACT_EMAIL as a "Request access" mailto link, or ""
 * when it is unset, so a deployment without a public inbox shows no link. */
function requestAccessLink(prefix: string): string {
  const address = (process.env.CONTACT_EMAIL || "").trim();
  return address ? `${prefix}<a href="mailto:${escapeHtml(address)}" class="link">Request access</a>` : "";
}

/** "Use a different email": these pages are the response to the sign-in
 * form's POST, so the sign-in page (GET /oauth/authorize with the client's
 * full query) is the previous history entry — going back re-renders it with a
 * fresh request. A bare `/oauth/authorize` link has none of the client's
 * parameters and only yields the JSON "client_id is required" error. With no
 * history (the page was opened from a magic link in a new tab) the link falls
 * back to its href, the landing page. */
const BACK_TO_SIGN_IN_ONCLICK = "if(history.length!==1){history.back();return false}";

const FAVICON_HREF = `data:image/svg+xml,${encodeURIComponent(FAVICON_SVG)}`;

const PAGE_CSS = `
  .topbar { height:56px; display:flex; align-items:center; gap:10px; padding:0 20px; flex:none; }
  .topbar .wordmark { font-family:var(--font-mono); font-weight:600; font-size:15px; }
  .topbar .topbar-email { margin-left:auto; font-size:12px; color:var(--fg-3); font-family:var(--font-mono); }
  body { display:flex; flex-direction:column; min-height:100vh; }
  main { flex:1; display:flex; align-items:center; justify-content:center; padding:20px; }
  .col { width:100%; max-width:360px; display:flex; flex-direction:column; gap:20px; }
  h2 { margin:0; font-size:24px; font-weight:600; letter-spacing:-0.02em; }
  .sub { margin:0; font-size:14px; line-height:1.55; color:var(--fg-2); }
  .hint { margin:0; font-size:13px; color:var(--fg-3); line-height:1.5; }
  .hint strong { color:var(--fg-1); font-weight:500; }
  .link { color:var(--fg-2); text-decoration:underline; text-underline-offset:3px; }
  .label { display:block; font-size:13px; font-weight:500; color:var(--fg-2); margin-bottom:6px; }
  .input { height:40px; width:100%; padding:0 12px; background:var(--surface-1); border:1px solid var(--line-2);
    border-radius:6px; color:var(--fg-1); font-size:15px; font-family:var(--font-sans); outline:none; }
  .input:focus { border-color:var(--accent); box-shadow:0 0 0 3px var(--accent-soft); }
  .btn-primary, .btn-secondary { height:40px; width:100%; border-radius:6px; font-size:14px; cursor:pointer;
    font-family:var(--font-sans); display:grid; place-items:center; text-decoration:none; box-sizing:border-box; }
  .btn-primary { background:var(--accent); color:var(--bg-0); border:0; font-size:15px; font-weight:600; }
  .btn-primary:hover { background:var(--accent-hover); }
  .btn-secondary { background:var(--surface-1); color:var(--fg-1); border:1px solid var(--line-2); }
  .btn-secondary:hover { border-color:var(--line-3); }
  .btn-row { display:grid; grid-template-columns:1fr 1fr; gap:10px; }
  .icon-tile { width:44px; height:44px; border:1px solid var(--line-2); border-radius:8px; display:grid;
    place-items:center; background:var(--surface-1); color:var(--fg-2); }
  .icon-tile.warn { color:var(--warn); background:var(--warn-soft); }
  .icon-tile.danger { color:var(--danger); background:var(--danger-soft); }
  dl.meta { margin:0; display:grid; grid-template-columns:auto 1fr; gap:8px 16px; font-size:13px;
    border:1px solid var(--line-2); border-radius:8px; padding:12px 14px; background:var(--surface-1); }
  dl.meta dt { color:var(--fg-3); }
  dl.meta dd { margin:0; color:var(--fg-1); }
  .perms { display:flex; flex-direction:column; gap:2px; }
  .perms-label { font-size:13px; font-weight:500; color:var(--fg-2); margin-bottom:4px; }
  .perm-row { display:flex; gap:10px; align-items:flex-start; padding:6px 0; }
  .perm-check { flex:none; width:16px; height:16px; margin-top:2px; border-radius:4px; display:grid;
    place-items:center; font-size:11px; line-height:1; color:var(--bg-0); }
  .perm-check.required { background:var(--fg-4); }
  .perm-check.on { background:var(--accent); }
  .perm-title { font-size:14px; }
  .perm-note { font-size:12px; color:var(--fg-3); }
  .perm-sub { display:block; font-size:12px; color:var(--fg-3); }
  pre.error { margin:0; font-family:var(--font-mono); font-size:12px; line-height:1.7; color:var(--fg-2);
    background:var(--surface-1); border:1px solid var(--line-2); border-radius:6px; padding:12px 14px; white-space:pre-wrap; }
  pre.error .k { color:var(--fg-3); }
  pre.error .err { color:var(--danger); }
`;

function layout(args: { title: string; body: string; email?: string }): string {
  const title = escapeHtml(args.title);
  const emailBadge = args.email
    ? `<span class="topbar-email">${escapeHtml(args.email)}</span>`
    : "";
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<link rel="icon" href="${FAVICON_HREF}" />
<style>${VAULT_TOKENS_CSS}${PAGE_CSS}</style>
<script>${THEME_BOOT_SCRIPT}</script>
</head><body>
<div class="topbar">${vaultMarkSvg(22)}<span class="wordmark">vault</span>${emailBadge}</div>
<main><div class="col">
${args.body}
</div></main>
</body></html>`;
}

export function renderSignInPage(args: { clientName: string; redirectHost: string; requestId: string }): string {
  const client = escapeHtml(args.clientName);
  const requestId = escapeHtml(args.requestId);
  const body = `<div>
  <h2>Sign in to Vault</h2>
  <p class="sub">We'll email you a one-time link. No password. ${client} wants to access your vault (redirecting to ${escapeHtml(args.redirectHost)}).</p>
</div>
<form method="POST" action="/oauth/email">
<input type="hidden" name="oauth_code" value="${requestId}" />
<label class="label" for="email">Email</label>
<input id="email" name="email" type="email" required autocomplete="email" placeholder="you@example.com" class="input" />
<button type="submit" class="btn-primary" style="margin-top:12px;">Email me a link</button>
</form>
<p class="hint">Vault is private while in beta.${requestAccessLink(" ")}</p>`;
  return layout({ title: `Sign in to Vault`, body });
}

export function renderConsentPage(args: {
  clientName: string;
  redirectHost: string;
  email: string;
  requestId: string;
  csrfToken: string;
}): string {
  const client = escapeHtml(args.clientName);
  const host = escapeHtml(args.redirectHost);
  const email = escapeHtml(args.email);
  const requestId = escapeHtml(args.requestId);
  const csrfToken = escapeHtml(args.csrfToken);
  const body = `<div>
  <h2>${client} wants to access your vault</h2>
</div>
<dl class="meta">
  <dt>Client</dt><dd>${client}</dd>
  <dt>Redirects to</dt><dd>${host}</dd>
  <dt>Signed in as</dt><dd>${email}</dd>
</dl>
<div class="perms">
  <span class="perms-label">It will be able to</span>
  <div class="perm-row">
    <span class="perm-check required">&#10003;</span>
    <span><span class="perm-title">Read notes <span class="perm-note">&middot; required</span></span><span class="perm-sub">List, read, search, links, and ask</span></span>
  </div>
  <div class="perm-row">
    <span class="perm-check on">&#10003;</span>
    <span><span class="perm-title">Write notes</span><span class="perm-sub">Create, edit, move, and delete</span></span>
  </div>
</div>
<form method="POST" action="/oauth/approve">
<input type="hidden" name="oauth_code" value="${requestId}" />
<input type="hidden" name="csrf_token" value="${csrfToken}" />
<div class="btn-row">
<button type="submit" name="decision" value="deny" class="btn-secondary">Deny</button>
<button type="submit" name="decision" value="approve" class="btn-primary">Approve</button>
</div>
</form>
<p class="hint">Only approve if you started this from ${client}. Revoke anytime in Settings &rarr; Connected clients.</p>`;
  return layout({ title: `${args.clientName} wants to access your vault`, body, email: args.email });
}

export function renderEmailSentPage(email: string): string {
  const escaped = escapeHtml(email);
  const sender = escapeHtml(senderAddress());
  const body = `<span class="icon-tile">&#9993;</span>
<div>
  <h2>Check your email</h2>
  <p class="sub">We sent a sign-in link to <strong>${escaped}</strong>. It works once and expires in 15 minutes.</p>
</div>
<p class="hint">Nothing after a minute? Check spam for mail from <strong>${sender}</strong>.</p>
<a href="/" class="link" onclick="${BACK_TO_SIGN_IN_ONCLICK}">Use a different email</a>`;
  return layout({ title: "Check your email", body });
}

export function renderPrivateVaultPage(email?: string): string {
  const escaped = email ? escapeHtml(email) : undefined;
  const whoText = escaped ? `<strong>${escaped}</strong> isn't` : "This email address isn't";
  const body = `<span class="icon-tile">&#128274;</span>
<div>
  <h2>This vault is private</h2>
  <p class="sub">${whoText} on the access list. Vault is single-user while in beta, so there's nothing to sign in to yet.</p>
</div>
<a href="/" class="btn-secondary" onclick="${BACK_TO_SIGN_IN_ONCLICK}">Use a different email</a>${requestAccessLink("\n")}`;
  // layout() escapes the top-bar email itself; pass the raw value so it isn't escaped twice.
  return layout({ title: "This vault is private", body, email });
}

export function renderExpiredLinkPage(): string {
  const body = `<span class="icon-tile warn">&#8635;</span>
<div>
  <h2>This link has expired</h2>
  <p class="sub">Sign-in links work once and expire after 15 minutes. This one was already used or is too old.</p>
</div>
<a href="/" class="btn-secondary">Back to Vault</a>`;
  return layout({ title: "This link has expired", body }).replace(
    "<body>",
    '<body data-error="invalid_grant">'
  );
}

export function renderInvalidRequestPage(args: { error: string; description: string }): string {
  const error = escapeHtml(args.error);
  const description = escapeHtml(args.description);
  const body = `<span class="icon-tile danger">&#9888;</span>
<div>
  <h2>Invalid authorization request</h2>
  <p class="sub">The client sent a request Vault can't accept, so nothing was shared. Close this tab and reconnect from your client.</p>
</div>
<pre class="error"><span class="k">error</span>   <span class="err">${error}</span>
<span class="k">detail</span>  ${description}</pre>
<a href="/" class="btn-secondary">Back to Vault</a>`;
  return layout({ title: "Invalid authorization request", body }).replace(
    "<body>",
    `<body data-error="${error}">`
  );
}
