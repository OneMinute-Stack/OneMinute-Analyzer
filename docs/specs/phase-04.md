# Phase 4 — Keep the graph current and compare revisions structurally

**Goal.** Reuse unchanged analysis, publish complete graph updates, and explain structural differences between captured revisions without confusing them with runtime behavior.

The graph, journal, snapshots, and watcher already exist. Source capture remains the first step; graph maintenance follows it.

## Build

- **A persistent project index.** Cache local extraction facts by content hash and extractor version. Store compressed immutable graph checkpoints, extraction facts, and community results beside the journal in a directory named after the journal plus `.graph`.
- **Atomic generations.** Publish one manifest pointer containing project identity, generation, extractor version, checkpoint identity, and fact references. Use checksums, atomic replacement, and journal-backed ownership so readers see a complete old or new generation.
- **Incremental extraction.** Reuse valid unchanged facts, extract changed files, and remove deleted paths. Reconcile cross-file relationships when source, exports, aliases, manifests, or ignore scope change.
- **Restart and recovery.** Reparse compiler syntax in a fresh process while reusing serialized facts. Rebuild corrupt or incompatible checkpoints. Adopt committed generations in long-lived readers. Preserve supported legacy SQLite graph migration and fence old writers.
- **Maintenance scheduling.** After source capture, use a three-second quiet period with a fifteen-second maximum wait during continuous changes. Expose current, updating, and error status. Retry failed work on recovery and finish queued work on shutdown.
- **Historical structural comparison.** Compare recorded revision/snapshot pairs. Extract revision-qualified nodes and fingerprints for syntax, signatures, bodies, parameters, generics, and modifiers. Compare imports, exports, calls, dependencies, and relationships.
- **Qualified matching and impact.** Return exact matches, candidate matches, ambiguity, added/removed/modified structure, bounded before/after dependency impact, the exact diff, and coverage. Add structural inspection/comparison commands and library APIs.

## Constraints

- **Unchanged source does not mean unchanged resolution.** A configuration-only alias change can reconnect an otherwise unchanged caller.
- Content hashes determine reuse; timestamps alone do not. Do not persist live compiler AST objects as a durable format.
- A failed publication leaves the previous generation recoverable. Competing owners cannot overwrite a newer generation, and existing readers retain complete evidence.
- Reuse the journal's historical source blobs. Do not introduce another independent source database.
- Community caches depend on topology and parameters. Optional cache failure must not prevent a valid computation.
- Idle and irrelevant notifications should do no graph work. Reclamation and WAL maintenance must respect readers and retained history.
- **Structural similarity is not semantic equivalence.** Return `semanticEquivalence: not-assessed` and `runtimeImpact: not-verified`. Preserve ambiguous movements rather than inventing continuity.
- Historical comparison must not read current source as a replacement for missing captured inputs. Unsupported languages and parse errors retain exact diffs and explicit structural limitations.

## Acceptance check

1. Edit one file. Only its local facts are re-extracted, but unchanged callers reflect any changed target resolution.
2. Change an alias configuration without editing a caller. The graph updates correctly.
3. Change bytes while preserving timestamps, then change timestamps without changing bytes. Only the content change invalidates source facts.
4. Restart and compare the restored result with a clean rebuild. Create/delete/rename and corrupt-cache cases preserve that equivalence or report an explicit failure.
5. Interrupt publication. The previous complete generation is still readable; competing writers cannot replace a newer one.
6. Send idle hints and continuous edits. Idle hints do no refresh; continuous changes publish within the maximum delay.
7. Compare a body change, signature change, move, ambiguous match, and dependency edit. Each has the correct structural classification without a behavioral claim.
8. Change the working tree after recording the pair. The historical comparison stays the same.

## Not in this phase

Business-feature inference, semantic equivalence proofs, AI calls, or a new graph visualization screen.
