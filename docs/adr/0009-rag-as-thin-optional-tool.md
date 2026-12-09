# ADR 0009: RAG as a thin, optional tool

Status: proposed. Date: 2026-09-27.

Status: superseded 2026-10-02. `ask_vault` was removed; clients synthesise from `semantic_search`. The retrieval design below lives on in `semantic_search` and `get_related_notes`.

## Context

Whether the server calls a generation model is the largest cost lever in the design. The cost model puts the difference at roughly 100 to 200 times at every scale.

## Decision

- `semantic_search` and `search_text` return chunks with citations and call no generation model.
- `ask_vault` runs retrieval, reads the top notes' relevant sections, and makes one Bedrock generation call. The prompt requires each claim to cite a note path and heading, and to say so when the retrieved notes do not answer the question.
- The generation model is set by configuration. The default is Claude Haiku 4.5, with Amazon Nova Lite as the low-cost alternative.
- The `ask_vault` tool description tells clients to prefer `semantic_search` when they can reason over results themselves.

## Consequences

- A user who never calls `ask_vault` pays for embeddings only.
- Retrieved note content is untrusted input to the generation model. The prompt separates it from instructions, and the tool has no ability to act on what it reads.
- Bedrock model access in this account must be confirmed during deployment, since newer models have returned access denied errors here before.

## Multi-tenant note

A per-tenant monthly cap on `ask_vault` calls is needed before opening this to other users, because it is the only tool whose cost scales meaningfully with use.
