# Model-free knowledge discovery

Decision: reuse OMA's existing SQLite search, structural graph and evidence checks.
No embeddings, model downloads, inference services, new dependencies, ranking
engine or additional storage layer are needed for this design.

## Established patterns reused

| Implementation | Relevant pattern | OMA implementation |
|---|---|---|
| [Serena memories](https://github.com/oraios/serena/blob/main/docs/02-usage/045_memories.md) | Named persistent memories; agents choose which topics to read | Optional note names in the existing record, bounded browsing and exact-name opening through existing MCP tools |
| [MCP Memory Server](https://github.com/modelcontextprotocol/servers/blob/main/src/memory/index.ts) | Search names/observations and expose related entities; open selected names | Existing SQLite FTS5 for names/statements, plus exact source associations and returned graph neighbors |
| [Aider repository map](https://github.com/Aider-AI/aider/blob/main/aider/repomap.py) | Use source symbols and relationships to select compact code context without a separate inference model | Reuse OMA's already selected graph nodes and their evidence ranges; do not import Aider's PageRank or add another ranking implementation |

These are reused patterns, not copied framework implementations. OMA already has
SQLite, graph traversal, source extraction and validation. Installing the complete
projects would duplicate those facilities. Their search/map mechanisms do not
establish general natural-language paraphrase understanding without model help.

## Current behavior

- `oma_knowledge_contribute({name?, statement, evidence, context?, replaces?})`
  saves an individual note. Names are optional labels, not identities. An unnamed
  note uses its statement as the label. Repeat contributions preserve the existing
  label and version; an explicit correction can rename it. Duplicate names are
  allowed but require a note ID when opening an ambiguous name.
- `oma_context({})` browses current named knowledge without initializing the graph.
  `offset`/`nextOffset` paginate bounded candidate pages. `query` alone keeps the
  existing FTS5 name/text search. With `paths`, source location selects notes even
  when the query shares no words with them. Paths remain a strict evidence scope:
  include all supporting files/directories to receive a note depending on them.
- `oma_knowledge_inspect({name})` or `({noteId})` opens the stored note and its
  freshness. Inspection can expose stale knowledge explicitly; normal retrieval
  excludes it. Existing unnamed and legacy multi-claim records remain readable.
- Graph search, inspection, neighbors, paths and impact can include a `knowledge`
  packet for selected/returned source locations. A symbol association requires
  an overlapping cited range and matching validated file hash. A selected file
  can expose its current notes. Parent-file containment during symbol neighbor
  exploration does not pull in unrelated same-file notes. There is no extra
  traversal, keyword guessing, new association table or materialized note graph.
- Attachment limits are three notes, 24 selected/returned nodes and 4 KiB within
  the existing 32 KiB graph response budget. Complete deduplicated citations must
  fit; optional knowledge cannot displace structural evidence. An unavailable
  knowledge store does not prevent graph navigation. Reads never create it.

Names and paths are deterministic discovery routes, not additional ranking
signals. The graph gives a future session another route to discover useful notes
without knowing the original prose. This does not promise arbitrary paraphrase
recall. Both retrieving context and writing a note remain voluntary. Hooks have
no assessment duty, extra prompt, completion report or Stop continuation.

## Freshness and bounds

All routes use the same existing evidence validator and context packer. A stale
or unavailable dependency excludes the claim; evidence does not prove the prose
true. Live checks remain bounded to candidate supporting files. Catalog/search
pages inspect at most 50 candidates; follow `nextOffset` to continue, including
when a page contains only stale records. Pagination is over candidates, not a
promise of a fixed number of current results. Concurrent contributions can change
page ordering. Graph attachment is a bounded sample, not exhaustive discovery;
browse context or open a returned name/ID for further exploration.

JavaScript/TypeScript citations can retain exact cited bytes after comment or
formatting changes outside them when the existing syntax classifier confirms
unchanged significant syntax and no directives. Original revisions stay immutable;
qualified current locations carry live hashes/ranges. Substantive changes,
unsupported syntax classifiers, unavailable source and exhausted validation
budgets remain review cases. Rust structural relationships remain supported;
Rust note freshness still uses conservative file hashes.

The earlier extraction overflow fix remains: source-sized reference collections
are appended iteratively, preserving every record without JavaScript's spread
argument limit. No additional extraction behavior is introduced here.

Focused checks use owned temporary fixtures beneath
`artifacts/model-free-discovery/tmp`, including independent MCP processes and a
TypeScript-to-Rust Tauri relationship. They never operate on Build's live data,
invoke engineering agents, or remove paths outside their exact fixture roots.

Validation on 12 December 2026: type checking and the production build passed,
along with 15 focused discovery/freshness/note/overflow tests and two existing
graph/evidence-packing regressions. These include persistence across independent
MCP processes with Codex and Claude Code client identities, not live engineering
agent evaluations. No token-savings or model-judgment claim is inferred from them.
Logs are in `artifacts/model-free-discovery/`. Build's installed package and live
project data were not changed.
