# Vault design notes

The written record of the Vault design, imported 2026-10-01 from a Claude Design
project. The design-canvas files it describes (`Vault Landing`, `Vault Sign-in`,
`Vault App Shell`, `Vault Design System`) and the design tool's generated runtime that
rendered them were removed before the repository went public: the runtime is not this
project's code, and nothing from it ever shipped. The section headings below still
name the canvas each part came from. The SVGs had their C2PA `<metadata>` blocks
stripped; the drawing is unchanged.

The implementation source of truth derived from these files lives in `app/shared/`
(`vault-tokens.css`, `assets/`). Treat this folder as reference, not as code.

## Tokens (`vault-tokens.css`)

- **Theme switch:** `data-theme="dark"` (also the `:root` default) and
  `data-theme="light"` on `<html>` or any container. `color-scheme` follows. There is no
  `prefers-color-scheme` block in the file: the design expects the page to set the
  attribute. The landing nav has a theme toggle button (moon icon).
- **Surfaces:** `--bg-0` (page), `--bg-1`, `--surface-1..4` (cards, inputs, hover,
  selected). Hairlines `--line-1..3`, `--line-strong`. Overlay `--bg-overlay`.
- **Foreground:** `--fg-1` headings/primary, `--fg-2` body, `--fg-3` captions (lowest
  allowed for text), `--fg-4` disabled/placeholder only, `--fg-5` decorative.
- **Brand:** brass `--brand` with `--brand-hover/press/soft/line/fg`, aliased to
  `--accent*`. `--accent-fg` is the wikilink/citation colour, `--accent-soft` the
  highlight/selection fill, `--accent-line` the underline/border.
- **Semantic:** `--success`, `--warn`, `--danger`, `--info`, each with a `-soft` fill.
- **Type:** `--font-sans` (system stack), `--font-mono` (system mono); sizes
  `--fs-12..56` with matching `--lh-*`; weights `--fw-regular/medium/semi/bold`;
  tracking `--tr-tight/snug/normal/ucase`.
- **Spacing:** 4px grid `--sp-1..24`. **Radii:** `--rad-1` 4px chips, `--rad-2` 6px
  buttons/inputs, `--rad-3` 8px cards, `--rad-4` 10px panels, `--rad-5` 14px frames,
  `--rad-full`. **Shadows:** `--shadow-1..3`. **Focus:** `--ring-focus`. **Motion:**
  `--dur-1..3`, `--ease-out`. **Layout:** `--container` 1200px, `--container-narrow`
  860px, `--nav-h` 56px. Semantic aliases `--bg`, `--text`, `--text-muted`, `--border`…
- Base rules included in the file: `html, body` background/colour/font, box-sizing,
  `a` colours, `::selection`, `:focus-visible` ring.

## Mark and favicon

`assets/vault-mark.svg` (32×32, `rx:7`) and `assets/favicon.svg` (16×16, `rx:3.5`): a
brass tile `#E3A64A` with a dark `#17110A` "v" chevron. In the screens the mark is
inlined as an `<svg>` using `fill:var(--accent)` and `stroke:var(--bg-0)` so it follows
the theme; the standalone files use fixed colours. Lockup: mark + lowercase mono
wordmark **vault** (600, 15–16px, `-0.01em`). Footer credit: "built by martzmakes" with
a blinking `--info` cursor block over the second "m" (`@keyframes mm-blink`).

## Design-system components (`Vault Design System.dc.html`)

Everything is inline styles; these are the recipes to turn into classes.

| Component | Recipe |
|---|---|
| Button primary | `height:36px` (40px in forms); `padding:0 14px`; `background:var(--accent)`; `color:var(--bg-0)`; `border:0`; `border-radius:6px`; `font-size:14px`; `font-weight:600`; hover `background:var(--accent-hover)` |
| Button secondary | same box; `background:var(--surface-1)`; `color:var(--fg-1)`; `border:1px solid var(--line-2)`; hover `border-color:var(--line-3)` |
| Button ghost | `background:transparent`; `color:var(--fg-2)`; `border:0`; hover `color:var(--fg-1); background:var(--surface-1)` |
| Button danger | `background:var(--danger-soft)`; `color:var(--danger)`; `border:1px solid var(--danger)` |
| Button disabled | `background:var(--surface-1)`; `color:var(--fg-4)`; `border:1px solid var(--line-1)`; `cursor:not-allowed` |
| Input | `height:40px`; `padding:0 12px`; `background:var(--surface-1)`; `border:1px solid var(--line-2)`; `border-radius:6px`; `color:var(--fg-1)`; `font-size:14–15px`; focus `border-color:var(--accent); box-shadow:0 0 0 3px var(--accent-soft)`; error `border-color:var(--danger)` |
| Label | `font-size:13px; font-weight:500; color:var(--fg-2)` above the input, 6px gap |
| Card | `background:var(--surface-1)`; `border:1px solid var(--line-2)`; `border-radius:8px`; `padding:16–24px` |
| Chip (mono) | `font-family:var(--font-mono); font-size:11px; color:var(--fg-2); border:1px solid var(--line-2); background:var(--surface-2); border-radius:4px; padding:2px 7px`. Accent chip: `color:var(--accent-fg); border-color:var(--accent-line); background:var(--accent-soft)`. Success chip: `color:var(--success); background:var(--success-soft)` |
| Eyebrow | `font-family:var(--font-mono); font-size:12px; letter-spacing:0.08em; text-transform:uppercase; color:var(--fg-3)` |
| Wikilink | `color:var(--accent-fg); border-bottom:1px solid var(--accent-line)` (no text-decoration) |
| Citation | `border:1px solid var(--accent-line); background:var(--accent-soft); border-radius:6px; padding:8px 10px; font-family:var(--font-mono); font-size:12px` containing `[n]` in `--accent-fg`, the path in `--fg-1`, `› ## Heading` in `--fg-3`; optional quoted excerpt below with `border-left:2px solid var(--accent-line); padding-left:10px; font-size:13px`. A non-primary citation uses `border-color:var(--line-2)` and no fill |
| Blockquote | `padding:4px 0 4px 16px; border-left:2px solid var(--line-3); font-size:15px; color:var(--fg-2)` |
| Code block | `font-family:var(--font-mono); font-size:13px; line-height:1.6; color:var(--fg-2); background:var(--surface-1); border:1px solid var(--line-2); border-radius:6px; padding:12px 14px` |
| Icon tile | `width:44px; height:44px; border:1px solid var(--line-2); border-radius:8px; display:grid; place-items:center; background:var(--surface-1)` with a 20px stroked icon; warn variant `color:var(--warn); background:var(--warn-soft)`, danger variant likewise |
| Keyboard hint | `font-family:var(--font-mono); font-size:11px; border:1px solid var(--line-2); border-radius:4px; padding:1px 5px` |

Type scale named in the file: display 52/1.08/600/−0.02em; h1 34/40/600; h2 24/32/600;
h3 17/24/600/−0.01em; body-lg 16–18/1.55; body 14–15/1.55; mono 12–13; eyebrow mono 12
+0.08em uppercase.

## Screens

### Landing (`Vault Landing.dc.html`)

Regions, all inside `width:min(1200px, calc(100% - 32px)); margin:0 auto`:

1. **Nav** (sticky, 56px, `background:var(--bg-overlay)`, `backdrop-filter:blur(8px)`,
   hairline bottom): mark + "vault" wordmark, chip "private beta", links Tools /
   Security / Connect (`#tools`, `#security`, `#connect`), theme toggle button (moon,
   `aria-label="Toggle theme"`), primary button "Sign in" (32px high).
2. **Hero** (dot grid `radial-gradient(var(--line-1) 1px, transparent 1px)` 20px): two
   columns `repeat(auto-fit, minmax(min(100%, 460px), 1fr))`. Left: eyebrow "Hosted MCP
   server for Obsidian"; h1 "Your Obsidian vault, available to every AI client."; lede;
   buttons "Sign in →" (primary, 40px) and "Request access" (secondary, mailto); note
   "Private and single-user today. No public sign-up yet." Right: a mock chat card
   (header "Claude · vault connected", a user bubble, an `ask_vault` tool chip row, an
   answer with `[1]` `[2]` superscripts, two citation blocks).
3. **How it works**: eyebrow, h2 "Keep writing in Obsidian. Vault does the rest.", a
   4-up grid of numbered steps (01 local, 02 sync, 03 mcp, 04 oauth) in a hairline
   grid (`gap:1px; background:var(--line-2)`).
4. **Tools** (`#tools`): eyebrow "Eleven tools", h2 "Everything a client needs to work
   inside your notes.", 4 cards (Files / Search / Graph / Ask) each listing tool ids in
   mono accent with one-line descriptions.
5. **Security** (`#security`): two columns; left eyebrow/h2 "Isolated per user. Idle
   costs nothing." + a code block showing the `${aws:PrincipalTag/...}` policy; right a
   hairline-stacked list of three numbered points (Per-user IAM isolation, Scales to
   zero, No passwords to leak).
6. **Connect** (`#connect`): eyebrow "Connect your client", h2 "One URL. Approve
   once.", 3 cards (Claude, ChatGPT, Claude Code) each with a where-to-click line and a
   `code` row with a "Copy" button that flips to "Copied" for 1.4 s.
7. **Footer**: mark + wordmark, "built by martzmakes" lockup, links Docs / Status /
   Privacy / Terms / Contact.

Behaviour in the component script: theme toggle flips `data-theme` on the root div;
copy buttons call `navigator.clipboard.writeText`.

**Copy that must change to match the real server** (spec: copy is checked against
README and client-config): the design's tool ids `list_notes`, `create_note`,
`edit_note`, `search_semantic`, `get_links`, `related_notes` do not exist. The real
eleven are `list_directory`, `read_note`, `write_note`, `move_note`, `delete_note`,
`search_text`, `semantic_search`, `get_backlinks`, `get_outgoing_links`,
`get_related_notes`, `ask_vault` (plus `open_vault_viewer`, the MCP App). `move_note`
does **not** rewrite wikilinks. There is no write-scope toggle in the real consent
flow. There is no sync client: notes live in S3 and are written through the tools (or
the seed script). The ChatGPT card's "choose OAuth" is fine; Claude Code's command is
`claude mcp add --transport http vault https://vault.example.com/mcp`.

### Sign-in flow (`Vault Sign-in.dc.html`)

Every screen: page `background:var(--bg-0)`; a 56px top bar with mark + "vault" (the
consent screen also shows the signed-in email at the right in mono 12px); a centred
column `max-width:360px` with `gap:20px`. On mobile the card is full width with 16px
gutters.

| id | Screen | Copy and controls |
|---|---|---|
| a | Email entry | h2 "Sign in to Vault"; "We'll email you a one-time link. No password."; label "Email", email input (focus state shown); primary button "Email me a link"; footnote "Vault is private while in beta. Request access" (mailto hello@example.com) |
| b | Check your email | icon tile (envelope); h2 "Check your email"; "We sent a sign-in link to **{email}**. It works once and expires in 15 minutes."; secondary button "Resend link" (30 s cooldown "Resend in 0:29", then success line "New link sent. The previous one no longer works."); divider; "Nothing after a minute? Check spam for mail from `no-reply@example.com`." (real sender is `no-no-reply@example.com`); link "Use a different email" |
| c | Magic-link landing | h2 "Signing you in"; "You'll go straight back to the Claude connection request."; a 3-row list in a card: ✓ Link verified, ✓ Session created ({email} at right), ● Redirecting; a 2px progress bar at 72%; "Not redirected? Continue" |
| d | OAuth consent | client-icon tile "C" … mark; h2 "{Client} wants to access your vault"; definition list Client / Redirects to (mono host) / Signed in as; "It will be able to" list with "Read notes · required" (grey check) and "Write notes" (toggle checkbox); two-column buttons Deny (secondary) / Approve (primary); footnote "Only approve if you started this from {Client}. Revoke anytime in Settings → Connected clients." |
| e | Private vault | lock icon tile; h2 "This vault is private"; "**{email}** isn't on the access list. Vault is single-user while in beta, so there's nothing to sign in to yet."; secondary link-button "Use a different email"; ghost link "Request access" |
| f1 | Expired link | warn icon tile (refresh arrows); h2 "This link has expired"; "Sign-in links work once and expire after 15 minutes. This one was already used or is too old."; primary "Send a new link to {email}"; link "Use a different email" |
| f2 | Invalid request | danger icon tile (triangle); h2 "Invalid authorization request"; "The client sent a request Vault can't accept, so nothing was shared. Close this tab and reconnect from your client."; a mono `pre` with `error`, `detail`, `request_id` rows; secondary link-button "Back to Vault" |

### App shell (`Vault App Shell.dc.html`)

`height:100vh; min-width:1080px; grid-template-rows:52px 1fr`. Header and body both use
`grid-template-columns:260px 1fr 300px`.

- **Header (52px, hairline bottom):** left mark + "vault"; centre a 34px search field
  (`max-width:560px`, `background:var(--surface-1)`, hairline border, radius 6) with a
  magnifier icon, placeholder "Search notes, or ask a question", two mode chips
  `text` / `semantic` (the active one in the accent chip style), and a `⌘K` keyboard
  hint; right a status "● synced 2m ago" (6px success dot, mono 12px) and a 28px round
  avatar initial.
- **Left sidebar (260px, hairline right, `padding:12px 8px`):** eyebrow row "NOTES" +
  count; tree rows 28px high, `font-size:13px`, `border-radius:4px`, indent 14px per
  level (`padding-left: 8 + depth*14`), caret `▾`/`▸` in mono 10px `--fg-4`, folders in
  `--fg-1`, notes in `--fg-2`, active row `background:var(--surface-2); color:var(--fg-1)`,
  hover `background:var(--surface-1)`.
- **Main:** `article` `max-width:720px; margin:0 auto; padding:40px 40px 80px; gap:16px`:
  mono 12px breadcrumb path ("Projects / Furniture / Walnut dining table.md"); h1 30px
  600 −0.02em; a chip row (tags `#woodworking`, frontmatter `status: done`, date);
  body 16px/1.7 `--fg-2`; h2 20px 600 (the heading targeted by a link gets
  `background:var(--accent-soft); padding:4px 8px; margin-left:-8px; border-radius:4px`);
  lists; blockquote; code block; wikilinks as accent underline.
- **Right rail (300px, hairline left, `padding:16px; gap:24px`):** three sections with
  eyebrow + count: **Backlinks** as small cards (title 13px `--fg-1`, context 12px
  `--fg-3`), **Outgoing** as 26px link rows in `--accent-fg`, **Related** as 30px rows
  with title + mono score (eyebrow right says "semantic").

## Gaps the design does not cover (extend in the same system, record in docs/web-app.md)

- Signed-out state of `/app/` (a sign-in prompt; the email form itself lives on the
  OAuth server's page a).
- The web app's own `/app/callback` page while the code is exchanged (screen c fits).
- Edit view: textarea editor, save/cancel, if-match conflict dialog showing the current
  etag with Reload, create / rename (move) / delete with confirmation.
- Search results view (one box, text/semantic toggle, result rows with path, heading,
  excerpt, score).
- Ask view (question, answer, citations as the design's citation block, clickable).
- Status line after writes ("search and links update within about a minute").
- Loading, error (tool error codes), empty folder and empty vault states; narrow
  viewports below 1080px (the shell declares `min-width:1080px`).
- Sign-out and the account menu behind the avatar.
- The consent screen's write-scope toggle has no server counterpart; render the two
  permissions as a static list.
