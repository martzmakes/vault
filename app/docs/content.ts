// Static copy and markup for the docs page (`/docs/`), rendered server-side
// (in Node, by scripts/build-web.ts) into app/docs/index.html's
// <!--CONTENT--> marker, and for `renderLlmsTxt`, which turns the same data
// into the plain-text `/llms.txt` the build also writes. No `document`/
// `window` access here, same rule as app/landing/content.ts: this module
// runs in Node at build time, not in the browser.
//
// Written to meet a client directory's listing requirements (Muse's): a
// public docs URL naming the endpoint, auth flow, scopes per tool, rate
// limits and example prompts, plus a machine-readable `llms.txt` summary.
// Both render from the exact same constants below so the two can never
// drift apart. The support address is deployment configuration
// (SUPPORT_EMAIL, falling back to CONTACT_EMAIL; lib/site.ts): unset, the
// Support section is left out.
import { CLIENTS, EVENTS, TOOL_GROUPS } from "../landing/content.js";
import { vaultMarkSvg } from "../shared/mark.js";
import { escapeHtml } from "../shared/markdown.js";
import { PLANS } from "../../lib/plans.js";
import { SERVER_INSTRUCTIONS } from "../../src/mcp/instructions.js";
import type { SiteSettings } from "../../lib/site.js";

export const WRITE_TOOLS = new Set([
  "write_note",
  "append_note",
  "edit_note",
  "delete_note",
  "move_note",
  "complete_task",
  "create_vault",
  "import_begin",
  "import_commit",
  "export_begin",
  "begin_attachment_upload",
  "write_attachment",
  "delete_attachment",
]);
export const EXAMPLE_PROMPTS = [
  "What did I decide about authentication for the API project, and where is it written down?",
  "List my open tasks under Projects and tick the ones I finished today.",
  "Which notes link to my onboarding checklist?",
  "Summarise everything tagged #meeting from this week.",
  "Create Daily/2026-10-03.md from yesterday's daily note and carry over the unfinished tasks.",
  "Find the note where I compared the two laptops and give me the pros list.",
  "Rename Projects/Old Name.md to Projects/New Name.md and tell me what still links to it.",
  "What are my most used tags?",
  "How much of this month's agent allowance have I used?",
  "Which AI clients are connected to my vault right now?",
];
export const ERROR_ROWS: Array<[code: string, when: string]> = [
  ["INVALID_PATH", "the path is absolute, traverses, or is otherwise malformed"],
  ["NOT_FOUND", "no note at that path"],
  ["ETAG_CONFLICT", "if_match is stale; re-read and retry with currentEtag"],
  ["DESTINATION_EXISTS", "move_note's target already exists"],
  ["HEADING_NOT_FOUND", "read_note's heading is not in the note"],
  ["TASK_MISMATCH", "the line is not a checkbox or its text changed"],
  ["INVALID_CURSOR", "the cursor is malformed or from a different query"],
  ["QUOTA_EXCEEDED", "the month's allowance, storage, per-file size, or egress fair use is used; resetsAt or limit says where"],
  ["RATE_LIMITED", "more than 60 operations in a minute from one client"],
  ["INDEX_UNAVAILABLE", "the index could not be loaded; retry shortly"],
  ["ACCESS_DENIED", "the tenant's data role refused the request"],
  ["UPSTREAM_ERROR", "an AWS service failed; service names it"],
  ["INVALID_ARGUMENT", "a rule the schema cannot express (a .md path, a limit of 1 to 200)"],
  ["VAULT_NOT_FOUND", "the vault argument matches no vault, or none was given and there's no default to fall back to"],
  ["VAULT_EXISTS", "create_vault's name is already used by another vault on this account"],
  ["PLAN_REQUIRED", "the plan has no attachment storage at all (Free is text only)"],
  ["TOO_LARGE", "read_attachment's attachment is over the 4 MB inline cap; use get_attachment_url instead"],
];
export const ICON_512_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="512" height="512"><rect width="32" height="32" rx="7" fill="#E3A64A"></rect><path d="M8.5 9.5 16 22.5 23.5 9.5" fill="none" stroke="#17110A" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"></path></svg>`;

const PROTOCOL_VERSION = "2026-07-28";
const SCOPES = ["mcp:read", "mcp:tools"];

/** All thirty tools, flattened out of TOOL_GROUPS in a stable order. */
function allTools(): Array<{ id: string; desc: string }> {
  return TOOL_GROUPS.flatMap((g) => g.tools);
}

function scopeFor(id: string): "read" | "write" {
  return WRITE_TOOLS.has(id) ? "write" : "read";
}

const MOON_ICON =
  '<svg viewBox="0 0 24 24" width="16" height="16" style="fill:none;stroke:currentColor;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round;"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"></path></svg>';

function renderNav(): string {
  return `
<header class="nav">
  <div class="shell nav-inner">
    <a href="/" class="brand">
      ${vaultMarkSvg(24)}
      <span class="brand-word">vault</span>
    </a>
    <nav class="nav-links">
      <a href="/">Home</a>
      <a href="/docs/">Docs</a>
    </nav>
    <button id="theme-toggle" type="button" class="btn btn-ghost theme-toggle" aria-label="Toggle theme">${MOON_ICON}</button>
    <a href="/app/" class="btn btn-ghost nav-signin">Sign in</a>
  </div>
</header>`;
}

function renderIntro(host: string): string {
  return `
<section class="shell docs-intro">
  <span class="eyebrow">Docs</span>
  <h1 class="section-title">Connect any MCP client to your vault.</h1>
  <p class="section-lede">Everything an AI client (or the person wiring one up) needs: the endpoint, how auth works, every tool and its scope, the limits, and what to ask once connected.</p>
  <p class="section-lede">Prefer plain text? <a href="/llms.txt">https://${escapeHtml(host)}/llms.txt</a> has the same facts in one file.</p>
</section>`;
}

function renderEndpoint(host: string): string {
  const url = `https://${host}/mcp`;
  return `
<section id="endpoint" class="shell docs-section">
  <span class="eyebrow">Endpoint</span>
  <h2 class="section-title">One MCP endpoint.</h2>
  <div class="card docs-card">
    <p><code class="docs-code">${escapeHtml(url)}</code></p>
    <p>Streamable HTTP, protocol version <code>${PROTOCOL_VERSION}</code>.</p>
    <p>Send <code>Accept: application/json, text/event-stream</code> on every request; the server replies in whichever of the two the request needs.</p>
    <p>Discovery documents: <code>/.well-known/oauth-protected-resource</code> and <code>/.well-known/oauth-authorization-server</code>.</p>
  </div>
</section>`;
}

function renderConnect(host: string): string {
  const cards = CLIENTS.map(
    (c) => `
      <div class="connect-card card">
        <div class="connect-card-head">
          <h3 class="connect-card-name">${escapeHtml(c.name)}</h3>
          <span class="connect-card-kind">${escapeHtml(c.kind)}</span>
        </div>
        <p class="connect-card-where">${escapeHtml(c.where)}</p>
        <code class="connect-cmd">${escapeHtml(c.cmd(host))}</code>
      </div>`,
  ).join("");
  return `
<section id="connect" class="shell docs-section">
  <span class="eyebrow">Connect a client</span>
  <h2 class="section-title">Any MCP client, one URL.</h2>
  <div class="connect-grid">${cards}
  </div>
</section>`;
}

function renderAuth(): string {
  return `
<section id="auth" class="shell docs-section">
  <span class="eyebrow">Authentication</span>
  <h2 class="section-title">OAuth 2.1. No API keys to leak.</h2>
  <div class="card docs-card">
    <p>Dynamic client registration and PKCE. Sign-in is an emailed magic link to an allow-listed address — no password, ever.</p>
    <p>A client registers dynamically or presents a client metadata document (CIMD) URL as its client id; either way it ends up with the same OAuth 2.1 flow.</p>
    <p>Refresh tokens rotate on use: each refresh returns a new refresh token, and the one you spent stops working.</p>
    <p>Scopes: ${SCOPES.map((s) => `<code>${escapeHtml(s)}</code>`).join(", ")}. The Scope column below is advisory today: every <code>mcp:tools</code> token can call every tool. Per-client scopes are planned, not built.</p>
  </div>
</section>`;
}

function renderTools(): string {
  const rows = allTools()
    .map((t) => {
      const scope = scopeFor(t.id);
      const chipClass = scope === "write" ? "chip chip-accent" : "chip";
      return `
        <tr>
          <td><code class="tool-id">${escapeHtml(t.id)}</code></td>
          <td>${escapeHtml(t.desc)}</td>
          <td><span class="${chipClass}">${scope}</span></td>
        </tr>`;
    })
    .join("");
  return `
<section id="tools" class="shell docs-section">
  <span class="eyebrow">Tools</span>
  <h2 class="section-title">Thirty tools, each read or write.</h2>
  <div class="card docs-card docs-table-wrap">
    <p>Most tools take an optional <code>vault</code> argument (an id or name from <code>list_vaults</code>); leave it out to use the account's default vault. Import a zip to seed a vault or export one to back it up; both run as a background job you poll with <code>get_job_status</code>. Attachments (non-note files) list, download, upload and delete the same way, gated by plan.</p>
    <table class="docs-table">
      <thead>
        <tr><th>Tool</th><th>What it is for</th><th>Scope</th></tr>
      </thead>
      <tbody>${rows}
      </tbody>
    </table>
  </div>
</section>`;
}

function renderLimits(): string {
  return `
<section id="limits" class="shell docs-section">
  <span class="eyebrow">Limits</span>
  <h2 class="section-title">Fair use by plan.</h2>
  <div class="card docs-card">
    <ul class="docs-list">
      <li>Free: ${PLANS.free.monthlyAgentOperations.toLocaleString("en-US")} agent operations a month.</li>
      <li>Personal: ${PLANS.personal.monthlyAgentOperations.toLocaleString("en-US")} agent operations a month.</li>
      <li>Pro: ${PLANS.pro.monthlyAgentOperations.toLocaleString("en-US")} agent operations a month.</li>
      <li>${PLANS.free.operationsPerMinute} operations a minute per client, on every plan.</li>
      <li>Humans are never metered: Vault's own web app is never counted against these limits, only AI clients calling tools.</li>
    </ul>
  </div>
</section>`;
}

function renderIndex(): string {
  return `
<section id="index" class="shell docs-section">
  <span class="eyebrow">Index</span>
  <h2 class="section-title">Writes save immediately; the index catches up.</h2>
  <div class="card docs-card">
    <p>Files save immediately, but search, links, tags and tasks read from an index that can lag a write by up to a minute.</p>
    <p>Call <code>get_index_status</code> to tell whether a note's latest saved version is searchable yet.</p>
  </div>
</section>`;
}

function renderEvents(): string {
  const { specUrl, specLabel, methods, event } = EVENTS;
  const methodList = methods.map((m) => `<code>${escapeHtml(m)}</code>`).join(", ");
  const fieldList = event.fields.map((f) => `<code>${escapeHtml(f)}</code>`).join(", ");
  const filterList = event.filters.map((f) => `<code>${escapeHtml(f)}</code>`).join(" and ");
  return `
<section id="events" class="shell docs-section">
  <span class="eyebrow">Events</span>
  <h2 class="section-title">Subscribe to changes; Vault pushes them.</h2>
  <div class="card docs-card">
    <p>Vault implements <a href="${escapeHtml(specUrl)}" rel="noopener" target="_blank">${escapeHtml(specLabel)}</a>: ${methodList} on the same authenticated endpoint, advertised as <code>events: {}</code> in the server's capabilities.</p>
    <p>One event, <code>${escapeHtml(event.name)}</code>, fires after a note is ${event.kinds.slice(0, -1).join(", ")} or ${event.kinds[event.kinds.length - 1]} by any client or by the web app, once the index has caught up. Its payload carries ${fieldList}; read the full note with <code>read_note</code>. Subscriptions take ${filterList} as filters.</p>
    <p>Delivery is a webhook: pass <code>delivery.mode: "webhook"</code>, a public HTTPS <code>delivery.url</code> and a <code>whsec_</code> secret. Vault verifies the callback with a signed challenge before the first event, signs every delivery per Standard Webhooks (<code>webhook-id</code>, <code>webhook-timestamp</code>, <code>webhook-signature</code>, <code>X-MCP-Subscription-Id</code>), caps bodies at 256 KiB and never retries a <code>410</code> or <code>413</code>. Events are not replayable yet, so <code>cursor</code> is always null; re-subscribe before <code>refreshBefore</code> to keep a subscription alive.</p>
  </div>
</section>`;
}

function renderErrors(): string {
  const rows = ERROR_ROWS.map(
    ([code, when]) => `
        <tr>
          <td><code>${escapeHtml(code)}</code></td>
          <td>${escapeHtml(when)}</td>
        </tr>`,
  ).join("");
  return `
<section id="errors" class="shell docs-section">
  <span class="eyebrow">Errors</span>
  <h2 class="section-title">Error codes.</h2>
  <div class="card docs-card docs-table-wrap">
    <table class="docs-table">
      <thead><tr><th>Code</th><th>When</th></tr></thead>
      <tbody>${rows}
      </tbody>
    </table>
  </div>
</section>`;
}

function renderPrompts(): string {
  const items = EXAMPLE_PROMPTS.map((p) => `<li data-testid="example-prompt">${escapeHtml(p)}</li>`).join("");
  return `
<section id="prompts" class="shell docs-section">
  <span class="eyebrow">Example prompts</span>
  <h2 class="section-title">What to ask, once connected.</h2>
  <ul class="docs-list">${items}
  </ul>
</section>`;
}

function renderSupport(supportEmail: string | undefined): string {
  if (!supportEmail) return "";
  const email = escapeHtml(supportEmail);
  return `
<section id="support" class="shell docs-section">
  <span class="eyebrow">Support</span>
  <h2 class="section-title">Need help?</h2>
  <div class="card docs-card">
    <p>Email ${email} if a client won't connect or something looks wrong. <a href="mailto:${email}">${email}</a></p>
  </div>
</section>`;
}

function renderDocsFooter(): string {
  return `
<footer class="footer docs-footer">
  <div class="shell footer-inner">
    <div class="footer-brand">
      ${vaultMarkSvg(20)}
      <span class="brand-word">vault</span>
    </div>
    <span class="footer-credit">built by <span class="footer-credit-mono">martz<span class="footer-blink">m</span>akes</span></span>
    <nav class="footer-nav">
      <a href="/llms.txt">llms.txt</a>
      <a href="/">Home</a>
    </nav>
  </div>
</footer>`;
}

/** Renders the full docs page body (nav through footer) for the given public host and optional site links. */
export function renderDocsPage(host: string, site: SiteSettings = {}): string {
  return [
    renderNav(),
    renderIntro(host),
    renderEndpoint(host),
    renderConnect(host),
    renderAuth(),
    renderTools(),
    renderLimits(),
    renderIndex(),
    renderEvents(),
    renderErrors(),
    renderPrompts(),
    renderSupport(site.supportEmail),
    renderDocsFooter(),
  ]
    .filter(Boolean)
    .join("\n");
}

/** Renders the same facts as /llms.txt: Markdown-flavoured plain text, LF only, never escaped. */
export function renderLlmsTxt(host: string): string {
  const endpoint = `https://${host}/mcp`;
  const toolLines = allTools()
    .map((t) => `- ${t.id} (${scopeFor(t.id)}): ${t.desc}`)
    .join("\n");
  const promptLines = EXAMPLE_PROMPTS.map((p) => `- "${p}"`).join("\n");

  return [
    "# Vault",
    "",
    "Vault is a persistent, portable Markdown knowledge store that AI clients read and update over MCP, the same notes a person edits directly.",
    "",
    "## Endpoint",
    `${endpoint} - streamable HTTP, protocol version ${PROTOCOL_VERSION}.`,
    "Discovery documents: /.well-known/oauth-protected-resource and /.well-known/oauth-authorization-server.",
    "Send Accept: application/json, text/event-stream on every request.",
    "",
    "## Authentication",
    `OAuth 2.1 with dynamic client registration and PKCE. Sign-in is an emailed magic link to an allow-listed address. Scopes: ${SCOPES.join(", ")}.`,
    "A client registers dynamically or presents a client metadata document (CIMD) URL as its client id.",
    "Refresh tokens rotate on use: each refresh returns a new refresh token and the spent one stops working.",
    "The scope on each tool below is advisory today: every mcp:tools token can call every tool. Per-client scopes are planned, not built.",
    "",
    "## Tools",
    "Most tools take an optional vault argument (an id or name from list_vaults); leave it out to use the account's default vault. Import a zip to seed a vault or export one to back it up; both run as a background job you poll with get_job_status.",
    toolLines,
    "",
    "## Limits",
    `Free: ${PLANS.free.monthlyAgentOperations.toLocaleString("en-US")} agent operations a month. Personal: ${PLANS.personal.monthlyAgentOperations.toLocaleString("en-US")} agent operations a month. Pro: ${PLANS.pro.monthlyAgentOperations.toLocaleString("en-US")} agent operations a month. ${PLANS.free.operationsPerMinute} operations a minute per client on every plan.`,
    "Humans are never metered: Vault's own web app is never counted against these limits, only AI clients calling tools.",
    "",
    "## Events",
    `${EVENTS.methods.join(", ")} implement ${EVENTS.specUrl} on the same endpoint.`,
    `One event, ${EVENTS.event.name} (${EVENTS.event.kinds.join(", ")}), filtered by ${EVENTS.event.filters.join(" or ")}; payload fields: ${EVENTS.event.fields.join(", ")}. Webhook delivery signed per Standard Webhooks; not replayable (cursor is null).`,
    "",
    "## Example prompts",
    promptLines,
    "",
    "## Instructions for models",
    SERVER_INSTRUCTIONS,
    "",
    "## Links",
    `https://${host}/docs/`,
    `https://${host}/`,
    "",
  ].join("\n");
}
