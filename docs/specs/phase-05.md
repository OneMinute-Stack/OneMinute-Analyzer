# Phase 5 — Give agents evidence-backed project knowledge

> Historical specification: 0.1.7 removes semantic knowledge storage and retrieval.
> Graph navigation, source history and dashboard behavior remain supported.

**Goal.** An agent can ask for relevant code and connections, and explicitly save what a feature does with evidence that can become stale.

The persistent structural graph and historical source already exist. Add a separate knowledge layer; do not relabel call edges as business meaning.

## Build

- **Semantic feature records.** Store immutable feature versions in `.oneminute/knowledge.sqlite`, using SQLite FTS5 for names, aliases, statements, and paths. Bind the store to the project and journal baseline. Store source locators rather than another copy of source bodies.
- **Explicit contributions.** A contribution is one statement with observed source references and optional dependency context. OMA captures evidence, assigns identity and versions, and deduplicates. A correction references the returned update token.
- **Validity.** Return current when declared support matches, review when supporting source/context changed, and unknown when coverage or integrity cannot establish it. Check uncaptured working-tree edits for current queries. Explicit historical queries assess only that snapshot.
- **Task context.** Assemble relevant claims, source excerpts, static path segments, dependency contracts or candidates, invariants, and test locations. Rank deterministically, diversify useful evidence, deduplicate excerpts, and report omissions and missing context. Support path hints and bounded lexical retrieval for unsupported languages.
- **Orientation.** Provide a claims-only mode that does not initialize the graph. An empty knowledge store is a valid state; source retrieval can still return qualified evidence.
- **Change assessments.** Support evidence-bearing saved project feature maps and append-only assessments against structural changes. Keep these separate from contributed semantic versions. Missing ownership stays unknown; assessments never rewrite the feature map or historical source.
- **MCP.** Add a stdio server through the MCP SDK with schema validation. Expose `oma_context`, `oma_knowledge_contribute`, `oma_knowledge_inspect`, `oma_search`, `oma_neighbors`, `oma_inspect`, `oma_path`, `oma_impact`, `oma_communities`, and `oma_graph_status`. Add `oneminute mcp PROJECT [--db PATH]` and knowledge CLI operations.

## Constraints

- **Accepted prose is still an interpretation.** Hash/range checks establish its evidence, not whether every sentence is true. Structural groups are not automatically features.
- Contributions save individual evidence-backed notes. OMA assigns identity and versions. Exact duplicates are no-ops; corrections use the returned update token and conflicts fail atomically. Existing feature records remain readable.
- Require one statement and valid supporting evidence. Dependency context is optional but must be declared when relevant. No mandatory purpose claim, provenance form or lifecycle assessment.
- **No automatic contribution on task completion.** Retrieval is not authorization to save knowledge. No embeddings, model calls, or background summaries.
- Bound task responses to serialized bytes, including JSON escaping: default 12,000, configurable from 1,024 to 24,000. Bound candidate reads to 128 files, 16 MB total, 2 MB per file, and 20,000 inventory entries.
- Excerpt completeness describes the declared range. Do not mark a partial window as an entire function. Test locations are not evidence of passing tests.
- Stale anchors must not be silently applied to new source. Preserve snapshot checks and qualifications in every MCP path. Keep stdout reserved for protocol messages.

## Acceptance check

1. Contribute a note with source support, restart in an independent provider session, retrieve it, then change its support and verify automatic exclusion.
2. Submit a bad hash/range, out-of-scope path, and stale update token. None partially updates knowledge.
3. Retry the same contribution. It returns the same note/version without duplicating evidence or storage receipts.
4. Edit a declared dependency outside the cited range. Current validity requires review; historical evidence remains accessible.
5. Query an empty store and unsupported-language source. Return bounded useful evidence or honest gaps, not invented semantics.
6. Lower the response budget. The whole serialized result fits and exposes omissions.
7. Exercise MCP with malformed input, stale snapshots, and duplicate names. Navigation remains bounded and unambiguous.
8. Retrieve context with all inference disabled. It still works and makes no knowledge contribution.

## Not in this phase

Native agent hooks, account connections, generated feature summaries, or automatic business-feature discovery.
