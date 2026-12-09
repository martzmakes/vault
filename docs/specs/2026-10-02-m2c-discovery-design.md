# M2 Spec C: Discovery assets (docs page, llms.txt, server instructions, icon)

Status: designed 2026-10-02 and built, to meet a client directory's listing
requirements (Muse's). Depends on Specs A and B (deployed 2026-10-02).

## Goal

Make Vault discoverable and self-describing for every MCP host and for a human reading
a submission form: a public docs page and an `llms.txt` at the site root, `instructions`
in the MCP `initialize` response, tool descriptions that lead with intent, and a 512px
icon. These are the Muse directory prerequisites that do not need legal pages (privacy
policy, terms and the submission itself stay with M4).

## Non-goals

Privacy policy and terms pages; the Muse directory submission; an OpenAPI/REST layer
(spec section 3 "API", later); any change to tool behaviour or schemas.

## 1. Server

- **`instructions`**: `src/mcp/instructions.ts` exports `SERVER_INSTRUCTIONS`, one
  paragraph of about 900 characters that tells a model what the vault is, where to
  start (`list_notes` to orient, `search_text` for words, `semantic_search` for
  meaning; answer from the excerpts, there is no generation tool), how to write safely
  (`write_note` with `if_match`; `complete_task` for checkboxes), that index-backed
  tools lag a write by up to a minute and `get_index_status` says when a version is
  searchable, that results carry a `url` a human can open, and that `get_usage` shows
  the month's quota and the per-minute limit. `buildServer` passes it to `McpServer`;
  the client's `getInstructions()` returns it verbatim.
- **Intent-phrased descriptions**: every tool description starts with what the caller
  is trying to do, then the mechanics, then the caveat, within 320 characters. The
  exact strings are in the plan. Schemas, names and behaviour do not change.

## 2. Site

- **`/docs/`**: a static page built by `scripts/build-web.ts` from `app/docs/content.ts`
  and `app/docs/index.html`, reusing the landing stylesheet, theme boot and mark.
  Sections, in order: Endpoint (`https://<host>/mcp`, streamable HTTP, protocol
  `2026-07-28`, `Accept` requirements, discovery documents); Connect (the landing's
  client cards, same data); Authentication (OAuth 2.1 with PKCE, dynamic client
  registration or a client metadata document, magic-link sign-in, scopes `mcp:read`
  and `mcp:tools`, refresh tokens rotate); Tools (a table from the landing's tool
  catalogue with a Scope column: `read` for read-only tools, `write` for `write_note`,
  `delete_note`, `move_note`, `complete_task`); Limits (60 operations a minute per
  client, the Free/Personal/Pro monthly operation allowances from `lib/plans.ts`,
  "humans are never metered"); Index lag and `get_index_status`; Errors (the codes
  from `docs/client-config.md`, one line each); Example prompts (ten); Support
  (the deployment's support address as mailto text, not a form). No external resources.
- **`/llms.txt`**: plain text generated from the same content module: name, one-line
  description, endpoint, auth summary, the tool list with intents and scopes, limits,
  example prompts, and the `instructions` paragraph; links to `/docs/` and `/`.
- **`/icon-512.svg`**: the vault mark at `width="512" height="512"` (the mark's
  `viewBox` is `0 0 32 32`, so it scales), under 1 KiB. The form accepts SVG.
- **Routing**: the CloudFront function rewrites `/docs` and `/docs/` to
  `/docs/index.html`; `/llms.txt` and `/icon-512.svg` are plain files.
- **Landing**: a `Docs` link in the nav (before Product) and in the footer.

## 3. Testing

- `test/mcp/instructions.test.ts`: `getInstructions()` equals `SERVER_INSTRUCTIONS`;
  every registered tool has a description of 20 to 320 characters that does not start
  with "List" or "Get" twice in a row (regression against copy drift is the exact-string
  assertions in the plan for four representative tools).
- `test/app/docs.test.ts`: `buildWeb` emits `docs/index.html`, `llms.txt`,
  `icon-512.svg`; the page contains the endpoint, every real tool id, the ten prompts,
  the support address and no external `src=`/`href="http` resources except the two
  anchors to claude.ai/chatgpt.com in the connect cards (assert with the landing test's
  rule); `llms.txt` contains the endpoint, every tool id and the instructions; the icon
  has `width="512"`.
- `test/infra/spa-rewrite.test.ts`: `/docs`, `/docs/` → `/docs/index.html`;
  `/docs/index.html`, `/llms.txt`, `/icon-512.svg` untouched.
- Live (controller): after deploy, `curl` the three URLs; `tools/list` shows the new
  descriptions; a `server/discover`/`initialize` call carries `instructions`.

## Decisions recorded

- One content module feeds both the page and `llms.txt`, so they cannot drift.
- SVG icon rather than a raster one: no image tooling in the build, and the form
  accepts SVG.
- Support is an address in text, not a form (no new Lambda).
