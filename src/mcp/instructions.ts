// What a model reads once per session (MCP `instructions`): where to start,
// how to write safely, and the two facts that otherwise surprise agents
// (index lag, no generation tool). Also embedded in /llms.txt by the build.
export const SERVER_INSTRUCTIONS =
  "This server is one person's Obsidian-compatible Markdown vault: folders of notes with frontmatter, #tags, [[wikilinks]] and checkbox tasks. " +
  "A tenant may hold several vaults: list_vaults names them; every other tool takes an optional vault (id or name) and otherwise uses the default vault. " +
  "Orient with list_notes (recursive, filterable by folder or tag, sortable, paged with cursors) or list_directory for one folder. " +
  "Find things with search_text for words and exact \"phrases\", or semantic_search for meaning; both return excerpts, scores and a url. " +
  "There is no generation tool: answer from the excerpts and cite the note paths. " +
  "Read a note with read_note (raw is the full file; content is the body, or one heading's section). " +
  "Write with write_note and pass if_match with the etag you read so a concurrent edit is never lost; move_note renames, delete_note removes. " +
  "To change part of a note use append_note or edit_note instead of resending it. " +
  "Checkbox tasks: list_tasks finds them (open by default), complete_task ticks one by path and line and, given expect_text, refuses if the line's text changed. " +
  "Files save immediately, but search, links, tags and tasks read from an index that lags a write by up to a minute; get_index_status reports when it's searchable. " +
  "Bulk moves: import_begin/import_commit load an Obsidian zip, export_begin packs the vault, get_job_status reports progress. " +
  "Attachments: list_attachments and list_directory show files; get_attachment_url gives a 15-minute download link, read_attachment returns small images inline; write_attachment and begin_attachment_upload add files on plans that include storage. " +
  "get_usage shows the month's remaining agent operations and the 60-per-minute rate limit; when a quota is exhausted the error names the reset time.";
