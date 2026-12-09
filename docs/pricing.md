# Pricing and entitlements: decisions and edge cases

Status: decided by the owner 2026-10-02 (superseding the 2026-10-02 proposal) for the
waitlist-era marketing page. Billing is not live. Agent operations,
semantic-search counts and the per-minute limit have been enforced since 2026-10-02;
the attachment rows (text-only Free, per-file cap, storage cap) and egress fair use
since 2026-10-04; the embedding-budget and history rows are not enforced yet. The entitlement model lives in `lib/plans.ts`. Numbers marked *configurable*
are entitlement values, not product promises; the page shows them as "planned pricing".

## Plans as shown on the marketing page

| | Free | Personal | Pro |
|---|---|---|---|
| Price | $0 | $8 / month · $80 / year (waitlist members: $70 for the first year) | $20 / month · $200 / year |
| Vaults | 1 | 5 | 25 (*configurable; "unlimited" is never printed*) |
| Text notes | unlimited, fair use 250 MB of Markdown per vault | unlimited, fair use 1 GB per vault | unlimited, fair use 1 GB per vault |
| Attachments | none: Free is text only | 10 GB | 50 GB |
| Largest file | notes only | 100 MB | 500 MB |
| Agent operations / month | 500 | 10,000 | 50,000 |
| Semantic search | over the 25 MB of text most recently changed; 200 searches / month | full vault | full vault |
| Attachment content indexing | none | PDFs, documents, images (OCR): 1,000 pages / month | plus audio and video: 2,000 pages and 200 minutes / month |
| Version history | 7 days | 90 days | 1 year |
| Devices | unlimited | unlimited | unlimited |
| Export | always free, always complete | same | same |

Not printed as table rows, but enforced and stated in the fair-use notes:

- **Semantic indexing of large imports is progressive.** New and edited text is
  embedded as it is written. A bulk import becomes semantically searchable at about
  250 MB of text a month on Personal and 500 MB a month on Pro (*configurable*);
  keyword search, links and backlinks cover everything immediately.
- **Egress fair use** is one times the plan's attachment allowance per month.

## Rules that make the numbers hold for edge-case users

1. **Humans are never metered.** Operations from Vault's own clients (the web app, future
   desktop/mobile wrappers, the Obsidian sync plugin) do not count toward agent
   operations. Only third-party agent clients (Claude, ChatGPT and its Dots, Muse Code,
   Cursor, scripts using the API) are metered. A free user can always read, edit, search
   and export their own notes, in any month, regardless of what their agents did.
2. **Quotas pause, they never bill.** No plan has overage charges. When agent operations
   run out, agents get a clear error with the reset date; reads keep working at a
   trickle (one per minute) so an agent can still look something up, and writes wait
   until the month rolls over or the user upgrades. Attachment uploads are refused at
   the storage cap with the exact number. Nothing a runaway agent does can create a
   bill.
3. **Rate limit before quota.** Every client is limited to 60 operations a minute,
   so a looping agent exhausts a minute, not a month, and the audit trail (spec
   section 10) shows which client did it.
4. **Vault sells no generated answers.** The `ask_vault` tool was removed 2026-10-02;
   Claude, ChatGPT, Muse and Muse Code synthesise from `semantic_search` themselves,
   so no per-call generation cost exists on any plan.
5. **Text is unlimited, indexing is bounded.** Storing Markdown costs almost nothing.
   The lexical index and link graph cost S3 requests only (a 3,000-note import is a
   few cents). Embedding costs about $0.02 per million tokens, so the only text term
   that matters is a huge first import; the progressive indexing budget above bounds
   it to about $1.25 a month on Personal and $2.50 on Pro. Full-text fair use is 1 GB
   per vault on every plan (the single-object lexical index is sharded when a real
   user needs more).
6. **Attachment processing is a processing budget, not a storage budget.** Storage is
   $0.023 per GB-month; OCR is $1.50 per thousand pages and transcription $0.024 per
   minute. Internally these are "processing credits" (1 credit = 1 OCR page, 1 minute
   of audio, or 1 MB of embedded text) per spec section 7, but **credits are hidden:
   the user sees pages, minutes and the progressive-indexing note, never a credit
   balance** (owner decision 2026-10-02). Large media is stored and downloadable even
   when it is not transcribed.
7. **Egress fair use.** Each plan may download one times its attachment allowance per
   month before throttling (egress is about $0.085 per GB after CloudFront's always-free
   1 TB a month; 50 GB of Pro egress is at most $4.25). Enforced, not just printed.
   Egress is counted the moment a download link or an inline read is issued, by the
   object's size, not from access logs.
8. **Version history is storage, and storage is cheap.** Even a Pro user rewriting a
   1 MB note hourly for a year stores under 9 GB of versions, about $0.20 a month.
   Noncurrent versions beyond the plan's retention expire by lifecycle rule.
9. **Annual pricing is ten months for twelve.** Personal $80 ($70 for waitlist members'
   first year) and Pro $200. Downgrades take effect at the end of the paid period; the
   vault count and storage are then checked against the lower plan and the user is
   asked to choose what to keep before anything is read-only, and nothing is ever
   deleted automatically.
10. **Free is not a trial.** It has no expiry and no note limit. The upgrade reasons
    are attachments, several vaults, full semantic search over a large vault,
    attachment content indexing, and agent-heavy use.

## Edge-case walkthroughs

| User | What happens | Cost to serve |
|---|---|---|
| Free user imports a 20,000-note vault | Stored in full; keyword search and links over everything; semantic search over the most recently changed 25 MB of text; agents get 500 ops / month; no attachments uploaded (the import skips them and says so) | about $0.03 / month |
| Free user's agent loops and issues 5,000 reads in an hour | Minute rate limit trips at 60; the monthly quota is gone within a day; reads continue at one per minute, writes refused with the reset date; the audit trail names the client | negligible |
| Personal user imports 1 GB of text | Keyword search immediate; semantic coverage grows about 250 MB a month, most recently changed text first | at most $1.25 / month |
| Personal user with 9.9 GB of PDFs | Stored; text layers are indexed for free, image pages consume the 1,000 OCR pages per month, the rest wait for the next month or Pro; every PDF is downloadable now | about $0.25 storage + at most $1.50 OCR |
| Pro user with 48 GB of 4K video | Stored and downloadable; 200 minutes a month are transcribed; egress fair use 50 GB / month | about $1.10 storage, at most $4.80 transcription |
| User on Free who never upgrades, 3 years | Everything keeps working; 7-day history only; one vault; text only | cents a month |
| Paid user cancels | Plan drops to Free at period end; attachments and over-cap vaults become read-only (never deleted); export is unrestricted | storage continues at cents |

## Decisions (owner, 2026-10-02)

1. Pro is $20 / month, $200 / year, with the caps above; first-import embedding is
   budgeted monthly rather than charged for or done all at once.
2. Free has no attachments: text only.
3. Personal annual is $80; waitlist members pay $70 for their first year.
4. Full-text fair use is 1 GB per vault on every plan; shard the lexical index when a
   real user needs more.
5. Processing credits stay an internal abstraction and are never shown to users.
6. Egress fair use is enforced as a throttle at one times attachment storage.
7. The web app stays dependency-free through the attachments milestone.
8. Pro includes 200 minutes of transcription a month.
9. The "this vault is private" page switches to a constant response when sign-up opens.
10. No lifetime or early-adopter plan at launch; revisit after Stripe is live.
11. `ask_vault` removed entirely (owner, 2026-10-02).
