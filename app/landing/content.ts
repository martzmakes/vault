// Static copy and markup for the landing page (`/`), rendered server-side
// (in Node, by scripts/build-web.ts) into app/landing/index.html's
// <!--CONTENT--> marker. No `document`/`window` access here, same rule as
// app/shared/theme.ts and app/shared/mark.ts: this module runs in Node at
// build time, not in the browser.
//
// Redesigned 2026-12: one fixed look (alternating dark and paper sections, styled by
// app/landing/home.css), far shorter copy, and a new positioning: one
// Markdown notebook that all your AI assistants share. Copy rules:
//   - The product name lives in PRODUCT_NAME only, so a rename is one edit.
//   - Working clients named on the page: Claude, ChatGPT and Codex. Muse
//     appears once, as "in progress". Nothing unshipped (audit trail,
//     per-client permissions, restore, sync) is presented as available.
//   - Plan limits are read from lib/plans.ts (PLANS), never retyped; only
//     the prices, which live in docs/pricing.md and not in code, are
//     literals here. Billing is not live, so every plan CTA is the waitlist.
//   - The source link is deployment configuration (REPO_URL, lib/site.ts).
//     Unset, the page names the licence and says the source release is in
//     preparation instead of linking a repository visitors cannot open.
//   - Contact addresses are deployment configuration too (CONTACT_EMAIL);
//     unset, the footer's Contact link and the waitlist's fallback address
//     are left out. Nothing here names one deployment's addresses.
//   - Write attribution (read_note's writtenBy) and the if_match version
//     check (ETAG_CONFLICT) are real tool behaviour in src/mcp/tools.ts.
//
// EVENTS, TOOL_GROUPS and CLIENTS stay exported from here because
// app/docs/content.ts renders the docs page and llms.txt from them.
import { vaultMarkSvg } from "../shared/mark.js";
import { GB, MB, PLANS, type Entitlements } from "../../lib/plans.js";
import type { SiteSettings } from "../../lib/site.js";

/** The product name, in one place: every rendered mention reads it from here. */
export const PRODUCT_NAME = "Vault";

export interface Tool {
  id: string;
  desc: string;
}

export interface ToolGroup {
  name: string;
  tools: Tool[];
}

export interface ClientCard {
  name: string;
  kind: string;
  where: string;
  cmd: (host: string) => string;
}

/**
 * The one push event the server ships (src/mcp/events.ts). app/docs/content.ts
 * renders the docs page's events section and llms.txt from this.
 */
export const EVENTS = {
  specUrl: "https://developers.openai.com/plugins/build/mcp-events",
  specLabel: "OpenAI's MCP events contract",
  methods: ["events/list", "events/subscribe", "events/unsubscribe"],
  event: {
    name: "note.changed",
    kinds: ["created", "updated", "deleted"],
    filters: ["path_prefix", "tag"],
    fields: ["path", "kind", "title", "tags", "summary"],
  },
} as const;

// Tool ids and one-sentence descriptions, taken from each tool's
// `description` in src/mcp/tools.ts (shortened to a single sentence; no
// capability the real tool doesn't have — in particular move_note does not
// rewrite wikilinks, it only reports which notes point at the old path).
export const TOOL_GROUPS: ToolGroup[] = [
  {
    name: "Files",
    tools: [
      { id: "list_directory", desc: "Browse one folder: the subfolders and notes directly inside it." },
      {
        id: "read_note",
        desc: "Read a note: raw is the full file text, content is the body (or one heading's section when heading is given), plus frontmatter, headings, links and a url.",
      },
      { id: "write_note", desc: "Create or overwrite a Markdown note at a path." },
      {
        id: "append_note",
        desc: "Add text to the end of a note, or of one heading's section, without resending the note.",
      },
      { id: "edit_note", desc: "Replace an exact passage in a note without resending the note." },
      {
        id: "move_note",
        desc: "Rename or move a note to a new path and learn which notes still link to the old path so you can update them.",
      },
      { id: "delete_note", desc: "Delete a note by path (old versions are kept for 30 days; there is no restore tool yet)." },
      {
        id: "get_index_status",
        desc: "Tell whether a note's latest saved version is searchable yet.",
      },
      {
        id: "complete_task",
        desc: "Tick (or with done: false, untick) one checkbox task by note path and the line list_tasks reported.",
      },
    ],
  },
  {
    name: "Browse",
    tools: [
      {
        id: "list_notes",
        desc: "List notes across the vault to orient or inventory: recursive by default, filterable by folder and tag (nested tags included), sortable by path, modified time or title, paged with an opaque cursor, with totals and a url per note.",
      },
      {
        id: "list_tasks",
        desc: "Find checkbox tasks across the vault (open by default, or done, or all), filterable by folder and tag, ordered by note then line, with heading and url.",
      },
      { id: "list_tags", desc: "See every tag in the vault with how many notes carry it, most used first; pass a tag to list_notes to open them." },
    ],
  },
  {
    name: "Search",
    tools: [
      {
        id: "search_text",
        desc: "Find notes by keyword, or by exact phrase when the query is wrapped in double quotes, with an excerpt, score and url per hit.",
      },
      { id: "semantic_search", desc: "Find passages by meaning when you don't know the exact words." },
    ],
  },
  {
    name: "Graph",
    tools: [
      { id: "get_backlinks", desc: "See which notes link to a given note." },
      { id: "get_outgoing_links", desc: "See where a note links to, split into resolved paths and unresolved targets." },
      {
        id: "get_related_notes",
        desc: "Discover notes related to a given one by shared links, shared tags and semantic similarity, ranked with reasons.",
      },
    ],
  },
  {
    name: "Account",
    tools: [
      {
        id: "get_usage",
        desc: "See how much of this month's agent allowance is left and when it resets: plan, agent operations and semantic searches used against their limits, and the per-minute rate limit.",
      },
      { id: "list_clients", desc: "See which AI clients and apps currently hold a sign-in to this vault: name, scope, sessions, first and last seen." },
      { id: "list_vaults", desc: "List the vaults on this account, with the default one flagged." },
      { id: "create_vault", desc: "Create a new vault on this account; the first one becomes the default." },
    ],
  },
  {
    name: "Jobs",
    tools: [
      { id: "import_begin", desc: "Start a zip import by getting a link to upload an Obsidian-vault zip to." },
      { id: "import_commit", desc: "Finish a zip import once the upload succeeds, to unpack it in the background." },
      { id: "export_begin", desc: "Start a zip export of the whole vault in the background." },
      { id: "get_job_status", desc: "Check an import or export job's status and counts, with a download link once an export is done." },
      { id: "list_jobs", desc: "List your recent import and export jobs, newest first." },
    ],
  },
  {
    name: "Attachments",
    tools: [
      {
        id: "list_attachments",
        desc: "List attachments (non-note files) across the vault, filterable by folder, each with its size, modified time and a download url.",
      },
      {
        id: "get_attachment_url",
        desc: "Get a 15-minute download link for an attachment, resolved by path or by a bare filename the way Obsidian resolves an embed.",
      },
      { id: "read_attachment", desc: "Read a small attachment inline, up to 4 MB: an image block for images, base64 for everything else." },
      {
        id: "begin_attachment_upload",
        desc: "Start uploading an attachment too large to send inline: a presigned link to upload directly, bound to the file's size and type.",
      },
      { id: "write_attachment", desc: "Create or overwrite a small attachment, up to 4 MB, from base64." },
      { id: "delete_attachment", desc: "Delete an attachment by path." },
    ],
  },
];

export const CLIENTS: ClientCard[] = [
  {
    name: "Claude",
    kind: "claude.ai · desktop",
    where: "Settings → Connectors → Add custom connector. Paste the URL.",
    cmd: (host) => `https://${host}/mcp`,
  },
  {
    name: "ChatGPT",
    kind: "chatgpt.com",
    where: "Settings → Connectors → Add connector. Paste the URL and approve the magic-link email.",
    cmd: (host) => `https://${host}/mcp`,
  },
  {
    name: "OpenAI Dots",
    kind: "chatgpt.com · agents",
    where: "Add Vault as a ChatGPT connector once. A Dot you message or call uses the same connection, with the same notes.",
    cmd: (host) => `https://${host}/mcp`,
  },
  {
    name: "Muse",
    kind: "Meta Muse app",
    where: "Ask Muse to create a custom connector for this MCP server (remote, streamable HTTP) and approve the sign-in email when it connects.",
    cmd: (host) => `https://${host}/mcp`,
  },
  {
    name: "Claude Code",
    kind: "CLI",
    where: "Run once in any terminal. Claude Code opens the consent screen.",
    cmd: (host) => `claude mcp add --transport http vault https://${host}/mcp`,
  },
  {
    name: "Muse Code",
    kind: "CLI",
    where: "Add to the mcp_servers block of ~/.config/muse/settings.json, then run muse mcp login vault for the consent screen.",
    cmd: (host) => `"vault": { "transport": "streamable_http", "url": "https://${host}/mcp" }`,
  },
];

// Prices are not in code (docs/pricing.md holds them, and billing is not
// live yet); every limit below is read from lib/plans.ts.
const PRICES = {
  personalMonthly: "$8",
  personalAnnual: "$80",
  proMonthly: "$20",
} as const;

const ARROW = '<span aria-hidden="true">→</span>';

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** 250 * MB -> "250 MB", 10 * GB -> "10 GB". */
function formatBytes(bytes: number): string {
  return bytes >= GB ? `${bytes / GB} GB` : `${bytes / MB} MB`;
}

function formatCount(n: number): string {
  return n.toLocaleString("en-US");
}

function plural(n: number, word: string): string {
  return `${formatCount(n)} ${word}${n === 1 ? "" : "s"}`;
}

/** The short, plain-language limit lines shown on a plan card. */
export function planLines(p: Entitlements): string[] {
  const lines = [plural(p.maxVaults, "vault"), `${formatBytes(p.maxTextBytesPerVault)} of notes per vault, fair use`];
  lines.push(
    p.attachmentStorageBytes === 0
      ? "Text only, no attachments"
      : `${formatBytes(p.attachmentStorageBytes)} of attachments, up to ${formatBytes(p.maxFileSizeBytes)} each`,
  );
  lines.push(`${formatCount(p.monthlyAgentOperations)} agent operations a month`);
  if (p.semanticSearchMode === "full") {
    lines.push("Semantic search across every note");
  } else {
    const recent = p.semanticRecentTextBytes === null ? "" : ` on your latest ${formatBytes(p.semanticRecentTextBytes)}`;
    const cap = p.monthlySemanticSearches === null ? "" : `, ${formatCount(p.monthlySemanticSearches)} a month`;
    lines.push(`Semantic search${recent}${cap}`);
  }
  return lines;
}

function toolCount(): number {
  return TOOL_GROUPS.reduce((sum, g) => sum + g.tools.length, 0);
}

/** The waitlist form. Its classes, data attributes and field names are what app/landing/main.ts binds to. */
function renderWaitlistForm(idSuffix: string, site: SiteSettings): string {
  const emailId = `waitlist-email-${idSuffix}`;
  // main.ts passes this to messageFor() so a failed signup can name a human contact.
  const contact = site.contactEmail ? ` data-contact-email="${escapeHtml(site.contactEmail)}"` : "";
  return `
<div class="waitlist-widget" data-waitlist>
  <form class="waitlist-form" data-testid="waitlist-form"${contact} novalidate>
    <label class="waitlist-label" for="${emailId}">Email address</label>
    <div class="waitlist-field-row">
      <input class="waitlist-input" id="${emailId}" type="email" name="email" required autocomplete="email" maxlength="254" placeholder="you@example.com">
      <input class="waitlist-hp" type="text" name="website" tabindex="-1" autocomplete="off" aria-hidden="true">
      <button type="submit" class="button waitlist-submit">Join the waitlist</button>
    </div>
    <p class="waitlist-status" data-waitlist-status role="status" aria-live="polite"></p>
  </form>
</div>`;
}

function renderTopbar(): string {
  return `
<a class="skip" href="#main">Skip to content</a>
<header class="topbar" id="top">
  <nav class="shell nav" aria-label="Main navigation">
    <a class="brand" href="#top">${vaultMarkSvg(28)}<span>${PRODUCT_NAME}</span></a>
    <div class="nav-links">
      <a href="#how">How it works</a>
      <a href="#plans">Plans</a>
      <a href="#source">Open source</a>
      <a href="/docs/">Docs</a>
      <a href="/app/">Sign in</a>
    </div>
    <a class="button button-small" href="#waitlist">Join the waitlist</a>
  </nav>
</header>`;
}

/**
 * The hero visual: three different clients touching the same note, in
 * three beats. ChatGPT appends a task; Claude reads the note and sees who
 * wrote it (read_note returns the writing client as writtenBy); Codex ticks
 * the task with complete_task, which saves the note as Codex. Note paths
 * come from the repository's sample vault.
 *
 * The markup is the finished end state. app/landing/main.ts plays it as a
 * loop by stepping `data-step` on `.mock` (home.css hides each `[data-at]`
 * element until its step), so with no script or with reduced motion the
 * whole story is on screen at once. The mock is role="img" with one label,
 * so the changing text inside never reaches a screen reader.
 */
function renderHeroMock(): string {
  return `
<div class="window">
  <div class="mock" data-hero-story role="img" aria-label="Three assistants share one note. ChatGPT adds a task to it with append_note. Claude reads the note with read_note and sees that ChatGPT wrote the task. Codex ticks the task off with complete_task.">
    <div class="mock-bar"><i></i><i></i><i></i><span>${PRODUCT_NAME} · Projects</span></div>
    <div class="mock-grid">
      <div class="mock-chat mock-gpt">
        <p class="mock-client"><b class="dot dot-gpt"></b>ChatGPT</p>
        <p class="mock-ask" data-at="1">Remind me to re-oil the walnut table before spring.</p>
        <p class="mock-call" data-at="2"><code>append_note</code><span>saved</span></p>
        <p class="mock-say" data-at="4">Added a task to the Finish section.</p>
      </div>
      <div class="mock-note">
        <p class="mock-path">Projects/Walnut Coffee Table.md</p>
        <p class="mock-h1"># Walnut Coffee Table</p>
        <p class="mock-h2">## Finish</p>
        <p class="mock-line">Danish oil, now that it lives on the porch.</p>
        <p class="mock-line">See [[Finishing]] for the schedule.</p>
        <div class="mock-new" data-at="3">
          <p class="mock-line mock-task"><span class="mock-box"><b>- [ ]</b><b>- [x]</b></span> Re-oil the top before spring</p>
          <p class="mock-by">
            <span class="mock-by-gpt"><b class="dot dot-gpt"></b>Written by ChatGPT · just now</span>
            <span class="mock-by-codex"><b class="dot dot-codex"></b>Completed by Codex · just now</span>
          </p>
        </div>
      </div>
      <div class="mock-chat mock-claude">
        <p class="mock-client"><b class="dot dot-claude"></b>Claude</p>
        <p class="mock-ask" data-at="5">What's left on the coffee table?</p>
        <p class="mock-call" data-at="6"><code>read_note</code><span>1 note</span></p>
        <p class="mock-say" data-at="7">One task: re-oil the top before spring. ChatGPT added it a moment ago.</p>
      </div>
    </div>
    <div class="mock-term">
      <p class="mock-client"><b class="dot dot-codex"></b>Codex</p>
      <p class="mock-term-ask" data-at="8"><span>›</span> Oiled the table today. Tick that task off.</p>
      <p class="mock-call" data-at="9"><code>complete_task</code><span class="mock-term-arg">line 6</span><span class="mock-done">done</span></p>
    </div>
  </div>
</div>`;
}

/** The quiet row under the hero mock: the working clients, each with its identity dot. */
function renderWorksWith(): string {
  return `<p class="works-with">Works with <span><b class="dot dot-claude"></b>Claude</span><span><b class="dot dot-gpt"></b>ChatGPT</span><span><b class="dot dot-codex"></b>Codex</span></p>`;
}

function renderHero(): string {
  return `
<div class="opening">
  <section class="hero" aria-labelledby="hero-title">
    <div class="shell hero-copy">
      <p class="eyebrow">A shared notebook for your AI</p>
      <h1 id="hero-title" class="hero-title">One notebook.<br><span>Every assistant.</span></h1>
      <p class="lede">Claude, ChatGPT and Codex read and write the same Markdown notes. You own the files, and you can open them in Obsidian.</p>
      <div class="actions">
        <a class="button" href="#waitlist">Join the waitlist</a>
        <a class="text-link" href="#how">See how it works ${ARROW}</a>
      </div>
      <p class="requirements">Remote MCP · OAuth sign-in · Markdown in, Markdown out</p>
    </div>
    <figure class="hero-image">${renderHeroMock()}
      <div class="hero-caption">
        <figcaption>Three assistants, one note. Shown with sample notes.</figcaption>
        <button type="button" class="story-toggle" data-story-toggle aria-label="Pause the animation" hidden><span class="story-icon" aria-hidden="true"></span><span class="story-label">Pause</span></button>
      </div>
      ${renderWorksWith()}
    </figure>
  </section>
</div>`;
}

/**
 * The "See who wrote what" visual: one note built up save by save, each
 * line marked with the client whose save added it (the tool it used on the
 * right), ending with a write_note whose version check failed, a re-read
 * and a successful retry. Attribution is per save (read_note's writtenBy),
 * which is why every line names the tool call that wrote it.
 *
 * Rendered in its end state. main.ts adds `is-playing` once when it scrolls
 * into view; home.css then replays the rows and the rejected, retried and
 * saved states. role="img" keeps the parts out of the accessibility tree.
 */
function renderSavesVisual(): string {
  const rows: Array<[cls: string, initial: string, text: string, tool: string]> = [
    ["claude", "C", "# Shop Log", "write_note"],
    ["gpt", "G", "- [ ] Sand the walnut top to 220", "append_note"],
    ["codex", "X", "Glue-up done, clamps off at 6.", "append_note"],
    ["claude", "C", "Finish: Danish oil, two coats.", "edit_note"],
  ];
  const lines = rows
    .map(
      ([cls, initial, text, tool], i) =>
        `<li style="--i:${i}"><b class="mark mark-${cls}">${initial}</b><span>${escapeHtml(text)}</span><code>${tool}</code></li>`,
    )
    .join("");
  return `
        <div class="feature-visual">
          <div class="saves" data-saves role="img" aria-label="A note built up by three clients, each line marked with the client that saved it. Codex's last write is rejected because its copy was stale, so it re-reads the note and saves again.">
            <p class="saves-head"><span class="saves-path">Projects/Shop Log.md</span><span class="saves-key"><b class="mark mark-claude">C</b>Claude<b class="mark mark-gpt">G</b>ChatGPT<b class="mark mark-codex">X</b>Codex</span></p>
            <ol class="saves-lines">${lines}
              <li class="saves-retry" style="--i:${rows.length}"><b class="mark mark-codex">X</b><span>Coats 24 hours apart.</span><code>write_note</code></li>
            </ol>
            <p class="saves-status"><span class="st-rejected">Rejected: stale copy</span><span class="st-reread">Re-reading</span><span class="st-saved">Saved</span></p>
            <p class="saves-note">Stale copy rejected. Codex re-read the note and saved again.</p>
          </div>
        </div>`;
}

function renderOverview(): string {
  return `
<section class="overview" aria-labelledby="overview-title">
  <div class="shell">
    <div class="section-heading">
      <p class="eyebrow">Plain Markdown, shared</p>
      <h2 id="overview-title">Your notes.<br>Their memory.</h2>
      <p>Each assistant you connect works from the same notebook. What one learns, the next one can read.</p>
    </div>
    <div class="feature-grid">
      <article class="feature feature-clients">
        <div class="feature-copy">
          <h3>Every client, one notebook.</h3>
          <p>Search, read, write, tick off tasks and follow links. Every assistant reaches the same notes through one URL.</p>
        </div>
        <div class="feature-visual" aria-hidden="true">
          <ul class="calls">
            <li><span class="who"><b class="dot dot-claude"></b>Claude</span><code>search_text</code><span class="arg">"walnut finish"</span></li>
            <li><span class="who"><b class="dot dot-gpt"></b>ChatGPT</span><code>read_note</code><span class="arg">Resources/Finishing.md</span></li>
            <li><span class="who"><b class="dot dot-codex"></b>Codex</span><code>write_note</code><span class="arg">Projects/Shop Log.md</span></li>
            <li><span class="who"><b class="dot dot-claude"></b>Claude</span><code>complete_task</code><span class="arg">line 14</span></li>
            <li><span class="who"><b class="dot dot-gpt"></b>ChatGPT</span><code>get_backlinks</code><span class="arg">Finishing</span></li>
          </ul>
        </div>
      </article>
      <article class="feature feature-attribution">
        <div class="feature-copy">
          <h3>See who wrote what.</h3>
          <p>Each saved note records which client wrote it. Writes can carry a version check, so one agent never silently overwrites another.</p>
        </div>
        ${renderSavesVisual()}
      </article>
    </div>
  </div>
</section>`;
}

/**
 * The "Live widgets" visual. Claude opens a note with open_vault_viewer and
 * the vault viewer (the MCP App in app/viewer/) renders inside the chat:
 * its top bar (folder toggle, mark, breadcrumb, LIVE, Ask, Edit, refresh),
 * folder tree, frontmatter table and Markdown body, where tasks render as
 * literal "[ ]" / "[x]" list text. ChatGPT then appends a task and Codex
 * ticks another, and the open widget re-renders in place: the viewer polls
 * get_note_version every refresh_seconds (default 5) while it is visible
 * and re-reads the note when the etag changes (ADR 0012). The coloured
 * "Updated live" chips are the page's annotation, not viewer UI.
 *
 * Same contract as the hero: the markup is the finished end state, and
 * main.ts steps `data-step` on `.wmock` only when motion is allowed. One
 * role="img" label, so the changing parts are never announced.
 */
function renderWidgetsMock(): string {
  const box = (done: boolean) =>
    `<span class="wg-box" aria-hidden="true"><b>[ ]</b>${done ? "<b>[x]</b>" : ""}</span>`;
  return `
<div class="wmock" data-widget-story role="img" aria-label="In Claude, asking to open a note shows the Vault viewer inside the chat as a widget: a folder tree and the rendered note. ChatGPT adds a task to the same note with append_note, and Codex ticks another off with complete_task. Each change appears in the open widget without anyone asking.">
  <div class="wg-host">
    <p class="wg-client"><b class="dot dot-claude"></b>Claude</p>
    <p class="wg-ask" data-at="1">Open my scorepad project note.</p>
    <p class="wg-call" data-at="2"><code>open_vault_viewer</code><span>Projects/Game Night Scorepad.md</span></p>
    <div class="wg-unfold" data-at="3">
      <p class="wg-label"><span>Widget · rendered in chat</span></p>
      <div class="wg-widget">
        <div class="wg-top">
          <span class="wg-burger" aria-hidden="true"></span>
          <span class="wg-brand">${vaultMarkSvg(16)}vault</span>
          <span class="wg-crumb">Projects › Game Night Scorepad</span>
          <span class="wg-actions"><span class="wg-live">Live</span><span class="wg-btn">Ask</span><span class="wg-btn">Edit</span></span>
        </div>
        <div class="wg-body">
          <ul class="wg-tree">
            <li>Areas</li><li>Daily</li><li>People</li><li class="wg-open">Projects</li>
            <li class="wg-leaf">Dice Tower Build</li><li class="wg-leaf wg-active">Game Night Scorepad</li><li class="wg-leaf">Walnut Coffee Table</li>
            <li>Resources</li>
          </ul>
          <div class="wg-note">
            <table class="wg-fm"><tbody><tr><th>status</th><td>idea</td></tr><tr><th>tags</th><td>boardgames, project</td></tr></tbody></table>
            <p class="wg-h1">Game Night Scorepad</p>
            <p class="wg-h2">Next steps</p>
            <ul class="wg-tasks">
              <li class="wg-tick">${box(true)}<span class="wg-text">Prototype the score screen</span><span class="wg-chip wg-chip-codex" data-at="9"><b class="dot dot-codex"></b>Updated live · Codex</span></li>
              <li>${box(false)}<span class="wg-text">Ask <span class="wg-link">Priya Chandrasekaran</span> for the game list</span></li>
              <li class="wg-added" data-at="6">${box(false)}<span class="wg-text">Price a 10-inch tablet</span><span class="wg-chip wg-chip-gpt"><b class="dot dot-gpt"></b>Updated live · ChatGPT</span></li>
            </ul>
          </div>
        </div>
      </div>
    </div>
  </div>
  <div class="wg-side">
    <div class="wg-other wg-gpt">
      <p class="wg-client"><b class="dot dot-gpt"></b>ChatGPT</p>
      <p class="wg-ask" data-at="4">Add a task to the scorepad: price a 10-inch tablet.</p>
      <p class="wg-call" data-at="5"><code>append_note</code><span>saved</span></p>
    </div>
    <div class="wg-other wg-codex">
      <p class="wg-client"><b class="dot dot-codex"></b>Codex</p>
      <p class="wg-term" data-at="7"><span>›</span> Score screen prototype is pushed. Tick it off.</p>
      <p class="wg-call" data-at="8"><code>complete_task</code><span>done</span></p>
    </div>
  </div>
</div>`;
}

function renderWidgets(): string {
  return `
<section class="widgets" aria-labelledby="widgets-title">
  <div class="shell">
    <div class="section-heading">
      <p class="eyebrow">Live widgets</p>
      <h2 id="widgets-title">Not just text.<br>A live view.</h2>
      <p>In Claude and ChatGPT, ${PRODUCT_NAME} can show the note itself inside the chat, as an interactive viewer. When another assistant changes the note, the view updates while you watch.</p>
    </div>
    <figure class="widgets-figure">
      <div class="wg-window">${renderWidgetsMock()}</div>
      <div class="wg-caption">
        <figcaption>One note, open in Claude, changed by ChatGPT and Codex. Shown with sample notes.</figcaption>
        <button type="button" class="story-toggle" data-widget-toggle aria-label="Pause the animation" hidden><span class="story-icon" aria-hidden="true"></span><span class="story-label">Pause</span></button>
      </div>
    </figure>
    <ul class="wg-facts">
      <li><strong>Opens in Claude and ChatGPT.</strong><span>Ask either one to open a note or your folders.</span></li>
      <li><strong>Follows edits as they land.</strong><span>While it is on screen, the viewer checks for changes every few seconds.</span></li>
      <li><strong>Text everywhere else.</strong><span>Clients without widgets read the same notes as plain text.</span></li>
    </ul>
  </div>
</section>`;
}

/**
 * A connector between two flow boxes: a hairline with one pulse per client,
 * in that client's colour. At rest the pulses sit still on the line; main.ts
 * adds `is-live` to `.flow` while it is on screen and home.css sends them
 * along it, staggered, so three clients visibly feed one store.
 */
function flowTrack(): string {
  return `<i class="flow-track" aria-hidden="true"><i class="pulse pulse-claude"></i><i class="pulse pulse-gpt"></i><i class="pulse pulse-codex"></i></i>`;
}

function renderHow(host: string): string {
  const url = `https://${host}/mcp`;
  const groups = TOOL_GROUPS.map(
    (g) => `<li><span>${escapeHtml(g.name)}</span><b>${g.tools.length}</b></li>`,
  ).join("");
  return `
<section class="architecture" id="how" aria-labelledby="how-title">
  <div class="shell">
    <div class="section-heading">
      <p class="eyebrow">How it works</p>
      <h2 id="how-title">One URL.<br>Every client.</h2>
      <p>Your assistants connect to ${PRODUCT_NAME} over MCP. ${PRODUCT_NAME} keeps the notes as Markdown files that belong to you.</p>
    </div>
    <figure class="architecture-figure" aria-labelledby="flow-title">
      <figcaption id="flow-title">How a note travels</figcaption>
      <div class="flow" data-flow>
        <section class="flow-node">
          <h3>Your AI clients</h3>
          <ol class="flow-stops flow-clients">
            <li><strong><b class="dot dot-claude"></b>Claude</strong><span>On the web, on desktop and in Claude Code.</span></li>
            <li><strong><b class="dot dot-gpt"></b>ChatGPT</strong><span>Added as a connector.</span></li>
            <li><strong><b class="dot dot-codex"></b>Codex</strong><span>Added as an MCP server.</span></li>
          </ol>
          <p class="flow-soon">Muse support is in progress.</p>
        </section>
        <div class="flow-hop flow-hop-in"><span>HTTPS + OAuth</span>${flowTrack()}</div>
        <section class="flow-node flow-aws">
          <h3>${PRODUCT_NAME} on AWS</h3>
          <ol class="flow-stops">
            <li><strong>MCP server on Lambda</strong><span>Checks the client's token and runs the tool. Nothing runs between calls.</span></li>
            <li><strong>Search index</strong><span>Keyword and semantic search, with vectors in S3 Vectors and embeddings from Amazon Bedrock.</span></li>
            <li><strong>Per-user storage</strong><span>Notes live in S3 under your own prefix.</span></li>
          </ol>
        </section>
        <div class="flow-hop flow-hop-out"><span>Read and write</span>${flowTrack()}</div>
        <section class="flow-node">
          <h3>Markdown you own</h3>
          <ol class="flow-stops">
            <li><strong>Plain .md files</strong><span>Folders, frontmatter, tags, wikilinks and tasks.</span></li>
            <li><strong>Import and export</strong><span>Bring an Obsidian vault as a zip. Export everything, free on every plan.</span></li>
            <li><strong>Open in Obsidian</strong><span>An export unzips to an ordinary vault folder.</span></li>
          </ol>
        </section>
      </div>
      <div class="flow-detail">
        <section>
          <h3>Connect with one URL. Approve once.</h3>
          <p>Add this server to your client, sign in with a link sent to your email, and approve the client.</p>
          <div class="url-row">
            <code>${escapeHtml(url)}</code>
            <button type="button" class="copy-btn" data-copy="${escapeHtml(url)}" aria-label="Copy the server URL"><span class="copy-label">Copy</span></button>
          </div>
        </section>
        <section>
          <h3>Isolated per user. Idle costs nothing.</h3>
          <p>Each request runs with credentials scoped to your own files, so isolation is enforced by AWS IAM. There is no always-on server, so nothing runs while you're away.</p>
        </section>
      </div>
      <div class="tool-summary">
        <p>${toolCount()} tools in ${TOOL_GROUPS.length} groups</p>
        <ul>${groups}</ul>
        <a class="text-link" href="/docs/#tools">See every tool in the docs ${ARROW}</a>
      </div>
    </figure>
  </div>
</section>`;
}

function renderPlans(): string {
  const list = (lines: string[]) => lines.map((l) => `<li>${escapeHtml(l)}</li>`).join("");
  const { pro } = PLANS;
  return `
<section class="plans" id="plans" aria-labelledby="plans-title">
  <div class="shell">
    <div class="section-heading">
      <p class="eyebrow">Hosted or self-hosted</p>
      <h2 id="plans-title">Choose where it runs.</h2>
      <p>Hosted plans are waitlist-only while billing is finished. These are the planned limits.</p>
    </div>
    <div class="plan-grid">
      <article class="plan">
        <h3>Free</h3>
        <p class="plan-price">$0</p>
        <ul>${list(planLines(PLANS.free))}</ul>
        <a class="text-link" href="#waitlist">Join the waitlist ${ARROW}</a>
      </article>
      <article class="plan plan-featured">
        <h3>Personal</h3>
        <p class="plan-price">${PRICES.personalMonthly} <span>/ month</span></p>
        <ul><li>${PRICES.personalAnnual} billed annually, if you prefer</li>${list(planLines(PLANS.personal))}</ul>
        <a class="text-link" href="#waitlist">Join the waitlist ${ARROW}</a>
      </article>
      <article class="plan">
        <h3>Self-host</h3>
        <p class="plan-price plan-price-text">Your AWS account</p>
        <p>Run ${PRODUCT_NAME} on AWS infrastructure you control and pay AWS for your usage.</p>
        <a class="text-link" href="/docs/">Read the docs ${ARROW}</a>
      </article>
    </div>
    <p class="plan-more">Need more room? Pro is ${PRICES.proMonthly} / month, with ${plural(pro.maxVaults, "vault")}, ${formatBytes(pro.attachmentStorageBytes)} of attachments and ${formatCount(pro.monthlyAgentOperations)} agent operations a month.</p>
  </div>
</section>`;
}

function renderSource(site: SiteSettings): string {
  const source = site.repoUrl
    ? `<p class="source-note"><a class="text-link" href="${escapeHtml(site.repoUrl)}">${PRODUCT_NAME} on GitHub ${ARROW}</a></p>`
    : `<p class="source-note">Source release is in preparation.</p>`;
  return `
<section class="source" id="source" aria-labelledby="source-title">
  <div class="shell source-content">
    <div>
      <p class="eyebrow">Open source</p>
      <h2 id="source-title">Built to be shared.</h2>
      <p>${PRODUCT_NAME} is licensed under AGPL-3.0. Read the code, contribute, or deploy it in your own AWS account.</p>
      ${source}
    </div>
    <aside class="preview-note" aria-labelledby="docs-title">
      ${vaultMarkSvg(52)}
      <h3 id="docs-title">Read the docs.</h3>
      <p>The endpoint, sign-in, every tool and the plan limits, on one page.</p>
      <a class="text-link" href="/docs/">Open the docs ${ARROW}</a>
    </aside>
  </div>
</section>`;
}

function renderWaitlistBand(site: SiteSettings): string {
  return `
<section class="waitlist-band" id="waitlist" aria-labelledby="waitlist-title">
  <div class="shell waitlist-inner">
    <div>
      <p class="eyebrow">Waitlist</p>
      <h2 id="waitlist-title">Be first in.</h2>
      <p class="waitlist-lede">We'll email you once, when billing opens. Waitlist members get the launch annual price.</p>
    </div>
    ${renderWaitlistForm("band", site)}
  </div>
</section>`;
}

function renderFooter(site: SiteSettings): string {
  const contact = site.contactEmail ? `\n      <a href="mailto:${escapeHtml(site.contactEmail)}">Contact</a>` : "";
  return `
<footer class="footer">
  <div class="shell footer-content">
    <a class="brand" href="#top">${vaultMarkSvg(24)}<span>${PRODUCT_NAME}</span></a>
    <div class="footer-links">
      <a href="/docs/">Docs</a>
      <a href="/app/">Sign in</a>${contact}
    </div>
  </div>
</footer>`;
}

/** Renders the full landing page body (top bar through footer) for the given public host and optional site links. */
export function renderLanding(host: string, site: SiteSettings = {}): string {
  return [
    renderTopbar(),
    `<main id="main">`,
    renderHero(),
    renderOverview(),
    renderWidgets(),
    renderHow(host),
    renderPlans(),
    renderSource(site),
    renderWaitlistBand(site),
    `</main>`,
    renderFooter(site),
  ].join("\n");
}
